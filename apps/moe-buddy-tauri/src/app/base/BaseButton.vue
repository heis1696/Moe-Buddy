<script setup lang="ts">
import { computed } from 'vue';

type ButtonVariant = 'default' | 'primary' | 'quiet' | 'danger';

const props = withDefaults(
  defineProps<{
    /** 视觉变体；与既有 .btn 体系的类名一一对应，视图内的上下文覆盖选择器继续可用。 */
    variant?: ButtonVariant;
    disabled?: boolean;
    type?: 'button' | 'submit' | 'reset';
  }>(),
  { variant: 'default', disabled: false, type: 'button' },
);

const emit = defineEmits<{ click: [event: MouseEvent] }>();

/** variant → 类名映射契约：default/primary/quiet/danger 分别对应 btn 的四个既有形态。 */
const VARIANT_CLASSES: Readonly<Record<ButtonVariant, string>> = {
  default: 'btn',
  primary: 'btn primary',
  quiet: 'btn quiet',
  danger: 'btn danger',
};

const variantClass = computed(() => VARIANT_CLASSES[props.variant]);
</script>

<template>
  <button :type="type" :disabled="disabled" :class="variantClass" @click="emit('click', $event)">
    <slot name="icon" />
    <slot />
  </button>
</template>

<style scoped>
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 38px;
  padding: 8px 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius-control);
  background: var(--surface);
  color: var(--ink);
  white-space: nowrap;
  font-size: var(--font-size-12);
  font-weight: 600;
  transition: background 0.16s, color 0.16s, box-shadow 0.16s;
}

.btn:hover {
  background: #f0f4ed;
  border-color: #cdd9c8;
}

.btn.primary {
  background: var(--moss);
  border-color: var(--moss);
  color: var(--on-accent);
}

.btn.primary:hover {
  background: var(--moss-deep);
}

.btn.quiet {
  background: transparent;
}

.btn.danger {
  color: var(--danger);
}

.btn:disabled {
  cursor: default;
  opacity: 0.45;
}
</style>
