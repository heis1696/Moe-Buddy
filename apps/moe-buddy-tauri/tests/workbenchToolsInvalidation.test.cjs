const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseToolsInvalidation, WORKBENCH_TOOLS_EVENT } = require('../.test-build/workbenchToolsInvalidation.js');

test('tools invalidation accepts only an exact positive safe revision', () => {
  assert.equal(WORKBENCH_TOOLS_EVENT, 'prototype://workbench-tools');
  assert.deepEqual(parseToolsInvalidation({ revision: 1 }), { revision: 1 });
  for (const value of [null, [], {}, { revision: 0 }, { revision: 1.5 },
    { revision: Number.MAX_SAFE_INTEGER + 1 }, { revision: 1, project: '{}' }]) {
    assert.equal(parseToolsInvalidation(value), null);
  }
});
