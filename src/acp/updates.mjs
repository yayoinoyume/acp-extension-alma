function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const PLAN_PRIORITIES = new Set(["high", "medium", "low"]);
const PLAN_STATUSES = new Set(["pending", "in_progress", "completed"]);
const COMPACTION_STATUSES = new Set(["in_progress", "completed", "failed", "cancelled"]);
const NOTICE_SEVERITIES = new Set(["info", "warning", "error"]);
const TOOL_KINDS = new Set(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]);
const TOOL_STATUSES = new Set(["pending", "in_progress", "completed", "failed"]);

function stringOrNull(value) {
  return value === null || typeof value === "string";
}

function normalizeContentBlock(block) {
  if (!isPlainObject(block) || typeof block.type !== "string") return null;
  if (block.type === "text") return typeof block.text === "string" ? { type: "text", text: block.text } : null;
  if (block.type === "resource_link") {
    if (typeof block.name !== "string" || typeof block.uri !== "string") return null;
    const out = { type: "resource_link", name: block.name, uri: block.uri };
    if (typeof block.mimeType === "string") out.mimeType = block.mimeType;
    if (typeof block.description === "string") out.description = block.description;
    if (typeof block.title === "string") out.title = block.title;
    if (typeof block.size === "number" && Number.isSafeInteger(block.size)) out.size = block.size;
    return out;
  }
  if (block.type === "image" || block.type === "audio") {
    if (typeof block.data !== "string" || typeof block.mimeType !== "string") return null;
    const out = { type: block.type, data: block.data, mimeType: block.mimeType };
    if (typeof block.uri === "string") out.uri = block.uri;
    return out;
  }
  if (block.type === "resource") {
    const resource = block.resource;
    if (!isPlainObject(resource) || typeof resource.uri !== "string") return null;
    const out = { type: "resource", resource: { uri: resource.uri } };
    if (typeof resource.mimeType === "string") out.resource.mimeType = resource.mimeType;
    if (typeof resource.text === "string") out.resource.text = resource.text;
    else if (typeof resource.blob === "string") out.resource.blob = resource.blob;
    else return null;
    return out;
  }
  return null;
}

export function normalizeConfigOptions(list, allowBoolean) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const option of list) {
    if (!isPlainObject(option)) continue;
    if (typeof option.id !== "string" || !option.id) continue;
    if (typeof option.name !== "string") continue;
    if (option.type === "boolean") {
      if (!allowBoolean || typeof option.currentValue !== "boolean") continue;
      const next = { id: option.id, name: option.name, type: "boolean", currentValue: option.currentValue };
      if (typeof option.description === "string") next.description = option.description;
      if (typeof option.category === "string") next.category = option.category;
      out.push(next);
      continue;
    }
    if (option.type !== "select" || typeof option.currentValue !== "string") continue;
    const values = [];
    for (const entry of Array.isArray(option.options) ? option.options : []) {
      if (!isPlainObject(entry)) continue;
      if (Array.isArray(entry.options)) {
        if (typeof entry.group !== "string" || typeof entry.name !== "string") continue;
        const group = { group: entry.group, name: entry.name, options: [] };
        for (const child of entry.options) {
          if (!isPlainObject(child) || typeof child.value !== "string" || typeof child.name !== "string") continue;
          const item = { value: child.value, name: child.name };
          if (typeof child.description === "string") item.description = child.description;
          group.options.push(item);
        }
        values.push(group);
        continue;
      }
      if (typeof entry.value !== "string" || typeof entry.name !== "string") continue;
      const item = { value: entry.value, name: entry.name };
      if (typeof entry.description === "string") item.description = entry.description;
      values.push(item);
    }
    const next = { id: option.id, name: option.name, type: "select", currentValue: option.currentValue, options: values };
    if (typeof option.description === "string") next.description = option.description;
    if (typeof option.category === "string") next.category = option.category;
    out.push(next);
  }
  return out;
}

function normalizeToolContent(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const item of list) {
    if (!isPlainObject(item) || typeof item.type !== "string") return null;
    if (item.type === "content") {
      const content = normalizeContentBlock(item.content);
      if (!content) return null;
      out.push({ type: "content", content });
      continue;
    }
    if (item.type === "diff") {
      if (typeof item.path !== "string" || typeof item.newText !== "string") return null;
      const diff = { type: "diff", path: item.path, newText: item.newText };
      if (typeof item.oldText === "string") diff.oldText = item.oldText;
      out.push(diff);
      continue;
    }
    if (item.type === "terminal") {
      if (typeof item.terminalId !== "string") return null;
      out.push({ type: "terminal", terminalId: item.terminalId });
      continue;
    }
    return null;
  }
  return out;
}

