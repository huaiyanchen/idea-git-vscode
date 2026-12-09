'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { runGit } = require('./cli');

/**
 * Run a non-interactive scripted `git rebase -i` using a temporary Node helper
 * as GIT_SEQUENCE_EDITOR (and optionally GIT_EDITOR for rewording).
 * Works cleanly on Linux, macOS, and Windows without hanging on interactive TTY.
 */
async function runScriptedRebase(cwd, baseRef, planLines, options = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'idea-git-rebase-'));
  const planFile = path.join(tmpDir, 'plan.txt');
  const seqScript = path.join(tmpDir, 'seq-editor.js');
  const msgFile = path.join(tmpDir, 'msg.txt');
  const msgScript = path.join(tmpDir, 'msg-editor.js');

  fs.writeFileSync(planFile, planLines.join('\n') + '\n', 'utf8');
  fs.writeFileSync(
    seqScript,
    `#!/usr/bin/env node\nconst fs = require('fs');\nfs.copyFileSync(${JSON.stringify(planFile)}, process.argv[2]);\n`,
    { encoding: 'utf8', mode: 0o755 }
  );

  const env = {
    GIT_SEQUENCE_EDITOR: `${JSON.stringify(process.execPath)} ${JSON.stringify(seqScript)}`,
  };

  if (options.commitMessage !== undefined) {
    fs.writeFileSync(msgFile, options.commitMessage + '\n', 'utf8');
    fs.writeFileSync(
      msgScript,
      `#!/usr/bin/env node\nconst fs = require('fs');\nfs.copyFileSync(${JSON.stringify(msgFile)}, process.argv[2]);\n`,
      { encoding: 'utf8', mode: 0o755 }
    );
    env.GIT_EDITOR = `${JSON.stringify(process.execPath)} ${JSON.stringify(msgScript)}`;
  } else {
    env.GIT_EDITOR = 'true';
  }

  const args = ['rebase', '-i'];
  if (options.autostash) args.push('--autostash');
  if (options.autosquash) args.push('--autosquash');
  if (options.rebaseMerges) args.push('--rebase-merges');
  if (baseRef === '--root') args.push('--root');
  else args.push(baseRef);

  try {
    return await runGit(cwd, args, { env });
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
}

module.exports = {
  runScriptedRebase,
};
