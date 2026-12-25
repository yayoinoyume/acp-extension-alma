import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function parseFrames(buffer, onFrame) {
  let offset = 0;
  while (buffer.length - offset >= 2) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      if (buffer.length - cursor < 2) break;
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      if (buffer.length - cursor < 8) break;
      length = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    let mask = null;
    if (masked) {
      if (buffer.length - cursor < 4) break;
      mask = buffer.subarray(cursor, cursor + 4);
      cursor += 4;
    }
    if (buffer.length - cursor < length) break;
    const payload = Buffer.from(buffer.subarray(cursor, cursor + length));
    if (mask) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    }
    offset = cursor + length;
    onFrame({ fin, opcode, payload });
  }
  return buffer.subarray(offset);
}

export async function startFakeAlma(options = {}) {
  const requests = [];
  const frames = [];
  const threads = [];
  const workspaces = new Map();
  const sockets = new Set();
  const state = {
    health: options.health ?? { status: 'ok', version: '0.4.3056-fake' },
    redirects: options.redirects ?? {},
    failures: options.failures ?? {},
    onGenerate: options.onGenerate ?? null,
    onStop: options.onStop ?? null,
    sendSnapshot: options.sendSnapshot !== false,
    threadOverrides: options.threadOverrides ?? null,
    resolveWorkspace: options.resolveWorkspace ?? null,
    runStatus: new Map(),
    holds: new Map(),
  };
  let workspaceSeq = 0;
  let threadSeq = 0;

  function createConnection(socket) {
    let buffer = Buffer.alloc(0);
    let fragments = [];
    let closed = false;
    const conn = {
      socket,
      send(frame) {
        if (closed || socket.destroyed) return false;
        const text = typeof frame === 'string' ? frame : JSON.stringify(frame);
        socket.write(encodeFrame(0x1, Buffer.from(text, 'utf8')));
        return true;
      },
      close(code = 1000, reason = '') {
        if (closed || socket.destroyed) return;
        const reasonBuf = Buffer.from(reason, 'utf8');
        const body = Buffer.alloc(2 + reasonBuf.length);
        body.writeUInt16BE(code, 0);
        reasonBuf.copy(body, 2);
        try {
          socket.write(encodeFrame(0x8, body));
        } catch {}
        socket.end();
      },
      drop() {
        socket.destroy();
      },
    };
    function handleText(payload) {
      let frame;
      try {
        frame = JSON.parse(payload.toString('utf8'));
      } catch {
        return;
      }
      if (!frame || typeof frame !== 'object') return;
      frames.push(frame);
      const handler = frame.type === 'generate_response' ? state.onGenerate : frame.type === 'stop_generation' ? state.onStop : null;
      if (!handler) return;
      const result = handler(frame, conn);
      if (result && typeof result.then === 'function') {
        result.catch((err) => {
          setImmediate(() => {
            throw err;
          });
        });
      }
    }
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      buffer = parseFrames(buffer, ({ fin, opcode, payload }) => {
        if (opcode === 0x8) {
          if (!socket.destroyed) {
            try {
              socket.write(encodeFrame(0x8, payload.subarray(0, 2)));
            } catch {}
            socket.end();
          }
          return;
        }
        if (opcode === 0x9) {
          if (!socket.destroyed) socket.write(encodeFrame(0xa, payload));
          return;
        }
        if (opcode === 0xa) return;
        if (opcode === 0x1 || opcode === 0x2) {
          if (fin) handleText(payload);
          else fragments = [payload];
          return;
        }
        if (opcode === 0x0) {
          fragments.push(payload);
          if (fin) {
            const full = Buffer.concat(fragments);
            fragments = [];
            handleText(full);
          }
        }
      });
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      closed = true;
      sockets.delete(conn);
    });
    return conn;
  }

  const server = http.createServer(async (req, res) => {
    res.on('error', () => {});
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body;
    if (raw.length > 0) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    const record = { method: req.method, path: url.pathname, body, headers: req.headers };
    requests.push(record);
    const key = req.method + ' ' + url.pathname;
    const holds = state.holds.get(key);
    if (holds && holds.length > 0) {
      const gate = holds.shift();
      await gate.promise;
    }
    const failure = state.failures[key];
    if (failure) {
      res.writeHead(failure.status ?? 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: failure.error ?? 'scripted failure' }));
      return;
    }
    const redirect = state.redirects[key];
    if (redirect) {
      res.writeHead(redirect.status ?? 302, { location: redirect.location });
      res.end();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state.health));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/resolve-path') {
      const target = body && typeof body.path === 'string' ? body.path : null;
      if (!target) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'path is required' }));
        return;
      }
      let workspace;
      if (typeof state.resolveWorkspace === 'function') {
        workspace = state.resolveWorkspace(target);
      } else {
        workspace = workspaces.get(target);
        if (!workspace) {
          workspace = { id: 'ws-' + ++workspaceSeq, path: target, name: path.basename(target) || target, isTemporary: false, showInList: false };
          workspaces.set(target, workspace);
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(workspace));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/threads') {
      if (!body || typeof body.title !== 'string' || body.title.length === 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Title is required' }));
        return;
      }
      const thread = {
        id: 'thread-' + ++threadSeq,
        title: body.title,
        workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : null,
        model: null,
        isGenerating: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      if (state.threadOverrides && typeof state.threadOverrides === 'object') Object.assign(thread, state.threadOverrides);
      threads.push(thread);
      state.runStatus.set(thread.id, {
        id: thread.id,
        title: thread.title,
        busy: false,
        reasons: [],
        state: 'idle',
        activity: { generating: false, sending: 0, queuedSteers: 0, pendingResumes: 0, backgroundShells: 0, backgroundTasks: 0, goalRunning: false },
      });
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify(thread));
      return;
    }
    if (req.method === 'GET') {
      const runStatusMatch = /^\/api\/threads\/([^/]+)\/run-status$/.exec(url.pathname);
      if (runStatusMatch) {
        const id = decodeURIComponent(runStatusMatch[1]);
        const thread = threads.find((t) => t.id === id);
        if (!thread) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Thread not found' }));
          return;
        }
        const status = state.runStatus.get(id) || {
          id,
          title: thread.title,
          busy: false,
          reasons: [],
          state: 'idle',
          activity: { generating: false, sending: 0, queuedSteers: 0, pendingResumes: 0, backgroundShells: 0, backgroundTasks: 0, goalRunning: false },
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(status));
        return;
      }
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/ws/threads') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
    );
    const conn = createConnection(socket);
    sockets.add(conn);
    if (state.sendSnapshot) conn.send({ type: 'generating_snapshot', data: { ids: [], compacting: [] } });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  function waitFor(predicate, timeoutMs = 2000) {
    const started = Date.now();
    return new Promise((resolve, reject) => {
      const tick = () => {
        let ok = false;
        try {
          ok = !!predicate();
        } catch {
          ok = false;
        }
        if (ok) return resolve();
        if (Date.now() - started > timeoutMs) return reject(new Error('fake-alma waitFor timed out'));
        setTimeout(tick, 5);
      };
      tick();
    });
  }

  function setThreadStatus(threadId, options = {}) {
    const thread = threads.find((t) => t.id === threadId);
    const busy = options.busy === true;
    const generating = options.generating === undefined ? busy : options.generating === true;
    state.runStatus.set(threadId, {
      id: threadId,
      title: thread ? thread.title : '',
      busy,
      reasons: busy ? ['generating'] : [],
      state: options.state || (busy ? 'running' : 'idle'),
      activity: {
        generating,
        sending: 0,
        queuedSteers: 0,
        pendingResumes: 0,
        backgroundShells: 0,
        backgroundTasks: 0,
        goalRunning: false,
      },
      ...(options.error ? { error: options.error } : {}),
    });
  }

  function hold(key) {
    let resolveGate;
    const promise = new Promise((resolve) => {
      resolveGate = resolve;
    });
    const list = state.holds.get(key) || [];
    list.push({ promise });
    state.holds.set(key, list);
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        resolveGate();
      },
    };
  }

  async function close() {
    for (const conn of sockets) conn.drop();
    sockets.clear();
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
  }

  return {
    url: 'http://127.0.0.1:' + port,
    port,
    requests,
    frames,
    threads,
    sockets,
    state,
    waitFor,
    close,
    setThreadStatus,
    hold,
    broadcast(frame) {
      for (const conn of sockets) conn.send(frame);
    },
    get onGenerate() {
      return state.onGenerate;
    },
    set onGenerate(fn) {
      state.onGenerate = fn;
    },
    get onStop() {
      return state.onStop;
    },
    set onStop(fn) {
      state.onStop = fn;
    },
  };
}

