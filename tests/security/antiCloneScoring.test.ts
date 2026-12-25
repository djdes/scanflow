import { describe, it, expect } from 'vitest';
import {
  CHALLENGE_SCORE, isAutomationUa, parseUiSignals, scoreSignals, sectionOf,
} from '../../src/security/antiClone/scoring';
import { ActivityWindow } from '../../src/security/antiClone/state';

// API sections each page of the web app calls for an ordinary user (recorded on the dev stand).
const PAGES: Record<string, string[]> = {
  boot: ['recognition-queue', 'invoices', 'unit-cost', 'sber', 'ai'],
  card: ['invoices', 'nomenclature', 'sber'],
  upload: ['invoices', 'sber'],
  queue: ['invoices', 'queue', 'sber'],
  quality: ['invoices', 'analytics', 'sber', 'recognition-queue'],
  mappings: ['invoices', 'mappings', 'sber'],
  newItems: ['invoices', 'new-items', 'sber'],
  learning: ['invoices', 'learning', 'sber'],
  suppliers: ['invoices', 'suppliers', 'sber'],
  operations: ['invoices', 'operations', 'inbound', 'sber', 'recognition-queue'],
  integrationsLog: ['invoices', 'integrations', 'sber'],
  settings: ['invoices', 'settings', 'chatgpt', 'users', 'golden', 'sber', 'ai'],
  billing: ['invoices', 'billing', 'sber'],
  profile: ['invoices', 'profile', 'sber', 'onec', 'product-assistant', 'recognition-queue'],
};

// A full tour of the menu and its tabs by a person, recorded in a browser after onboarding.
const TOUR: string[][] = [
  ['recognition-queue', 'unit-cost/suggestions', 'invoices/stats', 'invoices', 'ai/status'],
  ['operations/overview', 'inbound/status'],
  ['analytics/suppliers'],
  ['analytics/prices', 'recognition-queue'],
  ['nomenclature', 'mappings/rejections/list', 'mappings'],
  ['new-items'],
  ['learning/proposals', 'learning/rules', 'recognition-queue'],
  ['suppliers'],
  ['settings/analyzer', 'chatgpt', 'users', 'users/companies', 'settings/engine-flags', 'golden/runs', 'ai/status'],
  ['sber/status', 'recognition-queue'],
  [], // two tabs that needed no new calls
  [],
  ['integrations/log'],
  ['onec/pairing-status', 'product-assistant/config', 'recognition-queue'],
  ['billing'],
  ['unit-cost/suggestions', 'invoices/stats', 'invoices', 'ai/status'],
  ['queue', 'recognition-queue'],
  ['invoices/trash'],
  ['unit-cost/suggestions', 'invoices/stats', 'invoices', 'ai/status'],
];

// Invoices, mappings, suppliers, operations and profile restored at once: recorded in a browser
// (without the calls the guard never counts).
const FIVE_TABS = [
  'recognition-queue', 'unit-cost/suggestions', 'invoices', 'invoices/stats', 'recognition-queue',
  'nomenclature', 'recognition-queue', 'suppliers', 'mappings/rejections/list', 'mappings',
  'inbound/status', 'operations/overview', 'recognition-queue', 'ai/status', 'recognition-queue',
  'onec/pairing-status', 'product-assistant/config',
];

// The same five tabs while the onboarding banner is showing: every tab also asks for the bank status.
const FIVE_TABS_ONBOARDING = [
  'recognition-queue', 'unit-cost/suggestions', 'invoices/stats', 'invoices',
  'recognition-queue', 'suppliers', 'nomenclature', 'invoices/stats', 'recognition-queue',
  'invoices/stats', 'invoices/stats', 'invoices/stats', 'inbound/status', 'recognition-queue',
  'sber/status', 'invoices/stats', 'mappings/rejections/list', 'sber/status', 'sber/status',
  'operations/overview', 'ai/status', 'mappings', 'recognition-queue', 'invoices/stats',
  'sber/status', 'onec/pairing-status', 'product-assistant/config', 'sber/status',
];

const T0 = Date.UTC(2026, 11, 24, 9, 0, 0);

interface Visit { page: string; at: number }

interface Options { human?: number; header?: boolean; browser?: boolean; ua?: boolean }

