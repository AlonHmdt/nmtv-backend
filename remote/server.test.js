const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { on, once } = require('node:events');
const { WebSocket } = require('ws');
const { attachRemote } = require('./server');
const { validCommand, validPatch } = require('./protocol');

const origin = 'http://localhost:4210';

test('party captions use a toggle command and boolean state', () => {
  assert.ok(validCommand({action: 'partyCaptions'}));
  assert.ok(!validCommand({action: 'partyCaptions', value: 'true'}));
  assert.ok(validPatch({partyCaptions: true}));
  assert.ok(validPatch({partyCaptions: false}));
  assert.ok(!validPatch({partyCaptions: 'off'}));
});

async function fixture(t, env = {}) {
  let time = 0;
  const server = createServer();
  const wss = attachRemote(server, env, () => time);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const socket of wss.clients) socket.terminate();
    server.close();
  });
  const url = `ws://127.0.0.1:${server.address().port}/ws/remote`;

  async function connect(first, from = origin, autoPong = true) {
    const ws = new WebSocket(url, { origin: from, autoPong });
    const stream = on(ws, 'message', { close: ['close'] });
    await once(ws, 'open');
    const send = message => ws.send(JSON.stringify(message));
    if (first) send(first);
    return {
      ws, send, closed: once(ws, 'close').then(([code]) => code),
      async read(type) {
        const frame = await stream.next();
        assert.ok(!frame.done, 'Closed while waiting for ' + type);
        const message = JSON.parse(frame.value[0].toString());
        assert.equal(message.type, type);
        return message;
      },
    };
  }

  async function create() {
    const tv = await connect({ type: 'create' });
    const { token } = await tv.read('created');
    const { invite } = await tv.read('invite');
    assert.match(token, /^[\w-]{43}$/);
    assert.match(invite, /^[\w-]{43}$/);
    assert.notEqual(invite, token);
    return { tv, token, invite };
  }

  async function claim(tv, invite) {
    const phone = await connect({ type: 'claim', invite });
    const { code } = await tv.read('pending');
    assert.match(code, /^\d{4}$/);
    assert.deepEqual(await phone.read('pending'), { type: 'pending', code });
    return { phone, code };
  }

  async function pair(state = {}) {
    const { tv, invite, token } = await create();
    tv.send({ type: 'state', state });
    const { phone, code } = await claim(tv, invite);
    tv.send({ type: 'approve', code });
    assert.deepEqual(await tv.read('paired'), { type: 'paired', token, state });
    const result = await phone.read('paired');
    assert.deepEqual(result.state, state);
    assert.notEqual(result.token, token);
    return { tv, phone, tvToken: token, phoneToken: result.token };
  }

  return { url, connect, create, claim, pair, advance: ms => { time += ms; } };
}

async function ended(client, reason) {
  assert.deepEqual(await client.read('ended'), { type: 'ended', reason });
  assert.equal(await client.closed, 1000);
}

test('Render default and exact browser origins, no query secrets', async t => {
  for (const env of [{ NODE_ENV: 'production' }, { RENDER: 'true', REMOTE_ENABLED: 'false' }, { REMOTE_ENABLED: 'false' }]) {
    const server = createServer();
    assert.equal(attachRemote(server, env), undefined);
    assert.equal(server.listenerCount('upgrade'), 0);
  }
  const { url, connect } = await fixture(t, {
    NODE_ENV: 'production', RENDER: 'true', REMOTE_ORIGINS: '*,https://test.example',
  });
  for (const from of [origin, undefined, 'null', 'https://other.vercel.app', 'https://nmtv.online.fake']) {
    await assert.rejects(once(new WebSocket(url, { origin: from }), 'open'), /403/);
  }
  const trusted = 'https://nmtv.online';
  await assert.rejects(once(new WebSocket(url + '?token=test', { origin: trusted }), 'open'), /403/);
  for (const from of [trusted, 'https://nmtv.vercel.app', 'https://test.example']) {
    const client = await connect({ type: 'create' }, from);
    await client.read('created');
  }
  const lan = 'http://192.168.1.10:4210';
  const dev = await fixture(t, { REMOTE_ORIGINS: lan });
  await dev.connect(null, lan);
  await assert.rejects(once(new WebSocket(dev.url, { origin: lan + '0' }), 'open'), /403/);
});

