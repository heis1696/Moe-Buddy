<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { resolveComposerKey } from '../core/composer';
import { chatStatusAllowsSend } from '../core/chatStatus';
import { DraftSyncQueue } from '../core/draftSync';
import { describeHostFailure, describeThrownFailure, PrototypeBoundaryError } from '../core/failure';
import {
  parseBubbleSnapshot,
  parseFloatEnvelope,
  type BubbleSnapshot,
} from '../core/floaters';
import { releaseListeners, type Unlisten } from '../core/listeners';
import { sendCommand, setDraftCommand } from '../core/protocol';
import { themeEventCssVars } from '../core/theme';
import {
  dispatchBubbleCommand,
  createThemeStateReceiver,
  invokeWindowCommand,
  listenBubbleOpenEvents,
  listenBubbleSnapshotInvalidations,
  listenThemeEvents,
  requestRawSnapshot,
} from '../platform/tauri';

/**
 * V2-2 快捷聊天气泡：常驻隐藏窗口，双击宠物打开。与主窗同会话、同一份草稿，
 * 以既有 set_draft/send 回执为准；只读当前会话状态、写草稿、发送与关闭自身，
 * 不能开面板或改配置。撤权后清空并禁用输入；Unknown 不自动重发。
 * 选项气泡是同一窗口的 choice 模式，夹具入口仅在开发构建存在。
 */

const view = ref<BubbleSnapshot | null>(null);
const visible = ref(false);
const input = ref('');
const composing = ref(false);
const busy = ref(false);
const hint = ref<string | null>(null);
/** 跨窗主题事件映射到本窗 `.themed` 容器的内联变量；复位值为空对象。 */
const themeVars = ref<Record<string, string>>({});
const themeReceiver = createThemeStateReceiver((payload) => {
  if (payload !== null) themeVars.value = themeEventCssVars(payload);
});
/** 回包丢失后的保守锁：等待桌面端状态与已入库消息一致才解除，绝不重发。 */
const unknownLatched = ref(false);
let lastSentText: string | null = null;
/** 用户在气泡里编辑过后，桌面端草稿不再回填输入框。 */
let localEdited = false;
let disposed = false;
let unlisteners: Unlisten[] = [];
/** 刷新序号：只允许最新一次请求的回包落到视图。 */
let requestSeq = 0;
let refreshAgain = false;
let refreshLoop: Promise<void> | null = null;
/** 撤权代际：收到撤权事件或回包即递增，旧代际的在途回包一律丢弃。 */
let revokeGeneration = 0;
/** 最新已接受的呈现修订：查询回包与事件共用同一排序。 */
let latestPresentationRevision = -1;
let scopeGeneration = 0;
const retainedDrafts = new Map<string, string>();

interface BubbleDraftIntent {
  scopeKey: string;
  expectedBuddyId: string;
  expectedBuddiesRevision: number;
  expectedSessionId: string;
  expectedSessionsRevision: number;
}

const messages = computed(() => view.value?.chat.recentMessages ?? []);
const totalMessages = computed(() => view.value?.chat.totalMessages ?? 0);
const revoked = computed(() => view.value?.revoked ?? false);
const closePending = computed(() => view.value?.closeConfirmation ?? false);
const chatStatus = computed(() => view.value?.chat.status.trim().toLowerCase() ?? '');
const sendAllowed = computed(() => chatStatusAllowsSend(chatStatus.value));
const hasExpectation = computed(
  () =>
    view.value !== null &&
    view.value.activeBuddyId !== null &&
    view.value.activeSessionId !== null,
);
const canCompose = computed(
  () => visible.value && view.value !== null && !revoked.value && !closePending.value,
);
const canSend = computed(
  () =>
    canCompose.value &&
    hasExpectation.value &&
    !busy.value &&
    !unknownLatched.value &&
    sendAllowed.value &&
    input.value.trim().length > 0,
);
const inputDisabled = computed(() => !canCompose.value);

const trustLine = computed(() => {
  if (revoked.value) return '授权已撤回';
  if (view.value === null) return '尚未连接';
  if (view.value.mode === 'offline') return '离线模式';
  return view.value.externalTransmissionAllowed ? '外传已许可' : '未许可外传';
});

