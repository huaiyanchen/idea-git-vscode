'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const Module = require('module');
const originalLoad = Module._load;
const decorationTypes = [];
const vscodeMock = {
  env: { language: 'en' },
  workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
  window: {
    createTextEditorDecorationType: (options) => {
      const type = { options, disposed: false, dispose() { this.disposed = true; } };
      decorationTypes.push(type);
      return type;
    },
    showErrorMessage: () => undefined,
    showInformationMessage: () => undefined,
    showWarningMessage: () => undefined,
  },
  commands: { executeCommand: async () => undefined },
  ThemeColor: class { constructor(id) { this.id = id; } },
  MarkdownString: class { appendMarkdown() {} },
  Range: class {
    constructor(a, b, c, d) { this.start = a; this.end = b; }
  },
  Position: class { constructor(line, character) { this.line = line; this.character = character; } },
  Selection: class { constructor(a, b) { this.anchor = a; this.active = b; } },
  Uri: { file: (fsPath) => ({ fsPath, scheme: 'file', path: fsPath }) },
};
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeMock;
  return originalLoad.call(this, request, parent, isMain);
};
const actions = require('../src/git/actions');
const { Repo } = require('../src/git/repo');
const { IdeaBlameController } = require('../src/ui/blame');
const { getPanelWidths, LOG_CLIENT_JS } = require('../src/ui/logPanel');
const { COMMIT_CLIENT_JS, buildCommitModel, sanitizeFileName } = require('../src/views/commitPanel');
const { renderCompareHtml } = require('../src/ui/compareView');
const { buildDirectoryTree } = require('../src/ui/logModel');
Module._load = originalLoad;

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function setupRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-round6-'));
  git(root, 'init');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'first');
  fs.writeFileSync(path.join(root, 'a.txt'), 'two\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'second');
  return root;
}

function makeElement(id) {
  const listeners = new Map();
  const element = {
    id,
    style: {},
    dataset: {},
    value: '',
    textContent: '',
    checked: false,
    children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    removeEventListener() {},
    click() {
      for (const handler of listeners.get('click') || []) handler({ stopPropagation() {}, preventDefault() {} });
    },
    appendChild(child) { this.children.push(child); return child; },
    removeChild() {},
    focus() {},
    scrollIntoView() {},
    setAttribute() {},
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

function makeDom() {
  const elements = new Map();
  const docListeners = new Map();
  return {
    elements,
    docListeners,
    doc: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, makeElement(id));
        return elements.get(id);
      },
      createElement() { return makeElement('created'); },
      addEventListener(type, handler) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(handler);
      },
      querySelectorAll() { return []; },
    },
  };
}

/** Click an element and bubble the event to the document listeners. */
function clickWithBubble(elements, docListeners, id) {
  const element = elements.get(id);
  let stopped = false;
  const event = {
    stopPropagation() { stopped = true; },
    preventDefault() {},
    currentTarget: element,
    clientX: 10,
    clientY: 10,
  };
  if (typeof element.onclick === 'function') element.onclick(event);
  if (!stopped) for (const handler of docListeners.get('click') || []) handler(event);
  return stopped;
}

