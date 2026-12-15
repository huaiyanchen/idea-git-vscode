'use strict';

const vscode = require('vscode');
const { renderLogHtml, LogSession } = require('../ui/logPanel');
const { getNonce } = require('../util');

const EMPTY_FILTER = { text: '', regex: false, matchCase: false, noMerges: false, branch: '__ALL__', author: '', since: '', until: '', paths: '' };

class SidebarLogViewProvider {
  constructor(ctx, panelMode = false) {
    this.ctx = ctx;
    this.panelMode = panelMode;
    this.filter = { ...EMPTY_FILTER };
    this.view = null;
    this._dirty = false;
  }

  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = renderLogHtml(getNonce(), !this.panelMode, this.ctx._loadState('ideaGit.logPanelWidths', {}));
    this.session = new LogSession(this.ctx, view.webview, this.scopedRepos(), this.filter, !this.panelMode);
    view.webview.onDidReceiveMessage((msg) => {
      Promise.resolve(this.session.handle(msg)).catch((err) => {
        vscode.window.showErrorMessage(`IDEA Git: ${err?.message || err}`);
      });
    });
    if (typeof view.onDidChangeVisibility === 'function') {
      view.onDidChangeVisibility(() => {
        if (this.isVisible()) this.refresh();
      });
    }
    this.updateContext();
    this.refresh();
  }

  /** A view that is not visible must not pull git data. */
  isVisible() {
    if (!this.view) return false;
    if (this.view.visible === undefined) return true;
    return this.view.visible === true;
  }

  scopedRepos() {
    if (this.panelMode) return this.ctx.repos;
    const active = this.ctx.activeRepo || this.ctx.repos[0];
    return active ? [active] : [];
  }

  setFilter(patch) {
    this.filter = { ...this.filter, ...patch };
    if (this.session) this.session.filter = { ...this.session.filter, ...patch };
    this.updateContext();
    this.refresh();
  }

  updateContext() {
    const filtered = Boolean(
      this.filter.text || this.filter.author || this.filter.since || this.filter.until ||
      this.filter.paths || this.filter.noMerges || (this.filter.branch && this.filter.branch !== '__ALL__')
    );
    vscode.commands.executeCommand('setContext', this.panelMode ? 'ideaGit.panelLogFiltered' : 'ideaGit.logFiltered', filtered);
    if (this.view) {
      const parts = [];
      if (this.filter.branch && this.filter.branch !== '__ALL__') parts.push(this.filter.branch.split('::').pop());
      if (this.filter.author) parts.push(this.filter.author);
      if (this.filter.text) parts.push(`"${this.filter.text}"`);
      this.view.description = parts.join(' · ');
    }
  }

  clearFilter() {
    this.filter = { ...EMPTY_FILTER };
    if (this.session) this.session.filter = { ...EMPTY_FILTER };
    this.updateContext();
    this.refresh();
  }

  refresh() {
    if (!this.session) return;
    if (!this.isVisible()) {
      this._dirty = true;
      return;
    }
    this._dirty = false;
    this.session.repos = this.scopedRepos();
    this.updateContext();
    this.session.push();
  }

  _handleMessage(msg) { return this.session?.handle(msg); }
}

module.exports = { SidebarLogViewProvider, EMPTY_FILTER };
