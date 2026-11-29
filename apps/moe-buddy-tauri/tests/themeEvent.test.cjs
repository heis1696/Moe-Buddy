const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

// 跨窗主题：协议名冻结、事件负载三字段白名单、只接受主窗上报、
// 接收方把 data-theme 与 --h/--cm 写到 html，复位值清除覆盖。
// platform/tauri.ts 依赖 @tauri-apps/api，用受控替身在 vm 里执行真实源码。

const { IPC } = require('../.test-build/protocol.js');
const {
  THEME_EVENT_DEFAULT,
  THEME_EVENT_KEYS,
  parseThemeEvent,
  themeEventCssVars,
  themeEventIsDefault,
} = require('../.test-build/theme.js');

const plain = (value) => JSON.parse(JSON.stringify(value));
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeStyle() {
  return {
    props: {},
    setProperty(name, value) {
      this.props[name] = value;
    },
    removeProperty(name) {
      delete this.props[name];
    },
    getPropertyValue(name) {
      return this.props[name] ?? '';
    },
  };
}

function tauriModule(label = 'main', invokeResponder = null) {
  const sourcePath = path.join(__dirname, '../src/platform/tauri.ts');
  const script = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const invokes = [];
  const listeners = [];
  const observers = [];
  const documentElement = { dataset: {}, style: fakeStyle() };
  const themedElement = { style: fakeStyle() };
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.disconnected = false;
      observers.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
  }
  const exported = { exports: {} };
  const context = {
    module: exported,
    exports: exported.exports,
    console,
    setTimeout,
    clearTimeout,
    document: {
      documentElement,
      querySelector: (selector) => (selector === '.themed' ? themedElement : null),
    },
    window: {
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    },
    MutationObserver: FakeMutationObserver,
    require(name) {
      if (name === '@tauri-apps/api/core') {
        return {
          isTauri: () => true,
          invoke: async (command, args) => {
            invokes.push({ command, args });
            if (invokeResponder !== null) return invokeResponder(command, args);
            return null;
          },
        };
      }
      if (name === '@tauri-apps/api/event') {
        return {
          listen: async (eventName, callback) => {
            listeners.push({ eventName, callback });
            return () => {};
          },
        };
      }
      if (name === '@tauri-apps/api/window') {
        return {
          getCurrentWindow: () => ({ label, onDragDropEvent: async () => () => {} }),
        };
      }
      if (name.startsWith('../core/')) {
        return require(path.join(__dirname, '../.test-build', name.slice('../core/'.length) + '.js'));
      }
      throw new Error(`Unexpected platform dependency: ${name}`);
    },
  };
  vm.runInNewContext(script, context, { filename: sourcePath });
  return {
    api: exported.exports,
    invokes,
    listeners,
    observers,
    documentElement,
    themedElement,
    mutate() {
      for (const observer of observers) {
        if (!observer.disconnected) observer.callback([], observer);
      }
    },
  };
}

test('主题事件：IPC 名冻结为 prototype_theme / prototype://theme，负载三字段', () => {
  assert.equal(IPC.theme, 'prototype_theme');
  assert.equal(IPC.themeEvent, 'prototype://theme');
  assert.equal(IPC.themeState, 'prototype_theme_state');
  assert.deepEqual([...THEME_EVENT_KEYS].sort(), ['chroma', 'hue', 'mode']);
  assert.deepEqual({ ...THEME_EVENT_DEFAULT }, { hue: 150, chroma: 1, mode: 'light' });

  const accepted = parseThemeEvent({ hue: 280, chroma: 0.75, mode: 'dark' });
  assert.deepEqual(accepted, { hue: 280, chroma: 0.75, mode: 'dark' });
  assert.equal(parseThemeEvent({ hue: 0, chroma: 0, mode: 'light' }).hue, 0);
  assert.equal(parseThemeEvent({ hue: 359, chroma: 1.6, mode: 'dark' }).chroma, 1.6);
});

