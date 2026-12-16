'use strict';

const path = require('path');
const vscode = require('vscode');
const { normalizeRel } = require('../util');

/**
 * Lightweight path key for the decoration table.
 *
 * The status map is rebuilt on every refresh, so this must stay cheap: no
 * realpath resolution here (that lives in util.normalizePathForComparison).
 * On Windows the drive letter case differs between `repo.root` (F:\...) and
 * `uri.fsPath` (f:\...), so the key is lower-cased there.
 */
function normalizeDecorationPath(input, platform = process.platform) {
  if (!input) return '';
  const pathApi = platform === 'win32' ? path.win32 : platform === 'linux' ? path.posix : path;
  let value = pathApi.resolve(String(input));
  if (platform === 'win32') {
    value = value.replace(/\//g, '\\').toLowerCase();
  }
  return value;
}

class IdeaFileDecorationProvider {
  constructor(ctx, platform = process.platform) {
    this.ctx = ctx;
    this.platform = platform;
    this._onDidChange = new vscode.EventEmitter();
    this.onDidChangeFileDecorations = this._onDidChange.event;
    this._statusMap = new Map();
    this.rebuild();
  }

  rebuild() {
    this._statusMap.clear();
    for (const repo of this.ctx.repos) {
      for (const e of repo.state.entries) {
        const abs = normalizeDecorationPath(path.join(repo.root, normalizeRel(e.path)), this.platform);
        this._statusMap.set(abs, e);
      }
    }
    this._onDidChange.fire(undefined);
  }

  provideFileDecoration(uri) {
    if (!uri || uri.scheme !== 'file') return undefined;
    const entry = this._statusMap.get(normalizeDecorationPath(uri.fsPath, this.platform));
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
  normalizeDecorationPath,
};
