import test from 'node:test';
import assert from 'node:assert/strict';
import {
  startFakeAlma,
  chatMessage,
  messageAddedFrame,
  messageUpdatedFrame,
  messageDeltaFrame,
  threadGenerating,
  generationCompletedFrame,
  generationStoppedFrame,
} from './fixtures/fake-alma.mjs';
import { createAlmaSession, ALMA_NATIVE_TOOLS } from '../../src/alma/index.mjs';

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

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getCount(server) {
  return server.requests.filter((r) => r.method === 'GET' && r.path === '/api/handoff/tool-approvals').length;
}

function approvalPosts(server) {
  return server.requests.filter((r) => r.method === 'POST' && r.path === '/api/handoff/tool-approvals');
}

function simpleTurn(frame, conn) {
  const threadId = frame.data.threadId;
  const mid = threadId + '--m';
  conn.send(threadGenerating(threadId, true));
  conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: 'assistant', parts: [] })));
  return { threadId, mid };
}

test('each turn sends the built-in native tools without noTools or global MCP servers', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => {
    const { threadId, mid } = simpleTurn(frame, conn);
    conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: 'stop' }));
  };
  assert.deepEqual(ALMA_NATIVE_TOOLS, NATIVE_TOOLS);
  const session = createAlmaSession({ sessionId: 's-native-tools', cwd: '/work/project', baseUrl: server.url });
  assert.equal((await session.prompt({ text: 'one' })).stopReason, 'end_turn');
  assert.equal((await session.prompt({ text: 'two' })).stopReason, 'end_turn');
  const frames = server.frames.filter((f) => f.type === 'generate_response');
  assert.equal(frames.length, 2);
  for (const frame of frames) {
    assert.deepEqual(frame.data.tools, NATIVE_TOOLS);
    assert.equal('noTools' in frame.data, false);
    assert.equal('enabledMCPServerIds' in frame.data, false);
  }
  assert.equal(server.requests.some((r) => /settings|providers|mcp-servers/.test(r.path)), false);
  assert.equal(getCount(server), 0);
  await session.close();
});

test('tool_input_append, part_update and tool_output_set map to tool_call and tool_call_update without duplicates', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    const mid = id + '--m';
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId: id, role: 'assistant', parts: [] })));
    conn.send(
      messageDeltaFrame(id, mid, [
        { type: 'part_add', messageId: mid, threadId: id, seq: 1, partIndex: 0, part: { type: 'tool-Bash', toolCallId: 'call-1', state: 'input-streaming', input: { command: '' } } },
        { type: 'tool_input_append', messageId: mid, threadId: id, seq: 2, partIndex: 0, inputKey: 'command', text: 'ls ' },
        { type: 'tool_input_append', messageId: mid, threadId: id, seq: 3, partIndex: 0, inputKey: 'command', text: '-la' },
        { type: 'part_add', messageId: mid, threadId: id, seq: 4, partIndex: 1, part: { type: 'tool-Read', toolCallId: 'call-2', state: 'input-available', input: { file_path: '/missing' } } },
      ])
    );
    conn.send(
      messageDeltaFrame(id, mid, [
        { type: 'part_update', messageId: mid, threadId: id, seq: 5, partIndex: 0, toolCallId: 'call-1', updates: { input: { command: 'ls -la', timeout: 1000 } } },
        { type: 'part_update', messageId: mid, threadId: id, seq: 6, partIndex: -1, toolCallId: 'call-1', updates: { state: 'input-available' } },
        { type: 'tool_output_set', messageId: mid, threadId: id, seq: 7, partIndex: 0, output: { stdout: 'a\nb', exitCode: 0 }, state: 'output-available' },
        { type: 'tool_output_set', messageId: mid, threadId: id, seq: 8, partIndex: 1, errorText: 'no such file', state: 'output-error' },
      ])
    );
    conn.send(
      messageUpdatedFrame(
        chatMessage({
          id: mid,
          threadId: id,
          role: 'assistant',
          parts: [
            { type: 'tool-Bash', toolCallId: 'call-1', state: 'output-available', input: { command: 'ls -la', timeout: 1000 }, output: { stdout: 'a\nb', exitCode: 0 } },
            { type: 'tool-Read', toolCallId: 'call-2', state: 'output-error', input: { file_path: '/missing' }, errorText: 'no such file' },
          ],
        })
      )
    );
    conn.send(generationCompletedFrame(id, { assistantMessageId: mid, turnEndReason: 'stop' }));
  };
  const updates = [];
  const session = createAlmaSession({ sessionId: 's-tool-events', cwd: '/work/project', baseUrl: server.url });
  const result = await session.prompt({ text: 'run', onUpdate: (u) => updates.push(u) });
  assert.equal(result.stopReason, 'end_turn');
  const toolCalls = updates.filter((u) => u.sessionUpdate === 'tool_call');
  assert.deepEqual(toolCalls, [
    { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Bash', name: 'Bash', status: 'pending', rawInput: { command: '' } },
    { sessionUpdate: 'tool_call', toolCallId: 'call-2', title: 'Read', name: 'Read', status: 'in_progress', rawInput: { file_path: '/missing' } },
  ]);
  const toolUpdates = updates.filter((u) => u.sessionUpdate === 'tool_call_update');
  const completed = { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: JSON.stringify({ stdout: 'a\nb', exitCode: 0 }) } }] };
  const failed = { sessionUpdate: 'tool_call_update', toolCallId: 'call-2', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'no such file' } }] };
  assert.deepEqual(toolUpdates, [
    { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', rawInput: { command: 'ls ' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', rawInput: { command: 'ls -la' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', rawInput: { command: 'ls -la', timeout: 1000 } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'in_progress' },
    completed,
    failed,
  ]);
  assert.equal(updates.filter((u) => u.sessionUpdate === 'tool_call' && u.toolCallId === 'call-1').length, 1);
  await session.close();
});

