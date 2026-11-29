const test = require('node:test');
const assert = require('node:assert/strict');
const {
  WORKBENCH_GENERATION_CHANNEL,
  parseGenerationCommand,
  parseGenerationIpcRequest,
  parseGenerationResult,
} = require('../.test-build/workbenchGenerationIpc.js');
const { WorkbenchGenerationParentBridge } = require('../.test-build/workbenchGenerationParentBridge.js');

const ctx = { projectId: 'project-1', openGeneration: 1, graphVersion: 1 };
function state(documentRevision, documentSession = null, exitBlocked = false, projectContext = null) {
  return { revision: documentRevision, context: projectContext, catalogRevision: 1, documentRevision, documentSession,
    bindingEpochs: { image: 1, video: 1 }, presets: [], bindings: [], tasks: [], exitBlocked, activeResources: 0 };
}
function ok(s, receipt = null) { return { ok: true, reply: { state: s, receipt, result: null, project: null } }; }
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function makeBridge() {
  const posted = [], calls = [], pending = [];
  let session = null, connected = false, visible = null;
  const bridge = new WorkbenchGenerationParentBridge({
    post: message => posted.push(message),
    invoke: (documentRevision, command) => { const d=deferred(); calls.push({documentRevision,command}); pending.push(d); return d.promise; },
    readProjectState: async () => ({ revision: 3, dirty: false, busy: false, exitBlocked: false }),
    consumeProjectState: () => {},
    session: () => session,
    connected: () => connected,
    onState: value => { visible=value; },
  });
  return {bridge,posted,calls,pending,setReady(s){session=s;connected=true;},get visible(){return visible;}};
}
async function settle(){ await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }
function generationStateReply(docRev, docSession, operation = null, receipt = null) {
  return ok(state(docRev,docSession), receipt);
}

test('DTO 拒绝子页 attach、未知字段、非法尺寸和非安全版本', () => {
  assert.equal(WORKBENCH_GENERATION_CHANNEL, 'moe-workbench-generation-v1');
  assert.deepEqual(parseGenerationCommand({type:'state'}),{type:'state'});
  assert.equal(parseGenerationCommand({type:'attach',session:'load-1'}),null);
  assert.equal(parseGenerationCommand({type:'state',extra:true}),null);
  assert.deepEqual(parseGenerationIpcRequest({documentRevision:null,command:{type:'state'}}),{documentRevision:null,command:{type:'state'}});
  assert.equal(parseGenerationIpcRequest({documentRevision:1,command:{type:'attach',session:'s'}}),null,'子页不能签发 attach');
  assert.equal(parseGenerationIpcRequest({documentRevision:1,command:{type:'state'},extra:true}),null);
  assert.equal(parseGenerationCommand({type:'sync_project',expectedProjectRevision:Number.MAX_SAFE_INTEGER+1,expectedContext:null,projectJson:'{}'}),null);
  assert.equal(parseGenerationCommand({type:'submit',context:ctx,bindingRevision:1,requestId:'r1',purpose:'image',sourceNodeId:null,prompt:'x',size:'1280x720',seconds:null}),null);
  assert.equal(parseGenerationResult({ok:false,code:'secret_error'}, {type:'state'}),null);
});

test('DTO 文本预算按 Unicode 字符一致计算', () => {
  const base={type:'submit',context:ctx,bindingRevision:1,requestId:'req-1',purpose:'image',sourceNodeId:null,prompt:'😀'.repeat(4096),size:'1024x1024',seconds:null};
  assert.notEqual(parseGenerationCommand(base),null);
  assert.equal(parseGenerationCommand({...base,prompt:`${base.prompt}😀`}),null);
});

