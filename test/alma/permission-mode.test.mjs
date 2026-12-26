import test from 'node:test';
import assert from 'node:assert/strict';
import {
  startFakeAlma,
  chatMessage,
  messageDeltaFrame,
  threadGenerating,
  generationCompletedFrame,
} from './fixtures/fake-alma.mjs';

import { createAlmaSession } from '../../src/alma/index.mjs';

function simpleTurn(frame, conn) {
  const threadId = frame.data.threadId;
  const mid = threadId + '--m';
  conn.send(threadGenerating(threadId, true));
  conn.send({
    type: 'message_added',
    data: chatMessage({ id: mid, threadId, role: 'assistant', parts: [] }),
  });
  return { threadId, mid };
}

function approvalPosts(server) {
  return server.requests.filter((r) => r.method === 'POST' && r.path === '/api/handoff/tool-approvals');
}

async function runApprovalTurn(mode, requestPermission) {
  const server = await startFakeAlma();
  let current = null;
  server.onGenerate = (frame, conn) => {
    const { threadId, mid } = simpleTurn(frame, conn);
    current = { conn, threadId, mid };
    server.state.approvals.push({
      requestId: 'req-' + mode,
      threadId,
      title: 'Allow Bash Command?',
      message: 'Command: echo hi',
      source: 'bash',
      metadata: { toolCallId: 'call-' + mode, command: 'echo hi' },
    });
  };
  server.state.onApprovalResponse = () => {
    const { conn, threadId, mid } = current;
    conn.send(messageDeltaFrame(threadId, mid, [{ type: 'text_append', messageId: mid, threadId, seq: 1, partIndex: 0, partType: 'text', text: 'approved' }]));
    server.setThreadStatus(threadId, { busy: false, state: 'done' });
    conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: 'stop' }));
  };
  const seen = [];
  const updates = [];
  const session = createAlmaSession({
    sessionId: 's-perm-' + mode,
    cwd: '/work/project',
    baseUrl: server.url,
    getPermissionMode: () => mode,
  });
  const result = await session.prompt({
    text: 'run',
    onUpdate: (u) => updates.push(u),
    requestPermission: async (request) => {
      seen.push(request.requestId);
      return requestPermission;
    },
  });
  await session.close();
  return { server, result, seen, updates };
}

test('auto permission mode answers allow_once without a session/request_permission round trip', async (t) => {
  const { server, result, seen, updates } = await runApprovalTurn('auto', false);
  t.after(() => server.close());
  assert.equal(result.stopReason, 'end_turn');
  assert.deepEqual(seen, []);
  const posts = approvalPosts(server);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, { requestId: 'req-auto', response: { action: 'allow_once' } });
  const autoUpdate = updates.find((u) => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'call-auto' && u.status === 'completed');
  assert.ok(autoUpdate);
  assert.match(autoUpdate.content[0].content.text, /auto/i);
});

test('ask permission mode still asks the client and maps denial to deny', async (t) => {
  const { server, result, seen, updates } = await runApprovalTurn('ask', false);
  t.after(() => server.close());
  assert.equal(result.stopReason, 'end_turn');
  assert.deepEqual(seen, ['req-ask']);
  const posts = approvalPosts(server);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, { requestId: 'req-ask', response: { action: 'deny' } });
  assert.equal(updates.some((u) => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'call-ask'), false);
});
