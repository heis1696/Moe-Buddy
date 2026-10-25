<script setup lang="ts">
// 外观与主题页：形象 / 主题 / 主题代码 三个 Tab。形象 Tab 原样承载 MaterialPanel
// （生命周期语义不变，隐藏时不接受拖放）；主题 Tab 提供自动取色与手动色相/浓淡；
// 主题代码 Tab 是同一份 moe-buddy/theme@1 的文本形态，编辑、导入、导出全部经
// src/core/theme.ts 的唯一校验器。主题本阶段不落盘，仅本次运行有效。
import { computed, ref, watch } from 'vue';
import { renderCatFrame } from '../../core/catFrame';
import type { BuddyExpectation } from '../../core/types';
import {
  applyThemeColorSample,
  sampleThemeColorFromRgba,
  serializeTheme,
  themeCssVars,
  validateThemeText,
  type BuddyTheme,
  type ThemeProposalPayload,
} from '../../core/theme';
import type { PageId } from './registry';
import MaterialPanel from '../MaterialPanel.vue';
import ThemeProposalCard from '../base/ThemeProposalCard.vue';
import BaseButton from '../base/BaseButton.vue';
import BaseCard from '../base/BaseCard.vue';
import BasePill from '../base/BasePill.vue';
import NoteText from '../base/NoteText.vue';

const props = defineProps<{
  activePage: PageId;
  revoked: boolean;
  /** 宠物播放暂停状态；null 表示尚未从宿主取得。 */
  paused: boolean | null;
  /** 素材命令发起时捕获的完整伙伴 context。 */
  materialContext: BuddyExpectation;
  materialBlockReason: string | null;
  /** 当前伙伴主题（会话级快照）；null 表示没有可编辑主题的伙伴。 */
  theme: BuddyTheme | null;
  /** 主题编辑的共同前置说明；为 null 才允许改动。 */
  themeBlockReason: string | null;
  /** 当前伙伴显示名；导出文件名使用。 */
  buddyLabel: string | null;
  /** 伙伴主题提议；仅测试夹具使用，生产恒为 null。 */
  themeProposal: ThemeProposalPayload | null;
}>();

const emit = defineEmits<{
  showPet: [];
  togglePetPause: [];
  applyTheme: [theme: BuddyTheme];
}>();

const pauseLabel = computed(() => {
  if (props.paused === null) return '暂停 / 继续宠物';
  return props.paused ? '继续宠物' : '暂停宠物';
});

function showPet(): void {
  emit('showPet');
}

function togglePetPause(): void {
  emit('togglePetPause');
}

/** ---- Tab 切换：面板用 hidden 语义，MaterialPanel 保持挂载与监听 ---- */
type LookTab = 'art' | 'theme' | 'code';
const lookTab = ref<LookTab>('art');
const LOOK_TABS: ReadonlyArray<{ id: LookTab; label: string }> = [
  { id: 'art', label: '形象' },
  { id: 'theme', label: '主题' },
  { id: 'code', label: '主题代码' },
];
function setLookTab(tab: LookTab): void {
  lookTab.value = tab;
}

/** ---- 主题 Tab：自动取色与手动色相/浓淡，改动实时提交给编排层 ---- */
const themeNotice = ref<string | null>(null);
/** 用于取色的本地上传图片（data URL）；只参与取色，不冒充伙伴外观。 */
const themedImage = ref<string | null>(null);

const previewVars = computed(() => (props.theme === null ? {} : themeCssVars(props.theme)));

function pushTheme(theme: BuddyTheme): boolean {
  if (props.themeBlockReason !== null || props.theme === null) {
    themeNotice.value = props.themeBlockReason ?? '还没有可应用主题的伙伴。';
    return false;
  }
  emit('applyTheme', theme);
  return true;
}

function setManualColor(hue: number, chroma: number): void {
  const theme = props.theme;
  if (theme === null) return;
  pushTheme({ ...theme, color: { mode: 'manual', hue, chroma } });
}

function onHueInput(event: Event): void {
  const theme = props.theme;
  if (theme === null) return;
  const hue = Number((event.target as HTMLInputElement).value);
  if (!Number.isFinite(hue)) return;
  setManualColor(Math.round(hue), theme.color.chroma);
}

