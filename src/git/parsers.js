'use strict';

/**
 * Pure parser functions for git CLI outputs (zero vscode dependency).
 */

function parseStatusPorcelainV2(raw) {
  const result = {
    branch: '',
    headOid: '',
    upstream: '',
    ahead: 0,
    behind: 0,
    detached: false,
    entries: [],
  };
  if (!raw) return result;
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('# ')) {
      const rest = line.slice(2);
      if (rest.startsWith('branch.oid ')) {
        const oid = rest.slice(11).trim();
        result.headOid = oid === '(initial)' ? '' : oid;
      } else if (rest.startsWith('branch.head ')) {
        const head = rest.slice(12).trim();
        if (head === '(detached)') {
          result.detached = true;
          result.branch = '(detached)';
        } else {
          result.branch = head;
        }
      } else if (rest.startsWith('branch.upstream ')) {
        result.upstream = rest.slice(16).trim();
      } else if (rest.startsWith('branch.ab ')) {
        const m = rest.match(/\+(\d+)\s+-(\d+)/);
        if (m) {
          result.ahead = Number(m[1]);
          result.behind = Number(m[2]);
        }
      }
      continue;
    }

    if (line.startsWith('1 ')) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const parts = line.split(' ');
      const xy = parts[1];
      const x = xy[0];
      const y = xy[1];
      const filePath = parts.slice(8).join(' ');
      result.entries.push({
        path: filePath,
        origPath: null,
        x,
        y,
        status: deriveStatus(x, y),
        staged: x !== '.',
        unstaged: y !== '.',
        untracked: false,
        ignored: false,
        conflicted: false,
      });
    } else if (line.startsWith('2 ')) {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\t<origPath>
      const tabIdx = line.indexOf('\t');
      const left = tabIdx >= 0 ? line.slice(0, tabIdx) : line;
      const origPath = tabIdx >= 0 ? line.slice(tabIdx + 1) : null;
      const parts = left.split(' ');
      const xy = parts[1];
      const x = xy[0];
      const y = xy[1];
      const filePath = parts.slice(9).join(' ');
      result.entries.push({
        path: filePath,
        origPath,
        x,
        y,
        status: x === 'R' || y === 'R' ? 'R' : deriveStatus(x, y),
        staged: x !== '.',
        unstaged: y !== '.',
        untracked: false,
        ignored: false,
        conflicted: false,
      });
    } else if (line.startsWith('u ')) {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const parts = line.split(' ');
      const xy = parts[1];
      const filePath = parts.slice(10).join(' ');
      result.entries.push({
        path: filePath,
        origPath: null,
        x: xy[0],
        y: xy[1],
        status: 'U',
        staged: false,
        unstaged: true,
        untracked: false,
        ignored: false,
        conflicted: true,
      });
    } else if (line.startsWith('? ')) {
      const filePath = line.slice(2);
      result.entries.push({
        path: filePath,
        origPath: null,
        x: '?',
        y: '?',
        status: '?',
        staged: false,
        unstaged: false,
        untracked: true,
        ignored: false,
        conflicted: false,
      });
    } else if (line.startsWith('! ')) {
      const filePath = line.slice(2);
      result.entries.push({
        path: filePath,
        origPath: null,
        x: '!',
        y: '!',
        status: '!',
        staged: false,
        unstaged: false,
        untracked: false,
        ignored: true,
        conflicted: false,
      });
    }
  }
  return result;
}

function deriveStatus(x, y) {
  if (x === 'D' || y === 'D') return 'D';
  if (x === 'A' || y === 'A') return 'A';
  if (x === 'R' || y === 'R') return 'R';
  if (x === 'C' || y === 'C') return 'C';
  return 'M';
}

const LOG_SEP = '\x1f';
const LOG_REC = '\x1e';

/**
 * Parse git log output produced with:
 * --format=%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%D%x1f%s
 * Works both with and without --graph!
 */
function parseLogWithGraph(raw) {
  if (!raw) return [];
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const commits = [];
  for (const line of lines) {
    if (!line) continue;
    const recIdx = line.indexOf(LOG_REC);
    if (recIdx === -1) {
      // Pure graph connector line between commits
      if (commits.length > 0 && /^[\s|*\\/_\-]+$/.test(line)) {
        commits[commits.length - 1].graphExtra.push(line);
      }
      continue;
    }
    const graphPrefix = line.slice(0, recIdx);
    const fields = line.slice(recIdx + 1).split(LOG_SEP);
    if (fields.length < 10) continue;
    const [sha, parentsRaw, authorName, authorEmail, authorDate, committerName, committerEmail, commitDate, refsRaw, subject] = fields;
    const parents = parentsRaw ? parentsRaw.trim().split(/\s+/).filter(Boolean) : [];
    const refs = parseDecorations(refsRaw);
    commits.push({
      sha: sha.trim(),
      parents,
      isMerge: parents.length > 1,
      authorName,
      authorEmail,
      authorDate,
      committerName,
      committerEmail,
      commitDate,
      differentCommitter: authorName !== committerName || authorEmail !== committerEmail,
      refs,
      subject,
      graph: graphPrefix,
      graphExtra: [],
    });
  }
  return commits;
}