/** 发起时捕获的会话与伙伴预期；不做“当前会话”替换。 */
function expectationOf(snapshot: BubbleSnapshot) {
  return {
    expectedSessionId: snapshot.activeSessionId,
    expectedSessionsRevision: snapshot.sessionsRevision,
  };
}

function contextOf(snapshot: BubbleSnapshot) {
  return {
    expectedBuddyId: snapshot.activeBuddyId ?? '',
    expectedBuddiesRevision: snapshot.buddiesRevision,
  };
}

function scopeKeyOf(snapshot: BubbleSnapshot): string {
  return JSON.stringify([
    snapshot.activeBuddyId,
    snapshot.buddiesRevision,
    snapshot.activeSessionId,
    snapshot.sessionsRevision,
  ]);
}

// Draft ownership survives catalogue revisions; dispatch still uses the full,
// captured scope above and a restored draft is never automatically submitted.
function draftOwnerKeyOf(snapshot: BubbleSnapshot): string {
  return JSON.stringify([snapshot.activeBuddyId, snapshot.activeSessionId]);
}

function draftIntentOf(snapshot: BubbleSnapshot): BubbleDraftIntent {
  return {
    scopeKey: scopeKeyOf(snapshot),
    expectedBuddyId: snapshot.activeBuddyId ?? '',
    expectedBuddiesRevision: snapshot.buddiesRevision,
    expectedSessionId: snapshot.activeSessionId ?? '',
    expectedSessionsRevision: snapshot.sessionsRevision,
  };
}

function rememberDraft(scopeKey: string, text: string): void {
  retainedDrafts.delete(scopeKey);
  retainedDrafts.set(scopeKey, text);
  while (retainedDrafts.size > 4) {
    const oldest = retainedDrafts.keys().next().value;
    if (oldest === undefined) break;
    retainedDrafts.delete(oldest);
  }
}

function createDraftQueue(): DraftSyncQueue<BubbleDraftIntent> {
  return new DraftSyncQueue({
    dispatch: (text, intent: BubbleDraftIntent) => {
      if (intent.expectedBuddyId === '' || intent.expectedSessionId === '') {
        // 与主窗草稿层同构：作用域失效时本次同步不执行，队列保持未同步。
        throw new PrototypeBoundaryError(
          'bubble_scope_unavailable',
          '气泡没有可用的会话预期，草稿未同步',
        );
      }
      const expectation = {
        expectedSessionId: intent.expectedSessionId,
        expectedSessionsRevision: intent.expectedSessionsRevision,
      };
      const context = {
        expectedBuddyId: intent.expectedBuddyId,
        expectedBuddiesRevision: intent.expectedBuddiesRevision,
      };
      return dispatchBubbleCommand(setDraftCommand(text, expectation), context);
    },
    onSettled: (_text, response, error) => {
      if (disposed) return;
      if (response !== null && response.error === null) return;
      // 会话冲突以桌面端拒绝为准：保留本地文本并提示，不自动覆盖、不重发。
      hint.value =
        error !== null
          ? describeThrownFailure('draft', error)
          : response !== null && response.error !== null
            ? describeHostFailure('draft', response.error)
            : '草稿同步未完成，请重新输入后再试。';
    },
  });
}
let draftQueue = createDraftQueue();

async function refreshSnapshot(): Promise<void> {
  requestSeq += 1;
  refreshAgain = true;
  if (refreshLoop !== null) return refreshLoop;
  const loop = (async () => {
    while (refreshAgain && !disposed) {
      refreshAgain = false;
      await refreshSnapshotOnce(requestSeq);
    }
  })();
  refreshLoop = loop;
  try {
    await loop;
  } finally {
    if (refreshLoop === loop) refreshLoop = null;
  }
}

async function refreshSnapshotOnce(seq: number): Promise<void> {
  const generation = revokeGeneration;
  const revisionAtRequest = latestPresentationRevision;
  try {
    const payload = await requestRawSnapshot();
    // 序号不是最新或期间已撤权：整条丢弃，不覆盖已清空的视图。
    if (disposed || seq !== requestSeq || generation !== revokeGeneration) return;
    // 回包与事件统一走 applySnapshot：撤权锁存与呈现排序都在同一入口判定，
    // 避免「撤权后新发起的刷新」绕过锁存把消息复活。
    applySnapshot(parseFloatEnvelope(payload, parseBubbleSnapshot), true);
  } catch {
    // 旧请求失败不得抹掉期间已落地的新事件状态：没有更新修订时才回到空视图。
    if (
      !disposed &&
      seq === requestSeq &&
      generation === revokeGeneration &&
      latestPresentationRevision === revisionAtRequest
    ) {
      view.value = null;
    }
  }
}

