export const AVAILABLE_COMMANDS = Object.freeze([
  Object.freeze({ name: 'status', description: 'Show Alma thread run status' }),
  Object.freeze({
    name: 'goal',
    description: 'Show or control the Alma thread goal',
    input: Object.freeze({ hint: 'show | clear' }),
  }),
  Object.freeze({
    name: 'title',
    description: 'Show or set the title of the current Alma thread',
    input: Object.freeze({ hint: '[new title]' }),
  }),
  Object.freeze({ name: 'subagents', description: 'Show how many Alma subagent snapshots are live on this thread' }),
  Object.freeze({
    name: 'subagent',
    description: 'Run one tool-free task in a new independent Alma thread',
    input: Object.freeze({ hint: '<task>' }),
  }),
]);

const LOCAL_COMMANDS = new Set(['compact', 'status', 'goal', 'title', 'subagents', 'subagent']);
const SUBAGENTS_BARE = /^ *\/subagents *$/i;
const SUBAGENTS_HEAD = /^ *\/subagents($|[^a-z0-9_-])/i;
const SUBAGENTS_HEAD_TRIMMED = /^\/subagents($|[^a-z0-9_-])/i;
const SUBAGENT_HEAD = /^ *\/subagent($|[^a-z0-9_-])/i;
const SUBAGENT_HEAD_TRIMMED = /^\/subagent($|[^a-z0-9_-])/i;
const SUBAGENT_CALL = /^ *\/subagent +(.*?) *$/i;
const SUBAGENT_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const SUBAGENT_NON_SPACE_WHITESPACE = /[^\S ]/;
const TITLE_MAX_LENGTH = 200;
const TITLE_ARCHIVE_SUFFIX = /\[alma-acp:[^\]]*\]$/i;
const TITLE_SHOW = /^\/title *$/i;
const TITLE_SET = /^\/title +([^\n\r]+)$/i;
const TITLE_LINE_BREAK = /[\n\r\u2028\u2029]/;
const TITLE_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const TITLE_MESSAGES = {
  'title-not-text': '标题只能是一条纯文本。',
  'title-empty': '标题不能为空：用 /title 新标题 设置。',
  'title-not-single-line': '标题只能是单行纯文本：/title 后只用空格分隔，不能带换行或附加说明。',
  'title-control-characters': '标题不能包含控制字符（C0、DEL、C1）。',
  'title-too-long': '标题太长：最多 ' + TITLE_MAX_LENGTH + ' 个字符。',
  'title-reserved-suffix': '标题不能以 [alma-acp:…] 结尾，那是本适配器保留的归档标记。',
  'title-workspace-mismatch': '当前 Alma 线程的工作区与本会话不一致，已停止改名。',
  'title-archived': '当前 Alma 线程标题带归档标记，已停止改名。',
};
const OPEN_METHOD_NAMES = Object.freeze({ new: '新建会话', load: '加载历史会话', resume: '恢复会话', fork: '分叉会话' });

function singleTextBlockText(blocks) {
  if (!Array.isArray(blocks) || blocks.length !== 1) return null;
  const block = blocks[0];
  if (!block || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') return null;
  return block.text;
}

export function planLocalCommand(args) {
  const input = args === undefined || args === null ? {} : args;
  const source = input.blocks === undefined
    ? (typeof input.text === 'string' ? input.text : null)
    : singleTextBlockText(input.blocks);
  if (source === null) return null;
  return parseLocalCommand(source);
}
const GOAL_CONTROLS = new Set(['pause', 'resume', 'clear']);
const GOAL_VIEW = 'show';
const GOAL_STATUS_NAMES = { active: '进行中', paused: '已暂停', complete: '已完成', blocked: '受阻', limited: '受限' };

export function normalizeTitleInput(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'title-not-text' };
  if (TITLE_LINE_BREAK.test(raw)) return { ok: false, reason: 'title-not-single-line' };
  if (TITLE_CONTROL.test(raw)) return { ok: false, reason: 'title-control-characters' };
  const title = raw.trim();
  if (!title) return { ok: false, reason: 'title-empty' };
  if (title.length > TITLE_MAX_LENGTH) return { ok: false, reason: 'title-too-long' };
  if (TITLE_ARCHIVE_SUFFIX.test(title)) return { ok: false, reason: 'title-reserved-suffix' };
  return { ok: true, title };
}

