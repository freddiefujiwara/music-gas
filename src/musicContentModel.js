// Values from Sheets are decoded here, away from Drive and Docs APIs.
// Real Date cells use a formatter from the caller so the same model
// works in Apps Script and in JavaScript without Google services.

export const ARTICLE_REQUIRED_HEADERS = ['file', 'title', 'published', 'sort'];
export const INSTAGRAM_LINK_LABEL = '▶️Instagramを見る';
export const SUNO_LINK_LABEL = '▶️Suno で曲を聴く';
export const YOUTUBE_LINK_LABEL = '▶️YouTube で動画を見る';
export const PODCAST_LINK_LABEL = 'ポッドキャストでも聴けます';


/**
 * The one text coercion every sheet / payload value passes
 * through. A JSON payload can carry an object whose toString
 * is not callable ({"toString": []}), which makes String()
 * throw; such a value reads as empty instead of taking the
 * whole parse (and the feed / article / admin action built on
 * it) down with it.
 */
export const cellText_ = (value) => {
  if (value == null) return '';
  try {
    return String(value).trim();
  } catch (e) {
    return '';
  }
};

/**
 * Numbers are taken only from number values and non-blank
 * numeric strings. A bare Number() would fabricate values
 * from other types (true -> 1, [65] -> 65, '' -> 0), so
 * booleans, arrays, objects and blanks are not numbers here.
 */
export const cellNumber_ = (value) => {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return NaN;
};

/** Removes unpaired surrogates, which encodeURIComponent rejects. */
export const stripLoneSurrogates_ = (text) => String(text).replace(
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '',
);

/**
 * Normalizes a published_at cell to "yyyy-MM-dd". Cells come
 * back from the sheet either as strings (kept as-is) or as
 * Date objects (formatted in the project's time zone).
 */
export const normalizeMusicDate = (value, formatDate) => {
  if (value instanceof Date) {
    // An invalid Date makes formatDate throw; it reads as absent.
    if (Number.isNaN(value.getTime())) return '';
    return formatDate(value);
  }
  // Slice by code point, not by UTF-16 unit, so an astral
  // character straddling the cut is never split into a lone
  // surrogate.
  return [...cellText_(value)].slice(0, 10).join('');
};

export const cellBool_ = (value) => value === true
  || cellText_(value).toUpperCase() === 'TRUE';

/** Sort keys that do not parse sort last instead of crashing. */
export const cellSort_ = (value) => {
  const n = cellNumber_(value);
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
};