function onChromaInput(event: Event): void {
  const theme = props.theme;
  if (theme === null) return;
  const percent = Number((event.target as HTMLInputElement).value);
  if (!Number.isFinite(percent)) return;
  setManualColor(theme.color.hue, Math.round(percent) / 100);
}

function applySample(
  sample: ReturnType<typeof sampleThemeColorFromRgba>,
  sourceLabel: string,
): boolean {
  const theme = props.theme;
  if (theme === null) {
    themeNotice.value = props.themeBlockReason ?? '还没有可应用主题的伙伴。';
    return false;
  }
  const pushed = pushTheme(applyThemeColorSample(theme, sample));
  if (!pushed) return false;
  themeNotice.value = sample.achromatic
    ? `${sourceLabel}近乎无彩色：已退化为中性主题（浓淡 0.15）。`
    : `已从${sourceLabel}取色：色相 ${sample.hue}。`;
  return true;
}

/** 内置形象首帧是纯代码渲染的 RGBA，可在主窗本地取样，不经过 IPC。 */
function sampleBuiltinLook(): boolean {
  try {
    const frame = renderCatFrame(48, 48, 0);
    return applySample(sampleThemeColorFromRgba(frame.data, frame.width, frame.height), '内置形象');
  } catch {
    themeNotice.value = '内置形象取样失败，未改动主题。';
    return false;
  }
}

function autoColorFromLook(): void {
  if (themedImage.value !== null) {
    sampleImageElement(themedImage.value, '上传图片');
    return;
  }
  sampleBuiltinLook();
}

function clearThemedImage(): void {
  themedImage.value = null;
  themeNotice.value = '已清除取色图片；自动取色将回到内置形象。';
}

/** 上传图片：浏览器 FileReader → data URL → Image → 48×48 采样；不新增 IPC。 */
function onThemeImageInput(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = String(reader.result ?? '');
    if (dataUrl.length === 0) {
      themeNotice.value = '图片读取失败，未改动主题。';
      return;
    }
    themedImage.value = dataUrl;
    sampleImageElement(dataUrl, '上传图片');
  };
  reader.onerror = () => {
    themeNotice.value = '图片读取失败，未改动主题。';
  };
  reader.readAsDataURL(file);
}

function sampleImageElement(dataUrl: string, sourceLabel: string): void {
  const image = new Image();
  image.onload = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 48;
    canvas.height = 48;
    const context = canvas.getContext('2d');
    if (context === null) {
      themeNotice.value = '当前环境无法取样图片，未改动主题。';
      return;
    }
    context.drawImage(image, 0, 0, 48, 48);
    const imageData = context.getImageData(0, 0, 48, 48);
    applySample(sampleThemeColorFromRgba(imageData.data, imageData.width, imageData.height), sourceLabel);
  };
  image.onerror = () => {
    themeNotice.value = '图片无法解码，未改动主题。';
  };
  image.src = dataUrl;
}

/** ---- 主题代码 Tab：同一份主题的文本形态 ---- */
const codeText = ref('');
const codeImportNotice = ref<string | null>(null);
const codeDoc = computed(() => (props.theme === null ? '' : serializeTheme(props.theme)));
const codeValidation = computed(() => validateThemeText(codeText.value));
const codeDirty = computed(() => codeText.value !== codeDoc.value);
const canApplyCode = computed(
  () => props.theme !== null && props.themeBlockReason === null && codeValidation.value.ok,
);
const codeStatusText = computed(() => {
  if (codeText.value.trim().length === 0) return '等待输入主题 JSON。';
  const validation = codeValidation.value;
  if (validation.ok) return '符合 moe-buddy/theme@1';
  return validation.field !== null ? `${validation.field}：${validation.message}` : validation.message;
});

watch(
  () => props.theme,
  () => {
    codeText.value = codeDoc.value;
    codeImportNotice.value = null;
  },
  { immediate: true },
);

function onCodeInput(event: Event): void {
  codeText.value = String((event.target as HTMLTextAreaElement).value);
}

function applyCode(): void {
  const validation = validateThemeText(codeText.value);
  if (!validation.ok) return;
  if (pushTheme(validation.theme)) {
    codeText.value = serializeTheme(validation.theme);
    codeImportNotice.value = null;
  }
}

function resetCode(): void {
  codeText.value = codeDoc.value;
  codeImportNotice.value = null;
}

