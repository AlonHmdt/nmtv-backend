const { SOURCE_CHANNELS, validChannels, forChannels } = require('./channels');
const { remoteEnabled } = require('../remote/feature');
const express = require('express');
const { randomBytes, randomInt } = require('node:crypto');
const rateLimit = require('express-rate-limit');
const QRCode = require('qrcode');
const { networkInterfaces } = require('node:os');
const { mixSongs, openRound, reshuffle, decide, loadNext } = require('./mix');

const ROOM_LIFE = 8 * 3600000;
const HOST_GRACE = 120000;
const GUEST_GRACE = 30000;
// Phones can freeze a hidden tab, so retain it longer if it sent a hidden heartbeat.
const HIDDEN_GUEST_GRACE = 5 * 60000;
const capability = () => randomBytes(24).toString('hex');
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const makeCode = () => Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('');

function createPartyRouter(catalog, {publicOrigin, findClip, songInfo = require("./song-info").createSongInfo(), summaryReporter} = {}) {
  const allowRemote = remoteEnabled();
  const totals = Object.create(null);
  function count(event) { totals[event] = (totals[event] || 0) + 1; }
  // Fixed event names only. No room codes, songs, addresses or member identifiers.
  setInterval(() => {
    if (Object.keys(totals).length) {
      console.info(JSON.stringify({event:'party_metrics', periodSeconds:60, counts:{...totals}}));
      for (const key of Object.keys(totals)) delete totals[key];
    }
  }, 60000).unref();
  const viewId = req => String(req.get('X-Party-View') || 'default').slice(0,64);
  function touch(room, token, req) {
    const views = room.guestSeen.get(token) || new Map();
    const id = viewId(req);
    if (!views.has(id) && views.size >= 8) views.delete(views.keys().next().value);
    const grace = req.get('X-Party-Visibility') === 'hidden' ? HIDDEN_GUEST_GRACE : GUEST_GRACE;
    views.set(id, Date.now() + grace);
    room.guestSeen.set(token,views);
  }
  const router = express.Router();
  const rooms = new Map();
  const expiresAt = room => Math.min(room.created + ROOM_LIFE, room.hostSeen + HOST_GRACE);
  const expired = room => Date.now() >= expiresAt(room);
  function closeRoom(room, endedAt, reason) {
    if (!rooms.delete(room.code)) return;
    summaryReporter?.record({
      uniqueGuests: room.members.size - 1,
      peakGuests: room.peakGuests,
      reason,
    }, endedAt);
  }
  const sweep = () => {
    for (const room of rooms.values()) {
      if (expired(room)) closeRoom(room, expiresAt(room), 'expired');
    }
  };
  const cleaner = setInterval(() => {
    sweep();
    void summaryReporter?.flush();
  }, 60000);
  cleaner.unref();
  const entryLimit = rateLimit({
    windowMs: 60000,
    max: 90,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
  });
  router.use(express.json({ limit: '4kb' }));
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  if (allowRemote && findClip) {
    router.get('/lyrics/:id', rateLimit({windowMs:60000,max:30}), async (req,res) => {
      const {id}=req.params;
      if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return res.sendStatus(400);
      try {
        // Only use catalogue metadata, never client-supplied titles for the shared cache.
        const clip=await findClip(id);
        const genius=clip && !clip.isBumper ? await songInfo.genius({...clip,id}) : null;
        res.json({genius});
      } catch {
        res.status(503).json({genius:null});
      }
    });
  }

  function snapshot(room, token) {
    if (room.phase === 'open' && room.deadline && Date.now() >= room.deadline) {
      decide(room);
      room.version++;
    }
    const now = Date.now();
    const guests = [...room.guestSeen.values()].filter(views => [...views.values()].some(expiresAt => now < expiresAt)).length;
    room.peakGuests = Math.max(room.peakGuests, guests);
    return {
      code: room.code,
      version: room.version,
      songInfo: token !== room.host && room.phase !== "lobby" && !room.now.bumper ? songInfo(room.now) : undefined,
      play: room.play,
      round: room.round,
      phase: room.phase,
      now: room.phase === 'lobby' ? { title: '' } : room.now,
      options: ['open', 'paused'].includes(room.phase) ? room.queue.slice(0, 2).map((v) => v.title) : [],
      // Only public IDs for this ballot. Artwork is fetched directly by each phone.
      ...(['open', 'paused'].includes(room.phase) ? {optionIds: room.queue.slice(0, 2).map(v => v.id)} : {}),
      ...(room.phase === 'loading' && room.failures > 0 ? {retrying: true} : {}),
      ...(token !== room.host && now - room.hostSeen > 30_000 ? {hostDelayed: true} : {}),
      // Only the host needs the next IDs while a song starts. Keep the three-failure limit.
      ...(token === room.host && room.phase === 'loading'
        ? { backupIds: room.queue.slice(0, Math.max(0, 2 - room.failures)).map(clip => clip.id) }
        : {}),
      canVote: token !== room.host && token !== room.hostViewer,
      ...(['open', 'paused'].includes(room.phase)
        ? { voteCount: room.votes.size }
        : {}),
      vote: room.votes.get(token) ?? null,
      voteVersion: token === room.host ? room.hostVoteVersion : room.members.get(token) ?? 0,
      ...(allowRemote && token === room.host ? {hostVoting: true} : {}),
      deadline: room.phase === 'open' ? room.deadline : null,
      result: room.result,
      shaken: room.shaken,
      members: room.members.size,
      guests,
      participants: guests + Number(now < room.hostRemoteUntil),
    };
  }
  router.post('/rooms', entryLimit, async (req, res) => {
    try {
      const { channels = SOURCE_CHANNELS } = req.body || {};
      if (!validChannels(channels)) return res.status(400).json({ error: 'Invalid party channels' });
      const source = forChannels(await catalog(), channels);
      sweep();
      if (rooms.size >= 30) return res.status(429).json({ error: 'All rooms are in use' });
      let code = makeCode();
      while (rooms.has(code)) code = makeCode();
      const host = capability(),
        hostViewer = capability(),
        queue = mixSongs(source.songs, []);
      if (queue.length < 3) return res.status(503).json({ error: 'Too few songs in selected channels' });
      const now = queue.shift();
      const room = {
        code,
        host,
        hostViewer,
        channels,
        catalog: source,
        created: Date.now(),
        hostSeen: Date.now(),
        hostRemoteUntil: allowRemote && req.body?.hostRemote === true ? Date.now() + GUEST_GRACE : 0,
        queue,
        now,
        play: 1,
        position: 1,
        round: 0,
        phase: 'lobby',
        started: false,
        version: 1,
        deadline: null,
        result: null,
        shaken: false,
        completedRounds: 0,
        restsUntil: new Map(),
        shutouts: new Map(),
        loserId: null,
        played: new Set([now.id]),
        blocked: new Set(),
        failures: 0,
        members: new Map([[hostViewer, 0]]),
        guestSeen: new Map(),
        peakGuests: 0,
        hostVoteVersion: 0,
        votes: new Map(),
        lastVote:new Map(),
      };
      rooms.set(code, room); count('room_created');
      // Existing clients store this companion credential under the original response key.
      res.status(201).json({ token: host, voterToken: hostViewer, state: snapshot(room, host) });
    } catch {
      res.status(503).json({ error: 'The music catalogue is unavailable. Try again.' });
    }
  });
  router.post('/:code/join', entryLimit, (req, res) => {
    const room = rooms.get(req.params.code);
    if (!room || expired(room)) return res.status(404).json({ error: 'Room closed or code incorrect' });
    if (room.members.size >= 50) return res.status(409).json({ error: 'Room is full' });
    const token = capability();
    room.members.set(token, 0);
    touch(room, token, req); count('guest_join');
    room.version++;
    res.json({ token, state: snapshot(room, token) });
  });
  router.use('/:code', (req, res, next) => {
    const room = rooms.get(req.params.code);
    if (!room || expired(room)) return res.status(410).json({ error: 'This party has ended' });
    const token = req.get('Authorization')?.replace(/^Bearer /, '');
    if (token !== room.host && !room.members.has(token))
      return res.status(403).json({ error: 'Please join again' });
    if (token === room.host) room.hostSeen = Date.now();
    else if (token !== room.hostViewer && req.method === 'GET') touch(room, token, req);
    res.locals.room = room;
    res.locals.token = token;
    snapshot(room, token);
    next();
  });
  router.post('/:code/leave', (req,res) => {
    const {room,token} = res.locals;
    if(room.guestSeen.get(token)?.delete(viewId(req))) room.version++;
    res.json({left:true});
  });
  router.get('/:code/state', (req, res) => {
    const {room, token} = res.locals;
    // Only the authenticated display can report a paired phone. Refresh one seat
    // on existing polls, even after reconnects or controller replacement.
    if (allowRemote && token === room.host) {
      const connected = req.get('X-Party-Remote') === '1';
      const now = Date.now();
      if (connected !== (now < room.hostRemoteUntil)) room.version++;
      room.hostRemoteUntil = connected ? now + GUEST_GRACE : 0;
    }
    res.json(snapshot(room, token));
  });
  router.put('/:code/vote', (req, res) => castVote(req, res, false));
  if (allowRemote) router.put('/:code/host-vote', (req, res) => castVote(req, res, true));

  function castVote(req, res, hostVote) {
    const { room, token } = res.locals;
    if (token === room.hostViewer || hostVote !== (token === room.host))
      return res.status(403).json({error: 'This voter is not authorized.'});
    const { round, choice, previous } = req.body ?? {};
    const version = hostVote ? room.hostVoteVersion : room.members.get(token);
    if (room.phase !== 'open' || round !== room.round || previous !== version)
      return res.status(409).json({ error: 'The ballot changed. Check your current choice.' });
    if (choice !== null && choice !== 0 && choice !== 1) return res.sendStatus(400);
    if(Date.now()-(room.lastVote.get(token)||0)<100) return res.status(429).json({error:'Please wait a moment before changing your vote.'});
    room.lastVote.set(token,Date.now());
    const previousChoice = room.votes.has(token);
    if (choice === null) room.votes.delete(token);
    else room.votes.set(token, choice);
    count(choice === null ? 'vote_removed' : previousChoice ? 'vote_changed' : 'vote_cast');
    if (hostVote) room.hostVoteVersion++;
    else room.members.set(token, previous + 1);
    room.version++;
    res.json(snapshot(room, token));
  }
  router.post('/:code/invite', async (req, res) => {
    try {
      const origin = new URL(publicOrigin || req.body.origin);
      if (!['http:', 'https:'].includes(origin.protocol)) return res.sendStatus(400);
      if (['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)) {
        const interfaces = networkInterfaces();
        const addresses = [...(interfaces.en0 || []), ...Object.values(interfaces).flat()].filter(Boolean);
        const lan = addresses.find((ip) => ip.family === 'IPv4' && !ip.internal);
        if (lan) origin.hostname = lan.address;
      }
      const url = new URL('/party#' + res.locals.room.code, origin.origin).href;
      res.json({ url, qr: await QRCode.toDataURL(url, { width: 240, margin: 3 }) });
    } catch {
      res.sendStatus(400);
    }
  });
  router.use('/:code', (req, res, next) =>
    res.locals.token === res.locals.room.host ? next() : res.sendStatus(403),
  );
  router.post('/:code/event', async (req, res) => {
    const { room, token } = res.locals;
    const { action, play, round, remaining } = req.body;
    if (play !== room.play) return res.json(snapshot(room, token));
    if (action === 'begin') {
      if (room.phase === 'lobby') { count('party_begun'); room.phase = 'loading'; room.version++; }
      return res.json(snapshot(room, token));
    }
    if (room.phase === 'lobby') return res.status(409).json({error:'Waiting for the host to begin'});
    if (action === 'shake') {
      if (round !== room.round || room.phase !== 'open' || room.shaken)
        return res.status(409).json({ error: 'This pair can no longer be changed' });
      let source;
      try {
        source = forChannels(await catalog(), room.channels);
      } catch {
        source = room.catalog;
      }
      snapshot(room, token);
      if (room.play !== play || room.round !== round || room.phase !== 'open' || room.shaken)
        return res.status(409).json({ error: 'The ballot has changed' });
      room.catalog = source;
      if (!reshuffle(room)) return res.status(409).json({ error: 'No fresh pair available' });
      count('options_shuffled');
    } else if (action === 'playing') {
      if (!room.started) {
        if (!room.now.bumper) count('song_started');
        room.started = true;
        // In regular TV the second caption starts at -50s, runs for 20s,
        // fades for 0.5s, then the next title follows after another 5s.
        room.revealBeforeEnd = remaining > 60 ? 24.5 : 5;
        room.failures = 0;
        if (!room.now.bumper) {
          room.loserId = null;
          openRound(room);
          room.result = null;
        }
      } else if (room.phase === 'paused') room.phase = 'open';
      if (room.phase === 'open') {
        if (!room.deadline && remaining > 60) room.revealBeforeEnd = 24.5;
        room.deadline =
          Number.isFinite(remaining) && remaining > 0 ? Date.now() + Math.max(0, remaining - (room.revealBeforeEnd || 5)) * 1000 : null;
      }
    } else if (action === 'pause') {
      if (room.phase === 'open') {
        room.phase = 'paused';
        room.deadline = null;
      }
    } else if (['ended', 'skip', 'error', 'retry'].includes(action)) {
      if(action==='error') count('playback_error');
      loadNext(room, action);
      room.deadline = null;
    } else return res.sendStatus(400);
    room.version++;
    res.json(snapshot(room, token));
  });
  router.delete('/:code', (req, res) => {
    count('room_closed');
    closeRoom(res.locals.room, Date.now(), 'closed');
    res.json({ closed: true });
  });
  return router;
}
module.exports = { createPartyRouter };
