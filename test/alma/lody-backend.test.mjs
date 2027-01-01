import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as backendModule from '../../src/alma/backend.mjs';
import {
  agentTextUpdate,
  buildIndependentSubagentPlan,
  createAlmaBackend,
  createCliBackend,
  goalSnapshot,
  liveSubagentTaskCount,
  sanitizeSubagentReadError,
  selectIndependentSubagentSelection,
  settleIndependentSubagentRun,
  resolveAdditionalDirectories,
  resolvePermissionMode,
  resolvePromptClient,
  resolveSignal,
  resolveTurnSupport,
} from '../../src/alma/backend.mjs';
import { buildHistoryResult } from '../../src/alma/history.mjs';
import * as historyModule from '../../src/alma/history.mjs';
import { createAlmaSession } from '../../src/alma/session.mjs';
import * as sessionModule from '../../src/alma/session.mjs';
import { createSubagentTaskRegistry, independentTaskText, taskSubagentSupport } from '../../src/alma/subagents.mjs';
import * as subagentsModule from '../../src/alma/subagents.mjs';
import { distillTitle, shouldForwardTitleUpdate, stripHostWrappers } from '../../src/alma/titles.mjs';
import * as commandsModule from '../../src/alma/commands.mjs';
import {
  AVAILABLE_COMMANDS,
  buildStatusContext,
  formatGoal,
  formatStatus,
  formatSubagentCount,
  formatTitleMessage,
  normalizeTitleInput,
  parseLocalCommand,
  replayMessageCount,
  titleRenameRefusal,
} from '../../src/alma/commands.mjs';

const ENDPOINT = 'http://127.0.0.1:23001';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORK_ROOT = path.join(REPO_ROOT, '.work', 'lody-backend');

async function workspace(t, label) {
  const root = path.join(WORK_ROOT, label + '-' + randomUUID().slice(0, 8));
  const created = { files: [], dirs: [], links: [] };
  await mkdir(WORK_ROOT, { recursive: true });
  await mkdir(root);
  created.dirs.push(root);
  t.after(async () => {
    for (const file of created.files) await rm(file, { force: true });
    for (const link of created.links) await rm(link, { force: true });
    for (const dir of created.dirs.slice().reverse()) await rmdir(dir).catch(() => {});
    await rmdir(WORK_ROOT).catch(() => {});
    await rmdir(path.join(REPO_ROOT, '.work')).catch(() => {});
  });
  return { root, created };
}

async function makeDir(ws, name) {
  const full = path.join(ws.root, name);
  await mkdir(full);
  ws.created.dirs.push(full);
  return full;
}

async function makeFile(ws, name, content) {
  const full = path.join(ws.root, name);
  await writeFile(full, content, 'utf8');
  ws.created.files.push(full);
  return full;
}

function recordName(sessionId) {
  return createHash('sha256').update(sessionId, 'utf8').digest('hex') + '.json';
}

async function writeRecord(ws, stateDir, record) {
  ws.stateDir ??= await makeDir(ws, 'state');
  await makeFile(ws, path.join('state', recordName(record.sessionId)), JSON.stringify(record));
}

function ownedRecord(sessionId, overrides) {
  return {
    version: 1,
    sessionId,
    endpoint: ENDPOINT,
    cwd: '/srv/work',
    workspaceId: 'ws-1',
    workspacePath: '/srv/work',
    threadId: 'thread-1',
    ...overrides,
  };
}

test('titles strip host wrappers from the title input only', () => {
  const body = '把登录页面的报错修一下。另外顺手看看测试。';
  const wrapped = '<project_context>' + '\n' + '# AGENTS.md' + '\n' + '这些是宿主注入的项目规则，不该成为标题。' + '\n' + '</project_context>' + '\n' + body;
  assert.equal(stripHostWrappers(wrapped), body);
  assert.equal(distillTitle(wrapped), '把登录页面的报错修一下');
  const notice = '[Thread notice — posted by an outside process with `alma thread notify`, not typed by the user]' + '\n' + '帮我查一下端口占用';
  assert.equal(distillTitle(notice), '帮我查一下端口占用');
  assert.equal(distillTitle('# AGENTS.md' + '\n' + '   ' + '\n' + '真实问题：构建失败'), '真实问题：构建失败');
});

test('title distillation stays within the thread title budget', () => {
  const long = '请帮我把这个仓库里所有和登录相关的页面错误都仔细检查一遍并给出修复方案还要补充测试并在提交前确认所有验收命令都能通过';
  const title = distillTitle(long);
  assert.ok(title.length <= 50);
  assert.ok(title.length < long.length);
  assert.ok(title.endsWith('…'));
  assert.equal(distillTitle('/compact'), '');
  assert.equal(distillTitle('   '), '');
  assert.equal(distillTitle('修构建'), '修构建');
});

test('locked titles keep the manual rename and drop late generated ones', () => {
  const generated = { sessionUpdate: 'session_info_update', title: '自动标题', _meta: { lody: { titleSource: 'generated' } } };
  const explicit = { sessionUpdate: 'session_info_update', title: '人工标题', _meta: { lody: { titleSource: 'explicit' } } };
  const chunk = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } };
  assert.equal(shouldForwardTitleUpdate(generated, false), true);
  assert.equal(shouldForwardTitleUpdate(generated, true), false);
  assert.equal(shouldForwardTitleUpdate(explicit, true), true);
  assert.equal(shouldForwardTitleUpdate(chunk, true), true);
  assert.equal(shouldForwardTitleUpdate(null, true), true);
});

test('local command routing keeps unknown slash commands for the model', () => {
  assert.deepEqual(parseLocalCommand('/compact'), { name: 'compact', args: '' });
  assert.deepEqual(parseLocalCommand('  /status  '), { name: 'status', args: '' });
  assert.deepEqual(parseLocalCommand('/goal'), { name: 'goal', action: 'show' });
  assert.deepEqual(parseLocalCommand('/goal show'), { name: 'goal', action: 'show' });
  assert.deepEqual(parseLocalCommand('/goal show 目标详情'), { name: 'goal', action: 'show' });
  assert.deepEqual(parseLocalCommand('/goal pause'), { name: 'goal', action: 'pause' });
  assert.deepEqual(parseLocalCommand('/goal resume'), { name: 'goal', action: 'resume' });
  assert.deepEqual(parseLocalCommand('/goal 把测试补齐并跑一遍'), { name: 'goal', action: 'set', objective: '把测试补齐并跑一遍' });
  assert.equal(parseLocalCommand('/tools'), null);
  assert.equal(parseLocalCommand('/tool echo {}'), null);
  assert.equal(parseLocalCommand('普通消息'), null);
  assert.equal(parseLocalCommand(undefined), null);
  assert.deepEqual(AVAILABLE_COMMANDS.map((command) => command.name), ['status', 'goal', 'title', 'subagents', 'subagent']);
  for (const command of AVAILABLE_COMMANDS) assert.equal(typeof command.description, 'string');
  const goalCommand = AVAILABLE_COMMANDS.find((command) => command.name === 'goal');
  assert.equal(goalCommand.input.hint, 'show | clear');
  const titleCommand = AVAILABLE_COMMANDS.find((command) => command.name === 'title');
  assert.equal(titleCommand.input.hint, '[new title]');
});

test('the title command reads or renames only whole single-line text', () => {
  const n = (code) => String.fromCharCode(code);
  assert.deepEqual(parseLocalCommand('/title'), { name: 'title', action: 'show' });
  assert.deepEqual(parseLocalCommand('/title   '), { name: 'title', action: 'show' });
  assert.deepEqual(parseLocalCommand('/title 修复登录报错'), { name: 'title', action: 'set', title: '修复登录报错' });
  assert.deepEqual(parseLocalCommand('/TITLE 修复登录报错'), { name: 'title', action: 'set', title: '修复登录报错' });
  assert.deepEqual(parseLocalCommand('/title   修复构建   '), { name: 'title', action: 'set', title: '修复构建' });
  assert.deepEqual(parseLocalCommand('/title ' + '很'.repeat(200)), { name: 'title', action: 'set', title: '很'.repeat(200) });

  const refused = [
    ['/title 新标题' + n(10), 'title-not-single-line'],
    ['/title 第一行' + n(10) + '第二行', 'title-not-single-line'],
    ['/title 第一行' + n(13) + '第二行', 'title-not-single-line'],
    ['/title 新' + n(0x2028) + '标题', 'title-not-single-line'],
    ['/title 新' + n(0x2029) + '标题', 'title-not-single-line'],
    ['/title' + n(9) + '新标题', 'title-control-characters'],
    ['/title 新标题' + n(9), 'title-control-characters'],
    ['/title 带' + n(9) + '制表符', 'title-control-characters'],
    ['/title 新' + n(7) + '标题', 'title-control-characters'],
    ['/title 新' + n(0x1b) + '标题', 'title-control-characters'],
    ['/title 新' + n(0x7f) + '标题', 'title-control-characters'],
    ['/title 新' + n(0x85) + '标题', 'title-control-characters'],
    ['/title 新' + n(0x9f) + '标题', 'title-control-characters'],
    ['/title ' + '很'.repeat(201), 'title-too-long'],
    ['/title 修复构建 [alma-acp:abcd1234]', 'title-reserved-suffix'],
  ];
  for (const [candidate, reason] of refused) {
    assert.deepEqual(parseLocalCommand(candidate), { name: 'title', action: 'invalid', reason }, JSON.stringify(candidate));
  }

  const reminder = String.fromCharCode(10, 10) + 'Use the available Lody MCP tools when relevant.';
  assert.deepEqual(parseLocalCommand('/title 修复构建' + reminder), {
    name: 'title',
    action: 'invalid',
    reason: 'title-not-single-line',
  });

  const untouched = [
    '  /title',
    '  /title 新标题',
    n(10) + '/title',
    n(10) + '/title 新标题',
    '/titles 修复',
    '/title-x',
    '/title修复',
    '请用 /title 改名',
    '标题',
    '',
    '   ',
  ];
  for (const candidate of untouched) assert.equal(parseLocalCommand(candidate), null, JSON.stringify(candidate));

  assert.deepEqual(parseLocalCommand('  /status  '), { name: 'status', args: '' });
  assert.deepEqual(parseLocalCommand(n(10) + '/goal' + n(10)), { name: 'goal', action: 'show' });
});

