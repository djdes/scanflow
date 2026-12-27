import { aiEngineState, resolveAiTarget } from '../ai/engine';
import { AiUnavailableError } from '../ai/errors';
import type { AiEngine } from '../ai/types';
import { aiText } from '../ai/gateway';
import { FORMAT_LOCALES, type TargetLocale } from '../i18n/locales';
import { argumentsMatch, MAX_TRANSLATION_LENGTH } from './catalog';
import {
  formatGlossaryForPrompt,
  glossaryAllowedCyrillicTerms,
  listGlossary,
  type GlossaryEntry,
} from './glossary';

export const AUTO_TRANSLATE_BATCH = 30;
const PLURAL_ORDER = ['zero', 'one', 'two', 'few', 'many', 'other'] as const;
/** Языки, для которых кириллица в переводе является штатной письменностью. */
export const CYRILLIC_LOCALES = new Set<TargetLocale>(['tg', 'ky', 'kk', 'be']);

const ALLOWED_CYRILLIC_BRANDS = /(?:1С:УНФ|1С|ТОРГ-12|УПД|СберБизнес|Сбербанк|Сбер|ФНС|ИНН|КПП|БИК|ЭДО|МСК|ЭСФ|БИН|ИИН|ЭТТН)/gi;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Для не-кириллических языков отклоняем ответ, в котором остались русские слова (≥3 букв). */
export function hasUnexpectedCyrillic(
  locale: TargetLocale,
  text: string,
  extraAllowed: readonly string[] = [],
): boolean {
  if (CYRILLIC_LOCALES.has(locale)) return false;
  let stripped = text.replace(ALLOWED_CYRILLIC_BRANDS, '');
  for (const term of extraAllowed) {
    if (!term) continue;
    stripped = stripped.replace(new RegExp(escapeRegex(term), 'gi'), '');
  }
  return /[А-Яа-яЁё]{3,}/.test(stripped);
}

/** Описание целевого языка, письменности и вежливого обращения для ИИ-перевода. */
export const TARGET_NAMES: Record<TargetLocale, string> = {
  en: 'English (neutral clear business English, "you")',
  uz: 'Uzbek (Latin script ONLY, official modern Uzbek, polite "siz")',
  tg: 'Tajik (Cyrillic script, polite "шумо")',
  hy: 'Armenian (Armenian script, polite "Դուք")',
  ky: 'Kyrgyz (Cyrillic script, polite "сиз")',
  kk: 'Kazakh (Cyrillic script, polite "сіз")',
  be: 'Belarusian (Cyrillic script, polite "вы")',
  az: 'Azerbaijani (Latin script ONLY, polite "siz")',
  tk: 'Turkmen (Latin script ONLY, polite "siz")',
  ro: 'Romanian (polite "dumneavoastră")',
  de: 'German (polite "Sie")',
  fr: 'French (polite "vous")',
  es: 'Spanish (polite "usted")',
  it: 'Italian (polite "Lei")',
  pl: 'Polish (polite "Państwo" or impersonal business UI)',
  pt: 'Portuguese (European Portuguese, polite "o senhor/você" business UI)',
  nl: 'Dutch (polite "u")',
};

export function pluralCategories(locale: TargetLocale): string[] {
  const raw = new Intl.PluralRules(FORMAT_LOCALES[locale]).resolvedOptions().pluralCategories;
  const set = new Set<string>(raw);
  return PLURAL_ORDER.filter((cat) => set.has(cat));
}

export interface AutoTranslateItem {
  key: string;
  ru: string;
}

export interface AutoTranslateResult {
  accepted: Record<string, string>;
  rejected: string[];
}

function markupSignature(text: string): string {
  const boldCount = (text.match(/\*\*/g) || []).length;
  const links = [...text.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]).sort();
  return `${boldCount}|${links.join(',')}`;
}