export function chatMessage({ id, threadId, role = 'assistant', parts = [], metadata = {}, parentToolCallId = null }) {
  const timestamp = '2026-01-01T00:00:00.000Z';
  const out = {
    id,
    threadId,
    message: { id, role, parts },
    timestamp,
    metadata,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  if (parentToolCallId) out.parentToolCallId = parentToolCallId;
  return out;
}

export function messageAddedFrame(message) {
  return { type: 'message_added', data: message };
}

export function messageUpdatedFrame(message) {
  return { type: 'message_updated', data: message };
}

export function messageDeltaFrame(threadId, messageId, deltas) {
  return { type: 'message_delta', data: { messageId, threadId, deltas } };
}

export function textDelta(threadId, messageId, text, options = {}) {
  return {
    type: 'text_append',
    messageId,
    threadId,
    seq: options.seq ?? 1,
    partIndex: options.partIndex ?? 0,
    partType: options.partType ?? 'text',
    text,
  };
}

export function threadGenerating(threadId, isGenerating, extra = {}) {
  return { type: 'thread_generating', data: { id: threadId, isGenerating, ...extra } };
}

export function generationCompletedFrame(threadId, data = {}) {
  return {
    type: 'generation_completed',
    data: {
      threadId,
      model: 'test-model',
      providerId: 'test-provider',
      toolCallsCount: 0,
      durationMs: 1,
      turnEndReason: 'stop',
      ...data,
    },
  };
}

export function generationErrorFrame(threadId, error) {
  return { type: 'generation_error', data: { threadId, error, model: 'test-model' } };
}

export function generationStoppedFrame(threadId, extra = {}) {
  return { type: 'generation_stopped', data: { threadId, ...extra } };
}

export function assertOnlyAllowedRequests(requests, server) {
  const allowed = new Set(['GET /api/health', 'POST /api/workspaces/resolve-path', 'POST /api/threads']);
  for (const request of requests) {
    if (allowed.has(request.method + ' ' + request.path)) continue;
    const isThreadStatus = request.method === 'GET' && /^\/api\/threads\/[^/]+\/run-status$/.test(request.path);
    if (isThreadStatus) {
      const owner = server && server.threads.find((t) => '/api/threads/' + encodeURIComponent(t.id) + '/run-status' === request.path);
      if (owner) continue;
    }
    throw new Error('unexpected request ' + request.method + ' ' + request.path);
  }
}
