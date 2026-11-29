const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseBubbleSnapshot,
  parseMenuSnapshot,
  parseBubbleOpenPayload,
  parseMenuOpenPayload,
  parseFloatEnvelope,
} = require('../.test-build/floaters.js');

// V2-2 浮窗受限视图解析：宿主在 Rust 侧完成过滤；前端只接受冻结形状，
// 缺字段、未知字段或越界值整份拒绝，不做双版本兼容。

function bubblePayload(overrides = {}) {
  return {
    revision: 7,
    presentationRevision: 7,
    presentationRevision: 7,
    mode: 'offline',
    revoked: false,
    notice: null,
    activeBuddyId: 'buddy-a',
    buddiesRevision: 2,
    activeSessionId: 'sess-1',
    sessionsRevision: 5,
    activePreset: 'offline-echo',
    externalTransmissionAllowed: false,
    closeConfirmation: false,
    chat: {
      draft: '未发送的草稿',
      status: 'ready',
      failure: null,
      recentMessages: [
        { role: 'assistant', text: '第三条' },
        { role: 'user', text: '第二条' },
        { role: 'assistant', text: '第一条回复' },
      ],
      totalMessages: 12,
    },
    ...overrides,
  };
}

function menuPayload(overrides = {}) {
  return {
    revision: 7,
    presentationRevision: 7,
    presentationRevision: 7,
    revoked: false,
    notice: null,
    buddyLabel: '团子',
    activeBuddyId: 'buddy-a',
    buddiesRevision: 2,
    activePreset: 'offline-echo',
    externalTransmissionAllowed: false,
    closeConfirmation: false,
    ...overrides,
  };
}

test('气泡受限视图接受冻结形状并保留派发预期', () => {
  const view = parseBubbleSnapshot(bubblePayload());
  assert.notEqual(view, null);
  assert.equal(view.presentationRevision, 7);
  assert.equal(view.activeSessionId, 'sess-1');
  assert.equal(view.sessionsRevision, 5);
  assert.equal(view.activeBuddyId, 'buddy-a');
  assert.equal(view.buddiesRevision, 2);
  assert.equal(view.chat.draft, '未发送的草稿');
  assert.equal(view.chat.totalMessages, 12);
  assert.equal(view.chat.recentMessages.length, 3);
  assert.deepEqual(view.chat.recentMessages[1], { role: 'user', text: '第二条' });
});

test('气泡受限视图拒绝未知字段、缺字段与非法值', () => {
  assert.equal(parseBubbleSnapshot({ ...bubblePayload(), extra: 1 }), null);
  const missing = bubblePayload();
  delete missing.sessionsRevision;
  assert.equal(parseBubbleSnapshot(missing), null);
  assert.equal(parseBubbleSnapshot(bubblePayload({ presentationRevision: Number.MAX_SAFE_INTEGER + 1 })), null);
  assert.equal(parseBubbleSnapshot(bubblePayload({ revision: -1 })), null);
  assert.equal(parseBubbleSnapshot(bubblePayload({ revoked: 'no' })), null);
  assert.equal(
    parseBubbleSnapshot(bubblePayload({ chat: { ...bubblePayload().chat, failure: 3 } })),
    null,
  );
  // 最近消息至多 3 条，且不能多于消息总数。
  assert.equal(
    parseBubbleSnapshot(
      bubblePayload({
        chat: {
          ...bubblePayload().chat,
          recentMessages: [
            { role: 'user', text: '1' },
            { role: 'assistant', text: '2' },
            { role: 'user', text: '3' },
            { role: 'assistant', text: '4' },
          ],
        },
      }),
    ),
    null,
  );
  assert.equal(
    parseBubbleSnapshot(
      bubblePayload({
        chat: { ...bubblePayload().chat, recentMessages: [], totalMessages: 2 },
      }),
    ),
    null,
  );
  // 消息条目只允许 role/text 两个字符串字段。
  assert.equal(
    parseBubbleSnapshot(
      bubblePayload({
        chat: {
          ...bubblePayload().chat,
          recentMessages: [{ role: 'user', text: 'x', id: 'm1' }],
        },
      }),
    ),
    null,
  );
});

test('菜单受限视图只带状态头与播放预期；未知字段拒绝', () => {
  const view = parseMenuSnapshot(menuPayload());
  assert.notEqual(view, null);
  assert.equal(view.presentationRevision, 7);
  assert.equal(view.buddyLabel, '团子');
  assert.equal(view.activePreset, 'offline-echo');
  assert.equal(view.activeBuddyId, 'buddy-a');
  assert.equal(parseMenuSnapshot({ ...menuPayload(), chat: {} }), null);
  assert.equal(parseMenuSnapshot({ ...menuPayload(), buddiesRevision: 'x' }), null);
  const missing = menuPayload();
  delete missing.activePreset;
  assert.equal(parseMenuSnapshot(missing), null);
});

test('浮窗打开事件负载只接受冻结枚举', () => {
  assert.deepEqual(parseBubbleOpenPayload({ mode: 'chat' }), { mode: 'chat' });
  assert.deepEqual(parseBubbleOpenPayload({ mode: 'choice' }), { mode: 'choice' });
  assert.equal(parseBubbleOpenPayload({ mode: 'other' }), null);
  assert.equal(parseBubbleOpenPayload(null), null);
  assert.deepEqual(parseMenuOpenPayload({ dir: 'left' }), { dir: 'left' });
  assert.deepEqual(parseMenuOpenPayload({ dir: 'right' }), { dir: 'right' });
  assert.equal(parseMenuOpenPayload({ dir: 'up' }), null);
});

test('浮窗快照信封只接受 { snapshot, error: null } 形状', () => {
  assert.deepEqual(
    parseFloatEnvelope({ snapshot: menuPayload(), error: null }, parseMenuSnapshot),
    parseMenuSnapshot(menuPayload()),
  );
  assert.equal(parseFloatEnvelope({ snapshot: null, error: null }, parseMenuSnapshot), null);
  assert.equal(
    parseFloatEnvelope({ snapshot: menuPayload(), error: { code: 'x' } }, parseMenuSnapshot),
    null,
  );
  assert.equal(parseFloatEnvelope({ snapshot: menuPayload() }, parseMenuSnapshot), null);
  assert.equal(parseFloatEnvelope('text', parseMenuSnapshot), null);
});
