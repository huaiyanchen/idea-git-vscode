'use strict';
// Tests for the v1.1.2 UI and behaviour fixes.
const test = require('node:test');
const assert = require('node:assert');

const Module = require('module');
const originalLoad = Module._load;

const decorationTypes = [];
const warnings = [];
const information = [];
const panels = [];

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
    showInformationMessage: (msg) => { information.push(msg); },
    showWarningMessage: (msg) => { warnings.push(msg); },
    showInputBox: async () => undefined,
    createWebviewPanel: (viewType, title, column, options) => {
      const panel = {
        viewType,
        title,
        webview: { html: '', postMessage() {}, onDidReceiveMessage() { return { dispose() {} }; } },
        onDidDispose() { return { dispose() {} }; },
        dispose() { panel.disposed = true; },
      };
      panels.push(panel);
      return panel;
    },
  },
  commands: { executeCommand: async () => undefined },
  EventEmitter: class {
    constructor() { this.event = () => ({ dispose() {} }); }
    fire() {}
    dispose() {}
  },
  ThemeColor: class { constructor(id) { this.id = id; } },
  MarkdownString: class { appendMarkdown() {} },
  Range: class { constructor(a, b, c, d) { this.start = a; this.end = d; } },
  Position: class { constructor(line, character) { this.line = line; this.character = character; } },
  Selection: class { constructor(a, b) { this.anchor = a; this.active = b; } },
  Uri: { file: (fsPath) => ({ fsPath, scheme: 'file', path: fsPath }) },
  ViewColumn: { Active: 1 },
};

Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeMock;
  return originalLoad.call(this, request, parent, isMain);
};
const { LOG_CLIENT_JS, LogSession, renderLogHtml, getPanelWidths } = require('../src/ui/logPanel');
const { computeGraph, smartDate } = require('../src/ui/logModel');
const { IdeaBlameController } = require('../src/ui/blame');
const { IdeaFileDecorationProvider, normalizeDecorationPath } = require('../src/ui/decorations');
const { collectPushPayloads, openPushDialog } = require('../src/ui/pushDialog');
const { DICT } = require('../src/i18n');
Module._load = originalLoad;

/* ────────────────────────── DOM stub ────────────────────────── */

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

function makeClient() {
  const { elements, doc, docListeners } = makeDom();
  const posted = [];
  const factory = new Function('document', 'acquireVsCodeApi', 'window', `return (${LOG_CLIENT_JS})();`);
  const client = factory(doc, () => ({ postMessage: (msg) => posted.push(msg) }), { innerWidth: 1200, innerHeight: 800, addEventListener() {} });
  return { client, elements, doc, docListeners, posted };
}

function clickElement(elements, id) {
  const element = elements.get(id);
  element.onclick({
    stopPropagation() {},
    preventDefault() {},
    clientX: 10,
    clientY: 10,
    currentTarget: element,
  });
  return element;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function logCss() {
  const html = renderLogHtml('nonce-test');
  const style = html.match(/<style>([\s\S]*?)<\/style>/);
  assert.ok(style, 'the log panel ships an inline style sheet');
  return style[1];
}

function logCssCompact() {
  const html = renderLogHtml('nonce-test', true);
  const style = html.match(/<style>([\s\S]*?)<\/style>/);
  assert.ok(style, 'the log panel ships an inline style sheet');
  return style[1];
}

/* ───────────────────── A. Log panel layout ───────────────────── */

test('the log panel columns shrink with the panel instead of overflowing (A1)', () => {
  const css = logCss();
  const main = css.match(/\.main\{[^}]*\}/);
  assert.ok(main, 'the main grid rule exists');
  const rule = main[0];
  assert.ok(rule.includes('minmax(0,1fr)'), `the commit column may collapse: ${rule}`);
  assert.ok(rule.includes('min(var(--left-width'), `the branch column is capped: ${rule}`);
  assert.ok(rule.includes('min(var(--right-width'), `the detail column is capped: ${rule}`);
  assert.ok(!/minmax\(\s*260px/.test(rule), `the hard coded 260px minimum is gone: ${rule}`);
  assert.ok(rule.includes('overflow-x:auto'), `the panel may scroll sideways: ${rule}`);
  // The capped columns must not add up to more than the container width.
  const caps = [...rule.matchAll(/min\(var\([^)]*\),\s*(\d+)%\)/g)].map((m) => Number(m[1]));
  assert.ok(caps.length >= 2, 'both side columns are capped');
  assert.ok(caps.reduce((a, b) => a + b, 0) < 100, `the caps must leave room: ${caps.join(',')}`);
});

