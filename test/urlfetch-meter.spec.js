import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Code from '../src/Code.js';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';

// Dummy values only.

// A throwaway RSA key stands in for Google's signing key: tests mint
// real RS256 ID tokens and seed the public half as the JWKS script
// property, exactly like production after a key fetch. Dummy data only.
const { publicKey: testPublicKey, privateKey: testPrivateKey } =
  generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEST_KID = 'test-key-1';
const TEST_JWK = {
  ...testPublicKey.export({ format: 'jwk' }),
  kid: TEST_KID,
  alg: 'RS256',
  use: 'sig',
};
const TEST_JWKS = JSON.stringify({ keys: [TEST_JWK] });
const base64Url = (value) => Buffer.from(
  typeof value === 'string' ? value : JSON.stringify(value),
  'utf8',
).toString('base64url');
const makeIdToken = (claims = {}, header = {}) => {
  const now = Math.floor(Date.now() / 1000);
  const signingInput = [
    base64Url({ alg: 'RS256', typ: 'JWT', kid: TEST_KID, ...header }),
    base64Url({
      iss: 'https://accounts.google.com',
      aud: 'client-123',
      exp: now + 3600,
      iat: now,
      email_verified: 'true',
      email: 'owner@example.com',
      ...claims,
    }),
  ].join('.');
  const signature = sign('sha256', Buffer.from(signingInput, 'utf8'), testPrivateKey)
    .toString('base64url');
  return signingInput + '.' + signature;
};

let store;

const pacificFormatDate = (date, timeZone) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const part = (type) => parts.find((p) => p.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
};

beforeEach(() => {
  delete global.LockService;
  // Flush buffered counts left over from a previous test into a
  // throwaway store before installing this test's store.
  global.PropertiesService = {
    getScriptProperties: () => ({
      getProperty: () => null,
      setProperty: () => {},
      getProperties: () => ({}),
      deleteProperty: () => {},
    }),
  };
  Code.flushUrlFetchCount_();
  vi.useFakeTimers();
  // 2026-12-22 05:00 JST = 2026-12-21 12:00 PST (Pacific date differs).
  vi.setSystemTime(new Date('2026-12-22T05:00:00+09:00'));
  store = {
    AVAILABLE_GMAILS: 'owner@example.com',
    GOOGLE_OAUTH_CLIENT_ID: 'client-123',
    GOOGLE_JWKS_JSON: TEST_JWKS,
  };
  global.PropertiesService = {
    getScriptProperties: vi.fn(() => ({
      getProperty: vi.fn((k) => (k in store ? store[k] : null)),
      setProperty: vi.fn((k, v) => { store[k] = v; }),
      getProperties: vi.fn(() => ({ ...store })),
      deleteProperty: vi.fn((k) => { delete store[k]; }),
    })),
  };
  global.Utilities = {
    formatDate: vi.fn(pacificFormatDate),
    DigestAlgorithm: { SHA_256: 'SHA_256' },
    Charset: { UTF_8: 'UTF_8' },
    computeDigest: (algo, input) =>
      [...createHash('sha256').update(String(input), 'utf8').digest()],
  };
  global.UrlFetchApp = {
    fetch: vi.fn(() => ({ getResponseCode: () => 200, getContentText: () => '{}' })),
    fetchAll: vi.fn((reqs) => reqs.map(() => ({}))),
  };
  global.ContentService = {
    MimeType: { JSON: 'application/json', XML: 'text/xml' },
    createTextOutput: vi.fn((content) => ({
      content,
      setMimeType() { return this; },
    })),
  };
});

afterEach(() => {
  vi.useRealTimers();
});

