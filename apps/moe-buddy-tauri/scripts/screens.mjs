import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CdpClient, freePort, waitForExit } from '../tests/native-smoke.mjs';

// V2-R 收尾截图：真实 WebView2 与 design/ui-refactor-preview-v2.html 在
// 两尺寸（960×720、1440×900）× 浅深色 × 十五页（外观三 Tab 另加两镜）逐页
// 截图、并排合成与运行时 DOM 断言（每个可见 input/select/textarea 都带
// .input 或白名单组件类，口径与 tests/v2VisualAudit.test.cjs 一致）。
// 产物在 target/v2-screens/v2r-<stamp>/：
//   app-<w>x<h>-<theme>-<page>.png / prev-… / sbs-… / dom-audit.json。
// 预览侧用本机 Edge（headless + CDP）渲染，不引入任何新依赖。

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

/** 与 scripts/v25-screens.mjs 相同的页面清单（15 页 + 外观三 Tab 的两个补充镜头）。 */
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

async function main() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runRoot = path.join(outputRoot, `v2r-${stamp}`);
  await fs.mkdir(runRoot, { recursive: true });
  await runApp(runRoot);
  await runPreview(runRoot);
  await composeSideBySide(runRoot);
  console.log('outDir', path.relative(workspaceRoot, runRoot));
}

main().then(
  () => process.exit(0),
  (error) => { console.error(error); process.exit(1); },
);
