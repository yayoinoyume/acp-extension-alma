import test from 'node:test';
import assert from 'node:assert/strict';
import {
  startFakeAlma,
  assertOnlyAllowedRequests,
  chatMessage,
  messageAddedFrame,
  messageUpdatedFrame,
  messageDeltaFrame,
  textDelta,
  threadGenerating,
  generationCompletedFrame,
  generationErrorFrame,
  generationStoppedFrame,
} from './fixtures/fake-alma.mjs';
import { createAlmaSession } from '../../src/alma/index.mjs';

const NATIVE_TOOLS = [
  'Task',
  'TodoWrite',
  'EnterPlanMode',
  'ExitPlanMode',
  'Skill',
  'SlashCommand',
  'Bash',
  'BashOutput',
  'KillShell',
  'Glob',
  'Grep',
  'Read',
  'Edit',
  'Write',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
  'ToolSearch',
];

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('two turns reuse one workspace and thread with deduplicated chunks and no cross-thread leak', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());

  let turn = 0;
  const generateFrames = [];

  server.onGenerate = (frame, conn) => {
    generateFrames.push(frame);
    turn += 1;
    const threadId = frame.data.threadId;
    if (turn === 1) {
      const m1 = threadId + '--m1';
      conn.send(threadGenerating(threadId, true));
      conn.send(messageAddedFrame(chatMessage({ id: 'user-1', threadId, role: 'user', parts: [{ type: 'text', text: 'hello there' }] })));
      conn.send(messageAddedFrame(chatMessage({ id: m1, threadId, role: 'assistant', parts: [{ type: 'text', state: 'streaming', text: 'Hel' }], metadata: { streamEpoch: 'e1', streamSeq: 1 } })));
      conn.send(messageDeltaFrame(threadId, m1, [textDelta(threadId, m1, 'lo ', { seq: 2 })]));
      conn.send(messageDeltaFrame('other-thread', 'other--m', [textDelta('other-thread', 'other--m', 'POLLUTION', { seq: 1 })]));
      conn.send(messageAddedFrame(chatMessage({ id: 'other--m', threadId: 'other-thread', role: 'assistant', parts: [{ type: 'text', text: 'POLLUTION' }] })));
      conn.send(messageUpdatedFrame(chatMessage({ id: 'other--m2', threadId: 'other-thread', role: 'assistant', parts: [{ type: 'text', text: 'POLLUTION' }] })));
      conn.send(threadGenerating('other-thread', true));
      conn.send(threadGenerating('other-thread', false));
      conn.send(generationCompletedFrame('other-thread', { turnEndReason: 'stop' }));
      conn.send(messageUpdatedFrame(chatMessage({ id: m1, threadId, role: 'assistant', parts: [{ type: 'text', state: 'done', text: 'Hello world' }] })));
      conn.send({ type: 'context_usage_update', data: { threadId, usagePercent: 4.2, totalTokens: 42, contextWindow: 1000 } });
      conn.send(generationCompletedFrame(threadId, { assistantMessageId: m1, turnEndReason: 'stop' }));
      conn.send(threadGenerating(threadId, false));
    } else {
      const m2 = threadId + '--m2';
      conn.send(threadGenerating(threadId, true));
      conn.send(messageAddedFrame(chatMessage({ id: m2, threadId, role: 'assistant', parts: [] })));
      conn.send(messageDeltaFrame(threadId, m2, [textDelta(threadId, m2, 'Second ', { seq: 1 })]));
      conn.send(messageDeltaFrame(threadId, m2, [textDelta(threadId, m2, 'reply', { seq: 2 })]));
      conn.send(messageUpdatedFrame(chatMessage({ id: m2, threadId, role: 'assistant', parts: [{ type: 'text', state: 'done', text: 'Second reply' }] })));
      conn.send(generationCompletedFrame(threadId, { assistantMessageId: m2, turnEndReason: 'length' }));
      conn.send(threadGenerating(threadId, false));
    }
  };

  const session = createAlmaSession({ sessionId: 'acp-session-1', cwd: '/work/project-a', baseUrl: server.url });
  const updates1 = [];
  const order = [];
  const result1 = await session.prompt({
    text: 'hello there',
    onUpdate: async (update) => {
      order.push('start');
      updates1.push(update);
      await wait(2);
      order.push('end');
    },
  });
  assert.equal(result1.stopReason, 'end_turn');

  const chunks1 = updates1.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text);
  assert.deepEqual(chunks1, ['Hel', 'lo ', 'world']);
  assert.equal(chunks1.join(''), 'Hello world');
  assert.ok(updates1.every((u) => !JSON.stringify(u).includes('POLLUTION')));
  assert.ok(updates1.every((u) => !('sessionId' in u)));
  assert.deepEqual(updates1.filter((u) => u.sessionUpdate === 'usage_update'), [{ sessionUpdate: 'usage_update', used: 42, size: 1000 }]);
  assert.equal(order.length, updates1.length * 2);
  for (let i = 0; i < order.length; i += 2) {
    assert.equal(order[i], 'start');
    assert.equal(order[i + 1], 'end');
  }

  const resolveRequests = server.requests.filter((r) => r.method === 'POST' && r.path === '/api/workspaces/resolve-path');
  assert.equal(resolveRequests.length, 1);
  assert.deepEqual(resolveRequests[0].body, { path: '/work/project-a' });
  const threadRequests = server.requests.filter((r) => r.method === 'POST' && r.path === '/api/threads');
  assert.equal(threadRequests.length, 1);
  assert.equal(threadRequests[0].body.workspaceId, 'ws-1');
  assert.equal(generateFrames.length, 1);
  assert.equal(generateFrames[0].data.threadId, 'thread-1');
  assert.deepEqual(generateFrames[0].data.tools, NATIVE_TOOLS);
  assert.equal('noTools' in generateFrames[0].data, false);
  assert.equal('enabledMCPServerIds' in generateFrames[0].data, false);
  assert.deepEqual(generateFrames[0].data.userMessage, { role: 'user', parts: [{ type: 'text', text: 'hello there' }] });

  const updates2 = [];
  const result2 = await session.prompt({ text: 'again', onUpdate: (u) => updates2.push(u) });
  assert.equal(result2.stopReason, 'max_tokens');
  const chunks2 = updates2.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text);
  assert.equal(chunks2.join(''), 'Second reply');
  assert.equal(server.requests.filter((r) => r.path === '/api/threads').length, 1);
  assert.equal(server.requests.filter((r) => r.path === '/api/workspaces/resolve-path').length, 1);
  assert.equal(generateFrames.length, 2);
  assert.equal(generateFrames[1].data.threadId, generateFrames[0].data.threadId);
  assert.deepEqual(generateFrames[1].data.tools, NATIVE_TOOLS);
  assert.equal('noTools' in generateFrames[1].data, false);
  assert.equal('enabledMCPServerIds' in generateFrames[1].data, false);

  await session.close();
  assertOnlyAllowedRequests(server.requests, server);
});

