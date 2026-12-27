import { type TargetLocale } from '../i18n/locales';
import { hasUnexpectedCyrillic } from './autoTranslate';
import { argumentsMatch } from './catalog';
import { glossaryAllowedCyrillicTerms, listGlossary, type GlossaryEntry } from './glossary';
import { getBaseCatalog } from './snapshots';
import { effectiveRussian, loadRows, type StoredOverrideRow } from './store';

export type QualityIssueKind =
  | 'cyrillic_leftover'
  | 'icu_invalid'
  | 'untranslated_copy'
  | 'number_mismatch'
  | 'too_long'
  | 'stale';

export type QualitySeverity = 'error' | 'warn' | 'info';

export interface QualityAuditIssue {
  key: string;
  kind: QualityIssueKind;
  severity: QualitySeverity;
  ru: string;
  value: string;
  detail: string;
}

export interface QualityAuditReport {
  locale: TargetLocale;
  totalKeys: number;
  translatedKeys: number;
  totalIssues: number;
  countsByKind: Record<QualityIssueKind, number>;
  issues: QualityAuditIssue[];
}

const SEVERITY_RANK: Record<QualitySeverity, number> = { error: 0, warn: 1, info: 2 };
const CYRILLIC = /[А-Яа-яЁё]{3,}/;
const NUMBER_TOKEN_RE = /\b\d+(?:[.,]\d+)?%?\b/g;

function extractNumberTokens(text: string): string[] {
  // Игнорируем плейсхолдеры вида {count} и технические теги, берём числа (кроме одиночных 1С)
  const clean = text.replace(/1[СC]/gi, '').replace(/\{[^}]+\}/g, '');
  const matches = clean.match(NUMBER_TOKEN_RE) ?? [];
  return [...new Set(matches.map((m) => m.replace(',', '.')))];
}

/** Чистая функция аудита качества переводов (удобна для unit-тестов без БД). */
export function evaluateLocaleQuality(input: {
  locale: TargetLocale;
  base: Readonly<Record<string, string>>;
  ruRows?: ReadonlyMap<string, StoredOverrideRow>;
  targetRows: ReadonlyMap<string, StoredOverrideRow>;
  glossary?: readonly GlossaryEntry[];
  maxIssues?: number;
}): QualityAuditReport {
  const { locale, base, ruRows, targetRows, glossary = [], maxIssues = 300 } = input;
  const extraAllowed = glossaryAllowedCyrillicTerms(glossary);
  const countsByKind: Record<QualityIssueKind, number> = {
    cyrillic_leftover: 0,
    icu_invalid: 0,
    untranslated_copy: 0,
    number_mismatch: 0,
    too_long: 0,
    stale: 0,
  };
  const issues: QualityAuditIssue[] = [];
  const allKeys = Object.keys(base);
  let translatedKeys = 0;

  const push = (issue: QualityAuditIssue) => {
    countsByKind[issue.kind]++;
    issues.push(issue);
  };

  for (const key of allKeys) {
    const row = targetRows.get(key);
    if (!row || !row.value.trim()) continue;
    translatedKeys++;
    const ru = effectiveRussian(key, base, ruRows);
    const val = row.value;

    // 1. ICU синтаксис и совпадение плейсхолдеров
    const icu = argumentsMatch(ru, val);
    if (!icu.ok) {
      push({
        key,
        kind: 'icu_invalid',
        severity: 'error',
        ru,
        value: val,
        detail: icu.code === 'invalid_icu' ? 'Невалидный синтаксис ICU' : `Ожидаются подстановки: ${icu.expected ?? ''}`,
      });
    }

    // 2. Остатки кириллицы в некириллических локалях
    if (hasUnexpectedCyrillic(locale, val, extraAllowed)) {
      push({
        key,
        kind: 'cyrillic_leftover',
        severity: 'error',
        ru,
        value: val,
        detail: 'В переводе остались непереведённые русские слова',
      });
    }

    // 3. Дословная копия русской строки с кириллицей
    if (val.trim() === ru.trim() && CYRILLIC.test(ru)) {
      push({
        key,
        kind: 'untranslated_copy',
        severity: 'warn',
        ru,
        value: val,
        detail: 'Перевод совпадает с русским исходником',
      });
    }

    // 4. Устаревший перевод (русский текст изменился после перевода)
    if (row.sourceRu !== null && row.sourceRu !== ru) {
      push({
        key,
        kind: 'stale',
        severity: 'warn',
        ru,
        value: val,
        detail: 'Русский исходник изменился после перевода',
      });
    }

    // 5. Потерянные числа / проценты (например, 152, 30, 80%)
    const ruNums = extractNumberTokens(ru);
    if (ruNums.length > 0) {
      const valNums = new Set(extractNumberTokens(val));
      const missingNums = ruNums.filter((n) => !valNums.has(n));
      if (missingNums.length > 0 && !ru.includes('{')) {
        push({
          key,
          kind: 'number_mismatch',
          severity: 'warn',
          ru,
          value: val,
          detail: `Не найдены числа из оригинала: ${missingNums.join(', ')}`,
        });
      }
    }

    // 6. Сильное удлинение короткой UI-подписи (риск переполнения кнопок/вкладок)
    if (ru.length >= 4 && ru.length <= 60 && val.length > Math.max(24, Math.ceil(ru.length * 1.75))) {
      push({
        key,
        kind: 'too_long',
        severity: 'info',
        ru,
        value: val,
        detail: `Длина ${val.length} симв. против ${ru.length} в RU (${Math.round((val.length / ru.length) * 100)}%)`,
      });
    }
  }

  issues.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.key.localeCompare(b.key));
  return {
    locale,
    totalKeys: allKeys.length,
    translatedKeys,
    totalIssues: issues.length,
    countsByKind,
    issues: issues.slice(0, maxIssues),
  };
}

/** Выполняет полный аудит качества для указанной локали по БД и глоссарию. */
export async function runLocaleQualityAudit(locale: TargetLocale): Promise<QualityAuditReport> {
  const base = getBaseCatalog();
  const [rowsByLoc, glossary] = await Promise.all([
    loadRows(['ru', locale]),
    listGlossary(),
  ]);
  return evaluateLocaleQuality({
    locale,
    base,
    ruRows: rowsByLoc.get('ru') ?? new Map(),
    targetRows: rowsByLoc.get(locale) ?? new Map(),
    glossary,
  });
}