test('主题事件：未知字段、缺字段、越界与未知模式一律整条丢弃', () => {
  const rejected = [
    null,
    [],
    'theme',
    { hue: 200, chroma: 0.8 },
    { hue: 200, chroma: 0.8, mode: 'dark', extra: 1 },
    { hue: 200, chroma: 0.8, mode: 'auto' },
    { hue: 200, chroma: 0.8, mode: 'DARK' },
    { hue: 360, chroma: 0.8, mode: 'dark' },
    { hue: -1, chroma: 0.8, mode: 'dark' },
    { hue: 200.5, chroma: 0.8, mode: 'dark' },
    { hue: 200, chroma: 1.7, mode: 'dark' },
    { hue: 200, chroma: Number.NaN, mode: 'dark' },
    { hue: 200, chroma: '0.8', mode: 'dark' },
  ];
  for (const payload of rejected) {
    assert.equal(parseThemeEvent(payload), null, JSON.stringify(payload));
  }
});

test('主题事件：默认值判定与 CSS 变量映射', () => {
  assert.equal(themeEventIsDefault({ ...THEME_EVENT_DEFAULT }), true);
  assert.equal(themeEventIsDefault({ hue: 150, chroma: 1, mode: 'dark' }), false);
  assert.deepEqual(themeEventCssVars({ ...THEME_EVENT_DEFAULT }), {});
  assert.deepEqual(themeEventCssVars({ hue: 280, chroma: 0.75, mode: 'dark' }), {
    '--h': '280',
    '--cm': '0.75',
  });
  assert.deepEqual(themeEventCssVars({ hue: 42, chroma: 0.3333333, mode: 'light' }), {
    '--h': '42',
    '--cm': '0.333',
  });
});

test('主题上报：broadcastTheme 只由 main 调用 prototype_theme，参数严格三字段', async () => {
  const main = tauriModule('main');
  await main.api.broadcastTheme({ hue: 280, chroma: 0.75, mode: 'dark' });
  assert.equal(main.invokes.length, 1);
  assert.equal(main.invokes[0].command, 'prototype_theme');
  assert.deepEqual(Object.keys(plain(main.invokes[0].args)), ['theme']);
  assert.deepEqual(plain(main.invokes[0].args.theme), { hue: 280, chroma: 0.75, mode: 'dark' });
  assert.deepEqual(Object.keys(plain(main.invokes[0].args.theme)).sort(), ['chroma', 'hue', 'mode']);

  // 越界负载在适配层就拒绝，不发出任何命令。
  await assert.rejects(
    () => main.api.broadcastTheme({ hue: 999, chroma: 0.75, mode: 'dark' }),
    /主题参数/,
  );
  await assert.rejects(
    () => main.api.broadcastTheme({ hue: 200, chroma: 0.75, mode: 'dark', extra: 1 }),
    /主题参数/,
  );
  assert.equal(main.invokes.length, 1);

  // 浮窗不能上报。
  const pet = tauriModule('pet');
  await assert.rejects(
    () => pet.api.broadcastTheme({ hue: 280, chroma: 0.75, mode: 'dark' }),
    /主窗口/,
  );
  assert.equal(pet.invokes.length, 0);
});

test('主题接收：listenThemeEvents 校验后写 html，复位值清除内联覆盖', async () => {
  const view = tauriModule('bubble');
  const received = [];
  const receiver = view.api.createThemeStateReceiver((payload) => received.push(payload));
  const unlisten = await view.api.listenThemeEvents(receiver.onEvent);
  assert.equal(view.listeners.length, 1);
  assert.equal(view.listeners[0].eventName, 'prototype://theme');

  view.listeners[0].callback({ payload: { hue: 210, chroma: 0.7, mode: 'dark' } });
  assert.equal(view.documentElement.dataset.theme, 'dark');
  assert.equal(view.documentElement.style.getPropertyValue('--h'), '210');
  assert.equal(view.documentElement.style.getPropertyValue('--cm'), '0.7');
  assert.deepEqual(plain(received.at(-1)), { hue: 210, chroma: 0.7, mode: 'dark' });

  // 非法负载整条丢弃：既不更新 DOM，也给调用方 null。
  view.listeners[0].callback({
    payload: { hue: 210, chroma: 0.7, mode: 'dark', persona: '夹带' },
  });
  assert.equal(view.documentElement.style.getPropertyValue('--h'), '210');
  assert.equal(received.at(-1), null);

  // 复位值：清掉 data-theme 与内联 --h/--cm，回到令牌基准。
  view.listeners[0].callback({ payload: { ...THEME_EVENT_DEFAULT } });
  assert.equal('theme' in view.documentElement.dataset, false);
  assert.equal(view.documentElement.style.getPropertyValue('--h'), '');
  assert.equal(view.documentElement.style.getPropertyValue('--cm'), '');
  assert.equal(themeEventIsDefault(received.at(-1)), true);
  receiver.close();
  await unlisten();
});

