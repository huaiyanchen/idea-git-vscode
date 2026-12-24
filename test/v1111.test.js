'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const originalLoad = Module._load;
const vscodeMock = {
  env: { language: 'en' },
  workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
  window: {},
  commands: { executeCommand: async () => undefined },
};
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeMock;
  return originalLoad.call(this, request, parent, isMain);
};
const { COMMIT_CLIENT_JS } = require('../src/views/commitPanel');
Module._load = originalLoad;

const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');

function parseVersions(text, pattern) {
  return [...text.matchAll(pattern)].map((m) => m.slice(1).map(Number));
}

function isNewer(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

function makeElement(id) {
  const listeners = new Map();
  const element = {
    id,
    style: {},
    dataset: {},
    value: '',
    textContent: '',
    title: '',
    checked: false,
    children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    removeEventListener() {},
    fire(type, event = {}) {
      for (const handler of listeners.get(type) || []) handler({ stopPropagation() {}, preventDefault() {}, currentTarget: element, ...event });
    },
    click() { this.fire('click'); },
    appendChild(child) { this.children.push(child); return child; },
    removeChild() {},
    focus() {},
    scrollIntoView() {},
    setAttribute(name, value) { this[name] = value; },
    querySelector() { return makeElement('child'); },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { top: 0, left: 0, width: 10, height: 10, bottom: 10, right: 10 }; },
  };
  Object.defineProperty(element, 'innerHTML', {
    get() { return ''; },
    set(value) { if (value === '') this.children = []; },
  });
  return element;
}

function px(value) { return parseFloat(value); }

function rect(top, left, width, height) {
  return { top, left, width, height, right: left + width, bottom: top + height };
}

function setup(options = {}) {
  const viewport = options.viewport || { width: 900, height: 700 };
  const popoverSize = options.popover || { width: 300, height: 240 };
  const history = options.history || rect(660, 860, 20, 20);
  const elements = new Map();
  const doc = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id));
      return elements.get(id);
    },
    createElement() { return makeElement('created'); },
    addEventListener() {},
    querySelectorAll() { return []; },
  };
  const posted = [];
  const api = { postMessage: (msg) => posted.push(msg) };
  const win = { innerWidth: viewport.width, innerHeight: viewport.height, addEventListener() {} };
  const factory = new Function('document', 'acquireVsCodeApi', 'window', `return (${COMMIT_CLIENT_JS})();`);
  const instance = factory(doc, () => api, win);
  elements.get('historyBtn').getBoundingClientRect = () => history;
  const popover = elements.get('popover');
  popover.getBoundingClientRect = () => {
    const width = px(popover.style.width) || popoverSize.width;
    const height = px(popover.style.height) || popoverSize.height;
    return rect(0, 0, width, height);
  };
  return { elements, doc, posted, instance, popover };
}

test('the commit history popover opens directly below the history button', () => {
  const { elements, posted, instance, popover } = setup();
  elements.get('historyBtn').click();
  const request = posted.find((msg) => msg.type === 'requestHistory');
  assert.ok(request, 'clicking the history button asks for the history');
  assert.deepEqual(
    { top: request.anchor.top, left: request.anchor.left, bottom: request.anchor.bottom },
    { top: 660, left: 860, bottom: 680 },
    'the request carries the measured button rectangle'
  );
  instance.onHostMessage({ type: 'history', messages: ['fix: one', 'fix: two'], anchor: request.anchor });
  assert.equal(popover.style.display, 'block');
  // The button sits in the bottom right corner: below there is only 20px, so
  // the popover flips up and is clamped inside the right viewport edge.
  assert.equal(px(popover.style.top), 660 - 4 - 240, 'the popover flips above the button when there is no room below');
  assert.equal(px(popover.style.left), 900 - 300 - 4, 'the popover is clamped inside the right viewport edge');
  assert.equal(popover.children.map((child) => child.title).join('|'), 'fix: one|fix: two', 'long labels expose the full text on hover');
});

