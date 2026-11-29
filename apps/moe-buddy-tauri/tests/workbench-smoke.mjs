import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * 创作工作台（workbench 窗口）Windows WebView2 专项 smoke。
 *
 * 只启动当前副本构建出的宿主二进制：真实 Tauri + WebView2，存档与 profile
 * 固定在忽略的 target/ 隔离目录，不读取真实 daily、凭据，不访问外部模型。
 * 所有画布操作都由真实 DOM 按钮与 CDP 鼠标/键盘手势完成（节点添加、拖动、
 * 端口连线、滚轮缩放、切换、撤销/重做、属性输入），不直接调用编辑器内部方法，
 * 也不修改生产源码或增加测试后门。
 *
 * 覆盖：主窗按钮打开 / 重复点击聚焦同一工作台；两类画布常驻与切换保留；
 * 左侧节点库默认收起、顶栏开合与模板入口保留；画布空白右键菜单（「添加节点」
 * 分两级展开当前图分类/节点、真实右键与 Shift+F10/菜单键打开、键盘选择）、
 * 平移缩放后按触发点换算落点、窗口边缘防溢出、Esc/点外部/切图关闭且旧意图
 * 不串图、开关菜单不标 dirty；节点添加、鼠标拖动、拖拽连线、多端口可点、连
 * 线可见；滚轮缩放与适应画布；动画/生成各自撤销重做；属性编辑；条件表单真实
 * 操作（切换类型即暂存、布尔 true/false、命名触发、一次完整提交、切走回来与
 * 撤销重做回显）；关闭窗口再打开保留；窄窗布局截图；正常 dirty 退出阻止 /
 * 继续编辑 / 显式清空 / 清空后正常退出。
 *
 * 已知在别单修复、本 smoke 只记录不自行修复的问题：
 *   - 工作台状态事件隔离；
 *   - 系统退出路径；
 *   - 遗留编辑锁；
 *   - 未知结果清空。
 * 这些检查失败时同样记 failed，不跳过、不放宽、不冒充通过。
 *
 * 重跑方式（在当前副本工作区根目录）：
 *   npm --prefix apps/moe-buddy-tauri ci
 *   npm --prefix apps/moe-buddy-tauri run build
 *   cargo build -p moe-buddy-tauri --locked
 *   node apps/moe-buddy-tauri/tests/workbench-smoke.mjs
 * 可用 MOE_SMOKE_BINARY 覆盖二进制路径。
 */

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspaceRoot = path.resolve(appRoot, '..', '..');
const outputRoot = path.join(workspaceRoot, 'target', 'workbench-smoke');
const binary = process.env.MOE_SMOKE_BINARY
  ? path.resolve(process.env.MOE_SMOKE_BINARY)
  : path.join(workspaceRoot, 'target', 'debug', process.platform === 'win32' ? 'moe-buddy-tauri.exe' : 'moe-buddy-tauri');
const distIndex = path.join(appRoot, 'dist', 'index.html');
const nativeWindowScript = path.join(appRoot, 'tests', 'native-window.ps1');
const nativeSaveDialogScript = path.join(appRoot, 'tests', 'native-save-dialog.ps1');

const nativeConfig = JSON.parse(await fs.readFile(path.join(appRoot, 'src-tauri', 'tauri.conf.json'), 'utf8'));
const WORKBENCH_WINDOW_TITLE = nativeConfig.app.windows.find((window) => window.label === 'workbench')?.title;
if (typeof WORKBENCH_WINDOW_TITLE !== 'string' || WORKBENCH_WINDOW_TITLE.length === 0) {
  throw new Error('workbench window title is missing from the current Tauri configuration');
}
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const VISIBLE = `((node) => !!node && !!(node.offsetWidth || node.offsetHeight || node.getClientRects().length))`;

function resolveElement(expression) {
  if (expression.startsWith('#') || expression.startsWith('.') || expression.startsWith('[')) {
    return `document.querySelector(${JSON.stringify(expression)})`;
  }
  return expression;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function git(args) {
  return execFileSync('git', args, { cwd: workspaceRoot, encoding: 'utf8' }).trim();
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function native(args, timeout = 30_000) {
  return new Promise((resolve, reject) => execFile(
    'powershell.exe',
    ['-NoProfile', '-File', nativeWindowScript, ...args],
    { windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 },
    (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`native helper failed: ${stdout.trim()} ${stderr.trim()} (${error.message})`));
        return;
      }
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch {
        reject(new Error(`invalid native helper output: ${stdout.trim()} ${stderr.trim()}`));
      }
    },
  ));
}

function driveSaveDialog(action, rootPid, targetPath = '') {
  const args = ['-NoProfile', '-File', nativeSaveDialogScript, '-Action', action, '-RootPid', String(rootPid)];
  if (targetPath !== '') args.push('-TargetPath', targetPath);
  return new Promise((resolve, reject) => execFile('powershell.exe', args, {
    windowsHide: true,
    timeout: 25_000,
    maxBuffer: 1024 * 1024,
  }, (error, stdout, stderr) => {
    if (error) return reject(new Error(`save dialog helper failed: ${stdout.trim()} ${stderr.trim()} (${error.message})`));
    try { resolve(JSON.parse(stdout.trim())); }
    catch { reject(new Error(`invalid save dialog helper output: ${stdout.trim()} ${stderr.trim()}`)); }
  }));
}

function waitForExit(child, timeout = 20_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`host did not exit within ${timeout}ms`)), timeout);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

function childAlive(child) {
  return child.exitCode === null && child.signalCode === null;
}

class CheckFailure extends Error {
  constructor(message, evidence = null) {
    super(message);
    this.name = 'CheckFailure';
    this.evidence = evidence;
  }
}

function ensure(condition, message, evidence = null) {
  if (!condition) throw new CheckFailure(message, evidence);
}

