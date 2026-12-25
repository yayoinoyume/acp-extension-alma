import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  startFakeAlma,
  chatMessage,
  messageAddedFrame,
  threadGenerating,
  generationCompletedFrame,
} from './fixtures/fake-alma.mjs';
import { createAlmaBackend } from '../../src/alma/index.mjs';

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
  const dir = await fs.mkdtemp(path.join(workRoot, 'alma-title-'));
  t.after(async () => {
    await removeOwnDir(dir);
    if (!workRootExisted) await fs.rmdir(workRoot).catch(() => {});
  });
  return dir;
}

function recordName(sessionId) {
  return crypto.createHash('sha256').update(sessionId).digest('hex') + '.json';
}

async function writeRecord(dir, record) {
  await fs.writeFile(path.join(dir, recordName(record.sessionId)), JSON.stringify(record));
}

function simpleCompletion(conn, threadId, messageId) {
  conn.send(threadGenerating(threadId, true));
  conn.send(messageAddedFrame(chatMessage({ id: messageId, threadId, role: 'assistant', parts: [] })));
  conn.send(generationCompletedFrame(threadId, { assistantMessageId: messageId, turnEndReason: 'stop' }));
}

test('backend setTitle validates ownership and updates only the owned thread', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  server.onGenerate = (frame, conn) => simpleCompletion(conn, frame.data.threadId, frame.data.threadId + '--m');
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  assert.equal(typeof backend.setTitle, 'function');
  const session = await backend.openSession({ action: 'new', sessionId: 'title-s1', cwd: '/work/project-a' });
  await session.prompt({ text: 'first' });
  await session.close();
  const threadId = 'thread-1';
  const ws1 = server.threads[0].workspaceId;

  const renamed = await backend.setTitle({ sessionId: 'title-s1', title: '  Renamed   Title  ' });
  assert.deepEqual(renamed, { title: 'Renamed   Title' });
  const puts = server.requests.filter((r) => r.method === 'PUT' && r.path === '/api/threads/' + threadId);
  assert.equal(puts.length, 1);
  assert.deepEqual(puts[0].body, { title: 'Renamed   Title' });
  assert.equal(server.threads.find((x) => x.id === threadId).title, 'Renamed   Title');
  assert.ok(server.requests.every((r) => r.method !== 'GET' || r.path !== '/api/threads' || (typeof r.query.ids === 'string' && r.query.ids.length > 0)));
  const threadGets = server.requests.filter((r) => r.method === 'GET' && r.path === '/api/threads');
  assert.ok(threadGets.length >= 1);
  assert.ok(threadGets.every((r) => r.query.ids === threadId));

  const requestsBeforeUnknown = server.requests.length;
  await assert.rejects(() => backend.setTitle({ sessionId: 'unknown-title', title: 'x' }), (err) => err.code === 'ALMA_NOT_FOUND');
  assert.equal(server.requests.length, requestsBeforeUnknown);
  await assert.rejects(() => backend.setTitle({ sessionId: 'title-s1', title: '   ' }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => backend.setTitle({ sessionId: 'title-s1', title: 5 }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  await assert.rejects(() => backend.setTitle({ sessionId: 'title-s1', title: 'ok', extra: true }), (err) => err.code === 'ALMA_INVALID_PARAMS');
  assert.equal(server.requests.filter((r) => r.method === 'PUT').length, 1);

  const ws2 = server.ensureWorkspace('/work/project-b');
  server.seedThread({ id: 'foreign-thread', workspaceId: ws2.id, title: 'foreign' });
  await writeRecord(dir, {
    version: 1,
    sessionId: 'title-foreign-path',
    endpoint: server.url,
    cwd: '/work/project-a',
    workspaceId: ws2.id,
    workspacePath: '/work/project-b',
    threadId: 'foreign-thread',
  });
  const beforeForeignPath = server.requests.length;
  await assert.rejects(() => backend.setTitle({ sessionId: 'title-foreign-path', title: 'Bad' }), (err) => err.code === 'ALMA_NOT_FOUND');
  assert.equal(server.requests.length, beforeForeignPath);

  await writeRecord(dir, {
    version: 1,
    sessionId: 'title-foreign-thread',
    endpoint: server.url,
    cwd: '/work/project-a',
    workspaceId: ws1,
    workspacePath: '/work/project-a',
    threadId: 'foreign-thread',
  });
  const beforeForeignThread = server.requests.length;
  await assert.rejects(() => backend.setTitle({ sessionId: 'title-foreign-thread', title: 'Bad' }), (err) => err.code === 'ALMA_NOT_FOUND');
  const afterForeignThread = server.requests.slice(beforeForeignThread);
  assert.equal(afterForeignThread.some((r) => r.path === '/api/workspaces/resolve-path'), false);
  assert.equal(afterForeignThread.some((r) => r.method === 'PUT'), false);

  const aborted = new AbortController();
  aborted.abort();
  const beforeAborted = server.requests.length;
  await assert.rejects(() => backend.setTitle({ sessionId: 'title-s1', title: 'No', signal: aborted.signal }), (err) => err.code === 'ALMA_ABORTED');
  assert.equal(server.requests.length, beforeAborted);

  const gate = server.hold('GET /api/threads');
  const controller = new AbortController();
  const pending = backend.setTitle({ sessionId: 'title-s1', title: 'Cancelled', signal: controller.signal });
  await server.waitFor(() => server.requests.some((r) => r.method === 'GET' && r.path === '/api/threads' && r.query.ids === threadId && server.requests.indexOf(r) >= beforeAborted));
  controller.abort();
  gate.release();
  await assert.rejects(pending, (err) => err.code === 'ALMA_ABORTED');
  assert.equal(server.requests.filter((r) => r.method === 'PUT').length, 1);
  assert.equal(server.threads.find((x) => x.id === threadId).title, 'Renamed   Title');

  server.state.failures['PUT /api/threads/' + threadId] = { status: 500, error: 'rename failed' };
  await assert.rejects(() => backend.setTitle({ sessionId: 'title-s1', title: 'Rejected' }), (err) => err.code === 'ALMA_HTTP_ERROR');
  delete server.state.failures['PUT /api/threads/' + threadId];
  assert.equal(server.threads.find((x) => x.id === threadId).title, 'Renamed   Title');

  const restarted = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  assert.deepEqual(await restarted.setTitle({ sessionId: 'title-s1', title: 'After Restart' }), { title: 'After Restart' });
  const listed = await restarted.listSessions({ cwd: '/work/project-a' });
  assert.equal(listed.sessions.find((s) => s.sessionId === 'title-s1').title, 'After Restart');
  assert.equal(server.threads.find((x) => x.id === threadId).title, 'After Restart');
});

test('empty activePath replays no abandoned messages', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  const workspace = server.ensureWorkspace('/work/project-a');
  const thread = server.seedThread({ id: 'empty-path-thread', workspaceId: workspace.id, title: 'Empty path', metadata: { activePath: [] } });
  server.addMessage(thread.id, { id: 'abandoned-u', role: 'user', parts: [{ type: 'text', text: 'abandoned user' }] });
  server.addMessage(thread.id, { id: 'abandoned-a', role: 'assistant', parts: [{ type: 'text', text: 'ABANDONED' }] });
  await writeRecord(dir, {
    version: 1,
    sessionId: 'empty-path',
    endpoint: server.url,
    cwd: '/work/project-a',
    workspaceId: workspace.id,
    workspacePath: '/work/project-a',
    threadId: thread.id,
  });
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const loaded = await backend.openSession({ action: 'load', sessionId: 'empty-path', cwd: '/work/project-a' });
  assert.deepEqual(loaded.replay, []);
  await loaded.close();
});