export function formatTitleMessage(reason) {
  if (typeof reason !== 'string') return '标题命令未执行。';
  if (!Object.prototype.hasOwnProperty.call(TITLE_MESSAGES, reason)) return '标题命令未执行。';
  return TITLE_MESSAGES[reason];
}

export function titleRenameRefusal(input) {
  const args = input === undefined || input === null ? {} : input;
  if (args.workspaceMatches !== true) return 'title-workspace-mismatch';
  if (typeof args.currentTitle === 'string' && TITLE_ARCHIVE_SUFFIX.test(args.currentTitle.trim())) return 'title-archived';
  return null;
}

function planTitleCommand(text) {
  if (TITLE_SHOW.test(text)) return { name: 'title', action: 'show' };
  const setting = TITLE_SET.exec(text);
  if (setting) {
    const result = normalizeTitleInput(setting[1]);
    if (result.ok) return { name: 'title', action: 'set', title: result.title };
    return { name: 'title', action: 'invalid', reason: result.reason };
  }
  if (text.slice(0, '/title'.length).toLowerCase() !== '/title') return null;
  const result = normalizeTitleInput(text.slice('/title'.length));
  return { name: 'title', action: 'invalid', reason: result.ok ? 'title-not-single-line' : result.reason };
}

function planSubagentCommand(text) {
  const trimmed = text.trim();
  if (!SUBAGENT_HEAD.test(text) && !SUBAGENT_HEAD_TRIMMED.test(trimmed)) return null;
  if (SUBAGENT_CONTROL.test(text) || SUBAGENT_NON_SPACE_WHITESPACE.test(text)) {
    return { name: 'subagent', action: 'invalid', reason: 'subagent-not-exact' };
  }
  const match = SUBAGENT_CALL.exec(text);
  const task = match ? match[1].trim() : '';
  if (!task) return { name: 'subagent', action: 'invalid', reason: 'subagent-not-exact' };
  return { name: 'subagent', action: 'launch', task };
}

export function parseLocalCommand(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (SUBAGENTS_BARE.test(text)) return { name: 'subagents', action: 'count' };
  if (SUBAGENTS_HEAD.test(text) || SUBAGENTS_HEAD_TRIMMED.test(trimmed)) {
    return { name: 'subagents', action: 'invalid', reason: 'subagents-not-exact' };
  }
  const subagent = planSubagentCommand(text);
  if (subagent) return subagent;
  const match = /^\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) return null;
  const name = match[1].toLowerCase();
  if (!LOCAL_COMMANDS.has(name)) return null;
  if (name === 'title') return planTitleCommand(text);
  const rest = (match[2] || '').trim();
  if (name === 'goal') {
    if (!rest) return { name, action: GOAL_VIEW };
    const action = rest.toLowerCase();
    if (action === GOAL_VIEW || action.startsWith(GOAL_VIEW + ' ')) return { name, action: GOAL_VIEW };
    if (GOAL_CONTROLS.has(action)) return { name, action };
    return { name, action: 'set', objective: rest };
  }
  return { name, args: rest };
}

export function formatSubagentCount(count) {
  if (!Number.isSafeInteger(count) || count < 0) return '子任务快照数量无法读取。';
  if (count === 0) return '当前未观察到本线程的子任务消息快照：没有可观察快照不代表正在运行的任务数为零。';
  return '当前观察到本线程 ' + count + ' 个不同子任务的消息快照：只统计可观察的实时快照，不代表正在运行的子任务总数。';
}

