const { randomInt } = require('node:crypto');

const SOURCE_CHANNELS = ['rock', 'hiphop', '1980s', '1990s', '2000s'];

function shuffled(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// Each pass draws at most one song from each channel. Membership can overlap.
function mixSongs(songs, excluded) {
  const seen = new Set(excluded);
  const pools = SOURCE_CHANNELS.map((source) => shuffled(songs.filter((song) => song.source === source)));
  const mix = [];
  while (pools.some((pool) => pool.length)) {
    for (const pool of shuffled(pools)) {
      let song;
      do {
        song = pool.pop();
      } while (song && seen.has(song.id));
      if (song) {
        seen.add(song.id);
        mix.push(song);
      }
    }
  }
  return mix;
}

function createCatalog(loadBlock) {
  let cache;
  let pending;
  async function load() {
    const blocks = await Promise.all(SOURCE_CHANNELS.map((source) => loadBlock(source)));
    const songs = [],
      bumpers = [];
    for (const [index, block] of blocks.entries()) {
      for (const item of block.items) {
        if (!item || !/^[\w-]{11}$/.test(item.id)) continue;
        const title = item.artist && item.song ? item.artist + ' — ' + item.song : item.title || item.song;
        if (item.isBumper) bumpers.push({ id: item.id, title: 'Station break', bumper: true });
        else if (title) songs.push({ id: item.id, title, artist:item.artist, song:item.song, year:item.year, source: SOURCE_CHANNELS[index] });
      }
    }
    if (new Set(songs.map((song) => song.id)).size < 8) throw Error('Too few distinct songs for a party');
    cache = { songs, bumpers, at: Date.now() };
    return cache;
  }
  return async function catalog() {
    if (cache && Date.now() - cache.at < 300000) return cache;
    if (!pending)
      pending = load().finally(() => {
        pending = null;
      });
    return pending;
  };
}

function refill(room) {
  const excluded = [room.now?.id, room.reserve?.id, ...room.queue.map((v) => v.id), ...room.blocked];
  // Exhaust the oldest history first when the local catalogue is small.
  for (const recent of [room.history.slice(-20), room.history.slice(-4), []]) {
    const extra = mixSongs(room.catalog.songs, [...excluded, ...recent]);
    if (extra.length) {
      room.queue.push(...extra);
      return;
    }
  }
}

function openRound(room) {
  if (room.queue.length < 6) refill(room);
  room.votes.clear();
  room.round++;
  room.phase = room.queue.length >= 2 ? 'open' : 'linear';
}

function reshuffle(room) {
  const excluded = [
    room.now.id,
    ...room.queue.slice(0, 2).map((v) => v.id),
    ...room.blocked,
    room.cooldown,
    ...room.history.slice(-4),
  ];
  const fresh = mixSongs(room.catalog.songs, excluded);
  if (fresh.length < 2) return false;
  room.queue = fresh;
  room.shaken = true;
  openRound(room);
  return true;
}

function decide(room) {
  if (!['open', 'paused'].includes(room.phase)) return;
  const [a, b] = room.queue;
  const counts = [0, 0];
  for (const choice of room.votes.values()) counts[choice]++;
  const index = counts[1] > counts[0] ? 1 : 0;
  const winner = index ? b : a,
    loser = index ? a : b;
  room.queue.splice(0, 2);
  const voted = counts[0] + counts[1] > 0;
  room.queue.splice(voted ? Math.min(2, room.queue.length) : 0, 0, loser);
  room.queue.unshift(winner);
  room.reserve = loser;
  room.cooldown = voted ? loser.id : null;
  room.result = { clip:winner, title: winner.title, titles: [a.title, b.title], winner: index, counts, tied: counts[0] === counts[1] };
  room.phase = 'locked';
}

function loadNext(room, reason) {
  if (room.phase === 'stalled' && reason !== 'retry') return;
  if (reason === 'retry') {
    room.blocked.clear();
    room.failures = 0;
  }
  if (reason === 'error') {
    room.blocked.add(room.now.id);
    room.failures++;
  }
  decide(room);
  if (room.failures >= 3 && reason === 'error') {
    room.phase = 'stalled';
    return;
  }
  if (room.queue.length < 5) refill(room);
  // If the chosen song never started, promote its alternative once.
  if (reason === 'error' && !room.started && !room.now.bumper && room.reserve) {
    const pos = room.queue.findIndex((v) => v.id === room.reserve.id);
    if (pos >= 0) room.queue.unshift(...room.queue.splice(pos, 1));
    room.reserve = null;
    room.result = null;
  }
  const breakDue = !room.now.bumper && [2, 6, 10, 12].includes(room.position) && reason !== 'error';
  const bumper = breakDue && shuffled(room.catalog.bumpers).find((v) => !room.blocked.has(v.id));
  const next = bumper || room.queue.shift();
  if (!next) {
    room.phase = 'stalled';
    return;
  }
  if (!bumper) {
    room.position = (room.position % 12) + 1;
    room.history.push(next.id);
    room.history = room.history.slice(-30);
  }
  room.now = next;
  room.play++;
  room.phase = bumper ? 'break' : 'loading';
  room.started = false;
  room.shaken = false;
  room.votes.clear();
}

module.exports = { createCatalog, mixSongs, openRound, reshuffle, decide, loadNext };
