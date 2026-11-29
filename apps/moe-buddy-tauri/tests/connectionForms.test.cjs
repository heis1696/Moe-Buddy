const test = require('node:test');
const assert = require('node:assert/strict');

const { IPC_CONTRACT } = require('../.test-build/contract.js');
const {
  CHAT_COMPLETIONS_PATH,
  buildConnectionCommand,
  connectionDestinationChanged,
  connectionFormDirty,
  connectionFormFromView,
  connectionFormProblem,
  endpointProblem,
  newConnectionForm,
} = require('../.test-build/connectionForm.js');
const {
  USAGE_TARGET_UNSELECTED,
  buildBindChatUsageCommand,
  emptyUsageForm,
  parameterViewOf,
  probedUsageReceipt,
  sameProbedUsage,
  usageConnectionState,
  usageFormDirty,
  usageFormFromSnapshot,
  usageFormIsProbed,
  usageParameterDrafts,
  usageParametersOf,
  usageSelectionHeld,
  usageTransmissionResetNeeded,
} = require('../.test-build/chatUsageForm.js');
const {
  USAGE_PARAMETERS,
  isInt64Decimal,
  isSafeModelName,
  parseUsageParameters,
  usageParameterProblem,
} = require('../.test-build/usageParameters.js');
const {
  USAGE_TRANSFER_FORMAT,
  USAGE_TRANSFER_MAX_CHARS,
  encodeUsageTransfer,
  parseUsageTransfer,
} = require('../.test-build/usageTransfer.js');

const CONNECTION = {
  id: 'conn-a',
  name: 'Synthetic',
  protocol: 'openai-compatible',
  endpoint: 'https://api.example.com',
  endpointKind: 'service_root',
  version: 2,
  hasApiKey: true,
  usedBy: [],
};

const OTHER_CONNECTION = { ...CONNECTION, id: 'conn-b', name: 'Other', endpoint: 'https://other.example.com', version: 5 };

function draft(name, enabled, text) {
  return { name, enabled, text };
}

function formWith(overrides = {}) {
  const form = emptyUsageForm('有界人设');
  return {
    ...form,
    connectionId: 'conn-a',
    expectedConnectionVersion: 2,
    model: 'synthetic-model',
    ...overrides,
  };
}

// ---- 参数允许集合 ----

test('用途参数的允许集合按名称有序，并与运行层的类型和范围一致', () => {
  assert.deepEqual(
    USAGE_PARAMETERS.map((spec) => [spec.name, spec.kind]),
    [
      ['frequency_penalty', 'number'],
      ['max_tokens', 'integer'],
      ['presence_penalty', 'number'],
      ['reasoning_effort', 'text'],
      ['seed', 'integer'],
      ['temperature', 'number'],
      ['top_p', 'number'],
    ],
  );
  const check = (name, kind, value) => usageParameterProblem({ name, kind, value });
  assert.equal(check('temperature', 'number', 0), null);
  assert.equal(check('temperature', 'number', 2), null);
  assert.match(check('temperature', 'number', 2.01), /随机性/);
  assert.match(check('top_p', 'number', 1.1), /核采样/);
  assert.match(check('frequency_penalty', 'number', -2.5), /频率惩罚/);
  assert.equal(check('max_tokens', 'integer', '1'), null);
  assert.equal(check('max_tokens', 'integer', '131072'), null);
  assert.match(check('max_tokens', 'integer', '131073'), /最大输出长度/);
  assert.equal(check('max_tokens', 'integer', '0'), '最大输出长度（max_tokens） 需在 1 到 131072 之间。');
  // 种子可以超出 JavaScript 安全整数范围，比较在 64 位整数上进行。
  assert.equal(check('seed', 'integer', '9223372036854775807'), null);
  assert.equal(check('seed', 'integer', '-1'), '随机种子（seed） 需在 0 到 9223372036854775807 之间。');
  assert.equal(check('reasoning_effort', 'text', 'high'), null);
  assert.match(check('reasoning_effort', 'text', 'extreme'), /推理投入/);
  assert.match(check('stream', 'boolean', true), /不支持的参数/);
  assert.match(check('temperature', 'integer', '1'), /不支持的参数/);
  assert.equal(isInt64Decimal('9223372036854775807'), true);
  assert.equal(isInt64Decimal('-9223372036854775808'), true);
  for (const bad of ['9223372036854775808', '01', '1.0', '', '+1']) {
    assert.equal(isInt64Decimal(bad), false, bad);
  }
});