test('the title command accepts exactly one plain text block', () => {
  assert.deepEqual(commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '/title 新标题' }] }), {
    name: 'title',
    action: 'set',
    title: '新标题',
  });
  assert.deepEqual(commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '/title' }] }), { name: 'title', action: 'show' });
  assert.equal(commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '/title' }, { type: 'text', text: '/title 新标题' }] }), null);
  assert.equal(
    commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '/title 新标题' }, { type: 'image', mimeType: 'image/png', data: 'AA==' }] }),
    null
  );
  assert.equal(commandsModule.planLocalCommand({ blocks: [{ type: 'resource', resource: { uri: 'file:///x', text: '/title 新标题' } }] }), null);
  assert.equal(
    commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '[resource_link name="/title"]' }], text: '/title 新标题' }),
    null
  );
  const noted = '/title 新标题' + String.fromCharCode(10, 10) + '[context] 宿主尾注';
  assert.deepEqual(commandsModule.planLocalCommand({ text: noted }), { name: 'title', action: 'invalid', reason: 'title-not-single-line' });
  const trailing = '/title 新标题' + String.fromCharCode(10);
  assert.deepEqual(commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: trailing }] }), {
    name: 'title',
    action: 'invalid',
    reason: 'title-not-single-line',
  });
});

test('title input and rename refusals keep the real Alma thread safe', () => {
  const n = (code) => String.fromCharCode(code);
  assert.deepEqual(normalizeTitleInput('  正常标题  '), { ok: true, title: '正常标题' });
  assert.equal(normalizeTitleInput('').reason, 'title-empty');
  assert.equal(normalizeTitleInput('   ').reason, 'title-empty');
  assert.equal(normalizeTitleInput(7).reason, 'title-not-text');
  assert.equal(normalizeTitleInput('两行' + n(10) + '正文').reason, 'title-not-single-line');
  assert.equal(normalizeTitleInput('分隔' + n(0x2028) + '行').reason, 'title-not-single-line');
  assert.equal(normalizeTitleInput('控制' + n(7) + '字符').reason, 'title-control-characters');
  assert.equal(normalizeTitleInput('尾随' + n(9)).reason, 'title-control-characters');
  assert.equal(normalizeTitleInput('C1' + n(0x85)).reason, 'title-control-characters');
  assert.equal(normalizeTitleInput('DEL' + n(0x7f)).reason, 'title-control-characters');
  assert.equal(normalizeTitleInput('存档 [alma-acp:abcd1234]').reason, 'title-reserved-suffix');
  assert.equal(titleRenameRefusal({ workspaceMatches: true, currentTitle: '修复登录' }), null);
  assert.equal(titleRenameRefusal({ workspaceMatches: true, currentTitle: '' }), null);
  assert.equal(titleRenameRefusal({ workspaceMatches: false, currentTitle: '修复登录' }), 'title-workspace-mismatch');
  assert.equal(titleRenameRefusal({ workspaceMatches: true, currentTitle: '修复登录 [alma-acp:abcd1234]' }), 'title-archived');
  assert.equal(titleRenameRefusal({ workspaceMatches: true, currentTitle: '修复登录 [alma-acp:1234abcd]  ' }), 'title-archived');
  for (const reason of [
    'title-empty',
    'title-not-single-line',
    'title-control-characters',
    'title-too-long',
    'title-reserved-suffix',
    'title-workspace-mismatch',
    'title-archived',
  ]) {
    assert.equal(typeof formatTitleMessage(reason), 'string');
    assert.doesNotMatch(formatTitleMessage(reason), /成功|已保存/);
  }
  assert.equal(formatTitleMessage('unknown-reason'), '标题命令未执行。');
  assert.equal(formatTitleMessage(undefined), '标题命令未执行。');
});

test('status context reports the real open method, permission mode and load replay count', () => {
  const status = { title: '线程 A', activity: { generating: false } };
  const plain = formatStatus(status);
  assert.ok(plain.includes('线程: 线程 A'));
  assert.doesNotMatch(plain, /打开方式|权限模式|历史回放/);
  const replay = [
    { sessionUpdate: 'user_message_chunk', messageId: 'm1', content: { type: 'text', text: '你好' } },
    { sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: '答' } },
    { sessionUpdate: 'agent_thought_chunk', messageId: 'm2', content: { type: 'text', text: '想' } },
  ];
  assert.equal(replayMessageCount(replay), 2);
  assert.equal(replayMessageCount([]), 0);
  assert.equal(replayMessageCount(undefined), null);
  const loaded = formatStatus(status, buildStatusContext({ action: 'load', permissionMode: 'auto', replay }));
  assert.ok(loaded.startsWith(plain + String.fromCharCode(10)));
  assert.ok(loaded.includes('打开方式: 加载历史会话'));
  assert.ok(loaded.includes('权限模式: auto'));
  assert.ok(loaded.includes('历史回放: 2 条消息'));
  const fresh = formatStatus(status, buildStatusContext({ action: 'new', permissionMode: 'deny', replay }));
  assert.ok(fresh.includes('打开方式: 新建会话'));
  assert.ok(fresh.includes('权限模式: deny'));
  assert.doesNotMatch(fresh, /历史回放/);
  for (const action of ['resume', 'fork']) {
    assert.deepEqual(buildStatusContext({ action, permissionMode: 'ask', replay }), { permissionMode: 'ask', openedBy: action });
  }
  assert.deepEqual(buildStatusContext({ action: 'load' }), { openedBy: 'load' });
  assert.deepEqual(buildStatusContext(undefined), {});
  const empty = formatStatus({}, buildStatusContext({ action: 'load', permissionMode: 'auto', replay: [] }));
  assert.ok(empty.includes('历史回放: 0 条消息'));
  const state = backendModule.createSelectionState();
  backendModule.applyInitialConfig(null, state, { permission_mode: 'deny' }, false);
  assert.equal(buildStatusContext({ action: 'new', permissionMode: state.permissionMode }).permissionMode, 'deny');
});

test('command output is readable and reports real results', () => {
  assert.equal(formatGoal(null), '当前线程没有目标。');
  assert.equal(formatGoal({ objective: '过验收', status: 'active' }), '目标: 过验收' + '\n' + '状态: 进行中');
  const status = formatStatus({ title: '线程 A', activity: { generating: true, queuedSteers: 1, backgroundTasks: 2 } });
  assert.ok(status.includes('线程: 线程 A'));
  assert.ok(status.includes('生成中: 是'));
  assert.ok(status.includes('排队插话: 1'));
});

