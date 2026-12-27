export const AVAILABLE_COMMANDS = Object.freeze([
  Object.freeze({ name: 'compact', description: 'Compact this Alma thread context' }),
  Object.freeze({ name: 'status', description: 'Show Alma thread run status' }),
  Object.freeze({
    name: 'goal',
    description: 'Show or control the Alma thread goal',
    input: Object.freeze({ hint: '<objective> | pause | resume | clear' }),
  }),
]);

const LOCAL_COMMANDS = new Set(['compact', 'status', 'goal']);
const GOAL_CONTROLS = new Set(['pause', 'resume', 'clear']);
const GOAL_STATUS_NAMES = { active: '进行中', paused: '已暂停', complete: '已完成', blocked: '受阻', limited: '受限' };

export function parseLocalCommand(text) {
  if (typeof text !== 'string') return null;
  const match = /^\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  const name = match[1].toLowerCase();
  if (!LOCAL_COMMANDS.has(name)) return null;
  const rest = (match[2] || '').trim();
  if (name === 'goal') {
    if (!rest) return { name, action: 'show' };
    const action = rest.toLowerCase();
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

export function formatStatus(status) {
  const lines = [];
  if (typeof status.title === 'string' && status.title) lines.push('线程: ' + status.title);
  const activity = status.activity && typeof status.activity === 'object' ? status.activity : {};
  lines.push('生成中: ' + (activity.generating === true ? '是' : '否'));
  if (typeof activity.queuedSteers === 'number' && activity.queuedSteers > 0) lines.push('排队插话: ' + activity.queuedSteers);
  if (typeof activity.backgroundTasks === 'number' && activity.backgroundTasks > 0) lines.push('后台任务: ' + activity.backgroundTasks);
  if (typeof activity.backgroundShells === 'number' && activity.backgroundShells > 0) lines.push('后台命令: ' + activity.backgroundShells);
  if (activity.goalRunning === true) lines.push('目标回合: 运行中');
  if (typeof status.unanswered === 'boolean') lines.push('待回答: ' + (status.unanswered ? '是' : '否'));
  return lines.join('\n');
}

export function formatCompact(result) {
  if (!result || typeof result !== 'object') return '压缩未返回结果。';
  if (result.code === 'already-compacting' || result.success === false && typeof result.code === 'string') {
    return '压缩未执行: ' + result.code;
  }
  if (result.success !== true) return '压缩未生效。';
  const count = typeof result.compactedCount === 'number' ? result.compactedCount : 0;
  const saved = typeof result.savedTokens === 'number' ? result.savedTokens : 0;
  return '压缩完成: 合并 ' + count + ' 条消息, 节省 ' + saved + ' tokens';
}
