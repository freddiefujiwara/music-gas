import {
  ARTICLE_REQUIRED_HEADERS,
  INSTAGRAM_LINK_LABEL,
  SUNO_LINK_LABEL,
  YOUTUBE_LINK_LABEL,
  PODCAST_LINK_LABEL,
  cellText_,
  cellNumber_,
  stripLoneSurrogates_,
  normalizeMusicDate,
  cellBool_,
  cellSort_,
  cellDuration_,
  parseMusicTrackRows,
  parseMetaSheet_,
  splitBlocks_,
  buildArticlePlan_,
  RSS_CHANNEL_TITLE,
  RSS_CHANNEL_LINK,
  RSS_CHANNEL_DESCRIPTION,
  RSS_CHANNEL_LANGUAGE,
  RSS_ITUNES_AUTHOR,
  ARCHIVE_DOWNLOAD_BASE_URL,
  ARCHIVE_IDENTIFIER_PREFIX,
  escapeXml_,
  formatMusicRssDate,
  formatDuration_,
  archiveUrl_,
  buildMusicRss,
} from './musicContentModel.js';

export {
  ARTICLE_REQUIRED_HEADERS,
  INSTAGRAM_LINK_LABEL,
  SUNO_LINK_LABEL,
  YOUTUBE_LINK_LABEL,
  PODCAST_LINK_LABEL,
  cellText_,
  cellNumber_,
  stripLoneSurrogates_,
  cellBool_,
  cellSort_,
  cellDuration_,
  parseMetaSheet_,
  splitBlocks_,
  buildArticlePlan_,
  RSS_CHANNEL_TITLE,
  RSS_CHANNEL_LINK,
  RSS_CHANNEL_DESCRIPTION,
  RSS_CHANNEL_LANGUAGE,
  RSS_ITUNES_AUTHOR,
  ARCHIVE_DOWNLOAD_BASE_URL,
  ARCHIVE_IDENTIFIER_PREFIX,
  escapeXml_,
  formatDuration_,
  archiveUrl_,
};

/** -----------------------------
 *  music-gas: the back end for the "Kawaguchi songs" — the
 *  podcast feed, the roundup-article generation and the
 *  music-admin API.
 *
 *  Track metadata lives in the music-db spreadsheet (the single
 *  source of truth). The MP3 masters live in Google Drive, in
 *  the folder named "music" inside "API"; the playable audio is
 *  hosted on Internet Archive. This endpoint never serves audio
 *  bytes itself: the blog's embedded player streams the archive
 *  URLs that the podcast feed publishes. (An earlier design
 *  returned Drive bytes as base64 JSON from ?track=; that
 *  bridge was removed once playback moved to the feed.)
 *
 *  The Drive folder is still scanned: the scan maps each
 *  published track's file name ("<slug>.mp3", lowercase letters,
 *  digits and hyphens) to its Drive file, which the RSS feed
 *  needs for the enclosure sizes and the admin API needs to
 *  verify and upload tracks. Files with any other name
 *  (unpublished takes, lyrics text files, the index) are
 *  ignored. The scanned name -> file ID map is cached for a
 *  few minutes so requests do not rescan the folder every time.
 *
 *  API:
 *    GET ?o=rss              -> podcast RSS feed built from music-db
 *    POST { action, ... }    -> the music-admin API (see the
 *      admin section below; owner/share-session authenticated)
 *  Errors are JSON: { ok: false, error }.
 *
 *  The roundup article itself is generated from the music-db
 *  spreadsheet: generateArticle() reads the "tracks" and "meta"
 *  sheets of the spreadsheet named by the MUSIC_DB_ID script
 *  property and rewrites the document named by the
 *  ARTICLE_DOC_ID script property in the same layout as the
 *  hand-maintained article (tag line, markers + table of
 *  contents at the top, then one section per published track).
 *  Nothing else is written: the document given by
 *  ARTICLE_DOC_ID is the only write target, so staging points
 *  it at a throwaway copy.
 *  ----------------------------- */
export const MUSIC_FOLDER_NAME = 'music';
export const MUSIC_FOLDER_NAME_PROPERTY_KEY = 'MUSIC_FOLDER_NAME';
export const MUSIC_PARENT_FOLDER_NAME = 'API';
export const TRACK_NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*\.mp3$/;
export const TRACKS_CACHE_KEY = 'tracks-map-v1';
export const TRACKS_CACHE_TTL_SECONDS = 600;

// --- UrlFetch usage meter -------------------------------------------
// Counts UrlFetchApp.fetch / fetchAll calls per Pacific-time day in
// script properties (urlfetch_count_YYYY-MM-DD, last 14 days kept),
// so daily quota consumption can be read back via
// action=urlfetch_stats, behind the owner authentication or the
// dedicated URLFETCH_STATS_TOKEN script property (stats only: that
// token unlocks nothing else, and while it is unset the token
// entry fails closed). Metering is best-effort: any failure is
// swallowed and never blocks the real request, and metering itself
// uses no UrlFetch.
export const urlFetchPacificDate_ = (date = new Date()) => {
  try {
    if (typeof Utilities !== 'undefined' && Utilities
      && typeof Utilities.formatDate === 'function') {
      return Utilities.formatDate(date, 'America/Los_Angeles', 'yyyy-MM-dd');
    }
  } catch (e) { /* fall through to Intl */ }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const part = (type) => parts.find((p) => p.type === type).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
};

// Counts are buffered in execution memory and written to script
// properties only on flush: when 50 or more are pending, when the
// next fetch happens 10+ seconds after the first pending count and
// 20 or more are pending, when stats are read (any pending count),
// and at the exit of the main entry points (doGet/doPost and the
// main triggers) when 20 or more are pending. Below 20 pending at
// exit (or on the 10-second check) the counts are discarded without
// touching properties, so a one-fetch execution does no property
// read/write at all. Metering is therefore best-effort and
// under-counts small executions; it must never break the main flow.
// A flush is one getProperty + one setProperty per pending day
// (normally one day), held under the script lock so concurrent
// executions cannot overwrite each other's increments.
let urlFetchPending_ = {};
let urlFetchPendingTotal_ = 0;
let urlFetchPendingSinceMs_ = 0;
let urlFetchPrunedDate_ = '';

// Flush minimum is 1 (2026-12-28): with a minimum of 20, small
// executions dropped their counts, so recorded totals could not
// explain account-wide UrlFetch quota exhaustion (ai-gas #64).
const URLFETCH_FLUSH_MIN_PENDING_ = 1;

const discardUrlFetchPending_ = () => {
  urlFetchPending_ = {};
  urlFetchPendingTotal_ = 0;
  urlFetchPendingSinceMs_ = 0;
};

