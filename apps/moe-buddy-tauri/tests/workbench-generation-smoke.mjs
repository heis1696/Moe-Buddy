// Real WebView2 generation acceptance. All credentials, media and profiles are synthetic.
// Production graph changes use DOM input; IPC reads assert authority, mutations only clean up failures.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient, freePort, waitForExit } from './native-smoke.mjs';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(app, '../..');
const binary = path.resolve(process.env.MOE_SMOKE_BINARY ?? path.join(root, 'target/debug/moe-buddy-tauri.exe'));
const output = path.join(root, 'target/workbench-generation-smoke', new Date().toISOString().replace(/[:.]/g, '-'));
await fs.mkdir(output, { recursive: true });
const report = { status: 'failed', sha256: createHash('sha256').update(await fs.readFile(binary)).digest('hex'), checks: [], screenshots: [], cleanup: {} };
const requests = [], held = new Map(), videos = new Map();
let png, webm, main, wb, child, expectedDialog;
const doc = "document.querySelector('.wbs-frame').contentDocument";
const frame = "document.querySelector('.wbs-frame')";
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const state = async () => {
  const result = await wb.invoke('prototype_workbench_generation', { documentRevision: null, command: { type: 'state' } });
  assert.equal(result.ok, true); return result.reply.state;
};
const media = async () => (await wb.invoke('prototype_workbench_project', { command: { type: 'state' } })).state;
const nodes = () => wb.evaluate(`${doc}.querySelectorAll('[data-node-id]').length`);
const panel = `${doc}.querySelector('.wb-generation-panel')`;
const buttons = (container, label) => `Array.from((${container}).querySelectorAll('button')).find(e=>(e.getAttribute('aria-label')||e.title||e.textContent).trim()===${JSON.stringify(label)})`;
const field = label => `Array.from(${panel}.querySelectorAll('label')).find(e=>e.querySelector('span')?.textContent===${JSON.stringify(label)})?.querySelector('input,textarea,select')`;
const server = http.createServer(async (request, response) => {
  try {
    let body = ''; for await (const chunk of request) { body += chunk; assert.ok(body.length < 32_000); }
    assert.equal(request.headers.authorization, 'Bearer synthetic-key');
    assert.ok(!body.includes('NEVER-SEND-PRIVATE'));
    const route = request.url;
    requests.push({ method: request.method, route, body });
    const json = (value, status = 200) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
    if (request.method === 'POST' && route === '/v1/images/generations') {
      const input = JSON.parse(body);
      assert.deepEqual(Object.keys(input).sort(), ['model', 'n', 'prompt', 'size']);
      assert.equal(input.n, 1); assert.equal(input.model, 'synthetic-model');
      if (input.prompt.startsWith('hold-')) { held.set(input.prompt, () => json({ data: [{ b64_json: png }] })); return; }
      if (input.prompt === 'synthetic-unknown') { response.destroy(); return; }
      if (input.prompt === 'synthetic-rejected') { json({ error: 'synthetic rejection' }, 403); return; }
      json({ data: [{ b64_json: png }] }); return;
    }
    if (request.method === 'POST' && route === '/v1/videos') {
      const prompt = /name="prompt"\r\n\r\n([\s\S]*?)\r\n--/.exec(body)?.[1];
      assert.ok(prompt); assert.equal((body.match(/Content-Disposition:/g) ?? []).length, 4);
      const id = `video_${videos.size + 1}`; videos.set(id, { prompt, reads: 0 });
      json({ id, status: 'queued' }); return;
    }
    const match = /^\/v1\/videos\/(video_\d+)(\/content)?$/.exec(route);
    if (request.method === 'GET' && match) {
      assert.equal(body, ''); const video = videos.get(match[1]); assert.ok(video);
      if (match[2]) { response.writeHead(200, { 'content-type': 'video/webm' }); response.end(webm); return; }
      if (video.prompt === 'synthetic-video-query-error' && video.reads++ === 0) { json({}, 404); return; }
      json({ id: match[1], status: 'completed' }); return;
    }
    throw new Error(`Unexpected synthetic route ${request.method} ${route}`);
  } catch (error) { report.serverError = error.stack; response.writeHead(500); response.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;

async function waitFor(predicate, label, timeout = 15000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) { if (await predicate()) return; await delay(80); }
  throw new Error(`Timed out: ${label}`);
}
const domWait = (expression, label, timeout) => waitFor(() => wb.evaluate(`Boolean(${expression})`).catch(() => false), label, timeout);
async function click(expression, inFrame = true) {
  await domWait(`${expression} && !(${expression}).disabled`, `enabled control: ${expression}`);
  const point = await wb.evaluate(`(()=>{const e=${expression};e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();const f=${inFrame ? `${frame}.getBoundingClientRect()` : '{left:0,top:0}'};return{x:f.left+r.left+r.width/2,y:f.top+r.top+r.height/2};})()`);
  for (const type of ['mouseMoved','mousePressed','mouseReleased']) await wb.send('Input.dispatchMouseEvent', {type,...point,button:'left',buttons:type==='mousePressed'?1:0,clickCount:1});
}
const clickPanel = label => click(buttons(panel, label));
async function key(value, code, number, modifiers = 0) { for (const type of ['keyDown','keyUp']) await wb.send('Input.dispatchKeyEvent', {type,key:value,code,windowsVirtualKeyCode:number,modifiers}); }
async function input(expression, text) { await click(expression); await key('a','KeyA',65,2); await key('Backspace','Backspace',8); await wb.send('Input.insertText',{text}); assert.equal(await wb.evaluate(`(${expression}).value`), text); }
async function confirm(pattern, action) {
  let timer;
  const observed = new Promise((resolve, reject) => { timer=setTimeout(()=>reject(new Error('Confirmation missing')),12000); expectedDialog={pattern,resolve,reject}; });
  try { await action(); await observed; } finally { clearTimeout(timer); expectedDialog=null; }
}
async function taskButton(id, label, confirmed = false) {
  const index = (await state()).tasks.slice().reverse().findIndex(task => task.id === id); assert.ok(index >= 0);
  const expression = buttons(`${doc}.querySelectorAll('.wb-generation-task')[${index}]`,label);
  if (confirmed) {
    await confirm(/放弃/,()=>click(expression));
    await waitFor(async()=> (await state()).tasks.find(task=>task.id===id)?.acknowledged, 'task discard receipt');
  } else await click(expression);
}
async function taskState(id, status) { await waitFor(async()=> (await state()).tasks.find(task=>task.id===id)?.status===status,`${id}: ${status}`); }
async function submit(prompt, purpose = 'image') {
  const count = (await state()).tasks.length;
  await input(field('提示词'), prompt); await clickPanel(purpose==='image'?'提交图片任务':'提交视频任务');
  await waitFor(async()=> (await state()).tasks.length===count+1, 'task accepted');
  return (await state()).tasks.at(-1).id;
}
async function authorize(purpose) {
  await clickPanel(purpose==='image'?'图片':'视频');
  await clickPanel('单独允许发送');
  await waitFor(async()=> (await state()).bindings.some(binding=>binding.purpose===purpose&&binding.transmissionAllowed), 'purpose authorized');
  await domWait(`${panel}.querySelector('.wb-generation-consent.on')`, 'visible transmission permission');
}
async function preview(id) { await taskButton(id,'预览'); await domWait(`${doc}.querySelector('[aria-label="生成结果预览"]')`, 'result preview'); }
async function adopt() { await click(buttons(`${doc}.querySelector('[aria-label="生成结果预览"]')`,'采用到画布')); }
async function screenshot(name) { const shot=await wb.send('Page.captureScreenshot',{format:'png'}); await fs.writeFile(path.join(output,name),Buffer.from(shot.result.data,'base64'));report.screenshots.push(name); }
async function nativeSave(name) {
  const target = path.join(output,name);
  await click(`${doc}.querySelector('[aria-label="保存本地项目"]')`);
  await new Promise((resolve,reject)=>execFile('powershell.exe',['-NoProfile','-File',path.join(app,'tests/native-save-dialog.ps1'),'-Action','save','-RootPid',String(child.pid),'-TargetPath',target],{windowsHide:true,timeout:25000},(error,stdout)=>error?reject(error):resolve(stdout)));
  await waitFor(async()=> !(await media()).dirty&&!(await media()).busy, 'written project receipt');
  return JSON.parse(await fs.readFile(target,'utf8'));
}
async function reopen(name) {
  await wb.send('Page.setInterceptFileChooserDialog',{enabled:true});
  const handle=await wb.send('Runtime.evaluate',{expression:`${doc}.querySelector('input[type=file][accept*="json"]')`,returnByValue:false});
  await confirm(/打开项目将替换/,()=>wb.send('DOM.setFileInputFiles',{objectId:handle.result.result.objectId,files:[path.join(output,name)]}));
  await wb.send('Runtime.releaseObject',{objectId:handle.result.result.objectId});
}
async function check(id, fn) {
  try { const evidence=await fn(); report.checks.push({id,status:'passed',evidence:evidence??null}); console.log(`PASS ${id}`); }
  catch(error){report.checks.push({id,status:'failed',error:error.stack});throw error;}
}
try {
  const port=await freePort();
  child=spawn(binary,['--data-dir',path.join(output,'data')],{cwd:root,windowsHide:true,stdio:'ignore',env:{...process.env,WEBVIEW2_USER_DATA_FOLDER:path.join(output,'profile'),WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`}});
  report.pid=child.pid;
  main=await CdpClient.connect(port,'离线验证');
  await main.clickElement('[data-testid="open-palette"]');
  await main.clickElement('.palette-item[data-command-id="page:ability"]');
  for(const [label,value] of [['端点',endpoint],['模型','synthetic-model'],['人设','synthetic persona NEVER-SEND-PRIVATE'],['API Key','synthetic-key']]) {
    await main.typeInto(`Array.from(document.querySelectorAll('[data-page-view="ability"] label')).find(e=>e.querySelector('.field-label')?.textContent.trim()===${JSON.stringify(label)})?.querySelector('input,textarea')`,value);
  }
  await main.clickElement(`Array.from(document.querySelectorAll('[data-page-view="ability"] button')).find(e=>e.textContent.trim()==='应用配置')`);
  await waitFor(async()=> (await main.invoke('prototype_snapshot')).snapshot.modelSettings?.hasApiKey, 'configured synthetic key');
  assert.equal((await main.invoke('prototype_snapshot')).snapshot.externalTransmissionAllowed,false);
  await main.clickElement('.rail [data-scope="studio"]'); await main.clickElement('[data-action="open-workbench"]');
  wb=await CdpClient.connect(port,'Animation Studio'); await wb.send('Page.enable',{});
  wb.socket.addEventListener('message',event=>{ const message=JSON.parse(event.data);if(message.method!=='Page.javascriptDialogOpening')return;const expected=expectedDialog;const accept=!!expected&&expected.pattern.test(message.params.message);void wb.send('Page.handleJavaScriptDialog',{accept}).then(()=>accept?expected.resolve():expected?.reject(new Error(`Unexpected dialog: ${message.params.message}`))); });
  await domWait(`${doc}?.querySelector('.wb-generation-tab')`, 'local generation panel');
  await click(`${doc}.querySelector('.wb-generation-tab')`);
  await domWait(`${panel}?.textContent.includes('桌面已连接')`, 'generation attached');
  png=await wb.evaluate(`(()=>{const c=document.createElement('canvas');c.width=16;c.height=12;const x=c.getContext('2d');x.fillStyle='#308070';x.fillRect(0,0,16,12);return c.toDataURL('image/png').split(',')[1];})()`);
  const encodedVideo=await wb.evaluate(`(async()=>{const c=document.createElement('canvas');c.width=16;c.height=12;const x=c.getContext('2d');const s=c.captureStream(10);const r=new MediaRecorder(s,{mimeType:'video/webm;codecs=vp8'});const parts=[];r.ondataavailable=e=>parts.push(e.data);const done=new Promise(ok=>r.onstop=ok);r.start();for(let i=0;i<4;i++){x.fillStyle=i%2?'#e04080':'#3050e0';x.fillRect(0,0,16,12);await new Promise(ok=>setTimeout(ok,100));}r.stop();await done;s.getTracks().forEach(t=>t.stop());return btoa(String.fromCharCode(...new Uint8Array(await new Blob(parts).arrayBuffer())));})()`);
  webm=Buffer.from(encodedVideo,'base64');
  await check('explicit-permission-and-no-chat-context',async()=>{assert.equal(requests.length,0);assert.equal(await wb.evaluate(`(${buttons(panel,'提交图片任务')}).disabled`),true);await authorize('image');assert.equal(requests.length,0);});
  await check('image-preview-adopt-and-one-step-undo',async()=>{
    const id=await submit('synthetic-image');await taskState(id,'succeeded');await preview(id);
    await domWait(`${doc}.querySelector('.wb-generation-preview img')?.naturalWidth===16`, 'decoded generated image');
    await adopt();await waitFor(async()=>await nodes()===1,'image adopted');assert.equal((await media()).dirty,true);
    await click(`${doc}.querySelector('[title="撤销（Ctrl+Z）"]')`);await waitFor(async()=>await nodes()===0,'single undo');
    await click(`${doc}.querySelector('[title="重做（Ctrl+Shift+Z）"]')`);await waitFor(async()=>await nodes()===1,'redo generated node');
    await screenshot('image-adopted.png');return{id};
  });
  await check('generated-project-native-save-and-reopen',async()=>{
    const saved=await nativeSave('generated.moe-workbench.json');assert.equal(saved.nodes.length,1);assert.ok(saved.nodes[0].metadata.content.startsWith('data:image/png;'));
    await confirm(/新建项目会清空/,()=>click(`${doc}.querySelector('[aria-label="新建项目"]')`));await waitFor(async()=>await nodes()===0,'new project');
    assert.ok(!JSON.stringify(saved).includes('synthetic-key'));
    await reopen('generated.moe-workbench.json');
    await waitFor(async()=>await nodes()===1,'reopened generated media');
    const again=await nativeSave('reopened.moe-workbench.json');assert.deepEqual(again.nodes,saved.nodes);
    await clickPanel('读取任务状态');await authorize('image');
  });
  await check('cancelled-request-keeps-physical-resource-and-rejects-late-success',async()=>{
    const id=await submit('hold-cancel');await waitFor(()=>held.has('hold-cancel'),'held HTTP');await taskButton(id,'请求取消');await taskState(id,'cancelled');
    assert.equal((await state()).activeResources,1);await main.clickElement('[data-testid="quit-application"]');await waitFor(async()=>(await state()).exitBlocked,'resource quit protection');
    held.get('hold-cancel')();held.delete('hold-cancel');await waitFor(async()=>(await state()).activeResources===0,'physical release');
    assert.equal((await state()).tasks.find(task=>task.id===id).resultAvailable,false);assert.equal(await nodes(),1);
    await taskButton(id,'放弃关注',true);await clickPanel('读取任务状态');
  });
  await check('unknown-and-confirmed-rejection-stay-distinct',async()=>{
    const unknown=await submit('synthetic-unknown');await taskState(unknown,'unknown');await taskButton(unknown,'放弃关注',true);
    const rejected=await submit('synthetic-rejected');await taskState(rejected,'failed');await taskButton(rejected,'放弃关注',true);
  });
  await check('successful-unused-result-can-be-discarded',async()=>{const id=await submit('synthetic-unused');await taskState(id,'succeeded');await taskButton(id,'放弃结果',true);assert.equal((await state()).tasks.find(task=>task.id===id).resultAvailable,false);});
  await check('video-submit-refresh-content-and-query-error',async()=>{
    await authorize('video');const id=await submit('synthetic-video-query-error','video');await taskState(id,'running');
    await taskButton(id,'刷新远端');await taskState(id,'unknown');await taskButton(id,'刷新远端');await taskState(id,'succeeded');
    await preview(id);await domWait(`${doc}.querySelector('.wb-generation-preview video')?.videoWidth===16`,'decoded generated video');await adopt();
    await waitFor(async()=>await nodes()===2,'video adopted');await nativeSave('with-video.moe-workbench.json');await screenshot('video-adopted.png');
  });
  await check('lost-adoption-reply-explicit-recovery-remains-reachable',async()=>{
    await clickPanel('图片');const id=await submit('synthetic-recovery');await taskState(id,'succeeded');await preview(id);
    await wb.evaluate(`(()=>{const w=${frame}.contentWindow;const original=w.postMessage;window.__generationReplyDropped=false;w.postMessage=function(message,...args){if(message?.channel==='moe-workbench-generation-v1'&&message?.type==='reply'&&message?.result?.reply?.receipt?.operation==='adopt_result'){window.__generationReplyDropped=true;w.postMessage=original;return;}return Reflect.apply(original,w,[message,...args]);};return true;})()`);
    await adopt();await domWait('window.__generationReplyDropped===true','one real adoption reply dropped');
    await domWait(`${panel}.textContent.includes('采用结果未知')`,'unknown adoption lock',18000);
    await click(buttons(`${doc}.querySelector('[aria-label="生成结果预览"]')`,'关闭预览'));
    await clickPanel('收起生成面板');await click(`${doc}.querySelector('.wb-generation-tab')`);
    await clickPanel('读取桌面项目');await confirm(/恢复画布/,()=>clickPanel('恢复读取的项目'));
    await waitFor(async()=>await nodes()===3,'explicit authoritative recovery');await nativeSave('recovered.moe-workbench.json');await screenshot('recovered.png');
  });
  await check('revocation-invalidates-delayed-generation-result',async()=>{
    const id=await submit('hold-revoke');await waitFor(()=>held.has('hold-revoke'),'held request');await clickPanel('撤回允许');
    await waitFor(async()=>!(await state()).bindings.some(binding=>binding.purpose==='image'&&binding.transmissionAllowed),'revocation receipt');
    held.get('hold-revoke')();held.delete('hold-revoke');await taskState(id,'unknown');assert.equal((await state()).tasks.find(task=>task.id===id).resultAvailable,false);
    await taskButton(id,'放弃关注',true);assert.equal(await nodes(),3);
  });
  await check('project-replacement-rejects-a-late-result-and-preserves-task-evidence',async()=>{
    await authorize('image');const id=await submit('hold-project');await waitFor(()=>held.has('hold-project'),'held old-project request');
    const original=(await state()).tasks.find(task=>task.id===id).source;
    await confirm(/新建项目会清空/,()=>click(`${doc}.querySelector('[aria-label="新建项目"]')`));await waitFor(async()=>await nodes()===0,'new project during request');
    held.get('hold-project')();held.delete('hold-project');await taskState(id,'unknown');
    const task=(await state()).tasks.find(task=>task.id===id);assert.deepEqual(task.source,original);assert.equal(task.resultAvailable,false);assert.equal(await nodes(),0);
    await taskButton(id,'放弃关注',true);await reopen('recovered.moe-workbench.json');await waitFor(async()=>await nodes()===3,'reopen preserved project');
    await nativeSave('final-project.moe-workbench.json');
  });
  await check('normal-exit-and-request-isolation',async()=>{
    assert.ok(!report.serverError,report.serverError);assert.ok(requests.every(request=>request.route.startsWith('/v1/images/')||request.route.startsWith('/v1/videos')));
    await main.clickElement('[data-testid="quit-application"]');const exit=await waitForExit(child);assert.equal(exit.code,0);assert.equal(exit.signal,null);report.cleanup.exit=exit;
    return{requests:requests.length};
  });
  report.status='passed';
} catch(error) {
  report.error=error.stack;console.error(error.message);if(wb){report.frameText=await wb.evaluate(`${doc}.body.innerText.slice(-2400)`).catch(()=>null);await screenshot('failure.png').catch(()=>{});}
} finally {
  for(const release of held.values())release();held.clear();
  if(child&&child.exitCode===null){try{
    if(wb){await waitFor(async()=>(await state()).activeResources===0,'cleanup resources',15000);let current=await state();for(const task of current.tasks){if(task.status==='queued'||task.status==='running')await wb.invoke('prototype_workbench_generation',{documentRevision:current.documentRevision,command:{type:'cancel',taskId:task.id,expectedTaskRevision:task.revision}});current=await state();const latest=current.tasks.find(t=>t.id===task.id);if(!latest.acknowledged&&['unknown','succeeded','failed','cancelled'].includes(latest.status))await wb.invoke('prototype_workbench_generation',{documentRevision:current.documentRevision,command:{type:'acknowledge',taskId:latest.id,expectedTaskRevision:latest.revision}});}const project=await media();if(project.dirty)await wb.invoke('prototype_workbench_project',{command:{type:'discard',expectedRevision:project.revision}});}
    const {snapshot}=await main.invoke('prototype_snapshot');await main.invoke('prototype_window',{command:'quit',context:{expectedBuddyId:snapshot.activeBuddyId??'',expectedBuddiesRevision:snapshot.buddiesRevision}});report.cleanup.exit=await waitForExit(child);assert.equal(report.cleanup.exit.code,0);
  }catch(error){report.cleanup.error=error.message;report.cleanup.forced=true;child.kill();}}
  wb?.close();main?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  report.passed=report.checks.filter(check=>check.status==='passed').length;report.failed=report.checks.filter(check=>check.status==='failed').length;
  report.requests=requests.map(({method,route})=>({method,route}));
  await fs.writeFile(path.join(output,'result.json'),JSON.stringify(report,null,2));console.log(`${report.status}: ${report.passed} passed, ${report.failed} failed; ${path.relative(root,output)}`);
  if(report.status!=='passed'||report.cleanup.forced)process.exitCode=1;
}
