'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { MacUpdater } = require('electron-updater');

const rootPackage = require('../../package.json');
const {
  referencedArtifactNames,
  verifyUpdaterArtifactNames
} = require('../../scripts/verify-updater-artifact-names');
const { mergeMacUpdaterMetadata } = require('../../scripts/merge-mac-updater-metadata');
const { resolveElectronVersionOverride } = require('../../scripts/electron-builder-version');
const { MAC_APP_MIN_DARWIN_VERSION } = require('../../src/shared/macSystemRequirements');

function macUpdaterMetadata(version, arch) {
  return [
    `version: ${version}`,
    'files:',
    `  - url: QuotaPulse-${version}-${arch}.zip`,
    `    sha512: ${arch}-zip-hash`,
    '    size: 100',
    `  - url: QuotaPulse-${version}-${arch}.dmg`,
    `    sha512: ${arch}-dmg-hash`,
    '    size: 200',
    `path: QuotaPulse-${version}-${arch}.zip`,
    `sha512: ${arch}-zip-hash`,
    "releaseDate: '2026-07-21T00:00:00.000Z'",
    'releaseNotes: |',
    '  <!-- app-update-notes:en:start -->',
    '  ### Fixed',
    `  - ${arch} release notes survive metadata processing.`,
    '  <!-- app-update-notes:en:end -->',
    ''
  ].join('\n');
}

test('release artifact templates use GitHub-safe QuotaPulse names', () => {
  const patterns = [
    rootPackage.build.mac.artifactName,
    rootPackage.build.linux.artifactName,
    rootPackage.build.nsis.artifactName,
    rootPackage.build.portable.artifactName
  ];
  assert.deepEqual(patterns, [
    'QuotaPulse-${version}-${arch}.${ext}',
    'QuotaPulse-${version}.${ext}',
    'QuotaPulse-Setup-${version}.${ext}',
    'QuotaPulse-${version}.${ext}'
  ]);
  for (const pattern of patterns) assert.doesNotMatch(pattern, /\s/);
});

test('package build targets ship cross-platform QuotaPulse artifacts without external signing locks', () => {
  assert.equal(rootPackage.build.mac.forceCodeSigning, false);
  assert.equal(rootPackage.build.win.signtoolOptions, undefined);
  assert.equal(rootPackage.repository.url, 'git+https://github.com/Sushmoy-Nandi/QuotaPulse.git');
});

test('release workflow builds Windows, Linux, and macOS (arm64 + x64) artifacts', () => {
  assert.deepEqual(rootPackage.build.mac.target, ['dmg', 'zip']);
  assert.match(rootPackage.scripts['dist:mac'], /--arm64/);
  assert.match(rootPackage.scripts['dist:mac:x64'], /--x64/);

  const workflow = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(workflow, /dist_script: dist:win/);
  assert.match(workflow, /dist_script: dist:linux/);
  assert.match(workflow, /dist_script: dist:mac\b/);
  assert.match(workflow, /dist_script: dist:mac:x64/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /Javis603|SignPath/);
});

test('release workflow pins Electron only for the Linux artifact', () => {
  assert.equal(rootPackage.devDependencies.electron, '43.4.0');
  assert.match(
    rootPackage.scripts['dist:linux'],
    /^npm run ensure:tokscale -- --platform=linux-x64 && electron-builder --config scripts\/electron-builder\.config\.js --linux --x64 --publish never$/
  );
  assert.equal(resolveElectronVersionOverride({}), undefined);
  assert.equal(
    resolveElectronVersionOverride({
      TOKEN_MONITOR_ELECTRON_TARGET: 'linux',
      TOKEN_MONITOR_LINUX_ELECTRON_VERSION: '43.2.0'
    }),
    '43.2.0'
  );
  assert.throws(
    () => resolveElectronVersionOverride({ TOKEN_MONITOR_LINUX_ELECTRON_VERSION: '43.2.0' }),
    /only valid for a Linux build/
  );
  const defaultConfig = execFileSync(
    process.execPath,
    ['-e', "process.stdout.write(String(require('./scripts/electron-builder.config.js').electronVersion || ''))"],
    {
      cwd: path.join(__dirname, '..', '..'),
      env: {
        ...process.env,
        TOKEN_MONITOR_ELECTRON_TARGET: '',
        TOKEN_MONITOR_LINUX_ELECTRON_VERSION: ''
      }
    }
  ).toString();
  assert.equal(defaultConfig, '');
  const configWithLinuxOverride = execFileSync(
    process.execPath,
    ['-e', "process.stdout.write(String(require('./scripts/electron-builder.config.js').electronVersion || ''))"],
    {
      cwd: path.join(__dirname, '..', '..'),
      env: {
        ...process.env,
        TOKEN_MONITOR_ELECTRON_TARGET: 'linux',
        TOKEN_MONITOR_LINUX_ELECTRON_VERSION: '43.2.0'
      }
    }
  ).toString();
  assert.equal(configWithLinuxOverride, '43.2.0');
  assert.throws(
    () => resolveElectronVersionOverride({
      TOKEN_MONITOR_ELECTRON_TARGET: 'linux',
      TOKEN_MONITOR_LINUX_ELECTRON_VERSION: '43.2'
    }),
    /must be an exact semver version/
  );

  const workflow = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(workflow, /if: matrix\.target == 'linux'\s+run: \|\s+echo "TOKEN_MONITOR_ELECTRON_TARGET=linux" >> "\$GITHUB_ENV"/);
  assert.match(workflow, /echo "TOKEN_MONITOR_LINUX_ELECTRON_VERSION=43\.2\.0" >> "\$GITHUB_ENV"/);
});

