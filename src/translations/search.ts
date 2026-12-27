export const TRANSLATION_PAGE_SIZE = 100;
export const MAX_SEARCH_LENGTH = 200;

/** Нормализует строку для нечувствительного к регистру, «ё» и апострофам поиска. */
export function normalizeSearchText(input: string): string {
  return input
    .replace(/\u0130/g, 'i')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\u0131/g, 'i')
    .replace(/[‘’`ʻʼ′]/g, "'")
    .trim();
}

export function searchTokens(query: string): string[] {
  const clean = normalizeSearchText(query.slice(0, MAX_SEARCH_LENGTH));
  if (!clean) return [];
  return clean.split(/\s+/).filter(Boolean).slice(0, 12);
}

/**
 * Оценка совпадения 0..5 (меньше — точнее; null — не совпало):
 * 0 — точное совпадение ключа, 1 — префикс ключа, 2 — подстрока ключа,
 * 3 — точное совпадение текста, 4 — префикс текста, 5 — все токены встречаются.
 */
export function searchRank(
  key: string,
  texts: readonly string[],
  rawQuery: string,
): number | null {
  const q = normalizeSearchText(rawQuery.slice(0, MAX_SEARCH_LENGTH));
  if (!q) return 0;
  const nk = normalizeSearchText(key);
  if (nk === q) return 0;
  if (nk.startsWith(q)) return 1;
  if (nk.includes(q)) return 2;

  const normTexts = texts.map(normalizeSearchText);
  if (normTexts.some((t) => t === q)) return 3;
  if (normTexts.some((t) => t.startsWith(q))) return 4;

  const tokens = searchTokens(rawQuery);
  const haystack = [nk, ...normTexts].join(' ');
  if (tokens.length > 0 && tokens.every((tok) => haystack.includes(tok))) return 5;
  return null;
}

export interface HighlightSegment {
  text: string;
  match: boolean;
}

export function highlightSegments(text: string, query: string): HighlightSegment[] {
  const tokens = searchTokens(query);
  if (!tokens.length || !text) return [{ text, match: false }];
  const norm = normalizeSearchText(text);
  const marks = new Array<boolean>(text.length).fill(false);

  // Простой проход по исходным символам (учёт возможной замены İ → i той же длины).
  if (norm.length === text.length) {
    for (const tok of tokens) {
      let from = 0;
      while (from < norm.length) {
        const idx = norm.indexOf(tok, from);
        if (idx === -1) break;
        for (let i = idx; i < idx + tok.length; i++) marks[i] = true;
        from = idx + tok.length;
      }
    }
  } else {
    return [{ text, match: false }];
  }

  const segments: HighlightSegment[] = [];
  let start = 0;
  while (start < text.length) {
    const flag = marks[start];
    let end = start + 1;
    while (end < text.length && marks[end] === flag) end++;
    segments.push({ text: text.slice(start, end), match: flag });
    start = end;
  }
  return segments;
}

/** Окно пагинации ровно из 7 элементов (страницы или `'ellipsis'`). */
export function pageWindow(current: number, totalPages: number): Array<number | 'ellipsis'> {
  if (totalPages <= 7) {
    return Array.from({ length: Math.max(1, totalPages) }, (_, i) => i + 1);
  }
  if (current <= 4) {
    return [1, 2, 3, 4, 5, 'ellipsis', totalPages];
  }
  if (current >= totalPages - 3) {
    return [1, 'ellipsis', totalPages - 4, totalPages - 3, totalPages - 2, totalPages - 1, totalPages];
  }
  return [1, 'ellipsis', current - 1, current, current + 1, 'ellipsis', totalPages];
}
