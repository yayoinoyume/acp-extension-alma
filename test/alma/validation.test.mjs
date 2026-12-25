import test from 'node:test';
import assert from 'node:assert/strict';
import { startFakeAlma, assertOnlyAllowedRequests } from './fixtures/fake-alma.mjs';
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
  assertOnlyAllowedRequests(server.requests);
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
  assertOnlyAllowedRequests(server.requests);
});
