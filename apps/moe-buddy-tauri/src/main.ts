import { createApp } from 'vue';
import MainView from './app/MainView.vue';
import NoticeView from './app/NoticeView.vue';
import PetView from './app/PetView.vue';
import BubbleView from './app/BubbleView.vue';
import MenuView from './app/MenuView.vue';
import WorkbenchShellView from './app/WorkbenchShellView.vue';
import { currentWindowLabel, runningInTauri, startThemeBroadcast } from './platform/tauri';
import { resolveWindowPage } from './core/windowLabel';
import './styles/tokens.css';
import './styles/base.css';

function showBootFailure(): void {
  const root = document.getElementById('app');
  if (root === null) return;
  document.documentElement.dataset.window = 'unknown';
  document.title = 'Moe Buddy · 启动失败';
  root.textContent = 'Moe Buddy 启动失败，请从桌面应用重新启动。';
}

function mountApp(): void {
  const root = document.getElementById('app');
  if (root === null) return;

  // 普通浏览器不启用任何模拟 Tauri 通道，只提示从桌面启动。
  if (!runningInTauri()) {
    document.documentElement.dataset.window = 'browser';
    document.title = 'Moe Buddy · 请从桌面启动';
    createApp(NoticeView, {
      title: '请从桌面启动',
      message: 'Moe Buddy 是桌面应用，请从桌面启动后使用离线原型。',
    }).mount(root);
    return;
  }

  const label = currentWindowLabel();
  const page = resolveWindowPage(label);

  if (page === 'pet') {
    document.documentElement.dataset.window = 'pet';
    document.title = 'Moe Buddy · 宠物';
    createApp(PetView).mount(root);
    return;
  }

  if (page === 'bubble') {
    document.documentElement.dataset.window = 'bubble';
    document.title = 'Moe Buddy · 快捷聊天';
    createApp(BubbleView).mount(root);
    return;
  }

  if (page === 'menu') {
    document.documentElement.dataset.window = 'menu';
    document.title = 'Moe Buddy · 菜单';
    createApp(MenuView).mount(root);
    return;
  }

  if (page === 'workbench') {
    // 外壳默认素材画布（常驻 iframe），动画页保留既有编辑器与全部保护。
    document.documentElement.dataset.window = 'workbench';
    document.title = 'Moe Buddy - Animation Studio';
    createApp(WorkbenchShellView).mount(root);
    return;
  }

  if (page === 'main') {
    document.documentElement.dataset.window = 'main';
    document.title = 'Moe Buddy · 离线验证';
    // 主题只由主窗上报；其余窗口收定向事件，页面本身不改。
    startThemeBroadcast();
    createApp(MainView).mount(root);
    return;
  }

  document.documentElement.dataset.window = 'unknown';
  document.title = 'Moe Buddy';
  createApp(NoticeView, {
    title: '未识别的窗口',
    message: `当前窗口 label 为“${label ?? '未知'}”，原型只支持 main、pet、bubble 与 menu。`,
    hint: '请从桌面应用主窗口重新打开聊天或宠物窗口。',
  }).mount(root);
}

try {
  mountApp();
} catch {
  showBootFailure();
}
