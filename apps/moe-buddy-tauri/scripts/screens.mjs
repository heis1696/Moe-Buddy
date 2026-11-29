import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CdpClient, freePort, waitForExit } from '../tests/native-smoke.mjs';

// 唯一的界面截图对照工具（历史 v2/v22/v24/v25/v2r 变体已并入本脚本，
// 页面清单演进时就地更新，不再新增逐版本脚本）：真实 WebView2 与
// design/ui-refactor-preview-v2.html 在两尺寸（960×720、1440×900）×
// 浅深色 × 十五页（外观三 Tab 另加两镜）逐页截图、并排合成与运行时
// DOM 断言（每个可见 input/select/textarea 都带 .input 或白名单组件类，
// 口径与 tests/v2VisualAudit.test.cjs 一致）。
// 产物在 target/v2-screens/<stamp>/：
//   app-<w>x<h>-<theme>-<page>.png / prev-… / sbs-… / dom-audit.json。
// 预览侧用本机 Edge（headless + CDP）渲染，不引入任何新依赖。
//
// `--states c2` 只跑真实应用：在隔离的临时存档里把界面驱动到连接新建、
// 保存被拒、测试失败、用途配置、测试通过与伙伴回复等状态，逐状态截图并记录
// DOM 事实（state-c2-*.png 与 states.json），不渲染预览、不合成并排图。
// 失败状态来自本地校验与无人监听的回环端口；通过与回复来自脚本自建、只监听
// 127.0.0.1 的合成模型，全程不向外部服务发请求。

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspaceRoot = path.resolve(appRoot, '..', '..');
const binary = path.join(workspaceRoot, 'target', 'debug', 'moe-buddy-tauri.exe');
const previewHtml = path.join(appRoot, 'design', 'ui-refactor-preview-v2.html');
const edgeCandidates = [
  String.raw`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`,
  String.raw`C:\Program Files\Microsoft\Edge\Application\msedge.exe`,
];
const outputRoot = path.join(workspaceRoot, 'target', 'v2-screens');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 页面清单：15 页 + 外观三 Tab 的两个补充镜头。 */
const SHOTS = [
  { id: 'chat', scope: null, preview: "goPet('chat')" },
  { id: 'memory', scope: null, preview: "goPet('memory')" },
  { id: 'appearance', scope: null, tab: null, preview: "goPet('look'); setLookTab('art')" },
  { id: 'appearance-theme', scope: null, tab: '[data-look-tab="theme"]', preview: "goPet('look'); setLookTab('theme')" },
  { id: 'appearance-code', scope: null, tab: '[data-look-tab="code"]', preview: "goPet('look'); setLookTab('code')" },
  { id: 'motion', scope: null, preview: "goPet('motion')" },
  { id: 'ability', scope: null, preview: "goPet('ability')" },
  { id: 'profile', scope: null, preview: "goPet('profile')" },
  { id: 'kb', scope: 'library', preview: "goLib('kb')" },
  { id: 'skill', scope: 'library', preview: "goLib('skill')" },
  { id: 'tool', scope: 'library', preview: "goLib('tool')" },
  { id: 'studio', scope: 'studio', preview: "openScope('studio')" },
  { id: 'presets', scope: 'settings', preview: "goSet('presets')" },
  { id: 'general', scope: 'settings', preview: "goSet('general')" },
  { id: 'privacy', scope: 'settings', preview: "goSet('privacy')" },
  { id: 'hotkeys', scope: 'settings', preview: "goSet('hotkeys')" },
  { id: 'diagnostics', scope: 'diag', preview: "openScope('diag')" },
];

/**
 * 运行时 DOM 断言：每个可见 input/select/textarea 都带 .input 或白名单组件类。
 * 白名单与 tests/v2VisualAudit.test.cjs 的静态扫描口径一致。
 */
const DOM_AUDIT_EXPR = `(() => {
  const isVisible = (el) => {
    if (el.type === 'hidden' || el.hasAttribute('hidden')) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  };
  const allowed = (el) =>
    el.classList.contains('input')
    || el.id === 'chat-input'
    || el.classList.contains('palette-input')
    || (el.type === 'radio' && el.closest('.radio-card') !== null)
    || el.type === 'range'
    || (el.type === 'file' && el.hasAttribute('hidden'));
  const checked = [];
  let bare = 0;
  for (const el of document.querySelectorAll('input, select, textarea')) {
    if (!isVisible(el)) continue;
    const ok = allowed(el);
    if (!ok) bare += 1;
    checked.push({
      tag: el.tagName.toLowerCase(),
      id: el.id || null,
      classes: el.getAttribute('class') || '',
      type: el.getAttribute('type') || null,
      ok,
    });
  }
  return { bare, total: checked.length, controls: checked };
})()`;

