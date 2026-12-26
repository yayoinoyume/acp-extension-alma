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
  subagentMessageAddedFrame,
  subagentMessageDeltaFrame,
  subagentMessageCompletedFrame,
} from './fixtures/fake-alma.mjs';
import { createAlmaBackend } from '../../src/alma/index.mjs';

const MODELS = [
  { providerId: 'prov-1', providerName: 'Provider 1', providerType: 'openai', id: 'model-a', name: 'Model A', capabilities: { reasoning: true, reasoningLevels: ['low', 'medium', 'high'] } },
  { providerId: 'prov-1', providerName: 'Provider 1', providerType: 'openai', id: 'model-b', name: 'Model B', capabilities: { reasoning: false } },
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
  const dir = await fs.mkdtemp(path.join(workRoot, 'alma-parity-'));
  t.after(async () => {
    await removeOwnDir(dir);
    if (!workRootExisted) await fs.rmdir(workRoot).catch(() => {});
  });
  return dir;
}

function recordName(sessionId) {
  return crypto.createHash('sha256').update(sessionId).digest('hex') + '.json';
}

function simpleCompletion(conn, threadId, messageId, text = 'ok') {
  conn.send(threadGenerating(threadId, true));
  conn.send(messageAddedFrame(chatMessage({ id: messageId, threadId, role: 'assistant', parts: [{ type: 'text', text }] })));
  conn.send(generationCompletedFrame(threadId, { assistantMessageId: messageId, turnEndReason: 'stop' }));
}

function waitFor(check, timeoutMs = 3000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      let value = null;
      try {
        value = check();
      } catch {
        value = null;
      }
      if (value) return resolve(value);
      if (Date.now() - started > timeoutMs) return reject(new Error('waitFor timed out'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

test('delete, status and options follow the owned session record and Alma thread', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--m');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });

  const session = await backend.openSession({ action: 'new', sessionId: 's1', cwd: '/work/project-a' });
  await session.prompt({ text: 'seed' });
  assert.deepEqual(await backend.getSessionStatus({ sessionId: 's1' }), { status: 'open' });
  assert.equal(server.requests.some((r) => r.method === 'GET' && r.path === '/api/threads/thread-1/run-status'), true);

  const defaults = await backend.getSessionOptions({});
  assert.equal(defaults.configOptions[0].id, 'model');
  assert.equal(defaults.configOptions[0].currentValue, 'prov-1:model-a');
  assert.deepEqual(defaults.configOptions[0].options.map((option) => option.value), ['prov-1:model-a', 'prov-1:model-b']);
  await session.setConfigOption({ configId: 'model', value: 'prov-1:model-a' });
  const openOptions = await backend.getSessionOptions({ sessionId: 's1' });
  assert.equal(openOptions.configOptions.find((option) => option.id === 'model').currentValue, 'prov-1:model-a');
  await assert.rejects(() => backend.getSessionOptions({ cwd: 'relative' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => backend.getSessionOptions({ sessionId: 'missing' }), (err) => err.code === 'ALMA_NOT_FOUND');

  const recordPath = path.join(dir, recordName('s1'));
  assert.equal((await fs.readdir(dir)).includes(recordName('s1')), true);
  assert.deepEqual(await backend.deleteSession({ sessionId: 's1' }), {});
  assert.equal(server.requests.some((r) => r.method === 'DELETE' && r.path === '/api/threads/thread-1'), true);
  assert.equal(server.state.deletedThreads.includes('thread-1'), true);
  assert.equal(server.threads.some((item) => item.id === 'thread-1'), false);
  assert.equal((await fs.readdir(dir)).includes(recordName('s1')), false);
  await assert.rejects(() => fs.access(recordPath), /ENOENT/);
  await assert.rejects(() => backend.deleteSession({ sessionId: 's1' }), (err) => err.code === 'ALMA_NOT_FOUND');
  await assert.rejects(() => backend.deleteSession({ sessionId: 'unknown' }), (err) => err.code === 'ALMA_NOT_FOUND');
  await assert.rejects(() => backend.getSessionStatus({ sessionId: 's1' }), (err) => err.code === 'ALMA_NOT_FOUND');
  await assert.rejects(() => backend.getSessionOptions({ sessionId: 's1' }), (err) => err.code === 'ALMA_NOT_FOUND');

  const unsaved = await backend.openSession({ action: 'new', sessionId: 's2', cwd: '/work/project-a' });
  const deletesBefore = server.requests.filter((r) => r.method === 'DELETE').length;
  assert.deepEqual(await backend.deleteSession({ sessionId: 's2' }), {});
  assert.equal(server.requests.filter((r) => r.method === 'DELETE').length, deletesBefore);
  await assert.rejects(() => backend.getSessionStatus({ sessionId: 's2' }), (err) => err.code === 'ALMA_NOT_FOUND');

  const saved = await backend.openSession({ action: 'new', sessionId: 's3', cwd: '/work/project-a' });
  await saved.prompt({ text: 'seed3' });
  await saved.close();
  assert.deepEqual(await backend.getSessionStatus({ sessionId: 's3' }), { status: 'saved' });
  server.threads.find((item) => item.id === 'thread-2').model = 'prov-1:model-a';
  const savedOptions = await backend.getSessionOptions({ sessionId: 's3' });
  assert.equal(savedOptions.configOptions.find((option) => option.id === 'model').currentValue, 'prov-1:model-a');
  assert.deepEqual(await backend.deleteSession({ sessionId: 's3' }), {});
  assert.equal((await fs.readdir(dir)).includes(recordName('s3')), false);
  assert.equal(server.threads.some((item) => item.id === 'thread-2'), false);
});

test('goal control maps Alma goal API, pauses, resumes, clears and emits snapshots', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--m');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'goal-1', cwd: '/work/project-a' });
  await session.prompt({ text: 'seed' });
  const updates = [];
  const notifications = [];
  session.setEventSink({
    update: (update) => updates.push(update),
    notification: (method, params) => notifications.push({ method, params }),
  });

  const set = await backend.goalControl({ sessionId: 'goal-1', action: 'set', objective: 'Ship the parity work' });
  assert.equal(set.goal.objective, 'Ship the parity work');
  assert.equal(set.goal.status, 'active');
  const goalPuts = () => server.requests.filter((r) => r.method === 'PUT' && r.path === '/api/threads/thread-1/goal');
  assert.deepEqual(goalPuts()[0].body, { condition: 'Ship the parity work' });
  await waitFor(() => updates.some((update) => update.sessionUpdate === 'session_info_update' && update._meta && update._meta.lody && update._meta.lody.goal && update._meta.lody.goal.objective === 'Ship the parity work'));

  const paused = await backend.goalControl({ sessionId: 'goal-1', action: 'pause' });
  assert.equal(paused.goal.status, 'paused');
  assert.deepEqual(goalPuts().slice(-1)[0].body, { condition: 'Ship the parity work', paused: true });
  await waitFor(() => updates.some((update) => update._meta && update._meta.lody && update._meta.lody.goal && update._meta.lody.goal.status === 'paused'));

  const resumed = await backend.goalControl({ sessionId: 'goal-1', action: 'resume' });
  assert.equal(resumed.goal.status, 'active');
  assert.deepEqual(goalPuts().slice(-1)[0].body, { condition: 'Ship the parity work', paused: false });

  const cleared = await backend.goalControl({ sessionId: 'goal-1', action: 'clear' });
  assert.equal(cleared.goal, null);
  assert.equal(server.requests.some((r) => r.method === 'DELETE' && r.path === '/api/threads/thread-1/goal'), true);
  await waitFor(() => updates.some((update) => update._meta && update._meta.lody && update._meta.lody.goal === null));
  assert.equal((await backend.goalControl({ sessionId: 'goal-1', action: 'pause' })).goal, null);

  const thread = server.threads.find((item) => item.id === 'thread-1');
  thread.metadata.goal = { condition: 'Done goal', setAt: 1700000000000, turnsEvaluated: 3, tokensSpent: 120, lastReason: 'met', achievedAt: 1700000100000 };
  const achieved = await backend.goalControl({ sessionId: 'goal-1', action: 'resume' });
  assert.deepEqual(achieved.goal, {
    objective: 'Done goal',
    status: 'complete',
    iterations: 3,
    lastReason: 'met',
    createdAtEpochSeconds: 1700000000,
    updatedAtEpochSeconds: 1700000100,
    tokensUsed: 120,
  });
  assert.equal(goalPuts().length, 3);

  await assert.rejects(() => backend.goalControl({ sessionId: 'goal-1', action: 'set', objective: '   ' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => backend.goalControl({ sessionId: 'goal-1', action: 'bogus' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => backend.goalControl({ sessionId: 'missing', action: 'clear' }), (err) => err.code === 'ALMA_NOT_FOUND');
  await session.close();
  const saved = await backend.goalControl({ sessionId: 'goal-1', action: 'clear' });
  assert.equal(saved.goal, null);
});

test('steer injects through thread send while a turn is active and maps failures safely', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  let conn = null;
  let threadId = null;
  let finish = null;
  server.onGenerate = (frame, c) => {
    conn = c;
    threadId = frame.data.threadId;
    c.send(threadGenerating(threadId, true));
    finish = () => {
      const mid = threadId + '--steer';
      c.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: 'assistant', parts: [{ type: 'text', text: 'done' }] })));
      c.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: 'stop' }));
    };
  };
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'steer-1', cwd: '/work/project-a' });
  const promptPromise = session.prompt({ text: 'long task' });
  await waitFor(() => conn && threadId);
  server.setThreadStatus(threadId, { busy: true, state: 'running' });
  assert.deepEqual(await backend.steer({ sessionId: 'steer-1', text: 'focus on tests' }), { outcome: 'injected' });
  const sends = server.requests.filter((r) => r.method === 'POST' && r.path === '/api/threads/' + threadId + '/send');
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].body, { text: 'focus on tests' });

  server.state.failures['POST /api/threads/' + threadId + '/send'] = { status: 409, error: 'Thread is busy' };
  assert.deepEqual(await backend.steer({ sessionId: 'steer-1', text: 'too late' }), { outcome: 'failed' });
  delete server.state.failures['POST /api/threads/' + threadId + '/send'];
  await assert.rejects(() => backend.steer({ sessionId: 'steer-1', text: '   ' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => backend.steer({ sessionId: 'missing', text: 'x' }), (err) => err.code === 'ALMA_NOT_FOUND');

  finish();
  assert.equal((await promptPromise).stopReason, 'end_turn');
  assert.deepEqual(await backend.steer({ sessionId: 'steer-1', text: 'after turn' }), { outcome: 'failed' });
});