test('模型名与参数线格式沿用同一套严格规则', () => {
  assert.equal(isSafeModelName('deepseek-chat'), true);
  for (const bad of ['', 'x'.repeat(129), 'a\nb', 5, null]) {
    assert.equal(isSafeModelName(bad), false, String(bad));
  }
  assert.deepEqual(
    parseUsageParameters([{ name: 'seed', kind: 'integer', value: '9007199254740993' }]),
    [{ name: 'seed', kind: 'integer', value: '9007199254740993' }],
  );
  for (const bad of [
    null,
    [{ name: 'b', kind: 'number', value: 1 }, { name: 'a', kind: 'number', value: 2 }],
    [{ name: 'a', kind: 'number', value: 1 }, { name: 'a', kind: 'number', value: 2 }],
    [{ name: 'seed', kind: 'integer', value: 512 }],
    [{ name: 'temperature', kind: 'number', value: '0.7' }],
    [{ name: 'reasoning_effort', kind: 'text', value: 3 }],
    [{ name: 'a', kind: 'number', value: 1, extra: true }],
    Array.from({ length: IPC_CONTRACT.parameterLimits.maxCount + 1 }, (_, index) => ({
      name: `p${index.toString().padStart(3, '0')}`,
      kind: 'number',
      value: index,
    })),
  ]) {
    assert.equal(parseUsageParameters(bad), null, JSON.stringify(bad));
  }
});

// ---- 连接表单 ----

test('服务地址的本地校验与运行层规则一致：HTTPS 或字面回环 HTTP，凭据与查询不进地址', () => {
  for (const good of [
    'https://api.example.com',
    'https://api.example.com/v1/',
    'http://127.0.0.1:8080/v1',
    'https://127.0.0.1:8443/v1',
    'https://1.2.3.4/v1',
    'http://[::1]:11434',
    'https://example.com/a~b!$&\'()*+,;=:@x',
  ]) {
    assert.equal(endpointProblem(good, 'service_root'), null, good);
  }
  const problems = [
    ['', '请填写服务地址。'],
    ['https://例子.com', 'ASCII'],
    ['https://api.example.com/v1?x=1', '空白、问号'],
    ['https://user:pass@api.example.com', '用户名、密码'],
    ['http://example.com', '只有本机回环地址'],
    ['http://localhost:8080', '只有本机回环地址'],
    ['http://192.168.1.2:8080', '只有本机回环地址'],
    ['https://api.example.com:0', '端口不能为 0'],
    ['https://api.example.com:080', '端口无效'],
    ['https://1.2.3.4.5/v1', '主机名无效'],
    ['https://999.1.1.1/v1', '主机名无效'],
    ['https://-bad.example.com', '主机名无效'],
    ['ftp://api.example.com', '只支持 HTTPS'],
    ['https://api.example.com/v1chat completions', '空白、问号'],
    ['https://api.example.com/a<b', '不允许的字符'],
  ];
  for (const [endpoint, expected] of problems) {
    assert.match(endpointProblem(endpoint, 'service_root') ?? '', new RegExp(expected), endpoint);
  }
  // 服务根地址不能再是完整聊天路径；完整请求路径原样使用。
  assert.match(
    endpointProblem('https://api.example.com/v1/chat/completions', 'service_root') ?? '',
    /完整聊天路径/,
  );
  assert.match(endpointProblem('https://api.example.com/v1/chat/completions/', 'service_root') ?? '', /完整聊天路径/);
  assert.equal(endpointProblem('https://api.example.com/v1/chat/completions', 'complete'), null);
  // 追加聊天路径后仍不得超过地址长度上限（2048）。
  const root = 'https://api.example.com/';
  assert.equal(endpointProblem(`${root}${'a'.repeat(2007)}`, 'service_root'), null);
  assert.match(endpointProblem(`${root}${'a'.repeat(2008)}`, 'service_root') ?? '', /超出长度上限/);
  assert.equal(endpointProblem(`${root}${'a'.repeat(2008)}`, 'complete'), null, '完整请求路径不追加聊天路径');
  assert.match(endpointProblem(`https://api.example.com/${'a'.repeat(2048)}`, 'complete') ?? '', /最多 2048/);
  assert.equal(CHAT_COMPLETIONS_PATH, '/chat/completions');
});

