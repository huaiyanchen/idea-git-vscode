'use strict';

const path = require('path');
const vscode = require('vscode');
const { getConfig, shortSha, relativeTime, formatDate, repoRelativePath } = require('../util');
const { getMessages } = require('../i18n');

function safeIsoDate(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

const HEAT_BUCKETS = 8;
const AUTHOR_HUES = new Map();

/** Stable hue per author so the same author keeps the same colour across files. */
function authorHue(author) {
  const key = String(author || '');
  if (!AUTHOR_HUES.has(key)) {
    const hash = [...key].reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) >>> 0, 7);
    AUTHOR_HUES.set(key, Math.floor((hash % 360) / (360 / HEAT_BUCKETS)) * (360 / HEAT_BUCKETS));
  }
  return AUTHOR_HUES.get(key);
}

/**
 * Quantized heat map colour. Age mode uses a fixed number of buckets so the
 * number of decoration types stays bounded regardless of file size.
 */
function blameColor(entry, mode, oldest, newest) {
  if (mode === 'author') {
    return `hsla(${authorHue(entry.author)},70%,60%,0.25)`;
  }
  const ratio = newest === oldest ? 1 : Math.max(0, Math.min(1, (entry.authorTime - oldest) / (newest - oldest)));
  const bucket = Math.min(HEAT_BUCKETS - 1, Math.floor(ratio * HEAT_BUCKETS));
  const hue = Math.round(15 + (bucket / (HEAT_BUCKETS - 1)) * 190);
  return `hsla(${hue},70%,55%,0.28)`;
}

class IdeaBlameController {
  constructor(ctx) {
    this.ctx = ctx;
    this.inlineEnabled = getConfig('blameInline', true);
    this.annotatedFiles = new Set(); // fsPath set with full-file gutter blame active
    this._lastCaretKey = '';
    this._blameCache = new Map();
    this.heatDecos = new WeakMap();
    this._heatEditors = new Set();
    this._warnedNoRepo = new Set();
    this.colorMode = getConfig('blameColorMode', 'age'); // `${fsPath}:${rev}` -> entries[]

    this.inlineDeco = vscode.window.createTextEditorDecorationType({
      after: {
        margin: '0 0 0 2.5em',
        color: new vscode.ThemeColor('editorCodeLens.foreground'),
        fontStyle: 'italic',
      },
    });

    this.gutterDeco = vscode.window.createTextEditorDecorationType({
      before: {
        margin: '0 1.2em 0 0',
        color: new vscode.ThemeColor('editorLineNumber.foreground'),
        backgroundColor: new vscode.ThemeColor('editorGutter.background'),
      },
    });
  }

  toggleInline() {
    this.inlineEnabled = !this.inlineEnabled;
    if (!this.inlineEnabled) {
      for (const ed of vscode.window.visibleTextEditors) {
        ed.setDecorations(this.inlineDeco, []);
      }
      this._lastCaretKey = '';
    } else {
      this.updateCaretBlame(vscode.window.activeTextEditor, true);
    }
    return this.inlineEnabled;
  }

  invalidateFile(fsPath) {
    for (const k of Array.from(this._blameCache.keys())) {
      if (k.startsWith(`${fsPath}:`)) this._blameCache.delete(k);
    }
    this._lastCaretKey = '';
  }

  async toggleAnnotateFile(editor, rev = '') {
    if (!editor || editor.document.uri.scheme !== 'file') return;
    const fsPath = editor.document.uri.fsPath;
    if (!rev && this.annotatedFiles.has(fsPath)) {
      this.annotatedFiles.delete(fsPath);
      editor.setDecorations(this.gutterDeco, []);
      // The heat map decorations live in their own decoration types: without
      // this the coloured background blocks stay on the page forever.
      this.clearHeat(editor);
      return;
    }

    const repo = await this.ctx.repoForFile(fsPath);
    if (!repo) {
      this.warnNoRepo(fsPath);
      return;
    }
    const rel = repoRelativePath(repo.root, fsPath);
    if (!rel) {
      vscode.window.showWarningMessage(getMessages().pathOutsideRepo);
      return;
    }
    const cacheKey = `${fsPath}:${rev}`;
    let entries = this._blameCache.get(cacheKey);
    if (!entries) {
      entries = await repo.getBlame(rel, rev || undefined);
      if (entries.length) this._blameCache.set(cacheKey, entries);
    }
    if (!entries.length) {
      vscode.window.showInformationMessage('当前文件暂无 Git Blame 记录（可能尚未提交）。');
      return;
    }
    if (editor.document.isClosed) return;

    this.annotatedFiles.add(fsPath);

    const maxLineIdx = Math.max(0, editor.document.lineCount - 1);
    const decos = entries.map((e) => {
      const lineIdx = Math.min(Math.max(0, e.line - 1), maxLineIdx);
      const isUncommitted = /^0+$/.test(e.sha);
      const iso = safeIsoDate(e.authorTime);
      const author = isUncommitted ? 'Not Committed' : (e.author || '').slice(0, 12).padEnd(12, ' ');
      const dateStr = isUncommitted || !iso ? '          ' : formatDate(iso).slice(0, 10);
      const label = `${shortSha(e.sha)} ${dateStr} ${author}`;

      const md = new vscode.MarkdownString();
      md.isTrusted = true;
      if (isUncommitted) {
        md.appendMarkdown('**Not Committed Yet**');
      } else {
        const showCmd = `command:ideaGit.commitShowDetails?${encodeURIComponent(JSON.stringify([{ repoRoot: repo.root, sha: e.sha }]))}`;
        const prevCmd = e.previous
          ? ` | [Annotate Previous Revision](command:ideaGit.annotatePreviousRevision?${encodeURIComponent(JSON.stringify([{ fsPath, rev: e.previous }]))})`
          : '';
        const copyCmd = `command:ideaGit.commitCopySha?${encodeURIComponent(JSON.stringify([{ sha: e.sha }]))}`;
        md.appendMarkdown(`**${e.summary || '(no message)'}**\n\n`);
        md.appendMarkdown(`\`${shortSha(e.sha)}\` · ${e.author} · ${iso ? formatDate(iso) : ''}\n\n`);
        const diffCmd = `command:ideaGit.diffCommitFile?${encodeURIComponent(JSON.stringify([{ repoRoot: repo.root, sha: e.sha, file: { path: rel, origPath: rel } }]))}`;
        md.appendMarkdown(`[Show Diff](${diffCmd}) | [Show in Git Log](${showCmd}) | [Copy Revision Number](${copyCmd})${prevCmd}`);
      }

      return {
        range: new vscode.Range(lineIdx, 0, lineIdx, 0),
        hoverMessage: md,
        renderOptions: {
          before: {
            contentText: ` ${label} │ `,
          },
        },
      };
    });

    editor.setDecorations(this.gutterDeco, decos);
    this.applyHeatmap(editor, entries);
  }

