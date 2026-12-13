// Run with node remote/smoke.js. All clients and the relay live in this process.
const assert = require('node:assert/strict');
const { on, once } = require('node:events');
const { createServer } = require('node:http');
const { WebSocket } = require('ws');
const { attachRemote } = require('./server');

const channels = ['rock', 'hiphop', '2000s', '1990s', '1980s', 'live', 'shows', 'random', 'noa', 'special'];
const commandMs = [];
const roundTripMs = [];
const traffic = {};
let phase;

function begin(name) {
  phase = traffic[name] = { toRelay: 0, toRelayBytes: 0, fromRelay: 0, fromRelayBytes: 0 };
}

async function connect(url, first) {
  const socket = new WebSocket(url, { origin: 'http://localhost:4210', handshakeTimeout: 5000 });
  let closeCode;
  socket.once('close', code => { closeCode = code; });
  socket.on('message', data => {
    phase.fromRelay++;
    phase.fromRelayBytes += data.length;
  });
  const messages = on(socket, 'message', { close: ['close'], signal: AbortSignal.timeout(10000) });
  await once(socket, 'open');
  function send(message) {
    const payload = JSON.stringify(message);
    phase.toRelay++;
    phase.toRelayBytes += Buffer.byteLength(payload);
    socket.send(payload);
  }
  async function read(type) {
    const frame = await messages.next();
    assert.ok(!frame.done, 'Closed while waiting for ' + type);
    const message = JSON.parse(frame.value[0]);
    assert.equal(message.type, type);
    return message;
  }
  async function ended(reason) {
    assert.equal((await read('ended')).reason, reason);
    assert.ok((await messages.next()).done, 'Unexpected message after revocation');
    assert.equal(closeCode, 1000);
  }
  send(first);
  return { send, read, ended };
}

async function pair(url, id) {
  const tv = await connect(url, { type: 'create' });
  const { token: tvToken } = await tv.read('created');
  const { invite } = await tv.read('invite');
  const state = { off: false, mode: 'remote', device: 'apk', title: 'Screen ' + id, volume: 50 };
  tv.send({ type: 'state', state });
  const phone = await connect(url, { type: 'claim', invite });
  const { code } = await tv.read('pending');
  assert.equal((await phone.read('pending')).code, code);
  tv.send({ type: 'approve', code });
  assert.equal((await tv.read('paired')).token, tvToken);
  const paired = await phone.read('paired');
  assert.deepEqual(paired.state, state);
  // RemoteService publishes the TV snapshot again after approval.
  tv.send({ type: 'state', state });
  assert.deepEqual((await phone.read('state')).state, state);
  return { tv, phone, tvToken, phoneToken: paired.token };
}

async function tune({ tv, phone }, channel) {
  const command = { type: 'command', action: 'tune', value: channel };
  const start = performance.now();
  phone.send(command);
  const received = await tv.read('command');
  commandMs.push(performance.now() - start);
  assert.deepEqual(received, command);
  tv.send({ type: 'state', state: { channel } });
  const patch = await phone.read('state');
  roundTripMs.push(performance.now() - start);
  assert.deepEqual(patch.state, { channel });
}

async function revoke(url, { tv, phone, tvToken, phoneToken }) {
  tv.send({ type: 'disconnect' });
  await Promise.all([tv.ended('disconnected'), phone.ended('disconnected')]);
  await Promise.all([tvToken, phoneToken].map(async token => {
    const stale = await connect(url, { type: 'resume', token });
    await stale.ended('expired');
  }));
}

function latency(values) {
  values.sort((a, b) => a - b);
  const percentile = p => Number(values[Math.ceil(values.length * p) - 1].toFixed(3));
  return { p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
}

async function main() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const relay = attachRemote(server, {});
  try {
    const url = 'ws://127.0.0.1:' + server.address().port + '/ws/remote';
    begin('pairing');
    const pairs = await Promise.all(channels.map((_, id) => pair(url, id)));
    assert.equal(relay.clients.size, pairs.length * 2);
    begin('commandsAndPatches');
    // Each TV expects a distinct channel in each synchronized round.
    for (let i = 0; i < channels.length; i++) {
      await Promise.all(pairs.map((pair, id) => tune(pair, channels[(i + id) % channels.length])));
    }
    begin('disconnectAndResumeAttempts');
    await Promise.all(pairs.map(pair => revoke(url, pair)));
    console.log(JSON.stringify({
      pairs: pairs.length, commands: commandMs.length, revokedTokens: pairs.length * 2,
      traffic, commandMs: latency(commandMs), roundTripMs: latency(roundTripMs),
    }, null, 2));
  } finally {
    for (const socket of relay.clients) socket.terminate();
    server.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
