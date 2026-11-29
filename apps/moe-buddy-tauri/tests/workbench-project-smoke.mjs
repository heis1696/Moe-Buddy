// Real Tauri/WebView2 media-project acceptance. Fixtures and profiles stay under target/.
// Production graphs are changed only by DOM input; IPC reads assert authority and clean up fixtures.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient, freePort, waitForExit } from './native-smoke.mjs';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(app, '../..');
const binary = path.resolve(process.env.MOE_SMOKE_BINARY ?? path.join(root, 'target/debug/moe-buddy-tauri.exe'));
const config = JSON.parse(await fs.readFile(path.join(app, 'src-tauri/tauri.conf.json'), 'utf8'));
const windowTitle = config.app.windows.find(window => window.label === 'workbench').title;
const output = path.join(root, 'target/workbench-project-smoke', new Date().toISOString().replace(/[:.]/g, '-'));
await fs.mkdir(output, { recursive: true });
const report = { status: 'failed', output: path.relative(root, output), sha256: createHash('sha256').update(await fs.readFile(binary)).digest('hex'), checks: [], screenshots: [], cleanup: {} };
let main, wb, child, confirmExpected;
const doc = `document.querySelector('.wbs-frame').contentDocument`;
const frame = `document.querySelector('.wbs-frame')`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const count = () => wb.evaluate(`${doc}.querySelectorAll('[data-node-id]').length`);
const mediaState = async () => (await wb.invoke('prototype_workbench_project', { command: { type: 'state' } })).state;
const oldState = () => wb.invoke('prototype_workbench', { command: { type: 'state' } });
function native(script, args, timeout = 25000) {
  return new Promise((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-File', path.join(app, 'tests', script), ...args], { windowsHide: true, timeout, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
    if (error) return reject(new Error(`${script}: ${stdout} ${stderr}`));
    try { resolve(JSON.parse(stdout.trim())); } catch { reject(new Error(`Invalid helper response: ${stdout}`)); }
  }));
}
async function wait(expression, label, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await wb.evaluate(`(async () => Boolean(await (${expression})))()`).catch(() => false)) return;
    await sleep(80);
  }
  throw new Error(`Timed out: ${label}; frame=${await wb.evaluate(`${doc}.body.innerText.slice(-700)`).catch(() => '')}`);
}
async function clickExpression(expression, inFrame = true, button = 'left') {
  const point = await wb.evaluate(`(() => { const e=${expression}; if(!e || e.disabled) throw Error('missing or disabled input'); e.scrollIntoView({block:'nearest'}); const r=e.getBoundingClientRect(); const f=${inFrame ? `${frame}.getBoundingClientRect()` : '{left:0,top:0}'}; if(!r.width || !r.height) throw Error('invisible input'); return {x:f.left+r.left+r.width/2,y:f.top+r.top+r.height/2}; })()`);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await wb.send('Input.dispatchMouseEvent', { type, ...point, button, buttons: type === 'mousePressed' ? (button === 'right' ? 2 : 1) : 0, clickCount: 1 });
}
const buttonExpression = name => `Array.from(${doc}.querySelectorAll('button')).find(e => (e.getAttribute('aria-label') || e.title || e.textContent).trim().includes(${JSON.stringify(name)}))`;
const clickButton = name => clickExpression(buttonExpression(name));
async function key(key, code, virtualKey, modifiers = 0) {
  for (const type of ['keyDown', 'keyUp']) await wb.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: virtualKey, modifiers });
}
async function input(expression, text) {
  await clickExpression(expression);
  await key('a', 'KeyA', 65, 2);
  await key('Backspace', 'Backspace', 8);
  await wb.send('Input.insertText', { text });
  assert.equal(await wb.evaluate(`(${expression}).value`), text);
}
async function addNode(label) {
  const point = await wb.evaluate(`(() => {const d=${doc},r=d.querySelector('.wb-canvas-area').getBoundingClientRect(),f=${frame}.getBoundingClientRect();for(const y of [.12,.8,.42,.6])for(const x of [.12,.82,.35,.62]){const px=r.left+r.width*x,py=r.top+r.height*y,e=d.elementFromPoint(px,py);if(e?.closest('.wb-canvas-area')&&!e.closest('[data-node-id],button,input,textarea,.wb-menu'))return{x:f.left+px,y:f.top+py};}throw Error('no empty canvas point');})()`);
  for (const type of ['mouseMoved','mousePressed','mouseReleased']) await wb.send('Input.dispatchMouseEvent',{type,...point,button:'right',buttons:type==='mousePressed'?2:0,clickCount:1});
  const entry = `Array.from(${doc}.querySelectorAll('.wb-menu-item')).find(e => e.textContent.includes(${JSON.stringify(label)}))`;
  await wait(`${entry} !== undefined`, 'context menu');
  await clickExpression(entry);
}
async function chooseFile(selector, filename) {
  const remote = await wb.send('Runtime.evaluate', { expression: `${doc}.querySelector(${JSON.stringify(selector)})`, returnByValue: false });
  const objectId = remote.result?.result?.objectId;
  assert.ok(objectId, `file input missing: ${selector}`);
  await wb.send('DOM.setFileInputFiles', { objectId, files: [filename] });
  await wb.send('Runtime.releaseObject', { objectId });
}
async function confirmed(pattern, action) {
  let timer;
  const observed = new Promise((resolve, reject) => {
    timer = setTimeout(() => { confirmExpected = null; reject(new Error('Expected confirmation did not open')); }, 10000);
    confirmExpected = { pattern, resolve, reject };
  });
  try { await action(); await observed; } finally { clearTimeout(timer); confirmExpected = null; }
}
async function save(name) {
  const target = path.join(output, name);
  await clickButton('保存');
  const dialog = await native('native-save-dialog.ps1', ['-Action', 'save', '-RootPid', String(child.pid), '-TargetPath', target]);
  assert.equal(dialog.dialogClosed, true);
  await wait(`window.__TAURI_INTERNALS__.invoke('prototype_workbench_project',{command:{type:'state'}}).then(r=>!r.state.dirty&&!r.state.busy)`, 'actual host write receipt');
  await wait(`${doc}.querySelector('.wb-topbar')?.textContent.includes('已保存')`, 'matching client write receipt');
  return JSON.parse(await fs.readFile(target, 'utf8'));
}
async function screenshot(name) {
  const image = await wb.send('Page.captureScreenshot', { format: 'png' });
  await fs.writeFile(path.join(output, name), Buffer.from(image.result.data, 'base64'));
  report.screenshots.push(name);
}
async function check(id, action) {
  try { const evidence = await action(); report.checks.push({ id, status: 'passed', evidence: evidence ?? null }); console.log(`PASS ${id}`); }
  catch (error) { report.checks.push({ id, status: 'failed', error: error.stack }); throw error; }
}
try {
  const port = await freePort();
  report.port = port;
  child = spawn(binary, ['--data-dir', path.join(output, 'data')], { cwd: root, windowsHide: true, stdio: 'ignore', env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: path.join(output, 'profile'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}` } });
  report.pid = child.pid;
  main = await CdpClient.connect(port, '离线验证');
  await main.clickElement(`document.querySelector('.rail [data-scope="studio"]')`);
  await main.clickElement(`document.querySelector('[data-action="open-workbench"]')`);
  wb = await CdpClient.connect(port, 'Animation Studio');
  await wb.send('Page.enable', {});
  await wb.send('Page.setInterceptFileChooserDialog', { enabled: true });
  wb.socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.method !== 'Page.javascriptDialogOpening') return;
    const expected = confirmExpected;
    const accepted = expected && expected.pattern.test(message.params.message);
    void wb.send('Page.handleJavaScriptDialog', { accept: Boolean(accepted) }).then(() => {
      if (accepted) expected.resolve(); else expected?.reject(new Error(`Unexpected confirmation: ${message.params.message}`));
    }).catch(error => expected?.reject(error));
  });
  await wait(`${doc}?.querySelector('.wb-app') && document.querySelector('[data-workbench-media-status]')?.textContent.includes('已连接')`, 'React desktop connection');

  await check('local-entry-view-does-not-dirty', async () => {
    assert.equal((await mediaState()).dirty, false);
    await clickButton('放大'); await clickButton('缩小'); await clickButton('适配全部内容');
    assert.equal((await mediaState()).dirty, false);
    const resources = await wb.evaluate(`${frame}.contentWindow.performance.getEntriesByType('resource').map(e=>e.name)`);
    assert.ok(resources.every(url => url.startsWith('http://tauri.localhost/')));
    return { url: await wb.evaluate(`${frame}.src`), resources };
  });

  // Generate genuine encoded fixtures locally. No model, external media, or graph mutation is involved.
  const png = await wb.evaluate(`(() => { const c=document.createElement('canvas'); c.width=16;c.height=12;const x=c.getContext('2d');x.fillStyle='#24a070';x.fillRect(0,0,16,12);return c.toDataURL('image/png').split(',')[1]; })()`);
  const video = await wb.evaluate(`(async()=>{const c=document.createElement('canvas');c.width=16;c.height=12;const x=c.getContext('2d');x.fillStyle='#2050d0';x.fillRect(0,0,16,12);const stream=c.captureStream(10);const recorder=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8'});const chunks=[];recorder.ondataavailable=e=>chunks.push(e.data);const stopped=new Promise(resolve=>recorder.onstop=resolve);recorder.start();for(let i=0;i<4;i++){x.fillStyle=i%2?'#c04080':'#2050d0';x.fillRect(0,0,16,12);await new Promise(r=>setTimeout(r,100));}recorder.stop();await stopped;stream.getTracks().forEach(t=>t.stop());const bytes=new Uint8Array(await new Blob(chunks).arrayBuffer());return btoa(Array.from(bytes,b=>String.fromCharCode(b)).join(''));})()`);
  await fs.writeFile(path.join(output, 'fixture.png'), Buffer.from(png, 'base64'));
  await fs.writeFile(path.join(output, 'fixture.webm'), Buffer.from(video, 'base64'));
  await check('real-image-file-input-preview', async () => {
    await addNode('添加图片');
    await chooseFile('input[type=file][accept*="image"]', path.join(output, 'fixture.png'));
    await wait(`${doc}.querySelectorAll('[data-node-id]').length===1 && [...${doc}.querySelectorAll('img')].some(e=>e.complete&&e.naturalWidth===16&&e.naturalHeight===12)`, 'decoded PNG preview');
    assert.equal((await mediaState()).dirty, true);
    assert.equal(await wb.evaluate(`${doc}.body.innerText.includes('旧素材没有加入')`), false, 'successful import must not report a stale rejected asset');
    return { dimensions: [16, 12], nodes: await count() };
  });
  await check('real-video-file-input-preview-and-local-blob-csp', async () => {
    await addNode('添加视频');
    await chooseFile('input[type=file][accept*="video"]', path.join(output, 'fixture.webm'));
    await wait(`${doc}.querySelectorAll('[data-node-id]').length===2 && [...${doc}.querySelectorAll('video')].some(e=>e.readyState>=2&&e.videoWidth===16)`, 'decoded WebM preview');
    const blobWorks = await wb.evaluate(`(async()=>{const w=${frame}.contentWindow;const bytes=Uint8Array.from(atob(${JSON.stringify(png)}),c=>c.charCodeAt(0));const url=w.URL.createObjectURL(new w.Blob([bytes],{type:'image/png'}));try{const img=new w.Image();await new Promise((ok,no)=>{img.onload=ok;img.onerror=no;img.src=url;});return img.naturalWidth===16;}finally{w.URL.revokeObjectURL(url);}})()`);
    assert.equal(blobWorks, true);
    await screenshot('media-previews.png');
    return { video: 'genuine locally recorded WebM', blobImageDecoded: blobWorks };
  });
  const text = 'W2a synthetic text 中文';
  await check('real-text-input-and-rule-fields', async () => {
    await addNode('添加文本');
    await wait(`${doc}.querySelector('textarea') !== null`, 'text inspector');
    await input(`${doc}.querySelector('textarea')`, text); await key('Tab', 'Tab', 9);
    await addNode('添加角色动作规则');
    await wait(`${doc}.querySelectorAll('[data-node-id]').length===4`, 'rule node');
    for (const [label, value] of [['偏移 X','11'], ['偏移 Y','22']]) {
      const expression = `Array.from(${doc}.querySelectorAll('label')).find(e=>e.textContent.trim()===${JSON.stringify(label)})?.querySelector('input')`;
      await input(expression, value); await key('Tab', 'Tab', 9);
    }
    const offsetX = `Array.from(${doc}.querySelectorAll('label')).find(e=>e.textContent.trim()==='偏移 X')?.querySelector('input')`;
    await input(offsetX, '42'); await key('Escape', 'Escape', 27);
    assert.equal(await wb.evaluate(`(${offsetX}).value`), '11');
    return { text, offsets: [11,22] };
  });
  await check('native-cancel-preserves-project', async () => {
    await clickButton('保存');
    await native('native-save-dialog.ps1', ['-Action','cancel','-RootPid',String(child.pid)]);
    await wait(`window.__TAURI_INTERNALS__.invoke('prototype_workbench_project',{command:{type:'state'}}).then(r=>!r.state.busy&&r.state.dirty)`, 'native cancellation');
    assert.equal(await count(), 4);
  });
  let saved;
  await check('native-save-real-file-and-new-open-round-trip', async () => {
    saved = await save('project.moe-workbench.json');
    assert.equal(saved.nodes.length, 4);
    assert.equal(saved.nodes.find(n=>n.type==='text').metadata.content, text);
    assert.equal(saved.nodes.find(n=>n.type==='rule:character-action').metadata.rule.anchor.offsetX, 11);
    assert.equal(saved.nodes.find(n=>n.type==='rule:character-action').metadata.rule.anchor.offsetY, 22);
    await confirmed(/新建项目会清空/, () => clickButton('新建'));
    await wait(`${doc}.querySelectorAll('[data-node-id]').length===0`, 'new empty project');
    await confirmed(/打开项目将替换/, () => chooseFile('input[type=file][accept*="json"]', path.join(output, 'project.moe-workbench.json')));
    await wait(`${doc}.querySelectorAll('[data-node-id]').length===4`, 'reopened project');
    const reopened = await save('reopened.moe-workbench.json');
    assert.deepEqual(reopened.nodes, saved.nodes);
    assert.deepEqual(reopened.connections, saved.connections);
    return { nodes: reopened.nodes.length, bytes: (await fs.stat(path.join(output, 'project.moe-workbench.json'))).size };
  });
  await check('bad-project-retains-current-graph', async () => {
    const before = await mediaState();
    await fs.writeFile(path.join(output, 'bad.json'), '{');
    await chooseFile('input[type=file][accept*="json"]', path.join(output, 'bad.json'));
    await wait(`${doc}.body.innerText.includes('打开失败')`, 'invalid project rejected');
    assert.equal(await count(), 4); assert.deepEqual(await mediaState(), before);
    await clickButton('关闭提示');
  });
  await check('theme-update-and-default-reset', async () => {
    await clickButton('适配全部内容');
    await main.invoke('prototype_theme', { theme: { hue: 210, chroma: 0.7, mode: 'dark' } });
    await wait(`${doc}.documentElement.dataset.theme==='dark' && ${frame}.contentWindow.getComputedStyle(${doc}.documentElement).getPropertyValue('--h')==='210'`, 'real theme event');
    const dark = await wb.evaluate(`${frame}.contentWindow.getComputedStyle(${doc}.body).backgroundColor`);
    await screenshot('dark.png');
    await main.invoke('prototype_theme', { theme: { hue: 150, chroma: 1, mode: 'light' } });
    await wait(`${doc}.documentElement.dataset.theme==='light' && ${frame}.contentWindow.getComputedStyle(${doc}.documentElement).getPropertyValue('--h')==='150'`, 'default theme reset');
    const light = await wb.evaluate(`${frame}.contentWindow.getComputedStyle(${doc}.body).backgroundColor`);
    assert.notEqual(dark, light); await screenshot('light.png'); return { dark, light };
  });
  await check('react-keyboard-undo-redo-delete', async () => {
    const ids = await wb.evaluate(`Array.from(${doc}.querySelectorAll('[data-node-id]'),e=>e.dataset.nodeId)`);
    await addNode('添加文本'); await wait(`${doc}.querySelectorAll('[data-node-id]').length===5`, 'keyboard fixture');
    await key('z','KeyZ',90,2); await wait(`${doc}.querySelectorAll('[data-node-id]').length===4`, 'Ctrl+Z');
    await key('z','KeyZ',90,10); await wait(`${doc}.querySelectorAll('[data-node-id]').length===5`, 'Ctrl+Shift+Z');
    await clickButton('适配全部内容');
    await clickExpression(`Array.from(${doc}.querySelectorAll('[data-node-id]')).find(e=>!${JSON.stringify(ids)}.includes(e.dataset.nodeId))`);
    await key('Delete','Delete',46); await wait(`${doc}.querySelectorAll('[data-node-id]').length===4`, 'Delete');
    assert.equal((await mediaState()).dirty, true);
  });
  await check('react-narrow-window-and-panel-keyboard', async () => {
    await clickButton('适配全部内容');
    await clickExpression(`${doc}.querySelector(${JSON.stringify(`[data-node-id="${saved.nodes.find(n=>n.type==='text').id}"]`)})`);
    await native('native-window.ps1', ['-Action','resize-window','-RootPid',String(child.pid),'-WindowTitle',windowTitle,'-Width','900','-Height','800']);
    await wait('innerWidth<900', 'narrow window');
    await clickButton('收起属性'); await clickButton('展开属性');
    await key('Tab','Tab',9);
    const layout = await wb.evaluate(`({outer:innerWidth,frame:${frame}.clientWidth,scroll:${doc}.documentElement.scrollWidth,viewport:${frame}.contentWindow.innerWidth,focus:${doc}.activeElement.tagName})`);
    assert.ok(layout.scroll<=layout.viewport+1); await screenshot('narrow.png');
    await native('native-window.ps1', ['-Action','resize-window','-RootPid',String(child.pid),'-WindowTitle',windowTitle,'-Width','1400','-Height','950']);
    return layout;
  });
  await check('hide-reopen-retains-resident-media-project', async () => {
    const origin = await wb.evaluate(`${frame}.contentWindow.performance.timeOrigin`);
    await native('native-window.ps1', ['-Action','close-window','-RootPid',String(child.pid),'-WindowTitle',windowTitle]);
    await main.clickElement(`document.querySelector('[data-action="open-workbench"]')`);
    await wait('document.visibilityState===\'visible\'', 'workbench reopens');
    assert.equal(await count(), 4); assert.equal(await wb.evaluate(`${frame}.contentWindow.performance.timeOrigin`), origin);
  });
  await check('both-drafts-quit-and-independent-media-save', async () => {
    await clickExpression(`document.querySelector('[data-workbench-page="animation"]')`, false);
    await clickExpression(`Array.from(document.querySelectorAll('.wb-header-actions button')).find(e=>e.textContent.includes('节点库'))`, false);
    await clickExpression(`document.querySelector('button.wb-template')`, false);
    await wait(`document.querySelectorAll('.vue-flow[data-canvas="animation"] .vue-flow__node').length===4`, 'actual animation template');
    assert.equal((await oldState()).dirty, true); assert.equal((await mediaState()).dirty, true);
    await main.clickElement(`document.querySelector('[data-testid="quit-application"]')`);
    await wait(`window.__TAURI_INTERNALS__.invoke('prototype_workbench',{command:{type:'state'}}).then(s=>s.exitBlocked)`, 'animation quit guard');
    assert.equal((await mediaState()).exitBlocked, true);
    await clickExpression(`document.querySelector('[data-workbench-page="media"]')`, false);
    await save('dual-save.moe-workbench.json');
    assert.equal((await mediaState()).dirty, false); assert.equal((await oldState()).dirty, true);
    await screenshot('animation-still-protected.png');
    await clickExpression(`document.querySelector('[data-workbench-page="animation"]')`, false);
    await clickExpression(`Array.from(document.querySelectorAll('.wb-banner-exit button')).find(e=>e.textContent.includes('清空本次编辑'))`, false);
    await wait(`window.__TAURI_INTERNALS__.invoke('prototype_workbench',{command:{type:'state'}}).then(s=>!s.dirty)`, 'animation discard receipt');
    await main.clickElement(`document.querySelector('[data-testid="quit-application"]')`);
    const exit = await waitForExit(child); assert.equal(exit.code, 0); assert.equal(exit.signal, null); report.cleanup.exit = exit;
  });
  report.status = 'passed';
} catch (error) {
  report.error = error.stack; console.error(error.message);
  if (wb) { report.frameText = await wb.evaluate(`${doc}.body.innerText.slice(-2000)`).catch(() => null); await screenshot('failure.png').catch(() => {}); }
} finally {
  if (child && child.exitCode === null) {
    try {
      if (wb) {
        let state = await mediaState();
        if (state.busy) { await native('native-save-dialog.ps1', ['-Action','cancel','-RootPid',String(child.pid)], 5000).catch(()=>{}); await sleep(200); state=await mediaState(); }
        if (state.busy) await wb.invoke('prototype_workbench_project',{command:{type:'continue_editing',expectedRevision:state.revision}});
        state=await mediaState();
        if (state.dirty) await wb.invoke('prototype_workbench_project',{command:{type:'discard',expectedRevision:state.revision}});
        const old=await oldState(); if(old.dirty) await wb.invoke('prototype_workbench',{command:{type:'discard',expectedRevision:old.revision}});
      }
      const {snapshot}=await main.invoke('prototype_snapshot');
      await main.invoke('prototype_window',{command:'quit',context:{expectedBuddyId:snapshot.activeBuddyId??'',expectedBuddiesRevision:snapshot.buddiesRevision}});
      report.cleanup.exit=await waitForExit(child); assert.equal(report.cleanup.exit.code,0);
    } catch(error) { report.cleanup.error=error.message; report.status='failed'; child.kill(); report.cleanup.forced=true; }
  }
  wb?.close(); main?.close();
  report.passed=report.checks.filter(c=>c.status==='passed').length;
  report.failed=report.checks.filter(c=>c.status==='failed').length;
  await fs.writeFile(path.join(output,'result.json'),JSON.stringify(report,null,2));
  console.log(`${report.status}: ${report.passed} passed, ${report.failed} failed; ${path.relative(root,output)}`);
  if(report.status!=='passed') process.exitCode=1;
}
