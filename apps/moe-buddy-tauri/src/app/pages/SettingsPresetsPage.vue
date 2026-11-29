<script setup lang="ts">
// 设置 · API 预设：应用级连接目录的新建、编辑、删除与连接测试。
// 连接只拥有名称、协议、服务地址、地址种类与凭据；模型与参数属于每位伙伴的
// 聊天用途，在「伙伴 · 能力」里设置。保存携带打开表单时看到的连接版本与目录
// 修订，失败时表单与密码框原样保留。连接测试由用户显式触发，结论来自宿主的
// 实际探测，不改变任何伙伴的绑定或发送许可。页面只做呈现与事件转发。
import { computed } from 'vue';
import {
  CHAT_COMPLETIONS_PATH,
  CHAT_PROTOCOL,
  type ConnectionFormState,
} from '../../core/connectionForm';
import {
  buddyLabel as buddyDisplayLabel,
  connectionCredentialText,
  connectionTestLabel,
  connectionTestSubject,
  endpointKindText,
  transmissionStatusText,
} from '../../core/projection';
import type {
  BuddyView,
  ConnectionTestView,
  ConnectionView,
  ManagementExitView,
  PanelName,
} from '../../core/types';
import type { PageId } from './registry';
import BaseButton from '../base/BaseButton.vue';
import BaseField from '../base/BaseField.vue';
import BasePill from '../base/BasePill.vue';
import EmptyState from '../base/EmptyState.vue';

const props = defineProps<{
  activePage: PageId;
  activeBuddy: BuddyView | null;
  panelBusy: boolean;
  managementExitConfirmation: ManagementExitView | null;
  activePanel: PanelName | null;
  panelNotice: string | null;
  externalTransmissionAllowed: boolean;
  persistenceEnabled: boolean;
  connections: ConnectionView[];
  connectionEditorOpen: boolean;
  /** 连接编辑器的本地草稿；由 MainView 持有，撤权清场语义不变。 */
  connectionForm: ConnectionFormState;
  connectionError: string | null;
  /** 待确认删除的连接 ID；为 null 表示没有进行中的删除确认。 */
  connectionDeleteArm: string | null;
  /** 最近一次连接测试；只展示仍指向目录中同一版本的结论。 */
  connectionTest: ConnectionTestView | null;
  /** 某条连接是否有切换编辑对象时保留下来的未保存草稿。 */
  hasDraft: (connectionId: string) => boolean;
  canMutate: boolean;
  /** 连接命令同样携带伙伴上下文；没有受信伙伴时不能打开编辑或派发。 */
  hasActiveBuddyContext: boolean;
  /** 同一进程只有一个在途连接测试。 */
  connectionTestPending: boolean;
}>();

const emit = defineEmits<{
  navigate: [page: PageId];
  noteInteraction: [];
  openCreate: [];
  openEdit: [connection: ConnectionView];
  cancelEdit: [];
  save: [];
  requestDelete: [connection: ConnectionView];
  cancelDelete: [];
  confirmDelete: [connection: ConnectionView];
  test: [connection: ConnectionView];
}>();

const locked = computed(() => !props.canMutate || !props.hasActiveBuddyContext);

/** 编辑器当前是否停在「新建」上；此时工具栏的新建按钮不再重复打开。 */
const editingNew = computed(() => props.connectionEditorOpen && props.connectionForm.id === null);

/** 正在编辑的目录条目；连接已不在目录时为 null，保存时会被明确拒绝。 */
const editingConnection = computed<ConnectionView | null>(
  () => props.connections.find((connection) => connection.id === props.connectionForm.id) ?? null,
);

/** 表单当前对应的完整聊天请求地址预览；只作提示，实际解析在宿主。 */
const chatPathPreview = computed<string | null>(() => {
  const form = props.connectionForm;
  const root = form.endpoint.trim().replace(/\/+$/, '');
  if (root.length === 0) return null;
  return form.endpointKind === 'complete' ? form.endpoint.trim() : `${root}${CHAT_COMPLETIONS_PATH}`;
});