test('subagents list, cancel and output map Alma live and stored data', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--m');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'sub-1', cwd: '/work/project-a' });
  await session.prompt({ text: 'seed' });
  server.addMessage('thread-1', {
    id: 'parent-task',
    role: 'assistant',
    parts: [
      {
        type: 'tool-Task',
        toolCallId: 'call-task',
        state: 'output-available',
        input: { description: 'Run the tests' },
        output: { taskId: 'task-done', status: 'completed', result: 'all good', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:10.000Z' },
      },
    ],
  });
  server.addMessage('thread-1', { id: 'sub-1', role: 'assistant', parentToolCallId: 'call-task', timestamp: '2026-01-01T00:00:20.000Z', metadata: { subagentTaskId: 'task-done', subagentModel: 'prov-1:model-a', subagentEffort: 'high' }, parts: [{ type: 'text', text: 'alpha' }] });
  server.addMessage('thread-1', { id: 'sub-2', role: 'assistant', parentToolCallId: 'call-task', timestamp: '2026-01-01T00:00:30.000Z', metadata: { subagentTaskId: 'task-done', subagentModel: 'prov-1:model-a' }, parts: [{ type: 'text', text: 'beta' }] });
  server.state.subagentsLive.set('thread-1', [
    {
      context: { taskId: 'task-live', threadId: 'thread-1', parentToolCallId: 'call-live', subagentMessageId: 'sub-live' },
      lastSeq: 1,
      message: { id: 'sub-live', role: 'assistant', timestamp: '2026-01-01T00:01:00.000Z', metadata: { subagentModel: 'prov-1:model-b' }, parts: [{ type: 'text', text: 'live text' }] },
    },
  ]);

  const listed = await backend.listSubagents({ sessionId: 'sub-1' });
  assert.equal(listed.tasks.length, 2);
  const done = listed.tasks.find((task) => task.taskId === 'task-done');
  assert.equal(done.description, 'alpha');
  assert.equal(done.status, 'completed');
  assert.equal(done.modelId, 'prov-1:model-a');
  assert.equal(done.thinkingEffort, 'high');
  assert.equal(done.startedAtEpochSeconds, 1767225620);
  assert.equal(done.endedAtEpochSeconds, 1767225630);
  assert.equal(server.requests.some((request) => request.method === 'GET' && request.path === '/api/threads/thread-1/messages'), false);
  const live = listed.tasks.find((task) => task.taskId === 'task-live');
  assert.equal(live.status, 'running');
  assert.equal(live.modelId, 'prov-1:model-b');
  assert.equal(live.endedAtEpochSeconds, null);
  assert.equal(live.startedAtEpochSeconds, 1767225660);
  const activeOnly = await backend.listSubagents({ sessionId: 'sub-1', activeOnly: true });
  assert.deepEqual(activeOnly.tasks.map((task) => task.taskId), ['task-live']);
  await assert.rejects(() => backend.listSubagents({ sessionId: 'sub-1', activeOnly: 'yes' }), (err) => err.code === 'ALMA_INVALID_PARAMS');

  server.state.subagentTasks.add('task-live');
  assert.deepEqual(await backend.cancelSubagent({ sessionId: 'sub-1', taskId: 'task-live', reason: 'stop' }), {});
  assert.equal(server.requests.some((r) => r.method === 'POST' && r.path === '/api/subagents/task-live/stop'), true);
  const stopPosts = server.requests.filter((r) => r.method === 'POST' && r.path.startsWith('/api/subagents/')).length;
  assert.deepEqual(await backend.cancelSubagent({ sessionId: 'sub-1', taskId: 'task-other' }), {});
  assert.equal(server.requests.filter((r) => r.method === 'POST' && r.path.startsWith('/api/subagents/')).length, stopPosts);
  assert.deepEqual(await backend.cancelSubagent({ sessionId: 'sub-1', taskId: 'task-live' }), {});
  server.state.subagentStopResponse = { status: 409, body: { error: 'not running' } };
  assert.deepEqual(await backend.cancelSubagent({ sessionId: 'sub-1', taskId: 'task-done' }), {});
  server.state.subagentStopResponse = null;

  const output = await backend.readSubagentOutput({ sessionId: 'sub-1', taskId: 'task-done' });
  assert.equal(output.output, 'alpha\nbeta');
  const tail = await backend.readSubagentOutput({ sessionId: 'sub-1', taskId: 'task-done', tail: 5 });
  assert.equal(tail.output, '\nbeta');
  assert.deepEqual(await backend.readSubagentOutput({ sessionId: 'sub-1', taskId: 'unknown' }), { output: '' });
  await assert.rejects(() => backend.readSubagentOutput({ sessionId: 'sub-1', taskId: 'task-done', tail: 0 }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => backend.listSubagents({ sessionId: 'missing' }), (err) => err.code === 'ALMA_NOT_FOUND');

  server.messages.splice(0, server.messages.length, ...server.messages.filter((message) => message.id !== 'sub-1' && message.id !== 'sub-2'));
  const beforeFallback = server.requests.length;
  const fallback = await backend.listSubagents({ sessionId: 'sub-1' });
  const fallbackDone = fallback.tasks.find((task) => task.taskId === 'task-done');
  assert.equal(fallbackDone.description, 'Run the tests');
  assert.equal(fallbackDone.startedAtEpochSeconds, 1767225600);
  assert.equal(fallbackDone.endedAtEpochSeconds, 1767225610);
  assert.equal(server.requests.slice(beforeFallback).some((request) => request.method === 'GET' && request.path === '/api/threads/thread-1/messages'), true);
});

test('session history read replays stored messages without opening the session', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--m');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'hist-1', cwd: '/work/project-a' });
  await session.prompt({ text: 'seed' });
  await session.close();
  server.addMessage('thread-1', { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'question' }] });
  server.addMessage('thread-1', { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'answer' }] });
  server.threads.find((item) => item.id === 'thread-1').metadata.activePath = ['u1', 'a1'];
  const history = await backend.readSessionHistory({ sessionId: 'hist-1' });
  assert.deepEqual(history.updates, [
    { sessionUpdate: 'user_message_chunk', messageId: 'u1', content: { type: 'text', text: 'question' } },
    { sessionUpdate: 'agent_message_chunk', messageId: 'a1', content: { type: 'text', text: 'answer' } },
  ]);
  assert.deepEqual(await backend.getSessionStatus({ sessionId: 'hist-1' }), { status: 'saved' });
  await assert.rejects(() => backend.readSessionHistory({ sessionId: 'unknown' }), (err) => err.code === 'ALMA_NOT_FOUND');
});