class CdpClient {
  static async connect(port, windowName, label) {
    const deadline = Date.now() + 60_000;
    const failures = [];
    while (Date.now() < deadline) {
      let targets = [];
      try {
        targets = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) }).then((response) => response.json());
      } catch {
        // WebView2 尚未完成启动。
      }
      for (const target of targets.filter((entry) => entry.type === 'page' && String(entry.title).includes('Moe Buddy'))) {
        let socket;
        let cdp;
        try {
          socket = new WebSocket(target.webSocketDebuggerUrl);
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('CDP websocket connection timed out')), 2_000);
            socket.onopen = () => { clearTimeout(timer); resolve(); };
            socket.onerror = () => { clearTimeout(timer); reject(new Error('CDP websocket failed to connect')); };
            socket.onclose = () => { clearTimeout(timer); reject(new Error('CDP websocket closed while connecting')); };
          });
          cdp = new CdpClient(socket, target);
          const match = await cdp.evaluate(
            `document.documentElement.dataset.window === ${JSON.stringify(windowName)} && ${windowName === 'main'
              ? 'document.querySelector(".main-view") !== null'
              : 'document.querySelector(".wb-root") !== null'}`,
          );
          if (match === true) return cdp;
          cdp.close();
        } catch (error) {
          socket?.close();
          failures.push(`${target.id} ${target.title}: ${error.message}`);
        }
      }
      await sleep(250);
    }
    throw new Error(`${label} CDP target not found; candidates=${failures.slice(-8).join(' | ')}`);
  }

  constructor(socket, target) {
    this.socket = socket;
    this.target = target;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    socket.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch (error) {
        this.failAll(new Error(`invalid CDP response: ${error.message}`));
        return;
      }
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message ?? 'CDP command failed'));
      else waiter.resolve(message);
    };
    socket.onerror = () => this.failAll(new Error('CDP websocket error'));
    socket.onclose = () => {
      this.closed = true;
      this.failAll(new Error('CDP websocket closed'));
    };
  }

  failAll(error) {
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
  }

  send(method, params = {}) {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP websocket is not open'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP request timed out: ${method}`));
      }, 15_000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async evaluate(expression) {
    const response = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (response.result?.exceptionDetails) {
      throw new Error(`CDP evaluate failed: ${JSON.stringify(response.result.exceptionDetails).slice(0, 800)}`);
    }
    return response.result?.result?.value;
  }

  async waitFor(expression, timeout, label) {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      try {
        last = await this.evaluate(`(async () => Boolean(await (${expression})))()`);
        if (last === true) return;
      } catch (error) {
        last = error.message;
      }
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${label}; last=${String(last)}`);
  }

  /** 真实 CDP 鼠标点击：可见中心 → mouseMoved/mousePressed/mouseReleased。 */
  async clickElement(expression, { scroll = true } = {}) {
    const target = resolveElement(expression);
    await this.waitFor(
      `(() => { const e = ${target}; return !!e && e.disabled !== true && (${VISIBLE})(e); })()`,
      8_000,
      `visible enabled click target: ${expression.slice(0, 120)}`,
    );
    const point = await this.evaluate(`(() => {
      const e = ${target};
      if (!e) return null;
      ${scroll ? "e.scrollIntoView({ block: 'center', inline: 'center' });" : ''}
      const r = e.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    ensure(point !== null, `click target missing or invisible: ${expression}`);
    await this.clickPoint(point.x, point.y);
    return point;
  }

  async clickPoint(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  }

  /** 真实 CDP 拖拽：按下 → 多步移动（保持左键）→ 松开。 */
  async drag(from, to, steps = 10) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, button: 'none', buttons: 0 });
    await sleep(60);
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 });
    await sleep(80);
    for (let index = 1; index <= steps; index += 1) {
      const ratio = index / steps;
      await this.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: from.x + (to.x - from.x) * ratio,
        y: from.y + (to.y - from.y) * ratio,
        button: 'left',
        buttons: 1,
      });
      await sleep(30);
    }
    // 松开前再发一次终点，确保 Vue Flow 用目标端口作为最近 Handle 判定。
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: to.x, y: to.y, button: 'left', buttons: 1 });
    await sleep(120);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 });
  }

  async wheel(x, y, deltaY) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY, button: 'none', buttons: 0, modifiers: 0 });
  }

  async pressTab() {
    const key = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  }

  /** 真实 CDP 文本输入：聚焦、清空准备、Input.insertText；提交依靠真实 Tab 失焦。 */
  async typeInto(expression, text) {
    const target = resolveElement(expression);
    await this.waitFor(
      `(() => { const e = ${target}; return !!e && e.disabled !== true && (${VISIBLE})(e); })()`,
      8_000,
      'visible enabled input',
    );
    await this.evaluate(`(() => {
      const e = ${target};
      if (!e) throw new Error('input target missing');
      e.focus();
      e.value = '';
      e.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    if (text.length > 0) await this.send('Input.insertText', { text });
    await this.waitFor(
      `(() => { const e = ${target}; return !!e && e.value === ${JSON.stringify(text)}; })()`,
      5_000,
      'typed DOM input value',
    );
  }

  async screenshot(filePath) {
    const shot = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    await fs.writeFile(filePath, Buffer.from(shot.result.data, 'base64'));
  }

  close() {
    if (!this.closed) {
      this.closed = true;
      this.socket.close();
    }
  }
}

const RUN = {
  checks: [],
  failures: 0,
  warnings: [],
};

async function check(id, description, run, options = {}) {
  const startedAt = Date.now();
  try {
    const evidence = await run();
    RUN.checks.push({
      id,
      description,
      status: 'passed',
      durationMs: Date.now() - startedAt,
      evidence: evidence ?? null,
      ...(options.note === undefined ? {} : { note: options.note }),
    });
    console.log(`PASS ${id}`);
    return true;
  } catch (error) {
    RUN.failures += 1;
    RUN.checks.push({
      id,
      description,
      status: 'failed',
      durationMs: Date.now() - startedAt,
      error: error.stack ?? String(error),
      evidence: error instanceof CheckFailure ? error.evidence : null,
      ...(options.note === undefined ? {} : { note: options.note }),
    });
    console.error(`FAIL ${id}: ${error.message}`);
    return false;
  }
}

/* ---------- workbench DOM 查询表达式（全部读取真实生产 DOM） ---------- */

const canvasRoot = (kind) => `document.querySelector('.vue-flow[data-canvas="${kind}"]')`;

const nodeCountExpr = (kind) => `document.querySelectorAll('.vue-flow[data-canvas="${kind}"] .vue-flow__node').length`;
const edgeCountExpr = (kind) => `document.querySelectorAll('.vue-flow[data-canvas="${kind}"] .vue-flow__edge').length`;

const nodeByIdExpr = (kind, nodeId) => `document.querySelector('.vue-flow[data-canvas="${kind}"] .vue-flow__node[data-id="${nodeId}"]')`;

const libraryButtonExpr = (label) => `Array.from(document.querySelectorAll('.wb-library .wb-library-item'))
  .find((n) => (n.querySelector('strong')?.textContent ?? '').trim() === ${JSON.stringify(label)})`;

const toolbarButtonExpr = (label) => `Array.from(document.querySelectorAll('.wb-stage-toolbar button'))
  .find((n) => n.textContent.trim() === ${JSON.stringify(label)})`;

const tabExpr = (label) => `Array.from(document.querySelectorAll('.wb-tabs .wb-tab'))
  .find((n) => n.textContent.trim().startsWith(${JSON.stringify(label)}))`;

const visibleProblemExpr = `Array.from(document.querySelectorAll('.wb-problem')).filter(${VISIBLE}).map((n) => n.textContent.trim())`;

const statusTextExpr = `document.querySelector('.wb-heading p')?.textContent.trim() ?? ''`;

const reactEval = (expression) => `(() => {
  const frame = document.querySelector('.wbs-frame');
  const doc = frame?.contentDocument;
  if (!doc) return null;
  const querySelector = doc.querySelector.bind(doc);
  const querySelectorAll = doc.querySelectorAll.bind(doc);
  return (() => { ${expression} })();
})()`;
const reactNodeCount = reactEval(`return querySelectorAll('[data-node-id]').length;`);
const reactButton = (label) => reactEval(`return Array.from(querySelectorAll('button')).find((node) => (node.getAttribute('aria-label') || node.title || node.textContent).trim().includes(${JSON.stringify(label)})) ?? null;`);

async function clickReactButton(cdp, label) {
  const point = await cdp.evaluate(`(() => {
    const frame = document.querySelector('.wbs-frame');
    const doc = frame?.contentDocument;
    if (!doc) return null;
    const button = Array.from(doc.querySelectorAll('button')).find((node) => (node.getAttribute('aria-label') || node.title || node.textContent).trim().includes(${JSON.stringify(label)}));
    if (!button) return null;
    const rect = button.getBoundingClientRect();
    const frameRect = frame.getBoundingClientRect();
    return { x: frameRect.left + rect.left + rect.width / 2, y: frameRect.top + rect.top + rect.height / 2 };
  })()`);
  ensure(point !== null, `React button not found: ${label}`);
  await cdp.clickPoint(point.x, point.y);
}

/* -------- 条件表单 DOM 查询（属性面板内，按标签文本定位） -------- */

const conditionParamLabel = (prefix) => `(() => {
  const label = Array.from(document.querySelectorAll('.wb-properties label.wb-param'))
    .find((n) => n.textContent.trim().startsWith(${JSON.stringify(prefix)}));
  return label ?? null;
})()`;

const conditionKindSelect = `(${conditionParamLabel('条件')})?.querySelector('select') ?? null`;
const conditionPriorityInput = `(${conditionParamLabel('优先级')})?.querySelector('input[type="number"]') ?? null`;

const conditionNameInput = `(() => {
  const label = Array.from(document.querySelectorAll('.wb-properties label.wb-param'))
    .find((n) => n.textContent.trim().startsWith('参数名') || n.textContent.trim().startsWith('触发名'));
  return label ? label.querySelector('input[type="text"]') : null;
})()`;

const conditionValueCheckbox = `(() => {
  const label = Array.from(document.querySelectorAll('.wb-properties label.wb-param'))
    .find((n) => n.textContent.includes('比较值为 true'));
  return label ? label.querySelector('input[type="checkbox"]') : null;
})()`;

const conditionSubmitButton = `Array.from(document.querySelectorAll('.wb-properties button'))
  .find((n) => n.textContent.trim() === '应用条件') ?? null`;

const conditionCommittedSummary = `document.querySelector('.wb-edge-committed')?.textContent.replace(/\\s+/g, ' ').trim() ?? ''`;
const conditionDraftNoteVisible = `(() => {
  const note = document.querySelector('.wb-edge-draft-note');
  return !!note && (${VISIBLE})(note);
})()`;
const conditionDraftNoteCleared = `document.querySelector('.wb-edge-draft-note') === null`;

const edgeIdListExpr = (kind) => `Array.from(document.querySelectorAll('.vue-flow[data-canvas="${kind}"] .vue-flow__edge')).map((n) => n.dataset.id)`;

/* -------- 画布右键菜单 DOM 查询与输入辅助 -------- */

const ctxMenuExpr = `document.querySelector('.wb-ctx')`;
const ctxExpandExpr = `Array.from(document.querySelectorAll('.wb-ctx .wb-ctx-item')).find((n) => n.textContent.trim().startsWith('添加节点'))`;
const ctxNodeItemExpr = (label) => `Array.from(document.querySelectorAll('.wb-ctx .wb-ctx-node')).find((n) => n.textContent.trim() === ${JSON.stringify(label)})`;
const ctxGroupListExpr = `Array.from(document.querySelectorAll('.wb-ctx .wb-ctx-group')).map((n) => n.textContent.trim())`;
const ctxLabelListExpr = `Array.from(document.querySelectorAll('.wb-ctx .wb-ctx-node')).map((n) => n.textContent.trim())`;

/** 真实 CDP 按键：keyDown + keyUp。modifiers 按位掩码（Shift=8）；
 * Enter 需要携带 text 才会触发聚焦按钮的默认激活（click）。 */
async function pressKey(cdp, key, code, virtualKey, modifiers = 0, text = undefined) {
  const base = { key, code, windowsVirtualKeyCode: virtualKey, nativeVirtualKeyCode: virtualKey, modifiers };
  const withText = text === undefined ? base : { ...base, text, unmodifiedText: text };
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...withText });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

/** 真实 CDP 右键：mouseMoved → 右键按下/松开。 */
async function rightClick(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'right', buttons: 2, clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'right', buttons: 0, clickCount: 1 });
}

/**
 * 独立读出视口矩阵与画布原点：用于核算 screenToFlowCoordinate 的期望落点，
 * expected = (screen - origin - translate) / scale，与生产换算相互印证。
 */
async function flowTransform(cdp, kind) {
  return cdp.evaluate(`(() => {
    const root = ${canvasRoot(kind)};
    const pane = root?.querySelector('.vue-flow__transformationpane');
    if (!root) return null;
    const style = pane ? getComputedStyle(pane).transform : 'none';
    const m = style === 'none' || !style ? new DOMMatrixReadOnly() : new DOMMatrixReadOnly(style);
    const r = root.getBoundingClientRect();
    return { scale: m.a, x: m.e, y: m.f, originX: r.left, originY: r.top };
  })()`);
}

/** 第一个（或按标题匹配的）节点的草稿坐标：读节点 DOM transform。 */
async function firstNodeFlowPosition(cdp, kind, title = null) {
  return cdp.evaluate(`(() => {
    const nodes = Array.from(document.querySelectorAll('.vue-flow[data-canvas="${kind}"] .vue-flow__node'));
    const n = ${JSON.stringify(title) === 'null'
      ? 'nodes[0]'
      : `nodes.find((node) => node.querySelector('.wb-node-title')?.textContent.trim() === ${JSON.stringify(title)})`};
    if (!n) return null;
    const m = /translate\\(([-\\d.]+)px, ?([-\\d.]+)px\\)/.exec(n.style.transform);
    return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
  })()`);
}

/**
 * 断言某画布经右键菜单添加的节点正好落在触发点换算出的画布坐标上。
 * transform 必须是打开菜单前读到的视口矩阵：首次真实编辑会让 dirty 横幅出现、
 * 画布整体下移，添加后重读原点会把期望值算错；视口矩阵本身不受横幅影响。
 */
async function ensureDropPointMatchesTrigger(cdp, kind, trigger, transform, tolerance = 2) {
  ensure(transform !== null && transform.scale > 0, `viewport transform missing for ${kind}`);
  const position = await firstNodeFlowPosition(cdp, kind);
  ensure(position !== null, `added node has no readable transform on ${kind}`);
  const expected = {
    x: (trigger.x - transform.originX - transform.x) / transform.scale,
    y: (trigger.y - transform.originY - transform.y) / transform.scale,
  };
  ensure(
    Math.abs(position.x - expected.x) <= tolerance && Math.abs(position.y - expected.y) <= tolerance,
    `node drop point mismatch on ${kind}: got ${JSON.stringify(position)}, expected ${JSON.stringify(expected)}`,
    { position, expected, transform },
  );
  return { position, expected };
}

async function canvasRect(cdp, kind) {
  return cdp.evaluate(`(() => {
    const e = ${canvasRoot(kind)};
    if (!e) return null;
    const r = e.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  })()`);
}

async function nodeSnapshotById(cdp, kind, nodeId) {
  return cdp.evaluate(`(() => {
    const n = ${nodeByIdExpr(kind, nodeId)};
    if (!n) return null;
    const r = n.getBoundingClientRect();
    return {
      id: n.dataset.id,
      rect: { x: r.left, y: r.top, width: r.width, height: r.height },
      transform: n.style.transform,
      label: n.querySelector('.wb-node-title')?.textContent.trim() ?? '',
      selected: n.classList.contains('selected'),
      className: n.className,
    };
  })()`);
}

async function nodeSnapshot(cdp, kind, title) {
  return cdp.evaluate(`(() => {
    const n = Array.from(document.querySelectorAll('.vue-flow[data-canvas="${kind}"] .vue-flow__node'))
      .find((node) => node.querySelector('.wb-node-title')?.textContent.trim() === ${JSON.stringify(title)});
    if (!n) return null;
    const r = n.getBoundingClientRect();
    return {
      id: n.dataset.id,
      rect: { x: r.left, y: r.top, width: r.width, height: r.height },
      transform: n.style.transform,
      label: n.querySelector('.wb-node-title')?.textContent.trim() ?? '',
      selected: n.classList.contains('selected'),
    };
  })()`);
}

async function handleCenter(cdp, kind, nodeId, handleId) {
  const point = await cdp.evaluate(`(() => {
    const root = ${canvasRoot(kind)};
    const h = root?.querySelector('.vue-flow__node[data-id="${nodeId}"] .vue-flow__handle[data-handleid="${handleId}"]');
    if (!h) return null;
    const r = h.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  ensure(point !== null, `handle ${kind}/${nodeId}/${handleId} is missing or invisible`);
  return point;
}

async function connectByDrag(cdp, kind, fromNodeId, fromHandleId, toNodeId, toHandleId) {
  const from = await handleCenter(cdp, kind, fromNodeId, fromHandleId);
  const to = await handleCenter(cdp, kind, toNodeId, toHandleId);
  await cdp.drag(from, to, 12);
}

async function portEvidence(cdp, kind) {
  return cdp.evaluate(`(() => {
    const root = ${canvasRoot(kind)};
    if (!root) return null;
    const handles = Array.from(root.querySelectorAll('.vue-flow__handle'));
    return handles.map((h) => {
      const r = h.getBoundingClientRect();
      const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const style = getComputedStyle(h);
      return {
        nodeId: h.dataset.nodeid ?? null,
        handleId: h.dataset.handleid ?? null,
        width: Math.round(r.width),
        height: Math.round(r.height),
        hit: el === h || (el !== null && h.contains(el)),
        pointerEvents: style.pointerEvents,
        visibility: style.visibility,
      };
    });
  })()`);
}

async function edgeEvidence(cdp, kind) {
  return cdp.evaluate(`(() => {
    const root = ${canvasRoot(kind)};
    if (!root) return null;
    return Array.from(root.querySelectorAll('.vue-flow__edge')).map((edge) => {
      const path = edge.querySelector('.vue-flow__edge-path');
      if (!path) return { id: edge.dataset.id, path: false };
      const r = path.getBoundingClientRect();
      const style = getComputedStyle(path);
      return {
        id: edge.dataset.id,
        path: true,
        length: Math.round(path.getTotalLength()),
        bounds: { width: Math.round(r.width), height: Math.round(r.height) },
        stroke: style.stroke,
        opacity: style.opacity,
        markerEnd: style.markerEnd,
      };
    });
  })()`);
}

async function viewportTransform(cdp, kind) {
  return cdp.evaluate(`(() => {
    const e = ${canvasRoot(kind)}?.querySelector('.vue-flow__transformationpane');
    if (!e) return null;
    const m = new DOMMatrixReadOnly(getComputedStyle(e).transform);
    return { scale: m.a, x: m.e, y: m.f };
  })()`);
}

async function edgeInViewport(cdp, kind) {
  return cdp.evaluate(`(() => {
    const root = ${canvasRoot(kind)};
    if (!root) return null;
    const rb = root.getBoundingClientRect();
    const nodes = Array.from(root.querySelectorAll('.vue-flow__node')).map((n) => {
      const r = n.getBoundingClientRect();
      return {
        id: n.dataset.id,
        inside: r.left >= rb.left - 2 && r.right <= rb.right + 2 && r.top >= rb.top - 2 && r.bottom <= rb.bottom + 2,
      };
    });
    return { canvas: { width: Math.round(rb.width), height: Math.round(rb.height) }, nodes };
  })()`);
}

async function targetList(port) {
  return fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) }).then((response) => response.json());
}

/** 真实点击连线：取路径中点的屏幕坐标后派发鼠标事件。 */
async function clickEdgePath(cdp, kind, edgeId) {
  const point = await cdp.evaluate(`(() => {
    const edge = document.querySelector('.vue-flow[data-canvas="${kind}"] .vue-flow__edge[data-id="${edgeId}"]');
    const path = edge?.querySelector('.vue-flow__edge-path');
    if (!edge || !path) return null;
    const ctm = path.getScreenCTM();
    if (!ctm) return null;
    const length = path.getTotalLength();
    const p = path.getPointAtLength(length / 2);
    const screen = new DOMPoint(p.x, p.y).matrixTransform(ctm);
    return { x: screen.x, y: screen.y };
  })()`);
  ensure(point !== null, `edge path midpoint missing: ${kind}/${edgeId}`);
  await cdp.clickPoint(point.x, point.y);
}

/**
 * 选择框输入准备：设置 value 并派发 change 事件，与 typeInto 的输入准备同级；
 * 后续提交仍由生产界面的 change 处理器发出编辑命令。
 */
async function setSelectValue(cdp, expression, value) {
  await cdp.waitFor(`(() => { const e = ${expression}; return !!e && e.disabled !== true && (${VISIBLE})(e); })()`, 8_000, 'visible select');
  const applied = await cdp.evaluate(`(() => {
    const e = ${expression};
    if (!e) throw new Error('select target missing');
    e.value = ${JSON.stringify(value)};
    e.dispatchEvent(new Event('change', { bubbles: true }));
    return e.value;
  })()`);
  ensure(applied === value, `select value not applied: expected ${value}, got ${applied}`);
}

async function nativeWindows(child) {
  const result = await native(['-Action', 'windows', '-RootPid', String(child.pid)]);
  ensure(result.ok === true, `native window enumeration failed: ${JSON.stringify(result)}`);
  return result.windows;
}

async function waitNativeWindowVisible(child, title, visible, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    if (!childAlive(child)) break;
    try {
      const windows = await nativeWindows(child);
      last = windows;
      const matches = windows.filter((window) => window.title === title);
      if (matches.length === 1 && matches[0].visible === visible) return windows;
    } catch {
      // 窗口枚举可能恰逢销毁。
    }
    await sleep(150);
  }
  throw new Error(`timed out waiting for native window ${title} visible=${visible}; last=${JSON.stringify(last)}`);
}

async function resizeNative(child, title, width, height) {
  const result = await native(['-Action', 'resize-window', '-RootPid', String(child.pid), '-WindowTitle', title, '-Width', String(width), '-Height', String(height)]);
  ensure(result.ok === true, `native resize failed: ${JSON.stringify(result)}`);
  return result;
}

