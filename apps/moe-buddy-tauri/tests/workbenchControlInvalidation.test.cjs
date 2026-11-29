const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseControlInvalidation } = require('../.test-build/workbenchControlInvalidation.js');

test('assistant/MCP invalidations accept only an exact positive safe revision', () => {
  assert.deepEqual(parseControlInvalidation({ revision: 1 }), { revision: 1 });
  assert.deepEqual(parseControlInvalidation({ revision: Number.MAX_SAFE_INTEGER }), { revision: Number.MAX_SAFE_INTEGER });
  for (const invalid of [
    null, undefined, 1, 'revision', [], {}, { revision: 0 }, { revision: -1 }, { revision: 1.5 },
    { revision: Number.MAX_SAFE_INTEGER + 1 }, { revision: '1' }, { revision: 1, extra: true },
    { revision: 1, state: null },
  ]) assert.equal(parseControlInvalidation(invalid), null);
});