/** Replays API calls, one batch per visit; returns the highest score seen along the way. */
function replayCalls(batches: Array<{ calls: string[]; at: number }>, options: Options = {}) {
  const { human = 25, header = true, browser = header, ua = false } = options;
  const window = new ActivityWindow();
  let worst = 0;
  let reasons: string[] = [];
  for (const batch of batches) {
    batch.calls.forEach((call, i) => {
      const now = T0 + batch.at * 1000 + i * 20;
      window.record(now, {
        section: sectionOf(`/api/${call}`),
        automationUa: ua,
        browserLike: browser,
        signals: header ? { webdriver: false, human: i === 0 ? human : 0 } : null,
      });
      const result = scoreSignals(window.snapshot(now), false);
      if (result.score > worst) { worst = result.score; reasons = result.reasons; }
    });
  }
  return { worst, reasons, window };
}

const replay = (visits: Visit[], options: Options = {}) =>
  replayCalls(visits.map(v => ({ calls: PAGES[v.page], at: v.at })), options);

/** `rounds` full tours in a row, `seconds` per page. */
const tour = (seconds: number, rounds = 1) =>
  Array.from({ length: rounds }, () => TOUR).flat().map((calls, i) => ({ calls, at: i * seconds }));

const every = (pages: string[], seconds: number): Visit[] => pages.map((page, i) => ({ page, at: i * seconds }));
const ALL_PAGES = Object.keys(PAGES);