/** 撤权清场：消息与草稿清空、输入禁用；同时递增代际，让旧回包失效。 */
function enterRevocation(): void {
  revokeGeneration += 1;
  input.value = '';
  localEdited = false;
  unknownLatched.value = false;
  lastSentText = null;
  hint.value = null;
  retainedDrafts.clear();
  scopeGeneration += 1;
  draftQueue.cancel();
  draftQueue = createDraftQueue();
  if (choice.value !== null) closeChoice('dismiss');
}

/**
 * 快照统一入口：事件与刷新回包都经此落地，撤权锁存一律在这里判定。
 * 呈现修订跨伙伴单调，负责拒绝通知重读与显式读取之间的迟到结果。
 */
function applySnapshot(snapshot: BubbleSnapshot | null, _fromRefresh = false): void {
  if (snapshot === null) return;
  // 撤权是单调锁存：撤权快照无论修订高低都落地，并递增代际让在途回包失效。
  if (snapshot.revoked) {
    latestPresentationRevision = Math.max(latestPresentationRevision, snapshot.presentationRevision);
    view.value = snapshot;
    enterRevocation();
    return;
  }
  // 撤权之后任何非撤权事件或回包都不能复活消息、伙伴名或草稿。
  if (revokeGeneration > 0) return;
  // 修订单调：迟到的旧回包不得覆盖较新的事件。
  if (snapshot.presentationRevision <= latestPresentationRevision) return;
  const previous = view.value;
  const scopeChanged = previous !== null && scopeKeyOf(previous) !== scopeKeyOf(snapshot);
  if (scopeChanged) {
    if (localEdited) rememberDraft(draftOwnerKeyOf(previous), input.value);
    draftQueue.cancel();
    draftQueue = createDraftQueue();
    scopeGeneration += 1;
    busy.value = false;
    unknownLatched.value = false;
    lastSentText = null;
  }
  latestPresentationRevision = snapshot.presentationRevision;
  view.value = snapshot;
  if (choice.value !== null && choiceBinding !== null) {
    if (
      snapshot.activeSessionId !== choiceBinding.sessionId ||
      snapshot.sessionsRevision !== choiceBinding.sessionsRevision
    ) {
      // 会话已切换：选项气泡自动收起，迟到结果由发送路径拒绝。
      closeChoice('dismiss');
    }
  }
  // 未在本地编辑过时跟随桌面端草稿；发送成功后的清空也由状态事件驱动。
  if (scopeChanged) {
    const retained = retainedDrafts.get(draftOwnerKeyOf(snapshot));
    if (retained !== undefined) {
      retainedDrafts.delete(draftOwnerKeyOf(snapshot));
      input.value = retained;
      localEdited = true;
    } else {
      input.value = snapshot.chat.draft;
      localEdited = false;
    }
  } else if (!localEdited && !draftQueue.hasPendingWork) {
    input.value = snapshot.chat.draft;
  }
  if (
    unknownLatched.value &&
    lastSentText !== null &&
    snapshot.chat.draft === '' &&
    snapshot.chat.recentMessages.some(
      (message) => message.role === 'user' && message.text === lastSentText,
    )
  ) {
    // 发送确已提交且草稿已清空才解除保守锁；不重发任何命令。
    unknownLatched.value = false;
    lastSentText = null;
  }
}

async function openBubbleWindow(mode: 'chat' | 'choice'): Promise<void> {
  if (disposed) return;
  visible.value = true;
  hint.value = null;
  await refreshSnapshot();
  if (disposed) return;
  if (mode === 'choice') {
    startChoiceFixture();
    return;
  }
  choice.value = null;
  stopChoiceTimer();
  // 打开时从当前状态取草稿；主窗若停在对话页，会先收到通知 flush 本地草稿。
  localEdited = false;
  if (view.value !== null && !view.value.revoked) {
    input.value = view.value.chat.draft;
  }
  focusInput();
}