test('history replay follows the active path and produces ACP updates', () => {
  const thread = { id: 'thread-1', metadata: { activePath: ['m1', 'm2'] } };
  const messages = [
    {
      id: 'm1',
      threadId: 'thread-1',
      message: { role: 'user', parts: [{ type: 'text', text: '你好' }, { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' }] },
    },
    {
      id: 'm2',
      threadId: 'thread-1',
      message: {
        role: 'assistant',
        parts: [
          { type: 'text', text: '答' },
          { type: 'reasoning', text: '想' },
          { type: 'dynamic-tool', toolName: 'Bash', toolCallId: 'call-1', state: 'output-available', input: { command: 'ls' } },
        ],
      },
    },
    { id: 'child', threadId: 'thread-1', parentToolCallId: 'call-1', message: { role: 'assistant', parts: [] } },
  ];
  const result = buildHistoryResult(thread, messages);
  assert.equal(result.messageCount, 2);
  assert.deepEqual(result.updates.map((update) => update.sessionUpdate), [
    'user_message_chunk',
    'user_message_chunk',
    'agent_message_chunk',
    'agent_thought_chunk',
    'tool_call',
  ]);
  assert.deepEqual(result.updates[1].content, { type: 'image', mimeType: 'image/png', data: 'AAAA' });
  assert.equal(result.updates[4].toolCallId, 'call-1');
  assert.equal(result.updates[4].title, 'Bash');
  assert.equal(result.updates[4].status, 'completed');
  assert.deepEqual(result.updates[4].rawInput, { command: 'ls' });
});

test('history replay refuses incomplete threads and bad message bodies', () => {
  const thread = { id: 'thread-1', metadata: { activePath: ['m1', 'missing'] } };
  const messages = [{ id: 'm1', threadId: 'thread-1', message: { role: 'user', parts: [] } }];
  assert.throws(() => buildHistoryResult(thread, messages), (err) => err.code === 'ALMA_BAD_RESPONSE');
  const broken = { id: 'thread-1', metadata: { activePath: ['m1'] } };
  assert.throws(
    () => buildHistoryResult(broken, [{ id: 'm1', threadId: 'thread-1', message: { role: 'user', parts: 'nope' } }]),
    (err) => err.code === 'ALMA_BAD_RESPONSE'
  );
});

test('capabilities and lodySupport advertise only wired features', async (t) => {
  const ws = await workspace(t, 'capabilities');
  const stateDir = path.join(ws.root, 'state');
  const backend = createAlmaBackend({ stateDir });
  const lody = backend.agentCapabilities._meta.lody;
  assert.deepEqual(lody.goal, { version: 1, actions: ['clear'], controlActions: ['clear'] });
  assert.equal(Object.hasOwn(lody.goal, 'promptActions'), false);
  assert.equal(lody.compaction, undefined);
  assert.deepEqual(lody.sessionHistory, { version: 1 });
  assert.deepEqual(lody.sessionArchive, { version: 1, mode: 'title-marker' });
  assert.equal(lody.usage.version, 1);
  assert.equal(lody.sessionTitle.version, 1);
  assert.equal(lody.steering, undefined);
  assert.equal(lody.subagents, undefined);
  assert.equal(backend.agentCapabilities.loadSession, true);
  assert.deepEqual(backend.agentCapabilities.sessionCapabilities.fork, {});
  assert.equal('additionalDirectories' in backend.agentCapabilities.sessionCapabilities, false);
  assert.deepEqual(backend.lodySupport, {
    permissionMode: true,
    planMode: false,
    client: true,
    extensions: ['goal', 'sessionHistory'],
  });
  const acpAllowed = ['steering', 'tasks', 'subagents', 'goal', 'sessionHistory'];
  for (const name of backend.lodySupport.extensions) assert.ok(acpAllowed.includes(name), 'extension outside ACP whitelist: ' + name);
  const stateless = createAlmaBackend({});
  for (const name of stateless.lodySupport.extensions) assert.ok(acpAllowed.includes(name), 'extension outside ACP whitelist: ' + name);
  assert.equal(stateless.agentCapabilities.loadSession, false);
  assert.equal(stateless.agentCapabilities._meta.lody.sessionHistory, undefined);
  assert.equal(stateless.agentCapabilities._meta.lody.sessionArchive, undefined);
  assert.deepEqual(stateless.agentCapabilities._meta.lody.goal, lody.goal);
  assert.deepEqual(stateless.lodySupport, {
    permissionMode: true,
    planMode: false,
    client: true,
    extensions: ['goal'],
  });
  for (const name of ['openSession', 'listSessions', 'readHistory', 'setTitle', 'setArchived', 'setTurnSelectionPolicy']) {
    assert.equal(typeof stateless[name], 'function');
  }
});

test('turn flags declare features only when the real factory exposes them', async (t) => {
  const factory = createAlmaSession({ sessionId: 'factory-probe-' + randomUUID().slice(0, 8), cwd: REPO_ROOT, baseUrl: ENDPOINT });
  const hasSteer = typeof factory.steer === 'function';
  const hasCancel = typeof factory.cancelSubagent === 'function';
  await factory.close();
  const requested = createAlmaBackend({ turnCapabilities: { steer: true, cancelSubagent: true } });
  assert.equal(Object.hasOwn(requested.agentCapabilities._meta.lody, 'steering'), hasSteer);
  assert.equal(Object.hasOwn(requested.agentCapabilities._meta.lody, 'subagents'), hasCancel);
  assert.deepEqual(requested.lodySupport.extensions, ['goal', ...(hasSteer ? ['steering'] : []), ...(hasCancel ? ['subagents'] : [])]);
  const ws = await workspace(t, 'flags');
  const stateful = createAlmaBackend({ stateDir: ws.root, turnCapabilities: { steer: true, cancelSubagent: true } });
  assert.deepEqual(stateful.lodySupport.extensions, [
    'goal',
    'sessionHistory',
    ...(hasSteer ? ['steering'] : []),
    ...(hasCancel ? ['subagents'] : []),
  ]);
  assert.deepEqual(resolveTurnSupport({ steer: false, cancelSubagent: false }, { steer() {}, cancelSubagent() {} }), { steer: false, cancelSubagent: false });
  assert.deepEqual(resolveTurnSupport({ steer: true, cancelSubagent: true }, {}), { steer: false, cancelSubagent: false });
  assert.deepEqual(resolveTurnSupport({ steer: true, cancelSubagent: false }, { steer() {}, cancelSubagent() {} }), { steer: true, cancelSubagent: false });
  assert.deepEqual(resolveTurnSupport({ steer: true, cancelSubagent: true }, { steer() {}, cancelSubagent() {} }), { steer: true, cancelSubagent: true });
  assert.deepEqual(resolveTurnSupport({ steer: true, cancelSubagent: true }, null), { steer: false, cancelSubagent: false });
  assert.throws(() => createAlmaBackend({ turnCapabilities: { steer: 'yes' } }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => createAlmaBackend({ turnCapabilities: { list: true } }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => createAlmaBackend({ turnCapabilities: 'steer' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
});

test('prompt client and signals are validated before reaching the turn', async (t) => {
  const ws = await workspace(t, 'client');
  assert.equal(resolvePromptClient(undefined), null);
  assert.equal(resolvePromptClient(null), null);
  const client = { requestPermission() {}, elicit() {} };
  assert.equal(resolvePromptClient(client), client);
  assert.throws(() => resolvePromptClient('client'), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => resolvePromptClient({ elicit() {} }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => resolvePromptClient({ requestPermission() {}, exec() {} }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => resolvePromptClient({ requestPermission() {}, elicit: 'x' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.equal(resolveSignal(undefined, 'steer'), undefined);
  assert.equal(resolveSignal(null, 'steer'), undefined);
  const controller = new AbortController();
  assert.equal(resolveSignal(controller.signal, 'steer'), controller.signal);
  assert.throws(() => resolveSignal({}, 'steer'), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => resolveSignal('x', 'steer'), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => createAlmaBackend({ openNativeTools: 'nope' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.equal(typeof createAlmaBackend({ openNativeTools() {} }).openSession, 'function');
  assert.deepEqual(await resolveAdditionalDirectories([ws.root], ws.root), [ws.root]);
});


test('history response omits an unknown title instead of sending null', () => {
  const base = {
    sessionId: 'session-1',
    threadId: 'thread-1',
    updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } }],
    messageCount: 1,
  };
  const named = historyModule.buildHistoryResponse({ ...base, title: '标题' });
  assert.equal(named.title, '标题');
  for (const key of ['sessionId', 'threadId', 'updates', 'messageCount']) assert.equal(Object.hasOwn(named, key), true);
  for (const title of [undefined, null, 7, '', '   ']) {
    const response = historyModule.buildHistoryResponse({ ...base, title });
    assert.equal(Object.hasOwn(response, 'title'), false);
    assert.equal(Object.hasOwn(response, 'sessionId'), true);
  }
});

test('declared commands enter through validated content blocks only', () => {
  assert.deepEqual(commandsModule.planLocalCommand({ text: '/status' }), { name: 'status', args: '' });
  assert.deepEqual(commandsModule.planLocalCommand({ text: '/goal' }), { name: 'goal', action: 'show' });
  assert.deepEqual(commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '/compact' }] }), { name: 'compact', args: '' });
  assert.deepEqual(commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '/compact' }], text: '普通消息' }), { name: 'compact', args: '' });
  assert.equal(commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '普通消息' }], text: '/compact' }), null);
  assert.equal(commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '/status' }, { type: 'text', text: '/goal' }] }), null);
  assert.equal(commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '/status' }, { type: 'image', mimeType: 'image/png', data: 'AA==' }] }), null);
  assert.equal(commandsModule.planLocalCommand({ blocks: [{ type: 'resource', resource: { uri: 'file:///x', text: '/status' } }] }), null);
  assert.equal(commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '[resource_link name="/status"]' }], text: '/status' }), null);
  assert.equal(commandsModule.planLocalCommand({ blocks: [] }), null);
  assert.equal(commandsModule.planLocalCommand({ text: '/unknown-command' }), null);
  assert.equal(commandsModule.planLocalCommand({ text: '普通消息' }), null);
  assert.equal(commandsModule.planLocalCommand({}), null);
});