describe('UrlFetch meter', () => {
  it('counts fetch under the Pacific-time date key', () => {
    Code.meteredUrlFetch_('https://example.com/', { muteHttpExceptions: true });
    Code.meteredUrlFetch_('https://example.com/');
    // Buffered in memory until a flush.
    expect(store['urlfetch_count_2026-12-21']).toBeUndefined();
    Code.flushUrlFetchCount_();
    expect(store['urlfetch_count_2026-12-21']).toBe('2');
    expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(2);
  });

  it('counts fetchAll by the number of requests', () => {
    Code.meteredUrlFetchAll_([{ url: 'https://a.example/' }, { url: 'https://b.example/' }]);
    Code.flushUrlFetchCount_();
    expect(store['urlfetch_count_2026-12-21']).toBe('2');
  });

  it('prunes keys older than the last 14 days', () => {
    // Pruning runs once per Pacific day per execution; earlier tests
    // already flushed for 2026-12-21, so run as the next day.
    vi.setSystemTime(new Date('2026-12-23T05:00:00+09:00'));
    store['urlfetch_count_2026-12-08'] = '5';
    store['urlfetch_count_2026-12-09'] = '6';
    Code.recordUrlFetch_(1);
    Code.flushUrlFetchCount_();
    expect(store['urlfetch_count_2026-12-08']).toBeUndefined();
    expect(store['urlfetch_count_2026-12-09']).toBe('6');
  });

  it('never blocks the real request when metering fails', () => {
    global.PropertiesService = {
      getScriptProperties: () => { throw new Error('props down'); },
    };
    expect(() => Code.meteredUrlFetch_('https://example.com/')).not.toThrow();
    expect(() => Code.flushUrlFetchCount_()).not.toThrow();
    expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(1);
  });

  it('serves action=urlfetch_stats behind the existing owner auth', () => {
    store['urlfetch_count_2026-12-20'] = '4';
    const out = Code.doPost({
      postData: {
        contents: JSON.stringify({ action: 'urlfetch_stats', idToken: makeIdToken() }),
      },
    });
    // Local ID-token verification spends no UrlFetch.
    expect(JSON.parse(out.content)).toEqual({
      ok: true,
      counts: { '2026-12-20': 4 },
    });
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
  });

  it('rejects action=urlfetch_stats without auth', () => {
    const out = Code.doPost({
      postData: { contents: JSON.stringify({ action: 'urlfetch_stats' }) },
    });
    expect(JSON.parse(out.content)).toMatchObject({ ok: false, status: 401 });
  });
  it('flushes automatically once 50 counts are pending', () => {
    for (let i = 0; i < 49; i += 1) Code.meteredUrlFetch_('https://example.com/');
    expect(store['urlfetch_count_2026-12-21']).toBeUndefined();
    Code.meteredUrlFetch_('https://example.com/');
    expect(store['urlfetch_count_2026-12-21']).toBe('50');
  });

  it('flushes 10+ seconds after the first pending count only once 20 are pending', () => {
    Code.meteredUrlFetch_('https://example.com/');
    vi.advanceTimersByTime(9999);
    Code.meteredUrlFetch_('https://example.com/');
    expect(store['urlfetch_count_2026-12-21']).toBeUndefined();
    vi.advanceTimersByTime(1);
    // 10+ seconds elapsed but only 2 pending (< 20): no flush.
    Code.meteredUrlFetch_('https://example.com/');
    expect(store['urlfetch_count_2026-12-21']).toBeUndefined();
    for (let i = 0; i < 17; i += 1) Code.meteredUrlFetch_('https://example.com/');
    expect(store['urlfetch_count_2026-12-21']).toBeUndefined();
    // Now 20 are pending and 10+ seconds have elapsed: the next
    // fetch flushes the 20; the newest count stays buffered.
    Code.meteredUrlFetch_('https://example.com/');
    expect(store['urlfetch_count_2026-12-21']).toBe('20');
    Code.flushUrlFetchCount_();
    expect(store['urlfetch_count_2026-12-21']).toBe('21');
  });

  it('discards fewer than 20 pending at entry exit, flushes at 20', () => {
    for (let i = 0; i < 19; i += 1) Code.meteredUrlFetch_('https://example.com/');
    Code.flushUrlFetchCountAtExit_();
    expect(store['urlfetch_count_2026-12-21']).toBeUndefined();
    // Discarded, not kept for a later flush.
    Code.flushUrlFetchCount_();
    expect(store['urlfetch_count_2026-12-21']).toBeUndefined();
    for (let i = 0; i < 20; i += 1) Code.meteredUrlFetch_('https://example.com/');
    Code.flushUrlFetchCountAtExit_();
    expect(store['urlfetch_count_2026-12-21']).toBe('20');
  });

  it('flushes under the script lock and discards counts when it cannot be obtained', () => {
    const releaseLock = vi.fn();
    const tryLock = vi.fn(() => false);
    global.LockService = { getScriptLock: vi.fn(() => ({ tryLock, releaseLock })) };
    try {
      Code.meteredUrlFetch_('https://example.com/');
      expect(Code.flushUrlFetchCount_()).toBe(false);
      expect(tryLock).toHaveBeenCalledWith(1000);
      expect(releaseLock).not.toHaveBeenCalled();
      expect(store['urlfetch_count_2026-12-21']).toBeUndefined();
      delete global.LockService;
      Code.flushUrlFetchCount_();
      expect(store['urlfetch_count_2026-12-21']).toBeUndefined();

      tryLock.mockReturnValue(true);
      global.LockService = { getScriptLock: vi.fn(() => ({ tryLock, releaseLock })) };
      Code.meteredUrlFetch_('https://example.com/');
      expect(Code.flushUrlFetchCount_()).toBe(true);
      expect(store['urlfetch_count_2026-12-21']).toBe('1');
      expect(releaseLock).toHaveBeenCalledTimes(1);

      // Already held by this execution: do not release the outer lock.
      const outerTryLock = vi.fn(() => true);
      const outerReleaseLock = vi.fn();
      global.LockService = {
        getScriptLock: vi.fn(() => ({
          tryLock: outerTryLock, releaseLock: outerReleaseLock, hasLock: () => true,
        })),
      };
      Code.meteredUrlFetch_('https://example.com/');
      expect(Code.flushUrlFetchCount_()).toBe(true);
      expect(store['urlfetch_count_2026-12-21']).toBe('2');
      expect(outerTryLock).not.toHaveBeenCalled();
      expect(outerReleaseLock).not.toHaveBeenCalled();
    } finally {
      delete global.LockService;
    }
  });

  it('flushes without LockService when it is unavailable', () => {
    delete global.LockService;
    Code.meteredUrlFetch_('https://example.com/');
    expect(Code.flushUrlFetchCount_()).toBe(true);
    expect(store['urlfetch_count_2026-12-21']).toBe('1');
  });

  it('flushes pending counts before stats are read', () => {
    store['urlfetch_count_2026-12-21'] = '5';
    Code.meteredUrlFetch_('https://example.com/');
    expect(Code.getUrlFetchStats_()).toEqual({
      ok: true,
      counts: { '2026-12-21': 6 },
    });
  });

  it('serves urlfetch_stats behind URLFETCH_STATS_TOKEN only (GET and POST)', () => {
    store.URLFETCH_STATS_TOKEN = 'stats-token';
    store['urlfetch_count_2026-12-20'] = '4';
    const viaGet = Code.doGet({
      parameter: { action: 'urlfetch_stats', token: 'stats-token' },
    });
    expect(JSON.parse(viaGet.content)).toEqual({
      ok: true,
      counts: { '2026-12-20': 4 },
    });
    const viaPost = Code.doPost({
      postData: {
        contents: JSON.stringify({ action: 'urlfetch_stats', token: 'stats-token' }),
      },
    });
    expect(JSON.parse(viaPost.content)).toEqual({
      ok: true,
      counts: { '2026-12-20': 4 },
    });
    // Wrong length, same-length mismatch, and missing token all fail.
    for (const token of ['wrong', 'stats-tokem', undefined]) {
      const denied = Code.doGet({ parameter: { action: 'urlfetch_stats', token } });
      expect(JSON.parse(denied.content)).toMatchObject({ ok: false, status: 401 });
    }
    // The stats token unlocks nothing else.
    const other = Code.doPost({
      postData: {
        contents: JSON.stringify({ action: 'issue_share', token: 'stats-token' }),
      },
    });
    expect(JSON.parse(other.content)).toMatchObject({ ok: false, status: 401 });
  });

  it('fails the stats token entry closed while URLFETCH_STATS_TOKEN is unset or empty', () => {
    store['urlfetch_count_2026-12-20'] = '4';
    for (const token of ['stats-token', 'anything']) {
      const denied = Code.doGet({ parameter: { action: 'urlfetch_stats', token } });
      expect(JSON.parse(denied.content)).toMatchObject({ ok: false, status: 401 });
    }
    store.URLFETCH_STATS_TOKEN = '';
    const denied = Code.doPost({
      postData: {
        contents: JSON.stringify({ action: 'urlfetch_stats', token: '' }),
      },
    });
    expect(JSON.parse(denied.content)).toMatchObject({ ok: false, status: 401 });
  });

  it('rejects action=urlfetch_stats with only a share token', () => {
    const out = Code.doPost({
      postData: {
        contents: JSON.stringify({ action: 'urlfetch_stats', share_token: 'share-fixture' }),
      },
    });
    expect(JSON.parse(out.content)).toMatchObject({ ok: false, status: 401 });
  });
});
