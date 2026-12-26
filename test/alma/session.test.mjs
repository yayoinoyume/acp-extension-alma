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
  generationCompletedFrame,
  generationStoppedFrame,
} from './fixtures/fake-alma.mjs';
import { createAlmaSession, probeAlma } from '../../src/alma/index.mjs';

test('probe and session initialization create no thread and only touch /api/health', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());

  const probe = await probeAlma({ baseUrl: server.url });
  assert.equal(probe.ok, true);
  assert.equal(probe.version, '0.4.3056-fake');

  const session = createAlmaSession({ sessionId: 's-probe', cwd: '/work/project', baseUrl: server.url });
  assert.equal(typeof session.prompt, 'function');
  assert.equal(typeof session.cancel, 'function');
  assert.equal(typeof session.close, 'function');
  assert.deepEqual(server.requests.map((r) => r.method + ' ' + r.path), ['GET /api/health']);
  assert.equal(server.threads.length, 0);
  assert.equal(server.sockets.size, 0);

  await session.cancel();
  await session.close();
  await session.close();
  assertOnlyAllowedRequests(server.requests, server);
});

test('probe rejects when Alma health is not ok', async (t) => {
  const server = await startFakeAlma({ health: { status: 'degraded' } });
  t.after(() => server.close());
  await assert.rejects(() => probeAlma({ baseUrl: server.url }), /health/i);
});

test('close cancels the active turn, closes its websocket and stays idempotent', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());

  let stopped = 0;
  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    const mid = id + '--m';
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId: id, role: 'assistant', parts: [{ type: 'text', state: 'streaming', text: 'x' }] })));
    conn.send(messageDeltaFrame(id, mid, [textDelta(id, mid, 'y', { seq: 1 })]));
  };
  server.onStop = (frame, conn) => {
    stopped += 1;
    conn.send(threadGenerating(frame.data.threadId, false));
    conn.send(generationStoppedFrame(frame.data.threadId));
  };

  const session = createAlmaSession({ sessionId: 's-close', cwd: '/work/project', baseUrl: server.url, timeouts: { idleMs: 5000, cancelMs: 1000 } });
  const pending = session.prompt({ text: 'hi', onUpdate: () => {} });
  await server.waitFor(() => server.frames.some((f) => f.type === 'generate_response'));
  await session.close();

  const result = await pending;
  assert.equal(result.stopReason, 'cancelled');
  assert.equal(stopped, 1);
  await session.close();
  await session.cancel();
  await assert.rejects(() => session.prompt({ text: 'again' }), /closed/i);
  await server.waitFor(() => server.sockets.size === 0);
  assertOnlyAllowedRequests(server.requests, server);
});

test('cancel is idempotent, a no-op when idle, and sends one stop_generation', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());

  const stopFrames = [];
  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: id + '--m', threadId: id, role: 'assistant', parts: [{ type: 'text', state: 'streaming', text: 'a' }] })));
  };
  server.onStop = (frame, conn) => {
    stopFrames.push(frame);
    conn.send(threadGenerating(frame.data.threadId, false));
    conn.send(generationStoppedFrame(frame.data.threadId));
  };

  const session = createAlmaSession({ sessionId: 's-cancel', cwd: '/work/project', baseUrl: server.url, timeouts: { idleMs: 5000, cancelMs: 1000 } });
  await session.cancel();

  const pending = session.prompt({ text: 'hi', onUpdate: () => {} });
  await server.waitFor(() => server.frames.some((f) => f.type === 'generate_response'));
  const cancels = await Promise.all([session.cancel(), session.cancel()]);
  const result = await pending;
  assert.deepEqual(cancels, [undefined, undefined]);
  assert.equal(result.stopReason, 'cancelled');
  assert.equal(stopFrames.length, 1);
  assert.equal(stopFrames[0].type, 'stop_generation');
  assert.deepEqual(stopFrames[0].data, { threadId: 'thread-1' });
  await session.close();
  assertOnlyAllowedRequests(server.requests, server);
});

