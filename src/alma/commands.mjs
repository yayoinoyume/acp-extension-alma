export const AVAILABLE_COMMANDS = Object.freeze([
  Object.freeze({ name: 'status', description: 'Show Alma thread run status' }),
  Object.freeze({
    name: 'goal',
    description: 'Show or control the Alma thread goal',
    input: Object.freeze({ hint: 'show | clear' }),
  }),
]);

const LOCAL_COMMANDS = new Set(['compact', 'status', 'goal']);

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

export function parseLocalCommand(text) {
  if (typeof text !== 'string') return null;
  const match = /^\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  const name = match[1].toLowerCase();
  if (!LOCAL_COMMANDS.has(name)) return null;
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

export function formatGoal(goal) {
  if (!goal || typeof goal.objective !== 'string') return '当前线程没有目标。';
  const status = GOAL_STATUS_NAMES[goal.status] || goal.status;
  return '目标: ' + goal.objective + '\n状态: ' + status;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

export function formatStatus(status) {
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
  return lines.join('\n');
}
