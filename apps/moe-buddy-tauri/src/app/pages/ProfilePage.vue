<script setup lang="ts">
// 档案页：名字改名、人设只读展示与实例详情。原「伙伴」页的管理职能收拢于此；
// 新建伙伴入口在左轨「＋」。人设编辑留在能力页的连接表单（V2-3 设计门修正：
// 人设与连接同属一次 configure_model 提交，不拆到两页）。改名命令与表单保护编排留在 MainView。
import { BUDDY_LABEL_MAX } from '../../core/buddy';
import {
  buddyLabel as buddyDisplayLabel,
  buddyRevisionText,
} from '../../core/projection';
import type { BuddyView } from '../../core/types';
import type { PageId } from './registry';
import BaseButton from '../base/BaseButton.vue';
import BaseField from '../base/BaseField.vue';
import NoteText from '../base/NoteText.vue';

defineProps<{
  activePage: PageId;
  revoked: boolean;
  busy: boolean;
  canMutate: boolean;
  activeBuddy: BuddyView | null;
  buddyRenameOpen: boolean;
  buddyNotice: string | null;
  buddyActionBlockReason: string | null;
  /** 人设只读展示；编辑入口在「伙伴 · 能力」的连接原子表单内。 */
  persona: string | null;
}>();

/** 改名输入经 v-model 桥接；表单错误在输入时置空，语义与拆分前一致。 */
const buddyRenameLabel = defineModel<string>('buddyRenameLabel', { required: true });
const buddyError = defineModel<string | null>('buddyError', { required: true });

const emit = defineEmits<{
  navigate: [page: PageId];
  openRename: [];
  cancelRename: [];
  submitRename: [];
}>();

function openBuddyRename(): void {
  emit('openRename');
}

function cancelBuddyRename(): void {
  emit('cancelRename');
}

function submitBuddyRename(): void {
  emit('submitRename');
}

function buddyName(buddy: BuddyView): string {
  return buddyDisplayLabel(buddy);
}

/** 人设编辑入口：纯前端页导航，仍走既有 Hide/Open 回执流程由编排层裁决。 */
function requestPage(page: PageId): void {
  emit('navigate', page);
}
</script>

<template>
  <section
    class="page"
    data-page-view="profile"
    aria-labelledby="page-profile-title"
    :hidden="activePage !== 'profile'"
  >
    <header class="page-heading">
      <div>
        <h1 id="page-profile-title">档案</h1>
        <p>名字与人设。每位伙伴的记忆与会话彼此独立。</p>
      </div>
    </header>
    <div class="page-content">
      <span v-if="!revoked && activeBuddy === null" class="session-empty">
        还没有活动伙伴；可用左轨「＋」新建一位。
      </span>
      <template v-else>
        <div class="profile-hero">
          <span class="avatar avatar-lg" aria-hidden="true"><svg><use href="#mb-cat" /></svg></span>
          <div class="grow">
            <strong class="profile-name">{{
              activeBuddy !== null ? buddyName(activeBuddy) : '待新建伙伴'
            }}</strong>
            <p class="panel-note">实例身份由受信服务分配；改名只推进档案版本。</p>
          </div>
          <div class="heading-actions">
            <BaseButton
              v-if="activeBuddy !== null"
              :disabled="buddyActionBlockReason !== null || buddyRenameOpen"
              :title="buddyActionBlockReason ?? undefined"
              @click="openBuddyRename"
            >
              伙伴改名
            </BaseButton>
          </div>
        </div>

        <section v-if="buddyRenameOpen && activeBuddy !== null" class="card panel-form" aria-label="伙伴改名">
          <div class="card-b form-grid">
            <BaseField label="新的伙伴名称">
              <input
                v-model="buddyRenameLabel"
                class="input"
                type="text"
                :disabled="!canMutate"
                :placeholder="`最多 ${BUDDY_LABEL_MAX} 个 Unicode 字符`"
                @input="buddyError = null"
              />
            </BaseField>
            <p class="panel-note">改名只推进伙伴档案版本，不改变实例 ID、人设、模型配置或已有会话归属。</p>
            <div class="panel-actions">
              <BaseButton variant="quiet" :disabled="busy" @click="cancelBuddyRename">取消</BaseButton>
              <BaseButton variant="primary" :disabled="!canMutate" @click="submitBuddyRename">
                保存名称
              </BaseButton>
            </div>
          </div>
        </section>

        <section class="card">
          <div class="card-h"><h3>人设</h3></div>
          <div class="card-b form-grid">
            <p class="profile-persona">{{ persona !== null && persona.length > 0 ? persona : '尚未配置人设。' }}</p>
            <p class="panel-note">
              人设受保护，普通记忆写入无法修改；它与连接同属一次提交，本页只读，请在「伙伴 · 能力」的连接表单里修改。
            </p>
            <div class="panel-actions">
              <BaseButton variant="quiet" @click="requestPage('ability')">在能力页修改</BaseButton>
            </div>
          </div>
        </section>

        <section v-if="activeBuddy !== null" class="card">
          <div class="card-b">
            <details class="more">
              <summary>实例详情</summary>
              <dl class="buddy-detail-list">
                <div class="buddy-detail-line">
                  <dt>实例 ID</dt>
                  <dd>{{ activeBuddy.id }}</dd>
                </div>
                <div class="buddy-detail-line">
                  <dt>档案 / 人设 / 模型</dt>
                  <dd class="buddy-revisions">{{ buddyRevisionText(activeBuddy) }}</dd>
                </div>
              </dl>
              <p class="panel-note">实例身份由受信服务分配，仅供确认当前资料；界面操作不依赖这些编号。</p>
            </details>
          </div>
        </section>
      </template>

      <p v-if="buddyError" class="chat-failure" role="alert">{{ buddyError }}</p>
      <p v-if="buddyNotice" class="panel-message" role="status">{{ buddyNotice }}</p>
      <NoteText class="profile-note" role="status">
        <template #icon>
          <svg class="icon" aria-hidden="true"><use href="#mb-icon-lock" /></svg>
        </template>
        新伙伴从自己的故事开始，不会继承其他伙伴的私密记忆或凭据。
      </NoteText>
    </div>
  </section>
</template>
