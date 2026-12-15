'use strict';

const path = require('path');
const vscode = require('vscode');
const { getNonce, shortSha } = require('../util');
const { runGit } = require('../git/cli');
const { makeBlobUri } = require('./blobProvider');
const { buildDirectoryTree } = require('./logModel');

async function buildCompareModel(repo, leftRef, rightRef) {
  const [left, right, files] = await Promise.all([
    repo.getLog({ branch: leftRef, text: '', maxCount: 300, graph: false, range: `${rightRef}..${leftRef}` }),
    repo.getLog({ branch: rightRef, text: '', maxCount: 300, graph: false, range: `${leftRef}..${rightRef}` }),
    repo.getDiffBetweenRefs(leftRef, rightRef),
  ]);
  return { leftRef, rightRef, left, right, files, fileTree: buildDirectoryTree(files) };
}

async function openCompareView(repo, leftRef, rightRef, versions = false) {
  const panel = vscode.window.createWebviewPanel('ideaGit.compare', `Compare ${shortSha(leftRef) || leftRef} ↔ ${shortSha(rightRef) || rightRef}`, vscode.ViewColumn.Active, { enableScripts: true });
  let model = await buildCompareModel(repo, leftRef, rightRef);
  const render = () => {
    const nonce = getNonce();
    const serialize = (value) => JSON.stringify(value).replace(/</g, '\\u003c');
    panel.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><style>body{font:12px var(--vscode-font-family);color:var(--vscode-foreground)}button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;padding:5px 12px;margin:8px}.wrap{display:grid;grid-template-columns:1fr 1fr 1fr;height:calc(100vh - 42px)}section{overflow:auto;border-right:1px solid var(--vscode-panel-border);padding:8px}.commit,.file{padding:5px;cursor:pointer}.commit:hover,.file:hover{background:var(--vscode-list-hoverBackground)}.meta{color:var(--vscode-descriptionForeground);font-size:11px}h2{font-size:13px}</style></head><body><button id="swap">Swap Branches</button><span id="refs"></span><div class="wrap"><section id="left"></section><section id="right"></section><section id="files"></section></div><script nonce="${nonce}">
    const vscode=acquireVsCodeApi();let model=${serialize({ ...model, fileTree: undefined })};function text(tag,content,cls){const e=document.createElement(tag);e.textContent=content;if(cls)e.className=cls;return e}function commits(id,items,title){const el=document.getElementById(id);el.appendChild(text('h2',title+' ('+items.length+')'));for(const c of items){const row=text('div',c.subject,'commit');row.title=c.sha;row.appendChild(text('div',c.sha.slice(0,8)+' · '+c.authorName,'meta'));el.appendChild(row)}}commits('left',model.left,'Only in '+model.leftRef);commits('right',model.right,'Only in '+model.rightRef);const files=document.getElementById('files');files.appendChild(text('h2','Changed Files ('+model.files.length+')'));for(const f of model.files){const row=text('div','['+f.status+'] '+f.path,'file');row.onclick=()=>vscode.postMessage({type:'diff',file:f});files.appendChild(row)}document.getElementById('swap').onclick=()=>vscode.postMessage({type:'swap'});
    </script></body></html>`;
  };
  panel.webview.onDidReceiveMessage(async (msg) => {
    if (msg.type === 'swap') { [leftRef, rightRef] = [rightRef, leftRef]; model = await buildCompareModel(repo, leftRef, rightRef); render(); }
    if (msg.type === 'diff') await vscode.commands.executeCommand('vscode.diff', makeBlobUri(repo.root, leftRef, msg.file.origPath || msg.file.path), makeBlobUri(repo.root, rightRef, msg.file.path), `${path.basename(msg.file.path)} (${leftRef} ↔ ${rightRef})`);
  });
  render();
}

module.exports = { buildCompareModel, openCompareView };
