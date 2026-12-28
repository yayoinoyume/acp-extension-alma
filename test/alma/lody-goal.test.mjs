import test from 'node:test';
import assert from 'node:assert/strict';

import { goalSnapshot as backendGoalSnapshot, shouldForwardPromptUpdate } from '../../src/alma/backend.mjs';
import {
  formatGoal,
  goalSnapshot as commandsGoalSnapshot,
  goalUpdateFromFrame,
} from '../../src/alma/commands.mjs';
import { normalizeGoalSnapshot } from '../../src/acp/extensions.mjs';
import { createUpdateFilter } from '../../src/acp/updates.mjs';

const THREAD = 'thread-goal-live';
const acpFilter = createUpdateFilter({ clientCapabilities: {} });

function almaGoal(overrides = {}) {
  return {
    condition: '把验收跑通',
    setAt: 1735689600123,
    turnsEvaluated: 3,
    lastReason: '还在继续',
    ...overrides,
  };
}

test('goal snapshot keeps its backend export and shares the command converter', () => {
  assert.equal(backendGoalSnapshot, commandsGoalSnapshot);
  assert.deepEqual(backendGoalSnapshot({ condition: '过验收', setAt: 1700000000000 }), {
    objective: '过验收',
    status: 'active',
    createdAtEpochSeconds: 1700000000,
  });
  assert.equal(backendGoalSnapshot(null), null);
  assert.equal(backendGoalSnapshot({ condition: '' }), null);
});

test('query and live goal conversion map real Alma fields through the same converter', () => {
  const raw = almaGoal({ tokensSpent: 4321 });
  const query = backendGoalSnapshot(raw);
  assert.deepEqual(query, {
    objective: '把验收跑通',
    status: 'active',
    createdAtEpochSeconds: 1735689600,
    tokensUsed: 4321,
  });
  const update = goalUpdateFromFrame(THREAD, { threadId: THREAD, goal: raw });
  assert.deepEqual(update, {
    sessionUpdate: 'session_info_update',
    _meta: { lody: { goal: query } },
  });
  assert.deepEqual(Object.keys(update).sort(), ['_meta', 'sessionUpdate']);
  assert.equal(Object.hasOwn(update, 'title'), false);
  assert.equal(Object.hasOwn(update, 'content'), false);
  assert.deepEqual(Object.keys(update._meta.lody), ['goal']);
  assert.deepEqual(normalizeGoalSnapshot(update._meta.lody.goal), normalizeGoalSnapshot(query));
  assert.deepEqual(acpFilter(update), {
    sessionUpdate: 'session_info_update',
    _meta: { lody: { goal: query } },
  });
});

test('tokensSpent maps to tokensUsed only for non-negative safe integers, including zero', () => {
  const zero = backendGoalSnapshot(almaGoal({ tokensSpent: 0 }));
  assert.equal(Object.hasOwn(zero, 'tokensUsed'), true);
  assert.equal(zero.tokensUsed, 0);
  assert.equal(backendGoalSnapshot(almaGoal({ tokensSpent: Number.MAX_SAFE_INTEGER })).tokensUsed, Number.MAX_SAFE_INTEGER);
  const invalid = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '12', null, undefined, true, 12n];
  for (const tokensSpent of invalid) {
    const snapshot = backendGoalSnapshot(almaGoal({ tokensSpent }));
    assert.equal(Object.hasOwn(snapshot, 'tokensUsed'), false);
    assert.equal(snapshot.status, 'active');
    assert.equal(normalizeGoalSnapshot(snapshot).valid, true);
    const update = goalUpdateFromFrame(THREAD, { threadId: THREAD, goal: almaGoal({ tokensSpent }) });
    assert.equal(Object.hasOwn(update._meta.lody.goal, 'tokensUsed'), false);
  }
});

