/**
 * Год в «© ГГГГ ScanFlow» подставляет сервер при сборке публичных страниц:
 * вписанный руками год устаревает 1 января на всех страницах сразу.
 * Год — по Москве (сайт для РФ, сервер может жить в UTC).
 */
export function moscowYear(now: Date = new Date()): number {
  return new Date(now.getTime() + 3 * 60 * 60 * 1000).getUTCFullYear();
}

/** Только копирайт: годы в тексте статей («В 2026 году…») остаются как есть. */
export function applyCopyrightYear(html: string, year: number = moscowYear()): string {
  return html.replace(/(&copy;|©) 20\d{2}(?= ScanFlow)/g, `$1 ${year}`);
}