test('QR is consumed at claim and pending phones have no privileges', async t => {
  const { create, claim, connect } = await fixture(t);
  const { tv, invite } = await create();
  const { phone, code } = await claim(tv, invite);
  await ended(await connect({ type: 'claim', invite }), 'expired');
  await ended(await connect({ type: 'resume', token: code }), 'expired');
  tv.send({ type: 'approve', code: 'wrong' });
  phone.send({ type: 'command', action: 'watch' });
  assert.equal(await phone.closed, 1008);
  await tv.read('expired');
  tv.send({ type: 'invite' });
  const next = await claim(tv, (await tv.read('invite')).invite);
  next.phone.send({ type: 'approve', code: next.code });
  assert.equal(await next.phone.closed, 1008);
  await tv.read('expired');
});

test('cancel and decline preserve existing phone, approval revokes its token', async t => {
  const { pair, claim, connect } = await fixture(t);
  const { tv, phone, phoneToken } = await pair();
  for (const type of ['cancel', 'decline', 'approve']) {
    tv.send({ type: 'invite' });
    const next = await claim(tv, (await tv.read('invite')).invite);
    phone.send({ type: 'command', action: 'mute', extra: 'excluded' });
    assert.deepEqual(await tv.read('command'), { type: 'command', action: 'mute' });
    tv.send({ type, code: next.code });
    if (type === 'approve') {
      await ended(phone, 'replaced');
      assert.notEqual((await next.phone.read('paired')).token, phoneToken);
      await ended(await connect({ type: 'resume', token: phoneToken }), 'expired');
    } else {
      await ended(next.phone, type === 'cancel' ? 'expired' : 'declined');
    }
  }
});

test('state merges across reconnects, offline commands are discarded, disconnect revokes both roles', async t => {
  const { pair, connect } = await fixture(t);
  const { tv, phone, tvToken, phoneToken } = await pair({ channel: 'rock', muted: false });
  tv.send({ type: 'state', state: { muted: true } });
  assert.deepEqual(await phone.read('state'), { type: 'state', state: { muted: true } });
  tv.ws.terminate();
  await phone.read('offline');
  phone.send({ type: 'command', action: 'volumeDown' });
  const replacement = await connect({ type: 'resume', token: phoneToken });
  await ended(phone, 'superseded');
  await replacement.read('paired');
  await replacement.read('offline');
  const resumed = await connect({ type: 'resume', token: tvToken });
  assert.deepEqual((await resumed.read('paired')).state, { channel: 'rock', muted: true });
  await replacement.read('online');
  const tune = { type: 'command', action: 'tune', value: 'live' };
  replacement.send(tune);
  assert.deepEqual(await resumed.read('command'), tune);
  replacement.send({ type: 'disconnect' });
  await ended(replacement, 'disconnected');
  await ended(resumed, 'disconnected');
  for (const token of [tvToken, phoneToken]) await ended(await connect({ type: 'resume', token }), 'expired');
});

test('invitation and pending approval expire at two minutes, even before cleanup tick', async t => {
  const { create, claim, connect, advance } = await fixture(t);
  const { tv, invite, token } = await create();
  advance(120_000);
  await ended(await connect({ type: 'claim', invite }), 'expired');
  await tv.read('expired');
  const refreshed = await connect({ type: 'resume', token });
  await ended(tv, 'superseded');
  await refreshed.read('created');
  const next = await claim(refreshed, (await refreshed.read('invite')).invite);
  advance(120_000);
  refreshed.send({ type: 'approve', code: next.code });
  await refreshed.read('expired');
  await ended(next.phone, 'expired');
});

test('TV loss has two minutes of grace, phone loss does not expire an active TV', async t => {
  const { pair, connect, advance } = await fixture(t);
  const { tv, phone, tvToken, phoneToken } = await pair();
  phone.ws.terminate();
  await tv.read('offline');
  advance(24 * 3600_000);
  const resumed = await connect({ type: 'resume', token: phoneToken });
  await resumed.read('paired');
  await tv.read('online');
  tv.ws.terminate();
  await resumed.read('offline');
  advance(120_000);
  await ended(await connect({ type: 'resume', token: tvToken }), 'expired');
  await ended(resumed, 'expired');
});

test('standby starts at pairing, repeated off and phone traffic cannot extend it', async t => {
  const { pair, advance } = await fixture(t);
  const { tv, phone } = await pair({ off: true });
  advance(599_999);
  tv.send({ type: 'state', state: { off: true } });
  await phone.read('state');
  advance(1);
  phone.send({ type: 'command', action: 'powerOn' });
  await ended(phone, 'expired');
  await ended(tv, 'expired');
});