export const flushUrlFetchCount_ = () => {
  let lock = null;
  let lockAcquired = false;
  try {
    if (!urlFetchPendingTotal_) return true;
    if (typeof PropertiesService === 'undefined' || !PropertiesService.getScriptProperties) return false;
    // Serialize the get+set below under the script lock so concurrent
    // executions cannot read the same current value and overwrite
    // each other's increments. If this execution already holds the
    // script lock, the flush is already serialized and must not
    // release the outer lock. If the lock cannot be obtained
    // quickly, discard the pending counts (best-effort under-count)
    // rather than block the main flow or write unlocked. Where
    // LockService is unavailable (tests, other environments), flush
    // without it instead of breaking.
    try {
      if (typeof LockService !== 'undefined' && LockService && LockService.getScriptLock) {
        lock = LockService.getScriptLock();
      }
    } catch (err) { lock = null; }
    if (lock && typeof lock.tryLock === 'function') {
      let alreadyHeld = false;
      try {
        alreadyHeld = typeof lock.hasLock === 'function' && lock.hasLock();
      } catch (err) { alreadyHeld = false; }
      if (!alreadyHeld) {
        let obtained = false;
        try { obtained = lock.tryLock(1000); } catch (err) { obtained = false; }
        if (!obtained) {
          discardUrlFetchPending_();
          return false;
        }
        lockAcquired = true;
      }
    }
    const properties = PropertiesService.getScriptProperties();
    Object.keys(urlFetchPending_).sort().forEach((date) => {
      const key = 'urlfetch_count_' + date;
      const current = parseInt(properties.getProperty(key) || '0', 10);
      properties.setProperty(key, String((Number.isNaN(current) ? 0 : current) + urlFetchPending_[date]));
      urlFetchPendingTotal_ -= urlFetchPending_[date];
      delete urlFetchPending_[date];
    });
    if (!urlFetchPendingTotal_) urlFetchPendingSinceMs_ = 0;
    // Prune keys older than the most recent 14 days (today + 13),
    // at most once per Pacific day per execution.
    const today = urlFetchPacificDate_();
    if (urlFetchPrunedDate_ !== today && properties.getProperties && properties.deleteProperty) {
      urlFetchPrunedDate_ = today;
      const cutoffMs = Date.parse(`${today}T00:00:00Z`) - 13 * 24 * 60 * 60 * 1000;
      Object.keys(properties.getProperties() || {}).forEach((k) => {
        const match = k.match(/^urlfetch_count_(\d{4}-\d{2}-\d{2})$/);
        if (match && Date.parse(`${match[1]}T00:00:00Z`) < cutoffMs) {
          properties.deleteProperty(k);
        }
      });
    }
    return !urlFetchPendingTotal_;
  } catch (err) { /* metering must never break the main flow */ return false; } finally {
    if (lockAcquired && lock && typeof lock.releaseLock === 'function') {
      try { lock.releaseLock(); } catch (err) { /* ignore */ }
    }
  }
};

// Entry-point exit flush: only write properties when at least 20
// counts are pending. Smaller pending counts are discarded, so a
// one-fetch execution does no property read/write at all; metering
// is best-effort and under-counts such small executions.
export const flushUrlFetchCountAtExit_ = () => {
  if (urlFetchPendingTotal_ < URLFETCH_FLUSH_MIN_PENDING_) {
    discardUrlFetchPending_();
    return true;
  }
  return flushUrlFetchCount_();
};

export const recordUrlFetch_ = (count = 1) => {
  try {
    const n = Math.floor(Number(count));
    if (!Number.isFinite(n) || n < 1) return;
    const nowMs = Date.now();
    if (urlFetchPendingTotal_ >= URLFETCH_FLUSH_MIN_PENDING_ && urlFetchPendingSinceMs_
      && nowMs - urlFetchPendingSinceMs_ >= 10000
      && !flushUrlFetchCount_()) {
      // Back off after a failed flush instead of retrying the
      // property write on every following fetch.
      urlFetchPendingSinceMs_ = nowMs;
    }
    if (!urlFetchPendingTotal_) urlFetchPendingSinceMs_ = nowMs;
    const date = urlFetchPacificDate_(new Date(nowMs));
    urlFetchPending_[date] = (urlFetchPending_[date] || 0) + n;
    urlFetchPendingTotal_ += n;
    if (urlFetchPendingTotal_ >= 50) flushUrlFetchCount_();
  } catch (err) { /* metering must never break the main flow */ }
};

export const getUrlFetchStats_ = () => {
  flushUrlFetchCount_();
  const counts = {};
  try {
    const all = PropertiesService.getScriptProperties().getProperties() || {};
    Object.keys(all).sort().forEach((k) => {
      const m = /^urlfetch_count_(\d{4}-\d{2}-\d{2})$/.exec(k);
      if (!m) return;
      const n = parseInt(all[k], 10);
      if (Number.isFinite(n)) counts[m[1]] = n;
    });
  } catch (err) { /* return whatever was collected */ }
  return { ok: true, counts };
};

// Constant-time check of the dedicated stats token, mirroring
// statusboard-gas: unset/empty property, a non-string or
// wrong-length candidate, and any mismatch all fail closed.
export const urlFetchStatsTokenMatches_ = (provided) => {
  const expected = PropertiesService.getScriptProperties()
    .getProperty('URLFETCH_STATS_TOKEN');
  if (typeof provided !== 'string' || typeof expected !== 'string'
    || !expected || provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < provided.length; i += 1) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
};

export const meteredUrlFetch_ = (url, options) => {
  recordUrlFetch_(1);
  return options === undefined
    ? UrlFetchApp.fetch(url)
    : UrlFetchApp.fetch(url, options);
};

export const meteredUrlFetchAll_ = (requests) => {
  recordUrlFetch_(Array.isArray(requests) ? requests.length : 0);
  return UrlFetchApp.fetchAll(requests);
};

/**
 * The name of the track folder inside "API". Defaults to
 * "music" and can be overridden with the MUSIC_FOLDER_NAME
 * script property, so the staging project can scan (and the
 * admin API can upload into) its own folder instead of the
 * production one it shares the parent folder with.
 */
export const getMusicFolderName_ = () => {
  const name = PropertiesService.getScriptProperties()
    .getProperty(MUSIC_FOLDER_NAME_PROPERTY_KEY);
  return (name && name.trim()) || MUSIC_FOLDER_NAME;
};

/**
 * Locates the archive folder: the unique folder named "music"
 * that sits inside a folder named "API". Returns null when
 * there is not exactly one such folder, so a renamed or
 * duplicated folder fails loudly instead of serving the
 * wrong files.
 */
export const getMusicFolder_ = () => {
  const matches = [];
  const folders = DriveApp.getFoldersByName(getMusicFolderName_());
  while (folders.hasNext()) {
    const folder = folders.next();
    const parents = folder.getParents();
    while (parents.hasNext()) {
      if (parents.next().getName() === MUSIC_PARENT_FOLDER_NAME) {
        matches.push(folder);
        break;
      }
    }
  }
  return matches.length === 1 ? matches[0] : null;
};

export const scanTracks_ = (folder) => {
  const tracks = {};
  const files = folder.getFiles();
  while (files.hasNext()) {
    const file = files.next();
    const name = file.getName();
    if (TRACK_NAME_PATTERN.test(name)) tracks[name] = file.getId();
  }
  return tracks;
};

/**
 * Returns the { file name -> Drive file ID } map for every
 * published track, or null when the archive folder cannot be
 * found or holds no tracks. The map is kept in CacheService
 * for a few minutes; any cache trouble falls back to a live
 * scan, so serving never depends on the cache working.
 */
export const getTracks_ = () => {
  let cache = null;
  try {
    cache = CacheService.getScriptCache();
    const hit = cache && cache.get(TRACKS_CACHE_KEY);
    if (hit) {
      const parsed = JSON.parse(hit);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && Object.keys(parsed).length) return parsed;
    }
  } catch (e) { /* fall through to a live scan */ }

  const folder = getMusicFolder_();
  if (!folder) return null;
  const tracks = scanTracks_(folder);
  if (!Object.keys(tracks).length) return null;

  try {
    if (cache) cache.put(TRACKS_CACHE_KEY, JSON.stringify(tracks), TRACKS_CACHE_TTL_SECONDS);
  } catch (e) { /* the map cache is best-effort */ }
  return tracks;
};

export const doGet = (e) => {
  try {
    const parameter = (e && e.parameter) || {};
    // Stats-only entry for the UrlFetch collector: the dedicated
    // token reads the counts and nothing else (no owner session
    // is minted or accepted here).
    if (parameter.action === 'urlfetch_stats') {
      if (!urlFetchStatsTokenMatches_(parameter.token)) {
        return json_({ ok: false, status: 401, error: 'unauthorized' });
      }
      return json_(getUrlFetchStats_());
    }
    if (parameter.o === 'rss') return serveRss_();
    return json_({ ok: false, error: 'unknown output' });
  } finally {
    flushUrlFetchCountAtExit_();
  }
};

