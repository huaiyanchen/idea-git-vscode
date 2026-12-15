'use strict';
const vscode = require('vscode');
const { renderLogHtml, LogSession } = require('../ui/logPanel');
const { getNonce } = require('../util');
class SidebarLogViewProvider {
  constructor(ctx, panelMode = false) { this.ctx=ctx;this.panelMode=panelMode;this.filter={};this.view=null; }
  resolveWebviewView(view) { this.view=view;view.webview.options={enableScripts:true};view.webview.html=renderLogHtml(getNonce(),!this.panelMode,this.ctx._loadState('ideaGit.logPanelWidths',{}));this.session=new LogSession(this.ctx,view.webview,this.ctx.repos,this.filter,!this.panelMode);view.webview.onDidReceiveMessage(msg=>this.session.handle(msg));this.refresh(); }
  setFilter(patch){this.filter={...this.filter,...patch};if(this.session)this.session.filter={...this.session.filter,...patch};this.refresh()}
  clearFilter(){this.filter={};this.setFilter({branch:'__ALL__'})}
  refresh(){if(this.session){this.session.repos=this.ctx.repos;this.session.push()}}
  _handleMessage(msg){return this.session?.handle(msg)}
}
module.exports={SidebarLogViewProvider};
