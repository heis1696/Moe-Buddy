const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const vm = require('node:vm');

// MainView 脚本引用的页面注册表是生产 TS 源码。组件生命周期回归在 VM 内执行
// 生产脚本时，用同一份源码就地求值出模块实例，避免测试夹具复制页面映射造成漂移。
// registry.ts 只有常量与 type 导入，无运行时依赖，可独立求值。
let cached = null;

function loadPageRegistry() {
  if (cached !== null) return cached;
  const file = path.join(__dirname, '../src/app/pages/registry.ts');
  const source = fs.readFileSync(file, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} };
  vm.runInNewContext(output, { module: mod, exports: mod.exports }, { filename: file });
  cached = mod.exports;
  return cached;
}

module.exports = { loadPageRegistry };
