/**
 * Anti-clone guard state: in process memory only (ScanFlow runs as one PM2
 * process), bounded by the number of accounts and by TTL. A restart forgets it,
 * which only means the guard starts counting again.
 */
import { BURST_MS, WINDOW_MS, type Signals, type UiSignals } from './scoring';

interface Bucket {
  minute: number;
  requests: number;
  human: number;
  withSignals: number;
}

export interface RecordedRequest {
  section: string | null;
  automationUa: boolean;
  browserLike: boolean;
  signals: UiSignals | null;
}

/** What one account did in the last 10 minutes: one entry per section and one per minute. */
export class ActivityWindow {
  private sections = new Map<string, number>();
  private buckets: Bucket[] = [];
  private webdriverAt = 0;
  private automationAt = 0;
  private browserAt = 0;
  private trapAt = 0;

  record(now: number, request: RecordedRequest): void {
    const minute = Math.floor(now / 60_000);
    let bucket = this.buckets[this.buckets.length - 1];
    if (!bucket || bucket.minute !== minute) {
      this.prune(now);
      bucket = { minute, requests: 0, human: 0, withSignals: 0 };
      this.buckets.push(bucket);
    }
    bucket.requests++;
    if (request.signals) {
      bucket.withSignals++;
      bucket.human += request.signals.human;
      if (request.signals.webdriver) this.webdriverAt = now;
    }
    if (request.automationUa) this.automationAt = now;
    if (request.browserLike) this.browserAt = now;
    if (request.section) this.sections.set(request.section, now);
  }

  trap(now: number): void {
    this.trapAt = now;
  }

  /** After a confirmation only new evidence counts. */
  reset(): void {
    this.sections.clear();
    this.buckets = [];
    this.webdriverAt = 0;
    this.automationAt = 0;
    this.browserAt = 0;
    this.trapAt = 0;
  }

  snapshot(now: number): Signals {
    this.prune(now);
    const since = now - WINDOW_MS;
    let burstSections = 0;
    for (const seen of this.sections.values()) if (seen > now - BURST_MS) burstSections++;
    let requests = 0;
    let humanEvents = 0;
    let withSignals = 0;
    for (const bucket of this.buckets) {
      requests += bucket.requests;
      humanEvents += bucket.human;
      withSignals += bucket.withSignals;
    }
    return {
      trap: this.trapAt > since,
      automationUa: this.automationAt > since,
      webdriver: this.webdriverAt > since,
      sections: this.sections.size,
      burstSections,
      requests,
      headerSeen: withSignals > 0,
      browserSeen: this.browserAt > since,
      humanEvents,
    };
  }

  private prune(now: number): void {
    const firstMinute = Math.floor((now - WINDOW_MS) / 60_000) + 1;
    if (this.buckets.length && this.buckets[0].minute < firstMinute) {
      this.buckets = this.buckets.filter(b => b.minute >= firstMinute);
    }
    for (const [section, seen] of this.sections) {
      if (seen <= now - WINDOW_MS) this.sections.delete(section);
    }
  }
}

export interface Challenge {
  channel: 'email' | 'telegram';
  /** Masked address shown to the person, e.g. `a***@mail.ru`. */
  hint: string;
  until: number;
}

export interface PendingCode {
  hash: Buffer;
  expiresAt: number;
  attempts: number;
}

export interface AccountState {
  window: ActivityWindow;
  challenge: Challenge | null;
  code: PendingCode | null;
  codeSentAt: number[];
  clearedUntil: number;
  /** Delivery failed or no channel: do not challenge until then. */
  suppressedUntil: number;
  throttleNextAt: number;
  alertedAt: Map<string, number>;
  touchedAt: number;
}

const IDLE_TTL_MS = 24 * 60 * 60 * 1000;

export class AccountStore {
  private readonly accounts = new Map<number, AccountState>();

  constructor(private readonly limit = 20_000) {}

  get(userId: number, now: number): AccountState {
    let state = this.accounts.get(userId);
    if (state) {
      this.accounts.delete(userId);
    } else {
      state = {
        window: new ActivityWindow(),
        challenge: null,
        code: null,
        codeSentAt: [],
        clearedUntil: 0,
        suppressedUntil: 0,
        throttleNextAt: 0,
        alertedAt: new Map(),
        touchedAt: now,
      };
    }
    state.touchedAt = now;
    this.accounts.set(userId, state);
    while (this.accounts.size > this.limit) {
      const oldest = this.accounts.keys().next().value;
      if (oldest === undefined) break;
      this.accounts.delete(oldest);
    }
    return state;
  }

  peek(userId: number): AccountState | undefined {
    return this.accounts.get(userId);
  }

  sweep(now: number): void {
    for (const [userId, state] of this.accounts) {
      if (now - state.touchedAt < IDLE_TTL_MS) continue;
      if (state.clearedUntil > now || (state.challenge && state.challenge.until > now)) continue;
      this.accounts.delete(userId);
    }
  }

  clear(): void {
    this.accounts.clear();
  }

  get size(): number {
    return this.accounts.size;
  }
}