test('the subagents command stays exact, parameterless and local-only', () => {
  assert.deepEqual(parseLocalCommand('/subagents'), { name: 'subagents', action: 'count' });
  assert.deepEqual(parseLocalCommand('  /subagents  '), { name: 'subagents', action: 'count' });
  assert.deepEqual(parseLocalCommand('/SUBAGENTS'), { name: 'subagents', action: 'count' });
  assert.deepEqual(parseLocalCommand('   /subagents   '), { name: 'subagents', action: 'count' });
  const invalid = [
    '/subagents 1',
    '/subagents now',
    '/subagents\n第二行',
    '/subagents\r\n第二行',
    '/subagents/now',
    '/subagents\t1',
    '/subagents\n',
    '/subagents\r\n',
    '/subagents\t',
    '/subagents\u2028',
    '/subagents\u2029',
    '/subagents\u00a0',
    '/subagents\ufeff',
    '\n/subagents',
    '\r\n/subagents',
    '\t/subagents',
    '\u2028/subagents',
    '\u2029/subagents',
    '\u00a0/subagents',
    '\u3000/subagents',
    ' \t/subagents',
    '/subagents 附加说明\n第二行',
  ];
  for (const text of invalid) {
    assert.deepEqual(parseLocalCommand(text), { name: 'subagents', action: 'invalid', reason: 'subagents-not-exact' }, JSON.stringify(text));
  }
  for (const text of ['/subagentsx', '/subagents_extra', '看看 /subagents', '普通消息', 'hello\n/subagents', '前文 /subagents']) {
    assert.equal(parseLocalCommand(text), null, JSON.stringify(text));
  }
  assert.deepEqual(commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '/subagents' }] }), { name: 'subagents', action: 'count' });
  assert.equal(commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '/subagents' }, { type: 'text', text: '1' }] }), null);
  assert.equal(commandsModule.planLocalCommand({ blocks: [{ type: 'image', mimeType: 'image/png', data: 'AA==' }], text: '/subagents' }), null);
  assert.deepEqual(commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '/subagents' }], text: '普通消息' }), { name: 'subagents', action: 'count' });
  assert.equal(commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '普通消息' }], text: '/subagents' }), null);
  const command = AVAILABLE_COMMANDS.find((item) => item.name === 'subagents');
  assert.ok(command);
  assert.equal(typeof command.description, 'string');
  assert.equal(Object.hasOwn(command, 'input'), false);
  assert.deepEqual(AVAILABLE_COMMANDS.map((item) => item.name), ['status', 'goal', 'title', 'subagents', 'subagent']);
});

test('live subagent snapshots count distinct task ids or reject the whole list', () => {
  const threadId = 'thread-1';
  const entry = (taskId, extra) => ({
    context: { taskId, threadId, parentMessageId: 'message-1', parentToolCallId: 'tool-1', subagentMessageId: 'submessage-1' },
    lastSeq: 3,
    message: { parts: [{ type: 'text', text: 'SECRET-BODY' }] },
    ...extra,
  });
  assert.equal(liveSubagentTaskCount([], threadId), 0);
  assert.equal(liveSubagentTaskCount([entry('task-a')], threadId), 1);
  assert.equal(liveSubagentTaskCount([entry('task-a'), entry('task-a')], threadId), 1);
  assert.equal(liveSubagentTaskCount([entry('task-a'), entry('task-b'), entry('task-a')], threadId), 2);
  const rejects = (value, tid, label) => {
    assert.throws(
      () => liveSubagentTaskCount(value, tid),
      (err) =>
        err.code === 'ALMA_BAD_RESPONSE' &&
        typeof err.message === 'string' &&
        !err.message.includes('SECRET-BODY') &&
        !err.message.includes('task-a') &&
        !err.message.includes('thread-2'),
      label
    );
  };
  rejects(null, threadId, 'null');
  rejects({}, threadId, 'object');
  rejects('[]', threadId, 'string');
  rejects([null], threadId, 'null entry');
  rejects([{ lastSeq: 1 }], threadId, 'missing context');
  rejects([{ context: null }], threadId, 'null context');
  rejects([entry('task-a', { context: { taskId: 'task-a', threadId: 'thread-2' } })], threadId, 'other thread');
  rejects([entry('task-a', { context: { taskId: 'task-a' } })], threadId, 'missing thread');
  rejects([entry('')], threadId, 'empty task');
  rejects([entry('   ')], threadId, 'blank task');
  rejects([entry('\t\n')], threadId, 'tab-newline task');
  rejects([entry(' \u00a0 ')], threadId, 'unicode blank task');
  rejects([entry(7)], threadId, 'numeric task');
  rejects([entry(null)], threadId, 'null task');
  rejects([entry('task-a'), entry('task-b', { context: { taskId: 'task-b', threadId: 'thread-2' } })], threadId, 'mixed threads');
  for (const value of ['', null, 7]) {
    assert.throws(
      () => liveSubagentTaskCount([], value),
      (err) => err.code === 'ALMA_INVALID_PARAMS' && !err.message.includes('task-a'),
      String(value)
    );
  }
});

test('subagent read failures drop raw messages, addresses and thread ids', () => {
  const raw = new Error('Alma request failed at http://127.0.0.1:23001/api/threads/thread-1/subagents/live: 500 {\"error\":\"boom-secret\"}');
  raw.code = 'ALMA_THREAD';
  const clean = sanitizeSubagentReadError(raw);
  assert.equal(clean.code, 'ALMA_THREAD');
  assert.equal(typeof clean.message, 'string');
  for (const leak of ['127.0.0.1', '23001', 'thread-1', '/api/threads', 'boom-secret', 'livelihood']) {
    assert.equal(clean.message.includes(leak), false, leak);
  }
  const aborted = new Error('Alma request cancelled');
  aborted.code = 'ALMA_ABORTED';
  assert.equal(sanitizeSubagentReadError(aborted), aborted);
  const notString = new Error('x');
  notString.code = 42;
  assert.equal(sanitizeSubagentReadError(notString).code, 'ALMA_BAD_RESPONSE');
  for (const value of [null, undefined, {}, 'x', 7, new Error('Alma request failed at http://127.0.0.1:23001')]) {
    const fallback = sanitizeSubagentReadError(value);
    assert.equal(fallback.code, 'ALMA_BAD_RESPONSE', String(value));
    assert.equal(fallback.message, 'Alma subagent snapshot read failed', String(value));
  }
});

test('subagent snapshot wording never claims every running task', () => {
  assert.match(formatSubagentCount(0), /未观察到/);
  assert.match(formatSubagentCount(0), /快照/);
  assert.match(formatSubagentCount(1), /1/);
  assert.match(formatSubagentCount(3), /3 个/);
  assert.match(formatSubagentCount(3), /快照/);
  assert.doesNotMatch(formatSubagentCount(3), /全部|所有|运行中的任务共/);
  assert.doesNotMatch(formatSubagentCount(0), /全部|所有|运行中的任务共/);
  for (const value of [-1, 1.5, '3', null, undefined]) {
    assert.equal(formatSubagentCount(value), '子任务快照数量无法读取。', String(value));
  }
});

test('goal controls refuse pausing and resuming before any write', () => {
  for (const goal of [null, { objective: 'x', status: 'active' }, { objective: 'x', status: 'paused' }, { objective: '已达成', status: 'complete' }]) {
    for (const action of ['pause', 'resume']) {
      const denied = backendModule.planGoalControl(goal, action);
      assert.equal(denied.allowed, false, action + ' must stay unavailable');
      assert.equal(denied.code, 'ALMA_UNSUPPORTED');
      assert.equal(typeof denied.message, 'string');
    }
  }
  assert.equal(backendModule.planGoalControl(null, 'show').allowed, true);
  assert.equal(backendModule.planGoalControl({ objective: 'x', status: 'active' }, 'show').allowed, true);
  assert.equal(backendModule.planGoalControl(null, 'clear').allowed, true);
  assert.equal(backendModule.planGoalControl({ objective: 'x', status: 'complete' }, 'clear').allowed, true);
  const set = backendModule.planGoalControl({ objective: 'x', status: 'active' }, 'set');
  assert.equal(set.allowed, false);
  assert.equal(set.code, 'ALMA_UNSUPPORTED');
  assert.equal(backendModule.planGoalControl(null, 'set').allowed, false);
});

