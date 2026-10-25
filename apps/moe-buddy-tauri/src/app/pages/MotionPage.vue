<script setup lang="ts">
// 动作页：当前素材包的片段卡片网格与只读状态绑定区。数据来自
// requestMaterialState 的事件与查询（与素材面板同一冻结投影）；播放/暂停/停止
// 复用既有素材命令，语义与 MaterialPanel 一致：发起时冻结伙伴 context 与
// 资源/播放代次，未知不重发，故障锁下不出非恢复命令。单片段的阶段与帧数
// 超出冻结投影，本页不虚构。状态绑定编排在动画工作台（A3 阶段）。
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { releaseListeners, type Unlisten } from '../../core/listeners';
import {
  RevisionOrderedMaterialStates,
  materialRecoveryLocked,
  pauseMaterialCommand,
  parseMaterialState,
  playMaterialCommand,
  stopMaterialCommand,
  type MaterialCommand,
  type MaterialState,
} from '../../core/material';
import {
  dispatchMaterialCommand,
  listenMaterialEvents,
  requestMaterialState,
} from '../../platform/tauri';
import type { BuddyExpectation } from '../../core/types';
import type { PageId } from './registry';
import BaseButton from '../base/BaseButton.vue';
import BaseCard from '../base/BaseCard.vue';
import BasePill from '../base/BasePill.vue';
import EmptyState from '../base/EmptyState.vue';

const props = defineProps<{
  activePage: PageId;
  /** 发起时捕获的完整 B context；与素材面板共用同一份只读投影。 */
  materialContext: BuddyExpectation;
  /** 连接、撤权、关闭确认等外部阻断；为空才允许发起素材命令。 */
  materialBlockReason: string | null;
}>();

const emit = defineEmits<{
  openStudio: [];
}>();

const STATUS_LABELS: Readonly<Record<MaterialState['status'], string>> = {
  playing: '播放中',
  paused: '已暂停',
  stopped: '已停止',
  faulted: '播放故障',
};

const SOURCE_LABELS: Readonly<Record<MaterialState['source'], string>> = {
  builtin: '内置测试猫',
  package: '素材包片段',
  empty: '未装素材',
};

const material = ref<MaterialState | null>(null);
const selectedActionId = ref('');
const notice = ref<string | null>(null);
const commandBusy = ref(false);
const stateOrder = new RevisionOrderedMaterialStates();
let disposed = false;
let commandSequence = 0;
let activeCommandToken: number | null = null;
let unlisteners: Unlisten[] = [];

const state = computed(() => material.value);
const actions = computed(() => state.value?.actions ?? []);
const playingAction = computed(
  () =>
    state.value === null || state.value.actionId === null
      ? null
      : actions.value.find((action) => action.id === state.value?.actionId) ?? null,
);
const recoveryLocked = computed(() => materialRecoveryLocked(state.value));
const RECOVERY_LOCKED_MESSAGE = '素材命中区域尚未确认清除，只能停止、卸载或只读刷新。';
const canOperate = computed(
  () => props.materialBlockReason === null && state.value !== null && !commandBusy.value,
);
const canPlay = computed(
  () => canOperate.value && !recoveryLocked.value && !state.value?.loading && selectedActionId.value.length > 0,
);
const canPause = computed(
  () => canOperate.value && !recoveryLocked.value && state.value?.status === 'playing',
);
const canStop = computed(
  () => canOperate.value && !recoveryLocked.value && state.value?.status !== 'stopped',
);
const packLine = computed(() => {
  const current = state.value;
  if (current === null) return '';
  if (current.pack !== null) return `${current.pack.label} · ${current.pack.id} v${current.pack.version}`;
  return SOURCE_LABELS[current.source];
});
const countLine = computed(() => {
  const current = state.value;
  if (current === null) return '';
  return `${current.actions.length} 个片段 · 共 ${current.frameCount} 帧 · 已解码 ${Math.floor(current.decodedBytes / 1024)} KiB`;
});

function applyState(candidate: MaterialState | null): boolean {
  if (candidate === null) return false;
  if (!stateOrder.apply(candidate)) return false;
  material.value = candidate;
  if (candidate.actionId !== null) {
    selectedActionId.value = candidate.actionId;
  } else if (!candidate.actions.some((action) => action.id === selectedActionId.value)) {
    selectedActionId.value = candidate.actions[0]?.id ?? '';
  }
  return true;
}