function focusInput(): void {
  // VM 回归没有 DOM；真实窗口聚焦输入框。
  if (typeof document === 'undefined') return;
  const textarea = document.getElementById('bubble-input') as HTMLTextAreaElement | null;
  textarea?.focus();
}

async function closeSelf(): Promise<void> {
  if (!visible.value) return;
  visible.value = false;
  stopChoiceTimer();
  choice.value = null;
  // 收起前先同步草稿；同步失败保留本地文本，提示由 onSettled 给出。
  const snapshot = view.value;
  const intent = snapshot === null ? null : draftIntentOf(snapshot);
  const queue = draftQueue;
  try {
    if (intent !== null) await queue.flushLatest(input.value, intent);
  } catch {
    // 失败不阻塞收起。
  }
  try {
    await invokeWindowCommand('close_self');
  } catch {
    // 收起失败保持可见，用户可再次关闭。
    if (!disposed) visible.value = true;
  }
}

function onInput(event: Event): void {
  const target = event.target as HTMLTextAreaElement;
  if (composing.value) return;
  input.value = target.value;
  localEdited = true;
  const snapshot = view.value;
  if (snapshot !== null && !snapshot.revoked) draftQueue.enqueue(target.value, draftIntentOf(snapshot));
}

function onCompositionStart(): void {
  composing.value = true;
}

function onCompositionEnd(event: CompositionEvent): void {
  composing.value = false;
  const target = event.target as HTMLTextAreaElement;
  input.value = target.value;
  localEdited = true;
  const snapshot = view.value;
  if (snapshot !== null && !snapshot.revoked) draftQueue.enqueue(target.value, draftIntentOf(snapshot));
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    if (choice.value !== null) {
      closeChoice('dismiss');
      return;
    }
    void closeSelf();
    return;
  }
  const action = resolveComposerKey({
    key: event.key,
    shiftKey: event.shiftKey,
    composing: composing.value,
    eventComposing: event.isComposing,
    keyCode: event.keyCode,
    canSend: canSend.value,
  });
  if (action === 'send') {
    event.preventDefault();
    void sendNow();
  }
}

async function sendNow(): Promise<void> {
  const snapshot = view.value;
  if (busy.value || snapshot === null || snapshot.revoked) return;
  const text = input.value.trim();
  if (text.length === 0 || !canSend.value) return;
  const expectation = expectationOf(snapshot);
  const context = contextOf(snapshot);
  const intent = draftIntentOf(snapshot);
  const sendGeneration = scopeGeneration;
  busy.value = true;
  hint.value = null;
  try {
    const queue = draftQueue;
    const synced = await queue.flushLatest(input.value, intent);
    if (disposed || sendGeneration !== scopeGeneration) return;
    if (!synced) {
      hint.value = '草稿尚未同步，本次发送已取消。';
      return;
    }
    // 同步期间会话或伙伴变化：取消本轮发送，保留文本，不发旧预期。
    const latest = view.value;
    if (
      latest === null ||
      latest.revoked ||
      scopeKeyOf(latest) !== intent.scopeKey
    ) {
      hint.value = '会话在草稿同步期间发生变化，本次发送已取消；草稿已保留。';
      return;
    }
    lastSentText = text;
    const response = await dispatchBubbleCommand(sendCommand(expectation), context);
    if (disposed || sendGeneration !== scopeGeneration) return;
    if (response.error !== null) {
      // 桌面端拒绝（关闭确认挂起、会话不匹配等）：保留文本并提示，不重发。
      hint.value = describeHostFailure('send', response.error);
      return;
    }
    input.value = '';
    localEdited = false;
    await refreshSnapshot();
  } catch (error) {
    if (disposed || sendGeneration !== scopeGeneration) return;
    // 回包丢失＝结果未知：保守锁定，不自动重发，等待桌面端状态与回执一致。
    unknownLatched.value = true;
    hint.value = describeThrownFailure('send', error);
  } finally {
    if (!disposed && sendGeneration === scopeGeneration) busy.value = false;
  }
}

