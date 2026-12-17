// Общее для сборки видеообзора и листовки (docs/promo.md).
// Скрипты запускаются вручную на дев-стенде облачного контейнера; в приложение не входят.

import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '../..');
export const OUT = path.join(ROOT, 'output/promo');          // промежуточное, в .gitignore
export const PUBLIC_PROMO = path.join(ROOT, 'public/promo');  // готовые файлы для сайта
export const CACHE = process.env.PROMO_CACHE || path.join(process.env.HOME || '/root', '.cache/scanflow-promo');

export const STAND = process.env.PROMO_STAND || 'http://127.0.0.1:8899';
export const STAND_DB = process.env.PROMO_DB || 'scanflow_dev';

// Playwright не в зависимостях проекта: в облачном контейнере он глобальный.
export function loadPlaywright() {
  const require = createRequire(import.meta.url);
  for (const p of ['/usr/local/lib/node_modules_global/playwright', 'playwright', path.join(ROOT, 'node_modules/playwright')]) {
    try { return require(p); } catch { /* следующий */ }
  }
  throw new Error('Playwright не найден (облачный контейнер держит его глобально)');
}

export async function launchChromium() {
  const { chromium } = loadPlaywright();
  try {
    return await chromium.launch();
  } catch {
    return chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
  }
}

export function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
}

export function mkdirp(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function sha(file, len = 10) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, len);
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function writeJson(file, data) {
  mkdirp(path.dirname(file));
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

/** 22893 → «22 893,00» (неразрывный пробел между разрядами, как на сайте). */
export function money(n, nbsp = '\u00a0') {
  const [i, f] = Math.abs(Number(n)).toFixed(2).split('.');
  return `${Number(n) < 0 ? '−' : ''}${i.replace(/\B(?=(\d{3})+(?!\d))/g, nbsp)},${f}`;
}

/** Количество как напечатано: 12 → «12», 2.5 → «2,5». */
export function qty(n) {
  return String(Number(n)).replace('.', ',');
}

/** 134.4 → «2:14». */
export function clock(sec) {
  const s = Math.round(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** 134.4 → «PT2M14S» (schema.org duration). */
export function isoDuration(sec) {
  const s = Math.round(sec);
  return `PT${Math.floor(s / 60)}M${s % 60}S`;
}

/** Размер файла по-русски: 1 234 567 → «1,2 МБ». */
export function mb(bytes) {
  const v = bytes / (1024 * 1024);
  return `${v.toFixed(v < 10 ? 1 : 0).replace('.', ',')}\u00a0МБ`;
}