async function refreshState(): Promise<void> {
  if (disposed) return;
  try {
    const current = await requestMaterialState();
    if (!disposed) applyState(current);
  } catch {
    if (!disposed) notice.value = '无法读取素材状态，请从桌面宿主重试。';
  }
}

async function send(command: MaterialCommand): Promise<boolean> {
  if (disposed) return false;
  if (props.materialBlockReason !== null) {
    notice.value = props.materialBlockReason;
    return false;
  }
  if (recoveryLocked.value) {
    notice.value = RECOVERY_LOCKED_MESSAGE;
    return false;
  }
  if (commandBusy.value) {
    notice.value = '素材命令正在处理；请等待本次结果，不会自动重发。';
    return false;
  }
  // 与素材面板同一规则：发起时冻结完整伙伴 context 与命令令牌。
  const context = { ...props.materialContext };
  const token = ++commandSequence;
  activeCommandToken = token;
  commandBusy.value = true;
  notice.value = null;
  try {
    const reply = await dispatchMaterialCommand(command, context);
    if (disposed || activeCommandToken !== token) return false;
    applyState(reply.state);
    if (!reply.ok && activeCommandToken === token) {
      notice.value = reply.error?.message ?? '桌面宿主拒绝了本次素材命令。';
    }
    return reply.ok;
  } catch {
    if (!disposed && activeCommandToken === token) {
      notice.value = '素材命令结果未确认；请刷新素材状态后再操作（不会自动重发）。';
    }
    return false;
  } finally {
    if (activeCommandToken === token) {
      activeCommandToken = null;
      commandBusy.value = false;
    }
  }
}

function selectAction(actionId: string): void {
  selectedActionId.value = actionId;
}

async function playSelected(): Promise<void> {
  const current = material.value;
  if (current === null || selectedActionId.value.length === 0) return;
  let command: MaterialCommand;
  try {
    command = playMaterialCommand(selectedActionId.value, current);
  } catch {
    notice.value = '动作无效，未发起播放。';
    return;
  }
  await send(command);
}

async function pausePlayback(): Promise<void> {
  if (material.value === null) return;
  await send(pauseMaterialCommand(material.value));
}

async function stopPlayback(): Promise<void> {
  if (material.value === null) return;
  await send(stopMaterialCommand(material.value));
}

function handleMaterialEvent(candidate: MaterialState | null): void {
  if (disposed || candidate === null) return;
  applyState(parseMaterialState(candidate));
}

async function attachProtocols(): Promise<void> {
  try {
    const unlistenMaterial = await listenMaterialEvents(handleMaterialEvent);
    if (disposed) {
      await releaseListeners([unlistenMaterial]);
      return;
    }
    unlisteners.push(unlistenMaterial);
  } catch {
    if (!disposed) notice.value = '无法监听素材状态事件。';
  }
  await refreshState();
}

onMounted(() => {
  void attachProtocols();
});

onBeforeUnmount(() => {
  disposed = true;
  stateOrder.reset();
  material.value = null;
  selectedActionId.value = '';
  const attached = unlisteners;
  unlisteners = [];
  void releaseListeners(attached).then((outcome) => {
    if (!outcome.ok) document.documentElement.dataset.motionListenerRelease = 'failed';
  });
});
</script>

