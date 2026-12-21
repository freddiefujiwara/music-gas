import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Code from '../src/Code.js';

// Dummy values only.
let store;

const pacificFormatDate = (date, timeZone) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const part = (type) => parts.find((p) => p.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
};

beforeEach(() => {
  vi.useFakeTimers();
  // 2026-12-22 05:00 JST = 2026-12-21 12:00 PST (Pacific date differs).
  vi.setSystemTime(new Date('2026-12-22T05:00:00+09:00'));
  store = {
    AVAILABLE_GMAILS: 'owner@example.com',
    GOOGLE_OAUTH_CLIENT_ID: 'client-123',
  };
  global.PropertiesService = {
    getScriptProperties: vi.fn(() => ({
      getProperty: vi.fn((k) => (k in store ? store[k] : null)),
      setProperty: vi.fn((k, v) => { store[k] = v; }),
      getProperties: vi.fn(() => ({ ...store })),
      deleteProperty: vi.fn((k) => { delete store[k]; }),
    })),
  };
  global.Utilities = { formatDate: vi.fn(pacificFormatDate) };
  global.UrlFetchApp = {
    fetch: vi.fn((url) => {
      if (String(url).startsWith('https://oauth2.googleapis.com/tokeninfo')) {
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({
            iss: 'https://accounts.google.com',
            aud: 'client-123',
            exp: Math.floor(Date.now() / 1000) + 3600,
            email_verified: 'true',
            email: 'owner@example.com',
          }),
        };
      }
      return { getResponseCode: () => 200, getContentText: () => '{}' };
    }),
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
    expect(store['urlfetch_count_2026-12-21']).toBe('2');
    expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(2);
  });

  it('counts fetchAll by the number of requests', () => {
    Code.meteredUrlFetchAll_([{ url: 'https://a.example/' }, { url: 'https://b.example/' }]);
    expect(store['urlfetch_count_2026-12-21']).toBe('2');
  });

  it('prunes keys older than the last 14 days', () => {
    store['urlfetch_count_2026-12-07'] = '5';
    store['urlfetch_count_2026-12-08'] = '6';
    Code.recordUrlFetch_(1);
    expect(store['urlfetch_count_2026-12-07']).toBeUndefined();
    expect(store['urlfetch_count_2026-12-08']).toBe('6');
  });

  it('never blocks the real request when metering fails', () => {
    global.PropertiesService = {
      getScriptProperties: () => { throw new Error('props down'); },
    };
    expect(() => Code.meteredUrlFetch_('https://example.com/')).not.toThrow();
    expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(1);
  });

  it('serves action=urlfetch_stats behind the existing owner auth', () => {
    store['urlfetch_count_2026-12-20'] = '4';
    const out = Code.doPost({
      postData: {
        contents: JSON.stringify({ action: 'urlfetch_stats', idToken: 'good-token' }),
      },
    });
    // The tokeninfo verification fetch itself is counted for today.
    expect(JSON.parse(out.content)).toEqual({
      ok: true,
      counts: { '2026-12-20': 4, '2026-12-21': 1 },
    });
  });

  it('rejects action=urlfetch_stats without auth', () => {
    const out = Code.doPost({
      postData: { contents: JSON.stringify({ action: 'urlfetch_stats' }) },
    });
    expect(JSON.parse(out.content)).toMatchObject({ ok: false, status: 401 });
  });
});
