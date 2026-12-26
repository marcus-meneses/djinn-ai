import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createAgentMiddleware, createMiddleware, EventStream } from '@djinn-ai/core';
import { DjinnClient } from '../dist/index.js';

function startMiddlewareServer(middleware) {
  return new Promise(resolve => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      req.body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      res.status = code => { res.statusCode = code; return res; };
      res.json = body => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(body));
      };
      await middleware(req, res);
    });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, url: `http://127.0.0.1:${port}/chat` });
    });
  });
}

test('DjinnClient streams SSE events and tracks rotating flow tokens across turns', async t => {
  let turn = 0;
  const mw = createMiddleware(async req => {
    turn += 1;
    req.onEvent?.({ type: 'flow.selected', flow: 'greet', decision: 'flow' });
    req.onEvent?.({ type: 'text.delta', text: 'Hello ' });
    req.onEvent?.({ type: 'text.delta', text: `${req.input}!` });
    return {
      sessionId: 'sess-1',
      status: turn === 1 ? 'waiting' : 'completed',
      output: `Hello ${req.input}!`,
      token: `tok-${turn}`,
    };
  });

  const { server, url } = await startMiddlewareServer(mw);
  t.after(() => new Promise(r => server.close(r)));

  const client = new DjinnClient({ url });
  const deltas = [];
  const events = [];

  const r1 = await client.send('World', {
    onDelta: chunk => deltas.push(chunk),
    onEvent: ev => events.push(ev.type),
  });
  assert.equal(r1.streamedText, 'Hello World!');
  assert.deepEqual(deltas, ['Hello ', 'World!']);
  assert.ok(events.includes('flow.selected'));
  assert.equal(client.token, 'tok-1');
  assert.equal(client.sessionId, 'sess-1');

  // Turn 2 automatically sends token: 'tok-1' and rotates to 'tok-2'
  const r2 = await client.send('Again');
  assert.equal(r2.token, 'tok-2');
  assert.equal(client.token, 'tok-2');
});

test('DjinnClient streams Agent SSE events and tracks sessionId via createAgentMiddleware', async t => {
  const seenSessionIds = [];
  const mw = createAgentMiddleware(async req => {
    seenSessionIds.push(req.sessionId ?? null);
    req.onEvent?.({ type: 'agent.tool.start', turn: 1, tool: 'lookup', args: {}, callId: 'c1' });
    req.onEvent?.({ type: 'text.delta', text: 'Done!' });
    return {
      ok: true,
      status: 'completed',
      value: { content: 'Done!', sessionId: 'agent-sess-42', turns: 1, trace: [], history: [] },
    };
  });

  const { server, url } = await startMiddlewareServer(mw);
  t.after(() => new Promise(r => server.close(r)));

  const client = new DjinnClient({ url, mode: 'agent' });
  const r1 = await client.send('First');
  assert.equal(r1.sessionId, 'agent-sess-42');
  assert.equal(r1.streamedText, 'Done!');

  await client.send('Second');
  assert.deepEqual(seenSessionIds, [null, 'agent-sess-42']);
});
