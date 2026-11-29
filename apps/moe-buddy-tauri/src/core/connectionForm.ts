import { IPC_CONTRACT } from './contract';
import type { ConnectionView, EndpointKind } from './types';
import {
  createConnectionCommand,
  updateConnectionCommand,
  type ConnectionFields,
  type DispatchCommand,
} from './protocol';

/** 当前唯一适配聊天的协议；其余协议可保存连接与 Key，但不能绑定聊天用途。 */
export const CHAT_PROTOCOL = 'openai-compatible';
export const CHAT_COMPLETIONS_PATH = '/chat/completions';

/** 连接表单：新建或编辑一条应用级连接的待提交值；连接不拥有模型与参数。 */
export interface ConnectionFormState {
  /** null 表示新建；标识由存储签发，前端不构造。 */
  id: string | null;
  /** 进入编辑时看到的连接版本；新建时为 0。 */
  expectedVersion: number;
  /** 打开表单时看到的目录修订；保存时原样携带，过期即未执行。 */
  expectedConnectionsRevision: number;
  name: string;
  protocol: string;
  endpoint: string;
  endpointKind: EndpointKind;
  /** 密码框内的短时状态；只在本次窗口内存，保存成功或放弃后清空。 */
  apiKeyInput: string;
  /** 用户显式要求以空串清除该连接本次进程的凭据。 */
  clearApiKey: boolean;
}

export type ConnectionCommandBuild =
  | { ok: true; command: DispatchCommand }
  | { ok: false; message: string };

const BLANK_FORM: Omit<ConnectionFormState, 'expectedConnectionsRevision'> = {
  id: null,
  expectedVersion: 0,
  name: '',
  protocol: CHAT_PROTOCOL,
  endpoint: '',
  endpointKind: 'service_root',
  apiKeyInput: '',
  clearApiKey: false,
};

export function newConnectionForm(connectionsRevision: number): ConnectionFormState {
  return { ...BLANK_FORM, expectedConnectionsRevision: connectionsRevision };
}

/** 从目录里的现有连接进入编辑；版本与目录修订都取此刻看到的值。 */
export function connectionFormFromView(
  connection: ConnectionView,
  connectionsRevision: number,
): ConnectionFormState {
  return {
    id: connection.id,
    expectedVersion: connection.version,
    expectedConnectionsRevision: connectionsRevision,
    name: connection.name,
    protocol: connection.protocol,
    endpoint: connection.endpoint,
    endpointKind: connection.endpointKind,
    apiKeyInput: '',
    clearApiKey: false,
  };
}

function hasControlCharacter(text: string): boolean {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/** 地址、协议或地址种类任一变化都会让旧 Key 不再适用。 */
export function connectionDestinationChanged(
  baseline: ConnectionView | null,
  form: ConnectionFormState,
): boolean {
  if (baseline === null) return false;
  return (
    baseline.protocol !== form.protocol ||
    baseline.endpoint !== form.endpoint ||
    baseline.endpointKind !== form.endpointKind
  );
}

/**
 * 表单是否有未保存内容。新建时任何已填字段（含密码框）都算；编辑时与进入
 * 编辑那一刻的目录条目比较，Key 输入与清除开关同样计入。
 */
export function connectionFormDirty(
  baseline: ConnectionView | null,
  form: ConnectionFormState,
): boolean {
  if (form.apiKeyInput.length > 0 || form.clearApiKey) return true;
  if (baseline === null) {
    return (
      form.name.length > 0 ||
      form.endpoint.length > 0 ||
      form.protocol !== BLANK_FORM.protocol ||
      form.endpointKind !== BLANK_FORM.endpointKind
    );
  }
  return (
    form.name !== baseline.name ||
    form.protocol !== baseline.protocol ||
    form.endpoint !== baseline.endpoint ||
    form.endpointKind !== baseline.endpointKind
  );
}

/**
 * 把地址里的 authority 拆成主机与端口，规则与运行层一致：IPv6 字面量带方括号；
 * 端口只允许十进制、无前导零且不超过 16 位；形状不符返回 null。
 */
function splitAuthority(authority: string): { host: string; port: string } | null {
  if (authority.startsWith('[')) {
    const closing = authority.indexOf(']');
    if (closing < 0) return null;
    const remainder = authority.slice(closing + 1);
    if (remainder.length === 0) return { host: authority.slice(0, closing + 1), port: '' };
    if (!remainder.startsWith(':')) return null;
    const port = remainder.slice(1);
    return validPort(port) ? { host: authority.slice(0, closing + 1), port } : null;
  }
  const separator = authority.lastIndexOf(':');
  if (separator < 0) return { host: authority, port: '' };
  const port = authority.slice(separator + 1);
  return validPort(port) ? { host: authority.slice(0, separator), port } : null;
}

function validPort(port: string): boolean {
  return /^\d{1,5}$/.test(port) && !(port.length > 1 && port.startsWith('0')) && Number(port) <= 65535;
}

/** 规范写法的 IPv4 字面量：四段十进制、无前导零、每段不超过 255。 */
function isIpv4Literal(host: string): boolean {
  const parts = host.split('.');
  return (
    parts.length === 4 &&
    parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)
  );
}