test('the toolbar keeps its action buttons inside the viewport (A2)', () => {
  const css = logCss();
  const bar = css.match(/\.bar\{[^}]*\}/);
  assert.ok(bar, 'the toolbar rule exists');
  assert.ok(bar[0].includes('overflow-x:auto'), `the toolbar may scroll: ${bar[0]}`);
  assert.ok(bar[0].includes('flex-wrap:nowrap'), `the toolbar stays in one row: ${bar[0]}`);
  const buttons = css.match(/#btnEye,#btnClear[^{]*\{[^}]*\}/);
  assert.ok(buttons, 'the eye and clear buttons have their own rule');
  assert.ok(buttons[0].includes('flex-shrink:0'), `the buttons are never squeezed out: ${buttons[0]}`);
  assert.ok(css.includes('#searchInput{') && css.match(/#searchInput\{[^}]*\}/)[0].includes('min-width'),
    'the search field is the element that shrinks');
});

test('the changed files header is a flex row so the spacer works (A3)', () => {
  const css = logCss();
  const header = css.match(/\.r-hdr\{[^}]*\}/);
  assert.ok(header, 'the changed files header rule exists');
  assert.ok(header[0].includes('display:flex'), `the header is a flex row: ${header[0]}`);
  assert.ok(header[0].includes('align-items:center'), `the header items are centred: ${header[0]}`);
});

test('the css column defaults match the persisted panel widths (A4)', () => {
  const css = logCss();
  const widths = getPanelWidths();
  assert.equal(widths.left, 210);
  assert.equal(widths.right, 320);
  const main = css.match(/\.main\{[^}]*\}/)[0];
  assert.ok(main.includes(`--left-width,${widths.left}px`), `the css uses the stored default: ${main}`);
  assert.ok(main.includes(`--right-width,${widths.right}px`), 'the css uses the stored default');
  const compactCss = logCssCompact();
  assert.ok(compactCss.includes('.b-pane,.splitter{display:none}'), 'the compact layout hides the branch pane');
  const compactRules = [...compactCss.matchAll(/\.main\{[^}]*\}/g)].map((m) => m[0]);
  const compact = compactRules[compactRules.length - 1];
  assert.ok(compact.includes('minmax(0,1fr)'), `the compact layout stays responsive: ${compact}`);
  assert.ok(!compact.includes(' 5px '), `the compact layout does not keep a hidden splitter column: ${compact}`);
});

/* ───────────────────── B. Popups and wording ───────────────────── */

test('the author popup searches the authors (B5)', () => {
  const { client, elements } = makeClient();
  client.state.i18n = DICT.zh;
  client.onHostMessage({ type: 'authors', authors: Array.from({ length: 9 }, (_, i) => ({ name: `A${i}`, count: i })) });
  const input = elements.get('logPopover').children[0];
  assert.equal(input.placeholder, DICT.zh.logAuthorSearchPlaceholder);
  assert.equal(input.placeholder, '搜索作者…');
  assert.notEqual(input.placeholder, DICT.zh.logSearchPlaceholder, 'the generic commit placeholder is not used');
});

