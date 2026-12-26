import test from 'node:test';
import assert from 'node:assert/strict';
import {
  startFakeAlma,
  assertOnlyAllowedRequests,
  chatMessage,
  messageAddedFrame,
  messageDeltaFrame,
  textDelta,
  threadGenerating,
  generationErrorFrame,
  generationStoppedFrame,
} from './fixtures/fake-alma.mjs';
import { createAlmaSession } from '../../src/alma/index.mjs';

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('generation_error rejects with a bounded single-line diagnostic message', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: id + '--m', threadId: id, role: 'assistant', parts: [{ type: 'text', state: 'streaming', text: 'partial' }] })));
    conn.send(generationErrorFrame(id, 'model said no\nwith newline ' + 'x'.repeat(500)));
    conn.send(threadGenerating(id, false));
  };
  const session = createAlmaSession({ sessionId: 's-error', cwd: '/work/project', baseUrl: server.url, timeouts: { idleMs: 2000, requestMs: 500 } });
  await assert.rejects(
    () => session.prompt({ text: 'hi', onUpdate: () => {} }),
    (err) => {
      assert.match(err.message, /Alma turn failed: model said no/);
      assert.ok(!err.message.includes('\n'));
      assert.ok(err.message.length < 400);
      return true;
    }
  );
  assert.equal(server.requests.some((r) => r.path === '/api/threads/thread-1/run-status'), true);
  await session.close();
  await server.waitFor(() => server.sockets.size === 0);
  assertOnlyAllowedRequests(server.requests, server);
});

test('websocket disconnect mid-turn rejects once and never resends the message', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: id + '--m', threadId: id, role: 'assistant', parts: [{ type: 'text', state: 'streaming', text: 'before drop' }] })));
    setTimeout(() => conn.drop(), 10);
  };
  const session = createAlmaSession({
    sessionId: 's-drop',
    cwd: '/work/project',
    baseUrl: server.url,
    timeouts: { idleMs: 2000, cancelMs: 100 },
  });
  await assert.rejects(() => session.prompt({ text: 'hi', onUpdate: () => {} }), /closed|connection/i);
  assert.equal(server.frames.filter((f) => f.type === 'generate_response').length, 1);
  await session.close();
  assertOnlyAllowedRequests(server.requests, server);
});

test('state-only events do not count as success; the turn times out and stops its own thread', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: id + '--m', threadId: id, role: 'assistant', parts: [{ type: 'text', state: 'streaming', text: 'slow' }] })));
    conn.send(threadGenerating(id, false));
  };
  const session = createAlmaSession({
    sessionId: 's-timeout',
    cwd: '/work/project',
    baseUrl: server.url,
    timeouts: { idleMs: 150, cancelMs: 50 },
  });
  let settled = false;
  const pending = session.prompt({ text: 'hi', onUpdate: () => {} }).catch((err) => {
    settled = true;
    throw err;
  });
  await server.waitFor(() => server.frames.some((f) => f.type === 'generate_response'));
  await wait(60);
  assert.equal(settled, false);
  await assert.rejects(pending, /timed out/i);
  await server.waitFor(() => server.frames.some((f) => f.type === 'stop_generation'));
  const stop = server.frames.find((f) => f.type === 'stop_generation');
  assert.deepEqual(stop.data, { threadId: 'thread-1' });
  await session.close();
  await server.waitFor(() => server.sockets.size === 0);
  assertOnlyAllowedRequests(server.requests, server);
});

test('server error frame and HTTP failures surface safe errors without further requests', async (t) => {
  const httpServer = await startFakeAlma({
    failures: { 'POST /api/workspaces/resolve-path': { status: 500, error: 'workspace boom' } },
  });
  t.after(() => httpServer.close());
  const sessionA = createAlmaSession({ sessionId: 's-http', cwd: '/work/project', baseUrl: httpServer.url });
  await assert.rejects(
    () => sessionA.prompt({ text: 'hi' }),
    (err) => {
      assert.match(err.message, /HTTP 500/);
      assert.match(err.message, /POST \/api\/workspaces\/resolve-path/);
      assert.match(err.message, /workspace boom/);
      return true;
    }
  );
  assert.equal(httpServer.requests.filter((r) => r.path === '/api/threads').length, 0);
  assert.equal(httpServer.sockets.size, 0);
  assertOnlyAllowedRequests(httpServer.requests, httpServer);

  const frameServer = await startFakeAlma();
  t.after(() => frameServer.close());
  frameServer.onGenerate = (frame, conn) => {
    conn.send({ type: 'error', data: { error: 'bad frame' } });
  };
  const sessionB = createAlmaSession({ sessionId: 's-frame', cwd: '/work/project', baseUrl: frameServer.url });
  await assert.rejects(() => sessionB.prompt({ text: 'hi' }), /Alma rejected the request: bad frame/);
  await sessionA.close();
  await sessionB.close();
  assertOnlyAllowedRequests(frameServer.requests, frameServer);
});

test('generation_stopped not caused by this client still ends the turn as cancelled', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: id + '--m', threadId: id, role: 'assistant', parts: [{ type: 'text', state: 'streaming', text: 'half' }] })));
    conn.send(generationStoppedFrame(id));
    conn.send(threadGenerating(id, false));
  };
  const session = createAlmaSession({ sessionId: 's-stopped', cwd: '/work/project', baseUrl: server.url, timeouts: { idleMs: 2000, requestMs: 500 } });
  const result = await session.prompt({ text: 'hi', onUpdate: () => {} });
  assert.equal(result.stopReason, 'cancelled');
  assert.equal(server.requests.some((r) => r.path === '/api/threads/thread-1/run-status'), true);
  await session.close();
  assertOnlyAllowedRequests(server.requests, server);
});
