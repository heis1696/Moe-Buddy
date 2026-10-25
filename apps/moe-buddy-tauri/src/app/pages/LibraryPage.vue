<script setup lang="ts">
// 资源库页：知识库 / Skill / 工具三个分区，本阶段统一为「尚未开放」空态。
// 资源编辑、索引与挂载属后续阶段；此处不放置任何示例数据。
import type { PageId } from './registry';
import BaseButton from '../base/BaseButton.vue';
import EmptyState from '../base/EmptyState.vue';

defineProps<{
  activePage: PageId;
  section: 'kb' | 'skill' | 'tool';
}>();

const emit = defineEmits<{
  navigate: [page: PageId];
}>();

const SECTION_TITLES = {
  kb: '共享知识库',
  skill: 'Skill 库',
  tool: '工具',
} as const;

const SECTION_HINTS = {
  kb: '知识库的编辑、索引与检索接线属后续阶段；共享知识库可共同查阅，不代表可共同写入。',
  skill: 'Skill 加载尚未接入；Skill 只是说明与流程，不自带执行权。',
  tool: '工具执行属后续阶段；模型只能提议，执行由宿主裁决并留回执。',
} as const;
</script>

<template>
  <section
    v-if="section === 'kb'"
    class="page"
    data-page-view="kb"
    aria-labelledby="page-kb-title"
    :hidden="activePage !== 'kb'"
  >
    <header class="page-heading">
      <div>
        <h1 id="page-kb-title">{{ SECTION_TITLES.kb }}</h1>
        <p>所有伙伴共用的资源池；伙伴按需在「能力」里挂载。</p>
      </div>
      <div class="heading-actions">
        <BaseButton variant="quiet" @click="emit('navigate', 'ability')">去伙伴能力页</BaseButton>
      </div>
    </header>
    <div class="page-content">
      <EmptyState title="尚未开放">
        <p>{{ SECTION_HINTS.kb }}</p>
      </EmptyState>
    </div>
  </section>
  <section
    v-else-if="section === 'skill'"
    class="page"
    data-page-view="skill"
    aria-labelledby="page-skill-title"
    :hidden="activePage !== 'skill'"
  >
    <header class="page-heading">
      <div>
        <h1 id="page-skill-title">{{ SECTION_TITLES.skill }}</h1>
        <p>所有伙伴共用的资源池；伙伴按需在「能力」里启用。</p>
      </div>
      <div class="heading-actions">
        <BaseButton variant="quiet" @click="emit('navigate', 'ability')">去伙伴能力页</BaseButton>
      </div>
    </header>
    <div class="page-content">
      <EmptyState title="尚未开放">
        <p>{{ SECTION_HINTS.skill }}</p>
      </EmptyState>
    </div>
  </section>
  <section
    v-else
    class="page"
    data-page-view="tool"
    aria-labelledby="page-tool-title"
    :hidden="activePage !== 'tool'"
  >
    <header class="page-heading">
      <div>
        <h1 id="page-tool-title">{{ SECTION_TITLES.tool }}</h1>
        <p>工具清单与各伙伴的权限；执行状态以宿主账本与回执为准。</p>
      </div>
      <div class="heading-actions">
        <BaseButton variant="quiet" @click="emit('navigate', 'ability')">去伙伴能力页</BaseButton>
      </div>
    </header>
    <div class="page-content">
      <EmptyState title="尚未开放">
        <p>{{ SECTION_HINTS.tool }}</p>
      </EmptyState>
    </div>
  </section>
</template>