test('the branch popup searches the branches (B5)', () => {
  const { client, elements } = makeClient();
  client.state.i18n = DICT.en;
  client.state.branchGroups = [{
    title: 'Local',
    kind: 'local',
    items: Array.from({ length: 9 }, (_, i) => ({ name: `b${i}`, filterVal: `/r::b${i}`, repoName: 'r', repoRoot: '/r' })),
  }];
  clickElement(elements, 'pillBranch');
  const input = elements.get('logPopover').children[0];
  assert.equal(input.placeholder, 'Filter branches…');
  client.state.i18n = DICT.zh;
  clickElement(elements, 'pillBranch');
  assert.equal(elements.get('logPopover').children[0].placeholder, '过滤分支或标签…');
});

test('the date and path popups use their own wording (B5)', () => {
  const { client, elements } = makeClient();
  client.state.i18n = DICT.en;
  clickElement(elements, 'pillDate');
  assert.equal(elements.get('logPopover').children[0].placeholder, 'Filter dates…');
  client.state.filter.paths = 'src/app.ts';
  clickElement(elements, 'pillPath');
  const pathInput = elements.get('logPopover').children[0];
  assert.equal(pathInput.placeholder, 'Filter paths…');
  assert.equal(pathInput.value, 'src/app.ts', 'the path popup starts with the current filter');
  client.state.i18n = DICT.zh;
  clickElement(elements, 'pillPath');
  assert.equal(elements.get('logPopover').children[0].placeholder, '搜索路径…');
});

test('the rebase entry names the branch it rebases onto (B6)', () => {
  const { client, elements } = makeClient();
  client.state.i18n = DICT.en;
  client.showBranchMenu({ name: 'feature/login', repoRoot: '/r', repoName: 'r' }, 0, 0);
  const labels = elements.get('logPopover').children.map((child) => child.textContent);
  assert.ok(labels.some((label) => label === `${DICT.en.ctxRebaseOnto}feature/login`), `the branch name is missing: ${labels.join('|')}`);
  assert.ok(labels.some((label) => label.includes('New Branch from feature/login')), 'the other entry keeps its branch name');
});

test('the relative dates are translated (B7)', () => {
  const now = new Date(2024, 0, 10, 12, 0, 0);
  const today = new Date(2024, 0, 10, 8, 30, 0);
  const yesterday = new Date(2024, 0, 9, 8, 30, 0);
  assert.equal(smartDate(today, now, 'en'), 'Today 08:30');
  assert.equal(smartDate(today, now, 'zh'), '今天 08:30');
  assert.equal(smartDate(yesterday, now, 'en'), 'Yesterday 08:30');
  assert.equal(smartDate(yesterday, now, 'zh'), '昨天 08:30');
  assert.ok(DICT.en.logDateYesterday, 'the English dictionary has the key');
  assert.ok(DICT.zh.logDateYesterday, 'the Chinese dictionary has the key');
});

test('the new dictionary entries exist in both locales (B5/B7)', () => {
  for (const key of ['logAuthorSearchPlaceholder', 'logBranchFilterPlaceholder', 'logPathSearchPlaceholder', 'logDateSearchPlaceholder', 'logDateYesterday']) {
    assert.ok(Object.prototype.hasOwnProperty.call(DICT.en, key), `en.${key}`);
    assert.ok(Object.prototype.hasOwnProperty.call(DICT.zh, key), `zh.${key}`);
  }
  assert.equal(DICT.en.logAuthorSearchPlaceholder, 'Filter authors…');
  assert.equal(DICT.zh.logAuthorSearchPlaceholder, '搜索作者…');
  assert.equal(DICT.en.logBranchFilterPlaceholder, 'Filter branches…');
  assert.equal(DICT.zh.logBranchFilterPlaceholder, '过滤分支或标签…');
});

/* ───────────────────── C. Behaviour bugs ───────────────────── */

