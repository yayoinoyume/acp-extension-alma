import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HANDOFF_POST_PATHS,
  HANDOFF_SOCKET_PATHS,
  buildApprovalResponse,
  buildElicitParams,
  buildPermissionRequest,
  buildQuestionResponse,
  createHandoffState,
  handoffSocketUrl,
  parseHandoffFrame,
  parsePermissionOutcome,
} from '../../src/alma/handoff.mjs';
import { NATIVE_TOOL_SETS, selectNativeToolFields } from '../../src/alma/native-tools.mjs';

const ALMA_0_4_3076_TOOL_CATALOG = [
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

const ASK_TOOLS = ['Bash', 'BashOutput', 'KillShell', 'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'AskUserQuestion'];
const AUTO_TOOLS = ['Bash', 'BashOutput', 'KillShell', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Task', 'TaskOutput', 'WebSearch', 'WebFetch', 'AskUserQuestion'];
const READ_ONLY_TOOLS = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'];

test('handoff 路径取本机 Alma 0.4.3076 的真实端点', () => {
  assert.deepEqual(HANDOFF_SOCKET_PATHS, {
    approvals: '/ws/handoff/tool-approvals',
    questions: '/ws/handoff/user-questions',
  });
  assert.deepEqual(HANDOFF_POST_PATHS, {
    approvals: '/api/handoff/tool-approvals',
    questions: '/api/handoff/user-questions',
  });
});

test('handoffSocketUrl 只生成本机回环的 ws 地址', () => {
  assert.equal(handoffSocketUrl('http://127.0.0.1:23001', 'approvals'), 'ws://127.0.0.1:23001/ws/handoff/tool-approvals');
  assert.equal(handoffSocketUrl('http://localhost:23001/', 'questions'), 'ws://localhost:23001/ws/handoff/user-questions');
  assert.throws(() => handoffSocketUrl('http://127.0.0.1:23001', 'unknown'));
  assert.throws(() => handoffSocketUrl('http://10.0.0.5:23001', 'approvals'));
});

test('真实工具目录：ask 只启用可审批的原生工具', () => {
  const result = selectNativeToolFields({
    catalog: ALMA_0_4_3076_TOOL_CATALOG,
    permissionMode: 'ask',
    planMode: false,
    handoffAvailable: true,
    canAsk: true,
  });
  assert.deepEqual(result.fields, { noTools: false, tools: ASK_TOOLS, enabledMCPServerIds: [] });
  assert.equal(result.note, null);
});

test('真实工具目录：auto 才放开无审批通道的写文件与任务工具', () => {
  const result = selectNativeToolFields({
    catalog: ALMA_0_4_3076_TOOL_CATALOG,
    permissionMode: 'auto',
    planMode: false,
    handoffAvailable: true,
    canAsk: false,
  });
  assert.deepEqual(result.fields, { noTools: false, tools: AUTO_TOOLS, enabledMCPServerIds: [] });
  assert.equal(result.note, null);
});

test('真实工具目录：deny 显式关闭全部原生工具与 MCP', () => {
  const result = selectNativeToolFields({
    catalog: ALMA_0_4_3076_TOOL_CATALOG,
    permissionMode: 'deny',
    planMode: false,
    handoffAvailable: true,
    canAsk: true,
  });
  assert.deepEqual(result.fields, { noTools: true, tools: [], enabledMCPServerIds: [] });
  assert.equal(result.note, null);
});

test('真实工具目录：计划只读限制压在权限模式之上', () => {
  for (const permissionMode of ['ask', 'auto', 'deny']) {
    const result = selectNativeToolFields({
      catalog: ALMA_0_4_3076_TOOL_CATALOG,
      permissionMode,
      planMode: true,
      handoffAvailable: true,
      canAsk: true,
    });
    assert.deepEqual(result.fields, { noTools: false, tools: READ_ONLY_TOOLS, enabledMCPServerIds: [] });
    assert.match(result.note, /只读/);
    assert.ok(!result.fields.tools.includes('Bash'));
    assert.ok(!result.fields.tools.includes('Write'));
    assert.ok(!result.fields.tools.includes('Edit'));
    assert.ok(!result.fields.tools.includes('Task'));
  }
});

test('审批通道缺失时降级为只读并如实告知', () => {
  for (const permissionMode of ['ask', 'auto']) {
    const result = selectNativeToolFields({
      catalog: ALMA_0_4_3076_TOOL_CATALOG,
      permissionMode,
      planMode: false,
      handoffAvailable: false,
      canAsk: true,
    });
    assert.deepEqual(result.fields, { noTools: false, tools: READ_ONLY_TOOLS, enabledMCPServerIds: [] });
    assert.match(result.note, /只读/);
  }
});

test('宿主缺少 permission 能力时 ask 降级为只读', () => {
  const result = selectNativeToolFields({
    catalog: ALMA_0_4_3076_TOOL_CATALOG,
    permissionMode: 'ask',
    planMode: false,
    handoffAvailable: true,
    canAsk: false,
  });
  assert.deepEqual(result.fields, { noTools: false, tools: READ_ONLY_TOOLS, enabledMCPServerIds: [] });
  assert.match(result.note, /只读/);
  assert.ok(!result.fields.tools.includes('Bash'));
});

test('目录外的工具与空目录不会静默启用', () => {
  const unknown = selectNativeToolFields({
    catalog: ['UnknownTool', 'Read', 'Reading'],
    permissionMode: 'auto',
    planMode: false,
    handoffAvailable: true,
    canAsk: true,
  });
  assert.deepEqual(unknown.fields.tools, READ_ONLY_TOOLS.slice(0, 1));
  const empty = selectNativeToolFields({
    catalog: [],
    permissionMode: 'ask',
    planMode: false,
    handoffAvailable: true,
    canAsk: true,
  });
  assert.deepEqual(empty.fields, { noTools: true, tools: [], enabledMCPServerIds: [] });
});

test('工具筛选拒绝非法入参', () => {
  assert.throws(() => selectNativeToolFields({ catalog: ALMA_0_4_3076_TOOL_CATALOG, permissionMode: 'allow_all' }));
  assert.throws(() => selectNativeToolFields({ catalog: 'Read', permissionMode: 'ask' }));
  assert.throws(() => selectNativeToolFields({ catalog: ['Read'], permissionMode: 'ask', planMode: 'yes' }));
  const sets = NATIVE_TOOL_SETS;
  assert.deepEqual(sets.readOnly, READ_ONLY_TOOLS);
  assert.deepEqual(sets.approvable, ASK_TOOLS);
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
  assert.equal(cancelled.response.action, 'deny');
  const invalid = buildApprovalResponse('tool-approval-4', { kind: 'invalid', reason: 'permission response not recognised' });
  assert.equal(invalid.response.action, 'deny_with_reason');
  for (const outcome of [{ kind: 'allow' }, { kind: 'deny' }, { kind: 'cancel' }, { kind: 'invalid' }, { kind: 'allow_always' }, {}]) {
    const built = buildApprovalResponse('x', outcome);
    assert.ok(['allow_once', 'deny', 'deny_with_reason'].includes(built.response.action));
    assert.ok(!JSON.stringify(built).includes('allow_always'));
  }
  assert.throws(() => buildApprovalResponse('', { kind: 'allow' }));
});

test('审批请求只提供一次性选项，不带永久规则', () => {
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

test('同一请求号只解决一次', () => {
  const state = createHandoffState({ kind: 'approvals', threadId: 'thread-ours', now: () => 1000 });
  assert.equal(state.claim({ requestId: 'tool-approval-dup', threadId: 'thread-ours' }), true);
  assert.equal(state.claim({ requestId: 'tool-approval-dup', threadId: 'thread-ours' }), false);
  assert.equal(state.isOwned('tool-approval-dup'), true);
  assert.equal(state.resolve('tool-approval-dup'), true);
  assert.equal(state.isOwned('tool-approval-dup'), false);
  assert.equal(state.claim({ requestId: 'tool-approval-dup', threadId: 'thread-ours' }), false);
  assert.equal(state.resolve('tool-approval-dup'), false);
  assert.equal(state.resolve('tool-approval-missing'), false);
});

test('过期请求不再接管也不再回执', () => {
  const state = createHandoffState({ kind: 'approvals', threadId: 'thread-ours', now: () => 1000 });
  assert.equal(state.claim({ requestId: 'tool-approval-ttl', threadId: 'thread-ours' }), true);
  assert.equal(state.expire(120999), 0);
  assert.equal(state.expire(121001), 1);
  assert.equal(state.isOwned('tool-approval-ttl'), false);
  assert.equal(state.resolve('tool-approval-ttl'), false);
  const questions = createHandoffState({ kind: 'questions', threadId: 'thread-ours', now: () => 0 });
  assert.equal(questions.claim({ requestId: 'user-question-ttl', threadId: 'thread-ours' }), true);
  assert.equal(questions.expire(599999), 0);
  assert.equal(questions.expire(600001), 1);
});

test('中止与关闭释放全部待处理状态', () => {
  const state = createHandoffState({ kind: 'approvals', threadId: 'thread-ours', now: () => 1000 });
  state.claim({ requestId: 'tool-approval-one', threadId: 'thread-ours' });
  state.claim({ requestId: 'tool-approval-two', threadId: 'thread-ours' });
  assert.equal(state.pendingCount, 2);
  state.close();
  assert.equal(state.pendingCount, 0);
  assert.equal(state.closed, true);
  assert.equal(state.claim({ requestId: 'tool-approval-three', threadId: 'thread-ours' }), false);
  assert.equal(state.resolve('tool-approval-one'), false);
  state.close();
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
  assert.deepEqual(custom._meta.lody.elicitation, { customAnswerFor: 'question_0' });
  assert.equal(params.requestedSchema.properties.question_1.type, 'string');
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