test('连接表单：名称、协议与地址的本地问题；新建与编辑的命令构造', () => {
  const form = newConnectionForm(7);
  assert.equal(form.id, null);
  assert.equal(form.expectedConnectionsRevision, 7);
  assert.equal(connectionFormDirty(null, form), false, '空的新建表单不算未保存');
  assert.match(connectionFormProblem(form) ?? '', /连接名称/);
  assert.match(connectionFormProblem({ ...form, name: 'X', protocol: 'openai ' }) ?? '', /协议/);
  assert.match(connectionFormProblem({ ...form, name: 'X', endpoint: ' https://a.example.com' }) ?? '', /首尾不能有空格/);
  assert.equal(
    connectionFormProblem({ ...form, name: 'X', endpoint: 'https://a.example.com', endpointKind: 'service_root' }),
    null,
  );

  const filled = {
    ...form,
    name: ' DeepSeek ',
    endpoint: 'https://api.deepseek.com',
    protocol: 'openai-compatible',
    endpointKind: 'service_root',
  };
  assert.equal(connectionFormDirty(null, filled), true);
  const created = buildConnectionCommand(filled, null);
  assert.equal(created.ok, true);
  assert.deepEqual(created.command, {
    kind: 'create_connection',
    name: 'DeepSeek',
    protocol: 'openai-compatible',
    endpoint: 'https://api.deepseek.com',
    endpointKind: 'service_root',
    expectedConnectionsRevision: 7,
    apiKey: null,
  });
  const keyed = buildConnectionCommand({ ...filled, apiKeyInput: 'synthetic-key' }, null);
  assert.equal(keyed.command.apiKey, 'synthetic-key');
  // 新建时清除开关没有意义：仍是不设置凭据。
  const clearedOnCreate = buildConnectionCommand({ ...filled, clearApiKey: true }, null);
  assert.equal(clearedOnCreate.command.apiKey, null);

  const editing = connectionFormFromView(CONNECTION, 9);
  assert.equal(editing.id, 'conn-a');
  assert.equal(editing.expectedVersion, 2);
  assert.equal(editing.expectedConnectionsRevision, 9);
  assert.equal(editing.apiKeyInput, '', '进入编辑不回显 Key');
  assert.equal(connectionFormDirty(CONNECTION, editing), false, '未改动不算未保存');
  assert.equal(connectionFormDirty(CONNECTION, { ...editing, clearApiKey: true }), true);
  assert.equal(connectionDestinationChanged(CONNECTION, editing), false);
  assert.equal(connectionDestinationChanged(CONNECTION, { ...editing, name: '改名' }), false);
  assert.equal(connectionDestinationChanged(CONNECTION, { ...editing, endpoint: 'https://b.example.com' }), true);
  assert.equal(connectionDestinationChanged(CONNECTION, { ...editing, endpointKind: 'complete' }), true);

  // 只改名称：地址没变，apiKey=null 表示保留本次进程凭据。
  const renamed = buildConnectionCommand({ ...editing, name: '改名' }, CONNECTION);
  assert.equal(renamed.command.kind, 'update_connection');
  assert.equal(renamed.command.apiKey, null);
  assert.equal(renamed.command.expectedVersion, 2);
  assert.equal(renamed.command.expectedConnectionsRevision, 9);
  // 输入新 Key 即替换；清除开关以空串清除。
  assert.equal(buildConnectionCommand({ ...editing, apiKeyInput: 'new-key' }, CONNECTION).command.apiKey, 'new-key');
  assert.equal(buildConnectionCommand({ ...editing, clearApiKey: true }, CONNECTION).command.apiKey, '');
  // 地址变化时不沿用旧 Key：必须重新输入或显式清除。
  const moved = { ...editing, endpoint: 'https://moved.example.com' };
  const refused = buildConnectionCommand(moved, CONNECTION);
  assert.equal(refused.ok, false);
  assert.match(refused.message, /旧 API Key 不会自动沿用/);
  assert.equal(buildConnectionCommand({ ...moved, apiKeyInput: 'new-key' }, CONNECTION).command.apiKey, 'new-key');
  assert.equal(buildConnectionCommand({ ...moved, clearApiKey: true }, CONNECTION).command.apiKey, '');
  // 编辑中的连接已不在目录：明确拒绝。
  const vanished = buildConnectionCommand({ ...editing, name: '改名' }, null);
  assert.equal(vanished.ok, false);
  assert.match(vanished.message, /已不在连接目录/);
});

