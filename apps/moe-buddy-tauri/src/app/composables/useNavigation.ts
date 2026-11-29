import { computed, nextTick, ref } from 'vue';
import { buddyExpectationOf } from '../../core/buddy';
import { describeThrownFailure } from '../../core/failure';
import { hidePanelCommand, openPanelCommand } from '../../core/protocol';
import { dispatchPrototype } from '../../platform/tauri';
import { PAGE_PANELS, PAGES, type PageId } from '../pages/registry';
import type { PanelTarget } from '../../core/panelGuard';
import type { MainViewLink } from './kernel';

/**
 * 导航层：十五个呈现页与三个业务面板之间的编排。页面切换 = 必要的
 * 面板 Hide/Open 序列；导航仍走既有回执流程，撤权与离开确认语义不变。
 */
export function useNavigation(link: MainViewLink): void {
  const activePage = ref<PageId>('chat');
  const activePanel = ref<'presets' | 'memory' | 'diagnostics' | null>(null);
  const panelBusy = ref(false);
  const panelNotice = ref<string | null>(null);
  const pendingPanelLeave = ref<PanelTarget | null>(null);
  /** 页面切换在途：等待成功回执期间忽略新的导航，连续点击不得串页。 */
  const pageNavigating = ref(false);
  /** 导航触发的面板离开确认必须记住目标页面；取消时一并丢弃。 */
  const pendingLeavePage = ref<PageId | null>(null);
  const pendingLeaveLabel = ref<string | null>(null);

  const panelDirty = computed(() => {
    // presets 面板承载三份草稿：历史内联配置、应用连接目录与伙伴的连接用途。
    if (activePanel.value === 'presets') {
      return (
        link.modelPanelDirty.value || link.connectionPanelDirty.value || link.usagePanelDirty.value
      );
    }
    if (activePanel.value === 'memory') return link.memoryPanelDirty.value;
    return false;
  });

  const pendingLeaveDescription = computed(() => {
    if (pendingPanelLeave.value === null) return '';
    if (pendingPanelLeave.value === 'close') {
      const label = pendingLeaveLabel.value;
      return label === null
        ? '关闭当前面板会丢弃未保存的修改。'
        : `切换到「${label}」会丢弃未保存的修改。`;
    }
    return `切换到「${pendingLeaveLabel.value ?? panelLabel(pendingPanelLeave.value)}」会丢弃未保存的修改。`;
  });

  const panelActionsAllowed = computed(
    () =>
      link.connectionState.value === 'ready' &&
      link.snapshot.value !== null &&
      !link.revoked.value &&
      !link.closeConfirmation.value &&
      !link.revokeArmed.value &&
      link.managementExitConfirmation.value === null,
  );

  function panelLabel(panel: 'presets' | 'memory' | 'diagnostics'): string {
    return { presets: 'API 预设', memory: '记忆', diagnostics: '运行诊断' }[panel];
  }

  /**
   * 页面导航的前置说明；为 null 才允许发起。面板页需要 Hide/Open IPC，
   * 纯呈现页在没有面板切换时可直接前往，不受面板许可影响。
   */
  function pageNavBlockReason(page: PageId): string | null {
    if (page === activePage.value && PAGE_PANELS[page] === activePanel.value) return null;
    if (pageNavigating.value || panelBusy.value) {
      return '上一次页面切换尚未完成，请等待当前导航结束。';
    }
    if (
      link.closeConfirmation.value ||
      link.managementExitConfirmation.value !== null ||
      link.revokeArmed.value
    ) {
      return '关闭/退出确认处理中，暂不能切换页面。';
    }
    const targetPanel = PAGE_PANELS[page];
    const opensPanel = targetPanel !== null && activePanel.value !== targetPanel;
    const leavesPanel = activePanel.value !== null && activePanel.value !== targetPanel;
    if ((opensPanel || leavesPanel) && !panelActionsAllowed.value) {
      if (link.revoked.value) return '授权已撤回，没有可用的管理面板。';
      if (link.connectionState.value !== 'ready' || link.snapshot.value === null) {
        return '尚未连接桌面应用，暂不能切换管理页面。';
      }
      return '应用确认未完成，暂不能打开或关闭管理面板。';
    }
    return null;
  }

  /**
   * 提交页面选择：涉及面板时等待 Hide/Open 成功回执，成功才切换；
   * 管理稿未保存时先经离开确认，取消不丢稿也不换页。
   */
  function requestPage(target: PageId): void {
    if (target === activePage.value && PAGE_PANELS[target] === activePanel.value) return;
    if (pageNavBlockReason(target) !== null) return;
    const targetPanel = PAGE_PANELS[target];
    const leavingDirty =
      activePanel.value !== null && activePanel.value !== targetPanel && panelDirty.value;
    if (!link.panelGuard.request(targetPanel ?? 'close', leavingDirty)) {
      pendingPanelLeave.value = link.panelGuard.pending;
      pendingLeavePage.value = target;
      pendingLeaveLabel.value = PAGES[target].name;
      return;
    }
    void performPageTransition(target);
  }

  function cancelPanelLeave(): void {
    link.panelGuard.cancel();
    pendingPanelLeave.value = null;
    pendingLeavePage.value = null;
    pendingLeaveLabel.value = null;
  }

  function confirmPanelLeave(): void {
    const target = link.panelGuard.confirm();
    const page = pendingLeavePage.value;
    pendingPanelLeave.value = null;
    pendingLeavePage.value = null;
    pendingLeaveLabel.value = null;
    if (target === null) return;
    if (page !== null) {
      void performPageTransition(page);
      return;
    }
    void performPanelAction(target);
  }

  /**
   * 页面切换 = 必要的面板 Hide/Open 序列。整串成功才提交目标页面；
   * Hide 成功但 Open 失败时面板已关闭，回退到聊天首页，错误横幅跨页可见。
   * 目标页与当前页共用同一业务面板时（能力 ↔ 设置·API 预设）只改呈现，
   * 不做 Hide/Open：既省两次回执，也避免 Hide 清掉未保存的原子表单草稿。
   */
  async function performPageTransition(target: PageId): Promise<void> {
    pageNavigating.value = true;
    try {
      const targetPanel = PAGE_PANELS[target];
      // 没有业务面板需要切换时只改变呈现；不清错误、不处理未知结果或模拟回执。
      const panelUnchanged =
        (activePanel.value === null && targetPanel === null) ||
        (activePanel.value !== null && targetPanel === activePanel.value);
      const ok = panelUnchanged ? true : await performPanelAction(targetPanel ?? 'close');
      if (link.disposed) return;
      if (ok) {
        activePage.value = target;
        void nextTick(() => focusPageHeading(target));
        if (target === 'chat') link.scrollToBottom();
        return;
      }
      if (PAGE_PANELS[activePage.value] !== null && activePanel.value === null) {
        activePage.value = 'chat';
      }
    } finally {
      pageNavigating.value = false;
    }
  }

  /** 切页后把焦点移到页面标题，键盘与读屏用户能感知页面变化。 */
  function focusPageHeading(page: PageId): void {
    // 组件回归在无 DOM 的 VM 中执行同一脚本；没有文档时跳过焦点管理。
    if (typeof document === 'undefined') return;
    const heading = document.getElementById(`page-${page}-title`);
    if (heading !== null) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
  }

  /** 面板动作按成功回执推进；隐藏成功才清面板，打开成功才登记新面板。 */
  async function performPanelAction(target: PanelTarget): Promise<boolean> {
    panelBusy.value = true;
    panelNotice.value = null;
    link.clearError();
    // 面板动作在发起时捕获伙伴上下文；切换伙伴会由挂起队列与 busy 阻止。
    const capturedBuddy = buddyExpectationOf(link.snapshots.current);
    try {
      const current = activePanel.value;
      if (current !== null) {
        const hidden = link.applyResponse(
          await dispatchPrototype(hidePanelCommand(current), capturedBuddy),
          'panel',
          null,
          capturedBuddy.expectedBuddyId,
        );
        if (link.disposed || hidden.kind !== 'success' || link.revoked.value) return false;
        activePanel.value = null;
        link.discardPanelDrafts();
      }
      if (target === 'close') {
        return true;
      }
      const update = link.applyResponse(
        await dispatchPrototype(openPanelCommand(target), capturedBuddy),
        'panel',
        null,
        capturedBuddy.expectedBuddyId,
      );
      if (!link.disposed && update.kind === 'success' && link.snapshot.value?.revoked !== true) {
        activePanel.value = target;
        if (target === 'presets') link.syncModelForm(true);
        if (target === 'memory') {
          link.memoryNotice.value = null;
          link.memoryError.value = null;
        }
        return true;
      }
      return false;
    } catch (error) {
      if (!link.disposed && !link.revoked.value) {
        link.setError(describeThrownFailure('panel', error), null);
      }
      return false;
    } finally {
      if (!link.disposed) panelBusy.value = false;
    }
  }

  Object.assign(link, {
    activePage,
    activePanel,
    panelBusy,
    panelNotice,
    pageNavigating,
    pendingPanelLeave,
    pendingLeavePage,
    pendingLeaveLabel,
    panelDirty,
    pendingLeaveDescription,
    panelActionsAllowed,
    pageNavBlockReason,
    requestPage,
    cancelPanelLeave,
    confirmPanelLeave,
    performPanelAction,
  });
}