/** -----------------------------
 *  Article generation from the music-db spreadsheet.
 *
 *  The spreadsheet is the master data for the roundup article:
 *  one row per track on the "tracks" sheet (columns are looked
 *  up by header name, so column order does not matter) and
 *  article-level key/value pairs on the "meta" sheet (tags,
 *  suno_profile, podcast_feed, intro, outro). generateArticle() rebuilds
 *  the target document from that data; the sheet -> document
 *  conversion is split into pure steps (parse the sheet
 *  values, build a paragraph plan, write the plan) so each
 *  step can be unit-tested without Google services.
 *  ----------------------------- */
export const MUSIC_DB_ID_PROPERTY_KEY = 'MUSIC_DB_ID';
export const ARTICLE_DOC_ID_PROPERTY_KEY = 'ARTICLE_DOC_ID';
export const TRACKS_SHEET_NAME = 'tracks';
export const META_SHEET_NAME = 'meta';
/**
 * Reads a script property that must be configured, failing
 * loudly (before anything is opened or written) when it is
 * missing or blank.
 */
export const getRequiredProperty_ = (key) => {
  const value = PropertiesService.getScriptProperties().getProperty(key);
  if (!value || !String(value).trim()) {
    throw new Error(`script property ${key} is not set`);
  }
  return String(value).trim();
};

// Apps Script owns the date adapter; the content model handles values
// and produces the same track records, article plan, and podcast XML.
const formatMusicSheetDate = (value) => Utilities.formatDate(value, 'Asia/Tokyo', 'yyyy-MM-dd');

export const cellDate_ = (value) => normalizeMusicDate(value, formatMusicSheetDate);
export const parseTracksValues_ = (values, includeUnpublished) =>
  parseMusicTrackRows(values, includeUnpublished, formatMusicSheetDate);
export const formatRssDate_ = (value) => formatMusicRssDate(value, formatMusicSheetDate);
export const buildRssFeed_ = (tracks, fileSizes = {}) =>
  buildMusicRss(tracks, fileSizes, formatMusicSheetDate);

/**
 * Parses the "tracks" sheet values (header row + data rows)
 * into track objects, keeping only published rows and
 * ordering them by the sort column, ascending.
 */
export const parseTracksSheet_ = (values) => parseTracksValues_(values, false);

/**
 * Parses the "tracks" sheet values for the admin API: every
 * non-blank row, published or not, in sheet order.
 */
export const parseTracksSheetAll_ = (values) => parseTracksValues_(values, true);

/**
 * Rewrites the document body from a paragraph plan. The body
 * is cleared first (clear() leaves one empty paragraph, which
 * the first plan item reuses), then every plan item becomes
 * one paragraph. This is the only place generateArticle()
 * writes anything.
 */
export const writeArticlePlan_ = (body, plan) => {
  body.clear();
  const existing = body.getParagraphs();
  const first = existing && existing.length ? existing[0] : null;
  plan.forEach((item, index) => {
    const paragraph = index === 0 && first ? first : body.appendParagraph('');
    if (item.kind === 'heading') {
      paragraph.setHeading(DocumentApp.ParagraphHeading.HEADING2);
    }
    if (item.text) {
      const run = paragraph.appendText(item.text);
      if (item.kind === 'link' && item.url) run.setLinkUrl(item.url);
    }
  });
  return plan.length;
};

export const readMusicDb_ = (spreadsheet) => {
  const tracksSheet = spreadsheet.getSheetByName(TRACKS_SHEET_NAME);
  if (!tracksSheet) throw new Error(`music-db has no "${TRACKS_SHEET_NAME}" sheet`);
  const metaSheet = spreadsheet.getSheetByName(META_SHEET_NAME);
  if (!metaSheet) throw new Error(`music-db has no "${META_SHEET_NAME}" sheet`);
  return {
    tracks: parseTracksSheet_(tracksSheet.getDataRange().getValues()),
    meta: parseMetaSheet_(metaSheet.getDataRange().getValues()),
  };
};

/** -----------------------------
 *  Podcast RSS feed from the music-db spreadsheet.
 *
 *  The spreadsheet supplies the episode metadata and the
 *  existing Drive folder scan supplies each MP3's byte size.
 *  A row becomes an episode only when it is published in the
 *  sheet and the same file name is present in the scan. The
 *  Internet Archive URL is derived from the file name: the
 *  item identifier is "freddiefujiwara-<slug>".
 *
 *  Feed readers drop items without a <link>, so the Suno URL
 *  is mandatory here. If the spreadsheet cannot be read (or
 *  MUSIC_DB_ID is not configured), subscribers still receive
 *  a valid channel-only feed rather than an exception page.
 *  ----------------------------- */
/**
 * Reads the published sheet rows and pairs them with the
 * Drive scan's file sizes. Every failure mode deliberately
 * degrades to a channel-only feed instead of throwing.
 */
export const serveRss_ = () => {
  let tracks = [];
  try {
    const dbId = PropertiesService.getScriptProperties()
      .getProperty(MUSIC_DB_ID_PROPERTY_KEY);
    if (dbId && String(dbId).trim()) {
      tracks = readMusicDb_(SpreadsheetApp.openById(String(dbId).trim())).tracks;
    }
  } catch (e) {
    tracks = [];
  }

  const fileSizes = {};
  if (tracks.length) {
    let scanned = null;
    try {
      scanned = getTracks_();
    } catch (e) { /* an unavailable scan means no episodes */ }
    if (scanned) {
      tracks.forEach((track) => {
        const fileId = scanned[track.file];
        if (!fileId) return;
        try {
          const size = DriveApp.getFileById(fileId).getSize();
          if (Number.isFinite(size) && size >= 0) fileSizes[track.file] = size;
        } catch (e) { /* skip tracks whose Drive file cannot be read */ }
      });
    }
  }

  return xml_(buildRssFeed_(tracks, fileSizes));
};

/**
 * Regenerates the roundup article document from music-db
 * (run from the editor; no trigger needed). Only the document
 * named by the ARTICLE_DOC_ID script property is written.
 * Refuses to run with no published tracks, so a broken sheet
 * can never blank the article.
 */
export const generateArticle = () => {
  const dbId = getRequiredProperty_(MUSIC_DB_ID_PROPERTY_KEY);
  const docId = getRequiredProperty_(ARTICLE_DOC_ID_PROPERTY_KEY);
  const { tracks, meta } = readMusicDb_(SpreadsheetApp.openById(dbId));
  if (!tracks.length) throw new Error('no published tracks found in music-db');
  const plan = buildArticlePlan_(tracks, meta);
  const written = writeArticlePlan_(DocumentApp.openById(docId).getBody(), plan);
  console.log(`generateArticle: wrote ${written} paragraphs for ${tracks.length} tracks`);
  return written;
};

/** -----------------------------
 *  Admin API (doPost) for the music-admin site.
 *
 *  Ported from list-of-stuff-gas so every admin surface in
 *  this family authenticates the same way: the owner's Google
 *  ID token, verified against the AVAILABLE_GMAILS allowlist,
 *  is exchanged for a 30-day owner session; the owner can also
 *  issue a temporary share link whose token is owner-equivalent.
 *  Sessions are stored hashed in owner_sessions / share_sessions
 *  sheets inside the music-db spreadsheet itself (created on
 *  first use), so pointing a project at a different music-db
 *  copy separates its sessions too.
 *
 *  Actions:
 *    exchange_session / revoke_session / issue_share / revoke_share
 *    list_tracks / create_track / update_track / delete_track
 *    update_meta / upload_mp3 / publish_track / unpublish_track
 *    regenerate_article / check_archive
 *
 *  Every mutation runs under the script lock and drops the
 *  scanned track map cache, so the public player and RSS feed
 *  read the new state on their next request.
 *  ----------------------------- */
