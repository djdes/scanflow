/**
 * Anti-clone guard: pure scoring of what one account's browser session did in
 * the last 10 minutes. No I/O here — see guard.ts for the middleware.
 * The score only triggers an e-mail confirmation code; it never deletes or
 * blocks anything by itself.
 */

export const WINDOW_MS = 10 * 60 * 1000;
export const BURST_MS = 30 * 1000;
export const CHALLENGE_SCORE = 70;

/**
 * ScanFlow has 15 sections for an ordinary user (see SECTION_GROUP). HIGH means
 * «almost the whole product», MID — «more than half». Breadth alone (45) never
 * reaches the challenge score.
 */
export const BREADTH_HIGH = 14;
export const BREADTH_MID = 9;
export const BURST_SECTIONS = 8;
/** A browser restoring several cabinet tabs at once can open 9 sections before any input. */
export const NO_HUMAN_MIN_SECTIONS = 10;
export const NO_SIGNALS_REQUESTS = 60;

/** API mounts that are widgets or helpers of one screen rather than sections of their own. */
const SECTION_GROUP: Record<string, string> = {
  'unit-cost': 'invoices',
  'recognition-queue': 'invoices',
  upload: 'invoices',
  ai: 'settings',
  chatgpt: 'settings',
  golden: 'settings',
  users: 'settings',
  webhook: 'settings',
  debug: 'settings',
  translations: 'settings',
  push: 'profile',
  auth: 'profile',
  'product-assistant': 'profile',
  onec: 'profile', // for ordinary users: the 1C pairing widget of the profile page
};

/** `/api/invoices/12/photos/1.jpg` → `invoices`; non-API paths → null. */
export function sectionOf(path: string): string | null {
  const parts = path.split('/').filter(Boolean);
  if (parts[0]?.toLowerCase() !== 'api' || !parts[1]) return null;
  const mount = parts[1].toLowerCase();
  return SECTION_GROUP[mount] ?? mount;
}

/** Browser automation and AI agents: the name counts on any request. */
const AGENT_UA = new RegExp([
  'HeadlessChrome', 'Playwright', 'Puppeteer', 'Selenium', 'PhantomJS',
  'GPTBot', 'ClaudeBot', 'Claude-User', 'anthropic-ai', 'ChatGPT-User',
  'OAI-SearchBot', 'PerplexityBot', 'CCBot', 'Bytespider',
].join('|'), 'i');

/** HTTP libraries are ordinary for integrations with an account key: the name counts on browser-like requests only. */
const LIBRARY_UA = new RegExp([
  'curl/', 'Wget', 'python-', 'aiohttp', 'httpx', '^node\\b', 'node-fetch', 'undici',
  'axios/', 'Go-http-client', 'Scrapy', 'libwww',
].join('|'), 'i');

export function isAutomationUa(userAgent: string, browserLike: boolean): boolean {
  return AGENT_UA.test(userAgent) || (browserLike && LIBRARY_UA.test(userAgent));
}

/** Header the web app adds to its API calls: navigator.webdriver and the number of real input events. */
export interface UiSignals {
  webdriver: boolean;
  human: number;
}

export function parseUiSignals(value: unknown): UiSignals | null {
  if (typeof value !== 'string') return null;
  const match = /^w=([01]);h=(\d{1,7})$/.exec(value.trim());
  if (!match) return null;
  return { webdriver: match[1] === '1', human: Math.min(Number(match[2]), 10_000) };
}

export interface Signals {
  trap: boolean;
  automationUa: boolean;
  webdriver: boolean;
  sections: number;
  burstSections: number;
  requests: number;
  headerSeen: boolean;
  /** At least one request looked like a browser's (guard.ts). */
  browserSeen: boolean;
  humanEvents: number;
}

export interface Score {
  score: number;
  reasons: string[];
}

/** `cleared` — the owner already confirmed with a code, so browsing breadth is not suspicious. */
export function scoreSignals(signals: Signals, cleared: boolean): Score {
  const reasons: string[] = [];
  let score = 0;
  const add = (reason: string, points: number): void => {
    reasons.push(reason);
    score += points;
  };

  if (signals.trap) add('trap', 100);
  if (signals.automationUa) add('automationUa', 70);
  if (signals.webdriver) add('webdriver', 70);
  if (signals.headerSeen && signals.sections >= NO_HUMAN_MIN_SECTIONS
    && signals.humanEvents < 2 * signals.sections) add('noHuman', 35);
  if (!cleared) {
    if (signals.sections >= BREADTH_HIGH) add('breadthHigh', 45);
    else if (signals.sections >= BREADTH_MID) add('breadthMid', 25);
    if (signals.burstSections >= BURST_SECTIONS) add('burst', 30);
    // A browser without the header is an older copy of the web app still open in a tab.
    if (!signals.headerSeen && !signals.browserSeen && signals.requests >= NO_SIGNALS_REQUESTS) {
      add('noClientSignals', 30);
    }
  }
  return { score, reasons };
}