function parseDecorations(raw) {
  if (!raw || !raw.trim()) return [];
  const out = [];
  for (const token of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (token.startsWith('HEAD -> ')) {
      const name = token.slice(8).trim();
      out.push({ type: 'head', name, label: `HEAD → ${name}` });
    } else if (token === 'HEAD') {
      out.push({ type: 'head', name: 'HEAD', label: 'HEAD' });
    } else if (token.startsWith('tag: ')) {
      const name = token.slice(5).trim();
      out.push({ type: 'tag', name, label: name });
    } else if (token.includes('/')) {
      out.push({ type: 'remote', name: token, label: token });
    } else {
      out.push({ type: 'local', name: token, label: token });
    }
  }
  return out;
}

/**
 * Parse git for-each-ref output:
 * %(refname)%x1f%(refname:short)%x1f%(objectname)%x1f%(upstream:short)%x1f%(upstream:track)%x1f%(HEAD)%x1f%(committerdate:iso-strict)%x1f%(subject)
 */
function parseRefs(raw) {
  const local = [];
  const remote = [];
  const tags = [];
  if (!raw) return { local, remote, tags };

  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    if (!line) continue;
    const parts = line.split(LOG_SEP);
    if (parts.length < 6) continue;
    const [fullName, shortName, sha, upstream, track, headFlag, date, subject] = parts;
    if (shortName.endsWith('/HEAD')) continue;

    let ahead = 0;
    let behind = 0;
    let gone = false;
    if (track) {
      const ma = track.match(/ahead (\d+)/);
      const mb = track.match(/behind (\d+)/);
      if (ma) ahead = Number(ma[1]);
      if (mb) behind = Number(mb[1]);
      if (track.includes('gone')) gone = true;
    }

    const item = {
      fullName,
      name: shortName,
      sha,
      upstream: upstream || '',
      ahead,
      behind,
      gone,
      isCurrent: headFlag === '*',
      date: date || '',
      subject: subject || '',
    };

    if (fullName.startsWith('refs/heads/')) {
      item.kind = 'local';
      local.push(item);
    } else if (fullName.startsWith('refs/remotes/')) {
      item.kind = 'remote';
      const slash = shortName.indexOf('/');
      item.remote = slash > 0 ? shortName.slice(0, slash) : '';
      remote.push(item);
    } else if (fullName.startsWith('refs/tags/')) {
      item.kind = 'tag';
      tags.push(item);
    }
  }
  return { local, remote, tags };
}

function parseStashList(raw) {
  if (!raw) return [];
  const list = [];
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    if (!line) continue;
    const parts = line.split(LOG_SEP);
    if (parts.length < 4) continue;
    const [ref, sha, date, message] = parts;
    const m = ref.match(/stash@\{(\d+)\}/);
    list.push({
      ref,
      index: m ? Number(m[1]) : list.length,
      sha,
      date,
      message,
    });
  }
  return list;
}

/**
 * Parse git diff-tree --name-status -r output.
 */
function parseNameStatus(raw) {
  if (!raw) return [];
  const files = [];
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    if (!line.trim()) continue;
    const cols = line.split('\t');
    if (cols.length < 2) continue;
    const code = cols[0].trim();
    const status = code[0];
    if ((status === 'R' || status === 'C') && cols.length >= 3) {
      files.push({ status, origPath: cols[1], path: cols[2] });
    } else {
      files.push({ status, origPath: null, path: cols[1] });
    }
  }
  return files;
}

/**
 * Parse `git blame --line-porcelain` output into per-line annotations.
 */
function parseBlamePorcelain(raw) {
  if (!raw) return [];
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const results = [];
  const metaCache = new Map();
  let cur = null;

  for (const line of lines) {
    if (!cur) {
      const m = line.match(/^([0-9a-f]{40})\s+(\d+)\s+(\d+)(?:\s+(\d+))?$/);
      if (m) {
        const sha = m[1];
        const cached = metaCache.get(sha) || {};
        cur = {
          sha,
          origLine: Number(m[2]),
          line: Number(m[3]),
          author: cached.author || '',
          authorMail: cached.authorMail || '',
          authorTime: cached.authorTime || 0,
          summary: cached.summary || '',
          previous: cached.previous || '',
          filename: cached.filename || '',
          content: '',
        };
      }
      continue;
    }

    if (line.startsWith('\t')) {
      cur.content = line.slice(1);
      metaCache.set(cur.sha, {
        author: cur.author,
        authorMail: cur.authorMail,
        authorTime: cur.authorTime,
        summary: cur.summary,
        previous: cur.previous,
        filename: cur.filename,
      });
      results.push(cur);
      cur = null;
      continue;
    }

    if (line.startsWith('author ')) cur.author = line.slice(7);
    else if (line.startsWith('author-mail ')) cur.authorMail = line.slice(12).replace(/^<|>$/g, '');
    else if (line.startsWith('author-time ')) cur.authorTime = Number(line.slice(12)) * 1000;
    else if (line.startsWith('summary ')) cur.summary = line.slice(8);
    else if (line.startsWith('previous ')) cur.previous = line.slice(9).split(' ')[0];
    else if (line.startsWith('filename ')) cur.filename = line.slice(9);
  }
  return results;
}

