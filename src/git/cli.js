'use strict';

const { execFile, spawn } = require('child_process');
const { getConfig } = require('../util');

let outputChannel = null;

function setOutputChannel(ch) {
  outputChannel = ch;
}

function logConsole(line) {
  if (outputChannel) {
    outputChannel.appendLine(`[${new Date().toISOString().slice(11, 19)}] ${line}`);
  }
}

class GitError extends Error {
  constructor(message, { code, stdout, stderr, args, cwd, timedOut } = {}) {
    super(message);
    this.name = 'GitError';
    this.code = code;
    this.stdout = stdout || '';
    this.stderr = stderr || '';
    this.args = args || [];
    this.cwd = cwd || '';
    this.timedOut = Boolean(timedOut);
  }
}

const READ_TIMEOUT_MS = 30000;
const SLOW_READ_TIMEOUT_MS = 120000;
const WRITE_TIMEOUT_MS = 300000;
const NETWORK_TIMEOUT_MS = 1800000;
const WRITE_COMMANDS = new Set([
  'commit', 'push', 'pull', 'fetch', 'merge', 'rebase', 'cherry-pick', 'revert',
  'reset', 'checkout', 'clone', 'am', 'apply', 'stash', 'worktree', 'remote',
]);
/** Commands that walk the whole history and can be slow on a large repository. */
const SLOW_READ_COMMANDS = new Set(['blame', 'log', 'shortlog', 'diff', 'grep']);
/** Commands that wait for the network and must not be killed while transferring. */
const NETWORK_COMMANDS = new Set(['fetch', 'push', 'pull', 'clone', 'remote']);

/** Default timeout of a git invocation, based on the sub command. */
function defaultTimeoutFor(args) {
  const sub = Array.isArray(args) ? args.find((a) => !String(a).startsWith('-')) : '';
  const command = String(sub || '').toLowerCase();
  if (NETWORK_COMMANDS.has(command)) return NETWORK_TIMEOUT_MS;
  if (SLOW_READ_COMMANDS.has(command)) return SLOW_READ_TIMEOUT_MS;
  return WRITE_COMMANDS.has(command) ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS;
}

/**
 * Run tasks with a bounded concurrency.
 *
 * Git process startup is expensive on Windows, so a project with many
 * repositories must not spawn every `git` process at once.
 */
async function mapWithPool(items, worker, limit = 4) {
  const list = Array.from(items || []);
  const size = Math.max(1, Number(limit) || 1);
  const results = new Array(list.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(size, list.length) }, async () => {
    while (cursor < list.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(list[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

function buildEnv(extraEnv) {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    LC_ALL: 'C',
    LANG: 'C',
    ...(extraEnv || {}),
  };
}

/**
 * Run a git command via execFile without shell interpolation.
 */
function runGit(cwd, args, opts = {}) {
  const gitBin = opts.gitPath || getConfig('gitPath', 'git') || 'git';
  const fullArgs = [
    '-c', 'core.quotepath=false',
    '-c', 'color.ui=false',
    ...args,
  ];
  const maxBuffer = opts.maxBuffer || 32 * 1024 * 1024;
  const env = buildEnv(opts.env);
  const timeout = opts.timeout === undefined ? defaultTimeoutFor(args) : opts.timeout;

  if (opts.stdin !== undefined) {
    return new Promise((resolve, reject) => {
      const child = spawn(gitBin, fullArgs, { cwd, env, windowsHide: true });
      const outChunks = [];
      const errChunks = [];
      let timer = null;
      let timedOut = false;
      const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
      if (timeout > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, timeout);
        if (typeof timer.unref === 'function') timer.unref();
      }
      child.stdout.on('data', (d) => outChunks.push(d));
      child.stderr.on('data', (d) => errChunks.push(d));
      child.on('error', (err) => {
        clearTimer();
        logConsole(`ERR git ${args.join(' ')} (${cwd}): ${err.message}`);
        reject(new GitError(err.message, { code: err.code, args, cwd }));
      });
      child.on('close', (code) => {
        clearTimer();
        const stdout = Buffer.concat(outChunks).toString('utf8');
        const stderr = Buffer.concat(errChunks).toString('utf8');
        if (timedOut) {
          logConsole(`TIMEOUT git ${args.join(' ')} (${cwd}) after ${timeout}ms`);
          reject(new GitError(`git ${args.join(' ')} timed out after ${timeout}ms`, {
            code: 'ETIMEDOUT', stdout, stderr, args, cwd, timedOut: true,
          }));
          return;
        }
        if (code !== 0 && !opts.allowNonZero) {
          logConsole(`FAIL (${code}) git ${args.join(' ')}\n${stderr.trim()}`);
          reject(new GitError((stderr || stdout || `git exited ${code}`).trim(), { code, stdout, stderr, args, cwd }));
          return;
        }
        resolve({ code, stdout, stderr });
      });
      if (opts.stdin) child.stdin.write(opts.stdin);
      child.stdin.end();
    });
  }

  return new Promise((resolve, reject) => {
    execFile(gitBin, fullArgs, { cwd, env, maxBuffer, windowsHide: true, timeout: timeout > 0 ? timeout : undefined }, (err, stdout, stderr) => {
      const timedOut = Boolean(err && (err.killed || err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM'));
      if (timedOut) {
        logConsole(`TIMEOUT git ${args.join(' ')} (${cwd}) after ${timeout}ms`);
        reject(new GitError(`git ${args.join(' ')} timed out after ${timeout}ms`, {
          code: 'ETIMEDOUT',
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          args,
          cwd,
          timedOut: true,
        }));
        return;
      }
      if (err && !opts.allowNonZero) {
        logConsole(`FAIL (${err.code}) git ${args.join(' ')}\n${String(stderr || '').trim()}`);
        reject(new GitError((stderr || err.message || 'git command failed').trim(), {
          code: err.code,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          args,
          cwd,
        }));
        return;
      }
      resolve({
        code: err ? err.code : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

module.exports = {
  runGit,
  GitError,
  setOutputChannel,
  logConsole,
  mapWithPool,
  READ_TIMEOUT_MS,
  SLOW_READ_TIMEOUT_MS,
  WRITE_TIMEOUT_MS,
  NETWORK_TIMEOUT_MS,
  defaultTimeoutFor,
};
