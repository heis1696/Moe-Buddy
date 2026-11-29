// Real WebView2 W2c acceptance: built-in assistant and the local MCP server.
// All keys, projects, media and prompts are synthetic; a literal loopback model
// answers through a temporary 127.0.0.1 HTTP server and the MCP client performs
// real HTTP/1.1 JSON-RPC against the loopback listener the workbench exposed.
// UI actions use DOM input through CDP; every success assertion reads an
// authoritative host receipt (assistant/mcp/tools/project state via IPC) and
// never treats a click or a static DOM node as proof. A step the UI cannot reach
// is recorded as a failed check with exact evidence; later independent steps are
// recovered only through the documented host IPC and reported as such, so a run
// with any failed check is never reported as a pass.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient, freePort, waitForExit } from './native-smoke.mjs';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(app, '../..');
const binary = path.resolve(process.env.MOE_SMOKE_BINARY ?? path.join(root, 'target/debug/moe-buddy-tauri.exe'));
const output = path.join(root, 'target/workbench-assistant-mcp-smoke', new Date().toISOString().replace(/[:.]/g, '-'));
await fs.mkdir(output, { recursive: true });
const hashBinary = async () => createHash('sha256').update(await fs.readFile(binary)).digest('hex');
const binarySha256 = await hashBinary();
const expectedSha256 = process.env.MOE_SMOKE_EXPECTED_SHA256 ?? null;
const report = {
  status: 'failed',
  output: path.relative(root, output),
  binary: { path: path.relative(root, binary), sha256: binarySha256, expected: expectedSha256 },
  checks: [],
  screenshots: [],
  modelRequests: [],
  mcpRpc: [],
  limitations: [],
  observations: [],
  cleanup: {},
};
let main, wb, child, expectedDialog;
const dialogLog = [];
const heldModelResponses = new Map();
const doc = "document.querySelector('.wbs-frame').contentDocument";
const frame = "document.querySelector('.wbs-frame')";
const assistantPanel = `${doc}.querySelector('.wb-assistant-panel')`;
const mcpPanel = `${doc}.querySelector('.wb-mcp-panel')`;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const invoke = async (command, payload) => wb.invoke(command, payload);

// ---- authoritative host receipts (state reads never require a document fence) ----
const assistantState = async () => {
  const result = await invoke('prototype_workbench_assistant', { documentRevision: null, command: { type: 'state' } });
  assert.equal(result.ok, true, `assistant state failed: ${JSON.stringify(result)}`);
  assert.equal(result.reply.receipt, null);
  return result.reply.state;
};
const mcpState = async () => {
  const result = await invoke('prototype_workbench_mcp', { documentRevision: null, command: { type: 'state' } });
  assert.equal(result.ok, true, `mcp state failed: ${JSON.stringify(result)}`);
  assert.equal(result.reply.receipt, null);
  assert.equal(result.reply.connection, null);
  return result.reply.state;
};
const toolsState = async () => {
  const result = await invoke('prototype_workbench_tools', { documentRevision: null, command: { type: 'state' } });
  assert.equal(result.ok, true, `tools state failed: ${JSON.stringify(result)}`);
  assert.equal(result.reply.receipt, null);
  return result.reply.state;
};
const projectState = async () => (await invoke('prototype_workbench_project', { command: { type: 'state' } })).state;

async function waitFor(predicate, label, timeout = 20000) {
  const until = Date.now() + timeout;
  let last = null;
  while (Date.now() < until) {
    try { last = await predicate(); if (last) return last; } catch (error) { last = error.message; }
    await delay(100);
  }
  throw new Error(`Timed out: ${label}; last=${String(last)}`);
}
const domWait = (expression, label, timeout) => waitFor(() => wb.evaluate(`Boolean(${expression})`).catch(() => false), label, timeout);

// ---- DOM helpers: every click/typing goes through real CDP input events ----
const buttons = (container, label) => `Array.from((${container}).querySelectorAll('button')).find(e=>(e.getAttribute('aria-label')||e.title||e.textContent).trim()===${JSON.stringify(label)})`;
// The MCP on/off switch carries a title that differs from its visible label, so it
// is addressed by its visible text instead of the aria-label/title convention.
const toggle = (container, label) => `Array.from((${container}).querySelectorAll('button')).find(e=>e.textContent.trim()===${JSON.stringify(label)})`;
// The switch is briefly disabled while the panel finishes a refresh/mutation.
async function toggleReady(label, timeout = 20000) {
  return waitFor(async () => wb.evaluate(`(()=>{const e=${toggle(mcpPanel, label)};return !!e && !e.disabled;})()`), `enabled MCP switch ${label}`, timeout).then(() => true, () => false);
}
const field = (container, label) => `Array.from((${container}).querySelectorAll('label')).find(e=>e.querySelector('span')?.textContent===${JSON.stringify(label)})?.querySelector('input,textarea,select')`;
async function click(expression) {
  await domWait(`${expression} && !(${expression}).disabled`, `enabled control: ${expression}`);
  const point = await wb.evaluate(`(()=>{const e=${expression};e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();const f=${frame}.getBoundingClientRect();return{x:f.left+r.left+r.width/2,y:f.top+r.top+r.height/2};})()`);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await wb.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
  }
}
const clickIn = (container, label) => click(buttons(container, label));
async function key(value, code, number, modifiers = 0) {
  for (const type of ['keyDown', 'keyUp']) await wb.send('Input.dispatchKeyEvent', { type, key: value, code, windowsVirtualKeyCode: number, modifiers });
}
async function input(expression, text) {
  await wb.typeInto(expression, text);
  await domWait(`(${expression}).value === ${JSON.stringify(text)}`, 'stable typed DOM input value');
}
async function confirm(pattern, action) {
  let timer;
  const observed = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('Confirmation dialog missing')), 15000); expectedDialog = { pattern, resolve, reject }; });
  // A failing action must not leave an unhandled rejection behind.
  observed.catch(() => undefined);
  try { await action(); await observed; } finally { clearTimeout(timer); expectedDialog = null; }
}
const nodes = () => wb.evaluate(`${doc}.querySelectorAll('[data-node-id]').length`);
async function screenshot(name) {
  const shot = await wb.send('Page.captureScreenshot', { format: 'png' });
  await fs.writeFile(path.join(output, name), Buffer.from(shot.result.data, 'base64'));
  report.screenshots.push(name);
}
async function check(id, fn) {
  try {
    const evidence = await fn();
    report.checks.push({ id, status: 'passed', evidence: evidence ?? null });
    console.log(`PASS ${id}`);
  } catch (error) {
    // A failed step is recorded as failed and the remaining independent steps still
    // run; the overall status can never be "passed" with a failed check.
    report.checks.push({ id, status: 'failed', error: error.stack });
    console.error(`FAIL ${id}: ${error.message}`);
  }
}

