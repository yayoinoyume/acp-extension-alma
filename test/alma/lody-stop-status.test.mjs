import test from 'node:test';
import assert from 'node:assert/strict';
import { isThreadGenerationIdle } from '../../src/alma/shared.mjs';
import { assertThreadReusable, decideTerminalVerification, planGenerationCompletion } from '../../src/alma/session.mjs';
import { formatStatus } from '../../src/alma/commands.mjs';

const idleStatus = (overrides = {}) => ({
  busy: false,
  activity: {
    generating: false,
    sending: 0,
    queuedSteers: 0,
    pendingResumes: 0,
    backgroundShells: 0,
    backgroundTasks: 0,
    goalRunning: false,
    ...overrides,
  },
});

test('explicit idle is reusable and every reported blocker refuses reuse', () => {
  assert.equal(isThreadGenerationIdle(idleStatus()), true);
  assert.doesNotThrow(() => assertThreadReusable(idleStatus()));

  const blocked = [
    { ...idleStatus(), busy: true },
    idleStatus({ generating: true }),
    idleStatus({ sending: 1 }),
    idleStatus({ pendingResumes: 1 }),
    idleStatus({ queuedSteers: 1 }),
    idleStatus({ backgroundShells: 1 }),
    idleStatus({ backgroundTasks: 1 }),
    idleStatus({ goalRunning: true }),
  ];
  for (const status of blocked) {
    assert.equal(isThreadGenerationIdle(status), false);
    assert.throws(() => assertThreadReusable(status), (err) => err.code === 'ALMA_UNCERTAIN_STOP');
  }
});

test('busy true is not hidden by generating false', () => {
  const status = { ...idleStatus(), busy: true, activity: { ...idleStatus().activity, generating: false } };
  assert.equal(isThreadGenerationIdle(status), false);
  assert.throws(() => assertThreadReusable(status), (err) => err.code === 'ALMA_UNCERTAIN_STOP');
});

test('sending and pendingResumes block reuse even when older fields look idle', () => {
  for (const activity of [{ generating: false, sending: 1 }, { generating: false, pendingResumes: 2 }]) {
    const status = { busy: false, activity };
    assert.equal(isThreadGenerationIdle(status), false);
    assert.throws(() => assertThreadReusable(status), (err) => err.code === 'ALMA_UNCERTAIN_STOP');
  }
});

test('older status payloads with only generating or busy remain compatible', () => {
  assert.equal(isThreadGenerationIdle({ activity: { generating: false } }), true);
  assert.equal(isThreadGenerationIdle({ activity: { generating: true } }), false);
  assert.equal(isThreadGenerationIdle({ busy: false }), true);
  assert.equal(isThreadGenerationIdle({ busy: true }), false);
  assert.equal(isThreadGenerationIdle({ busy: true, activity: { generating: false } }), false);
  assert.equal(isThreadGenerationIdle({ activity: {} }), false);
  assert.equal(isThreadGenerationIdle({}), false);
  assert.equal(isThreadGenerationIdle(null), false);
});

test('three non-idle reads without errors finish the turn but never confirm idle or allow reuse', () => {
  const statuses = [
    { busy: true, activity: { generating: false, sending: 1 } },
    { busy: true, activity: { generating: false, pendingResumes: 1 } },
    { busy: true, activity: { generating: false, queuedSteers: 1 } },
  ];
  assert.deepEqual(statuses.map((status) => isThreadGenerationIdle(status)), [false, false, false]);
  const decision = decideTerminalVerification(
    { cancelRequested: false },
    { kind: 'completed', data: { turnEndReason: 'stop' } },
    { idle: false, failure: null }
  );
  assert.deepEqual(decision, { outcome: 'completed', stopReason: 'end_turn', confirmed: false });
  assert.throws(() => assertThreadReusable(statuses[2]), (err) => err.code === 'ALMA_UNCERTAIN_STOP');
});

test('confirmed idle completes or cancels a turn and marks the thread reusable', () => {
  const completed = decideTerminalVerification(
    { cancelRequested: false },
    { kind: 'completed', data: { turnEndReason: 'stop' } },
    { idle: true, failure: null }
  );
  assert.deepEqual(completed, { outcome: 'completed', stopReason: 'end_turn', confirmed: true });
  assert.equal(isThreadGenerationIdle(idleStatus()), true);

  const cancelled = decideTerminalVerification(
    { cancelRequested: true },
    { kind: 'stopped', data: {} },
    { idle: true, failure: null }
  );
  assert.deepEqual(cancelled, { outcome: 'cancelled', confirmed: true });
});

test('a normal host cancellation still finishes cancelled when the server reports stopped', () => {
  const stopped = decideTerminalVerification(
    { cancelRequested: true },
    { kind: 'completed', data: { turnEndReason: 'aborted' } },
    { idle: true, failure: null }
  );
  assert.deepEqual(stopped, { outcome: 'cancelled', confirmed: true });

  const unconfirmed = decideTerminalVerification(
    { cancelRequested: true },
    { kind: 'completed', data: { turnEndReason: 'stopped' } },
    { idle: false, failure: null }
  );
  assert.deepEqual(unconfirmed, { outcome: 'cancelled', confirmed: false });
});