test('goal status maps paused and achieved goals and survives ACP normalization', () => {
  const paused = backendGoalSnapshot(almaGoal({ pausedAt: 1735689700000, tokensSpent: 5 }));
  assert.equal(paused.status, 'paused');
  assert.equal(paused.tokensUsed, 5);
  assert.deepEqual(normalizeGoalSnapshot(paused), { present: true, valid: true, value: paused });
  const complete = backendGoalSnapshot(almaGoal({ pausedAt: 1735689700000, achievedAt: 1735689800000 }));
  assert.equal(complete.status, 'complete');
  for (const raw of [almaGoal({ pausedAt: 1 }), almaGoal({ achievedAt: 1 })]) {
    const update = goalUpdateFromFrame(THREAD, { threadId: THREAD, goal: raw });
    assert.deepEqual(acpFilter(update)._meta.lody.goal, backendGoalSnapshot(raw));
  }
});

test('explicit null goal clears through session info metadata without touching the title', () => {
  const update = goalUpdateFromFrame(THREAD, { threadId: THREAD, goal: null });
  assert.deepEqual(update, {
    sessionUpdate: 'session_info_update',
    _meta: { lody: { goal: null } },
  });
  assert.equal(Object.hasOwn(update, 'title'), false);
  assert.equal(Object.hasOwn(update, 'content'), false);
  assert.deepEqual(normalizeGoalSnapshot(update._meta.lody.goal), { present: true, valid: true, value: null });
  assert.deepEqual(acpFilter(update), {
    sessionUpdate: 'session_info_update',
    _meta: { lody: { goal: null } },
  });
  assert.equal(formatGoal(backendGoalSnapshot(null)), '当前线程没有目标。');
});

test('missing, incomplete, wrong-thread and malformed goal frames are ignored without clearing', () => {
  assert.equal(goalUpdateFromFrame(THREAD, { threadId: THREAD }), null);
  assert.equal(goalUpdateFromFrame(THREAD, { threadId: THREAD, goal: undefined }), null);
  assert.equal(goalUpdateFromFrame(THREAD, { threadId: THREAD, goal: {} }), null);
  assert.equal(goalUpdateFromFrame(THREAD, { threadId: THREAD, goal: { condition: '' } }), null);
  assert.equal(goalUpdateFromFrame(THREAD, { threadId: THREAD, goal: { condition: 7 } }), null);
  assert.equal(goalUpdateFromFrame(THREAD, { threadId: THREAD, goal: '目标' }), null);
  assert.equal(goalUpdateFromFrame(THREAD, { threadId: THREAD, goal: [] }), null);
  assert.equal(goalUpdateFromFrame(THREAD, { threadId: 'other-thread', goal: null }), null);
  assert.equal(goalUpdateFromFrame(THREAD, { threadId: 'other-thread', goal: almaGoal() }), null);
  assert.equal(goalUpdateFromFrame(THREAD, { goal: null }), null);
  assert.equal(goalUpdateFromFrame(THREAD, null), null);
  assert.equal(goalUpdateFromFrame(THREAD, [null]), null);
  assert.equal(goalUpdateFromFrame('', { threadId: '', goal: null }), null);
  assert.equal(goalUpdateFromFrame(THREAD, { threadId: THREAD, goal: { condition: '仅条件' } })._meta.lody.goal.status, 'active');
});

