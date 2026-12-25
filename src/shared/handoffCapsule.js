'use strict';

// 1-Click Switch Handoff Capsule — packages active Git workspace context +
// QuotaPulse alternate-account recommendation into a strictly sanitized,
// ready-to-paste continuation prompt when switching accounts/tools mid-task.

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { LIMIT_PROVIDER_LABELS } = require('./limits/providers');
const { findBestAccountPerProvider } = require('./notifications/advisors');

const GIT_TIMEOUT_MS = 3500;
const MAX_DIFF_CHARS = 3500;
const MAX_CHANGED_FILES = 30;

// Files that must NEVER be included in diff previews or handoff summaries.
const SENSITIVE_FILE_RE = /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|.*\.(?:pem|key|p12|pfx|jks|kdbx)|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|(?:credentials|secrets?|tokens?|auth|keychain)[^\\/]*\.(?:json|ya?ml|toml|txt|ini|conf)|\.npmrc|\.netrc|\.pypirc)$/i;

// Inline secret value patterns scrubbed from diff lines before clipboard copy.
const SECRET_VALUE_PATTERNS = [
  /(GOCSPX-[A-Za-z0-9_-]{16,})/g,
  /(sk-[A-Za-z0-9_-]{20,})/g,
  /(gh[pousr]_[A-Za-z0-9]{20,})/g,
  /(xox[baprs]-[A-Za-z0-9-]{12,})/g,
  /(Bearer\s+[A-Za-z0-9._~+/=-]{16,})/gi,
  /((?:api[_-]?key|secret|token|password|passwd|private[_-]?key|webhook[_-]?url)\s*[:=]\s*['"]?)([^\s'",;]{8,})/gi
];

function isSensitiveFilePath(filePath) {
  const norm = String(filePath || '').trim();
  if (!norm) return true;
  return SENSITIVE_FILE_RE.test(norm);
}

function scrubSecrets(text) {
  let out = String(text || '');
  for (const re of SECRET_VALUE_PATTERNS) {
    out = out.replace(re, (full, p1, p2) => {
      if (p2 !== undefined) return `${p1}[REDACTED]`;
      if (/^Bearer\s+/i.test(full)) return 'Bearer [REDACTED]';
      return '[REDACTED]';
    });
  }
  return out;
}

function runGit(args, cwd, execFn = execFileSync) {
  try {
    return String(execFn('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })).trimEnd();
  } catch (_) {
    return '';
  }
}

function parseStatusPorcelain(raw) {
  const files = [];
  for (const line of String(raw || '').split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    const status = line.slice(0, 2).trim() || 'M';
    let filePath = line.slice(3).trim();
    const arrow = filePath.indexOf(' -> ');
    if (arrow >= 0) filePath = filePath.slice(arrow + 4).trim();
    filePath = filePath.replace(/^"|"$/g, '');
    if (!filePath) continue;
    files.push({ status, path: filePath, sensitive: isSensitiveFilePath(filePath) });
  }
  return files;
}

function providerDisplayLabel(providerId) {
  const key = String(providerId || '').trim().toLowerCase();
  return LIMIT_PROVIDER_LABELS[key] || (key ? key.charAt(0).toUpperCase() + key.slice(1) : 'Account');
}

function summarizeQuotaHandoff(limits) {
  const providers = Array.isArray(limits?.providers) ? limits.providers : [];
  const bestMap = findBestAccountPerProvider(limits || { providers: [] });
  const candidates = Object.entries(bestMap || {})
    .filter(([, entry]) => entry && typeof entry.remainingPercent === 'number')
    .map(([provider, entry]) => ({
      ...entry,
      provider,
      providerLabel: providerDisplayLabel(provider)
    }));

  // Also include healthy single-account providers so switching from a drained
  // multi-account provider can recommend a fresh single-account tool (e.g. Codex).
  for (const row of providers) {
    if (!row || row.status !== 'ok') continue;
    const provider = String(row.provider || '').trim().toLowerCase();
    if (!provider || Object.prototype.hasOwnProperty.call(bestMap || {}, provider)) continue;
    const eligible = (Array.isArray(row.windows) ? row.windows : [])
      .filter((w) => w && w.boundaryKind !== 'expiry' && w.metric !== 'credits')
      .map((w) => {
        const used = Number(w.usedPercent);
        const rem = Number(w.remainingPercent);
        if (Number.isFinite(rem)) return Math.max(0, Math.min(100, rem));
        if (Number.isFinite(used)) return Math.max(0, Math.min(100, 100 - used));
        return null;
      })
      .filter((v) => v !== null);
    if (eligible.length === 0) continue;
    const remainingPercent = Math.round(Math.min(...eligible) * 100) / 100;
    candidates.push({
      provider,
      providerLabel: providerDisplayLabel(provider),
      accountKey: String(row.accountKey || '').trim(),
      accountDisplay: row.accountEmail || row.accountLabel || row.accountName || 'Default',
      remainingPercent
    });
  }

  candidates.sort((a, b) => b.remainingPercent - a.remainingPercent);

  const lowAccounts = [];
  for (const row of providers) {
    if (!row || row.status !== 'ok') continue;
    for (const win of Array.isArray(row.windows) ? row.windows : []) {
      const used = Number(win?.usedPercent);
      if (Number.isFinite(used) && used >= 80 && win.boundaryKind !== 'expiry' && win.metric !== 'credits') {
        lowAccounts.push({
          provider: row.provider,
          account: row.accountEmail || row.accountLabel || row.accountName || 'Account',
          window: win.label || win.kind || 'Quota',
          remainingPercent: Math.max(0, Math.round((100 - used) * 10) / 10)
        });
      }
    }
  }

  return {
    recommendedNext: candidates[0] || null,
    lowAccounts: lowAccounts.slice(0, 4)
  };
}

function buildHandoffCapsule({
  cwd = process.cwd(),
  limits = null,
  taskNote = '',
  includeDiff = true,
  execFn = execFileSync,
  nowMs = Date.now()
} = {}) {
  const resolvedCwd = path.resolve(String(cwd || process.cwd()));
  const repoRoot = runGit(['rev-parse', '--show-toplevel'], resolvedCwd, execFn);
  const isGitRepo = Boolean(repoRoot);
  const workdir = isGitRepo ? repoRoot : resolvedCwd;
  const repoName = path.basename(workdir);

  let branch = '';
  let recentCommits = [];
  let changedFiles = [];
  let diffStat = '';
  let diffPreview = '';
  let omittedSensitiveCount = 0;

  if (isGitRepo) {
    branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], workdir, execFn) || 'HEAD';
    const logRaw = runGit(['log', '-n', '5', '--pretty=format:%h %s (%ar)'], workdir, execFn);
    recentCommits = logRaw ? logRaw.split(/\r?\n/).filter(Boolean).map(scrubSecrets) : [];

    const statusRaw = runGit(['status', '--porcelain=v1'], workdir, execFn);
    const parsedFiles = parseStatusPorcelain(statusRaw);
    omittedSensitiveCount = parsedFiles.filter((f) => f.sensitive).length;
    changedFiles = parsedFiles.filter((f) => !f.sensitive).slice(0, MAX_CHANGED_FILES);

    const safePaths = changedFiles.filter((f) => f.status !== '??').map((f) => f.path);
    if (safePaths.length > 0) {
      diffStat = scrubSecrets(runGit(['diff', 'HEAD', '--stat', '--', ...safePaths], workdir, execFn));
      if (includeDiff) {
        const rawDiff = runGit(['diff', 'HEAD', '-U2', '--', ...safePaths], workdir, execFn);
        const scrubbed = scrubSecrets(rawDiff);
        diffPreview = scrubbed.length > MAX_DIFF_CHARS
          ? `${scrubbed.slice(0, MAX_DIFF_CHARS)}\n... [truncated ${scrubbed.length - MAX_DIFF_CHARS} chars]`
          : scrubbed;
      }
    }
  }

  const quota = summarizeQuotaHandoff(limits);
  const lines = [
    '# Seamless Account-Switch Handoff (via QuotaPulse)',
    '',
    'I am continuing an active coding task after switching AI accounts/tools. Please pick up directly from the current workspace state without re-doing finished work.',
    ''
  ];

  if (taskNote && String(taskNote).trim()) {
    lines.push(`**Current Goal / Note:** ${scrubSecrets(String(taskNote).trim())}`, '');
  }

  lines.push(`- **Workspace:** \`${repoName}\`${isGitRepo ? ` (branch: \`${branch}\`)` : ' (non-git directory)'}`);
  lines.push(`- **Captured at:** ${new Date(nowMs).toISOString()}`);

  if (quota.recommendedNext) {
    lines.push(`- **Recommended target account:** ${quota.recommendedNext.providerLabel || quota.recommendedNext.provider} (${quota.recommendedNext.accountDisplay} · ${Math.round(quota.recommendedNext.remainingPercent)}% left)`);
  }
  if (quota.lowAccounts.length > 0) {
    const lowSummary = quota.lowAccounts.map((l) => `${l.provider}/${l.window}: ${l.remainingPercent}% left`).join(', ');
    lines.push(`- **Switched from low quota:** ${lowSummary}`);
  }

  if (recentCommits.length > 0) {
    lines.push('', '## Recent Commits');
    for (const c of recentCommits) lines.push(`- ${c}`);
  }

  if (changedFiles.length > 0) {
    lines.push('', '## Uncommitted Working Tree Files');
    for (const f of changedFiles) lines.push(`- \`[${f.status}]\` \`${f.path}\``);
    if (omittedSensitiveCount > 0) {
      lines.push(`- _(${omittedSensitiveCount} sensitive/env file(s) intentionally excluded by QuotaPulse)_`);
    }
  } else if (isGitRepo) {
    lines.push('', '## Working Tree', '- Clean working tree (no uncommitted edits).');
  }

  if (diffStat) {
    lines.push('', '## Diff Summary', '```text', diffStat, '```');
  }

  if (diffPreview) {
    lines.push('', '## Bounded Diff Preview (Sanitized)', '```diff', diffPreview, '```');
  }

  lines.push(
    '',
    '## Next Steps',
    '1. Review the uncommitted changes and recent commits above.',
    '2. Verify tests/lint for the modified files and continue the remaining work cleanly.'
  );

  const prompt = lines.join('\n');

  return {
    ok: true,
    isGitRepo,
    workspace: repoName,
    workdir,
    branch,
    changedFileCount: changedFiles.length,
    omittedSensitiveCount,
    recentCommitCount: recentCommits.length,
    quota,
    prompt
  };
}

module.exports = {
  MAX_DIFF_CHARS,
  buildHandoffCapsule,
  isSensitiveFilePath,
  scrubSecrets
};
