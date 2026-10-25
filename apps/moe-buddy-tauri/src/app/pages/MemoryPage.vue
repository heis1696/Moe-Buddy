<script setup lang="ts">
// 记忆页：检索、列表、编辑器与新增区。只做呈现与事件转发；
// 记忆命令、编辑代际与删除确认编排留在 MainView。
import {
  isMemoryDeleteArmed,
  type MemoryDeleteArm,
  type MemoryEditState,
} from '../../core/memoryEditor';
import { buddyLabel as buddyDisplayLabel } from '../../core/projection';
import type { BuddyView, ManagementExitView, MemoryView, PanelName } from '../../core/types';
import type { PageId } from './registry';
import BaseButton from '../base/BaseButton.vue';
import BaseField from '../base/BaseField.vue';
import EmptyState from '../base/EmptyState.vue';
import NoteText from '../base/NoteText.vue';

defineProps<{
  activePage: PageId;
  activeBuddy: BuddyView | null;
  panelBusy: boolean;
  managementExitConfirmation: ManagementExitView | null;
  panelActionsAllowed: boolean;
  activePanel: PanelName | null;
  panelNotice: string | null;
  memories: MemoryView[];
  canMutate: boolean;
  deleteArm: MemoryDeleteArm | null;
  memoryEdit: MemoryEditState | null;
  memoryEditMissingTarget: boolean;
  memoryEditStale: boolean;
  memoryError: string | null;
  memoryNotice: string | null;
  commandUnconfirmed: boolean;
}>();

const emit = defineEmits<{
  navigate: [page: PageId];
  refreshMemories: [];
  searchMemories: [];
  noteManagementInteraction: [];
  beginEdit: [memory: MemoryView];
  requestDelete: [memory: MemoryView];
  cancelDelete: [];
  confirmDelete: [memory: MemoryView];
  cancelEdit: [];
  saveMemory: [];
  rememberMemory: [];
}>();

// 三个本地草稿经 v-model 桥接回 MainView；未同步正文跨页保留语义不变。
const memoryQuery = defineModel<string>('memoryQuery', { required: true });
const memoryDraft = defineModel<string>('memoryDraft', { required: true });
const rememberDraft = defineModel<string>('rememberDraft', { required: true });

function requestPage(page: PageId): void {
  emit('navigate', page);
}

function refreshMemories(): void {
  emit('refreshMemories');
}

function searchMemories(): void {
  emit('searchMemories');
}

function noteManagementInteraction(): void {
  emit('noteManagementInteraction');
}

function beginEditMemory(memory: MemoryView): void {
  emit('beginEdit', memory);
}

function requestDeleteMemory(memory: MemoryView): void {
  emit('requestDelete', memory);
}

function cancelDeleteMemory(): void {
  emit('cancelDelete');
}

function confirmDeleteMemory(memory: MemoryView): void {
  emit('confirmDelete', memory);
}

function cancelMemoryEdit(): void {
  emit('cancelEdit');
}

function saveMemory(): void {
  emit('saveMemory');
}

function rememberMemory(): void {
  emit('rememberMemory');
}

function buddyName(buddy: BuddyView): string {
  return buddyDisplayLabel(buddy);
}
</script>