test('session defaults resolve a real model, follow model switches and treat seed hints leniently', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--m');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });

  const seeded = await backend.openSession({ action: 'new', sessionId: 'seed-1', cwd: '/work/project-a', initialConfig: { thinking: 'high' } });
  const seededById = Object.fromEntries(seeded.configOptions.map((option) => [option.id, option]));
  assert.equal(seededById.model.currentValue, 'prov-1:model-a');
  assert.equal(seededById.reasoning_effort.currentValue, 'high');
  await seeded.close();

  const session = await backend.openSession({
    action: 'new',
    sessionId: 'seed-2',
    cwd: '/work/project-a',
    initialConfig: { model: 'lody:unknown', thinking: 'ultra' },
  });
  const optionsById = Object.fromEntries(session.configOptions.map((option) => [option.id, option]));
  assert.equal(optionsById.model.currentValue, 'prov-1:model-a');
  assert.equal(optionsById.reasoning_effort.currentValue, 'low');
  assert.deepEqual(await backend.readSessionHistory({ sessionId: 'seed-2' }), { updates: [] });

  const switched = await session.setConfigOption({ configId: 'model', value: 'prov-1:model-b' });
  assert.equal(switched.configOptions.find((option) => option.id === 'model').currentValue, 'prov-1:model-b');
  assert.equal(switched.configOptions.find((option) => option.id === 'reasoning_effort'), undefined);
  await session.prompt({ text: 'seed' });
  assert.equal(server.threads[0].model, 'prov-1:model-b');
  const generate = server.frames.filter((frame) => frame.type === 'generate_response').pop();
  assert.equal(generate.data.model, 'prov-1:model-b');
  assert.equal('reasoningEffort' in generate.data, false);

  const back = await session.setConfigOption({ configId: 'model', value: 'prov-1:model-a' });
  const backEffort = back.configOptions.find((option) => option.id === 'reasoning_effort');
  assert.equal(backEffort.currentValue, 'low');
  assert.deepEqual(backEffort.options.map((option) => option.value), ['low', 'medium', 'high']);
  await assert.rejects(() => session.setConfigOption({ configId: 'reasoning_effort', value: 'ultra' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await session.close();
});

test('session monitor emits activity changes and WS goal, compaction, subagent and task metadata', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  let threadId = null;
  let conn = null;
  server.onGenerate = (frame, c) => {
    conn = c;
    threadId = frame.data.threadId;
    const mid = threadId + '--ws';
    c.send(threadGenerating(threadId, true));
    c.send({ type: 'goal_updated', data: { threadId, goal: { condition: 'WS goal', setAt: 1700000000000, turnsEvaluated: 1 } } });
    server.broadcast({ type: 'context_compaction_started', data: { threadId, messageCount: 8 } });
    server.broadcast({ type: 'context_compacted', data: { threadId, originalTokens: 1000, compactedTokens: 300, compactedMessageCount: 8, success: true } });
    c.send(messageAddedFrame(chatMessage({
      id: mid,
      threadId,
      role: 'assistant',
      parts: [
        { type: 'tool-Task', toolCallId: 'call-task', state: 'output-available', input: { description: 'Main task' }, output: { taskId: 'task-main', status: 'completed', result: 'ok' } },
        { type: 'text', text: 'answer' },
      ],
    })));
    const context = { taskId: 'ws-task', threadId, parentToolCallId: 'call-task', subagentMessageId: 'sub-msg' };
    c.send(subagentMessageAddedFrame(context, { id: 'sub-msg', role: 'assistant', parts: [{ type: 'text', text: 'sub' }] }));
    c.send(subagentMessageDeltaFrame(context, [
      { type: 'part_add', partIndex: 1, part: { type: 'tool-Read', toolCallId: 'sub-tool', state: 'input-available', input: { path: 'x' } } },
      { type: 'text_append', partIndex: 0, partType: 'text', text: ' more' },
    ]));
    c.send(subagentMessageCompletedFrame(context, { id: 'sub-msg', role: 'assistant', parts: [{ type: 'text', text: 'sub more' }] }));
    c.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: 'stop' }));
  };
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'mon-1', cwd: '/work/project-a' });
  await waitFor(() => server.sockets.size === 1);
  const sinkUpdates = [];
  const sinkNotifications = [];
  session.setEventSink({
    update: (update) => sinkUpdates.push(update),
    notification: (method, params) => sinkNotifications.push({ method, params }),
  });
  const updates = [];
  const notifications = [];
  const result = await session.prompt({
    text: 'go',
    onUpdate: (update) => updates.push(update),
    onNotification: (method, params) => notifications.push({ method, params }),
  });
  assert.equal(result.stopReason, 'end_turn');
  await waitFor(() => sinkUpdates.concat(updates).some((update) => update.sessionUpdate === 'tool_call_update' && update._meta && update._meta.lody && update._meta.lody.activity && update._meta.lody.activity.kind === 'context_compaction'));
  const streamed = updates.concat(sinkUpdates);

  const compactionCall = streamed.find((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction');
  assert.ok(compactionCall);
  assert.deepEqual(compactionCall._meta, { lody: { activity: { version: 1, kind: 'context_compaction', automatic: true } } });
  const compactionDone = streamed.find((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === compactionCall.toolCallId);
  assert.equal(compactionDone.status, 'completed');
  assert.equal(compactionDone._meta.lody.activity.usedTokensBefore, 1000);
  assert.equal(compactionDone._meta.lody.activity.usedTokensAfter, 300);
  assert.equal(typeof compactionDone._meta.lody.activity.durationMs, 'number');

  const taskCall = updates.find((update) => update.sessionUpdate === 'tool_call' && update.toolCallId === 'call-task');
  assert.ok(taskCall);
  assert.deepEqual(taskCall._meta.lody.task, { version: 1, taskId: 'task-main', kind: 'subagent', status: 'completed', description: 'Main task', summary: 'ok' });

  const goalUpdate = sinkUpdates.find((update) => update.sessionUpdate === 'session_info_update' && update._meta && update._meta.lody && update._meta.lody.goal);
  assert.equal(goalUpdate._meta.lody.goal.objective, 'WS goal');
  assert.equal(goalUpdate._meta.lody.goal.status, 'active');
  assert.equal(goalUpdate._meta.lody.goal.createdAtEpochSeconds, 1700000000);

  const subEvents = notifications.filter((entry) => entry.method === '_lody/subagents/event').map((entry) => entry.params);
  assert.ok(subEvents.some((event) => event.type === 'snapshot' && event.snapshot.state === 'running'));
  assert.ok(subEvents.some((event) => event.type === 'progress' && event.progress.lastToolName === 'Read' && event.progress.toolCallCount === 1));
  assert.ok(subEvents.some((event) => event.type === 'output' && event.update.sessionUpdate === 'agent_message_chunk' && event.update.content.text === ' more'));
  assert.ok(subEvents.some((event) => event.type === 'snapshot' && event.snapshot.state === 'completed'));
  for (const event of subEvents) {
    assert.equal(event.version, 1);
    assert.equal(event.sessionId, 'mon-1');
    assert.equal(event.runId, 'ws-task');
  }
  assert.deepEqual(subEvents[0].snapshot.support, { stream: ['text', 'thought', 'tool'], progress: true, outputRead: 'final_tail', cancel: true });

  await waitFor(() => sinkNotifications.some((entry) => entry.method === '_lody/session/activity_update' && entry.params.state === 'idle'));
  server.setThreadStatus(threadId, { busy: true, state: 'running', backgroundShells: 2, backgroundTasks: 1 });
  await waitFor(() => sinkNotifications.some((entry) => entry.method === '_lody/session/activity_update' && entry.params.state === 'running' && entry.params.backgroundTaskCount === 3), 4000);
  server.setThreadStatus(threadId, { busy: false, state: 'idle' });
  await waitFor(() => sinkNotifications.some((entry) => entry.method === '_lody/session/activity_update' && entry.params.state === 'idle' && entry.params.backgroundTaskCount === 0), 4000);
  await session.close();
});

test('elicitation bridges user questions with thread filtering and accept, decline and cleanup', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  let conn = null;
  let threadId = null;
  let finish = null;
  server.onGenerate = (frame, c) => {
    conn = c;
    threadId = frame.data.threadId;
    c.send(threadGenerating(threadId, true));
    finish = () => {
      const mid = threadId + '--q';
      c.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: 'assistant', parts: [{ type: 'text', text: 'done' }] })));
      c.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: 'stop' }));
    };
  };
  const responses = [];
  server.state.onUserQuestionResponse = (request, response) => responses.push({ request, response });
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'elicit-1', cwd: '/work/project-a' });
  const seen = [];
  let nextResult = null;
  let pendingResolver = null;
  const promptPromise = session.prompt({
    text: 'ask me',
    requestElicitation: (request, signal) => {
      seen.push(request);
      if (typeof nextResult === 'function') return nextResult(request, signal);
      return nextResult || { action: 'decline' };
    },
  });
  await waitFor(() => conn && threadId && server.questionSockets.size === 1);
  const baseQuestions = [
    { header: 'Pick', question: 'Which one?', multiSelect: false, allowCustomAnswer: true, options: [{ label: 'A', description: 'first' }, { label: 'B' }] },
    { header: 'Many', question: 'Which many?', multiSelect: true, allowCustomAnswer: false, options: [{ label: 'X' }, { label: 'Y' }] },
  ];
  server.showQuestion({ requestId: 'foreign', source: 'claude', threadId: 'thread-other', questions: baseQuestions });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(seen.length, 0);

  nextResult = { action: 'accept', content: { question_0: 'A', question_1: ['X', 'Y'] } };
  server.showQuestion({ requestId: 'q1', source: 'claude', threadId, questions: baseQuestions });
  await waitFor(() => responses.length === 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].requestId, 'q1');
  assert.deepEqual(responses[0].response, { action: 'accept', answers: [{ selected: ['A'] }, { selected: ['X', 'Y'] }] });

  nextResult = { action: 'accept', content: { question_0: 'Custom answer' } };
  server.showQuestion({ requestId: 'q2', source: 'claude', threadId, questions: [baseQuestions[0]] });
  await waitFor(() => responses.length === 2);
  assert.deepEqual(responses[1].response, { action: 'accept', answers: [{ selected: [], custom: 'Custom answer' }] });

  server.state.failures['POST /api/handoff/user-questions'] = { status: 500 };
  const questionPosts = () => server.requests.filter((request) => request.method === 'POST' && request.path === '/api/handoff/user-questions').length;
  const postsBefore = questionPosts();
  server.showQuestion({ requestId: 'q-retry', source: 'claude', threadId, questions: [baseQuestions[0]] });
  await waitFor(() => questionPosts() > postsBefore);
  delete server.state.failures['POST /api/handoff/user-questions'];
  await waitFor(() => questionPosts() > postsBefore + 1, 4000);
  assert.equal(responses.some((entry) => entry.request.requestId === 'q-retry'), true);

  nextResult = { action: 'decline' };
  server.showQuestion({ requestId: 'q3', source: 'claude', threadId, questions: [baseQuestions[0]] });
  await waitFor(() => responses.length === 4);
  assert.deepEqual(responses[3].response, { action: 'decline' });

  nextResult = (request, signal) => new Promise((resolve) => {
    if (signal.aborted) return resolve({ action: 'accept', content: { question_0: 'A' } });
    signal.addEventListener('abort', () => resolve({ action: 'accept', content: { question_0: 'A' } }), { once: true });
  });
  server.showQuestion({ requestId: 'q4', source: 'claude', threadId, questions: [baseQuestions[0]] });
  await waitFor(() => seen.length === 5);
  finish();
  await promptPromise;
  await waitFor(() => responses.length === 5);
  assert.deepEqual(responses[4].response, { action: 'decline' });
  await waitFor(() => server.questionSockets.size === 0);
  await session.close();
});