test('turning the blame annotation off removes the heat map (C8)', async () => {
  const repo = {
    root: '/repo',
    getBlame: async () => [{ sha: 'a'.repeat(40), line: 1, author: 'A', authorTime: 1000, summary: 'first' }],
  };
  const controller = new IdeaBlameController({ repoForFile: async () => repo });
  const editor = {
    document: { uri: vscodeMock.Uri.file('/repo/a.txt'), lineCount: 3, isClosed: false },
    setDecorations() {},
  };
  decorationTypes.length = 0;
  await controller.toggleAnnotateFile(editor);
  const created = decorationTypes.slice();
  assert.ok(created.length > 0, 'the heat map creates decoration types');
  assert.ok(created.some((deco) => !deco.disposed), 'the heat map is visible');
  await controller.toggleAnnotateFile(editor);
  assert.ok(created.every((deco) => deco.disposed), 'the heat map is removed when the annotation is switched off');
});

test('a second branch gets its own lane instead of overwriting the first (C9)', () => {
  const layouts = computeGraph([
    { sha: 'a', parents: ['b'] },
    { sha: 'c', parents: ['d'] },
  ]);
  assert.equal(layouts[0].lane, 0, 'the first branch stays on lane 0');
  assert.equal(layouts[1].lane, 1, 'the second branch opens lane 1');
  assert.ok(layouts[1].lanes >= 2, 'the graph is wide enough for both branches');
});

test('the file status badge survives the Windows drive letter case (C10)', () => {
  const ctx = {
    repos: [{ root: 'F:\\repo', state: { entries: [{ path: 'src/a.txt', status: 'M' }] } }],
  };
  const provider = new IdeaFileDecorationProvider(ctx, 'win32');
  const decoration = provider.provideFileDecoration({ scheme: 'file', fsPath: 'f:\\repo\\src\\a.txt' });
  assert.ok(decoration, 'the badge is found for a lower case drive letter');
  assert.equal(decoration.badge, 'M');
  assert.equal(normalizeDecorationPath('F:\\Repo\\A.txt', 'win32'), normalizeDecorationPath('f:/repo/a.txt', 'win32'));
  // The platform argument has to be honoured: on a Windows host the posix
  // case has to keep the posix root instead of the drive of the host.
  assert.equal(normalizeDecorationPath('/Repo/A.txt', 'linux'), '/Repo/A.txt', 'other platforms keep the case');
});

test('one broken repository does not stop the push dialog (C11)', async () => {
  const good = {
    root: '/good',
    name: 'good',
    state: { branch: 'main', upstream: 'origin/main' },
    getOutgoingCommits: async () => [{
      sha: 'a'.repeat(40), subject: 'work', authorName: 'A', authorDate: '2024-01-01T00:00:00Z',
    }],
  };
  const broken = {
    root: '/broken',
    name: 'broken',
    state: { branch: 'main' },
    getOutgoingCommits: async () => { throw new Error('no upstream configured'); },
  };
  const { payloads, failures } = await collectPushPayloads([good, broken]);
  assert.equal(payloads.length, 2, 'both repositories are reported');
  assert.equal(payloads[0].commits.length, 1, 'the healthy repository keeps its commits');
  assert.equal(payloads[1].commits.length, 0);
  assert.equal(payloads[1].error, 'no upstream configured', 'the failure is readable');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].name, 'broken');

  panels.length = 0;
  warnings.length = 0;
  await openPushDialog({ repos: [good, broken] });
  assert.equal(panels.length, 1, 'the push window opens even though a repository failed');
  assert.ok(warnings.length === 1, 'the user is told about the failing repository');
  assert.ok(warnings[0].includes('broken'), 'the warning names the repository');
  assert.ok(panels[0].webview.html.includes('no upstream configured'), 'the dialog shows the error');
});

/* ───────────────────── D. Log panel performance ───────────────────── */

test('clicking a commit is debounced (D12)', async () => {
  const { client, posted } = makeClient();
  const commit = { sha: 'a'.repeat(40), repoRoot: '/r', subject: 'x' };
  client.selectCommit(commit, null);
  assert.equal(posted.length, 0, 'no request is sent before the debounce elapsed');
  await sleep(60);
  assert.equal(posted.length, 0, 'the request is still pending');
  await sleep(120);
  assert.equal(posted.length, 1, 'exactly one request is sent');
  assert.equal(posted[0].type, 'selectCommit');
  assert.equal(posted[0].sha, commit.sha);
});