test('主题补拉：pullThemeState 应用宿主缓存主题；失败保持基准外观', async () => {
  // 装载晚于主窗首份上报的浮窗：注册监听后补拉一次宿主缓存的最近主题。
  const view = tauriModule('pet', (command) => {
    if (command === 'prototype_theme_state') return { hue: 258, chroma: 0.8, mode: 'dark' };
    return null;
  });
  const payload = await view.api.pullThemeState();
  assert.deepEqual(plain(payload), { hue: 258, chroma: 0.8, mode: 'dark' });
  assert.equal(view.invokes[0].command, 'prototype_theme_state');
  assert.equal(view.documentElement.dataset.theme, 'dark');
  assert.equal(view.documentElement.style.getPropertyValue('--h'), '258');
  assert.equal(view.documentElement.style.getPropertyValue('--cm'), '0.8');

  // 命令失败（宿主未就绪等）只返回 null，不改写根节点，保持令牌基准外观。
  const failing = tauriModule('menu', (command) => {
    if (command === 'prototype_theme_state') throw new Error('raw host failure');
    return null;
  });
  assert.equal(await failing.api.pullThemeState(), null);
  assert.equal('theme' in failing.documentElement.dataset, false);
  assert.equal(failing.documentElement.style.getPropertyValue('--h'), '');
});

test('主题接收：补拉期间的新事件使旧查询失效，关闭后迟到回包不应用', async () => {
  let resolveRead;
  const view = tauriModule('bubble', (command) => {
    if (command === 'prototype_theme_state') {
      return new Promise((resolve) => { resolveRead = resolve; });
    }
    return null;
  });
  const delivered = [];
  const receiver = view.api.createThemeStateReceiver((payload) => delivered.push(payload));
  const unlisten = await view.api.listenThemeEvents(receiver.onEvent);
  const pulling = receiver.pull();
  await flush();
  view.listeners[0].callback({ payload: { hue: 280, chroma: 0.9, mode: 'dark' } });
  resolveRead({ hue: 210, chroma: 0.7, mode: 'light' });
  assert.equal(await pulling, null, '旧补拉不应覆盖事件');
  assert.equal(view.documentElement.dataset.theme, 'dark');
  assert.equal(view.documentElement.style.getPropertyValue('--h'), '280');
  assert.equal(delivered.length, 1);

  let resolveLate;
  let lateAttempts = 0;
  const closing = tauriModule('menu', (command) => {
    if (command === 'prototype_theme_state') {
      lateAttempts += 1;
      return new Promise((resolve) => { resolveLate = resolve; });
    }
    return null;
  });
  const closeReceiver = closing.api.createThemeStateReceiver((payload) => delivered.push(payload));
  const latePull = closeReceiver.pull();
  await flush();
  closeReceiver.close();
  resolveLate({ hue: 210, chroma: 0.7, mode: 'dark' });
  assert.equal(await latePull, null);
  assert.equal(lateAttempts, 1, '卸载后不再重试');
  assert.equal('theme' in closing.documentElement.dataset, false);
  await unlisten();
  receiver.close();
});

