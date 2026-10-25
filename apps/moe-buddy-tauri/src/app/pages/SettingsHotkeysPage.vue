<script setup lang="ts">
// 设置 · 快捷键：列出已在应用内生效的快捷键；全局系统快捷键尚未开放。
import type { PageId } from './registry';
import EmptyState from '../base/EmptyState.vue';

defineProps<{
  activePage: PageId;
}>();

const SHORTCUTS = [
  { action: '打开命令面板', keys: 'Ctrl K' },
  { action: '收起 / 展开侧栏', keys: 'Ctrl B' },
  { action: '发送消息', keys: 'Enter' },
  { action: '换行', keys: 'Shift Enter' },
  { action: '关闭弹层', keys: 'Esc' },
] as const;
</script>

<template>
  <section
    class="page"
    data-page-view="hotkeys"
    aria-labelledby="page-hotkeys-title"
    :hidden="activePage !== 'hotkeys'"
  >
    <header class="page-heading">
      <div>
        <h1 id="page-hotkeys-title">快捷键</h1>
      </div>
    </header>
    <div class="page-content">
      <ul class="hotkey-list">
        <li v-for="item in SHORTCUTS" :key="item.keys">
          <span>{{ item.action }}</span>
          <span class="kbd">{{ item.keys }}</span>
        </li>
      </ul>
      <section class="card">
        <div class="card-h"><h3>全局系统快捷键</h3></div>
        <div class="card-b">
          <EmptyState title="尚未开放">
            <p>唤起聊天气泡、全局暂停等系统级快捷键尚未开放；此处不放置示例绑定。</p>
          </EmptyState>
        </div>
      </section>
    </div>
  </section>
</template>
