import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// V2-4 交付截图：960×720 与 1440×900 两个尺寸、浅色与深色各一轮；
// 覆盖对话（整体观感）与「外观与主题」三个 Tab、「动作」页目检。
// 深浅色经 data-theme 前端呈现状态切换；页面导航走真实侧栏按钮。
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspaceRoot = path.resolve(appRoot, '..', '..');
const outputRoot = path.join(workspaceRoot, 'target', 'v2-screens');
const binary = path.join(workspaceRoot, 'target', 'debug', 'moe-buddy-tauri.exe');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.once('listening', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
    server.listen(0, '127.0.0.1');
  });
}

class Cdp {
  static async connect(port) {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try {
        const targets = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) }).then((r) => r.json());
        for (const target of targets.filter((entry) => entry.type === 'page' && entry.title.includes('Moe Buddy'))) {
          const socket = new WebSocket(target.webSocketDebuggerUrl);
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('ws timeout')), 1_500);
            socket.onopen = () => { clearTimeout(timer); resolve(); };
            socket.onerror = () => { clearTimeout(timer); reject(new Error('ws error')); };
          });
          const cdp = new Cdp(socket);
          const isMain = await cdp.evaluate(`document.documentElement.dataset.window === 'main' && document.querySelector('.main-view') !== null`);
          if (isMain === true) return cdp;
          socket.close();
        }
      } catch {}
      await sleep(300);
    }
    throw new Error('main WebView2 CDP target not found');
  }

  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message ?? 'cdp error'));
      else waiter.resolve(message);
    };
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`cdp timeout: ${method}`)), 15_000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const response = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (response.result?.exceptionDetails) throw new Error(`evaluate failed: ${JSON.stringify(response.result.exceptionDetails)}`);
    return response.result?.result?.value;
  }

  async waitFor(expression, timeout, label) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      try {
        if ((await this.evaluate(`Boolean(${expression})`)) === true) return;
      } catch {}
      await sleep(200);
    }
    throw new Error(`timed out waiting for ${label}`);
  }

  async click(selector) {
    const expr = `document.querySelector(${JSON.stringify(selector)})`;
    await this.waitFor(`${expr} !== null`, 8_000, selector);
    await this.evaluate(`(() => { const node = ${expr}; node.scrollIntoView({ block: 'center' }); return true; })()`);
    await sleep(120);
    await this.evaluate(`(() => { const node = ${expr}; node.click(); return true; })()`);
    await sleep(300);
  }

  async screenshot(file) {
    const shot = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    await fs.writeFile(file, Buffer.from(shot.result.data, 'base64'));
  }
}

function native(args) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-File', path.join(appRoot, 'tests', 'native-window.ps1'), ...args],
      { windowsHide: true, timeout: 30_000 }, (error, stdout, stderr) => {
        if (error) return reject(new Error(`${stdout} ${stderr} ${error.message}`));
        resolve(JSON.parse(stdout.trim()));
      });
  });
}

const SHOTS = [
  { id: 'chat', nav: null },
  { id: 'appearance-art', nav: '.context-sidebar .nav-item[data-page="appearance"]', tab: null },
  { id: 'appearance-theme', nav: '.context-sidebar .nav-item[data-page="appearance"]', tab: '[data-look-tab="theme"]' },
  { id: 'appearance-code', nav: '.context-sidebar .nav-item[data-page="appearance"]', tab: '[data-look-tab="code"]' },
  { id: 'motion', nav: '.context-sidebar .nav-item[data-page="motion"]' },
];

async function main() {
  const runRoot = path.join(outputRoot, `v24-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  await fs.mkdir(runRoot, { recursive: true });
  const port = await freePort();
  const dataDir = path.join(runRoot, 'data');
  const profile = path.join(runRoot, 'profile');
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
  let cdp;
  try {
    cdp = await Cdp.connect(port);
    await cdp.send('Page.enable');
    await cdp.waitFor(`document.querySelectorAll('[data-page-view]').length === 15`, 30_000, 'v2 shell ready');
    for (const [width, height] of [[960, 720], [1440, 900]]) {
      const resized = await native(['-Action', 'resize-window', '-RootPid', String(child.pid), '-WindowTitle', 'Moe Buddy', '-Width', String(width), '-Height', String(height)]);
      if (resized.ok !== true) throw new Error(`resize failed: ${JSON.stringify(resized)}`);
      await sleep(700);
      for (const theme of ['light', 'dark']) {
        await cdp.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; true`);
        await sleep(400);
        for (const shot of SHOTS) {
          if (shot.nav !== null) {
            const page = shot.nav.match(/data-page="([a-z]+)"/)?.[1];
            await cdp.click(shot.nav);
            await cdp.waitFor(
              `document.querySelector('[data-page][aria-current="page"]')?.dataset.page === ${JSON.stringify(page)}`,
              8_000,
              `nav to ${page}`,
            );
          }
          if (shot.tab) await cdp.click(shot.tab);
          await sleep(350);
          const file = path.join(runRoot, `${width}x${height}-${theme}-${shot.id}.png`);
          await cdp.screenshot(file);
          console.log('saved', path.relative(workspaceRoot, file));
        }
      }
    }
  } finally {
    cdp?.socket.close();
    if (child.pid && child.exitCode === null) child.kill();
  }
}

main().then(
  () => process.exit(0),
  (error) => { console.error(error); process.exit(1); },
);
