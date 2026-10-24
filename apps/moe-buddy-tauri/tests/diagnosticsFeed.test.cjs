const test = require('node:test');
const assert = require('node:assert/strict');

const {
  FEED_BOTTOM_TOLERANCE_PX,
  diagnosticStatusTone,
  feedActionOnJump,
  feedActionOnNewEvents,
  feedFollowAfterUserScroll,
  initialDiagnosticsFeedFollow,
  isFeedAtBottom,
} = require('../.test-build/diagnosticsFeed.js');

const geometry = (scrollTop, scrollHeight, clientHeight) => ({ scrollTop, scrollHeight, clientHeight });

test('初始状态即吸附：进入日志台自动跟随最新事件', () => {
  assert.equal(initialDiagnosticsFeedFollow(), 'follow');
  // 吸附状态下快照刷新带来新事件：平滑滚底。
  assert.deepEqual(feedActionOnNewEvents('follow', false), { scroll: true, behavior: 'smooth' });
});

test('贴底判定带容差：容差内视为底部，内容不足一屏恒为底部', () => {
  assert.equal(isFeedAtBottom(geometry(760, 1000, 240)), true, '恰好在最底');
  assert.equal(
    isFeedAtBottom(geometry(760 - FEED_BOTTOM_TOLERANCE_PX, 1000, 240)),
    true,
    '容差内仍视为底部',
  );
  assert.equal(
    isFeedAtBottom(geometry(760 - FEED_BOTTOM_TOLERANCE_PX - 1, 1000, 240)),
    false,
    '超出容差即离底',
  );
  assert.equal(isFeedAtBottom(geometry(0, 100, 240)), true, '无滚动空间时视为底部');
  assert.equal(isFeedAtBottom(geometry(0, 0, 240)), true, '空容器同样视为底部');
});

test('用户上翻离底即暂停吸附：不自动滚动，交由“回到最新”入口', () => {
  const paused = feedFollowAfterUserScroll(geometry(200, 1000, 240));
  assert.equal(paused, 'paused');
  assert.deepEqual(feedActionOnNewEvents(paused, false), { scroll: false, behavior: 'auto' });
});

test('滚回底部即恢复吸附：暂停后回到贴底重新跟随', () => {
  assert.equal(feedFollowAfterUserScroll(geometry(760, 1000, 240)), 'follow');
  // 点击“回到最新”总是滚底，吸附态由组件立即复位，滚动行为按偏好选择。
  assert.deepEqual(feedActionOnJump(false), { scroll: true, behavior: 'smooth' });
  assert.deepEqual(feedActionOnJump(true), { scroll: true, behavior: 'auto' });
});

test('prefers-reduced-motion 下一律瞬时滚动，不做平滑动画', () => {
  assert.deepEqual(feedActionOnNewEvents('follow', true), { scroll: true, behavior: 'auto' });
});

test('状态着色只按语义归类，文字始终保留；未知状态归 neutral', () => {
  assert.equal(diagnosticStatusTone('completed'), 'ok');
  assert.equal(diagnosticStatusTone('Written'), 'ok');
  assert.equal(diagnosticStatusTone('failed'), 'danger');
  assert.equal(diagnosticStatusTone('unknown'), 'warn');
  assert.equal(diagnosticStatusTone('not_executed'), 'warn');
  assert.equal(diagnosticStatusTone('host 说了别的'), 'neutral');
  assert.equal(diagnosticStatusTone(''), 'neutral');
});