test('live goal updates pass the production forward guard for active, paused, complete and cleared goals', () => {
  const cases = [
    { raw: almaGoal({ tokensSpent: 4321 }), status: 'active', tokensUsed: 4321 },
    { raw: almaGoal({ pausedAt: 1735689700000, tokensSpent: 0 }), status: 'paused', tokensUsed: 0 },
    { raw: almaGoal({ achievedAt: 1735689800000 }), status: 'complete' },
    { raw: null, status: null },
  ];
  for (const locked of [false, true]) {
    for (const item of cases) {
      const update = goalUpdateFromFrame(THREAD, { threadId: THREAD, goal: item.raw });
      assert.equal(Object.hasOwn(update, 'title'), false);
      assert.deepEqual(Object.keys(update._meta.lody), ['goal']);
      assert.equal(shouldForwardPromptUpdate(update, locked), true);
      const expectedGoal = backendGoalSnapshot(item.raw);
      const filtered = acpFilter(update);
      assert.deepEqual(filtered, {
        sessionUpdate: 'session_info_update',
        _meta: { lody: { goal: expectedGoal } },
      });
      if (item.raw !== null) {
        assert.equal(filtered._meta.lody.goal.status, item.status);
      }
      if (Object.hasOwn(item, 'tokensUsed')) {
        assert.equal(filtered._meta.lody.goal.tokensUsed, item.tokensUsed);
      }
    }
  }
});

test('manual title lock still blocks generated and blank-title updates while explicit titles pass (blank and mixed updates are only defensive boundaries)', () => {
  const generated = { sessionUpdate: 'session_info_update', title: '自动标题', _meta: { lody: { titleSource: 'generated' } } };
  const untagged = { sessionUpdate: 'session_info_update', title: '无来源标题' };
  const clearedNull = { sessionUpdate: 'session_info_update', title: null, _meta: { lody: { titleSource: 'generated' } } };
  const clearedBlank = { sessionUpdate: 'session_info_update', title: '', _meta: { lody: { titleSource: 'generated' } } };
  const explicit = { sessionUpdate: 'session_info_update', title: '人工标题', _meta: { lody: { titleSource: 'explicit' } } };
  const metaOnly = { sessionUpdate: 'session_info_update', _meta: { lody: { titleSource: 'generated' } } };
  const mixed = {
    sessionUpdate: 'session_info_update',
    title: '自动标题',
    _meta: { lody: { titleSource: 'generated', goal: { objective: '把验收跑通', status: 'active' } } },
  };
  assert.equal(shouldForwardPromptUpdate(generated, false), true);
  assert.equal(shouldForwardPromptUpdate(generated, true), false);
  assert.equal(shouldForwardPromptUpdate(untagged, true), false);
  assert.equal(shouldForwardPromptUpdate(clearedNull, true), false);
  assert.equal(shouldForwardPromptUpdate(clearedBlank, true), false);
  assert.equal(shouldForwardPromptUpdate(clearedNull, false), true);
  assert.equal(shouldForwardPromptUpdate(explicit, true), true);
  assert.equal(shouldForwardPromptUpdate(metaOnly, true), true);
  assert.equal(shouldForwardPromptUpdate(mixed, false), true);
  assert.equal(shouldForwardPromptUpdate(mixed, true), false);
  assert.equal(shouldForwardPromptUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正文' } }, true), true);
  assert.equal(shouldForwardPromptUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: '工具名', status: 'pending' }, true), true);
});

test('blank-only conditions are rejected for query and live frames without becoming clears', () => {
  for (const condition of ['', '   ', '\t\n ', '\u3000']) {
    assert.equal(backendGoalSnapshot({ condition, setAt: 1735689600123, tokensSpent: 9 }), null);
    assert.equal(goalUpdateFromFrame(THREAD, { threadId: THREAD, goal: { condition, setAt: 1735689600123, tokensSpent: 9 } }), null);
  }
  const spaced = { condition: '  保留 原样  ', setAt: 1735689600000 };
  const snapshot = backendGoalSnapshot(spaced);
  assert.equal(snapshot.objective, '  保留 原样  ');
  assert.equal(snapshot.createdAtEpochSeconds, 1735689600);
  const framed = goalUpdateFromFrame(THREAD, { threadId: THREAD, goal: spaced });
  assert.equal(framed._meta.lody.goal.objective, '  保留 原样  ');
  assert.deepEqual(normalizeGoalSnapshot(framed._meta.lody.goal), normalizeGoalSnapshot(snapshot));
});
