'use strict';

// Local Read-Only MCP Server (JSON-RPC 2.0 over stdio) for AI Coding Agents.
// Lets Antigravity, Claude Code, Codex, Cursor, and OpenCode query live quota,
// rotation plans, clock strategy, today's usage, and budget safety before
// launching heavy tasks. Zero external dependencies; never exposes secrets.

const { appVersion } = require('./appVersion');
const { buildClockStrategy } = require('./clockOptimizer');
const { LIMIT_PROVIDER_LABELS } = require('./limits/providers');
const {
  buildResetTimeline,
  buildRotationPlan,
  findBestAccountPerProvider
} = require('./notifications/advisors');

const SUPPORTED_PROTOCOL_VERSION = '2024-11-05';

const MCP_TOOLS = Object.freeze([
  {
    name: 'get_quota_status',
    description: 'Get live AI quota remaining percentages, reset times, and best available account per provider (Antigravity, Codex, Claude, Cursor, etc.). Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: {
          type: 'string',
          description: 'Optional provider filter (e.g. "antigravity", "codex", "claude").'
        }
      }
    }
  },
  {
    name: 'get_rotation_plan',
    description: 'Compute a Zero-Downtime Rotation Plan across connected AI accounts so long tasks know when to switch or pause.',
    inputSchema: {
      type: 'object',
      properties: {
        horizonHours: { type: 'number', description: 'Planning horizon in hours (8, 12, or 24). Default 12.' },
        intensity: { type: 'string', enum: ['light', 'normal', 'heavy'], description: 'Expected coding intensity. Default normal.' }
      }
    }
  },
  {
    name: 'get_clock_strategy',
    description: 'Compute optimal staggered 5-hour rolling window prime times for a workday to maximize daily usable quota cycles.',
    inputSchema: {
      type: 'object',
      properties: {
        workStartHour: { type: 'number', description: 'Workday start hour (0-24, e.g. 10 for 10 AM).' },
        workEndHour: { type: 'number', description: 'Workday end hour (0-24, e.g. 24 for midnight, 2 for 2 AM).' },
        windowHours: { type: 'number', description: 'Rolling window duration in hours (default 5).' }
      }
    }
  },
  {
    name: 'get_today_usage',
    description: 'Get today\'s local token usage, API-equivalent cost, cache hit rate, and top tools/models.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'check_budget_safety',
    description: 'Advise an AI agent whether it is safe to run a light, medium, or heavy multi-step task right now or if it should throttle, compact, or recommend switching accounts.',
    inputSchema: {
      type: 'object',
      properties: {
        taskSize: { type: 'string', enum: ['light', 'medium', 'heavy'], description: 'Estimated weight of the next operation.' },
        provider: { type: 'string', description: 'Optional active provider id (e.g. "antigravity", "codex", "claude").' },
        modelFamily: { type: 'string', description: 'Optional model family ("gemini", "claude", "gpt").' }
      }
    }
  }
]);

function providerTitle(id) {
  const key = String(id || '').trim().toLowerCase();
  return LIMIT_PROVIDER_LABELS[key] || key || 'Provider';
}

function sanitizeAccountDisplay(row) {
  return String(row?.accountLabel || row?.accountName || row?.accountEmail || 'Account').trim();
}

function extractWindowPercent(win) {
  const used = Number(win?.usedPercent);
  if (win?.usedPercent !== null && win?.usedPercent !== undefined && Number.isFinite(used)) {
    const clamped = Math.max(0, Math.min(100, Math.round(used * 10) / 10));
    return { usedPercent: clamped, remainingPercent: Math.round((100 - clamped) * 10) / 10 };
  }
  return { usedPercent: null, remainingPercent: null };
}

function summarizeQuotaStatus(stats, { provider = '', nowMs = Date.now(), timeZone = '' } = {}) {
  const filter = String(provider || '').trim().toLowerCase();
  const rows = (Array.isArray(stats?.limits?.providers) ? stats.limits.providers : [])
    .filter((row) => row && row.status === 'ok' && (!filter || String(row.provider || '').toLowerCase() === filter));

  const accounts = rows.map((row) => ({
    provider: String(row.provider || '').toLowerCase(),
    providerLabel: providerTitle(row.provider),
    account: sanitizeAccountDisplay(row),
    plan: String(row.planLabel || row.accountLabel || '').trim(),
    windows: (Array.isArray(row.windows) ? row.windows : [])
      .filter((w) => w && w.boundaryKind !== 'expiry' && w.metric !== 'credits')
      .map((w) => {
        const pct = extractWindowPercent(w);
        return {
          kind: String(w.kind || ''),
          label: String(w.label || w.kind || 'Quota'),
          remainingPercent: pct.remainingPercent,
          usedPercent: pct.usedPercent,
          resetsAt: w.resetsAt || null
        };
      })
  }));

  const bestPerProvider = findBestAccountPerProvider(stats?.limits || { providers: [] });
  const upcomingResets = buildResetTimeline(stats?.limits || { providers: [] }, { nowMs, horizonHours: 24, timeZone }).slice(0, 6);

  return {
    checkedAt: new Date(nowMs).toISOString(),
    accountCount: accounts.length,
    accounts,
    bestPerProvider,
    upcomingResets
  };
}

