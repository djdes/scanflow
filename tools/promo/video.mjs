// Видеообзор ScanFlow для лендинга: сцена tools/promo/video.html рендерится покадрово
// в Chromium, ffmpeg склеивает кадры с озвучкой. Порядок (подробно — docs/promo.md):
//
//   bash .claude/skills/dev-stand/stand.sh     стенд с базой scanflow_dev
//   node tools/promo/seed.mjs                  вымышленная компания и «сканы» накладных
//   node tools/promo/capture.mjs               снимки кабинета и /m/
//   bash tools/promo/voice.sh                  озвучка (Vosk TTS) и отметки слов
//   node tools/promo/video.mjs                 ролик, постер, субтитры, overview.json
//
// Флаги: --stills 3,12.5 — только кадры в output/promo/stills (быстрая проверка);
// --fps 30 — частота кадров; --out <папка> — писать ролик туда, а не в public/promo
// (overview.json тогда не трогается).
//
// Пишет public/promo/: scanflow-overview.mp4 (1080p, для ПК), scanflow-overview-720.mp4
// (телефоны и медленная сеть — плеер выбирает сам), постер .jpg (для JSON-LD) и .webp
// (для страницы), субтитры .vtt и раздел video в overview.json (адреса, хеши, главы).
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HERE, OUT, PUBLIC_PROMO, ROOT, launchChromium, mkdirp, readJson, sha, writeJson } from './lib.mjs';
import { STAR, STORY, dotDate, elevatedItem, onecNumber, purposeFor } from './data.mjs';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const FPS = Number(flag('--fps')) || 30;
const STILLS = flag('--stills')?.split(',').map(Number);
const DEST = flag('--out') ? path.resolve(flag('--out')) : PUBLIC_PROMO;

const VOICE = path.join(OUT, 'voice');
const SHOTS = path.join(OUT, 'shots');
const SCAN = path.join(OUT, 'scans', STAR.file);
export const NAME = 'scanflow-overview';
export const MANIFEST = path.join(PUBLIC_PROMO, 'overview.json');

// Паузы, с: до первой фразы сцены, между фразами и после последней. Хвост «Сверки» длиннее:
// после «Совпадает» видно, как отмечаются остальные реквизиты.
const LEAD = { intro: 1.4, default: 0.6 };
const TAIL = { intro: 1.1, review: 2.0, pay: 1.1, outro: 2.8, default: 0.9 };
const GAP = 0.4;

const SITE = 'scanflow.ru';
const EMAIL = 'hi@scanflow.ru';

