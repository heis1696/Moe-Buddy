import { computed, ref } from 'vue';
import { buddyExpectationOf } from '../../core/buddy';
import {
  armMemoryDelete,
  beginMemoryEdit,
  confirmMemoryDelete,
  memoryDeleteFailureText,
  memoryEditDirty,
  memoryEditSuperseded,
  retainMemoryDraft,
  type MemoryDeleteArm,
  type MemoryEditState,
} from '../../core/memoryEditor';
import { describeHostFailure, describeThrownFailure } from '../../core/failure';
import {
  deleteMemoryCommand,
  refreshMemoriesCommand,
  rememberCommand,
  searchMemoriesCommand,
  updateMemoryCommand,
} from '../../core/protocol';
import { dispatchPrototype } from '../../platform/tauri';
import type { MemoryView } from '../../core/types';
import type { MainViewLink } from './kernel';

/**
 * 记忆面板层：检索、列表、编辑器（含待确认目标切换）与新增私密记忆。
 * 编辑代际、删除确认与 Unknown 语义与拆分前一致。
 */
export function useMemoryPanel(link: MainViewLink): void {
  const memoryQuery = ref('');
  const rememberDraft = ref('');
  const memoryDraft = ref('');
  const memoryEdit = ref<MemoryEditState | null>(null);
  const memoryNotice = ref<string | null>(null);
  const memoryError = ref<string | null>(null);
  const deleteArm = ref<MemoryDeleteArm | null>(null);
  /** 待确认的编辑目标切换：当前草稿 dirty 时先弹确认，确认放弃才真正切换。 */
  const pendingMemoryEditSwitch = ref<MemoryView | null>(null);

  const memoryPanelDirty = computed(
    () => memoryEditDirty(memoryEdit.value, memoryDraft.value) || rememberDraft.value.trim().length > 0,
  );
  const memoryEditStale = computed(() => memoryEditSuperseded(memoryEdit.value, link.memories.value));
  /** 编辑目标不在当前检索结果中：编辑器独立于列表存在，仍可保存或取消。 */
  const memoryEditMissingTarget = computed(
    () =>
      memoryEdit.value !== null &&
      !link.memories.value.some((memory) => memory.id === memoryEdit.value?.id),
  );

  function noteManagementInteraction(): void {
    link.managementInteractionGeneration += 1;
  }

  function resetPanelMemoryState(): void {
    memoryEdit.value = null;
    memoryDraft.value = '';
    rememberDraft.value = '';
    memoryQuery.value = '';
    memoryNotice.value = null;
    memoryError.value = null;
    deleteArm.value = null;
    pendingMemoryEditSwitch.value = null;
  }

  async function searchMemories(): Promise<void> {
    if (!link.panelActionsAllowed.value || link.panelBusy.value) return;
    const capturedBuddy = buddyExpectationOfCurrent();
    const scopeGeneration = link.buddyScopeGeneration;
    link.panelBusy.value = true;
    const interaction = link.managementInteractionGeneration;
    memoryError.value = null;
    link.clearError();
    try {
      const update = link.applyResponse(
        await dispatchPrototype(searchMemoriesCommand(memoryQuery.value), capturedBuddy),
        'memory_search',
        null,
        capturedBuddy.expectedBuddyId,
      );
      if (!link.isManagementInteractionCurrent(interaction, 'memory', scopeGeneration)) return;
      if (update.kind === 'failure' && !update.stale) {
        memoryError.value = describeHostFailure('memory_search', update.error);
      }
    } catch (error) {
      if (link.isManagementInteractionCurrent(interaction, 'memory', scopeGeneration)) {
        memoryError.value = describeThrownFailure('memory_search', error);
        link.setError(memoryError.value, null);
      }
    } finally {
      if (!link.disposed) link.panelBusy.value = false;
    }
  }

  async function refreshMemories(): Promise<void> {
    if (!link.panelActionsAllowed.value || link.panelBusy.value) return;
    const capturedBuddy = buddyExpectationOfCurrent();
    const scopeGeneration = link.buddyScopeGeneration;
    link.panelBusy.value = true;
    const interaction = link.managementInteractionGeneration;
    memoryError.value = null;
    link.clearError();
    try {
      const update = link.applyResponse(
        await dispatchPrototype(refreshMemoriesCommand(), capturedBuddy),
        'memory_refresh',
        null,
        capturedBuddy.expectedBuddyId,
      );
      if (!link.isManagementInteractionCurrent(interaction, 'memory', scopeGeneration)) return;
      if (update.kind === 'failure' && !update.stale) {
        memoryError.value = describeHostFailure('memory_refresh', update.error);
      }
    } catch (error) {
      if (link.isManagementInteractionCurrent(interaction, 'memory', scopeGeneration)) {
        memoryError.value = describeThrownFailure('memory_refresh', error);
        link.setError(memoryError.value, null);
      }
    } finally {
      if (!link.disposed) link.panelBusy.value = false;
    }
  }

  async function rememberMemory(): Promise<void> {
    if (!link.canMutate.value) return;
    if (rememberDraft.value.trim().length === 0) {
      memoryError.value = '请先输入要记住的内容。';
      return;
    }
    const capturedBuddy = buddyExpectationOfCurrent();
    const scopeGeneration = link.buddyScopeGeneration;
    link.panelBusy.value = true;
    const interaction = link.managementInteractionGeneration;
    memoryError.value = null;
    memoryNotice.value = null;
    link.clearError();
    try {
      const update = link.applyResponse(
        await dispatchPrototype(rememberCommand(rememberDraft.value), capturedBuddy),
        'remember',
        null,
        capturedBuddy.expectedBuddyId,
      );
      if (!link.isManagementInteractionCurrent(interaction, 'memory', scopeGeneration)) return;
      if (update.kind === 'success') {
        link.managementInteractionGeneration += 1;
        rememberDraft.value = '';
        memoryNotice.value = '已写入一条私密记忆。';
      } else if (update.kind === 'failure') {
        memoryError.value = update.stale
          ? '收到较旧的宿主响应，已忽略；输入草稿已保留。'
          : describeHostFailure('remember', update.error);
      }
    } catch (error) {
      if (link.isManagementInteractionCurrent(interaction, 'memory', scopeGeneration)) {
        link.markCommandUnknown(
          'remember',
          'ipc_reply_lost',
          null,
          capturedBuddy.expectedBuddyId,
        );
        memoryError.value = describeThrownFailure('remember', error);
        link.setError(describeThrownFailure('remember', error), null);
      }
    } finally {
      if (!link.disposed) link.panelBusy.value = false;
    }
  }

  function adoptMemoryEditTarget(memory: MemoryView): void {
    link.managementInteractionGeneration += 1;
    memoryEdit.value = beginMemoryEdit(memory);
    memoryDraft.value = memory.text;
    deleteArm.value = null;
    memoryError.value = null;
    memoryNotice.value = null;
  }

  function beginEditMemory(memory: MemoryView): void {
    if (!link.canMutate.value) return;
    const current = memoryEdit.value;
    if (current !== null) {
      // 同一条记忆的重复点击不重置草稿；另一条记忆在 dirty 时先经确认。
      if (current.id === memory.id) return;
      if (memoryEditDirty(current, memoryDraft.value)) {
        pendingMemoryEditSwitch.value = memory;
        return;
      }
    }
    adoptMemoryEditTarget(memory);
  }

  function confirmMemoryEditSwitch(): void {
    const target = pendingMemoryEditSwitch.value;
    if (target === null) return;
    pendingMemoryEditSwitch.value = null;
    adoptMemoryEditTarget(target);
  }

  function cancelMemoryEditSwitch(): void {
    pendingMemoryEditSwitch.value = null;
  }

  function cancelMemoryEdit(): void {
    link.managementInteractionGeneration += 1;
    memoryEdit.value = null;
    memoryDraft.value = '';
    memoryError.value = null;
    pendingMemoryEditSwitch.value = null;
  }

  async function saveMemory(): Promise<void> {
    const edit = memoryEdit.value;
    if (edit === null || !link.canMutate.value) return;
    if (memoryDraft.value.trim().length === 0) {
      memoryError.value = '记忆内容不能为空。';
      return;
    }
    const capturedBuddy = buddyExpectationOfCurrent();
    const scopeGeneration = link.buddyScopeGeneration;
    link.panelBusy.value = true;
    const interaction = link.managementInteractionGeneration;
    const draftText = memoryDraft.value;
    memoryError.value = null;
    memoryNotice.value = null;
    link.clearError();
    try {
      const update = link.applyResponse(
        await dispatchPrototype(
          updateMemoryCommand(edit.id, edit.revision, draftText),
          capturedBuddy,
        ),
        'memory_update',
        null,
        capturedBuddy.expectedBuddyId,
      );
      if (
        !link.isManagementInteractionCurrent(interaction, 'memory', scopeGeneration) ||
        memoryEdit.value !== edit
      ) {
        return;
      }
      if (update.kind === 'success') {
        link.managementInteractionGeneration += 1;
        memoryEdit.value = null;
        memoryDraft.value = '';
        memoryNotice.value = '已保存为新的记忆版本。';
      } else if (update.kind === 'failure') {
        // 版本冲突、普通失败或乱序旧响应都按原目标与草稿恢复；不自动重试、不自行改写 revision。
        if (update.stale) {
          memoryError.value = '收到较旧的宿主响应，已忽略；编辑草稿已保留。';
        } else {
          const retained = retainMemoryDraft(edit, draftText, update.error);
          memoryEdit.value = retained.edit;
          memoryDraft.value = retained.draft;
          memoryError.value = retained.message;
        }
      }
    } catch (error) {
      if (
        link.isManagementInteractionCurrent(interaction, 'memory', scopeGeneration) &&
        memoryEdit.value === edit
      ) {
        link.markCommandUnknown(
          'memory_update',
          'ipc_reply_lost',
          null,
          capturedBuddy.expectedBuddyId,
        );
        memoryError.value = describeThrownFailure('memory_update', error);
        link.setError(describeThrownFailure('memory_update', error), null);
      }
    } finally {
      if (!link.disposed && !link.revoked.value) link.panelBusy.value = false;
    }
  }

  function requestDeleteMemory(memory: MemoryView): void {
    if (!link.canMutate.value) return;
    link.managementInteractionGeneration += 1;
    deleteArm.value = armMemoryDelete(memory);
    memoryNotice.value = null;
    memoryError.value = null;
  }

  function cancelDeleteMemory(): void {
    link.managementInteractionGeneration += 1;
    deleteArm.value = null;
  }

  async function confirmDeleteMemory(memory: MemoryView): Promise<void> {
    if (!link.canMutate.value) return;
    if (!confirmMemoryDelete(deleteArm.value, memory.id, memory.revision)) {
      deleteArm.value = null;
      memoryError.value = '这条记忆的版本已变化；请刷新列表后重新确认删除。';
      return;
    }
    const interaction = ++link.managementInteractionGeneration;
    const capturedBuddy = buddyExpectationOfCurrent();
    const scopeGeneration = link.buddyScopeGeneration;
    deleteArm.value = null;
    link.panelBusy.value = true;
    memoryError.value = null;
    memoryNotice.value = null;
    link.clearError();
    try {
      const update = link.applyResponse(
        await dispatchPrototype(
          deleteMemoryCommand(memory.id, memory.revision),
          capturedBuddy,
        ),
        'memory_delete',
        null,
        capturedBuddy.expectedBuddyId,
      );
      if (!link.isManagementInteractionCurrent(interaction, 'memory', scopeGeneration)) return;
      if (update.kind === 'success') {
        if (memoryEdit.value?.id === memory.id) {
          link.managementInteractionGeneration += 1;
          memoryEdit.value = null;
          memoryDraft.value = '';
        }
        memoryNotice.value = '已删除该记忆。';
      } else if (update.kind === 'failure') {
        memoryError.value = update.stale
          ? '收到较旧的宿主响应，已忽略；请重新确认删除。'
          : memoryDeleteFailureText(update.error);
      }
    } catch (error) {
      if (link.isManagementInteractionCurrent(interaction, 'memory', scopeGeneration)) {
        link.markCommandUnknown(
          'memory_delete',
          'ipc_reply_lost',
          null,
          capturedBuddy.expectedBuddyId,
        );
        memoryError.value = describeThrownFailure('memory_delete', error);
        link.setError(describeThrownFailure('memory_delete', error), null);
      }
    } finally {
      if (!link.disposed && !link.revoked.value) link.panelBusy.value = false;
    }
  }

  function buddyExpectationOfCurrent() {
    return buddyExpectationOf(link.snapshots.current);
  }

  Object.assign(link, {
    memoryQuery,
    rememberDraft,
    memoryDraft,
    memoryEdit,
    memoryNotice,
    memoryError,
    deleteArm,
    pendingMemoryEditSwitch,
    memoryPanelDirty,
    memoryEditStale,
    memoryEditMissingTarget,
    resetPanelMemoryState,
    searchMemories,
    refreshMemories,
    rememberMemory,
    beginEditMemory,
    confirmMemoryEditSwitch,
    cancelMemoryEditSwitch,
    cancelMemoryEdit,
    saveMemory,
    requestDeleteMemory,
    cancelDeleteMemory,
    confirmDeleteMemory,
    noteManagementInteraction,
  });
}