// Runs wait helpers -----------------------------------------------------------
const ACTIVE = new Set(['queued', 'running', 'waiting_tools']);
async function waitRun(status, label) {
  return waitFor(async () => {
    const state = await assistantState();
    const run = state.runs.at(-1);
    return !!run && run.status === status ? { state, run } : null;
  }, label, 40000);
}
async function submitPrompt(prompt) {
  await input(field(assistantPanel, '指令'), prompt);
  await clickIn(assistantPanel, '发送指令');
}
async function acknowledgeNewestRun(pattern) {
  const before = await assistantState();
  const target = before.runs.at(-1);
  await confirm(pattern, () => click(buttons(`${doc}.querySelectorAll('.wb-assistant-run')[0]`, '清除关注')));
  // Acknowledge may fail closed: capture the fixed notice during the bounded wait.
  const deadline = Date.now() + 6000;
  let notice = '';
  while (Date.now() < deadline) {
    const current = await assistantState();
    if (current.runs.at(-1)?.acknowledged) return { target, acknowledged: true, notice };
    notice = await wb.evaluate(`${doc}.querySelector('.wb-notice-text')?.textContent ?? ''`) || notice;
    await delay(100);
  }
  return { target, acknowledged: false, notice };
}
/** Host-level command issued by the harness, only used to keep independent steps
 * runnable after a UI blocker; such recovery is always reported, never a pass. */
async function hostCommand(command) {
  const state = await assistantState();
  const result = await invoke('prototype_workbench_assistant', { documentRevision: state.documentRevision, command });
  assert.equal(result.ok, true, `host command ${command.type} failed: ${JSON.stringify(result)}`);
  return result.reply.state;
}

// ---- literal loopback model -------------------------------------------------
let modelCalls = 0;
const modelServer = http.createServer(async (request, response) => {
  try {
    let body = '';
    for await (const chunk of request) { body += chunk; assert.ok(body.length < 262144, 'model request body bounded'); }
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/v1/chat/completions');
    assert.equal(request.headers.authorization, 'Bearer synthetic-key');
    assert.ok(!body.includes('NEVER-SEND-PRIVATE'), 'assistant request must not carry chat persona');
    assert.ok(!body.includes('synthetic-key'), 'key must not enter the model body');
    const input = JSON.parse(body);
    assert.deepEqual(Object.keys(input).sort(), ['max_tokens', 'messages', 'model', 'parallel_tool_calls', 'stream', 'tool_choice', 'tools']);
    assert.equal(input.model, 'synthetic-model');
    assert.equal(input.tool_choice, 'auto');
    assert.equal(input.parallel_tool_calls, false);
    assert.equal(input.stream, false);
    assert.equal(input.max_tokens, 2048);
    assert.deepEqual(input.tools.map(tool => tool.function.name).sort(), ['edit_graph', 'list_node_types', 'read_graph', 'validate_patch']);
    const system = input.messages.find(message => message.role === 'system');
    assert.ok(system && typeof system.content === 'string', 'system prompt carries the trusted graph');
    assert.ok(!system.content.includes('synthetic-key'), 'system prompt must not carry the key');
    const user = input.messages.find(message => message.role === 'user');
    assert.ok(user, 'user prompt present');
    const toolResults = input.messages.filter(message => message.role === 'tool');
    modelCalls += 1;
    report.modelRequests.push({ call: modelCalls, prompt: user.content, toolResults: toolResults.length });
    const json = (value, status = 200) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
    const text = value => json({ choices: [{ message: { role: 'assistant', content: value }, finish_reason: 'stop' }] });
    if (user.content === 'synthetic-unknown') { json({ error: 'synthetic upstream failure' }, 503); return; }
    if (user.content === 'synthetic-cancel') {
      heldModelResponses.set('synthetic-cancel', () => text('late reply after local cancel'));
      return;
    }
    if (user.content === 'synthetic-tools' && toolResults.length === 0) {
      const context = /current trusted project context is (\{[^}]*\})/.exec(system.content)?.[1];
      assert.ok(context, 'system prompt must expose the trusted project context to the model');
      const call = {
        id: `call_synthetic_${modelCalls}`,
        type: 'function',
        function: {
          name: 'edit_graph',
          arguments: JSON.stringify({
            context: JSON.parse(context),
            batchId: `assistant-batch-${modelCalls}`,
            patch: { addNodes: [{ id: 'assistant-text-1', type: 'text', title: '助手合成文本', position: { x: 64, y: 64 }, width: 240, height: 120, metadata: { content: 'synthetic assistant node' } }] },
          }),
        },
      };
      json({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }] });
      return;
    }
    if (user.content === 'synthetic-tools') { text('synthetic preview ready'); return; }
    text('synthetic assistant reply');
  } catch (error) {
    report.modelServerError = error.stack;
    response.writeHead(500);
    response.end();
  }
});
await new Promise(resolve => modelServer.listen(0, '127.0.0.1', resolve));
const modelPort = modelServer.address().port;
const modelEndpoint = `http://127.0.0.1:${modelPort}/v1`;

// ---- MCP HTTP client (real HTTP/1.1, one request per connection) ------------
function mcpHttp(options) {
  const { port, token, session, protocolVersion, json, method = 'POST', extraHeaders = {}, omitLength = false, omitProtocol = false } = options;
  return new Promise((resolve, reject) => {
    const payload = json === undefined ? '' : Buffer.from(JSON.stringify(json));
    const headers = { host: `127.0.0.1:${port}`, ...extraHeaders };
    if (method === 'POST') {
      headers['content-type'] = 'application/json';
      headers.accept = 'application/json';
      if (!omitLength) headers['content-length'] = String(payload.length);
    }
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    if (session !== undefined) headers['mcp-session-id'] = session;
    if (!omitProtocol) headers['mcp-protocol-version'] = protocolVersion ?? '2025-03-26';
    const request = http.request({ host: '127.0.0.1', port, path: '/mcp', method, headers, agent: false }, response => {
      let textBody = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { textBody += chunk; });
      response.on('end', () => {
        let parsed = null;
        if (textBody) { try { parsed = JSON.parse(textBody); } catch { parsed = null; } }
        resolve({ status: response.statusCode, headers: response.headers, text: textBody, json: parsed });
      });
    });
    request.on('error', reject);
    request.setTimeout(25000, () => request.destroy(new Error('MCP request timed out')));
    if (payload.length) request.write(payload);
    request.end();
  });
}
const rpcCall = async options => {
  const response = await mcpHttp(options);
  report.mcpRpc.push({ method: options.json?.method ?? '(notification)', http: options.method ?? 'POST', status: response.status });
  return response;
};
const toolText = response => {
  assert.ok(Array.isArray(response.json?.result?.content), 'tools/call returns content array');
  return JSON.parse(response.json.result.content[0].text);
};

