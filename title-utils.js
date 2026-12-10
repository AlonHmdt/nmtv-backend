/**
 * Shared helpers for YouTube clip titles: stripping upload noise
 * ("(Official HD Video)", "[HD Remaster]", "4K", "~ HIGH QUALITY HQ ~" ...)
 * and comparing artist / song names loosely.
 *
 * Used by the server (playlist ingest + year lookup) and by the CLI scripts,
 * so every path that writes clips to the DB cleans titles the same way.
 */

// Words that mark a bracketed tag as upload noise rather than part of the song name.
// A bracket holding only a year, "(Live)", "(Remix)" etc. has none of them and is kept.
const NOISE_IN_BRACKETS = /official|\b(?:full\s*)?(?:hd|hq|uhd|4k|8k)\b|\b\d{3,4}p\b|remaster|upscal|lyric|music\s*video|video\s*clip|videoclip|\bvideo\b|visuali[sz]er|high\s*quality|\bvevo\b|\baudio\b|cd[\s-]*sound|\w*rip\b|\bfps\b/i;

// A noisy bracket that also says something about the recording ("(Live Video)",
// "(So So Def Remix - Official Video)") keeps that part: only the noise words go.
const KEEP_IN_BRACKETS = /\b(?:live|remix|mix|acoustic|unplugged|tribute|edit)\b/i;
const NOISE_WORDS = /\b(?:official|promo|music|video|audio|lyrics?|visuali[sz]er|vevo|(?:full\s*)?(?:hd|hq|uhd|4k|8k)|\d{3,4}p|remaster(?:ed)?|upscaled?|high\s*quality)\b/gi;

function cleanBracket(match, inner) {
  if (!NOISE_IN_BRACKETS.test(inner)) return match;
  if (!KEEP_IN_BRACKETS.test(inner)) return ' ';
  const kept = inner.replace(NOISE_WORDS, ' ').replace(/\s{2,}/g, ' ').replace(/^[\s\-–—|:,]+|[\s\-–—|:,]+$/g, '');
  return kept ? ` ${match[0]}${kept}${match[match.length - 1]}` : ' ';
}

// Same idea for tags wrapped in ~...~ or *...* ("~ HIGH QUALITY HQ ~", "*CD-sound*")
const NOISE_IN_MARKERS = /\b(?:hd|hq|4k)\b|high\s*quality|sound|remaster/i;

/**
 * Removes upload noise from a YouTube title (or from a song name).
 * Conservative: only removes tags that clearly describe the upload, never song words.
 */
function cleanTitle(title) {
  if (!title) return title;

  let cleaned = String(title)
    // (Official HD Video), [HD Remaster], {Lyric Video} ...
    .replace(/[\(\[\{]([^\)\]\}]*)[\)\]\}]/g, cleanBracket)
    // ~ HIGH QUALITY HQ ~, *CD-sound*
    .replace(/~([^~]*)~/g, (match, inner) => (NOISE_IN_MARKERS.test(inner) ? ' ' : match))
    .replace(/\*([^*]*)\*/g, (match, inner) => (NOISE_IN_MARKERS.test(inner) ? ' ' : match))
    // "... - Official Video", "... | Official Music Video", "... Official Audio" (unbracketed)
    .replace(/\s*[-–—|:]?\s*official\s+(?:hd\s+|4k\s+)?(?:music\s+)?(?:video|audio)\b/gi, ' ')
    // Bare quality tags: "HD", "Full HD", "HQ", "4K", "1080p", "4K-Upscale"
    .replace(/\b(?:full\s+)?(?:hd|hq|uhd|4k|8k)(?:[\s-]*upscaled?)?\b/gi, ' ')
    .replace(/\b(?:480|720|1080|1440|2160)p\b/gi, ' ')
    .replace(/\b\d{2}\s*-?\s*fps\b/gi, ' ')
    // Tidy up what's left: empty brackets, doubled spaces, dangling separators
    .replace(/[\(\[\{]\s*[\)\]\}]/g, ' ')
    .replace(/\s*[\(\[\{]\s*$/, '')
    .replace(/([|\/])(?:\s*\1)+/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s\-–—|:~]+|[\s\-–—|:~]+$/g, '')
    .trim();

  // Never return an empty string for a non-empty title
  return cleaned || String(title).trim();
}

/**
 * Normalises a name for loose comparison:
 * lower-case, no accents, no bracketed tags, no "feat." part, no punctuation, no leading "the".
 */
function normalizeName(str) {
  if (!str) return '';
  return String(str)
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[\(\[\{][^\)\]\}]*[\)\]\}]/g, ' ')
    .replace(/\s+(?:feat\.?|ft\.?|featuring|with)\s+.*$/i, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/^(?:the|tha)\s+/, '')
    .trim();
}

function containsName(x, y) {
  if (!x || !y) return false;
  if (x === y) return true;
  const [shorter, longer] = x.length <= y.length ? [x, y] : [y, x];
  return shorter.length >= 3 && ` ${longer} `.includes(` ${shorter} `);
}

// Splits "Dogg Pound & Snoop Doggy Dogg" / "A, B and C" into single artists
const ARTIST_JOINERS = /\s*(?:&|,|\/|\+|\band\b|\bx\b|\bvs\.?)\s*/i;

/**
 * True when two names refer to the same artist / song: equal after normalising,
 * one contains the other, or (for joint credits) one of the credited artists matches.
 */
function namesMatch(a, b) {
  const x = normalizeName(a);
  const y = normalizeName(b);
  if (containsName(x, y)) return true;
  const partsA = String(a || '').split(ARTIST_JOINERS).map(normalizeName).filter(Boolean);
  const partsB = String(b || '').split(ARTIST_JOINERS).map(normalizeName).filter(Boolean);
  if (partsA.length < 2 && partsB.length < 2) return false;
  return partsA.some(pa => partsB.some(pb => containsName(pa, pb)));
}

/**
 * Release year written in the title itself, e.g. "Abandon (1988)" or
 * "Sultans Of Swing (1978 UK TV Performance)". Only bracketed years count,
 * so song names like "1979" or "1999" are never read as a year.
 * Remaster years ("(Remastered 2009)") are ignored.
 */
function yearFromTitle(...texts) {
  const maxYear = new Date().getFullYear();
  for (const text of texts) {
    if (!text) continue;
    const re = /[\(\[]\s*((?:19[5-9]|20[0-9])\d)\b([^\)\]]*)[\)\]]/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (/remaster|re-?release|reissue|anniversary|upload/i.test(m[2])) continue;
      const year = parseInt(m[1], 10);
      if (year <= maxYear) return year;
    }
  }
  return null;
}

module.exports = { cleanTitle, normalizeName, namesMatch, yearFromTitle };
