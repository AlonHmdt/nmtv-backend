const { randomInt } = require('node:crypto');

const { SOURCE_CHANNELS } = require('./channels');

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
        if (item.isBumper) bumpers.push({ id: item.id, title: 'Station break', bumper: true, source: SOURCE_CHANNELS[index] });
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

function unavailableForBallot(room) {
  return [...room.played, ...room.restsUntil.keys(), ...room.blocked];
}

function completeRound(room) {
  room.completedRounds++;
  for (const [id, until] of room.restsUntil) {
    if (until <= room.completedRounds) room.restsUntil.delete(id);
  }
}

function unplayedInCycle(room, id) {
  // A temporary voting cooldown is not a reason to recycle previous winners.
  return !room.played.has(id) && !room.blocked.has(id) && room.restsUntil.get(id) !== Infinity;
}

function refill(room) {
  if (!room.queue.length && !room.catalog.songs.some(song => unplayedInCycle(room, song.id))) {
    room.played.clear();
    if (!room.now.bumper) room.played.add(room.now.id);
  }
  const excluded = [room.now.id, room.loserId, ...room.queue.map(song => song.id), ...unavailableForBallot(room)];
  room.queue = room.queue.concat(mixSongs(room.catalog.songs, excluded));
}

function openRound(room) {
  if (room.queue.length < 2) refill(room);
  room.votes.clear();
  room.round++;
  room.phase = room.queue.length >= 2 ? 'open' : 'linear';
}

function reshuffle(room) {
  const excluded = [
    room.now.id,
    ...room.queue.slice(0, 2).map((v) => v.id),
    ...unavailableForBallot(room),
  ];
  const fresh = mixSongs(room.catalog.songs, excluded);
  if (fresh.length < 2) return false;
  room.queue = fresh;
  room.shaken = true;
  openRound(room);
  return true;
}

function decide(room, draw = randomInt) {
  if (!['open', 'paused'].includes(room.phase)) return;
  const [a, b] = room.queue;
  const counts = [0, 0];
  for (const choice of room.votes.values()) counts[choice]++;
  const tied = counts[0] === counts[1];
  const index = tied ? draw(2) : Number(counts[1] > counts[0]);
  const winner = index ? b : a,
    loser = index ? a : b;
  room.queue.splice(0, 2);
  completeRound(room);
  let rest = 3;
  if (counts[index] === 0) {
    rest = 1;
  } else if (counts[1 - index] === 0) {
    const losses = (room.shutouts.get(loser.id) || 0) + 1;
    room.shutouts.set(loser.id, losses);
    rest = losses >= 2 ? Infinity : 6;
  }
  room.restsUntil.set(loser.id, room.completedRounds + rest);
  room.queue.unshift(winner);
  room.loserId = loser.id;
  room.result = { clip:winner, title: winner.title, titles: [a.title, b.title], winner: index, counts, tied };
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
    if (!room.started && !room.now.bumper) room.result = null;
  }
  // When a small catalogue cannot offer two choices, one linear song counts as a rest.
  if (room.phase === 'linear' && reason === 'ended') completeRound(room);
  decide(room);
  if (room.failures >= 3 && reason === 'error') {
    room.phase = 'stalled';
    return;
  }
  if (!room.queue.length) refill(room);
  const breakDue = !room.now.bumper && [2, 6, 10, 12].includes(room.position) && reason !== 'error';
  const bumper = breakDue && shuffled(room.catalog.bumpers).find((v) => !room.blocked.has(v.id));
  let next = bumper || room.queue.shift();
  if (!next) {
    // Keep playback moving without putting a resting song on the ballot.
    const playable = mixSongs(room.catalog.songs, [...room.blocked, room.now.id, room.loserId]);
    next = playable.find(song => unplayedInCycle(room, song.id))
      ?? playable.find(song => room.restsUntil.get(song.id) !== Infinity);
  }
  if (!next) {
    room.phase = 'stalled';
    return;
  }
  if (!bumper) {
    room.position = (room.position % 12) + 1;
    room.played.add(next.id);
  }
  room.now = next;
  room.play++;
  room.phase = bumper ? 'break' : 'loading';
  room.started = false;
  room.shaken = false;
  room.votes.clear();
}

module.exports = { createCatalog, mixSongs, openRound, reshuffle, decide, loadNext };