test('goal adoption forwards goal turn updates and ends only after two idle run-status reads', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--m');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir, goalAdoptPollMs: 20 });
  const session = await backend.openSession({ action: 'new', sessionId: 'goal-adopt-1', cwd: '/work/project-a' });
  await session.prompt({ text: 'seed' });
  const threadId = session.getThreadInfo().threadId;
  const reads = () => server.requests.filter((request) => request.method === 'GET' && request.path === '/api/threads/' + threadId + '/run-status').length;

  server.setThreadStatus(threadId, { busy: true, goalRunning: true });
  const updates = [];
  let settled = false;
  const priorSockets = new Set(server.sockets);
  const adoption = session.adoptGoalTurn({ onUpdate: (update) => updates.push(update) });
  adoption.then(() => {
    settled = true;
  }, () => {
    settled = true;
  });
  await waitFor(() => [...server.sockets].some((conn) => !priorSockets.has(conn)));
  server.broadcast(messageAddedFrame(chatMessage({ id: 'goal-msg', threadId, role: 'assistant', parts: [] })));
  server.broadcast(messageDeltaFrame(threadId, 'goal-msg', [{ type: 'text_append', messageId: 'goal-msg', partType: 'text', text: 'goal output' }]));
  await waitFor(() => updates.some((update) => update.sessionUpdate === 'agent_message_chunk' && update.content.text === 'goal output'));

  const before = reads();
  await waitFor(() => reads() > before, 4000);
  assert.equal(settled, false);

  server.setThreadStatus(threadId, { busy: false, goalRunning: true });
  const goalIdleStart = reads();
  await waitFor(() => reads() > goalIdleStart, 4000);
  assert.equal(settled, false);

  server.setThreadStatus(threadId, { busy: false, goalRunning: false });
  const idleStart = reads();
  await waitFor(() => reads() > idleStart, 4000);
  assert.equal(settled, false);
  assert.deepEqual(await adoption, { stopReason: 'end_turn' });
  await waitFor(() => server.sockets.size === 1);
  await session.close();
});

