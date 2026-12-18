#!/usr/bin/env node
// SVG-знак → favicon.ico (16/32/48) и квадратный PNG для логотипа в разметке.
// В облаке у ImageMagick нет SVG-делегата, поэтому рисует Chromium (Playwright),
// а ICO собирает `convert`. Пример:
//   node svg-icons.mjs landing/public/favicon.svg out/  → out/favicon.ico, out/logo-512.png
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const [src, out = '.'] = process.argv.slice(2);
if (!src) { console.error('usage: svg-icons.mjs <icon.svg> [outDir]'); process.exit(1); }
const require = createRequire(join(execFileSync('npm', ['root', '-g']).toString().trim(), 'x'));
const { chromium } = require('playwright');
mkdirSync(out, { recursive: true });
const svg = readFileSync(src, 'utf8').replace(/<svg([^>]*?)\s(width|height)="[^"]*"/g, '<svg$1').replace(/<svg([^>]*?)\s(width|height)="[^"]*"/g, '<svg$1');
const b = await chromium.launch();
const p = await b.newPage();
const png = (s) => join(out, `icon-${s}.png`);
for (const s of [16, 32, 48, 512]) {
  await p.setViewportSize({ width: s, height: s });
  await p.setContent(`<body style="margin:0;background:transparent">${svg.replace('<svg', `<svg width="${s}" height="${s}"`)}</body>`);
  await p.screenshot({ path: png(s), omitBackground: true, clip: { x: 0, y: 0, width: s, height: s } });
}
await b.close();
execFileSync('convert', [png(16), png(32), png(48), join(out, 'favicon.ico')]);
execFileSync('cp', [png(512), join(out, 'logo-512.png')]);
console.log(`${out}/favicon.ico, ${out}/logo-512.png — посмотри logo-512.png глазами перед коммитом`);
