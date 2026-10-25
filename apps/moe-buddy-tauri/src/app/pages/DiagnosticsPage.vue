<script setup lang="ts">
// 运行诊断页：瀑布日志台与刷新入口。只做呈现与事件转发；
// 吸附状态机在 composables/useDiagnosticsFeed，刷新命令编排留在 MainView。
import { ref } from 'vue';
import { diagnosticStatusTone } from '../../core/diagnosticsFeed';
import type { DiagnosticsFeedFollow } from '../../core/diagnosticsFeed';
import type { DiagnosticView, ManagementExitView, PanelName } from '../../core/types';
import type { PageId } from './registry';
import BaseButton from '../base/BaseButton.vue';
import EmptyState from '../base/EmptyState.vue';

defineProps<{
  activePage: PageId;
  panelBusy: boolean;
  managementExitConfirmation: ManagementExitView | null;
  panelActionsAllowed: boolean;
  activePanel: PanelName | null;
  panelNotice: string | null;
  diagnostics: DiagnosticView[];
  diagnosticsFeedFollow: DiagnosticsFeedFollow;
}>();

const emit = defineEmits<{
  navigate: [page: PageId];
  refreshDiagnostics: [];
  feedScroll: [];
  feedUserIntent: [];
  jumpToLatest: [];
}>();

const diagnosticsFeedEl = ref<HTMLElement | null>(null);

function requestPage(page: PageId): void {
  emit('navigate', page);
}

function refreshDiagnostics(): void {
  emit('refreshDiagnostics');
}

function onDiagnosticsFeedScroll(): void {
  emit('feedScroll');
}

function onDiagnosticsFeedUserIntent(): void {
  emit('feedUserIntent');
}

function jumpToLatestDiagnostics(): void {
  emit('jumpToLatest');
}

defineExpose({
  /** 供吸附滚动编排只读取用；隐藏时元素仍在文档中，行为与拆分前一致。 */
  feedEl: diagnosticsFeedEl,
});
</script>

<template>
  <section
    class="page"
    data-page-view="diagnostics"
    aria-labelledby="page-diagnostics-title"
    :hidden="activePage !== 'diagnostics'"
  >
    <header class="page-heading">
      <div>
        <h1 id="page-diagnostics-title">运行诊断</h1>
        <p>只显示已获授权的有界事件。「完成」与「已写入」分开呈现。</p>
      </div>
      <div class="heading-actions">
        <BaseButton
          variant="quiet"
          :disabled="panelBusy || managementExitConfirmation !== null"
          @click="requestPage('chat')"
        >
          返回聊天
        </BaseButton>
        <BaseButton
          variant="quiet"
          :disabled="!panelActionsAllowed || panelBusy"
          @click="refreshDiagnostics"
        >
          <template #icon>
            <svg class="icon" aria-hidden="true"><use href="#mb-icon-refresh" /></svg>
          </template>
          刷新诊断
        </BaseButton>
      </div>
    </header>
    <div class="page-content">
      <section v-if="activePanel === 'diagnostics'" class="panel-shell" aria-label="运行诊断">
        <p v-if="panelNotice" class="panel-message" role="status">{{ panelNotice }}</p>
        <div class="panel-body">
          <p class="panel-note">只展示已获授权的有界诊断；缺失区段会显式说明。流程完成与消息实际写入分别呈现。</p>
          <EmptyState v-if="diagnostics.length === 0" title="还没有可展示的诊断事件">
            <p>本次运行暂无获准展示的事件；聊过几句或点「刷新诊断」后再来看看。</p>
          </EmptyState>
          <!-- 诊断日志台：最新在底部，贴底自动吸附；上翻暂停吸附并给出“回到最新”入口。 -->
          <div v-else class="diagnostic-feed-stack">
            <div
              ref="diagnosticsFeedEl"
              class="diagnostic-feed"
              role="log"
              aria-label="获准展示的诊断事件"
              @scroll="onDiagnosticsFeedScroll"
              @wheel="onDiagnosticsFeedUserIntent"
              @pointerdown="onDiagnosticsFeedUserIntent"
            >
              <ol class="diagnostic-list">
                <li v-for="item in diagnostics" :key="item.sequence" class="diagnostic-line">
                  <span class="diag-seq">#{{ item.sequence }}</span>
                  <span class="diag-run" :title="item.run">{{ item.run }}</span>
                  <span class="diag-event" :title="item.event">{{ item.event }}</span>
                  <span class="diag-status" :data-tone="diagnosticStatusTone(item.status)">{{ item.status }}</span>
                </li>
              </ol>
            </div>
            <button
              v-if="diagnosticsFeedFollow === 'paused'"
              type="button"
              class="diagnostic-jump"
              @click="jumpToLatestDiagnostics"
            >
              回到最新
            </button>
          </div>
          <div class="divider"></div>
          <div class="diagnostics-foot">
            <p class="muted">
              可使用侧栏「退出应用」结束本次使用，或「撤回授权」清空当前展示与草稿；撤权后不能在此重新授权。
            </p>
          </div>
        </div>
      </section>
      <p v-else class="muted panel-closed-hint">
        运行诊断面板未打开；从侧栏重新进入「运行诊断」即可恢复。
      </p>
    </div>
  </section>
</template>