test('goal adoption reports the bounded timeout and stops adopting on cancel', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--m');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir, goalAdoptPollMs: 20, goalAdoptTimeoutMs: 60 });
  const session = await backend.openSession({ action: 'new', sessionId: 'goal-adopt-2', cwd: '/work/project-a' });
  await session.prompt({ text: 'seed' });
  const threadId = session.getThreadInfo().threadId;
  server.setThreadStatus(threadId, { busy: true, goalRunning: true });
  const updates = [];
  const adoption = session.adoptGoalTurn({ onUpdate: (update) => updates.push(update) });
  assert.deepEqual(await adoption, { stopReason: 'end_turn' });
  const notice = updates.find((update) => update.sessionUpdate === 'agent_message_chunk');
  assert.equal(notice.content.text.includes('still running in Alma'), true);
  await waitFor(() => server.sockets.size === 1);

  const cancelledUpdates = [];
  const second = session.adoptGoalTurn({ onUpdate: (update) => cancelledUpdates.push(update) });
  await waitFor(() => server.sockets.size === 2);
  await session.cancel();
  assert.deepEqual(await second, { stopReason: 'cancelled' });
  await waitFor(() => server.sockets.size === 1);
  assert.equal(server.frames.some((frame) => frame.type === 'stop_generation'), false);
  await session.close();
});

test('a compaction that runs while the session is idle reports progress and completion', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--idle');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'compact-idle-1', cwd: '/work/project-a' });
  const streamed = [];
  session.setEventSink({ update: (update) => streamed.push(update) });
  assert.deepEqual(await session.prompt({ text: 'seed' }), { stopReason: 'end_turn' });
  const threadId = session.getThreadInfo().threadId;
  await waitFor(() => server.sockets.size === 1);

  server.broadcast({ type: 'context_compaction_started', data: { threadId, messageCount: 6 } });
  const started = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction'));
  assert.equal(started.status, 'in_progress');
  assert.equal(started.rawInput.messageCount, 6);
  assert.match(started.toolCallId, /^compaction:/);

  server.broadcast({ type: 'context_compacted', data: { threadId, originalTokens: 1000, compactedTokens: 300, compactedMessageCount: 6, savedTokens: 700, success: true } });
  const done = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === started.toolCallId));
  assert.equal(done.status, 'completed');
  assert.equal(done._meta.lody.activity.usedTokensBefore, 1000);
  assert.equal(done._meta.lody.activity.usedTokensAfter, 300);
  assert.equal(done.content[0].content.text.includes('1000 -> 300 tokens'), true);
  assert.equal(typeof done._meta.lody.activity.durationMs, 'number');
  assert.equal(streamed.filter((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction').length, 1);
  await session.close();
  await server.waitFor(() => server.sockets.size === 0);
});

test('a compaction frame without a start still reports a completed call', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--orphan');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'compact-orphan-1', cwd: '/work/project-a' });
  const streamed = [];
  session.setEventSink({ update: (update) => streamed.push(update) });
  await session.prompt({ text: 'seed' });
  const threadId = session.getThreadInfo().threadId;
  await waitFor(() => server.sockets.size === 1);

  server.broadcast({ type: 'context_compacted', data: { threadId, originalTokens: 900, compactedTokens: 200, compactedMessageCount: 4, success: true } });
  const done = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call_update' && update.status === 'completed'));
  const call = streamed.find((update) => update.sessionUpdate === 'tool_call' && update.toolCallId === done.toolCallId);
  assert.ok(call, 'the client still sees a call for the terminal update');
  assert.equal(done._meta.lody.activity.usedTokensBefore, 900);
  assert.equal(done._meta.lody.activity.usedTokensAfter, 200);
  assert.equal(streamed.filter((update) => update.sessionUpdate === 'tool_call_update').length, 1);
  await session.close();
});

