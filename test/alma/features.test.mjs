import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  startFakeAlma,
  chatMessage,
  messageAddedFrame,
  messageDeltaFrame,
  threadGenerating,
  generationCompletedFrame,
  generationErrorFrame,
  generationStoppedFrame,
  titleGeneratedFrame,
  todoUpdateFrame,
  subagentMessageAddedFrame,
  subagentMessageDeltaFrame,
  subagentMessageCompletedFrame,
} from './fixtures/fake-alma.mjs';
import { createAlmaBackend } from '../../src/alma/index.mjs';

const MODELS = [
  { providerId: 'prov-1', providerName: 'Provider 1', providerType: 'openai', id: 'model-a', name: 'Model A', capabilities: { reasoning: true, reasoningLevels: ['low', 'medium', 'high'] } },
  { providerId: 'prov-1', providerName: 'Provider 1', providerType: 'openai', id: 'model-b', name: 'Model B', capabilities: { reasoning: false } },
  { providerId: 'prov-1', providerName: 'Provider 1', providerType: 'openai', id: 'model-c', name: 'Model C', capabilities: { reasoning: true } },
];

const NATIVE_TOOLS = [
  'Task',
  'TodoWrite',
  'EnterPlanMode',
  'ExitPlanMode',
  'Skill',
  'SlashCommand',
  'Bash',
  'BashOutput',
  'KillShell',
  'Glob',
  'Grep',
  'Read',
  'Edit',
  'Write',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
  'ToolSearch',
];

const workRoot = path.resolve(process.cwd(), '.work');
const workRootExisted = await fs.access(workRoot).then(() => true, () => false);

async function removeOwnDir(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) await removeOwnDir(target);
    else await fs.unlink(target).catch(() => {});
  }
  await fs.rmdir(dir).catch(() => {});
}

async function makeStateDir(t) {
  await fs.mkdir(workRoot, { recursive: true });
  const dir = await fs.mkdtemp(path.join(workRoot, 'alma-features-'));
  t.after(async () => {
    await removeOwnDir(dir);
    if (!workRootExisted) await fs.rmdir(workRoot).catch(() => {});
  });
  return dir;
}

async function listFiles(dir) {
  try {
    return (await fs.readdir(dir)).sort();
  } catch {
    return [];
  }
}

function recordName(sessionId) {
  return crypto.createHash('sha256').update(sessionId).digest('hex') + '.json';
}

async function writeRecord(dir, record) {
  await fs.writeFile(path.join(dir, recordName(record.sessionId)), JSON.stringify(record));
}

function assertFeatureRequests(requests, server) {
  for (const req of requests) {
    const key = req.method + ' ' + req.path;
    if (key === 'GET /api/models' || key === 'POST /api/workspaces/resolve-path' || key === 'POST /api/threads') continue;
    if (req.method === 'GET' && req.path === '/api/threads') {
      assert.ok(req.query && typeof req.query.ids === 'string' && req.query.ids.length > 0, 'GET /api/threads must use ids');
      for (const id of req.query.ids.split(',').filter(Boolean)) {
        assert.ok(server.threads.some((t) => t.id === id), 'thread id must belong to this test');
      }
      continue;
    }
    const scoped = /^\/api\/threads\/([^/]+)\/(run-status|messages|branch)$/.exec(req.path);
    if (scoped) {
      const id = decodeURIComponent(scoped[1]);
      assert.ok(server.threads.some((t) => t.id === id), 'thread id must belong to this test');
      assert.equal(req.method, scoped[2] === 'branch' ? 'POST' : 'GET');
      continue;
    }
    const putMatch = /^\/api\/threads\/([^/]+)$/.exec(req.path);
    if (req.method === 'PUT' && putMatch) {
      const id = decodeURIComponent(putMatch[1]);
      assert.ok(server.threads.some((t) => t.id === id), 'thread id must belong to this test');
      continue;
    }
    assert.fail('unexpected request ' + key);
  }
}

function simpleCompletion(conn, threadId, messageId) {
  conn.send(threadGenerating(threadId, true));
  conn.send(messageAddedFrame(chatMessage({ id: messageId, threadId, role: 'assistant', parts: [] })));
  conn.send(generationCompletedFrame(threadId, { assistantMessageId: messageId, turnEndReason: 'stop' }));
}

