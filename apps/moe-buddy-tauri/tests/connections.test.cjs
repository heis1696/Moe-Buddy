const test = require('node:test');
const assert = require('node:assert/strict');

const { IPC_CONTRACT } = require('../.test-build/contract.js');
const {
  CONNECTION_COMMANDS,
  bindChatUsageCommand,
  createConnectionCommand,
  deleteConnectionCommand,
  parameter,
  testConnectionCommand,
  updateConnectionCommand,
} = require('../.test-build/protocol.js');
const { parseSnapshot } = require('../.test-build/snapshot.js');
const {
  connectionCredentialText,
  connectionTestLabel,
  connectionTestSubject,
  displayConnectionTest,
  endpointKindText,
  parameterText,
} = require('../.test-build/projection.js');

const FIELD = { name: 'Synthetic', protocol: 'openai-compatible', endpoint: 'https://api.example.com', endpointKind: 'service_root' };

function connection(overrides = {}) {
  return {
    id: 'conn-a',
    name: 'Synthetic',
    protocol: 'openai-compatible',
    endpoint: 'https://api.example.com',
    endpointKind: 'service_root',
    version: 2,
    hasApiKey: false,
    usedBy: [{ kind: 'buddy_chat', buddyId: 'buddy-a', buddyLabel: '伙伴 A' }],
    ...overrides,
  };
}

function usage(overrides = {}) {
  return {
    source: 'connection',
    connectionId: 'conn-a',
    endpoint: 'https://api.example.com/chat/completions',
    model: 'synthetic-model',
    parameters: [
      { name: 'max_tokens', kind: 'integer', value: '512' },
      { name: 'temperature', kind: 'number', value: 0.7 },
    ],
    ...overrides,
  };
}

// 与各测试文件中的整份快照夹具同形的最小合法快照。
function snapshot(overrides = {}) {
  return {
    revision: 1,
    presentationRevision: 1,
    mode: 'online',
    revoked: false,
    chat: { draft: '', messages: [], status: 'ready', failure: null },
    closeConfirmation: false,
    closeIntent: null,
    managementDraft: { version: 0, dirty: false, kind: 'none' },
    managementExit: null,
    managementDiscardedVersion: null,
    chatDraft: { revision: 1, discard: null, sessions: [] },
    activePreset: 'conn-a',
    externalTransmissionAllowed: false,
    presets: [],
    memories: [],
    diagnostics: [],
    notice: null,
    modelSettings: null,
    persistenceEnabled: true,
    connectionsRevision: 3,
    connections: [connection()],
    chatUsage: usage(),
    connectionTest: null,
    activeBuddyId: 'buddy-a',
    buddiesRevision: 4,
    buddies: [{ id: 'buddy-a', label: '伙伴 A', profileRevision: 1, personaRevision: 1, modelRevision: 1 }],
    activeBuddyPersona: '有界人设',
    buddyCommit: null,
    activeSessionId: 'session-a',
    sessionsRevision: 1,
    sessions: [{ id: 'session-a', label: '会话 A', archived: false, status: 'ready' }],
    sessionIsolationAllowed: false,
    ...overrides,
  };
}

test('连接命令纳入共享夹具，构造器输出的字段集合与夹具逐项一致', () => {
  assert.deepEqual([...CONNECTION_COMMANDS], IPC_CONTRACT.connectionCommands);
  for (const command of IPC_CONTRACT.connectionCommands) {
    assert.ok(IPC_CONTRACT.dispatchCommands.includes(command), command);
  }
  // 夹具的字段清单不含判别用的 kind，与伙伴命令夹具的记法一致。
  const keysOf = (command) => Object.keys(command).filter((key) => key !== 'kind').sort();
  const created = createConnectionCommand(FIELD, 3);
  assert.deepEqual(keysOf(created), [...IPC_CONTRACT.connectionCreateFields].sort());
  assert.deepEqual(created, {
    kind: 'create_connection',
    ...FIELD,
    expectedConnectionsRevision: 3,
    apiKey: null,
  });
  const updated = updateConnectionCommand(
    { id: 'conn-a', expectedVersion: 2, expectedConnectionsRevision: 3 },
    FIELD,
    '',
  );
  assert.deepEqual(keysOf(updated), [...IPC_CONTRACT.connectionUpdateFields].sort());
  assert.equal(updated.apiKey, '');
  const deleted = deleteConnectionCommand({ id: 'conn-a', expectedVersion: 2, expectedConnectionsRevision: 3 });
  assert.deepEqual(keysOf(deleted), [...IPC_CONTRACT.connectionDeleteFields].sort());
  const bound = bindChatUsageCommand({
    connectionId: 'conn-a',
    expectedConnectionVersion: 2,
    model: 'synthetic-model',
    parameters: [parameter('temperature', 'number', 0.7)],
    persona: '有界人设',
    allowTransmission: false,
  });
  assert.deepEqual(keysOf(bound), [...IPC_CONTRACT.chatUsageBindFields].sort());
  // 连接命令携带的是 Key 本身的替换意图，不含任何路径、归属或权限字段。
  for (const forbidden of ['path', 'root', 'owner', 'permissions', 'inheritFrom']) {
    assert.equal(forbidden in created, false);
    assert.equal(forbidden in bound, false);
  }
});