async function openAllInMain(): Promise<void> {
  try {
    // 查看全部：桌面端显示主窗并定向导航到对话页，随后收起本窗口。
    await invokeWindowCommand('show_main', undefined, { page: 'chat' });
  } catch {
    hint.value = '打开主窗对话页失败，请稍后重试。';
  }
}

async function expandToMain(): Promise<void> {
  try {
    await invokeWindowCommand('show_chat');
  } catch {
    hint.value = '打开主窗失败，请稍后重试。';
  }
}

function onWindowBlur(): void {
  if (!visible.value) return;
  // 失焦收起前先 flushLatest；退出确认抢焦点时同样先同步再隐藏。
  void closeSelf();
}

// ---- 选项气泡（choice 模式）：互斥复用本窗口；结果绑定发起时的会话预期。 ----
interface ChoiceFixture {
  question: string;
  options: string[];
  requestId: number;
}
const choice = ref<ChoiceFixture | null>(null);
let choiceTimer: ReturnType<typeof setTimeout> | null = null;
let choiceRequestSeq = 0;
interface ChoiceBinding {
  sessionId: string | null;
  sessionsRevision: number;
}
let choiceBinding: ChoiceBinding | null = null;

const CHOICE_FIXTURES = [
  {
    question: '忙了一下午了，要不要休息一下？',
    options: ['好，陪我歇 5 分钟', '再忙一会儿', '今天先别提醒了'],
  },
  {
    question: '晚饭想吃点什么？',
    options: ['面条', '米饭套餐', '随便，你推荐'],
  },
];

function startChoiceFixture(): void {
  const fixture = CHOICE_FIXTURES[choiceRequestSeq % CHOICE_FIXTURES.length];
  choiceRequestSeq += 1;
  choiceBinding =
    view.value === null
      ? null
      : { sessionId: view.value.activeSessionId, sessionsRevision: view.value.sessionsRevision };
  choice.value = {
    question: fixture.question,
    options: [...fixture.options],
    requestId: choiceRequestSeq,
  };
  stopChoiceTimer();
  choiceTimer = setTimeout(() => closeChoice('timeout'), 12_000);
}

function stopChoiceTimer(): void {
  if (choiceTimer !== null) {
    clearTimeout(choiceTimer);
    choiceTimer = null;
  }
}

function closeChoice(reason: 'dismiss' | 'timeout' | 'free'): void {
  stopChoiceTimer();
  choiceBinding = null;
  choice.value = null;
  if (reason === 'timeout') {
    // 没等到回答就安静收起，不追问。
  }
  if (reason === 'free') {
    focusInput();
  }
}

function pickChoice(index: number): void {
  const fixture = choice.value;
  if (fixture === null || revoked.value || closePending.value) return;
  if (index < 0 || index >= fixture.options.length) return;
  const text = fixture.options[index];
  // 结果绑定发起时的会话预期：先收起，再按既有 set_draft + send 提交。
  closeChoice('dismiss');
  input.value = text;
  localEdited = true;
  void sendNow();
}

function onChoiceKeydown(event: KeyboardEvent): void {
  const fixture = choice.value;
  if (fixture === null) return;
  const digit = Number.parseInt(event.key, 10);
  if (!Number.isNaN(digit) && digit >= 1 && digit <= fixture.options.length) {
    event.preventDefault();
    pickChoice(digit - 1);
  }
}

onMounted(async () => {
  const unlistenOpen = await listenBubbleOpenEvents((payload) => {
    if (disposed || payload === null) return;
    void openBubbleWindow(payload.mode);
  });
  if (disposed) {
    await releaseListeners([unlistenOpen]);
    return;
  }
  unlisteners.push(unlistenOpen);
  const unlistenSnapshot = await listenBubbleSnapshotInvalidations(() => void refreshSnapshot());
  if (disposed) {
    await releaseListeners([unlistenSnapshot]);
    return;
  }
  unlisteners.push(unlistenSnapshot);
  const unlistenTheme = await listenThemeEvents(themeReceiver.onEvent);
  if (disposed) {
    await releaseListeners([unlistenTheme]);
    return;
  }
  unlisteners.push(unlistenTheme);
  // 装载晚于主窗首份上报时补拉宿主缓存的当前主题，消除订阅竞态。
  if (!disposed) await themeReceiver.pull();
  // 窗口就绪后补取首次打开状态：WebView 先于首次 open 事件就绪也不丢状态。
  await refreshSnapshot();
  if (typeof window !== 'undefined') {
    window.addEventListener('blur', onWindowBlur);
  }
  // 夹具入口只在开发构建存在：DEV 常量被构建期替换，生产 chunk 整体排除。
  if (import.meta.env.DEV) {
    void import('./bubbleFixture').then(({ attachBubbleFixture }) => {
      if (!disposed) attachBubbleFixture(() => void openBubbleWindow('choice'));
    });
  }
});