test('the history popover expands below when there is room and still clamps horizontally', () => {
  const { elements, posted, instance, popover } = setup({
    viewport: { width: 1200, height: 900 },
    history: { top: 300, left: 10, width: 20, height: 20, right: 30, bottom: 320 },
  });
  elements.get('historyBtn').click();
  const anchor = posted.find((msg) => msg.type === 'requestHistory').anchor;
  instance.onHostMessage({ type: 'history', messages: ['feat: anchored popover'], anchor });
  assert.equal(px(popover.style.top), 320 + 4, 'the popover starts right under the button');
  assert.equal(px(popover.style.left), 10, 'a button on the left keeps the popover on the left');

  // A stale echoed rectangle never wins over the live button position.
  instance.onHostMessage({ type: 'history', messages: ['x'], anchor: rect(0, 0, 1, 1) });
  assert.equal(px(popover.style.top), 324, 'the live button rect is preferred over the host echo');
});

test('the amend target popover anchors to its own button', () => {
  const { elements, posted, instance, popover } = setup({ viewport: { width: 1000, height: 800 }, popover: { width: 260, height: 200 } });
  const amendBtn = elements.get('amendTargetBtn');
  amendBtn.getBoundingClientRect = () => rect(700, 400, 90, 20);
  instance.state.amend = true;
  amendBtn.click();
  const request = posted.find((msg) => msg.type === 'requestAmendTargets');
  assert.ok(request, 'checking Amend and clicking the target button asks for the commits');
  assert.equal(request.anchor.left, 400);
  instance.onHostMessage({ type: 'amendTargets', commits: [{ sha: 'a'.repeat(40), short: 'aaaaaaa', subject: 'base' }], anchor: request.anchor });
  assert.equal(px(popover.style.top), 700 - 4 - 200, 'the target list flips above the bottom button');
  assert.equal(px(popover.style.left), 400, 'the target list aligns with the button');
  assert.ok(popover.children.some((child) => child.textContent.includes('aaaaaaa base')), 'the commits are listed');
});

test('the popover styles cap the width and ellipsize long entries', () => {
  const source = fs.readFileSync(path.join(root, 'src/views/commitPanel.js'), 'utf8');
  assert.ok(source.includes('calc(100vw - 12px)'), 'the popover never grows past the viewport');
  assert.ok(/\.pop-item\s*\{[^}]*text-overflow:\s*ellipsis/.test(source), 'long entries are ellipsized');
  assert.ok(source.includes("e.key !== 'Escape'"), 'Escape closes the popover');
  assert.ok(source.includes("doc.addEventListener('click', () => closePopover())"), 'clicking outside closes the popover');
  assert.ok(!/showPopover\(items\.length \? items : \[\{ label: t\('noHistory'[^)]*\), 30, 220\)/.test(source), 'the hard-coded history coordinates are gone');
  assert.ok(!/showPopover\(items, 40, 220\)/.test(source), 'the hard-coded amend coordinates are gone');
});

test('release docs stay in step with package.json', () => {
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));

  assert.equal(pkg.version, '1.1.11');
  assert.equal(lock.version, pkg.version, 'package-lock.json follows the package version');
  assert.equal(lock.packages[''].version, pkg.version);

  const readmeVersions = parseVersions(readme, /^# IDEA Git Workbench for VS Code \(v(\d+)\.(\d+)\.(\d+)\)$/gm);
  assert.equal(readmeVersions.length, 1, 'README carries exactly one version section');
  assert.equal(readmeVersions[0].join('.'), pkg.version, 'README version equals package.json');
  const readmeSections = [...readme.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.equal(readmeSections.filter((title) => /^v\d+\.\d+\.\d+/.test(title)).length, 1, 'README keeps a single version summary');
  assert.ok(readme.includes('(./CHANGELOG.md)'), 'README links to every version in the changelog');

  const changelogVersions = parseVersions(changelog, /^## (\d+)\.(\d+)\.(\d+)$/gm);
  assert.ok(changelogVersions.length >= 3, 'CHANGELOG keeps its history');
  assert.equal(changelogVersions[0].join('.'), pkg.version, 'the newest CHANGELOG entry is the package version');
  for (let i = 1; i < changelogVersions.length; i += 1) {
    assert.ok(isNewer(changelogVersions[i - 1], changelogVersions[i]), `CHANGELOG order breaks at ${changelogVersions[i].join('.')}`);
  }

  const en = Object.keys(require('../package.nls.json')).sort();
  const zh = Object.keys(require('../package.nls.zh-cn.json')).sort();
  assert.deepEqual(zh, en, 'both nls files declare the same keys');
});