test('backend capabilities depend on stateDir and unsupported persistent features are rejected', async (t) => {
  const dir = await makeStateDir(t);
  const without = createAlmaBackend({ baseUrl: 'http://127.0.0.1:23001' });
  assert.equal(without.agentCapabilities.loadSession, false);
  assert.deepEqual(without.agentCapabilities.promptCapabilities, { image: true, audio: false, embeddedContext: true });
  assert.notEqual(without.agentCapabilities.sessionCapabilities.close, undefined);
  assert.equal(without.agentCapabilities.sessionCapabilities.options, undefined);
  assert.notEqual(without.agentCapabilities.sessionCapabilities.title, undefined);
  assert.equal(without.agentCapabilities.sessionCapabilities.resume, undefined);
  assert.equal(without.agentCapabilities.sessionCapabilities.list, undefined);
  assert.equal(without.agentCapabilities.sessionCapabilities.fork, undefined);
  assert.equal(without.agentCapabilities.sessionCapabilities.archive, undefined);
  assert.equal(without.agentCapabilities.sessionCapabilities.delete, undefined);
  assert.equal(without.agentCapabilities.sessionCapabilities.status, undefined);
  assert.equal(without.agentCapabilities.sessionCapabilities.additionalDirectories, undefined);
  assert.equal(without.agentCapabilities.sessionCapabilities.systemPrompt, undefined);
  assert.equal(without.agentCapabilities._meta.lody.usage.version, 1);
  assert.equal(without.agentCapabilities._meta.lody.sessionTitle.version, 1);
  assert.equal(without.agentCapabilities._meta.lody.subagentEvents.version, 1);
  assert.equal(without.agentCapabilities._meta.lody.forkAtTurn, undefined);
  assert.equal(without.agentCapabilities._meta.lody.sessionArchive, undefined);
  assert.deepEqual(without.agentCapabilities._meta.lody.steering, { version: 1, transport: 'request', upstreamTurn: 'same', configPolicy: 'active' });
  assert.deepEqual(without.agentCapabilities._meta.lody.goal, {
    version: 1,
    actions: ['set', 'pause', 'resume', 'clear'],
    controlActions: ['pause', 'clear'],
    promptActions: ['set', 'resume'],
  });
  assert.deepEqual(without.agentCapabilities._meta.lody.subagents, { version: 1, lifecycle: true, list: true, cancel: true, output: true });
  assert.deepEqual(without.agentCapabilities._meta.lody.compaction, { version: 1 });
  assert.equal(without.agentCapabilities._meta.lody.sessionHistory, undefined);
  assert.deepEqual(without.agentCapabilities._meta.lody.sessionActivity, { version: 1 });
  assert.deepEqual(without.agentCapabilities._meta.lody.worktreeProject, { version: 1 });
  assert.equal(without.agentCapabilities._meta.lody.tasks, undefined);
  await assert.rejects(() => without.listSessions({}), (err) => err.code === 'ALMA_UNSUPPORTED');
  await assert.rejects(() => without.setArchived({ sessionId: 's', archived: true }), (err) => err.code === 'ALMA_UNSUPPORTED');
  await assert.rejects(() => without.openSession({ action: 'load', sessionId: 's', cwd: '/work/project' }), (err) => err.code === 'ALMA_NOT_FOUND');
  assert.throws(() => createAlmaBackend({ baseUrl: 'http://127.0.0.1:23001', stateDir: 'relative/dir' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  const withDir = createAlmaBackend({ baseUrl: 'http://127.0.0.1:23001', stateDir: dir });
  assert.equal(withDir.agentCapabilities.loadSession, true);
  assert.notEqual(withDir.agentCapabilities.sessionCapabilities.resume, undefined);
  assert.notEqual(withDir.agentCapabilities.sessionCapabilities.list, undefined);
  assert.notEqual(withDir.agentCapabilities.sessionCapabilities.fork, undefined);
  assert.equal(withDir.agentCapabilities._meta.lody.forkAtTurn.version, 1);
  assert.deepEqual(withDir.agentCapabilities._meta.lody.sessionArchive, { version: 1, mode: 'native' });
  assert.notEqual(withDir.agentCapabilities.sessionCapabilities.archive, undefined);
  assert.notEqual(withDir.agentCapabilities.sessionCapabilities.delete, undefined);
  assert.notEqual(withDir.agentCapabilities.sessionCapabilities.status, undefined);
  assert.notEqual(withDir.agentCapabilities.sessionCapabilities.options, undefined);
  assert.deepEqual(withDir.agentCapabilities._meta.lody.sessionHistory, { version: 1 });
  assert.deepEqual(await listFiles(dir), []);
});

test('new session and option probe have no side effects and selected model and reasoning reach send frames', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const probe = await backend.openSession({ action: 'new', sessionId: 'probe-1', cwd: '/work/project-a' });
  assert.equal(probe.configOptions.length, 3);
  const modelOpt = probe.configOptions[0];
  assert.equal(modelOpt.id, 'model');
  assert.equal(modelOpt.type, 'select');
  assert.equal(modelOpt.category, 'model');
  assert.equal(modelOpt.currentValue, 'prov-1:model-a');
  assert.deepEqual(modelOpt.options.map((o) => o.value), ['prov-1:model-a', 'prov-1:model-b', 'prov-1:model-c']);
  const probeEffort = probe.configOptions[1];
  assert.equal(probeEffort.id, 'reasoning_effort');
  assert.equal(probeEffort.currentValue, 'low');
  assert.deepEqual(probeEffort.options.map((o) => o.value), ['low', 'medium', 'high']);
  const probePermission = probe.configOptions[2];
  assert.equal(probePermission.id, 'permission_mode');
  assert.equal(probePermission.type, 'select');
  assert.equal(probePermission.category, 'mode');
  assert.equal(probePermission.currentValue, 'ask');
  assert.deepEqual(probePermission.options.map((o) => o.value), ['ask', 'auto']);
  assert.equal(probe.replay, undefined);
  await probe.close();
  assert.deepEqual(await listFiles(dir), []);
  assert.equal(server.threads.length, 0);
  assert.deepEqual(server.requests.map((r) => r.method + ' ' + r.path), ['GET /api/models']);

  const session = await backend.openSession({ action: 'new', sessionId: 'acp-1', cwd: '/work/project-a', initialConfig: { model: 'prov-1:model-a', reasoning_effort: 'low' } });
  assert.equal(session.configOptions.find((o) => o.id === 'model').currentValue, 'prov-1:model-a');
  const reasoning = session.configOptions.find((o) => o.id === 'reasoning_effort');
  assert.deepEqual(reasoning.options.map((o) => o.value), ['low', 'medium', 'high']);
  assert.equal(reasoning.currentValue, 'low');
  const changed = await session.setConfigOption({ configId: 'reasoning_effort', value: 'high' });
  assert.equal(changed.configOptions.find((o) => o.id === 'reasoning_effort').currentValue, 'high');
  const switched = await session.setConfigOption({ configId: 'model', value: 'prov-1:model-c' });
  assert.equal(switched.configOptions.find((o) => o.id === 'model').currentValue, 'prov-1:model-c');
  assert.equal(switched.configOptions.find((o) => o.id === 'reasoning_effort'), undefined);
  await assert.rejects(() => session.setConfigOption({ configId: 'reasoning_effort', value: 'high' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => session.setConfigOption({ configId: 'model', value: 'prov-1:nope' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => session.setConfigOption({ configId: 'unknown', value: 'x' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => session.setConfigOption({ configId: 'model', value: true }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await session.setConfigOption({ configId: 'model', value: 'prov-1:model-a' });
  const set = await session.setConfigOption({ configId: 'reasoning_effort', value: 'medium' });
  assert.equal(set.configOptions.find((o) => o.id === 'reasoning_effort').currentValue, 'medium');
  assert.equal(server.threads.length, 0);
  assert.deepEqual(await listFiles(dir), []);

  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--m');
  const result = await session.prompt({ text: 'hello' });
  assert.equal(result.stopReason, 'end_turn');
  const generate = server.frames.find((f) => f.type === 'generate_response');
  assert.equal(generate.data.model, 'prov-1:model-a');
  assert.equal(generate.data.reasoningEffort, 'medium');
  assert.deepEqual(generate.data.tools, NATIVE_TOOLS);
  assert.equal('noTools' in generate.data, false);
  assert.equal('enabledMCPServerIds' in generate.data, false);
  assert.deepEqual(generate.data.userMessage, { role: 'user', parts: [{ type: 'text', text: 'hello' }] });
  assert.equal(server.threads.length, 1);
  assert.equal(server.threads[0].model, session.configOptions.find((o) => o.id === 'model').currentValue);
  const files = await listFiles(dir);
  assert.equal(files.length, 1);
  const recordRaw = await fs.readFile(path.join(dir, files[0]), 'utf8');
  assert.ok(!recordRaw.includes('hello'));
  assert.ok(!recordRaw.includes('model-a'));
  assert.ok(!recordRaw.includes('medium'));
  const record = JSON.parse(recordRaw);
  assert.deepEqual(Object.keys(record).sort(), ['cwd', 'endpoint', 'sessionId', 'threadId', 'version', 'workspaceId', 'workspacePath']);
  await assert.rejects(() => backend.openSession({ action: 'new', sessionId: 'acp-1', cwd: '/work/project-a' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => backend.openSession({ action: 'new', sessionId: 'bad-1', cwd: '/work/project-a', initialConfig: { model: 'prov-1:model-a', extra: 'x' } }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => backend.openSession({ action: 'new', sessionId: 'bad-2', cwd: '/work/project-a', initialConfig: { model: 'prov-1:model-a', reasoning_effort: 'ultra' } }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => backend.openSession({ action: 'new', sessionId: 'bad-3', cwd: '/work/project-a', _meta: { lody: {} } }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assertFeatureRequests(server.requests, server);
  await session.close();
});

test('multiple sessions survive factory rebuild with list, load replay, resume, and ownership exclusions', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  let replyCount = 0;
  server.onGenerate = (frame, conn) => {
    const threadId = frame.data.threadId;
    replyCount += 1;
    const userText = frame.data.userMessage.parts.map((p) => p.text || '').join('');
    const userMsg = server.addMessage(threadId, { role: 'user', parts: [{ type: 'text', text: userText }] });
    const mid = threadId + '--a' + replyCount;
    server.addMessage(threadId, { id: mid, role: 'assistant', parts: [{ type: 'text', text: 'reply ' + replyCount }] });
    const thread = server.threads.find((x) => x.id === threadId);
    thread.metadata.activePath = [...(thread.metadata.activePath || []), userMsg.id, mid];
    conn.send(threadGenerating(threadId, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: 'assistant', parts: [{ type: 'text', state: 'streaming', text: 'reply ' + replyCount }] })));
    conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: 'stop' }));
  };
  const backend1 = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const s1 = await backend1.openSession({ action: 'new', sessionId: 's1', cwd: '/work/project-a' });
  const s2 = await backend1.openSession({ action: 'new', sessionId: 's2', cwd: '/work/project-b' });
  await s1.prompt({ text: 'one' });
  await s1.prompt({ text: 'two' });
  await s2.prompt({ text: 'other' });
  await s1.close();
  await s2.close();
  assert.equal(server.threads.length, 2);
  const thread1 = 'thread-1';
  const thread2 = 'thread-2';
  server.addMessage(thread1, { id: 'abandoned-1', role: 'assistant', parts: [{ type: 'text', text: 'ABANDONED' }] });
  server.addMessage(thread1, { id: 'subagent-1', role: 'assistant', parts: [{ type: 'text', text: 'SUBAGENT' }], parentToolCallId: 'call-1' });
  const backend2 = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const listedA = await backend2.listSessions({ cwd: '/work/project-a' });
  assert.deepEqual(listedA.sessions.map((s) => s.sessionId), ['s1']);
  assert.equal(listedA.sessions[0].cwd, '/work/project-a');
  assert.equal(listedA.sessions[0].title, 'one');
  assert.equal(listedA.sessions[0].updatedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(listedA.nextCursor, undefined);
  const listedB = await backend2.listSessions({ cwd: '/work/project-b' });
  assert.deepEqual(listedB.sessions.map((s) => s.sessionId), ['s2']);
  assert.equal(listedB.sessions[0].title, 'other');
  const listedAll = await backend2.listSessions({});
  assert.deepEqual(listedAll.sessions.map((s) => s.sessionId), ['s1', 's2']);
  await assert.rejects(() => backend2.listSessions({ cwd: 'relative' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => backend2.listSessions({ cursor: 'not-a-valid-cursor' }), (err) => err.code === 'ALMA_INVALID_PARAMS');

  const loaded = await backend2.openSession({ action: 'load', sessionId: 's1', cwd: '/work/project-a' });
  assert.deepEqual(loaded.replay, [
    { sessionUpdate: 'user_message_chunk', messageId: 'msg-1', content: { type: 'text', text: 'one' } },
    { sessionUpdate: 'agent_message_chunk', messageId: 'thread-1--a1', content: { type: 'text', text: 'reply 1' } },
    { sessionUpdate: 'user_message_chunk', messageId: 'msg-2', content: { type: 'text', text: 'two' } },
    { sessionUpdate: 'agent_message_chunk', messageId: 'thread-1--a2', content: { type: 'text', text: 'reply 2' } },
  ]);
  assert.ok(!JSON.stringify(loaded.replay).includes('ABANDONED'));
  assert.ok(!JSON.stringify(loaded.replay).includes('SUBAGENT'));
  assert.ok(!loaded.replay.some((u) => u.sessionUpdate === 'usage_update'));
  assert.equal(loaded.configOptions.find((o) => o.id === 'model').currentValue, 'prov-1:model-a');
  await loaded.prompt({ text: 'three' });
  const generateFrames = server.frames.filter((f) => f.type === 'generate_response');
  assert.equal(generateFrames[generateFrames.length - 1].data.threadId, thread1);
  assert.equal(server.requests.filter((r) => r.method === 'POST' && r.path === '/api/threads').length, 2);
  await loaded.close();

  const resumed = await backend2.openSession({ action: 'resume', sessionId: 's2', cwd: '/work/project-b' });
  assert.equal(resumed.replay, undefined);
  await resumed.prompt({ text: 'four' });
  const afterResume = server.frames.filter((f) => f.type === 'generate_response');
  assert.equal(afterResume[afterResume.length - 1].data.threadId, thread2);
  assert.equal(server.requests.filter((r) => r.method === 'POST' && r.path === '/api/threads').length, 2);
  await resumed.close();

  const requestsBeforeWrong = server.requests.length;
  await assert.rejects(() => backend2.openSession({ action: 'load', sessionId: 's1', cwd: '/work/project-b' }), (err) => err.code === 'ALMA_NOT_FOUND');
  assert.equal(server.requests.length, requestsBeforeWrong);
  const backendOtherEndpoint = createAlmaBackend({ baseUrl: 'http://127.0.0.1:9', stateDir: dir });
  await assert.rejects(() => backendOtherEndpoint.openSession({ action: 'load', sessionId: 's1', cwd: '/work/project-a' }), (err) => err.code === 'ALMA_NOT_FOUND');

  const endpoint = server.url;
  await writeRecord(dir, { version: 1, sessionId: 'foreign-ws', endpoint, cwd: '/work/project-a', workspaceId: 'ws-2', workspacePath: '/work/project-b', threadId: thread2 });
  await assert.rejects(() => backend2.openSession({ action: 'load', sessionId: 'foreign-ws', cwd: '/work/project-a' }), (err) => err.code === 'ALMA_NOT_FOUND');
  await writeRecord(dir, { version: 1, sessionId: 'foreign-thread', endpoint, cwd: '/work/project-a', workspaceId: 'ws-1', workspacePath: '/work/project-a', threadId: thread2 });
  const messageRequestsBefore = server.requests.filter((r) => r.path.endsWith('/messages')).length;
  await assert.rejects(() => backend2.openSession({ action: 'load', sessionId: 'foreign-thread', cwd: '/work/project-a' }), (err) => err.code === 'ALMA_NOT_FOUND');
  assert.equal(server.requests.filter((r) => r.path.endsWith('/messages')).length, messageRequestsBefore);

  await fs.writeFile(path.join(dir, recordName('corrupt')), '{not json');
  const listedAfterCorrupt = await backend2.listSessions({});
  assert.ok(!listedAfterCorrupt.sessions.some((s) => s.sessionId === 'corrupt'));
  await assert.rejects(() => backend2.openSession({ action: 'load', sessionId: 'corrupt', cwd: '/work/project-a' }), (err) => err.code === 'ALMA_NOT_FOUND');

  await writeRecord(dir, { version: 1, sessionId: 'link-target', endpoint, cwd: '/work/project-a', workspaceId: 'ws-1', workspacePath: '/work/project-a', threadId: thread1 });
  await fs.symlink(recordName('link-target'), path.join(dir, recordName('link-session')));
  const listedWithLink = await backend2.listSessions({});
  assert.ok(!listedWithLink.sessions.some((s) => s.sessionId === 'link-session'));
  await assert.rejects(() => backend2.openSession({ action: 'load', sessionId: 'link-session', cwd: '/work/project-a' }), (err) => err.code === 'ALMA_NOT_FOUND');

  const foreignMessage = { id: 'foreign-msg', threadId: 'other-thread', message: { id: 'foreign-msg', role: 'assistant', parts: [{ type: 'text', text: 'FOREIGN' }] }, timestamp: '2026-01-01T00:00:00.000Z', metadata: {}, createdAt: '', updatedAt: '' };
  server.state.messagesForThread = (id, all) => [...all.filter((m) => m.threadId === id), foreignMessage];
  await assert.rejects(() => backend2.openSession({ action: 'load', sessionId: 's1', cwd: '/work/project-a' }), (err) => err.code === 'ALMA_NOT_FOUND');
  server.state.messagesForThread = null;

  assertFeatureRequests(server.requests, server);
});

test('titles, title frames, fork positioning and reversible single-thread archive work on owned threads', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--m' + server.frames.filter((f) => f.type === 'generate_response').length);
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const s1 = await backend.openSession({ action: 'new', sessionId: 's1', cwd: '/work/project-a' });
  await s1.prompt({ text: 'first' });
  const thread1 = 'thread-1';
  server.addMessage(thread1, { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'q1' }] });
  server.addMessage(thread1, { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'r1' }] });
  server.addMessage(thread1, { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'q2' }] });
  server.addMessage(thread1, { id: 'a2', role: 'assistant', parts: [{ type: 'text', text: 'r2' }] });
  server.threads.find((x) => x.id === thread1).metadata.activePath = ['u1', 'a1', 'u2', 'a2'];

  const renamed = await s1.setTitle({ title: '  New Title  ' });
  assert.deepEqual(renamed, { title: 'New Title' });
  const titlePuts = server.requests.filter((r) => r.method === 'PUT' && r.path === '/api/threads/' + thread1);
  assert.equal(titlePuts.length, 1);
  assert.deepEqual(titlePuts[0].body, { title: 'New Title' });
  assert.equal(server.threads.find((x) => x.id === thread1).title, 'New Title');
  await assert.rejects(() => s1.setTitle({ title: '   ' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.equal(server.requests.filter((r) => r.method === 'PUT' && r.path === '/api/threads/' + thread1).length, 1);

  const pending = await backend.openSession({ action: 'new', sessionId: 'pending-title', cwd: '/work/project-a' });
  const threadsBeforePending = server.threads.length;
  const putsBeforePending = server.requests.filter((r) => r.method === 'PUT').length;
  assert.deepEqual(await pending.setTitle({ title: 'Pending Title' }), { title: 'Pending Title' });
  assert.equal(server.threads.length, threadsBeforePending);
  assert.equal(server.requests.filter((r) => r.method === 'PUT').length, putsBeforePending);
  await pending.prompt({ text: 'seed' });
  const threadCreates = server.requests.filter((r) => r.method === 'POST' && r.path === '/api/threads');
  assert.equal(threadCreates[threadCreates.length - 1].body.title, 'Pending Title');
  assert.equal(server.threads.find((x) => x.id === 'thread-2').title, 'Pending Title');
  await pending.close();

  const titleUpdates = [];
  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    const mid = id + '--title-turn';
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId: id, role: 'assistant', parts: [] })));
    conn.send(titleGeneratedFrame(id, 'Generated From Alma'));
    conn.send(titleGeneratedFrame(id, 'Generated From Alma'));
    conn.send(generationCompletedFrame(id, { assistantMessageId: mid, turnEndReason: 'stop' }));
  };
  await s1.prompt({ text: 'titled', onUpdate: (u) => titleUpdates.push(u) });
  const infoUpdates = titleUpdates.filter((u) => u.sessionUpdate === 'session_info_update');
  assert.deepEqual(infoUpdates, [{ sessionUpdate: 'session_info_update', title: 'Generated From Alma', _meta: { lody: { titleSource: 'generated' } } }]);

  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--fork-' + server.frames.filter((f) => f.type === 'generate_response').length);
  const threadsBeforeFork = server.threads.length;
  const fork1 = await backend.openSession({ action: 'fork', sessionId: 'fork-1', cwd: '/work/project-a', sourceSessionId: 's1', turnId: 'a1' });
  assert.equal(fork1.replay, undefined);
  const branchRequests = server.requests.filter((r) => r.method === 'POST' && r.path === '/api/threads/' + thread1 + '/branch');
  assert.equal(branchRequests.length, 1);
  assert.deepEqual(branchRequests[0].body, { targetMessageId: 'a1' });
  assert.equal(server.threads.length, threadsBeforeFork + 1);
  const branchThread = server.threads[server.threads.length - 1];
  assert.equal(branchThread.metadata.branchOf, thread1);
  assert.equal(branchThread.workspaceId, 'ws-1');
  assert.deepEqual(server.messages.filter((m) => m.threadId === branchThread.id).map((m) => m.message.parts[0].text), ['q1', 'r1']);
  assert.equal((await listFiles(dir)).includes(recordName('fork-1')), true);
  await fork1.prompt({ text: 'continue branch' });
  const forkFrame = server.frames.filter((f) => f.type === 'generate_response').slice(-1)[0];
  assert.equal(forkFrame.data.threadId, branchThread.id);
  await fork1.close();

  const branchBeforeInvalid = server.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/branch')).length;
  await assert.rejects(() => backend.openSession({ action: 'fork', sessionId: 'fork-bad', cwd: '/work/project-a', sourceSessionId: 's1', turnId: 'missing' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.equal(server.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/branch')).length, branchBeforeInvalid);
  assert.equal((await listFiles(dir)).includes(recordName('fork-bad')), false);
  await assert.rejects(() => backend.openSession({ action: 'fork', sessionId: 's1', cwd: '/work/project-a', sourceSessionId: 's1' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => backend.openSession({ action: 'fork', sessionId: 'fork-wrong-cwd', cwd: '/work/project-b', sourceSessionId: 's1' }), (err) => err.code === 'ALMA_NOT_FOUND');
  await assert.rejects(() => backend.openSession({ action: 'new', sessionId: 'non-fork', cwd: '/work/project-a', turnId: 'a1' }), (err) => err.code === 'ALMA_INVALID_PARAMS');

  const fork2 = await backend.openSession({ action: 'fork', sessionId: 'fork-2', cwd: '/work/project-a', sourceSessionId: 's1' });
  const branchRequests2 = server.requests.filter((r) => r.method === 'POST' && r.path === '/api/threads/' + thread1 + '/branch');
  assert.deepEqual(branchRequests2[branchRequests2.length - 1].body, { targetMessageId: 'a2' });
  const fork2Thread = server.threads[server.threads.length - 1];
  assert.equal(server.messages.filter((m) => m.threadId === fork2Thread.id).length, 4);
  await fork2.close();

  const parentThread = server.threads.find((x) => x.id === thread1);
  const titleBeforeArchive = parentThread.title;
  const leadChild = server.seedThread({ id: 'lead-child', workspaceId: parentThread.workspaceId, title: 'lead child', metadata: { leadParentId: thread1, gtdStatus: 'todo' } });
  const archivePuts = () => server.requests.filter((r) => r.method === 'PUT' && r.path === '/api/threads/' + thread1);
  const putsBeforeArchive = archivePuts().length;
  assert.deepEqual(await backend.setArchived({ sessionId: 's1', archived: true }), {});
  assert.equal(archivePuts().length, putsBeforeArchive + 1);
  assert.deepEqual(archivePuts().slice(-1)[0].body, { metadata: { gtdStatus: 'archived' } });
  assert.equal(parentThread.title, titleBeforeArchive);
  assert.equal(parentThread.metadata.gtdStatus, 'archived');
  assert.equal(leadChild.metadata.gtdStatus, 'archived');
  assert.equal(leadChild.metadata.leadStatusCascade.to, 'archived');
  assert.deepEqual(await backend.setArchived({ sessionId: 's1', archived: true }), {});
  assert.equal(archivePuts().length, putsBeforeArchive + 1);
  assert.deepEqual(await backend.setArchived({ sessionId: 's1', archived: false }), {});
  assert.equal(archivePuts().length, putsBeforeArchive + 2);
  assert.deepEqual(archivePuts().slice(-1)[0].body, { metadata: { gtdStatus: 'inbox' } });
  assert.equal(parentThread.metadata.gtdStatus, 'inbox');
  assert.equal(leadChild.metadata.gtdStatus, 'inbox');
  assert.equal(leadChild.metadata.leadStatusCascade.to, 'inbox');
  assert.deepEqual(await backend.setArchived({ sessionId: 's1', archived: false }), {});
  assert.equal(archivePuts().length, putsBeforeArchive + 2);
  await backend.setArchived({ sessionId: 's1', archived: true });
  parentThread.title = 'User Renamed';
  assert.deepEqual(await backend.setArchived({ sessionId: 's1', archived: false }), {});
  assert.equal(parentThread.title, 'User Renamed');
  assert.equal(parentThread.metadata.gtdStatus, 'inbox');
  assert.equal(archivePuts().length, putsBeforeArchive + 4);
  await assert.rejects(() => backend.setArchived({ sessionId: 'unknown', archived: true }), (err) => err.code === 'ALMA_NOT_FOUND');
  await assert.rejects(() => backend.setArchived({ sessionId: 's1', archived: 'yes' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.equal(server.requests.some((r) => r.method === 'DELETE'), false);
  assertFeatureRequests(server.requests, server);
  await s1.close();
});

test('prompt content blocks map in order without text duplication and unsupported blocks reject explicitly', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'blocks-session', cwd: '/work/project-a' });
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');
  let frameParts = null;
  server.onGenerate = (frame, conn) => {
    frameParts = frame.data.userMessage.parts;
    simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--m');
  };
  const blocks = [
    { type: 'text', text: 'Look' },
    { type: 'resource_link', name: 'doc.txt', uri: 'file:///work/doc.txt', mimeType: 'text/plain', description: 'a doc' },
    { type: 'resource', resource: { uri: 'file:///work/emb.txt', mimeType: 'text/plain', text: 'embedded body' } },
    { type: 'image', mimeType: 'image/png', data: png },
  ];
  const result = await session.prompt({ text: 'DOUBLE', blocks, onUpdate: () => {} });
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(frameParts.length, 4);
  assert.deepEqual(frameParts[0], { type: 'text', text: 'Look' });
  assert.equal(frameParts[1].type, 'text');
  assert.match(frameParts[1].text, /^\[resource_link /);
  assert.ok(frameParts[1].text.includes('file:///work/doc.txt'));
  assert.ok(frameParts[1].text.includes('doc.txt'));
  assert.equal(frameParts[2].type, 'text');
  assert.ok(frameParts[2].text.includes('file:///work/emb.txt'));
  assert.ok(frameParts[2].text.includes('embedded body'));
  assert.deepEqual(frameParts[3], { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,' + png });
  assert.ok(!JSON.stringify(frameParts).includes('DOUBLE'));
  const badCases = [
    [{ type: 'audio', mimeType: 'audio/wav', data: 'AAAA' }],
    [{ type: 'resource', resource: { uri: 'file:///bin', mimeType: 'application/octet-stream', blob: 'AAAA' } }],
    [{ type: 'image', mimeType: 'text/plain', data: 'AAAA' }],
    [{ type: 'image', mimeType: 'image/png', data: 'not base64 !!' }],
    [],
    [{ type: 'text', text: 42 }],
  ];
  for (const bad of badCases) {
    await assert.rejects(() => session.prompt({ text: 'x', blocks: bad }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  }
  assert.equal(server.frames.filter((f) => f.type === 'generate_response').length, 1);
  assertFeatureRequests(server.requests, server);
  await session.close();
});

test('prompt maps reasoning, plan, title, subagent events and cumulative usage without double counting', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'usage-session', cwd: '/work/project-a' });
  let turn = 0;
  server.onGenerate = (frame, conn) => {
    turn += 1;
    const id = frame.data.threadId;
    const mid = id + '--m' + turn;
    server.setThreadStatus(id, { busy: true, state: 'running' });
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId: id, role: 'assistant', parts: [{ type: 'text', state: 'streaming', text: '' }] })));
    if (turn === 1) {
      conn.send(
        messageDeltaFrame(id, mid, [
          { type: 'part_add', messageId: mid, threadId: id, seq: 1, partIndex: 0, part: { type: 'reasoning', text: '', state: 'streaming' } },
          { type: 'text_append', messageId: mid, threadId: id, seq: 2, partIndex: 0, partType: 'reasoning', text: 'think ' },
          { type: 'text_append', messageId: mid, threadId: id, seq: 3, partIndex: 1, partType: 'text', text: 'answer' },
        ])
      );
      conn.send({ type: 'context_usage_update', data: { threadId: id, usagePercent: 5, totalTokens: 50, contextWindow: 1000 } });
      conn.send(
        todoUpdateFrame(id, [
          { content: 'step a', status: 'pending', updatedAt: '' },
          { content: 'step b', status: 'in_progress', updatedAt: '' },
          { content: 'step c', status: 'completed', updatedAt: '' },
        ])
      );
      conn.send(titleGeneratedFrame(id, 'Alma Generated Title'));
      const context = { taskId: 'task-1', threadId: id, parentMessageId: 'parent-m', parentToolCallId: 'call-1', subagentMessageId: 'sub-1', model: 'prov-1:model-a', reasoningEffort: 'high' };
      conn.send(subagentMessageAddedFrame(context, { id: 'sub-1', role: 'assistant', parts: [{ type: 'text', text: 'sub ' }] }));
      conn.send(subagentMessageDeltaFrame(context, [{ type: 'text_append', messageId: 'sub-1', threadId: id, seq: 1, partIndex: 0, partType: 'text', text: 'agent' }]));
      conn.send(subagentMessageCompletedFrame(context, { id: 'sub-1', role: 'assistant', parts: [{ type: 'text', text: 'sub agent' }] }));
      server.setThreadStatus(id, { busy: false, state: 'done' });
      conn.send(
        generationCompletedFrame(id, {
          assistantMessageId: mid,
          turnEndReason: 'stop',
          model: 'model-a',
          providerId: 'prov-1',
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, reasoningTokens: 5, cachedInputTokens: 10, cacheWriteInputTokens: 2 },
        })
      );
    } else {
      conn.send(messageDeltaFrame(id, mid, [{ type: 'text_append', messageId: mid, threadId: id, seq: 1, partIndex: 0, partType: 'text', text: 'second' }]));
      server.setThreadStatus(id, { busy: false, state: 'done' });
      conn.send(
        generationCompletedFrame(id, {
          assistantMessageId: mid,
          turnEndReason: 'stop',
          model: 'model-a',
          providerId: 'prov-1',
          usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14, reasoningTokens: 0, cachedInputTokens: 0 },
        })
      );
    }
  };
  const updates1 = [];
  const notifications1 = [];
  const order = [];
  const onUpdate = async (update) => {
    order.push('u-start');
    updates1.push(update);
    await new Promise((resolve) => setTimeout(resolve, 1));
    order.push('u-end');
  };
  const onNotification = async (method, params) => {
    order.push('n-start');
    notifications1.push({ method, params });
    await new Promise((resolve) => setTimeout(resolve, 1));
    order.push('n-end');
  };
  const result1 = await session.prompt({ text: 'go', onUpdate, onNotification });
  assert.equal(result1.stopReason, 'end_turn');
  assert.equal(order.length, (updates1.length + notifications1.length) * 2);
  for (let i = 0; i < order.length; i += 2) {
    assert.equal(order[i], order[i].includes('u') ? 'u-start' : 'n-start');
    assert.equal(order[i + 1], order[i].includes('u') ? 'u-end' : 'n-end');
  }
  assert.deepEqual(updates1.filter((u) => u.sessionUpdate === 'agent_thought_chunk').map((u) => u.content.text), ['think ']);
  assert.deepEqual(updates1.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text), ['answer']);
  assert.deepEqual(updates1.filter((u) => u.sessionUpdate === 'usage_update'), [{ sessionUpdate: 'usage_update', used: 50, size: 1000 }]);
  assert.deepEqual(
    updates1.filter((u) => u.sessionUpdate === 'plan'),
    [
      {
        sessionUpdate: 'plan',
        entries: [
          { content: 'step a', priority: 'medium', status: 'pending' },
          { content: 'step b', priority: 'medium', status: 'in_progress' },
          { content: 'step c', priority: 'medium', status: 'completed' },
        ],
      },
    ]
  );
  assert.deepEqual(updates1.filter((u) => u.sessionUpdate === 'session_info_update'), [
    { sessionUpdate: 'session_info_update', title: 'Alma Generated Title', _meta: { lody: { titleSource: 'generated' } } },
  ]);
  assert.equal(updates1.some((u) => ['subagent_update', 'compaction_update', 'notice'].includes(u.sessionUpdate)), false);
  const subagentEvents = notifications1.filter((n) => n.method === '_lody/subagents/event');
  assert.ok(subagentEvents.length >= 4);
  for (const event of subagentEvents) {
    assert.equal(event.params.version, 1);
    assert.equal(event.params.sessionId, 'usage-session');
    assert.equal(event.params.runId, 'task-1');
  }
  const snapshots = subagentEvents.filter((e) => e.params.type === 'snapshot');
  assert.equal(snapshots[0].params.snapshot.state, 'running');
  assert.equal(snapshots[0].params.snapshot.parentToolCallId, 'call-1');
  assert.equal(snapshots[0].params.snapshot.modelId, 'prov-1:model-a');
  assert.equal(snapshots[0].params.snapshot.reasoningEffort, 'high');
  assert.deepEqual(snapshots[0].params.snapshot.support, { stream: ['text', 'thought', 'tool'], progress: true, outputRead: 'final_tail', cancel: true });
  assert.equal(snapshots[snapshots.length - 1].params.snapshot.state, 'completed');
  const subagentOutputs = subagentEvents.filter((e) => e.params.type === 'output');
  assert.equal(subagentOutputs.map((e) => e.params.update.content.text).join(''), 'sub agent');
  const usageEvents = notifications1.filter((n) => n.method === '_lody/session/usage_update');
  assert.equal(usageEvents.length, 1);
  const usage1 = usageEvents[0].params;
  const row1 = { inputTokens: 88, outputTokens: 15, cacheReadInputTokens: 10, cacheCreationInputTokens: 2, reasoningOutputTokens: 5 };
  assert.deepEqual(usage1.usage, row1);
  assert.deepEqual(usage1.delta.usage, row1);
  assert.deepEqual(usage1.modelUsage, { 'prov-1:model-a': row1 });
  assert.deepEqual(usage1.delta.modelUsage, { 'prov-1:model-a': row1 });
  assert.equal(usage1.sessionId, 'usage-session');
  assert.equal(typeof usage1._meta.lody.usageScopeId, 'string');
  assert.ok(usage1._meta.lody.usageScopeId.length > 0);
  assert.equal(usage1.usage.costUSD, undefined);
  assert.equal(usage1.modelUsage['prov-1:model-a'].costUSD, undefined);
  assert.ok(notifications1.every((n) => n.params.sessionId === 'usage-session'));

  const notifications2 = [];
  const updates2 = [];
  const result2 = await session.prompt({ text: 'again', onUpdate: (u) => updates2.push(u), onNotification: (method, params) => notifications2.push({ method, params }) });
  assert.equal(result2.stopReason, 'end_turn');
  const usageEvents2 = notifications2.filter((n) => n.method === '_lody/session/usage_update');
  assert.equal(usageEvents2.length, 1);
  const usage2 = usageEvents2[0].params;
  const row2 = { inputTokens: 10, outputTokens: 4, cacheReadInputTokens: 0 };
  const sum = { inputTokens: 98, outputTokens: 19, cacheReadInputTokens: 10, cacheCreationInputTokens: 2, reasoningOutputTokens: 5 };
  assert.deepEqual(usage2.usage, row2);
  assert.deepEqual(usage2.delta.usage, row2);
  assert.deepEqual(usage2.modelUsage, { 'prov-1:model-a': sum });
  assert.deepEqual(usage2.delta.modelUsage, { 'prov-1:model-a': row2 });
  assert.equal(usage2._meta.lody.usageScopeId, usage1._meta.lody.usageScopeId);
  assert.equal(updates2.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text).join(''), 'second');
  assertFeatureRequests(server.requests, server);
  await session.close();
});

test('unnumbered generation_error is not downgraded by a late stopped frame during state verification', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'error-session', cwd: '/work/project-a' });
  let capturedConn = null;
  server.onGenerate = (frame, conn) => {
    capturedConn = conn;
    const id = frame.data.threadId;
    server.setThreadStatus(id, { busy: true, state: 'running' });
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: id + '--m', threadId: id, role: 'assistant', parts: [{ type: 'text', state: 'streaming', text: 'partial' }] })));
    conn.send(generationErrorFrame(id, 'real failure'));
  };
  const gate = server.hold('GET /api/threads/thread-1/run-status');
  const pending = session.prompt({ text: 'fail', onUpdate: () => {} });
  await server.waitFor(() => server.requests.some((r) => r.path === '/api/threads/thread-1/run-status'));
  capturedConn.send(generationStoppedFrame('thread-1'));
  capturedConn.send(threadGenerating('thread-1', false));
  server.setThreadStatus('thread-1', { busy: false, state: 'done' });
  gate.release();
  await assert.rejects(
    pending,
    (err) => err.code === 'ALMA_TURN_ERROR' && /real failure/.test(err.message)
  );
  assertFeatureRequests(server.requests, server);
  await session.close();
});

