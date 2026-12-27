import test from 'node:test';
import assert from 'node:assert/strict';
import { createSteerRegistry, parseServerSteerTime, normalizeServerSteerId } from '../../src/alma/steering.mjs';
import { createSubagentRegistry, subagentSupport } from '../../src/alma/subagents.mjs';
import { filterNativeToolFields, buildSteerFrame, steerRefusal, createAlmaSession } from '../../src/alma/session.mjs';

const THREAD = 'thread-1';

function row(id, steeringState = 'queued') {
  return { id: THREAD + '--' + id, threadId: THREAD, metadata: { steering: true, steeringState } };
}

test('steer registry matches server rows to steers first-in-first-out and ignores duplicate rows', () => {
  const registry = createSteerRegistry();
  registry.register('s1');
  registry.register('s2');
  registry.markSent('s1', 1000);
  registry.markSent('s2', 1010);

  const first = registry.observeRow(row('user-steer-1100'));
  assert.deepEqual(first, { steerId: 's1', serverId: 'thread-1--user-steer-1100', state: 'queued' });
  assert.deepEqual(registry.observeRow(row('user-steer-1100')), null);
  const second = registry.observeRow(row('user-steer-1200'));
  assert.equal(second.steerId, 's2');
  assert.equal(registry.get('s1').serverId, 'thread-1--user-steer-1100');
  assert.equal(registry.get('s2').serverId, 'thread-1--user-steer-1200');
});

test('identical adjacent steer text stays settled per steerId because matching never uses text', () => {
  const registry = createSteerRegistry();
  registry.register('a');
  registry.register('b');
  registry.markSent('a', 1000);
  registry.markSent('b', 1005);
  const rows = [row('user-steer-1051'), row('user-steer-1051'), row('user-steer-1052')];
  const matched = rows.map((item) => registry.observeRow(item));
  assert.equal(matched[0].steerId, 'a');
  assert.equal(matched[1], null);
  assert.equal(matched[2].steerId, 'b');
});

test('delivered settles applied exactly once and a late replay cannot settle an unknown row', () => {
  const registry = createSteerRegistry();
  registry.register('s1');
  registry.markSent('s1', 1000);
  registry.observeRow(row('user-steer-1100'));

  const applied = registry.observeState({ id: THREAD + '--user-steer-1100', metadata: { steering: true, steeringState: 'delivered' } });
  assert.deepEqual(applied, { steerId: 's1', state: 'applied' });
  assert.equal(registry.observeState({ id: THREAD + '--user-steer-1100', metadata: { steering: true, steeringState: 'delivered' } }), null);
  assert.equal(registry.get('s1').state, 'applied');

  registry.register('s2');
  registry.markSent('s2', 5000);
  assert.equal(registry.observeState({ id: THREAD + '--user-steer-1100', metadata: { steering: true, steeringState: 'dropped' } }), null);
  assert.equal(registry.get('s2').state, 'sent');
});

test('a dropped row settles failed with the dropped reason', () => {
  const registry = createSteerRegistry();
  registry.register('s1');
  registry.markSent('s1', 1000);
  registry.observeRow(row('user-steer-1100'));
  const dropped = registry.observeState({ id: THREAD + '--user-steer-1100', metadata: { steering: true, steeringState: 'dropped' } });
  assert.deepEqual(dropped, { steerId: 's1', state: 'failed' });
  assert.equal(registry.get('s1').reason, 'dropped');
});

test('a replay row older than the send moment is not matched to a fresh steer', () => {
  const registry = createSteerRegistry();
  registry.register('s1');
  registry.markSent('s1', 9000);
  assert.equal(registry.observeRow(row('user-steer-1500')), null);
  assert.equal(registry.get('s1').state, 'sent');
  assert.equal(registry.observeRow(row('user-steer-9100')).steerId, 's1');
});

test('failAll settles pending, sent and queued steers as failed and leaves applied alone', () => {
  const registry = createSteerRegistry();
  registry.register('done');
  registry.register('sent');
  registry.register('queued');
  registry.register('pending');
  registry.markSent('done', 1000);
  registry.markSent('sent', 1000);
  registry.markSent('queued', 1000);
  registry.observeRow(row('user-steer-1001'));
  registry.observeState({ id: THREAD + '--user-steer-1001', metadata: { steering: true, steeringState: 'delivered' } });
  registry.observeRow(row('user-steer-1002'));

  const failed = registry.failAll('turn-ended');
  assert.deepEqual(failed.sort(), ['pending', 'queued', 'sent']);
  assert.equal(registry.get('done').state, 'applied');
  assert.equal(registry.get('sent').reason, 'turn-ended');
  assert.equal(registry.get('queued').reason, 'turn-ended');
});

