import { computed, reactive, ref } from 'vue';
import { buddyExpectationOf } from '../../core/buddy';
import {
  buildConnectionCommand,
  connectionFormDirty,
  connectionFormFromView,
  newConnectionForm,
  type ConnectionFormState,
} from '../../core/connectionForm';
import { describeHostFailure, describeThrownFailure } from '../../core/failure';
import {
  deleteConnectionCommand,
  testConnectionCommand,
  type ConnectionTarget,
  type ConnectionTestFields,
} from '../../core/protocol';
import { displayConnections, displayConnectionTest } from '../../core/projection';
import type { SnapshotUpdate } from '../../core/snapshot';
import { dispatchPrototype } from '../../platform/tauri';
import type { ConnectionView } from '../../core/types';
import type { MainViewLink } from './kernel';

/** 新建表单在草稿槽位里的键；已有连接用各自的 ID。 */
const NEW_CONNECTION_DRAFT = 'new:connection';

/**
 * 应用级连接层：「设置 · API 预设」里连接的新建、编辑、删除与连接测试。
 *
 * 连接只拥有名称、协议、服务地址、地址种类与凭据，不拥有模型与参数；那些属于
 * 每位伙伴的聊天用途（见 useChatUsage）。每条命令都携带发起时看到的连接版本与
 * 目录修订，失败时表单与密码框原样保留，由用户决定修改、重试或放弃。
 *
 * 同一时刻只打开一份编辑表单；切换编辑对象时，未保存的草稿（含密码框）各自
 * 留在草稿槽位里，切回来即恢复。任何一份未保存草稿都让面板处于受保护状态；
 * 显式放弃当前表单、撤权、卸载或离开面板时才清空。
 */
