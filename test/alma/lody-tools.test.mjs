import test from 'node:test';
import assert from 'node:assert/strict';
import * as handoff from '../../src/alma/handoff.mjs';
import * as nativeTools from '../../src/alma/native-tools.mjs';

const {
  HANDOFF_POST_PATHS,
  HANDOFF_SOCKET_PATHS,
  HANDOFF_TTL_MS,
  buildApprovalResponse,
  buildElicitParams,
  buildPermissionRequest,
  buildQuestionResponse,
  createHandoffState,
  frameTargetsChannel,
  handoffSocketUrl,
  parseHandoffFrame,
  parsePermissionOutcome,
} = handoff;
const { NATIVE_TOOL_SETS, autoApprovalAllowed, channelStateOf, selectNativeToolFields } = nativeTools;

const ALMA_0_4_3076_CATALOG_SNAPSHOT = [
  'Bash',
  'BashOutput',
  'KillShell',
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'Task',
  'TaskOutput',
  'Skill',
  'ToolSearch',
  'WebSearch',
  'WebFetch',
  'BrowserOpen',
  'BrowserClick',
  'BrowserType',
  'BrowserScreenshot',
  'BrowserRead',
  'BrowserReadDom',
  'BrowserBack',
  'BrowserForward',
  'BrowserReload',
  'BrowserEval',
  'BrowserClose',
  'ChromeRelayListTabs',
  'ChromeRelayNavigate',
  'ChromeRelayClick',
  'ChromeRelayType',
  'ChromeRelayScreenshot',
  'ChromeRelayRead',
  'ChromeRelayReadDom',
  'ChromeRelayEval',
  'ChromeRelayScroll',
  'ChromeRelayBack',
  'ChromeRelayForward',
  'ChromeRelayUpload',
  'ChromeRelayCloseTab',
  'widgetReadme',
  'widgetRenderer',
  'pieChart',
  'barChart',
  'AttemptCompletion',
  'SlashCommand',
  'AskUserQuestion',
  'PresentationCreate',
  'PresentationUpsertSlide',
  'PresentationValidate',
  'PresentationRender',
  'PresentationReview',
  'PresentationInspectTemplate',
  'PresentationExtractMaterial',
  'PresentationListDesigns',
  'PresentationListIcons',
  'PresentationListLayouts',
];

