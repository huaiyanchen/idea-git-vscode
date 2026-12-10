'use strict';

const path = require('path');
const { getConfig } = require('../util');
const { getLocale } = require('../i18n');

const MAX_DIFF_CHARS = 12000;

function buildPrompt(diffText, fileList, lang) {
  const isZh = lang === 'zh';
  const langRule = isZh
    ? '请使用简体中文编写提交说明（类型前缀保持英文 Conventional Commits，如 feat/fix/refactor/docs/chore/style/test）。'
    : 'Write the commit message in concise English using Conventional Commits format (feat/fix/refactor/docs/chore/style/test).';

  const summaryFiles = fileList.map((f) => `- [${f.status || 'M'}] ${f.relPath || f.path}`).join('\n');
  const trimmedDiff = (diffText || '').slice(0, MAX_DIFF_CHARS);

  return [
    'You are an expert software engineer generating a Git commit message from a diff.',
    langRule,
    'Rules:',
    '1. First line: `<type>(<optional-scope>): <concise summary>` (<= 72 chars).',
    '2. If there are multiple distinct changes, add a blank line followed by 2-4 brief bullet points.',
    '3. Output ONLY the commit message text without markdown code fences or explanations.',
    '',
    'Changed files:',
    summaryFiles || '(none)',
    '',
    'Diff:',
    trimmedDiff || '(no diff content — likely newly added untracked files)',
  ].join('\n');
}

function cleanModelOutput(raw) {
  let s = String(raw || '').trim();
  // Strip wrapping markdown fences if a model included them
  s = s.replace(/^```(?:text|gitcommit|markdown)?\s*\n?/i, '').replace(/\n?```\s*$/, '').trim();
  return s;
}

/**
 * Tier 1: User-configured OpenAI-compatible HTTP endpoint (works with OpenAI, DeepSeek, Qwen, Ollama, SiliconFlow, etc.)
 */
async function tryCustomApi(prompt) {
  const endpoint = String(getConfig('ai.endpoint', '') || '').trim();
  const apiKey = String(getConfig('ai.apiKey', '') || '').trim();
  const model = String(getConfig('ai.model', 'gpt-4o-mini') || 'gpt-4o-mini').trim();
  if (!endpoint || !apiKey) return null;

  const url = endpoint.endsWith('/chat/completions')
    ? endpoint
    : `${endpoint.replace(/\/+$/, '')}/chat/completions`;

  const controller = new AbortController();
  const timeoutMs = 25000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: 'You write clean, accurate Git commit messages.' },
          { role: 'user', content: prompt },
        ],
      }),
    });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`AI API request timed out after ${timeoutMs / 1000}s`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`AI API (${res.status}): ${errBody.slice(0, 160)}`);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  return content ? { message: cleanModelOutput(content), source: `API (${model})` } : null;
}

/**
 * Tier 2: VS Code built-in Language Model API (Copilot / Qoder / compatible IDE models — zero config!)
 */
async function tryVscodeLm(prompt) {
  let vscode;
  try {
    vscode = require('vscode');
  } catch {
    return null;
  }
  if (!vscode?.lm || typeof vscode.lm.selectChatModels !== 'function') return null;

  const models = await vscode.lm.selectChatModels({});
  if (!models || !models.length) return null;

  const model = models[0];
  const reqMsg = vscode.LanguageModelChatMessage?.User
    ? [vscode.LanguageModelChatMessage.User(prompt)]
    : [{ role: 'user', content: prompt }];

  const response = await model.sendRequest(reqMsg, {});
  let text = '';
  for await (const chunk of response.text) {
    text += chunk;
  }
  return text.trim() ? { message: cleanModelOutput(text), source: `IDE LM (${model.name || model.id || 'default'})` } : null;
}

/**
 * Tier 3: Zero-network local heuristic Conventional Commit generator from diff & file metadata.
 */