<template>
  <section
    class="page"
    data-page-view="memory"
    aria-labelledby="page-memory-title"
    :hidden="activePage !== 'memory'"
  >
    <header class="page-heading">
      <div>
        <h1 id="page-memory-title">记住的小事</h1>
        <p>只属于{{ activeBuddy ? buddyName(activeBuddy) : '当前伙伴' }}的私密记忆。共享资料请放进资源库的知识库。</p>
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
          @click="refreshMemories"
        >
          <template #icon>
            <svg class="icon" aria-hidden="true"><use href="#mb-icon-refresh" /></svg>
          </template>
          刷新列表
        </BaseButton>
      </div>
    </header>
    <div class="page-content">
      <section v-if="activePanel === 'memory'" class="panel-shell" aria-label="记忆">
        <p v-if="panelNotice" class="panel-message" role="status">{{ panelNotice }}</p>
        <div class="panel-body">
          <div class="memory-toolbar">
            <BaseField class="grow" label="检索">
              <input
                v-model="memoryQuery"
                class="input"
                type="search"
                :disabled="!panelActionsAllowed || panelBusy"
                @input="noteManagementInteraction"
                @keyup.enter="searchMemories"
              />
            </BaseField>
            <BaseButton
              :disabled="!panelActionsAllowed || panelBusy"
              @click="searchMemories"
            >
              检索
            </BaseButton>
          </div>

          <div class="memory-layout">
            <div class="memory-main">
              <p v-if="memoryError" class="chat-failure" role="alert">{{ memoryError }}</p>
              <p v-if="memoryNotice" class="panel-message" role="status">{{ memoryNotice }}</p>
              <p class="memory-count">共 {{ memories.length }} 条获准展示的记忆</p>
              <EmptyState v-if="memories.length === 0" title="还没有可展示的记忆">
                <p>属于当前伙伴的私密记忆会出现在这里。先在右侧记下一件小事，或刷新列表看看。</p>
              </EmptyState>
              <ul v-else class="memory-list">
                <li v-for="memory in memories" :key="memory.id">
                  <div class="memory-text">
                    <p>{{ memory.text }}</p>
                    <span class="muted">
                      版本 {{ memory.revision }}<template v-if="memoryEdit && memoryEdit.id === memory.id"> · 编辑中</template>
                    </span>
                  </div>
                  <div class="memory-actions">
                    <BaseButton variant="quiet" :disabled="!canMutate" @click="beginEditMemory(memory)">
                      编辑
                    </BaseButton>
                    <template v-if="isMemoryDeleteArmed(deleteArm, memory)">
                      <BaseButton variant="quiet" :disabled="panelBusy" @click="cancelDeleteMemory">
                        取消
                      </BaseButton>
                      <BaseButton
                        variant="danger"
                        :disabled="!canMutate"
                        @click="confirmDeleteMemory(memory)"
                      >
                        确认删除
                      </BaseButton>
                    </template>
                    <BaseButton
                      v-else
                      variant="quiet"
                      class="danger-link"
                      :disabled="!canMutate"
                      @click="requestDeleteMemory(memory)"
                    >
                      删除
                    </BaseButton>
                  </div>
                </li>
              </ul>
              <!-- 编辑器独立于检索结果列表渲染：目标被过滤掉后编辑不消失，仍可保存或取消。 -->
              <div v-if="memoryEdit !== null" class="memory-editor" data-testid="memory-editor">
                <p v-if="memoryEditMissingTarget" class="chat-warning" data-testid="memory-editor-missing">
                  正在编辑的记忆不在当前检索结果中；草稿已保留，仍可保存或取消编辑。
                </p>
                <p v-else-if="memoryEditStale" class="chat-warning">
                  该记忆版本已变化；保存会被拒绝，当前编辑草稿仍保留。
                </p>
                <BaseField label="编辑记忆">
                  <textarea
                    v-model="memoryDraft"
                    class="input"
                    rows="3"
                    :disabled="!canMutate"
                    @input="noteManagementInteraction"
                  />
                </BaseField>
                <div class="panel-actions">
                  <BaseButton variant="quiet" :disabled="panelBusy" @click="cancelMemoryEdit">
                    取消编辑
                  </BaseButton>
                  <BaseButton variant="primary" :disabled="!canMutate" @click="saveMemory">
                    保存修改
                  </BaseButton>
                </div>
              </div>
            </div>

            <div class="card remember-form">
              <div class="card-h"><h3>一件想记住的事</h3></div>
              <div class="card-b form-grid">
                <BaseField class="grow" label="新增私密记忆">
                  <textarea
                    v-model="rememberDraft"
                    class="input"
                    rows="5"
                    :disabled="!panelActionsAllowed || panelBusy || commandUnconfirmed"
                    @input="noteManagementInteraction"
                  />
                </BaseField>
                <BaseButton
                  variant="primary"
                  :disabled="!canMutate || rememberDraft.trim().length === 0"
                  @click="rememberMemory"
                >
                  <template #icon>
                    <svg class="icon" aria-hidden="true"><use href="#mb-icon-plus" /></svg>
                  </template>
                  记住
                </BaseButton>
                <NoteText>
                  <template #icon>
                    <svg class="icon" aria-hidden="true"><use href="#mb-icon-lock" /></svg>
                  </template>
                  仅属于当前伙伴的私密记忆；不会自动共享给其他伙伴或服务。
                </NoteText>
              </div>
            </div>
          </div>
        </div>
      </section>
      <p v-else class="muted panel-closed-hint">
        记忆面板未打开；从侧栏重新进入「记忆」即可恢复。
      </p>
    </div>
  </section>
</template>
