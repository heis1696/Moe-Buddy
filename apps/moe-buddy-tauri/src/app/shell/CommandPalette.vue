<script setup lang="ts">
// 命令面板（Ctrl K）：跳转页面、切换伙伴与前端操作的统一入口。
// 纯前端呈现与过滤；执行仍走 MainView 的既有编排（导航走 Hide/Open 回执流程）。
import { computed, nextTick, ref, watch } from 'vue';

export interface PaletteCommand {
  id: string;
  group: string;
  label: string;
  hint?: string;
}

const props = defineProps<{
  open: boolean;
  commands: ReadonlyArray<PaletteCommand>;
}>();

const emit = defineEmits<{
  close: [];
  run: [id: string];
}>();

const query = ref('');
const activeIndex = ref(0);
const inputRef = ref<HTMLInputElement | null>(null);

const filtered = computed<ReadonlyArray<PaletteCommand>>(() => {
  const q = query.value.trim();
  if (q.length === 0) return props.commands;
  return props.commands.filter((command) => `${command.group} ${command.label}`.includes(q));
});

const rows = computed(() => {
  const list: Array<{ kind: 'group'; label: string } | { kind: 'command'; command: PaletteCommand; index: number }> = [];
  let lastGroup = '';
  filtered.value.forEach((command, index) => {
    if (command.group !== lastGroup) {
      list.push({ kind: 'group', label: command.group });
      lastGroup = command.group;
    }
    list.push({ kind: 'command', command, index });
  });
  return list;
});

watch(() => props.open, (open) => {
  if (open) {
    query.value = '';
    activeIndex.value = 0;
    void nextTick(() => inputRef.value?.focus());
  }
});

watch(filtered, (list) => {
  if (activeIndex.value >= list.length) activeIndex.value = Math.max(list.length - 1, 0);
});

function move(delta: number): void {
  const total = filtered.value.length;
  if (total === 0) return;
  activeIndex.value = (activeIndex.value + delta + total) % total;
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    move(1);
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    move(-1);
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const command = filtered.value[activeIndex.value];
    if (command !== undefined) {
      emit('close');
      emit('run', command.id);
    }
  } else if (event.key === 'Escape') {
    event.preventDefault();
    emit('close');
  }
}

function runCommand(command: PaletteCommand): void {
  emit('close');
  emit('run', command.id);
}
</script>

<template>
  <div
    v-if="open"
    class="palette-scrim"
    data-testid="command-palette"
    @pointerdown.self="emit('close')"
  >
    <div class="palette" role="dialog" aria-label="命令面板">
      <input
        ref="inputRef"
        v-model="query"
        class="palette-input"
        type="text"
        placeholder="跳转页面、切换伙伴、执行操作…"
        aria-label="搜索命令"
        @keydown="onKeydown"
      />
      <ul class="palette-list" role="listbox" aria-label="命令列表">
        <template v-if="rows.length === 0">
          <li class="palette-group" role="presentation">没有匹配项</li>
        </template>
        <template v-for="(row, rowIndex) in rows" :key="rowIndex">
          <li v-if="row.kind === 'group'" class="palette-group" role="presentation">{{ row.label }}</li>
          <li
            v-else
            class="palette-item"
            role="option"
            :aria-selected="row.index === activeIndex"
            :data-command-id="row.command.id"
            @mouseenter="activeIndex = row.index"
            @click="runCommand(row.command)"
          >
            <span class="palette-label">{{ row.command.label }}</span>
            <span v-if="row.command.hint" class="palette-hint">{{ row.command.hint }}</span>
          </li>
        </template>
      </ul>
      <p class="palette-foot">Enter 执行 · 上下键选择 · Esc 关闭</p>
    </div>
  </div>
</template>