function evaluateBudgetSafety(stats, { taskSize = 'medium', provider = '', modelFamily = '', nowMs = Date.now() } = {}) {
  const size = ['light', 'medium', 'heavy'].includes(String(taskSize).toLowerCase())
    ? String(taskSize).toLowerCase()
    : 'medium';
  const requiredHeadroom = size === 'heavy' ? 30 : (size === 'medium' ? 15 : 5);
  const filterProvider = String(provider || '').trim().toLowerCase();
  const family = String(modelFamily || '').trim().toLowerCase();

  const rows = (Array.isArray(stats?.limits?.providers) ? stats.limits.providers : [])
    .filter((row) => row && row.status === 'ok' && (!filterProvider || String(row.provider || '').toLowerCase() === filterProvider));

  const scored = [];
  for (const row of rows) {
    const windows = (Array.isArray(row.windows) ? row.windows : [])
      .filter((w) => w && w.boundaryKind !== 'expiry' && w.metric !== 'credits');
    const matched = family
      ? windows.filter((w) => {
          const lbl = String(w.label || '').toLowerCase();
          if (family.includes('gemini')) return lbl.includes('gemini');
          if (family.includes('claude') || family.includes('gpt')) return lbl.includes('claude') || lbl.includes('gpt');
          return true;
        })
      : windows;
    const pool = matched.length > 0 ? matched : windows;
    const remainings = pool
      .map((w) => extractWindowPercent(w).remainingPercent)
      .filter((n) => n !== null);
    if (remainings.length === 0) continue;
    const minRemaining = Math.min(...remainings);
    scored.push({
      provider: String(row.provider || '').toLowerCase(),
      providerLabel: providerTitle(row.provider),
      account: sanitizeAccountDisplay(row),
      minRemainingPercent: minRemaining,
      resetsAt: pool.map((w) => w.resetsAt).filter(Boolean).sort()[0] || null
    });
  }

  scored.sort((a, b) => b.minRemainingPercent - a.minRemainingPercent);
  const best = scored[0] || null;
  const lowest = scored.at(-1) || null;

  let verdict = 'proceed';
  let guidance = 'Healthy quota available; safe to run task normally.';

  if (!best) {
    verdict = 'unknown';
    guidance = 'No live quota windows found in QuotaPulse cache; proceed with normal caution.';
  } else if (best.minRemainingPercent < requiredHeadroom) {
    verdict = 'throttle_or_wait';
    guidance = `Tightest available headroom is ${best.minRemainingPercent}% (need ~${requiredHeadroom}% for a ${size} task). Compact context, use a lighter model, or wait for the next reset${best.resetsAt ? ` (${best.resetsAt})` : ''}.`;
  } else if (lowest && lowest !== best && lowest.minRemainingPercent < requiredHeadroom) {
    verdict = 'switch_recommended';
    guidance = `One account is low (${lowest.account}: ${lowest.minRemainingPercent}% left). Best account for this ${size} task is ${best.providerLabel} (${best.account}, ${best.minRemainingPercent}% left).`;
  }

  return {
    checkedAt: new Date(nowMs).toISOString(),
    taskSize: size,
    requiredHeadroomPercent: requiredHeadroom,
    verdict,
    guidance,
    recommendedAccount: best,
    candidates: scored
  };
}

function summarizeTodayUsage(stats, nowMs = Date.now()) {
  const today = stats?.periods?.today || {};
  const cacheRead = Number(today.cacheRead || today.cachedTokens || 0);
  const input = Number(today.input || 0);
  const cacheHitPercent = (input + cacheRead) > 0
    ? Math.round((cacheRead / (input + cacheRead)) * 100)
    : 0;
  return {
    checkedAt: new Date(nowMs).toISOString(),
    totalTokens: Number(today.totalTokens || 0),
    costUsd: Number(today.costUsd || 0),
    cacheHitPercent,
    byClient: (Array.isArray(today.byClient) ? today.byClient : []).slice(0, 8).map((c) => ({
      client: c.client,
      totalTokens: Number(c.totalTokens || 0),
      costUsd: Number(c.costUsd || 0)
    })),
    byModel: (Array.isArray(today.byModel) ? today.byModel : []).slice(0, 8).map((m) => ({
      model: m.model,
      totalTokens: Number(m.totalTokens || 0),
      costUsd: Number(m.costUsd || 0)
    }))
  };
}

