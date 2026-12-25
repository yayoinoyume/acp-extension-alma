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
  assertOnlyAllowedRequests(server.requests);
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
  assertOnlyAllowedRequests(server.requests);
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
  assertOnlyAllowedRequests(server.requests);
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
  await fresh.close();
  assertOnlyAllowedRequests(server.requests);
});