/** Durations are whole, non-negative seconds; anything else is zero. */
export const cellDuration_ = (value) => {
  const n = cellNumber_(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

/**
 * Shared core of the two "tracks" sheet parsers. Every track
 * carries `row`, its data row number (the header row excluded,
 * counting from 1), so the admin API can address the row it
 * came from. Completely blank rows are skipped in both modes
 * (their row numbers are still consumed, so numbering never
 * shifts). Published mode keeps only published rows with a
 * file and orders them by the sort column; the admin mode
 * keeps every non-blank row in sheet order.
 */
export const parseMusicTrackRows = (values, includeUnpublished, formatDate) => {
  if (!Array.isArray(values) || !values.length) {
    throw new Error('tracks sheet is empty');
  }
  const headers = values[0].map((h) => cellText_(h));
  ARTICLE_REQUIRED_HEADERS.forEach((h) => {
    if (!headers.includes(h)) {
      throw new Error(`tracks sheet is missing the "${h}" column`);
    }
  });
  const col = (row, name) => {
    const i = headers.indexOf(name);
    return i >= 0 && i < row.length ? row[i] : '';
  };
  const tracks = [];
  values.slice(1).forEach((row, index) => {
    if (!row || row.every((cell) => cellText_(cell) === '')) return;
    const track = {
      row: index + 1,
      file: cellText_(col(row, 'file')),
      title: cellText_(col(row, 'title')),
      description: cellText_(col(row, 'description')),
      instagram: cellText_(col(row, 'instagram')),
      suno: cellText_(col(row, 'suno')),
      youtube: cellText_(col(row, 'youtube')),
      publishedAt: normalizeMusicDate(col(row, 'published_at'), formatDate),
      durationSec: cellDuration_(col(row, 'duration_sec')),
      lyrics: cellText_(col(row, 'lyrics')),
      sort: cellSort_(col(row, 'sort')),
      published: cellBool_(col(row, 'published')),
    };
    if (includeUnpublished || (track.published && track.file)) {
      tracks.push(track);
    }
  });
  if (!includeUnpublished) tracks.sort((a, b) => a.sort - b.sort);
  return tracks;
};

/** Parses the "meta" sheet values into a { key: value } map. */
export const parseMetaSheet_ = (values) => {
  const meta = {};
  if (!Array.isArray(values)) return meta;
  values.slice(1).forEach((row) => {
    const key = cellText_(row && row[0]);
    if (key) meta[key] = row.length > 1 ? cellText_(row[1]) : '';
  });
  return meta;
};

/**
 * Splits a multi-paragraph cell into blocks on blank lines.
 * A block may still hold single newlines; those become
 * separate paragraphs when the plan is built.
 */
export const splitBlocks_ = (text) => String(text || '')
  .split(/\n[ \t]*\n/)
  .map((block) => block.trim())
  .filter((block) => block);

/**
 * Builds the paragraph plan for the article: an array of
 * { kind: 'text' | 'heading' | 'link' | 'empty', text?, url? }
 * in document order, mirroring the hand-maintained article:
 *
 *   [[タグ：…]] / intro blocks with the Suno profile link-card
 *   paragraph after the second block / one [[音楽|title|file]]
 *   marker per track / [[目次]] / per track: "date title"
 *   heading, description blocks, label links, the lyric lines
 *   wrapped in ``` fences / outro paragraphs.
 *
 *  Section headings use the track title as-is (the title is
 *  canonical; older hand-written heading variants are not
 *  reproduced).
 */
export const buildArticlePlan_ = (tracks, meta) => {
  const plan = [];
  const text = (t) => plan.push({ kind: 'text', text: t });
  const empty = () => plan.push({ kind: 'empty' });
  const link = (label, url) => plan.push({ kind: 'link', text: label, url });
  const blockLines = (block) => {
    block.split('\n').forEach((line) => {
      if (line.trim()) text(line.trim());
    });
  };

  text(`[[タグ：${cellText_(meta.tags)}]]`);
  empty();

  const profile = cellText_(meta.suno_profile);
  const introBlocks = splitBlocks_(meta.intro);
  introBlocks.forEach((block, i) => {
    blockLines(block);
    empty();
    if (profile && i === 1) {
      link(profile, profile);
      empty();
    }
  });
  if (profile && introBlocks.length < 2) {
    link(profile, profile);
    empty();
  }

  const podcastFeed = cellText_(meta.podcast_feed);
  if (podcastFeed) {
    link(PODCAST_LINK_LABEL, podcastFeed);
    empty();
  }

  tracks.forEach((track) => text(`[[音楽|${track.title}|${track.file}]]`));
  text('[[目次]]');

  tracks.forEach((track) => {
    plan.push({ kind: 'heading', text: `${track.publishedAt} ${track.title}` });
    splitBlocks_(track.description).forEach((block) => {
      blockLines(block);
      empty();
    });
    if (track.instagram) link(INSTAGRAM_LINK_LABEL, track.instagram);
    if (track.suno) link(SUNO_LINK_LABEL, track.suno);
    if (track.youtube) link(YOUTUBE_LINK_LABEL, track.youtube);
    empty();
    empty();
    const lyrics = String(track.lyrics || '').replace(/\s+$/, '');
    if (lyrics) {
      text('```');
      lyrics.split('\n').forEach((line) => {
        if (line.trim()) text(line);
        else empty();
      });
      text('```');
    }
  });

  const outroBlocks = splitBlocks_(meta.outro);
  outroBlocks.forEach((block, i) => {
    blockLines(block);
    if (i < outroBlocks.length - 1) empty();
  });

  return plan;
};

export const RSS_CHANNEL_TITLE = '藤原史和 | 川口を歩くQAエンジニア | 川口の歌';
export const RSS_CHANNEL_LINK = 'https://freddiefujiwara.com/blog/1V7cXplHKbsT48EhLarl-SPHfDV-lSEafEId2OMgExkg';
export const RSS_CHANNEL_DESCRIPTION = 'Sunoで作った川口の歌の配信フィード';
export const RSS_CHANNEL_LANGUAGE = 'ja';
export const RSS_ITUNES_AUTHOR = '藤原史和';
export const ARCHIVE_DOWNLOAD_BASE_URL = 'https://archive.org/download';
export const ARCHIVE_IDENTIFIER_PREFIX = 'freddiefujiwara-';
const RSS_WEEKDAYS_ = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const RSS_MONTHS_ = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const escapeXml_ = (value) => {
  let text;
  try {
    text = String(value == null ? '' : value);
  } catch (e) {
    text = '';
  }
  return text
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;');
};

/**
 * Formats a yyyy-MM-dd date as midnight Asia/Tokyo in
 * RFC-822 form, e.g. "Sat, 07 Nov 2026 00:00:00 +0900".
 */
export const formatMusicRssDate = (value, formatDate) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(normalizeMusicDate(value, formatDate));
  if (!match) return '';
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day) return '';
  return `${RSS_WEEKDAYS_[date.getUTCDay()]}, ${match[3]} `
    + `${RSS_MONTHS_[month - 1]} ${match[1]} 00:00:00 +0900`;
};

