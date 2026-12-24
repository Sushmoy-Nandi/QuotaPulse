'use strict';

const NETWORK_OR_UNC_PATH_RE = /^(?:\\\\|\/\/)/;
const EXECUTABLE_OR_BUNDLE_DIR_RE = /\.(?:app|workflow|action|pkg|mpkg|prefpane|kext|plugin|bundle|command|tool|scpt|applescript|terminal|exe|bat|cmd|ps1|lnk|url)$/i;
const WINDOWS_CLSID_FOLDER_RE = /\.\{[0-9a-f-]{32,}\}|::\{[0-9a-f-]{32,}\}/i;

function isUnsafeRevealPath(targetPath) {
  if (typeof targetPath !== 'string') return true;
  const trimmed = targetPath.trim();
  if (!trimmed || trimmed.includes('\0') || /[\r\n]/.test(trimmed)) return true;
  return NETWORK_OR_UNC_PATH_RE.test(trimmed);
}

function shouldRevealDirInParentFolder(dirPath) {
  const cleaned = String(dirPath || '').trim().replace(/[\\/]+$/, '');
  if (!cleaned) return false;
  return EXECUTABLE_OR_BUNDLE_DIR_RE.test(cleaned) || WINDOWS_CLSID_FOLDER_RE.test(cleaned);
}

function normalizeClientId(value) {
  return String(value || '').trim().toLowerCase();
}

function valuesOf(value) {
  const resolved = typeof value === 'function' ? value() : value;
  if (typeof resolved === 'string') return resolved.split(',');
  if (resolved && typeof resolved[Symbol.iterator] === 'function') return [...resolved];
  return [];
}

function clientSet(value) {
  return new Set(valuesOf(value).map(normalizeClientId).filter(Boolean));
}

function createClientSourceIpcHandlers(options = {}) {
  const knownClients = () => clientSet(options.knownClients);
  const trackedClients = () => clientSet(options.trackedClients);
  const visibleDiagnosticRoots = options.visibleDiagnosticRoots || (() => ({}));
  const clientDiagnosticRoots = options.clientDiagnosticRoots || (() => ({}));
  const canRunRescan = options.canRunRescan || (() => true);
  const revealFile = options.showItemInFolder || (() => {});
  const revealSyncLock = options.revealClientSyncLock || (() => false);
  const revealDirectory = options.openPath || (async () => 'unavailable');
  const rescan = options.rescanClient || (async () => false);
  const repairSyncLock = options.repairClientSyncLock || (async () => ({ ok: false, code: 'unavailable' }));

  function canInspectClient(clientId) {
    return knownClients().has(normalizeClientId(clientId));
  }

  function canRescanClient(clientId) {
    const client = normalizeClientId(clientId);
    return Boolean(client) && canInspectClient(client) && trackedClients().has(client);
  }

  function clientSources(clientId) {
    const client = normalizeClientId(clientId);
    if (!canInspectClient(client)) return null;
    try {
      const seen = new Set();
      const all = (visibleDiagnosticRoots(client)[client] || [])
        .filter((root) => {
          const key = `${root.id}\0${root.dir}`;
          return !seen.has(key) && seen.add(key);
        })
        .map((root) => ({
          id: root.id,
          dir: root.dir,
          exists: root.exists === true,
          ...(root.custom === true ? { custom: true } : {})
        }));
      const custom = all.filter((root) => root.custom === true).slice(0, 32);
      const sources = all.length <= 32
        ? all
        : [
            ...all.filter((root) => root.custom !== true).slice(0, 32 - custom.length),
            ...custom
          ];
      return { sources, omittedCount: all.length - sources.length };
    } catch (_) {
      return null;
    }
  }

  async function revealClientSource(clientId) {
    const client = normalizeClientId(clientId);
    if (!canInspectClient(client)) return false;
    try {
      const roots = clientDiagnosticRoots(client)[client] || [];
      const target = roots.find((root) => root.exists);
      if (!target) return false;
      // An exact-file source would otherwise be handed to openPath, which opens
      // the file in whatever app claims .db/.jsonl. Select it in its folder
      // instead — the user asked where the data lives, not to open it.
      if (target.sourcePath) {
        if (isUnsafeRevealPath(target.sourcePath)) return false;
        revealFile(target.sourcePath);
        return true;
      }
      if (isUnsafeRevealPath(target.dir)) return false;
      // macOS bundle directories (.app/.workflow/.pkg/...) and Windows CLSID shell
      // folders can launch code when passed to shell.openPath; select them in
      // their parent folder instead of executing them.
      if (shouldRevealDirInParentFolder(target.dir)) {
        revealFile(target.dir);
        return true;
      }
      return await revealDirectory(target.dir) === '';
    } catch (_) {
      return false;
    }
  }

  function revealClientSyncLock(clientId) {
    const client = normalizeClientId(clientId);
    if (client !== 'antigravity' || !canInspectClient(client)) return false;
    try {
      return revealSyncLock(client) === true;
    } catch (_) {
      return false;
    }
  }

  async function rescanClient(clientId) {
    const client = normalizeClientId(clientId);
    if (!canRescanClient(client) || !canRunRescan()) return false;
    try {
      return await rescan(client) === true;
    } catch (error) {
      options.onRescanError?.(error);
      return false;
    }
  }

  async function repairClientSyncLock(clientId) {
    const client = normalizeClientId(clientId);
    if (client !== 'antigravity' || !canRescanClient(client) || !canRunRescan()) {
      return { ok: false, code: 'unavailable' };
    }
    try {
      const repairResult = await repairSyncLock(client);
      if (repairResult?.ok !== true) {
        const allowed = new Set(['owner-active', 'unsafe-lock', 'repair-failed']);
        return {
          ok: false,
          code: allowed.has(repairResult?.code) ? repairResult.code : 'repair-failed'
        };
      }
      const rescanned = await rescan(client) === true;
      if (rescanned) {
        return {
          ok: true,
          code: repairResult.code === 'not-found' ? 'rescanned' : 'repaired'
        };
      }
      return {
        ok: false,
        code: repairResult.code === 'repaired' ? 'repaired-rescan-failed' : 'rescan-failed'
      };
    } catch (error) {
      options.onRescanError?.(error);
      return { ok: false, code: 'repair-failed' };
    }
  }

  return {
    canInspectClient,
    canRescanClient,
    clientSources,
    repairClientSyncLock,
    revealClientSyncLock,
    revealClientSource,
    rescanClient
  };
}

module.exports = { createClientSourceIpcHandlers, normalizeClientId };
