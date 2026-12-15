'use strict';

const path = require('path');
const vscode = require('vscode');
const { getNonce, shortSha } = require('../util');
const { getMessages } = require('../i18n');
const { makeBlobUri } = require('./blobProvider');
const { buildDirectoryTree } = require('./logModel');

/**
 * Build the comparison model for two refs: commits that only exist on either
 * side plus the aggregated list of changed files.
 */
async function buildCompareModel(repo, leftRef, rightRef) {
  const [left, right, files] = await Promise.all([
    repo.getLog({ branch: rightRef, maxCount: 300, graph: false, range: `${rightRef}..${leftRef}` }),
    repo.getLog({ branch: leftRef, maxCount: 300, graph: false, range: `${leftRef}..${rightRef}` }),
    repo.getDiffBetweenRefs(leftRef, rightRef),
  ]);
  return { leftRef, rightRef, left, right, files, fileTree: buildDirectoryTree(files) };
}

function renderCompareHtml(nonce, model, messages) {
  const serialize = (value) => JSON.stringify(value).replace(/</g, '\\u003c');
  const payload = serialize({ ...model, fileTree: undefined });
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><style>body{font:12px var(--vscode-font-family);color:var(--vscode-foreground)}button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;padding:5px 12px;margin:8px;cursor:pointer}.wrap{display:grid;grid-template-columns:1fr 1fr 1fr;height:calc(100vh - 42px)}section{overflow:auto;border-right:1px solid var(--vscode-panel-border);padding:8px}.commit,.file{padding:5px;cursor:pointer}.commit:hover,.file:hover{background:var(--vscode-list-hoverBackground)}.meta{color:var(--vscode-descriptionForeground);font-size:11px}.dir{padding:4px;color:var(--vscode-descriptionForeground)}h2{font-size:13px}</style></head><body><button id="swap"></button><span id="refs"></span><div class="wrap"><section id="left"></section><section id="right"></section><section id="files"></section></div><script nonce="${nonce}">
  const vscode=acquireVsCodeApi();const model=${payload};const msg=${serialize(messages)};
  function text(tag,content,cls){const e=document.createElement(tag);e.textContent=content;if(cls)e.className=cls;return e}
  function commits(id,items,title){const el=document.getElementById(id);el.appendChild(text('h2',title+' ('+items.length+')'));for(const c of items){const row=text('div',c.subject,'commit');row.title=c.sha;row.appendChild(text('div',c.sha.slice(0,8)+' · '+c.authorName,'meta'));el.appendChild(row)}}
  function renderTree(node,container,depth){for(const dir of node.children){const row=text('div','▾ '+dir.label,'dir');row.style.paddingLeft=(depth*12)+'px';container.appendChild(row);renderTree(dir,container,depth+1)}for(const f of node.files){const row=text('div','['+f.status+'] '+f.path,'file');row.style.paddingLeft=(depth*12)+'px';row.onclick=()=>vscode.postMessage({type:'diff',file:f});container.appendChild(row)}}
  commits('left',model.left,msg.compareOnlyIn.replace('{ref}',model.leftRef));
  commits('right',model.right,msg.compareOnlyIn.replace('{ref}',model.rightRef));
  document.getElementById('swap').textContent=msg.compareSwapBranches;
  document.getElementById('refs').textContent=model.leftRef+' ↔ '+model.rightRef;
  const files=document.getElementById('files');files.appendChild(text('h2',msg.compareChangedFiles+' ('+model.files.length+')'));
  renderTree(model.fileTree||{children:[],files:[]},files,0);
  document.getElementById('swap').onclick=()=>vscode.postMessage({type:'swap'});
  </script></body></html>`;
}

async function openCompareView(repo, leftRef, rightRef) {
  const panel = vscode.window.createWebviewPanel('ideaGit.compare', `Compare ${shortSha(leftRef) || leftRef} ↔ ${shortSha(rightRef) || rightRef}`, vscode.ViewColumn.Active, { enableScripts: true });
  let currentLeft = leftRef;
  let currentRight = rightRef;
  let model = await buildCompareModel(repo, currentLeft, currentRight);

  const render = () => {
    panel.title = `Compare ${shortSha(currentLeft) || currentLeft} ↔ ${shortSha(currentRight) || currentRight}`;
    panel.webview.html = renderCompareHtml(getNonce(), model, getMessages());
  };

  panel.webview.onDidReceiveMessage(async (msg) => {
    try {
      if (msg.type === 'swap') {
        [currentLeft, currentRight] = [currentRight, currentLeft];
        model = await buildCompareModel(repo, currentLeft, currentRight);
        render();
        return;
      }
      if (msg.type === 'diff') {
        await vscode.commands.executeCommand(
          'vscode.diff',
          makeBlobUri(repo.root, currentLeft, msg.file.origPath || msg.file.path),
          makeBlobUri(repo.root, currentRight, msg.file.path),
          `${path.basename(msg.file.path)} (${currentLeft} ↔ ${currentRight})`
        );
      }
    } catch (err) {
      vscode.window.showErrorMessage(`IDEA Git: ${err?.message || err}`);
    }
  });

  render();
  return panel;
}

module.exports = { buildCompareModel, openCompareView, renderCompareHtml };
