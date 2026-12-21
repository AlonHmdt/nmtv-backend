const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createPartyRouter } = require('./rooms');

test('fresh ballot, concurrent votes, cooldown, bumper, fallback and room closure', async (t) => {
  const songs = Array.from({ length: 40 }, (_, i) => ({
    id: String(i).padStart(11, '0'),
    title: 'Song ' + i,
    source: ['rock', 'hiphop', '1980s', '1990s', '2000s'][i % 5],
  }));
  const bumper = { id: 'test-bumper', title: 'Ident', bumper: true };
  const app = express();
  app.use(
    '/party',
    createPartyRouter(async () => ({ songs, bumpers: [bumper] })),
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/party/';
  async function call(path, method = 'GET', body, token) {
    const res = await fetch(url + path, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (token || '') },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: res.status,
      data: await res.text().then((x) => {
        try {
          return JSON.parse(x);
        } catch {
          return x;
        }
      }),
    };
  }
  const created = (await call('rooms', 'POST', {})).data;
  const host = created.token,
    code = created.state.code;
  const alias = created.voterToken;
  assert.equal(created.state.participants, 0);
  const phoneState = (token, online) => fetch(url + code + '/state', {
    headers: {Authorization: 'Bearer ' + token, 'X-Party-Remote': online ? '1' : '0'},
  }).then(r => r.json());
  assert.equal((await phoneState(host, true)).participants, 1);
  assert.equal((await phoneState(host, true)).participants, 1);
  assert.equal((await phoneState(host, false)).participants, 0);
  assert.equal((await call(code + '/state', 'GET', undefined, alias)).data.members, 1);
  assert.equal((await call(code, 'DELETE', undefined, alias)).status, 403);
  const guest = (await call(code + '/join', 'POST', {})).data.token;
  assert.equal((await phoneState(guest, true)).participants, 1);
  assert.equal((await phoneState(host, true)).participants, 2);
  assert.equal((await phoneState(guest, false)).participants, 2);
  assert.equal((await phoneState(host, false)).participants, 1);
  const view = (id, method='GET', suffix='state', visibility='visible') => fetch(url+code+'/'+suffix, {
    method,
    headers: {Authorization:'Bearer '+guest, 'X-Party-View':id, 'X-Party-Visibility':visibility},
  }).then(r=>r.json());
  await view('other-tab');
  await view('default','POST','leave');
  assert.equal((await call(code+'/state','GET',undefined,host)).data.guests,1);
  await view('other-tab','POST','leave');
  assert.equal((await call(code+'/state','GET',undefined,host)).data.guests,0);
  let now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  await view('default', 'GET', 'state', 'hidden');
  now += 35000;
  assert.equal((await call(code+'/state','GET',undefined,host)).data.guests,1);
  await view('default','POST','leave');
  assert.equal((await call(code+'/state','GET',undefined,host)).data.guests,0);
  await view('default', 'GET', 'state', 'hidden');
  await view('default');
  now += 35000;
  assert.equal((await call(code+'/state','GET',undefined,host)).data.guests,0);
  // Restore time after moving the lease clock 70 seconds ahead. Refresh host state below.
  clock.mock.restore();
  await view('default');
  let state = created.state;
  const event = async (action, extra = {}) => {
    const reply = await call(
      code + '/event',
      'POST',
      { action, play: state.play, round: state.round, ...extra },
      host,
    );
    if (reply.status === 200) state = reply.data;
    return reply;
  };
  const vote = (choice, round, previous, token = guest) =>
    call(code + '/vote', 'PUT', { choice, round, previous }, token);
  assert.equal(state.phase, 'lobby');
  assert.equal((await event('playing')).status,409);
  assert.equal((await call(code+'/event','POST',{action:'begin',play:state.play},guest)).status,403);
  assert.equal((await call(code+'/invite','POST',{origin:'http://example.test'},guest)).status,200);
  await event('begin');
  assert.equal(state.guests,1);
  await event('playing', { remaining: 120 });
  assert.ok(Math.abs(state.deadline - Date.now() - 95500) < 500);
  assert.equal(state.canVote, false);
  assert.equal((await call(code + '/state', 'GET', undefined, alias)).data.canVote, false);
  assert.equal((await call(code + '/state', 'GET', undefined, guest)).data.canVote, true);
  for (const credential of [host, alias])
    assert.equal((await vote(0, state.round, 0, credential)).status, 403);
  const hostVote = (choice, previous, token = host) =>
    call(code + '/host-vote', 'PUT', {choice, previous, round: state.round}, token);
  for (const token of [guest, alias]) assert.equal((await hostVote(0, 0, token)).status, 403);
  const cast = (await hostVote(0, 0)).data;
  assert.equal(cast.vote, 0);
  assert.equal(cast.voteCount, 1);
  assert.equal((await call(code + '/state', 'GET', undefined, guest)).data.voteCount, 1);
  assert.equal(cast.guests, 1);
  assert.equal(cast.members, state.members);
  assert.equal((await hostVote(1, 0)).status, 409);
  await new Promise(resolve => setTimeout(resolve, 110));
  const changed = (await hostVote(1, 1)).data;
  assert.equal(changed.vote, 1);
  assert.equal(changed.voteCount, 1);
  await new Promise(resolve => setTimeout(resolve, 110));
  const undone = (await hostVote(null, 2)).data;
  assert.equal(undone.vote, null);
  assert.equal(undone.voteCount, 0);
  const oldPair = state.options,
    oldRound = state.round,
    first = state.now.id;
  assert.equal((await vote(1, oldRound, 0)).status, 200);
  assert.equal(
    (await call(code + '/event', 'POST', { action: 'shake', play: state.play, round: oldRound }, guest))
      .status,
    403,
  );
  await event('shake');
  assert.equal(state.voteCount, 0);
  assert.equal(state.now.id, first);
  assert.ok(state.options.every((title) => !oldPair.includes(title)));
  assert.equal((await event('shake')).status, 409);
  assert.equal((await vote(1, oldRound, 1)).status, 409);
  await new Promise(resolve=>setTimeout(resolve,110));
  const concurrent = await Promise.all([vote(0, state.round, 1), vote(1, state.round, 1)]);
  assert.deepEqual(concurrent.map((r) => r.status).sort(), [200, 409]);
  const pair = state.options;
  await new Promise(resolve=>setTimeout(resolve,110));
  await vote(1, state.round, 2);
  await event('pause');
  assert.equal((await vote(0, state.round, 3)).status, 409);
  await event('playing', { remaining: 60 });
  await event('playing', {remaining:24});
  assert.equal(state.phase, 'locked');
  assert.equal((await vote(0,state.round,3)).status,409);
  const previousPlay = state.play;
  await event('ended');
  assert.equal(state.now.title, pair[1]);
  assert.deepEqual(state.result.counts, [0, 1]);
  assert.deepEqual(state.result.titles, pair);
  assert.equal(state.result.winner, 1);
  await event('ended', { play: previousPlay });
  assert.equal(state.now.title, pair[1]);
  await event('playing', { remaining: 120 });
  assert.ok(!state.options.includes(pair[0]));
  const nextPair = state.options;
  await event('ended');
  assert.equal(state.now.id, bumper.id);
  assert.equal(state.options.length, 0);
  assert.equal(state.backupIds, undefined);
  await event('ended');
  assert.equal(state.backupIds.length, 2);
  assert.equal((await call(code + '/state', 'GET', undefined, guest)).data.backupIds, undefined);
  const [backupId, secondBackup] = state.backupIds;
  const draw = state.result;
  assert.equal(draw.tied, true);
  assert.deepEqual(draw.counts, [0, 0]);
  assert.equal(state.now.title, nextPair[draw.winner]);
  await event('error');
  assert.equal(state.now.id, backupId);
  assert.equal(state.result, null);
  assert.ok(!nextPair.includes(state.now.title));
  assert.deepEqual(state.backupIds, [secondBackup]);
  await event('error');
  assert.equal(state.now.id, secondBackup);
  assert.ok(!nextPair.includes(state.now.title));
  assert.deepEqual(state.backupIds, []);
  await event('error');
  assert.equal(state.phase, 'stalled');
  await event('retry');
  assert.equal(state.phase, 'loading');
  assert.equal((await call(code + '/state', 'GET', undefined, guest)).data.now.id, state.now.id);
  assert.equal((await call(code, 'DELETE', undefined, guest)).status, 403);
  await call(code, 'DELETE', undefined, host);
  assert.equal((await call(code + '/state', 'GET', undefined, guest)).status, 410);
});

