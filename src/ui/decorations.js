'use strict';

const path = require('path');
const vscode = require('vscode');
const { normalizeRel } = require('../util');

class IdeaFileDecorationProvider {
  constructor(ctx) {
    this.ctx = ctx;
    this._onDidChange = new vscode.EventEmitter();
    this.onDidChangeFileDecorations = this._onDidChange.event;
    this._statusMap = new Map();
    this.rebuild();
  }

  rebuild() {
    this._statusMap.clear();
    for (const repo of this.ctx.repos) {
      for (const e of repo.state.entries) {
        const abs = path.resolve(repo.root, normalizeRel(e.path));
        this._statusMap.set(abs, e);
      }
    }
    this._onDidChange.fire(undefined);
  }

  provideFileDecoration(uri) {
    if (!uri || uri.scheme !== 'file') return undefined;
    const entry = this._statusMap.get(path.resolve(uri.fsPath));
    if (!entry) return undefined;

    if (entry.conflicted) {
      return { badge: '!', tooltip: 'Merge Conflict', color: new vscode.ThemeColor('gitDecoration.conflictingResourceForeground') };
    }
    if (entry.untracked) {
      return { badge: 'U', tooltip: 'Unversioned', color: new vscode.ThemeColor('gitDecoration.untrackedResourceForeground') };
    }
    if (entry.ignored) {
      return { badge: 'I', tooltip: 'Ignored', color: new vscode.ThemeColor('gitDecoration.ignoredResourceForeground') };
    }
    if (entry.status === 'A') {
      return { badge: 'A', tooltip: 'Added', color: new vscode.ThemeColor('gitDecoration.addedResourceForeground') };
    }
    if (entry.status === 'D') {
      return { badge: 'D', tooltip: 'Deleted', color: new vscode.ThemeColor('gitDecoration.deletedResourceForeground') };
    }
    if (entry.status === 'R') {
      return { badge: 'R', tooltip: 'Renamed', color: new vscode.ThemeColor('gitDecoration.renamedResourceForeground') };
    }
    return { badge: 'M', tooltip: 'Modified', color: new vscode.ThemeColor('gitDecoration.modifiedResourceForeground') };
  }

  dispose() {
    this._onDidChange.dispose();
  }
}

module.exports = {
  IdeaFileDecorationProvider,
};