/** 导出：浏览器 Blob 下载 `<伙伴名>.moetheme`；内容只含外观参数。 */
function exportThemeFile(): void {
  const theme = props.theme;
  if (theme === null) return;
  const blob = new Blob([serializeTheme(theme)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  const label = (props.buddyLabel ?? '').trim();
  anchor.download = `${label.length > 0 ? label : '伙伴'}.moetheme`;
  anchor.click();
  URL.revokeObjectURL(url);
}

/** 导入：input type=file 读文本后同样经唯一校验器；不合法拒绝且不应用。 */
function importThemeFile(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  file
    .text()
    .then((text) => {
      const validation = validateThemeText(text);
      if (!validation.ok) {
        codeImportNotice.value =
          validation.field !== null
            ? `导入被拒绝（${validation.field}）：${validation.message}`
            : `导入被拒绝：${validation.message}`;
        return;
      }
      codeText.value = serializeTheme(validation.theme);
      codeImportNotice.value = null;
      pushTheme(validation.theme);
    })
    .catch(() => {
      codeImportNotice.value = '文件读取失败，未改动主题。';
    });
}
</script>

<template>
  <section
    class="page"
    data-page-view="appearance"
    aria-labelledby="page-appearance-title"
    :hidden="activePage !== 'appearance'"
  >
    <header class="page-heading">
      <div>
        <h1 id="page-appearance-title">外观与主题</h1>
        <p>为陪伴添一点新模样，还是熟悉的那个它。</p>
      </div>
      <div class="heading-actions">
        <BaseButton variant="quiet" @click="showPet">
          <template #icon>
            <svg class="icon" aria-hidden="true"><use href="#mb-icon-window" /></svg>
          </template>
          显示宠物
        </BaseButton>
        <BaseButton variant="quiet" @click="togglePetPause">{{ pauseLabel }}</BaseButton>
      </div>
    </header>
    <div class="page-content">
      <div class="look-tabs" role="tablist" aria-label="外观与主题分区">
        <button
          v-for="tab in LOOK_TABS"
          :key="tab.id"
          type="button"
          role="tab"
          class="look-tab"
          :data-look-tab="tab.id"
          :aria-selected="lookTab === tab.id"
          @click="setLookTab(tab.id)"
        >
          {{ tab.label }}
        </button>
      </div>

      <!-- 形象 Tab：素材加载/拖放/卸载/恢复，生命周期语义不变；隐藏时不接受拖放。 -->
      <div v-show="lookTab === 'art'" class="look-panel" data-look-panel="art" role="tabpanel" aria-label="形象">
        <div class="appearance-grid">
          <div class="pet-preview">
            <span class="preview-tag">插画 · 非当前素材预览</span>
            <svg class="pet-drawing" aria-hidden="true"><use href="#mb-cat" /></svg>
            <div class="pet-shadow" aria-hidden="true"></div>
            <strong>一点陪伴，一点可爱</strong>
            <small>实际外观以桌面宠物窗口为准</small>
          </div>
          <BaseCard as="section" class="appearance-card">
            <div class="section-title">
              <div>
                <h2>素材包</h2>
                <p>从本地素材包，为伙伴换个模样。</p>
              </div>
              <BasePill tone="neutral">仅本地</BasePill>
            </div>
            <MaterialPanel
              v-if="!revoked"
              :context="materialContext"
              :blocked-reason="materialBlockReason"
              :page-hidden="activePage !== 'appearance' || lookTab !== 'art'"
            />
            <p v-else class="muted">授权已撤回，素材面板不可用。</p>
          </BaseCard>
        </div>
        <NoteText class="appearance-note">
          <template #icon>
            <svg class="icon" aria-hidden="true"><use href="#mb-icon-info" /></svg>
          </template>
          更换外观不会改变伙伴的身份、记忆或人设。素材选择只在本次运行中生效。
        </NoteText>
      </div>

      <!-- 主题 Tab：自动取色 / 手动色相与浓淡 + 实时预览。 -->
      <div v-show="lookTab === 'theme'" class="look-panel" data-look-panel="theme" role="tabpanel" aria-label="主题">
        <BaseCard as="section" class="appearance-card">
          <div class="section-title">
            <div>
              <h2>配色</h2>
              <p>界面、浮层与右键菜单跟随当前伙伴的主题。</p>
            </div>
            <BasePill tone="neutral">仅本次运行</BasePill>
          </div>
          <p v-if="themeBlockReason" class="theme-blocked" role="status">{{ themeBlockReason }}</p>
          <template v-else-if="theme !== null">
            <div class="theme-mode-row">
              <label class="theme-mode">
                <input
                  type="radio"
                  name="theme-mode"
                  data-testid="theme-mode-auto"
                  :checked="theme.color.mode === 'auto'"
                  @change="autoColorFromLook"
                />
                <span>
                  <strong>跟随形象自动取色</strong>
                  <small>从内置形象或上传图片提取主色，并压低饱和度保证文字对比</small>
                </span>
              </label>
              <label class="theme-mode">
                <input
                  type="radio"
                  name="theme-mode"
                  data-testid="theme-mode-manual"
                  :checked="theme.color.mode === 'manual'"
                  @change="setManualColor(theme.color.hue, theme.color.chroma)"
                />
                <span>
                  <strong>手动选择</strong>
                  <small>任意色相 + 浓淡</small>
                </span>
              </label>
            </div>
            <div class="theme-sliders">
              <label class="theme-slider">
                <span>色相</span>
                <input
                  type="range"
                  min="0"
                  max="359"
                  step="1"
                  :value="theme.color.hue"
                  data-testid="theme-hue-slider"
                  @input="onHueInput"
                />
                <output>{{ theme.color.hue }}</output>
              </label>
              <label class="theme-slider">
                <span>浓淡</span>
                <input
                  type="range"
                  min="0"
                  max="160"
                  step="1"
                  :value="Math.round(theme.color.chroma * 100)"
                  data-testid="theme-chroma-slider"
                  @input="onChromaInput"
                />
                <output>{{ Math.round(theme.color.chroma * 100) }}%</output>
              </label>
            </div>
            <div class="theme-actions">
              <BaseButton variant="quiet" data-testid="theme-auto-sample" @click="autoColorFromLook">
                重新取色
              </BaseButton>
              <label class="theme-file">
                <input type="file" accept="image/*" data-testid="theme-image-input" hidden @change="onThemeImageInput" />
                从图片取色…
              </label>
              <BaseButton v-if="themedImage !== null" variant="quiet" @click="clearThemedImage">
                清除取色图片
              </BaseButton>
            </div>
            <p v-if="themeNotice" class="theme-notice" role="status">{{ themeNotice }}</p>
            <p class="theme-hint">
              素材包帧像素只在宠物窗可读，主窗自动取色使用内置形象或上传图片；界面为纯本地计算，不上传图片。
            </p>
            <div
              class="theme-preview themed"
              data-testid="theme-preview"
              :style="previewVars"
              aria-hidden="true"
            >
              <div class="theme-preview-card"><span>按钮</span><i class="theme-preview-bar primary"></i><i class="theme-preview-bar soft"></i></div>
              <div class="theme-preview-card"><span>气泡</span><i class="theme-preview-bar primary"></i><i class="theme-preview-bar soft"></i></div>
              <div class="theme-preview-card"><span>菜单</span><i class="theme-preview-bar primary"></i><i class="theme-preview-bar soft"></i></div>
            </div>
            <p class="theme-hint">
              主题本阶段不落盘，仅本次运行有效；切换伙伴时各自保留自己的配色。
            </p>
          </template>
        </BaseCard>
      </div>

      <!-- 主题代码 Tab：可编辑 JSON + 导入导出；全部经 theme.ts 校验。 -->
      <div v-show="lookTab === 'code'" class="look-panel" data-look-panel="code" role="tabpanel" aria-label="主题代码">
        <ThemeProposalCard
          v-if="themeProposal !== null && theme !== null"
          :buddy-label="buddyLabel ?? '伙伴'"
          :current="theme"
          :proposal="themeProposal"
          @accept="pushTheme"
          @reject="themeNotice = '已拒绝主题提议。'"
        />
        <BaseCard as="section" class="appearance-card">
          <div class="section-title">
            <div>
              <h2>theme.moetheme</h2>
              <p>同一份主题的文本形态；只接受白名单字段。</p>
            </div>
            <div class="heading-actions">
              <BaseButton variant="quiet" data-testid="theme-export" :disabled="theme === null" @click="exportThemeFile">
                导出 .moetheme
              </BaseButton>
              <label class="theme-file">
                <input type="file" accept=".moetheme,.json" data-testid="theme-import" hidden @change="importThemeFile" />
                导入
              </label>
            </div>
          </div>
          <p v-if="themeBlockReason" class="theme-blocked" role="status">{{ themeBlockReason }}</p>
          <template v-else>
            <textarea
              class="theme-code"
              data-testid="theme-code-input"
              spellcheck="false"
              aria-label="主题 JSON"
              :value="codeText"
              @input="onCodeInput"
            ></textarea>
            <p
              class="theme-code-status"
              :class="codeValidation.ok ? 'ok' : 'err'"
              role="status"
              data-testid="theme-code-status"
            >
              {{ codeStatusText }}
            </p>
            <div class="theme-actions">
              <BaseButton variant="quiet" :disabled="!codeDirty" @click="resetCode">还原</BaseButton>
              <BaseButton
                variant="primary"
                data-testid="theme-apply-code"
                :disabled="!canApplyCode"
                @click="applyCode"
              >
                应用
              </BaseButton>
            </div>
            <p v-if="codeImportNotice" class="theme-blocked" role="alert">{{ codeImportNotice }}</p>
            <p class="theme-hint">
              主题文件只含外观参数，不含名字以外的身份、记忆、人设或任何凭据；不能执行脚本、不能引用外部资源。
            </p>
          </template>
        </BaseCard>
      </div>
    </div>
  </section>
</template>

<style scoped>
.look-tabs {
  display: flex;
  gap: 4px;
  border-bottom: 1px solid var(--line);
  margin-bottom: 14px;
}

.look-tab {
  padding: 9px 14px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: none;
  color: var(--muted);
  font-size: var(--font-size-13);
  font-weight: 600;
}

.look-tab[aria-selected='true'] {
  color: var(--moss);
  border-bottom-color: var(--moss);
}

.look-panel {
  display: grid;
  gap: 12px;
}

.theme-mode-row {
  display: grid;
  gap: 8px;
}

.theme-mode {
  display: flex;
  gap: 9px;
  align-items: flex-start;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-control);
}

.theme-mode:has(input:checked) {
  border-color: var(--moss);
  background: var(--moss-soft);
}

.theme-mode span {
  display: grid;
  gap: 2px;
}

.theme-mode small {
  color: var(--muted);
  font-size: var(--font-size-11);
}

.theme-sliders {
  display: grid;
  gap: 10px;
  margin-top: 4px;
}

.theme-slider {
  display: grid;
  grid-template-columns: 42px 1fr 48px;
  gap: 10px;
  align-items: center;
  font-size: var(--font-size-12);
  color: var(--muted);
}

.theme-slider input[type='range'] {
  accent-color: var(--moss);
}

.theme-slider output {
  text-align: right;
  color: var(--ink);
  font-variant-numeric: tabular-nums;
}

.theme-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.theme-file {
  display: inline-flex;
  align-items: center;
  min-height: 38px;
  padding: 8px 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius-control);
  background: var(--surface);
  color: var(--ink);
  font-size: var(--font-size-12);
  font-weight: 600;
  cursor: pointer;
}

