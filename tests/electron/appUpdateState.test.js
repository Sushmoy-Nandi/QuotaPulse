'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const main = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'main.js'), 'utf8');
const renderer = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'renderer', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'renderer', 'index.html'), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = main.indexOf(startMarker);
  const end = main.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `${startMarker} should exist`);
  assert.notEqual(end, -1, `${endMarker} should exist after ${startMarker}`);
  return main.slice(start, end);
}

test('QuotaPulse GitHub app updates are wired in main and exposed in renderer UI', () => {
  const provider = sourceBetween('async function checkAppUpdateProvider', 'function deriveAppUpdateState');
  const derive = sourceBetween('function deriveAppUpdateState', 'function startAppUpdateBackgroundChecks');

  assert.match(provider, /autoUpdater\.checkForUpdates\(\)/);
  assert.match(provider, /checkLatestRelease\(app\.getVersion\(\)\)/);
  assert.match(derive, /deriveAppUpdateAvailability\(/);
  assert.match(main, /startAppUpdateBackgroundChecks\(\)/);
  assert.doesNotMatch(main, /Javis603|javis-ai\.com/);
  assert.match(html, /app-update-settings/);
  assert.match(html, /id="appUpdatePill"/);
  assert.match(html, /id="appUpdatePopover"/);
  assert.match(html, /id="appUpdateCheckButton"/);
  assert.match(html, /id="appUpdateViewReleaseButton"/);
  assert.match(renderer, /getAppUpdateState\?\.\(\)/);
  assert.match(renderer, /onAppUpdatePush\?\.\(/);
});

test('automatic updates default to false', () => {
  const defaults = sourceBetween('function defaultSettings', 'function normalizeCollectionMode');
  assert.match(defaults, /automaticAppUpdates: false/);
});