describe('anti-clone scoring', () => {
  it('groups helper mounts into the screen they belong to', () => {
    expect(sectionOf('/api/invoices/12/photos/1.jpg')).toBe('invoices');
    expect(sectionOf('/API/Recognition-Queue')).toBe('invoices');
    expect(sectionOf('/api/chatgpt/status')).toBe('settings');
    expect(sectionOf('/api/product-assistant/search')).toBe('profile');
    expect(sectionOf('/api/onec/pairing-status')).toBe('profile');
    expect(sectionOf('/health')).toBeNull();
  });

  it('counts browser automation and AI agent names on any request', () => {
    for (const ua of [
      'Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/140.0 Safari/537.36',
      'Playwright/1.56.0', 'Mozilla/5.0 Puppeteer', 'selenium/4.1 (python linux)',
      'Mozilla/5.0 (compatible; PhantomJS/2.1)', 'Mozilla/5.0 (compatible; GPTBot/1.2)',
      'Mozilla/5.0 (compatible; ClaudeBot/1.0)', 'Claude-User/1.0', 'anthropic-ai',
      'Mozilla/5.0 (compatible; ChatGPT-User/1.0)', 'OAI-SearchBot/1.0',
      'Mozilla/5.0 (compatible; PerplexityBot/1.0)', 'CCBot/2.0', 'Bytespider',
    ]) {
      expect(isAutomationUa(ua, false), ua).toBe(true);
      expect(isAutomationUa(ua, true), ua).toBe(true);
    }
  });

  it('counts HTTP library names only on browser-like requests', () => {
    for (const ua of [
      'curl/8.5.0', 'Wget/1.21.4', 'python-requests/2.32.0', 'Python-urllib/3.12', 'python-httpx/0.27.0',
      'Python/3.12 aiohttp/3.9.5', 'node', 'node-fetch/1.0', 'undici', 'axios/1.7.0', 'Go-http-client/2.0',
      'Scrapy/2.11.0', 'libwww-perl/6.72',
    ]) {
      expect(isAutomationUa(ua, false), ua).toBe(false);
      expect(isAutomationUa(ua, true), ua).toBe(true);
    }
  });

  it('never counts ordinary browsers or 1C', () => {
    for (const ua of [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Version/26.0 Mobile/15E148 Safari/604.1',
      'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:145.0) Gecko/20100101 Firefox/145.0',
      '1C+Enterprise/8.3',
    ]) {
      expect(isAutomationUa(ua, false), ua).toBe(false);
      expect(isAutomationUa(ua, true), ua).toBe(false);
    }
  });

  it('reads the client header strictly', () => {
    expect(parseUiSignals('w=0;h=12')).toEqual({ webdriver: false, human: 12 });
    expect(parseUiSignals('w=1;h=99999')).toEqual({ webdriver: true, human: 10_000 });
    expect(parseUiSignals('h=12')).toBeNull();
    expect(parseUiSignals(undefined)).toBeNull();
  });

  it('a new user going through onboarding stays below the threshold', () => {
    const onboarding = every(['boot', 'upload', 'card', 'settings', 'profile', 'suppliers', 'mappings', 'operations', 'boot'], 10);
    expect(replay(onboarding).worst).toBeLessThan(CHALLENGE_SCORE);
  });

  it('a person reading every page one by one is not challenged: breadth alone never reaches the threshold', () => {
    const { worst, reasons } = replay(every(ALL_PAGES, 25));
    expect(reasons).toContain('breadthHigh');
    expect(worst).toBeLessThan(CHALLENGE_SCORE);
  });

  it('a person touring every page and tab at five seconds each is not challenged', () => {
    const { worst, window } = replayCalls(tour(5));
    expect(window.snapshot(T0 + 19 * 5000).sections).toBe(15);
    expect(worst).toBeLessThan(CHALLENGE_SCORE);
  });

  it('five cabinet pages restored at once are not challenged', () => {
    const { worst, window } = replayCalls([{ calls: FIVE_TABS, at: 0 }], { human: 0 });
    expect(window.snapshot(T0 + 1000)).toMatchObject({ sections: 8, burstSections: 8, humanEvents: 0 });
    expect(worst).toBeLessThan(CHALLENGE_SCORE);
  });

  it('five tabs restored while the onboarding banner is showing are not challenged', () => {
    const { worst, window } = replayCalls([{ calls: FIVE_TABS_ONBOARDING, at: 0 }], { human: 0 });
    expect(window.snapshot(T0 + 1000)).toMatchObject({ sections: 9, burstSections: 9, humanEvents: 0 });
    expect(worst).toBeLessThan(CHALLENGE_SCORE);
  });

  it('a tenth section opened at once without any input is challenged', () => {
    const calls = [...FIVE_TABS_ONBOARDING, 'billing'];
    const { worst, reasons } = replayCalls([{ calls, at: 0 }], { human: 0 });
    expect(reasons).toEqual(['noHuman', 'breadthMid', 'burst']);
    expect(worst).toBeGreaterThanOrEqual(CHALLENGE_SCORE);
  });

  it('a headless agent is challenged on its first request', () => {
    expect(replay(every(['boot'], 1), { ua: true }).worst).toBeGreaterThanOrEqual(CHALLENGE_SCORE);
  });

  it('a scripted sweep without real input is challenged', () => {
    const { worst, reasons } = replay(every(ALL_PAGES, 2), { human: 0 });
    expect(reasons).toEqual(expect.arrayContaining(['noHuman', 'breadthHigh', 'burst']));
    expect(worst).toBeGreaterThanOrEqual(CHALLENGE_SCORE);
  });

  it('an API crawler without the app header is challenged once it has swept the product', () => {
    const visits = [...every(ALL_PAGES, 3), ...every(ALL_PAGES, 3).map(v => ({ ...v, at: v.at + 60 }))];
    const { worst, reasons } = replay(visits, { header: false });
    expect(reasons).toContain('noClientSignals');
    expect(worst).toBeGreaterThanOrEqual(CHALLENGE_SCORE);
  });

  it('a slow script crawl of the whole product is challenged too', () => {
    const visits = [...every(ALL_PAGES, 20), ...every(ALL_PAGES, 20).map(v => ({ ...v, at: v.at + 280 }))];
    const { worst, reasons } = replay(visits, { header: false });
    expect(reasons).toEqual(['breadthHigh', 'noClientSignals']);
    expect(worst).toBeGreaterThanOrEqual(CHALLENGE_SCORE);
  });

  it('a tab still running the previous web app is not scored for the missing header', () => {
    // Over 60 requests from a real browser that does not send the app header yet.
    const oldTab = replayCalls(tour(8, 2), { header: false, browser: true });
    expect(oldTab.reasons).not.toContain('noClientSignals');
    expect(oldTab.worst).toBeLessThan(CHALLENGE_SCORE);
    const script = replayCalls(tour(8, 2), { header: false });
    expect(script.reasons).toContain('noClientSignals');
    expect(script.worst).toBeGreaterThanOrEqual(CHALLENGE_SCORE);
  });

  it('the honeypot alone is enough', () => {
    const window = new ActivityWindow();
    window.trap(T0);
    const result = scoreSignals(window.snapshot(T0 + 1000), false);
    expect(result.score).toBeGreaterThanOrEqual(CHALLENGE_SCORE);
    expect(result.reasons).toEqual(['trap']);
  });

  it('after a confirmation browsing breadth no longer counts, automation still does', () => {
    const { window } = replay(every(ALL_PAGES, 2), { human: 0 });
    const signals = window.snapshot(T0 + 30_000);
    expect(scoreSignals(signals, true).reasons).toEqual(['noHuman']);
    expect(scoreSignals(signals, true).score).toBeLessThan(CHALLENGE_SCORE);
    expect(scoreSignals({ ...signals, webdriver: true }, true).score).toBeGreaterThanOrEqual(CHALLENGE_SCORE);
  });

  it('forgets what is older than ten minutes', () => {
    const { window } = replay(every(ALL_PAGES, 2), { human: 0 });
    const later = window.snapshot(T0 + 11 * 60_000);
    expect(later).toMatchObject({ sections: 0, requests: 0, headerSeen: false });
  });
});
