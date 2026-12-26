import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  startFakeAlma,
  chatMessage,
  messageAddedFrame,
  threadGenerating,
  generationCompletedFrame,
  generationStoppedFrame,
} from './fixtures/fake-alma.mjs';
import { createAlmaBackend } from '../../src/alma/index.mjs';

const MODELS = [
  {
    providerId: 'prov-1',
    providerName: 'Provider 1',
    providerType: 'openai',
    id: 'model-a',
    name: 'Model A',
    capabilities: { reasoning: true, reasoningLevels: ['low', 'medium', 'high'] },
  },
];

const workRoot = path.resolve(process.cwd(), '.work');
const workRootExisted = await fs.access(workRoot).then(() => true, () => false);

async function removeOwnDir(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) await removeOwnDir(target);
    else await fs.unlink(target).catch(() => {});
  }
  await fs.rmdir(dir).catch(() => {});
}

async function makeStateDir(t) {
  await fs.mkdir(workRoot, { recursive: true });
  const dir = await fs.mkdtemp(path.join(workRoot, 'alma-resident-'));
  t.after(async () => {
    await removeOwnDir(dir);
    if (!workRootExisted) await fs.rmdir(workRoot).catch(() => {});
  });
  return dir;
}

function waitFor(check, timeoutMs = 4000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      let value = null;
      try {
        value = check();
      } catch {
        value = null;
      }
      if (value) return resolve(value);
      if (Date.now() - started > timeoutMs) return reject(new Error('waitFor timed out'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function compactionCalls(updates) {
  return updates.filter((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction');
}

function compactionTerminals(updates) {
  return updates.filter(
    (update) =>
      update.sessionUpdate === 'tool_call_update' &&
      update._meta &&
      update._meta.lody &&
      update._meta.lody.activity &&
      update._meta.lody.activity.kind === 'context_compaction'
  );
}

async function openResident(t, options = {}) {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => {
    const threadId = frame.data.threadId;
    const mid = threadId + '--m';
    conn.send(threadGenerating(threadId, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: 'assistant', parts: [{ type: 'text', text: 'ok' }] })));
    conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: 'stop' }));
  };
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: options.sessionId || 'resident-1', cwd: '/work/project-a' });
  const updates = [];
  const notifications = [];
  session.setEventSink({
    update: (update) => updates.push(update),
    notification: (method, params) => notifications.push({ method, params }),
  });
  await session.prompt({ text: 'seed' });
  const threadId = session.getThreadInfo().threadId;
  await waitFor(() => server.sockets.size === 1);
  return { server, session, updates, notifications, threadId };
}

test('an idle compaction becomes a tool call and a completed update through the session sink', async (t) => {
  const { server, session, updates, threadId } = await openResident(t);
  const baseline = updates.length;
  server.broadcast({ type: 'context_compaction_started', data: { threadId, messageCount: 8 } });
  await waitFor(() => compactionCalls(updates.slice(baseline)).length === 1);
  server.broadcast({
    type: 'context_compacted',
    data: { threadId, originalTokens: 51650, compactedTokens: 3400, compactedMessageCount: 8, compactedCount: 2, savedTokens: 48250, success: true },
  });
  await waitFor(() => compactionTerminals(updates.slice(baseline)).length === 1);
  const calls = compactionCalls(updates.slice(baseline));
  const terminals = compactionTerminals(updates.slice(baseline));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].status, 'in_progress');
  assert.deepEqual(calls[0].rawInput, { messageCount: 8 });
  assert.deepEqual(calls[0]._meta, { lody: { activity: { version: 1, kind: 'context_compaction', automatic: true } } });
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0].toolCallId, calls[0].toolCallId);
  assert.equal(terminals[0].status, 'completed');
  assert.equal(terminals[0]._meta.lody.activity.usedTokensBefore, 51650);
  assert.equal(terminals[0]._meta.lody.activity.usedTokensAfter, 3400);
  assert.equal(JSON.stringify(terminals[0].content).includes('saved 48250 tokens'), true);
  await session.close();
});

test('a compaction completion without a started frame is still delivered', async (t) => {
  const { server, session, updates, threadId } = await openResident(t, { sessionId: 'resident-2' });
  const baseline = updates.length;
  server.broadcast({ type: 'context_compacted', data: { threadId, originalTokens: 4000, compactedTokens: 900, compactedMessageCount: 5, success: true } });
  await waitFor(() => compactionTerminals(updates.slice(baseline)).length === 1);
  const terminals = compactionTerminals(updates.slice(baseline));
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0].status, 'completed');
  assert.equal(terminals[0]._meta.lody.activity.usedTokensBefore, 4000);
  assert.equal(terminals[0]._meta.lody.activity.usedTokensAfter, 900);
  const call = updates.slice(baseline).find((update) => update.sessionUpdate === 'tool_call' && update.toolCallId === terminals[0].toolCallId);
  assert.ok(call);
  await session.close();
});

