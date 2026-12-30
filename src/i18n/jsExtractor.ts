import fs from 'fs';
import path from 'path';
import { textKey } from './htmlLocalizer';

const CYRILLIC = /[А-Яа-яЁё]/;

/** Файлы мобильного приложения /m/ (отдельный scope `jsMobile`, чтобы бандл /m/ был лёгким). */
const MOBILE_JS_FILES = new Set([
  'mobile.js',
  'mobile-core.js',
  'upload.js',
  'recognition-queue.js',
  'ui-guard.js',
  'session-view.js',
]);

/** Файлы, которые не нужно сканировать (сторонние библиотеки, сам рантайм i18n и редактор переводов). */
const SKIP_JS_FILES = new Set([
  'i18n.js',
  'translations.js',
  'landing.js',
  'blog.js',
  'article.js',
  'share-inbox.js',
  'phone-qr-decoder.js',
]);

function isCandidateUiString(raw: string): boolean {
  const s = raw.replace(/\s+/g, ' ').trim();
  if (s.length < 2 || s.length > 260) return false;
  if (!CYRILLIC.test(s)) return false;
  // Отсекаем технические строки (регексы, HTML-обрывки, URL, выражения кода).
  if (/[<>{}`\\]/.test(s)) return false;
  if (/^\s*(?:https?:|\/api\/|#\/)/.test(s)) return false;
  // Отсекаем отдельные короткие фрагменты с незакрытой пунктуацией типа ": " или " — "
  if (/^[\s.,:;—–\-()\[\]]+$/.test(s)) return false;
  return true;
}

function unescapeJsString(raw: string): string {
  return raw
    .replace(/\\n/g, ' ')
    .replace(/\\t/g, ' ')
    .replace(/\\r/g, '')
    .replace(/\\u00a0/gi, ' ')
    .replace(/\\(['"`\\])/g, '$1');
}

/**
 * Простой лексер JS: пропускает однострочные/многострочные комментарии и извлекает
 * чистые строковые литералы (`'...'`, `"..."` и статические `` `...` `` без `${...}`),
 * содержащие кириллицу — для автоматического перевода динамического UI кабинета и `/m/`.
 */
export function extractJsStrings(source: string): string[] {
  const found = new Set<string>();
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    // Однострочный комментарий
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    // Многострочный комментарий
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    // Строковые литералы '...' или "..."
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let buf = '';
      while (j < len) {
        const c = source[j];
        if (c === '\\' && j + 1 < len) {
          buf += c + source[j + 1];
          j += 2;
          continue;
        }
        if (c === quote || c === '\n') break;
        buf += c;
        j++;
      }
      if (j < len && source[j] === quote) {
        const clean = unescapeJsString(buf).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
        if (isCandidateUiString(clean)) found.add(clean);
      }
      i = j + 1;
      continue;
    }
    // Шаблонный литерал `...` — берём только полностью статические (без `${...}`)
    if (ch === '`') {
      let j = i + 1;
      let buf = '';
      let hasExpr = false;
      while (j < len) {
        const c = source[j];
        if (c === '\\' && j + 1 < len) {
          buf += c + source[j + 1];
          j += 2;
          continue;
        }
        if (c === '$' && source[j + 1] === '{') {
          hasExpr = true;
          // пропускаем выражение до закрывающей скобки
          let depth = 1;
          j += 2;
          while (j < len && depth > 0) {
            if (source[j] === '{') depth++;
            else if (source[j] === '}') depth--;
            j++;
          }
          continue;
        }
        if (c === '`') break;
        buf += c;
        j++;
      }
      if (!hasExpr && j < len && source[j] === '`') {
        const clean = unescapeJsString(buf).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
        if (isCandidateUiString(clean)) found.add(clean);
      }
      i = j + 1;
      continue;
    }

    i++;
  }

  return [...found].sort();
}

/** Извлекает словарь строк из всех JS-файлов кабинета (`jsCabinet.*`) и мобилки (`jsMobile.*`). */
export function extractSiteJsCatalogs(
  publicDir: string = path.resolve(process.cwd(), 'public'),
): Record<string, string> {
  const jsDir = path.join(publicDir, 'js');
  const out: Record<string, string> = {};
  let files: string[] = [];
  try {
    files = fs.readdirSync(jsDir).filter((f) => f.endsWith('.js')).sort();
  } catch {
    return out;
  }

  for (const file of files) {
    if (SKIP_JS_FILES.has(file)) continue;
    let src = '';
    try {
      src = fs.readFileSync(path.join(jsDir, file), 'utf8');
    } catch {
      continue;
    }
    const strings = extractJsStrings(src);
    const isMobile = MOBILE_JS_FILES.has(file);
    for (const s of strings) {
      if (isMobile) {
        out[textKey('jsMobile', s)] = s;
      }
      // upload.js, recognition-queue.js, ui-guard.js используются и в кабинете
      if (!isMobile || file === 'upload.js' || file === 'recognition-queue.js' || file === 'ui-guard.js') {
        out[textKey('jsCabinet', s)] = s;
      }
    }
  }
  return out;
}