/** 地址字段下方的即时提示：预览解析后的聊天请求路径，非聊天协议如实说明。 */
const addressHint = computed(() => {
  if (props.connectionForm.protocol.trim() !== CHAT_PROTOCOL) {
    return '该协议暂不用于聊天；连接仍可保存并设置 API Key。';
  }
  const preview = chatPathPreview.value;
  if (preview !== null) return `聊天请求地址：${preview}`;
  return props.connectionForm.endpointKind === 'service_root'
    ? '填写服务根地址，保存后自动补全聊天请求路径。'
    : '填写完整的聊天请求路径，原样使用。';
});

/** 某条连接的测试结论：连接已变化或尚未测试时不展示。 */
function testFor(connection: ConnectionView): ConnectionTestView | null {
  const view = props.connectionTest;
  if (view === null || view.connectionId !== connection.id) return null;
  return view.connectionVersion === connection.version ? view : null;
}

/** 目录列表：每条连接连同它当前的测试结论。 */
const rows = computed(() =>
  props.connections.map((connection) => ({ connection, test: testFor(connection) })),
);

function isEditing(connection: ConnectionView): boolean {
  return props.connectionEditorOpen && props.connectionForm.id === connection.id;
}

function requestPage(page: PageId): void {
  emit('navigate', page);
}

function buddyName(buddy: BuddyView): string {
  return buddyDisplayLabel(buddy);
}

/** 清除 Key 小开关：与能力页内联表单一致（Key 输入非空时禁用）。 */
function toggleClearKey(): void {
  props.connectionForm.clearApiKey = !props.connectionForm.clearApiKey;
  emit('noteInteraction');
}
</script>