test('绑定命令携带用户选中时的连接版本，字段集合由夹具冻结', () => {
  assert.deepEqual(IPC_CONTRACT.chatUsageBindFields, [
    'connectionId',
    'expectedConnectionVersion',
    'model',
    'parameters',
    'persona',
    'allowTransmission',
  ]);
  // 版本取自发起时快照里的 connections[].version：未被引用的连接改址不推进伙伴修订，
  // 宿主只凭这个字段识别旧表单并以 connection_stale 拒绝。
  const connection = snapshot().connections[0];
  const bound = bindChatUsageCommand({
    connectionId: connection.id,
    expectedConnectionVersion: connection.version,
    model: 'synthetic-model',
    parameters: [parameter('temperature', 'number', 0.7)],
    persona: '有界人设',
    allowTransmission: false,
  });
  assert.equal(bound.expectedConnectionVersion, 2);
  assert.equal(bound.connectionId, 'conn-a');
  const keysOf = (command) => Object.keys(command).filter((key) => key !== 'kind').sort();
  assert.deepEqual(keysOf(bound), [...IPC_CONTRACT.chatUsageBindFields].sort());
  // 目录仍列 connection_stale：旧版本的绑定是未执行的拒绝，不是伙伴上下文过期。
  assert.ok(IPC_CONTRACT.connectionErrorCodes.includes('connection_stale'));
});

test('用途参数的整数以十进制字符串过线，其他种类保持原类型', () => {
  assert.deepEqual(parameter('max_tokens', 'integer', 512), { name: 'max_tokens', kind: 'integer', value: '512' });
  assert.deepEqual(parameter('seed', 'integer', '9007199254740993'), { name: 'seed', kind: 'integer', value: '9007199254740993' });
  assert.deepEqual(parameter('temperature', 'number', 0.3), { name: 'temperature', kind: 'number', value: 0.3 });
  assert.deepEqual(parameter('reasoning_effort', 'text', 'high'), { name: 'reasoning_effort', kind: 'text', value: 'high' });
});

test('快照严格解析连接目录与聊天用途，并在撤权后要求两者清空', () => {
  const parsed = parseSnapshot(snapshot());
  assert.ok(parsed);
  assert.equal(parsed.connectionsRevision, 3);
  assert.equal(parsed.connections.length, 1);
  assert.deepEqual(parsed.connections[0].usedBy, [{ kind: 'buddy_chat', buddyId: 'buddy-a', buddyLabel: '伙伴 A' }]);
  assert.equal(parsed.chatUsage.connectionId, 'conn-a');
  assert.equal(parsed.chatUsage.endpoint, 'https://api.example.com/chat/completions');
  assert.deepEqual(parsed.chatUsage.parameters, [
    { name: 'max_tokens', kind: 'integer', value: '512' },
    { name: 'temperature', kind: 'number', value: 0.7 },
  ]);
  // 历史内联端点：没有连接，地址是宿主保存的完整请求路径。
  const inline = parseSnapshot(snapshot({ chatUsage: usage({ source: 'inline', connectionId: null, parameters: [] }) }));
  assert.equal(inline.chatUsage.source, 'inline');
  assert.equal(inline.chatUsage.connectionId, null);
  // 未配置模型的伙伴没有用途配置。
  assert.equal(parseSnapshot(snapshot({ chatUsage: null })).chatUsage, null);

  const revoked = {
    revoked: true,
    activeSessionId: null,
    sessions: [],
    activeBuddyId: null,
    buddies: [],
    activeBuddyPersona: null,
    buddyCommit: null,
    connections: [],
    chatUsage: null,
    connectionTest: null,
  };
  const cleared = parseSnapshot(snapshot(revoked));
  assert.equal(cleared.connections.length, 0);
  assert.equal(cleared.chatUsage, null);
  assert.equal(parseSnapshot(snapshot({ ...revoked, connections: [connection()] })), null, '撤权快照不得残留连接目录');
  assert.equal(parseSnapshot(snapshot({ ...revoked, chatUsage: usage() })), null, '撤权快照不得残留用途配置');

  for (const bad of [
    { connectionsRevision: 0 },
    { connectionsRevision: 1.5 },
    { connections: null },
    { connections: [connection({ extra: true })] },
    { connections: [connection({ id: 'bad id' })] },
    { connections: [connection({ endpointKind: 'root' })] },
    { connections: [connection({ version: 0 })] },
    { connections: [connection({ hasApiKey: 'yes' })] },
    { connections: [connection({ usedBy: [{ kind: 'buddy_chat', buddyId: 'buddy-a' }] })] },
    { connections: [connection({ usedBy: [{ kind: 'project', buddyId: 'buddy-a', buddyLabel: 'x' }] })] },
    { connections: [connection(), connection()] },
    { chatUsage: undefined },
    { chatUsage: usage({ extra: 1 }) },
    { chatUsage: usage({ source: 'connection', connectionId: null }) },
    { chatUsage: usage({ source: 'inline' }) },
    { chatUsage: usage({ endpoint: 5 }) },
    { chatUsage: usage({ connectionId: 'conn-missing' }) },
    { connections: [connection({ usedBy: [] })], chatUsage: usage({ connectionId: 'conn-missing' }) },
    { connections: [connection({ usedBy: [{ kind: 'buddy_chat', buddyId: 'buddy-missing', buddyLabel: '未知伙伴' }] })] },
    { connections: [connection({ id: 'conn-b', usedBy: [{ kind: 'buddy_chat', buddyId: 'buddy-a', buddyLabel: '伙伴 A' }] })] },
  ]) {
    assert.equal(parseSnapshot(snapshot(bad)), null, JSON.stringify(bad));
  }
});