test('a compaction during a turn is handled once on the resident socket', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => {
    const threadId = frame.data.threadId;
    const mid = threadId + '--turn';
    conn.send(threadGenerating(threadId, true));
    server.broadcast({ type: 'context_compaction_started', data: { threadId, messageCount: 3 } });
    server.broadcast({ type: 'context_compacted', data: { threadId, originalTokens: 600, compactedTokens: 150, compactedMessageCount: 3, success: true } });
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: 'assistant', parts: [{ type: 'text', text: 'ok' }] })));
    conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: 'stop' }));
  };
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'compact-turn-1', cwd: '/work/project-a' });
  const streamed = [];
  session.setEventSink({ update: (update) => streamed.push(update) });
  await waitFor(() => server.sockets.size === 1);
  assert.deepEqual(await session.prompt({ text: 'compact', onUpdate: (update) => streamed.push(update) }), { stopReason: 'end_turn' });
  await waitFor(() => streamed.some((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction'));
  const calls = streamed.filter((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction');
  assert.equal(calls.length, 1);
  const terminals = streamed.filter((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === calls[0].toolCallId);
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0].status, 'completed');
  await session.close();
});

test('duplicate compaction frames and replays stay idempotent', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--dupe');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'compact-dupe-1', cwd: '/work/project-a' });
  const streamed = [];
  session.setEventSink({ update: (update) => streamed.push(update) });
  await session.prompt({ text: 'seed' });
  const threadId = session.getThreadInfo().threadId;
  await waitFor(() => server.sockets.size === 1);

  const started = { type: 'context_compaction_started', data: { threadId, messageCount: 5 } };
  const compacted = { type: 'context_compacted', data: { threadId, originalTokens: 700, compactedTokens: 100, compactedMessageCount: 5, success: true } };
  server.broadcast(started);
  server.broadcast(started);
  const call = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction'));
  server.broadcast(compacted);
  server.broadcast(compacted);
  const done = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === call.toolCallId));
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(streamed.filter((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction').length, 1);
  assert.equal(streamed.filter((update) => update.sessionUpdate === 'tool_call_update').length, 1);
  assert.equal(done.status, 'completed');
  await session.close();
});

test('a replayed started and compacted pair after completion stays one call', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--replay-pair');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'compact-replay-pair-1', cwd: '/work/project-a' });
  const streamed = [];
  session.setEventSink({ update: (update) => streamed.push(update) });
  await session.prompt({ text: 'seed' });
  const threadId = session.getThreadInfo().threadId;
  await waitFor(() => server.sockets.size === 1);

  const started = { type: 'context_compaction_started', data: { threadId, messageCount: 6 } };
  const compacted = { type: 'context_compacted', data: { threadId, originalTokens: 800, compactedTokens: 120, compactedMessageCount: 6, success: true } };
  server.broadcast(started);
  server.broadcast(compacted);
  const call = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction'));
  const done = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === call.toolCallId));
  assert.equal(done.status, 'completed');

  server.broadcast(started);
  server.broadcast(compacted);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(streamed.filter((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction').length, 1);
  assert.equal(streamed.filter((update) => update.sessionUpdate === 'tool_call_update').length, 1);
  await session.close();
});

test('a replayed pair with reordered keys stays one call', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--replay-order');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'compact-replay-order-1', cwd: '/work/project-a' });
  const streamed = [];
  session.setEventSink({ update: (update) => streamed.push(update) });
  await session.prompt({ text: 'seed' });
  const threadId = session.getThreadInfo().threadId;
  await waitFor(() => server.sockets.size === 1);

  server.broadcast({ type: 'context_compaction_started', data: { threadId, messageCount: 7 } });
  server.broadcast({ type: 'context_compacted', data: { threadId, originalTokens: 850, compactedTokens: 140, compactedMessageCount: 7, success: true } });
  const call = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction'));
  const done = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === call.toolCallId));
  assert.equal(done.status, 'completed');

  server.broadcast({ type: 'context_compaction_started', data: { messageCount: 7, threadId } });
  server.broadcast({ type: 'context_compacted', data: { success: true, compactedMessageCount: 7, originalTokens: 850, compactedTokens: 140, threadId } });
  server.broadcast({ type: 'context_compaction_started', data: { threadId, messageCount: 9 } });
  const fence = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call' && update.rawInput && update.rawInput.messageCount === 9));
  server.broadcast({ type: 'context_compacted', data: { threadId, originalTokens: 500, compactedTokens: 80, compactedMessageCount: 9, success: true } });
  await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === fence.toolCallId));
  assert.equal(fence.toolCallId !== call.toolCallId, true);
  assert.equal(streamed.filter((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction').length, 2);
  assert.equal(streamed.filter((update) => update.sessionUpdate === 'tool_call_update').length, 2);
  await session.close();
});

test('frames differing only in a __proto__ key are not treated as replays', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--proto-key');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'compact-proto-key-1', cwd: '/work/project-a' });
  const streamed = [];
  session.setEventSink({ update: (update) => streamed.push(update) });
  await session.prompt({ text: 'seed' });
  const threadId = session.getThreadInfo().threadId;
  await waitFor(() => server.sockets.size === 1);

  const started = (marker) => JSON.parse('{"type":"context_compaction_started","data":{"__proto__":{"marker":"' + marker + '"},"threadId":"' + threadId + '","messageCount":5}}');
  server.broadcast(started('one'));
  const first = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction'));
  server.broadcast({ type: 'context_compacted', data: { threadId, originalTokens: 700, compactedTokens: 100, compactedMessageCount: 5, success: true } });
  await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === first.toolCallId));

  server.broadcast(started('two'));
  await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction' && update.toolCallId !== first.toolCallId));
  assert.equal(streamed.filter((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction').length, 2);
  await session.close();
});

test('a second compaction beyond the replay window starts a new call', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--second-compaction');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'compact-second-1', cwd: '/work/project-a' });
  const streamed = [];
  session.setEventSink({ update: (update) => streamed.push(update) });
  await session.prompt({ text: 'seed' });
  const threadId = session.getThreadInfo().threadId;
  await waitFor(() => server.sockets.size === 1);

  const started = { type: 'context_compaction_started', data: { threadId, messageCount: 5 } };
  server.broadcast(started);
  server.broadcast({ type: 'context_compacted', data: { threadId, originalTokens: 900, compactedTokens: 200, compactedMessageCount: 5, success: true } });
  const first = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction'));
  const firstDone = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === first.toolCallId));
  assert.equal(firstDone.status, 'completed');

  await new Promise((resolve) => setTimeout(resolve, 5200));
  server.broadcast(started);
  const second = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction' && update.toolCallId !== first.toolCallId));
  server.broadcast({ type: 'context_compacted', data: { threadId, originalTokens: 600, compactedTokens: 90, compactedMessageCount: 5, success: true } });
  const secondDone = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === second.toolCallId));
  assert.equal(secondDone.status, 'completed');
  assert.equal(streamed.filter((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction').length, 2);
  assert.equal(streamed.filter((update) => update.sessionUpdate === 'tool_call_update').length, 2);
  await session.close();
});

test('the resident socket reconnects and keeps receiving compaction frames until close', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--reconnect');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'compact-reconnect-1', cwd: '/work/project-a' });
  const streamed = [];
  session.setEventSink({ update: (update) => streamed.push(update) });
  await session.prompt({ text: 'seed' });
  const threadId = session.getThreadInfo().threadId;
  await waitFor(() => server.sockets.size === 1);

  const first = [...server.sockets][0];
  for (const conn of [...server.sockets]) conn.drop();
  await waitFor(() => server.sockets.size === 1 && !server.sockets.has(first), 6000);

  server.broadcast({ type: 'context_compaction_started', data: { threadId, messageCount: 2 } });
  const call = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction'));
  assert.equal(call.status, 'in_progress');

  await session.close();
  await server.waitFor(() => server.sockets.size === 0);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(server.sockets.size, 0);
});