function createMcpHandler({ resolveStats, now = Date.now } = {}) {
  if (typeof resolveStats !== 'function') {
    throw new TypeError('resolveStats function is required');
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const id = Object.hasOwn(msg, 'id') ? msg.id : undefined;
    const method = String(msg.method || '');
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    // Notifications (no id) require no response
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }

    if (method === 'initialize') {
      const requested = typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
        ? params.protocolVersion.trim()
        : SUPPORTED_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requested,
          capabilities: { tools: {} },
          serverInfo: {
            name: 'quotapulse-mcp',
            version: appVersion()
          }
        }
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    }

    if (method === 'tools/call') {
      const name = String(params.name || '').trim();
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const nowMs = now();
      let resolved;
      try {
        resolved = await resolveStats();
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Failed to read QuotaPulse stats: ${err?.message || err}` }]
          }
        };
      }
      const stats = resolved?.stats || { periods: {}, limits: { providers: [] } };
      const timeZone = resolved?.timeZone || '';

      let data;
      if (name === 'get_quota_status') {
        data = summarizeQuotaStatus(stats, { provider: args.provider, nowMs, timeZone });
      } else if (name === 'get_rotation_plan') {
        data = buildRotationPlan(stats.limits || { providers: [] }, {
          nowMs,
          horizonHours: args.horizonHours,
          intensity: args.intensity,
          timeZone
        });
      } else if (name === 'get_clock_strategy') {
        data = buildClockStrategy(stats.limits || { providers: [] }, {
          nowMs,
          workStartHour: args.workStartHour,
          workEndHour: args.workEndHour,
          windowHours: args.windowHours,
          timeZone
        });
      } else if (name === 'get_today_usage') {
        data = summarizeTodayUsage(stats, nowMs);
      } else if (name === 'check_budget_safety') {
        data = evaluateBudgetSafety(stats, {
          taskSize: args.taskSize,
          provider: args.provider,
          modelFamily: args.modelFamily,
          nowMs
        });
      } else {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown tool: ${name}` }
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          structuredContent: data
        }
      };
    }

    if (id === undefined) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    };
  }

  return { handleMessage };
}

function startStdioMcpServer({ resolveStats, stdin = process.stdin, stdout = process.stdout, now = Date.now } = {}) {
  const { handleMessage } = createMcpHandler({ resolveStats, now });
  let buffer = Buffer.alloc(0);
  let framingMode = 'auto'; // 'lsp' (Content-Length) or 'ndjson'

  const writeResponse = (response) => {
    if (!response) return;
    const json = JSON.stringify(response);
    if (framingMode === 'lsp') {
      const len = Buffer.byteLength(json, 'utf8');
      stdout.write(`Content-Length: ${len}\r\n\r\n${json}`);
    } else {
      stdout.write(`${json}\n`);
    }
  };

  let chain = Promise.resolve();
  const dispatchRaw = (text) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    chain = chain.then(async () => {
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (_) {
        writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      const res = await handleMessage(msg);
      writeResponse(res);
    }).catch(() => {});
  };

  const drainBuffer = () => {
    while (buffer.length > 0) {
      const preview = buffer.slice(0, 64).toString('utf8');
      if (framingMode === 'lsp' || /^Content-Length:/i.test(preview.trimStart())) {
        framingMode = 'lsp';
        const headerEnd = buffer.indexOf('\r\n\r\n');
        const sepLen = headerEnd >= 0 ? 4 : 2;
        const idx = headerEnd >= 0 ? headerEnd : buffer.indexOf('\n\n');
        if (idx < 0) return;
        const headerText = buffer.slice(0, idx).toString('utf8');
        const match = headerText.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          buffer = buffer.slice(idx + sepLen);
          continue;
        }
        const contentLen = Number(match[1]);
        const bodyStart = idx + sepLen;
        if (buffer.length < bodyStart + contentLen) return;
        const body = buffer.slice(bodyStart, bodyStart + contentLen).toString('utf8');
        buffer = buffer.slice(bodyStart + contentLen);
        dispatchRaw(body);
      } else {
        framingMode = 'ndjson';
        const nl = buffer.indexOf('\n');
        if (nl < 0) return;
        const line = buffer.slice(0, nl).toString('utf8');
        buffer = buffer.slice(nl + 1);
        dispatchRaw(line);
      }
    }
  };

  stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);
    drainBuffer();
  });

  return {
    stop: () => {
      stdin.removeAllListeners('data');
    }
  };
}

function mcpClientConfigSnippet(command = 'quotapulse') {
  return JSON.stringify({
    mcpServers: {
      quotapulse: {
        command,
        args: ['mcp']
      }
    }
  }, null, 2);
}

module.exports = {
  MCP_TOOLS,
  SUPPORTED_PROTOCOL_VERSION,
  createMcpHandler,
  evaluateBudgetSafety,
  mcpClientConfigSnippet,
  startStdioMcpServer,
  summarizeQuotaStatus,
  summarizeTodayUsage
};