// ---- 连接用途表单 ----

test('用途表单基线：已绑定连接取用途与连接当前版本，未绑定从空目标开始', () => {
  const blank = emptyUsageForm('伙伴的人设');
  assert.equal(blank.connectionId, USAGE_TARGET_UNSELECTED);
  assert.equal(blank.expectedConnectionVersion, 0);
  assert.equal(blank.allowTransmission, false);
  assert.equal(blank.persona, '伙伴的人设');
  assert.deepEqual(
    blank.parameters.map((item) => [item.name, item.enabled]),
    USAGE_PARAMETERS.map((spec) => [spec.name, false]),
  );

  const usage = {
    source: 'connection',
    connectionId: 'conn-a',
    endpoint: 'https://api.example.com/chat/completions',
    model: 'deepseek-chat',
    parameters: [
      { name: 'max_tokens', kind: 'integer', value: '512' },
      { name: 'temperature', kind: 'number', value: 0.3 },
    ],
  };
  const bound = usageFormFromSnapshot(usage, [CONNECTION], true, '伙伴的人设');
  assert.equal(bound.connectionId, 'conn-a');
  assert.equal(bound.expectedConnectionVersion, 2, '版本取当前目录里的连接版本');
  assert.equal(bound.model, 'deepseek-chat');
  assert.equal(bound.allowTransmission, true, '已绑定的许可取本次进程的运行期值');
  assert.deepEqual(bound.parameters.filter((item) => item.enabled).map((item) => [item.name, item.text]), [
    ['max_tokens', '512'],
    ['temperature', '0.3'],
  ]);
  assert.equal(usageFormDirty(bound, bound), false);

  // 历史内联端点或未配置：没有连接目标，也不沿用内联配置的许可。
  for (const none of [null, { ...usage, source: 'inline', connectionId: null }]) {
    const unbound = usageFormFromSnapshot(none, [CONNECTION], true, '伙伴的人设');
    assert.equal(unbound.connectionId, USAGE_TARGET_UNSELECTED);
    assert.equal(unbound.expectedConnectionVersion, 0);
    assert.equal(unbound.model, '');
    assert.equal(unbound.allowTransmission, false);
  }
  // 引用的连接不在目录里时版本为 0，提交会被本地拒绝。
  assert.equal(usageFormFromSnapshot(usage, [], false, null).expectedConnectionVersion, 0);
});

