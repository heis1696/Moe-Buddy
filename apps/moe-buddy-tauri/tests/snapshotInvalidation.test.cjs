const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createSnapshotRefreshAdapter,
  parseSnapshotInvalidation,
} = require('../.test-build/snapshotInvalidation.js');

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('snapshot invalidations accept only the one-field positive safe revision', () => {
  assert.deepEqual(parseSnapshotInvalidation({ revision: 3 }), { revision: 3 });
  for (const value of [
    null,
    [],
    {},
    { revision: 0 },
    { revision: Number.MAX_SAFE_INTEGER + 1 },
    { revision: 1.5 },
    { revision: 2, snapshot: { chat: 'private' } },
  ]) {
    assert.equal(parseSnapshotInvalidation(value), null);
  }
});

test('snapshot refresh coalesces events to one in-flight read and one pending read', async () => {
  const first = deferred();
  const second = deferred();
  const reads = [];
  const handled = [];
  const adapter = createSnapshotRefreshAdapter(() => {
    const next = [first, second][reads.length];
    reads.push(next);
    return next.promise;
  }, (value) => handled.push(value));

  adapter.notify({ revision: 2 });
  adapter.notify({ revision: 2 });
  adapter.notify({ revision: 3 });
  assert.equal(reads.length, 1);

  first.resolve({ snapshot: { revision: 3 }, error: null });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads.length, 2);
  second.resolve({ snapshot: { revision: 3 }, error: null });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(handled.length, 2);
  assert.deepEqual(handled.map((value) => value.snapshot.revision), [3, 3]);
  adapter.close();
});

test('snapshot refresh suppresses a late response after unlisten', async () => {
  const pending = deferred();
  const handled = [];
  const adapter = createSnapshotRefreshAdapter(() => pending.promise, (value) => handled.push(value));
  adapter.notify({ revision: 4 });
  adapter.close();
  pending.resolve({ snapshot: { revision: 4 }, error: null });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(handled, []);
});

test('malformed invalidation reports unknown without reading a snapshot', () => {
  let reads = 0;
  const handled = [];
  const adapter = createSnapshotRefreshAdapter(async () => {
    reads += 1;
    return {};
  }, (value) => handled.push(value));
  adapter.notify({ revision: 1, chat: 'private' });
  assert.equal(reads, 0);
  assert.deepEqual(handled, [null]);
  adapter.close();
});