<template>
  <section
    class="page"
    data-page-view="motion"
    aria-labelledby="page-motion-title"
    :hidden="activePage !== 'motion'"
  >
    <header class="page-heading">
      <div>
        <h1 id="page-motion-title">动作与状态绑定</h1>
        <p>当前素材的片段，以及它们现在的播放状态。</p>
      </div>
      <div class="heading-actions">
        <BaseButton variant="quiet" @click="emit('openStudio')">
          <template #icon>
            <svg class="icon" aria-hidden="true"><use href="#mb-icon-graph" /></svg>
          </template>
          打开动画工作台
        </BaseButton>
      </div>
    </header>
    <div class="page-content">
      <BaseCard as="section" class="motion-card">
        <div class="section-title">
          <div>
            <h2>片段</h2>
            <p>{{ packLine }}<template v-if="countLine"> · {{ countLine }}</template></p>
          </div>
          <BasePill :tone="state?.status === 'playing' ? 'accent' : 'neutral'">
            {{ state === null ? '状态未知' : STATUS_LABELS[state.status] }}
          </BasePill>
        </div>
        <p v-if="materialBlockReason" class="motion-blocked" role="status">{{ materialBlockReason }}</p>
        <template v-else>
          <div class="motion-controls">
            <BaseButton
              variant="primary"
              data-testid="motion-play"
              :disabled="!canPlay"
              @click="playSelected"
            >
              播放选中片段
            </BaseButton>
            <BaseButton data-testid="motion-pause" :disabled="!canPause" @click="pausePlayback">
              暂停
            </BaseButton>
            <BaseButton data-testid="motion-stop" :disabled="!canStop" @click="stopPlayback">
              停止
            </BaseButton>
            <BaseButton variant="quiet" @click="refreshState">刷新状态（只读）</BaseButton>
          </div>
          <p v-if="notice" class="motion-blocked" role="alert">{{ notice }}</p>
          <EmptyState v-if="state === null" title="尚未取得素材状态">
            <p>桌面宿主尚未返回素材投影；刷新后重试。</p>
          </EmptyState>
          <EmptyState v-else-if="actions.length === 0" title="当前素材没有可用动作">
            <p>先在「外观与主题」页装入素材包，或恢复内置测试猫。</p>
          </EmptyState>
          <ul v-else class="motion-grid" aria-label="片段卡片网格">
            <li v-for="action in actions" :key="action.id">
              <button
                type="button"
                class="motion-clip"
                :data-motion-action="action.id"
                :aria-pressed="action.id === selectedActionId"
                :title="action.label"
                @click="selectAction(action.id)"
              >
                <span class="motion-clip-head">
                  <strong>{{ action.label }}</strong>
                  <span
                    v-if="action.id === state?.actionId"
                    class="motion-clip-live"
                  >{{ STATUS_LABELS[state.status] }}</span>
                </span>
                <span class="motion-clip-meta">{{ SOURCE_LABELS[state.source] }}</span>
                <span class="motion-clip-meta muted">阶段与单片段帧数待素材投影扩展</span>
              </button>
            </li>
          </ul>
          <p class="motion-hint">
            片段目录来自当前素材投影；单片段的阶段与帧数超出冻结契约，本页不虚构。加载、卸载与恢复内置形象在「外观与主题」页。
          </p>
        </template>
      </BaseCard>

      <BaseCard as="section" class="motion-card">
        <div class="section-title">
          <div>
            <h2>状态绑定</h2>
            <p>一个状态可以组合多个片段与阶段；编排将在动画工作台开放。</p>
          </div>
          <BasePill tone="neutral">只读</BasePill>
        </div>
        <div v-if="playingAction !== null" class="motion-binding" data-testid="motion-binding">
          <span class="motion-binding-label">当前生效绑定</span>
          <span class="motion-binding-value">
            {{ playingAction.label }} · {{ state !== null ? STATUS_LABELS[state.status] : '' }}
          </span>
        </div>
        <EmptyState v-else title="暂无生效绑定">
          <p>当前素材没有正在播放的片段；状态到动作的绑定编辑需动画工作台（A3 阶段）。</p>
          <div class="empty-actions">
            <BaseButton variant="quiet" @click="emit('openStudio')">打开动画工作台</BaseButton>
          </div>
        </EmptyState>
      </BaseCard>
    </div>
  </section>
</template>

<style scoped>
.motion-card {
  display: grid;
  gap: 12px;
}

.motion-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.motion-blocked {
  margin: 0;
  color: var(--danger);
  font-size: var(--font-size-12);
  overflow-wrap: anywhere;
}

.motion-hint {
  margin: 0;
  color: var(--muted);
  font-size: var(--font-size-11);
  line-height: 1.7;
}

.motion-grid {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
  gap: 10px;
}

.motion-clip {
  width: 100%;
  display: grid;
  gap: 6px;
  padding: 12px;
  text-align: left;
  border: 1px solid var(--line);
  border-radius: var(--radius-control);
  background: var(--surface);
  color: var(--ink);
}

.motion-clip[aria-pressed='true'] {
  border-color: var(--moss);
  outline: 2px solid var(--moss-soft);
}

.motion-clip-head {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  align-items: baseline;
}

.motion-clip-live {
  color: var(--moss);
  font-size: var(--font-size-10);
  font-weight: 600;
}

.motion-clip-meta {
  font-size: var(--font-size-11);
  color: var(--ink-2, var(--muted));
}

.motion-clip-meta.muted {
  color: var(--muted);
}

.motion-binding {
  display: flex;
  gap: 10px;
  align-items: baseline;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-control);
  background: var(--surface);
  font-size: var(--font-size-12);
}

.motion-binding-label {
  color: var(--muted);
}

.motion-binding-value {
  font-weight: 600;
}
</style>