test('handset lyrics only resolve catalogue IDs and exclude credits', async t => {
  const app = express();
  const findClip = id => id === 'IqYgNiZdfh4' ? {id, title:'The Drums - Money'} : null;
  app.use('/party', createPartyRouter(null, {findClip}));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/party/lyrics/';
  assert.equal((await fetch(url+'bad')).status, 400);
  assert.deepEqual(await (await fetch(url+'abcdefghijk')).json(), {genius:null});
  assert.deepEqual(await (await fetch(url+'IqYgNiZdfh4')).json(),
    {genius:{id:367547,url:'https://genius.com/The-drums-money-lyrics'}});
});

test('summarizes unique guests and peak presence once when a room closes or expires', async t => {
  const songs = Array.from({length: 8}, (_, i) => ({id: 'song' + i, title: 'Song ' + i, source: 'rock'}));
  const record = t.mock.fn();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const app = express();
  app.use(createPartyRouter(async () => ({songs, bumpers: []}), {summaryReporter: {record, flush() {}}}));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/';
  const call = (path, method, token, view = 'test') => fetch(base + path, {
    method, headers: {
      'Content-Type': 'application/json', Authorization: 'Bearer ' + (token || ''),
      'X-Party-View': view, 'X-Party-Remote': '1',
    },
  });
  const {token: host, voterToken, state: {code}} = await (await call('rooms', 'POST')).json();
  const {token: first} = await (await call(code + '/join', 'POST')).json();
  const {token: second} = await (await call(code + '/join', 'POST')).json();
  await call(code + '/state', 'GET', second, 'another-tab');
  await call(code + '/state', 'GET', voterToken);
  await call(code + '/leave', 'POST', first);
  await call(code + '/join', 'POST');
  assert.equal((await (await call(code + '/state', 'GET', host)).json()).participants, 3);
  assert.equal((await call(code, 'DELETE', second)).status, 403);
  const replies = await Promise.all([call(code, 'DELETE', host), call(code, 'DELETE', host)]);
  assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 410]);
  assert.deepEqual(record.mock.calls.map(call => call.arguments), [
    [{uniqueGuests: 3, peakGuests: 2, reason: 'closed'}, now],
  ]);

  await call('rooms', 'POST');
  now += 121_000;
  await call('rooms', 'POST');
  assert.deepEqual(record.mock.calls[1].arguments, [
    {uniqueGuests: 0, peakGuests: 0, reason: 'expired'}, now - 1_000,
  ]);
  assert.equal(record.mock.callCount(), 2);
});

