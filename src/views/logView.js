'use strict';

const vscode = require('vscode');
const { buildGraphSvg, renderLogHtml } = require('../ui/logPanel');
const { getMessages } = require('../i18n');
const { getNonce, shortSha, formatDate, relativeTime } = require('../util');

class SidebarLogViewProvider {
  constructor(ctx) {
    this.ctx = ctx;
    this._view = null;
    this._detailReqId = 0;
    this.filter = { text: '', regex: false, matchCase: false, noMerges: false, branch: '__ALL__', author: '', since: '', until: '', paths: '' };
  }

  resolveWebviewView(webviewView) {
    this._view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = renderLogHtml(getNonce(), true);
    webviewView.webview.onDidReceiveMessage((msg) => this._handleMessage(msg));
    this.refresh();
  }

  setFilter(patch) {
    this.filter = { ...this.filter, ...patch };
    const filtered = Boolean(
      this.filter.text ||
      this.filter.author ||
      this.filter.since ||
      this.filter.until ||
      this.filter.paths ||
      this.filter.noMerges ||
      (this.filter.branch && this.filter.branch !== '__ALL__')
    );
    vscode.commands.executeCommand('setContext', 'ideaGit.logFiltered', filtered);
    if (this._view) {
      const parts = [];
      if (this.filter.branch && this.filter.branch !== '__ALL__') parts.push(this.filter.branch);
      if (this.filter.author) parts.push(this.filter.author);
      if (this.filter.text) parts.push(`"${this.filter.text}"`);
      this._view.description = parts.join(' · ');
    }
    this.refresh();
  }

  clearFilter() {
    this.setFilter({ text: '', regex: false, matchCase: false, noMerges: false, branch: '__ALL__', author: '', since: '', until: '', paths: '' });
  }

  async refresh() {
    if (!this._view) return;
    const repo = this.ctx.activeRepo || this.ctx.repos[0];
    if (!repo) return;
    const commits = await repo.getLog(this.filter);
    const payload = commits.map((c) => ({
      ...c,
      short: shortSha(c.sha),
      relDate: relativeTime(c.authorDate),
      authorDateStr: formatDate(c.authorDate),
      commitDateStr: formatDate(c.commitDate),
      svg: buildGraphSvg(c.graph, c.isMerge, 20),
    }));
    this._view.webview.postMessage({
      type: 'data',
      compact: true,
      i18n: getMessages(),
      commits: payload,
      refs: repo.state.refs,
      favorites: [],
      repoRoot: repo.root,
      currentBranch: repo.state.branch,
      headOid: repo.state.headOid,
      filter: this.filter,
    });
  }

  async _handleMessage(msg) {
    const repo = this.ctx.activeRepo || this.ctx.repos[0];
    if (!msg || !repo) return;
    if (msg.type === 'filter') {
      this.setFilter(msg.filter || {});
      return;
    }
    if (msg.type === 'selectCommit' && msg.sha) {
      const reqId = ++this._detailReqId;
      const [files, body, branches, rawCommits] = await Promise.all([
        repo.getCommitFiles(msg.sha),
        repo.getCommitBody(msg.sha),
        repo.getBranchesContaining(msg.sha),
        repo.getLog({ text: msg.sha, maxCount: 1, graph: false }),
      ]);
      if (!this._view || this._detailReqId !== reqId) return;
      const c = rawCommits[0] || {};
      this._view.webview.postMessage({
        type: 'details',
        detail: {
          sha: msg.sha,
          short: shortSha(msg.sha),
          subject: c.subject || '',
          body,
          authorName: c.authorName || '',
          committerName: c.committerName || '',
          differentCommitter: Boolean(c.differentCommitter),
          authorDateStr: formatDate(c.authorDate),
          commitDateStr: formatDate(c.commitDate),
          branches,
          files,
        },
      });
      return;
    }
    if (msg.type === 'requestAuthors') {
      const authors = await repo.getAuthors();
      this._view.webview.postMessage({ type: 'authors', authors });
      return;
    }
    if (msg.type === 'promptPath') {
      const p = await vscode.window.showInputBox({ prompt: '路径过滤（留空清除）', value: this.filter.paths || '' });
      if (p !== undefined) this._view.webview.postMessage({ type: 'setPath', paths: p.trim() });
      return;
    }
    if (msg.type === 'copyPaths' && msg.shas?.length) {
      const all = new Set();
      for (const s of msg.shas) {
        for (const f of await repo.getCommitFiles(s)) all.add(f.path);
      }
      await vscode.env.clipboard.writeText(Array.from(all).sort().join('\n'));
      return;
    }
    if (msg.type === 'diffCommitFile' && msg.sha && msg.file) {
      await vscode.commands.executeCommand('ideaGit.diffCommitFile', { repo, sha: msg.sha, file: msg.file });
      return;
    }
    if (msg.type === 'commitAction' && msg.command) {
      await vscode.commands.executeCommand(msg.command, { repo, sha: msg.sha, shas: msg.shas, commit: msg.commit });
      await this.refresh();
    }
  }
}

module.exports = {
  SidebarLogViewProvider,
};
