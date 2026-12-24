'use strict';

// Generates crisp, zero-dependency notification logo assets:
// - assets/notification-icons/<slug>.png (128x128 rounded dark card PNGs for Desktop & Email)
// - assets/notification-banners/<slug>-<color>.jpg (640x128 horizontal color-accented banners for Telegram)
//
// Run with Electron: npx electron scripts/generate-notification-assets.js

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const {
  PROVIDER_ASSET_CATALOG,
  STATUS_COLOR_KEYS,
  STATUS_COLOR_PRESETS
} = require('../src/shared/notifications/visuals');

const ROOT = path.resolve(__dirname, '..');
const ICONS_SRC_DIR = path.join(ROOT, 'assets', 'icons');
const ICONS_OUT_DIR = path.join(ROOT, 'assets', 'notification-icons');
const BANNERS_OUT_DIR = path.join(ROOT, 'assets', 'notification-banners');

function prepareSvgMarkup(filePath, sizePx) {
  let svg = fs.readFileSync(filePath, 'utf8').trim();
  // Replace currentColor with crisp off-white for dark notification cards.
  svg = svg.replace(/currentColor/g, '#F8FAFC');
  // Ensure explicit pixel width/height so Chromium rasterizes cleanly at any size.
  svg = svg.replace(/<svg\b([^>]*)>/i, (_, attrs) => {
    let nextAttrs = attrs
      .replace(/\swidth="[^"]*"/gi, '')
      .replace(/\sheight="[^"]*"/gi, '');
    return `<svg${nextAttrs} width="${sizePx}" height="${sizePx}">`;
  });
  return svg;
}

function buildGeneratorHtml(jobs) {
  const serializedJobs = JSON.stringify(jobs).replace(/</g, '\\u003c');
  return `<!doctype html>
<html>
<head><meta charset="utf-8" /></head>
<body style="margin:0;background:transparent;">
<canvas id="c"></canvas>
<script>
const JOBS = ${serializedJobs};

function loadSvgImage(svgMarkup) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(new Error('Failed to load SVG: ' + err));
    const blob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('SVG load error')); };
    img.src = url;
  });
}

function roundRectPath(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function hexToRgba(hex, alpha) {
  const cleaned = hex.replace('#', '');
  const r = parseInt(cleaned.slice(0, 2), 16);
  const g = parseInt(cleaned.slice(2, 4), 16);
  const b = parseInt(cleaned.slice(4, 6), 16);
  return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
}

async function renderIcon(canvas, job) {
  const size = 128;
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, size, size);

  // Outer Studio Graphite squircle
  roundRectPath(ctx, 4, 4, size - 8, size - 8, 28);
  const bg = ctx.createLinearGradient(0, 0, size, size);
  bg.addColorStop(0, '#1D2028');
  bg.addColorStop(1, '#111318');
  ctx.fillStyle = bg;
  ctx.fill();

  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
  ctx.stroke();

  const img = await loadSvgImage(job.svgIcon);
  const iconSize = 68;
  const offset = (size - iconSize) / 2;
  ctx.drawImage(img, offset, offset, iconSize, iconSize);
  return canvas.toDataURL('image/png');
}

async function renderBanner(canvas, job) {
  const w = 640;
  const h = 128;
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, w, h);

  // Base dark Studio Graphite canvas
  ctx.fillStyle = '#121418';
  ctx.fillRect(0, 0, w, h);

  // Subtle status-color ambient glow from the left accent edge
  const glow = ctx.createRadialGradient(20, h / 2, 4, 96, h / 2, 290);
  glow.addColorStop(0, hexToRgba(job.colorHex, 0.28));
  glow.addColorStop(0.55, hexToRgba(job.colorHex, 0.08));
  glow.addColorStop(1, 'rgba(18, 20, 24, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, h);

  // Subtle top hairline highlight
  ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
  ctx.fillRect(0, 0, w, 1);
  ctx.fillRect(0, h - 1, w, 1);

  // Solid left status accent bar
  ctx.fillStyle = job.colorHex;
  ctx.fillRect(0, 0, 10, h);

  // Provider logo squircle tile
  const tileX = 34;
  const tileY = 28;
  const tileSize = 72;
  roundRectPath(ctx, tileX, tileY, tileSize, tileSize, 18);
  const tileBg = ctx.createLinearGradient(tileX, tileY, tileX + tileSize, tileY + tileSize);
  tileBg.addColorStop(0, '#222631');
  tileBg.addColorStop(1, '#171A21');
  ctx.fillStyle = tileBg;
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = hexToRgba(job.colorHex, 0.45);
  ctx.stroke();

  const img = await loadSvgImage(job.svgBanner);
  const logoSize = 42;
  ctx.drawImage(
    img,
    tileX + (tileSize - logoSize) / 2,
    tileY + (tileSize - logoSize) / 2,
    logoSize,
    logoSize
  );

  // Provider title
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#F8FAFC';
  ctx.font = '700 28px "Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif';
  ctx.fillText(job.title, 126, 52);

  // Subtle subtitle
  ctx.fillStyle = 'rgba(203, 213, 225, 0.72)';
  ctx.font = '500 15px "Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif';
  ctx.fillText(job.slug === 'quotapulse' ? 'AI Quota Monitor' : 'QuotaPulse Alert', 126, 84);

  // Right status color indicator pill (language-neutral dot + subtle pulse ring)
  const pillW = 46;
  const pillH = 46;
  const pillX = w - pillW - 28;
  const pillY = (h - pillH) / 2;
  roundRectPath(ctx, pillX, pillY, pillW, pillH, 23);
  ctx.fillStyle = hexToRgba(job.colorHex, 0.16);
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = hexToRgba(job.colorHex, 0.52);
  ctx.stroke();

  // Inner bright status orb
  ctx.beginPath();
  ctx.arc(pillX + pillW / 2, pillY + pillH / 2, 9, 0, Math.PI * 2);
  ctx.fillStyle = job.colorHex;
  ctx.fill();

  return canvas.toDataURL('image/jpeg', 0.92);
}

window.__runJobs = async function runJobs() {
  const canvas = document.getElementById('c');
  const results = [];
  for (const job of JOBS) {
    const dataUrl = job.kind === 'icon'
      ? await renderIcon(canvas, job)
      : await renderBanner(canvas, job);
    results.push({ outPath: job.outPath, dataUrl });
  }
  return results;
};
</script>
</body>
</html>`;
}

