import { ref } from 'vue';
import { operationLabel, type Operation } from '../../core/failure';
import type { MainViewLink } from './kernel';

/**
 * 命令未确认锁的前端投影：busy 位、Unknown 锁与操作名。
 * 锁本体（CommandUnconfirmedLock）是常驻实例，由 MainView 创建并挂到 link。
 */
export function useCommandLock(link: MainViewLink): void {
  const busy = ref(false);
  /** 副作用命令结果未确认时禁止再次发送或提交，直到重新读取宿主状态。 */
  const commandUnconfirmed = ref(false);
  /** 记忆、配置、存储、撤权等未知不受会话切换影响，只能由匹配回执收口。 */
  const globalUnknown = ref(false);
  const unknownOperationLabel = ref<string | null>(null);

  function syncCommandUnconfirmed(): void {
    commandUnconfirmed.value = link.commandLock.locked;
    globalUnknown.value = link.commandLock.hasGlobalUnknown;
    unknownOperationLabel.value =
      link.commandLock.operation === null
        ? null
        : operationLabel(link.commandLock.operation as Operation);
  }

  function markCommandUnknown(
    operation: Operation,
    source: 'ipc_reply_lost' | 'business_unknown',
    sessionId: string | null = null,
    buddyId: string = link.buddyTarget.expectedBuddyId,
  ): void {
    link.unconfirmedOperation = operation;
    link.commandLock.markUnknown(operation, source, sessionId, buddyId);
    syncCommandUnconfirmed();
  }

  Object.assign(link, {
    busy,
    commandUnconfirmed,
    globalUnknown,
    unknownOperationLabel,
    syncCommandUnconfirmed,
    markCommandUnknown,
  });
}
