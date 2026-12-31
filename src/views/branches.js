'use strict';

const vscode = require('vscode');
const { tagVersionCompare } = require('../ui/logModel');
const { t } = require('../i18n');

class BranchesTreeProvider {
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
        return this._repoGroups(this.ctx.repos[0]);
      }
      return this.ctx.repos.map((repo) => {
        const item = new vscode.TreeItem(repo.displayName || repo.name, vscode.TreeItemCollapsibleState.Expanded);
        item.description = this._repoDescription(repo);
        item.tooltip = this._repoTooltip(repo);
        item.iconPath = new vscode.ThemeIcon('repo');
        item.kind = 'repo';
        item.repo = repo;
        return item;
      });
    }

    if (element.kind === 'repo') {
      return this._repoGroups(element.repo);
    }

    const repo = element.repo;
    const refs = repo.state.refs || { local: [], remote: [], tags: [] };

    if (element.kind === 'favorites') {
      const all = [...refs.local, ...refs.remote];
      return all
        .filter((b) => this.ctx.isFavoriteBranch(repo.root, b.name))
        .map((b) => this._branchItem(repo, b));
    }
    if (element.kind === 'local') {
      return refs.local.map((b) => this._branchItem(repo, b));
    }
    if (element.kind === 'remote') {
      return refs.remote.map((b) => this._branchItem(repo, b));
    }
    if (element.kind === 'tags') {
      return refs.tags
        .slice()
        .sort((a, b) => tagVersionCompare(a.name, b.name))
        .map((t) => this._tagItem(repo, t));
    }
    if (element.kind === 'worktrees') {
      const wts = await repo.getWorktrees();
      return wts.map((wt) => {
        const item = new vscode.TreeItem(wt.branch || '(detached)', vscode.TreeItemCollapsibleState.None);
        item.description = wt.path;
        item.iconPath = new vscode.ThemeIcon('folder-library');
        item.tooltip = `Worktree: ${wt.path}\nBranch: ${wt.branch || wt.head}`;
        item.contextValue = 'ideaGit.worktree';
        item.repo = repo;
        item.worktree = wt;
        return item;
      });
    }
    return [];
  }

  _repoDescription(repo) {
    const st = repo.state || {};
    const parts = [`${st.branch || ''}${st.upstream ? ` → ${st.upstream}` : ''}`];
    const arrows = [];
    if (st.behind > 0) arrows.push(`↓${st.behind}`);
    if (st.ahead > 0) arrows.push(`↑${st.ahead}`);
    if (arrows.length) parts.push(arrows.join(' '));
    return parts.filter(Boolean).join(' · ');
  }

  _repoTooltip(repo) {
    const st = repo.state || {};
    const lines = [repo.root];
    lines.push(t('branchTooltipCurrent', { branch: st.branch || '(no branch)' }));
    if (st.upstream) lines.push(t('branchTooltipUpstream', { upstream: st.upstream }));
    lines.push(t('branchTooltipSync', { behind: st.behind || 0, ahead: st.ahead || 0 }));
    return lines.join('\n');
  }

  _repoGroups(repo) {
    const refs = repo.state.refs || { local: [], remote: [], tags: [] };
    const favCount = [...refs.local, ...refs.remote].filter((b) => this.ctx.isFavoriteBranch(repo.root, b.name)).length;
    const groups = [];

    if (favCount > 0) {
      const fav = new vscode.TreeItem(`Favorites (${favCount})`, vscode.TreeItemCollapsibleState.Expanded);
      fav.kind = 'favorites';
      fav.repo = repo;
      fav.iconPath = new vscode.ThemeIcon('star-full');
      groups.push(fav);
    }

    const local = new vscode.TreeItem(`Local (${refs.local.length})`, vscode.TreeItemCollapsibleState.Expanded);
    local.kind = 'local';
    local.repo = repo;
    local.iconPath = new vscode.ThemeIcon('git-branch');
    groups.push(local);

    const remote = new vscode.TreeItem(`Remote (${refs.remote.length})`, vscode.TreeItemCollapsibleState.Collapsed);
    remote.kind = 'remote';
    remote.repo = repo;
    remote.iconPath = new vscode.ThemeIcon('cloud');
    groups.push(remote);

    const tags = new vscode.TreeItem(`Tags (${refs.tags.length})`, vscode.TreeItemCollapsibleState.Collapsed);
    tags.kind = 'tags';
    tags.repo = repo;
    tags.iconPath = new vscode.ThemeIcon('tag');
    groups.push(tags);

    const wts = new vscode.TreeItem('Worktrees', vscode.TreeItemCollapsibleState.Collapsed);
    wts.kind = 'worktrees';
    wts.repo = repo;
    wts.iconPath = new vscode.ThemeIcon('folder-library');
    groups.push(wts);

    return groups;
  }

  _branchItem(repo, b) {
    const fav = this.ctx.isFavoriteBranch(repo.root, b.name) ? '★ ' : '';
    const badges = [];
    if (b.behind > 0) badges.push(t('branchBadgeBehind', { n: b.behind }));
    if (b.ahead > 0) badges.push(t('branchBadgeAhead', { n: b.ahead }));
    if (b.gone) badges.push(t('branchBadgeGone'));

    const label = `${fav}${b.name}`;
    const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
    item.description = [badges.join(' '), b.isCurrent ? 'HEAD' : ''].filter(Boolean).join(' · ');
    item.tooltip = `${b.name}${b.upstream ? ` → ${b.upstream}` : ''}\n${t('branchTooltipSync', { behind: b.behind, ahead: b.ahead })}\n${b.subject || ''}`;

    if (b.behind > 0) {
      item.iconPath = new vscode.ThemeIcon('cloud-download', new vscode.ThemeColor('charts.blue'));
    } else if (b.isCurrent) {
      item.iconPath = new vscode.ThemeIcon('check', new vscode.ThemeColor('charts.yellow'));
    } else if (b.kind === 'remote') {
      item.iconPath = new vscode.ThemeIcon('remote');
    } else {
      item.iconPath = new vscode.ThemeIcon('git-branch');
    }

    item.contextValue = b.isCurrent
      ? 'ideaGit.branchHead'
      : b.kind === 'remote'
        ? 'ideaGit.branchRemote'
        : 'ideaGit.branchLocal';
    item.repo = repo;
    item.branch = b;
    // IDEA habit: single click branch opens its Git Log tab
    item.command = {
      command: 'ideaGit.branchShowLog',
      title: 'Open Branch Git Log',
      arguments: [{ repo, branch: b }],
    };
    return item;
  }

  _tagItem(repo, t) {
    const item = new vscode.TreeItem(t.name, vscode.TreeItemCollapsibleState.None);
    item.description = (t.sha || '').slice(0, 7);
    item.iconPath = new vscode.ThemeIcon('tag');
    item.contextValue = 'ideaGit.tag.local';
    item.repo = repo;
    item.branch = t;
    item.command = {
      command: 'ideaGit.branchShowLog',
      title: 'Open Tag Git Log',
      arguments: [{ repo, branch: t }],
    };
    return item;
  }
}

module.exports = {
  BranchesTreeProvider,
};
