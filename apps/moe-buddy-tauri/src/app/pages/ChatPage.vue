<script setup lang="ts">
// 聊天页：消息流、当前连接状态与固定输入区。只做呈现与事件转发；
// 草稿同步、发送、会话生命周期与关闭确认编排留在 MainView；
// 会话列表与伙伴状态归上下文侧栏，关闭聊天归顶栏窗口按钮。
// 连接测试由用户显式触发，结果单独显示在输入区上方，不进入消息流。
import { nextTick, ref } from 'vue';
import {
  connectionTestLabel,
  connectionTestSubject,
} from '../../core/projection';
import type { ChatMessage, ConnectionTestView } from '../../core/types';
import type { PageId } from './registry';
import BaseButton from '../base/BaseButton.vue';
import BasePill from '../base/BasePill.vue';
import EmptyState from '../base/EmptyState.vue';

defineProps<{
  activePage: PageId;
  revoked: boolean;
  activeSessionArchived: boolean;
  messages: ChatMessage[];
  chatFailure: string | null;
  sendBlockade: string | null;
  sendIsolationAllowed: boolean;
  commandUnconfirmed: boolean;
  canCompose: boolean;
  canSend: boolean;
  externalTransmissionAllowed: boolean;
  newSessionBlockReason: string | null;
  sessionCatalogAvailable: boolean;
  /** 当前伙伴显示名；空态「和{名字}聊聊吧」使用。 */
  buddyName: string | null;
  /** 当前伙伴已绑定的连接、模型与参数；未绑定连接时为 null。 */
  boundUsage: { connectionName: string; model: string; parametersText: string } | null;
  /** 这份已保存用途的最近一次连接测试结论；没有或不对应时为 null。 */
  boundUsageTest: ConnectionTestView | null;
  /** 同一进程只有一个在途连接测试。 */
  connectionTestPending: boolean;
}>();

const emit = defineEmits<{
  navigate: [page: PageId];
  send: [];
  draftInput: [event: Event];
  composerKeydown: [event: KeyboardEvent];
  compositionStart: [];
  compositionEnd: [event: CompositionEvent];
  testConnection: [];
}>();

/** 聊天草稿经 v-model 桥接回 MainView；IME 组字语义由原生 v-model 指令与输入处理共同保持。 */
const draft = defineModel<string>('draft', { required: true });

const inputRef = ref<HTMLTextAreaElement | null>(null);
const messagesEl = ref<HTMLElement | null>(null);

function requestPage(page: PageId): void {
  emit('navigate', page);
}

function send(): void {
  emit('send');
}

function onDraftInput(event: Event): void {
  emit('draftInput', event);
}

function handleKeydown(event: KeyboardEvent): void {
  emit('composerKeydown', event);
}

function onCompositionStart(): void {
  emit('compositionStart');
}

function onCompositionEnd(event: CompositionEvent): void {
  emit('compositionEnd', event);
}

function roleLabel(role: string): string {
  if (role === 'user') return '你';
  if (role === 'assistant') return '伙伴';
  if (role === 'system') return '系统';
  return role.length > 0 ? role : '消息';
}

function messageClass(role: string): string {
  if (role === 'user') return 'from-user';
  if (role === 'system') return 'from-system';
  return 'from-assistant';
}

function scrollToBottom(): void {
  void nextTick(() => {
    const element = messagesEl.value;
    if (element !== null) element.scrollTop = element.scrollHeight;
  });
}

function focusComposer(): void {
  inputRef.value?.focus();
}

defineExpose({ scrollToBottom, focusComposer });
</script>