test('duplicate steer registration is rejected', () => {
  const registry = createSteerRegistry();
  registry.register('s1');
  assert.throws(() => registry.register('s1'), (err) => err.code === 'ALMA_INVALID_ARGUMENT');
});

test('server steer ids normalise through the thread prefix and expose their epoch millis', () => {
  assert.equal(normalizeServerSteerId(THREAD, 'user-steer-42'), THREAD + '--user-steer-42');
  assert.equal(normalizeServerSteerId(THREAD, THREAD + '--user-steer-42'), THREAD + '--user-steer-42');
  assert.equal(normalizeServerSteerId('other', 'other--user-steer-42'), 'other--user-steer-42');
  assert.equal(normalizeServerSteerId('other', THREAD + '--user-steer-42'), null);
  assert.equal(normalizeServerSteerId(null, 'user-steer-42'), null);
  assert.equal(parseServerSteerTime(THREAD + '--user-steer-1712'), 1712);
  assert.equal(parseServerSteerTime(THREAD + '--user-steer-x'), null);
});

test('native tool fields keep only the four Alma fields and never carry model or thread', () => {
  const accepted = filterNativeToolFields({ noTools: false, tools: ['Bash'], enabledMCPServerIds: ['mcp-1'], readOnly: false });
  assert.deepEqual(accepted.fields, { noTools: false, tools: ['Bash'], enabledMCPServerIds: ['mcp-1'], readOnly: false });
  assert.deepEqual(accepted.rejected, []);

  const filtered = filterNativeToolFields({
    noTools: false,
    tools: ['Bash'],
    model: 'provider:model',
    threadId: 'other-thread',
    userMessage: { role: 'user', parts: [] },
    reasoningEffort: 'high',
  });
  assert.deepEqual(filtered.fields, { noTools: false, tools: ['Bash'] });
  assert.deepEqual(filtered.rejected.sort(), ['model', 'reasoningEffort', 'threadId', 'userMessage']);
});