test('参数草稿转线格式：未启用不提交，填错整体拒绝，整数保持字符串', () => {
  assert.deepEqual(parameterViewOf(draft('temperature', false, '0.7')), { ok: true, view: null });
  assert.deepEqual(parameterViewOf(draft('temperature', true, ' 0.7 ')), {
    ok: true,
    view: { name: 'temperature', kind: 'number', value: 0.7 },
  });
  assert.deepEqual(parameterViewOf(draft('max_tokens', true, '512')), {
    ok: true,
    view: { name: 'max_tokens', kind: 'integer', value: '512' },
  });
  assert.deepEqual(parameterViewOf(draft('seed', true, '9007199254740993')), {
    ok: true,
    view: { name: 'seed', kind: 'integer', value: '9007199254740993' },
  });
  assert.deepEqual(parameterViewOf(draft('reasoning_effort', true, 'low')), {
    ok: true,
    view: { name: 'reasoning_effort', kind: 'text', value: 'low' },
  });
  const rejected = (parameter) => {
    const result = parameterViewOf(parameter);
    assert.equal(result.ok, false, JSON.stringify(parameter));
    return result.message;
  };
  assert.match(rejected(draft('temperature', true, '  ')), /请填写.*或关闭/);
  assert.match(rejected(draft('temperature', true, 'abc')), /需要一个数字/);
  assert.match(rejected(draft('temperature', true, '2.5')), /需在 0 到 2/);
  assert.match(rejected(draft('max_tokens', true, '51.2')), /整数/);
  assert.match(rejected(draft('max_tokens', true, '0512')), /整数/);
  assert.match(rejected(draft('max_tokens', true, '0')), /需在 1 到/);
  assert.match(rejected(draft('seed', true, '-5')), /需在 0 到/);
  assert.match(rejected(draft('reasoning_effort', true, 'extreme')), /只能取/);
  assert.match(rejected(draft('stream', true, 'true')), /不支持的参数/);

  assert.deepEqual(usageParametersOf([draft('top_p', false, ''), draft('temperature', true, '0.2')]), {
    ok: true,
    parameters: [{ name: 'temperature', kind: 'number', value: 0.2 }],
  });
  assert.equal(usageParametersOf([draft('temperature', true, '9')]).ok, false);
  assert.deepEqual(
    usageParameterDrafts([{ name: 'top_p', kind: 'number', value: 0.9 }]).map((item) => item.enabled && item.text),
    USAGE_PARAMETERS.map((spec) => (spec.name === 'top_p' ? '0.9' : false)),
  );
});

test('绑定命令携带用户选中时捕获的连接版本，不重新读取目录', () => {
  const form = formWith({
    expectedConnectionVersion: 2,
    persona: '伙伴的人设',
    parameters: [draft('max_tokens', true, '512')],
  });
  const built = buildBindChatUsageCommand(form);
  assert.equal(built.ok, true);
  assert.deepEqual(built.command, {
    kind: 'bind_chat_usage',
    connectionId: 'conn-a',
    expectedConnectionVersion: 2,
    model: 'synthetic-model',
    parameters: [{ name: 'max_tokens', kind: 'integer', value: '512' }],
    persona: '伙伴的人设',
    allowTransmission: false,
  });
  // 构造函数只看表单：目录里已是版本 5 也不会悄悄换成新版本。
  assert.equal(usageConnectionState(form, [{ ...CONNECTION, version: 5 }]).kind, 'stale');

  const refused = (override) => {
    const result = buildBindChatUsageCommand(formWith(override));
    assert.equal(result.ok, false, JSON.stringify(override));
    return result.message;
  };
  assert.match(refused({ connectionId: USAGE_TARGET_UNSELECTED }), /请先选择一条连接/);
  assert.match(refused({ connectionId: 'bad id' }), /请先选择一条连接/);
  assert.match(refused({ expectedConnectionVersion: 0 }), /重新选择连接/);
  assert.match(refused({ model: '   ' }), /模型名称/);
  assert.match(refused({ model: 'x'.repeat(129) }), /模型名称/);
  assert.match(refused({ persona: '' }), /人设/);
  assert.match(refused({ parameters: [draft('temperature', true, '9')] }), /需在 0 到 2/);
});

