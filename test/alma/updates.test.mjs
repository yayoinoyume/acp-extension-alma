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
} from './fixtures/fake-alma.mjs';
import { createAlmaSession } from '../../src/alma/index.mjs';

test('maps tool statuses, reasoning chunks and context usage to standard ACP updates', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    const mid = id + '--m';
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId: id, role: 'assistant', parts: [] })));
    conn.send(
      messageDeltaFrame(id, mid, [
        { type: 'part_add', messageId: mid, threadId: id, seq: 1, partIndex: 0, part: { type: 'reasoning', text: '', state: 'streaming' } },
        { type: 'text_append', messageId: mid, threadId: id, seq: 2, partIndex: 0, partType: 'reasoning', text: 'thinking' },
        { type: 'part_add', messageId: mid, threadId: id, seq: 3, partIndex: 1, part: { type: 'tool-Bash', toolCallId: 'call-1', state: 'input-streaming', input: { command: 'ls' } } },
      ])
    );
    conn.send(
      messageDeltaFrame(id, mid, [
        { type: 'tool_output_set', messageId: mid, threadId: id, seq: 4, partIndex: 1, output: { exitCode: 0 }, state: 'output-available' },
      ])
    );
    conn.send({ type: 'context_usage_update', data: { threadId: id, usagePercent: 10, totalTokens: 100, contextWindow: 1000 } });
    conn.send(generationCompletedFrame(id, { assistantMessageId: mid, turnEndReason: 'stop' }));
  };

  const updates = [];
  const session = createAlmaSession({ sessionId: 's-updates', cwd: '/work/project', baseUrl: server.url });
  const result = await session.prompt({ text: 'run', onUpdate: (u) => updates.push(u) });
  assert.equal(result.stopReason, 'end_turn');

  const thought = updates.filter((u) => u.sessionUpdate === 'agent_thought_chunk');
  assert.deepEqual(thought.map((u) => u.content.text), ['thinking']);
  const toolCall = updates.find((u) => u.sessionUpdate === 'tool_call');
  assert.equal(toolCall.toolCallId, 'call-1');
  assert.equal(toolCall.title, 'Bash');
  assert.equal(toolCall.status, 'pending');
  assert.deepEqual(toolCall.rawInput, { command: 'ls' });
  const toolUpdates = updates.filter((u) => u.sessionUpdate === 'tool_call_update');
  assert.deepEqual(toolUpdates, [{ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' }]);
  assert.deepEqual(
    updates.filter((u) => u.sessionUpdate === 'usage_update'),
    [{ sessionUpdate: 'usage_update', used: 100, size: 1000 }]
  );
  assertOnlyAllowedRequests(server.requests);
});

test('final snapshot fills missing suffixed text once and maps refusal reason', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    const mid = id + '--m';
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId: id, role: 'assistant', parts: [{ type: 'text', state: 'streaming', text: 'Hello' }] })));
    conn.send(messageDeltaFrame(id, mid, [textDelta(id, mid, ' world', { seq: 1 })]));
    conn.send(messageUpdatedFrame(chatMessage({ id: mid, threadId: id, role: 'assistant', parts: [{ type: 'text', state: 'done', text: 'Hello world!' }] })));
    conn.send(generationCompletedFrame(id, { assistantMessageId: mid, turnEndReason: 'content-filter' }));
  };

  const updates = [];
  const session = createAlmaSession({ sessionId: 's-snapshot', cwd: '/work/project', baseUrl: server.url });
  const result = await session.prompt({ text: 'hi', onUpdate: (u) => updates.push(u) });
  assert.equal(result.stopReason, 'refusal');
  const chunks = updates.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text);
  assert.deepEqual(chunks, ['Hello', ' world', '!']);
  assert.equal(chunks.join(''), 'Hello world!');
  assertOnlyAllowedRequests(server.requests);
});