test('rapid clicks only resolve the last commit (D12)', async () => {
  const { client, posted } = makeClient();
  client.selectCommit({ sha: 'a'.repeat(40), repoRoot: '/r' }, null);
  client.selectCommit({ sha: 'b'.repeat(40), repoRoot: '/r' }, null);
  client.selectCommit({ sha: 'c'.repeat(40), repoRoot: '/r' }, null);
  await sleep(220);
  assert.equal(posted.length, 1, 'the clicks are coalesced');
  assert.equal(posted[0].sha, 'c'.repeat(40));
});

test('the details of a known commit do not need another git log (D12)', async () => {
  const repo = {
    root: '/r',
    name: 'r',
    state: { branch: 'main', headOid: 'a'.repeat(40), ahead: 0, behind: 0, refs: { local: [], remote: [], tags: [] } },
    getCommitFiles: async () => [{ path: 'a.txt', status: 'M' }],
    getCommitBody: async () => 'the body',
    getBranchesContaining: async () => ['main'],
    getLog: async () => { throw new Error('the redundant git log lookup must not run'); },
  };
  const messages = [];
  const session = new LogSession({ isFavoriteBranch: () => false, _loadState: () => ({}) }, { postMessage: (m) => messages.push(m) }, [repo], { branch: '__ALL__' });
  await session.handle({
    type: 'selectCommit',
    repoRoot: '/r',
    sha: 'a'.repeat(40),
    shas: [`/r::${'a'.repeat(40)}`],
    commit: {
      sha: 'a'.repeat(40),
      subject: 'the subject',
      authorName: 'Author',
      committerName: 'Committer',
      authorDate: '2024-01-01T00:00:00Z',
      commitDate: '2024-01-02T00:00:00Z',
      differentCommitter: true,
    },
  });
  const details = messages.find((m) => m.type === 'details');
  assert.ok(details, 'the details are sent');
  assert.equal(details.detail.subject, 'the subject');
  assert.equal(details.detail.committerName, 'Committer');
});

test('the authors of several repositories are merged and sorted (D13)', async () => {
  const repoA = {
    root: '/a', name: 'a', state: {},
    getAuthors: async () => [{ name: 'NoMail', email: '', count: 2 }],
  };
  const repoB = {
    root: '/b', name: 'b', state: {},
    getAuthors: async () => [
      { name: 'Other', email: '', count: 3 },
      { name: 'Ann', email: 'ann@example.com', count: 7 },
    ],
  };
  const messages = [];
  const session = new LogSession({ isFavoriteBranch: () => false, _loadState: () => ({}) }, { postMessage: (m) => messages.push(m) }, [repoA, repoB], { branch: '__ALL__' });
  await session.handle({ type: 'requestAuthors' });
  const authors = messages.find((m) => m.type === 'authors').authors;
  assert.equal(authors.length, 3, 'authors without an e-mail do not overwrite each other');
  assert.deepEqual(authors.map((a) => a.name), ['Ann', 'Other', 'NoMail'], 'the authors are sorted by commit count');
  assert.deepEqual(authors.map((a) => a.count), [7, 3, 2]);
});

test('the authors with the same name are merged (D13)', async () => {
  const repoA = {
    root: '/a', name: 'a', state: {},
    getAuthors: async () => [{ name: 'NoMail', email: '', count: 2 }],
  };
  const repoB = {
    root: '/b', name: 'b', state: {},
    getAuthors: async () => [{ name: 'NoMail', email: '', count: 3 }],
  };
  const messages = [];
  const session = new LogSession({ isFavoriteBranch: () => false, _loadState: () => ({}) }, { postMessage: (m) => messages.push(m) }, [repoA, repoB], { branch: '__ALL__' });
  await session.handle({ type: 'requestAuthors' });
  const authors = messages.find((m) => m.type === 'authors').authors;
  assert.equal(authors.length, 1, 'the same author is only listed once');
  assert.equal(authors[0].count, 5, 'the commit counts are added up');
});

