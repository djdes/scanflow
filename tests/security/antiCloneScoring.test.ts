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

const T0 = Date.UTC(2026, 11, 24, 9, 0, 0);

interface Visit { page: string; at: number }

/** Replays page visits; returns the highest score seen along the way. */
function replay(visits: Visit[], options: { human?: number; header?: boolean; ua?: boolean } = {}) {
  const { human = 25, header = true, ua = false } = options;
  const window = new ActivityWindow();
  let worst = 0;
  let reasons: string[] = [];
  for (const visit of visits) {
    PAGES[visit.page].forEach((mount, i) => {
      const now = T0 + visit.at * 1000 + i * 50;
      window.record(now, {
        section: sectionOf(`/api/${mount}`),
        automationUa: ua,
        signals: header ? { webdriver: false, human: i === 0 ? human : 0 } : null,
      });
      const result = scoreSignals(window.snapshot(now), false);
      if (result.score > worst) { worst = result.score; reasons = result.reasons; }
    });
  }
  return { worst, reasons, window };
}

const every = (pages: string[], seconds: number): Visit[] => pages.map((page, i) => ({ page, at: i * seconds }));
const ALL_PAGES = Object.keys(PAGES);

describe('anti-clone scoring', () => {
  it('groups helper mounts into the screen they belong to', () => {
    expect(sectionOf('/api/invoices/12/photos/1.jpg')).toBe('invoices');
    expect(sectionOf('/API/Recognition-Queue')).toBe('invoices');
    expect(sectionOf('/api/chatgpt/status')).toBe('settings');
    expect(sectionOf('/api/product-assistant/search')).toBe('profile');
    expect(sectionOf('/health')).toBeNull();
  });

  it('knows automation user agents, but not ordinary browsers or 1C', () => {
    expect(isAutomationUa('Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/140.0 Safari/537.36')).toBe(true);
    expect(isAutomationUa('python-requests/2.32.0')).toBe(true);
    expect(isAutomationUa('Mozilla/5.0 (compatible; ClaudeBot/1.0)')).toBe(true);
    expect(isAutomationUa('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Version/26.0 Mobile/15E148 Safari/604.1')).toBe(false);
    expect(isAutomationUa('Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36')).toBe(false);
    expect(isAutomationUa('1C+Enterprise/8.3')).toBe(false);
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

  it('a headless agent is challenged on its first request', () => {
    expect(replay(every(['boot'], 1), { ua: true }).worst).toBeGreaterThanOrEqual(CHALLENGE_SCORE);
  });

  it('a scripted sweep without real input is challenged', () => {
    const { worst, reasons } = replay(every(ALL_PAGES, 2), { human: 0 });
    expect(reasons).toEqual(expect.arrayContaining(['noHuman', 'burst']));
    expect(worst).toBeGreaterThanOrEqual(CHALLENGE_SCORE);
  });

  it('an API crawler without the app header is challenged once it has swept the product', () => {
    const visits = [...every(ALL_PAGES, 3), ...every(ALL_PAGES, 3).map(v => ({ ...v, at: v.at + 60 }))];
    const { worst, reasons } = replay(visits, { header: false });
    expect(reasons).toContain('noClientSignals');
    expect(worst).toBeGreaterThanOrEqual(CHALLENGE_SCORE);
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