<template>
  <section
    class="page"
    data-page-view="presets"
    aria-labelledby="page-presets-title"
    :hidden="activePage !== 'presets'"
  >
    <header class="page-heading">
      <div>
        <h1 id="page-presets-title">API 预设</h1>
        <p>连接集中在这里；伙伴只引用连接，各自的模型与参数在「伙伴 · 能力」里设置。</p>
      </div>
      <div class="heading-actions">
        <BasePill tone="neutral">
          <svg class="icon icon-sm" aria-hidden="true"><use href="#mb-icon-lock" /></svg>
          {{ externalTransmissionAllowed ? '已允许发送' : '尚未允许发送' }}
        </BasePill>
        <BaseButton
          variant="quiet"
          :disabled="panelBusy || managementExitConfirmation !== null"
          @click="requestPage('chat')"
        >
          返回对话
        </BaseButton>
      </div>
    </header>
    <div class="page-content">
      <section v-if="activePanel === 'presets'" class="panel-shell" aria-label="API 预设">
        <div class="panel-body">
          <div class="panel-status">
            <span>应用级连接目录 · {{ connections.length }} 条</span>
            <span>当前伙伴：{{ activeBuddy ? buddyName(activeBuddy) : '待新建' }}</span>
            <span>{{ transmissionStatusText(externalTransmissionAllowed) }}</span>
            <span v-if="!persistenceEnabled">本地保存不可用</span>
          </div>
          <p v-if="panelNotice" class="panel-message" role="status">{{ panelNotice }}</p>
          <p
            v-if="connectionError && !connectionEditorOpen"
            class="chat-failure"
            role="alert"
            data-testid="connection-error"
          >
            {{ connectionError }}
          </p>

          <div class="panel-actions panel-actions-start connection-toolbar">
            <BaseButton
              variant="primary"
              :disabled="locked || editingNew"
              data-testid="connection-create"
              @click="$emit('openCreate')"
            >
              新建连接
            </BaseButton>
            <span class="panel-note">连接只保存名称、协议、服务地址与 API Key；模型和参数由每位伙伴各自设置。</span>
          </div>

          <form
            v-if="connectionEditorOpen"
            class="card panel-form"
            aria-label="连接"
            data-testid="connection-editor"
            @submit.prevent="$emit('save')"
          >
            <div class="card-h">
              <h3>{{ connectionForm.id === null ? '新建连接' : '编辑连接' }}</h3>
            </div>
            <div class="card-b form-grid">
              <BaseField label="连接名称">
                <input
                  v-model="connectionForm.name"
                  class="input"
                  type="text"
                  placeholder="例如：DeepSeek"
                  :disabled="locked"
                  @input="$emit('noteInteraction')"
                />
              </BaseField>
              <BaseField
                label="协议"
                hint="决定服务地址如何变成聊天请求路径；当前只有 openai-compatible 可用于聊天，其他协议仍可保存并设置 API Key。"
              >
                <input
                  v-model="connectionForm.protocol"
                  class="input"
                  type="text"
                  list="connection-protocol-options"
                  :disabled="locked"
                  @input="$emit('noteInteraction')"
                />
                <datalist id="connection-protocol-options">
                  <option value="openai-compatible"></option>
                </datalist>
              </BaseField>
              <BaseField label="地址种类">
                <select
                  v-model="connectionForm.endpointKind"
                  class="input"
                  data-testid="connection-endpoint-kind"
                  :disabled="locked"
                  @change="$emit('noteInteraction')"
                >
                  <option value="service_root">服务根地址（自动补全聊天路径）</option>
                  <option value="complete">完整请求路径（原样使用）</option>
                </select>
              </BaseField>
              <BaseField label="服务地址" :hint="addressHint">
                <input
                  v-model="connectionForm.endpoint"
                  class="input"
                  type="url"
                  placeholder="https://api.example.com"
                  :disabled="locked"
                  @input="$emit('noteInteraction')"
                />
              </BaseField>
              <BaseField label="API Key">
                <input
                  v-model="connectionForm.apiKeyInput"
                  class="input"
                  type="password"
                  autocomplete="off"
                  :disabled="locked"
                  @input="$emit('noteInteraction')"
                  :placeholder="
                    editingConnection?.hasApiKey
                      ? '已保存本次进程凭据；留空表示保留'
                      : '未配置；留空表示暂不设置'
                  "
                />
              </BaseField>
              <div v-if="editingConnection !== null" class="mini-row">
                <button
                  type="button"
                  class="mini-switch"
                  role="switch"
                  aria-label="清除 API Key"
                  :aria-checked="connectionForm.clearApiKey"
                  :disabled="locked || connectionForm.apiKeyInput.length > 0"
                  @click="toggleClearKey"
                ></button>
                <span>清除这条连接本次进程的 API Key（引用它的伙伴会同时失去发送许可）</span>
              </div>
              <div
                v-if="editingConnection !== null"
                class="preset-bindings"
                data-testid="connection-affected"
              >
                <span class="panel-note">保存后受影响的伙伴（按当前地址重新绑定；地址变化或清除 Key 时发送许可收回）</span>
                <template v-if="editingConnection.usedBy.length > 0">
                  <BasePill
                    v-for="use in editingConnection.usedBy"
                    :key="use.buddyId"
                    tone="neutral"
                  >
                    {{ use.buddyLabel }}
                  </BasePill>
                </template>
                <span v-else class="panel-note">还没有伙伴引用。</span>
              </div>
              <p v-if="connectionError" class="chat-failure" role="alert" data-testid="connection-error">
                {{ connectionError }}
              </p>
              <p class="panel-note">
                API Key 只用于本次桌面应用进程，不写入存档；地址或协议变化后旧 Key 不会沿用。
              </p>
              <p class="panel-note">
                配置 API Key 不等于允许外传；发送许可由每位伙伴在「能力」里单独给出。
              </p>
              <div class="panel-actions">
                <BaseButton variant="quiet" :disabled="locked" @click="$emit('cancelEdit')">
                  取消编辑
                </BaseButton>
                <BaseButton variant="primary" type="submit" :disabled="locked">保存连接</BaseButton>
              </div>
            </div>
          </form>

          <EmptyState
            v-if="!connectionEditorOpen && connections.length === 0"
            title="还没有连接"
            data-testid="connections-empty"
          >
            <p>先新建一条连接：名称、服务地址和 API Key 都归它所有，之后每位伙伴引用它并各自设置模型。</p>
          </EmptyState>

          <section
            v-for="row in rows"
            :key="row.connection.id"
            class="card connection-card"
            :data-testid="`connection-card-${row.connection.id}`"
            :aria-label="`连接 ${row.connection.name}`"
          >
            <div class="card-h">
              <div class="preset-text">
                <strong>{{ row.connection.name }}</strong>
                <p class="panel-note">
                  {{ row.connection.protocol }} · {{ endpointKindText(row.connection.endpointKind) }}
                </p>
              </div>
              <span class="sp"></span>
              <BasePill v-if="isEditing(row.connection)" tone="accent">正在编辑</BasePill>
              <BasePill v-else-if="hasDraft(row.connection.id)" tone="accent" data-testid="connection-draft-pill">
                有未保存修改
              </BasePill>
              <BasePill tone="neutral">
                {{ connectionCredentialText(row.connection.hasApiKey) }}
              </BasePill>
            </div>
            <div class="card-b form-grid">
              <dl class="preset-facts">
                <div class="buddy-detail-line">
                  <dt>服务地址</dt>
                  <dd>{{ row.connection.endpoint }}</dd>
                </div>
              </dl>
              <div class="preset-bindings">
                <span class="panel-note">使用这条连接的伙伴</span>
                <template v-if="row.connection.usedBy.length > 0">
                  <BasePill
                    v-for="use in row.connection.usedBy"
                    :key="use.buddyId"
                    tone="neutral"
                  >
                    {{ use.buddyLabel }}
                  </BasePill>
                </template>
                <span v-else class="panel-note">还没有伙伴引用。</span>
              </div>
              <div
                v-if="row.test !== null"
                class="connection-test"
                :data-status="row.test.status"
                role="status"
                data-testid="connection-test-result"
              >
                <BasePill tone="neutral">
                  连接测试 · {{ connectionTestLabel(row.test.status) }}
                </BasePill>
                <span class="connection-test-text">
                  {{ connectionTestSubject(row.test) }}：{{ row.test.message }}
                </span>
                <span v-if="row.test.httpStatus !== null" class="panel-note">
                  HTTP {{ row.test.httpStatus }} · {{ row.test.elapsedMs }} ms
                </span>
              </div>
              <div class="panel-actions panel-actions-start">
                <BaseButton
                  variant="quiet"
                  :disabled="locked || connectionTestPending"
                  @click="$emit('test', row.connection)"
                >
                  {{ connectionTestPending ? '测试中…' : '测试连接' }}
                </BaseButton>
                <BaseButton
                  variant="quiet"
                  :disabled="locked || isEditing(row.connection)"
                  @click="$emit('openEdit', row.connection)"
                >
                  编辑
                </BaseButton>
                <template v-if="connectionDeleteArm === row.connection.id">
                  <BaseButton variant="quiet" :disabled="locked" @click="$emit('cancelDelete')">
                    取消
                  </BaseButton>
                  <BaseButton
                    variant="danger"
                    :disabled="locked"
                    data-testid="connection-delete-confirm"
                    @click="$emit('confirmDelete', row.connection)"
                  >
                    确认删除
                  </BaseButton>
                </template>
                <BaseButton
                  v-else
                  variant="quiet"
                  :disabled="locked"
                  @click="$emit('requestDelete', row.connection)"
                >
                  删除
                </BaseButton>
              </div>
              <p class="panel-note">
                连接测试只发送一条固定的短消息，不带人设、记忆或聊天记录；结论与聊天回复分别显示，也不会允许外传。
              </p>
            </div>
          </section>

          <p class="panel-note">
            切换编辑对象时各自的未保存修改会保留；被伙伴引用的连接不能删除，需要更换时先为这些伙伴选择其他连接。
          </p>
          <div class="panel-actions">
            <BaseButton variant="quiet" @click="requestPage('ability')">前往伙伴 · 能力</BaseButton>
          </div>
        </div>
      </section>
      <p v-else class="panel-closed-hint">
        API 预设面板未打开；从侧栏重新进入「API 预设」即可恢复。
      </p>
    </div>
  </section>
</template>
