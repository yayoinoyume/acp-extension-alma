import test from 'node:test';
import assert from 'node:assert/strict';
import {
  startFakeAlma,
  chatMessage,
  messageAddedFrame,
  threadGenerating,
  generationCompletedFrame,
  generationErrorFrame,
} from './fixtures/fake-alma.mjs';
import { createAlmaSession } from '../../src/alma/index.mjs';
import { makeTitle, stripInjectedPrompt } from '../../src/alma/shared.mjs';

const INJECTED = '[Lody] This message was sent by another agent, not by a human.\n\n请把这个仓库修好\n\nUse the available Lody MCP tools when relevant. Before first using lody_session_create or lody_automation in this conversation, read its lody_help({command}); for other Lody commands, read help when their rules are unclear or a call fails, and add detail:"full" for the complete signature.';

function simpleCompletion(conn, threadId, messageId) {
  conn.send(threadGenerating(threadId, true));
  conn.send(messageAddedFrame(chatMessage({ id: messageId, threadId, role: 'assistant', parts: [{ type: 'text', text: 'ok' }] })));
  conn.send(generationCompletedFrame(threadId, { assistantMessageId: messageId, turnEndReason: 'stop' }));
}

test('the temporary title strip removes Lody injections and falls back to ACP session', () => {
  assert.equal(stripInjectedPrompt(INJECTED), '请把这个仓库修好');
  assert.equal(makeTitle(stripInjectedPrompt(INJECTED)), '请把这个仓库修好');
  assert.equal(stripInjectedPrompt('Use the available Lody MCP tools when relevant. anything else'), '');
  const header = '[Lody] This message was sent by another agent, not by a human.\nSource Session: "任务" (6683255d), Pi · Agent Role "编排者"\n\n只回一句话：收到。\n\nUse the available Lody MCP tools when relevant. rest';
  assert.equal(stripInjectedPrompt(header), '只回一句话：收到。');
  assert.equal(makeTitle(stripInjectedPrompt(header)), '只回一句话：收到。');
  assert.equal(makeTitle(stripInjectedPrompt('Use the available Lody MCP tools when relevant.')), 'ACP session');
});

test('a thread created from an injected prompt is titled with the user text only', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    simpleCompletion(conn, id, id + '--m');
  };
  const session = createAlmaSession({ sessionId: 's-title-strip', cwd: '/work/project', baseUrl: server.url });
  const result = await session.prompt({ text: INJECTED });
  assert.equal(result.stopReason, 'end_turn');
  const created = server.requests.find((r) => r.method === 'POST' && r.path === '/api/threads');
  assert.equal(created.body.title, '请把这个仓库修好');
  await session.close();
});

test('regenerate-title failure after a completed turn is silent and retried at most once', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    simpleCompletion(conn, id, id + '--m');
  };
  const session = createAlmaSession({ sessionId: 's-title-regen', cwd: '/work/project', baseUrl: server.url, timeouts: { requestMs: 1000 } });
  const result = await session.prompt({ text: INJECTED });
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(server.requests.find((r) => r.method === 'POST' && r.path === '/api/threads').body.title, '请把这个仓库修好');
  await server.waitFor(() => server.requests.filter((r) => r.path.endsWith('/regenerate-title')).length >= 2, 3000);
  const attempts = server.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/regenerate-title'));
  assert.equal(attempts.length, 2);
  await session.close();
});

test('Generation stopped in a generation_error resolves cancelled instead of an error', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: id + '--m', threadId: id, role: 'assistant', parts: [{ type: 'text', state: 'streaming', text: 'half' }] })));
    conn.send(generationErrorFrame(id, 'Generation stopped'));
    conn.send(threadGenerating(id, false));
  };
  const session = createAlmaSession({ sessionId: 's-stop', cwd: '/work/project', baseUrl: server.url, timeouts: { idleMs: 2000, requestMs: 500 } });
  const result = await session.prompt({ text: 'hi', onUpdate: () => {} });
  assert.equal(result.stopReason, 'cancelled');
  await session.close();
});