const READ_ONLY_TOOLS = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'];
const COMMAND_TOOLS = ['Bash', 'BashOutput', 'KillShell'];
const READ_ONLY_AND_COMMAND = ['Bash', 'BashOutput', 'KillShell', 'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'];
const READ_ONLY_AND_ASK = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'AskUserQuestion'];
const ASK_TOOLS = ['Bash', 'BashOutput', 'KillShell', 'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'AskUserQuestion'];
const AUTO_TOOLS = ['Bash', 'BashOutput', 'KillShell', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Task', 'TaskOutput', 'WebSearch', 'WebFetch', 'AskUserQuestion'];
const AUTO_WITHOUT_COMMANDS = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Task', 'TaskOutput', 'WebSearch', 'WebFetch', 'AskUserQuestion'];
const APPROVAL_DEADLINE = 120999;

function selection(overrides) {
  return {
    catalog: ALMA_0_4_3076_CATALOG_SNAPSHOT,
    permissionMode: 'ask',
    planMode: false,
    approvalsState: 'confirmed',
    questionsState: 'confirmed',
    canAsk: true,
    canElicit: true,
    ...overrides,
  };
}

test('handoff 路径与本地时限取本机 Alma 0.4.3076 的真实端点', () => {
  assert.deepEqual(HANDOFF_SOCKET_PATHS, {
    approvals: '/ws/handoff/tool-approvals',
    questions: '/ws/handoff/user-questions',
  });
  assert.deepEqual(HANDOFF_POST_PATHS, {
    approvals: '/api/handoff/tool-approvals',
    questions: '/api/handoff/user-questions',
  });
  assert.deepEqual(HANDOFF_TTL_MS, { approvals: 120000, questions: 600000 });
});

test('handoffSocketUrl 只生成本机回环的 ws 地址', () => {
  assert.equal(handoffSocketUrl('http://127.0.0.1:23001', 'approvals'), 'ws://127.0.0.1:23001/ws/handoff/tool-approvals');
  assert.equal(handoffSocketUrl('http://localhost:23001/', 'questions'), 'ws://localhost:23001/ws/handoff/user-questions');
  assert.throws(() => handoffSocketUrl('http://127.0.0.1:23001', 'unknown'));
  assert.throws(() => handoffSocketUrl('http://10.0.0.5:23001', 'approvals'));
});

test('deny 优先于计划只读：关闭就是关闭', () => {
  for (const permissionMode of ['deny']) {
    const result = selectNativeToolFields(selection({ permissionMode, planMode: true }));
    assert.deepEqual(result.fields, { noTools: true, tools: [], enabledMCPServerIds: [] });
    assert.equal(result.note, null);
  }
  for (const permissionMode of ['ask', 'auto']) {
    const result = selectNativeToolFields(selection({ permissionMode, planMode: true }));
    assert.deepEqual(result.fields, { noTools: false, tools: READ_ONLY_TOOLS, enabledMCPServerIds: [] });
    assert.match(result.note, /只读/);
    assert.ok(!result.fields.tools.includes('Bash'));
    assert.ok(!result.fields.tools.includes('Write'));
    assert.ok(!result.fields.tools.includes('Edit'));
    assert.ok(!result.fields.tools.includes('Task'));
  }
});

test('真实目录快照：ask 在审批与提问通道齐备时启用可审批工具', () => {
  const result = selectNativeToolFields(selection({ permissionMode: 'ask' }));
  assert.deepEqual(result.fields, { noTools: false, tools: ASK_TOOLS, enabledMCPServerIds: [] });
  assert.equal(result.note, null);
});

test('真实目录快照：auto 才放开无审批通道的写文件与任务工具', () => {
  const result = selectNativeToolFields(selection({ permissionMode: 'auto', canAsk: false }));
  assert.deepEqual(result.fields, { noTools: false, tools: AUTO_TOOLS, enabledMCPServerIds: [] });
  assert.equal(result.note, null);
});

test('真实目录快照：deny 显式关闭全部原生工具与 MCP', () => {
  const result = selectNativeToolFields(selection({ permissionMode: 'deny' }));
  assert.deepEqual(result.fields, { noTools: true, tools: [], enabledMCPServerIds: [] });
  assert.equal(result.note, null);
});

test('审批通道缺失时降级为只读并如实告知', () => {
  const result = selectNativeToolFields(selection({ permissionMode: 'ask', approvalsState: 'unavailable', questionsState: 'unavailable' }));
  assert.deepEqual(result.fields, { noTools: false, tools: READ_ONLY_TOOLS, enabledMCPServerIds: [] });
  assert.match(result.note, /命令审批通道不可用/);
  assert.match(result.note, /只读/);
});

test('缺少 permission 能力只关命令，不影响提问表单', () => {
  const result = selectNativeToolFields(selection({ permissionMode: 'ask', canAsk: false }));
  assert.deepEqual(result.fields, { noTools: false, tools: READ_ONLY_AND_ASK, enabledMCPServerIds: [] });
  assert.match(result.note, /命令审批通道不可用/);
  assert.ok(!result.fields.tools.includes('Bash'));
  assert.ok(result.fields.tools.includes('AskUserQuestion'));
});

test('提问通道断开只关提问，不放大也不误伤命令', () => {
  const result = selectNativeToolFields(selection({ permissionMode: 'ask', questionsState: 'unavailable' }));
  assert.deepEqual(result.fields, { noTools: false, tools: READ_ONLY_AND_COMMAND, enabledMCPServerIds: [] });
  assert.match(result.note, /提问表单通道不可用/);
  assert.ok(result.fields.tools.includes('Bash'));
  assert.ok(!result.fields.tools.includes('AskUserQuestion'));
  const noElicit = selectNativeToolFields(selection({ permissionMode: 'ask', canElicit: false }));
  assert.deepEqual(noElicit.fields, { noTools: false, tools: READ_ONLY_AND_COMMAND, enabledMCPServerIds: [] });
  assert.match(noElicit.note, /提问表单通道不可用/);
});

test('auto 在审批通道断开时只关命令，保留不需要审批的写与任务工具', () => {
  const result = selectNativeToolFields(selection({ permissionMode: 'auto', approvalsState: 'unavailable' }));
  assert.deepEqual(result.fields, { noTools: false, tools: AUTO_WITHOUT_COMMANDS, enabledMCPServerIds: [] });
  assert.match(result.note, /命令审批通道不可用/);
  assert.ok(!result.fields.tools.includes('Bash'));
});

test('目录外的工具与空目录不会静默启用', () => {
  const unknown = selectNativeToolFields({ ...selection({}), catalog: ['UnknownTool', 'Read', 'Reading'] });
  assert.deepEqual(unknown.fields.tools, ['Read']);
  const empty = selectNativeToolFields({ ...selection({}), catalog: [] });
  assert.deepEqual(empty.fields, { noTools: true, tools: [], enabledMCPServerIds: [] });
});

test('工具筛选拒绝非法入参', () => {
  assert.throws(() => selectNativeToolFields(selection({ permissionMode: 'allow_all' })));
  assert.throws(() => selectNativeToolFields({ ...selection({}), catalog: 'Read' }));
  assert.throws(() => selectNativeToolFields(selection({ planMode: 'yes' })));
  assert.throws(() => selectNativeToolFields(selection({ approvalsState: 'connected' })));
  assert.deepEqual(NATIVE_TOOL_SETS.readOnly, READ_ONLY_TOOLS);
  assert.deepEqual(NATIVE_TOOL_SETS.command, COMMAND_TOOLS);
  assert.deepEqual(NATIVE_TOOL_SETS.approvable, ASK_TOOLS);
  assert.deepEqual(NATIVE_TOOL_SETS.auto, AUTO_TOOLS);
});

test('auto 自动放行只认已启用命令且来源为 bash 的请求', () => {
  assert.equal(autoApprovalAllowed({ source: 'bash' }, { commandsEnabled: true }), true);
  assert.equal(autoApprovalAllowed({ source: 'acp' }, { commandsEnabled: true }), false);
  assert.equal(autoApprovalAllowed({ source: 'ptc' }, { commandsEnabled: true }), false);
  assert.equal(autoApprovalAllowed({ source: 'bash' }, { commandsEnabled: false }), false);
  assert.equal(autoApprovalAllowed({ source: '' }, { commandsEnabled: true }), false);
  assert.equal(autoApprovalAllowed(null, { commandsEnabled: true }), false);
  assert.throws(() => autoApprovalAllowed({ source: 'bash' }, {}));
});

test('权限回应严格解析：只接受 allow_once 与 reject_once', () => {
  assert.deepEqual(parsePermissionOutcome({ outcome: { outcome: 'selected', optionId: 'allow_once' } }), {
    kind: 'allow',
    reason: null,
  });
  assert.deepEqual(parsePermissionOutcome({ outcome: { outcome: 'selected', optionId: 'reject_once' } }), {
    kind: 'deny',
    reason: null,
  });
  assert.deepEqual(parsePermissionOutcome({ outcome: { outcome: 'cancelled' } }), {
    kind: 'cancel',
    reason: null,
  });
  for (const optionId of ['allow_always', 'reject_always', 'ALLOW_ONCE', '', undefined, 1, null]) {
    assert.deepEqual(parsePermissionOutcome({ outcome: { outcome: 'selected', optionId } }), {
      kind: 'invalid',
      reason: 'permission option not accepted',
    });
  }
  for (const raw of [null, undefined, 'allow', [], {}, { outcome: null }, { outcome: { outcome: 'accepted' } }]) {
    assert.deepEqual(parsePermissionOutcome(raw), { kind: 'invalid', reason: 'permission response not recognised' });
  }
});

test('审批回执非永久：任何输入都不产生 allow_always', () => {
  const allow = buildApprovalResponse('tool-approval-1', { kind: 'allow' });
  assert.deepEqual(allow, { requestId: 'tool-approval-1', response: { action: 'allow_once' } });
  const denied = buildApprovalResponse('tool-approval-2', { kind: 'deny' });
  assert.equal(denied.response.action, 'deny_with_reason');
  assert.equal(typeof denied.response.reason, 'string');
  const cancelled = buildApprovalResponse('tool-approval-3', { kind: 'cancel' });
  assert.deepEqual(cancelled, { requestId: 'tool-approval-3', response: { action: 'deny' } });
  const invalid = buildApprovalResponse('tool-approval-4', { kind: 'invalid', reason: 'permission response not recognised' });
  assert.equal(invalid.response.action, 'deny_with_reason');
  for (const outcome of [{ kind: 'allow' }, { kind: 'deny' }, { kind: 'cancel' }, { kind: 'invalid' }, { kind: 'allow_always' }, {}]) {
    const built = buildApprovalResponse('x', outcome);
    assert.ok(['allow_once', 'deny', 'deny_with_reason'].includes(built.response.action));
    assert.ok(!JSON.stringify(built).includes('allow_always'));
  }
  assert.throws(() => buildApprovalResponse('', { kind: 'allow' }));
});

test('超时只发一次拒绝，且不携带永久规则', () => {
  assert.deepEqual(buildApprovalResponse('tool-approval-timeout', { kind: 'cancel' }), {
    requestId: 'tool-approval-timeout',
    response: { action: 'deny' },
  });
  assert.deepEqual(buildQuestionResponse('user-question-timeout', { action: 'cancel' }, []), {
    requestId: 'user-question-timeout',
    response: { action: 'cancel', answers: [] },
  });
});

test('审批请求只提供一次性选项，不带永久规则，缺字段不写成 undefined', () => {
  const request = {
    requestId: 'tool-approval-9',
    threadId: 'thread-1',
    source: 'bash',
    title: 'Allow Bash Command?',
    message: 'Command:\nrm build',
    confirmLabel: 'Allow',
    cancelLabel: 'Deny',
    type: 'warning',
    metadata: { command: 'rm build', riskLevel: 'high' },
  };
  const mapped = buildPermissionRequest(request);
  assert.equal(mapped.toolCall.toolCallId, 'tool-approval-9');
  assert.equal(mapped.toolCall.title, 'Allow Bash Command?');
  assert.equal(mapped.toolCall.kind, 'execute');
  assert.equal(mapped.toolCall.status, 'pending');
  assert.equal(mapped.toolCall.content[0].content.text, 'Command:\nrm build');
  assert.deepEqual(mapped.options.map((o) => o.kind), ['allow_once', 'reject_once']);
  assert.deepEqual(mapped.options.map((o) => o.optionId), ['allow_once', 'reject_once']);
  assert.ok(!JSON.stringify(mapped).includes('allow_always'));
  const sparse = buildPermissionRequest({ requestId: 'tool-approval-10', threadId: 'thread-1', source: 'bash' });
  assert.equal(sparse.toolCall.title, 'Alma tool request');
  assert.equal(sparse.options[0].name, 'Allow once');
  assert.equal(sparse.options[1].name, 'Deny');
  assert.deepEqual(sparse.toolCall.content, []);
  assert.ok(!JSON.stringify(sparse).includes('undefined'));
});

test('审批归属：只接管本线程请求', () => {
  const state = createHandoffState({ kind: 'approvals', threadId: 'thread-ours', now: () => 1000 });
  assert.equal(state.claim({ requestId: 'tool-approval-a', threadId: 'thread-other' }), false);
  assert.equal(state.pendingCount, 0);
  assert.equal(state.claim({ requestId: 'tool-approval-b', threadId: 'thread-ours' }), true);
  assert.equal(state.pendingCount, 1);
  assert.equal(state.claim({ requestId: 'tool-approval-c', threadId: '' }), false);
  assert.equal(state.claim(null), false);
});

test('到达精确截止时刻即失去归属，无需等待清扫', () => {
  let clock = 1000;
  const state = createHandoffState({ kind: 'approvals', threadId: 'thread-ours', now: () => clock });
  assert.equal(state.claim({ requestId: 'tool-approval-deadline', threadId: 'thread-ours' }), true);
  assert.equal(state.deadlineOf('tool-approval-deadline'), 1000 + HANDOFF_TTL_MS.approvals);
  clock = 1000 + HANDOFF_TTL_MS.approvals - 1;
  assert.equal(state.isOwned('tool-approval-deadline'), true);
  clock = 1000 + HANDOFF_TTL_MS.approvals;
  assert.equal(state.isOwned('tool-approval-deadline'), false);
  assert.equal(state.pendingCount, 1);
  assert.equal(state.deadlineOf('tool-approval-not-claimed'), null);
});

test('回执决策：到期同刻拒绝回执', () => {
  let clock = 1000;
  const state = createHandoffState({ kind: 'approvals', threadId: 'thread-ours', now: () => clock });
  assert.equal(state.claim({ requestId: 'tool-approval-at', threadId: 'thread-ours' }), true);
  clock = 1000 + HANDOFF_TTL_MS.approvals;
  assert.deepEqual(state.claimReply('tool-approval-at'), { ok: false, reason: 'expired' });
});

test('回执决策：外部已解决后迟到的回答不得回执', () => {
  const state = createHandoffState({ kind: 'approvals', threadId: 'thread-ours', now: () => 1000 });
  assert.equal(state.claim({ requestId: 'tool-approval-late', threadId: 'thread-ours' }), true);
  assert.equal(state.resolve('tool-approval-late'), true);
  assert.deepEqual(state.claimReply('tool-approval-late'), { ok: false, reason: 'not-owned' });
  assert.equal(state.claim({ requestId: 'tool-approval-late', threadId: 'thread-ours' }), false);
});

test('回执决策：同一请求只放行一次回执', () => {
  const state = createHandoffState({ kind: 'approvals', threadId: 'thread-ours', now: () => 1000 });
  assert.equal(state.claim({ requestId: 'tool-approval-once', threadId: 'thread-ours' }), true);
  assert.deepEqual(state.claimReply('tool-approval-once'), { ok: true });
  assert.deepEqual(state.claimReply('tool-approval-once'), { ok: false, reason: 'duplicate' });
  assert.equal(state.resolve('tool-approval-once'), true);
  assert.deepEqual(state.claimReply('tool-approval-once'), { ok: false, reason: 'not-owned' });
});

test('回执决策：关闭或中止后不得回执', () => {
  const state = createHandoffState({ kind: 'approvals', threadId: 'thread-ours', now: () => 1000 });
  assert.equal(state.claim({ requestId: 'tool-approval-closed', threadId: 'thread-ours' }), true);
  state.close();
  assert.deepEqual(state.claimReply('tool-approval-closed'), { ok: false, reason: 'closed' });
  assert.equal(state.closed, true);
  assert.equal(state.claim({ requestId: 'tool-approval-closed-2', threadId: 'thread-ours' }), false);
  assert.deepEqual(state.expire(999999), []);
});

test('过期清扫只返回仍可安全拒绝的请求，已回执中的请求不再补发', () => {
  let clock = 1000;
  const state = createHandoffState({ kind: 'approvals', threadId: 'thread-ours', now: () => clock });
  assert.equal(state.claim({ requestId: 'tool-approval-sweep-a', threadId: 'thread-ours' }), true);
  assert.equal(state.claim({ requestId: 'tool-approval-sweep-b', threadId: 'thread-ours' }), true);
  assert.deepEqual(state.claimReply('tool-approval-sweep-b'), { ok: true });
  clock = 1000 + HANDOFF_TTL_MS.approvals;
  assert.deepEqual(state.expire(clock), ['tool-approval-sweep-a']);
  assert.equal(state.isOwned('tool-approval-sweep-a'), false);
  assert.deepEqual(state.claimReply('tool-approval-sweep-a'), { ok: false, reason: 'not-owned' });
  assert.equal(state.resolve('tool-approval-sweep-a'), false);
});

test('过期请求在清扫后仍不被重新接管', () => {
  let clock = 1000;
  const state = createHandoffState({ kind: 'questions', threadId: 'thread-ours', now: () => clock });
  assert.equal(state.claim({ requestId: 'user-question-ttl', threadId: 'thread-ours' }), true);
  clock = 1000 + HANDOFF_TTL_MS.questions;
  assert.deepEqual(state.expire(clock), ['user-question-ttl']);
  assert.equal(state.claim({ requestId: 'user-question-ttl', threadId: 'thread-ours' }), false);
  assert.equal(state.pendingCount, 0);
});

test('交接帧严格解析：类型、线程与请求号缺一不可', () => {
  assert.equal(parseHandoffFrame('not json'), null);
  assert.equal(parseHandoffFrame('[]'), null);
  assert.equal(parseHandoffFrame('{"type":"unknown","request":{}}'), null);
  assert.equal(
    parseHandoffFrame('{"type":"show","request":{"requestId":"r1","threadId":"t1","title":"x"}}').request.requestId,
    'r1'
  );
  assert.equal(parseHandoffFrame('{"type":"show","request":{"requestId":"r1","title":"x"}}'), null);
  assert.equal(parseHandoffFrame('{"type":"show","request":{"threadId":"t1","title":"x"}}'), null);
  assert.equal(parseHandoffFrame('{"type":"show","request":[]}'), null);
  const resolved = parseHandoffFrame('{"type":"resolved","decision":{"requestId":"r1","approved":true}}');
  assert.equal(resolved.type, 'resolved');
  assert.equal(parseHandoffFrame('{"type":"resolved","decision":{"approved":true}}'), null);
});

test('提问请求映射为表单，选项与自定义字段可回答', () => {
  const request = {
    requestId: 'user-question-1',
    threadId: 'thread-1',
    questions: [
      {
        question: '选哪个分支？',
        header: '分支',
        options: [{ label: 'main', description: '主干' }, { label: 'dev' }],
        multiSelect: false,
      },
      { question: '补充说明', options: [], multiSelect: false },
    ],
  };
  const params = buildElicitParams(request);
  assert.equal(params.mode, 'form');
  assert.equal(params.requestedSchema.type, 'object');
  const first = params.requestedSchema.properties.question_0;
  assert.equal(first.title, '分支');
  assert.equal(first.type, 'string');
  assert.deepEqual(first.oneOf.map((o) => o.const), ['main', 'dev']);
  const custom = params.requestedSchema.properties.custom_0;
  assert.equal(custom.type, 'string');
  assert.deepEqual(custom._meta.lody.elicitation, { version: 1, customAnswerFor: 'question_0' });
  assert.equal(params.requestedSchema.properties.question_1.type, 'string');
  assert.deepEqual(params._meta.lody.elicitation.questions, [
    {
      question: '选哪个分支？',
      header: '分支',
      options: [{ label: 'main', description: '主干' }, { label: 'dev' }],
      multiSelect: false,
      allowCustomAnswer: true,
    },
    { question: '补充说明', header: '', options: [], multiSelect: false, allowCustomAnswer: true },
  ]);
  assert.equal(params._meta.lody.elicitation.version, 1);
});

test('提问回执按序还原选择与自定义答案', () => {
  const questions = [
    { question: '选哪个分支？', options: [{ label: 'main' }, { label: 'dev' }], multiSelect: false },
    { question: '补充说明', options: [], multiSelect: false },
    { question: '多选', options: [{ label: 'a' }, { label: 'b' }], multiSelect: true },
  ];
  const accepted = buildQuestionResponse(
    'user-question-2',
    { action: 'accept', content: { question_0: 'dev', question_1: '说明', question_2: ['a', 'b'] } },
    questions
  );
  assert.equal(accepted.response.action, 'accept');
  assert.deepEqual(accepted.response.answers, [{ selected: ['dev'] }, { selected: [], custom: '说明' }, { selected: ['a', 'b'] }]);
  const custom = buildQuestionResponse(
    'user-question-3',
    { action: 'accept', content: { question_0: 'custom: other' } },
    [{ question: '选哪个分支？', options: [{ label: 'main' }], multiSelect: false }]
  );
  assert.equal(custom.response.action, 'decline');
  const declined = buildQuestionResponse('user-question-4', { action: 'decline' }, questions);
  assert.deepEqual(declined.response, { action: 'decline', answers: [] });
  const cancelled = buildQuestionResponse('user-question-5', { action: 'cancel' }, questions);
  assert.deepEqual(cancelled.response, { action: 'cancel', answers: [] });
  assert.deepEqual(buildQuestionResponse('user-question-6', null, questions).response, { action: 'decline', answers: [] });
  assert.deepEqual(buildQuestionResponse('user-question-7', { action: 'accept', content: {} }, questions).response, { action: 'decline', answers: [] });
  assert.deepEqual(
    buildQuestionResponse('user-question-8', { action: 'accept', content: { question_0: 'nope' } }, [{ question: 'q', options: [{ label: 'main' }], multiSelect: false }]).response,
    { action: 'decline', answers: [] }
  );
  assert.deepEqual(
    buildQuestionResponse('user-question-9', { action: 'accept', content: { question_0: ['a', 'a'] } }, [{ question: 'q', options: [{ label: 'a' }, { label: 'b' }], multiSelect: true }]).response,
    { action: 'decline', answers: [] }
  );
});

test('提问回执拒绝缺失线程或题目的请求', () => {
  assert.throws(() => buildElicitParams({ requestId: 'r' }));
  assert.throws(() => buildElicitParams({ requestId: 'r', threadId: 't', questions: [] }));
  assert.throws(() => buildQuestionResponse('', { action: 'decline' }, []));
});

test('通道三态：未连接、已连接未证实、已证实', () => {
  assert.equal(channelStateOf({ connected: false, frames: false }), 'unavailable');
  assert.equal(channelStateOf({ connected: false, frames: true }), 'unavailable');
  assert.equal(channelStateOf({ connected: true, frames: false }), 'unproven');
  assert.equal(channelStateOf({ connected: true, frames: true }), 'confirmed');
  assert.throws(() => channelStateOf(null));
  assert.throws(() => channelStateOf({ connected: 'yes' }));
});

test('连接未证实可尝试首次请求，只有不可用才关闭', () => {
  const ask = selectNativeToolFields(selection({ approvalsState: 'unproven', questionsState: 'unproven' }));
  assert.deepEqual(ask.fields, { noTools: false, tools: ASK_TOOLS, enabledMCPServerIds: [] });
  assert.equal(ask.note, null);
  const auto = selectNativeToolFields(selection({ permissionMode: 'auto', canAsk: false, approvalsState: 'unproven', questionsState: 'unproven' }));
  assert.deepEqual(auto.fields, { noTools: false, tools: AUTO_TOOLS, enabledMCPServerIds: [] });
  assert.equal(auto.note, null);
  const gone = selectNativeToolFields(selection({ approvalsState: 'unavailable', questionsState: 'unavailable' }));
  assert.deepEqual(gone.fields, { noTools: false, tools: READ_ONLY_TOOLS, enabledMCPServerIds: [] });
  assert.match(gone.note, /不可用/);
});

test('单题表单不会把自填字段当成第二题', () => {
  const params = buildElicitParams({
    requestId: 'user-question-single',
    threadId: 'thread-1',
    questions: [{ question: '选哪个分支？', header: '分支', options: [{ label: 'main' }, { label: 'dev' }], multiSelect: false }],
  });
  const keys = Object.keys(params.requestedSchema.properties);
  assert.deepEqual(keys, ['question_0', 'custom_0']);
  assert.equal(params._meta.lody.elicitation.questions.length, 1);
  const custom = params.requestedSchema.properties.custom_0;
  assert.equal(custom._meta.lody.elicitation.version, 1);
  assert.equal(custom._meta.lody.elicitation.customAnswerFor, 'question_0');
  assert.equal(custom.type, 'string');
});

test('失效回执不复活：失败后不能再回执，只在到期时补一次拒绝', () => {
  let clock = 1000;
  const state = createHandoffState({ kind: 'approvals', threadId: 'thread-ours', now: () => clock });
  assert.equal(state.claim({ requestId: 'tool-approval-retry', threadId: 'thread-ours' }), true);
  assert.deepEqual(state.claimReply('tool-approval-retry'), { ok: true });
  assert.equal(state.failReply('tool-approval-retry'), true);
  assert.deepEqual(state.claimReply('tool-approval-retry'), { ok: false, reason: 'duplicate' });
  clock = 1000 + HANDOFF_TTL_MS.approvals;
  assert.deepEqual(state.expire(clock), ['tool-approval-retry']);
  assert.equal(state.failReply('tool-approval-retry'), false);
});

test('重连不沿用旧证据：断开即不可用', () => {
  assert.equal(channelStateOf({ connected: false, frames: true }), 'unavailable');
  assert.equal(channelStateOf({ connected: true, frames: false }), 'unproven');
  assert.equal(channelStateOf({ connected: true, frames: true }), 'confirmed');
});

test('交接帧按线程路由：跨线程 show 与错线程 resolved 不得生效', () => {
  const stateA = createHandoffState({ kind: 'approvals', threadId: 'thread-a', now: () => 1000 });
  const stateB = createHandoffState({ kind: 'approvals', threadId: 'thread-b', now: () => 1000 });
  const showA = { type: 'show', request: { requestId: 'tool-approval-a', threadId: 'thread-a', source: 'bash' } };
  assert.equal(frameTargetsChannel(showA, 'thread-a'), true);
  assert.equal(frameTargetsChannel(showA, 'thread-b'), false);
  assert.equal(stateA.claim(showA.request), true);
  assert.equal(stateB.claim(showA.request), false);
  assert.equal(stateB.pendingCount, 0);
  assert.equal(frameTargetsChannel({ type: 'resolved', decision: { requestId: 'tool-approval-a' } }, 'thread-a'), true);
  assert.equal(frameTargetsChannel({ type: 'resolved', decision: { requestId: 'tool-approval-a', threadId: 'thread-b' } }, 'thread-a'), false);
  assert.equal(stateB.resolve('tool-approval-a'), false);
});

test('首个本线程 show 同帧可归属并可立即回执，不被未证实状态挡住', () => {
  const state = createHandoffState({ kind: 'approvals', threadId: 'thread-ours', now: () => 1000 });
  const request = { requestId: 'tool-approval-first', threadId: 'thread-ours', source: 'bash', title: 'Allow Bash Command?' };
  assert.equal(frameTargetsChannel({ type: 'show', request }, 'thread-ours'), true);
  assert.equal(state.claim(request), true);
  assert.deepEqual(state.claimReply('tool-approval-first'), { ok: true });
  assert.deepEqual(buildApprovalResponse('tool-approval-first', { kind: 'deny' }).response, {
    action: 'deny_with_reason',
    reason: 'The Lody user denied this request',
  });
  assert.equal(state.resolve('tool-approval-first'), true);
  assert.deepEqual(state.claimReply('tool-approval-first'), { ok: false, reason: 'not-owned' });
});

test('多选自填与已知选项分开，非法组合拒绝', () => {
  const multi = [{ question: '多选', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true }];
  const reply = (content) => buildQuestionResponse('q-multi', { action: 'accept', content }, multi);
  assert.deepEqual(reply({ question_0: ['A', 'B'] }), {
    requestId: 'q-multi',
    response: { action: 'accept', answers: [{ selected: ['A', 'B'] }] },
  });
  assert.deepEqual(reply({ question_0: ['A', '自填'] }), {
    requestId: 'q-multi',
    response: { action: 'accept', answers: [{ selected: ['A'], custom: '自填' }] },
  });
  assert.deepEqual(reply({ question_0: ['自填'] }), {
    requestId: 'q-multi',
    response: { action: 'accept', answers: [{ selected: [], custom: '自填' }] },
  });
  assert.deepEqual(reply({ question_0: ['A'], custom_0: '自填' }), {
    requestId: 'q-multi',
    response: { action: 'accept', answers: [{ selected: ['A'], custom: '自填' }] },
  });
  for (const content of [
    { question_0: ['A', '自填', '额外'] },
    { question_0: ['A', 'A'] },
    { question_0: ['自填', '自填'] },
    { question_0: ['A', '自填'], custom_0: '矛盾' },
    { question_0: ['A', 1] },
  ]) {
    assert.deepEqual(reply(content).response, { action: 'decline', answers: [] });
  }
});
