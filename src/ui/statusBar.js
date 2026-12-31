'use strict';

const vscode = require('vscode');
const { getConfig } = require('../util');
const { t } = require('../i18n');

class IdeaStatusBar {
  constructor(ctx) {
    this.ctx = ctx;
    this.branchItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.branchItem.command = 'ideaGit.branchesPopup';

    this.syncItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
    this.syncItem.command = 'ideaGit.updateProject';

    this.opItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 98);
    this.opItem.command = 'ideaGit.operationMenu';

    this.update();
  }

  update() {
    const show = getConfig('showStatusBar', true);
    const repo = this.ctx.activeRepo;
    if (!show || !repo) {
      this.branchItem.hide();
      this.syncItem.hide();
      this.opItem.hide();
      return;
    }

    const st = repo.state;
    const br = st.branch || '(no branch)';
    const arrows = [];
    if (st.behind > 0) arrows.push(`↓${st.behind}`);
    if (st.ahead > 0) arrows.push(`↑${st.ahead}`);
    const suffix = arrows.length ? ` ${arrows.join(' ')}` : '';
    const repoPrefix = this.ctx.repos.length > 1 ? `${repo.displayName || repo.name}: ` : '';

    this.branchItem.text = `$(git-branch) ${repoPrefix}${br}${suffix}`;
    this.branchItem.tooltip = t('statusBranchTooltip', {
      branch: br,
      upstream: st.upstream ? ` → ${st.upstream}` : '',
      root: repo.root,
    });
    this.branchItem.show();

    this.syncItem.text = `$(cloud-download)`;
    this.syncItem.tooltip = 'Update Project (Ctrl+T)';
    this.syncItem.show();

    if (st.operation && st.operation !== 'none') {
      const labels = {
        rebase: t('opRebaseLabel'),
        merge: t('opMergeLabel'),
        'cherry-pick': t('opCherryPickLabel'),
        revert: t('opRevertLabel'),
        bisect: t('opBisectLabel'),
      };
      this.opItem.command = 'ideaGit.operationMenu';
      this.opItem.text = `$(sync~spin) ${labels[st.operation] || st.operation}`;
      this.opItem.tooltip = t('opTooltip');
      this.opItem.show();
    } else if (st.conflictedCount > 0) {
      this.opItem.text = `$(warning) ${t('conflictBadge', { n: st.conflictedCount })}`;
      this.opItem.command = 'ideaGit.resolveConflicts';
      this.opItem.tooltip = t('conflictTooltip');
      this.opItem.show();
    } else {
      this.opItem.command = 'ideaGit.operationMenu';
      this.opItem.hide();
    }
  }

  dispose() {
    this.branchItem.dispose();
    this.syncItem.dispose();
    this.opItem.dispose();
  }
}

module.exports = {
  IdeaStatusBar,
};
