'use strict';

const vscode = require('vscode');
const shelfStore = require('../git/shelf');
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
        const repo = this.ctx.repos[0];
        return [...this._shelfItems(repo), this._stashGroup(repo)];
      }
      return this.ctx.repos.map((repo) => {
        const count = shelfStore.readEntries(repo).length;
        const item = new vscode.TreeItem(`${repo.displayName || repo.name} (${count})`, vscode.TreeItemCollapsibleState.Expanded);
        item.tooltip = repo.root;
        item.kind = 'repo';
        item.repo = repo;
        item.iconPath = new vscode.ThemeIcon('repo');
        return item;
      });
    }

    if (element.kind === 'repo') {
      return [...this._shelfItems(element.repo), this._stashGroup(element.repo)];
    }

    if (element.kind === 'stashes') {
      return (element.repo.state.stashes || []).map((st) => {
        const item = new vscode.TreeItem(st.message || st.ref, vscode.TreeItemCollapsibleState.Collapsed);
        item.description = st.ref;
        item.tooltip = `${st.ref}\n${st.message}\n${st.date}`;
        item.iconPath = new vscode.ThemeIcon('git-stash');
        item.contextValue = 'ideaGit.stash';
        item.kind = 'stash';
        item.repo = element.repo;
        item.stash = st;
        return item;
      });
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
          title: 'Show Stash File Diff',
          arguments: [{ repo: element.repo, stash: element.stash, file: f }],
        };
        return item;
      });
    }

    if (element.kind === 'shelf') {
      const files = await shelfStore.files(element.repo, element.entry.id);
      return files.map((f) => {
        const item = new vscode.TreeItem(f.path, vscode.TreeItemCollapsibleState.None);
        item.description = f.status;
        item.iconPath = new vscode.ThemeIcon('file');
        item.contextValue = 'ideaGit.shelfFile';
        item.repo = element.repo;
        item.entry = element.entry;
        item.file = f;
        item.command = {
          command: 'ideaGit.shelfDiffFile',
          title: 'Show Shelf File Diff',
          arguments: [{ repo: element.repo, entry: element.entry, file: f }],
        };
        return item;
      });
    }
    return [];
  }

  _shelfItems(repo) {
    return shelfStore.readEntries(repo).map((entry) => {
      const item = new vscode.TreeItem(entry.name, vscode.TreeItemCollapsibleState.Collapsed);
      item.description = `${new Date(entry.createdAt).toISOString().slice(0, 10)}`;
      item.tooltip = `${entry.name}\n${entry.createdAt}\n${(entry.paths || []).length} file(s)`;
      item.iconPath = new vscode.ThemeIcon('archive');
      item.contextValue = 'ideaGit.shelfEntry';
      item.kind = 'shelf';
      item.repo = repo;
      item.entry = entry;
      return item;
    });
  }

  _stashGroup(repo) {
    const stashes = new vscode.TreeItem('Git Stashes (git stash)', vscode.TreeItemCollapsibleState.Collapsed);
    stashes.kind = 'stashes';
    stashes.repo = repo;
    stashes.iconPath = new vscode.ThemeIcon('git-stash');
    return stashes;
  }
}

module.exports = { ShelfTreeProvider };