test('session signal and prompt signal abort cancel the turn; already aborted signal sends nothing', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());

  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: id + '--m', threadId: id, role: 'assistant', parts: [{ type: 'text', state: 'streaming', text: 'a' }] })));
  };
  server.onStop = (frame, conn) => {
    conn.send(threadGenerating(frame.data.threadId, false));
    conn.send(generationStoppedFrame(frame.data.threadId));
  };

  const sessionController = new AbortController();
  const sessionA = createAlmaSession({
    sessionId: 's-signal-a',
    cwd: '/work/project-a',
    baseUrl: server.url,
    signal: sessionController.signal,
    timeouts: { idleMs: 5000, cancelMs: 1000 },
  });
  const pendingA = sessionA.prompt({ text: 'first', onUpdate: () => {} });
  await server.waitFor(() => server.frames.filter((f) => f.type === 'generate_response').length === 1);
  sessionController.abort();
  const resultA = await pendingA;
  assert.equal(resultA.stopReason, 'cancelled');
  assert.equal(server.frames.filter((f) => f.type === 'stop_generation').length, 1);

  const promptController = new AbortController();
  const sessionB = createAlmaSession({
    sessionId: 's-signal-b',
    cwd: '/work/project-b',
    baseUrl: server.url,
    timeouts: { idleMs: 5000, cancelMs: 1000 },
  });
  const pendingB = sessionB.prompt({ text: 'second', signal: promptController.signal, onUpdate: () => {} });
  await server.waitFor(() => server.frames.filter((f) => f.type === 'generate_response').length === 2);
  promptController.abort();
  const resultB = await pendingB;
  assert.equal(resultB.stopReason, 'cancelled');
  assert.equal(server.frames.filter((f) => f.type === 'stop_generation').length, 2);

  const already = new AbortController();
  already.abort();
  const requestCount = server.requests.length;
  const frameCount = server.frames.length;
  const fresh = createAlmaSession({ sessionId: 's-pre-aborted', cwd: '/work/project-c', baseUrl: server.url, signal: already.signal });
  const resultC = await fresh.prompt({ text: 'never sent' });
  assert.equal(resultC.stopReason, 'cancelled');
  assert.equal(server.requests.length, requestCount);
  assert.equal(server.frames.length, frameCount);
  await sessionA.close();
  await sessionB.close();
  await fresh.close();
  assertOnlyAllowedRequests(server.requests, server);
});

test('rejects a thread created in a different workspace and does not cache it', async (t) => {
  const server = await startFakeAlma({ threadOverrides: { workspaceId: 'ws-other' } });
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    const mid = id + '--m';
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId: id, role: 'assistant', parts: [] })));
    conn.send(generationCompletedFrame(id, { assistantMessageId: mid, turnEndReason: 'stop' }));
  };
  const session = createAlmaSession({ sessionId: 's-ws-mismatch', cwd: '/work/project', baseUrl: server.url, timeouts: { requestMs: 500 } });
  await assert.rejects(() => session.prompt({ text: 'first' }), /workspace/i);
  assert.equal(server.sockets.size, 0);
  assert.equal(server.frames.length, 0);
  assert.equal(server.requests.filter((r) => r.path === '/api/threads').length, 1);
  server.state.threadOverrides = null;
  const result = await session.prompt({ text: 'second' });
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(server.requests.filter((r) => r.path === '/api/threads').length, 2);
  assert.equal(server.requests.filter((r) => r.path === '/api/workspaces/resolve-path').length, 2);
  const generateFrames = server.frames.filter((f) => f.type === 'generate_response');
  assert.equal(generateFrames.length, 1);
  assert.equal(generateFrames[0].data.threadId, 'thread-2');
  await session.close();
  assertOnlyAllowedRequests(server.requests, server);
});

test('rejects thread responses with missing or empty workspaceId', async () => {
  for (const overrides of [{ workspaceId: '' }, { workspaceId: undefined }, { workspaceId: null }]) {
    const server = await startFakeAlma({ threadOverrides: overrides });
    try {
      const session = createAlmaSession({ sessionId: 's-ws-empty', cwd: '/work/project', baseUrl: server.url, timeouts: { requestMs: 500 } });
      await assert.rejects(() => session.prompt({ text: 'hi' }), /workspace/i);
      assert.equal(server.sockets.size, 0);
      assert.equal(server.frames.length, 0);
      assertOnlyAllowedRequests(server.requests, server);
    } finally {
      await server.close();
    }
  }
});

test('rejects a concurrent prompt with ALMA_BUSY and completes the first turn', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  let conn = null;
  let mid = null;
  let threadId = null;
  server.onGenerate = (frame, c) => {
    conn = c;
    threadId = frame.data.threadId;
    mid = threadId + '--m';
    c.send(threadGenerating(threadId, true));
    c.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: 'assistant', parts: [] })));
    c.send(messageDeltaFrame(threadId, mid, [textDelta(threadId, mid, 'first reply', { seq: 1 })]));
  };
  const session = createAlmaSession({ sessionId: 's-busy', cwd: '/work/project', baseUrl: server.url, timeouts: { idleMs: 2000, requestMs: 500 } });
  const updates = [];
  const pending = session.prompt({ text: 'first', onUpdate: (u) => updates.push(u) });
  await server.waitFor(() => conn && updates.length >= 1);
  await assert.rejects(
    () => session.prompt({ text: 'second' }),
    (err) => err.code === 'ALMA_BUSY'
  );
  assert.equal(server.frames.filter((f) => f.type === 'generate_response').length, 1);
  conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: 'stop' }));
  const result = await pending;
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(updates.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text).join(''), 'first reply');
  await session.close();
  assertOnlyAllowedRequests(server.requests, server);
});