test('compaction stays unavailable while the summary model cannot be bound', () => {
  assert.equal(commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '/compact' }] }).name, 'compact');
  assert.equal(AVAILABLE_COMMANDS.some((command) => command.name === 'compact'), false);
  const backend = createAlmaBackend({});
  assert.equal(backend.agentCapabilities._meta.lody.compaction, undefined);
  assert.equal(backend.lodySupport.extensions.includes('compaction'), false);
});

test('permission mode survives an unavailable empty reasoning effort', () => {
  const denied = backendModule.createSelectionState();
  backendModule.applyInitialConfig(null, denied, { reasoning_effort: '', permission_mode: 'deny' }, false);
  assert.equal(denied.permissionMode, 'deny');
  assert.equal(denied.reasoningEffort, null);
  const automatic = backendModule.createSelectionState();
  backendModule.applyInitialConfig(null, automatic, { reasoning_effort: '', permission_mode: 'auto' }, false);
  assert.equal(automatic.permissionMode, 'auto');
  const plain = backendModule.createSelectionState();
  backendModule.applyInitialConfig(null, plain, { permission_mode: 'ask' }, false);
  assert.equal(plain.permissionMode, 'ask');
});

test('additional directories resolve symlinks before the workspace check', async (t) => {
  const ws = await workspace(t, 'realpath');
  const outside = await workspace(t, 'realpath-outside');
  const inside = await makeDir(ws, 'inside');
  const link = path.join(ws.root, 'escape');
  await symlink(outside.root, link);
  const linked = path.join(ws.root, 'inside-link');
  await symlink(inside, linked);
  ws.created.links.push(link);
  ws.created.links.push(linked);
  await assert.rejects(() => resolveAdditionalDirectories([link], ws.root), (err) => err.code === 'ALMA_UNSUPPORTED');
  const expected = await realpath(inside);
  assert.deepEqual(await resolveAdditionalDirectories([inside], ws.root), [expected]);
  assert.deepEqual(await resolveAdditionalDirectories([linked], ws.root), [expected]);
});
test('history read rejects sessions this backend does not own', async (t) => {
  const ws = await workspace(t, 'history');
  const stateDir = path.join(ws.root, 'state');
  const backend = createAlmaBackend({ stateDir });
  await writeRecord(ws, stateDir, ownedRecord('foreign-endpoint', { endpoint: 'http://127.0.0.1:29999' }));
  await writeRecord(ws, stateDir, ownedRecord('foreign-workspace', { workspacePath: '/srv/other' }));
  await writeRecord(ws, stateDir, ownedRecord('valid-shaped'));
  const rejectsAsMissing = async (sessionId) => {
    await assert.rejects(() => backend.readHistory({ sessionId }), (err) => err.code === 'ALMA_NOT_FOUND');
  };
  await rejectsAsMissing('foreign-endpoint');
  await rejectsAsMissing('foreign-workspace');
  await rejectsAsMissing('unknown');
  await assert.rejects(() => backend.readHistory({ sessionId: 'valid-shaped', extra: true }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => backend.readHistory({ sessionId: 'valid-shaped', signal: 'nope' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => backend.readHistory({}), (err) => err.code === 'ALMA_INVALID_PARAMS');
  const stateless = createAlmaBackend({});
  await assert.rejects(() => stateless.readHistory({ sessionId: 'valid-shaped' }), (err) => err.code === 'ALMA_UNSUPPORTED');
  const otherBackend = createAlmaBackend({ stateDir, baseUrl: 'http://127.0.0.1:23002' });
  await assert.rejects(() => otherBackend.readHistory({ sessionId: 'valid-shaped' }), (err) => err.code === 'ALMA_NOT_FOUND');
  await assert.rejects(() => backend.setTitle({ sessionId: 'unknown', title: 'x' }), (err) => err.code === 'ALMA_NOT_FOUND');
});

test('session open rejects unsupported context before touching Alma', async (t) => {
  const ws = await workspace(t, 'open');
  const stateDir = path.join(ws.root, 'state');
  const backend = createAlmaBackend({ stateDir });
  await assert.rejects(
    () => backend.openSession({ action: 'new', sessionId: 's1', cwd: ws.root, systemPrompt: 'be nice' }),
    (err) => err.code === 'ALMA_UNSUPPORTED'
  );
  await assert.rejects(
    () => backend.openSession({ action: 'new', sessionId: 's1', cwd: ws.root, additionalDirectories: ['relative/dir'] }),
    (err) => err.code === 'ALMA_INVALID_PARAMS'
  );
  await assert.rejects(
    () => backend.openSession({ action: 'new', sessionId: 's1', cwd: ws.root, additionalDirectories: [path.join(ws.root, '..')] }),
    (err) => err.code === 'ALMA_UNSUPPORTED'
  );
  await makeDir(ws, 'inside');
  await assert.rejects(
    () => backend.openSession({ action: 'load', sessionId: 'missing', cwd: ws.root, additionalDirectories: [path.join(ws.root, 'inside')] }),
    (err) => err.code === 'ALMA_NOT_FOUND'
  );
});

test('additional directories must be real and inside the session workspace', async (t) => {
  const ws = await workspace(t, 'dirs');
  const inside = await makeDir(ws, 'inside');
  await makeFile(ws, 'file.txt', 'x');
  assert.deepEqual(await resolveAdditionalDirectories([inside, inside], ws.root), [inside]);
  assert.deepEqual(await resolveAdditionalDirectories(undefined, ws.root), []);
  await assert.rejects(() => resolveAdditionalDirectories('nope', ws.root), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => resolveAdditionalDirectories([path.join(ws.root, 'missing')], ws.root), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => resolveAdditionalDirectories([path.join(ws.root, 'file.txt')], ws.root), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(
    () => resolveAdditionalDirectories(new Array(17).fill(inside), ws.root),
    (err) => err.code === 'ALMA_INVALID_PARAMS'
  );
  const outside = await workspace(t, 'dirs-outside');
  await assert.rejects(
    () => resolveAdditionalDirectories([outside.root], ws.root),
    (err) => err.code === 'ALMA_UNSUPPORTED'
  );
  await assert.rejects(
    () => resolveAdditionalDirectories([inside], path.join(ws.root, 'missing')),
    (err) => err.code === 'ALMA_INVALID_PARAMS'
  );
});

test('permission mode and goal snapshots use the real Alma vocabulary', () => {
  assert.equal(resolvePermissionMode(undefined), 'ask');
  assert.equal(resolvePermissionMode('AUTO'), 'auto');
  assert.equal(resolvePermissionMode(' deny '), 'deny');
  assert.throws(() => resolvePermissionMode('yolo'), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.throws(() => resolvePermissionMode(true), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.deepEqual(goalSnapshot({ condition: '过验收', setAt: 1700000000000 }), {
    objective: '过验收',
    status: 'active',
    createdAtEpochSeconds: 1700000000,
  });
  assert.equal(goalSnapshot({ condition: '过验收', pausedAt: 5 }).status, 'paused');
  assert.equal(goalSnapshot({ condition: '过验收', achievedAt: 5 }).status, 'complete');
  assert.equal(goalSnapshot(null), null);
  assert.equal(goalSnapshot({ condition: '' }), null);
});

test('the subagent command takes one bare single-line plain task and never parses it again', () => {
  assert.deepEqual(parseLocalCommand('/subagent 总结这段文字'), { name: 'subagent', action: 'launch', task: '总结这段文字' });
  assert.deepEqual(parseLocalCommand('  /subagent   修复   错误  '), { name: 'subagent', action: 'launch', task: '修复   错误' });
  assert.deepEqual(parseLocalCommand('/SUBAGENT Check logs'), { name: 'subagent', action: 'launch', task: 'Check logs' });
  assert.deepEqual(parseLocalCommand('/subagent /title 新标题'), { name: 'subagent', action: 'launch', task: '/title 新标题' });
  assert.deepEqual(parseLocalCommand('/subagent /subagents'), { name: 'subagent', action: 'launch', task: '/subagents' });
  const invalid = [
    '/subagent',
    '/subagent   ',
    '  /subagent   ',
    '/subagent\n任务',
    '/subagent 任务\n第二行',
    '/subagent\r\n任务',
    '/subagent 任务\r',
    '/subagent\t任务',
    '/subagent 任务\t',
    '/subagent\u00a0任务',
    '/subagent\u3000任务',
    '/subagent\u2028任务',
    '/subagent\u2029任务',
    '/subagent 任务\u0007',
    '/subagent 任务\u007f',
    '/subagent 任务\u0085',
    '/subagent/任务',
    '\n/subagent 任务',
    '\t/subagent 任务',
    '\u2028/subagent 任务',
    '/subagent 任务\n\nUse the available Lody MCP tools when relevant.',
  ];
  for (const text of invalid) {
    assert.deepEqual(parseLocalCommand(text), { name: 'subagent', action: 'invalid', reason: 'subagent-not-exact' }, JSON.stringify(text));
  }
  for (const text of [
    '/subagentx',
    '/subagent_extra',
    '/subagent-task',
    '看看 /subagent 任务',
    '前文 /subagent 任务',
    '前文\n/subagent 任务',
    '[Lody] This message was sent by another agent, not by a human.\nSource Session: x\n\n/subagent 任务',
    '模型输出：/subagent 任务',
  ]) {
    assert.equal(parseLocalCommand(text), null, JSON.stringify(text));
  }
  assert.deepEqual(parseLocalCommand('/subagents'), { name: 'subagents', action: 'count' });
  assert.deepEqual(commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '/subagent 任务' }] }), {
    name: 'subagent',
    action: 'launch',
    task: '任务',
  });
  assert.equal(
    commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '/subagent 任务' }, { type: 'text', text: '附加' }] }),
    null
  );
  assert.equal(
    commandsModule.planLocalCommand({ blocks: [{ type: 'text', text: '普通消息' }], text: '/subagent 任务' }),
    null
  );
  assert.equal(commandsModule.planLocalCommand({ blocks: [{ type: 'image', mimeType: 'image/png', data: 'AA==' }], text: '/subagent 任务' }), null);
  const command = AVAILABLE_COMMANDS.find((item) => item.name === 'subagent');
  assert.ok(command);
  assert.equal(typeof command.description, 'string');
  assert.equal(command.input.hint, '<task>');
});