test('用途表单的未保存判定、所选连接状态与许可重置规则', () => {
  const baseline = usageFormFromSnapshot(
    {
      source: 'connection',
      connectionId: 'conn-a',
      endpoint: 'https://api.example.com/chat/completions',
      model: 'deepseek-chat',
      parameters: [{ name: 'temperature', kind: 'number', value: 0.3 }],
    },
    [CONNECTION],
    true,
    '伙伴的人设',
  );
  assert.equal(usageFormDirty(baseline, baseline), false);
  // 同一参数的不同写法（0.30 与 0.3）不构成未保存编辑。
  assert.equal(
    usageFormDirty({ ...baseline, parameters: baseline.parameters.map((item) => (item.name === 'temperature' ? { ...item, text: '0.30' } : item)) }, baseline),
    false,
  );
  assert.equal(usageFormDirty({ ...baseline, model: ' deepseek-chat ' }, baseline), false);
  assert.equal(usageFormDirty({ ...baseline, model: 'other-model' }, baseline), true);
  assert.equal(usageFormDirty({ ...baseline, connectionId: 'conn-b', expectedConnectionVersion: 5 }, baseline), true);
  assert.equal(usageFormDirty({ ...baseline, allowTransmission: false }, baseline), true);
  assert.equal(usageFormDirty({ ...baseline, persona: '新人设' }, baseline), true);
  const enabled = baseline.parameters.map((item) => (item.name === 'top_p' ? { ...item, enabled: true, text: '0.9' } : item));
  assert.equal(usageFormDirty({ ...baseline, parameters: enabled }, baseline), true);
  // 填错的草稿无法与基线比较，按已修改处理。
  const invalid = baseline.parameters.map((item) => (item.name === 'temperature' ? { ...item, text: 'x' } : item));
  assert.equal(usageFormDirty({ ...baseline, parameters: invalid }, baseline), true);

  assert.deepEqual(usageConnectionState(emptyUsageForm(), [CONNECTION]), { kind: 'none' });
  assert.equal(usageConnectionState(formWith({ connectionId: 'conn-z' }), [CONNECTION]).kind, 'missing');
  const stale = usageConnectionState(formWith(), [{ ...CONNECTION, version: 3 }]);
  assert.equal(stale.kind, 'stale');
  assert.equal(stale.current.version, 3);
  const current = usageConnectionState(formWith(), [CONNECTION, OTHER_CONNECTION]);
  assert.equal(current.kind, 'current');
  assert.equal(current.connection.id, 'conn-a');

  // 目标变化后旧许可不能沿用；用户主动确认过则不再反复取消。
  assert.equal(usageTransmissionResetNeeded({ ...baseline, model: 'other-model' }, baseline), true);
  assert.equal(usageTransmissionResetNeeded({ ...baseline, connectionId: 'conn-b' }, baseline), true);
  assert.equal(usageTransmissionResetNeeded({ ...baseline, model: 'other-model', transmissionTouched: true }, baseline), false);
  assert.equal(usageTransmissionResetNeeded({ ...baseline, model: 'other-model', allowTransmission: false }, baseline), false);
  assert.equal(
    usageTransmissionResetNeeded(
      { ...baseline, model: 'other-model', allowTransmission: true },
      { ...baseline, allowTransmission: false },
    ),
    false,
    '基线本就没有许可时无需重置',
  );
});

test('显式选中的连接被更新后表单保留捕获的版本；未显式选择或版本仍当前时不保留', () => {
  const usage = {
    source: 'connection',
    connectionId: 'conn-a',
    endpoint: 'https://api.example.com/chat/completions',
    model: 'deepseek-chat',
    parameters: [
      { name: 'max_tokens', kind: 'integer', value: '512' },
      { name: 'temperature', kind: 'number', value: 0.3 },
    ],
  };
  const baseline = usageFormFromSnapshot(usage, [CONNECTION], false, '伙伴的人设');
  assert.equal(baseline.connectionTouched, false, '从已保存用途取的基线不是用户的选择');
  assert.equal(emptyUsageForm('伙伴的人设').connectionTouched, false);

  const moved = [{ ...CONNECTION, version: 3 }];
  // 已绑定伙伴选了别的连接又选回来：内容与基线完全相同，不构成未保存编辑。
  const reselected = { ...baseline, connectionTouched: true };
  assert.equal(usageFormDirty(reselected, baseline), false);
  assert.equal(usageSelectionHeld(reselected, moved), true, '显式选中过且连接已被更新：保留 v2');
  assert.equal(usageSelectionHeld(baseline, moved), false, '没有显式选择：跟随目录到 v3');
  assert.equal(usageSelectionHeld(reselected, [CONNECTION]), false, '版本仍是当前：没有要保留的旧选择');
  assert.equal(usageSelectionHeld({ ...reselected, connectionId: 'conn-z' }, moved), false, '连接已不在目录：不属于保留');
});