export const GOOGLE_OAUTH_CLIENT_ID_PROPERTY_KEY = 'GOOGLE_OAUTH_CLIENT_ID';
export const AVAILABLE_GMAILS_PROPERTY_KEY = 'AVAILABLE_GMAILS';
export const OWNER_SESSIONS_SHEET_NAME = 'owner_sessions';
export const SHARE_SESSIONS_SHEET_NAME = 'share_sessions';
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
export const SESSION_SHEET_HEADERS = [
  'token_hash', 'issued_at', 'expires_at', 'revoked_at',
  'access_count', 'last_accessed_at',
];

export const getScriptProperty_ = (key) => PropertiesService
  .getScriptProperties().getProperty(key);

export const allowedEmails_ = () => (getScriptProperty_(AVAILABLE_GMAILS_PROPERTY_KEY) || '')
  .split(',')
  .map((v) => v.trim().toLowerCase())
  .filter((v) => v.length > 0);

// --- Google ID token (JWT) local verification ---
// Google recommends verifying ID tokens locally with its published
// keys instead of calling tokeninfo on every sign-in (tokeninfo is
// a debugging aid). Doing so also keeps sign-in working while the
// account-wide UrlFetch quota is exhausted: the keys come from the
// GOOGLE_JWKS_JSON script property (about 1 KB), then from the
// embedded snapshot below, and UrlFetch is spent only when a token
// arrives with an unknown kid (key rotation), in which case the
// fresh JWKS is fetched once and saved back to the property. If
// that fetch fails, verification fails closed; there is no
// tokeninfo fallback.
const GOOGLE_JWKS_URL_ = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS_ = ['accounts.google.com', 'https://accounts.google.com'];
// Public keys only (fetched 2026-12-28 JST), so a fresh deploy can
// verify sign-ins before GOOGLE_JWKS_JSON is seeded and even while
// UrlFetch is exhausted. Rotation is handled by the fetch above.
const EMBEDDED_GOOGLE_JWKS_ = {
  keys: [
    {
      kid: '943a3a5d7d919625a454e489b75c29adab57acba',
      kty: 'RSA',
      alg: 'RS256',
      use: 'sig',
      e: 'AQAB',
      n: 'pIpnzA2ezyEERJSxiqpLBmMeIqATH-V6iuBtKIibXEyYovujrx8niqTeO6RIyXT6uDUUv0V2kJ8V_iWYFxzXY1BqK9IfcAmjg0XUDoyTVkoyLsF0gj299LH-zw5vCvy8jmamFIZKAbKcQ5hpHvSittM1vl-6vVL-i2GxyGbMA9aY6Hq15NylS1t7ELTYfQimlnvxcb7_DM0cuS5U1SfbCZMCpKhh0nrSlYds240oxpCJOV2rBahs_Ea5c7tezS1nwVC9W_E-bR9TF6BHkC_fv-E8DcWfkI_6geaJzBhINNxBfjx-w1-WUp2Jz3YYFWEfeQjxMqu-Fg6cGxwk7V16uQ',
    },
    {
      kid: '9e7b714e8bfb4ef03bac2570eb322bfb7d686ee9',
      kty: 'RSA',
      alg: 'RS256',
      use: 'sig',
      e: 'AQAB',
      n: '7O_xgke58DhpSDJRmIMm-u4fcgxyybcqhkKLHesjVvRuhcxYWFUDkb4elTCgEZGH35JXHK0BDZzA1IDuNdum6wnHFC9emCtE0j781ZPVdpK40qBB_tCk05iJrBaeL92Ep4AznwgCUI0ETQkZHnRcHDn2u-XDlABu1a9nfi3ZNL-JYZEBioielRWvIST64Q7EADp8VglvLQTTNcIYXYSoySBlI4YLipMwJYlw49Skac2IunodvJB6z8Z8VcZKvM87uC00CZMfi6ZuIN7Qjval66BIgamM4sJ6W6aUHDFfCiDOuEQtsXo5ItWg70fItLeTpss1_pJdxkM0nzfx6ccmQQ',
    },
  ],
};

const base64UrlDecode_ = (text) => {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i++) {
    buffer = (buffer << 6) | alphabet.indexOf(text[i]);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return bytes;
};

const decodeJwtJson_ = (part) => {
  const bytes = base64UrlDecode_(part);
  if (!bytes) return null;
  try {
    const escaped = bytes
      .map((byte) => '%' + ('0' + byte.toString(16)).slice(-2))
      .join('');
    const parsed = JSON.parse(decodeURIComponent(escaped));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    return null;
  }
};

const parseJwks_ = (raw) => {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return [];
    }
  }
  const keys = parsed && Array.isArray(parsed.keys) ? parsed.keys : [];
  return keys.filter((key) => key
    && key.kty === 'RSA'
    && (key.use === undefined || key.use === 'sig')
    && (key.alg === undefined || key.alg === 'RS256')
    && typeof key.kid === 'string' && key.kid
    && typeof key.n === 'string' && key.n
    && typeof key.e === 'string' && key.e);
};

const findJwk_ = (keys, kid) => {
  return keys.find((key) => key.kid === kid) || null;
};