test('independent subagent selection is explicit and its child session is tool-free and isolated', async () => {
  assert.throws(() => selectIndependentSubagentSelection({ model: null, reasoningEffort: null, verified: true }), (err) => err.code === 'ALMA_MODEL_REQUIRED');
  assert.throws(() => selectIndependentSubagentSelection({ model: 'prov-1:model-a', verified: false }), (err) => err.code === 'ALMA_MODEL_UNVERIFIED');
  assert.throws(() => selectIndependentSubagentSelection({ model: 'prov-1:model-a' }), (err) => err.code === 'ALMA_MODEL_UNVERIFIED');
  assert.throws(() => selectIndependentSubagentSelection({ reasoningEffort: 'low', verified: true }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.deepEqual(selectIndependentSubagentSelection({ model: 'prov-1:model-a', reasoningEffort: 'high', verified: true }), {
    model: 'prov-1:model-a',
    reasoningEffort: 'high',
  });
  assert.deepEqual(selectIndependentSubagentSelection({ model: 'prov-1:model-a', reasoningEffort: null, verified: true }), {
    model: 'prov-1:model-a',
    reasoningEffort: null,
  });

  const plan = buildIndependentSubagentPlan({
    task: '/subagents',
    cwd: REPO_ROOT,
    baseUrl: ENDPOINT,
    timeouts: { requestMs: 1000, connectMs: 1000, idleMs: 1000, cancelMs: 1000 },
    selection: { model: 'prov-1:model-a', reasoningEffort: 'high' },
    expectedWorkspaceId: 'workspace-1',
    parentThreadId: 'parent-1',
  });
  assert.deepEqual(plan.selection, { model: 'prov-1:model-a', reasoningEffort: 'high' });
  assert.deepEqual(plan.prompt, { text: '/subagents' });
  assert.match(plan.session.sessionId, /^subagent-/);
  assert.equal(plan.session.cwd, REPO_ROOT);
  assert.equal(plan.session.baseUrl, ENDPOINT);
  assert.equal(plan.session.expectedWorkspaceId, 'workspace-1');
  assert.equal(plan.session.isolatedParentThreadId, 'parent-1');
  assert.equal(plan.session.requireExplicitSelection, true);
  for (const key of ['threadId', 'workspaceId', 'ensureRecord', 'usageLedger', 'initialTitle', 'signal']) {
    assert.equal(Object.hasOwn(plan.session, key), false, key);
  }
  assert.deepEqual(plan.session.getTurnOptions(), {
    model: 'prov-1:model-a',
    reasoningEffort: 'high',
    verified: true,
    permissionMode: 'deny',
    planMode: false,
  });
  const handoff = await plan.session.openNativeTools({ permissionMode: 'ask', client: { requestPermission() {} } });
  assert.deepEqual(handoff.fields, { noTools: true, tools: [], enabledMCPServerIds: [] });
  assert.equal(typeof handoff.close, 'function');
  assert.throws(
    () =>
      buildIndependentSubagentPlan({
        task: 'x',
        cwd: REPO_ROOT,
        baseUrl: ENDPOINT,
        expectedWorkspaceId: 'workspace-1',
        parentThreadId: 'parent-1',
        selection: { model: null, reasoningEffort: null },
      }),
    (err) => err.code === 'ALMA_MODEL_REQUIRED'
  );
  assert.throws(
    () =>
      buildIndependentSubagentPlan({
        task: '',
        cwd: REPO_ROOT,
        baseUrl: ENDPOINT,
        expectedWorkspaceId: 'workspace-1',
        parentThreadId: 'parent-1',
        selection: { model: 'prov-1:model-a', reasoningEffort: null },
      }),
    (err) => err.code === 'ALMA_INVALID_PARAMS'
  );
});

test('independent task runs have unique bound ids, one terminal snapshot and per-session cancellation', async () => {
  assert.deepEqual(taskSubagentSupport(), { stream: [], progress: false, outputRead: 'none', cancel: true });
  const childUpdate = {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '可见回答' },
    messageId: 'secret-message',
    _meta: { lody: { turnId: 'secret-turn' } },
  };
  const text = independentTaskText(childUpdate);
  assert.equal(typeof text, 'string');
  assert.equal(text, '可见回答');
  const forwarded = agentTextUpdate(text);
  assert.deepEqual(forwarded, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '可见回答' } });
  assert.equal(typeof forwarded.content.text, 'string');
  const received = [];
  const emit = async (line) => {
    received.push(agentTextUpdate(line));
  };
  const emitFromUpdate = async (update) => {
    const next = independentTaskText(update);
    if (next === null) return;
    await emit(next);
  };
  await emitFromUpdate(childUpdate);
  assert.deepEqual(received, [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '可见回答' } }]);
  assert.equal(typeof received[0].content.text, 'string');
  assert.throws(() => agentTextUpdate(forwarded), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.equal(independentTaskText({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想' }, messageId: 'm' }), null);
  assert.equal(independentTaskText({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } }), null);
  assert.equal(independentTaskText({ sessionUpdate: 'tool_call', toolCallId: 't' }), null);
  assert.equal(independentTaskText({ sessionUpdate: 'session_info_update', title: 'x' }), null);
  assert.equal(independentTaskText(null), null);

  let ids = 0;
  const now = () => 1700000000000;
  const registry = createSubagentTaskRegistry({ sessionId: 'session-a', now, makeId: () => 'run-' + ++ids });
  const run = registry.start({ modelId: 'prov-1:model-a', reasoningEffort: 'high' });
  assert.equal(run.runId, 'task-run-1');
  assert.equal(run.sessionId, 'session-a');
  assert.equal(run.state, 'running');
  assert.equal(run.abort.signal.aborted, false);
  assert.equal(registry.active(), run);
  assert.equal(registry.owns(run.runId), true);
  assert.deepEqual(registry.runningEvent(run.runId), {
    version: 1,
    sessionId: 'session-a',
    runId: 'task-run-1',
    type: 'snapshot',
    snapshot: {
      state: 'running',
      support: { stream: [], progress: false, outputRead: 'none', cancel: true },
      startedAtEpochSeconds: 1700000000,
      modelId: 'prov-1:model-a',
      reasoningEffort: 'high',
    },
  });
  assert.equal(registry.start({ modelId: 'prov-1:model-a' }), null);
  const foreign = createSubagentTaskRegistry({ sessionId: 'session-b', now, makeId: () => 'foreign' });
  assert.equal(foreign.cancel(run.runId), null);
  assert.equal(foreign.owns(run.runId), false);
  assert.equal(run.abort.signal.aborted, false);
  const firstCancel = registry.cancel(run.runId);
  assert.equal(firstCancel.fresh, true);
  assert.equal(run.abort.signal.aborted, true);
  const secondCancel = registry.cancel(run.runId);
  assert.equal(secondCancel.fresh, false);
  const settled = registry.settle(run.runId, 'cancelled');
  assert.equal(settled.event.snapshot.state, 'cancelled');
  assert.deepEqual(settled.event.snapshot.reason, { code: 'cancelled' });
  assert.equal(settled.event.snapshot.endedAtEpochSeconds, 1700000000);
  assert.equal(settled.event.snapshot.support.cancel, true);
  assert.equal(registry.settle(run.runId, 'completed'), null);
  assert.equal(registry.cancel(run.runId), null);
  assert.equal(registry.runningEvent(run.runId), null);
  assert.equal(registry.get(run.runId), null);
  assert.equal(registry.owns(run.runId), false);
  assert.equal(registry.active(), null);

  const successor = registry.start({ modelId: 'prov-1:model-a', reasoningEffort: null });
  assert.equal(successor.runId, 'task-run-2');
  assert.equal(registry.active(), successor);
  assert.equal(registry.settle(run.runId, 'failed', 'error'), null);
  assert.equal(registry.active(), successor);
  const completed = registry.settle(successor.runId, 'completed');
  assert.equal(completed.event.snapshot.state, 'completed');
  assert.equal(Object.hasOwn(completed.event.snapshot, 'reason'), false);
  assert.equal(registry.active(), null);

  const failedRun = registry.start({});
  const failed = registry.settle(failedRun.runId, 'failed', 'error');
  assert.deepEqual(failed.event.snapshot.reason, { code: 'error' });
  assert.equal(Object.hasOwn(failed.event.snapshot.reason, 'message'), false);

  const uniqueA = createSubagentTaskRegistry({ sessionId: 'session-u1' });
  const uniqueB = createSubagentTaskRegistry({ sessionId: 'session-u2' });
  const a = uniqueA.start({});
  const b = uniqueB.start({});
  assert.notEqual(a.runId, b.runId);
  assert.equal(a.sessionId, 'session-u1');
  assert.equal(b.sessionId, 'session-u2');
  assert.equal(createSubagentTaskRegistry({}).start({}), null);
});

test('an expected workspace is validated before the child session can create a thread', async () => {
  assert.throws(
    () => createAlmaSession({ sessionId: 'x', cwd: REPO_ROOT, baseUrl: ENDPOINT, expectedWorkspaceId: '' }),
    (err) => err.code === 'ALMA_INVALID_ARGUMENT'
  );
  assert.throws(
    () => createAlmaSession({ sessionId: 'x', cwd: REPO_ROOT, baseUrl: ENDPOINT, expectedWorkspaceId: 7 }),
    (err) => err.code === 'ALMA_INVALID_ARGUMENT'
  );
  assert.throws(
    () =>
      createAlmaSession({
        sessionId: 'x',
        cwd: REPO_ROOT,
        baseUrl: ENDPOINT,
        threadId: 'thread-1',
        workspaceId: 'ws-1',
        expectedWorkspaceId: 'ws-2',
      }),
    (err) => err.code === 'ALMA_INVALID_ARGUMENT'
  );
  const session = createAlmaSession({ sessionId: 'x', cwd: REPO_ROOT, baseUrl: ENDPOINT, expectedWorkspaceId: 'ws-1' });
  await session.close();
});


test('a failing visible send still settles the task registry and clears the active run', async () => {
  const now = () => 1700000000000;
  let ids = 0;
  const registry = createSubagentTaskRegistry({ sessionId: 'session-send', now, makeId: () => 'send-' + ++ids });
  const run = registry.start({ modelId: 'prov-1:model-a', reasoningEffort: 'high' });
  let announced = 0;
  const event = await settleIndependentSubagentRun({
    registry,
    runId: run.runId,
    state: 'failed',
    reasonCode: 'error',
    onFailure: async () => {
      throw new Error('send failed');
    },
    announce: async () => {
      announced += 1;
      throw new Error('announce failed');
    },
  });
  assert.equal(event.snapshot.state, 'failed');
  assert.deepEqual(event.snapshot.reason, { code: 'error' });
  assert.equal(announced, 1);
  assert.equal(registry.active(), null);
  assert.equal(registry.settle(run.runId, 'completed'), null);
  const successor = registry.start({ modelId: 'prov-1:model-a', reasoningEffort: null });
  assert.equal(successor.runId, 'task-send-2');
  assert.equal(registry.active(), successor);
  await registry.settle(successor.runId, 'completed');
});


test('isolated subagent child ownership, isolation update and readback fail closed', async () => {
  const creationExpected = { parentThreadId: 'parent-1', workspaceId: 'workspace-1', model: 'prov-1:model-a' };
  const created = { id: 'child-1', workspaceId: 'workspace-1', model: 'prov-1:model-a' };
  assert.equal(sessionModule.childThreadMatchesOwnership(created, creationExpected), true);
  assert.equal(sessionModule.childThreadMatchesOwnership({ ...created, messages: [] }, creationExpected), true);
  assert.equal(sessionModule.childThreadMatchesOwnership({ ...created, isGenerating: false }, creationExpected), true);
  for (const bad of [
    { ...created, id: 'parent-1' },
    { ...created, id: '' },
    { ...created, id: '   ' },
    { ...created, id: '.' },
    { ...created, id: '..' },
    { ...created, id: undefined },
    { ...created, workspaceId: 'workspace-2' },
    { ...created, workspaceId: undefined },
    { ...created, model: 'prov-1:model-b' },
    { ...created, model: null },
    { ...created, model: undefined },
    { ...created, isGenerating: true },
    { ...created, busy: true },
    { ...created, activity: { generating: true } },
    { ...created, messages: [{ id: 'message-1' }] },
    { ...created, messages: null },
    { ...created, messages: 'message' },
    null,
    [],
  ]) {
    assert.equal(sessionModule.childThreadMatchesOwnership(bad, creationExpected), false, JSON.stringify(bad));
  }
  for (const badExpected of [
    { ...creationExpected, parentThreadId: '' },
    { ...creationExpected, parentThreadId: undefined },
    { ...creationExpected, workspaceId: '' },
    { ...creationExpected, workspaceId: undefined },
    { ...creationExpected, model: '' },
    { ...creationExpected, model: undefined },
    null,
  ]) {
    assert.equal(sessionModule.childThreadMatchesOwnership(created, badExpected), false);
  }

  const expected = { parentThreadId: 'parent-1', threadId: 'child-1', workspaceId: 'workspace-1', model: 'prov-1:model-a' };
  const readback = {
    id: 'child-1',
    workspaceId: 'workspace-1',
    model: 'prov-1:model-a',
    isIncognito: true,
    metadata: { isolated: true },
    skillIds: [],
    messages: [],
    isGenerating: false,
  };
  assert.equal(sessionModule.isIsolatedChildThread(readback, expected), true);
  const invalid = [
    null,
    [],
    { ...readback, id: 'parent-1' },
    { ...readback, id: 'child-2' },
    { ...readback, id: '   ' },
    { ...readback, id: '.' },
    { ...readback, id: '..' },
    { ...readback, id: undefined },
    { ...readback, workspaceId: 'workspace-2' },
    { ...readback, workspaceId: undefined },
    { ...readback, model: 'prov-1:model-b' },
    { ...readback, model: null },
    { ...readback, model: undefined },
    { ...readback, isIncognito: false },
    { ...readback, isIncognito: 'true' },
    { ...readback, isIncognito: undefined },
    { ...readback, metadata: {} },
    { ...readback, metadata: { isolated: false } },
    { ...readback, metadata: { isolated: 'true' } },
    { ...readback, metadata: null },
    { ...readback, metadata: undefined },
    { ...readback, skillIds: ['skill-1'] },
    { ...readback, skillIds: null },
    { ...readback, skillIds: undefined },
    { ...readback, messages: [{ id: 'message-1' }] },
    { ...readback, messages: null },
    { ...readback, messages: undefined },
    { ...readback, isGenerating: true },
    { ...readback, isGenerating: undefined },
  ];
  for (const bad of invalid) {
    assert.equal(sessionModule.isIsolatedChildThread(bad, expected), false, JSON.stringify(bad));
  }
  for (const badExpected of [
    { ...expected, parentThreadId: '' },
    { ...expected, threadId: '' },
    { ...expected, threadId: '   ' },
    { ...expected, threadId: '.' },
    { ...expected, threadId: '..' },
    { ...expected, workspaceId: '' },
    { ...expected, model: '' },
    null,
  ]) {
    assert.equal(sessionModule.isIsolatedChildThread(readback, badExpected), false);
  }
  assert.equal(sessionModule.verifiedIsolatedChildThreadId(readback, expected), 'child-1');
  assert.equal(sessionModule.verifiedIsolatedChildThreadId({ ...readback, isIncognito: false }, expected), null);
  assert.equal(sessionModule.verifiedIsolatedChildThreadId({ ...readback, messages: [{ id: 'message-1' }] }, expected), null);
  assert.equal(sessionModule.verifiedIsolatedChildThreadId({ ...readback, id: '.' }, expected), null);
  assert.equal(sessionModule.verifiedIsolatedChildThreadId({ ...readback, model: 'prov-1:model-b' }, expected), null);

  assert.deepEqual(sessionModule.isolatedThreadUpdate(), { isIncognito: true, metadata: { isolated: true }, skillIds: [] });
  const firstUpdate = sessionModule.isolatedThreadUpdate();
  firstUpdate.skillIds.push('mutated');
  assert.deepEqual(sessionModule.isolatedThreadUpdate().skillIds, []);
  assert.equal(typeof sessionModule.ISOLATED_THREAD_TITLE, 'string');
  assert.ok(sessionModule.ISOLATED_THREAD_TITLE.trim().length > 0);
  const creationBody = sessionModule.isolatedThreadCreationBody('workspace-1', {
    model: 'prov-1:model-a',
    reasoningEffort: 'high',
  });
  assert.deepEqual(creationBody, {
    title: sessionModule.ISOLATED_THREAD_TITLE,
    workspaceId: 'workspace-1',
    model: 'prov-1:model-a',
    reasoningEffort: 'high',
  });
  assert.deepEqual(
    Object.keys(creationBody).sort(),
    ['model', 'reasoningEffort', 'title', 'workspaceId']
  );
  assert.equal(
    sessionModule.isolatedThreadCreationBody('workspace-1', { model: 'prov-1:model-a', reasoningEffort: null }).title,
    sessionModule.ISOLATED_THREAD_TITLE
  );
  assert.equal(JSON.stringify(creationBody).includes('机密任务'), false);
  assert.equal(JSON.stringify(creationBody).includes('parent-1'), false);
  const distinctBody = sessionModule.isolatedThreadCreationBody('workspace-1', {
    model: 'prov-1:model-a',
    reasoningEffort: 'low',
  });
  assert.equal(distinctBody.title, creationBody.title);
  distinctBody.title = 'mutated';
  assert.equal(sessionModule.isolatedThreadCreationBody('workspace-1', { model: 'prov-1:model-a', reasoningEffort: 'low' }).title, sessionModule.ISOLATED_THREAD_TITLE);

  assert.throws(
    () =>
      buildIndependentSubagentPlan({
        task: '机密任务',
        cwd: REPO_ROOT,
        baseUrl: ENDPOINT,
        expectedWorkspaceId: 'workspace-1',
        selection: { model: 'prov-1:model-a', reasoningEffort: 'high' },
      }),
    (err) => err.code === 'ALMA_INVALID_PARAMS' && !err.message.includes('workspace-1')
  );
  assert.throws(
    () =>
      buildIndependentSubagentPlan({
        task: '机密任务',
        cwd: REPO_ROOT,
        baseUrl: ENDPOINT,
        expectedWorkspaceId: 'workspace-1',
        parentThreadId: '',
        selection: { model: 'prov-1:model-a', reasoningEffort: 'high' },
      }),
    (err) => err.code === 'ALMA_INVALID_PARAMS' && !err.message.includes('机密任务')
  );
  const plan = buildIndependentSubagentPlan({
    task: '机密任务',
    cwd: REPO_ROOT,
    baseUrl: ENDPOINT,
    expectedWorkspaceId: 'workspace-1',
    parentThreadId: 'parent-1',
    selection: { model: 'prov-1:model-a', reasoningEffort: 'high' },
  });
  assert.equal(plan.session.isolatedParentThreadId, 'parent-1');
  assert.equal(plan.session.expectedWorkspaceId, 'workspace-1');
  assert.deepEqual(plan.prompt, { text: '机密任务' });
  for (const key of ['threadId', 'workspaceId', 'ensureRecord', 'usageLedger', 'initialTitle', 'signal']) {
    assert.equal(Object.hasOwn(plan.session, key), false, key);
  }

  assert.throws(
    () =>
      createAlmaSession({
        sessionId: 'x',
        cwd: REPO_ROOT,
        baseUrl: ENDPOINT,
        isolatedParentThreadId: 'parent-1',
        threadId: 'thread-1',
        workspaceId: 'workspace-1',
      }),
    (err) => err.code === 'ALMA_INVALID_ARGUMENT' && !err.message.includes('parent-1') && !err.message.includes('thread-1')
  );
  assert.throws(
    () => createAlmaSession({ sessionId: 'x', cwd: REPO_ROOT, baseUrl: ENDPOINT, isolatedParentThreadId: 'parent-1' }),
    (err) => err.code === 'ALMA_INVALID_ARGUMENT' && !err.message.includes('parent-1')
  );
  assert.throws(
    () => createAlmaSession({ sessionId: 'x', cwd: REPO_ROOT, baseUrl: ENDPOINT, isolatedParentThreadId: '' }),
    (err) => err.code === 'ALMA_INVALID_ARGUMENT'
  );
  assert.throws(
    () => createAlmaSession({ sessionId: 'x', cwd: REPO_ROOT, baseUrl: ENDPOINT, isolatedParentThreadId: 7, expectedWorkspaceId: 'workspace-1' }),
    (err) => err.code === 'ALMA_INVALID_ARGUMENT'
  );
  const normal = createAlmaSession({
    sessionId: 'normal',
    cwd: REPO_ROOT,
    baseUrl: ENDPOINT,
    threadId: 'thread-1',
    workspaceId: 'workspace-1',
    expectedWorkspaceId: 'workspace-1',
  });
  await normal.close();
  const isolated = createAlmaSession({
    sessionId: 'isolated',
    cwd: REPO_ROOT,
    baseUrl: ENDPOINT,
    expectedWorkspaceId: 'workspace-1',
    isolatedParentThreadId: 'parent-1',
  });
  await isolated.close();
});

test('settled task runs release state, old ids stay inert and blank text is not an answer', async () => {
  let ids = 0;
  const now = () => 1700000000000;
  const registry = createSubagentTaskRegistry({ sessionId: 'session-release', now, makeId: () => 'release-' + ++ids });
  const finished = registry.start({});
  assert.equal(finished.runId, 'task-release-1');
  registry.settle(finished.runId, 'completed');
  assert.equal(registry.cancel('task-unknown'), null);
  assert.equal(registry.settle('task-unknown', 'cancelled'), null);
  assert.equal(registry.owns('task-unknown'), false);
  assert.equal(registry.get('task-unknown'), null);
  assert.equal(registry.runningEvent('task-unknown'), null);
  assert.equal(registry.active(), null);

  const cancelledRun = registry.start({ modelId: 'prov-1:model-a' });
  assert.equal(cancelledRun.runId, 'task-release-2');
  const cancelled = registry.cancel(cancelledRun.runId);
  assert.equal(cancelled.fresh, true);
  assert.equal(cancelledRun.abort.signal.aborted, true);
  const cancelledEvent = registry.settle(cancelledRun.runId, 'cancelled');
  assert.equal(cancelledEvent.event.snapshot.state, 'cancelled');
  assert.equal(registry.get(cancelledRun.runId), null);
  assert.equal(registry.owns(cancelledRun.runId), false);
  assert.equal(registry.cancel(cancelledRun.runId), null);
  assert.equal(registry.settle(cancelledRun.runId, 'completed'), null);
  assert.equal(registry.active(), null);

  const successor = registry.start({ modelId: 'prov-1:model-a' });
  assert.equal(successor.runId, 'task-release-3');
  assert.equal(registry.settle(cancelledRun.runId, 'failed', 'error'), null);
  assert.equal(registry.cancel(cancelledRun.runId), null);
  assert.equal(registry.active(), successor);
  const releasedSuccessor = await settleIndependentSubagentRun({
    registry,
    runId: successor.runId,
    state: 'failed',
    reasonCode: 'error',
    onFailure: async () => {
      throw new Error('failure notice exploded');
    },
    announce: async () => {
      throw new Error('announce exploded');
    },
  });
  assert.equal(releasedSuccessor.snapshot.state, 'failed');
  assert.equal(registry.get(successor.runId), null);
  assert.equal(registry.active(), null);
  const afterFailure = registry.start({});
  assert.equal(afterFailure.runId, 'task-release-4');
  registry.settle(afterFailure.runId, 'completed');
  assert.equal(registry.active(), null);
  assert.equal(registry.get(afterFailure.runId), null);

  const spaced = independentTaskText({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '  \n\t ' } });
  assert.equal(spaced, '  \n\t ');
  assert.equal(subagentsModule.hasIndependentTaskText(spaced), false);
  assert.equal(subagentsModule.hasIndependentTaskText('   '), false);
  assert.equal(subagentsModule.hasIndependentTaskText('\u00a0\u3000'), false);
  assert.equal(subagentsModule.hasIndependentTaskText(' 可见回答 '), true);
  assert.equal(subagentsModule.hasIndependentTaskText(''), false);
  assert.equal(subagentsModule.hasIndependentTaskText(null), false);
});
