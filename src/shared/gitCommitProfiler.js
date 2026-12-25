'use strict';

// Git Commit x Token Cost Profiler — correlates local Git commit history
// (timestamps, lines added/deleted, touched files) with QuotaPulse session and
// daily token usage to estimate token/cost per commit and highlight file churn hotspots.

const { execFileSync } = require('node:child_process');
const path = require('node:path');

const GIT_TIMEOUT_MS = 4000;
const DEFAULT_COMMIT_LIMIT = 20;

function runGit(args, cwd, execFn = execFileSync) {
  try {
    return String(execFn('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })).trimEnd();
  } catch (_) {
    return '';
  }
}

function parseGitLogNumstat(raw) {
  const commits = [];
  let current = null;

  for (const line of String(raw || '').split(/\r?\n/)) {
    if (line.startsWith('QP_COMMIT|')) {
      const parts = line.split('|');
      const hash = parts[1] || '';
      const iso = parts[2] || '';
      const subject = parts.slice(3).join('|').trim();
      const tsMs = Date.parse(iso);
      current = {
        hash,
        shortHash: hash.slice(0, 7),
        timestamp: Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : iso,
        tsMs: Number.isFinite(tsMs) ? tsMs : 0,
        subject,
        insertions: 0,
        deletions: 0,
        files: []
      };
      commits.push(current);
      continue;
    }
    if (!current || !line.trim()) continue;
    const cols = line.split('\t');
    if (cols.length >= 3) {
      const ins = cols[0] === '-' ? 0 : (Number(cols[0]) || 0);
      const del = cols[1] === '-' ? 0 : (Number(cols[1]) || 0);
      const filePath = cols.slice(2).join('\t').trim();
      if (filePath) {
        current.insertions += ins;
        current.deletions += del;
        current.files.push({ path: filePath, insertions: ins, deletions: del });
      }
    }
  }

  return commits.filter((c) => c.hash && c.tsMs > 0);
}

function normalizeSessions(stats) {
  const candidates = [];
  const seen = new Set();
  const periods = [stats?.periods?.allTime, stats?.periods?.month, stats?.periods?.today];
  for (const period of periods) {
    let list = [];
    if (Array.isArray(period?.sessions)) {
      list = period.sessions;
    } else if (period?.sessions && typeof period.sessions === 'object') {
      list = Object.values(period.sessions);
    } else if (Array.isArray(period?.bySession)) {
      list = period.bySession;
    }
    for (const s of list) {
      if (!s || typeof s !== 'object') continue;
      const key = String(s.sessionId || s.id || `${s.client}:${s.lastUsedAt || s.startedAt}:${s.totalTokens}`);
      if (seen.has(key)) continue;
      seen.add(key);
      const tokens = Number(s.totalTokens || s.tokens || 0);
      const costUsd = Number(s.costUsd || s.cost || 0);
      const endMs = Date.parse(s.lastUsedAt || s.updatedAt || s.startedAt || '');
      const startMs = Date.parse(s.startedAt || s.createdAt || '') || (Number.isFinite(endMs) ? endMs - 600_000 : NaN);
      if (!Number.isFinite(endMs) || tokens <= 0) continue;
      candidates.push({
        id: key,
        client: String(s.client || '').trim(),
        project: String(s.project || s.projectName || '').trim(),
        startMs: Number.isFinite(startMs) ? startMs : endMs,
        endMs,
        tokens,
        costUsd: Number.isFinite(costUsd) ? costUsd : 0
      });
    }
  }
  return candidates;
}

function buildDailyLookup(history) {
  const map = new Map();
  for (const row of Array.isArray(history?.daily) ? history.daily : []) {
    const day = String(row?.date || '').slice(0, 10);
    if (!day) continue;
    map.set(day, {
      tokens: Number(row.tokens || row.totalTokens || 0),
      costUsd: Number(row.cost || row.costUsd || 0)
    });
  }
  return map;
}

function profileGitCommits({
  cwd = process.cwd(),
  stats = null,
  history = null,
  limit = DEFAULT_COMMIT_LIMIT,
  execFn = execFileSync
} = {}) {
  const resolvedCwd = path.resolve(String(cwd || process.cwd()));
  const repoRoot = runGit(['rev-parse', '--show-toplevel'], resolvedCwd, execFn);
  if (!repoRoot) {
    return {
      ok: false,
      isGitRepo: false,
      workspace: path.basename(resolvedCwd),
      commits: [],
      hotspots: [],
      summary: { commitCount: 0, attributedTokens: 0, attributedCostUsd: 0 }
    };
  }

  const count = Math.max(1, Math.min(50, Math.floor(Number(limit) || DEFAULT_COMMIT_LIMIT)));
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, execFn) || 'HEAD';
  const rawLog = runGit(
    ['log', `-n`, String(count), '--pretty=format:QP_COMMIT|%H|%aI|%s', '--numstat'],
    repoRoot,
    execFn
  );
  const rawCommits = parseGitLogNumstat(rawLog);
  const sessions = normalizeSessions(stats);
  const dailyMap = buildDailyLookup(history);

  // Sort oldest -> newest to define non-overlapping commit windows (prevCommit, commit]
  const chrono = [...rawCommits].sort((a, b) => a.tsMs - b.tsMs);
  const commitsPerDay = new Map();
  for (const c of chrono) {
    const day = c.timestamp.slice(0, 10);
    commitsPerDay.set(day, (commitsPerDay.get(day) || 0) + 1);
  }

  const fileChurn = new Map();
  const profiled = [];

  for (let i = 0; i < chrono.length; i += 1) {
    const c = chrono[i];
    const prevTs = i > 0 ? chrono[i - 1].tsMs : (c.tsMs - (4 * 3_600_000));
    const windowStart = Math.max(prevTs, c.tsMs - (12 * 3_600_000));
    const windowEnd = c.tsMs;
    const windowSpanMs = Math.max(60_000, windowEnd - windowStart);

    // Overlap attribution from local sessions
    let tokens = 0;
    let costUsd = 0;
    let source = 'none';
    const matchedClients = new Set();

    for (const s of sessions) {
      const sStart = Math.min(s.startMs, s.endMs);
      const sEnd = Math.max(s.startMs, s.endMs);
      const sSpan = Math.max(60_000, sEnd - sStart);
      const overlapStart = Math.max(windowStart, sStart);
      const overlapEnd = Math.min(windowEnd, sEnd);
      const directHit = (sEnd >= windowStart && sEnd <= windowEnd);
      if (overlapEnd > overlapStart) {
        const share = Math.min(1, (overlapEnd - overlapStart) / sSpan);
        tokens += s.tokens * share;
        costUsd += s.costUsd * share;
        if (s.client) matchedClients.add(s.client);
        source = 'sessions';
      } else if (directHit) {
        tokens += s.tokens;
        costUsd += s.costUsd;
        if (s.client) matchedClients.add(s.client);
        source = 'sessions';
      }
    }

    // Fallback to proportional daily history share if no session timestamps overlapped
    if (tokens === 0) {
      const day = c.timestamp.slice(0, 10);
      const dayTotals = dailyMap.get(day);
      const dayCommits = commitsPerDay.get(day) || 1;
      if (dayTotals && dayTotals.tokens > 0) {
        tokens = dayTotals.tokens / dayCommits;
        costUsd = dayTotals.costUsd / dayCommits;
        source = 'daily-estimate';
      }
    }

    const roundedTokens = Math.round(tokens);
    const roundedCost = Math.round(costUsd * 100) / 100;
    const linesChanged = Math.max(0, c.insertions + c.deletions);
    const tokensPerLine = linesChanged > 0 && roundedTokens > 0
      ? Math.round(roundedTokens / linesChanged)
      : 0;

    // Accumulate per-file churn & attributed token cost
    const totalFileLines = Math.max(1, c.files.reduce((acc, f) => acc + Math.max(1, f.insertions + f.deletions), 0));
    for (const f of c.files) {
      const weight = Math.max(1, f.insertions + f.deletions) / totalFileLines;
      const entry = fileChurn.get(f.path) || { path: f.path, touches: 0, linesChanged: 0, tokens: 0, costUsd: 0 };
      entry.touches += 1;
      entry.linesChanged += (f.insertions + f.deletions);
      entry.tokens += roundedTokens * weight;
      entry.costUsd += roundedCost * weight;
      fileChurn.set(f.path, entry);
    }

    profiled.push({
      hash: c.hash,
      shortHash: c.shortHash,
      timestamp: c.timestamp,
      subject: c.subject,
      insertions: c.insertions,
      deletions: c.deletions,
      linesChanged,
      fileCount: c.files.length,
      tokens: roundedTokens,
      costUsd: roundedCost,
      tokensPerLine,
      durationMinutes: Math.round(windowSpanMs / 60_000),
      clients: [...matchedClients],
      attribution: source
    });
  }

  profiled.reverse(); // newest first for display

  const hotspots = [...fileChurn.values()]
    .map((f) => ({
      path: f.path,
      touches: f.touches,
      linesChanged: f.linesChanged,
      tokens: Math.round(f.tokens),
      costUsd: Math.round(f.costUsd * 100) / 100
    }))
    .sort((a, b) => (b.touches !== a.touches ? b.touches - a.touches : b.tokens - a.tokens))
    .slice(0, 8);

  const attributedTokens = profiled.reduce((sum, c) => sum + c.tokens, 0);
  const attributedCostUsd = Math.round(profiled.reduce((sum, c) => sum + c.costUsd, 0) * 100) / 100;

  return {
    ok: true,
    isGitRepo: true,
    workspace: path.basename(repoRoot),
    workdir: repoRoot,
    branch,
    commits: profiled,
    hotspots,
    summary: {
      commitCount: profiled.length,
      attributedTokens,
      attributedCostUsd,
      avgTokensPerCommit: profiled.length > 0 ? Math.round(attributedTokens / profiled.length) : 0
    }
  };
}

module.exports = {
  DEFAULT_COMMIT_LIMIT,
  parseGitLogNumstat,
  profileGitCommits
};
