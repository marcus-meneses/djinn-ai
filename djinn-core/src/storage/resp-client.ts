import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { DjinnError } from '../core/errors.js';

export type RespValue = string | number | null | RespValue[];

export interface RedisConnectionOptions {
  /** Redis connection URL (e.g., `redis://:secret@127.0.0.1:6379/0` or `rediss://...`). */
  url?: string;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  db?: number;
  tls?: boolean;
  connectTimeoutMs?: number;
}

interface PendingCommand {
  resolve: (value: RespValue) => void;
  reject: (error: Error) => void;
}

interface ParsedResult {
  value: RespValue;
  nextOffset: number;
  isError?: boolean;
}

function encodeCommand(args: readonly string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
  for (const arg of args) {
    const buf = Buffer.from(arg, 'utf8');
    parts.push(Buffer.from(`$${buf.length}\r\n`, 'utf8'), buf, Buffer.from('\r\n', 'utf8'));
  }
  return Buffer.concat(parts);
}

function findCrlf(buf: Buffer, start: number): number {
  for (let i = start; i + 1 < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) return i;
  }
  return -1;
}

function parseResp(buf: Buffer, offset: number): ParsedResult | null {
  if (offset >= buf.length) return null;
  const prefix = buf[offset];
  const lineEnd = findCrlf(buf, offset + 1);
  if (lineEnd === -1) return null;

  if (prefix === 0x2b /* + */) {
    return { value: buf.subarray(offset + 1, lineEnd).toString('utf8'), nextOffset: lineEnd + 2 };
  }
  if (prefix === 0x2d /* - */) {
    return { value: buf.subarray(offset + 1, lineEnd).toString('utf8'), nextOffset: lineEnd + 2, isError: true };
  }
  if (prefix === 0x3a /* : */) {
    const num = Number(buf.subarray(offset + 1, lineEnd).toString('utf8'));
    return { value: num, nextOffset: lineEnd + 2 };
  }
  if (prefix === 0x24 /* $ */) {
    const len = Number(buf.subarray(offset + 1, lineEnd).toString('utf8'));
    if (len === -1) return { value: null, nextOffset: lineEnd + 2 };
    const dataStart = lineEnd + 2;
    const dataEnd = dataStart + len;
    if (dataEnd + 2 > buf.length) return null;
    return { value: buf.subarray(dataStart, dataEnd).toString('utf8'), nextOffset: dataEnd + 2 };
  }
  if (prefix === 0x2a /* * */) {
    const count = Number(buf.subarray(offset + 1, lineEnd).toString('utf8'));
    if (count === -1) return { value: null, nextOffset: lineEnd + 2 };
    const items: RespValue[] = [];
    let cursor = lineEnd + 2;
    for (let i = 0; i < count; i++) {
      const parsed = parseResp(buf, cursor);
      if (!parsed) return null;
      items.push(parsed.value);
      cursor = parsed.nextOffset;
    }
    return { value: items, nextOffset: cursor };
  }
  throw new DjinnError('REDIS_PROTOCOL_ERROR', `Unexpected RESP prefix byte: ${prefix}`, 502);
}

interface ResolvedConnection {
  host: string;
  port: number;
  username: string | undefined;
  password: string | undefined;
  db: number;
  tls: boolean;
  connectTimeoutMs: number;
}