onBeforeUnmount(async () => {
  disposed = true;
  stopChoiceTimer();
  draftQueue.cancel();
  retainedDrafts.clear();
  themeReceiver.close();
  if (typeof window !== 'undefined') {
    window.removeEventListener('blur', onWindowBlur);
  }
  const attached = unlisteners;
  unlisteners = [];
  const outcome = await releaseListeners(attached);
  if (!outcome.ok) {
    document.documentElement.dataset.listenerRelease = 'failed';
  }
});
</script>

<template>
  <div
    v-if="visible"
    class="bubble themed"
    :style="themeVars"
    role="dialog"
    aria-label="快捷聊天"
    @keydown="onChoiceKeydown"
  >
    <div class="bh">
      <b>快捷聊天</b>
      <span class="sp"></span>
      <button class="icon-btn" aria-label="在控制中心打开完整对话" title="在控制中心打开完整对话" @click="expandToMain">⤢</button>
      <button class="icon-btn" aria-label="关闭气泡" title="关闭气泡" @click="closeSelf">✕</button>
    </div>
    <div v-if="revoked" class="revoked" role="status">授权已撤回</div>
    <div v-else class="bl" role="log" aria-label="最近消息">
      <button
        v-if="totalMessages > messages.length"
        class="more-link"
        @click="openAllInMain"
      >查看全部 {{ totalMessages }} 条 ›</button>
      <template v-if="messages.length > 0">
        <div
          v-for="(message, index) in messages"
          :key="index"
          :class="message.role === 'user' ? 'me' : 'pet'"
        >{{ message.text }}</div>
      </template>
      <div v-else class="muted">还没说过话，打个招呼吧。</div>
    </div>
    <form @submit.prevent="sendNow">
      <textarea
        id="bubble-input"
        rows="1"
        placeholder="说点什么…  Esc 关闭"
        :disabled="inputDisabled"
        :value="input"
        @input="onInput"
        @keydown="onKeydown"
        @compositionstart="onCompositionStart"
        @compositionend="onCompositionEnd"
      ></textarea>
      <button class="send" type="submit" aria-label="发送" :disabled="!canSend">➤</button>
    </form>
    <div class="bf">
      <span>{{ trustLine }}</span>
      <span v-if="view !== null">{{ view.activePreset }}</span>
    </div>
    <p v-if="hint" class="hint" role="status">{{ hint }}</p>

    <div v-if="choice !== null" class="choice" role="group" aria-label="回答选项">
      <div class="say" role="status">
        <b>{{ choice.question }}</b>
        <button class="x" aria-label="收起选项" @click="closeChoice('dismiss')">✕</button>
      </div>
      <div class="opts">
        <button
          v-for="(option, index) in choice.options"
          :key="index"
          class="opt"
          :disabled="inputDisabled"
          @click="pickChoice(index)"
        ><span class="n">{{ index + 1 }}</span>{{ option }}</button>
        <button class="opt free" :disabled="inputDisabled" @click="closeChoice('free')">
          <span class="n">↵</span>自己说…
        </button>
      </div>
      <div class="timer" aria-hidden="true"></div>
    </div>
  </div>
</template>

<style scoped>
/* 透明画布由窗口本身提供；内容块铺满 330×360 基准，滚动内部消化。 */
.bubble {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  overflow: hidden;
  color: var(--ink);
  font-size: 13px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 16px;
  box-shadow: var(--shadow-2);
}

.bh {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 10px 8px 12px;
  font-size: 12.5px;
}
.bh b {
  font-size: 13px;
}
.bh .sp {
  flex: 1;
}
.bh .icon-btn {
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--ink-3);
  cursor: pointer;
}
.bh .icon-btn:hover {
  background: var(--hover);
  color: var(--ink);
}

