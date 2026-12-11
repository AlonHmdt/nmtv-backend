const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openRound, reshuffle, decide, loadNext } = require('./mix');

function createRoom() {
  const songs = Array.from({ length: 16 }, (_, i) => ({ id: String(i), title: 'Song ' + i, source: 'rock' }));
  return {
    catalog: { songs, bumpers: [] }, now: songs[0], queue: songs.slice(1),
    history: [], blocked: new Set(), restsUntil: new Map(), shutouts: new Map(),
    completedRounds: 0, votes: new Map(), round: 0, phase: 'open', position: 1, play: 1,
  };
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
      room.reserve = null;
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