function resolveConnection(options: RedisConnectionOptions): ResolvedConnection {
  let host = '127.0.0.1';
  let port = 6379;
  let username: string | undefined;
  let password: string | undefined;
  let db = 0;
  let tls = false;

  if (options.url !== undefined) {
    if (typeof options.url !== 'string' || !options.url.trim()) {
      throw new DjinnError('INVALID_STORE', 'Redis url must be a nonempty string', 400);
    }
    let parsed: URL;
    try {
      parsed = new URL(options.url);
    } catch {
      throw new DjinnError('INVALID_STORE', 'Invalid Redis connection URL', 400);
    }
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      throw new DjinnError('INVALID_STORE', 'Redis URL must use redis:// or rediss:// protocol', 400);
    }
    tls = parsed.protocol === 'rediss:';
    if (parsed.hostname) host = parsed.hostname;
    if (parsed.port) {
      port = Number(parsed.port);
      if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
        throw new DjinnError('INVALID_STORE', 'Invalid Redis port in URL', 400);
      }
    }
    if (parsed.username) username = decodeURIComponent(parsed.username);
    if (parsed.password) password = decodeURIComponent(parsed.password);
    const pathDb = parsed.pathname.replace(/^\/+/, '');
    if (pathDb) {
      const parsedDb = Number(pathDb);
      if (!Number.isSafeInteger(parsedDb) || parsedDb < 0) {
        throw new DjinnError('INVALID_STORE', 'Invalid Redis database index in URL', 400);
      }
      db = parsedDb;
    }
  }

  if (options.host !== undefined) {
    if (typeof options.host !== 'string' || !options.host.trim()) {
      throw new DjinnError('INVALID_STORE', 'Redis host must be a nonempty string', 400);
    }
    host = options.host.trim();
  }
  if (options.port !== undefined) {
    if (typeof options.port !== 'number' || !Number.isSafeInteger(options.port) || options.port <= 0 || options.port > 65535) {
      throw new DjinnError('INVALID_STORE', 'Redis port must be an integer between 1 and 65535', 400);
    }
    port = options.port;
  }
  if (options.username !== undefined) username = options.username;
  if (options.password !== undefined) password = options.password;
  if (options.db !== undefined) {
    if (typeof options.db !== 'number' || !Number.isSafeInteger(options.db) || options.db < 0) {
      throw new DjinnError('INVALID_STORE', 'Redis db must be a non-negative integer', 400);
    }
    db = options.db;
  }
  if (options.tls !== undefined) tls = options.tls;

  const connectTimeoutMs = options.connectTimeoutMs ?? 5000;
  if (!Number.isSafeInteger(connectTimeoutMs) || connectTimeoutMs <= 0) {
    throw new DjinnError('INVALID_STORE', 'Redis connectTimeoutMs must be a positive integer', 400);
  }

  return { host, port, username, password, db, tls, connectTimeoutMs };
}

/** Minimal zero-dependency RESP2 TCP/TLS client for RedisStoreAdapter. */
export class RespRedisClient {
  private readonly config: ResolvedConnection;
  private socket: Socket | TLSSocket | null = null;
  private connecting: Promise<void> | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private readonly queue: PendingCommand[] = [];
  private closed = false;

  constructor(options: RedisConnectionOptions = {}) {
    this.config = resolveConnection(options);
  }

  private async ensureConnected(): Promise<void> {
    if (this.closed) {
      throw new DjinnError('REDIS_CLOSED', 'RedisStoreAdapter connection has been closed', 503);
    }
    if (this.socket && !this.socket.destroyed) return;
    if (this.connecting) return this.connecting;

    this.connecting = this.openSocket().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private openSocket(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const sock = this.config.tls
        ? tlsConnect({ host: this.config.host, port: this.config.port, servername: this.config.host })
        : netConnect({ host: this.config.host, port: this.config.port });

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        sock.destroy();
        reject(new DjinnError('REDIS_CONNECT_TIMEOUT', `Timed out connecting to Redis at ${this.config.host}:${this.config.port}`, 503));
      }, this.config.connectTimeoutMs);
      timer.unref?.();

      const failConnect = (error: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        reject(new DjinnError('REDIS_CONNECTION_ERROR', `Failed to connect to Redis: ${error.message}`, 503));
      };

      sock.once('error', failConnect);

