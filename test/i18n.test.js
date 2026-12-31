'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const srcDir = path.join(root, 'src');
const { DICT } = require('../src/i18n');

// CJK unified ideographs plus the extension blocks: anything here is a
// hardcoded Chinese literal, a comment may of course mention one.
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

function sourceFiles(dir) {
  return fs
    .readdirSync(dir, { recursive: true })
    .filter((entry) => entry.endsWith('.js'))
    .map((entry) => path.join(dir, entry))
    .sort();
}

function isCommentLine(line) {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*');
}

test('the en and zh dictionaries expose the same non-empty keys', () => {
  const en = Object.keys(DICT.en).sort();
  const zh = Object.keys(DICT.zh).sort();
  assert.deepEqual(zh, en, 'en and zh must declare exactly the same keys');
  for (const key of en) {
    assert.equal(typeof DICT.en[key], 'string', `en.${key} must be a string`);
    assert.equal(typeof DICT.zh[key], 'string', `zh.${key} must be a string`);
    assert.ok(DICT.en[key].trim().length > 0, `en.${key} must not be empty`);
    assert.ok(DICT.zh[key].trim().length > 0, `zh.${key} must not be empty`);
  }
});

test('no hardcoded CJK remains in the code lines of src/ outside i18n.js', () => {
  const offenders = [];
  for (const file of sourceFiles(srcDir)) {
    if (path.relative(srcDir, file) === 'i18n.js') continue;
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      if (!CJK.test(line) || isCommentLine(line)) return;
      offenders.push(`${path.relative(root, file)}:${index + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], `hardcoded Chinese strings belong to src/i18n.js:\n${offenders.join('\n')}`);
});