/**
 * 服务地址的本地校验，与运行层的地址规则保持一致：ASCII、不含空白与
 * `? # \`、HTTPS 或字面回环 HTTP、凭据不进地址、端口不为 0，路径字符受限。
 * 这里只为及时提示；宿主仍是最终裁决。
 */
export function endpointProblem(endpoint: string, kind: EndpointKind): string | null {
  if (endpoint.length === 0) return '请填写服务地址。';
  const limits = IPC_CONTRACT.connectionLimits;
  let ascii = true;
  for (let index = 0; index < endpoint.length; index += 1) {
    if (endpoint.charCodeAt(index) > 0x7f) ascii = false;
  }
  if (!ascii) return '服务地址只能使用 ASCII 字符。';
  if (/[\s?#\\]/.test(endpoint) || hasControlCharacter(endpoint)) {
    return '服务地址不能包含空白、问号、井号或反斜杠。';
  }
  if (endpoint.length > limits.endpointMaxBytes) {
    return `服务地址最多 ${limits.endpointMaxBytes} 个字符。`;
  }
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/]*)(\/.*)?$/i.exec(endpoint);
  if (match === null) return '服务地址需形如 https://api.example.com。';
  const scheme = match[1].toLowerCase();
  const authority = match[2];
  const path = match[3] ?? '';
  if (authority.length === 0 || /[@%]/.test(authority)) {
    return '服务地址不能为空，也不能在地址里放用户名、密码或百分号编码。';
  }
  if (scheme !== 'https' && scheme !== 'http') return '服务地址只支持 HTTPS；本机回环地址可用 HTTP。';
  const hostPort = splitAuthority(authority);
  if (hostPort === null) return '服务地址里的主机名或端口无效。';
  const { host, port } = hostPort;
  if (port === '0') return '服务地址的端口不能为 0。';
  const loopback = host === '127.0.0.1' || host === '[::1]';
  if (scheme === 'http' && !loopback) return '只有本机回环地址（127.0.0.1 或 [::1]）可以使用 HTTP。';
  if (host.startsWith('[')) {
    if (!/^\[[0-9a-f:.]+\]$/i.test(host)) return '服务地址里的 IPv6 地址无效。';
  } else if (!isIpv4Literal(host)) {
    // 与运行层一致：规范写法的 IPv4 字面量直接放行，其余主机名按域名标签校验。
    const labels = host.split('.');
    const valid = labels.every(
      (label) =>
        label.length > 0 &&
        label.length <= 63 &&
        !label.startsWith('-') &&
        !label.endsWith('-') &&
        /^[a-z0-9-]+$/i.test(label),
    );
    const numeric = labels.every((label) => /^\d+$/.test(label));
    if (!valid || numeric) return '服务地址里的主机名无效。';
  }
  for (let index = 0; index < path.length; index += 1) {
    const code = path.charCodeAt(index);
    const plain =
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      "/-._~!$&'()*+,;=:@".includes(path[index]);
    const escaped =
      path[index] === '%' && /^[0-9a-f]{2}$/i.test(path.slice(index + 1, index + 3));
    if (plain) continue;
    if (escaped) {
      index += 2;
      continue;
    }
    return '服务地址的路径包含不允许的字符。';
  }
  if (kind === 'service_root') {
    if (path.replace(/\/+$/, '').endsWith(CHAT_COMPLETIONS_PATH)) {
      return '服务根地址不能再以 /chat/completions 结尾；已有的完整聊天路径请把地址种类改为「完整请求路径」。';
    }
    if (endpoint.length + CHAT_COMPLETIONS_PATH.length > limits.endpointMaxBytes) {
      return '服务根地址追加聊天路径后会超出长度上限。';
    }
  }
  return null;
}