test('model option failures leave standard sessions working and unsupported config is rejected', async (t) => {
  const server = await startFakeAlma({ models: MODELS, failures: { 'GET /api/models': { status: 500, error: 'models down' } } });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'no-models', cwd: '/work/project-a' });
  assert.deepEqual(session.configOptions, []);
  await assert.rejects(() => session.setConfigOption({ configId: 'model', value: 'prov-1:model-a' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--m');
  const result = await session.prompt({ text: 'hi' });
  assert.equal(result.stopReason, 'end_turn');
  const generate = server.frames.find((f) => f.type === 'generate_response');
  assert.equal(generate.data.model, undefined);
  assert.equal(generate.data.reasoningEffort, undefined);
  assert.deepEqual(generate.data.tools, NATIVE_TOOLS);
  assert.equal('noTools' in generate.data, false);
  assert.equal('enabledMCPServerIds' in generate.data, false);
  await assert.rejects(() => backend.openSession({ action: 'new', sessionId: 'bad-init', cwd: '/work/project-a', initialConfig: { model: 'prov-1:model-a' } }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.equal(server.threads.length, 1);
  assert.equal(server.requests.some((r) => r.path.includes('/settings') || r.path.includes('/providers') || r.path.includes('/mcp-servers')), false);
  assertFeatureRequests(server.requests, server);
  await session.close();
});

test('listSessions paginates owned records with an opaque cursor and never reads the full thread list', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  const workspace = server.ensureWorkspace('/work/project-p');
  const total = 51;
  for (let i = 0; i < total; i++) {
    const sessionId = 'page-' + String(i).padStart(2, '0');
    const threadId = 'page-thread-' + i;
    const updatedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    server.seedThread({ id: threadId, title: 'Page ' + i, workspaceId: workspace.id, updatedAt });
    await writeRecord(dir, {
      version: 1,
      sessionId,
      endpoint: server.url,
      cwd: '/work/project-p',
      workspaceId: workspace.id,
      workspacePath: '/work/project-p',
      threadId,
    });
  }
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const first = await backend.listSessions({ cwd: '/work/project-p' });
  assert.equal(first.sessions.length, 50);
  assert.equal(typeof first.nextCursor, 'string');
  assert.equal(first.sessions[0].sessionId, 'page-50');
  const second = await backend.listSessions({ cwd: '/work/project-p', cursor: first.nextCursor });
  assert.equal(second.sessions.length, 1);
  assert.equal(second.sessions[0].sessionId, 'page-00');
  assert.equal(second.nextCursor, undefined);
  const ids = new Set([...first.sessions, ...second.sessions].map((s) => s.sessionId));
  assert.equal(ids.size, total);
  const threadListRequests = server.requests.filter((r) => r.method === 'GET' && r.path === '/api/threads');
  assert.ok(threadListRequests.length >= 2);
  assert.ok(threadListRequests.every((r) => typeof r.query.ids === 'string' && r.query.ids.length > 0));
  assertFeatureRequests(server.requests, server);
});

test('aborted openSession leaves no session, record or thread behind', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const gate = server.hold('GET /api/models');
  const controller = new AbortController();
  const pending = backend.openSession({ action: 'new', sessionId: 'abort-1', cwd: '/work/project-a', signal: controller.signal });
  await server.waitFor(() => server.requests.some((r) => r.path === '/api/models'));
  controller.abort();
  gate.release();
  await assert.rejects(pending, (err) => err.code === 'ALMA_ABORTED');
  assert.deepEqual(await listFiles(dir), []);
  assert.equal(server.threads.length, 0);
  const again = await backend.openSession({ action: 'new', sessionId: 'abort-1', cwd: '/work/project-a' });
  assert.ok(again);
  await again.close();
  assert.deepEqual(await listFiles(dir), []);

  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--m');
  const seeded = await backend.openSession({ action: 'new', sessionId: 'seed-load', cwd: '/work/project-a' });
  await seeded.prompt({ text: 'seed' });
  await seeded.close();
  const messageGate = server.hold('GET /api/threads/thread-1/messages');
  const loadController = new AbortController();
  const loadPending = backend.openSession({ action: 'load', sessionId: 'seed-load', cwd: '/work/project-a', signal: loadController.signal });
  await server.waitFor(() => server.requests.some((r) => r.path === '/api/threads/thread-1/messages'));
  loadController.abort();
  messageGate.release();
  await assert.rejects(loadPending, (err) => err.code === 'ALMA_ABORTED');
  const reloaded = await backend.openSession({ action: 'load', sessionId: 'seed-load', cwd: '/work/project-a' });
  assert.equal(Array.isArray(reloaded.replay), true);
  await reloaded.close();
  assertFeatureRequests(server.requests, server);
});