test('ready/load 交错：load 等待 W2a readiness，attach 后重读项目状态才开放', async () => {
  const h=makeBridge();
  const loading=h.bridge.handleLoad('s1');
  assert.equal(h.calls.length,0);
  h.setReady('s1'); h.bridge.resumeAttach();
  assert.deepEqual(h.calls[0],{documentRevision:null,command:{type:'state'}});
  h.pending[0].resolve(generationStateReply(1,null)); await settle();
  assert.deepEqual(h.calls[1],{documentRevision:1,command:{type:'attach',session:'s1'}});
  h.pending[1].resolve(generationStateReply(2,'s1','attach',{operation:'attach',context:null,taskId:null,requestId:null})); await settle();
  assert.deepEqual(h.calls[2],{documentRevision:2,command:{type:'state'}});
  void h.bridge.handleMessage({}, {}, 'app://local','app://local',{channel:WORKBENCH_GENERATION_CHANNEL,type:'request',session:'s1',id:1,command:{type:'state'}});
  assert.equal(h.calls.length,3,'W2a 项目状态尚未重读时不能派发子页请求');
  h.pending[2].resolve(generationStateReply(2,'s1')); await loading; await settle();
  assert.equal(h.visible.documentSession,'s1');
  assert.ok(h.posted.some(m=>m.type==='state'&&m.state.documentSession==='s1'));
});

test('clean reload 也必须重新 attach；旧 attach 回包不能解锁新 load', async () => {
  const h=makeBridge(); h.setReady('s1');
  const first=h.bridge.handleLoad('s1'); h.pending[0].resolve(generationStateReply(1)); await settle();
  assert.equal(h.calls[1].command.type,'attach');
  h.setReady('s2'); const second=h.bridge.handleLoad('s2'); h.bridge.resumeAttach();
  h.pending[1].resolve(generationStateReply(2,'s1','attach',{operation:'attach',context:null,taskId:null,requestId:null})); await settle();
  assert.equal(h.visible,null);
  assert.equal(h.calls[2].command.type,'state');
  h.pending[2].resolve(generationStateReply(2)); await settle();
  assert.equal(h.calls[3].command.type,'attach');
  h.pending[3].resolve(generationStateReply(3,'s2','attach',{operation:'attach',context:null,taskId:null,requestId:null})); await settle();
  h.pending[4].resolve(generationStateReply(3,'s2')); await second;
  await first; assert.equal(h.visible.documentSession,'s2');
});

test('旧状态读取与授权回包不能回填新 load 或向新页回执', async () => {
  const h=makeBridge(); h.setReady('s1');
  const first=h.bridge.handleLoad('s1');
  h.pending[0].resolve(generationStateReply(1)); await settle();
  h.pending[1].resolve(generationStateReply(2,'s1','attach',{operation:'attach',context:null,taskId:null,requestId:null})); await settle();
  h.pending[2].resolve(generationStateReply(2,'s1')); await first;
  h.bridge.handleInvalidation({revision:3});
  const authorize={type:'authorize',context:ctx,catalogRevision:1,expectedBindingRevision:1,presetId:'preset-1',purpose:'image',model:'model-1'};
  const frame={};
  void h.bridge.handleMessage(frame,frame,'app://local','app://local',{channel:WORKBENCH_GENERATION_CHANNEL,type:'request',session:'s1',id:1,command:authorize});
  assert.equal(h.calls.at(-1).command.type,'authorize');
  h.setReady('s2'); const second=h.bridge.handleLoad('s2');
  h.pending[3].resolve(generationStateReply(4,'s1')); await settle();
  h.pending[4].resolve(ok(state(4,'s1',false,ctx),{operation:'authorize',context:ctx,taskId:null,requestId:null})); await settle();
  assert.equal(h.visible,null);
  assert.equal(h.posted.filter(m=>m.type==='reply'&&m.session==='s1').length,0);
  h.pending[5].resolve(generationStateReply(4)); await settle();
  h.pending[6].resolve(generationStateReply(5,'s2','attach',{operation:'attach',context:null,taskId:null,requestId:null})); await settle();
  h.pending[7].resolve(generationStateReply(5,'s2')); await second;
  assert.equal(h.visible.documentSession,'s2');
});