/** 表单的本地问题；为 null 时才允许提交，宿主仍会做同一套校验。 */
export function connectionFormProblem(form: ConnectionFormState): string | null {
  const limits = IPC_CONTRACT.connectionLimits;
  const name = form.name.trim();
  if (name.length === 0) return '请填写连接名称。';
  if (name.length > limits.nameMaxChars || hasControlCharacter(name)) {
    return `连接名称最多 ${limits.nameMaxChars} 个字符，且不能包含控制字符。`;
  }
  const protocol = form.protocol.trim();
  if (protocol.length === 0) return '请填写协议。';
  if (
    protocol !== form.protocol ||
    protocol.length > limits.protocolMaxChars ||
    hasControlCharacter(protocol)
  ) {
    return `协议最多 ${limits.protocolMaxChars} 个字符，首尾不能有空格，也不能包含控制字符。`;
  }
  const endpoint = form.endpoint.trim();
  if (endpoint !== form.endpoint) return '服务地址首尾不能有空格。';
  return endpointProblem(endpoint, form.endpointKind);
}

/**
 * 构造新建或编辑命令。编辑沿用冻结的 `apiKey` 语义：非空字符串替换、空串清除；
 * null 只在地址、协议与地址种类都没变时保留本次进程凭据——任一变化都必须
 * 重新输入或显式清除，不把旧 Key 发往新地址。密码框内容不会回填到任何视图。
 */
export function buildConnectionCommand(
  form: ConnectionFormState,
  baseline: ConnectionView | null,
): ConnectionCommandBuild {
  const problem = connectionFormProblem(form);
  if (problem !== null) return { ok: false, message: problem };
  const fields: ConnectionFields = {
    name: form.name.trim(),
    protocol: form.protocol.trim(),
    endpoint: form.endpoint.trim(),
    endpointKind: form.endpointKind,
  };
  if (form.id === null) {
    return {
      ok: true,
      command: createConnectionCommand(
        fields,
        form.expectedConnectionsRevision,
        form.apiKeyInput.length > 0 ? form.apiKeyInput : null,
      ),
    };
  }
  if (baseline === null) return { ok: false, message: '这条连接已不在连接目录中，请重新打开。' };
  const clear = form.clearApiKey && form.apiKeyInput.length === 0;
  if (connectionDestinationChanged(baseline, form) && form.apiKeyInput.length === 0 && !clear) {
    return {
      ok: false,
      message: '地址或协议已更改，旧 API Key 不会自动沿用。请重新输入 API Key，或选择「清除 API Key」。',
    };
  }
  const apiKey = form.apiKeyInput.length > 0 ? form.apiKeyInput : clear ? '' : null;
  return {
    ok: true,
    command: updateConnectionCommand(
      {
        id: form.id,
        expectedVersion: form.expectedVersion,
        expectedConnectionsRevision: form.expectedConnectionsRevision,
      },
      fields,
      apiKey,
    ),
  };
}
