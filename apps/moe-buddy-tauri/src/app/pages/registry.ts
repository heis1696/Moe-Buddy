import type { PanelTarget } from '../../core/panelGuard';

/**
 * v2 信息架构：五个作用域、十五个固定页面，全部是纯前端呈现状态，
 * 不新增业务 panel 或 IPC 类型。记忆页对应 `memory` 面板；能力页与
 * 设置·API 预设对应 `presets` 面板；诊断对应 `diagnostics` 面板；其余为纯呈现页。
 * 页面切换必须等 Hide/Open 成功回执后才提交，取消、失败或未知都保持原页面与原草稿。
 * 页面 ID 与 data-page/data-page-view 取值为 v2 新值（V2-1 起）。
 */
export type ScopeId = 'pet' | 'library' | 'settings' | 'studio' | 'diag';

export type PageId =
  | 'chat'
  | 'memory'
  | 'appearance'
  | 'motion'
  | 'ability'
  | 'profile'
  | 'kb'
  | 'skill'
  | 'tool'
  | 'presets'
  | 'general'
  | 'privacy'
  | 'hotkeys'
  | 'studio'
  | 'diagnostics';

export interface PageMeta {
  /** 页面显示名（顶栏标题、离开确认文案）。 */
  name: string;
  /** 页面主标题（h1，逐字对齐 v2 预览；兼作焦点目标与单测基准）。 */
  title: string;
  /** 侧栏导航文案。 */
  nav: string;
}

/** title 逐字对齐 design/ui-refactor-preview-v2.html 各页主标题（h1）。 */
export const PAGES: Readonly<Record<PageId, PageMeta>> = {
  chat: { name: '对话', title: '对话', nav: '对话' },
  memory: { name: '记忆', title: '记住的小事', nav: '记忆' },
  appearance: { name: '外观与主题', title: '外观与主题', nav: '外观与主题' },
  motion: { name: '动作', title: '动作', nav: '动作' },
  ability: { name: '能力', title: '能力', nav: '能力' },
  profile: { name: '档案', title: '档案', nav: '档案' },
  kb: { name: '知识库', title: '知识库', nav: '知识库' },
  skill: { name: 'Skill', title: 'Skill', nav: 'Skill' },
  tool: { name: '工具', title: '工具', nav: '工具' },
  presets: { name: 'API 预设', title: 'API 预设', nav: 'API 预设' },
  general: { name: '通用', title: '通用', nav: '通用' },
  privacy: { name: '隐私与授权', title: '隐私与授权', nav: '隐私与授权' },
  hotkeys: { name: '快捷键', title: '快捷键', nav: '快捷键' },
  studio: { name: '动画工作台', title: '动画工作台', nav: '动画工作台' },
  diagnostics: { name: '运行诊断', title: '运行诊断', nav: '运行诊断' },
};

/** 页面与既有业务面板的唯一对应；纯呈现页为 null。 */
export const PAGE_PANELS: Readonly<Record<PageId, PanelTarget | null>> = {
  chat: null,
  memory: 'memory',
  appearance: null,
  motion: null,
  ability: 'presets',
  profile: null,
  kb: null,
  skill: null,
  tool: null,
  presets: 'presets',
  general: null,
  privacy: null,
  hotkeys: null,
  studio: null,
  diagnostics: 'diagnostics',
};

/** 页面所属作用域；左轨与上下文侧栏据此组织导航。 */
export const PAGE_SCOPE: Readonly<Record<PageId, ScopeId>> = {
  chat: 'pet',
  memory: 'pet',
  appearance: 'pet',
  motion: 'pet',
  ability: 'pet',
  profile: 'pet',
  kb: 'library',
  skill: 'library',
  tool: 'library',
  presets: 'settings',
  general: 'settings',
  privacy: 'settings',
  hotkeys: 'settings',
  studio: 'studio',
  diagnostics: 'diag',
};

export interface ScopeMeta {
  /** 作用域显示名（左轨提示、顶栏面包屑）。 */
  name: string;
  /** 上下文侧栏副标题。 */
  sub: string;
}

export const SCOPES: Readonly<Record<ScopeId, ScopeMeta>> = {
  pet: { name: '伙伴', sub: '所有功能都挂在当前伙伴名下' },
  library: { name: '资源库', sub: '所有伙伴共用的资源池' },
  settings: { name: '设置', sub: '应用级，对所有伙伴生效' },
  studio: { name: '动画工作台', sub: '编辑草稿，不改在途播放' },
  diag: { name: '运行诊断', sub: '应用级 · 只读' },
};

/** 各作用域的页面顺序；上下文侧栏按它渲染当前作用域的导航树。 */
export const SCOPE_PAGES: Readonly<Record<ScopeId, readonly PageId[]>> = {
  pet: ['chat', 'memory', 'appearance', 'motion', 'ability', 'profile'],
  library: ['kb', 'skill', 'tool'],
  settings: ['presets', 'general', 'privacy', 'hotkeys'],
  studio: ['studio'],
  diag: ['diagnostics'],
};

/** 进入作用域时的默认页面。 */
export const SCOPE_DEFAULT_PAGE: Readonly<Record<ScopeId, PageId>> = {
  pet: 'chat',
  library: 'kb',
  settings: 'presets',
  studio: 'studio',
  diag: 'diagnostics',
};

/** 各页面导航图标的本地 SVG symbol 后缀。 */
export const PAGE_ICONS: Readonly<Record<PageId, string>> = {
  chat: 'chat',
  memory: 'memory',
  appearance: 'look',
  motion: 'play',
  ability: 'skill',
  profile: 'id',
  kb: 'kb',
  skill: 'skill',
  tool: 'tool',
  presets: 'key',
  general: 'gear',
  privacy: 'lock',
  hotkeys: 'bolt',
  studio: 'graph',
  diagnostics: 'pulse',
};

/** 左轨作用域入口图标（伙伴轨之外的一级入口）。 */
export const RAIL_SCOPE_ICONS: Readonly<Record<Exclude<ScopeId, 'pet'>, string>> = {
  library: 'library',
  studio: 'graph',
  settings: 'gear',
  diag: 'pulse',
};

/** 按页面 ID 取所在作用域；未匹配返回 null（不影响任何业务状态）。 */
export function scopeOfPage(page: PageId): ScopeId {
  return PAGE_SCOPE[page];
}
