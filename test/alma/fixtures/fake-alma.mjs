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
  const handoffSockets = new Set();
  const questionSockets = new Set();
  const events = [];
  const state = {
    health: options.health ?? { status: 'ok', version: '0.4.3056-fake' },
    redirects: options.redirects ?? {},
    failures: options.failures ?? {},
    onGenerate: options.onGenerate ?? null,
    onStop: options.onStop ?? null,
    sendSnapshot: options.sendSnapshot !== false,
    threadOverrides: options.threadOverrides ?? null,
    resolveWorkspace: options.resolveWorkspace ?? null,
    models: options.models ?? [],
    messagesForThread: options.messagesForThread ?? null,
    branchOverrides: options.branchOverrides ?? null,
    approvals: options.approvals ?? [],
    onApprovalResponse: options.onApprovalResponse ?? null,
    handoffReject: options.handoffReject === true,
    runStatus: new Map(),
    holds: new Map(),
    subagentsLive: options.subagentsLive instanceof Map ? options.subagentsLive : new Map(),
    subagentTasks: new Set(options.subagentTasks ?? []),
    subagentStopResponse: options.subagentStopResponse ?? null,
    userQuestions: Array.isArray(options.userQuestions) ? options.userQuestions : [],
    onUserQuestionResponse: options.onUserQuestionResponse ?? null,
    questionReject: options.questionReject === true,
    steerSteered: options.steerSteered === true,
    goalAutoStart: options.goalAutoStart === true,
    deletedThreads: [],
  };
  const messages = [];
  let workspaceSeq = 0;
  let threadSeq = 0;
  let messageSeq = 0;
  let handoffUpgradeRequests = 0;

  function nextThreadId() {
    let id;
    do {
      id = 'thread-' + ++threadSeq;
    } while (threads.some((t) => t.id === id));
    return id;
  }

  function getOrCreateWorkspace(target) {
    if (typeof state.resolveWorkspace === 'function') return state.resolveWorkspace(target);
    let workspace = workspaces.get(target);
    if (!workspace) {
      workspace = { id: 'ws-' + ++workspaceSeq, path: target, name: path.basename(target) || target, isTemporary: false, showInList: false };
      workspaces.set(target, workspace);
    }
    return workspace;
  }

  function ensureRunStatus(thread) {
    if (!state.runStatus.has(thread.id)) {
      state.runStatus.set(thread.id, {
        id: thread.id,
        title: thread.title,
        busy: false,
        reasons: [],
        state: 'idle',
        activity: { generating: false, sending: 0, queuedSteers: 0, pendingResumes: 0, backgroundShells: 0, backgroundTasks: 0, goalRunning: false },
      });
    }
  }

  function activeMessagesFor(thread) {
    const list = messages.filter((m) => m.threadId === thread.id);
    const pathIds = thread.metadata && Array.isArray(thread.metadata.activePath) ? thread.metadata.activePath.filter((x) => typeof x === 'string') : null;
    if (pathIds && pathIds.length > 0) {
      const byId = new Map(list.map((m) => [m.id, m]));
      return pathIds.map((id) => byId.get(id)).filter(Boolean);
    }
    return list
      .filter((m) => !m.parentToolCallId)
      .slice()
      .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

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
      if (frame.type === 'generate_response') events.push({ type: 'generate_response' });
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
      if (handoffSockets.delete(conn)) events.push({ type: 'handoff_ws_close' });
      if (questionSockets.delete(conn)) events.push({ type: 'question_ws_close' });
    });
    return conn;
  }

  function broadcastFrame(frame) {
    for (const conn of sockets) conn.send(frame);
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
    const record = { method: req.method, path: url.pathname, url: req.url ?? '', query: Object.fromEntries(url.searchParams), body, headers: req.headers };
    requests.push(record);
    const key = req.method + ' ' + url.pathname;
    const holds = state.holds.get(key);
    if (holds && holds.length > 0) {
      const gate = holds.shift();
      await gate.promise;
    }
    const failure = state.failures[key];
    if (failure) {
      const failureStatus = failure.status ?? 500;
      if (req.method === 'POST' && url.pathname === '/api/handoff/tool-approvals' && (failureStatus === 404 || failureStatus === 409)) {
        const failedId = body && typeof body.requestId === 'string' ? body.requestId : '';
        if (failedId && Array.isArray(state.approvals)) {
          const failedIndex = state.approvals.findIndex((item) => item && item.requestId === failedId);
          if (failedIndex !== -1) state.approvals.splice(failedIndex, 1);
        }
      }
      res.writeHead(failureStatus, { 'content-type': 'application/json' });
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
    if (req.method === 'GET' && url.pathname === '/api/handoff/tool-approvals') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state.approvals));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/handoff/tool-approvals') {
      const requestId = body && typeof body.requestId === 'string' ? body.requestId : '';
      const action = body && body.response && typeof body.response.action === 'string' ? body.response.action : '';
      if (!requestId || !action) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid approval response' }));
        return;
      }
      const index = state.approvals.findIndex((item) => item && item.requestId === requestId);
      if (index === -1) {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      const [resolved] = state.approvals.splice(index, 1);
      if (typeof state.onApprovalResponse === 'function') state.onApprovalResponse(resolved, body.response);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/handoff/user-questions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state.userQuestions));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/handoff/user-questions') {
      const requestId = body && typeof body.requestId === 'string' ? body.requestId : '';
      const response = body && body.response && typeof body.response === 'object' && !Array.isArray(body.response) ? body.response : null;
      const action = response && typeof response.action === 'string' ? response.action : '';
      if (!requestId || !response || (action !== 'accept' && action !== 'decline' && action !== 'cancel')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid question response' }));
        return;
      }
      if (action === 'accept' && !Array.isArray(response.answers)) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Answers required' }));
        return;
      }
      const index = state.userQuestions.findIndex((item) => item && item.requestId === requestId);
      if (index === -1) {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      const [resolved] = state.userQuestions.splice(index, 1);
      if (typeof state.onUserQuestionResponse === 'function') state.onUserQuestionResponse(resolved, response);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/workspaces/resolve-path') {
      const target = body && typeof body.path === 'string' ? body.path : null;
      if (!target) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'path is required' }));
        return;
      }
      const workspace = getOrCreateWorkspace(target);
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
        id: nextThreadId(),
        title: body.title,
        workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : null,
        model: typeof body.model === 'string' && body.model ? body.model : null,
        reasoningEffort: typeof body.reasoningEffort === 'string' && body.reasoningEffort ? body.reasoningEffort : null,
        isGenerating: false,
        metadata: {},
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
    if (req.method === 'GET' && url.pathname === '/api/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: state.models }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/threads') {
      const idsParam = url.searchParams.get('ids');
      if (!idsParam) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }
      const ids = idsParam.split(',').filter(Boolean);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(threads.filter((t) => ids.includes(t.id))));
      return;
    }
    if (req.method === 'DELETE') {
      const threadDeleteMatch = /^\/api\/threads\/([^/]+)$/.exec(url.pathname);
      if (threadDeleteMatch) {
        const id = decodeURIComponent(threadDeleteMatch[1]);
        const index = threads.findIndex((t) => t.id === id);
        if (index === -1) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Thread not found' }));
          return;
        }
        threads.splice(index, 1);
        state.deletedThreads.push(id);
        state.runStatus.delete(id);
        state.userQuestions = state.userQuestions.filter((item) => !item || item.threadId !== id);
        broadcastFrame({ type: 'thread_deleted', data: { id } });
        res.writeHead(204);
        res.end();
        return;
      }
      const goalDeleteMatch = /^\/api\/threads\/([^/]+)\/goal$/.exec(url.pathname);
      if (goalDeleteMatch) {
        const id = decodeURIComponent(goalDeleteMatch[1]);
        const thread = threads.find((t) => t.id === id);
        if (!thread) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'thread not found' }));
          return;
        }
        const goal = thread.metadata && typeof thread.metadata.goal === 'object' && thread.metadata.goal ? thread.metadata.goal : null;
        const cleared = goal && typeof goal.condition === 'string' ? goal.condition : null;
        thread.metadata = { ...(thread.metadata || {}), goal: undefined };
        broadcastFrame({ type: 'goal_updated', data: { threadId: id, goal: null } });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ cleared }));
        return;
      }
    }
    if (req.method === 'PUT') {
      const goalPutMatch = /^\/api\/threads\/([^/]+)\/goal$/.exec(url.pathname);
      if (goalPutMatch) {
        const id = decodeURIComponent(goalPutMatch[1]);
        const thread = threads.find((t) => t.id === id);
        const condition = body && typeof body.condition === 'string' ? body.condition.trim() : '';
        if (!condition) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'condition is required' }));
          return;
        }
        if (!thread) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'thread not found' }));
          return;
        }
        const existing = thread.metadata && typeof thread.metadata.goal === 'object' && thread.metadata.goal ? thread.metadata.goal : null;
        const active = Boolean(existing && !existing.achievedAt);
        let next;
        let started = false;
        if (active && body.paused !== undefined) {
          next = { ...existing, pausedAt: body.paused ? Date.now() : undefined, evalFailures: undefined };
        } else if (active && body.edit) {
          next = { ...existing, condition: condition.slice(0, 4000) };
        } else {
          next = { condition: condition.slice(0, 4000), setAt: Date.now(), turnsEvaluated: 0 };
          const status = state.runStatus.get(id);
          started = state.goalAutoStart === true && !(status && status.busy === true);
        }
        if (next.pausedAt === undefined) delete next.pausedAt;
        thread.metadata = { ...(thread.metadata || {}), goal: next };
        broadcastFrame({ type: 'goal_updated', data: { threadId: id, goal: next } });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ goal: next, started }));
        return;
      }
      const threadMatch = /^\/api\/threads\/([^/]+)$/.exec(url.pathname);
      if (threadMatch) {
        const id = decodeURIComponent(threadMatch[1]);
        const thread = threads.find((t) => t.id === id);
        if (!thread) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Thread not found' }));
          return;
        }
        const updates = body && typeof body === 'object' ? body : {};
        const prevGtd = thread.metadata && typeof thread.metadata.gtdStatus === 'string' ? thread.metadata.gtdStatus : 'inbox';
        const metadata = updates.metadata && typeof updates.metadata === 'object' && !Array.isArray(updates.metadata) ? { ...updates.metadata } : null;
        if (typeof updates.title === 'string' && updates.title.trim() && thread.title !== updates.title) {
          thread.title = updates.title;
          if (metadata) metadata.titleByUser = true;
          else thread.metadata = { ...(thread.metadata || {}), titleByUser: true };
        }
        if (metadata) thread.metadata = { ...(thread.metadata || {}), ...metadata };
        const nextGtd = thread.metadata && typeof thread.metadata.gtdStatus === 'string' ? thread.metadata.gtdStatus : 'inbox';
        if (nextGtd !== prevGtd) {
          for (const child of threads) {
            if (!child || child.id === id) continue;
            const childMeta = child.metadata && typeof child.metadata === 'object' ? child.metadata : null;
            if (!childMeta || childMeta.leadParentId !== id) continue;
            const childStatus = typeof childMeta.gtdStatus === 'string' ? childMeta.gtdStatus : 'inbox';
            child.metadata = { ...childMeta, gtdStatus: nextGtd, leadStatusCascade: { by: id, to: nextGtd, from: childStatus } };
          }
        }
        for (const key of ['model', 'reasoningEffort', 'isGenerating']) {
          if (updates[key] !== undefined) thread[key] = updates[key];
        }
        if (updates.skipUpdatedAt !== true) thread.updatedAt = '2026-01-02T00:00:00.000Z';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(thread));
        return;
      }
    }
    if (req.method === 'POST') {
      const sendMatch = /^\/api\/threads\/([^/]+)\/send$/.exec(url.pathname);
      if (sendMatch) {
        const id = decodeURIComponent(sendMatch[1]);
        const text = body && typeof body.text === 'string' ? body.text.trim() : '';
        if (!text) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'text required' }));
          return;
        }
        const thread = threads.find((t) => t.id === id);
        if (!thread) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Thread not found' }));
          return;
        }
        const status = state.runStatus.get(id);
        const busy = Boolean(status && status.busy === true);
        if (busy || state.steerSteered === true) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, threadId: id, steered: true }));
          return;
        }
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, threadId: id, started: true, model: thread.model ?? null }));
        return;
      }
      const stopMatch = /^\/api\/subagents\/([^/]+)\/stop$/.exec(url.pathname);
      if (stopMatch) {
        const taskId = decodeURIComponent(stopMatch[1]);
        if (state.subagentStopResponse) {
          const configured = state.subagentStopResponse;
          res.writeHead(configured.status ?? 500, { 'content-type': 'application/json' });
          res.end(JSON.stringify(configured.body ?? { error: 'scripted' }));
          return;
        }
        if (state.subagentTasks.has(taskId)) {
          state.subagentTasks.delete(taskId);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'No subagent ' + taskId }));
        return;
      }
      const branchMatch = /^\/api\/threads\/([^/]+)\/branch$/.exec(url.pathname);
      if (branchMatch) {
        const sourceId = decodeURIComponent(branchMatch[1]);
        const source = threads.find((t) => t.id === sourceId);
        if (!source) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Source thread not found' }));
          return;
        }
        if (!body || typeof body.targetMessageId !== 'string' || !body.targetMessageId) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'targetMessageId is required' }));
          return;
        }
        const active = activeMessagesFor(source);
        const targetIndex = active.findIndex((m) => m.id === body.targetMessageId);
        if (targetIndex === -1) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Target message not found in source thread' }));
          return;
        }
        const newThread = {
          id: nextThreadId(),
          title: typeof body.title === 'string' && body.title ? body.title : 'Branch of ' + source.title,
          workspaceId: source.workspaceId ?? null,
          model: source.model ?? null,
          reasoningEffort: source.reasoningEffort ?? null,
          isGenerating: false,
          metadata: { branchOf: source.id },
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        };
        if (state.branchOverrides && typeof state.branchOverrides === 'object') Object.assign(newThread, state.branchOverrides);
        const copied = [];
        for (let index = 0; index <= targetIndex; index++) {
          const old = active[index];
          const id = newThread.id + '--m' + (index + 1);
          const record = {
            id,
            threadId: newThread.id,
            message: { ...(old.message || {}), id, role: old.message?.role ?? 'assistant', parts: structuredClone(old.message?.parts ?? []) },
            timestamp: old.timestamp,
            metadata: structuredClone(old.metadata || {}),
            createdAt: old.createdAt,
            updatedAt: old.updatedAt,
          };
          if (old.parentToolCallId) record.parentToolCallId = old.parentToolCallId;
          copied.push(record);
          messages.push(record);
        }
        newThread.metadata.activePath = copied.map((m) => m.id);
        threads.push(newThread);
        ensureRunStatus(newThread);
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...newThread, messages: copied }));
        return;
      }
    }
    if (req.method === 'GET') {
      const goalGetMatch = /^\/api\/threads\/([^/]+)\/goal$/.exec(url.pathname);
      if (goalGetMatch) {
        const id = decodeURIComponent(goalGetMatch[1]);
        const thread = threads.find((t) => t.id === id);
        if (!thread) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Thread not found' }));
          return;
        }
        const goal = thread.metadata && typeof thread.metadata.goal === 'object' && thread.metadata.goal ? thread.metadata.goal : null;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ goal, active: Boolean(goal && !goal.achievedAt) }));
        return;
      }
      const liveMatch = /^\/api\/threads\/([^/]+)\/subagents\/live$/.exec(url.pathname);
      if (liveMatch) {
        const id = decodeURIComponent(liveMatch[1]);
        const live = state.subagentsLive.get(id);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(Array.isArray(live) ? live : []));
        return;
      }
      const subagentMessagesMatch = /^\/api\/threads\/([^/]+)\/subagent-messages$/.exec(url.pathname);
      if (subagentMessagesMatch) {
        const id = decodeURIComponent(subagentMessagesMatch[1]);
        const list = messages
          .filter((m) => m.threadId === id && (m.parentToolCallId || (m.metadata && typeof m.metadata.subagentTaskId === 'string')))
          .slice()
          .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(list));
        return;
      }
      const messagesMatch = /^\/api\/threads\/([^/]+)\/messages$/.exec(url.pathname);
      if (messagesMatch) {
        const id = decodeURIComponent(messagesMatch[1]);
        if (typeof state.messagesForThread === 'function') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(state.messagesForThread(id, messages)));
          return;
        }
        const list = messages
          .filter((m) => m.threadId === id)
          .slice()
          .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(list));
        return;
      }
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
    const isThreads = url.pathname === '/ws/threads';
    const isHandoff = url.pathname === '/ws/handoff/tool-approvals';
    const isQuestions = url.pathname === '/ws/handoff/user-questions';
    if (!isThreads && !isHandoff && !isQuestions) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    if (isHandoff) {
      handoffUpgradeRequests += 1;
      if (state.handoffReject) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
    }
    if (isQuestions && state.questionReject) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    if (isHandoff) events.push({ type: 'handoff_ws_open' });
    if (isQuestions) events.push({ type: 'question_ws_open' });
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
    );
    const conn = createConnection(socket);
    if (isThreads) {
      sockets.add(conn);
      if (state.sendSnapshot) conn.send({ type: 'generating_snapshot', data: { ids: [], compacting: [] } });
    } else if (isQuestions) {
      questionSockets.add(conn);
    } else {
      handoffSockets.add(conn);
    }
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
        sending: Number.isInteger(options.sending) ? options.sending : 0,
        queuedSteers: Number.isInteger(options.queuedSteers) ? options.queuedSteers : 0,
        pendingResumes: Number.isInteger(options.pendingResumes) ? options.pendingResumes : 0,
        backgroundShells: Number.isInteger(options.backgroundShells) ? options.backgroundShells : 0,
        backgroundTasks: Number.isInteger(options.backgroundTasks) ? options.backgroundTasks : 0,
        goalRunning: options.goalRunning === true,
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

  function addMessage(threadId, opts = {}) {
    const id = typeof opts.id === 'string' && opts.id ? opts.id : 'msg-' + ++messageSeq;
    const timestamp = typeof opts.timestamp === 'string' ? opts.timestamp : new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + messageSeq * 1000).toISOString();
    const record = {
      id,
      threadId,
      message: { id, role: opts.role ?? 'assistant', parts: Array.isArray(opts.parts) ? opts.parts : [] },
      timestamp,
      metadata: opts.metadata ?? {},
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    if (opts.parentToolCallId) record.parentToolCallId = opts.parentToolCallId;
    messages.push(record);
    return record;
  }

  function seedThread(opts = {}) {
    const thread = {
      id: typeof opts.id === 'string' && opts.id ? opts.id : nextThreadId(),
      title: typeof opts.title === 'string' ? opts.title : 'Seeded thread',
      workspaceId: opts.workspaceId ?? null,
      model: opts.model ?? null,
      reasoningEffort: opts.reasoningEffort ?? null,
      isGenerating: opts.isGenerating === true,
      metadata: opts.metadata && typeof opts.metadata === 'object' ? opts.metadata : {},
      createdAt: opts.createdAt ?? '2026-01-01T00:00:00.000Z',
      updatedAt: opts.updatedAt ?? '2026-01-01T00:00:00.000Z',
    };
    threads.push(thread);
    ensureRunStatus(thread);
    return thread;
  }

  function addPendingQuestion(request) {
    if (!request || typeof request !== 'object') return;
    if (!state.userQuestions.some((item) => item && item.requestId === request.requestId)) state.userQuestions.push(request);
  }

  function showQuestion(request) {
    addPendingQuestion(request);
    let delivered = 0;
    for (const conn of questionSockets) {
      if (conn.send({ type: 'show', request })) delivered += 1;
    }
    return delivered;
  }

  async function close() {
    for (const conn of sockets) conn.drop();
    sockets.clear();
    for (const conn of handoffSockets) conn.drop();
    handoffSockets.clear();
    for (const conn of questionSockets) conn.drop();
    questionSockets.clear();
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
    messages,
    sockets,
    handoffSockets,
    questionSockets,
    events,
    get handoffUpgradeRequests() {
      return handoffUpgradeRequests;
    },
    state,
    waitFor,
    close,
    setThreadStatus,
    hold,
    addMessage,
    seedThread,
    ensureWorkspace: getOrCreateWorkspace,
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
    addPendingQuestion,
    showQuestion,
    broadcastQuestion(frame) {
      for (const conn of questionSockets) conn.send(frame);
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

export function titleGeneratedFrame(threadId, title) {
  return { type: 'title_generated', data: { id: threadId, title, isGeneratingTitle: false } };
}

export function todoUpdateFrame(threadId, todos) {
  return { type: 'todo_update', data: { threadId, todos } };
}

export function subagentMessageAddedFrame(context, message) {
  return { type: 'subagent_message_added', data: { context, message } };
}

export function subagentMessageDeltaFrame(context, deltas) {
  return { type: 'subagent_message_delta', data: { context, deltas } };
}

export function subagentMessageCompletedFrame(context, finalMessage) {
  return { type: 'subagent_message_completed', data: { context, finalMessage } };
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