test('参数线格式：种类与取值类型必须匹配、名称有序不重复、整数不丢精度', () => {
  const withParameters = (parameters) => parseSnapshot(snapshot({ chatUsage: usage({ parameters }) }));
  assert.ok(withParameters([{ name: 'seed', kind: 'integer', value: '9223372036854775807' }]));
  assert.ok(withParameters([{ name: 'seed', kind: 'integer', value: '-9223372036854775808' }]));
  assert.ok(withParameters([{ name: 'reasoning_effort', kind: 'text', value: 'high' }]));
  for (const parameters of [
    [{ name: 'seed', kind: 'integer', value: 512 }],
    [{ name: 'seed', kind: 'integer', value: '9223372036854775808' }],
    [{ name: 'seed', kind: 'integer', value: '01' }],
    [{ name: 'seed', kind: 'integer', value: '1.0' }],
    [{ name: 'temperature', kind: 'number', value: '0.7' }],
    [{ name: 'temperature', kind: 'number', value: null }],
    [{ name: 'reasoning_effort', kind: 'text', value: 3 }],
    [{ name: 'top_p', kind: 'boolean', value: 'true' }],
    [{ name: 'a', kind: 'number', value: 1 }, { name: 'a', kind: 'number', value: 2 }],
    [{ name: 'b', kind: 'number', value: 1 }, { name: 'a', kind: 'number', value: 2 }],
    [{ name: '', kind: 'number', value: 1 }],
    [{ name: 'x', kind: 'json', value: 1 }],
    Array.from({ length: 17 }, (_, index) => ({ name: `p${index.toString().padStart(2, '0')}`, kind: 'number', value: index })),
  ]) {
    assert.equal(withParameters(parameters), null, JSON.stringify(parameters));
  }
});

// ---- C2：连接测试命令、快照里的测试结论与展示投影 ----

const keysOfCommand = (command) => Object.keys(command).filter((key) => key !== 'kind').sort();

test('test_connection 只携带连接目标与可选模型参数，不含人设、历史、Key 或许可', () => {
  assert.ok(CONNECTION_COMMANDS.includes('test_connection'));
  assert.ok(IPC_CONTRACT.dispatchCommands.includes('test_connection'));
  const target = { id: 'conn-a', expectedVersion: 2, expectedConnectionsRevision: 3 };
  const connectionOnly = testConnectionCommand(target, { model: null, parameters: [] });
  assert.deepEqual(keysOfCommand(connectionOnly), [...IPC_CONTRACT.connectionTestFields].sort());
  assert.deepEqual(connectionOnly, {
    kind: 'test_connection',
    id: 'conn-a',
    expectedVersion: 2,
    expectedConnectionsRevision: 3,
    model: null,
    parameters: [],
  });
  const parameters = [parameter('max_tokens', 'integer', '512')];
  const withModel = testConnectionCommand(target, { model: 'synthetic-model', parameters });
  assert.equal(withModel.model, 'synthetic-model');
  assert.deepEqual(withModel.parameters, parameters);
  // 参数是副本：事后改动草稿不会改写已构造的命令。
  parameters.push(parameter('temperature', 'number', 0.3));
  assert.equal(withModel.parameters.length, 1);
  for (const forbidden of ['persona', 'allowTransmission', 'apiKey', 'messages', 'conversation', 'memory']) {
    assert.equal(forbidden in withModel, false, forbidden);
  }
  assert.deepEqual(keysOfCommand(withModel), [...IPC_CONTRACT.connectionTestFields].sort());
});