      const onConnect = async (): Promise<void> => {
        clearTimeout(timer);
        sock.off('error', failConnect);
        this.socket = sock;
        this.buffer = Buffer.alloc(0);

        sock.on('data', (chunk: Buffer) => this.onData(chunk));
        sock.on('error', (error: Error) => this.handleDisconnect(error));
        sock.on('close', () => this.handleDisconnect(new DjinnError('REDIS_DISCONNECTED', 'Redis connection closed unexpectedly', 503)));

        try {
          if (this.config.password !== undefined && this.config.password !== '') {
            if (this.config.username) {
              await this.writeCommand(['AUTH', this.config.username, this.config.password]);
            } else {
              await this.writeCommand(['AUTH', this.config.password]);
            }
          }
          if (this.config.db !== 0) {
            await this.writeCommand(['SELECT', String(this.config.db)]);
          }
          if (!settled) {
            settled = true;
            resolve();
          }
        } catch (error) {
          sock.destroy();
          this.socket = null;
          if (!settled) {
            settled = true;
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        }
      };

      sock.once(this.config.tls ? 'secureConnect' : 'connect', () => {
        void onConnect();
      });
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    let offset = 0;
    try {
      while (offset < this.buffer.length) {
        const parsed = parseResp(this.buffer, offset);
        if (!parsed) break;
        offset = parsed.nextOffset;
        const pending = this.queue.shift();
        if (!pending) continue;
        if (parsed.isError) {
          const msg = typeof parsed.value === 'string' ? parsed.value : 'Redis error';
          const code = /NOAUTH|WRONGPASS/i.test(msg) ? 'REDIS_AUTH_FAILED' : 'REDIS_COMMAND_ERROR';
          pending.reject(new DjinnError(code, msg, code === 'REDIS_AUTH_FAILED' ? 401 : 502));
        } else {
          pending.resolve(parsed.value);
        }
      }
      if (offset > 0) {
        this.buffer = offset === this.buffer.length ? Buffer.alloc(0) : Buffer.from(this.buffer.subarray(offset));
      }
    } catch (error) {
      this.handleDisconnect(error instanceof Error ? error : new Error(String(error)));
      this.socket?.destroy();
    }
  }

  private handleDisconnect(error: Error): void {
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    while (this.queue.length > 0) {
      const pending = this.queue.shift()!;
      pending.reject(error);
    }
  }

  private writeCommand(args: readonly string[]): Promise<RespValue> {
    return new Promise<RespValue>((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        reject(new DjinnError('REDIS_DISCONNECTED', 'Redis socket is not connected', 503));
        return;
      }
      this.queue.push({ resolve, reject });
      this.socket.write(encodeCommand(args), err => {
        if (err) {
          const idx = this.queue.findIndex(p => p.resolve === resolve);
          if (idx !== -1) this.queue.splice(idx, 1);
          reject(new DjinnError('REDIS_WRITE_ERROR', `Failed to write Redis command: ${err.message}`, 503));
        }
      });
    });
  }

  async send(...args: string[]): Promise<RespValue> {
    await this.ensureConnected();
    return this.writeCommand(args);
  }

  async get(key: string): Promise<string | null> {
    const res = await this.send('GET', key);
    return typeof res === 'string' ? res : null;
  }

  async set(key: string, value: string, options?: { nx?: boolean; px?: number }): Promise<string | null> {
    const args = ['SET', key, value];
    if (options?.px !== undefined) args.push('PX', String(options.px));
    if (options?.nx) args.push('NX');
    const res = await this.send(...args);
    return typeof res === 'string' ? res : null;
  }

  async del(key: string): Promise<number> {
    const res = await this.send('DEL', key);
    return typeof res === 'number' ? res : 0;
  }

  async eval(script: string, keys: readonly string[], args: readonly string[]): Promise<RespValue> {
    return this.send('EVAL', script, String(keys.length), ...keys, ...args);
  }

  async ping(): Promise<string> {
    const res = await this.send('PING');
    return typeof res === 'string' ? res : 'PONG';
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const sock = this.socket;
    if (sock && !sock.destroyed) {
      await this.writeCommand(['QUIT']).catch(() => {});
      sock.destroy();
    }
    this.handleDisconnect(new DjinnError('REDIS_CLOSED', 'RedisStoreAdapter connection closed', 503));
  }
}