test('channel selection isolates rooms and survives a fresh shuffle', async t => {
  const songs = ['rock', 'hiphop', '1980s'].flatMap(source =>
    Array.from({length:12}, (_, i) => ({source, title:source + i, id:(source + i).padEnd(11, '_')})));
  const app = express();
  app.use(createPartyRouter(async () => ({songs, bumpers:[]})));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const post = (path, body, token = '') => fetch('http://127.0.0.1:' + server.address().port + '/' + path, {
    method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer ' + token},
    body:JSON.stringify(body)
  });
  for (const channels of [[], ['live'], ['rock','rock'], null, 'rock']) {
    assert.equal((await post('rooms', {channels})).status, 400);
  }
  for (const channels of [['hiphop'], ['rock','1980s']]) {
    const room = await (await post('rooms', {channels})).json();
    let state = room.state;
    for (const action of ['begin','playing','shake']) {
      const res = await post(state.code + '/event', {action, play:state.play, round:state.round, remaining:120}, room.token);
      assert.equal(res.status, 200);
      state = await res.json();
      assert.ok(channels.includes(state.now.source));
      if (action !== 'begin') {
        assert.equal(state.options.length, 2);
        assert.ok(state.options.every(title => channels.some(id => title.startsWith(id))));
      }
    }
  }

  const previousVideoId = songs[0].id;
  const {state: lobby, token} = await (await post('rooms', {channels: ['rock'], previousVideoId})).json();
  const event = async (action, remaining) =>
    (await post(lobby.code + '/event', {action, play: 1, remaining}, token)).json();
  const loading = await event('begin');
  assert.notEqual(loading.now.id, previousVideoId);
  assert.equal(loading.now.source, 'rock');
  const open = await event('playing', 120);
  assert.equal(open.options.length, 2);
  assert.ok(open.options.every(title => title.startsWith('rock')));
});
