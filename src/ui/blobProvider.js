'use strict';

const vscode = require('vscode');
const { normalizeRel } = require('../util');

const SCHEME = 'idea-git';

function makeBlobUri(repoRoot, ref, relPath) {
  const cleanRel = normalizeRel(relPath);
  const q = new URLSearchParams({ root: repoRoot, ref: ref || 'HEAD', path: cleanRel });
  return vscode.Uri.parse(`${SCHEME}://blob/${encodeURIComponent(cleanRel)}?${q.toString()}`);
}

class BlobDocumentProvider {
  constructor(ctx) {
    this.ctx = ctx;
    this._onDidChange = new vscode.EventEmitter();
    this.onDidChange = this._onDidChange.event;
  }

  async provideTextDocumentContent(uri) {
    const params = new URLSearchParams(uri.query);
    const root = params.get('root');
    const ref = params.get('ref') || 'HEAD';
    const relPath = params.get('path') || '';
    const repo = this.ctx.repos.find((r) => r.root === root) || this.ctx.activeRepo;
    if (!repo || !relPath) return '';
    return repo.getBlob(ref, relPath);
  }

  refresh(uri) {
    this._onDidChange.fire(uri);
  }

  dispose() {
    this._onDidChange.dispose();
  }
}

module.exports = {
  SCHEME,
  makeBlobUri,
  BlobDocumentProvider,
};
