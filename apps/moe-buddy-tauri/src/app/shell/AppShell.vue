<template>
  <!-- v2 主窗应用外壳：伙伴轨 + 上下文侧栏 + 工作区的三列骨架。
       纯布局容器，不承载业务状态；三列内容由调用方提供。 -->
  <div class="app-shell">
    <slot name="rail" />
    <slot name="sidebar" />
    <main class="workspace">
      <slot />
    </main>
  </div>
</template>
