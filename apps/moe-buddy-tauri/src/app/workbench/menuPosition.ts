/**
 * 画布右键菜单的窗口内钳制：菜单按触发点原位摆放，超出可视区时向内收拢；
 * 菜单本身大于视口时钉在边距处，不产生窗口溢出。纯几何计算，不感知 DOM。
 */

export interface MenuPoint {
  x: number;
  y: number;
}

export interface MenuSize {
  width: number;
  height: number;
}

export interface MenuViewport {
  width: number;
  height: number;
}

/** 右键菜单锚点：打开时捕获的屏幕点与对应画布点；来源画布由持有方记录。 */
export interface CanvasMenuAnchor {
  screen: MenuPoint;
  flow: MenuPoint;
}

export const MENU_VIEWPORT_MARGIN = 8;

export function clampMenuPosition(
  anchor: MenuPoint,
  size: MenuSize,
  viewport: MenuViewport,
  margin: number = MENU_VIEWPORT_MARGIN,
): { left: number; top: number } {
  const maxLeft = Math.max(margin, viewport.width - size.width - margin);
  const maxTop = Math.max(margin, viewport.height - size.height - margin);
  return {
    left: Math.min(Math.max(anchor.x, margin), maxLeft),
    top: Math.min(Math.max(anchor.y, margin), maxTop),
  };
}