function normalizeLocations(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const item of list) {
    if (!isPlainObject(item) || typeof item.path !== "string") return null;
    const next = { path: item.path };
    if (typeof item.line === "number" && Number.isSafeInteger(item.line)) next.line = item.line;
    out.push(next);
  }
  return out;
}

const TITLE_SOURCES = new Set(["explicit", "generated", "fallback", "unset"]);
const MAX_TURN_ID_CHARS = 512;
const CHUNK_META_KEYS = new Set(["turnId"]);
const TITLE_META_KEYS = new Set(["titleSource", "goal"]);
const GOAL_STATUSES = new Set(["active", "paused", "blocked", "limited", "complete"]);
const TASK_KINDS = new Set(["subagent", "background", "scheduled"]);
const TASK_STATUSES = new Set(["pending", "in_progress", "completed", "failed"]);
const ACTIVITY_KINDS = new Set(["context_compaction", "retry"]);

function nonNegativeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function normalizeGoalSnapshot(raw) {
  if (raw === null) return null;
  if (!isPlainObject(raw)) return undefined;
  if (typeof raw.objective !== "string" || !GOAL_STATUSES.has(raw.status)) return undefined;
  const out = { objective: raw.objective, status: raw.status };
  if (raw.iterations !== undefined) {
    if (!nonNegativeNumber(raw.iterations)) return undefined;
    out.iterations = raw.iterations;
  }
  if (raw.lastReason !== undefined) {
    if (raw.lastReason !== null && typeof raw.lastReason !== "string") return undefined;
    out.lastReason = raw.lastReason;
  }
  if (raw.createdAtEpochSeconds !== undefined) {
    if (!nonNegativeNumber(raw.createdAtEpochSeconds)) return undefined;
    out.createdAtEpochSeconds = raw.createdAtEpochSeconds;
  }
  if (raw.updatedAtEpochSeconds !== undefined) {
    if (!nonNegativeNumber(raw.updatedAtEpochSeconds)) return undefined;
    out.updatedAtEpochSeconds = raw.updatedAtEpochSeconds;
  }
  if (raw.tokenBudget !== undefined) {
    if (raw.tokenBudget !== null && !nonNegativeNumber(raw.tokenBudget)) return undefined;
    out.tokenBudget = raw.tokenBudget;
  }
  if (raw.tokensUsed !== undefined) {
    if (!nonNegativeNumber(raw.tokensUsed)) return undefined;
    out.tokensUsed = raw.tokensUsed;
  }
  if (raw.timeUsedSeconds !== undefined) {
    if (!nonNegativeNumber(raw.timeUsedSeconds)) return undefined;
    out.timeUsedSeconds = raw.timeUsedSeconds;
  }
  return out;
}

function normalizeTaskMeta(raw) {
  if (!isPlainObject(raw) || raw.version !== 1) return undefined;
  if (typeof raw.taskId !== "string" || !raw.taskId) return undefined;
  if (!TASK_KINDS.has(raw.kind) || !TASK_STATUSES.has(raw.status)) return undefined;
  const out = { version: 1, taskId: raw.taskId, kind: raw.kind, status: raw.status };
  for (const field of ["description", "actor", "parentTaskId", "parentToolCallId", "modelId", "summary", "error", "lastToolName"]) {
    if (raw[field] !== undefined) {
      if (typeof raw[field] !== "string") return undefined;
      out[field] = raw[field];
    }
  }
  for (const field of ["startedAtEpochSeconds", "endedAtEpochSeconds"]) {
    if (raw[field] !== undefined) {
      if (!nonNegativeNumber(raw[field])) return undefined;
      out[field] = raw[field];
    }
  }
  if (raw.skipTranscript !== undefined) {
    if (raw.skipTranscript !== true) return undefined;
    out.skipTranscript = true;
  }
  if (raw.usage !== undefined) {
    if (!isPlainObject(raw.usage)) return undefined;
    const usage = {};
    for (const field of ["totalTokens", "toolUses", "durationMs"]) {
      if (raw.usage[field] !== undefined) {
        if (!nonNegativeNumber(raw.usage[field])) return undefined;
        usage[field] = raw.usage[field];
      }
    }
    out.usage = usage;
  }
  return out;
}