test('origin/session/id 校验与 4 请求并发限制；未知变更只回 unknown_result 不重发', async () => {
  const h=makeBridge(); h.setReady('s');
  const loading=h.bridge.handleLoad('s');
  h.pending[0].resolve(generationStateReply(1)); await settle();
  h.pending[1].resolve(generationStateReply(2,'s','attach',{operation:'attach',context:null,taskId:null,requestId:null})); await settle();
  h.pending[2].resolve(generationStateReply(2,'s')); await loading;
  const frame={};
  const msg=(id,command={type:'state'})=>({channel:WORKBENCH_GENERATION_CHANNEL,type:'request',session:'s',id,command});
  await h.bridge.handleMessage({},frame,'app://local','app://local',msg(1));
  assert.equal(h.calls.length,3);
  await h.bridge.handleMessage(frame,frame,'https://evil.example','app://local',msg(1));
  assert.equal(h.calls.length,3,'异源消息不得派发');
  for(let id=1;id<=5;id++) void h.bridge.handleMessage(frame,frame,'app://local','app://local',msg(id,id===1?{type:'sync_project',expectedProjectRevision:1,expectedContext:null,projectJson:'{}'}:{type:'state'}));
  await settle();
  assert.equal(h.calls.length,5,'concurrent state requests share one host read');
  assert.equal(h.calls[3].command.type,'sync_project');
  assert.ok(h.posted.some(m=>m.type==='reply'&&m.result?.code==='bridge_busy'));
  h.pending[3].resolve({ok:false,code:'unknown_result'}); await settle();
  h.pending[4].resolve(ok(state(2,'s'))); await settle();
  assert.equal(h.calls.length,5);
});

test('读取失败清除可执行状态；任务退出阻塞由状态投影保留', async () => {
  const h=makeBridge(); h.setReady('s');
  const loading=h.bridge.handleLoad('s');
  h.pending[0].resolve(generationStateReply(1)); await settle();
  h.pending[1].resolve(generationStateReply(2,'s','attach',{operation:'attach',context:null,taskId:null,requestId:null})); await settle();
  h.pending[2].resolve(generationStateReply(2,'s',null)); await loading;
  assert.equal(h.visible.exitBlocked,false);
  h.bridge.handleInvalidation({revision:3});
  h.pending[3].resolve({ok:false,code:'unknown_result'}); await settle();
  assert.equal(h.visible,null);
  assert.equal(parseGenerationResult(ok(state(2,'s',true)),{type:'state'}).ok,true);
});

async function attachedBridge() {
  const h = makeBridge(); h.setReady('s');
  const loading = h.bridge.handleLoad('s');
  h.pending[0].resolve(generationStateReply(1)); await settle();
  h.pending[1].resolve(generationStateReply(2,'s','attach',{operation:'attach',context:null,taskId:null,requestId:null})); await settle();
  h.pending[2].resolve(generationStateReply(2,'s')); await loading;
  return h;
}

test('explicit state recovers a committed attach whose reply was lost', async () => {
  const h = makeBridge(); h.setReady('s');
  const loading = h.bridge.handleLoad('s');
  h.pending[0].resolve(generationStateReply(1)); await settle();
  h.pending[1].resolve({ ok: false, code: 'unknown_result' }); await loading;
  const frame = {};
  const recovery = h.bridge.handleMessage(frame, frame, 'app://local', 'app://local', {
    channel: WORKBENCH_GENERATION_CHANNEL, type: 'request', session: 's', id: 1, command: { type: 'state' },
  });
  assert.equal(h.calls.length, 3, 'state recovery must query instead of rejecting locally');
  h.pending[2].resolve(generationStateReply(2, 's')); await recovery;
  assert.equal(h.visible.documentSession, 's');
  assert.equal(h.calls.filter(call => call.command.type === 'attach').length, 1, 'attach is not replayed');
  assert.ok(h.posted.some(message => message.type === 'reply' && message.id === 1 && message.result.ok));
  h.bridge.dispose();
});