<template>
  <section
    class="page page-chat"
    data-page-view="chat"
    aria-labelledby="page-chat-title"
    :hidden="activePage !== 'chat'"
  >
    <!-- 页头按 v2 预览移除；保留隐藏标题供切页聚焦与读屏播报。 -->
    <h1 id="page-chat-title" class="sr-only">对话</h1>
    <div v-if="revoked" class="page-content">
      <EmptyState class="revoked-state" title="授权已撤回">
        <p>聊天记录、草稿、模型配置与记忆列表已从界面清空。</p>
        <p>此页面不提供重新授权入口。</p>
      </EmptyState>
    </div>
    <template v-else>
      <div ref="messagesEl" class="messages" aria-live="polite">
        <div v-if="messages.length === 0" class="chat-empty" data-testid="chat-empty-state">
          <svg class="chat-empty-art" aria-hidden="true"><use href="#mb-cat" /></svg>
          <h2>和{{ buddyName ?? '伙伴' }}聊聊吧</h2>
          <p>回复只来自桌面应用，界面不会模拟。</p>
        </div>
        <article
          v-for="(message, index) in messages"
          :key="index"
          class="message"
          :class="messageClass(message.role)"
        >
          <span
            v-if="message.role !== 'user'"
            class="avatar avatar-sm"
            aria-hidden="true"
          ><svg><use href="#mb-cat" /></svg></span>
          <div class="message-body">
            <p class="message-meta">{{ roleLabel(message.role) }}</p>
            <div class="bubble"><p class="text">{{ message.text }}</p></div>
          </div>
        </article>
      </div>

      <!-- 连接状态与测试结论独立于消息流：测试不会生成伙伴回复，也不进入聊天历史。 -->
      <section
        v-if="boundUsage !== null"
        class="usage-strip"
        aria-label="当前连接"
        data-testid="chat-usage"
      >
        <div class="usage-strip-text">
          <span class="usage-strip-title">当前连接</span>
          <span data-testid="chat-usage-summary">
            {{ boundUsage.connectionName }} · {{ boundUsage.model }}
          </span>
          <span v-if="boundUsage.parametersText.length > 0" class="panel-note">
            {{ boundUsage.parametersText }}
          </span>
        </div>
        <BaseButton
          variant="quiet"
          :disabled="connectionTestPending || commandUnconfirmed"
          title="只向当前连接发送模型、参数和一条固定的短消息，不带人设、记忆或聊天记录"
          data-testid="chat-test-connection"
          @click="$emit('testConnection')"
        >
          {{ connectionTestPending ? '测试中…' : '测试连接' }}
        </BaseButton>
      </section>
      <div
        v-if="boundUsageTest !== null"
        class="connection-test"
        :data-status="boundUsageTest.status"
        role="status"
        data-testid="chat-connection-test"
      >
        <BasePill tone="neutral">
          连接测试 · {{ connectionTestLabel(boundUsageTest.status) }}
        </BasePill>
        <span class="connection-test-text">
          {{ connectionTestSubject(boundUsageTest) }}：{{ boundUsageTest.message }}
        </span>
        <span v-if="boundUsageTest.httpStatus !== null" class="panel-note">
          HTTP {{ boundUsageTest.httpStatus }} · {{ boundUsageTest.elapsedMs }} ms
        </span>
      </div>

      <p v-if="activeSessionArchived" class="archived-banner" role="status">
        当前会话已归档：只能只读查看，不能发送或继续编辑草稿；解归档、删除会话与自动创建下一会话暂未提供。
      </p>
      <p v-if="sendBlockade" class="chat-warning" role="status">{{ sendBlockade }}</p>
      <p v-if="chatFailure" class="chat-failure" role="alert">{{ chatFailure }}</p>
      <p v-if="sendIsolationAllowed" class="chat-warning" role="status">
        当前会话的上一次发送结果未知：可显式新建隔离会话；旧会话保持 Unknown、草稿按会话保留，不会自动重发。
      </p>
      <p
        v-if="newSessionBlockReason !== null && sessionCatalogAvailable && commandUnconfirmed"
        class="chat-warning"
        role="status"
      >
        {{ newSessionBlockReason }}
      </p>

      <div class="composer-wrap">
        <form class="composer" @submit.prevent="send">
          <label class="sr-only" for="chat-input">聊天草稿</label>
          <textarea
            id="chat-input"
            ref="inputRef"
            v-model="draft"
            :disabled="!canCompose"
            rows="2"
            :placeholder="
              revoked
                ? '授权已撤回'
                : activeSessionArchived
                  ? '会话已归档，只读查看'
                  : '想说什么都可以，慢慢来…'
            "
            @input="onDraftInput"
            @keydown="handleKeydown"
            @compositionstart="onCompositionStart"
            @compositionend="onCompositionEnd"
          />
          <div class="composer-bottom">
            <small>Enter 发送 · Shift+Enter 换行</small>
            <BaseButton
              variant="primary"
              type="submit"
              :disabled="!canSend"
              :title="sendBlockade ?? undefined"
            >
              发送
              <svg class="icon" aria-hidden="true"><use href="#mb-icon-send" /></svg>
            </BaseButton>
          </div>
        </form>
        <p class="composer-caption">
          {{ externalTransmissionAllowed
            ? '已允许向当前端点发送本次会话内容。'
            : '仅本地 · 连接模型后，需由你允许发送。' }}
          <button type="button" class="inline-link" @click="requestPage('presets')">
            前往设置
          </button>
        </p>
      </div>
    </template>
  </section>
</template>