.theme-file:hover {
  background: var(--moss-soft);
}

.theme-notice {
  margin: 0;
  color: var(--muted);
  font-size: var(--font-size-12);
}

.theme-blocked {
  margin: 0;
  color: var(--danger);
  font-size: var(--font-size-12);
}

.theme-hint {
  margin: 0;
  color: var(--muted);
  font-size: var(--font-size-11);
  line-height: 1.7;
}

.theme-preview {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
}

.theme-preview-card {
  display: grid;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-control);
  background: var(--panel);
  color: var(--ink);
  font-size: var(--font-size-11);
}

.theme-preview-bar {
  height: 12px;
  border-radius: 6px;
}

.theme-preview-bar.primary {
  background: var(--accent);
}

.theme-preview-bar.soft {
  background: var(--accent-soft);
  border: 1px solid var(--accent-line);
}

.theme-code {
  width: 100%;
  min-height: 220px;
  resize: vertical;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-control);
  background: var(--surface);
  color: var(--ink);
  font-family: var(--mono);
  font-size: var(--font-size-11);
  line-height: 1.6;
}

.theme-code-status {
  margin: 0;
  font-size: var(--font-size-12);
}

.theme-code-status.ok {
  color: var(--moss);
}

.theme-code-status.err {
  color: var(--danger);
  overflow-wrap: anywhere;
}
</style>