test('stop sends stop_generation, resolves cancelled, then a new turn runs without late pollution', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());

  const generateFrames = [];
  const stopFrames = [];
  const conns = [];
  let firstThread = null;
  let firstMessage = null;
  let firstConn = null;
  let turnCount = 0;
  let releaseSecond = null;

  server.onGenerate = (frame, conn) => {
    generateFrames.push(frame);
    conns.push(conn);
    turnCount += 1;
    const threadId = frame.data.threadId;
    if (turnCount === 1) {
      firstThread = threadId;
      firstMessage = threadId + '--m1';
      firstConn = conn;
      server.setThreadStatus(threadId, { busy: true, state: 'running' });
      conn.send(threadGenerating(threadId, true));
      conn.send(messageAddedFrame(chatMessage({ id: firstMessage, threadId, role: 'assistant', parts: [{ type: 'text', state: 'streaming', text: 'partial' }] })));
      conn.send(messageDeltaFrame(threadId, firstMessage, [textDelta(threadId, firstMessage, ' more', { seq: 1 })]));
    } else {
      const m2 = threadId + '--m2';
      server.setThreadStatus(threadId, { busy: true, state: 'running' });
      conn.send(threadGenerating(threadId, true));
      conn.send(messageAddedFrame(chatMessage({ id: m2, threadId, role: 'assistant', parts: [{ type: 'text', state: 'streaming', text: 'fresh ' }] })));
      conn.send(messageDeltaFrame(threadId, m2, [textDelta(threadId, m2, 'start', { seq: 1 })]));
      releaseSecond = () => {
        conn.send(messageDeltaFrame(threadId, m2, [textDelta(threadId, m2, ' answer', { seq: 2 })]));
        conn.send(messageUpdatedFrame(chatMessage({ id: m2, threadId, role: 'assistant', parts: [{ type: 'text', state: 'done', text: 'fresh start answer' }] })));
        server.setThreadStatus(threadId, { busy: false, state: 'done' });
        conn.send(generationCompletedFrame(threadId, { assistantMessageId: m2, turnEndReason: 'stop' }));
        conn.send(threadGenerating(threadId, false));
      };
    }
  };

  server.onStop = (frame, conn) => {
    stopFrames.push(frame);
    server.setThreadStatus(frame.data.threadId, { busy: false, state: 'stopped' });
    conn.send(threadGenerating(firstThread, false));
    conn.send(generationStoppedFrame(firstThread));
  };

  const session = createAlmaSession({
    sessionId: 'acp-session-2',
    cwd: '/work/project-b',
    baseUrl: server.url,
    timeouts: { idleMs: 5000, cancelMs: 1000, requestMs: 1000 },
  });

  const updates1 = [];
  const pending1 = session.prompt({ text: 'long task', onUpdate: (u) => updates1.push(u) });
  await server.waitFor(() => generateFrames.length === 1 && updates1.length >= 2);
  const updatesBeforeCancel = updates1.length;
  const [result1] = await Promise.all([pending1, session.cancel()]);

  assert.equal(result1.stopReason, 'cancelled');
  assert.equal(stopFrames.length, 1);
  assert.equal(stopFrames[0].type, 'stop_generation');
  assert.deepEqual(stopFrames[0].data, { threadId: firstThread });
  assert.equal(updates1.length, updatesBeforeCancel);

  if (firstConn && !firstConn.socket.destroyed) {
    firstConn.send(messageDeltaFrame(firstThread, firstMessage, [textDelta(firstThread, firstMessage, ' LATE', { seq: 2 })]));
  }
  await wait(20);
  assert.equal(updates1.length, updatesBeforeCancel);
  assert.ok(updates1.every((u) => !JSON.stringify(u).includes('LATE')));

  const updates2 = [];
  let settled2 = false;
  const pending2 = session.prompt({ text: 'next', onUpdate: (u) => updates2.push(u) }).then((r) => {
    settled2 = true;
    return r;
  });
  await server.waitFor(() => generateFrames.length === 2);
  await server.waitFor(() => updates2.some((u) => u.sessionUpdate === 'agent_message_chunk' && u.content.text === 'fresh '));
  assert.equal(settled2, false);
  const conn2 = conns[1];
  assert.ok(conn2);
  const statusChecksBefore = server.requests.filter((r) => r.path.endsWith('/run-status')).length;
  conn2.send(generationCompletedFrame(firstThread, { assistantMessageId: firstMessage, turnEndReason: 'length' }));
  conn2.send(generationCompletedFrame(firstThread, { assistantMessageId: undefined, turnEndReason: 'error' }));
  conn2.send(generationErrorFrame(firstThread, 'stale old error'));
  conn2.send(generationStoppedFrame(firstThread));
  conn2.send(threadGenerating(firstThread, false));
  conn2.send(messageDeltaFrame(firstThread, firstMessage, [textDelta(firstThread, firstMessage, ' LATE', { seq: 2 })]));
  await server.waitFor(() => server.requests.filter((r) => r.path.endsWith('/run-status')).length > statusChecksBefore);
  releaseSecond();
  const result2 = await pending2;

  assert.equal(result2.stopReason, 'end_turn');
  const text2 = updates2.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text).join('');
  assert.equal(text2, 'fresh start answer');
  assert.ok(updates2.every((u) => !JSON.stringify(u).includes('LATE')));
  assert.ok(updates2.every((u) => !JSON.stringify(u).includes('stale old error')));
  assert.equal(generateFrames[1].data.threadId, generateFrames[0].data.threadId);
  assert.equal(server.requests.filter((r) => r.path === '/api/threads').length, 1);
  assert.equal(server.requests.filter((r) => r.path === '/api/workspaces/resolve-path').length, 1);
  assert.equal(server.requests.some((r) => r.path === '/api/threads/' + firstThread + '/run-status'), true);
  await session.close();
  assertOnlyAllowedRequests(server.requests, server);
});