function native(args) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-File', path.join(appRoot, 'tests', 'native-window.ps1'), ...args],
      { windowsHide: true, timeout: 30_000 }, (error, stdout, stderr) => {
        if (error) return reject(new Error(`${stdout} ${stderr} ${error.message}`));
        resolve(JSON.parse(stdout.trim()));
      });
  });
}

async function capture(cdp, file) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await fs.writeFile(file, Buffer.from(shot.result.data, 'base64'));
}

async function audit(cdp) {
  return cdp.evaluate(DOM_AUDIT_EXPR);
}

async function gotoPage(main, page, scope) {
  if (scope !== null) {
    await main.clickElement(`document.querySelector('.rail [data-scope="${scope}"]')`);
    await sleep(350);
  } else {
    const present = await main.evaluate(
      `document.querySelector('.context-sidebar .nav-item[data-page="${page}"]') !== null`,
    );
    if (present !== true) {
      await main.clickElement(`document.querySelector('.rail-pet:not([disabled])')`);
      await main.waitFor(
        `document.querySelector('.context-sidebar .nav-item[data-page="${page}"]') !== null`,
        8_000,
        `return to pet scope for ${page}`,
      );
      await sleep(350);
    }
  }
  await main.clickElement(`document.querySelector('.context-sidebar .nav-item[data-page="${page}"]')`);
  await main.waitFor(
    `document.querySelector('[data-page][aria-current="page"]')?.dataset.page === ${JSON.stringify(page)}`,
    8_000,
    `nav to ${page}`,
  );
  await sleep(450);
}

async function runApp(runRoot) {
  const port = await freePort();
  const dataDir = path.join(runRoot, 'app-data');
  const profile = path.join(runRoot, 'app-profile');
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(profile, { recursive: true });
  const child = spawn(binary, ['--data-dir', dataDir], {
    env: {
      ...process.env,
      LOCALAPPDATA: dataDir,
      WEBVIEW2_USER_DATA_FOLDER: profile,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-allow-origins=*`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const main = await CdpClient.connect(port, '主窗');
    await main.send('Page.enable');
    await main.waitFor(`document.querySelectorAll('[data-page-view]').length === 15`, 30_000, 'v2 shell ready');
    await sleep(1_200);

    const auditResults = {};
    for (const [width, height] of [[960, 720], [1440, 900]]) {
      const resized = await native(['-Action', 'resize-window', '-RootPid', String(child.pid), '-WindowTitle', 'Moe Buddy', '-Width', String(width), '-Height', String(height)]);
      if (resized.ok !== true) throw new Error(`resize failed: ${JSON.stringify(resized)}`);
      await sleep(700);
      for (const theme of ['light', 'dark']) {
        await main.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; true`);
        await sleep(400);
        for (const shot of SHOTS) {
          const page = shot.id.replace(/-(theme|code)$/, '');
          await gotoPage(main, page, shot.scope);
          if (shot.tab) {
            await main.clickElement(`document.querySelector(${JSON.stringify(shot.tab)})`);
            await sleep(350);
          }
          await capture(main, path.join(runRoot, `app-${width}x${height}-${theme}-${shot.id}.png`));
          auditResults[`${width}x${height}-${theme}-${shot.id}`] = await audit(main);
        }
      }
    }
    await fs.writeFile(
      path.join(runRoot, 'dom-audit.json'),
      JSON.stringify({ surface: 'app', results: auditResults }, null, 2),
    );
  } finally {
    child.kill();
    await waitForExit(child, 10_000).catch(() => child.kill(1));
  }
}

/**
 * 预览侧的最小 CDP 客户端：headless Edge 不是 WebView2 宿主，不能走
 * native-smoke 的窗口身份识别连接；直接连 /json/list 的首个 page 目标。
 */
async function connectHeadlessPage(port) {
  const deadline = Date.now() + 20_000;
  let target = null;
  while (Date.now() < deadline && target === null) {
    try {
      const targets = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) })
        .then((r) => r.json());
      target = targets.find((entry) => entry.type === 'page') ?? null;
    } catch {
      await sleep(300);
    }
  }
  if (target === null) throw new Error('headless browser did not expose a page target');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('headless CDP websocket failed'));
  });
  let nextId = 1;
  const pending = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined && pending.has(message.id)) {
      const handler = pending.get(message.id);
      pending.delete(message.id);
      if (message.error !== undefined) handler.reject(new Error(`CDP ${message.error.message}`));
      else handler.resolve(message);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (response.result?.exceptionDetails !== undefined) {
      throw new Error(`CDP evaluate failed: ${JSON.stringify(response.result.exceptionDetails)}`);
    }
    return response.result?.result?.value;
  };
  const waitFor = async (expression, timeoutMs, label) => {
    const deadlineAt = Date.now() + timeoutMs;
    for (;;) {
      if (await evaluate(expression) === true) return;
      if (Date.now() > deadlineAt) throw new Error(`preview waitFor timeout: ${label}`);
      await sleep(150);
    }
  };
  return {
    send, evaluate, waitFor,
    close: () => socket.close(),
  };
}