test('timer drops idle and unresponsive sockets, and expires silent invitations', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { connect, advance } = await fixture(t);
  const idle = await connect();
  const silent = await connect({ type: 'create' }, origin, false);
  await silent.read('created');
  const tick = ms => {
    advance(ms);
    t.mock.timers.tick(1000);
  };
  tick(10_000);
  assert.equal(await idle.closed, 1006);
  const ping = once(silent.ws, 'ping');
  tick(10_000);
  await ping;
  tick(20_000);
  assert.equal(await silent.closed, 1006);

  const tv = await connect({ type: 'create' });
  await tv.read('created');
  await tv.read('invite');
  tick(120_000);
  await tv.read('expired');
});

test('returning to playback cancels standby until the next power-off', async t => {
  const { pair, advance } = await fixture(t);
  const { tv, phone } = await pair({ off: true });
  tv.send({ type: 'state', state: { off: false } });
  await phone.read('state');
  advance(600_000);
  tv.send({ type: 'state', state: { off: true } });
  await phone.read('state');
  advance(600_000);
  tv.send({ type: 'state', state: { off: false } });
  await ended(phone, 'expired');
});

test('invalid role, malformed frames, rate and size limits', async t => {
  const { connect, pair } = await fixture(t);
  const { tv, phone } = await pair();
  phone.send({ type: 'state', state: { off: true } });
  assert.equal(await phone.closed, 1008);
  tv.send({ type: 'command', action: 'watch' });
  assert.equal(await tv.closed, 1008);
  for (const [data, code] of [['{', 1007], [Buffer.from('x'), 1003], ['x'.repeat(16 * 1024 + 1), 1009]]) {
    const client = await connect();
    client.ws.send(data);
    assert.equal(await client.closed, code);
  }
  const flood = await connect({ type: 'create' });
  for (let i = 0; i < 40; i++) flood.send({ type: 'state', state: {} });
  assert.equal(await flood.closed, 1008);
});

test('bounded state and action allowlists', () => {
  for (const state of [null, [], { off: 1 }, { volume: 101 }, { invite: 'data:text/html,x' },
    { options: ['a', 'b', 'c'] }, { title: 'x'.repeat(1025) }, JSON.parse('{"__proto__":{}}')]) {
    assert.ok(!validPatch(state));
  }
  assert.ok(validPatch({ options: ['X', 'Y'], volume: 80, invite: 'http://localhost:4210/party#1234' }));
  for (const command of [{ action: 'unknown' }, { action: 'tune', value: '../admin' },
    { action: 'watch', value: 'x' }, { action: 'mixSave', value: '[]' },
    { action: 'mixSave', value: '{"channel":"rock","playlists":["/"]}' }]) {
    assert.ok(!validCommand(command));
  }
  assert.ok(validCommand({ action: 'mixSave', value: '{"channel":"rock","playlists":["PL123"]}' }));
});

test('party selection accepts only music sources and a non-empty distinct state', () => {
  assert.ok(validCommand({action:'partyToggle', value:'hiphop'}));
  assert.ok(!validCommand({action:'partyToggle', value:'live'}));
  assert.ok(validPatch({mode:'intro', partyChannels:['rock','1990s']}));
  for (const partyChannels of [[], ['rock','rock'], ['random'], 'rock']) {
    assert.ok(!validPatch({partyChannels}));
  }
});

test('party display accepts bounded ballot and outcome data, never thumbnail URLs', () => {
  assert.ok(validPatch({partyYear:1999, partyPhase:'open', partyStatus:'', deadline:Date.now(),
    optionIds:['abcdefghijk','abc-efg_ijk']}));
  assert.ok(validPatch({partyPhase:'locked', resultTitles:['Song A','Song B'], resultCounts:[2,3],
    winner:1, winnerId:'abc-efg_ijk', deadline:null, optionIds:[]}));
  for (const patch of [{partyYear:0},{partyStatus:'other'},{partyPhase:'unknown'},{deadline:-1},
    {optionIds:['https://example.com','abcdefghijk']},{winner:2},{resultTitles:['one']},{resultCounts:[-1,3]}]) {
    assert.equal(validPatch(patch), false);
  }
});