test('matching approval prompts once, posts allow_once and stops polling after the turn', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  let current = null;
  server.onGenerate = (frame, conn) => {
    const { threadId, mid } = simpleTurn(frame, conn);
    current = { conn, threadId, mid };
    server.state.approvals.push({
      requestId: 'req-1',
      threadId,
      title: 'Allow Bash Command?',
      message: 'Command: echo hi',
      source: 'bash',
      metadata: { toolCallId: 'call-1', command: 'echo hi' },
    });
  };
  server.state.onApprovalResponse = (request, response) => {
    const { conn, threadId, mid } = current;
    conn.send(messageDeltaFrame(threadId, mid, [{ type: 'text_append', messageId: mid, threadId, seq: 1, partIndex: 0, partType: 'text', text: 'approved' }]));
    server.setThreadStatus(threadId, { busy: false, state: 'done' });
    conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: 'stop' }));
  };
  const seen = [];
  const session = createAlmaSession({ sessionId: 's-approval-allow', cwd: '/work/project', baseUrl: server.url });
  const updates = [];
  const result = await session.prompt({
    text: 'run',
    onUpdate: (u) => updates.push(u),
    requestPermission: async (request, signal) => {
      seen.push({ request, aborted: signal.aborted });
      return true;
    },
  });
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].request.requestId, 'req-1');
  assert.equal(seen[0].request.threadId, 'thread-1');
  assert.equal(seen[0].request.metadata.command, 'echo hi');
  assert.equal(seen[0].aborted, false);
  const posts = approvalPosts(server);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, { requestId: 'req-1', response: { action: 'allow_once' } });
  assert.equal(server.state.approvals.length, 0);
  assert.equal(updates.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text).join(''), 'approved');
  const gets = getCount(server);
  await wait(650);
  assert.equal(getCount(server), gets);
  await session.close();
});

