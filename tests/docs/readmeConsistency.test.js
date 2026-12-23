'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const rootDir = path.join(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(rootDir, file), 'utf8');

test('README documents QuotaPulse branding, repository links, screenshots, and cross-platform downloads', () => {
  const readme = read('README.md');
  assert.match(readme, /<h1>QuotaPulse<\/h1>/);
  assert.match(readme, /https:\/\/github\.com\/Sushmoy-Nandi\/QuotaPulse/);
  assert.doesNotMatch(readme, /Javis603|javis-ai\.com/);
  assert.match(readme, /QuotaPulse-Setup-/);
  assert.match(readme, /AppImage/);
  assert.match(readme, /\.dmg/);
  assert.match(readme, /Telegram/);

  for (const relPath of [
    '.github/assets/quotapulse-logo.png',
    'docs/screenshots/widget-home-dark.png',
    'docs/screenshots/widget-home-light.png',
    'docs/screenshots/widget-limits-dark.png',
    'docs/screenshots/widget-settings-notif-dark.png',
    'docs/screenshots/dashboard-overview-dark.png',
    'docs/screenshots/dashboard-overview-light.png',
    'docs/screenshots/dashboard-trends-dark.png'
  ]) {
    assert.ok(fs.existsSync(path.join(rootDir, relPath)), `missing README asset: ${relPath}`);
  }
});