test('release icons use source assets without the legacy generator', () => {
  const projectRoot = path.join(__dirname, '..', '..');
  const iconSources = new Set([
    rootPackage.build.mac.icon,
    rootPackage.build.win.icon,
    rootPackage.build.linux.icon
  ]);

  for (const iconSource of iconSources) {
    assert.ok(fs.existsSync(path.join(projectRoot, iconSource)), `missing release icon source: ${iconSource}`);
  }
  assert.equal(rootPackage.scripts.icons, undefined);
  assert.equal(rootPackage.devDependencies['electron-icon-builder'], undefined);
});

test('extracts updater artifact names from url and path fields', () => {
  const names = referencedArtifactNames([
    'files:',
    '  - url: QuotaPulse-0.63.0-arm64.zip',
    'path: "QuotaPulse-0.63.0-arm64.zip"',
    "  - url: 'https://example.com/QuotaPulse-0.63.0-arm64.dmg'"
  ].join('\n'));
  assert.deepEqual(names, [
    'QuotaPulse-0.63.0-arm64.zip',
    'QuotaPulse-0.63.0-arm64.dmg'
  ]);
});

test('fails when updater metadata references an asset that will not be uploaded', (t) => {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quotapulse-release-'));
  t.after(() => fs.rmSync(distDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(distDir, 'latest-mac.yml'), [
    'version: 0.63.0',
    'files:',
    '  - url: QuotaPulse-0.63.0-arm64.zip',
    'path: QuotaPulse-0.63.0-arm64.zip'
  ].join('\n'));

  assert.throws(
    () => verifyUpdaterArtifactNames(distDir),
    /latest-mac\.yml -> QuotaPulse-0\.63\.0-arm64\.zip/
  );

  fs.writeFileSync(path.join(distDir, 'QuotaPulse-0.63.0-arm64.zip'), 'artifact');
  assert.deepEqual(verifyUpdaterArtifactNames(distDir), {
    metadataFiles: ['latest-mac.yml']
  });
});

test('merges arm64 and x64 mac updater files into one architecture-aware feed', (t) => {
  const version = '0.63.0';
  const merged = mergeMacUpdaterMetadata(
    macUpdaterMetadata(version, 'arm64'),
    macUpdaterMetadata(version, 'x64')
  );
  assert.deepEqual(referencedArtifactNames(merged), [
    `QuotaPulse-${version}-arm64.zip`,
    `QuotaPulse-${version}-arm64.dmg`,
    `QuotaPulse-${version}-x64.zip`,
    `QuotaPulse-${version}-x64.dmg`
  ]);
  assert.match(merged, new RegExp(`^path: QuotaPulse-${version}-arm64\\.zip$`, 'm'));
  assert.match(merged, new RegExp(`^minimumSystemVersion: ${MAC_APP_MIN_DARWIN_VERSION.replaceAll('.', '\\.')}$`, 'm'));
  assert.equal((merged.match(/^minimumSystemVersion:/gm) || []).length, 1);

  const files = referencedArtifactNames(merged).map((fileName) => ({
    url: new URL(`https://release.invalid/${fileName}`),
    info: { url: fileName }
  }));
  assert.deepEqual(
    MacUpdater.filterFilesForArch(files, true).map((file) => path.basename(file.url.pathname)),
    [`QuotaPulse-${version}-arm64.zip`, `QuotaPulse-${version}-arm64.dmg`]
  );
  assert.deepEqual(
    MacUpdater.filterFilesForArch(files, false).map((file) => path.basename(file.url.pathname)),
    [`QuotaPulse-${version}-x64.zip`, `QuotaPulse-${version}-x64.dmg`]
  );

  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quotapulse-mac-release-'));
  t.after(() => fs.rmSync(distDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(distDir, 'latest-mac.yml'), merged);
  for (const fileName of referencedArtifactNames(merged)) {
    fs.writeFileSync(path.join(distDir, fileName), 'artifact');
  }
  assert.deepEqual(verifyUpdaterArtifactNames(distDir), {
    metadataFiles: ['latest-mac.yml']
  });
});