test('Load More only fetches the next page (D14)', async () => {
  const total = 450;
  const commits = Array.from({ length: total }, (_, i) => ({
    sha: String(i).padStart(40, '0'),
    subject: `commit ${i}`,
    authorName: 'Tester',
    authorDate: new Date(Date.UTC(2024, 0, 1) + i * 60000).toISOString(),
    commitDate: new Date(Date.UTC(2024, 0, 1) + i * 60000).toISOString(),
    parents: [],
    refs: [],
  }));
  const newestFirst = commits.slice().reverse();
  const calls = [];
  const repo = {
    root: '/r',
    name: 'r',
    state: { branch: 'main', headOid: commits[total - 1].sha, ahead: 0, behind: 0, refs: { local: [], remote: [], tags: [] } },
    getLog: async (filter) => {
      calls.push({ maxCount: filter.maxCount, skip: filter.skip || 0 });
      return newestFirst.slice(filter.skip || 0, (filter.skip || 0) + (filter.maxCount || 200));
    },
  };
  const messages = [];
  const session = new LogSession({ isFavoriteBranch: () => false, _loadState: () => ({}) }, { postMessage: (m) => messages.push(m) }, [repo], { branch: '__ALL__' });
  await session.push();
  assert.equal(messages[0].commits.length, 200, 'the first page holds 200 commits');
  assert.equal(messages[0].hasMore, true);

  await session.handle({ type: 'loadMore' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].skip, 200, 'the second page continues after the first one');
  assert.equal(messages[1].append, true);
  assert.equal(messages[1].commits.length, 200, 'only the new rows are sent');
  const seen = new Set(messages[0].commits.map((c) => c.sha));
  assert.ok(messages[1].commits.every((c) => !seen.has(c.sha)), 'the known commits are not sent again');

  await session.handle({ type: 'loadMore' });
  assert.equal(calls[2].skip, 400, 'the third page continues as well');
  assert.equal(messages[2].commits.length, 50);
  assert.equal(messages[2].hasMore, false);

  const all = [...messages[0].commits, ...messages[1].commits, ...messages[2].commits];
  assert.equal(all.length, total, 'every commit is delivered exactly once');
  assert.equal(new Set(all.map((c) => c.sha)).size, total);
});

/* ───────────────────── packaging ───────────────────── */

test('the package nls files ship with the same keys (packaging)', () => {
  const en = require('../package.nls.json');
  const zh = require('../package.nls.zh-cn.json');
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort(), 'both nls files expose the same keys');
  // The count is pinned so that a key dropped from both files is caught.
  assert.equal(Object.keys(en).length, 168, 'the nls files carry the expected number of keys');
  for (const key of Object.keys(en)) {
    assert.ok(en[key], `en.${key} is filled`);
    assert.ok(zh[key], `zh.${key} is filled`);
  }
});

test('the package script creates the output folder before packing (packaging)', () => {
  const scripts = require('../package.json').scripts;
  assert.ok(scripts.package.includes('scripts/make-dist.js'), 'the output folder is created');
  assert.ok(scripts.package.includes('--out dist/'), 'the package lands in the output folder');
});

test('the output folder is created on any host and clears a stale file (packaging)', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { execFileSync } = require('child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-make-dist-'));
  const target = path.join(root, 'dist');
  // A previous run of the old script could leave a file named "dist" behind.
  fs.writeFileSync(target, 'stale');
  execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'make-dist.js'), target]);
  assert.ok(fs.statSync(target).isDirectory(), 'the stale file is replaced by the output folder');
  assert.deepEqual(fs.readdirSync(target), [], 'the output folder starts empty');
});