function normalizeActivityMeta(raw) {
  if (!isPlainObject(raw) || raw.version !== 1 || !ACTIVITY_KINDS.has(raw.kind)) return undefined;
  const out = { version: 1, kind: raw.kind };
  if (raw.automatic !== undefined) {
    if (typeof raw.automatic !== "boolean") return undefined;
    out.automatic = raw.automatic;
  }
  for (const field of ["usedTokensBefore", "usedTokensAfter", "durationMs"]) {
    if (raw[field] !== undefined) {
      if (!nonNegativeNumber(raw[field])) return undefined;
      out[field] = raw[field];
    }
  }
  if (raw.failureReason !== undefined) {
    if (typeof raw.failureReason !== "string") return undefined;
    out.failureReason = raw.failureReason;
  }
  return out;
}

function normalizeToolMeta(meta) {
  if (meta === undefined || meta === null || !isPlainObject(meta)) return undefined;
  const keys = Object.keys(meta);
  if (keys.length !== 1 || keys[0] !== "lody") return undefined;
  const lody = meta.lody;
  if (!isPlainObject(lody)) return undefined;
  const out = {};
  if (lody.task !== undefined) {
    const task = normalizeTaskMeta(lody.task);
    if (task) out.task = task;
  }
  if (lody.activity !== undefined) {
    const activity = normalizeActivityMeta(lody.activity);
    if (activity) out.activity = activity;
  }
  if (typeof lody.toolName === "string" && lody.toolName.length > 0) out.toolName = lody.toolName;
  return Object.keys(out).length > 0 ? { lody: out } : undefined;
}

function normalizeMeta(meta, allowed) {
  if (meta === undefined || meta === null) return undefined;
  if (!isPlainObject(meta)) return undefined;
  const keys = Object.keys(meta);
  if (keys.length !== 1 || keys[0] !== "lody") return undefined;
  const lody = meta.lody;
  if (!isPlainObject(lody)) return undefined;
  const out = {};
  if (allowed.has("titleSource") && typeof lody.titleSource === "string" && TITLE_SOURCES.has(lody.titleSource)) out.titleSource = lody.titleSource;
  if (allowed.has("turnId") && typeof lody.turnId === "string" && lody.turnId.length > 0 && lody.turnId.length <= MAX_TURN_ID_CHARS) out.turnId = lody.turnId;
  if (allowed.has("goal") && lody.goal !== undefined) {
    const goal = normalizeGoalSnapshot(lody.goal);
    if (goal !== undefined) out.goal = goal;
  }
  return Object.keys(out).length > 0 ? { lody: out } : undefined;
}

function chunkUpdate(update, kind) {
  const content = normalizeContentBlock(update.content);
  if (!content) return null;
  const out = { sessionUpdate: kind, content };
  if (typeof update.messageId === "string") out.messageId = update.messageId;
  if (kind === "agent_message_chunk") {
    const meta = normalizeMeta(update._meta, CHUNK_META_KEYS);
    if (meta) out._meta = meta;
  }
  return out;
}