/** Formats a duration in seconds as M:SS. */
export const formatDuration_ = (value) => {
  const seconds = cellDuration_(value);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

export const archiveUrl_ = (file) => {
  const name = stripLoneSurrogates_(cellText_(file));
  const slug = name.replace(/\.mp3$/i, '');
  const identifier = `${ARCHIVE_IDENTIFIER_PREFIX}${slug}`;
  return `${ARCHIVE_DOWNLOAD_BASE_URL}/${encodeURIComponent(identifier)}`
    + `/${encodeURIComponent(name)}`;
};

/**
 * Builds the complete RSS document. `fileSizes` maps file
 * names to the byte sizes found by the Drive folder scan;
 * tracks absent from that map are not published as episodes.
 */
export const buildMusicRss = (tracks, fileSizes, formatDate) => {
  const sizes = fileSizes && typeof fileSizes === 'object' ? fileSizes : {};
  const episodes = (Array.isArray(tracks) ? tracks : [])
    .filter((track) => track && track.published !== false && track.file && track.suno
      && Object.prototype.hasOwnProperty.call(sizes, track.file)
      && Number.isFinite(sizes[track.file]) && sizes[track.file] >= 0
      && formatMusicRssDate(track.publishedAt, formatDate))
    .sort((a, b) => {
      const byDate = normalizeMusicDate(b.publishedAt, formatDate).localeCompare(normalizeMusicDate(a.publishedAt, formatDate));
      return byDate || cellSort_(a.sort) - cellSort_(b.sort);
    });

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">',
    '  <channel>',
    `    <title>${escapeXml_(RSS_CHANNEL_TITLE)}</title>`,
    `    <link>${escapeXml_(RSS_CHANNEL_LINK)}</link>`,
    `    <description>${escapeXml_(RSS_CHANNEL_DESCRIPTION)}</description>`,
    `    <language>${escapeXml_(RSS_CHANNEL_LANGUAGE)}</language>`,
    `    <itunes:author>${escapeXml_(RSS_ITUNES_AUTHOR)}</itunes:author>`,
  ];

  episodes.forEach((track) => {
    lines.push(
      '    <item>',
      `      <title>${escapeXml_(track.title)}</title>`,
      `      <link>${escapeXml_(track.suno)}</link>`,
      `      <guid isPermaLink="false">${escapeXml_(track.file)}</guid>`,
      `      <pubDate>${formatMusicRssDate(track.publishedAt, formatDate)}</pubDate>`,
      `      <description>${escapeXml_(track.description)}</description>`,
      `      <enclosure url="${escapeXml_(archiveUrl_(track.file))}" `
        + `length="${sizes[track.file]}" type="audio/mpeg"/>`,
      `      <itunes:duration>${formatDuration_(track.durationSec)}</itunes:duration>`,
      '    </item>',
    );
  });

  lines.push('  </channel>', '</rss>');
  return lines.join('\n');
};
