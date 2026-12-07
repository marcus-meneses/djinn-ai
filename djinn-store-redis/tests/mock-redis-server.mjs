import { createServer } from 'node:net';

function findCrlf(buf, start) {
  for (let i = start; i + 1 < buf.length; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) return i;
  }
  return -1;
}

function parseCommand(buf, offset) {
  if (offset >= buf.length || buf[offset] !== 0x2a /* * */) return null;
  const lineEnd = findCrlf(buf, offset + 1);
  if (lineEnd === -1) return null;
  const count = Number(buf.subarray(offset + 1, lineEnd).toString('utf8'));
  let cursor = lineEnd + 2;
  const args = [];
  for (let i = 0; i < count; i++) {
    if (cursor >= buf.length || buf[cursor] !== 0x24 /* $ */) return null;
    const lenEnd = findCrlf(buf, cursor + 1);
    if (lenEnd === -1) return null;
    const len = Number(buf.subarray(cursor + 1, lenEnd).toString('utf8'));
    const dataStart = lenEnd + 2;
    const dataEnd = dataStart + len;
    if (dataEnd + 2 > buf.length) return null;
    args.push(buf.subarray(dataStart, dataEnd).toString('utf8'));
    cursor = dataEnd + 2;
  }
  return { args, nextOffset: cursor };
}

function bulk(str) {
  if (str === null || str === undefined) return Buffer.from('$-1\r\n', 'utf8');
  const data = Buffer.from(str, 'utf8');
  return Buffer.concat([Buffer.from(`$${data.length}\r\n`, 'utf8'), data, Buffer.from('\r\n', 'utf8')]);
}

/**
 * Minimal in-process RESP2 TCP Redis server for deterministic testing of RedisStoreAdapter
 * over real sockets (supports AUTH, SELECT, PING, QUIT, GET, SET [PX] [NX], DEL, and lock Lua EVAL).
 */
export async function startMockRedisServer({ password } = {}) {
  const dbs = new Map(); // dbIndex -> Map<key, { value, expiresAt }>
  const getDb = idx => {
    let map = dbs.get(idx);
    if (!map) {
      map = new Map();
      dbs.set(idx, map);
    }
    return map;
  };
  const getEntry = (db, key) => {
    const entry = db.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      db.delete(key);
      return null;
    }
    return entry;
  };

  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));

    let authed = !password;
    let dbIndex = 0;
    let buf = Buffer.alloc(0);

    socket.on('data', chunk => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      let offset = 0;
      while (offset < buf.length) {
        const parsed = parseCommand(buf, offset);
        if (!parsed) break;
        offset = parsed.nextOffset;
        const [rawCmd, ...args] = parsed.args;
        const cmd = rawCmd.toUpperCase();

        if (cmd === 'AUTH') {
          const supplied = args.length === 2 ? args[1] : args[0];
          if (!password || supplied === password) {
            authed = true;
            socket.write('+OK\r\n');
          } else {
            socket.write('-WRONGPASS invalid username-password pair\r\n');
          }
          continue;
        }
        if (cmd === 'QUIT') {
          socket.write('+OK\r\n');
          socket.end();
          continue;
        }
        if (!authed) {
          socket.write('-NOAUTH Authentication required.\r\n');
          continue;
        }

        const db = getDb(dbIndex);
        if (cmd === 'PING') {
          socket.write('+PONG\r\n');
        } else if (cmd === 'SELECT') {
          dbIndex = Number(args[0] ?? 0);
          socket.write('+OK\r\n');
        } else if (cmd === 'GET') {
          const entry = getEntry(db, args[0]);
          socket.write(bulk(entry ? entry.value : null));
        } else if (cmd === 'SET') {
          const [key, value, ...rest] = args;
          let nx = false;
          let px = null;
          for (let i = 0; i < rest.length; i++) {
            const opt = rest[i].toUpperCase();
            if (opt === 'NX') nx = true;
            if (opt === 'PX') { px = Number(rest[++i]); }
          }
          if (nx && getEntry(db, key) !== null) {
            socket.write('$-1\r\n');
          } else {
            db.set(key, { value, expiresAt: px !== null ? Date.now() + px : null });
            socket.write('+OK\r\n');
          }
        } else if (cmd === 'DEL') {
          let removed = 0;
          for (const key of args) {
            if (getEntry(db, key) !== null && db.delete(key)) removed++;
          }
          socket.write(`:${removed}\r\n`);
        } else if (cmd === 'EVAL') {
          const [script, numKeysStr, ...rest] = args;
          const numKeys = Number(numKeysStr);
          const keys = rest.slice(0, numKeys);
          const argv = rest.slice(numKeys);
          const key = keys[0];
          const token = argv[0];
          const entry = getEntry(db, key);
          if (script.includes('del')) {
            if (entry && entry.value === token) {
              db.delete(key);
              socket.write(':1\r\n');
            } else {
              socket.write(':0\r\n');
            }
          } else if (script.includes('pexpire')) {
            if (entry && entry.value === token) {
              entry.expiresAt = Date.now() + Number(argv[1]);
              socket.write(':1\r\n');
            } else {
              socket.write(':0\r\n');
            }
          } else {
            socket.write('-ERR unsupported eval script\r\n');
          }
        } else {
          socket.write(`-ERR unknown command '${cmd}'\r\n`);
        }
      }
      if (offset > 0) buf = offset === buf.length ? Buffer.alloc(0) : Buffer.from(buf.subarray(offset));
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    port: address.port,
    getDb,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
