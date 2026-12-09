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
  constructor(message, { code, stdout, stderr, args, cwd } = {}) {
    super(message);
    this.name = 'GitError';
    this.code = code;
    this.stdout = stdout || '';
    this.stderr = stderr || '';
    this.args = args || [];
    this.cwd = cwd || '';
  }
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

  if (opts.stdin !== undefined) {
    return new Promise((resolve, reject) => {
      const child = spawn(gitBin, fullArgs, { cwd, env, windowsHide: true });
      const outChunks = [];
      const errChunks = [];
      child.stdout.on('data', (d) => outChunks.push(d));
      child.stderr.on('data', (d) => errChunks.push(d));
      child.on('error', (err) => {
        logConsole(`ERR git ${args.join(' ')} (${cwd}): ${err.message}`);
        reject(new GitError(err.message, { code: err.code, args, cwd }));
      });
      child.on('close', (code) => {
        const stdout = Buffer.concat(outChunks).toString('utf8');
        const stderr = Buffer.concat(errChunks).toString('utf8');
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
    execFile(gitBin, fullArgs, { cwd, env, maxBuffer, windowsHide: true }, (err, stdout, stderr) => {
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
};