test('a restarted compaction fails the open call and keeps the new one', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--restart');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'compact-restart-1', cwd: '/work/project-a' });
  const streamed = [];
  session.setEventSink({ update: (update) => streamed.push(update) });
  await session.prompt({ text: 'seed' });
  const threadId = session.getThreadInfo().threadId;
  await waitFor(() => server.sockets.size === 1);

  server.broadcast({ type: 'context_compaction_started', data: { threadId, messageCount: 4 } });
  const first = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction'));
  server.broadcast({ type: 'context_compaction_started', data: { threadId, messageCount: 5 } });
  const failed = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === first.toolCallId));
  assert.equal(failed.status, 'failed');
  assert.equal(failed._meta.lody.activity.failureReason, 'compaction restarted');
  const second = streamed.find((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction' && update.toolCallId !== first.toolCallId);
  assert.ok(second);
  server.broadcast({ type: 'context_compacted', data: { threadId, originalTokens: 800, compactedTokens: 200, compactedMessageCount: 5, success: true } });
  const done = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === second.toolCallId));
  assert.equal(done.status, 'completed');
  await session.close();
});

test('cancel settles an in-progress compaction instead of leaving it in progress', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => {
    const threadId = frame.data.threadId;
    conn.send(threadGenerating(threadId, true));
    server.broadcast({ type: 'context_compaction_started', data: { threadId, messageCount: 7 } });
  };
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir, timeouts: { cancelMs: 30 } });
  const session = await backend.openSession({ action: 'new', sessionId: 'compact-cancel-1', cwd: '/work/project-a' });
  const updates = [];
  const promptPromise = session.prompt({ text: 'compact', onUpdate: (update) => updates.push(update) });
  await waitFor(() => updates.some((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction'));
  await session.cancel();
  assert.deepEqual(await promptPromise, { stopReason: 'cancelled' });
  const started = updates.find((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction');
  const done = updates.find((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === started.toolCallId);
  assert.ok(done);
  assert.equal(done.status, 'failed');
  assert.equal(done._meta.lody.activity.failureReason, 'compaction cancelled');
  await session.close();
});

test('closing the session settles an open compaction', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--close');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'compact-close-1', cwd: '/work/project-a' });
  const streamed = [];
  session.setEventSink({ update: (update) => streamed.push(update) });
  await session.prompt({ text: 'seed' });
  const threadId = session.getThreadInfo().threadId;
  await waitFor(() => server.sockets.size === 1);
  server.broadcast({ type: 'context_compaction_started', data: { threadId, messageCount: 2 } });
  const started = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call' && update.name === 'context_compaction'));
  await session.close();
  const done = await waitFor(() => streamed.find((update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === started.toolCallId));
  assert.equal(done.status, 'failed');
  assert.equal(done._meta.lody.activity.failureReason, 'compaction cancelled');
  await server.waitFor(() => server.sockets.size === 0);
});

test('session monitor reports requires_action while a tool approval is pending', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  let threadId = null;
  let finish = null;
  server.onGenerate = (frame, conn) => {
    threadId = frame.data.threadId;
    conn.send(threadGenerating(threadId, true));
    finish = () => {
      const mid = threadId + '--a';
      conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: 'assistant', parts: [{ type: 'text', text: 'ok' }] })));
      conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: 'stop' }));
    };
  };
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'requires-1', cwd: '/work/project-a' });
  const states = [];
  session.setEventSink({
    notification: (method, params) => {
      if (method === '_lody/session/activity_update') states.push(params.state);
    },
  });
  const promptPromise = session.prompt({ text: 'run', requestPermission: () => new Promise(() => {}) });
  await waitFor(() => threadId && finish);
  server.state.approvals.push({ threadId, requestId: 'ap-1', active: true, title: 'Bash', metadata: { command: 'rm -f x' } });
  await waitFor(() => states.includes('requires_action'), 4000);
  finish();
  await promptPromise;
  await session.close();
});

test('session monitor backs off after repeated run-status failures', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--m');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'backoff-1', cwd: '/work/project-a' });
  await session.prompt({ text: 'seed' });
  const threadId = session.getThreadInfo().threadId;
  const reads = () => server.requests.filter((request) => request.method === 'GET' && request.path === '/api/threads/' + threadId + '/run-status').length;
  session.setEventSink({ notification: () => {} });
  await waitFor(() => reads() >= 1, 4000);
  server.threads.splice(0, server.threads.length, ...server.threads.filter((thread) => thread.id !== threadId));
  const failuresStart = reads();
  await waitFor(() => reads() >= failuresStart + 3, 8000);
  const backedOff = reads();
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(reads(), backedOff);
  await session.close();
});