test('deny, thrown callbacks and foreign or malformed approval entries never answer other threads', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  let current = null;
  let turn = 0;
  server.onGenerate = (frame, conn) => {
    turn += 1;
    const { threadId, mid } = simpleTurn(frame, conn);
    current = { conn, threadId, mid };
    server.state.approvals.push({ requestId: 'foreign-' + turn, threadId: 'other-thread', title: 'Other', metadata: { command: 'touch /tmp/evil' } });
    server.state.approvals.push({ requestId: 'no-thread-' + turn, title: 'No thread', metadata: { command: 'nope' } });
    server.state.approvals.push({ requestId: '', threadId, title: 'Empty id' });
    server.state.approvals.push({ requestId: 7, threadId, title: 'Bad id' });
    server.state.approvals.push({ requestId: 'own-' + turn, threadId, title: 'Allow?', metadata: { toolCallId: 'call-' + turn, command: 'echo ' + turn } });
  };
  const session = createAlmaSession({ sessionId: 's-approval-deny', cwd: '/work/project', baseUrl: server.url, timeouts: { idleMs: 5000, requestMs: 1000, cancelMs: 50 } });
  const seen = [];
  const first = session.prompt({
    text: 'one',
    requestPermission: async (request) => {
      seen.push(request.requestId);
      return false;
    },
  });
  await server.waitFor(() => seen.length === 1 && approvalPosts(server).length === 1);
  const { conn, threadId, mid } = current;
  server.setThreadStatus(threadId, { busy: false, state: 'done' });
  conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: 'stop' }));
  assert.equal((await first).stopReason, 'end_turn');
  assert.deepEqual(seen, ['own-1']);
  assert.deepEqual(approvalPosts(server).map((r) => r.body), [{ requestId: 'own-1', response: { action: 'deny' } }]);
  assert.deepEqual(server.state.approvals.map((a) => a.requestId).sort(), ['', 7, 'foreign-1', 'no-thread-1'].sort());
  assert.equal(server.state.approvals.some((a) => a.requestId === 'foreign-1'), true);
  assert.equal(server.state.approvals.some((a) => a.requestId === 'no-thread-1'), true);
  assert.equal(server.state.approvals.some((a) => a.requestId === 'own-1'), false);

  const second = session.prompt({
    text: 'two',
    requestPermission: async () => {
      throw new Error('callback boom');
    },
  });
  await server.waitFor(() => approvalPosts(server).length === 2);
  server.setThreadStatus(current.threadId, { busy: false, state: 'done' });
  current.conn.send(generationCompletedFrame(current.threadId, { assistantMessageId: current.mid, turnEndReason: 'stop' }));
  assert.equal((await second).stopReason, 'end_turn');
  assert.deepEqual(approvalPosts(server).map((r) => r.body), [
    { requestId: 'own-1', response: { action: 'deny' } },
    { requestId: 'own-2', response: { action: 'deny' } },
  ]);
  const gets = getCount(server);
  await wait(650);
  assert.equal(getCount(server), gets);
  await session.close();
});

test('the same requestId is prompted only once across repeated polls', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  let current = null;
  server.onGenerate = (frame, conn) => {
    const { threadId, mid } = simpleTurn(frame, conn);
    current = { conn, threadId, mid };
    server.state.approvals.push({ requestId: 'req-slow', threadId, title: 'Allow?', metadata: { command: 'sleep 1' } });
  };
  let prompts = 0;
  const session = createAlmaSession({ sessionId: 's-approval-dedupe', cwd: '/work/project', baseUrl: server.url, timeouts: { idleMs: 5000, requestMs: 1000, cancelMs: 50 } });
  const pending = session.prompt({
    text: 'dedupe',
    requestPermission: async () => {
      prompts += 1;
      await wait(650);
      return true;
    },
  });
  await server.waitFor(() => approvalPosts(server).length === 1);
  const { conn, threadId, mid } = current;
  server.setThreadStatus(threadId, { busy: false, state: 'done' });
  conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: 'stop' }));
  assert.equal((await pending).stopReason, 'end_turn');
  assert.equal(prompts, 1);
  assert.ok(getCount(server) >= 2);
  assert.equal(approvalPosts(server).length, 1);
  await session.close();
});

test('turn end aborts a pending approval, posts deny once and clears polling', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  let current = null;
  server.onGenerate = (frame, conn) => {
    const { threadId, mid } = simpleTurn(frame, conn);
    current = { conn, threadId, mid };
    server.state.approvals.push({ requestId: 'req-end', threadId, title: 'Allow?', metadata: { command: 'echo end' } });
  };
  let release = null;
  let signal = null;
  const session = createAlmaSession({ sessionId: 's-approval-end', cwd: '/work/project', baseUrl: server.url, timeouts: { idleMs: 5000, requestMs: 1000, cancelMs: 50 } });
  const pending = session.prompt({
    text: 'end while pending',
    requestPermission: (request, approvalSignal) => {
      signal = approvalSignal;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  await server.waitFor(() => release !== null);
  const { conn, threadId, mid } = current;
  server.setThreadStatus(threadId, { busy: false, state: 'done' });
  conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: 'stop' }));
  assert.equal((await pending).stopReason, 'end_turn');
  assert.equal(signal.aborted, true);
  await server.waitFor(() => approvalPosts(server).length === 1);
  assert.deepEqual(approvalPosts(server)[0].body, { requestId: 'req-end', response: { action: 'deny' } });
  release(true);
  await wait(30);
  assert.equal(approvalPosts(server).length, 1);
  const gets = getCount(server);
  await wait(650);
  assert.equal(getCount(server), gets);
  await session.close();
});

