const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCatalog, openRound, reshuffle, decide, loadNext } = require('./mix');

test('one channel keeps all playlist memberships and offers distinct clips', async () => {
  const items = Array.from({length: 8}, (_, i) => ({id: String(i).padStart(11, '0'), title: 'Song ' + i, playlistIds: [1]}));
  const catalog = createCatalog(async channel => ({
    items: channel === 'rock' ? [...items, {id: items[1].id, title: 'Shared', playlistId: 2}] : [],
  }));
  const room = createRoom();
  room.catalog = await catalog();
  assert.equal(room.catalog.songs.length, 8);
  room.now = room.catalog.songs[0];
  room.queue = room.catalog.songs.slice(1);
  openRound(room);
  const pair = room.queue.slice(0, 2);
  assert.deepEqual(pair.map(song => song.playlistId).sort(), [1, 2]);
  assert.notEqual(pair[0].id, pair[1].id);
  assert.equal(pair.find(song => song.playlistId === 2).id, items[1].id);
});

function createRoom() {
  const songs = Array.from({ length: 16 }, (_, i) => ({ id: String(i), title: 'Song ' + i, source: 'rock', playlistIds: ['metal'], playlistId: 'metal' }));
  return {
    catalog: { songs, bumpers: [] }, now: songs[0], queue: songs.slice(1),
    played: new Set([songs[0].id]), blocked: new Set(), restsUntil: new Map(), shutouts: new Map(),
    completedRounds: 0, votes: new Map(), round: 0, phase: 'open', position: 1, play: 1,
  };
}

for (const votes of [[0, 0, 1], [0, 1], []]) {
  test(`next ballot follows a clear winner only (votes ${votes.length})`, () => {
    const room = createRoom();
    room.queue[1].playlistId = 'punk';
    room.queue[4].playlistIds = ['indie'];
    room.queue[5].playlistIds = ['grunge'];
    room.recentBallots = [['indie', 'metal']];
    votes.forEach((choice, voter) => room.votes.set(voter, choice));
    decide(room, () => 0);
    loadNext(room, 'ended');
    openRound(room);
    const playlists = room.queue.slice(0, 2).map(song => song.playlistId).sort();
    assert.deepEqual(playlists, votes.length === 3 ? ['grunge', 'metal'] : ['grunge', 'indie']);
    assert.equal(new Set(room.queue.map(song => song.id)).size, 13);
  });
}

for (const [name, votes, rest] of [
  ['supported loss', [0, 0, 1], 3], ['shutout', [0], 6],
  ['voted tie', [0, 1], 3], ['no votes', [], 1],
]) {
  test(name + ' rests through full rounds including reshuffles and refills', () => {
    const room = createRoom();
    const loser = room.queue[1].id;
    votes.forEach((choice, i) => room.votes.set(i, choice));
    decide(room, () => 0);
    for (let i = 0; i < rest; i++) {
      loadNext(room, 'ended');
      room.loserId = null;
      room.queue = []; // require a refill from the full catalogue
      openRound(room);
      assert.ok(room.restsUntil.has(loser));
      assert.ok(room.queue.every(song => song.id !== loser));
      assert.ok(reshuffle(room));
      assert.ok(room.queue.every(song => song.id !== loser));
      decide(room, () => 0);
    }
    assert.ok(!room.restsUntil.has(loser));
    assert.equal(room.shutouts.get(loser) || 0, name === 'shutout' ? 1 : 0);
    if (name === 'shutout') {
      const song = room.catalog.songs.find(s => s.id === loser);
      room.queue = [room.queue[0], song];
      room.phase = 'open';
      room.votes.set('guest', 0);
      decide(room);
      assert.equal(room.restsUntil.get(loser), Infinity);
      loadNext(room, 'ended');
      openRound(room);
      assert.ok(reshuffle(room));
      assert.ok(room.queue.every(s => s.id !== loser));
      assert.ok(!createRoom().shutouts.has(loser));
    }
  });
}

for (const votes of [[], [0, 1]]) {
  for (const pick of [0, 1]) {
    test('draw once for ' + votes.length + ' votes, selecting option ' + pick, () => {
      const room = createRoom();
      votes.forEach((choice, i) => room.votes.set(i, choice));
      const chosen = room.queue[pick];
      decide(room, limit => { assert.equal(limit, 2); return pick; });
      decide(room, () => assert.fail('duplicate draw'));
      assert.equal(room.result.clip, chosen);
      assert.equal(room.result.winner, pick);
      assert.equal(room.result.tied, true);
      loadNext(room, 'ended');
      assert.equal(room.now, chosen);
    });
  }
}