test('cancel during resolve-path resolves cancelled without creating a thread or websocket', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  const gate = server.hold('POST /api/workspaces/resolve-path');
  const session = createAlmaSession({ sessionId: 's-hold-resolve', cwd: '/work/project', baseUrl: server.url, timeouts: { requestMs: 2000, idleMs: 2000, cancelMs: 100 } });
  const pending = session.prompt({ text: 'hi' });
  await server.waitFor(() => server.requests.some((r) => r.path === '/api/workspaces/resolve-path'));
  await session.cancel();
  const result = await pending;
  gate.release();
  assert.equal(result.stopReason, 'cancelled');
  assert.equal(server.threads.length, 0);
  assert.equal(server.sockets.size, 0);
  assert.equal(server.frames.length, 0);
  await session.close();
  assertOnlyAllowedRequests(server.requests, server);
});

test('cancel during thread creation resolves cancelled without opening a websocket or sending a message', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  const gate = server.hold('POST /api/threads');
  const session = createAlmaSession({ sessionId: 's-hold-thread', cwd: '/work/project', baseUrl: server.url, timeouts: { requestMs: 2000, idleMs: 2000, cancelMs: 100 } });
  const pending = session.prompt({ text: 'hi' });
  await server.waitFor(() => server.requests.some((r) => r.path === '/api/threads'));
  await session.cancel();
  const result = await pending;
  gate.release();
  assert.equal(result.stopReason, 'cancelled');
  assert.equal(server.sockets.size, 0);
  assert.equal(server.frames.length, 0);
  assert.equal(server.requests.filter((r) => r.path === '/api/threads').length, 1);
  await session.close();
  assertOnlyAllowedRequests(server.requests, server);
});

test('refuses to reuse a thread when a stop was not confirmed until the thread is idle', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  const generateFrames = [];
  let turnCount = 0;
  server.onGenerate = (frame, c) => {
    generateFrames.push(frame);
    turnCount += 1;
    const id = frame.data.threadId;
    const mid = id + '--m' + turnCount;
    server.setThreadStatus(id, { busy: true, state: 'running' });
    c.send(threadGenerating(id, true));
    c.send(messageAddedFrame(chatMessage({ id: mid, threadId: id, role: 'assistant', parts: [] })));
    if (turnCount > 1) {
      server.setThreadStatus(id, { busy: false, state: 'done' });
      c.send(generationCompletedFrame(id, { assistantMessageId: mid, turnEndReason: 'stop' }));
    }
  };
  const session = createAlmaSession({
    sessionId: 's-unconfirmed',
    cwd: '/work/project',
    baseUrl: server.url,
    timeouts: { idleMs: 5000, cancelMs: 80, requestMs: 500 },
  });
  const pending1 = session.prompt({ text: 'first' });
  await server.waitFor(() => generateFrames.length === 1);
  const [result1] = await Promise.all([pending1, session.cancel()]);
  assert.equal(result1.stopReason, 'cancelled');
  assert.equal(server.frames.filter((f) => f.type === 'stop_generation').length, 1);
  server.setThreadStatus('thread-1', { busy: true, state: 'running' });
  await assert.rejects(
    () => session.prompt({ text: 'too soon' }),
    (err) => err.code === 'ALMA_UNCERTAIN_STOP'
  );
  assert.equal(generateFrames.length, 1);
  assert.equal(server.frames.filter((f) => f.type === 'generate_response').length, 1);
  server.state.failures['GET /api/threads/thread-1/run-status'] = { status: 500, error: 'state boom' };
  await assert.rejects(
    () => session.prompt({ text: 'check will fail' }),
    (err) => err.code === 'ALMA_UNCERTAIN_STOP'
  );
  delete server.state.failures['GET /api/threads/thread-1/run-status'];
  assert.equal(generateFrames.length, 1);
  server.setThreadStatus('thread-1', { busy: false, state: 'done' });
  const result2 = await session.prompt({ text: 'ok now' });
  assert.equal(result2.stopReason, 'end_turn');
  assert.equal(generateFrames.length, 2);
  assert.equal(server.requests.filter((r) => r.path === '/api/threads/thread-1/run-status').length >= 2, true);
  await session.close();
  assertOnlyAllowedRequests(server.requests, server);
});