test('主题上报：主窗观察 html 深浅色与 .themed 变量，仅在变化时上报', async () => {
  const main = tauriModule('main');
  const stop = main.api.startThemeBroadcast();
  await flush();
  // 初始应用：无主题时上报复位基准。
  assert.equal(main.invokes.length, 1);
  assert.deepEqual(plain(main.invokes[0].args.theme), { hue: 150, chroma: 1, mode: 'light' });

  // 切深色 + 切换伙伴：html[data-theme] 与 .themed 的 --h/--cm 一起变化。
  main.documentElement.dataset.theme = 'dark';
  main.themedElement.style.props['--h'] = '280';
  main.themedElement.style.props['--cm'] = '0.9';
  main.mutate();
  await flush();
  assert.equal(main.invokes.length, 2);
  assert.equal(main.invokes.at(-1).command, 'prototype_theme');
  assert.deepEqual(plain(main.invokes.at(-1).args.theme), { hue: 280, chroma: 0.9, mode: 'dark' });

  // 相同值不重复上报。
  main.mutate();
  await flush();
  assert.equal(main.invokes.length, 2);

  // 只切深浅色也要重新上报同一伙伴色相。
  main.documentElement.dataset.theme = 'light';
  main.mutate();
  await flush();
  assert.deepEqual(plain(main.invokes.at(-1).args.theme), { hue: 280, chroma: 0.9, mode: 'light' });

  // 撤权清场/未连接时 .themed 没有伙伴变量：必须上报复位值，
  // 不能拿「默认色相＋当前深色」拼出一份假主题覆盖宿主的撤权复位。
  delete main.themedElement.style.props['--h'];
  delete main.themedElement.style.props['--cm'];
  main.documentElement.dataset.theme = 'dark';
  main.mutate();
  await flush();
  assert.equal(main.invokes.length, 4);
  assert.deepEqual(plain(main.invokes.at(-1).args.theme), { hue: 150, chroma: 1, mode: 'light' });
  assert.equal(themeEventIsDefault(main.invokes.at(-1).args.theme), true);

  stop();
  main.documentElement.dataset.theme = 'dark';
  main.mutate();
  await flush();
  assert.equal(main.invokes.length, 4, '解绑后不再观察');
});

test('主题上报：main.ts 只在主窗挂接 startThemeBroadcast，页面不被改写', () => {
  const mainSource = fs.readFileSync(path.join(__dirname, '../src/main.ts'), 'utf8');
  assert.match(mainSource, /import \{[^}]*startThemeBroadcast[^}]*\} from '\.\/platform\/tauri'/);
  const hooks = mainSource.match(/startThemeBroadcast\(\)/g) ?? [];
  assert.equal(hooks.length, 1, '挂接点只允许一处');
  const mainBranch = mainSource.slice(mainSource.indexOf("if (page === 'main')"));
  assert.ok(
    mainBranch.indexOf('startThemeBroadcast()') < mainBranch.indexOf('createApp(MainView)'),
    '主窗挂载前开始观察主题',
  );
});

test('主题补拉：宿主读取单次抖动有界重试，成功即返回；连败三次返回 null', async () => {
  let attempts = 0;
  const recovered = tauriModule('pet', (command) => {
    if (command === 'prototype_theme_state') {
      attempts += 1;
      if (attempts <= 2) throw new Error('synthetic transient ipc failure');
      return { hue: 210, chroma: 0.8, mode: 'dark' };
    }
    return null;
  });
  const payload = await recovered.api.pullThemeState();
  assert.deepEqual(plain(payload), { hue: 210, chroma: 0.8, mode: 'dark' });
  assert.equal(attempts, 3, '重试必须落在第三次成功，不放大为无限重试');
  assert.equal(recovered.documentElement.dataset.theme, 'dark');

  let failures = 0;
  const exhausted = tauriModule('pet', (command) => {
    if (command === 'prototype_theme_state') {
      failures += 1;
      throw new Error('synthetic persistent ipc failure');
    }
    return null;
  });
  assert.equal(await exhausted.api.pullThemeState(), null);
  assert.equal(failures, 3, '连败三次后停止，保持令牌基准外观');
});
