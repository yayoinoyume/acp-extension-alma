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

async function makeStateDir(t) {
  await fs.mkdir(workRoot, { recursive: true });
  const dir = await fs.mkdtemp(path.join(workRoot, 'alma-steer-ws-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('steer prefers the Alma WS frame and reports injected once Alma echoes the user turn', async (t) => {
  const server = await startFakeAlma({ models: [] });
  t.after(() => server.close());
  const dir = await makeStateDir(t);
  let conn = null;
  let activeThread = null;
  server.onGenerate = (frame, socket) => {
    conn = socket;
    activeThread = frame.data.threadId;
    socket.send(threadGenerating(activeThread, true));
  };
  const backend = createAlmaBackend({ baseUrl: server.url, stateDir: dir });
  const session = await backend.openSession({ action: 'new', sessionId: 'steer-ws', cwd: '/work/project-a' });
  const promptPromise = session.prompt({ text: 'long task' });
  await server.waitFor(() => conn && activeThread);
  const steerPromise = backend.steer({ sessionId: 'steer-ws', text: 'focus on tests' });
  await server.waitFor(() => server.frames.some((f) => f.type === 'steer_generation'), 3000);
  const frame = server.frames.find((f) => f.type === 'steer_generation');
  assert.deepEqual(frame.data.userMessage, { role: 'user', parts: [{ type: 'text', text: 'focus on tests' }] });
  assert.equal(frame.data.text, undefined);
  conn.send(messageAddedFrame(chatMessage({ id: 'steer-user', threadId: activeThread, role: 'user', parts: [{ type: 'text', text: 'focus on tests' }] })));
  assert.deepEqual(await steerPromise, { outcome: 'injected' });
  assert.equal(server.requests.some((r) => r.method === 'POST' && r.path === '/api/threads/' + activeThread + '/send'), false);
  const mid = activeThread + '--m';
  conn.send(messageAddedFrame(chatMessage({ id: mid, threadId: activeThread, role: 'assistant', parts: [{ type: 'text', text: 'done' }] })));
  conn.send(generationCompletedFrame(activeThread, { assistantMessageId: mid, turnEndReason: 'stop' }));
  assert.equal((await promptPromise).stopReason, 'end_turn');
  await session.close();
});