test('a turn reuses the resident socket and handles each compaction frame once', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => {
    const threadId = frame.data.threadId;
    const mid = threadId + '--m';
    conn.send(threadGenerating(threadId, true));
    conn.send({ type: 'context_compaction_started', data: { threadId, messageCount: 6 } });
    conn.send({ type: 'context_compacted', data: { threadId, originalTokens: 1200, compactedTokens: 400, compactedMessageCount: 6, success: true } });
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: 'assistant', parts: [{ type: 'text', text: 'ok' }] })));
    conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: 'stop' }));
  };
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'resident-3', cwd: '/work/project-a' });
  const sinkUpdates = [];
  session.setEventSink({ update: (update) => sinkUpdates.push(update) });
  const turnUpdates = [];
  assert.deepEqual(await session.prompt({ text: 'go', onUpdate: (update) => turnUpdates.push(update) }), { stopReason: 'end_turn' });
  assert.equal(server.sockets.size, 1);
  const all = turnUpdates.concat(sinkUpdates);
  assert.equal(compactionCalls(all).length, 1);
  const terminals = compactionTerminals(all);
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0].status, 'completed');
  assert.equal(terminals[0]._meta.lody.activity.usedTokensBefore, 1200);
  assert.equal(terminals[0]._meta.lody.activity.usedTokensAfter, 400);
  await session.close();
});

test('duplicate compaction frames do not produce a second tool call or terminal update', async (t) => {
  const { server, session, updates, threadId } = await openResident(t, { sessionId: 'resident-4' });
  const baseline = updates.length;
  const started = { type: 'context_compaction_started', data: { threadId, messageCount: 4 } };
  server.broadcast(started);
  server.broadcast(started);
  const compacted = { type: 'context_compacted', data: { threadId, originalTokens: 800, compactedTokens: 200, compactedMessageCount: 4, success: true } };
  server.broadcast(compacted);
  server.broadcast(compacted);
  await waitFor(() => compactionTerminals(updates.slice(baseline)).length >= 1);
  await sleep(150);
  assert.equal(compactionCalls(updates.slice(baseline)).length, 1);
  assert.equal(compactionTerminals(updates.slice(baseline)).length, 1);
  await session.close();
});

test('the resident socket reconnects after a drop and stops reconnecting after close', async (t) => {
  const { server, session, updates, threadId } = await openResident(t, { sessionId: 'resident-5' });
  for (const conn of server.sockets) conn.drop();
  await waitFor(() => server.sockets.size === 0);
  await waitFor(() => server.sockets.size === 1, 8000);
  const baseline = updates.length;
  server.broadcast({ type: 'context_compacted', data: { threadId, originalTokens: 640, compactedTokens: 160, compactedMessageCount: 3, success: true } });
  await waitFor(() => compactionTerminals(updates.slice(baseline)).length === 1);
  await session.close();
  await waitFor(() => server.sockets.size === 0);
  await sleep(1300);
  assert.equal(server.sockets.size, 0);
});

test('activity is event driven and only polls run-status as a slow fallback', async (t) => {
  const { server, session, notifications, threadId } = await openResident(t, { sessionId: 'resident-6' });
  const reads = () => server.requests.filter((request) => request.method === 'GET' && request.path === '/api/threads/' + threadId + '/run-status').length;
  await waitFor(() => reads() >= 1);
  await sleep(300);
  const pollsAfterTurn = reads();
  await sleep(1500);
  assert.equal(reads(), pollsAfterTurn);
  const activities = () => notifications.filter((entry) => entry.method === '_lody/session/activity_update').map((entry) => entry.params);
  const before = activities().length;
  server.broadcast(threadGenerating(threadId, true));
  server.broadcast(threadGenerating(threadId, true));
  server.broadcast(threadGenerating(threadId, true));
  await waitFor(() => activities().some((params) => params.state === 'running'));
  await sleep(150);
  assert.equal(activities().slice(before).filter((params) => params.state === 'running').length, 1);
  server.broadcast(generationStoppedFrame(threadId));
  await waitFor(() => activities().slice(before).some((params) => params.state === 'idle'));
  await sleep(150);
  assert.equal(activities().slice(before).filter((params) => params.state === 'idle').length, 1);
  await session.close();
});