const googleSigningKey_ = (kid) => {
  const props = PropertiesService.getScriptProperties();
  const stored = findJwk_(parseJwks_(props.getProperty('GOOGLE_JWKS_JSON')), kid);
  if (stored) return stored;
  const embedded = findJwk_(parseJwks_(EMBEDDED_GOOGLE_JWKS_), kid);
  if (embedded) return embedded;
  // Unknown kid: the keys have rotated. Fetch the current JWKS
  // once (the only UrlFetch this verification ever spends) and
  // cache it in the script property for later sign-ins.
  try {
    const res = meteredUrlFetch_(GOOGLE_JWKS_URL_, { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return null;
    const text = res.getContentText();
    const keys = parseJwks_(text);
    if (!keys.length) return null;
    props.setProperty('GOOGLE_JWKS_JSON', text);
    return findJwk_(keys, kid);
  } catch (err) {
    return null;
  }
};

const bytesToBigInt_ = (bytes) => {
  let value = BigInt(0);
  for (const byte of bytes) value = value * BigInt(256) + BigInt(byte);
  return value;
};

const bigIntToBytes_ = (value, length) => {
  const bytes = new Array(length).fill(0);
  let rest = value;
  for (let i = length - 1; i >= 0; i--) {
    bytes[i] = Number(rest % BigInt(256));
    rest /= BigInt(256);
  }
  return bytes;
};

const modPow_ = (base, exponent, modulus) => {
  let result = BigInt(1);
  let factor = base % modulus;
  let exp = exponent;
  while (exp > BigInt(0)) {
    if (exp % BigInt(2) === BigInt(1)) result = (result * factor) % modulus;
    factor = (factor * factor) % modulus;
    exp /= BigInt(2);
  }
  return result;
};

// RS256 = RSASSA-PKCS1-v1_5 with SHA-256. The expected encoded
// message is built in full and compared byte for byte, so padding
// tricks have nowhere to hide.
const SHA256_DIGEST_INFO_PREFIX_ = [
  0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01,
  0x65, 0x03, 0x04, 0x02, 0x01, 0x05, 0x00, 0x04, 0x20,
];

const verifyRs256_ = (signingInput, signature, key) => {
  const modulusBytes = base64UrlDecode_(key.n);
  const exponentBytes = base64UrlDecode_(key.e);
  if (!modulusBytes || !exponentBytes) return false;
  if (signature.length !== modulusBytes.length) return false;
  const modulus = bytesToBigInt_(modulusBytes);
  const exponent = bytesToBigInt_(exponentBytes);
  const signatureValue = bytesToBigInt_(signature);
  if (modulus <= BigInt(0) || exponent <= BigInt(0) || signatureValue >= modulus) {
    return false;
  }
  const encoded = bigIntToBytes_(
    modPow_(signatureValue, exponent, modulus),
    modulusBytes.length,
  );
  const digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    signingInput,
    Utilities.Charset.UTF_8,
  ).map((byte) => byte & 0xff);
  const tail = SHA256_DIGEST_INFO_PREFIX_.concat(digest);
  const paddingLength = modulusBytes.length - tail.length - 3;
  if (paddingLength < 8) return false;
  const expected = [0x00, 0x01]
    .concat(new Array(paddingLength).fill(0xff))
    .concat([0x00], tail);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= encoded[i] ^ expected[i];
  return diff === 0;
};

/** Throws an Error when the token is missing, invalid, or not allowed. */
export const verifyIdToken_ = (idToken) => {
  if (!idToken) {
    throw new Error('missing id token');
  }
  const oauthClientId = getScriptProperty_(GOOGLE_OAUTH_CLIENT_ID_PROPERTY_KEY);
  const parts = typeof idToken === 'string' ? idToken.split('.') : [];
  const header = parts.length === 3 ? decodeJwtJson_(parts[0]) : null;
  const payload = parts.length === 3 ? decodeJwtJson_(parts[1]) : null;
  const signature = parts.length === 3 ? base64UrlDecode_(parts[2]) : null;
  if (!header || !payload || !signature || !signature.length) {
    throw new Error('token verification failed');
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw new Error('token verification failed');
  }
  if (!GOOGLE_ISSUERS_.includes(payload.iss)) {
    throw new Error('invalid iss');
  }
  if (payload.aud !== oauthClientId) {
    throw new Error('invalid aud');
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds - 60) {
    throw new Error('token expired');
  }
  if (payload.nbf !== undefined
    && (typeof payload.nbf !== 'number' || payload.nbf > nowSeconds + 60)) {
    throw new Error('token verification failed');
  }
  if (payload.iat !== undefined
    && (typeof payload.iat !== 'number' || payload.iat > nowSeconds + 300)) {
    throw new Error('token verification failed');
  }
  if (payload.email_verified !== true && payload.email_verified !== 'true') {
    throw new Error('email not verified');
  }
  const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
  if (!email) {
    throw new Error('missing email');
  }
  if (!allowedEmails_().includes(email)) {
    throw new Error('forbidden email');
  }
  const key = googleSigningKey_(header.kid);
  if (!key || !verifyRs256_(parts[0] + '.' + parts[1], signature, key)) {
    throw new Error('token verification failed');
  }
  return email;
};

export const openMusicDb_ = () => SpreadsheetApp
  .openById(getRequiredProperty_(MUSIC_DB_ID_PROPERTY_KEY));

/**
 * Returns one of the session sheets inside music-db, creating
 * it (with its header row) when it does not exist yet, so no
 * manual sheet setup is ever needed.
 */
export const getSessionSheet_ = (name) => {
  const ss = openMusicDb_();
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.appendRow(SESSION_SHEET_HEADERS);
  }
  return sheet;
};

export const hashSessionToken_ = (token) => Utilities
  .computeDigest(Utilities.DigestAlgorithm.SHA_256, String(token))
  .map((byte) => ((byte % 256) + 256) % 256)
  .map((byte) => byte.toString(16).padStart(2, '0'))
  .join('');

export const sessionCellIso_ = (value) => {
  if (!value) return '';
  if (value instanceof Date) return value.toISOString();
  return String(value);
};

export const readSessionRows_ = (name) => {
  const sheet = getSessionSheet_(name);
  return { sheet, values: sheet.getDataRange().getValues() };
};

export const revokeActiveSessions_ = (name, nowIso) => {
  const { sheet, values } = readSessionRows_(name);
  values.forEach((row, index) => {
    if (index === 0) return;
    const revokedAt = sessionCellIso_(row[3]);
    const expiresAt = sessionCellIso_(row[2]);
    if (!revokedAt && expiresAt && expiresAt > nowIso) {
      sheet.getRange(index + 1, 4).setValue(nowIso);
    }
  });
};

export const issueSession_ = (name, tokenKey, { revokePrevious = true } = {}) => {
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000).toISOString();
  if (revokePrevious) revokeActiveSessions_(name, nowIso);
  const token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
  getSessionSheet_(name).appendRow([hashSessionToken_(token), nowIso, expiresIso, '', 0, '']);
  return {
    [tokenKey]: token,
    issued_at: nowIso,
    expires_at: expiresIso,
    ttl_seconds: SESSION_TTL_SECONDS,
  };
};

/** Owner sessions coexist across devices: issuing never revokes. */
export const issueOwnerSession_ = () => issueSession_(
  OWNER_SESSIONS_SHEET_NAME, 'session_token', { revokePrevious: false },
);

/** Share sessions are single-link: issuing revokes the old link. */
export const issueShareSession_ = () => issueSession_(
  SHARE_SESSIONS_SHEET_NAME, 'share_token',
);

export const revokeShareSession_ = () => {
  revokeActiveSessions_(SHARE_SESSIONS_SHEET_NAME, new Date().toISOString());
  return { revoked: true };
};

export const validateSessionToken_ = (name, token) => {
  if (!token) return null;
  const hash = hashSessionToken_(token);
  const { sheet, values } = readSessionRows_(name);
  const nowIso = new Date().toISOString();
  for (let index = 1; index < values.length; index += 1) {
    const row = values[index];
    if (row[0] !== hash) continue;
    if (sessionCellIso_(row[3])) return null;
    const expiresAt = sessionCellIso_(row[2]);
    if (!expiresAt || expiresAt <= nowIso) return null;
    sheet.getRange(index + 1, 5).setValue(Number(row[4] || 0) + 1);
    sheet.getRange(index + 1, 6).setValue(nowIso);
    return { expires_at: expiresAt };
  }
  return null;
};

export const validateOwnerToken_ = (token) => validateSessionToken_(
  OWNER_SESSIONS_SHEET_NAME, token,
);

export const validateShareToken_ = (token) => validateSessionToken_(
  SHARE_SESSIONS_SHEET_NAME, token,
);

export const revokeOwnerSession_ = (token) => {
  if (token) {
    const hash = hashSessionToken_(token);
    const { sheet, values } = readSessionRows_(OWNER_SESSIONS_SHEET_NAME);
    const nowIso = new Date().toISOString();
    values.forEach((row, index) => {
      if (index > 0 && row[0] === hash && !sessionCellIso_(row[3])) {
        sheet.getRange(index + 1, 4).setValue(nowIso);
      }
    });
  }
  return { revoked: true };
};

/**
 * Owner proof for owner-only actions: a valid Google ID token,
 * or a live owner session token (the post-sign-in steady state).
 * A share token cannot mint more share tokens.
 */
export const requireOwnerAuth_ = (body) => {
  if (body.session_token && validateOwnerToken_(body.session_token)) return;
  verifyIdToken_(body.idToken);
};