async function runPreview(runRoot) {
  let edgePath = null;
  for (const candidate of edgeCandidates) {
    if (await fs.access(candidate).then(() => true, () => false)) { edgePath = candidate; break; }
  }
  if (edgePath === null) throw new Error('msedge.exe not found for preview rendering');
  const port = await freePort();
  const edgeProfile = path.join(runRoot, 'edge-profile');
  await fs.mkdir(edgeProfile, { recursive: true });
  const child = spawn(edgePath, [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    '--remote-allow-origins=*',
    '--disable-gpu',
    `--user-data-dir=${edgeProfile}`,
    '--no-first-run',
    '--window-size=1440,900',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const page = await connectHeadlessPage(port);
    await page.send('Page.enable');
    await page.send('Page.navigate', { url: `file:///${previewHtml.replace(/\\/g, '/')}` });
    await page.waitFor(`document.querySelector('#view .page') !== null`, 15_000, 'preview rendered');
    await page.evaluate(`typeof dock === 'function' && dock(false); true`);
    await sleep(600);

    const auditResults = {};
    for (const [width, height] of [[960, 720], [1440, 900]]) {
      await page.send('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 1, mobile: false,
      });
      await sleep(500);
      for (const theme of ['light', 'dark']) {
        await page.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; true`);
        await sleep(400);
        for (const shot of SHOTS) {
          await page.evaluate(`${shot.preview}; true`);
          await sleep(450);
          await capture(page, path.join(runRoot, `prev-${width}x${height}-${theme}-${shot.id}.png`));
          auditResults[`${width}x${height}-${theme}-${shot.id}`] = await audit(page);
        }
      }
    }
    page.close();
    await fs.writeFile(
      path.join(runRoot, 'preview-dom-audit.json'),
      JSON.stringify({ surface: 'preview', results: auditResults }, null, 2),
    );
  } finally {
    child.kill();
    await waitForExit(child, 10_000).catch(() => child.kill(1));
  }
}

/** PowerShell System.Drawing 一次性合成全部并排图（左＝真实应用，右＝预览）。 */
async function composeSideBySide(runRoot) {
  const pairs = [];
  for (const [width, height] of [[960, 720], [1440, 900]]) {
    for (const theme of ['light', 'dark']) {
      for (const shot of SHOTS) {
        pairs.push([`app-${width}x${height}-${theme}-${shot.id}.png`, `prev-${width}x${height}-${theme}-${shot.id}.png`, `sbs-${width}x${height}-${theme}-${shot.id}.png`]);
      }
    }
  }
  const script = `
Add-Type -AssemblyName System.Drawing
$run = ${JSON.stringify(runRoot)}
$pairs = @'
${JSON.stringify(pairs)}
'@ | ConvertFrom-Json
foreach ($pair in $pairs) {
  $appPath = Join-Path $run $pair[0]
  $prevPath = Join-Path $run $pair[1]
  $outPath = Join-Path $run $pair[2]
  $a = [System.Drawing.Image]::FromFile($appPath)
  $b = [System.Drawing.Image]::FromFile($prevPath)
  $gap = 12; $head = 28
  $w = $a.Width + $gap + $b.Width
  $h = [Math]::Max($a.Height, $b.Height) + $head
  $bmp = New-Object System.Drawing.Bitmap($w, $h)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.Clear([System.Drawing.Color]::White)
  $font = New-Object System.Drawing.Font('Segoe UI', 11, [System.Drawing.FontStyle]::Bold)
  $brush = [System.Drawing.Brushes]::Black
  $g.DrawString('APP', $font, $brush, 4, 4)
  $g.DrawString('PREVIEW', $font, $brush, $a.Width + $gap + 4, 4)
  $g.DrawImage($a, 0, $head, $a.Width, $a.Height)
  $g.DrawImage($b, $a.Width + $gap, $head, $b.Width, $b.Height)
  $g.Dispose()
  $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose(); $a.Dispose(); $b.Dispose()
}
Write-Output ("composed=" + $pairs.Count)
`;
  const psFile = path.join(runRoot, 'compose.ps1');
  await fs.writeFile(psFile, script, 'utf8');
  await new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psFile],
      { windowsHide: true, timeout: 300_000 }, (error, stdout, stderr) => {
        if (error) return reject(new Error(`${stdout} ${stderr} ${error.message}`));
        resolve(stdout);
      });
  });
}

const EDITOR = '[data-testid="connection-editor"]';

/** 给原生控件赋值并走真实的 input/change 事件路径，不直接改前端业务状态。 */
function setControlValue(selector, value) {
  return `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (element === null) return false;
    element.focus();
    element.value = ${JSON.stringify(value)};
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`;
}

/** 某个容器内按可见文字找按钮（BaseButton 没有固定 testid 的场景）。 */
function buttonByText(scopeSelector, label) {
  return `Array.from(document.querySelector(${JSON.stringify(scopeSelector)}).querySelectorAll('button'))
    .find((node) => node.textContent.trim() === ${JSON.stringify(label)})`;
}

async function readHostSnapshot(cdp) {
  const response = await cdp.invoke('prototype_snapshot');
  if (response.error !== null || response.snapshot == null) {
    throw new Error(`snapshot read failed: ${JSON.stringify(response.error)}`);
  }
  return response.snapshot;
}

/**
 * 合成回环模型：只监听 127.0.0.1，对任何 POST 回一份固定的聊天完成结果。
 * 连接测试只看状态码，聊天发送读 choices，两者共用这一份应答；同时记下收到的
 * 请求体与是否带了 Bearer，供 states.json 核对实际发出的模型。
 */
async function loopbackModelServer() {
  const seen = { requests: 0, lastBody: null, bearer: false, failure: null };
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      try {
        seen.requests += 1;
        seen.lastBody = JSON.parse(body);
        seen.bearer = String(request.headers.authorization ?? '').startsWith('Bearer ');
        const result = JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'synthetic loopback reply' } }],
        });
        response.writeHead(200, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(result),
          connection: 'close',
        });
        response.end(result);
      } catch (error) {
        seen.failure = error.message;
        response.writeHead(500, { connection: 'close' });
        response.end();
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    /** 服务根地址；应用会按「服务根地址」补上聊天请求路径。 */
    root: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

/**
 * 触发一次连接测试并等这次探测落定。上一轮的结论会留在状态条上，只等
 * “存在且不是 pending”会把旧结论当成本次结果；所以点击前先在页面里同步记录
 * 状态条是否经过 pending（不依赖轮询恰好采到），再等它落定且正文带上这次
 * 探测的主体（不带模型的探测写「连接：」，带模型写「连接与模型 X：」）。
 */
async function runTest(cdp, click, resultSelector, subject) {
  await cdp.evaluate(`(() => {
    const isPending = (node) => node instanceof Element
      && node.matches(${JSON.stringify(resultSelector)})
      && node.dataset.status === 'pending';
    window.__c2PendingObserver?.disconnect();
    window.__c2PendingSeen = false;
    window.__c2PendingObserver = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes') {
          if (isPending(record.target)) window.__c2PendingSeen = true;
        } else {
          for (const node of record.addedNodes) {
            if (isPending(node)) window.__c2PendingSeen = true;
          }
        }
      }
    });
    window.__c2PendingObserver.observe(document.body, {
      subtree: true, childList: true, attributes: true, attributeFilter: ['data-status'],
    });
    return true;
  })()`);
  await click();
  await cdp.waitFor('window.__c2PendingSeen === true', 25_000, `pending test result ${resultSelector}`);
  await cdp.waitFor(
    `(() => {
      const node = document.querySelector(${JSON.stringify(resultSelector)});
      return node !== null && node.dataset.status !== 'pending'
        && node.innerText.includes(${JSON.stringify(subject)});
    })()`,
    25_000,
    `settled test result ${resultSelector}`,
  );
}

/**
 * C2 界面状态证据：连接目录从空态开始，经新建、保存被拒、测试失败到用途配置，
 * 再由合成回环模型走到测试通过与伙伴回复。
 * 只使用合成数据；失败状态由本地校验与无人监听的回环地址制造，全程不向外部
 * 服务发请求。每张截图附带当时读到的 DOM 与宿主事实，写入 states.json。
 */
async function runC2States(runRoot) {
  const port = await freePort();
  const dataDir = path.join(runRoot, 'states-data');
  const profile = path.join(runRoot, 'states-profile');
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(profile, { recursive: true });
  const child = spawn(binary, ['--data-dir', dataDir], {
    env: {
      ...process.env,
      LOCALAPPDATA: dataDir,
      WEBVIEW2_USER_DATA_FOLDER: profile,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-allow-origins=*`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const states = [];
  try {
    const main = await CdpClient.connect(port, '主窗');
    await main.send('Page.enable');
    await main.waitFor(`document.querySelectorAll('[data-page-view]').length === 15`, 30_000, 'v2 shell ready');
    await sleep(1_200);
    const resized = await native(['-Action', 'resize-window', '-RootPid', String(child.pid), '-WindowTitle', 'Moe Buddy', '-Width', '1440', '-Height', '900']);
    if (resized.ok !== true) throw new Error(`resize failed: ${JSON.stringify(resized)}`);
    await sleep(700);
    await main.evaluate(`document.documentElement.dataset.theme = 'light'; true`);

    const textOf = (selector) => main.evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText.trim() ?? null`);
    const statusOf = (selector) => main.evaluate(`document.querySelector(${JSON.stringify(selector)})?.dataset.status ?? null`);
    const messageCount = () => main.evaluate(`document.querySelectorAll('.message').length`);
    const chatEmpty = () => main.evaluate(`document.querySelector('[data-testid="chat-empty-state"]') !== null`);
    /** 先截图、后读事实：states.json 记下的就是这张图落盘时的 DOM 与宿主状态。 */
    const shot = async (name, readFacts) => {
      await capture(main, path.join(runRoot, `state-${name}.png`));
      states.push({ name, ...(await readFacts()) });
    };
    const cardOf = (connection) => `[data-testid="connection-card-${connection.id}"]`;
    /** 字段说明按字段名取：同一表单有多个 .field-help，不能只拿第一个。 */
    const fieldHelp = (scopeSelector, label) => main.evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(`${scopeSelector} .field`)}))
      .find((field) => field.querySelector('.field-label')?.textContent.trim() === ${JSON.stringify(label)})
      ?.querySelector('.field-help')?.innerText.trim() ?? null`);
    /** 连接编辑器三个输入的当前值；密码框只记录是否已填与是否仍是密码类型。 */
    const editorValues = () => main.evaluate(`(() => {
      const editor = document.querySelector('${EDITOR}');
      if (editor === null) return null;
      const field = (type) => editor.querySelector('input[type="' + type + '"]');
      return {
        name: field('text').value,
        endpoint: field('url').value,
        keyFieldFilled: field('password').value.length > 0,
        keyFieldMasked: field('password').type === 'password',
      };
    })()`);
    const consentSwitch = () => main.evaluate(`(() => {
      const node = document.querySelector('[data-testid="consent-transmission-usage"] [role="switch"]');
      return { checked: node.getAttribute('aria-checked'), disabled: node.disabled };
    })()`);
    /** 容器内按文字找按钮，只回报它现在能不能点。 */
    const buttonEnabled = (scopeSelector, label) => main.evaluate(`(() => {
      const node = ${buttonByText(scopeSelector, label)};
      return node !== undefined && node.disabled !== true;
    })()`);
    const viewport = await main.evaluate(`({ width: innerWidth, height: innerHeight, devicePixelRatio })`);
    /** 轮询宿主快照直到谓词成立；保存是否落定以宿主为准，页面提示可能是上一轮留下的。 */
    const waitHost = async (predicate, label) => {
      const deadline = Date.now() + 15_000;
      for (;;) {
        const snapshot = await readHostSnapshot(main);
        if (predicate(snapshot)) return snapshot;
        if (Date.now() > deadline) throw new Error(`timed out waiting for host: ${label}`);
        await sleep(100);
      }
    };
    /** 消息流里的每条消息：角色与正文；结论条不在其中。 */
    const messageList = () => main.evaluate(`Array.from(document.querySelectorAll('.message')).map((node) => ({
      role: node.classList.contains('from-user') ? 'user' : node.classList.contains('from-system') ? 'system' : 'assistant',
      text: node.querySelector('.text')?.innerText.trim() ?? null,
    }))`);
    /** 对话页结论条的位置事实：正文、状态，以及它是否落在消息流容器里。 */
    const chatResultFacts = async () => ({
      result: await textOf('[data-testid="chat-connection-test"]'),
      status: await statusOf('[data-testid="chat-connection-test"]'),
      resultInsideMessages: await main.evaluate(`(() => {
        const node = document.querySelector('[data-testid="chat-connection-test"]');
        return node !== null && document.querySelector('.messages')?.contains(node) === true;
      })()`),
    });
    const usageDraftFacts = async () => ({
      selected: await main.evaluate(`document.querySelector('[data-testid="usage-connection-select"]').selectedOptions[0]?.textContent.trim() ?? null`),
      model: await main.evaluate(`document.querySelector('[data-testid="usage-model"]').value`),
      parameters: await main.evaluate(`Array.from(document.querySelectorAll('[data-page-view="ability"] .param-row.has-value')).map((row) => row.dataset.parameter + '=' + row.querySelector('.param-input').value)`),
      unsaved: await buttonEnabled('[data-testid="usage-form"]', '放弃修改'),
      consentHelp: await textOf('[data-testid="consent-transmission-usage"] .panel-note'),
      consentSwitch: await consentSwitch(),
      hostUsage: (await readHostSnapshot(main)).chatUsage,
    });

    // 01 空目录：没有示例数据，只有空态与可用的新建入口。
    await gotoPage(main, 'presets', 'settings');
    await main.waitFor(`document.querySelector('[data-testid="connections-empty"]') !== null`, 8_000, 'empty catalog');
    await shot('c2-01-empty-catalog', async () => ({
      page: '设置 › API 预设',
      emptyState: await textOf('[data-testid="connections-empty"]'),
      connections: (await readHostSnapshot(main)).connections.length,
      createEnabled: await buttonEnabled('[data-page-view="presets"]', '新建连接'),
    }));

    // 02 新建连接：填写名称、服务地址与 API Key（合成值）。
    await main.clickElement('[data-testid="connection-create"]');
    await main.waitFor(`document.querySelector('${EDITOR}') !== null`, 5_000, 'connection editor');
    await main.typeInto(`${EDITOR} input[type="text"]`, 'DeepSeek');
    await main.typeInto(`${EDITOR} input[type="url"]`, 'https://api.deepseek.com');
    await main.typeInto(`${EDITOR} input[type="password"]`, 'synthetic-screenshot-key');
    await shot('c2-02-new-connection', async () => ({
      page: '设置 › API 预设 › 新建连接',
      addressHint: await fieldHelp(EDITOR, '服务地址'),
      draft: await editorValues(),
    }));

    // 03 保存被拒、输入保留：非回环的 HTTP 地址过不了地址校验，目录里不增加条目。
    await main.typeInto(`${EDITOR} input[type="url"]`, 'http://example.com');
    await main.clickElement(buttonByText(EDITOR, '保存连接'));
    await main.waitFor(`document.querySelector('${EDITOR} [data-testid="connection-error"]') !== null`, 5_000, 'save rejected');
    await shot('c2-03-save-rejected-kept', async () => ({
      page: '设置 › API 预设 › 新建连接',
      error: await textOf(`${EDITOR} [data-testid="connection-error"]`),
      editorStillOpen: await main.evaluate(`document.querySelector('${EDITOR}') !== null`),
      kept: await editorValues(),
      connections: (await readHostSnapshot(main)).connections.length,
    }));

    // 改回合法地址后保存；再建一条指向无人监听回环端口的连接，用来制造真实的测试失败。
    await main.typeInto(`${EDITOR} input[type="url"]`, 'https://api.deepseek.com');
    await main.clickElement(buttonByText(EDITOR, '保存连接'));
    await main.waitFor(`document.querySelector('${EDITOR}') === null && document.querySelectorAll('[data-testid^="connection-card-"]').length === 1`, 10_000, 'first connection saved');
    await main.clickElement('[data-testid="connection-create"]');
    await main.waitFor(`document.querySelector('${EDITOR}') !== null`, 5_000, 'connection editor again');
    await main.typeInto(`${EDITOR} input[type="text"]`, '本地回环（无人监听）');
    await main.typeInto(`${EDITOR} input[type="url"]`, 'http://127.0.0.1:9');
    await main.clickElement(buttonByText(EDITOR, '保存连接'));
    await main.waitFor(`document.querySelectorAll('[data-testid^="connection-card-"]').length === 2`, 10_000, 'second connection saved');
    const loopback = (await readHostSnapshot(main)).connections.find((connection) => connection.name === '本地回环（无人监听）');

    // 04 测试失败：结论来自宿主的实际探测，单独显示为状态条。
    const loopbackResult = `${cardOf(loopback)} [data-testid="connection-test-result"]`;
    await runTest(
      main,
      () => main.clickElement(buttonByText(cardOf(loopback), '测试连接')),
      loopbackResult,
      '连接：',
    );
    await shot('c2-04-test-unreachable', async () => ({
      page: '设置 › API 预设',
      result: await textOf(loopbackResult),
      status: await statusOf(loopbackResult),
      host: (await readHostSnapshot(main)).connectionTest,
    }));

    // 05 用途配置：选择连接、填模型与参数（尚未保存）。
    await gotoPage(main, 'ability', null);
    await main.waitFor(`document.querySelector('[data-testid="usage-form"]') !== null`, 8_000, 'usage form');
    await main.evaluate(setControlValue('[data-testid="usage-connection-select"]', loopback.id));
    await main.typeInto('[data-testid="usage-model"]', 'deepseek-chat');
    await main.clickElement('[data-page-view="ability"] [data-parameter="temperature"] button[role="switch"]');
    await main.typeInto('[data-page-view="ability"] [data-parameter="temperature"] input', '0.3');
    // 表单比视口高：从「对话模型」卡片顶部拍起，选中的连接、模型与参数同框。
    await main.evaluate(`document.querySelector('[data-testid="usage-editor"]').scrollIntoView({ block: 'start' }); true`);
    await sleep(400);
    await shot('c2-05-usage-draft', async () => ({ page: '伙伴 › 能力', ...(await usageDraftFacts()) }));

    // 06 保存并测试这份用途。
    await main.clickElement(buttonByText('[data-testid="usage-form"]', '保存用途'));
    await waitHost((snapshot) => snapshot.chatUsage?.connectionId === loopback.id, 'loopback usage saved');
    await runTest(
      main,
      () => main.clickElement(buttonByText('[data-testid="usage-form"]', '测试连接')),
      '[data-testid="usage-test-result"]',
      'deepseek-chat',
    );
    await shot('c2-06-usage-saved-and-tested', async () => ({
      page: '伙伴 › 能力',
      notice: await main.evaluate(`Array.from(document.querySelectorAll('[data-page-view="ability"] [role="status"]')).map((node) => node.innerText.trim()).filter(Boolean)`),
      result: await textOf('[data-testid="usage-test-result"]'),
      status: await statusOf('[data-testid="usage-test-result"]'),
      hostUsage: (await readHostSnapshot(main)).chatUsage,
      hostTest: (await readHostSnapshot(main)).connectionTest,
      transmissionAllowed: (await readHostSnapshot(main)).externalTransmissionAllowed,
    }));

    // 07 对话页：当前连接条在消息流之外；能力页那次测试的结论属于同一份连接与
    // 模型，这里沿用显示，本页尚未发起测试。
    await gotoPage(main, 'chat', null);
    await main.waitFor(`document.querySelector('[data-testid="chat-usage"]') !== null`, 8_000, 'chat usage strip');
    await shot('c2-07-chat-usage', async () => ({
      page: '对话',
      usage: await textOf('[data-testid="chat-usage"]'),
      resultBeforeTest: await textOf('[data-testid="chat-connection-test"]'),
      messages: await messageCount(),
      chatEmptyState: await chatEmpty(),
    }));

    // 08 在对话页测试：结论单独成条，不进入消息流，也不产生伙伴回复。
    await runTest(
      main,
      () => main.clickElement('[data-testid="chat-test-connection"]'),
      '[data-testid="chat-connection-test"]',
      'deepseek-chat',
    );
    await shot('c2-08-chat-test-result', async () => ({
      page: '对话',
      ...(await chatResultFacts()),
      messages: await messageList(),
      chatEmptyState: await chatEmpty(),
      host: (await readHostSnapshot(main)).connectionTest,
    }));

    // 合成回环模型只监听 127.0.0.1：探测拿到「通过」，聊天发送拿到真实的伙伴回复。
    const model = await loopbackModelServer();
    try {
      // 09 带 Key 的回环连接：在用途里给出本次进程的发送许可（尚未保存）。
      await gotoPage(main, 'presets', 'settings');
      await main.clickElement('[data-testid="connection-create"]');
      await main.waitFor(`document.querySelector('${EDITOR}') !== null`, 5_000, 'connection editor for synthetic model');
      await main.typeInto(`${EDITOR} input[type="text"]`, '本地回环（合成模型）');
      await main.typeInto(`${EDITOR} input[type="url"]`, model.root);
      await main.typeInto(`${EDITOR} input[type="password"]`, 'synthetic-model-key');
      await main.clickElement(buttonByText(EDITOR, '保存连接'));
      await main.waitFor(`document.querySelectorAll('[data-testid^="connection-card-"]').length === 3`, 10_000, 'synthetic connection saved');
      const synthetic = (await readHostSnapshot(main)).connections.find((connection) => connection.name === '本地回环（合成模型）');

      await gotoPage(main, 'ability', null);
      await main.waitFor(`document.querySelector('[data-testid="usage-form"]') !== null`, 8_000, 'usage form for synthetic model');
      await main.evaluate(setControlValue('[data-testid="usage-connection-select"]', synthetic.id));
      await main.typeInto('[data-testid="usage-model"]', 'synthetic-model');
      await main.clickElement('[data-testid="consent-transmission-usage"] [role="switch"]');
      await shot('c2-09-usage-consent-draft', async () => ({ page: '伙伴 › 能力', ...(await usageDraftFacts()) }));

      // 10 保存并测试：探测得到「通过」，发送许可随用途一起保存。
      await main.clickElement(buttonByText('[data-testid="usage-form"]', '保存用途'));
      await waitHost(
        (snapshot) => snapshot.chatUsage?.connectionId === synthetic.id && snapshot.externalTransmissionAllowed === true,
        'synthetic usage saved with transmission allowed',
      );
      await runTest(
        main,
        () => main.clickElement(buttonByText('[data-testid="usage-form"]', '测试连接')),
        '[data-testid="usage-test-result"]',
        'synthetic-model',
      );
      await shot('c2-10-usage-test-passed', async () => ({
        page: '伙伴 › 能力',
        notice: await main.evaluate(`Array.from(document.querySelectorAll('[data-page-view="ability"] [role="status"]')).map((node) => node.innerText.trim()).filter(Boolean)`),
        result: await textOf('[data-testid="usage-test-result"]'),
        status: await statusOf('[data-testid="usage-test-result"]'),
        hostUsage: (await readHostSnapshot(main)).chatUsage,
        hostTest: (await readHostSnapshot(main)).connectionTest,
        transmissionAllowed: (await readHostSnapshot(main)).externalTransmissionAllowed,
      }));

      // 11 对话页：发一条消息，伙伴回复留在消息流里；结论条在消息流之外。
      await gotoPage(main, 'chat', null);
      await main.waitFor(`document.querySelector('[data-testid="chat-usage"]') !== null`, 8_000, 'chat usage strip for synthetic model');
      const requestsBefore = model.seen.requests;
      await main.typeInto('#chat-input', '合成回环：请回复');
      await main.clickElement(buttonByText('.composer', '发送'));
      await main.waitFor(`document.querySelectorAll('.message.from-assistant').length === 1`, 15_000, 'synthetic reply rendered');
      await main.waitFor(`document.querySelector('.who-sub')?.innerText.includes('就绪') === true`, 8_000, 'chat ready after reply');
      await shot('c2-11-chat-reply', async () => ({
        page: '对话',
        usage: await textOf('[data-testid="chat-usage"]'),
        ...(await chatResultFacts()),
        messages: await messageList(),
        chatStatus: await textOf('.who-sub'),
        draftAfterSend: await main.evaluate(`document.querySelector('#chat-input')?.value ?? null`),
        loopback: {
          requests: model.seen.requests - requestsBefore,
          lastModel: model.seen.lastBody?.model ?? null,
          bearerSent: model.seen.bearer,
          failure: model.seen.failure,
        },
      }));
      const messagesWithReply = JSON.stringify(await messageList());

      // 12 在对话页再测一次：结论条更新，消息流里的回复原样保留。
      await runTest(
        main,
        () => main.clickElement('[data-testid="chat-test-connection"]'),
        '[data-testid="chat-connection-test"]',
        'synthetic-model',
      );
      await shot('c2-12-chat-test-with-reply', async () => ({
        page: '对话',
        ...(await chatResultFacts()),
        messages: await messageList(),
        messagesUnchanged: JSON.stringify(await messageList()) === messagesWithReply,
        host: (await readHostSnapshot(main)).connectionTest,
        loopback: {
          requests: model.seen.requests - requestsBefore,
          lastModel: model.seen.lastBody?.model ?? null,
          bearerSent: model.seen.bearer,
          failure: model.seen.failure,
        },
      }));
    } finally {
      await model.close();
    }

    await fs.writeFile(
      path.join(runRoot, 'states.json'),
      `${JSON.stringify({ viewport, states }, null, 2)}\n`,
      'utf8',
    );
  } finally {
    child.kill();
    await waitForExit(child, 10_000).catch(() => child.kill(1));
  }
}

async function main() {
  const args = process.argv.slice(2);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runRoot = path.join(outputRoot, stamp);
  await fs.mkdir(runRoot, { recursive: true });
  const statesAt = args.indexOf('--states');
  if (statesAt >= 0 && args[statesAt + 1] === 'c2') {
    await runC2States(runRoot);
    console.log('outDir', path.relative(workspaceRoot, runRoot));
    return;
  }
  await runApp(runRoot);
  await runPreview(runRoot);
  await composeSideBySide(runRoot);
  console.log('outDir', path.relative(workspaceRoot, runRoot));
}

main().then(
  () => process.exit(0),
  (error) => { console.error(error); process.exit(1); },
);
