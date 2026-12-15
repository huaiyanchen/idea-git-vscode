'use strict';
const test = require('node:test');
const assert = require('node:assert');

const { defaultTimeoutFor, READ_TIMEOUT_MS, WRITE_TIMEOUT_MS } = require('../src/git/cli');

test('git timeouts keep network transfers and history walks out of the short read budget', () => {
  assert.equal(defaultTimeoutFor(['status', '-uall']), READ_TIMEOUT_MS, 'a plain status read stays short');
  assert.equal(defaultTimeoutFor(['log', '--all']), 120000, 'walking the history gets a longer budget');
  assert.equal(defaultTimeoutFor(['blame', '--line-porcelain']), 120000, 'blame gets a longer budget');
  assert.equal(defaultTimeoutFor(['commit', '-m', 'x']), WRITE_TIMEOUT_MS, 'local writes use the write budget');
  assert.equal(defaultTimeoutFor(['fetch', '--all']), 1800000, 'network transfers must not be killed mid-transfer');
  assert.equal(defaultTimeoutFor(['push']), 1800000, 'a push must not be killed while transferring');
  assert.equal(defaultTimeoutFor(['clone', 'url']), 1800000, 'a clone must not be killed while transferring');
});

test('the git timeout is never shorter for a slow command than for a plain read', () => {
  assert.ok(defaultTimeoutFor(['log']) > READ_TIMEOUT_MS);
  assert.ok(defaultTimeoutFor(['fetch']) > defaultTimeoutFor(['commit']));
});