test('undoLastCommit resets HEAD to the parent of the given commit (T-A)', async () => {
  const root = setupRepo();
  try {
    const repo = new Repo(root);
    await repo.refresh();
    const head = repo.state.headOid;
    const parent = git(root, 'rev-parse', `${head}^`);
    const body = await actions.undoLastCommit(repo, head);
    assert.equal(body.trim(), 'second');
    assert.equal(git(root, 'rev-parse', 'HEAD'), parent, 'HEAD must land exactly on the parent commit');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the log context menu only offers Undo Commit for the HEAD commit (T-A)', () => {
  const { elements, doc } = makeDom();
  const factory = new Function('document', 'acquireVsCodeApi', 'window', `return (${LOG_CLIENT_JS})();`);
  const instance = factory(doc, () => ({ postMessage() {} }), { innerWidth: 1200, innerHeight: 800, addEventListener() {} });
  instance.showCommitMenu({ sha: 'a'.repeat(40), repoRoot: '/r', isHead: false }, 0, 0);
  const popover = elements.get('logPopover');
  const labelsWithoutHead = popover.children.map((child) => child.textContent);
  assert.ok(!labelsWithoutHead.some((label) => label.includes('Undo Commit')), 'Undo Commit must be hidden for non HEAD commits');
  instance.showCommitMenu({ sha: 'a'.repeat(40), repoRoot: '/r', isHead: true }, 0, 0);
  const labelsWithHead = popover.children.map((child) => child.textContent);
  assert.ok(labelsWithHead.some((label) => label.includes('Undo Commit')), 'Undo Commit must be shown for the HEAD commit');
});

test('the author menu anchors to its button and stays inside the viewport', () => {
  const { elements, doc } = makeDom();
  const factory = new Function('document', 'acquireVsCodeApi', 'window', `return (${LOG_CLIENT_JS})();`);
  const windowMock = { innerWidth: 480, innerHeight: 180, addEventListener() {} };
  const client = factory(doc, () => ({ postMessage() {} }), windowMock);
  const popover = elements.get('logPopover');
  popover.getBoundingClientRect = () => ({ width: 220, height: 120 });
  const button = elements.get('pillUser');
  button.getBoundingClientRect = () => ({ left: 350, right: 420, top: 100, bottom: 115 });
  client.onHostMessage({ type: 'authors', authors: [{ name: 'Alice', count: 3 }] });
  assert.equal(popover.style.left, '256px', 'the menu is clamped at the right edge');
  assert.equal(popover.style.top, '4px', 'the menu flips above the author button near the bottom');
  button.getBoundingClientRect = () => ({ left: 60, right: 120, top: 10, bottom: 20 });
  popover.getBoundingClientRect = () => ({ width: 100, height: 50 });
  client.onHostMessage({ type: 'authors', authors: [{ name: 'Alice', count: 3 }] });
  assert.equal(popover.style.left, '60px');
  assert.equal(popover.style.top, '24px', 'the menu opens just below the button');
});

test('an oversized popup never leaves the viewport', () => {
  const { elements, doc } = makeDom();
  const factory = new Function('document', 'acquireVsCodeApi', 'window', `return (${LOG_CLIENT_JS})();`);
  const client = factory(doc, () => ({ postMessage() {} }), { innerWidth: 480, innerHeight: 120, addEventListener() {} });
  const popover = elements.get('logPopover');
  popover.getBoundingClientRect = () => ({ width: 220, height: 400 });
  const button = elements.get('pillUser');
  button.getBoundingClientRect = () => ({ left: 20, right: 90, top: 10, bottom: 20 });
  client.onHostMessage({ type: 'authors', authors: [{ name: 'Alice', count: 3 }] });
  assert.ok(Number.parseFloat(popover.style.top) >= 4, 'the popup top stays inside the viewport');
  assert.ok(popover.style.maxHeight !== '', 'an oversized popup is shrunk');
});

test('the date and view options popups stay open when they are clicked', () => {
  const { elements, doc, docListeners } = makeDom();
  const factory = new Function('document', 'acquireVsCodeApi', 'window', `return (${LOG_CLIENT_JS})();`);
  factory(doc, () => ({ postMessage() {} }), { innerWidth: 800, innerHeight: 600, addEventListener() {} });
  for (const id of ['pillDate', 'btnEye']) {
    const element = elements.get(id);
    element.getBoundingClientRect = () => ({ left: 10, right: 60, top: 10, bottom: 20 });
    const stopped = clickWithBubble(elements, docListeners, id);
    assert.equal(stopped, true, `${id} stops the click from closing the popup`);
    assert.equal(elements.get('logPopover').style.display, 'block', `${id} keeps its popup open`);
  }
});

test('blame heat maps are isolated per editor (T-B)', () => {
  const controller = new IdeaBlameController({});
  const editorA = { document: { uri: vscodeMock.Uri.file('/a.txt'), lineCount: 3 }, setDecorations() {} };
  const editorB = { document: { uri: vscodeMock.Uri.file('/b.txt'), lineCount: 3 }, setDecorations() {} };
  const entries = [
    { sha: 'a'.repeat(40), line: 1, author: 'A', authorTime: 1000 },
    { sha: 'b'.repeat(40), line: 2, author: 'B', authorTime: 2000 },
  ];
  decorationTypes.length = 0;
  controller.applyHeatmap(editorA, entries);
  const created = decorationTypes.slice();
  assert.ok(created.length > 0, 'the heat map creates decoration types');
  controller.clearHeat(editorB);
  assert.ok(created.every((deco) => !deco.disposed), 'clearing another editor keeps the decorations');
  controller.clearHeat();
  assert.ok(created.every((deco) => deco.disposed), 'a global clear disposes every decoration');
  // The editor set must stay usable for the next annotation.
  decorationTypes.length = 0;
  controller.applyHeatmap(editorA, entries);
  assert.ok(decorationTypes.length > 0, 'applyHeatmap must work after a global clear');
});

test('a single click previews the diff when Preview Diff is enabled (T-C)', () => {
  const { elements, doc } = makeDom();
  const posted = [];
  const api = { postMessage: (msg) => posted.push(msg) };
  const factory = new Function('document', 'acquireVsCodeApi', 'window', `return (${COMMIT_CLIENT_JS})();`);
  const client = factory(doc, () => api, undefined);
  const repo = {
    root: '/repo',
    name: 'repo',
    state: { entries: [{ path: 'a.txt', status: 'M', untracked: false, ignored: false }], branch: 'main', operation: 'none', refs: { local: [], remote: [], tags: [] } },
  };
  const model = buildCommitModel([repo], { activeId: 'default', lists: [{ id: 'default', name: 'Changes', comment: '' }], assignments: {} }, {});
  client.onHostMessage({ type: 'model', model });
  client.state.previewDiff = true;
  const rows = elements.get('tree').children;
  const fileRow = findFileRow(rows);
  assert.ok(fileRow, 'the file row is rendered');
  posted.length = 0;
  fileRow.click();
  assert.ok(posted.some((msg) => msg.type === 'diff'), 'clicking a file previews the diff');
  posted.length = 0;
  client.state.previewDiff = false;
  fileRow.click();
  assert.equal(posted.some((msg) => msg.type === 'diff'), false, 'without Preview Diff no diff is requested');
});

function findFileRow(nodes) {
  for (const node of nodes || []) {
    if (node.dataset && node.dataset.id) return node;
    const found = findFileRow(node.children);
    if (found) return found;
  }
  return null;
}

test('focusFilesForCommit re-reads the git state before resolving the ids (F3)', async () => {
  const { CommitPanelProvider } = require('../src/views/commitPanel');
  const repo = {
    root: '/repo',
    name: 'repo',
    state: { entries: [], branch: 'main', operation: 'none', refs: { local: [], remote: [], tags: [] } },
  };
  let refreshAllCalls = 0;
  const ctx = {
    repos: [repo],
    getChangelists: () => ({ activeId: 'default', lists: [{ id: 'default', name: 'Changes', comment: '' }], assignments: {} }),
    refreshAll: async () => {
      refreshAllCalls += 1;
      repo.state.entries = [{ path: 'a.txt', status: 'M', untracked: false, ignored: false }];
    },
  };
  const provider = new CommitPanelProvider(ctx);
  const posted = [];
  provider._view = { show() {}, webview: { postMessage: (msg) => posted.push(msg) } };
  await provider.focusFilesForCommit([{ repoRoot: '/repo', relPath: 'a.txt' }]);
  assert.equal(refreshAllCalls, 1, 'the git state is re-read exactly once');
  const focus = posted.find((msg) => msg.type === 'focusFiles');
  assert.ok(focus, 'the focus message is sent');
  assert.equal(focus.ids.length, 1, 'the file that entered version control is found');
  assert.equal(posted.filter((msg) => msg.type === 'model').length, 1, 'the model is only sent once');
});

test('the panel width defaults are returned when process is unavailable (T-D)', () => {
  const saved = global.process;
  try {
    delete global.process;
    const widths = getPanelWidths();
    assert.equal(widths.left, 210);
    assert.equal(widths.right, 320);
  } finally {
    global.process = saved;
  }
});

test('patch export file names are sanitized (T-E)', () => {
  const name = sanitizeFileName('a/b\\c:d*e?f"g<h>i|j');
  assert.ok(!/[\\/:*?"<>|]/.test(name), `illegal characters left in ${name}`);
  assert.ok(name.length > 0);
});

test('the webview strings are not duplicated into package.nls (T-F)', () => {
  const { DICT } = require('../src/i18n');
  const en = require('../package.nls.json');
  const zh = require('../package.nls.zh-cn.json');
  const dictKeys = new Set(Object.keys(DICT.en));
  for (const key of Object.keys(en)) {
    assert.equal(dictKeys.has(key), false, `duplicate webview key in package.nls.json: ${key}`);
  }
  for (const key of Object.keys(zh)) {
    assert.equal(dictKeys.has(key), false, `duplicate webview key in package.nls.zh-cn.json: ${key}`);
  }
  for (const key of ['logShowLongEdges', 'shelfUnshelve', 'ctxCommitSelected', 'optReformatCode']) {
    assert.equal(Object.prototype.hasOwnProperty.call(en, key), false, `${key} must not be in package.nls.json`);
    assert.equal(Object.prototype.hasOwnProperty.call(zh, key), false, `${key} must not be in package.nls.zh-cn.json`);
  }
});

test('the compare webview renders the changed file entries (T-G)', () => {
  const files = [{ path: 'src/app.ts', status: 'M' }];
  const model = {
    leftRef: 'main',
    rightRef: 'feature',
    left: [],
    right: [],
    files,
    fileTree: buildDirectoryTree(files),
  };
  const html = renderCompareHtml('nonce', model, {
    compareOnlyIn: 'Only in {ref}',
    compareSwapBranches: 'Swap Branches',
    compareChangedFiles: 'Changed Files',
  });
  const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
  assert.ok(script, 'the compare view ships an inline script');
  const { elements, doc } = makeDom();
  const posted = [];
  new vm.Script(script[1]).runInNewContext({
    document: doc,
    acquireVsCodeApi: () => ({ postMessage: (msg) => posted.push(msg) }),
    window: { innerWidth: 1200, innerHeight: 800 },
  });
  const rendered = elements.get('files').children.map((child) => child.textContent);
  assert.ok(rendered.some((text) => text.includes('src/app.ts')), `the file entry is rendered: ${JSON.stringify(rendered)}`);
});

