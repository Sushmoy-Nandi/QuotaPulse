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

test('upstream GitHub app updates are disabled in main and removed from renderer UI', () => {
  const provider = sourceBetween('async function checkAppUpdateProvider', 'function deriveAppUpdateState');
  const derive = sourceBetween('function deriveAppUpdateState', 'function restoreDismissedAppUpdate');

  assert.match(provider, /errorKind:\s*'disabled'/);
  assert.doesNotMatch(provider, /checkLatestRelease|autoUpdater\.checkForUpdates/);
  assert.match(derive, /latest:\s*null/);
  assert.match(derive, /hasUpdate:\s*false/);
  assert.match(derive, /showUpdateNotice:\s*false/);
  assert.doesNotMatch(main, /maybeRunBackgroundUpdateCheck|startAppUpdateBackgroundChecks/);
  assert.doesNotMatch(html, /app-update-settings|id="appUpdatePill"|id="appUpdatePopover"|id="appUpdateCheckButton"|id="appUpdateViewReleaseButton"/);
  assert.doesNotMatch(renderer, /getAppUpdateState\(\)|onAppUpdatePush/);
});

test('automatic updates default to false', () => {
  const defaults = sourceBetween('function defaultSettings', 'function normalizeCollectionMode');
  assert.match(defaults, /automaticAppUpdates: false/);
});