test('thread creation carries the resolved reasoning effort and omits it for non-reasoning models', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--m');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const creates = () => server.requests.filter((request) => request.method === 'POST' && request.path === '/api/threads');

  const seeded = await backend.openSession({ action: 'new', sessionId: 'thread-reason-1', cwd: '/work/project-a', initialConfig: { thinking: 'high' } });
  assert.equal(seeded.configOptions.find((option) => option.id === 'reasoning_effort').currentValue, 'high');
  await seeded.prompt({ text: 'seed high' });
  assert.equal(creates().length, 1);
  assert.equal(creates()[0].body.model, 'prov-1:model-a');
  assert.equal(creates()[0].body.reasoningEffort, 'high');
  assert.equal(server.threads[0].model, 'prov-1:model-a');
  assert.equal(server.threads[0].reasoningEffort, 'high');
  const generate = server.frames.filter((frame) => frame.type === 'generate_response').pop();
  assert.equal(generate.data.reasoningEffort, seeded.configOptions.find((option) => option.id === 'reasoning_effort').currentValue);
  await seeded.close();

  const plain = await backend.openSession({ action: 'new', sessionId: 'thread-reason-2', cwd: '/work/project-a', initialConfig: { model: 'prov-1:model-b' } });
  assert.equal(plain.configOptions.find((option) => option.id === 'reasoning_effort'), undefined);
  await plain.prompt({ text: 'seed plain' });
  assert.equal(creates().length, 2);
  assert.equal(creates()[1].body.model, 'prov-1:model-b');
  assert.equal('reasoningEffort' in creates()[1].body, false);
  assert.equal(server.threads[1].reasoningEffort, null);
  const plainGenerate = server.frames.filter((frame) => frame.type === 'generate_response').pop();
  assert.equal('reasoningEffort' in plainGenerate.data, false);
  await plain.close();
});

test('goal adoption resets its idle counter on thread frames and ends after two quiet idle reads', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--m');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir, goalAdoptPollMs: 20, goalAdoptTimeoutMs: 5000 });
  const session = await backend.openSession({ action: 'new', sessionId: 'goal-frames-1', cwd: '/work/project-a' });
  await session.prompt({ text: 'seed' });
  const threadId = session.getThreadInfo().threadId;
  const reads = () => server.requests.filter((request) => request.method === 'GET' && request.path === '/api/threads/' + threadId + '/run-status').length;
  server.setThreadStatus(threadId, { busy: false, goalRunning: false });
  const updates = [];
  let settled = false;
  const adoption = session.adoptGoalTurn({ onUpdate: (update) => updates.push(update) });
  adoption.then(() => { settled = true; }, () => { settled = true; });
  await waitFor(() => server.sockets.size === 2);
  server.broadcast(messageAddedFrame(chatMessage({ id: 'goal-msg', threadId, role: 'assistant', parts: [] })));
  const startedReads = reads();
  for (let index = 0; index < 8; index++) {
    server.broadcast(messageDeltaFrame(threadId, 'goal-msg', [{ type: 'text_append', messageId: 'goal-msg', partType: 'text', text: 'tick' }]));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(reads() > startedReads + 1, 'adoption polled while frames were arriving');
  assert.equal(settled, false);
  server.broadcast(messageDeltaFrame(threadId, 'goal-msg', [{ type: 'text_append', messageId: 'goal-msg', partType: 'text', text: 'last' }]));
  const readsAtStop = reads();
  assert.deepEqual(await adoption, { stopReason: 'end_turn' });
  assert.ok(reads() - readsAtStop >= 2, 'adoption waited for two idle reads after frames stopped');
  await waitFor(() => server.sockets.size === 1);
  await session.close();
});

test('goal adoption checks the Alma goal before ending and continues while it is active', async (t) => {
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--m');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir, goalAdoptPollMs: 20, goalAdoptTimeoutMs: 5000 });

  const session = await backend.openSession({ action: 'new', sessionId: 'goal-check-1', cwd: '/work/project-a' });
  await session.prompt({ text: 'seed' });
  const threadId = session.getThreadInfo().threadId;
  const thread = server.threads.find((item) => item.id === threadId);
  const goalGets = () => server.requests.filter((request) => request.method === 'GET' && request.path === '/api/threads/' + threadId + '/goal').length;
  thread.metadata.goal = { condition: 'Keep going', setAt: 1700000000000, turnsEvaluated: 0 };
  server.setThreadStatus(threadId, { busy: false, goalRunning: false });
  let settled = false;
  const adoption = session.adoptGoalTurn({ onUpdate: () => {} });
  adoption.then(() => { settled = true; }, () => { settled = true; });
  await waitFor(() => goalGets() >= 1, 4000);
  assert.equal(settled, false);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(settled, false);
  assert.ok(goalGets() >= 2, 'active goal keeps adoption polling and re-checking');
  thread.metadata.goal.achievedAt = 1700000100000;
  assert.deepEqual(await adoption, { stopReason: 'end_turn' });
  assert.equal(settled, true);
  await session.close();

  const pausedSession = await backend.openSession({ action: 'new', sessionId: 'goal-check-2', cwd: '/work/project-a' });
  await pausedSession.prompt({ text: 'seed paused' });
  const pausedThreadId = pausedSession.getThreadInfo().threadId;
  server.threads.find((item) => item.id === pausedThreadId).metadata.goal = { condition: 'Paused', setAt: 1700000000000, pausedAt: 1700000050000, turnsEvaluated: 1 };
  server.setThreadStatus(pausedThreadId, { busy: false, goalRunning: false });
  assert.deepEqual(await pausedSession.adoptGoalTurn({ onUpdate: () => {} }), { stopReason: 'end_turn' });
  assert.ok(server.requests.some((request) => request.method === 'GET' && request.path === '/api/threads/' + pausedThreadId + '/goal'));
  await pausedSession.close();

  const doneSession = await backend.openSession({ action: 'new', sessionId: 'goal-check-3', cwd: '/work/project-a' });
  await doneSession.prompt({ text: 'seed done' });
  const doneThreadId = doneSession.getThreadInfo().threadId;
  server.threads.find((item) => item.id === doneThreadId).metadata.goal = { condition: 'Done', setAt: 1700000000000, achievedAt: 1700000100000, turnsEvaluated: 2 };
  server.setThreadStatus(doneThreadId, { busy: false, goalRunning: false });
  assert.deepEqual(await doneSession.adoptGoalTurn({ onUpdate: () => {} }), { stopReason: 'end_turn' });
  assert.ok(server.requests.some((request) => request.method === 'GET' && request.path === '/api/threads/' + doneThreadId + '/goal'));
  await doneSession.close();
});
