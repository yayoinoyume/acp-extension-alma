import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  startFakeAlma,
  assertOnlyAllowedRequests,
  chatMessage,
  messageAddedFrame,
  threadGenerating,
  generationCompletedFrame,
} from './fixtures/fake-alma.mjs';
import { createAlmaSession, probeAlma } from '../../src/alma/index.mjs';

test('rejects non-loopback, non-http, malformed and credentialed endpoints', async () => {
  const badUrls = [
    'http://example.com:23001',
    'https://127.0.0.1:23001',
    'ws://127.0.0.1:23001',
    'http://127.0.0.1:0',
    'http://127.0.0.1:70000',
    'http://user:pass@127.0.0.1:23001',
    'http://127.0.0.1:23001/prefix',
    'http://127.0.0.1:23001?x=1',
    'http://10.0.0.5:23001',
    'not a url',
  ];
  for (const baseUrl of badUrls) {
    assert.throws(() => createAlmaSession({ sessionId: 's', cwd: '/work/project', baseUrl }), /endpoint|loopback|http|port/i);
  }
  assert.throws(() => createAlmaSession({ sessionId: 's', cwd: '/work/project', port: 0 }), /port/i);
  assert.throws(() => createAlmaSession({ sessionId: 's', cwd: '/work/project', port: 70000 }), /port/i);
  assert.throws(() => createAlmaSession({ sessionId: 's', cwd: '/work/project', port: '23001' }), /port/i);
  assert.throws(() => createAlmaSession({ sessionId: 's', cwd: '/work/project', host: '192.168.1.10' }), /loopback/i);
  assert.throws(() => createAlmaSession({ sessionId: 's', cwd: 'relative/path' }), /cwd/i);
  assert.throws(() => createAlmaSession({ sessionId: '', cwd: '/work/project' }), /sessionId/i);
  assert.throws(() => createAlmaSession({ sessionId: 's', cwd: '/work/project', timeouts: { idleMs: 0 } }), /timeout/i);
  await assert.rejects(() => probeAlma({ baseUrl: 'http://example.com:23001' }), /endpoint|loopback/i);
});

test('accepts loopback hosts and port configuration', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  const byPort = createAlmaSession({ sessionId: 's-port', cwd: '/work/project', host: '127.0.0.1', port: server.port });
  assert.ok(byPort);
  const byLocalhost = createAlmaSession({ sessionId: 's-localhost', cwd: '/work/project', baseUrl: 'http://localhost:23001' });
  assert.ok(byLocalhost);
  const probe = await probeAlma({ port: server.port });
  assert.equal(probe.ok, true);
  assertOnlyAllowedRequests(server.requests, server);
});

test('does not follow redirects from Alma', async (t) => {
  const server = await startFakeAlma({
    redirects: { 'POST /api/workspaces/resolve-path': { location: 'http://127.0.0.1:9/redirected' } },
  });
  t.after(() => server.close());
  const session = createAlmaSession({ sessionId: 's-redirect', cwd: '/work/project', baseUrl: server.url });
  await assert.rejects(() => session.prompt({ text: 'hi' }), /redirect/i);
  assert.equal(server.threads.length, 0);
  assert.equal(server.sockets.size, 0);
  assertOnlyAllowedRequests(server.requests, server);
});

test('rejects malformed host names with a typed endpoint error', () => {
  assert.throws(
    () => createAlmaSession({ sessionId: 's', cwd: '/work/project', host: 'bad host', port: 23001 }),
    (err) => err.code === 'ALMA_INVALID_ENDPOINT'
  );
});

test('accepts a git top-level workspace for a subdirectory and rejects arbitrary ancestors', async (t) => {
  const server = await startFakeAlma();
  t.after(() => server.close());
  const gitRoot = process.cwd();
  const subdir = path.resolve(gitRoot, 'src', 'alma');
  server.state.resolveWorkspace = () => ({ id: 'ws-git', path: gitRoot, name: 'repo', isTemporary: false, showInList: false });
  server.onGenerate = (frame, conn) => {
    const id = frame.data.threadId;
    const mid = id + '--m';
    conn.send(threadGenerating(id, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId: id, role: 'assistant', parts: [] })));
    conn.send(generationCompletedFrame(id, { assistantMessageId: mid, turnEndReason: 'stop' }));
  };
  const session = createAlmaSession({ sessionId: 's-git-root', cwd: subdir, baseUrl: server.url, timeouts: { requestMs: 500 } });
  const result = await session.prompt({ text: 'hi' });
  assert.equal(result.stopReason, 'end_turn');
  assert.deepEqual(server.requests.find((r) => r.path === '/api/workspaces/resolve-path').body, { path: subdir });
  assertOnlyAllowedRequests(server.requests, server);

  server.state.resolveWorkspace = () => ({ id: 'ws-parent', path: path.dirname(gitRoot), name: 'parent', isTemporary: false, showInList: false });
  const session2 = createAlmaSession({ sessionId: 's-git-parent', cwd: subdir, baseUrl: server.url, timeouts: { requestMs: 500 } });
  const threadsBefore = server.threads.length;
  await assert.rejects(() => session2.prompt({ text: 'hi' }), /workspace/i);
  assert.equal(server.threads.length, threadsBefore);
  await session.close();
  await session2.close();
  assertOnlyAllowedRequests(server.requests, server);
});