export function buildAutoTranslatePrompt(
  locale: TargetLocale,
  items: readonly AutoTranslateItem[],
  glossary?: readonly GlossaryEntry[],
): { system: string; user: string } {
  const cats = pluralCategories(locale).join(', ');
  const dynamicGlossary = glossary && glossary.length > 0 ? formatGlossaryForPrompt(locale, glossary) : '';
  const glossaryLines = dynamicGlossary || [
    '   - накладная -> invoice / delivery note (pick one consistent term for the target language)',
    '   - приходная накладная -> goods receipt / purchase invoice',
    '   - поставщик -> supplier',
    '   - контрагент -> counterparty',
    '   - номенклатура -> product catalog / nomenclature',
    '   - платёжное поручение / платёжка -> payment order',
    '   - сверка сумм -> total verification',
    '   - пересчёт упаковок -> unit / pack conversion',
    '   - открытая бета -> open beta',
  ].join('\n');
  const system = [
    'You are a professional UI and SaaS product translator for ScanFlow (a B2B invoice OCR and 1C integration platform).',
    `Translate every Russian UI/content string into ${TARGET_NAMES[locale]}.`,
    'Rules:',
    '1. Return ONLY a valid JSON object mapping each exact input key to its translated string. No markdown fences, no commentary.',
    '2. Keep brand and technical names unchanged: ScanFlow, 1C / 1С:УНФ, PDF, JPG, PNG, XML, OCR, Telegram, Sber / Sberbank, API, MCP, ROBOKASSA.',
    '3. Domain glossary (keep terminology consistent across all strings):',
    glossaryLines,
    '4. Keep EVERY ICU placeholder ({name}, {count}, {date}, etc.) and HTML/rich tags (<b>...</b>) EXACTLY intact with the same argument names.',
    `5. For ICU plural blocks, use target language plural categories (${cats}) and always keep "other {...}".`,
    '6. Preserve markdown bold markers (**) and link URLs (](url)) exactly.',
    '7. Keep translations concise and natural for web/mobile buttons, navigation, forms, and documentation. Never leave untranslated Russian words in non-Cyrillic languages.',
  ].join('\n');

  const payload: Record<string, string> = {};
  for (const item of items) payload[item.key] = item.ru;
  const user = JSON.stringify(payload, null, 2);
  return { system, user };
}

function stripJsonFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced ? fenced[1].trim() : trimmed;
}

export function parseAutoTranslateReply(
  rawText: string,
  items: readonly AutoTranslateItem[],
  locale?: TargetLocale,
  extraAllowedCyrillic: readonly string[] = [],
): AutoTranslateResult {
  const cleaned = stripJsonFence(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      parsed = JSON.parse(cleaned.slice(start, end + 1));
    } else {
      throw new Error('Model did not return a JSON object');
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Model reply is not a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  const accepted: Record<string, string> = {};
  const rejected: string[] = [];

  for (const item of items) {
    const val = obj[item.key];
    if (typeof val !== 'string' || val.length > MAX_TRANSLATION_LENGTH || !val.trim() || val.includes('\uFFFD')) {
      rejected.push(item.key);
      continue;
    }
    if (locale && hasUnexpectedCyrillic(locale, val, extraAllowedCyrillic)) {
      rejected.push(item.key);
      continue;
    }
    const argsCheck = argumentsMatch(item.ru, val);
    if (!argsCheck.ok) {
      rejected.push(item.key);
      continue;
    }
    if (markupSignature(item.ru) !== markupSignature(val)) {
      rejected.push(item.key);
      continue;
    }
    accepted[item.key] = val;
  }
  return { accepted, rejected };
}

export async function isAiConfiguredForTranslations(): Promise<
  { ok: true; engine: AiEngine } | { ok: false; detail: string; engine?: AiEngine; retryAtMs?: number }
> {
  try {
    // Без явного target проверяется диспетчер накладных. Переводы идут через aiText напрямую.
    const state = await aiEngineState(await resolveAiTarget());
    if (!state.available) {
      const retryAtMs = state.reason === 'rate_limited' && state.retryAtMs && state.retryAtMs > Date.now()
        ? state.retryAtMs : undefined;
      return { ok: false, detail: state.text, engine: state.engine, retryAtMs };
    }
    return { ok: true, engine: state.engine };
  } catch (err) {
    return { ok: false, detail: (err as Error).message };
  }
}

/** Выполняет перевод одной пачки строк строго через ИИ-шлюз ScanFlow (`aiText`). */
export async function translateBatchWithAi(
  locale: TargetLocale,
  items: readonly AutoTranslateItem[],
  expectedEngine?: AiEngine | null,
): Promise<AutoTranslateResult> {
  if (items.length === 0) return { accepted: {}, rejected: [] };
  const target = await resolveAiTarget();
  if (expectedEngine && expectedEngine !== target.engine) {
    throw new AiUnavailableError('not_connected', null, 'Движок перевода изменился', expectedEngine);
  }
  const state = await aiEngineState(target);
  if (!state.available) {
    throw new AiUnavailableError(state.reason ?? 'not_connected', state.retryAtMs, state.text, target.engine);
  }
  const glossary = await listGlossary().catch(() => []);
  const extraAllowed = glossaryAllowedCyrillicTerms(glossary);
  const { system, user } = buildAutoTranslatePrompt(locale, items, glossary);
  const res = await aiText({
    target,
    label: `i18n auto-translate ${locale} (${items.length})`,
    system: [system],
    content: user,
    effort: 'low',
    maxOutputTokens: 16_000,
    thinking: 'disabled',
    timeoutMs: 120_000,
    retries: 1,
  });
  return parseAutoTranslateReply(res.text, items, locale, extraAllowed);
}
