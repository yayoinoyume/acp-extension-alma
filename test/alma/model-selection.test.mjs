import test from 'node:test';
import assert from 'node:assert/strict';
import { createAlmaBackend } from '../../src/alma/backend.mjs';
import { freezeTurnSelection, turnSelectionFields } from '../../src/alma/shared.mjs';

const DEEPSEEK_FLASH = 'my3qodw0si3ojh05xlq:group/auto-deepseek-flash';
const CWD = process.cwd();

function alma() {
  return createAlmaBackend({ host: '127.0.0.1', port: 23001 });
}

function modelOption(session) {
  return session.configOptions.find((option) => option.id === 'model');
}

function effortOption(session) {
  return session.configOptions.find((option) => option.id === 'reasoning_effort');
}

test('a turn selection is frozen before use and yields the same Alma fields everywhere', () => {
  const live = { model: DEEPSEEK_FLASH, reasoningEffort: 'low' };
  const frozen = freezeTurnSelection(live);
  live.model = 'my3qodw0si3ojh05xlq:group/auto-glm-5-3-flash';
  live.reasoningEffort = 'max';
  assert.deepEqual(frozen, { model: DEEPSEEK_FLASH, reasoningEffort: 'low' });
  assert.deepEqual(turnSelectionFields(frozen), { model: DEEPSEEK_FLASH, reasoningEffort: 'low' });
  assert.deepEqual(turnSelectionFields(freezeTurnSelection(null)), {});
  assert.deepEqual(turnSelectionFields(freezeTurnSelection({ model: '', reasoningEffort: '' })), {});
  assert.deepEqual(turnSelectionFields(freezeTurnSelection({ model: DEEPSEEK_FLASH })), { model: DEEPSEEK_FLASH });
  assert.throws(() => freezeTurnSelection({ model: null, reasoningEffort: 'low' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => freezeTurnSelection({ model: '', reasoningEffort: 'low' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => freezeTurnSelection({ model: 42 }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => freezeTurnSelection('model'), (err) => err.code === 'ALMA_INVALID_PARAMS');
});

test('the real Alma catalog keeps the chosen model and only its own reasoning levels', async () => {
  const backend = alma();
  const probe = await backend.openSession({ action: 'new', sessionId: 'model-selection-probe', cwd: CWD });
  const models = modelOption(probe).options;
  const flash = models.find((option) => option.value === DEEPSEEK_FLASH);
  assert.ok(flash, 'real Alma catalog must offer ' + DEEPSEEK_FLASH);
  assert.equal(modelOption(probe).currentValue, '');
  const selected = await probe.setConfigOption({ configId: 'model', value: flash.value });
  assert.equal(modelOption(selected).currentValue, flash.value);
  const effort = effortOption(selected);
  assert.deepEqual(effort.options.map((option) => option.value), ['', 'low', 'high', 'max']);
  await assert.rejects(
    () => probe.setConfigOption({ configId: 'reasoning_effort', value: 'medium' }),
    (err) => err.code === 'ALMA_INVALID_PARAMS'
  );
  const low = await probe.setConfigOption({ configId: 'reasoning_effort', value: 'low' });
  assert.equal(effortOption(low).currentValue, 'low');
  const cleared = await probe.setConfigOption({ configId: 'model', value: '' });
  assert.equal(modelOption(cleared).currentValue, '');
  assert.equal(effortOption(cleared), undefined);
  await probe.close();
});

test('a selected model and its supported level survive session setup while unusable or conflicting ones fail', async () => {
  const backend = alma();
  const session = await backend.openSession({
    action: 'new',
    sessionId: 'model-selection-setup',
    cwd: CWD,
    initialConfig: { model: DEEPSEEK_FLASH, reasoning_effort: 'low' },
  });
  assert.equal(modelOption(session).currentValue, DEEPSEEK_FLASH);
  assert.equal(effortOption(session).currentValue, 'low');
  await session.close();
  await assert.rejects(
    () => backend.openSession({ action: 'new', sessionId: 'model-selection-bad-level', cwd: CWD, initialConfig: { model: DEEPSEEK_FLASH, reasoning_effort: 'medium' } }),
    (err) => err.code === 'ALMA_INVALID_PARAMS'
  );
  await assert.rejects(
    () => backend.openSession({ action: 'new', sessionId: 'model-selection-orphan-level', cwd: CWD, initialConfig: { reasoning_effort: 'low' } }),
    (err) => err.code === 'ALMA_INVALID_PARAMS'
  );
  await assert.rejects(
    () => backend.openSession({ action: 'new', sessionId: 'model-selection-unknown', cwd: CWD, initialConfig: { model: 'my3qodw0si3ojh05xlq:group/not-in-catalog' } }),
    (err) => err.code === 'ALMA_INVALID_PARAMS'
  );
  await assert.rejects(
    () => backend.openSession({ action: 'new', sessionId: 'model-selection-extra', cwd: CWD, initialConfig: { model: DEEPSEEK_FLASH, reasoning_effort: 'low', temperature: '1' } }),
    (err) => err.code === 'ALMA_INVALID_PARAMS'
  );
});

test('each open session keeps its own selection', async () => {
  const backend = alma();
  const first = await backend.openSession({ action: 'new', sessionId: 'model-selection-first', cwd: CWD });
  const second = await backend.openSession({ action: 'new', sessionId: 'model-selection-second', cwd: CWD });
  const other = modelOption(second).options.find((option) => option.value && option.value !== DEEPSEEK_FLASH);
  assert.equal(modelOption(first).currentValue, '');
  assert.equal(modelOption(second).currentValue, '');
  await first.setConfigOption({ configId: 'model', value: DEEPSEEK_FLASH });
  await first.setConfigOption({ configId: 'reasoning_effort', value: 'low' });
  assert.equal(modelOption(first).currentValue, DEEPSEEK_FLASH);
  assert.equal(effortOption(first).currentValue, 'low');
  assert.equal(modelOption(second).currentValue, '');
  assert.equal(effortOption(second), undefined);
  await second.setConfigOption({ configId: 'model', value: other.value });
  assert.equal(modelOption(second).currentValue, other.value);
  assert.equal(modelOption(first).currentValue, DEEPSEEK_FLASH);
  await first.close();
  await second.close();
});
