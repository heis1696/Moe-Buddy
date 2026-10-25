import type { MaterialState } from './material';
import type { ShowMainPage } from './protocol';

/**
 * V2-2 右键菜单的唯一数据源：一棵纯数据树，叶子是动作，分组可多级展开。
 * 尚无后端的分区灰显并标「尚未开放」，绝不点击后假装成功；撤权后只保留
 * 「打开控制中心」「退出…」两个可达项。命令白名单与 Rust 侧矩阵一致。
 */

export type MenuAction =
  | { type: 'open_bubble' }
  | { type: 'show_chat' }
  | { type: 'show_main'; page: ShowMainPage }
  | { type: 'hide_pet' }
  | { type: 'toggle_pause' }
  | { type: 'quit' }
  | { type: 'play'; actionId: string };

export interface MenuTreeNode {
  id: string;
  label: string;
  kind: 'action' | 'submenu';
  /** 不可执行时必须给出文字说明；颜色不作唯一状态。 */
  disabledReason: string | null;
  danger: boolean;
  /** 只读信息（如当前动作的勾选态）。 */
  checked: boolean;
  hint: string | null;
  action: MenuAction | null;
  children: MenuTreeNode[];
}

const NOT_AVAILABLE = '尚未开放';

function leaf(
  id: string,
  label: string,
  options: Partial<Omit<MenuTreeNode, 'id' | 'label' | 'kind' | 'children'>> = {},
): MenuTreeNode {
  return {
    id,
    label,
    kind: 'action',
    disabledReason: options.disabledReason ?? null,
    danger: options.danger ?? false,
    checked: options.checked ?? false,
    hint: options.hint ?? null,
    action: options.action ?? null,
    children: [],
  };
}

function submenu(id: string, label: string, children: MenuTreeNode[]): MenuTreeNode {
  return {
    id,
    label,
    kind: 'submenu',
    disabledReason: null,
    danger: false,
    checked: false,
    hint: null,
    action: null,
    children,
  };
}

function disabledGroup(id: string, label: string): MenuTreeNode {
  // 分组头部随子项一起灰显：不可聚焦的空壳子菜单不应出现在键盘序列里。
  return {
    ...submenu(id, label, [
      leaf(`${id}.stub`, `${label}入口`, { disabledReason: NOT_AVAILABLE }),
    ]),
    disabledReason: NOT_AVAILABLE,
  };
}

const REVOKE_HINT = '授权已撤回';

/**
 * 由菜单受限快照与素材状态构建菜单树。`view === null` 表示宿主快照尚未到达，
 * 此时除退出外全部灰显，不伪造任何业务入口。
 */
export function buildMenuTree(
  view: { revoked: boolean; closeConfirmation: boolean; activePreset: string } | null,
  material: Pick<MaterialState, 'source' | 'status' | 'actions' | 'actionId'> | null,
): MenuTreeNode[] {
  const disconnected = view === null;
  const revoked = view?.revoked ?? false;
  const busy = view?.closeConfirmation ?? false;
  const businessLocked = disconnected || revoked || busy;
  // 统一锁定的文字说明；颜色不作唯一状态，灰显项必须带原因。
  const lockReason = disconnected
    ? '尚未连接桌面宿主'
    : revoked
      ? REVOKE_HINT
      : '关闭确认处理中';

  const chatItem = leaf('chat', '和我聊天', {
    hint: '双击',
    disabledReason: businessLocked ? lockReason : null,
    action: { type: 'open_bubble' },
  });
  const askItem = leaf('ask', '问我点什么', { disabledReason: NOT_AVAILABLE });

  const materials: MenuTreeNode[] = [];
  if (material !== null && material.source !== 'empty') {
    for (const action of material.actions) {
      materials.push(
        leaf(`materials.${action.id}`, action.label, {
          checked: material.actionId === action.id,
          disabledReason: businessLocked ? lockReason : null,
          action: { type: 'play', actionId: action.id },
        }),
      );
    }
  }
  const paused = material?.status === 'paused';
  materials.push(
    leaf('materials.toggle-pause', paused ? '继续播放' : '暂停动画', {
      disabledReason: businessLocked
        ? lockReason
        : material === null || (material.status !== 'playing' && material.status !== 'paused')
          ? '当前没有可暂停的播放'
          : null,
      action: { type: 'toggle_pause' },
    }),
  );
  materials.push(
    leaf('materials.studio', '在工作台编辑…', { disabledReason: NOT_AVAILABLE }),
  );

  const presetItem = leaf('preset', view === null ? '当前预设' : `预设：${view.activePreset}`, {
    disabledReason: businessLocked ? lockReason : null,
    action: { type: 'show_main', page: 'ability' },
  });

  const memoryItem = leaf('memory', '记忆', {
    disabledReason: businessLocked ? lockReason : null,
    action: { type: 'show_main', page: 'memory' },
  });
  const abilityItem = leaf('ability', '能力与设置', {
    disabledReason: businessLocked ? lockReason : null,
    action: { type: 'show_main', page: 'ability' },
  });
  const controlItem = leaf('control', '打开控制中心', {
    disabledReason: disconnected ? lockReason : null,
    action: { type: 'show_chat' },
  });
  const pinItem = leaf('pin', '置顶', { disabledReason: NOT_AVAILABLE });
  const hideItem = leaf('hide', '隐藏这只伙伴', {
    disabledReason: businessLocked ? lockReason : null,
    action: { type: 'hide_pet' },
  });
  const quitItem = leaf('quit', '退出应用…', {
    danger: true,
    action: { type: 'quit' },
  });

  return [
    chatItem,
    askItem,
    disabledGroup('interact', '互动'),
    disabledGroup('assist', '陪我做事'),
    // 撤权/确认挂起时动作组整体灰显，不留可聚焦的空壳子菜单。
    businessLocked
      ? leaf('materials', '动作', { disabledReason: lockReason })
      : submenu('materials', '动作', materials),
    presetItem,
    memoryItem,
    abilityItem,
    controlItem,
    pinItem,
    hideItem,
    quitItem,
  ];
}

/** 深度优先展开的可用动作序列；键盘 Up/Down 循环与焦点初始化都按它走。
 *  没有任何可用后代的分组不是焦点目标，键盘遍历不会停在空壳子菜单上。 */
export function flattenEnabledItems(nodes: MenuTreeNode[]): MenuTreeNode[] {
  const flat: MenuTreeNode[] = [];
  for (const node of nodes) {
    if (node.disabledReason !== null) continue;
    if (node.kind === 'action') {
      if (node.action !== null) flat.push(node);
      continue;
    }
    const children = flattenEnabledItems(node.children);
    if (children.length === 0) continue;
    flat.push(node);
    flat.push(...children);
  }
  return flat;
}