test('探测回执按派发时记下的内容归属：连接版本、模型与参数逐项一致才算同一份用途', () => {
  const probed = {
    connectionId: 'conn-a',
    connectionVersion: 2,
    model: 'deepseek-chat',
    parameters: [
      { name: 'max_tokens', kind: 'integer', value: '512' },
      { name: 'temperature', kind: 'number', value: 0.3 },
    ],
  };
  const view = {
    connectionId: 'conn-a',
    connectionVersion: 2,
    model: 'deepseek-chat',
    status: 'passed',
    httpStatus: 200,
    elapsedMs: 410,
    message: '模型与参数已被接受，服务返回成功。',
  };
  assert.equal(probedUsageReceipt(probed, view, [CONNECTION]), view);
  assert.equal(probedUsageReceipt(probed, null, [CONNECTION]), null);
  assert.equal(probedUsageReceipt(probed, { ...view, model: 'other-model' }, [CONNECTION]), null, '别的模型的结论');
  assert.equal(probedUsageReceipt(probed, { ...view, model: null }, [CONNECTION]), null, '只测连接的结论不属于任何一份用途');
  assert.equal(probedUsageReceipt(probed, { ...view, connectionVersion: 3 }, [CONNECTION]), null, '别的版本的结论');
  assert.equal(probedUsageReceipt(probed, view, [{ ...CONNECTION, version: 3 }]), null, '连接已被更新：旧版本的结论不再展示');

  const withParameters = (parameters) => ({ ...probed, parameters });
  assert.equal(sameProbedUsage(probed, withParameters([...probed.parameters].reverse())), true, '参数按名称比较，不依赖顺序');
  assert.equal(sameProbedUsage(probed, withParameters([probed.parameters[0]])), false, '少一个参数');
  assert.equal(
    sameProbedUsage(probed, withParameters([
      { name: 'max_tokens', kind: 'integer', value: '512' },
      { name: 'temperature', kind: 'number', value: 0.9 },
    ])),
    false,
    '取值不同',
  );
  assert.equal(
    sameProbedUsage(probed, withParameters([
      { name: 'max_tokens', kind: 'integer', value: '512' },
      { name: 'temperature', kind: 'integer', value: '0.3' },
    ])),
    false,
    '种类不同',
  );
  assert.equal(sameProbedUsage(probed, { ...probed, connectionVersion: 3 }), false, '连接版本不同');
  assert.equal(sameProbedUsage(probed, { ...probed, model: 'deepseek-reasoner' }), false, '模型不同');
  assert.equal(sameProbedUsage({ ...probed, parameters: [] }, withParameters([])), true, '都没有启用参数');

  const form = usageFormFromSnapshot(
    {
      source: 'connection',
      connectionId: 'conn-a',
      endpoint: 'https://api.example.com/chat/completions',
      model: 'deepseek-chat',
      parameters: probed.parameters,
    },
    [CONNECTION],
    false,
    '伙伴的人设',
  );
  assert.equal(usageFormIsProbed(form, probed), true, '表单就是被探测的那份用途');
  assert.equal(usageFormIsProbed({ ...form, model: ' deepseek-chat ' }, probed), true, '模型去空白后比较');
  assert.equal(usageFormIsProbed({ ...form, model: 'deepseek-reasoner' }, probed), false, '改过模型');
  const withDraft = (name, patch) => ({
    ...form,
    parameters: form.parameters.map((item) => (item.name === name ? { ...item, ...patch } : item)),
  });
  assert.equal(usageFormIsProbed(withDraft('temperature', { text: '0.9' }), probed), false, '只改参数');
  assert.equal(usageFormIsProbed(withDraft('temperature', { enabled: false }), probed), false, '关掉参数');
  assert.equal(usageFormIsProbed(withDraft('temperature', { text: 'x' }), probed), false, '填错的草稿无法比较');
  assert.equal(usageFormIsProbed(withDraft('temperature', { text: '0.30' }), probed), true, '同一数值的不同写法仍是同一份用途');
  assert.equal(usageFormIsProbed({ ...form, expectedConnectionVersion: 3 }, probed), false, '显式重选后的表单不是被测的那份');
});