/**
 * Parse unified diff into file header + selectable hunks for Partial / Chunk Commit.
 */
function parseUnifiedDiffHunks(raw) {
  if (!raw) return { header: '', hunks: [] };
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const headerLines = [];
  const hunks = [];
  let current = null;

  for (const line of lines) {
    if (line.startsWith('@@ ')) {
      if (current) hunks.push(current);
      const m = line.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/);
      current = {
        index: hunks.length,
        header: line,
        oldStart: m ? Number(m[1]) : 1,
        oldCount: m ? (m[2] !== undefined ? Number(m[2]) : 1) : 0,
        newStart: m ? Number(m[3]) : 1,
        newCount: m ? (m[4] !== undefined ? Number(m[4]) : 1) : 0,
        contextLabel: m ? m[5].trim() : '',
        lines: [line],
      };
    } else if (current) {
      if (line.startsWith('diff --git ')) break;
      current.lines.push(line);
    } else {
      headerLines.push(line);
    }
  }
  if (current) hunks.push(current);

  // Strip trailing empty line from last hunk if caused by final newline split
  if (hunks.length > 0) {
    const last = hunks[hunks.length - 1];
    while (last.lines.length > 1 && last.lines[last.lines.length - 1] === '') {
      last.lines.pop();
    }
  }

  return {
    header: headerLines.join('\n'),
    hunks,
  };
}

/**
 * Reconstruct a valid git patch from parsed header + selected hunk indices.
 */
function buildPatchFromSelectedHunks(parsed, selectedIndices) {
  const set = new Set(selectedIndices);
  const picked = parsed.hunks.filter((h) => set.has(h.index));
  if (!picked.length || !parsed.header) return '';
  return `${parsed.header}\n${picked.map((h) => h.lines.join('\n')).join('\n')}\n`;
}

/**
 * Parse `git worktree list --porcelain`.
 */
function parseWorktrees(raw) {
  if (!raw) return [];
  const blocks = raw.replace(/\r\n/g, '\n').trim().split(/\n\n+/);
  const out = [];
  for (const block of blocks) {
    const wt = { path: '', head: '', branch: '', bare: false, detached: false, locked: false };
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) wt.path = line.slice(9).trim();
      else if (line.startsWith('HEAD ')) wt.head = line.slice(5).trim();
      else if (line.startsWith('branch ')) wt.branch = line.slice(7).replace(/^refs\/heads\//, '');
      else if (line === 'bare') wt.bare = true;
      else if (line === 'detached') wt.detached = true;
      else if (line.startsWith('locked')) wt.locked = true;
    }
    if (wt.path) out.push(wt);
  }
  return out;
}

/**
 * Parse `git remote -v`.
 */
function parseRemotes(raw) {
  if (!raw) return [];
  const map = new Map();
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    const m = line.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/);
    if (!m) continue;
    const [, name, url, kind] = m;
    if (!map.has(name)) map.set(name, { name, fetchUrl: '', pushUrl: '' });
    const entry = map.get(name);
    if (kind === 'fetch') entry.fetchUrl = url;
    else entry.pushUrl = url;
  }
  return Array.from(map.values());
}

/**
 * Scan unified diff added lines for IDEA-style before-commit warnings (TODO / FIXME / debugger / conflict markers).
 */
function scanBeforeCommitIssues(diffRaw) {
  if (!diffRaw) return [];
  const issues = [];
  let curFile = '';
  for (const line of diffRaw.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('+++ b/')) {
      curFile = line.slice(6);
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    const text = line.slice(1);
    if (/^(<{7}|={7}|>{7})/.test(text)) {
      issues.push({ file: curFile, kind: 'conflict', text: text.trim() });
    } else if (/\b(TODO|FIXME)\b/.test(text)) {
      issues.push({ file: curFile, kind: 'todo', text: text.trim().slice(0, 80) });
    } else if (/\bdebugger\b|\bconsole\.log\(/.test(text)) {
      issues.push({ file: curFile, kind: 'debug', text: text.trim().slice(0, 80) });
    }
  }
  return issues;
}

module.exports = {
  LOG_SEP,
  LOG_REC,
  parseStatusPorcelainV2,
  parseLogWithGraph,
  parseDecorations,
  parseRefs,
  parseStashList,
  parseNameStatus,
  parseBlamePorcelain,
  parseUnifiedDiffHunks,
  buildPatchFromSelectedHunks,
  parseWorktrees,
  parseRemotes,
  scanBeforeCommitIssues,
};
