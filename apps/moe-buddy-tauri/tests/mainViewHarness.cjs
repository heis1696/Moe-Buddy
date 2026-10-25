const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const vue = require('vue');

// V2-1 拆分后的 MainView 测试装载器：执行真实 MainView <script setup> 与
// src/app/composables/ 下的真实组合式函数源码，仅替换平台 IPC、核心模块
// （.test-build 构建产物）与呈现组件（空模块）。四条生命周期/导航回归共用，
// 断言仍在各自测试文件内，等价迁移不削弱。
const APP_DIR = path.join(__dirname, '..', 'src', 'app');
const MAIN_VIEW_PATH = path.join(APP_DIR, 'MainView.vue');
const COMPOSABLES_DIR = path.join(APP_DIR, 'composables');
const CORE_BUILD = path.join(__dirname, '..', '.test-build');

function transpile(source, filename) {
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

/**
 * 组装 MainView/composables 共用的 require 解析。
 * - `tauri`：受控 IPC 替身（各测试自带行为）；
 * - `vueModule`：真实 vue + 替换后的组件生命周期钩子；
 * - 呈现组件与样式一律空模块；注册表就地求值同一份 registry.ts。
 * 组合式函数模块在每个组件实例内重新求值（不做跨实例缓存）：组合式函数
 * 自身无状态，但它们在模块顶层 require 平台 IPC 替身，跨实例缓存会把
 * 第一个实例的替身永久绑进模块闭包，后续实例的受控 IPC 就再也收不到调用。
 */
function createModuleRequire({ tauri, vueModule, contextGlobals }) {
  const moduleCache = new Map();
  function requireShim(specifier) {
    if (specifier === 'vue') return vueModule;
    if (specifier.endsWith('../platform/tauri')) return tauri;
    if (specifier.includes('../core/')) {
      const name = specifier.slice(specifier.indexOf('../core/') + '../core/'.length);
      return require(path.join(CORE_BUILD, `${name}.js`));
    }
    if (specifier.endsWith('/registry')) {
      return require(path.join(__dirname, 'pageRegistry.cjs')).loadPageRegistry();
    }
    // 组合式函数只服务模板交互（日志台吸附滚动等）；本测试只执行脚本逻辑，不渲染模板。
    if (specifier.endsWith('composables/useDiagnosticsFeed')) {
      return { useDiagnosticsFeed: () => ({}) };
    }
    if (specifier.includes('composables/')) {
      const name = specifier.slice(specifier.indexOf('composables/') + 'composables/'.length);
      const cacheKey = `composables/${name}`;
      if (moduleCache.has(cacheKey)) return moduleCache.get(cacheKey);
      const file = path.join(COMPOSABLES_DIR, name.endsWith('.ts') ? name : `${name}.ts`);
      const output = transpile(fs.readFileSync(file, 'utf8'), file);
      const exported = { exports: {} };
      // 组合式函数与 MainView 共享同一组上下文全局（document、setTimeout 等）：
      // detachListeners 等路径会触及它们，缺了会在重读链路里静默失败。
      const moduleContext = Object.assign(
        {},
        contextGlobals,
        { module: exported, exports: exported.exports, require: requireShim },
      );
      vm.runInNewContext(output, moduleContext, { filename: file });
      moduleCache.set(cacheKey, exported.exports);
      return exported.exports;
    }
    // 主视图样式是副作用导入；脚本级回归不渲染模板，样式等价性由模板契约测试与构建检查。
    // 组件化后视图脚本会导入 base/shell/pages 呈现组件；一律空模块。
    if (/(\.vue|\.css)$/.test(specifier)) return {};
    throw new Error(`Unexpected dependency: ${specifier}`);
  }
  return requireShim;
}

/** 读取 MainView <script setup> 并附加探针代码后转译。 */
function transpiledMainViewScript(probeSource) {
  const source = fs.readFileSync(MAIN_VIEW_PATH, 'utf8')
    .match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1];
  return transpile(source + (probeSource ?? ''), MAIN_VIEW_PATH);
}

module.exports = {
  createModuleRequire,
  transpiledMainViewScript,
};