function testView(overrides = {}) {
  return {
    connectionId: 'conn-a',
    connectionVersion: 2,
    model: null,
    status: 'rejected',
    httpStatus: 400,
    elapsedMs: 320,
    message: '端点已响应，但未接受这次不带模型的探测；凭据与模型仍待验证，绑定模型后再测试。',
    ...overrides,
  };
}

const revokedOverrides = {
  revoked: true,
  activeSessionId: null,
  sessions: [],
  activeBuddyId: null,
  buddies: [],
  activeBuddyPersona: null,
  buddyCommit: null,
  connections: [],
  chatUsage: null,
};

test('快照严格解析连接测试结论：状态与状态码互相印证，并指向目录中同一版本的连接', () => {
  assert.deepEqual(parseSnapshot(snapshot({ connectionTest: testView() })).connectionTest, testView());
  // 在途与未得到响应没有状态码；带模型的结论记录被测模型。
  assert.equal(
    parseSnapshot(snapshot({ connectionTest: testView({ status: 'pending', httpStatus: null, elapsedMs: 0 }) })).connectionTest.status,
    'pending',
  );
  assert.equal(
    parseSnapshot(snapshot({ connectionTest: testView({ status: 'unreachable', httpStatus: null }) })).connectionTest.httpStatus,
    null,
  );
  const withModel = parseSnapshot(snapshot({
    connectionTest: testView({ model: 'synthetic-model', status: 'passed', httpStatus: 200 }),
  }));
  assert.equal(withModel.connectionTest.model, 'synthetic-model');
  for (const status of ['unauthorized', 'rejected', 'server_error']) {
    assert.ok(parseSnapshot(snapshot({ connectionTest: testView({ status, httpStatus: 500 }) })));
  }

  for (const bad of [
    undefined,
    {},
    testView({ extra: 1 }),
    testView({ status: 'ok' }),
    testView({ status: 'pending' }),
    testView({ status: 'unreachable' }),
    testView({ httpStatus: null }),
    testView({ httpStatus: 99 }),
    testView({ httpStatus: 600 }),
    testView({ httpStatus: '400' }),
    testView({ elapsedMs: -1 }),
    testView({ elapsedMs: 1.5 }),
    testView({ message: 3 }),
    testView({ connectionId: 'bad id' }),
    testView({ connectionId: 'conn-missing' }),
    testView({ connectionVersion: 0 }),
    testView({ connectionVersion: 3 }),
    testView({ model: '' }),
    testView({ model: 5 }),
  ]) {
    assert.equal(parseSnapshot(snapshot({ connectionTest: bad })), null, JSON.stringify(bad));
  }
  // 撤权快照不得残留测试结论；展示投影在撤权与空快照下也不返回旧结论。
  assert.equal(parseSnapshot(snapshot({ ...revokedOverrides, connectionTest: null })).connectionTest, null);
  assert.equal(parseSnapshot(snapshot({ ...revokedOverrides, connectionTest: testView() })), null);
  assert.equal(displayConnectionTest(null), null);
  assert.equal(displayConnectionTest(parseSnapshot(snapshot({ ...revokedOverrides, connectionTest: null }))), null);
  assert.equal(
    displayConnectionTest(parseSnapshot(snapshot({ connectionTest: testView() }))).elapsedMs,
    320,
  );
});

test('连接与测试结论的展示文案只描述状态，不回显 Key', () => {
  assert.equal(connectionCredentialText(true), '本次进程已有 API Key（不会回显或落盘）');
  assert.equal(connectionCredentialText(false), '本次进程没有 API Key');
  assert.equal(endpointKindText('service_root'), '服务根地址');
  assert.equal(endpointKindText('complete'), '完整请求路径');
  assert.deepEqual(
    ['pending', 'passed', 'unauthorized', 'rejected', 'server_error', 'unreachable'].map(connectionTestLabel),
    ['测试中', '通过', '凭据被拒', '被拒绝', '服务出错', '未得到响应'],
  );
  assert.equal(connectionTestSubject(testView()), '连接');
  assert.equal(connectionTestSubject(testView({ model: 'deepseek-chat' })), '连接与模型 deepseek-chat');
  assert.equal(parameterText([]), '');
  assert.equal(
    parameterText([
      { name: 'max_tokens', kind: 'integer', value: '9007199254740993' },
      { name: 'temperature', kind: 'number', value: 0.3 },
    ]),
    'max_tokens=9007199254740993，temperature=0.3',
  );
});