// Сколько слов озвучки приходится на слово субтитра: в «say» числа и сокращения
// написаны так, как их читает голос («1С» → «один эс»). По умолчанию — одно, тире — ни одного.
const SPOKEN = { '1с': 2, scanflow: 2, 'ии': 2, 'инн': 3, 'торг-12': 2, scanflowru: 4, 'сбербизнесе': 2 };
const key = (w) => w.toLowerCase().replace(/ё/g, 'е').replace(/[«»"“”„.,:;!?()]/g, '');
const spoken = (w) => (w === '—' || w === '–' ? 0 : SPOKEN[key(w)] ?? 1);
/** Слова «say» так же, как их считает align.py: без ударений и знаков, без тире. */
const sayWords = (say) => say.replace(/\+/g, '').split(/\s+/).map((w) => w.replace(/[«»"“”„,.:;!?]/g, '')).filter((w) => w && w !== '—');

/**
 * Время начала каждого слова озвучки, с от начала фразы. Из отметок распознавания речи
 * (align.py), если они сняты с этой же записи; иначе — по длине слов (запасной расчёт,
 * подобран по тем же отметкам: буквы + 3, пауза на тире 3 и на двоеточии 6).
 */
function sayStarts(line, duration, aligned) {
  const n = sayWords(line.say).length;
  if (aligned && aligned.say === line.say && Math.abs(aligned.duration - duration) < 0.01 && aligned.starts.length === n) {
    return { starts: aligned.starts, source: 'asr' };
  }
  const tokens = line.say.replace(/\+/g, '').split(/\s+/).filter(Boolean);
  const weights = [];
  let pause = 0;
  for (const tok of tokens) {
    if (tok === '—') { pause += 3; continue; }
    weights.push({ pre: pause, len: tok.replace(/[«»"“”„,.:;!?]/g, '').length + 3 });
    pause = tok.endsWith(':') ? 6 : 0;
  }
  const total = weights.reduce((s, w) => s + w.pre + w.len, 0);
  const starts = [];
  let acc = 0;
  for (const w of weights) {
    acc += w.pre;
    starts.push(+((acc / total) * duration * 0.97).toFixed(3));
    acc += w.len;
  }
  return { starts, source: 'length' };
}

/** Слова субтитра с моментом, когда голос их произносит. */
function lineWords(line, duration, aligned) {
  const { starts, source } = sayStarts(line, duration, aligned);
  const text = line.text.split(/\s+/).filter(Boolean);
  const need = text.reduce((s, w) => s + spoken(w), 0);
  if (need !== starts.length) {
    throw new Error(`Фраза ${line.id}: в субтитре ${need} слов озвучки, в say — ${starts.length}. Поправьте SPOKEN в video.mjs`);
  }
  let i = 0;
  const words = text.map((w) => {
    const t = starts[Math.min(i, starts.length - 1)];
    i += spoken(w);
    return { w, t };
  });
  return { words, source };
}

export function timeline() {
  const spec = readJson(path.join(HERE, 'narration.json'));
  const timing = readJson(path.join(VOICE, 'timing.json'));
  let aligned = {};
  try { aligned = readJson(path.join(VOICE, 'words.json')); } catch { /* нет отметок — расчёт по длине */ }
  const dur = new Map(timing.lines.map((l) => [l.id, l.duration]));
  const scenes = [];
  const lines = [];
  const sources = {};
  let cursor = 0;
  for (const scene of spec.scenes) {
    const own = spec.lines.filter((l) => l.scene === scene.id);
    const start = cursor;
    let t = start + (LEAD[scene.id] ?? LEAD.default);
    for (const line of own) {
      const d = dur.get(line.id);
      if (!d) throw new Error(`Нет озвучки фразы ${line.id}: запустите tools/promo/voice.sh`);
      const { words, source } = lineWords(line, d, aligned[line.id]);
      sources[source] = (sources[source] || 0) + 1;
      lines.push({
        id: line.id, scene: scene.id, text: line.text,
        start: +t.toFixed(3), end: +(t + d).toFixed(3),
        words: words.map((w) => ({ w: w.w, t: +(t + w.t).toFixed(3) })),
      });
      t += d + GAP;
    }
    const end = t - GAP + (TAIL[scene.id] ?? TAIL.default);
    scenes.push({ id: scene.id, title: scene.title, start: +start.toFixed(3), end: +end.toFixed(3) });
    cursor = end;
  }
  return { scenes, lines, duration: +cursor.toFixed(3), sources };
}

const fmt = (t) => {
  const ms = Math.round(t * 1000);
  const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
  const m = String(Math.floor((ms / 60000) % 60)).padStart(2, '0');
  const s = String(Math.floor((ms / 1000) % 60)).padStart(2, '0');
  return `${h}:${m}:${s}.${String(ms % 1000).padStart(3, '0')}`;
};

/** Субтитры: текст фразы, держится 0,2 с после голоса. */
export function vtt(tl) {
  return ['WEBVTT', '', ...tl.lines.flatMap((l, i) => [String(i + 1), `${fmt(l.start)} --> ${fmt(l.end + 0.2)}`, l.text, ''])].join('\n');
}

/** Значки лендинга (Phosphor) — те же symbol, что в спрайте public/index.html. */
function sprite() {
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const block = html.split('<!-- ICON-SPRITE:START')[1]?.split('<!-- ICON-SPRITE:END')[0];
  if (!block) throw new Error('Нет спрайта значков в public/index.html');
  return (block.match(/<symbol[\s\S]*?<\/symbol>/g) || []).join('');
}

function setupData(tl) {
  const boxes = readJson(path.join(SHOTS, 'boxes.json'));
  const regions = readJson(path.join(OUT, 'scan-regions.json')).star;
  if (!fs.existsSync(SCAN)) throw new Error(`Нет скана ${path.relative(ROOT, SCAN)}: запустите tools/promo/capture.mjs`);
  const time = (iso) => iso.slice(11, 16);
  return {
    ...tl,
    boxes,
    regions,
    shotsUrl: `${pathToFileURL(SHOTS).href}/`,
    scanUrl: pathToFileURL(SCAN).href,
    sprite: sprite(),
    star: {
      number: STAR.number, dateDot: dotDate(STAR.date), supplier: STAR.supplier.name, inn: STAR.supplier.inn,
      total: STAR.total, items: STAR.items.map(({ printed, mapped, quantity, price, total }) => ({ printed, mapped, quantity, price, total })),
    },
    onecRef: onecNumber(STAR),
    purpose: purposeFor(STAR),
    // Лента бота по накладной — шаги и подписи как в buildInvoiceThread (telegramFormatter.ts).
    thread: [
      { label: 'Загружена', time: time(STAR.created) },
      { label: 'Распознана', time: time(STAR.recognized) },
      { label: 'Утверждена', time: time(STORY.approved) },
      { label: 'Отправлена в 1С', time: time(STORY.sent) },
    ],
    elevated: elevatedItem(),
    site: SITE,
    email: EMAIL,
  };
}

async function openScene(browser, data) {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('requestfailed', (r) => errors.push(`не загрузилось: ${r.url()}`));
  await page.goto(pathToFileURL(path.join(HERE, 'video.html')).href);
  await page.evaluate((d) => window.setup(d), data);
  await page.evaluate(() => Promise.all([
    ...['400', '500', '600', '700'].map((w) => document.fonts.load(`${w} 24px Geist`, 'Аа Zz 09 ₽ №')),
    ...['400', '500'].map((w) => document.fonts.load(`${w} 24px "Geist Mono"`, 'Аа Zz 09 ₽ №')),
  ]));
  if (errors.length) throw new Error(errors.join('\n'));
  return { page, errors };
}

function published() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' });
}

/** Раздел video в public/promo/overview.json: файлы с хешами, длительность, главы. */
function writeManifest(tl) {
  const file = (name) => {
    const p = path.join(DEST, name);
    return { path: name, sha: sha(p), bytes: fs.statSync(p).size };
  };
  let manifest = {};
  try { manifest = readJson(MANIFEST); } catch { /* первый раз */ }
  manifest.video = {
    files: {
      mp4: file(`${NAME}.mp4`),
      mp4Small: file(`${NAME}-720.mp4`),
      poster: file(`${NAME}.jpg`),
      posterWebp: file(`${NAME}.webp`),
      captions: file(`${NAME}.vtt`),
    },
    width: 1920,
    height: 1080,
    smallWidth: 1280,
    smallHeight: 720,
    duration: Math.round(tl.duration * 10) / 10,
    published: published(),
    chapters: tl.scenes.map((s) => ({ id: s.id, title: s.title, start: Math.round(s.start * 10) / 10 })),
  };
  writeJson(MANIFEST, manifest);
  return manifest.video;
}

async function main() {
  const tl = timeline();
  console.log(`Ролик ${tl.duration.toFixed(1)} с, ${tl.lines.length} фраз; отметки слов: ${JSON.stringify(tl.sources)}`);
  const data = setupData(tl);
  const browser = await launchChromium();
  const { page, errors } = await openScene(browser, data);
  const frame = async (t, opts) => {
    await page.evaluate((x) => window.render(x), t);
    if (errors.length) throw new Error(`кадр ${t.toFixed(2)} с: ${errors.join('\n')}`);
    return page.screenshot(opts);
  };

  if (STILLS) {
    const dir = mkdirp(path.join(OUT, 'stills'));
    for (const t of STILLS) {
      const file = path.join(dir, `t${String(t).replace('.', '_')}.png`);
      fs.writeFileSync(file, await frame(t, { type: 'png' }));
      console.log(path.relative(ROOT, file));
    }
    console.log(JSON.stringify(tl.scenes.map((s) => [s.id, s.start, s.end])));
    await browser.close();
    return;
  }

  mkdirp(DEST);
  const mp4 = path.join(DEST, `${NAME}.mp4`);
  const mp4Small = path.join(DEST, `${NAME}-720.mp4`);
  // Звук: каждая фраза со своей задержкой, потом общий трек до конца ролика.
  const voiceInputs = tl.lines.flatMap((l) => ['-i', path.join(VOICE, `${l.id}.wav`)]);
  const delays = tl.lines.map((l, i) => `[${i + 1}:a]aresample=48000,adelay=${Math.round(l.start * 1000)}:all=1[a${i}]`);
  const mix = `${tl.lines.map((_, i) => `[a${i}]`).join('')}amix=inputs=${tl.lines.length}:normalize=0,apad,atrim=0:${tl.duration}[voice]`;
  // Один проход кадров — два файла. Интерфейс почти неподвижен: tune=animation и CRF 26/25
  // на глаз как CRF 23, а весят заметно меньше.
  const split = '[0:v]split=2[vbig][vsrc];[vsrc]scale=1280:720:flags=lanczos[vsmall];[voice]asplit=2[abig][asmall]';
  const h264 = (crf, kbps) => [
    '-c:v', 'libx264', '-preset', 'slow', '-tune', 'animation', '-crf', String(crf), '-pix_fmt', 'yuv420p', '-r', String(FPS),
    '-c:a', 'aac', '-b:a', `${kbps}k`, '-ac', '1', '-ar', '48000',
    '-movflags', '+faststart',
  ];
  const ff = spawn('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
    ...voiceInputs,
    '-filter_complex', [...delays, mix, split].join(';'),
    '-map', '[vbig]', '-map', '[abig]', ...h264(26, 96), mp4,
    '-map', '[vsmall]', '-map', '[asmall]', ...h264(25, 64), mp4Small,
  ], { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = once(ff, 'close');
  const total = Math.ceil(tl.duration * FPS);
  const started = Date.now();
  for (let f = 0; f < total; f++) {
    const jpg = await frame(f / FPS, { type: 'jpeg', quality: 92 });
    if (!ff.stdin.write(jpg)) await once(ff.stdin, 'drain');
    if (f % (FPS * 10) === 0) console.log(`кадр ${f}/${total} · ${((Date.now() - started) / 1000).toFixed(0)} с`);
  }
  ff.stdin.end();
  const [code] = await done;
  if (code !== 0) throw new Error(`ffmpeg завершился с кодом ${code}`);

  // Постер — заставка с заголовком, без субтитра: на лендинге поверх него своя кнопка
  // «Смотреть видео со звуком». JPG 1920 — для JSON-LD и поисковиков, WebP 1280 — для страницы.
  const intro = tl.scenes.find((s) => s.id === 'intro');
  await page.evaluate(() => { document.getElementById('cap').style.visibility = 'hidden'; });
  const png = await frame(intro.end - 0.8, { type: 'png' });
  const [jpg, webp] = await page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const encode = (w, type, q) => {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = Math.round((img.naturalHeight * w) / img.naturalWidth);
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL(type, q).split(',')[1];
    };
    return [encode(1920, 'image/jpeg', 0.82), encode(1280, 'image/webp', 0.8)];
  }, png.toString('base64'));
  fs.writeFileSync(path.join(DEST, `${NAME}.jpg`), Buffer.from(jpg, 'base64'));
  fs.writeFileSync(path.join(DEST, `${NAME}.webp`), Buffer.from(webp, 'base64'));
  await browser.close();

  fs.writeFileSync(path.join(DEST, `${NAME}.vtt`), `${vtt(tl)}\n`);
  const mbs = (p) => (fs.statSync(p).size / 1048576).toFixed(1);
  console.log(`${path.relative(ROOT, mp4)}: ${mbs(mp4)} МБ, 720p: ${mbs(mp4Small)} МБ, ${tl.duration.toFixed(1)} с, ${((Date.now() - started) / 60000).toFixed(1)} мин`);
  if (DEST === PUBLIC_PROMO) {
    writeManifest(tl);
    console.log(`${path.relative(ROOT, MANIFEST)}: обновлён раздел video`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