export function useConnections(link: MainViewLink): void {
  const connectionForm = reactive<ConnectionFormState>(newConnectionForm(0));
  /** 是否正在新建或编辑一条连接；关闭后当前草稿不再保留。 */
  const connectionEditorOpen = ref(false);
  /** 目录操作与表单提交的失败原因；成功提示走面板共用的 panelNotice。 */
  const connectionError = ref<string | null>(null);
  /** 删除确认：记下待删除的连接，再次点击才派发。 */
  const connectionDeleteArm = ref<string | null>(null);
  /** 暂存的未保存草稿，键为连接 ID 或新建表单的固定键。 */
  const connectionDrafts = reactive(new Map<string, ConnectionFormState>());
  /** 暂存区每变化一次推进；管理编辑信号据此识别切换编辑对象带来的未保存草稿。 */
  const connectionDraftRevision = ref(0);

  function stashDraft(key: string, draft: ConnectionFormState): void {
    connectionDrafts.set(key, draft);
    connectionDraftRevision.value += 1;
  }

  function dropDraft(key: string): void {
    if (connectionDrafts.delete(key)) connectionDraftRevision.value += 1;
  }

  const connections = computed(() => displayConnections(link.snapshot.value));
  const connectionsRevision = computed(() => link.snapshot.value?.connectionsRevision ?? 0);
  /** 正在编辑的目录条目；连接已不在目录时为 null。 */
  const editingConnection = computed<ConnectionView | null>(
    () => connections.value.find((connection) => connection.id === connectionForm.id) ?? null,
  );

  function draftKeyOf(id: string | null): string {
    return id === null ? NEW_CONNECTION_DRAFT : id;
  }

  /** 某个草稿槽位对应的目录条目；新建或连接已不在目录时为 null。 */
  function baselineOf(key: string): ConnectionView | null {
    return key === NEW_CONNECTION_DRAFT
      ? null
      : (connections.value.find((connection) => connection.id === key) ?? null);
  }

  function draftIsDirty(key: string, draft: ConnectionFormState): boolean {
    return connectionFormDirty(baselineOf(key), draft);
  }

  const connectionPanelDirty = computed(() => {
    // 当前打开的表单与暂存的草稿都算未保存编辑；任何一份都触发退出与切换保护。
    if (connectionEditorOpen.value && connectionFormDirty(editingConnection.value, connectionForm)) {
      return true;
    }
    for (const [key, draft] of connectionDrafts) {
      if (draftIsDirty(key, draft)) return true;
    }
    return false;
  });

  /** 某条连接是否有暂存的未保存草稿。打开时草稿会离开暂存区，所以这里只看暂存区。 */
  function hasConnectionDraft(connectionId: string): boolean {
    return connectionDrafts.has(connectionId);
  }

  /** 同一进程只有一个在途探测；宿主对第二条同样以 request_pending 拒绝。 */
  const connectionTest = computed(() => displayConnectionTest(link.snapshot.value));
  const connectionTestPending = computed(() => connectionTest.value?.status === 'pending');

  function canOpenEditor(): boolean {
    return link.canMutate.value && link.hasActiveBuddyContext.value;
  }

  /** 把当前打开的表单存回它自己的草稿槽位；没有改动就不保留。 */
  function stashOpenDraft(): void {
    if (!connectionEditorOpen.value) return;
    const key = draftKeyOf(connectionForm.id);
    if (draftIsDirty(key, connectionForm)) stashDraft(key, { ...connectionForm });
    else dropDraft(key);
  }

  /** 关闭编辑器并清空当前表单（含密码框）；暂存的其他草稿不受影响。 */
  function closeEditor(): void {
    connectionEditorOpen.value = false;
    connectionError.value = null;
    Object.assign(connectionForm, newConnectionForm(connectionsRevision.value));
  }

  function showEditor(): void {
    connectionEditorOpen.value = true;
    connectionError.value = null;
    connectionDeleteArm.value = null;
    link.panelNotice.value = null;
    link.clearError();
  }

  function discardConnectionDrafts(): void {
    connectionDrafts.clear();
    connectionDraftRevision.value += 1;
    connectionDeleteArm.value = null;
    closeEditor();
  }

  function openConnectionCreate(): void {
    if (!canOpenEditor()) return;
    if (connectionEditorOpen.value && connectionForm.id === null) return;
    stashOpenDraft();
    const stashed = connectionDrafts.get(NEW_CONNECTION_DRAFT);
    dropDraft(NEW_CONNECTION_DRAFT);
    // 恢复的草稿沿用打开时看到的连接版本；目录修订取此刻的值，之后的保存仍按它复验。
    Object.assign(
      connectionForm,
      stashed === undefined
        ? newConnectionForm(connectionsRevision.value)
        : { ...stashed, expectedConnectionsRevision: connectionsRevision.value },
    );
    showEditor();
  }

  function openConnectionEdit(connection: ConnectionView): void {
    if (!canOpenEditor()) return;
    if (connectionEditorOpen.value && connectionForm.id === connection.id) return;
    stashOpenDraft();
    const stashed = connectionDrafts.get(connection.id);
    dropDraft(connection.id);
    Object.assign(
      connectionForm,
      stashed === undefined
        ? connectionFormFromView(connection, connectionsRevision.value)
        : { ...stashed, expectedConnectionsRevision: connectionsRevision.value },
    );
    showEditor();
  }

  /** 显式放弃当前表单：丢弃这一份草稿并清空密码框，不派发任何命令。 */
  function cancelConnectionEdit(): void {
    if (!connectionEditorOpen.value) return;
    dropDraft(draftKeyOf(connectionForm.id));
    closeEditor();
  }

  async function saveConnection(): Promise<void> {
    if (!link.canMutate.value || !connectionEditorOpen.value) return;
    const built = buildConnectionCommand(connectionForm, editingConnection.value);
    if (!built.ok) {
      connectionError.value = built.message;
      return;
    }
    const savingKey = draftKeyOf(connectionForm.id);
    const creating = connectionForm.id === null;
    const referenced = !creating && (editingConnection.value?.usedBy.length ?? 0) > 0;
    const capturedBuddy = buddyExpectationOf(link.snapshots.current);
    link.panelBusy.value = true;
    connectionError.value = null;
    connectionDeleteArm.value = null;
    link.clearError();
    try {
      const response = await dispatchPrototype(built.command, capturedBuddy);
      if (link.disposed) return;
      const update = link.applyResponse(response, 'connection', null, capturedBuddy.expectedBuddyId);
      if (update.kind === 'success') {
        dropDraft(savingKey);
        closeEditor();
        link.panelNotice.value = creating
          ? '连接已保存；API Key 仅在本次进程有效。'
          : referenced
            ? '连接已更新；引用它的伙伴已按当前地址重新绑定，API Key 仅在本次进程有效。'
            : '连接已更新；API Key 仅在本次进程有效。';
      } else if (update.kind === 'failure') {
        // 失败保留输入：表单与密码框原样保留，由用户决定修改、重试或放弃。
        connectionError.value = describeHostFailure('connection', update.error);
      }
    } catch (error) {
      if (!link.disposed) {
        link.markCommandUnknown('connection', 'ipc_reply_lost', null, capturedBuddy.expectedBuddyId);
        connectionError.value = describeThrownFailure('connection', error);
      }
    } finally {
      if (!link.disposed) link.panelBusy.value = false;
    }
  }

  function requestDeleteConnection(connection: ConnectionView): void {
    if (!link.canMutate.value || connectionPanelDirty.value) return;
    connectionDeleteArm.value = connection.id;
    connectionError.value = null;
    link.clearError();
  }

  function cancelDeleteConnection(): void {
    connectionDeleteArm.value = null;
  }

  /** 删除携带确认时看到的连接版本；仍被引用时宿主拒绝并列出全部引用伙伴。 */
  async function confirmDeleteConnection(connection: ConnectionView): Promise<void> {
    if (!link.canMutate.value || connectionDeleteArm.value !== connection.id) return;
    const capturedBuddy = buddyExpectationOf(link.snapshots.current);
    link.panelBusy.value = true;
    connectionDeleteArm.value = null;
    connectionError.value = null;
    link.clearError();
    try {
      const response = await dispatchPrototype(
        deleteConnectionCommand({
          id: connection.id,
          expectedVersion: connection.version,
          expectedConnectionsRevision: connectionsRevision.value,
        }),
        capturedBuddy,
      );
      if (link.disposed) return;
      const update = link.applyResponse(response, 'connection', null, capturedBuddy.expectedBuddyId);
      if (update.kind === 'success') {
        dropDraft(connection.id);
        if (connectionForm.id === connection.id) closeEditor();
        link.panelNotice.value = '连接已删除，它的本次进程凭据一并清除。';
      } else if (update.kind === 'failure') {
        // 仍被引用时宿主以 connection_in_use 拒绝并列出全部引用伙伴；界面如实转述。
        connectionError.value = describeHostFailure('connection', update.error);
      }
    } catch (error) {
      if (!link.disposed) {
        link.markCommandUnknown('connection', 'ipc_reply_lost', null, capturedBuddy.expectedBuddyId);
        connectionError.value = describeThrownFailure('connection', error);
      }
    } finally {
      if (!link.disposed) link.panelBusy.value = false;
    }
  }

  /**
   * 用户显式触发的连接测试：经受信宿主对一条已保存的连接做实际探测，凭据由
   * 宿主取该连接本次进程的 Key。探测不带人设、记忆或会话历史，也不授予发送
   * 许可；结果随快照返回，与聊天回复分别展示。回包丢失只提示，不进入未知锁。
   */
  async function testConnection(
    target: ConnectionTarget,
    fields: ConnectionTestFields,
  ): Promise<SnapshotUpdate | null> {
    if (
      link.disposed ||
      link.connectionState.value !== 'ready' ||
      link.snapshot.value === null ||
      link.revoked.value ||
      link.commandUnconfirmed.value ||
      connectionTestPending.value
    ) {
      return null;
    }
    const capturedBuddy = buddyExpectationOf(link.snapshots.current);
    link.clearError();
    try {
      const response = await dispatchPrototype(testConnectionCommand(target, fields), capturedBuddy);
      if (link.disposed) return null;
      // 探测没有本地在途状态需要锁定，也不改变业务结果；失败原因经统一错误横幅呈现。
      return link.applyResponse(response, 'connection_test', null, capturedBuddy.expectedBuddyId);
    } catch (error) {
      if (!link.disposed && !link.revoked.value) {
        link.setError(describeThrownFailure('connection_test', error), null);
      }
      return null;
    }
  }

  /** 只探测连接本身：地址可达与凭据是否被拒，不带任何模型。 */
  function testSavedConnection(connection: ConnectionView): Promise<SnapshotUpdate | null> {
    return testConnection(
      {
        id: connection.id,
        expectedVersion: connection.version,
        expectedConnectionsRevision: connectionsRevision.value,
      },
      { model: null, parameters: [] },
    );
  }

  Object.assign(link, {
    connectionForm,
    connectionEditorOpen,
    connectionError,
    connectionDeleteArm,
    connections,
    connectionsRevision,
    connectionPanelDirty,
    connectionDraftRevision,
    hasConnectionDraft,
    connectionTest,
    connectionTestPending,
    discardConnectionDrafts,
    openConnectionCreate,
    openConnectionEdit,
    cancelConnectionEdit,
    saveConnection,
    requestDeleteConnection,
    cancelDeleteConnection,
    confirmDeleteConnection,
    testConnection,
    testSavedConnection,
  });
}
