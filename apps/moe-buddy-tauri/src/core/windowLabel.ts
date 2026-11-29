export type WindowPage = 'main' | 'pet' | 'bubble' | 'menu' | 'workbench' | 'unknown';

/**
 * 同一 index.html 只按 Tauri 窗口 label 分流；bubble/menu 是 V2-2 的常驻
 * 隐藏浮窗，其余 label 不猜测业务页面。
 */
export function resolveWindowPage(label: string | null | undefined): WindowPage {
  if (label === 'main') return 'main';
  if (label === 'pet') return 'pet';
  if (label === 'bubble') return 'bubble';
  if (label === 'menu') return 'menu';
  if (label === 'workbench') return 'workbench';
  return 'unknown';
}
