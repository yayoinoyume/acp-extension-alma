import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  startFakeAlma,
  chatMessage,
  messageAddedFrame,
  messageUpdatedFrame,
  messageDeltaFrame,
  threadGenerating,
  generationCompletedFrame,
} from './fixtures/fake-alma.mjs';
import { createAlmaSession, createAlmaBackend } from '../../src/alma/index.mjs';

const workRoot = path.resolve(process.cwd(), '.work');

const REAL_ERROR_TEXT =
  'AI_InvalidToolInputError: Invalid input for tool Task: AI_TypeValidationError: Type validation failed: Value: {"description":"子代理甲打招呼","prompt":"...","max_steps":10}.';

const failedTaskPart = {
  type: 'tool-Task',
  toolCallId: 'call-fail',
  state: 'output-error',
  errorText: REAL_ERROR_TEXT,
  rawInput: { description: '子代理甲打招呼', prompt: '...', max_steps: 10 },
};

async function makeStateDir(t) {
  await fs.mkdir(workRoot, { recursive: true });
  const dir = await fs.mkdtemp(path.join(workRoot, 'alma-task-status-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function recordName(sessionId) {
  return crypto.createHash('sha256').update(sessionId).digest('hex') + '.json';
}

test('an output-error Task part ends with task status failed and an error summary', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    const mid = id + '--m';
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId: id, role: 'assistant', parts: [{ type: 'text', text: '好的' }] })));
    conn.send(
      messageDeltaFrame(id, mid, [
        { type: 'part_add', messageId: mid, threadId: id, seq: 1, partIndex: 1, part: { type: 'tool-Task', toolCallId: 'call-fail', state: 'input-streaming' } },
        { type: 'part_update', messageId: mid, threadId: id, seq: 2, partIndex: 1, toolCallId: 'call-fail', updates: { state: 'output-error', errorText: REAL_ERROR_TEXT } },
      ])
    );
    conn.send(messageUpdatedFrame(chatMessage({ id: mid, threadId: id, role: 'assistant', parts: [{ type: 'text', text: '好的' }, failedTaskPart] })));
    conn.send(generationCompletedFrame(id, { assistantMessageId: mid, turnEndReason: 'stop' }));
  };
  const updates = [];
  const session = createAlmaSession({ sessionId: 's-task-status', cwd: '/work/project', baseUrl: server.url });
  const result = await session.prompt({ text: 'go', onUpdate: (u) => updates.push(u) });
  assert.equal(result.stopReason, 'end_turn');
  const taskUpdates = updates.filter((u) => u._meta && u._meta.lody && u._meta.lody.task && u._meta.lody.task.taskId === 'call-fail');
  assert.ok(taskUpdates.length > 0);
  const last = taskUpdates[taskUpdates.length - 1];
  assert.equal(last._meta.lody.task.status, 'failed');
  assert.match(last._meta.lody.task.error, /AI_InvalidToolInputError/);
  assert.equal(last._meta.lody.task.description, '子代理甲打招呼');
  await session.close();
});

test('a stored output-error Task part replays as failed task metadata', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    const mid = id + '--m';
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId: id, role: 'assistant', parts: [{ type: 'text', text: 'seed' }] })));
    conn.send(generationCompletedFrame(id, { assistantMessageId: mid, turnEndReason: 'stop' }));
  };
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'task-replay', cwd: '/work/project-a' });
  await session.prompt({ text: 'seed' });
  await session.close();
  const thread = server.threads.find((item) => item.id === 'thread-1');
  server.addMessage('thread-1', { id: 'u1', role: 'user', parts: [{ type: 'text', text: '开子代理' }] });
  server.addMessage('thread-1', { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: '好的' }, failedTaskPart] });
  thread.metadata.activePath = ['u1', 'a1'];
  const history = await backend.readSessionHistory({ sessionId: 'task-replay' });
  const toolCall = history.updates.find((u) => u.sessionUpdate === 'tool_call' && u.toolCallId === 'call-fail');
  assert.ok(toolCall);
  assert.equal(toolCall.status, 'failed');
  assert.equal(toolCall._meta.lody.task.status, 'failed');
  assert.match(toolCall._meta.lody.task.error, /AI_InvalidToolInputError/);
  assert.equal(toolCall.rawInput.description, '子代理甲打招呼');
});