/** Serializes admin mutations so row-addressed writes cannot race. */
export const withScriptLock_ = (fn) => {
  const lock = LockService.getScriptLock();
  lock.waitLock(30 * 1000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
};

/** Drops the scanned track map so public reads see fresh state. */
export const invalidateTracksCache_ = () => {
  try {
    const cache = CacheService.getScriptCache();
    if (cache) cache.remove(TRACKS_CACHE_KEY);
  } catch (e) { /* the map cache is best-effort */ }
};

/** -----------------------------
 *  Admin writes against the tracks / meta sheets.
 *
 *  Columns are resolved by header name, exactly like the
 *  readers, and a row is addressed by its data row number
 *  (header excluded, from 1). Callers may also pass the row's
 *  current `file` as a consistency check, so a stale screen
 *  cannot rewrite or delete the wrong row after the sheet
 *  changed underneath it.
 *  ----------------------------- */
export const META_KEYS = ['tags', 'suno_profile', 'podcast_feed', 'intro', 'outro'];

export const readTracksSheetAll_ = (spreadsheet) => {
  const sheet = spreadsheet.getSheetByName(TRACKS_SHEET_NAME);
  if (!sheet) throw new Error(`music-db has no "${TRACKS_SHEET_NAME}" sheet`);
  const values = sheet.getDataRange().getValues();
  return { sheet, values, tracks: parseTracksSheetAll_(values) };
};

export const resolveTrack_ = (tracks, row, file) => {
  const n = cellNumber_(row);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`invalid row: ${cellText_(row)}`);
  }
  const track = tracks.find((t) => t.row === n);
  if (!track) throw new Error(`track row not found: ${cellText_(row)}`);
  const expected = cellText_(file);
  if (expected && track.file !== expected) {
    throw new Error(`track file mismatch: row ${n} is ${track.file}, not ${expected}`);
  }
  return track;
};

/**
 * Coerces one track payload into sheet cells in the sheet's
 * own header order. Both the sheet's snake_case column names
 * and the parsed camelCase fields are accepted; published_at
 * is written as a yyyy-MM-dd string, published as a boolean,
 * sort and duration_sec as numbers.
 */
export const trackRowCells_ = (track, headers) => {
  const src = track || {};
  const sort = cellNumber_(src.sort);
  return headers.map((header) => {
    switch (header) {
      case 'published_at': return cellDate_(src.published_at ?? src.publishedAt);
      case 'duration_sec': return cellDuration_(src.duration_sec ?? src.durationSec);
      case 'sort': return Number.isFinite(sort) ? sort : '';
      case 'published': return cellBool_(src.published);
      default: return cellText_(src[header]);
    }
  });
};

export const createTrack_ = (spreadsheet, track) => {
  const { sheet, values, tracks } = readTracksSheetAll_(spreadsheet);
  const file = cellText_(track && track.file);
  if (!TRACK_NAME_PATTERN.test(file)) {
    throw new Error(`invalid track file name: ${file}`);
  }
  if (tracks.some((t) => t.file === file)) {
    throw new Error(`track already exists: ${file}`);
  }
  const headers = values[0].map((h) => cellText_(h));
  sheet.appendRow(trackRowCells_({ ...track, file }, headers));
  return { row: values.length };
};

export const updateTrack_ = (spreadsheet, row, track, expectedFile) => {
  const { sheet, values, tracks } = readTracksSheetAll_(spreadsheet);
  const current = resolveTrack_(tracks, row, expectedFile);
  if (track && track.file !== undefined && cellText_(track.file) !== current.file) {
    throw new Error('file cannot be changed');
  }
  const headers = values[0].map((h) => cellText_(h));
  const merged = { ...current, ...(track || {}), file: current.file };
  sheet.getRange(current.row + 1, 1, 1, headers.length)
    .setValues([trackRowCells_(merged, headers)]);
  return { row: current.row };
};

/** Deletes the sheet row only; the Drive MP3 and IA item stay. */
export const deleteTrack_ = (spreadsheet, row, file) => {
  const { sheet, tracks } = readTracksSheetAll_(spreadsheet);
  const track = resolveTrack_(tracks, row, file);
  sheet.deleteRow(track.row + 1);
  return { row: track.row, file: track.file };
};

export const setTrackPublished_ = (spreadsheet, row, published) => {
  const { sheet, values, tracks } = readTracksSheetAll_(spreadsheet);
  const track = resolveTrack_(tracks, row);
  const headers = values[0].map((h) => cellText_(h));
  const colIndex = headers.indexOf('published');
  if (colIndex < 0) {
    throw new Error('tracks sheet is missing the "published" column');
  }
  sheet.getRange(track.row + 1, colIndex + 1).setValue(published === true);
  return track;
};

/** Writes the given meta keys, appending rows for new keys. */
export const updateMeta_ = (spreadsheet, meta) => {
  const sheet = spreadsheet.getSheetByName(META_SHEET_NAME);
  if (!sheet) throw new Error(`music-db has no "${META_SHEET_NAME}" sheet`);
  const values = sheet.getDataRange().getValues();
  const updated = [];
  META_KEYS.forEach((key) => {
    if (!meta || !(key in meta)) return;
    const idx = values.findIndex((r, i) => i > 0 && cellText_(r[0]) === key);
    if (idx >= 0) sheet.getRange(idx + 1, 2).setValue(cellText_(meta[key]));
    else sheet.appendRow([key, cellText_(meta[key])]);
    updated.push(key);
  });
  return { updated };
};

/** -----------------------------
 *  MP3 upload into the track folder.
 *
 *  The browser sends the file as base64 in the JSON body and
 *  measures the duration itself (Apps Script cannot parse
 *  MP3s), so this action only validates and stores the bytes.
 *  An existing file of the same name is replaced: the new file
 *  is created first, then the old one is trashed, so the
 *  folder never holds zero or two live copies under the name
 *  the folder scan keys on. Uploading alone never publishes:
 *  without a published sheet row the track stays invisible.
 *  ----------------------------- */
export const MAX_MP3_BYTES = 10 * 1024 * 1024;

export const uploadMp3_ = (fileName, dataBase64) => {
  const name = cellText_(fileName);
  if (!TRACK_NAME_PATTERN.test(name)) {
    throw new Error(`invalid file name: ${fileName}`);
  }
  if (!dataBase64 || typeof dataBase64 !== 'string') {
    throw new Error('missing mp3 data');
  }
  let bytes;
  try {
    bytes = Utilities.base64Decode(dataBase64);
  } catch (e) {
    throw new Error('invalid base64 data');
  }
  if (!bytes.length) throw new Error('empty mp3 data');
  if (bytes.length > MAX_MP3_BYTES) {
    throw new Error(`mp3 is too large: ${bytes.length} bytes (limit ${MAX_MP3_BYTES})`);
  }
  const folder = getMusicFolder_();
  if (!folder) throw new Error('music folder is not configured');
  const existing = folder.getFilesByName(name);
  const olds = [];
  while (existing.hasNext()) olds.push(existing.next());
  folder.createFile(Utilities.newBlob(bytes, 'audio/mpeg', name));
  olds.forEach((file) => file.setTrashed(true));
  return { file_name: name, size: bytes.length, replaced: olds.length > 0 };
};

/** -----------------------------
 *  Internet Archive upload (the ias3 S3-like API).
 *
 *  IA accepts a simplified auth header, Authorization:
 *  LOW <access key>:<secret key>, instead of an AWS signature,
 *  which is what makes this possible from UrlFetchApp. With
 *  x-amz-auto-make-bucket one PUT creates the item and stores
 *  the file; the item identifier follows the existing rule
 *  "freddiefujiwara-<slug>". The key pair lives only in the
 *  IA_ACCESS_KEY / IA_SECRET_KEY script properties. When they
 *  are not configured the publish flow skips this step and
 *  says so, instead of failing the whole publish.
 *  ----------------------------- */