  applyHeatmap(editor, entries) {
    this.clearHeat(editor);
    const mode = getConfig('blameColorMode', this.colorMode || 'age');
    this.colorMode = mode;
    const times = entries.map(e => e.authorTime).filter(Number.isFinite);
    if (!times.length) return;
    const oldest = Math.min(...times), newest = Math.max(...times);
    const buckets = new Map();
    for (const entry of entries) {
      if (/^0+$/.test(entry.sha)) continue;
      const color = blameColor(entry, mode, oldest, newest);
      if (!buckets.has(color)) buckets.set(color, []);
      const line = Math.max(0, entry.line - 1);
      buckets.get(color).push(new vscode.Range(line, 0, line, 0));
    }
    for (const [color, ranges] of buckets) {
      const deco = vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: color });
      const decos = this.heatDecos.get(editor) || [];
      decos.push(deco);
      this.heatDecos.set(editor, decos);
      this._heatEditors.add(editor);
      editor.setDecorations(deco, ranges);
    }
  }

  warnNoRepo(fsPath) {
    if (this._warnedNoRepo.has(fsPath)) return;
    this._warnedNoRepo.add(fsPath);
    vscode.window.showWarningMessage(getMessages().repoNotFound);
  }

  async updateCaretBlame(editor, force = false) {
    if (!this.inlineEnabled || !editor || editor.document.uri.scheme !== 'file') return;
    const fsPath = editor.document.uri.fsPath;
    if (this.annotatedFiles.has(fsPath)) {
      editor.setDecorations(this.inlineDeco, []);
      return;
    }
    const line = editor.selection.active.line + 1;
    const key = `${fsPath}:${line}`;
    if (!force && key === this._lastCaretKey) return;
    this._lastCaretKey = key;

    const repo = await this.ctx.repoForFile(fsPath);
    if (!repo) return;
    const rel = repoRelativePath(repo.root, fsPath);
    if (!rel) return;
    const entries = await repo.getBlame(rel, undefined, { start: line, end: line });
    if (this._lastCaretKey !== key || editor.document.isClosed) return;
    if (!entries.length) {
      editor.setDecorations(this.inlineDeco, []);
      return;
    }

    const e = entries[0];
    const isUncommitted = /^0+$/.test(e.sha);
    const iso = safeIsoDate(e.authorTime);
    const text = isUncommitted
      ? 'Not Committed Yet'
      : `${e.author} · ${iso ? relativeTime(iso) : ''} · ${e.summary}`;

    const md = new vscode.MarkdownString();
    md.isTrusted = true;
    if (!isUncommitted) {
      const showCmd = `command:ideaGit.commitShowDetails?${encodeURIComponent(JSON.stringify([{ repoRoot: repo.root, sha: e.sha }]))}`;
      md.appendMarkdown(`**${e.summary}**\n\n\`${shortSha(e.sha)}\` · ${e.author}${iso ? ` (${formatDate(iso)})` : ''}\n\n[Show in Git Log](${showCmd})`);
    }

    const lineObj = editor.document.lineAt(Math.min(line - 1, Math.max(0, editor.document.lineCount - 1)));
    editor.setDecorations(this.inlineDeco, [
      {
        range: new vscode.Range(lineObj.range.end, lineObj.range.end),
        hoverMessage: md,
        renderOptions: { after: { contentText: text } },
      },
    ]);
  }

  clearHeat(editor) {
    if (editor) {
      const decos = this.heatDecos.get(editor) || [];
      for (const deco of decos) deco.dispose();
      this.heatDecos.delete(editor);
      if (this._heatEditors) this._heatEditors.delete(editor);
      return;
    }
    // No editor given: dispose every decoration type we created.
    for (const editorKey of this._heatEditors || []) {
      const decos = this.heatDecos.get(editorKey) || [];
      for (const deco of decos) deco.dispose();
    }
    this._heatEditors = new Set();
  }

  dispose() {
    this.clearHeat();
    this.inlineDeco.dispose();
    this.gutterDeco.dispose();
  }
}

module.exports = {
  IdeaBlameController,
  blameColor,
};
