import { FORMAT_LOCALES, type Locale } from './locales';

/**
 * Чистый разбор, проверка аргументов и форматирование сообщений с ICU-подстановками:
 * `{name}`, `{count, plural, one {...} other {...}}`, `{kind, select, a {...} other {...}}`,
 * теги вида `<b>...</b>`. Без внешних зависимостей — общий для проверки правок,
 * автоперевода и рендера.
 */

const TAG_RE = /<([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>|<\/([a-zA-Z][a-zA-Z0-9]*)>/g;

function readBalancedBlock(input: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < input.length; i++) {
    const ch = input[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error(`Unclosed brace at position ${openIndex}`);
}

function parseBranchMap(body: string): Record<string, string> {
  const branches: Record<string, string> = {};
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i])) i++;
    if (i >= body.length) break;
    const keyStart = i;
    while (i < body.length && !/[\s{]/.test(body[i])) i++;
    const key = body.slice(keyStart, i);
    if (!key) throw new Error(`Expected selector keyword at position ${i}`);
    while (i < body.length && /\s/.test(body[i])) i++;
    if (body[i] !== '{') throw new Error(`Expected '{' after selector "${key}"`);
    const end = readBalancedBlock(body, i);
    branches[key] = body.slice(i + 1, end);
    i = end + 1;
  }
  if (!Object.keys(branches).length) throw new Error('Empty plural/select block');
  if (!Object.hasOwn(branches, 'other')) throw new Error('Missing required "other" branch');
  return branches;
}

function visitMessage(message: string, args: Set<string>, inTag = false): void {
  const openTags: string[] = [];
  if (!inTag) {
    TAG_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TAG_RE.exec(message)) !== null) {
      if (m[0].endsWith('/>')) continue;
      if (m[1]) {
        openTags.push(m[1]);
        args.add(`${m[1]}:tag`);
      } else if (m[2]) {
        const last = openTags.pop();
        if (last !== m[2]) throw new Error(`Mismatched tag </${m[2]}>`);
      }
    }
    if (openTags.length) throw new Error(`Unclosed tag <${openTags[openTags.length - 1]}>`);
  }

  for (let i = 0; i < message.length; i++) {
    const ch = message[i];
    if (ch === '}') throw new Error(`Unexpected '}' at position ${i}`);
    if (ch !== '{') continue;
    const end = readBalancedBlock(message, i);
    const inner = message.slice(i + 1, end).trim();
    if (!inner) throw new Error(`Empty placeholder at position ${i}`);

    const firstComma = inner.indexOf(',');
    if (firstComma === -1) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(inner)) {
        throw new Error(`Invalid argument name "${inner}"`);
      }
      args.add(`${inner}:argument`);
    } else {
      const name = inner.slice(0, firstComma).trim();
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
        throw new Error(`Invalid argument name "${name}"`);
      }
      const rest = inner.slice(firstComma + 1);
      const secondComma = rest.indexOf(',');
      const kind = (secondComma === -1 ? rest : rest.slice(0, secondComma)).trim();
      if (kind === 'number' || kind === 'date' || kind === 'time') {
        args.add(`${name}:${kind}`);
      } else if (kind === 'plural' || kind === 'selectordinal' || kind === 'select') {
        if (secondComma === -1) throw new Error(`Missing branches for "${name}"`);
        const normalizedKind = kind === 'select' ? 'select' : (kind === 'selectordinal' ? 'ordinal' : 'cardinal');
        args.add(`${name}:${normalizedKind}`);
        const branches = parseBranchMap(rest.slice(secondComma + 1));
        for (const branchText of Object.values(branches)) {
          visitMessage(branchText, args, true);
        }
      } else {
        throw new Error(`Unknown placeholder type "${kind}"`);
      }
    }
    i = end;
  }
}

/** Список сигнатур подстановок (`count:cardinal`, `name:argument`, `b:tag`), отсортированный. */
export function messageArguments(message: string): string[] {
  const args = new Set<string>();
  visitMessage(message, args);
  return [...args].sort();
}

/** Имена аргументов для подсказки под полем ввода: `['count', 'name']`. */
export function placeholderNames(message: string): string[] {
  try {
    return [...new Set(messageArguments(message).map(arg => arg.split(':')[0]))];
  } catch {
    return [];
  }
}

/** Форматирует сообщение с простыми подстановками, plural и select. */
export function formatMessage(
  message: string,
  params: Record<string, string | number | null | undefined> = {},
  locale: Locale = 'ru',
): string {
  let out = '';
  for (let i = 0; i < message.length; i++) {
    if (message[i] !== '{') {
      out += message[i];
      continue;
    }
    let end: number;
    try {
      end = readBalancedBlock(message, i);
    } catch {
      out += message[i];
      continue;
    }
    const inner = message.slice(i + 1, end).trim();
    const firstComma = inner.indexOf(',');
    if (firstComma === -1) {
      const val = params[inner];
      out += val === undefined || val === null ? `{${inner}}` : String(val);
    } else {
      const name = inner.slice(0, firstComma).trim();
      const rest = inner.slice(firstComma + 1);
      const secondComma = rest.indexOf(',');
      const kind = (secondComma === -1 ? rest : rest.slice(0, secondComma)).trim();
      const val = params[name];
      if ((kind === 'plural' || kind === 'selectordinal') && secondComma !== -1) {
        try {
          const branches = parseBranchMap(rest.slice(secondComma + 1));
          const num = Number(val ?? 0);
          const exact = `=${num}`;
          const rules = new Intl.PluralRules(FORMAT_LOCALES[locale], {
            type: kind === 'selectordinal' ? 'ordinal' : 'cardinal',
          });
          const cat = rules.select(num);
          const chosen = branches[exact] ?? branches[cat] ?? branches.other;
          const formattedNum = new Intl.NumberFormat(FORMAT_LOCALES[locale]).format(num);
          out += formatMessage(chosen.replace(/#/g, formattedNum), params, locale);
        } catch {
          out += `{${inner}}`;
        }
      } else if (kind === 'select' && secondComma !== -1) {
        try {
          const branches = parseBranchMap(rest.slice(secondComma + 1));
          const chosen = branches[String(val ?? '')] ?? branches.other;
          out += formatMessage(chosen, params, locale);
        } catch {
          out += `{${inner}}`;
        }
      } else if (kind === 'number' && val !== undefined && val !== null) {
        out += new Intl.NumberFormat(FORMAT_LOCALES[locale]).format(Number(val));
      } else {
        out += val === undefined || val === null ? `{${inner}}` : String(val);
      }
    }
    i = end;
  }
  return out;
}