test('native tool fields validate their types and default to noTools when nothing is granted', () => {
  assert.deepEqual(filterNativeToolFields({}).fields, { noTools: true });
  assert.deepEqual(filterNativeToolFields(undefined).fields, { noTools: true });
  assert.throws(() => filterNativeToolFields({ noTools: 'yes' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => filterNativeToolFields({ tools: 'Bash' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => filterNativeToolFields({ tools: ['Bash', 3] }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => filterNativeToolFields({ enabledMCPServerIds: [null] }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => filterNativeToolFields({ readOnly: 1 }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => filterNativeToolFields([]), (err) => err.code === 'ALMA_INVALID_PARAMS');
});

test('native tool fields keep empty lists untouched and never add readOnly on their own', () => {
  const kept = filterNativeToolFields({ noTools: false, tools: ['Bash', 'Read'], enabledMCPServerIds: [] });
  assert.deepEqual(kept.fields, { noTools: false, tools: ['Bash', 'Read'], enabledMCPServerIds: [] });
  assert.deepEqual(kept.rejected, []);
  const explicitOn = filterNativeToolFields({ noTools: false, tools: ['Bash'], readOnly: true });
  assert.deepEqual(explicitOn.fields, { noTools: false, tools: ['Bash'], readOnly: true });
  const explicitOff = filterNativeToolFields({ tools: ['Bash'], readOnly: false });
  assert.deepEqual(explicitOff.fields, { noTools: false, tools: ['Bash'], readOnly: false });
  assert.deepEqual(filterNativeToolFields({ enabledMCPServerIds: [] }).fields, { noTools: false, enabledMCPServerIds: [] });
  assert.equal('readOnly' in filterNativeToolFields({ tools: ['Bash'] }).fields, false);
});

test('the steer frame carries the thread, the live model and the user message only', () => {
  const frame = buildSteerFrame({ threadId: THREAD, model: 'provider:model', parts: [{ type: 'text', text: 'stop that' }] });
  assert.deepEqual(frame, {
    type: 'steer_generation',
    data: { threadId: THREAD, model: 'provider:model', userMessage: { role: 'user', parts: [{ type: 'text', text: 'stop that' }] } },
  });
  assert.deepEqual(buildSteerFrame({ threadId: THREAD, model: null, parts: [{ type: 'text', text: 'x' }] }).data.userMessage.parts, [{ type: 'text', text: 'x' }]);
  assert.equal('model' in buildSteerFrame({ threadId: THREAD, model: null, parts: [{ type: 'text', text: 'x' }] }).data, false);
  assert.throws(() => buildSteerFrame({ threadId: '', model: 'm', parts: [] }), (err) => err.code === 'ALMA_INVALID_ARGUMENT');
  assert.throws(() => buildSteerFrame({ threadId: THREAD, model: 'm', parts: [{ text: 'x' }] }), (err) => err.code === 'ALMA_INVALID_PARAMS');
});

test('steering is refused without a confirmed live turn', () => {
  assert.equal(steerRefusal(null), 'no-active-turn');
  assert.equal(steerRefusal({ settled: true }), 'turn-settled');
  assert.equal(steerRefusal({ settled: false, cancelRequested: true }), 'turn-cancelled');
  assert.equal(steerRefusal({ settled: false, cancelRequested: false, sent: false }), 'turn-not-sent');
  assert.equal(steerRefusal({ settled: false, cancelRequested: false, sent: true, generating: false }), 'turn-ended');
  assert.equal(steerRefusal({ settled: false, cancelRequested: false, sent: true, activityState: 'idle' }), 'turn-ended');
  assert.equal(steerRefusal({ settled: false, cancelRequested: false, sent: true, pendingTerminal: { kind: 'completed' } }), 'turn-ending');
  assert.equal(steerRefusal({ settled: false, cancelRequested: false, sent: true, terminalCheck: true }), 'turn-ending');
  assert.equal(steerRefusal({ settled: false, cancelRequested: false, sent: true }), null);
});

test('a confirmed terminal keeps a real error apart from a user stop', async () => {
  const { classifyTerminal } = await import('../../src/alma/session.mjs');
  assert.equal(typeof classifyTerminal, 'function');
  assert.deepEqual(classifyTerminal({ cancelRequested: true }, { kind: 'stopped', data: {} }), { outcome: 'cancelled' });
  assert.deepEqual(classifyTerminal({ cancelRequested: true }, { kind: 'completed', data: { turnEndReason: 'stopped' } }), { outcome: 'cancelled' });
  assert.deepEqual(classifyTerminal({ cancelRequested: true }, { kind: 'completed', data: { turnEndReason: 'aborted' } }), { outcome: 'cancelled' });
  const errorAfterStop = classifyTerminal({ cancelRequested: true }, { kind: 'error', data: { error: 'provider exploded' } });
  assert.equal(errorAfterStop.outcome, 'error');
  assert.equal(errorAfterStop.message, 'provider exploded');
  assert.equal(classifyTerminal({ cancelRequested: false }, { kind: 'completed', data: { turnEndReason: 'error' } }).outcome, 'error');
  assert.deepEqual(classifyTerminal({ cancelRequested: false }, { kind: 'completed', data: { turnEndReason: 'length' } }), { outcome: 'completed', stopReason: 'max_tokens' });
  assert.deepEqual(classifyTerminal({ cancelRequested: false }, { kind: 'completed', data: {} }), { outcome: 'completed', stopReason: 'end_turn' });
  assert.equal(classifyTerminal({ cancelRequested: false }, null), null);
});

test('the native tool handoff closes exactly once even after repeated exits', async () => {
  const { closeHandoffValue } = await import('../../src/alma/session.mjs');
  assert.equal(typeof closeHandoffValue, 'function');
  let closes = 0;
  const handle = { fields: {}, close: async () => { closes += 1; } };
  await closeHandoffValue(handle);
  await closeHandoffValue(handle);
  await Promise.all([closeHandoffValue(handle), closeHandoffValue(handle)]);
  await closeHandoffValue(undefined);
  await closeHandoffValue({});
  assert.equal(closes, 1);
});

test('subagent registry keeps real task ids, hierarchy and incremental seq dedupe', () => {
  const registry = createSubagentRegistry();
  registry.setThread(THREAD);
  const added = registry.observeAdded({
    context: { taskId: 'task-a', threadId: THREAD, parentToolCallId: 'call-parent', subagentMessageId: 'msg-a', model: 'provider:model' },
    message: { id: 'msg-a', role: 'assistant', parts: [] },
  });
  assert.equal(added.fresh, true);
  assert.equal(added.task.parentToolCallId, 'call-parent');
  assert.equal(added.task.modelId, 'provider:model');
  assert.equal(registry.observeAdded({ context: { taskId: 'task-a', threadId: THREAD, subagentMessageId: 'msg-a' }, message: {} }).fresh, false);

  const deltas = [
    { seq: 3, type: 'text_append', text: 'c' },
    { seq: 1, type: 'text_append', text: 'a' },
    { seq: 3, type: 'text_append', text: 'c' },
    { seq: 2, type: 'text_append', text: 'b' },
  ];
  assert.deepEqual(registry.acceptDeltas('msg-a', deltas).map((d) => d.seq), [1, 2, 3]);
  assert.deepEqual(registry.acceptDeltas('msg-a', deltas), []);
  assert.equal(registry.acceptDeltas('msg-a', [{ type: 'text_append', text: 'no-seq' }]).length, 1);
});

test('subagent terminal states close exactly once and only for owned tasks', () => {
  const registry = createSubagentRegistry();
  registry.setThread(THREAD);
  registry.observeAdded({ context: { taskId: 'task-a', threadId: THREAD, subagentMessageId: 'msg-a' }, message: {} });
  registry.observeAdded({ context: { taskId: 'task-b', threadId: 'thread-2', subagentMessageId: 'msg-b' }, message: {} });

  assert.equal(registry.owns('task-a'), true);
  assert.equal(registry.owns('task-b'), false);
  assert.equal(registry.owns('missing'), false);

  assert.equal(registry.close('task-b', 'cancelled', 'not-owned'), false);
  assert.equal(registry.close('task-a', 'completed'), true);
  assert.equal(registry.close('task-a', 'failed'), false);
  assert.equal(registry.get('task-a').state, 'completed');
  assert.equal(registry.get('task-b').state, 'running');
});

test('failed subagents hand back their open tool calls so the stream can close them', () => {
  const registry = createSubagentRegistry();
  registry.setThread(THREAD);
  registry.observeAdded({ context: { taskId: 'task-a', threadId: THREAD, subagentMessageId: 'msg-a' }, message: {} });
  registry.observeTool('task-a', 'call-1', 'in_progress');
  registry.observeTool('task-a', 'call-2', 'pending');
  assert.equal(registry.observeTool('task-a', 'call-2', 'pending').changed, false);
  registry.observeTool('task-a', 'call-1', 'completed');
  assert.deepEqual(registry.openTools('task-a'), ['call-2']);

  assert.equal(registry.close('task-a', 'failed', 'generation-error'), true);
  assert.deepEqual(registry.openTools('task-a'), []);
  assert.equal(registry.get('task-a').state, 'failed');
});

test('closeAll closes every running subagent and leaves finished ones untouched', () => {
  const registry = createSubagentRegistry();
  registry.setThread(THREAD);
  registry.observeAdded({ context: { taskId: 'task-a', threadId: THREAD, subagentMessageId: 'msg-a' }, message: {} });
  registry.observeAdded({ context: { taskId: 'task-c', threadId: THREAD, subagentMessageId: 'msg-c' }, message: {} });
  registry.close('task-c', 'completed');
  registry.observeAdded({ context: { taskId: 'task-d', threadId: 'thread-2', subagentMessageId: 'msg-d' }, message: {} });

  assert.deepEqual(registry.closeAll('failed', 'turn-error'), ['task-a']);
  assert.equal(registry.get('task-a').state, 'failed');
  assert.equal(registry.get('task-c').state, 'completed');
  assert.equal(registry.get('task-d').state, 'running');
});

test('subagent support flags reflect what this Alma build really provides', () => {
  assert.deepEqual(subagentSupport(), { stream: ['text', 'thought', 'tool'], progress: false, outputRead: 'final_tail', cancel: true });
});

test('subagent completion closes the task and marks it failed when the final parts errored', () => {
  const registry = createSubagentRegistry();
  registry.setThread(THREAD);
  registry.observeAdded({ context: { taskId: 'task-a', threadId: THREAD, subagentMessageId: 'msg-a' }, message: {} });
  const completed = registry.observeCompleted({ context: { taskId: 'task-a', threadId: THREAD, subagentMessageId: 'msg-a' }, finalMessage: { id: 'msg-a', parts: [{ type: 'tool-Bash', state: 'output-error', errorText: 'boom' }] } });
  assert.equal(completed.closed, true);
  assert.equal(completed.task.state, 'failed');
  assert.equal(completed.task.reason, 'subagent-error');
  assert.equal(registry.observeCompleted({ context: { taskId: 'task-a', threadId: THREAD, subagentMessageId: 'msg-a' }, finalMessage: { parts: [] } }).closed, false);
  assert.equal(registry.observeCompleted({ context: { taskId: 'missing', threadId: THREAD }, finalMessage: { parts: [] } }).closed, false);
});

test('a real session refuses steering and subagent cancellation without a running turn', async () => {
  const session = createAlmaSession({ sessionId: 'lody-turn-smoke', cwd: process.cwd() });
  assert.deepEqual(await session.steer({ steerId: 's-1', parts: [{ type: 'text', text: 'stop' }] }), { outcome: 'failed', reason: 'no-active-turn' });
  await assert.rejects(session.steer({ steerId: 's-2', blocks: [] }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(session.steer({ parts: [] }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(session.cancelSubagent({ taskId: 'task-a' }), (err) => err.code === 'ALMA_NOT_FOUND');
  await session.close();
});


test('subagent tools resolve partIndex-only output deltas and close on success', () => {
  const registry = createSubagentRegistry();
  registry.setThread(THREAD);
  assert.equal(typeof registry.observeToolPart, 'function');
  assert.equal(typeof registry.observeToolDelta, 'function');
  registry.observeAdded({
    context: { taskId: 'task-a', threadId: THREAD, subagentMessageId: 'msg-a' },
    message: { id: 'msg-a', role: 'assistant', parts: [{ type: 'tool-Bash', toolCallId: 'call-1', state: 'input-available' }] },
  });
  const registered = registry.observeToolPart('task-a', 'msg-a', 0, { type: 'tool-Bash', toolCallId: 'call-1', state: 'input-available' });
  assert.equal(registered.toolCallId, 'call-1');
  const completed = registry.observeToolDelta('task-a', 'msg-a', { type: 'tool_output_set', partIndex: 0, state: 'output-available', output: { stdout: 'ok' } });
  assert.equal(completed.toolCallId, 'call-1');
  assert.equal(completed.status, 'completed');
  assert.equal(completed.changed, true);
  assert.deepEqual(completed.output, { stdout: 'ok' });
  assert.deepEqual(registry.openTools('task-a'), []);
});

test('subagent tools close as failed from a partIndex-only error delta', () => {
  const registry = createSubagentRegistry();
  registry.setThread(THREAD);
  registry.observeAdded({ context: { taskId: 'task-a', threadId: THREAD, subagentMessageId: 'msg-a' }, message: {} });
  registry.observeToolPart('task-a', 'msg-a', 1, { type: 'tool-Bash', toolCallId: 'call-2', state: 'input-available' });
  const failed = registry.observeToolDelta('task-a', 'msg-a', { type: 'tool_output_set', partIndex: 1, state: 'output-error', errorText: 'boom' });
  assert.equal(failed.toolCallId, 'call-2');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.errorText, 'boom');
  assert.deepEqual(registry.openTools('task-a'), []);
});

test('the same part index resolves per task and per subagent message', () => {
  const registry = createSubagentRegistry();
  registry.setThread(THREAD);
  registry.observeAdded({ context: { taskId: 'task-a', threadId: THREAD, subagentMessageId: 'msg-a' }, message: {} });
  registry.observeAdded({ context: { taskId: 'task-b', threadId: THREAD, subagentMessageId: 'msg-b' }, message: {} });
  registry.observeToolPart('task-a', 'msg-a', 0, { type: 'tool-Bash', toolCallId: 'call-a' });
  registry.observeToolPart('task-a', 'msg-a-2', 0, { type: 'tool-Bash', toolCallId: 'call-a-2' });
  registry.observeToolPart('task-b', 'msg-b', 0, { type: 'tool-Bash', toolCallId: 'call-b' });
  assert.equal(registry.observeToolDelta('task-a', 'msg-a', { type: 'tool_output_set', partIndex: 0, state: 'output-available' }).toolCallId, 'call-a');
  assert.equal(registry.observeToolDelta('task-a', 'msg-a-2', { type: 'tool_output_set', partIndex: 0, state: 'output-available' }).toolCallId, 'call-a-2');
  assert.equal(registry.observeToolDelta('task-b', 'msg-b', { type: 'tool_output_set', partIndex: 0, state: 'output-available' }).toolCallId, 'call-b');
  assert.deepEqual(registry.openTools('task-a'), []);
  assert.deepEqual(registry.openTools('task-b'), []);
});

test('duplicate partIndex-only frames stay silent and unknown positions stay unknown', () => {
  const registry = createSubagentRegistry();
  registry.setThread(THREAD);
  registry.observeAdded({ context: { taskId: 'task-a', threadId: THREAD, subagentMessageId: 'msg-a' }, message: {} });
  registry.observeToolPart('task-a', 'msg-a', 0, { type: 'tool-Bash', toolCallId: 'call-1' });
  const first = registry.observeToolDelta('task-a', 'msg-a', { type: 'tool_output_set', partIndex: 0, state: 'output-available' });
  assert.equal(first.changed, true);
  const duplicate = registry.observeToolDelta('task-a', 'msg-a', { type: 'tool_output_set', partIndex: 0, state: 'output-available' });
  assert.equal(duplicate, null);
  assert.equal(registry.observeToolDelta('task-a', 'msg-a', { type: 'tool_output_set', partIndex: 9, state: 'output-available' }), null);
  registry.observeToolPart('task-a', 'msg-a', 1, { type: 'tool-Bash', toolCallId: 'call-3', state: 'input-available' });
  assert.equal(registry.observeToolDelta('task-a', 'msg-a', { type: 'tool_output_set', partIndex: 1, state: 'output-available', output: { stdout: 'same' } }).changed, true);
  assert.equal(registry.observeToolDelta('task-a', 'msg-a', { type: 'tool_output_set', partIndex: 1, state: 'output-available', output: { stdout: 'same' } }), null);
  assert.deepEqual(registry.openTools('task-a'), []);
});

test('a tool part without an explicit id keeps a message-scoped positional id', () => {
  const registry = createSubagentRegistry();
  registry.setThread(THREAD);
  registry.observeAdded({ context: { taskId: 'task-a', threadId: THREAD, subagentMessageId: 'msg-a' }, message: {} });
  assert.equal(registry.observeToolPart('task-a', 'msg-a', 0, { type: 'tool-Bash', state: 'input-streaming' }).toolCallId, 'msg-a:0');
  assert.equal(registry.observeToolDelta('task-a', 'msg-a', { type: 'tool_output_set', partIndex: 0, state: 'output-available' }).toolCallId, 'msg-a:0');
  assert.deepEqual(registry.openTools('task-a'), []);
});

test('an explicit tool id wins for its event while the positional mapping stays bound', () => {
  const registry = createSubagentRegistry();
  registry.setThread(THREAD);
  registry.observeAdded({ context: { taskId: 'task-a', threadId: THREAD, subagentMessageId: 'msg-a' }, message: {} });
  registry.observeToolPart('task-a', 'msg-a', 0, { type: 'tool-Bash', toolCallId: 'call-1' });
  assert.equal(registry.observeToolPart('task-a', 'msg-a', 0, { type: 'tool-Bash', toolCallId: 'call-2' }).toolCallId, 'call-2');
  assert.equal(registry.observeToolDelta('task-a', 'msg-a', { type: 'tool_output_set', partIndex: 0, state: 'output-available' }).toolCallId, 'call-1');
});

test('a cancelled subagent ignores late partIndex-only frames', () => {
  const registry = createSubagentRegistry();
  registry.setThread(THREAD);
  registry.observeAdded({ context: { taskId: 'task-a', threadId: THREAD, subagentMessageId: 'msg-a' }, message: {} });
  registry.observeToolPart('task-a', 'msg-a', 0, { type: 'tool-Bash', toolCallId: 'call-1' });
  assert.equal(registry.close('task-a', 'cancelled', 'host-cancelled'), true);
  assert.equal(registry.observeToolDelta('task-a', 'msg-a', { type: 'tool_output_set', partIndex: 0, state: 'output-error', errorText: 'late' }), null);
  assert.deepEqual(registry.openTools('task-a'), []);
});

test('final parts keep their tools even when the text was already streamed', async () => {
  const { selectFinalParts } = await import('../../src/alma/subagents.mjs');
  assert.equal(typeof selectFinalParts, 'function');
  const parts = [
    { type: 'text', text: 'done' },
    { type: 'reasoning', text: 'thought' },
    { type: 'tool-Bash', toolCallId: 'call-1', state: 'output-available' },
  ];
  assert.deepEqual(selectFinalParts(parts, false), parts);
  assert.deepEqual(selectFinalParts(parts, true), [parts[2]]);
  assert.deepEqual(selectFinalParts(null, true), []);
});
