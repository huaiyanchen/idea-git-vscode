'use strict';

const vscode = require('vscode');
const { relativeTime } = require('../util');

class ShelfTreeProvider {
  constructor(ctx) {
    this.ctx = ctx;
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
  }

  refresh() {
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(el) {
    return el;
  }

  async getChildren(element) {
    if (!this.ctx.repos.length) return [];

    if (!element) {
      if (this.ctx.repos.length === 1) {
        return this._stashItems(this.ctx.repos[0]);
      }
      return this.ctx.repos.map((repo) => {
        const count = (repo.state.stashes || []).length;
        const item = new vscode.TreeItem(`${repo.name} (${count})`, vscode.TreeItemCollapsibleState.Expanded);
        item.kind = 'repo';
        item.repo = repo;
        item.iconPath = new vscode.ThemeIcon('repo');
        return item;
      });
    }

    if (element.kind === 'repo') {
      return this._stashItems(element.repo);
    }

    if (element.kind === 'stash') {
      const files = await element.repo.getStashFiles(element.stash.ref);
      return files.map((f) => {
        const item = new vscode.TreeItem(f.path, vscode.TreeItemCollapsibleState.None);
        item.description = f.status;
        item.iconPath = new vscode.ThemeIcon('file');
        item.contextValue = 'ideaGit.stashFile';
        item.repo = element.repo;
        item.stash = element.stash;
        item.file = f;
        item.command = {
          command: 'ideaGit.diffStashFile',
          title: 'Show Shelf File Diff',
          arguments: [{ repo: element.repo, stash: element.stash, file: f }],
        };
        return item;
      });
    }
    return [];
  }

  _stashItems(repo) {
    return (repo.state.stashes || []).map((st) => {
      const item = new vscode.TreeItem(st.message || st.ref, vscode.TreeItemCollapsibleState.Collapsed);
      item.description = `${st.ref} · ${relativeTime(st.date)}`;
      item.tooltip = `${st.ref}\n${st.message}\n${st.date}`;
      item.iconPath = new vscode.ThemeIcon('archive');
      item.contextValue = 'ideaGit.stash';
      item.kind = 'stash';
      item.repo = repo;
      item.stash = st;
      return item;
    });
  }
}

module.exports = {
  ShelfTreeProvider,
};