for (const shuffle of [false, true]) {
  test('no repeat on ballots through a full cycle' + (shuffle ? ' with shuffles' : ''), () => {
    const room = createRoom();
    const songs = Array.from({length: 84}, (_, i) => ({id: String(i), title: 'Song ' + i, source: 'rock', playlistIds: ['metal'], playlistId: 'metal'}));
    room.catalog.songs = songs.concat(songs.map(song => ({...song, source: '1990s'})));
    room.catalog.bumpers = [{id: 'break', bumper: true}];
    room.queue = songs.slice(1);
    const played = new Set();
    const check = () => {
      for (const song of room.queue.slice(0, 2)) assert.ok(!played.has(song.id), song.id);
    };
    while (played.size < songs.length) {
      assert.ok(!played.has(room.now.id));
      played.add(room.now.id);
      room.loserId = null;
      openRound(room);
      if (played.size === songs.length) break;
      check();
      if (shuffle && room.phase === 'open') {
        const pair = room.queue.slice(0, 2);
        const changed = reshuffle(room);
        if (!changed) assert.deepEqual(room.queue.slice(0, 2), pair);
        check();
      }
      // A tied vote gives the losing clip a temporary rest without eliminating it.
      room.votes.set('a', 0);
      room.votes.set('b', 1);
      loadNext(room, 'ended');
      if (room.now.bumper) loadNext(room, 'ended');
    }
    assert.equal(room.phase, 'open');
    assert.equal(room.queue.length >= 2, true);
    assert.ok(room.queue.every(song => song.id !== room.now.id));
  });
}

test('shuffle preserves the current ballot if the only alternatives already played', () => {
  const room = createRoom();
  room.played = new Set(room.catalog.songs.slice(0, 14).map(song => song.id));
  room.queue = room.catalog.songs.slice(14);
  room.votes.set('guest', 1);
  assert.equal(reshuffle(room), false);
  assert.equal(room.votes.get('guest'), 1);
  assert.deepEqual(room.queue.map(song => song.id), ['14', '15']);
});

test('a final resting song plays without a ballot before winners can return', () => {
  const room = createRoom();
  room.played = new Set(room.catalog.songs.slice(0, 14).map(song => song.id));
  room.queue = [];
  room.restsUntil.set('14', 6);
  room.restsUntil.set('15', Infinity);
  openRound(room);
  assert.equal(room.phase, 'linear');
  loadNext(room, 'ended');
  assert.equal(room.now.id, '14');
  openRound(room);
  assert.equal(room.phase, 'open');
  assert.ok(room.queue.every(song => song.id !== '14' && song.id !== '15'));
});

test('two failed starts use other clips and keep the loser off the ballot', () => {
  const room = createRoom();
  room.catalog.bumpers.push({id: 'ident', bumper: true});
  room.started = true;
  room.failures = 0;
  const [winner, loser, first, second] = room.queue;
  room.votes.set('host', 0);
  loadNext(room, 'ended');
  assert.equal(room.now, winner);
  loadNext(room, 'error');
  assert.equal(room.now, first);
  assert.equal(room.result, null);
  loadNext(room, 'error');
  assert.equal(room.now, second);
  assert.ok(room.restsUntil.has(loser.id));
  room.started = true;
  room.loserId = null;
  openRound(room);
  assert.ok(!room.queue.includes(loser));
});

test('a failed station break still leads to the winning clip', () => {
  const room = createRoom();
  room.catalog.bumpers.push({id: 'ident', bumper: true});
  room.position = 2;
  room.failures = 0;
  const winner = room.queue[1];
  room.votes.set('host', 1);
  loadNext(room, 'ended');
  assert.ok(room.now.bumper);
  loadNext(room, 'error');
  assert.equal(room.now, winner);
  assert.equal(room.result.clip, winner);
});

test('an empty queue never promotes the defeated clip, even in a three-song room', () => {
  const room = createRoom();
  room.catalog.songs = room.catalog.songs.slice(0, 3);
  room.queue = room.catalog.songs.slice(1);
  const opening = room.now;
  room.failures = 0;
  room.votes.set('host', 1);
  loadNext(room, 'ended');
  loadNext(room, 'error');
  assert.equal(room.now, opening);
});