export const IA_ACCESS_KEY_PROPERTY_KEY = 'IA_ACCESS_KEY';
export const IA_SECRET_KEY_PROPERTY_KEY = 'IA_SECRET_KEY';
export const ARCHIVE_S3_BASE_URL = 'https://s3.us.archive.org';
export const ARCHIVE_METADATA_BASE_URL = 'https://archive.org/metadata';
export const ARCHIVE_COLLECTION = 'opensource_audio';

export const archiveIdentifier_ = (file) => `${ARCHIVE_IDENTIFIER_PREFIX}${
  stripLoneSurrogates_(cellText_(file)).replace(/\.mp3$/i, '')}`;

export const archiveKeys_ = () => {
  const access = getScriptProperty_(IA_ACCESS_KEY_PROPERTY_KEY);
  const secret = getScriptProperty_(IA_SECRET_KEY_PROPERTY_KEY);
  if (!access || !String(access).trim() || !secret || !String(secret).trim()) {
    return null;
  }
  return { access: String(access).trim(), secret: String(secret).trim() };
};

/** The IA item metadata for one track, as the sheet defines it. */
export const archiveMetaValues_ = (track) => {
  const title = (track && track.title) || '';
  return {
    title,
    creator: RSS_ITUNES_AUTHOR,
    description: `Sunoで作った川口の歌「${title}」です。`,
    subject: ['川口', 'Suno', 'music'],
  };
};

/**
 * The x-archive-meta-* headers for one track's item. The
 * values go in raw (UTF-8), never percent-encoded: IA stores
 * the header values verbatim, so pre-encoding them leaves
 * "%E3%82%92…" as the item's title (seen in production on
 * 2026-11-15, when the five tracks published through this
 * flow all landed with encoded titles, creators and
 * descriptions).
 */
export const archiveMetaHeaders_ = (track) => {
  const meta = archiveMetaValues_(track);
  return {
    'x-archive-meta-mediatype': 'audio',
    'x-archive-meta-collection': ARCHIVE_COLLECTION,
    'x-archive-meta-title': meta.title,
    'x-archive-meta-creator': meta.creator,
    'x-archive-meta-description': meta.description,
    'x-archive-meta-subject': meta.subject.join(';'),
  };
};

/**
 * Rewrites an existing item's metadata through the Metadata
 * Write API (a JSON Patch against the "metadata" target).
 * The S3 headers only apply when an item is created — a
 * re-PUT of the file leaves the stored metadata untouched —
 * so publishing always syncs the metadata explicitly. That
 * is also what repairs items whose metadata is wrong (the
 * 2026-11-15 mojibake above). Returns a step result like
 * uploadToArchive_ does.
 */
export const syncArchiveMeta_ = (track) => {
  const keys = archiveKeys_();
  if (!keys) return { status: 'skipped_not_configured' };
  const identifier = archiveIdentifier_(track.file);
  const desired = archiveMetaValues_(track);
  let current = {};
  try {
    const read = meteredUrlFetch_(
      `${ARCHIVE_METADATA_BASE_URL}/${encodeURIComponent(identifier)}`,
      { muteHttpExceptions: true },
    );
    if (read.getResponseCode() === 200) {
      current = (JSON.parse(read.getContentText()) || {}).metadata || {};
    }
  } catch (e) {
    current = {};
  }
  const patch = [];
  ['title', 'creator', 'description', 'subject'].forEach((key) => {
    if (JSON.stringify(current[key]) === JSON.stringify(desired[key])) return;
    patch.push({
      op: current[key] === undefined ? 'add' : 'replace',
      path: `/${key}`,
      value: desired[key],
    });
  });
  if (!patch.length) return { status: 'ok' };
  let res;
  try {
    res = meteredUrlFetch_(
      `${ARCHIVE_METADATA_BASE_URL}/${encodeURIComponent(identifier)}`,
      {
        method: 'post',
        contentType: 'application/x-www-form-urlencoded',
        payload: `-target=metadata&-patch=${encodeURIComponent(JSON.stringify(patch))}`,
        headers: { Authorization: `LOW ${keys.access}:${keys.secret}` },
        muteHttpExceptions: true,
      },
    );
  } catch (e) {
    return { status: 'error', error: `archive meta sync failed: ${e.message}` };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(res.getContentText());
  } catch (e) {
    parsed = null;
  }
  if (parsed && parsed.error) {
    return { status: 'error', error: `archive meta sync failed: ${parsed.error}` };
  }
  const code = res.getResponseCode();
  if (code < 200 || code >= 300) {
    return { status: 'error', error: `archive meta sync failed: HTTP ${code}` };
  }
  return { status: 'ok' };
};

/**
 * Checks the public metadata API for the track's file inside
 * its IA item. Never throws: any failure reads as "not there",
 * which is all the admin list's badge needs.
 */
export const checkArchive_ = (file) => {
  const name = cellText_(file);
  try {
    const res = meteredUrlFetch_(
      `${ARCHIVE_METADATA_BASE_URL}/${encodeURIComponent(archiveIdentifier_(name))}`,
      { muteHttpExceptions: true },
    );
    if (res.getResponseCode() !== 200) return { exists: false };
    const files = (JSON.parse(res.getContentText()) || {}).files || [];
    const hit = files.find((f) => f && f.name === name);
    if (!hit) return { exists: false };
    const size = cellNumber_(hit.size);
    return { exists: true, size: Number.isFinite(size) && size >= 0 ? size : 0 };
  } catch (e) {
    return { exists: false };
  }
};

/**
 * PUTs the Drive file's bytes into its IA item. Returns a
 * step result instead of throwing: 'ok' when the file is
 * already visible in the metadata, 'accepted' when IA took
 * the PUT but has not published the file yet (its ingest is
 * asynchronous), 'skipped_not_configured' without keys.
 */
export const uploadToArchive_ = (track, driveFile) => {
  const keys = archiveKeys_();
  if (!keys) return { status: 'skipped_not_configured' };
  const identifier = archiveIdentifier_(track.file);
  const bytes = driveFile.getBlob().getBytes();
  let res;
  try {
    res = meteredUrlFetch_(
      `${ARCHIVE_S3_BASE_URL}/${encodeURIComponent(identifier)}/${encodeURIComponent(track.file)}`,
      {
        method: 'put',
        contentType: 'audio/mpeg',
        payload: bytes,
        headers: {
          Authorization: `LOW ${keys.access}:${keys.secret}`,
          'x-amz-auto-make-bucket': '1',
          'x-archive-size-hint': String(bytes.length),
          ...archiveMetaHeaders_(track),
        },
        muteHttpExceptions: true,
      },
    );
  } catch (e) {
    return { status: 'error', error: `archive upload failed: ${e.message}` };
  }
  const code = res.getResponseCode();
  if (code < 200 || code >= 300) {
    return { status: 'error', error: `archive upload failed: HTTP ${code}` };
  }
  return { status: checkArchive_(track.file).exists ? 'ok' : 'accepted' };
};

/** -----------------------------
 *  Publish / unpublish.
 *
 *  Publishing is four idempotent steps run in order — flip
 *  the sheet row to published, upload the MP3 to Internet
 *  Archive, sync the item's metadata, regenerate the
 *  article — and the result reports
 *  each step separately. Nothing is rolled back: every step
 *  can simply be re-run, which the admin's retry does. The
 *  pre-checks run before anything changes: the sheet is the
 *  source of truth for the article and the RSS feed, and the
 *  feed drops items without a <link>, so file / title / suno
 *  and the Drive MP3 itself are all mandatory.
 *  ----------------------------- */
