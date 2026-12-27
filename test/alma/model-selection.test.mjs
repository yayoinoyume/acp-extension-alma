import test from 'node:test';
import assert from 'node:assert/strict';
import { createAlmaBackend } from '../../src/alma/backend.mjs';
import { freezeTurnSelection, turnSelectionFields } from '../../src/alma/shared.mjs';

const CWD = process.cwd();
const ALMA = { host: '127.0.0.1', port: 23001 };
let sequence = 0;

function nextSessionId(label) {
  sequence += 1;
  return 'model-selection-' + label + '-' + sequence;
}

function modelOption(session) {
  return session.configOptions.find((option) => option.id === 'model');
}

function effortOption(session) {
  return session.configOptions.find((option) => option.id === 'reasoning_effort');
}

async function realModels() {
  const backend = createAlmaBackend(ALMA);
  const session = await backend.openSession({ action: 'new', sessionId: nextSessionId('catalog'), cwd: CWD });
  const options = modelOption(session).options;
  await session.close();
  return options.filter((option) => typeof option.value === 'string' && option.value !== '');
}

function deepSeekFlash(models) {
  const flash = models.find((option) => option.value.endsWith(':group/auto-deepseek-flash'));
  assert.ok(flash, 'the real Alma catalog must offer the group/auto-deepseek-flash model');
  return flash;
}

