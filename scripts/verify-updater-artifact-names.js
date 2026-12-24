'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function stripYamlQuotes(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function artifactNameFromReference(value) {
  const reference = stripYamlQuotes(value);
  let pathname = reference;
  try {
    pathname = new URL(reference, 'https://release.invalid/').pathname;
  } catch (_) {}
  try {
    pathname = decodeURIComponent(pathname);
  } catch (_) {}
  return path.posix.basename(pathname);
}

function referencedArtifactNames(contents) {
  const names = new Set();
  const referencePattern = /^\s*(?:-\s*)?(?:url|path):\s*(.+?)\s*$/gm;
  for (const match of contents.matchAll(referencePattern)) {
    const name = artifactNameFromReference(match[1]);
    if (name) names.add(name);
  }
  return [...names];
}

function referencedArtifacts(contents) {
  const artifacts = [];
  let current = null;
  let inFilesBlock = false;
  let topPath = '';
  let topSha512 = '';

  for (const rawLine of String(contents || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      inFilesBlock = trimmed === 'files:';
      current = null;
      const pathMatch = /^path:\s*(.+)$/.exec(trimmed);
      if (pathMatch) topPath = artifactNameFromReference(pathMatch[1]);
      const shaMatch = /^sha512:\s*(.+)$/.exec(trimmed);
      if (shaMatch) topSha512 = stripYamlQuotes(shaMatch[1]);
      continue;
    }

    if (inFilesBlock) {
      const urlMatch = /^-\s*(?:url|path):\s*(.+)$/.exec(trimmed);
      if (urlMatch) {
        current = { name: artifactNameFromReference(urlMatch[1]), sha512: '', size: null };
        if (current.name) artifacts.push(current);
        continue;
      }
      if (current) {
        const shaMatch = /^sha512:\s*(.+)$/.exec(trimmed);
        if (shaMatch) { current.sha512 = stripYamlQuotes(shaMatch[1]); continue; }
        const sizeMatch = /^size:\s*(\d+)$/.exec(trimmed);
        if (sizeMatch) { current.size = Number(sizeMatch[1]); continue; }
      }
    }
  }

  if (topPath && !artifacts.some((a) => a.name === topPath)) {
    artifacts.push({ name: topPath, sha512: topSha512, size: null });
  } else if (topPath && topSha512) {
    const match = artifacts.find((a) => a.name === topPath);
    if (match && !match.sha512) match.sha512 = topSha512;
  }

  return artifacts;
}

function verifyUpdaterArtifactNames(distDir, options = {}) {
  const verifyHashes = options.verifyHashes === true;
  const metadataFiles = fs.readdirSync(distDir)
    .filter((name) => /^latest(?:-[^.]+)?\.ya?ml$/.test(name))
    .sort();
  if (metadataFiles.length === 0) {
    throw new Error(`No updater metadata found in ${distDir}`);
  }

  const missing = [];
  const integrityErrors = [];
  for (const metadataFile of metadataFiles) {
    const contents = fs.readFileSync(path.join(distDir, metadataFile), 'utf8');
    const names = referencedArtifactNames(contents);
    if (names.length === 0) {
      throw new Error(`${metadataFile} does not reference any artifacts`);
    }
    for (const name of names) {
      if (!fs.existsSync(path.join(distDir, name))) {
        missing.push(`${metadataFile} -> ${name}`);
      }
    }
    if (verifyHashes) {
      for (const entry of referencedArtifacts(contents)) {
        const filePath = path.join(distDir, entry.name);
        if (!fs.existsSync(filePath)) continue;
        const buf = fs.readFileSync(filePath);
        if (Number.isInteger(entry.size) && buf.byteLength !== entry.size) {
          integrityErrors.push(`${metadataFile} -> ${entry.name}: size mismatch (expected ${entry.size}, got ${buf.byteLength})`);
        }
        if (entry.sha512) {
          const actualSha512 = crypto.createHash('sha512').update(buf).digest('base64');
          if (actualSha512 !== entry.sha512) {
            integrityErrors.push(`${metadataFile} -> ${entry.name}: sha512 digest mismatch`);
          }
        }
      }
    }
  }

  if (missing.length > 0) {
    throw new Error(`Updater metadata references missing artifacts:\n${missing.join('\n')}`);
  }
  if (integrityErrors.length > 0) {
    throw new Error(`Updater metadata integrity verification failed:\n${integrityErrors.join('\n')}`);
  }
  return { metadataFiles };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const verifyHashes = args.includes('--verify-hashes');
  const positional = args.find((arg) => !arg.startsWith('--'));
  const distDir = path.resolve(positional || 'dist');
  try {
    const result = verifyUpdaterArtifactNames(distDir, { verifyHashes });
    console.log(`Verified updater artifact names${verifyHashes ? ' and SHA-512 checksums' : ''} in ${result.metadataFiles.join(', ')}`);
  } catch (error) {
    console.error(error.message || String(error));
    process.exitCode = 1;
  }
}

module.exports = {
  artifactNameFromReference,
  referencedArtifacts,
  referencedArtifactNames,
  verifyUpdaterArtifactNames
};