try {
  // ---- boot the real window with temporary data/profile dirs ----
  const port = await freePort();
  child = spawn(binary, ['--data-dir', path.join(output, 'data')], {
    cwd: root,
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      WEBVIEW2_USER_DATA_FOLDER: path.join(output, 'profile'),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`,
    },
  });
  report.pid = child.pid;
  main = await CdpClient.connect(port, '离线验证');
  await main.clickElement('[data-testid="open-palette"]');
  await main.clickElement('.palette-item[data-command-id="page:ability"]');
  for (const [label, value] of [['端点', modelEndpoint], ['模型', 'synthetic-model'], ['人设', 'synthetic persona NEVER-SEND-PRIVATE'], ['API Key', 'synthetic-key']]) {
    await main.typeInto(`Array.from(document.querySelectorAll('[data-page-view="ability"] label')).find(e=>e.querySelector('.field-label')?.textContent.trim()===${JSON.stringify(label)})?.querySelector('input,textarea')`, value);
  }
  await main.clickElement(`Array.from(document.querySelectorAll('[data-page-view="ability"] button')).find(e=>e.textContent.trim()==='应用配置')`);
  await waitFor(async () => (await main.invoke('prototype_snapshot')).snapshot.modelSettings?.hasApiKey, 'configured synthetic key');
  // Chat transmission stays off: the workbench assistant permission is separate.
  assert.equal((await main.invoke('prototype_snapshot')).snapshot.externalTransmissionAllowed, false);
  await main.clickElement('.rail [data-scope="studio"]');
  await main.clickElement('[data-action="open-workbench"]');
  wb = await CdpClient.connect(port, 'Animation Studio');
  await wb.send('Page.enable', {});
  wb.socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.method !== 'Page.javascriptDialogOpening') return;
    const expected = expectedDialog;
    const accept = !!expected && expected.pattern.test(message.params.message);
    dialogLog.push({ text: message.params.message, accepted: accept });
    void wb.send('Page.handleJavaScriptDialog', { accept }).then(() => accept ? expected.resolve() : expected?.reject(new Error(`Unexpected dialog: ${message.params.message}`)));
  });
  await domWait(`${doc}?.querySelector('.wb-app')`, 'workbench shell');
  await domWait(`${doc}?.querySelector('.wb-assistant-tab')`, 'assistant tab');

  // ---- 1. selected preset and the separate send permission ----
  await check('assistant-selected-preset-and-separate-permission', async () => {
    await click(`${doc}.querySelector('.wb-assistant-tab')`);
    await domWait(`${assistantPanel}`, 'assistant panel');
    await domWait(`${assistantPanel}.textContent.includes('模型可配置')`, 'assistant control connected');
    // An empty canvas still needs an explicit trusted read before anything can be authorized.
    // The consent block is rendered only while the child bridge still lacks a context.
    if (await wb.evaluate(`Boolean(${assistantPanel}.querySelector('.wb-assistant-consent'))`)) {
      await clickIn(assistantPanel, '读取画布建立上下文');
    }
    const state = await waitFor(async () => { const next = await assistantState(); return next.context ? next : null; }, 'assistant trusted context');
    assert.ok(state.presets.length >= 1, 'preset catalog from the real app is projected');
    const supported = state.presets.filter(preset => preset.supported && preset.credentialAvailable);
    assert.equal(supported.length, 1, 'exactly the configured openai-compatible preset is sendable');
    assert.equal(supported[0].endpoint, modelEndpoint, 'preset endpoint is the literal loopback API root');
    assert.equal(supported[0].defaultModel, 'synthetic-model');
    const select = `${field(assistantPanel, '用途预设')}`;
    const selected = await wb.evaluate(`(()=>{const e=${select};return { value: e.value, label: e.options[e.selectedIndex]?.textContent ?? '' };})()`);
    assert.equal(selected.value, supported[0].id, 'UI selects the projected preset by id');
    assert.equal(selected.label, supported[0].label);
    // The hidden workbench window loads at application start, so the panel may still
    // hold the default model of the pre-configuration catalog when the configured
    // preset reuses the same preset id. The user edits the model field explicitly.
    const initialModel = await wb.evaluate(`(${field(assistantPanel, '模型')}).value`);
    assert.equal(typeof initialModel, 'string');
    assert.equal(await wb.evaluate(`(${buttons(assistantPanel, '发送指令')}).disabled`), true, 'no send before an explicit permission');
    assert.equal((await assistantState()).binding, null);
    assert.equal(report.modelRequests.length, 0, 'permission alone performs zero model requests');
    await input(field(assistantPanel, '模型'), supported[0].defaultModel);
    // Explicit authorization through the panel.
    await clickIn(assistantPanel, '单独允许发送');
    const bound = await waitFor(async () => { const next = await assistantState(); return next.binding ? next : null; }, 'authorize receipt');
    const binding = bound.binding;
    assert.equal(binding.presetId, supported[0].id);
    assert.equal(binding.model, 'synthetic-model');
    assert.equal(binding.transmissionAllowed, true);
    assert.equal(binding.endpoint, `${modelEndpoint}/chat/completions`);
    assert.equal(binding.catalogRevision, bound.catalogRevision);
    assert.deepEqual(binding.context, bound.context);
    assert.ok(bound.bindingRevision > 1, 'binding CAS advanced');
    assert.equal(report.modelRequests.length, 0, 'authorize is not a request');
    await domWait(`${assistantPanel}.querySelector('.wb-generation-consent.on')`, 'visible send permission');
    await screenshot('assistant-authorized.png');
    if (initialModel !== supported[0].defaultModel) {
      report.observations.push(`Assistant model field initially kept '${initialModel}' from the catalog loaded before the app configuration while the configured preset reused the same preset id; the smoke edited the model field explicitly before authorizing.`);
    }
    return { presetId: binding.presetId, endpoint: binding.endpoint, initialModel };
  });

  // ---- 2. a selection that differs from the binding must not send ----
  await check('assistant-selection-mismatch-blocks-send', async () => {
    const bindingModel = (await assistantState()).binding.model;
    await input(field(assistantPanel, '指令'), 'synthetic-mismatch-check');
    await domWait(`!(${buttons(assistantPanel, '发送指令')}).disabled`, 'send enabled for a matching selection');
    await input(field(assistantPanel, '模型'), 'synthetic-model-other');
    await domWait(`${assistantPanel}.textContent.includes('允许与当前选择不一致')`, 'mismatch notice');
    assert.equal(await wb.evaluate(`(${buttons(assistantPanel, '发送指令')}).disabled`), true, 'mismatched selection cannot send');
    assert.equal((await assistantState()).binding.model, bindingModel, 'host binding is unchanged by local selection');
    assert.equal(report.modelRequests.length, 0);
    await input(field(assistantPanel, '模型'), bindingModel);
    await domWait(`!(${buttons(assistantPanel, '发送指令')}).disabled`, 'send re-enabled after restoring the selection');
    assert.equal(report.modelRequests.length, 0, 'mismatch attempts dispatch nothing');
    return { bindingModel };
  });

  // ---- 3. plain text reply ----
  await check('assistant-text-reply', async () => {
    const count = (await assistantState()).runs.length;
    await submitPrompt('synthetic-text');
    const { state, run } = await waitRun('succeeded', 'text run succeeded');
    assert.equal(state.runs.length, count + 1);
    assert.equal(run.message, 'synthetic assistant reply');
    assert.equal(run.delivery, 'response_received');
    assert.equal(run.code, null);
    assert.equal(run.acknowledged, false);
    assert.deepEqual(run.source, state.context);
    assert.equal(report.modelRequests.length, 1);
    assert.equal(report.modelRequests[0].toolResults, 0);
    await domWait(`${assistantPanel}.querySelector('.wb-assistant-message')?.textContent.trim()==='synthetic assistant reply'`, 'rendered accepted reply');
    await screenshot('assistant-text.png');
    return { runId: run.id, modelCalls: report.modelRequests.length };
  });

  // ---- 4. unknown outcome stays unresolved until explicit acknowledge ----
  await check('assistant-unknown-outcome-and-exit-gate', async () => {
    const count = (await assistantState()).runs.length;
    await submitPrompt('synthetic-unknown');
    const { state, run } = await waitRun('unknown', 'unknown run');
    assert.equal(state.runs.length, count + 1);
    assert.equal(run.delivery, 'unconfirmed', 'transport evidence is preserved');
    assert.equal(run.code, 'transport_unknown');
    assert.equal(state.exitBlocked, true, 'unknown keeps the exit gate closed');
    await domWait(`${assistantPanel}.textContent.includes('结果未知')`, 'unknown run row');
    await domWait(`${buttons(assistantPanel, '清除关注')}`, 'explicit acknowledge control');
    return { runId: run.id, modelCalls: report.modelRequests.length };
  });

  await check('assistant-unknown-ui-acknowledge', async () => {
    const before = await assistantState();
    const run = before.runs.at(-1);
    assert.equal(run.status, 'unknown');
    const outcome = await acknowledgeNewestRun(/确认后只清理本地对这次未知结果的关注/);
    if (!outcome.acknowledged) {
      // The UI produced no host command. Recover through the documented host IPC so
      // the remaining independent steps stay runnable; this recovery is reported.
      await hostCommand({ type: 'acknowledge', runId: run.id, expectedRunRevision: run.revision });
      throw new Error(`UI acknowledge produced no host command (dialog accepted, notice=${JSON.stringify(outcome.notice)}, unknown run revision=${run.revision}, target state exitBlocked=${before.exitBlocked}); the harness then acknowledged through the host IPC only to keep later steps runnable.`);
    }
    return { runId: run.id };
  });

  await check('assistant-unknown-acknowledge-host-receipt', async () => {
    const state = await waitFor(async () => { const next = await assistantState(); return next.runs.at(-1)?.acknowledged ? next : null; }, 'acknowledged ledger');
    const run = state.runs.at(-1);
    assert.equal(run.status, 'unknown', 'acknowledge does not rewrite the unknown outcome');
    assert.equal(run.delivery, 'unconfirmed', 'transport evidence survives acknowledge');
    assert.equal(state.exitBlocked, false, 'acknowledge releases the logical attention ticket');
    return { runId: run.id, delivery: run.delivery };
  });

  // ---- 5. local cancel never accepts the late response ----
  await check('assistant-cancel-ui', async () => {
    const count = (await assistantState()).runs.length;
    await submitPrompt('synthetic-cancel');
    await waitFor(() => heldModelResponses.has('synthetic-cancel'), 'model request held open');
    const active = await waitFor(async () => { const run = (await assistantState()).runs.at(-1); return run && ACTIVE.has(run.status) ? run : null; }, 'active cancel target');
    assert.equal((await assistantState()).runs.length, count + 1);
    await click(buttons(`${doc}.querySelectorAll('.wb-assistant-run')[0]`, '停止后续请求'));
    const cancelled = await waitFor(async () => (await assistantState()).runs.at(-1)?.status === 'cancelled', 'cancel receipt', 6000).then(() => true, () => false);
    if (!cancelled) {
      const notice = await wb.evaluate(`${doc}.querySelector('.wb-notice-text')?.textContent ?? ''`);
      const stayed = (await assistantState()).runs.at(-1)?.status;
      await hostCommand({ type: 'cancel', runId: active.id, expectedRunRevision: active.revision });
      throw new Error(`UI cancel produced no host command (notice=${JSON.stringify(notice)}, run stayed ${JSON.stringify(stayed)}); the harness then cancelled through the host IPC only to keep later steps runnable.`);
    }
    return { runId: active.id };
  });

  await check('assistant-cancel-late-response-excluded', async () => {
    const cancelled = await waitFor(async () => { const run = (await assistantState()).runs.at(-1); return run?.status === 'cancelled' ? run : null; }, 'cancelled run');
    assert.equal(cancelled.code, 'cancelled_locally');
    assert.equal(cancelled.message, null);
    assert.notEqual(cancelled.delivery, 'response_received', 'nothing has arrived while the response is still held');
    heldModelResponses.get('synthetic-cancel')();
    heldModelResponses.delete('synthetic-cancel');
    await delay(1200);
    const settled = await assistantState();
    const latest = settled.runs.at(-1);
    assert.equal(latest.status, 'cancelled', 'late HTTP reply cannot turn a local cancel into success');
    assert.equal(latest.message, null);
    // Transport evidence may strengthen once the reply really arrives; the business
    // outcome must stay cancelled and no model text may be published.
    assert.ok(['not_sent', 'unconfirmed', 'response_received'].includes(latest.delivery));
    if (!latest.acknowledged) await hostCommand({ type: 'acknowledge', runId: latest.id, expectedRunRevision: latest.revision });
    const acked = await waitFor(async () => { const run = (await assistantState()).runs.at(-1); return run?.acknowledged ? run : null; }, 'cancel acknowledge');
    return { runId: acked.id, delivery: acked.delivery };
  });

  // ---- 6. model tool preview, user apply, one-step undo ----
  await check('assistant-tool-preview-apply-and-one-step-undo', async () => {
    const graphBefore = (await toolsState()).context?.graphVersion ?? null;
    assert.equal(await nodes(), 0, 'synthetic canvas starts empty');
    const count = (await assistantState()).runs.length;
    await submitPrompt('synthetic-tools');
    const { state, run } = await waitRun('succeeded', 'tool run succeeded');
    assert.equal(state.runs.length, count + 1);
    assert.equal(run.message, 'synthetic preview ready');
    assert.equal(run.delivery, 'response_received');
    const tools = await toolsState();
    const proposal = tools.proposals.find(item => item.origin === 'assistant');
    assert.ok(proposal, 'model edit became a typed preview proposal');
    assert.equal(proposal.patch.addNodes.length, 1);
    assert.equal(proposal.batchId.startsWith('assistant-batch-'), true);
    const preview = [...tools.outputs].reverse().find(output => output.status === 'preview');
    assert.ok(preview && preview.proposalId === proposal.id);
    assert.equal(preview.code, null);
    assert.equal(await nodes(), 0, 'preview does not touch the canvas');
    await domWait(`${assistantPanel}.querySelector('.wb-tools-proposal')`, 'proposal card rendered');
    await domWait(`${assistantPanel}.textContent.includes('来源：助手')`, 'proposal origin shown');
    await screenshot('assistant-preview.png');
    assert.equal((await projectState()).dirty, false, 'a preview is not a project change');
    // Apply the whole batch through the UI.
    await clickIn(assistantPanel, '应用这组修改');
    const applied = await waitFor(async () => {
      const next = await toolsState();
      return next.outputs.some(output => output.status === 'applied') && next.delivery === null && next.pending.length === 0 ? next : null;
    }, 'applied receipt');
    assert.ok(applied.context.graphVersion > (graphBefore ?? 0), 'apply advances the trusted graph version');
    assert.equal(applied.proposals.length, 0, 'the applied proposal is consumed');
    await waitFor(async () => await nodes() === 1, 'applied node on the canvas');
    assert.equal((await projectState()).dirty, true, 'apply marks the trusted project dirty');
    const once = (await projectState()).revision;
    // One-step undo: the whole batch is a single history entry.
    await click(`${doc}.querySelector('[title="撤销（Ctrl+Z）"]')`);
    await waitFor(async () => await nodes() === 0, 'single undo restores the empty canvas');
    await screenshot('assistant-one-step-undo.png');
    // Redo restores the applied batch so the later MCP read has real content.
    await click(`${doc}.querySelector('[title="重做（Ctrl+Shift+Z）"]')`);
    await waitFor(async () => await nodes() === 1, 'redo restores the applied node');
    await delay(600);
    assert.ok((await projectState()).revision >= once, 'project revision never moves backwards');
    return { runId: run.id, proposalId: proposal.id, modelCalls: report.modelRequests.length };
  });

  // ---- 7. revoke blocks every further send ----
  await check('assistant-revoke-blocks-further-sends', async () => {
    const before = await assistantState();
    assert.ok(before.binding, 'a binding exists before revoke');
    await clickIn(assistantPanel, '撤回发送允许');
    const revoked = await waitFor(async () => { const next = await assistantState(); return next.binding === null ? next : null; }, 'revoke receipt');
    assert.ok(revoked.bindingRevision > before.bindingRevision);
    assert.equal(await wb.evaluate(`(${buttons(assistantPanel, '发送指令')}).disabled`), true, 'send disabled without a binding');
    assert.equal(await wb.evaluate(`Boolean(${assistantPanel}.querySelector('.wb-generation-consent.on'))`), false, 'permission is no longer shown as granted');
    const requests = report.modelRequests.length;
    await input(field(assistantPanel, '指令'), 'synthetic-after-revoke');
    assert.equal(await wb.evaluate(`(${buttons(assistantPanel, '发送指令')}).disabled`), true);
    assert.equal(report.modelRequests.length, requests, 'revoked UI dispatches zero model requests');
    await screenshot('assistant-revoked.png');
    return { bindingRevision: revoked.bindingRevision };
  });

  // ---- MCP: explicit UI start, then real HTTP JSON-RPC ----
  const mcp = { port: null, token: null, hostToken: null, session: null, started: false, uiStarted: false, uiDetails: false };
  await check('mcp-ui-start', async () => {
    // The assistant panel overlays the MCP tab; close it first.
    await clickIn(assistantPanel, '收起助手');
    await domWait(`${doc}.querySelector('.wb-mcp-tab')`, 'mcp tab');
    await click(`${doc}.querySelector('.wb-mcp-tab')`);
    await domWait(`${mcpPanel}`, 'mcp panel');
    // The consent block is rendered only while the child bridge still lacks a context.
    const hadConsent = await wb.evaluate(`Boolean(${mcpPanel}.querySelector('.wb-assistant-consent'))`);
    if (hadConsent) await clickIn(mcpPanel, '读取画布建立上下文');
    let switchReady = await toggleReady('已关闭', 20000);
    if (!switchReady && hadConsent) {
      await clickIn(mcpPanel, '读取连接状态');
      switchReady = await toggleReady('已关闭', 15000);
    }
    const hostState = await mcpState();
    assert.ok(hostState.context, 'host projects a trusted context');
    assert.equal(hostState.enabled, false, 'MCP is off by default');
    const switchState = { ready: switchReady, consent: hadConsent };
    if (!switchReady) {
      // The child control bridge rejected every same-revision payload, so the switch
      // is unreachable. Recover through the documented host start IPC so the HTTP
      // surface is still verified; the blocker stays a failed check.
      const panelBefore = await wb.evaluate(`${mcpPanel}.innerText`);
      const client = await assistantState();
      const started = await invoke('prototype_workbench_mcp', { documentRevision: client.documentRevision, command: { type: 'start', context: hostState.context, expectedControlRevision: hostState.controlRevision } });
      assert.equal(started.ok, true, `host start fallback failed: ${JSON.stringify(started)}`);
      mcp.started = true;
      mcp.port = Number(started.reply.state.endpoint.split(':')[1]);
      mcp.hostToken = started.reply.connection.token;
      await screenshot('mcp-start-blocked.png');
      throw new Error(`UI MCP start is unreachable: switch=${JSON.stringify(switchState)}; panel=${JSON.stringify(panelBefore)}; host state=${JSON.stringify(hostState)}. The harness started the service through the host IPC only to verify the HTTP surface.`);
    }
    await click(toggle(mcpPanel, '已关闭'));
    const started = await waitFor(async () => { const next = await mcpState(); return next.enabled ? next : null; }, 'mcp start receipt');
    mcp.started = true;
    mcp.uiStarted = true;
    mcp.port = Number(started.endpoint.split(':')[1]);
    assert.ok(started.serverId, 'start receipt carries a server id');
    assert.match(started.endpoint, /^127\.0\.0\.1:\d{1,5}$/, 'loopback endpoint is literal 127.0.0.1');
    assert.equal(started.activeResources, 0);
    assert.equal(JSON.stringify(started).includes('token'), false, 'state projection never carries a token');
    await domWait(`${mcpPanel}.textContent.includes('等待客户端')`, 'server waits for a client');
    await screenshot('mcp-started.png');
    return { endpoint: started.endpoint };
  });

  await check('mcp-ui-connection-details', async () => {
    assert.ok(mcp.started, 'MCP must be started before reading connection details');
    // A start advances the control state, which lets the child bridge accept it again.
    await clickIn(mcpPanel, '读取连接状态');
    await domWait(`${mcpPanel}.textContent.includes('已开启')`, 'panel reflects the running service', 30000);
    await clickIn(mcpPanel, '连接详情');
    await domWait(`${mcpPanel}.querySelector('.wb-mcp-token')`, 'explicit connection details');
    const token = await wb.evaluate(`${mcpPanel}.querySelector('.wb-mcp-token').textContent.trim()`);
    assert.match(token, /^[0-9a-f]{64}$/, '256-bit loopback bearer token');
    const state = await mcpState();
    assert.match(state.endpoint, /^127\.0\.0\.1:\d{1,5}$/, 'loopback endpoint is literal 127.0.0.1');
    assert.equal(JSON.stringify(state).includes(token), false, 'state reads never expose the token');
    if (mcp.hostToken) assert.equal(token, mcp.hostToken, 'UI details show the host-issued token');
    mcp.token = token;
    mcp.port = Number(state.endpoint.split(':')[1]);
    mcp.uiDetails = true;
    await screenshot('mcp-connection-details.png');
    return { endpoint: state.endpoint, serverId: state.serverId };
  });

  await check('mcp-http-initialize-list-and-four-tools', async () => {
    assert.ok(mcp.started && mcp.port, 'MCP must be started before HTTP acceptance');
    if (!mcp.token) mcp.token = mcp.hostToken;
    assert.ok(mcp.token, 'a bearer token is required');
    // initialize on a fresh connection; the response creates the one MCP session.
    const init = await rpcCall({ port: mcp.port, token: mcp.token, omitProtocol: true, json: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'synthetic-mcp-smoke', version: '0.0.1' } } } });
    assert.equal(init.status, 200);
    assert.equal(init.json.result.protocolVersion, '2025-03-26');
    assert.deepEqual(init.json.result.capabilities, { tools: { listChanged: false } });
    assert.equal(init.json.result.serverInfo.name, 'moe-buddy-workbench-mcp');
    mcp.session = init.headers['mcp-session-id'];
    assert.match(mcp.session, /^[0-9a-f]{64}$/, 'unguessable session id');
    assert.equal(init.text.includes(mcp.token), false);
    // initialized notification is accepted without a body.
    const initialized = await rpcCall({ port: mcp.port, token: mcp.token, session: mcp.session, json: { jsonrpc: '2.0', method: 'notifications/initialized' } });
    assert.equal(initialized.status, 202);
    assert.equal(initialized.text, '');
    // tools/list uses the single shared schema.
    const list = await rpcCall({ port: mcp.port, token: mcp.token, session: mcp.session, json: { jsonrpc: '2.0', id: 2, method: 'tools/list' } });
    assert.equal(list.status, 200);
    const names = list.json.result.tools.map(tool => tool.name).sort();
    assert.deepEqual(names, ['edit_graph', 'list_node_types', 'read_graph', 'validate_patch']);
    assert.deepEqual(list.json.result.tools.map(tool => tool.annotations.readOnlyHint), [true, true, true, false]);
    // 1/4 read_graph: bounded read through the same fence.
    const read = await rpcCall({ port: mcp.port, token: mcp.token, session: mcp.session, json: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_graph', arguments: { context: null, batchId: 'mcp-read-1' } } } });
    assert.equal(read.status, 200);
    assert.equal(read.json.result.isError, false);
    const graph = toolText(read);
    assert.equal(graph.status, 'read');
    assert.equal(graph.graph.counts.nodes, 1, 'the applied assistant node is on the trusted graph');
    assert.equal(graph.graph.nodes[0].type, 'text');
    assert.equal(graph.graph.nodes[0].title, '助手合成文本');
    for (const key of ['requestId', 'batchId', 'context']) assert.equal(key in graph, false, `MCP tool output omits ${key}`);
    assert.equal(read.text.includes('synthetic assistant node'), true, 'graph text is readable');
    assert.equal(read.text.includes(mcp.token), false);
    // 2/4 list_node_types.
    const types = await rpcCall({ port: mcp.port, token: mcp.token, session: mcp.session, json: { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_node_types', arguments: { context: null, batchId: 'mcp-list-1' } } } });
    assert.equal(types.status, 200);
    const catalog = toolText(types);
    assert.equal(catalog.status, 'read');
    assert.deepEqual(catalog.nodeTypes.map(item => item.type).sort(), ['image', 'rule:character-action', 'text', 'video']);
    assert.equal(catalog.nodeTypes.find(item => item.type === 'text').canCreate, true);
    assert.equal(catalog.nodeTypes.find(item => item.type === 'image').canCreate, false);
    // validate_patch/edit_graph pin the exact trusted project context. The MCP tool
    // projection intentionally omits it, so this smoke supplies the host context it
    // reads from the authoritative UI state (documented in limitations).
    const trusted = (await toolsState()).context;
    assert.ok(trusted, 'tools state exposes the current trusted context');
    assert.equal((await mcpState()).context.graphVersion, trusted.graphVersion);
    // 3/4 validate_patch (valid).
    const valid = await rpcCall({ port: mcp.port, token: mcp.token, session: mcp.session, json: { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'validate_patch', arguments: { context: trusted, batchId: 'mcp-validate-ok', patch: { addNodes: [{ id: 'mcp-validate-node', type: 'text', title: '校验用', position: { x: 10, y: 10 }, width: 100, height: 60 }] } } } } });
    assert.equal(valid.status, 200);
    assert.equal(valid.json.result.isError, false);
    assert.equal(toolText(valid).status, 'valid');
    // 3/4 validate_patch (invalid batch is a bounded isError, never a half edit).
    const invalid = await rpcCall({ port: mcp.port, token: mcp.token, session: mcp.session, json: { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'validate_patch', arguments: { context: trusted, batchId: 'mcp-validate-bad', patch: { removeNodeIds: ['missing-node'] } } } } });
    assert.equal(invalid.status, 200);
    assert.equal(invalid.json.result.isError, true);
    const invalidText = toolText(invalid);
    assert.equal(invalidText.status, 'invalid');
    assert.ok(invalidText.issues.length >= 1);
    assert.equal(invalidText.issues[0].code, 'invalid_patch');
    // 4/4 edit_graph: default preview registers a proposal and does not edit.
    const preview = await rpcCall({ port: mcp.port, token: mcp.token, session: mcp.session, json: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'edit_graph', arguments: { context: trusted, batchId: 'mcp-preview-1', patch: { addNodes: [{ id: 'mcp-text-1', type: 'text', title: 'MCP 合成文本', position: { x: 320, y: 64 }, width: 200, height: 100, metadata: { content: 'synthetic mcp node' } }] } } } } });
    assert.equal(preview.status, 200);
    assert.equal(preview.json.result.isError, false);
    const previewText = toolText(preview);
    assert.equal(previewText.status, 'preview');
    assert.equal(typeof previewText.proposalId, 'string');
    assert.equal(await nodes(), 1, 'MCP preview leaves the canvas unchanged');
    const proposals = (await toolsState()).proposals;
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].origin, 'mcp');
    assert.equal(proposals[0].id, previewText.proposalId);
    assert.equal((await mcpState()).clientConnected, true, 'the initialized client is visible to the host');
    // The MCP proposal is dismissed through the UI (the assistant panel hosts the list).
    // Both panels overlap, so the MCP panel is closed before opening the assistant one.
    await clickIn(mcpPanel, '收起 MCP');
    await click(`${doc}.querySelector('.wb-assistant-tab')`);
    await domWait(`${assistantPanel}`, 'assistant panel for proposal');
    await domWait(`Array.from(${doc}.querySelectorAll('.wb-tools-proposal')).some(card=>card.textContent.includes('外部 MCP'))`, 'mcp proposal card');
    await click(buttons(`Array.from(${doc}.querySelectorAll('.wb-tools-proposal')).find(card=>card.textContent.includes('外部 MCP'))`, '放弃'));
    await waitFor(async () => (await toolsState()).proposals.length === 0, 'proposal dismissed receipt');
    assert.equal(await nodes(), 1, 'dismiss does not edit the graph');
    await clickIn(assistantPanel, '收起助手');
    await click(`${doc}.querySelector('.wb-mcp-tab')`);
    await domWait(`${mcpPanel}`, 'mcp panel reopened');
    assert.equal(JSON.stringify(await mcpState()).includes(mcp.token), false, 'state reads never expose the token');
    return { endpoint: `127.0.0.1:${mcp.port}`, tools: names, modelCalls: report.modelRequests.length };
  });

  await check('mcp-rejects-wrong-token-origin-session', async () => {
    assert.ok(mcp.started && mcp.port && mcp.token, 'MCP must be started before probing rejections');
    const initialize = { jsonrpc: '2.0', id: 20, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'synthetic-mcp-smoke' } } };
    // Wrong bearer token.
    const wrongToken = await mcpHttp({ port: mcp.port, token: 'wrong-token', omitProtocol: true, json: initialize });
    assert.equal(wrongToken.status, 401);
    // Any browser Origin is refused outright.
    const origin = await mcpHttp({ port: mcp.port, token: mcp.token, session: mcp.session, extraHeaders: { origin: 'http://127.0.0.1' }, json: { jsonrpc: '2.0', id: 21, method: 'tools/list' } });
    assert.equal(origin.status, 403);
    // Host must equal the literal bound loopback address.
    const host = await mcpHttp({ port: mcp.port, token: mcp.token, session: mcp.session, extraHeaders: { host: `localhost:${mcp.port}` }, json: { jsonrpc: '2.0', id: 22, method: 'tools/list' } });
    assert.equal(host.status, 403);
    // Non-initialize calls need the session header.
    const noSession = await mcpHttp({ port: mcp.port, token: mcp.token, json: { jsonrpc: '2.0', id: 23, method: 'tools/list' } });
    assert.equal(noSession.status, 400);
    // Unknown session is not found.
    const wrongSession = await mcpHttp({ port: mcp.port, token: mcp.token, session: 'deadbeef', json: { jsonrpc: '2.0', id: 24, method: 'tools/list' } });
    assert.equal(wrongSession.status, 404);
    // Protocol version must be the frozen one.
    const wrongProtocol = await mcpHttp({ port: mcp.port, token: mcp.token, session: mcp.session, protocolVersion: '2025-06-18', json: { jsonrpc: '2.0', id: 25, method: 'tools/list' } });
    assert.equal(wrongProtocol.status, 400);
    // GET is refused: no SSE is claimed.
    const get = await mcpHttp({ port: mcp.port, token: mcp.token, session: mcp.session, method: 'GET' });
    assert.equal(get.status, 405);
    // A second initialize on the live session is an invalid request.
    const reinit = await mcpHttp({ port: mcp.port, token: mcp.token, session: mcp.session, omitProtocol: true, json: { jsonrpc: '2.0', id: 26, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'synthetic-mcp-smoke' } } } });
    assert.equal(reinit.status, 200);
    assert.equal(reinit.json.error.code, -32600);
    // Unknown method and malformed tool name use fixed errors.
    const unknownMethod = await mcpHttp({ port: mcp.port, token: mcp.token, session: mcp.session, json: { jsonrpc: '2.0', id: 27, method: 'resources/list' } });
    assert.equal(unknownMethod.json.error.code, -32601);
    const badTool = await mcpHttp({ port: mcp.port, token: mcp.token, session: mcp.session, json: { jsonrpc: '2.0', id: 28, method: 'tools/call', params: { name: 'shell', arguments: {} } } });
    assert.equal(badTool.status, 200);
    assert.ok(badTool.json.error, 'unknown tool is a fixed invalid-params error');
    // DELETE ends the only session; the old session id is then unknown.
    const deleted = await mcpHttp({ port: mcp.port, token: mcp.token, session: mcp.session, method: 'DELETE' });
    assert.equal(deleted.status, 202);
    const afterDelete = await mcpHttp({ port: mcp.port, token: mcp.token, session: mcp.session, json: { jsonrpc: '2.0', id: 29, method: 'tools/list' } });
    assert.equal(afterDelete.status, 404);
    const state = await mcpState();
    assert.equal(state.enabled, true, 'session delete does not stop the service');
    assert.equal(state.clientConnected, false);
    assert.equal(state.activeResources, 0);
    mcp.session = null;
    await screenshot('mcp-rejections.png');
    return { rpc: report.mcpRpc.slice(-14) };
  });

  await check('mcp-stop-invalidates-token-and-releases-resources', async () => {
    assert.ok(mcp.started && mcp.port && mcp.token, 'MCP must be started before stopping it');
    // Prefer the explicit UI switch; if the child bridge is still unusable, stop
    // through the host IPC and report that as a blocker instead of hiding it.
    await clickIn(mcpPanel, '读取连接状态');
    const panelBefore = await wb.evaluate(`${mcpPanel}.innerText`);
    const enabledUi = await toggleReady('已开启', 15000);
    let uiStopped = false;
    if (enabledUi) {
      await confirm(/关闭后，本机 MCP 客户端会立即失去口令/, () => click(toggle(mcpPanel, '已开启')));
      uiStopped = await waitFor(async () => (await mcpState()).enabled === false, 'ui stop receipt', 10000).then(() => true, () => false);
    }
    if (!uiStopped) {
      const current = await mcpState();
      const client = await assistantState();
      const fallback = await invoke('prototype_workbench_mcp', { documentRevision: client.documentRevision, command: { type: 'stop', expectedControlRevision: current.controlRevision } });
      assert.equal(fallback.ok, true, `host stop fallback failed: ${JSON.stringify(fallback)}`);
    }
    const stopped = await waitFor(async () => { const next = await mcpState(); return next.enabled === false ? next : null; }, 'mcp stop receipt');
    assert.equal(stopped.serverId, null);
    assert.equal(stopped.endpoint, null);
    assert.equal(stopped.activeResources, 0);
    assert.equal(stopped.exitBlocked, false);
    await waitFor(async () => (await mcpState()).activeResources === 0, 'all MCP connections released');
    // The previous token can never authenticate again: the listener is closed or the token cleared.
    let refusal;
    try {
      const response = await mcpHttp({ port: mcp.port, token: mcp.token, omitProtocol: true, json: { jsonrpc: '2.0', id: 40, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'synthetic-mcp-smoke' } } } });
      refusal = { status: response.status };
    } catch (error) {
      refusal = { error: error.code ?? error.message };
    }
    assert.ok(refusal.status === 401 || refusal.error !== undefined, `old token must fail after stop: ${JSON.stringify(refusal)}`);
    assert.notEqual(refusal.status, 200);
    assert.equal((await mcpState()).enabled, false);
    if (!enabledUi) throw new Error(`UI MCP stop is unreachable (switch enabled=${enabledUi}, panel=${JSON.stringify(panelBefore)}); the harness stopped the service through the host IPC and verified the effects.`);
    if (!uiStopped) throw new Error('UI MCP stop produced no host command; the harness stopped the service through the host IPC and verified the effects.');
    return { refusal, uiStopped };
  });

  // ---- normal exit: explicit discard clears the dirty project, zero residue ----
  await check('normal-exit-zero-residue', async () => {
    const assistant = await assistantState();
    assert.equal(assistant.exitBlocked, false, 'no unresolved assistant attention remains');
    const tools = await toolsState();
    assert.equal(tools.exitBlocked, false);
    assert.equal(tools.pending.length, 0);
    assert.equal(tools.proposals.length, 0);
    assert.equal(tools.delivery, null);
    const mcpFinal = await mcpState();
    assert.equal(mcpFinal.exitBlocked, false);
    // Explicit UI discard of the synthetic project so the dirty gate does not prompt.
    if ((await projectState()).dirty) {
      await confirm(/新建项目会清空当前画布/, () => click(`${doc}.querySelector('[aria-label="新建项目"]')`));
      await waitFor(async () => await nodes() === 0, 'discarded canvas');
      await waitFor(async () => (await projectState()).dirty === false, 'project discard receipt');
    }
    await main.clickElement('[data-testid="quit-application"]');
    const exit = await waitForExit(child);
    assert.equal(exit.code, 0, 'normal exit code');
    assert.equal(exit.signal, null, 'no forced kill');
    report.cleanup.exit = exit;
    assert.notEqual(report.cleanup.forced, true);
    // Port is gone with the process: no listener residue.
    let closed = false;
    try { await mcpHttp({ port: mcp.port, token: 'x', omitProtocol: true, json: {} }); } catch { closed = true; }
    assert.equal(closed, true, 'loopback MCP port is closed after exit');
    const afterSha256 = await hashBinary();
    assert.equal(afterSha256, binarySha256, 'the same binary ran the whole acceptance');
    if (expectedSha256) assert.equal(binarySha256, expectedSha256, 'expected same-version binary hash');
    report.binary.recheck = afterSha256;
    return { exit, modelCalls: report.modelRequests.length, mcpRpc: report.mcpRpc.length };
  });

  report.limitations.push('MCP tool outputs intentionally omit the project context; validate_patch/edit_graph pin the exact context, which this smoke reads from the authoritative UI state instead of the tool response. A purely external MCP client has no documented in-band way to learn it, so that usability gap is not claimed as verified.');
  report.limitations.push('The loopback model and MCP client are synthetic; no real provider, external MCP client, user archive or credential was used.');
} catch (error) {
  report.error = error.stack;
  console.error(error.message);
  if (wb) {
    report.frameText = await wb.evaluate(`${doc}.body.innerText.slice(-3000)`).catch(() => null);
    await screenshot('failure.png').catch(() => {});
  }
} finally {
  for (const release of heldModelResponses.values()) release();
  heldModelResponses.clear();
  if (child && child.exitCode === null) {
    try {
      // Clean the synthetic run ledger and project through the trusted IPC only.
      if (wb) {
        const assistant = await assistantState().catch(() => null);
        if (assistant) {
          for (const run of assistant.runs) {
            if (ACTIVE.has(run.status)) await invoke('prototype_workbench_assistant', { documentRevision: assistant.documentRevision, command: { type: 'cancel', runId: run.id, expectedRunRevision: run.revision } });
            else if (!run.acknowledged && run.status !== 'succeeded') await invoke('prototype_workbench_assistant', { documentRevision: assistant.documentRevision, command: { type: 'acknowledge', runId: run.id, expectedRunRevision: run.revision } });
          }
        }
        const mcpNow = await mcpState().catch(() => null);
        if (mcpNow?.enabled) {
          const document = (await invoke('prototype_workbench_generation', { documentRevision: null, command: { type: 'state' } })).reply.state.documentRevision;
          await invoke('prototype_workbench_mcp', { documentRevision: document, command: { type: 'stop', expectedControlRevision: mcpNow.controlRevision } });
        }
        const project = await projectState().catch(() => null);
        if (project?.dirty) await invoke('prototype_workbench_project', { command: { type: 'discard', expectedRevision: project.revision } }).catch(() => null);
      }
      assert.ok(main, 'main CDP client is required to quit the application normally');
      const { snapshot } = await main.invoke('prototype_snapshot');
      await main.invoke('prototype_window', { command: 'quit', context: { expectedBuddyId: snapshot.activeBuddyId ?? '', expectedBuddiesRevision: snapshot.buddiesRevision } });
      report.cleanup.exit = await waitForExit(child);
      assert.equal(report.cleanup.exit.code, 0);
    } catch (error) {
      report.cleanup.error = error.message;
      report.cleanup.forced = true;
      child.kill();
    }
  }
  wb?.close();
  main?.close();
  await new Promise(resolve => modelServer.close(resolve));
  report.dialogs = dialogLog;
  report.passed = report.checks.filter(item => item.status === 'passed').length;
  report.failed = report.checks.filter(item => item.status === 'failed').length;
  report.blockers = report.checks.filter(item => item.status === 'failed').map(item => ({
    id: item.id,
    reason: String(item.error ?? '').split('\n')[0],
  }));
  // Only a run with zero failed checks and an unforced normal exit is a pass.
  report.status = !report.error && report.failed === 0 && !report.cleanup.forced ? 'passed' : 'failed';
  await fs.writeFile(path.join(output, 'result.json'), JSON.stringify(report, null, 2));
  console.log(`${report.status}: ${report.passed} passed, ${report.failed} failed; ${path.relative(root, output)}`);
  console.log(`binary sha256: ${report.binary.recheck ?? binarySha256}`);
  if (report.status !== 'passed' || report.cleanup.forced) process.exitCode = 1;
}