export function formatGoal(goal) {
  if (!goal || typeof goal.objective !== 'string') return '当前线程没有目标。';
  const status = GOAL_STATUS_NAMES[goal.status] || goal.status;
  return '目标: ' + goal.objective + '\n状态: ' + status;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function openMethodName(value) {
  if (typeof value !== 'string') return null;
  if (!Object.prototype.hasOwnProperty.call(OPEN_METHOD_NAMES, value)) return null;
  return OPEN_METHOD_NAMES[value];
}

export function replayMessageCount(replay) {
  if (!Array.isArray(replay)) return null;
  const ids = new Set();
  for (const update of replay) {
    if (!update || typeof update !== 'object') continue;
    if (typeof update.messageId === 'string' && update.messageId) ids.add(update.messageId);
  }
  return ids.size;
}

export function buildStatusContext(input) {
  const args = isPlainObject(input) ? input : {};
  const context = {};
  if (typeof args.permissionMode === 'string' && args.permissionMode) context.permissionMode = args.permissionMode;
  if (openMethodName(args.action)) context.openedBy = args.action;
  if (args.action === 'load') {
    const count = replayMessageCount(args.replay);
    if (count !== null) context.replayCount = count;
  }
  return context;
}

export function goalSnapshot(goal) {
  if (!isPlainObject(goal) || typeof goal.condition !== 'string' || !goal.condition.trim()) return null;
  const status = goal.achievedAt ? 'complete' : goal.pausedAt ? 'paused' : 'active';
  const snapshot = { objective: goal.condition, status };
  if (typeof goal.setAt === 'number' && Number.isFinite(goal.setAt) && goal.setAt > 0) {
    snapshot.createdAtEpochSeconds = Math.floor(goal.setAt / 1000);
  }
  if (Number.isSafeInteger(goal.tokensSpent) && goal.tokensSpent >= 0) {
    snapshot.tokensUsed = goal.tokensSpent;
  }
  return snapshot;
}

export function goalUpdateFromFrame(threadId, data) {
  if (!isPlainObject(data) || typeof threadId !== 'string' || !threadId || data.threadId !== threadId) return null;
  if (!Object.prototype.hasOwnProperty.call(data, 'goal')) return null;
  if (data.goal === null) return { sessionUpdate: 'session_info_update', _meta: { lody: { goal: null } } };
  const snapshot = goalSnapshot(data.goal);
  if (!snapshot) return null;
  return { sessionUpdate: 'session_info_update', _meta: { lody: { goal: snapshot } } };
}

export function formatStatus(status, context) {
  const lines = [];
  if (typeof status.title === 'string' && status.title) lines.push('线程: ' + status.title);
  const activity = status.activity && typeof status.activity === 'object' ? status.activity : {};
  lines.push('生成中: ' + (activity.generating === true ? '是' : '否'));
  if (typeof status.busy === 'boolean') lines.push('忙碌: ' + (status.busy ? '是' : '否'));
  if (typeof activity.sending === 'number' && activity.sending > 0) lines.push('发送中: ' + activity.sending);
  if (typeof activity.queuedSteers === 'number' && activity.queuedSteers > 0) lines.push('排队插话: ' + activity.queuedSteers);
  if (typeof activity.pendingResumes === 'number' && activity.pendingResumes > 0) lines.push('待恢复: ' + activity.pendingResumes);
  if (typeof activity.backgroundTasks === 'number' && activity.backgroundTasks > 0) lines.push('后台任务: ' + activity.backgroundTasks);
  if (typeof activity.backgroundShells === 'number' && activity.backgroundShells > 0) lines.push('后台命令: ' + activity.backgroundShells);
  if (activity.goalRunning === true) lines.push('目标回合: 运行中');
  if (typeof status.unanswered === 'boolean') lines.push('待回答: ' + (status.unanswered ? '是' : '否'));
  const extra = isPlainObject(context) ? context : {};
  const openedBy = openMethodName(extra.openedBy);
  if (openedBy) lines.push('打开方式: ' + openedBy);
  if (typeof extra.permissionMode === 'string' && extra.permissionMode) lines.push('权限模式: ' + extra.permissionMode);
  if (extra.openedBy === 'load' && Number.isSafeInteger(extra.replayCount) && extra.replayCount >= 0) {
    lines.push('历史回放: ' + extra.replayCount + ' 条消息');
  }
  return lines.join('\n');
}
