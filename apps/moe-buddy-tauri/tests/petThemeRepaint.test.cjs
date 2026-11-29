const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const { parseComputedColor, renderCatFrame } = require('../.test-build/catFrame.js');

// 真实 PetView 的主题重绘回归：prototype://theme 事件到达后，内置形象必须按
// html 上新的 --pet-body/--pet-line 计算值重绘；素材包帧自带像素，不重绘。
const SOURCE_PATH = path.join(__dirname, '../src/app/PetView.vue');

function component() {
  const source = fs
    .readFileSync(SOURCE_PATH, 'utf8')
    .match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
  const script = ts.transpileModule(
    source
      + `
    module.exports.probe = {
      canvasRef, frame,
      handleFrame,
      startThemeProtocol,
      currentSource: () => sourceFrame,
    };
  `,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;

  const tokens = { '--pet-body': '', '--pet-line': '' };
  const themeHandlers = [];
  const maskCalls = [];
  const pixelRequests = [];
  const canvases = [];
  let probe = null;

  function makeCanvas() {
    const canvas = {
      width: 0,
      height: 0,
      getContext() {
        return {
          canvas,
          clearRect() {},
          drawImage() {},
          putImageData(image) {
            canvases.push(image);
          },
        };
      },
    };
    canvases.push(canvas);
    return canvas;
  }

  const platform = {
    createThemeStateReceiver: (handler) => ({ onEvent: handler, pull: async () => null, close() {} }),
    setHitMask: async (mask) => {
      maskCalls.push(mask);
    },
    requestMaterialPixels: (triple) =>
      new Promise((resolve, reject) => pixelRequests.push({ triple, resolve, reject })),
    listenFrameEvents: async () => () => {},
    listenHitMaskErrorEvents: async () => () => {},
    listenThemeEvents: async (handler) => {
      themeHandlers.push(handler);
      return () => {};
    },
    requestFrame: async () => {
      throw new Error('requestFrame is not used by this probe');
    },
    invokeWindowCommand: async () => {},
  };

  const exported = { exports: {} };
  const context = {
    module: exported,
    exports: exported.exports,
    setTimeout,
    clearTimeout,
    getComputedStyle: () => ({
      getPropertyValue: (name) => tokens[name] ?? '',
    }),
    window: {
      innerWidth: 320,
      innerHeight: 320,
      devicePixelRatio: 1,
      matchMedia: () => ({ addEventListener() {}, removeEventListener() {} }),
    },
    document: {
      createElement: (tag) => {
        if (tag !== 'canvas') throw new Error(`Unexpected element: ${tag}`);
        return makeCanvas();
      },
      documentElement: { dataset: {} },
    },
    ImageData: class {
      constructor(data, width, height) {
        this.data = data;
        this.width = width;
        this.height = height;
      }
    },
    require(name) {
      if (name === 'vue') {
        return { ...require('vue'), onMounted() {}, onBeforeUnmount() {} };
      }
      if (name === '../platform/tauri') return platform;
      if (name.startsWith('../core/')) {
        return require(path.join(__dirname, '../.test-build', name.slice('../core/'.length) + '.js'));
      }
      throw new Error(`Unexpected component dependency: ${name}`);
    },
  };
  vm.runInNewContext(script, context, { filename: SOURCE_PATH });
  probe = exported.exports.probe;
  probe.canvasRef.value = makeCanvas();

  return {
    api: probe,
    tokens,
    themeHandlers,
    pixelRequests,
  };
}

function builtinFrame(presentationSequence, frameIndex) {
  return {
    resourceGeneration: 1,
    playbackGeneration: 1,
    presentationSequence,
    source: 'builtin',
    clipId: 'idle-four-frame',
    frameIndex,
    width: 320,
    height: 320,
    paused: false,
    faulted: false,
  };
}

function packageFrame(presentationSequence) {
  return {
    resourceGeneration: 1,
    playbackGeneration: 1,
    presentationSequence,
    source: 'package',
    clipId: 'idle',
    frameIndex: 0,
    width: 512,
    height: 512,
    paused: false,
    faulted: false,
  };
}

function rgba(width, height, value) {
  const data = new Uint8Array(width * height * 4);
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    data[pixel * 4] = value;
    data[pixel * 4 + 1] = value;
    data[pixel * 4 + 2] = value;
    data[pixel * 4 + 3] = 255;
  }
  return data.buffer;
}

function frameBytes(source) {
  return Buffer.from(source.data);
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function flush() {
  await tick();
  await tick();
}

test('PetView 主题事件：内置帧按新的 --pet-body/--pet-line 重绘，alpha 不变', async () => {
  const instance = component();
  const bodyLight = parseComputedColor('oklch(0.93 0.045 150)');
  const lineLight = parseComputedColor('oklch(0.55 0.06 150)');
  const bodyDark = parseComputedColor('oklch(0.82 0.05 258)');
  const lineDark = parseComputedColor('oklch(0.45 0.05 258)');

  instance.tokens['--pet-body'] = 'oklch(0.93 0.045 150)';
  instance.tokens['--pet-line'] = 'oklch(0.55 0.06 150)';
  instance.api.handleFrame(builtinFrame(1, 0));
  assert.deepEqual(
    frameBytes(instance.api.currentSource()),
    Buffer.from(renderCatFrame(320, 320, 0, { body: bodyLight, line: lineLight }).data),
    'builtin frame must render with the token palette in effect',
  );

  await instance.api.startThemeProtocol();
  assert.equal(instance.themeHandlers.length, 1);
  instance.tokens['--pet-body'] = 'oklch(0.82 0.05 258)';
  instance.tokens['--pet-line'] = 'oklch(0.45 0.05 258)';
  instance.themeHandlers[0]({ hue: 258, chroma: 0.8, mode: 'dark' });
  assert.deepEqual(
    frameBytes(instance.api.currentSource()),
    Buffer.from(renderCatFrame(320, 320, 0, { body: bodyDark, line: lineDark }).data),
    'theme event must repaint the builtin frame with the new tokens',
  );

  // 命中掩码依赖 alpha：重绘只换主色，alpha 必须逐像素不变。
  const repainted = instance.api.currentSource();
  const legacy = renderCatFrame(320, 320, 0);
  for (let pixel = 0; pixel < 320 * 320; pixel += 1) {
    assert.equal(repainted.data[pixel * 4 + 3], legacy.data[pixel * 4 + 3]);
  }
});

test('PetView 主题事件：素材包帧不重绘；令牌缺失时回退内置配色', async () => {
  const instance = component();
  instance.api.handleFrame(packageFrame(1));
  assert.equal(instance.pixelRequests.length, 1);
  instance.pixelRequests[0].resolve(rgba(512, 512, 9));
  await flush();
  const before = frameBytes(instance.api.currentSource());

  await instance.api.startThemeProtocol();
  instance.tokens['--pet-body'] = 'oklch(0.82 0.05 258)';
  instance.tokens['--pet-line'] = 'oklch(0.45 0.05 258)';
  instance.themeHandlers[0]({ hue: 258, chroma: 0.8, mode: 'dark' });
  assert.deepEqual(
    frameBytes(instance.api.currentSource()),
    before,
    'package frames own their pixels and must not be repainted on theme events',
  );

  // 令牌无法解析时回退内置配色（与无参渲染逐字节一致）。
  const fallback = component();
  fallback.api.handleFrame(builtinFrame(1, 0));
  assert.deepEqual(
    frameBytes(fallback.api.currentSource()),
    Buffer.from(renderCatFrame(320, 320, 0).data),
  );
});