export const publishTrack_ = (spreadsheet, row, file) => {
  const { tracks } = readTracksSheetAll_(spreadsheet);
  const track = resolveTrack_(tracks, row, file);
  const missing = [];
  if (!track.file) missing.push('file');
  if (!track.title) missing.push('title');
  if (!track.suno) missing.push('suno');
  if (missing.length) {
    throw new Error(`cannot publish: missing ${missing.join(', ')}`);
  }
  const scanned = getTracks_();
  if (!scanned || !scanned[track.file]) {
    throw new Error(`mp3 not found in the music folder: ${track.file}`);
  }
  const steps = {};
  setTrackPublished_(spreadsheet, track.row, true);
  steps.sheet = 'ok';
  const archive = uploadToArchive_(track, DriveApp.getFileById(scanned[track.file]));
  steps.archive = archive.status === 'error'
    ? `error: ${archive.error}` : archive.status;
  const metaSync = syncArchiveMeta_(track);
  steps.archive_meta = metaSync.status === 'error'
    ? `error: ${metaSync.error}` : metaSync.status;
  try {
    generateArticle();
    steps.article = 'ok';
  } catch (e) {
    steps.article = `error: ${e.message}`;
  }
  invalidateTracksCache_();
  return { file: track.file, steps };
};

export const unpublishTrack_ = (spreadsheet, row, file) => {
  const { tracks } = readTracksSheetAll_(spreadsheet);
  const track = resolveTrack_(tracks, row, file);
  const steps = {};
  setTrackPublished_(spreadsheet, track.row, false);
  steps.sheet = 'ok';
  // The IA item is deliberately left in place (it cannot be
  // removed reliably); only the sheet flag and the article move.
  try {
    generateArticle();
    steps.article = 'ok';
  } catch (e) {
    steps.article = `error: ${e.message}`;
  }
  invalidateTracksCache_();
  return { file: track.file, steps };
};

export const authError_ = (err) => {
  const message = (err && err.message) || 'unauthorized';
  return json_({
    ok: false,
    status: message === 'forbidden email' ? 403 : 401,
    error: message,
  });
};

const doPostInner_ = (e) => {
  let body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '');
  } catch (err) {
    return json_({ ok: false, error: 'invalid JSON body' });
  }

  // Exchanging a Google ID token for a 30-day owner session is
  // how a sign-in starts; revoking the session is how it ends.
  if (body.action === 'exchange_session') {
    try {
      verifyIdToken_(body.idToken);
    } catch (err) {
      return authError_(err);
    }
    try {
      return json_(withScriptLock_(() => ({ ok: true, ...issueOwnerSession_() })));
    } catch (err) {
      return json_({ ok: false, error: err.message });
    }
  }
  if (body.action === 'revoke_session') {
    try {
      return json_(withScriptLock_(() => ({
        ok: true, ...revokeOwnerSession_(body.session_token),
      })));
    } catch (err) {
      return json_({ ok: false, error: err.message });
    }
  }

  // Issuing and revoking access links requires owner proof
  // (the Google ID token, or the owner session from it); a
  // share token cannot mint more credentials. Reading the
  // UrlFetch consumption counts takes the same owner proof, or
  // the dedicated URLFETCH_STATS_TOKEN (stats only); a share
  // token does not qualify either way.
  if (body.action === 'urlfetch_stats'
    && urlFetchStatsTokenMatches_(body.token)) {
    return json_(getUrlFetchStats_());
  }
  if (body.action === 'issue_share' || body.action === 'revoke_share'
    || body.action === 'urlfetch_stats') {
    try {
      requireOwnerAuth_(body);
    } catch (err) {
      return authError_(err);
    }
    if (body.action === 'urlfetch_stats') {
      return json_(getUrlFetchStats_());
    }
    try {
      const result = withScriptLock_(() => {
        if (body.action === 'issue_share') return issueShareSession_();
        return revokeShareSession_();
      });
      return json_({ ok: true, ...result });
    } catch (err) {
      return json_({ ok: false, error: err.message });
    }
  }

  // The remaining actions accept the owner's ID token, the
  // owner session exchanged from it, or a share token from an
  // issued access link (owner-equivalent).
  let shareSession = null;
  if (body.session_token) {
    let ownerSession = null;
    try {
      ownerSession = validateOwnerToken_(body.session_token);
    } catch (err) {
      return json_({ ok: false, error: err.message });
    }
    if (!ownerSession) {
      return json_({ ok: false, status: 401, error: 'session expired or invalid' });
    }
  } else if (body.share_token) {
    try {
      shareSession = validateShareToken_(body.share_token);
    } catch (err) {
      return json_({ ok: false, error: err.message });
    }
    if (!shareSession) {
      return json_({ ok: false, status: 401, error: 'share session expired or invalid' });
    }
  } else {
    try {
      verifyIdToken_(body.idToken);
    } catch (err) {
      return authError_(err);
    }
  }
  const out = (payload) => (shareSession
    ? { ...payload, _share: { expires_at: shareSession.expires_at } }
    : payload);

  try {
    if (body.action === 'list_tracks') {
      const spreadsheet = openMusicDb_();
      const { tracks } = readTracksSheetAll_(spreadsheet);
      const metaSheet = spreadsheet.getSheetByName(META_SHEET_NAME);
      const meta = metaSheet
        ? parseMetaSheet_(metaSheet.getDataRange().getValues())
        : {};
      return json_(out({ ok: true, tracks, meta }));
    }
    if (body.action === 'check_archive') {
      const file = cellText_(body.file);
      return json_(out({ ok: true, file, ...checkArchive_(file) }));
    }
    if (body.action === 'create_track') {
      const result = withScriptLock_(() => {
        const created = createTrack_(openMusicDb_(), body.track);
        invalidateTracksCache_();
        return created;
      });
      return json_(out({ ok: true, ...result }));
    }
    if (body.action === 'update_track') {
      const result = withScriptLock_(() => {
        const updated = updateTrack_(openMusicDb_(), body.row, body.track, body.file);
        invalidateTracksCache_();
        return updated;
      });
      return json_(out({ ok: true, ...result }));
    }
    if (body.action === 'delete_track') {
      const result = withScriptLock_(() => {
        const deleted = deleteTrack_(openMusicDb_(), body.row, body.file);
        invalidateTracksCache_();
        return deleted;
      });
      return json_(out({ ok: true, ...result }));
    }
    if (body.action === 'update_meta') {
      const result = withScriptLock_(() => updateMeta_(openMusicDb_(), body.meta));
      return json_(out({ ok: true, ...result }));
    }
    if (body.action === 'upload_mp3') {
      const result = withScriptLock_(() => {
        const uploaded = uploadMp3_(body.file_name, body.data_base64);
        invalidateTracksCache_();
        return uploaded;
      });
      return json_(out({ ok: true, ...result }));
    }
    if (body.action === 'publish_track') {
      const result = withScriptLock_(() => publishTrack_(
        openMusicDb_(), body.row, body.file,
      ));
      return json_(out({ ok: true, ...result }));
    }
    if (body.action === 'unpublish_track') {
      const result = withScriptLock_(() => unpublishTrack_(
        openMusicDb_(), body.row, body.file,
      ));
      return json_(out({ ok: true, ...result }));
    }
    if (body.action === 'regenerate_article') {
      const paragraphs = withScriptLock_(() => generateArticle());
      return json_(out({ ok: true, paragraphs }));
    }
  } catch (err) {
    return json_({ ok: false, error: err.message });
  }
  return json_({ ok: false, error: 'unknown action' });
};

export const doPost = (e) => {
  try {
    return doPostInner_(e);
  } finally {
    flushUrlFetchCountAtExit_();
  }
};

export const json_ = (obj) => ContentService
  .createTextOutput(JSON.stringify(obj))
  .setMimeType(ContentService.MimeType.JSON);

export const xml_ = (text) => ContentService
  .createTextOutput(text)
  .setMimeType(ContentService.MimeType.XML);