.bl {
  max-height: 220px;
  overflow: auto;
  padding: 4px 14px 8px;
  display: grid;
  gap: 8px;
  font-size: 13px;
}
.bl .me {
  justify-self: end;
  background: var(--accent-soft);
  padding: 6px 10px;
  border-radius: 12px 12px 4px 12px;
  max-width: 85%;
}
.bl .pet {
  max-width: 92%;
}
.bl .muted {
  color: var(--ink-3);
  padding: 8px 0;
}
.more-link {
  font-size: 11.5px;
  color: var(--ink-3);
  text-align: center;
  padding: 2px 0 4px;
  border: 0;
  background: transparent;
  cursor: pointer;
}
.more-link:hover {
  color: var(--accent);
}

.revoked {
  padding: 18px 14px;
  color: var(--danger);
  font-size: 13px;
}

form {
  display: flex;
  gap: 6px;
  align-items: flex-end;
  margin: 0 8px 8px;
  padding: 6px 6px 6px 10px;
  border: 1px solid var(--line-2);
  border-radius: 12px;
  background: var(--bg);
}
form:focus-within {
  border-color: var(--accent-line);
  box-shadow: 0 0 0 3px var(--accent-soft);
}
textarea {
  flex: 1;
  border: 0;
  outline: 0;
  resize: none;
  background: transparent;
  max-height: 90px;
  min-height: 22px;
  padding: 3px 0;
  color: inherit;
  font: inherit;
}
textarea:disabled {
  color: var(--ink-3);
}
.send {
  height: 28px;
  padding: 0 9px;
}

.bf {
  display: flex;
  justify-content: space-between;
  padding: 0 14px 10px;
  font-size: 11px;
  color: var(--ink-3);
}
.hint {
  margin: 0;
  padding: 0 14px 10px;
  font-size: 11px;
  color: var(--danger);
}

.choice {
  position: absolute;
  width: 248px;
}
.choice .say {
  position: relative;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 16px 16px 16px 6px;
  padding: 10px 12px;
  box-shadow: var(--shadow-2);
  font-size: 13px;
}
.choice .say .x {
  position: absolute;
  right: 6px;
  top: 6px;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  display: grid;
  place-items: center;
  color: var(--ink-3);
  border: 0;
  background: transparent;
  cursor: pointer;
}
.choice .say .x:hover {
  background: var(--hover);
}
.choice .say b {
  display: block;
  font-size: 11.5px;
  color: var(--ink-3);
  font-weight: 600;
  margin-bottom: 2px;
}
.choice .opts {
  display: grid;
  gap: 6px;
  margin-top: 8px;
}
.choice .opt {
  display: flex;
  align-items: center;
  gap: 8px;
  text-align: left;
  padding: 7px 11px;
  border-radius: 12px;
  background: var(--panel);
  border: 1px solid var(--line-2);
  box-shadow: var(--shadow-1);
  font-size: 12.5px;
  color: var(--ink);
  cursor: pointer;
}
.choice .opt:hover:not(:disabled),
.choice .opt:focus-visible {
  border-color: var(--accent-line);
}
.choice .opt:disabled {
  color: var(--ink-3);
  cursor: default;
}
.choice .opt .n {
  font-family: var(--mono, monospace);
  font-size: 11px;
  color: var(--ink-3);
  width: 12px;
}
.choice .opt.free {
  background: color-mix(in oklch, var(--panel) 72%, transparent);
  border-style: dashed;
  box-shadow: none;
  color: var(--ink-2);
}
.choice .timer {
  height: 2px;
  border-radius: 2px;
  background: var(--accent-line);
  margin-top: 8px;
  transform-origin: left;
  animation: bubble-choice-shrink 12s linear forwards;
}
@keyframes bubble-choice-shrink {
  to {
    transform: scaleX(0);
  }
}
@media (prefers-reduced-motion: reduce) {
  .choice .timer {
    animation-duration: 12s;
    animation-timing-function: steps(12, end);
  }
}
</style>

<style>
/* 气泡窗整窗透明：html、body 与 #app 都不留底色，真实窗口才看得见桌面。 */
html[data-window='bubble'],
html[data-window='bubble'] body,
html[data-window='bubble'] #app {
  background: transparent !important;
}
</style>