test('an existing terminal error is preserved even when verification fails during cancellation', () => {
  const candidate = { kind: 'error', data: { error: 'provider exploded' } };
  const busy = decideTerminalVerification({ cancelRequested: true }, candidate, { idle: false, failure: null });
  assert.deepEqual(busy, { outcome: 'error', message: 'provider exploded', confirmed: false });

  const readFailed = decideTerminalVerification({ cancelRequested: true }, candidate, { idle: false, failure: new Error('state boom') });
  assert.deepEqual(readFailed, { outcome: 'error', message: 'provider exploded', confirmed: false });

  const idle = decideTerminalVerification({ cancelRequested: false }, candidate, { idle: true, failure: null });
  assert.deepEqual(idle, { outcome: 'error', message: 'provider exploded', confirmed: true });
});

test('read failures keep the existing state error and cancellation fallback', () => {
  const stateError = decideTerminalVerification(
    { cancelRequested: false },
    { kind: 'completed', data: { turnEndReason: 'stop' } },
    { idle: false, failure: new Error('state boom') }
  );
  assert.equal(stateError.outcome, 'state-error');
  assert.equal(stateError.confirmed, false);
  assert.match(stateError.message, /state boom/);

  const cancelled = decideTerminalVerification(
    { cancelRequested: true },
    { kind: 'completed', data: { turnEndReason: 'stop' } },
    { idle: false, failure: new Error('state boom') }
  );
  assert.deepEqual(cancelled, { outcome: 'cancelled', confirmed: false });
});

test('a cancelled completion with the current assistant id must be verified, not confirmed by id', () => {
  const turn = { cancelRequested: true, messageIds: new Set(['m-1']), sawStart: true };
  const data = { threadId: 'thread-1', assistantMessageId: 'm-1', turnEndReason: 'stop' };
  assert.equal(planGenerationCompletion(turn, data), 'verify');
  const busy = decideTerminalVerification(turn, { kind: 'completed', data }, { idle: false, failure: null });
  assert.deepEqual(busy, { outcome: 'cancelled', confirmed: false });
  assert.throws(() => assertThreadReusable({ ...idleStatus(), busy: true }), (err) => err.code === 'ALMA_UNCERTAIN_STOP');
});

test('a cancelled completion with the current assistant id is reusable only after confirmed idle', () => {
  const turn = { cancelRequested: true, messageIds: new Set(['m-1']), sawStart: true };
  const data = { threadId: 'thread-1', assistantMessageId: 'm-1', turnEndReason: 'stop' };
  assert.equal(planGenerationCompletion(turn, data), 'verify');
  const idle = decideTerminalVerification(turn, { kind: 'completed', data }, { idle: true, failure: null });
  assert.deepEqual(idle, { outcome: 'cancelled', confirmed: true });
  assert.doesNotThrow(() => assertThreadReusable(idleStatus()));
});

test('a cancelled completion with the current assistant id stays unconfirmed when the run-status read fails', () => {
  const turn = { cancelRequested: true, messageIds: new Set(['m-1']), sawStart: true };
  const data = { threadId: 'thread-1', assistantMessageId: 'm-1', turnEndReason: 'stop' };
  assert.equal(planGenerationCompletion(turn, data), 'verify');
  const failed = decideTerminalVerification(turn, { kind: 'completed', data }, { idle: false, failure: new Error('state boom') });
  assert.deepEqual(failed, { outcome: 'cancelled', confirmed: false });
});

test('completion ids outside the current turn are ignored', () => {
  const turn = { cancelRequested: true, messageIds: new Set(['m-current']), sawStart: true };
  assert.equal(planGenerationCompletion(turn, { assistantMessageId: 'm-old', turnEndReason: 'stop' }), 'ignore');
  assert.equal(planGenerationCompletion({ ...turn, cancelRequested: false }, { assistantMessageId: 'm-old' }), 'ignore');
  assert.equal(planGenerationCompletion({ cancelRequested: false, messageIds: new Set(), sawStart: false }, {}), 'ignore');
});

test('a normal non-cancelled completion with the current assistant id still confirms directly', () => {
  const turn = { cancelRequested: false, messageIds: new Set(['m-1']), sawStart: true };
  const data = { threadId: 'thread-1', assistantMessageId: 'm-1', turnEndReason: 'stop' };
  assert.equal(planGenerationCompletion(turn, data), 'confirm');
  const direct = decideTerminalVerification(turn, { kind: 'completed', data }, { idle: true, failure: null });
  assert.deepEqual(direct, { outcome: 'completed', stopReason: 'end_turn', confirmed: true });
});

test('status shows busy separately from generating and reports sending and pending resumes', () => {
  const output = formatStatus({
    title: '线程 B',
    busy: true,
    unanswered: false,
    activity: {
      generating: false,
      sending: 2,
      queuedSteers: 1,
      pendingResumes: 3,
      backgroundTasks: 4,
      backgroundShells: 5,
      goalRunning: true,
    },
  });
  const lines = output.split('\n');
  assert.ok(lines.includes('线程: 线程 B'));
  assert.ok(lines.includes('生成中: 否'));
  assert.ok(lines.includes('忙碌: 是'));
  assert.ok(lines.includes('发送中: 2'));
  assert.ok(lines.includes('排队插话: 1'));
  assert.ok(lines.includes('待恢复: 3'));
  assert.ok(lines.includes('后台任务: 4'));
  assert.ok(lines.includes('后台命令: 5'));
  assert.ok(lines.includes('目标回合: 运行中'));
  assert.ok(lines.includes('待回答: 否'));
});

test('status omits zero and missing optional fields and reports false busy when present', () => {
  assert.equal(formatStatus({ activity: { generating: false, sending: 0, pendingResumes: 0, queuedSteers: 0 } }), '生成中: 否');
  assert.equal(formatStatus({ busy: false, activity: { generating: false } }), '生成中: 否\n忙碌: 否');
});
