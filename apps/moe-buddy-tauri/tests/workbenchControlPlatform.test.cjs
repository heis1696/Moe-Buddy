const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

// 真实 src/platform/tauri.ts 的控制适配回归：只替换 Tauri 通道，验证固定
// IPC 名、父桥注入的 documentRevision、只含 { revision } 的通知过滤与窗口门。

const TAURI_PATH = path.join(__dirname, '../src/platform/tauri.ts');
const CORE_BUILD = path.join(__dirname, '../.test-build');

function loadPlatform(label = 'workbench') {
  const source = fs.readFileSync(TAURI_PATH, 'utf8');
  const script = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const invokes = [];
  const handlers = new Map();
  const eventApi = {
    listen(event, handler) {
      handlers.set(event, handler);
      return Promise.resolve(() => {});
    },
  };
  const coreApi = {
    isTauri: () => true,
    async invoke(command, args) {
      invokes.push({ command, args });
      return { synthetic: true };
    },
  };
  const windowApi = { getCurrentWindow: () => ({ label }) };
  const exported = { exports: {} };
  const context = {
    module: exported,
    exports: exported.exports,
    setTimeout,
    clearTimeout,
    Promise,
    ArrayBuffer,
    Uint8Array,
    console,
    require(name) {
      if (name === '@tauri-apps/api/core') return coreApi;
      if (name === '@tauri-apps/api/event') return eventApi;
      if (name === '@tauri-apps/api/window') return windowApi;
      if (name.startsWith('../core/')) {
        return require(path.join(CORE_BUILD, name.slice('../core/'.length) + '.js'));
      }
      throw new Error(`Unexpected platform dependency: ${name}`);
    },
  };
  vm.runInNewContext(script, context, { filename: TAURI_PATH });
  return {
    platform: exported.exports,
    invokes,
    handlers,
    emit(event, payload) {
      const handler = handlers.get(event);
      assert.ok(handler, `missing handler for ${event}`);
      handler({ payload });
    },
  };
}

test('assistant/MCP dispatch uses the fixed Tauri IPC names and the injected document revision', async () => {
  const app = loadPlatform();
  await app.platform.dispatchWorkbenchAssistantCommand(5, { type: 'state' });
  assert.deepEqual(JSON.parse(JSON.stringify(app.invokes.at(-1))), {
    command: 'prototype_workbench_assistant',
    args: { documentRevision: 5, command: { type: 'state' } },
  });
  await app.platform.dispatchWorkbenchMcpCommand(7, { type: 'connection' });
  assert.deepEqual(JSON.parse(JSON.stringify(app.invokes.at(-1))), {
    command: 'prototype_workbench_mcp',
    args: { documentRevision: 7, command: { type: 'connection' } },
  });

  await assert.rejects(
    () => app.platform.dispatchWorkbenchAssistantCommand(null, {
      type: 'revoke', context: { projectId: 'wp-1', openGeneration: 1, graphVersion: 1 }, expectedBindingRevision: 1,
    }),
    (error) => error.code === 'invalid_workbench_assistant',
  );
  assert.equal(app.invokes.length, 2, 'invalid envelopes never reach a Tauri command');
});

test('assistant/MCP notifications accept only the exact { revision } envelope', async () => {
  const app = loadPlatform();
  const assistant = [], mcp = [];
  await app.platform.listenWorkbenchAssistantEvents((payload) => assistant.push(payload));
  await app.platform.listenWorkbenchMcpEvents((payload) => mcp.push(payload));
  assert.ok(app.handlers.has('prototype://workbench-assistant'));
  assert.ok(app.handlers.has('prototype://workbench-mcp'));

  app.emit('prototype://workbench-assistant', { revision: 3 });
  app.emit('prototype://workbench-assistant', { revision: 4, token: 'secret' });
  app.emit('prototype://workbench-assistant', { revision: 0 });
  app.emit('prototype://workbench-mcp', { revision: 6 });
  app.emit('prototype://workbench-mcp', { revision: 7, state: null });
  assert.deepEqual(assistant, [{ revision: 3 }]);
  assert.deepEqual(mcp, [{ revision: 6 }]);
});

test('assistant/MCP dispatch is rejected outside the real workbench window', async () => {
  const app = loadPlatform('main');
  await assert.rejects(
    () => app.platform.dispatchWorkbenchMcpCommand(1, { type: 'state' }),
    (error) => error.code === 'workbench_command_not_allowed',
  );
  assert.equal(app.invokes.length, 0);
});