async function main() {
  fs.mkdirSync(ICONS_OUT_DIR, { recursive: true });
  fs.mkdirSync(BANNERS_OUT_DIR, { recursive: true });

  const jobs = [];
  for (const entry of Object.values(PROVIDER_ASSET_CATALOG)) {
    const srcPath = path.join(ICONS_SRC_DIR, entry.iconSource);
    if (!fs.existsSync(srcPath)) {
      throw new Error(`Missing source icon for ${entry.slug}: ${srcPath}`);
    }
    const svgIcon = prepareSvgMarkup(srcPath, 128);
    const svgBanner = prepareSvgMarkup(srcPath, 96);

    jobs.push({
      kind: 'icon',
      slug: entry.slug,
      title: entry.title,
      svgIcon,
      outPath: path.join(ICONS_OUT_DIR, `${entry.slug}.png`)
    });

    for (const colorKey of STATUS_COLOR_KEYS) {
      const preset = STATUS_COLOR_PRESETS[colorKey];
      jobs.push({
        kind: 'banner',
        slug: entry.slug,
        title: entry.title,
        colorKey,
        colorHex: preset.hex,
        svgBanner,
        outPath: path.join(BANNERS_OUT_DIR, `${entry.slug}-${colorKey}.jpg`)
      });
    }
  }

  const win = new BrowserWindow({
    width: 640,
    height: 200,
    show: false,
    webPreferences: {
      offscreen: true,
      contextIsolation: false,
      nodeIntegration: false
    }
  });

  const html = buildGeneratorHtml(jobs);
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  const rendered = await win.webContents.executeJavaScript('window.__runJobs()', true);

  let totalBytes = 0;
  for (const item of rendered) {
    const base64 = item.dataUrl.replace(/^data:image\/[a-z]+;base64,/i, '');
    const buf = Buffer.from(base64, 'base64');
    fs.writeFileSync(item.outPath, buf);
    totalBytes += buf.length;
  }

  console.log(
    `Generated ${rendered.length} notification assets (${Math.round(totalBytes / 1024)} KB total).`
  );
  win.destroy();
  app.quit();
}

app.whenReady().then(() => {
  main().catch((err) => {
    console.error(err);
    app.exit(1);
  });
});
