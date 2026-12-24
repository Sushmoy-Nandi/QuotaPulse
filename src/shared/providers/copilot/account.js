'use strict';

// GitHub Copilot limits account wiring. Leaf module: no requires.
module.exports = {
  id: 'copilot',
  fetch: 'fetchCopilotLimits',
  fields: [
    {
      key: 'copilotApiToken',
      kind: 'credential',
      storePath: ['providers', 'copilot', 'apiToken'],
      resolve: 'copilotToken'
    },
    {
      key: 'copilotEnterpriseHost',
      kind: 'setting',
      normalize: (value) => {
        const raw = String(value || '').trim().replace(/^https?:\/\//i, '').split('/')[0].replace(/^\.+|\.+$/g, '').toLowerCase();
        if (!raw || raw.includes('..') || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::(\d{1,5}))?$/.test(raw)) {
          return '';
        }
        const colonIndex = raw.lastIndexOf(':');
        if (colonIndex !== -1) {
          const port = Number(raw.slice(colonIndex + 1));
          if (!Number.isInteger(port) || port < 1 || port > 65535) return '';
        }
        return raw;
      }
    }
  ],
  // Copilot's sign-in flow owns its pending state, so there is no pendingKey.
  status: {
    credential: 'copilotApiToken',
    configuredKey: 'copilotApiTokenConfigured',
    sourceKey: 'copilotApiTokenSource'
  }
};
