/**
 * Release-year lookup for clips: a year written in the title, then IMVDb, then MusicBrainz.
 * Only results whose artist and song match are trusted, and the earliest year wins.
 */

const axios = require('axios');
const { cleanTitle, namesMatch, yearFromTitle } = require('./title-utils');

const IMVDB_API_KEY = process.env.IMVDB_API_KEY;

// Strip common YouTube noise from a song title before sending to search APIs
function cleanSongForSearch(str) {
  return (cleanTitle(str) || '')
    .replace(/\s*[\(\[\{][^\)\]\}]*(remaster|live|unplugged|acoustic|session|demo|explicit|version|edit|mix)[^\)\]\}]*[\)\]\}]/gi, '')
    .replace(/\s*[\(\[\{]\s*\d{4}[^\)\]\}]*[\)\]\}]/g, '')
    .replace(/\s*(ft\.|feat\.)\s+[^()\[\]]+/gi, '')
    .replace(/"/g, '')
    .trim();
}

const MIN_VALID_YEAR = 1950;

function isValidYear(year) {
  return Number.isInteger(year) && year >= MIN_VALID_YEAR && year <= new Date().getFullYear();
}

// MusicBrainz allows ~1 request per second per client; queue calls so a burst of
// lookups (e.g. after clearing years) doesn't get the server rate-limited.
let musicBrainzQueue = Promise.resolve();
const MUSICBRAINZ_GAP_MS = 1100;

// MusicBrainz answers 503 when it's busy or we went too fast: wait and retry a couple of times
async function musicBrainzGetWithRetry(url, retries = 2) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await axios.get(url, {
        headers: { 'User-Agent': 'NMTV/1.0 (https://nmtv.online)' },
        timeout: 8000
      });
    } catch (err) {
      if (err.response?.status !== 503 || attempt >= retries) throw err;
      await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
}

function throttledMusicBrainzGet(url) {
  const run = musicBrainzQueue.then(() => musicBrainzGetWithRetry(url));
  musicBrainzQueue = run.catch(() => {}).then(() => new Promise(r => setTimeout(r, MUSICBRAINZ_GAP_MS)));
  return run;
}

// Earliest release year of a recording on MusicBrainz, counting only results
// whose artist AND title match ours. Taking the earliest skips compilations,
// remasters and live re-releases, which come back first surprisingly often.
async function queryMusicBrainz(recording, artist) {
  const cleanRecording = cleanSongForSearch(recording);
  const cleanArtist = cleanSongForSearch(artist);
  if (!cleanRecording || !cleanArtist) return null;

  const query = `recording:"${cleanRecording}" AND artist:"${cleanArtist}"`;
  const url = `https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(query)}&fmt=json&limit=25`;
  const response = await throttledMusicBrainzGet(url);

  let earliest = null;
  for (const rec of response.data?.recordings || []) {
    const credit = (rec['artist-credit'] || []).map(c => c.name || c.artist?.name || '').join(' ');
    if (!namesMatch(rec.title, cleanRecording) || !namesMatch(credit, cleanArtist)) continue;
    const year = parseInt((rec['first-release-date'] || '').substring(0, 4), 10);
    if (isValidYear(year) && (earliest === null || year < earliest)) earliest = year;
  }
  return earliest;
}

// Earliest IMVDb video year whose artist and song both match ours (in either order,
// since YouTube titles are sometimes "Song - Artist"). No match means no year:
// guessing the first search result is what stored wrong years before.
async function queryImvdb(artist, song, title) {
  const cleanedSong = song ? cleanSongForSearch(song) : null;
  const searchQuery = artist && cleanedSong ? `${cleanSongForSearch(artist)} ${cleanedSong}` : cleanSongForSearch(title);
  const url = `http://imvdb.com/api/v1/search/videos?q=${encodeURIComponent(searchQuery)}&limit=10`;

  const response = await axios.get(url, {
    headers: { 'IMVDB-APP-KEY': IMVDB_API_KEY },
    timeout: 5000
  });

  let earliest = null;
  for (const v of response.data?.results || []) {
    const vArtist = (v.artists || []).map(a => a.name || '').join(' ');
    const matches = artist && cleanedSong
      ? (namesMatch(vArtist, artist) && namesMatch(v.song_title, cleanedSong)) ||
        (namesMatch(vArtist, cleanedSong) && namesMatch(v.song_title, artist))
      : namesMatch(`${vArtist} ${v.song_title}`, title);
    const year = parseInt(v.year, 10);
    if (matches && isValidYear(year) && (earliest === null || year < earliest)) earliest = year;
  }
  return earliest;
}

// Release year for a clip: a year written in the title wins, then IMVDb, then MusicBrainz.
// `failed` is true when a source errored (timeout, 503...), i.e. "no year" may not be final.
async function lookupVideoYear(title, artist, song) {
  const titleYear = yearFromTitle(song, title);
  if (titleYear) return { year: titleYear, failed: false };

  let failed = false;

  if (IMVDB_API_KEY) {
    try {
      const year = await queryImvdb(artist, song, title);
      if (year) return { year, failed: false };
    } catch (err) {
      // IMVDb failed, fall through to MusicBrainz (not counted: IMVDb is optional)
    }
  }

  // YouTube title order may be "Artist - Song" or "Song - Artist", so try both
  if (artist && song) {
    try {
      const year = await queryMusicBrainz(song, artist) || await queryMusicBrainz(artist, song);
      if (year) return { year, failed: false };
    } catch (err) {
      failed = true;
    }
  }

  return { year: null, failed };
}

async function fetchVideoYear(title, artist, song) {
  return (await lookupVideoYear(title, artist, song)).year;
}

module.exports = { throttledMusicBrainzGet, fetchVideoYear, lookupVideoYear, cleanSongForSearch };
