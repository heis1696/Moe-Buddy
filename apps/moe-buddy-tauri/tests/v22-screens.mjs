// V2-2 截图驱动：启动真实宿主，打开气泡/菜单/级联子菜单并逐窗截图。
// 产物落在 target/v2-screens/v22-<stamp>/，报告交付时引用相对路径。
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient, freePort, waitForExit } from './native-smoke.mjs';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspaceRoot = path.resolve(appRoot, '..', '..');
const binary = path.join(workspaceRoot, 'target', 'debug', 'moe-buddy-tauri.exe');
const outRoot = path.join(workspaceRoot, 'target', 'v2-screens');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function capture(cdp, file) {
  const response = await cdp.send('Page.captureScreenshot', { format: 'png' });
  const data = response.result?.data;
  if (typeof data !== 'string') throw new Error(`captureScreenshot returned no data for ${file}`);
  await fs.writeFile(file, Buffer.from(data, 'base64'));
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

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.join(outRoot, `v22-${stamp}`);
await fs.mkdir(outDir, { recursive: true });
const port = await freePort();
const profile = path.join(workspaceRoot, 'target', 'native-smoke', 'profiles', `screens-${Date.now()}`);
const dataRoot = path.join(workspaceRoot, 'target', 'native-smoke', 'data', `screens-${Date.now()}`);
await fs.mkdir(profile, { recursive: true });
await fs.mkdir(dataRoot, { recursive: true });
const child = spawn(binary, ['--data-dir', dataRoot], {
  env: {
    ...process.env,
    LOCALAPPDATA: dataRoot,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-allow-origins=*`,
    WEBVIEW2_USER_DATA_FOLDER: profile,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
try {
  const main = await CdpClient.connect(port, '离线验证');
  const pet = await CdpClient.connect(port, '宠物');
  const bubble = await CdpClient.connect(port, '快捷');
  const menu = await CdpClient.connect(port, '菜单');
  for (const target of [main, pet, bubble, menu]) {
    await target.send('Page.enable', {});
  }
  await sleep(1200);
  await clickPet(pet, { double: true });
  await sleep(900);
  // 气泡内预置一条消息，展示最近消息与输入区。
  await bubble.clickElement(`document.querySelector('#bubble-input')`);
  await bubble.send('Input.insertText', { text: '从气泡直接发送的一句话' });
  await bubble.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await bubble.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await sleep(1500);
  await capture(bubble, path.join(outDir, 'bubble-chat.png'));

  await clickPet(pet, { right: true });
  await sleep(900);
  await capture(menu, path.join(outDir, 'menu-root.png'));
  await menu.clickElement(`document.querySelector('[data-menu-id="materials"]')`);
  await sleep(600);
  await capture(menu, path.join(outDir, 'menu-materials-submenu.png'));
} finally {
  child.kill();
  await waitForExit(child, 10_000).catch(() => child.kill(1));
}
console.log('outDir', path.relative(workspaceRoot, outDir));
