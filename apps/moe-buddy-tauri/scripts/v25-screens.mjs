import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CdpClient, freePort, waitForExit } from '../tests/native-smoke.mjs';

// V2-5 收尾截图：真实 WebView2 中两尺寸（960×720、1440×900）× 浅深色 ×
// 十五页（外观与主题含三 Tab）逐页截图；命令面板、聊天气泡、右键菜单
// 各留操作截图。产物在 target/v2-screens/v25-<stamp>/，供与
// design/ui-refactor-preview-v2.html 并排比对。
// 深浅色经 data-theme 前端呈现状态切换；页面导航走真实侧栏按钮。
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspaceRoot = path.resolve(appRoot, '..', '..');
const binary = path.join(workspaceRoot, 'target', 'debug', 'moe-buddy-tauri.exe');
const outputRoot = path.join(workspaceRoot, 'target', 'v2-screens');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 页面清单与所属作用域（与 src/app/pages/registry.ts 一致，另加外观三 Tab 的两个补充镜头）。 */
const SHOTS = [
  { id: 'chat', scope: null },
  { id: 'memory', scope: null },
  { id: 'appearance', scope: null, tab: null },
  { id: 'appearance-theme', scope: null, tab: '[data-look-tab="theme"]' },
  { id: 'appearance-code', scope: null, tab: '[data-look-tab="code"]' },
  { id: 'motion', scope: null },
  { id: 'ability', scope: null },
  { id: 'profile', scope: null },
  { id: 'kb', scope: 'library' },
  { id: 'skill', scope: 'library' },
  { id: 'tool', scope: 'library' },
  { id: 'studio', scope: 'studio' },
  { id: 'presets', scope: 'settings' },
  { id: 'general', scope: 'settings' },
  { id: 'privacy', scope: 'settings' },
  { id: 'hotkeys', scope: 'settings' },
  { id: 'diagnostics', scope: 'diag' },
];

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
  console.log('saved', path.relative(workspaceRoot, file));
}

async function clickPet(pet, { double = false, right = false } = {}) {
  const point = await pet.evaluate(`(() => {
    const rect = document.querySelector('.pet-canvas').getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  const button = right ? 'right' : 'left';
  const clickCount = double ? 2 : 1;
  await pet.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await pet.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button, clickCount });
  await pet.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button, clickCount });
}

async function gotoPage(main, page, scope) {
  if (scope !== null) {
    await main.clickElement(`document.querySelector('.rail [data-scope="${scope}"]')`);
    await sleep(350);
  } else {
    // 伙伴作用域页面：处于其他作用域时侧栏不显示伙伴页，先点左轨当前伙伴头像返回。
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

async function main() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runRoot = path.join(outputRoot, `v25-${stamp}`);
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
  let main;
  try {
    main = await CdpClient.connect(port, '主窗');
    const pet = await CdpClient.connect(port, '宠物');
    const bubble = await CdpClient.connect(port, '快捷');
    const menu = await CdpClient.connect(port, '菜单');
    for (const target of [main, pet, bubble, menu]) await target.send('Page.enable');
    await main.waitFor(`document.querySelectorAll('[data-page-view]').length === 15`, 30_000, 'v2 shell ready');
    await sleep(1_200);

    for (const [width, height] of [[960, 720], [1440, 900]]) {
      const resized = await native(['-Action', 'resize-window', '-RootPid', String(child.pid), '-WindowTitle', 'Moe Buddy', '-Width', String(width), '-Height', String(height)]);
      if (resized.ok !== true) throw new Error(`resize failed: ${JSON.stringify(resized)}`);
      await sleep(700);
      for (const theme of ['light', 'dark']) {
        await main.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; true`);
        await sleep(400);
        for (const shot of SHOTS) {
          await gotoPage(main, shot.id.replace(/-(theme|code)$/, ''), shot.scope);
          if (shot.tab) {
            await main.clickElement(`document.querySelector(${JSON.stringify(shot.tab)})`);
            await sleep(350);
          }
          await capture(main, path.join(runRoot, `${width}x${height}-${theme}-${shot.id}.png`));
        }
      }
    }

    // 浮层操作截图（960×720）：命令面板、聊天气泡、右键菜单与动作子菜单。
    await native(['-Action', 'resize-window', '-RootPid', String(child.pid), '-WindowTitle', 'Moe Buddy', '-Width', '960', '-Height', '720']);
    await sleep(700);
    await gotoPage(main, 'chat', null);

    await main.evaluate(`document.documentElement.dataset.theme = 'light'; true`);
    await sleep(300);
    await main.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Control', code: 'ControlLeft', modifiers: 2, windowsVirtualKeyCode: 17 });
    await main.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'k', code: 'KeyK', modifiers: 2, windowsVirtualKeyCode: 75 });
    await main.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'k', code: 'KeyK', modifiers: 2, windowsVirtualKeyCode: 75 });
    await main.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 });
    await main.waitFor(`document.querySelector('.palette') !== null`, 5_000, 'command palette open');
    await sleep(350);
    await capture(main, path.join(runRoot, 'float-palette-light.png'));
    await main.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await main.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(300);

    await main.evaluate(`document.documentElement.dataset.theme = 'dark'; true`);
    await sleep(300);
    await main.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Control', code: 'ControlLeft', modifiers: 2, windowsVirtualKeyCode: 17 });
    await main.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'k', code: 'KeyK', modifiers: 2, windowsVirtualKeyCode: 75 });
    await main.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'k', code: 'KeyK', modifiers: 2, windowsVirtualKeyCode: 75 });
    await main.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 });
    await main.waitFor(`document.querySelector('.palette') !== null`, 5_000, 'command palette open (dark)');
    await sleep(350);
    await capture(main, path.join(runRoot, 'float-palette-dark.png'));
    await main.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await main.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await main.evaluate(`document.documentElement.dataset.theme = 'light'; true`);
    await sleep(300);

    await clickPet(pet, { double: true });
    await bubble.waitFor(`document.querySelector('#bubble-input') !== null`, 8_000, 'bubble open');
    await sleep(500);
    await capture(bubble, path.join(runRoot, 'float-bubble-light.png'));
    // 关闭气泡（Esc），再开菜单。
    await bubble.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await bubble.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(500);

    await clickPet(pet, { right: true });
    await menu.waitFor(`document.querySelector('.osd .menu') !== null`, 8_000, 'menu open');
    await sleep(400);
    await capture(menu, path.join(runRoot, 'float-menu-root-light.png'));
    await menu.clickElement(`document.querySelector('[data-menu-id="materials"]')`);
    await sleep(600);
    await capture(menu, path.join(runRoot, 'float-menu-materials-submenu-light.png'));
  } finally {
    main?.socket.close();
    child.kill();
    await waitForExit(child, 10_000).catch(() => child.kill(1));
  }
  console.log('outDir', path.relative(workspaceRoot, runRoot));
}

main().then(
  () => process.exit(0),
  (error) => { console.error(error); process.exit(1); },
);