async function main() {
  await fs.access(binary).catch(() => {
    throw new Error(`missing host binary: ${binary}\nrun: cargo build -p moe-buddy-tauri --locked`);
  });
  await fs.access(distIndex).catch(() => {
    throw new Error(`missing frontend dist: ${distIndex}\nrun: npm run build (in apps/moe-buddy-tauri)`);
  });
  await fs.access(nativeWindowScript).catch(() => {
    throw new Error(`missing native window helper: ${nativeWindowScript}`);
  });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runRoot = path.join(outputRoot, stamp);
  const dataDir = path.join(runRoot, 'data');
  const profile = path.join(runRoot, 'profile');
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(profile, { recursive: true });

  const binaryBytes = await fs.readFile(binary);
  const distBytes = await fs.readFile(distIndex);
  const binaryStat = await fs.stat(binary);
  const source = {
    head: git(['rev-parse', 'HEAD']),
    status: git(['status', '--porcelain']),
    binary: {
      path: path.relative(workspaceRoot, binary).replaceAll('\\', '/'),
      bytes: binaryBytes.byteLength,
      sha256: sha256(binaryBytes),
      modifiedAt: binaryStat.mtime.toISOString(),
    },
    frontendDist: {
      path: path.relative(workspaceRoot, distIndex).replaceAll('\\', '/'),
      sha256: sha256(distBytes),
    },
  };
  // 只记录源版本；工作区有其他未提交改动时给出警告，不阻断领队重跑。
  const statusLines = source.status === '' ? [] : source.status.split('\n');
  const onlySmokeChanged = statusLines.every((line) => /workbench-smoke\.mjs$/.test(line.trim()));
  if (!onlySmokeChanged) {
    RUN.warnings.push({
      worktree: source.status,
      note: '工作区含本次 smoke 之外未提交改动；报告中的二进制与前端哈希仍对应当前工作区构建产物。',
    });
  }

  const port = await freePort();
  const result = {
    startedAt: new Date().toISOString(),
    status: 'failed',
    source,
    binary: path.relative(workspaceRoot, binary).replaceAll('\\', '/'),
    runRoot: path.relative(workspaceRoot, runRoot).replaceAll('\\', '/'),
    dataDir: path.relative(workspaceRoot, dataDir).replaceAll('\\', '/'),
    profile: path.relative(workspaceRoot, profile).replaceAll('\\', '/'),
    cdpPort: port,
    checks: RUN.checks,
    screenshots: [],
    warnings: RUN.warnings,
    knownIssues: [],
    assumptions: [
      '工作台窗口按当前 src-tauri/tauri.conf.json 的 workbench label 和标题识别；主窗标题为 “Moe Buddy”。',
      '仅使用显式临时 --data-dir 与 WEBVIEW2_USER_DATA_FOLDER；未配置或调用外部模型，CDP 仅使用本机回环。',
      '通过 CDP 派发的是真实浏览器输入事件；清空输入框内容只是输入准备，编辑命令仍由生产界面事件处理器发出。',
      '条件表单的“条件类型”下拉以设置 value + change 事件做输入准备（与文本输入准备同级），名称/比较值/提交均为真实点击与按键；不直接改编辑器内部对象。',
      '跨窗隐私专项从实际 workbench WebView 注册 Any 监听并调用受限 IPC；合成聊天草稿只在 main 经原受信命令写入后恢复。',
    ],
    cleanup: {},
  };

  let child;
  let mainCdp;
  let wbCdp;
  let fatal;
  const logs = [];

  const screenshot = async (name) => {
    if (!wbCdp) return null;
    const relative = path.join(path.relative(workspaceRoot, runRoot), name).replaceAll('\\', '/');
    try {
      await wbCdp.screenshot(path.join(runRoot, name));
      result.screenshots.push(relative);
      return relative;
    } catch (error) {
      RUN.warnings.push({ screenshot: relative, error: error.message });
      return null;
    }
  };

  try {
    child = spawn(binary, ['--data-dir', dataDir], {
      env: {
        ...process.env,
        LOCALAPPDATA: dataDir,
        WEBVIEW2_USER_DATA_FOLDER: profile,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-allow-origins=*`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => logs.push(`stdout: ${chunk.toString()}`));
    child.stderr.on('data', (chunk) => logs.push(`stderr: ${chunk.toString()}`));
    await new Promise((resolve, reject) => {
      if (child.pid !== undefined) return resolve();
      child.once('spawn', resolve);
      child.once('error', reject);
      setTimeout(() => reject(new Error('host spawn timed out')), 10_000);
    });
    result.pid = child.pid;

    mainCdp = await CdpClient.connect(port, 'main', 'main');
    await mainCdp.send('Page.enable');
    await mainCdp.waitFor('window.__TAURI_INTERNALS__ !== undefined', 20_000, 'Tauri bridge');
    await mainCdp.waitFor(`document.querySelector('.rail-btn[data-scope="studio"]') !== null`, 30_000, 'v2 studio navigation');
    result.screen = await mainCdp.evaluate('({ width: screen.availWidth, height: screen.availHeight, dpr: devicePixelRatio })');

    await mainCdp.clickElement('.rail-btn[data-scope="studio"]');
    await mainCdp.waitFor(`document.querySelector('[data-page-view="studio"]')?.hidden === false`, 8_000, 'studio entry page');

    await check('window.workbench-starts-hidden', '应用启动时工作台窗口存在但不可见', async () => {
      const windows = await nativeWindows(child);
      const matches = windows.filter((window) => window.title === WORKBENCH_WINDOW_TITLE);
      ensure(matches.length === 1, `expected exactly one workbench native window, got ${JSON.stringify(windows)}`);
      ensure(matches[0].visible === false, 'workbench window is visible before the open button is used', matches[0]);
      return { windows };
    });

    await check('window.open-from-main-button', '从新版主窗工作台入口显示并聚焦唯一工作台窗口', async () => {
      await mainCdp.clickElement('[data-action="open-workbench"]');
      await waitNativeWindowVisible(child, WORKBENCH_WINDOW_TITLE, true);
      wbCdp = await CdpClient.connect(port, 'workbench', 'workbench');
      await wbCdp.send('Page.enable');
      await wbCdp.waitFor('window.__TAURI_INTERNALS__ !== undefined', 20_000, 'workbench Tauri bridge');
      await wbCdp.waitFor(`document.querySelector('.wb-root') !== null`, 20_000, 'workbench root');
      await wbCdp.waitFor(`document.visibilityState === 'visible'`, 10_000, 'workbench document visible');
      await wbCdp.waitFor(`${statusTextExpr} !== '尚未读取工作台状态'`, 15_000, 'workbench host state');
      const page = await wbCdp.evaluate(`({
        timeOrigin: performance.timeOrigin,
        title: document.title,
        window: document.documentElement.dataset.window,
        status: ${statusTextExpr},
        hasFocus: document.hasFocus(),
        innerWidth,
        innerHeight,
      })`);
      result.workbenchStart = { targetId: wbCdp.target.id, ...page };
      await screenshot('01-workbench-opened.png');
      return { targetId: wbCdp.target.id, page };
    });

    await check('window.repeat-open-single-instance', '重复点击打开按钮仍聚焦同一工作台，不产生第二个窗口或页面', async () => {
      const beforeTargets = (await targetList(port)).filter((entry) => entry.type === 'page');
      const before = await wbCdp.evaluate('({ timeOrigin: performance.timeOrigin, visibility: document.visibilityState })');
      await mainCdp.waitFor(`document.querySelector('[data-action="open-workbench"]')?.disabled === false`, 8_000, 'open button re-enabled');
      await mainCdp.clickElement('[data-action="open-workbench"]');
      await sleep(800);
      const windows = await waitNativeWindowVisible(child, WORKBENCH_WINDOW_TITLE, true);
      const workbenchWindows = windows.filter((window) => window.title === WORKBENCH_WINDOW_TITLE);
      ensure(workbenchWindows.length === 1, `repeated open created ${workbenchWindows.length} workbench windows`, windows);
      const afterTargets = (await targetList(port)).filter((entry) => entry.type === 'page');
      const after = await wbCdp.evaluate('({ timeOrigin: performance.timeOrigin, visibility: document.visibilityState, focus: document.hasFocus() })');
      ensure(after.timeOrigin === before.timeOrigin, 'workbench page reloaded instead of focusing the existing instance');
      ensure(after.visibility === 'visible', 'workbench is not visible after the repeated open');
      ensure(afterTargets.length === beforeTargets.length, 'repeated open changed the number of CDP page targets');
      result.repeatOpen = { targetId: wbCdp.target.id, before, after, pageTargets: afterTargets.length, focus: after.focus };
      return result.repeatOpen;
    });

    await check('workbench.react-local-entry-and-read-only-view', 'React iframe 使用打包本地资源；查看不置脏', async () => {
      await wbCdp.waitFor(`document.querySelector('.wbs-frame')?.contentWindow.location.href.includes('/workbench/index.html?desktop=1')`, 15_000, 'local React iframe URL');
      const evidence = await wbCdp.evaluate(`(() => {
        const frame = document.querySelector('.wbs-frame');
        const doc = frame?.contentDocument;
        if (!doc) return null;
        return { url: frame.contentWindow.location.href, root: !!doc.querySelector('.wb-app'),
          scripts: Array.from(doc.scripts).map((item) => item.src).filter(Boolean),
          remote: performance.getEntriesByType('resource').map((item) => item.name).filter((name) => /^https?:/i.test(name) && !name.startsWith('http://tauri.localhost/') && !name.startsWith('http://ipc.localhost/')) };
      })()`);
      ensure(evidence?.root && evidence.url === 'http://tauri.localhost/workbench/index.html?desktop=1', 'React iframe did not load from expected local URL', evidence);
      ensure(evidence.remote.length === 0, 'React workbench requested remote resources', evidence.remote);
      ensure(evidence.scripts.length > 0 && evidence.scripts.every((src) => src.startsWith('http://tauri.localhost/workbench/assets/')), 'React JS is not packaged under the local workbench path', evidence.scripts);
      const state = await wbCdp.evaluate(`window.__TAURI_INTERNALS__.invoke('prototype_workbench_project', { command: { type: 'state' } })`);
      ensure(state.state.dirty === false, 'opening and inspecting React canvas dirtied the host project', state.state);
      return { ...evidence, state: state.state };
    });

    await check('workbench.react-real-edit-cancel-retains-draft', 'React 画布鼠标键盘操作触发编辑；原生保存取消保留草稿', async () => {
      const frame = await wbCdp.evaluate(`(() => { const f=document.querySelector('.wbs-frame'); const d=f?.contentDocument; const e=d?.querySelector('.wb-canvas-area .overflow-hidden'); if (!e) return null; const r=e.getBoundingClientRect(); const fr=f.getBoundingClientRect(); return {x:fr.left+r.left+r.width*.55,y:fr.top+r.top+r.height*.55,width:r.width,height:r.height,selector:e.className}; })()`);
      ensure(frame && frame.width > 100 && frame.height > 100, 'React canvas bounds unavailable', frame);
      const before = await wbCdp.evaluate(reactNodeCount);
      await rightClick(wbCdp, frame.x, frame.y);
      await sleep(300);
      const contextEvidence = await wbCdp.evaluate(`(() => { const f=document.querySelector('.wbs-frame'); const d=f?.contentDocument; return { menu:!!d?.querySelector('[data-workbench-menu]'), hit:d?.elementFromPoint(${frame.x} - f.getBoundingClientRect().left, ${frame.y} - f.getBoundingClientRect().top)?.className ?? null, canvas:d?.querySelector('.wb-canvas-area .overflow-hidden')?.getBoundingClientRect().toJSON() ?? null, iframe:f?.getBoundingClientRect().toJSON() ?? null }; })()`);
      ensure(contextEvidence.menu, 'React canvas right-click did not open its menu', { ...contextEvidence, target: frame });
      const menuRect = await wbCdp.evaluate(`(() => { const f=document.querySelector('.wbs-frame'); const n=f.contentDocument.querySelector('[data-workbench-menu]'); if(!n)return null; const e=Array.from(n.querySelectorAll('button')).find((x)=>x.textContent.includes('添加文本')); if(!e)return null; const b=e.getBoundingClientRect(), fr=f.getBoundingClientRect(); return {x:fr.left+b.left+b.width/2,y:fr.top+b.top+b.height/2}; })()`);
      ensure(menuRect, 'React add text menu item missing');
      await wbCdp.clickPoint(menuRect.x, menuRect.y);
      await wbCdp.waitFor(`${reactNodeCount} > ${before}`, 8_000, 'React text node added through context menu');
      const textNode = await wbCdp.evaluate(reactEval(`querySelector('[data-node-id] [contenteditable="true"]') !== null`));
      if (textNode) {
        const editRect = await wbCdp.evaluate(`(() => { const f=document.querySelector('.wbs-frame'); const e=f.contentDocument.querySelector('[data-node-id] [contenteditable="true"]'); if(!e)return null; const r=e.getBoundingClientRect(),fr=f.getBoundingClientRect(); return {x:fr.left+r.left+r.width/2,y:fr.top+r.top+r.height/2}; })()`);
        await wbCdp.clickPoint(editRect.x, editRect.y);
        await wbCdp.send('Input.insertText', { text: 'synthetic smoke draft' });
      }
      await clickReactButton(wbCdp, '保存');
      const dialog = await driveSaveDialog('cancel', child.pid);
      await sleep(500);
      const state = await wbCdp.evaluate(`window.__TAURI_INTERNALS__.invoke('prototype_workbench_project', { command: { type: 'state' } })`);
      const after = await wbCdp.evaluate(reactNodeCount);
      ensure(state.state.dirty === true && after >= before, 'native save cancellation cleared or lost React draft', { state: state.state, before, after });
      const projectPath = path.join(runRoot, 'react-native-save.moe-workbench.json');
      await clickReactButton(wbCdp, '保存');
      const saveDialog = await driveSaveDialog('save', child.pid, projectPath);
      await wbCdp.waitFor(`window.__TAURI_INTERNALS__.invoke('prototype_workbench_project', { command: { type: 'state' } }).then((reply) => reply.state.dirty === false)`, 20_000, 'native project save receipt');
      const savedBytes = await fs.readFile(projectPath).catch(async (error) => {
        const entries = await fs.readdir(runRoot, { withFileTypes: true });
        const actualState = await wbCdp.evaluate(`window.__TAURI_INTERNALS__.invoke('prototype_workbench_project', { command: { type: 'state' } })`);
        throw new CheckFailure(`native save target was not created: ${error.message}`, { target: projectPath, dialog: saveDialog, state: actualState.state, entries: entries.map((entry) => entry.name) });
      });
      const savedProject = JSON.parse(savedBytes.toString('utf8'));
      ensure(savedProject.format === 'moe-buddy-workbench-project' && Array.isArray(savedProject.nodes) && savedProject.nodes.length >= after, 'native save target does not contain the edited project', { format: savedProject.format, nodes: savedProject.nodes?.length });
      const savedState = await wbCdp.evaluate(`window.__TAURI_INTERNALS__.invoke('prototype_workbench_project', { command: { type: 'state' } })`);
      return { dialog, saveDialog, before, after, state: state.state, savedState: savedState.state, fileBytes: savedBytes.byteLength, fileNodes: savedProject.nodes.length };
    });

    await check('privacy.workbench-cannot-read-business-snapshots', '工作台通用事件仅收到无正文通知，完整快照读取被拒绝', async () => {
      await wbCdp.evaluate(`(async () => {
        window.__snapshotProbe = [];
        window.__snapshotProbeIds = [];
        for (const eventName of ['prototype://snapshot', 'prototype://snapshot-bubble', 'prototype://snapshot-menu']) {
          const callback = window.__TAURI_INTERNALS__.transformCallback((event) => window.__snapshotProbe.push({ eventName, value: event.payload }));
          const eventId = await window.__TAURI_INTERNALS__.invoke('plugin:event|listen', {
            event: eventName, target: { kind: 'Any' }, handler: callback,
          });
          window.__snapshotProbeIds.push({ event: eventName, eventId });
        }
      })()`);
      try {
        const denied = await wbCdp.evaluate(`(async () => {
          try {
            const reply = await window.__TAURI_INTERNALS__.invoke('prototype_snapshot');
            return reply.snapshot === null && reply.error?.code === 'command_source';
          }
          catch (error) { return String(error).includes('snapshot is not available to this window'); }
        })()`);
        ensure(denied, 'workbench read a main-only business snapshot');
        // 本项直接检查 IPC 的跨窗权限；画布交互另由真实按钮/输入手势验证。
        await mainCdp.evaluate(`(async () => {
          const snapshot = (await window.__TAURI_INTERNALS__.invoke('prototype_snapshot')).snapshot;
          window.__privacyDraft = snapshot.chat.draft;
          const reply = await window.__TAURI_INTERNALS__.invoke('prototype_dispatch', {
            command: { kind: 'set_draft', text: 'synthetic workbench privacy probe',
              expectedSessionId: snapshot.activeSessionId, expectedSessionsRevision: snapshot.sessionsRevision },
            context: { expectedBuddyId: snapshot.activeBuddyId, expectedBuddiesRevision: snapshot.buddiesRevision },
          });
          if (reply.error) throw new Error('synthetic draft refused');
        })()`);
        await mainCdp.waitFor(`window.__TAURI_INTERNALS__.invoke('prototype_snapshot').then((reply) => reply.snapshot.chat.draft === 'synthetic workbench privacy probe')`, 8_000, 'main synthetic draft');
        await wbCdp.waitFor('new Set(window.__snapshotProbe.map(item => item.eventName)).size === 3', 8_000, 'three snapshot invalidations received by Any listener');
        const evidence = await wbCdp.evaluate(`({
          count: window.__snapshotProbe.length,
          events: [...new Set(window.__snapshotProbe.map(item => item.eventName))],
          safe: window.__snapshotProbe.every(({ value }) => value && Object.keys(value).length === 1
            && Object.keys(value)[0] === 'revision' && Number.isSafeInteger(value.revision) && value.revision > 0),
          fields: [...new Set(window.__snapshotProbe.flatMap(({ value }) => Object.keys(value)))],
        })`);
        ensure(evidence.safe, 'snapshot event contains fields beyond its revision', evidence);
        return { denied, ...evidence };
      } finally {
        await mainCdp.evaluate(`(async () => {
          const snapshot = (await window.__TAURI_INTERNALS__.invoke('prototype_snapshot')).snapshot;
          const reply = await window.__TAURI_INTERNALS__.invoke('prototype_dispatch', {
            command: { kind: 'set_draft', text: window.__privacyDraft ?? '',
              expectedSessionId: snapshot.activeSessionId, expectedSessionsRevision: snapshot.sessionsRevision },
            context: { expectedBuddyId: snapshot.activeBuddyId, expectedBuddiesRevision: snapshot.buddiesRevision },
          });
          if (reply.error) throw new Error('synthetic draft cleanup refused');
        })()`);
        await wbCdp.evaluate(`Promise.all(window.__snapshotProbeIds.map(item => window.__TAURI_INTERNALS__.invoke('plugin:event|unlisten', item)))`);
        await mainCdp.clickElement('[data-action="open-workbench"]');
      }
    });

    await check('shell.switch-to-animation-before-legacy-suite', '切换到动画编排页后运行原 Vue 动画/生成画布专项', async () => {
      await wbCdp.clickElement('[data-workbench-page="animation"]');
      await wbCdp.waitFor(`document.querySelector('[data-workbench-page="animation"]')?.getAttribute('aria-current') === 'page'`, 5_000, 'animation page selected');
      ensure(await wbCdp.evaluate(`document.querySelector('.wbs-animation .wb-root') !== null`), 'legacy animation editor did not mount on animation page');
      return { activePage: 'animation' };
    });

    await check('canvas.two-tabs-present', '动画编排与素材生成两个画布入口和计数存在', async () => {
      const tabs = await wbCdp.evaluate(`Array.from(document.querySelectorAll('.wb-tabs .wb-tab')).map((n) => ({
        label: n.textContent.replace(/\\s+/g, ' ').trim(),
        selected: n.getAttribute('aria-selected'),
        count: n.querySelector('.wb-tab-count')?.textContent.trim() ?? null,
      }))`);
      ensure(tabs.length === 2, `expected two canvas tabs, got ${JSON.stringify(tabs)}`);
      ensure(/动画编排/.test(tabs[0].label) && /素材生成/.test(tabs[1].label), `unexpected tab labels: ${JSON.stringify(tabs)}`);
      ensure(tabs[0].selected === 'true', `animation tab not active initially: ${JSON.stringify(tabs)}`);
      ensure(await wbCdp.evaluate(`document.querySelectorAll('.vue-flow[data-canvas]').length === 2`), 'expected two mounted Vue Flow canvases');
      return { tabs };
    });

    const panelButton = (label) => `Array.from(document.querySelectorAll('.wb-header-actions .wb-tool')).find((n) => n.textContent.trim() === ${JSON.stringify(label)})`;

    /* -------- 画布右键菜单：在干净画布上先验证，再交回原有节点库流程 -------- */

    await check('menu.library-collapsed-by-default', '左侧节点库默认收起，顶栏按钮可开合且模板入口保留', async () => {
      ensure(await wbCdp.evaluate(`(${panelButton('节点库')})?.getAttribute('aria-pressed')`) === 'false',
        'library panel is not collapsed by default');
      ensure(await wbCdp.evaluate(`document.querySelector('.wb-library')?.offsetWidth === 0`),
        'library panel is visible without touching the header button');
      await wbCdp.clickElement(panelButton('节点库'));
      await wbCdp.waitFor(`document.querySelector('.wb-library')?.offsetWidth > 0`, 5_000, 'library opened from header');
      ensure(await wbCdp.evaluate(`Array.from(document.querySelectorAll('.wb-library .wb-library-item'))
        .some((n) => (n.querySelector('strong')?.textContent ?? '').includes('示例模板'))`),
        'original template entry missing from the library');
      await wbCdp.clickElement(panelButton('节点库'));
      await wbCdp.waitFor(`document.querySelector('.wb-library')?.offsetWidth === 0`, 5_000, 'library closed again');
      return { defaultCollapsed: true, templateEntryPreserved: true };
    });

    await check('menu.open-esc-close-not-dirty', '空白画布右键打开菜单，Esc 关闭，开关不产生编辑或 dirty', async () => {
      ensure(await wbCdp.evaluate(statusTextExpr) === '没有未清空的编辑 · 应用退出正常',
        `unexpected status before menu checks: ${await wbCdp.evaluate(statusTextExpr)}`);
      const rect = await canvasRect(wbCdp, 'animation');
      await rightClick(wbCdp, rect.x + rect.width / 2, rect.y + rect.height / 2);
      await wbCdp.waitFor(`${ctxMenuExpr} !== null`, 5_000, 'context menu opened');
      ensure(await wbCdp.evaluate(`(${ctxExpandExpr}) !== null`), '「添加节点」item missing at first level');
      ensure(await wbCdp.evaluate(`document.querySelectorAll('.wb-ctx .wb-ctx-node').length`) === 0,
        'submenu should stay closed until 「添加节点」 is expanded');
      ensure(await wbCdp.evaluate(`(${ctxExpandExpr})?.getAttribute('aria-expanded')`) === 'false',
        'expand item should report collapsed state');
      await pressKey(wbCdp, 'Escape', 'Escape', 27);
      await wbCdp.waitFor(`${ctxMenuExpr} === null`, 5_000, 'context menu closed by Escape');
      ensure(await wbCdp.evaluate(nodeCountExpr('animation')) === 0, 'menu open/close added nodes');
      ensure(await wbCdp.evaluate(statusTextExpr) === '没有未清空的编辑 · 应用退出正常',
        'menu open/close changed the host dirty status');
      return { opened: true, closedBy: 'Escape', dirty: false };
    });

    await check('menu.right-click-add-at-trigger', '右键「添加节点」只列当前图分类，节点落在触发点换算坐标', async () => {
      const rect = await canvasRect(wbCdp, 'animation');
      const transform = await flowTransform(wbCdp, 'animation');
      const trigger = { x: rect.x + 180, y: rect.y + 140 };
      await rightClick(wbCdp, trigger.x, trigger.y);
      await wbCdp.waitFor(`${ctxMenuExpr} !== null`, 5_000, 'context menu opened');
      await wbCdp.clickElement(ctxExpandExpr);
      await wbCdp.waitFor(`document.querySelectorAll('.wb-ctx .wb-ctx-node').length > 0`, 5_000, 'submenu expanded');
      const groups = await wbCdp.evaluate(ctxGroupListExpr);
      const labels = await wbCdp.evaluate(ctxLabelListExpr);
      ensure(groups.length > 0 && groups.every((group) => ['播放', '时序'].includes(group)),
        `animation menu shows foreign categories: ${JSON.stringify(groups)}`);
      ensure(labels.includes('动画片段') && labels.includes('完成终点'),
        `animation menu misses animation nodes: ${JSON.stringify(labels)}`);
      ensure(!labels.some((label) => ['图像生成', '提示词', '去背'].includes(label)),
        `animation menu leaks generation nodes: ${JSON.stringify(labels)}`);
      await screenshot('13-context-menu-animation.png');
      await wbCdp.clickElement(ctxNodeItemExpr('动画片段'));
      await wbCdp.waitFor(`${nodeCountExpr('animation')} === 1`, 15_000, 'node added at trigger');
      const drop = await ensureDropPointMatchesTrigger(wbCdp, 'animation', trigger, transform);
      const problems = await wbCdp.evaluate(visibleProblemExpr);
      ensure(problems.length === 0, `visible edit problem after menu add: ${problems.join(' | ')}`);
      ensure(await wbCdp.evaluate(statusTextExpr) === '有未清空的编辑 · 应用退出正常',
        'real menu add should mark dirty via the normal edit path');
      await wbCdp.clickElement(toolbarButtonExpr('撤销'));
      await wbCdp.waitFor(`${nodeCountExpr('animation')} === 0`, 10_000, 'menu add undone');
      return { groups, labels, drop };
    });

    await check('menu.pan-zoom-converted-drop', '平移缩放后右键添加仍落在触发点对应的画布坐标', async () => {
      const rect = await canvasRect(wbCdp, 'animation');
      await wbCdp.wheel(rect.x + rect.width / 2, rect.y + rect.height / 2, 300);
      await sleep(500);
      const before = await viewportTransform(wbCdp, 'animation');
      await wbCdp.drag(
        { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
        { x: rect.x + rect.width / 2 + 110, y: rect.y + rect.height / 2 + 70 },
      );
      await sleep(600);
      const panned = await viewportTransform(wbCdp, 'animation');
      ensure(before.scale < 0.999, `wheel did not zoom out: ${JSON.stringify(before)}`);
      ensure(Math.abs(panned.x - before.x) > 30 || Math.abs(panned.y - before.y) > 30,
        `drag did not pan the canvas: ${JSON.stringify({ before, panned })}`);
      const trigger = { x: rect.x + rect.width * 0.3, y: rect.y + rect.height * 0.35 };
      const transform = await flowTransform(wbCdp, 'animation');
      await rightClick(wbCdp, trigger.x, trigger.y);
      await wbCdp.waitFor(`${ctxMenuExpr} !== null`, 5_000, 'context menu after pan/zoom');
      await wbCdp.clickElement(ctxExpandExpr);
      await wbCdp.waitFor(`document.querySelectorAll('.wb-ctx .wb-ctx-node').length > 0`, 5_000, 'submenu expanded');
      await screenshot('14-context-menu-pan-zoom.png');
      await wbCdp.clickElement(ctxNodeItemExpr('完成终点'));
      await wbCdp.waitFor(`${nodeCountExpr('animation')} === 1`, 15_000, 'node added after pan/zoom');
      const drop = await ensureDropPointMatchesTrigger(wbCdp, 'animation', trigger, transform);
      await wbCdp.clickElement(toolbarButtonExpr('撤销'));
      await wbCdp.waitFor(`${nodeCountExpr('animation')} === 0`, 10_000, 'menu add undone');
      return { viewport: panned, drop };
    });

    await check('menu.generation-filter-and-add', '素材生成画布的菜单过滤动画节点并同样按触发点落位', async () => {
      await wbCdp.clickElement(tabExpr('素材生成'));
      await wbCdp.waitFor(`document.querySelector('.wb-tabs .wb-tab[aria-selected="true"]')?.textContent.includes('素材生成')`, 5_000, 'generation tab active');
      const rect = await canvasRect(wbCdp, 'generation');
      const transform = await flowTransform(wbCdp, 'generation');
      const trigger = { x: rect.x + 160, y: rect.y + 120 };
      await rightClick(wbCdp, trigger.x, trigger.y);
      await wbCdp.waitFor(`${ctxMenuExpr} !== null`, 5_000, 'context menu on generation canvas');
      await wbCdp.clickElement(ctxExpandExpr);
      await wbCdp.waitFor(`document.querySelectorAll('.wb-ctx .wb-ctx-node').length > 0`, 5_000, 'submenu expanded');
      const groups = await wbCdp.evaluate(ctxGroupListExpr);
      const labels = await wbCdp.evaluate(ctxLabelListExpr);
      ensure(groups.every((group) => !['播放', '时序'].includes(group)),
        `generation menu leaks animation categories: ${JSON.stringify(groups)}`);
      ensure(labels.includes('图像生成') && !labels.includes('动画片段') && !labels.includes('完成终点'),
        `generation menu content wrong: ${JSON.stringify(labels)}`);
      await screenshot('15-context-menu-generation.png');
      await wbCdp.clickElement(ctxNodeItemExpr('图像生成'));
      await wbCdp.waitFor(`${nodeCountExpr('generation')} === 1`, 15_000, 'generation node added at trigger');
      const drop = await ensureDropPointMatchesTrigger(wbCdp, 'generation', trigger, transform);
      await wbCdp.clickElement(toolbarButtonExpr('撤销'));
      await wbCdp.waitFor(`${nodeCountExpr('generation')} === 0`, 10_000, 'generation menu add undone');
      return { groups, labels, drop };
    });

    await check('menu.outside-click-and-switch-close', '点外部与切图都会关闭菜单，旧意图不向另一张图添加', async () => {
      const rect = await canvasRect(wbCdp, 'generation');
      await rightClick(wbCdp, rect.x + 60, rect.y + 60);
      await wbCdp.waitFor(`${ctxMenuExpr} !== null`, 5_000, 'context menu for outside click');
      await wbCdp.clickPoint(rect.x + rect.width - 40, rect.y + rect.height - 40);
      await wbCdp.waitFor(`${ctxMenuExpr} === null`, 5_000, 'context menu closed by outside click');
      ensure(await wbCdp.evaluate(nodeCountExpr('generation')) === 0, 'outside click added a node');

      await wbCdp.clickElement(tabExpr('动画编排'));
      await wbCdp.waitFor(`document.querySelector('.wb-tabs .wb-tab[aria-selected="true"]')?.textContent.includes('动画编排')`, 5_000, 'animation tab active');
      const animRect = await canvasRect(wbCdp, 'animation');
      await rightClick(wbCdp, animRect.x + 100, animRect.y + 100);
      await wbCdp.waitFor(`${ctxMenuExpr} !== null`, 5_000, 'context menu before switch');
      await wbCdp.clickElement(ctxExpandExpr);
      await wbCdp.waitFor(`document.querySelectorAll('.wb-ctx .wb-ctx-node').length > 0`, 5_000, 'submenu expanded before switch');
      await wbCdp.clickElement(tabExpr('素材生成'));
      await wbCdp.waitFor(`${ctxMenuExpr} === null`, 5_000, 'context menu closed by canvas switch');
      ensure(await wbCdp.evaluate(nodeCountExpr('generation')) === 0, 'stale menu intent added to the other canvas');
      await wbCdp.clickElement(tabExpr('动画编排'));
      await wbCdp.waitFor(`document.querySelector('.wb-tabs .wb-tab[aria-selected="true"]')?.textContent.includes('动画编排')`, 5_000, 'animation tab restored');
      return { outsideClosed: true, switchClosed: true };
    });

    await check('menu.keyboard-open-and-select', '画布焦点下 Shift+F10/菜单键打开菜单并键盘选择添加，焦点回到画布', async () => {
      const rect = await canvasRect(wbCdp, 'animation');
      const transform = await flowTransform(wbCdp, 'animation');
      await wbCdp.clickPoint(rect.x + rect.width - 40, rect.y + rect.height - 40);
      ensure(await wbCdp.evaluate(`document.activeElement?.classList.contains('wb-flow-wrap')`) === true,
        'canvas wrapper did not take focus after a pane click');
      await pressKey(wbCdp, 'F10', 'F10', 121, 8);
      await wbCdp.waitFor(`${ctxMenuExpr} !== null`, 5_000, 'context menu opened by Shift+F10');
      await pressKey(wbCdp, 'ArrowRight', 'ArrowRight', 39);
      await wbCdp.waitFor(`document.querySelectorAll('.wb-ctx .wb-ctx-node').length > 0`, 5_000, 'submenu opened by ArrowRight');
      await pressKey(wbCdp, 'ArrowLeft', 'ArrowLeft', 37);
      await wbCdp.waitFor(`document.activeElement === document.querySelector('.wb-ctx-col > .wb-ctx-item') && document.querySelector('.wb-ctx-sub') === null`, 5_000, 'ArrowLeft restores parent menu focus');
      await pressKey(wbCdp, 'ArrowRight', 'ArrowRight', 39);
      await wbCdp.waitFor(`document.querySelectorAll('.wb-ctx .wb-ctx-node').length > 0`, 5_000, 'submenu reopens after ArrowLeft');
      await pressKey(wbCdp, 'ArrowDown', 'ArrowDown', 40);
      ensure(await wbCdp.evaluate(`document.activeElement?.classList.contains('wb-ctx-node')`) === true,
        'ArrowDown did not focus a node item');
      await screenshot('16-context-menu-keyboard.png');
      await pressKey(wbCdp, 'Enter', 'Enter', 13, 0, '\r');
      await wbCdp.waitFor(`${nodeCountExpr('animation')} === 1`, 15_000, 'node added via keyboard selection');
      const wrapper = await wbCdp.evaluate(`(() => {
        const r = document.querySelector('.vue-flow[data-canvas="animation"]')?.getBoundingClientRect();
        return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
      })()`);
      ensure(wrapper !== null, 'canvas rect missing for keyboard anchor');
      const drop = await ensureDropPointMatchesTrigger(wbCdp, 'animation', wrapper, transform, 3);
      ensure(await wbCdp.evaluate(`${ctxMenuExpr} === null`) === true, 'menu stayed open after keyboard add');
      ensure(await wbCdp.evaluate(`document.activeElement?.classList.contains('wb-flow-wrap')`) === true,
        'focus did not return to the canvas after closing');

      await pressKey(wbCdp, 'ContextMenu', 'ContextMenu', 93);
      await wbCdp.waitFor(`${ctxMenuExpr} !== null`, 5_000, 'context menu opened by menu key');
      await pressKey(wbCdp, 'Escape', 'Escape', 27);
      await wbCdp.waitFor(`${ctxMenuExpr} === null`, 5_000, 'context menu closed by Escape');
      await wbCdp.clickElement(toolbarButtonExpr('撤销'));
      await wbCdp.waitFor(`${nodeCountExpr('animation')} === 0`, 10_000, 'keyboard add undone');
      return { drop };
    });

    async function ensurePanelOpen(label) {
      const pressed = await wbCdp.evaluate(`(${panelButton(label)})?.getAttribute('aria-pressed')`);
      if (pressed !== 'true') await wbCdp.clickElement(panelButton(label));
      await wbCdp.waitFor(`(${panelButton(label)})?.getAttribute('aria-pressed') === 'true'`, 5_000, `${label} panel open`);
    }

    let animationTemplateIds = null;
    let libraryNodeId = null;

    await check('canvas.add-real-nodes', '通过模板与节点库按钮添加真实节点并渲染到画布', async () => {
      await ensurePanelOpen('节点库');
      await ensurePanelOpen('属性');
      await wbCdp.clickElement(libraryButtonExpr('示例模板：起手 / 循环 / 收尾'));
      await wbCdp.waitFor(`${nodeCountExpr('animation')} === 4`, 15_000, 'template nodes on animation canvas');
      await wbCdp.waitFor(`${edgeCountExpr('animation')} === 2`, 10_000, 'template edges on animation canvas');
      await wbCdp.waitFor(`${statusTextExpr}.includes('有未清空的编辑')`, 10_000, 'host dirty status after real edits');
      const template = await wbCdp.evaluate(`Array.from(document.querySelectorAll('.vue-flow[data-canvas="animation"] .vue-flow__node')).map((n) => {
        const m = /translate\\(([-\\d.]+)px, ?([-\\d.]+)px\\)/.exec(n.style.transform);
        return {
          id: n.dataset.id,
          x: m === null ? null : Number(m[1]),
          y: m === null ? null : Number(m[2]),
          title: n.querySelector('.wb-node-title')?.textContent.trim() ?? '',
        };
      })`);
      const loop = template.find((node) => node.x === 80 && node.y === 220);
      const finish = template.find((node) => node.x === 340 && node.y === 220);
      ensure(loop !== undefined && finish !== undefined, `template layout mismatch: ${JSON.stringify(template)}`);
      animationTemplateIds = { loop: loop.id, finish: finish.id, nodes: template };

      // 模板节点展开在四个位置；先真实点击“适应画布”让全部端口进入可视区。
      await wbCdp.clickElement(toolbarButtonExpr('适应画布'));
      await sleep(900);

      await wbCdp.clickElement(libraryButtonExpr('动画片段'));
      await wbCdp.waitFor(`${nodeCountExpr('animation')} === 5`, 15_000, 'library-added animation node');
      await wbCdp.clickElement(toolbarButtonExpr('适应画布'));
      await sleep(400);
      libraryNodeId = await wbCdp.evaluate(`(() => {
        const known = ${JSON.stringify(template.map((node) => node.id))};
        const n = Array.from(document.querySelectorAll('.vue-flow[data-canvas="animation"] .vue-flow__node'))
          .find((node) => !known.includes(node.dataset.id));
        return n?.dataset.id ?? null;
      })()`);
      ensure(libraryNodeId !== null, 'library-added node was not found in the DOM');
      const problems = await wbCdp.evaluate(visibleProblemExpr);
      ensure(problems.length === 0, `visible edit problem after adding nodes: ${problems.join(' | ')}`);
      return { template, libraryNodeId, nodeCount: await wbCdp.evaluate(nodeCountExpr('animation')) };
    });

    await check('canvas.mouse-drag-node', '用真实鼠标拖动节点并提交到草稿位置', async () => {
      const before = await nodeSnapshotById(wbCdp, 'animation', libraryNodeId);
      ensure(before !== null, 'library-added node missing before drag');
      const from = { x: before.rect.x + before.rect.width / 2, y: before.rect.y + before.rect.height / 2 };
      const hit = await wbCdp.evaluate(`document.elementFromPoint(${from.x}, ${from.y})?.closest('.vue-flow__node')?.dataset.id ?? null`);
      ensure(hit === libraryNodeId, `drag start would hit node ${hit}, expected ${libraryNodeId}`);

      await wbCdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, button: 'none', buttons: 0 });
      await wbCdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 });
      await sleep(150);
      const pressedClass = await wbCdp.evaluate(`${nodeByIdExpr('animation', libraryNodeId)}?.className ?? ''`);
      for (let index = 1; index <= 10; index += 1) {
        await wbCdp.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: from.x + 12 * index,
          y: from.y + 6 * index,
          button: 'left',
          buttons: 1,
        });
        await sleep(30);
      }
      const midClass = await wbCdp.evaluate(`${nodeByIdExpr('animation', libraryNodeId)}?.className ?? ''`);
      const midTransform = await wbCdp.evaluate(`${nodeByIdExpr('animation', libraryNodeId)}?.style.transform ?? ''`);
      await wbCdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x + 120, y: from.y + 60, button: 'left', buttons: 1 });
      await sleep(100);
      await wbCdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: from.x + 120, y: from.y + 60, button: 'left', buttons: 0, clickCount: 1 });
      await sleep(1_500);
      const after = await nodeSnapshotById(wbCdp, 'animation', libraryNodeId);
      if (after === null || after.rect.x - before.rect.x < 80 || after.rect.y - before.rect.y < 40) {
        throw new CheckFailure('mouse drag started but the node position was not committed to the draft', {
          before: before.rect,
          after: after?.rect ?? null,
          pressedClass,
          midClass,
          midTransform,
          hint: 'Vue Flow 结束拖动时发出的 position change 不带坐标；生产的 committedNodeMoves 直接读 change.position，move_node 因而从未发出。',
        });
      }
      await wbCdp.waitFor(`${visibleProblemExpr}.length === 0`, 5_000, 'no visible edit problem after drag');
      return { before: before.rect, after: after.rect, delta: { x: after.rect.x - before.rect.x, y: after.rect.y - before.rect.y }, midClass };
    });

    await check('canvas.remove-library-node-after-drag', '拖动验证后通过真实选择与删除按钮恢复模板布局', async () => {
      await wbCdp.clickElement(toolbarButtonExpr('适应画布'));
      await sleep(400);
      const node = await nodeSnapshotById(wbCdp, 'animation', libraryNodeId);
      ensure(node !== null, 'library-added node missing before delete');
      await wbCdp.clickPoint(node.rect.x + node.rect.width / 2, node.rect.y + node.rect.height / 2);
      await wbCdp.waitFor(`document.querySelector('.wb-properties h2')?.textContent.trim() === '动画片段'`, 8_000, 'selected node property panel');
      await wbCdp.waitFor(`${toolbarButtonExpr('删除')}?.disabled === false`, 5_000, 'delete button enabled for selection');
      await wbCdp.clickElement(toolbarButtonExpr('删除'));
      await wbCdp.waitFor(`${nodeCountExpr('animation')} === 4`, 15_000, 'animation canvas back to template nodes');
      return { removed: libraryNodeId, nodeCount: 4 };
    });

    await check('canvas.drag-connect-animation-ports', '从输出端口拖到输入端口建立动画时序连线', async () => {
      await connectByDrag(wbCdp, 'animation', animationTemplateIds.loop, 'out:out', animationTemplateIds.finish, 'in:in');
      await wbCdp.waitFor(`${edgeCountExpr('animation')} === 3`, 15_000, 'animation edge after drag connect');
      const edges = await edgeEvidence(wbCdp, 'animation');
      ensure(edges.length === 3 && edges.every((edge) => edge.path === true), `animation edge DOM missing: ${JSON.stringify(edges)}`);
      for (const edge of edges) {
        ensure(edge.length > 30, `animation edge path too short: ${JSON.stringify(edge)}`);
        ensure(!['none', 'transparent', ''].includes(edge.stroke), `animation edge invisible stroke: ${JSON.stringify(edge)}`);
      }
      const problems = await wbCdp.evaluate(visibleProblemExpr);
      ensure(problems.length === 0, `visible edit problem after drag connect: ${problems.join(' | ')}`);
      return { edges };
    });

    await check('canvas.multiple-ports-clickable-animation', '动画画布多个端口都有可见可命中的真实 Handle', async () => {
      await wbCdp.clickElement(toolbarButtonExpr('适应画布'));
      await sleep(400);
      const ports = await portEvidence(wbCdp, 'animation');
      ensure(ports.length === 7, `expected 7 animation handles after template, got ${JSON.stringify(ports)}`);
      for (const port of ports) {
        ensure(port.width >= 6 && port.height >= 6, `handle too small: ${JSON.stringify(port)}`);
        ensure(port.hit === true, `handle is not hit-testable at its center: ${JSON.stringify(port)}`);
        ensure(port.pointerEvents !== 'none' && port.visibility !== 'hidden', `handle not interactive: ${JSON.stringify(port)}`);
      }
      await screenshot('02-animation-canvas.png');
      return { ports };
    });

    await check('canvas.switch-to-generation-retains-animation', '切换到素材生成画布后动画画布元素仍在 DOM 中保留', async () => {
      const before = {
        animationNodes: await wbCdp.evaluate(nodeCountExpr('animation')),
        animationEdges: await wbCdp.evaluate(edgeCountExpr('animation')),
      };
      await wbCdp.clickElement(tabExpr('素材生成'));
      await wbCdp.waitFor(`document.querySelector('.wb-tabs .wb-tab[aria-selected="true"]')?.textContent.includes('素材生成')`, 5_000, 'generation tab active');
      await wbCdp.waitFor(`(() => { const e = ${canvasRoot('generation')}; return !!e && e.closest('.wb-flow-wrap')?.classList.contains('wb-flow-inactive') === false; })()`, 5_000, 'generation canvas active');
      const after = {
        animationNodes: await wbCdp.evaluate(nodeCountExpr('animation')),
        animationEdges: await wbCdp.evaluate(edgeCountExpr('animation')),
      };
      ensure(before.animationNodes === after.animationNodes && before.animationEdges === after.animationEdges,
        `animation canvas changed during switch: ${JSON.stringify({ before, after })}`);
      return { before, after };
    });

    const generationIds = { prompt: null, anchor: null, image: null };

    await check('canvas.add-generation-nodes-and-connect-two-ports', '素材生成画布添加三类节点并用两个不同输入端口完成鼠标连线', async () => {
      // 先放图像生成，再放提示词，保证提示词输出端口与图像输入端口都可命中；
      // 连好第一条后再放锚点并连第二个输入端口（自动落点会部分遮挡前序节点）。
      for (const label of ['图像生成', '提示词']) {
        await wbCdp.clickElement(libraryButtonExpr(label));
        const expected = ['图像生成', '提示词'].indexOf(label) + 1;
        await wbCdp.waitFor(`${nodeCountExpr('generation')} === ${expected}`, 15_000, `generation node ${label}`);
      }
      generationIds.image = (await nodeSnapshot(wbCdp, 'generation', '图像生成'))?.id ?? null;
      generationIds.prompt = (await nodeSnapshot(wbCdp, 'generation', '提示词'))?.id ?? null;
      ensure(generationIds.image !== null && generationIds.prompt !== null, `generation nodes missing: ${JSON.stringify(generationIds)}`);
      await wbCdp.clickElement(toolbarButtonExpr('适应画布'));
      await sleep(400);

      await connectByDrag(wbCdp, 'generation', generationIds.prompt, 'out:out', generationIds.image, 'in:prompt');
      await wbCdp.waitFor(`${edgeCountExpr('generation')} === 1`, 15_000, 'generation prompt edge');
      const portsBefore = await portEvidence(wbCdp, 'generation');
      for (const key of [`${generationIds.prompt}/out:out`, `${generationIds.image}/in:prompt`]) {
        const port = portsBefore.find((entry) => `${entry.nodeId}/${entry.handleId}` === key);
        ensure(port?.hit === true, `first generation ports not clickable: ${key} ${JSON.stringify(port)}`);
      }

      await wbCdp.clickElement(libraryButtonExpr('参考图 / 角色锚点'));
      await wbCdp.waitFor(`${nodeCountExpr('generation')} === 3`, 15_000, 'generation anchor node');
      await wbCdp.clickElement(toolbarButtonExpr('适应画布'));
      await sleep(400);
      generationIds.anchor = (await nodeSnapshot(wbCdp, 'generation', '参考图 / 角色锚点'))?.id ?? null;
      ensure(generationIds.anchor !== null, 'generation anchor node missing');
      await connectByDrag(wbCdp, 'generation', generationIds.anchor, 'out:out', generationIds.image, 'in:anchor');
      await wbCdp.waitFor(`${edgeCountExpr('generation')} === 2`, 15_000, 'generation anchor edge');

      const portsAfter = await portEvidence(wbCdp, 'generation');
      for (const key of [`${generationIds.anchor}/out:out`, `${generationIds.image}/in:anchor`]) {
        const port = portsAfter.find((entry) => `${entry.nodeId}/${entry.handleId}` === key);
        ensure(port?.hit === true, `second generation ports not clickable: ${key} ${JSON.stringify(port)}`);
      }
      ensure(portsAfter.length === 6, `expected 6 generation handles, got ${JSON.stringify(portsAfter)}`);
      const edges = await edgeEvidence(wbCdp, 'generation');
      ensure(edges.length === 2, `expected 2 generation edges, got ${JSON.stringify(edges)}`);
      for (const edge of edges) {
        ensure(edge.length > 30, `generation edge path too short: ${JSON.stringify(edge)}`);
        ensure(!['none', 'transparent', ''].includes(edge.stroke), `generation edge invisible: ${JSON.stringify(edge)}`);
        ensure(edge.bounds.width > 5 || edge.bounds.height > 5, `generation edge has no visible bounds: ${JSON.stringify(edge)}`);
      }
      await screenshot('03-generation-canvas.png');
      return { generationIds, portsBefore, portsAfter, edges };
    });

    await check('canvas.switch-back-retains-generation-and-animation', '切回动画画布时两类画布的节点/连线都保留', async () => {
      const generationBefore = {
        nodes: await wbCdp.evaluate(nodeCountExpr('generation')),
        edges: await wbCdp.evaluate(edgeCountExpr('generation')),
      };
      await wbCdp.clickElement(tabExpr('动画编排'));
      await wbCdp.waitFor(`document.querySelector('.wb-tabs .wb-tab[aria-selected="true"]')?.textContent.includes('动画编排')`, 5_000, 'animation tab active');
      const generationAfter = {
        nodes: await wbCdp.evaluate(nodeCountExpr('generation')),
        edges: await wbCdp.evaluate(edgeCountExpr('generation')),
      };
      const animation = {
        nodes: await wbCdp.evaluate(nodeCountExpr('animation')),
        edges: await wbCdp.evaluate(edgeCountExpr('animation')),
      };
      ensure(generationBefore.nodes === generationAfter.nodes && generationBefore.edges === generationAfter.edges,
        `generation canvas changed during switch back: ${JSON.stringify({ generationBefore, generationAfter })}`);
      ensure(animation.nodes === 4 && animation.edges === 3, `animation canvas lost elements: ${JSON.stringify(animation)}`);
      return { generationBefore, generationAfter, animation };
    });

    await check('canvas.inactive-canvas-is-not-painted', '切回动画画布后，生成节点保留数据但不再绘制到活动画布', async () => {
      const visibility = await wbCdp.evaluate(`(() => {
        const options = { opacityProperty: true, visibilityProperty: true, checkOpacity: true, checkVisibilityCSS: true };
        return ['animation', 'generation'].map((kind) => {
          const nodes = [...document.querySelectorAll('.vue-flow[data-canvas="' + kind + '"] .vue-flow__node')];
          return { kind, count: nodes.length, painted: nodes.filter((node) => node.checkVisibility(options)).length };
        });
      })()`);
      ensure(visibility[0].count === 4 && visibility[0].painted === 4, 'active animation nodes are hidden', visibility);
      ensure(visibility[1].count === 3 && visibility[1].painted === 0, 'inactive generation nodes remain painted over animation', visibility);
      return visibility;
    });

    await check('canvas.wheel-zoom-and-fit', '滚轮缩放改变视口，适应画布把全部节点收回可视区域', async () => {
      const rect = await canvasRect(wbCdp, 'animation');
      ensure(rect !== null && rect.width > 200 && rect.height > 150, `animation canvas too small: ${JSON.stringify(rect)}`);
      const before = await viewportTransform(wbCdp, 'animation');
      await wbCdp.wheel(rect.x + 30, rect.y + rect.height - 30, 300);
      await sleep(500);
      const zoomedOut = await viewportTransform(wbCdp, 'animation');
      ensure(zoomedOut.scale < before.scale - 0.02, `wheel did not zoom out: ${JSON.stringify({ before, zoomedOut })}`);

      await wbCdp.wheel(rect.x + 30, rect.y + rect.height - 30, -120);
      await sleep(500);
      const zoomedIn = await viewportTransform(wbCdp, 'animation');
      ensure(zoomedIn.scale > zoomedOut.scale + 0.02, `wheel did not zoom in: ${JSON.stringify({ zoomedOut, zoomedIn })}`);

      await wbCdp.clickElement(toolbarButtonExpr('适应画布'));
      await sleep(900);
      const fitted = await viewportTransform(wbCdp, 'animation');
      const inView = await edgeInViewport(wbCdp, 'animation');
      ensure(fitted.scale !== zoomedIn.scale, `fit view did not change the viewport: ${JSON.stringify({ zoomedIn, fitted })}`);
      ensure(inView.nodes.length === 4 && inView.nodes.every((node) => node.inside === true),
        `fit view left nodes outside the canvas: ${JSON.stringify(inView)}`);
      await screenshot('04-animation-fit.png');
      return { before, zoomedOut, zoomedIn, fitted, inView };
    });

    await check('canvas.per-canvas-undo-redo-isolated', '动画与生成画布各自撤销/重做，互不影响对方', async () => {
      const undo = toolbarButtonExpr('撤销');
      const redo = toolbarButtonExpr('重做');
      const generationBefore = {
        nodes: await wbCdp.evaluate(nodeCountExpr('generation')),
        edges: await wbCdp.evaluate(edgeCountExpr('generation')),
      };
      await wbCdp.clickElement(undo);
      await wbCdp.waitFor(`${edgeCountExpr('animation')} === 2`, 10_000, 'animation undo removes its last connection');
      const generationAfterUndo = {
        nodes: await wbCdp.evaluate(nodeCountExpr('generation')),
        edges: await wbCdp.evaluate(edgeCountExpr('generation')),
      };
      ensure(generationAfterUndo.nodes === generationBefore.nodes && generationAfterUndo.edges === generationBefore.edges,
        `animation undo changed generation: ${JSON.stringify({ generationBefore, generationAfterUndo })}`);
      await wbCdp.clickElement(redo);
      await wbCdp.waitFor(`${edgeCountExpr('animation')} === 3`, 10_000, 'animation redo restores its connection');

      await wbCdp.clickElement(tabExpr('素材生成'));
      await wbCdp.waitFor(`document.querySelector('.wb-tabs .wb-tab[aria-selected="true"]')?.textContent.includes('素材生成')`, 5_000, 'generation tab for undo');
      ensure(await wbCdp.evaluate(`${redo}.disabled`) === true, 'generation redo stack should be empty before its own undo');
      await wbCdp.clickElement(undo);
      await wbCdp.waitFor(`${edgeCountExpr('generation')} === 1`, 10_000, 'generation undo removes its last connection');
      await wbCdp.clickElement(redo);
      await wbCdp.waitFor(`${edgeCountExpr('generation')} === 2`, 10_000, 'generation redo restores its connection');

      await wbCdp.clickElement(tabExpr('动画编排'));
      await wbCdp.waitFor(`document.querySelector('.wb-tabs .wb-tab[aria-selected="true"]')?.textContent.includes('动画编排')`, 5_000, 'animation tab after undo/redo');
      ensure(await wbCdp.evaluate(`${edgeCountExpr('animation')}`) === 3, 'animation connection lost after per-canvas undo/redo');
      return { generationBefore, generationAfterUndo, animationEdges: 3, generationEdges: 2 };
    });

    await check('canvas.condition-form-boolean-and-trigger', '条件表单真实操作：切换类型即暂存，布尔 true/false 与命名触发一次完整提交', async () => {
      // 本检查依赖：动画画布当前有模板 3 条连线，最后一条是拖拽建立的 循环片段→完成终点。
      const edgeIds = await wbCdp.evaluate(edgeIdListExpr('animation'));
      ensure(edgeIds.length === 3, `expected 3 animation edges before condition form, got ${JSON.stringify(edgeIds)}`);
      const edgeId = edgeIds.at(-1);
      const selectEdge = async () => {
        await clickEdgePath(wbCdp, 'animation', edgeId);
        await wbCdp.waitFor(`document.querySelector('.wb-properties h2')?.textContent.trim() === '连线'`, 8_000, 'edge property panel');
      };

      await selectEdge();
      const committed = await wbCdp.evaluate(conditionCommittedSummary);
      const originalKind = committed.includes('循环边界') ? 'loop_boundary' : 'completed';
      ensure(/片段完成|循环边界/.test(committed), `unexpected committed summary: ${committed}`);
      ensure(await wbCdp.evaluate(`(${conditionKindSelect})?.value`) === originalKind, 'form kind not initialized from committed condition');
      ensure(await wbCdp.evaluate(`(${conditionNameInput}) === null`), 'name input visible for completed/loop condition');
      ensure(await wbCdp.evaluate(`(${conditionValueCheckbox}) === null`), 'boolean checkbox visible for completed/loop condition');
      ensure(await wbCdp.evaluate(conditionDraftNoteVisible) === false, 'draft note visible before any edit');

      // 切换“布尔参数”：名称与比较值输入立即出现（不依赖提交成功），未提交标记可见，且不产生任何提交。
      await setSelectValue(wbCdp, conditionKindSelect, 'boolean_param');
      await wbCdp.waitFor(`(${conditionNameInput}) !== null`, 5_000, 'name input appears before commit');
      await wbCdp.waitFor(`(${conditionValueCheckbox}) !== null && (${conditionValueCheckbox}).checked === true`, 5_000, 'boolean draft defaults to true');
      ensure(await wbCdp.evaluate(conditionDraftNoteVisible) === true, 'uncommitted draft note not visible after type switch');
      ensure(await wbCdp.evaluate(edgeCountExpr('animation')) === 3, 'type switch must not add edges');
      ensure((await wbCdp.evaluate(conditionCommittedSummary)) === committed, 'type switch changed the committed summary');

      // 空名提交被拒：问题可见，草稿与名称输入保留（原死路已解除）。
      await wbCdp.clickElement(conditionSubmitButton);
      await wbCdp.waitFor(`${visibleProblemExpr}.some((t) => t.includes('参数名'))`, 8_000, 'empty-name rejection visible');
      ensure(await wbCdp.evaluate(`(${conditionNameInput}) !== null`), 'name input lost after rejection');
      ensure(await wbCdp.evaluate(conditionDraftNoteVisible) === true, 'draft note lost after rejection');

      // 填参数名并取消勾选比较值（false），一次完整提交。
      await wbCdp.typeInto(conditionNameInput, 'synthetic-flag');
      await wbCdp.clickElement(conditionValueCheckbox);
      await wbCdp.waitFor(`(${conditionValueCheckbox}).checked === false`, 5_000, 'checkbox unchecked for false');
      await wbCdp.clickElement(conditionSubmitButton);
      await wbCdp.waitFor(conditionDraftNoteCleared, 8_000, 'draft note cleared after boolean false commit');
      const problemsAfterCommit = await wbCdp.evaluate(visibleProblemExpr);
      ensure(problemsAfterCommit.length === 0, `visible problem after boolean false commit: ${problemsAfterCommit.join(' | ')}`);
      const committedFalse = await wbCdp.evaluate(conditionCommittedSummary);
      ensure(committedFalse.includes('synthetic-flag=false'), `committed summary lacks boolean false: ${committedFalse}`);
      await screenshot('11-condition-form-boolean-false.png');

      // 切走（点空白 pane）再点回同一条连线：表单按已提交条件回显 false。
      const rect = await canvasRect(wbCdp, 'animation');
      const deselect = async () => {
        await wbCdp.clickPoint(rect.x + rect.width - 24, rect.y + rect.height - 24);
        await wbCdp.waitFor(`document.querySelector('.wb-properties h2')?.textContent.trim() !== '连线'`, 5_000, 'edge panel cleared after pane click');
      };
      await deselect();
      await selectEdge();
      ensure(await wbCdp.evaluate(`(${conditionKindSelect})?.value`) === 'boolean_param', 'kind not restored after reselect');
      ensure(await wbCdp.evaluate(`(${conditionNameInput})?.value`) === 'synthetic-flag', 'name not restored after reselect');
      ensure(await wbCdp.evaluate(`(${conditionValueCheckbox})?.checked === false`), 'value false not restored after reselect');

      // 撤销 → 提交态回原条件，表单同步重建；重做 → 恢复布尔 false。
      await wbCdp.clickElement(toolbarButtonExpr('撤销'));
      await wbCdp.waitFor(`(${conditionKindSelect})?.value === ${JSON.stringify(originalKind)}`, 8_000, 'form kind reverted after undo');
      ensure(await wbCdp.evaluate(`(${conditionNameInput}) === null`), 'name input should disappear after undo');
      ensure(await wbCdp.evaluate(conditionDraftNoteVisible) === false, 'draft note visible after undo');
      await wbCdp.clickElement(toolbarButtonExpr('重做'));
      await wbCdp.waitFor(`(${conditionKindSelect})?.value === 'boolean_param'`, 8_000, 'form kind restored after redo');
      ensure(await wbCdp.evaluate(`(${conditionNameInput})?.value`) === 'synthetic-flag', 'name not restored after redo');
      ensure(await wbCdp.evaluate(`(${conditionValueCheckbox})?.checked === false`), 'value false not restored after redo');

      // 命名触发：类型切换保留草稿名，比较值输入隐藏；提交后摘要带触发名。
      await setSelectValue(wbCdp, conditionKindSelect, 'named_trigger');
      await wbCdp.waitFor(`(${conditionNameInput}) !== null`, 5_000, 'trigger name input appears');
      ensure(await wbCdp.evaluate(`(${conditionValueCheckbox}) === null`), 'boolean checkbox should disappear for named trigger');
      ensure(await wbCdp.evaluate(`(${conditionNameInput})?.value`) === 'synthetic-flag', 'draft name not retained across kind switch');
      await wbCdp.clickElement(conditionSubmitButton);
      await wbCdp.waitFor(conditionDraftNoteCleared, 8_000, 'draft note cleared after trigger commit');
      const committedTrigger = await wbCdp.evaluate(conditionCommittedSummary);
      ensure(committedTrigger.includes('命名触发：synthetic-flag'), `committed summary lacks named trigger: ${committedTrigger}`);

      // 布尔 true：切回布尔参数（真值默认），直接提交并回读。
      await setSelectValue(wbCdp, conditionKindSelect, 'boolean_param');
      await wbCdp.waitFor(`(${conditionValueCheckbox})?.checked === true`, 5_000, 'boolean draft defaults to true again');
      await wbCdp.clickElement(conditionSubmitButton);
      await wbCdp.waitFor(conditionDraftNoteCleared, 8_000, 'draft note cleared after boolean true commit');
      const committedTrue = await wbCdp.evaluate(conditionCommittedSummary);
      ensure(committedTrue.includes('synthetic-flag=true'), `committed summary lacks boolean true: ${committedTrue}`);

      await deselect();
      await screenshot('12-condition-form-final.png');
      return { edgeId, committedFalse, committedTrigger, committedTrue };
    });

    await check('canvas.property-edit-persists', '选中节点后由真实输入事件修改属性并保留', async () => {
      const node = await nodeSnapshotById(wbCdp, 'animation', animationTemplateIds.loop);
      ensure(node !== null, 'loop clip node missing before property edit');
      await wbCdp.clickPoint(node.rect.x + node.rect.width / 2, node.rect.y + node.rect.height / 2);
      await wbCdp.waitFor(`document.querySelector('.wb-properties h2')?.textContent.trim() === '动画片段'`, 8_000, 'animation clip property panel');
      const clipInput = `(() => {
        const label = Array.from(document.querySelectorAll('.wb-properties label.wb-param'))
          .find((n) => n.textContent.trim().startsWith('Clip 引用'));
        return label ? label.querySelector('input[type="text"]') : null;
      })()`;
      await wbCdp.typeInto(clipInput, 'synthetic-clip-ref');
      await wbCdp.pressTab();
      await wbCdp.waitFor(`(${clipInput})?.value === 'synthetic-clip-ref'`, 10_000, 'committed property value');
      const problems = await wbCdp.evaluate(visibleProblemExpr);
      ensure(problems.length === 0, `visible edit problem after property edit: ${problems.join(' | ')}`);

      const rect = await canvasRect(wbCdp, 'animation');
      await wbCdp.clickPoint(rect.x + rect.width - 24, rect.y + rect.height - 24);
      await wbCdp.waitFor(`document.querySelector('.wb-properties h2')?.textContent.trim() !== '动画片段'`, 5_000, 'property panel cleared after pane click');
      const refreshed = await nodeSnapshotById(wbCdp, 'animation', animationTemplateIds.loop);
      ensure(refreshed !== null, 'loop clip node missing after reselect');
      await wbCdp.clickPoint(refreshed.rect.x + refreshed.rect.width / 2, refreshed.rect.y + refreshed.rect.height / 2);
      await wbCdp.waitFor(`(${clipInput})?.value === 'synthetic-clip-ref'`, 8_000, 'property value retained after reselect');
      await screenshot('05-animation-property.png');
      return { value: 'synthetic-clip-ref', nodeId: refreshed.id };
    });

    await check('window.close-and-reopen-retains-drafts', '关闭工作台窗口再打开后草稿与画布保留', async () => {
      const before = {
        timeOrigin: await wbCdp.evaluate('performance.timeOrigin'),
        animationNodes: await wbCdp.evaluate(nodeCountExpr('animation')),
        animationEdges: await wbCdp.evaluate(edgeCountExpr('animation')),
        generationNodes: await wbCdp.evaluate(nodeCountExpr('generation')),
        generationEdges: await wbCdp.evaluate(edgeCountExpr('generation')),
        clip: await nodeSnapshotById(wbCdp, 'animation', animationTemplateIds.loop),
      };
      const close = await native(['-Action', 'close-window', '-RootPid', String(child.pid), '-WindowTitle', WORKBENCH_WINDOW_TITLE]);
      ensure(close.ok === true, `native close failed: ${JSON.stringify(close)}`);
      await waitNativeWindowVisible(child, WORKBENCH_WINDOW_TITLE, false);
      await sleep(300);
      ensure(childAlive(child), 'host exited when only the workbench window was closed');

      await mainCdp.waitFor(`document.querySelector('[data-action="open-workbench"]')?.disabled === false`, 8_000, 'main open button after close');
      await mainCdp.clickElement('[data-action="open-workbench"]');
      await waitNativeWindowVisible(child, WORKBENCH_WINDOW_TITLE, true);
      await wbCdp.waitFor(`document.visibilityState === 'visible'`, 10_000, 'workbench visible after reopen');
      await sleep(300);
      const after = {
        timeOrigin: await wbCdp.evaluate('performance.timeOrigin'),
        animationNodes: await wbCdp.evaluate(nodeCountExpr('animation')),
        animationEdges: await wbCdp.evaluate(edgeCountExpr('animation')),
        generationNodes: await wbCdp.evaluate(nodeCountExpr('generation')),
        generationEdges: await wbCdp.evaluate(edgeCountExpr('generation')),
        clip: await nodeSnapshotById(wbCdp, 'animation', animationTemplateIds.loop),
      };
      ensure(after.timeOrigin === before.timeOrigin, 'workbench WebView reloaded on reopen; drafts were not retained in the running page');
      ensure(after.animationNodes === before.animationNodes && after.animationEdges === before.animationEdges,
        `animation canvas changed on reopen: ${JSON.stringify({ before, after })}`);
      ensure(after.generationNodes === before.generationNodes && after.generationEdges === before.generationEdges,
        `generation canvas changed on reopen: ${JSON.stringify({ before, after })}`);
      ensure(Math.abs(after.clip.rect.x - before.clip.rect.x) <= 2 && Math.abs(after.clip.rect.y - before.clip.rect.y) <= 2,
        `clip position changed on reopen: ${JSON.stringify({ before: before.clip.rect, after: after.clip.rect })}`);
      await screenshot('06-workbench-reopened.png');
      return { before: { ...before, clip: before.clip.rect }, after: { ...after, clip: after.clip.rect } };
    });

    await check('window.narrow-layout-canvas-usable', '窄窗下保留侧栏时画布仍可用并截图留存', async () => {
      await resizeNative(child, WORKBENCH_WINDOW_TITLE, 720, 760);
      await wbCdp.waitFor('innerWidth <= 780 && innerWidth >= 480', 10_000, 'narrow workbench width');
      await sleep(400);
      const layout = await wbCdp.evaluate(`(() => {
        const stage = document.querySelector('.wb-stage-flow');
        const root = document.documentElement;
        const flow = ${canvasRoot('animation')};
        return {
          innerWidth,
          innerHeight,
          documentScrollWidth: root.scrollWidth,
          documentClientWidth: root.clientWidth,
          stageWidth: Math.round(stage?.getBoundingClientRect().width ?? 0),
          stageHeight: Math.round(stage?.getBoundingClientRect().height ?? 0),
          flowVisible: !!flow && (${VISIBLE})(flow),
          nodeCount: ${nodeCountExpr('animation')},
          libraryOpen: document.querySelector('.wb-library')?.offsetWidth > 0,
          propertiesOpen: document.querySelector('.wb-properties')?.offsetWidth > 0,
        };
      })()`);
      await screenshot('07-narrow-workbench.png');
      ensure(layout.stageWidth >= 200, `narrow canvas is too narrow: ${JSON.stringify(layout)}`);
      ensure(layout.stageHeight >= 240, `narrow canvas is too short: ${JSON.stringify(layout)}`);
      ensure(layout.flowVisible === true, `narrow canvas is not visible: ${JSON.stringify(layout)}`);
      ensure(layout.documentScrollWidth <= layout.documentClientWidth, `narrow window has horizontal overflow: ${JSON.stringify(layout)}`);
      return layout;
    });

    await check('window.narrow-panels-closed-keeps-canvas', '窄窗下关闭节点库与属性栏后画布仍有可编辑高度', async () => {
      for (const label of ['节点库', '属性']) {
        const pressed = await wbCdp.evaluate(`(${panelButton(label)})?.getAttribute('aria-pressed')`);
        if (pressed === 'true') await wbCdp.clickElement(panelButton(label));
      }
      await wbCdp.waitFor(`document.querySelector('.wb-library')?.offsetWidth === 0 && document.querySelector('.wb-properties')?.offsetWidth === 0`, 5_000, 'side panels closed');
      await sleep(400);
      const layout = await wbCdp.evaluate(`(() => {
        const stage = document.querySelector('.wb-stage-flow');
        const root = document.querySelector('.wb-root');
        return {
          stageWidth: Math.round(stage?.getBoundingClientRect().width ?? 0),
          stageHeight: Math.round(stage?.getBoundingClientRect().height ?? 0),
          gridRows: getComputedStyle(root).gridTemplateRows,
          children: Array.from(root.children).map((n) => n.className),
        };
      })()`);
      await screenshot('08-narrow-panels-closed.png');
      ensure(layout.stageHeight >= 200, `closing both side panels collapsed the canvas: ${JSON.stringify(layout)}`, layout);
      return layout;
    }, { note: '.wb-root 的 grid-template-rows 固定五行，没有横幅时上下栏占掉全部 auto 行；关闭两侧栏后画布高度塌为 0。' });

    await check('menu.edge-clamped-within-window', '窗口边缘右键并展开后的菜单整体收在可视区内', async () => {
      // 两侧面板保持打开：避开已知的双栏关闭塌陷状态，只考察菜单钳制本身。
      for (const label of ['节点库', '属性']) {
        if (await wbCdp.evaluate(`(${panelButton(label)})?.getAttribute('aria-pressed')`) !== 'true') {
          await wbCdp.clickElement(panelButton(label));
        }
      }
      // 用节点最多的素材生成画布：展开后的子菜单远高于触发点到窗口底边的空间，
      // 能真实触发向下与向左的收拢，而不只是“恰好放得下”。
      await wbCdp.clickElement(tabExpr('素材生成'));
      await wbCdp.waitFor(`document.querySelector('.wb-tabs .wb-tab[aria-selected="true"]')?.textContent.includes('素材生成')`, 5_000, 'generation tab for edge menu');
      await wbCdp.clickElement(toolbarButtonExpr('适应画布'));
      await sleep(600);
      const rect = await canvasRect(wbCdp, 'generation');
      ensure(rect !== null && rect.width > 150 && rect.height > 150, `narrow canvas too small for edge menu: ${JSON.stringify(rect)}`);
      const trigger = { x: rect.x + rect.width - 10, y: rect.y + rect.height - 10 };
      await rightClick(wbCdp, trigger.x, trigger.y);
      await wbCdp.waitFor(`${ctxMenuExpr} !== null`, 5_000, 'context menu at window edge');
      await wbCdp.clickElement(ctxExpandExpr);
      await wbCdp.waitFor(`document.querySelectorAll('.wb-ctx .wb-ctx-node').length > 0`, 5_000, 'submenu expanded at edge');
      const box = await wbCdp.evaluate(`(() => {
        const r = ${ctxMenuExpr}?.getBoundingClientRect();
        return r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom, innerWidth, innerHeight } : null;
      })()`);
      ensure(box !== null, 'context menu box unreadable');
      ensure(box.left >= 0 && box.top >= 0, `context menu overflows the window's left/top edge: ${JSON.stringify(box)}`);
      ensure(box.right <= box.innerWidth && box.bottom <= box.innerHeight,
        `context menu overflows the window's right/bottom edge: ${JSON.stringify(box)}`);
      ensure(box.bottom >= box.innerHeight - 40,
        `expanded context menu was not pulled back from the bottom edge: ${JSON.stringify(box)}`);
      ensure(box.left < trigger.x,
        `expanded context menu was not pulled back from the right edge: ${JSON.stringify(box)}`);
      await screenshot('17-context-menu-edge.png');
      // 第一次 Esc 先收起子菜单（标准行为），第二次才关闭整份菜单。
      await pressKey(wbCdp, 'Escape', 'Escape', 27);
      await wbCdp.waitFor(`document.querySelectorAll('.wb-ctx .wb-ctx-node').length === 0`, 5_000, 'edge submenu closed');
      await pressKey(wbCdp, 'Escape', 'Escape', 27);
      await wbCdp.waitFor(`${ctxMenuExpr} === null`, 5_000, 'edge context menu closed');
      ensure(await wbCdp.evaluate(`${nodeCountExpr('generation')} === 3`) === true, 'edge menu check changed the canvas');
      await wbCdp.clickElement(tabExpr('动画编排'));
      await wbCdp.waitFor(`document.querySelector('.wb-tabs .wb-tab[aria-selected="true"]')?.textContent.includes('动画编排')`, 5_000, 'animation tab restored');
      return box;
    });

    for (const label of ['节点库', '属性']) {
      if (await wbCdp.evaluate(`(${panelButton(label)})?.getAttribute('aria-pressed')`) !== 'true') {
        await wbCdp.clickElement(panelButton(label));
      }
    }
    await resizeNative(child, WORKBENCH_WINDOW_TITLE, 1280, 820);
    await wbCdp.waitFor('innerWidth >= 900', 10_000, 'restored workbench width');
    await sleep(300);

    /* -------- 正常 dirty 退出：阻止 → 继续编辑 → 再次阻止 → 显式清空 → 正常退出 -------- */

    await check('exit.dirty-quit-is-blocked', 'dirty 状态下点击主窗退出被阻止并显示工作台暂缓提示', async () => {
      await mainCdp.waitFor(`document.querySelector('[data-testid="quit-application"]')?.disabled === false`, 10_000, 'main quit enabled');
      await mainCdp.clickElement('[data-testid="quit-application"]');
      await wbCdp.waitFor(`(() => {
        const banner = document.querySelector('.wb-banner-exit');
        return !!banner && (${VISIBLE})(banner) && banner.textContent.includes('应用退出已被暂缓');
      })()`, 15_000, 'workbench exit-blocked banner');
      await sleep(500);
      ensure(childAlive(child), 'host exited even though the workbench was dirty');
      const evidence = await wbCdp.evaluate(`(() => {
        const banner = document.querySelector('.wb-banner-exit');
        return {
          text: banner?.textContent.replace(/\\s+/g, ' ').trim() ?? '',
          buttons: Array.from(banner?.querySelectorAll('button') ?? []).map((n) => n.textContent.trim()),
          status: ${statusTextExpr},
          childAlive: true,
        };
      })()`);
      ensure(evidence.buttons.includes('继续编辑') && evidence.buttons.includes('清空本次编辑'),
        `exit banner lacks the real actions: ${JSON.stringify(evidence)}`);
      await screenshot('09-exit-blocked.png');
      return evidence;
    }, { note: '系统退出路径由其他单跟进；此处只验证当前构建行为。' });

    await check('exit.continue-editing-keeps-drafts', '继续编辑清除暂缓提示但仍保持 dirty 与草稿', async () => {
      await wbCdp.clickElement(`Array.from(document.querySelectorAll('.wb-banner-exit button')).find((n) => n.textContent.trim() === '继续编辑')`);
      await wbCdp.waitFor(`document.querySelector('.wb-banner-exit') === null`, 10_000, 'exit banner removed after continue');
      await wbCdp.waitFor(`${statusTextExpr}.includes('有未清空的编辑')`, 10_000, 'dirty status retained after continue');
      const evidence = await wbCdp.evaluate(`({
        status: ${statusTextExpr},
        animationNodes: ${nodeCountExpr('animation')},
        generationNodes: ${nodeCountExpr('generation')},
        undoEnabled: !(${toolbarButtonExpr('撤销')}?.disabled ?? true),
        exitBanner: document.querySelector('.wb-banner-exit') !== null,
      })`);
      ensure(evidence.animationNodes === 4 && evidence.generationNodes === 3, `drafts lost after continue editing: ${JSON.stringify(evidence)}`);
      ensure(evidence.undoEnabled === true, `editing is still locked after continue: ${JSON.stringify(evidence)}`);
      return evidence;
    }, { note: '系统退出路径由其他单跟进。' });

    await check('exit.second-quit-is-blocked-again', '继续编辑后再次退出仍会被 dirty 状态阻止', async () => {
      await mainCdp.clickElement('[data-testid="quit-application"]');
      await wbCdp.waitFor(`(() => {
        const banner = document.querySelector('.wb-banner-exit');
        return !!banner && (${VISIBLE})(banner);
      })()`, 15_000, 'exit blocked again on second quit');
      await sleep(400);
      ensure(childAlive(child), 'host exited on the second dirty quit');
      return { status: await wbCdp.evaluate(statusTextExpr), childAlive: true };
    }, { note: '系统退出路径由其他单跟进。' });

    await check('exit.explicit-discard-clears-both-canvases', '显式清空后两类画布草稿清空且仍可继续正常退出', async () => {
      await wbCdp.clickElement(`Array.from(document.querySelectorAll('.wb-banner-exit button')).find((n) => n.textContent.trim() === '清空本次编辑')`);
      await wbCdp.waitFor(`(() => {
        const banner = document.querySelector('.wb-banner-exit');
        return !banner || !(${VISIBLE})(banner);
      })()`, 15_000, 'exit banner gone after discard');
      await wbCdp.waitFor(`${nodeCountExpr('animation')} === 0 && ${nodeCountExpr('generation')} === 0`, 15_000, 'both canvases cleared after discard');
      await wbCdp.waitFor(`${statusTextExpr}.includes('没有未清空的编辑')`, 10_000, 'host reports no draft after discard');
      const evidence = await wbCdp.evaluate(`({
        status: ${statusTextExpr},
        animationNodes: ${nodeCountExpr('animation')},
        generationNodes: ${nodeCountExpr('generation')},
        animationEdges: ${edgeCountExpr('animation')},
        generationEdges: ${edgeCountExpr('generation')},
        undoDisabled: ${toolbarButtonExpr('撤销')}?.disabled ?? null,
      })`);
      ensure(evidence.animationEdges === 0 && evidence.generationEdges === 0, `edges remain after discard: ${JSON.stringify(evidence)}`);
      ensure(evidence.undoDisabled === true, `undo history remains after discard: ${JSON.stringify(evidence)}`);
      await screenshot('10-after-discard.png');
      return evidence;
    }, { note: '未知结果清空由其他单跟进；本检查只覆盖显式成功路径。' });

    await check('exit.normal-quit-after-discard', '清空后从主窗退出，进程正常结束且退出码为 0', async () => {
      await mainCdp.clickElement('[data-testid="quit-application"]');
      const exit = await waitForExit(child, 25_000);
      ensure(exit.code === 0 && exit.signal === null, `normal quit did not end with code 0: ${JSON.stringify(exit)}`);
      result.normalExit = exit;
      return exit;
    });

    result.status = RUN.failures === 0 ? 'passed' : 'failed';
  } catch (error) {
    fatal = error;
    result.fatal = error.stack ?? String(error);
    result.status = 'failed';
  } finally {
    result.checks = RUN.checks;
    result.warnings = RUN.warnings;

    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      // 失败收尾：先尝试用产品按钮显式清空并正常退出；仍不退出才核对身份后强停。
      const graceful = [];
      try {
        if (wbCdp !== undefined) {
          const discardVisible = await wbCdp.evaluate(`(() => {
            const b = document.querySelector('.wb-banner-exit');
            return !!b && (${VISIBLE})(b);
          })()`).catch(() => false);
          if (discardVisible === true) {
            try {
              await wbCdp.clickElement(`Array.from(document.querySelectorAll('.wb-banner-exit button')).find((n) => n.textContent.trim() === '清空本次编辑')`);
              graceful.push('clicked explicit discard');
              await wbCdp.waitFor(`${statusTextExpr}.includes('没有未清空的编辑')`, 8_000, 'cleanup discard');
            } catch (error) {
              graceful.push(`discard attempt failed: ${error.message}`);
            }
          }
        }
        if (mainCdp !== undefined && childAlive(child)) {
          await mainCdp.clickElement('[data-testid="quit-application"]');
          graceful.push('clicked main quit');
          const exit = await waitForExit(child, 8_000);
          graceful.push(`exited normally: ${JSON.stringify(exit)}`);
          result.cleanup.exit = exit;
        }
      } catch (error) {
        graceful.push(`graceful cleanup incomplete: ${error.message}`);
      }
      result.cleanup.gracefulAttempt = graceful;
    }

    if (child !== undefined && childAlive(child)) {
      try {
        const identity = await native(['-Action', 'process-info', '-RootPid', String(child.pid)]);
        const verified = identity.ok === true
          && identity.pid === child.pid
          && String(identity.executablePath ?? '').toLowerCase() === path.resolve(binary).toLowerCase()
          && String(identity.commandLine ?? '').toLowerCase().includes(path.resolve(dataDir).toLowerCase());
        result.cleanup.identity = { ...identity, verified };
        if (!verified) throw new Error(`refusing forced cleanup: process identity mismatch: ${JSON.stringify(identity)}`);
        child.kill();
        result.cleanup.forced = true;
        try {
          result.cleanup.exit = await waitForExit(child, 10_000);
        } catch (error) {
          result.cleanup.forcedExitError = error.message;
        }
      } catch (error) {
        result.cleanup.error = error.message;
        RUN.warnings.push({ cleanup: error.message });
      }
    } else if (child !== undefined) {
      result.cleanup.forced = false;
      result.cleanup.exit = { code: child.exitCode, signal: child.signalCode };
    }

    mainCdp?.close();
    wbCdp?.close();

    result.finishedAt = new Date().toISOString();
    result.passed = RUN.checks.filter((entry) => entry.status === 'passed').length;
    result.failed = RUN.checks.filter((entry) => entry.status === 'failed').length;
    result.logs = logs.slice(-80);
    await fs.mkdir(runRoot, { recursive: true });
    const reportPath = path.join(runRoot, 'result.json');
    result.report = path.relative(workspaceRoot, reportPath).replaceAll('\\', '/');
    await fs.writeFile(reportPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
    console.log(`\nworkbench smoke: ${result.status} (${result.passed} passed / ${result.failed} failed)`);
    console.log(`report: ${result.report}`);
    console.log(`binary sha256: ${source.binary.sha256}`);
    console.log(`head: ${source.head}`);
    console.log(`screenshots: ${result.screenshots.join(', ') || '(none)'}`);
    if (result.warnings.length > 0) console.log(`warnings: ${JSON.stringify(result.warnings)}`);
    if (fatal !== undefined) console.error(`fatal: ${fatal.stack ?? String(fatal)}`);
  }

  if (result.status !== 'passed') process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