test('successive task invalidations remain observable after the second update', async () => {
  const h = await attachedBridge();
  for (const revision of [3, 4, 5, 6]) {
    const before = h.calls.length;
    h.bridge.handleInvalidation({ revision }); await settle();
    assert.equal(h.calls.length, before + 1, `update ${revision} must be read`);
    h.pending.at(-1).resolve(ok({ ...state(2,'s'), revision })); await settle();
    assert.equal(h.visible.revision, revision);
  }
  h.bridge.dispose();
});

test('concurrent invalidations coalesce to one in-flight read and one trailing refresh', async () => {
  const h = await attachedBridge();
  h.bridge.handleInvalidation({revision:3});
  h.bridge.handleInvalidation({revision:4});
  h.bridge.handleInvalidation({revision:5});
  assert.equal(h.calls.length,4,'only one state read is in flight');
  h.pending[3].resolve(ok({...state(2,'s'),revision:3})); await settle();
  assert.equal(h.calls.length,5,'the waiting marker starts exactly one follow-up read');
  h.pending[4].resolve(ok({...state(2,'s'),revision:5})); await settle();
  assert.equal(h.visible.revision,5);
  h.bridge.dispose();
});

test('an explicit state read restores the bridge after a failed read', async () => {
  const h = await attachedBridge(); const frame = {};
  h.bridge.handleInvalidation({revision:3});
  h.pending[3].resolve({ok:false,code:'unknown_result'}); await settle();
  assert.equal(h.visible,null);
  const request = h.bridge.handleMessage(frame,frame,'app://local','app://local',{
    channel:WORKBENCH_GENERATION_CHANNEL,type:'request',session:'s',id:1,command:{type:'state'},
  });
  assert.equal(h.calls[4].command.type,'state');
  h.pending[4].resolve(ok({...state(2,'s'),revision:4})); await request;
  assert.equal(h.visible.revision,4);
  assert.ok(h.posted.some(m=>m.type==='reply'&&m.session==='s'&&m.id===1&&m.result?.ok===true));
  h.bridge.dispose();
});

test('an explicit child state query joins an in-flight invalidation read', async () => {
  const h = await attachedBridge(); const frame = {};
  h.bridge.handleInvalidation({revision:3});
  const query = h.bridge.handleMessage(frame,frame,'app://local','app://local',{
    channel:WORKBENCH_GENERATION_CHANNEL,type:'request',session:'s',id:1,command:{type:'state'},
  });
  assert.equal(h.calls.length,4,'the child query must share the active host state read');
  h.pending[3].resolve(ok({...state(2,'s'),revision:3})); await query;
  assert.equal(h.posted.filter(m=>m.type==='reply'&&m.id===1&&m.result?.ok===true).length,1);
  assert.equal(h.visible.revision,3);
  h.bridge.dispose();
});

test('a delayed mutation receipt cannot roll back a newer state read', async () => {
  const h = await attachedBridge(); const frame = {};
  const authorize={type:'authorize',context:ctx,catalogRevision:1,expectedBindingRevision:1,presetId:'preset-1',purpose:'image',model:'model-1'};
  const mutation=h.bridge.handleMessage(frame,frame,'app://local','app://local',{channel:WORKBENCH_GENERATION_CHANNEL,type:'request',session:'s',id:1,command:authorize});
  const read=h.bridge.handleMessage(frame,frame,'app://local','app://local',{channel:WORKBENCH_GENERATION_CHANNEL,type:'request',session:'s',id:2,command:{type:'state'}});
  h.pending[4].resolve(ok({...state(2,'s',false,ctx),revision:5})); await read;
  h.pending[3].resolve(ok({...state(2,'s',false,ctx),revision:4},{operation:'authorize',context:ctx,taskId:null,requestId:null})); await mutation;
  assert.equal(h.visible.revision, 5);
  h.bridge.dispose();
});