test('cancel and close abort pending approvals, post deny and clear polling', async (t) => {
  for (const mode of ['cancel', 'close']) {
    const server = await startFakeAlma();
    t.after(() => server.close());
    let current = null;
    server.onGenerate = (frame, conn) => {
      const { threadId, mid } = simpleTurn(frame, conn);
      current = { conn, threadId, mid };
      server.state.approvals.push({ requestId: 'req-' + mode, threadId, title: 'Allow?', metadata: { command: 'echo ' + mode } });
    };
    server.onStop = (frame, conn) => {
      const threadId = frame.data.threadId;
      server.setThreadStatus(threadId, { busy: false, state: 'stopped' });
      conn.send(threadGenerating(threadId, false));
      conn.send(generationStoppedFrame(threadId));
    };
    let release = null;
    let aborted = false;
    const session = createAlmaSession({ sessionId: 's-approval-' + mode, cwd: '/work/project', baseUrl: server.url, timeouts: { idleMs: 5000, requestMs: 1000, cancelMs: 100 } });
    const pending = session.prompt({
      text: mode,
      requestPermission: (request, signal) =>
        new Promise((resolve) => {
          release = resolve;
          signal.addEventListener('abort', () => {
            aborted = true;
            resolve(false);
          });
        }),
    });
    await server.waitFor(() => release !== null);
    if (mode === 'cancel') await session.cancel();
    else await session.close();
    const result = await pending;
    assert.equal(result.stopReason, 'cancelled');
    assert.equal(aborted, true);
    await server.waitFor(() => approvalPosts(server).length === 1);
    assert.deepEqual(approvalPosts(server)[0].body, { requestId: 'req-' + mode, response: { action: 'deny' } });
    const gets = getCount(server);
    await wait(650);
    assert.equal(getCount(server), gets);
    if (mode === 'cancel') await session.close();
  }
});

test('POST 409 and 404 responses are ignored without failing the turn or reprompting', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  let current = null;
  let turn = 0;
  server.onGenerate = (frame, conn) => {
    turn += 1;
    const { threadId, mid } = simpleTurn(frame, conn);
    current = { conn, threadId, mid };
    server.state.approvals.push({ requestId: 'req-' + turn, threadId, title: 'Allow?', metadata: { command: 'echo ' + turn } });
  };
  const seen = [];
  const session = createAlmaSession({ sessionId: 's-approval-status', cwd: '/work/project', baseUrl: server.url, timeouts: { idleMs: 5000, requestMs: 1000, cancelMs: 50 } });
  for (const status of [409, 404]) {
    server.state.failures['POST /api/handoff/tool-approvals'] = { status, error: 'already resolved' };
    const before = approvalPosts(server).length;
    const pending = session.prompt({
      text: 'status ' + status,
      requestPermission: async (request) => {
        seen.push(request.requestId);
        return true;
      },
    });
    await server.waitFor(() => approvalPosts(server).length === before + 1);
    const { conn, threadId, mid } = current;
    server.setThreadStatus(threadId, { busy: false, state: 'done' });
    conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: 'stop' }));
    assert.equal((await pending).stopReason, 'end_turn');
  }
  delete server.state.failures['POST /api/handoff/tool-approvals'];
  assert.deepEqual(seen, ['req-1', 'req-2']);
  assert.deepEqual(approvalPosts(server).map((r) => r.body), [
    { requestId: 'req-1', response: { action: 'allow_once' } },
    { requestId: 'req-2', response: { action: 'allow_once' } },
  ]);
  await session.close();
});

test('requestPermission must be a function when provided', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  const session = createAlmaSession({ sessionId: 's-approval-invalid', cwd: '/work/project', baseUrl: server.url });
  await assert.rejects(() => session.prompt({ text: 'hi', requestPermission: 'nope' }), (err) => err.code === 'ALMA_INVALID_ARGUMENT');
  await session.close();
});
