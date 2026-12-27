import fs from 'fs';
import path from 'path';
import { DEFAULT_LOCALE, type Locale } from './locales';
import { getMergedCatalog } from '../translations/snapshots';

/**
 * Экстрактор и локализатор WebVTT-субтитров (`public/promo/scanflow-overview.vtt`).
 * Извлекает реплики в каталог переводов (`vtt.cue_1` .. `vtt.cue_N`) и собирает
 * локализованный VTT на лету из дискового снимка переводов (0 SQL).
 */

export const OVERVIEW_VTT_REL = path.join('promo', 'scanflow-overview.vtt');

interface VttCue {
  id: string;
  timing: string;
  text: string;
}

export function parseVttCues(raw: string): VttCue[] {
  const blocks = raw.replace(/\r\n/g, '\n').split(/\n{2,}/);
  const cues: VttCue[] = [];
  let idx = 0;
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0 || lines[0].startsWith('WEBVTT') || lines[0].startsWith('NOTE')) continue;
    const timingIdx = lines.findIndex((l) => l.includes('-->'));
    if (timingIdx === -1) continue;
    idx++;
    const id = timingIdx > 0 ? lines[timingIdx - 1] : String(idx);
    const timing = lines[timingIdx];
    const text = lines.slice(timingIdx + 1).join(' ').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    cues.push({ id, timing, text });
  }
  return cues;
}

export function extractVttCatalog(publicDir: string = path.resolve(process.cwd(), 'public')): Record<string, string> {
  const filePath = path.join(publicDir, OVERVIEW_VTT_REL);
  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const cue of parseVttCues(raw)) {
    const safeId = cue.id.replace(/[^a-zA-Z0-9_-]/g, '_');
    out[`vtt.cue_${safeId}`] = cue.text;
  }
  return out;
}

export function renderLocalizedVtt(
  locale: Locale,
  publicDir: string = path.resolve(process.cwd(), 'public'),
  cacheDir?: string,
): string | null {
  const filePath = path.join(publicDir, OVERVIEW_VTT_REL);
  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  if (locale === DEFAULT_LOCALE) return raw;
  const merged = getMergedCatalog(locale, { publicDir, cacheDir });
  const cues = parseVttCues(raw);
  const lines: string[] = ['WEBVTT', ''];
  for (const cue of cues) {
    const safeId = cue.id.replace(/[^a-zA-Z0-9_-]/g, '_');
    const translated = merged[`vtt.cue_${safeId}`] || cue.text;
    lines.push(cue.id, cue.timing, translated, '');
  }
  return lines.join('\n');
}
