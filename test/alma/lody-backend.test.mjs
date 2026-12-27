import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  createAlmaBackend,
  goalSnapshot,
  resolveAdditionalDirectories,
  resolvePermissionMode,
} from '../../src/alma/backend.mjs';
import { buildHistoryResult } from '../../src/alma/history.mjs';
import { distillTitle, stripHostWrappers } from '../../src/alma/titles.mjs';
import { AVAILABLE_COMMANDS, formatCompact, formatGoal, formatStatus, parseLocalCommand } from '../../src/alma/commands.mjs';

const ENDPOINT = 'http://127.0.0.1:23001';

async function tempRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'alma-lody-backend-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function recordName(sessionId) {
  return createHash('sha256').update(sessionId, 'utf8').digest('hex') + '.json';
}

async function writeRecord(stateDir, record) {
  await mkdir(stateDir, { recursive: true });
  await writeFile(path.join(stateDir, recordName(record.sessionId)), JSON.stringify(record), 'utf8');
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

test('local command routing keeps unknown slash commands for the model', () => {
  assert.deepEqual(parseLocalCommand('/compact'), { name: 'compact', args: '' });
  assert.deepEqual(parseLocalCommand('  /status  '), { name: 'status', args: '' });
  assert.deepEqual(parseLocalCommand('/goal'), { name: 'goal', action: 'show' });
  assert.deepEqual(parseLocalCommand('/goal pause'), { name: 'goal', action: 'pause' });
  assert.deepEqual(parseLocalCommand('/goal resume'), { name: 'goal', action: 'resume' });
  assert.deepEqual(parseLocalCommand('/goal 把测试补齐并跑一遍'), { name: 'goal', action: 'set', objective: '把测试补齐并跑一遍' });
  assert.equal(parseLocalCommand('/tools'), null);
  assert.equal(parseLocalCommand('/tool echo {}'), null);
  assert.equal(parseLocalCommand('普通消息'), null);
  assert.equal(parseLocalCommand(undefined), null);
  assert.deepEqual(AVAILABLE_COMMANDS.map((command) => command.name), ['compact', 'status', 'goal']);
  for (const command of AVAILABLE_COMMANDS) assert.equal(typeof command.description, 'string');
});

test('command output is readable and reports real results', () => {
  assert.equal(formatGoal(null), '当前线程没有目标。');
  assert.equal(formatGoal({ objective: '过验收', status: 'active' }), '目标: 过验收' + '\n' + '状态: 进行中');
  assert.equal(formatCompact({ success: true, compactedCount: 3, savedTokens: 120 }), '压缩完成: 合并 3 条消息, 节省 120 tokens');
  assert.equal(formatCompact({ success: false, code: 'already-compacting' }), '压缩未执行: already-compacting');
  assert.equal(formatCompact(null), '压缩未返回结果。');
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

test('capabilities advertise only the extensions this branch implements', async (t) => {
  const stateDir = await tempRoot(t);
  const backend = createAlmaBackend({ stateDir });
  const lody = backend.agentCapabilities._meta.lody;
  assert.deepEqual(lody.goal, { version: 1, actions: ['set', 'pause', 'resume', 'clear'], controlActions: ['pause', 'clear'] });
  assert.deepEqual(lody.compaction, { version: 1 });
  assert.deepEqual(lody.sessionHistory, { version: 1 });
  assert.deepEqual(lody.sessionArchive, { version: 1, mode: 'title-marker' });
  assert.equal(lody.usage.version, 1);
  assert.equal(lody.sessionTitle.version, 1);
  assert.equal(backend.agentCapabilities.loadSession, true);
  assert.deepEqual(backend.agentCapabilities.sessionCapabilities.fork, {});
  const stateless = createAlmaBackend({});
  assert.equal(stateless.agentCapabilities.loadSession, false);
  assert.equal(stateless.agentCapabilities._meta.lody.sessionHistory, undefined);
  assert.equal(stateless.agentCapabilities._meta.lody.sessionArchive, undefined);
  assert.deepEqual(stateless.agentCapabilities._meta.lody.goal, lody.goal);
});

test('history read rejects sessions this backend does not own', async (t) => {
  const stateDir = await tempRoot(t);
  const backend = createAlmaBackend({ stateDir });
  await writeRecord(stateDir, ownedRecord('foreign-endpoint', { endpoint: 'http://127.0.0.1:29999' }));
  await writeRecord(stateDir, ownedRecord('foreign-workspace', { workspacePath: '/srv/other' }));
  await writeRecord(stateDir, ownedRecord('valid-shaped'));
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
  const root = await tempRoot(t);
  const stateDir = path.join(root, 'state');
  const backend = createAlmaBackend({ stateDir });
  await assert.rejects(
    () => backend.openSession({ action: 'new', sessionId: 's1', cwd: root, systemPrompt: 'be nice' }),
    (err) => err.code === 'ALMA_UNSUPPORTED'
  );
  await assert.rejects(
    () => backend.openSession({ action: 'new', sessionId: 's1', cwd: root, additionalDirectories: ['relative/dir'] }),
    (err) => err.code === 'ALMA_INVALID_PARAMS'
  );
  await assert.rejects(
    () => backend.openSession({ action: 'new', sessionId: 's1', cwd: root, additionalDirectories: [path.join(root, '..')] }),
    (err) => err.code === 'ALMA_UNSUPPORTED'
  );
  await mkdir(path.join(root, 'inside'));
  await assert.rejects(
    () => backend.openSession({ action: 'load', sessionId: 'missing', cwd: root, additionalDirectories: [path.join(root, 'inside')] }),
    (err) => err.code === 'ALMA_NOT_FOUND'
  );
});

test('additional directories must be real and inside the session workspace', async (t) => {
  const root = await tempRoot(t);
  const inside = path.join(root, 'inside');
  await mkdir(inside);
  await writeFile(path.join(root, 'file.txt'), 'x', 'utf8');
  assert.deepEqual(await resolveAdditionalDirectories([inside, inside], root), [inside]);
  assert.deepEqual(await resolveAdditionalDirectories(undefined, root), []);
  await assert.rejects(() => resolveAdditionalDirectories('nope', root), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => resolveAdditionalDirectories([path.join(root, 'missing')], root), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => resolveAdditionalDirectories([path.join(root, 'file.txt')], root), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(
    () => resolveAdditionalDirectories(new Array(17).fill(inside), root),
    (err) => err.code === 'ALMA_INVALID_PARAMS'
  );
  await assert.rejects(
    () => resolveAdditionalDirectories([inside], root + '/nested'),
    (err) => err.code === 'ALMA_UNSUPPORTED'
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