test('a turn selection is frozen once and a Lody session cannot fall back to a model nobody picked', () => {
  const live = { model: 'example-provider:example-model', reasoningEffort: 'low', confirmed: true, verified: true };
  const frozen = freezeTurnSelection(live, { requireExplicitSelection: true });
  live.model = 'example-provider:another-model';
  live.reasoningEffort = 'max';
  assert.deepEqual(frozen, { model: 'example-provider:example-model', reasoningEffort: 'low' });
  assert.deepEqual(turnSelectionFields(frozen), { model: 'example-provider:example-model', reasoningEffort: 'low' });
  assert.deepEqual(turnSelectionFields(freezeTurnSelection(null)), {});
  assert.deepEqual(turnSelectionFields(freezeTurnSelection({ model: '', reasoningEffort: '' })), {});

  assert.throws(
    () => freezeTurnSelection({ model: null, reasoningEffort: null, confirmed: false }, { requireExplicitSelection: true }),
    (err) => err.code === 'ALMA_MODEL_REQUIRED'
  );
  assert.throws(
    () => freezeTurnSelection({ model: null, reasoningEffort: null, confirmed: true, verified: true }, { requireExplicitSelection: true }),
    (err) => err.code === 'ALMA_MODEL_REQUIRED'
  );
  assert.deepEqual(freezeTurnSelection({ model: null, reasoningEffort: null }, {}), { model: null, reasoningEffort: null });

  assert.throws(() => freezeTurnSelection({ reasoningEffort: 'low' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => freezeTurnSelection({ model: 42 }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => freezeTurnSelection('model'), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(
    () => freezeTurnSelection({ model: 'example-provider:example-model', verified: false }),
    (err) => err.code === 'ALMA_MODEL_UNVERIFIED'
  );
});

test('empty wire values stay unselected, one real id wins, and two conflicting non-empty ids are rejected', async () => {

  const { normalizeLodySessionConfig } = await import('../../src/acp/updates.mjs');
  assert.equal(typeof normalizeLodySessionConfig, 'function', 'updates.mjs must expose the wire selection normalizer');
  const models = await realModels();
  assert.ok(models.length >= 2, 'the real Alma catalog must offer at least two models');
  const first = models[0].value;
  const second = models[1].value;
  assert.deepEqual(normalizeLodySessionConfig({ version: 1, modelId: first }), { model: first });
  assert.deepEqual(normalizeLodySessionConfig({ version: 1, configOptionValues: { model: first, reasoning_effort: 'low' } }), { model: first, reasoning_effort: 'low' });
  assert.deepEqual(normalizeLodySessionConfig({ version: 1, modelId: first, configOptionValues: { model: first } }), { model: first });
  assert.throws(() => normalizeLodySessionConfig({ version: 1, modelId: first, configOptionValues: { model: second } }), /conflict/i);
  assert.deepEqual(normalizeLodySessionConfig({ version: 1, configOptionValues: { model: '' } }), {});
  assert.deepEqual(normalizeLodySessionConfig({ version: 1, modelId: first, configOptionValues: { model: '' } }), { model: first });
  assert.deepEqual(normalizeLodySessionConfig({ version: 1, modelId: '' }), {});
  assert.deepEqual(normalizeLodySessionConfig({ version: 1, modelId: '', configOptionValues: { model: '', reasoning_effort: '' } }), {});
  assert.deepEqual(normalizeLodySessionConfig({ version: 1, configOptionValues: { reasoning_effort: '' } }), {});
  assert.throws(() => normalizeLodySessionConfig({ version: 1, modelId: 1 }), /string/);
  assert.throws(() => normalizeLodySessionConfig({ version: 1, configOptionValues: { model: true } }), /string/);
  assert.throws(() => normalizeLodySessionConfig({ version: 1, configOptionValues: { reasoning_effort: 0 } }), /string/);
  assert.throws(() => normalizeLodySessionConfig({ version: 1, configOptionValues: null }), /configOptionValues/);
  assert.throws(() => normalizeLodySessionConfig({ version: 2 }), /sessionConfig/);
  assert.deepEqual(normalizeLodySessionConfig(undefined), {});
});

test('the real catalog keeps the chosen model, its own levels, explicit defaults and independent sessions', async () => {
  const models = await realModels();
  const flash = deepSeekFlash(models);
  const backend = createAlmaBackend(ALMA);
  const probe = await backend.openSession({ action: 'new', sessionId: nextSessionId('probe'), cwd: CWD });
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

  const first = await backend.openSession({ action: 'new', sessionId: nextSessionId('first'), cwd: CWD });
  const second = await backend.openSession({ action: 'new', sessionId: nextSessionId('second'), cwd: CWD });
  assert.equal(modelOption(first).currentValue, '');
  assert.equal(modelOption(second).currentValue, '');
  await first.setConfigOption({ configId: 'model', value: flash.value });
  await first.setConfigOption({ configId: 'reasoning_effort', value: 'low' });
  const other = models.find((option) => option.value !== flash.value);
  await second.setConfigOption({ configId: 'model', value: other.value });
  assert.equal(modelOption(first).currentValue, flash.value);
  assert.equal(effortOption(first).currentValue, 'low');
  assert.equal(modelOption(second).currentValue, other.value);
  await first.close();
  await second.close();
});

test('setup accepts a real selection, tolerates an empty placeholder, and rejects unusable explicit values', async () => {
  const models = await realModels();
  const flash = deepSeekFlash(models);
  const providerPrefix = flash.value.slice(0, flash.value.indexOf(':') + 1);
  const backend = createAlmaBackend(ALMA);
  backend.setTurnSelectionPolicy({ requireExplicitSelection: true });
  const session = await backend.openSession({
    action: 'new',
    sessionId: nextSessionId('setup'),
    cwd: CWD,
    initialConfig: { model: flash.value, reasoning_effort: 'low' },
  });
  assert.equal(modelOption(session).currentValue, flash.value);
  assert.equal(effortOption(session).currentValue, 'low');
  await session.close();
  const emptyPlaceholder = await backend.openSession({
    action: 'new',
    sessionId: nextSessionId('default'),
    cwd: CWD,
    initialConfig: { model: '' },
  });
  assert.equal(modelOption(emptyPlaceholder).currentValue, '');
  await emptyPlaceholder.close();
  await assert.rejects(
    () => backend.openSession({ action: 'new', sessionId: nextSessionId('bad-level'), cwd: CWD, initialConfig: { model: flash.value, reasoning_effort: 'medium' } }),
    (err) => err.code === 'ALMA_INVALID_PARAMS'
  );
  await assert.rejects(
    () => backend.openSession({ action: 'new', sessionId: nextSessionId('orphan-level'), cwd: CWD, initialConfig: { reasoning_effort: 'low' } }),
    (err) => err.code === 'ALMA_INVALID_PARAMS'
  );
  await assert.rejects(
    () => backend.openSession({ action: 'new', sessionId: nextSessionId('unknown'), cwd: CWD, initialConfig: { model: providerPrefix + 'group/not-in-catalog' } }),
    (err) => err.code === 'ALMA_INVALID_PARAMS'
  );
  await assert.rejects(
    () => backend.openSession({ action: 'new', sessionId: nextSessionId('extra'), cwd: CWD, initialConfig: { model: flash.value, reasoning_effort: 'low', temperature: '1' } }),
    (err) => err.code === 'ALMA_INVALID_PARAMS'
  );
  assert.throws(() => backend.setTurnSelectionPolicy({ requireExplicitSelection: 'yes' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => backend.setTurnSelectionPolicy({ requireExplicitSelection: true, extra: 'x' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
});

test('a Lody session cannot run after its model is cleared, can select again, and its empty option is not Alma default', async () => {
  const models = await realModels();
  const flash = deepSeekFlash(models);
  const backend = createAlmaBackend(ALMA);
  backend.setTurnSelectionPolicy({ requireExplicitSelection: true });
  const lody = await backend.openSession({ action: 'new', sessionId: nextSessionId('lody-policy'), cwd: CWD });
  const emptyOption = modelOption(lody).options.find((option) => option.value === '');
  assert.ok(emptyOption, 'the empty option must stay selectable so a model can be cleared');
  assert.doesNotMatch(emptyOption.name, /alma default/i);
  assert.equal(modelOption(lody).currentValue, '');
  const selected = await lody.setConfigOption({ configId: 'model', value: flash.value });
  assert.equal(modelOption(selected).currentValue, flash.value);
  const withLevel = await lody.setConfigOption({ configId: 'reasoning_effort', value: 'low' });
  assert.equal(effortOption(withLevel).currentValue, 'low');
  const cleared = await lody.setConfigOption({ configId: 'model', value: '' });
  assert.equal(modelOption(cleared).currentValue, '');
  assert.equal(effortOption(cleared), undefined);
  await lody.setConfigOption({ configId: 'model', value: flash.value });
  assert.equal(modelOption(lody).currentValue, flash.value);
  await lody.close();

  const plain = await createAlmaBackend(ALMA).openSession({ action: 'new', sessionId: nextSessionId('plain-default'), cwd: CWD });
  const plainEmpty = modelOption(plain).options.find((option) => option.value === '');
  assert.ok(plainEmpty);
  assert.equal(plainEmpty.name, 'Alma default');
  await plain.close();
});