// ---- 用途复制粘贴 ----

const USAGE = {
  connectionId: 'conn-a',
  model: 'deepseek-chat',
  parameters: [
    { name: 'max_tokens', kind: 'integer', value: '512' },
    { name: 'temperature', kind: 'number', value: 0.3 },
  ],
};

test('用途复制文本只含连接引用、模型与参数，键顺序固定且可往返', () => {
  const text = encodeUsageTransfer(USAGE);
  assert.deepEqual(Object.keys(JSON.parse(text)), ['format', 'version', 'connectionId', 'model', 'parameters']);
  assert.equal(encodeUsageTransfer({ ...USAGE, parameters: [...USAGE.parameters] }), text, '同一用途始终得到同一份文本');
  const parsed = parseUsageTransfer(text);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.usage, USAGE);
  assert.ok(!text.includes('apiKey'), '复制文本不含 Key');
  assert.ok(!text.includes('persona') && !text.includes('allowTransmission'));
  // 键顺序不影响解析。
  assert.equal(
    parseUsageTransfer(JSON.stringify({ model: USAGE.model, parameters: [], format: USAGE_TRANSFER_FORMAT, version: 1, connectionId: 'conn-a' })).ok,
    true,
  );
});

test('用途粘贴严格解析：夹带 Key、人设、许可或未知字段整体拒绝', () => {
  const base = JSON.parse(encodeUsageTransfer(USAGE));
  const rejected = (text, pattern) => {
    const parsed = parseUsageTransfer(text);
    assert.equal(parsed.ok, false, text);
    assert.match(parsed.message, pattern);
  };
  rejected('not json', /可识别/);
  rejected('[]', /可识别/);
  rejected('', /可识别/);
  rejected('x'.repeat(USAGE_TRANSFER_MAX_CHARS + 1), /过长/);
  rejected(JSON.stringify({ ...base, apiKey: 'secret-must-not-load' }), /只能包含连接、模型与参数/);
  rejected(JSON.stringify({ ...base, allowTransmission: true }), /只能包含连接、模型与参数/);
  rejected(JSON.stringify({ ...base, persona: '别人的人设' }), /只能包含连接、模型与参数/);
  rejected(JSON.stringify({ ...base, endpoint: 'https://evil.example.com' }), /只能包含连接、模型与参数/);
  rejected(JSON.stringify({ ...base, extra: 1 }), /只能包含连接、模型与参数/);
  rejected(JSON.stringify({ ...base, model: undefined }), /只能包含连接、模型与参数/);
  rejected(JSON.stringify({ ...base, format: 'other' }), /格式或版本/);
  rejected(JSON.stringify({ ...base, version: 2 }), /格式或版本/);
  rejected(JSON.stringify({ ...base, connectionId: 'bad id' }), /连接标识/);
  rejected(JSON.stringify({ ...base, model: '' }), /模型名称/);
  rejected(JSON.stringify({ ...base, parameters: 'none' }), /参数/);
  rejected(JSON.stringify({ ...base, parameters: [{ name: 'stream', kind: 'boolean', value: true }] }), /不受支持的参数/);
  rejected(JSON.stringify({ ...base, parameters: [{ name: 'temperature', kind: 'number', value: 9 }] }), /需在/);
  // 完全合法且落在允许范围内的用途可以载入。
  assert.equal(parseUsageTransfer(JSON.stringify({ ...base, parameters: [{ name: 'seed', kind: 'integer', value: '9223372036854775807' }] })).ok, true);
});