export function createUpdateFilter(options) {
  const client = options.clientCapabilities;
  const allowBoolean = client.booleanConfigOptions;

  function toolCall(update) {
    if (typeof update.toolCallId !== "string" || !update.toolCallId) return null;
    if (typeof update.title !== "string") return null;
    const out = { sessionUpdate: "tool_call", toolCallId: update.toolCallId, title: update.title };
    if (typeof update.name === "string") out.name = update.name;
    if (typeof update.kind === "string" && TOOL_KINDS.has(update.kind)) out.kind = update.kind;
    if (typeof update.status === "string" && TOOL_STATUSES.has(update.status)) out.status = update.status;
    const content = normalizeToolContent(update.content);
    if (content) out.content = content;
    const locations = normalizeLocations(update.locations);
    if (locations) out.locations = locations;
    if (update.rawInput !== undefined) out.rawInput = update.rawInput;
    if (update.rawOutput !== undefined) out.rawOutput = update.rawOutput;
    const meta = normalizeToolMeta(update._meta);
    if (meta) out._meta = meta;
    return out;
  }

  function toolCallUpdate(update) {
    if (typeof update.toolCallId !== "string" || !update.toolCallId) return null;
    const out = { sessionUpdate: "tool_call_update", toolCallId: update.toolCallId };
    if (typeof update.title === "string") out.title = update.title;
    if (typeof update.name === "string") out.name = update.name;
    if (typeof update.kind === "string" && TOOL_KINDS.has(update.kind)) out.kind = update.kind;
    if (typeof update.status === "string" && TOOL_STATUSES.has(update.status)) out.status = update.status;
    const content = normalizeToolContent(update.content);
    if (content) out.content = content;
    const locations = normalizeLocations(update.locations);
    if (locations) out.locations = locations;
    if (update.rawInput !== undefined) out.rawInput = update.rawInput;
    if (update.rawOutput !== undefined) out.rawOutput = update.rawOutput;
    const meta = normalizeToolMeta(update._meta);
    if (meta) out._meta = meta;
    return out;
  }

  function planEntries(entries) {
    if (!Array.isArray(entries)) return null;
    const out = [];
    for (const entry of entries) {
      if (!isPlainObject(entry)) return null;
      if (typeof entry.content !== "string") return null;
      if (typeof entry.priority !== "string" || !PLAN_PRIORITIES.has(entry.priority)) return null;
      if (typeof entry.status !== "string" || !PLAN_STATUSES.has(entry.status)) return null;
      out.push({ content: entry.content, priority: entry.priority, status: entry.status });
    }
    return out;
  }

  function planUpdate(update) {
    if (!client.plan) return null;
    const plan = update.plan;
    if (!isPlainObject(plan) || typeof plan.planId !== "string" || !plan.planId) return null;
    if (plan.type === "items") {
      const entries = planEntries(plan.entries);
      if (!entries) return null;
      return { sessionUpdate: "plan_update", plan: { type: "items", planId: plan.planId, entries } };
    }
    if (plan.type === "markdown") {
      if (typeof plan.content !== "string") return null;
      return { sessionUpdate: "plan_update", plan: { type: "markdown", planId: plan.planId, content: plan.content } };
    }
    return null;
  }

  return function filter(raw) {
    if (!isPlainObject(raw) || typeof raw.sessionUpdate !== "string") return null;
    switch (raw.sessionUpdate) {
      case "user_message_chunk":
      case "agent_message_chunk":
      case "agent_thought_chunk":
        return chunkUpdate(raw, raw.sessionUpdate);
      case "tool_call":
        return toolCall(raw);
      case "tool_call_update":
        return toolCallUpdate(raw);
      case "plan": {
        const entries = planEntries(raw.entries);
        return entries ? { sessionUpdate: "plan", entries } : null;
      }
      case "plan_update":
        return planUpdate(raw);
      case "plan_removed":
        if (!client.plan || typeof raw.planId !== "string" || !raw.planId) return null;
        return { sessionUpdate: "plan_removed", planId: raw.planId };
      case "available_commands_update": {
        if (!Array.isArray(raw.availableCommands)) return null;
        const commands = [];
        for (const command of raw.availableCommands) {
          if (!isPlainObject(command) || typeof command.name !== "string" || typeof command.description !== "string") return null;
          const next = { name: command.name, description: command.description };
          if (isPlainObject(command.input) && typeof command.input.hint === "string") next.input = { hint: command.input.hint };
          commands.push(next);
        }
        return { sessionUpdate: "available_commands_update", availableCommands: commands };
      }
      case "current_mode_update":
        if (typeof raw.currentModeId !== "string" || !raw.currentModeId) return null;
        return { sessionUpdate: "current_mode_update", currentModeId: raw.currentModeId };
      case "config_option_update": {
        const configOptions = normalizeConfigOptions(raw.configOptions, allowBoolean);
        if (configOptions.length === 0) return null;
        return { sessionUpdate: "config_option_update", configOptions };
      }
      case "session_info_update": {
        const out = { sessionUpdate: "session_info_update" };
        if (raw.title !== undefined) {
          if (!stringOrNull(raw.title)) return null;
          out.title = raw.title;
        }
        if (raw.updatedAt !== undefined) {
          if (!stringOrNull(raw.updatedAt)) return null;
          out.updatedAt = raw.updatedAt;
        }
        const meta = normalizeMeta(raw._meta, TITLE_META_KEYS);
        if (meta) out._meta = meta;
        return out;
      }
      case "usage_update": {
        const used = raw.used;
        const size = raw.size;
        if (typeof used !== "number" || !Number.isSafeInteger(used) || used < 0) return null;
        if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return null;
        const out = { sessionUpdate: "usage_update", used, size };
        if (raw.cost !== undefined && raw.cost !== null) {
          const cost = raw.cost;
          if (!isPlainObject(cost) || typeof cost.amount !== "number" || typeof cost.currency !== "string") return null;
          out.cost = { amount: cost.amount, currency: cost.currency };
        }
        return out;
      }
      case "notice": {
        if (!client.notices) return null;
        if (typeof raw.severity !== "string" || !NOTICE_SEVERITIES.has(raw.severity)) return null;
        if (typeof raw.title !== "string" || !raw.title) return null;
        const out = { sessionUpdate: "notice", severity: raw.severity, title: raw.title };
        if (typeof raw.description === "string") out.description = raw.description;
        return out;
      }
      case "compaction_update": {
        if (!client.compaction) return null;
        if (typeof raw.compactionId !== "string" || !raw.compactionId) return null;
        if (typeof raw.status !== "string" || !COMPACTION_STATUSES.has(raw.status)) return null;
        const out = { sessionUpdate: "compaction_update", compactionId: raw.compactionId, status: raw.status };
        if (Array.isArray(raw.summary)) {
          const summary = [];
          for (const item of raw.summary) {
            const content = normalizeContentBlock(item);
            if (!content) return null;
            summary.push(content);
          }
          out.summary = summary;
        }
        if (typeof raw.error === "string") out.error = raw.error;
        return out;
      }
      case "compaction_summary_chunk": {
        if (!client.compaction) return null;
        if (typeof raw.compactionId !== "string" || !raw.compactionId) return null;
        const content = normalizeContentBlock(raw.content);
        if (!content) return null;
        return { sessionUpdate: "compaction_summary_chunk", compactionId: raw.compactionId, content };
      }
      case "subagent_update": {
        if (!client.subagents) return null;
        if (typeof raw.sessionId !== "string" || !raw.sessionId) return null;
        const out = { sessionUpdate: "subagent_update", sessionId: raw.sessionId };
        if (typeof raw.title === "string") out.title = raw.title;
        if (typeof raw.description === "string") out.description = raw.description;
        return out;
      }
      case "session_message": {
        if (!client.subagents) return null;
        if (typeof raw.messageId !== "string" || !raw.messageId) return null;
        const out = { sessionUpdate: "session_message", messageId: raw.messageId };
        if (Array.isArray(raw.content)) {
          const content = [];
          for (const item of raw.content) {
            const block = normalizeContentBlock(item);
            if (!block) return null;
            content.push(block);
          }
          out.content = content;
        }
        return out;
      }
      case "session_message_chunk": {
        if (!client.subagents) return null;
        if (typeof raw.messageId !== "string" || !raw.messageId) return null;
        const content = normalizeContentBlock(raw.content);
        if (!content) return null;
        return { sessionUpdate: "session_message_chunk", messageId: raw.messageId, content };
      }
      default:
        return null;
    }
  };
}

export function readClientCapabilities(raw) {
  const caps = isPlainObject(raw) ? raw : {};
  const session = isPlainObject(caps.session) ? caps.session : {};
  const meta = isPlainObject(caps._meta) ? caps._meta : {};
  const lody = isPlainObject(meta.lody) ? meta.lody : {};
  const configOptions = isPlainObject(session.configOptions) ? session.configOptions : {};
  const versionOne = (value) => isPlainObject(value) && value.version === 1;
  return {
    plan: isPlainObject(caps.plan),
    notices: isPlainObject(session.notices),
    compaction: isPlainObject(session.compaction),
    subagents: isPlainObject(caps.subagents),
    booleanConfigOptions: isPlainObject(configOptions.boolean),
    promptSuggestions: versionOne(lody.promptSuggestions),
    subagentEvents: versionOne(lody.subagentEvents),
    elicitationForm: isPlainObject(caps.elicitation) && isPlainObject(caps.elicitation.form),
    lodyElicitation: versionOne(lody.elicitation),
  };
}