function generateHeuristicCommitMessage(fileList, diffText, lang) {
  const isZh = lang === 'zh';
  const files = (fileList || []).map((f) => ({
    path: f.relPath || f.path || '',
    status: f.untracked ? 'A' : (f.status || 'M'),
  }));

  if (!files.length) {
    return isZh ? 'chore: 更新工作区改动' : 'chore: update workspace changes';
  }

  // Infer Conventional Commit type
  const allPaths = files.map((f) => f.path.toLowerCase());
  const diffLower = String(diffText || '').toLowerCase();
  let type = 'chore';
  if (allPaths.every((p) => p.endsWith('.md') || p.startsWith('docs/'))) type = 'docs';
  else if (allPaths.every((p) => p.includes('test') || p.endsWith('.spec.js') || p.endsWith('.test.js'))) type = 'test';
  else if (allPaths.every((p) => p.endsWith('.css') || p.endsWith('.scss') || p.endsWith('.less'))) type = 'style';
  else if (/\bfix\b|\bbug\b|\berror\b|\bnull\b|\bundefined\b/.test(diffLower)) type = 'fix';
  else if (files.some((f) => f.status === 'A')) type = 'feat';
  else if (files.some((f) => f.status === 'R')) type = 'refactor';
  else type = 'feat';

  // Infer scope from common top directory
  const dirs = Array.from(
    new Set(
      files
        .map((f) => {
          const segs = f.path.split('/').filter(Boolean);
          if (segs.length >= 2) return segs[0] === 'src' ? segs[1] : segs[0];
          return '';
        })
        .filter(Boolean)
    )
  );
  const scope = dirs.length === 1 ? `(${dirs[0]})` : '';

  const added = files.filter((f) => f.status === 'A');
  const modified = files.filter((f) => f.status === 'M' || f.status === 'R');
  const deleted = files.filter((f) => f.status === 'D');

  const names = (arr) => arr.slice(0, 3).map((f) => path.basename(f.path)).join(', ') + (arr.length > 3 ? ` +${arr.length - 3}` : '');

  let subject = '';
  if (isZh) {
    const parts = [];
    if (added.length) parts.push(`新增 ${names(added)}`);
    if (modified.length) parts.push(`更新 ${names(modified)}`);
    if (deleted.length) parts.push(`移除 ${names(deleted)}`);
    subject = `${type}${scope}: ${parts.join('，')}`;
  } else {
    const parts = [];
    if (added.length) parts.push(`add ${names(added)}`);
    if (modified.length) parts.push(`update ${names(modified)}`);
    if (deleted.length) parts.push(`remove ${names(deleted)}`);
    subject = `${type}${scope}: ${parts.join(', ')}`;
  }

  if (files.length <= 2) return subject;

  const bullets = files.slice(0, 6).map((f) => `- [${f.status}] ${f.path}`);
  if (files.length > 6) bullets.push(isZh ? `- 以及其余 ${files.length - 6} 个文件` : `- and ${files.length - 6} more files`);
  return `${subject}\n\n${bullets.join('\n')}`;
}

async function generateCommitMessage(fileList, diffText) {
  const cfgLang = String(getConfig('ai.language', 'auto') || 'auto').toLowerCase();
  const lang = cfgLang === 'auto' ? getLocale() : (cfgLang.startsWith('zh') ? 'zh' : 'en');
  const prompt = buildPrompt(diffText, fileList, lang);

  // 1. Custom OpenAI-compatible API
  const fromApi = await tryCustomApi(prompt);
  if (fromApi) return fromApi;

  // 2. VS Code built-in Language Model API
  try {
    const fromLm = await tryVscodeLm(prompt);
    if (fromLm) return fromLm;
  } catch {
    // Fall through gracefully if user declines LM consent or no model is ready
  }

  // 3. Local heuristic summarizer fallback
  return {
    message: generateHeuristicCommitMessage(fileList, diffText, lang),
    source: 'local',
  };
}

module.exports = {
  generateCommitMessage,
  generateHeuristicCommitMessage,
  buildPrompt,
  cleanModelOutput,
};
