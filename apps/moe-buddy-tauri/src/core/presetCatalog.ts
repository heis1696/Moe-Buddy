import type { BuddyView, ModelSettingsView, PresetView } from './types';

/**
 * 「设置 › API 预设」只读目录与伙伴绑定展示的纯投影。
 *
 * 冻结的 `PresetView` 只有 id/label/provider/model/endpoint 五个字段：
 * - 类型取自宿主 `provider`（协议名），空串不虚构；
 * - API Key 只按宿主返回的 `ModelSettingsView.hasApiKey` 布尔报告状态，永不回显正文；
 * - 高级参数宿主未返回，调用方只做「未提供」说明。
 *
 * 绑定关系：宿主只返回活动伙伴的 `activePreset`。其他伙伴的绑定只能来自本次
 * 进程观察到的快照，标注为 observed，未观察到的伙伴不推断、不伪造。
 */

export type PresetCredentialState = 'configured' | 'missing' | 'unknown';

export function presetTypeText(preset: PresetView): string {
  const provider = preset.provider.trim();
  return provider.length > 0 ? provider : '类型未提供';
}

/** 只有活动预设能对上有凭据状态的非凭据视图；其余预设宿主未返回。 */
export function presetCredentialState(
  presetId: string,
  activePresetId: string,
  settings: ModelSettingsView | null,
): PresetCredentialState {
  if (presetId.length === 0 || presetId !== activePresetId) return 'unknown';
  // 活动预设尚未建立模型配置时，它确实没有可用的 Key；这不是“未知”。
  if (settings === null) return 'missing';
  return settings.hasApiKey ? 'configured' : 'missing';
}

/** Key 状态文案：只描述是否已配置，不包含任何凭据正文。 */
export function presetCredentialText(state: PresetCredentialState): string {
  if (state === 'configured') return '已配置（本次进程，不回显）';
  if (state === 'missing') return '未配置';
  return '需绑定后由宿主返回';
}

/** 高级参数的如实说明：宿主未返回，本轮不下发也不回填。 */
export const PRESET_ADVANCED_PARAMS_TEXT = '宿主未返回';

export type PresetBindingObservation = Readonly<Record<string, string>>;

/**
 * 记录一次观察到的伙伴绑定。活动伙伴的绑定以宿主快照为准，这里只累积其他
 * 伙伴在本次进程被选中时宿主返回的 `activePreset`；空值不记，值不变时返回原对象。
 */
export function recordPresetBinding(
  observation: PresetBindingObservation,
  buddyId: string | null,
  presetId: string,
): PresetBindingObservation {
  if (buddyId === null || buddyId.length === 0) return observation;
  const trimmed = presetId.trim();
  if (trimmed.length === 0) return observation;
  if (observation[buddyId] === trimmed) return observation;
  return { ...observation, [buddyId]: trimmed };
}

export type PresetBindingSource = 'host' | 'observed';

export interface BuddyPresetBinding {
  buddyId: string;
  presetId: string;
  source: PresetBindingSource;
}

/**
 * 每位伙伴当前确认的绑定。活动伙伴取宿主快照（host），其他伙伴只取本次进程
 * 观察值（observed）；没有确认依据的伙伴不出现在结果里，避免把推断当权威。
 */
export function buddyPresetBindings(
  buddies: readonly BuddyView[],
  activeBuddyId: string | null,
  activePresetId: string,
  observation: PresetBindingObservation,
): BuddyPresetBinding[] {
  const live = activePresetId.trim();
  const bindings: BuddyPresetBinding[] = [];
  for (const buddy of buddies) {
    if (buddy.id === activeBuddyId) {
      if (live.length > 0) bindings.push({ buddyId: buddy.id, presetId: live, source: 'host' });
      continue;
    }
    const observed = observation[buddy.id];
    if (observed !== undefined && observed.length > 0) {
      bindings.push({ buddyId: buddy.id, presetId: observed, source: 'observed' });
    }
  }
  return bindings;
}

export interface PresetBoundBuddy {
  buddy: BuddyView;
  source: PresetBindingSource;
}

export interface PresetCatalogRow {
  preset: PresetView;
  typeText: string;
  credentialState: PresetCredentialState;
  credentialText: string;
  isActive: boolean;
  /** 绑定了该预设的伙伴；活动伙伴的绑定是宿主权威，其余是本次进程观察值。 */
  boundBuddies: PresetBoundBuddy[];
}

export interface PresetCatalog {
  rows: PresetCatalogRow[];
  /** 本次进程尚未确认绑定的伙伴数量（含没有绑定的伙伴）。 */
  unobservedBuddyCount: number;
}

export function buildPresetCatalog(
  presets: readonly PresetView[],
  buddies: readonly BuddyView[],
  activeBuddyId: string | null,
  activePresetId: string,
  settings: ModelSettingsView | null,
  observation: PresetBindingObservation,
): PresetCatalog {
  const bindings = buddyPresetBindings(buddies, activeBuddyId, activePresetId, observation);
  const boundById = new Map(bindings.map((binding) => [binding.buddyId, binding]));
  const rows = presets.map((preset) => {
    const credentialState = presetCredentialState(preset.id, activePresetId, settings);
    return {
      preset,
      typeText: presetTypeText(preset),
      credentialState,
      credentialText: presetCredentialText(credentialState),
      isActive: preset.id === activePresetId,
      boundBuddies: buddies
        .filter((buddy) => boundById.get(buddy.id)?.presetId === preset.id)
        .map((buddy) => ({ buddy, source: boundById.get(buddy.id)!.source })),
    };
  });
  return { rows, unobservedBuddyCount: buddies.length - bindings.length };
}
