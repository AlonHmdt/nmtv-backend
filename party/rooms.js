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

function createPartyRouter(catalog, {publicOrigin, songInfo = require("./song-info").createSongInfo()} = {}) {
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
  const expired = (room) =>
    Date.now() - room.created >= ROOM_LIFE || Date.now() - room.hostSeen >= HOST_GRACE;
  const sweep = () => {
    for (const [code, room] of rooms) if (expired(room)) rooms.delete(code);
  };
  const cleaner = setInterval(sweep, 60000);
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

  function snapshot(room, token) {
    if (room.phase === 'open' && room.deadline && Date.now() >= room.deadline) {
      decide(room);
      room.version++;
    }
    const now = Date.now();
    return {
      code: room.code,
      version: room.version,
      songInfo: token !== room.host && room.phase !== "lobby" && !room.now.bumper ? songInfo(room.now) : undefined,
      play: room.play,
      round: room.round,
      phase: room.phase,
      now: room.phase === 'lobby' ? { title: '' } : room.now,
      options: ['open', 'paused'].includes(room.phase) ? room.queue.slice(0, 2).map((v) => v.title) : [],
      canVote: token !== room.host && token !== room.hostViewer,
      vote: room.votes.get(token) ?? null,
      voteVersion: room.members.get(token) ?? 0,
      deadline: room.phase === 'open' ? room.deadline : null,
      result: room.result,
      shaken: room.shaken,
      members: room.members.size,
      guests: [...room.guestSeen.values()].filter(views => [...views.values()].some(expiresAt => now < expiresAt)).length,
    };
  }
  router.post('/rooms', entryLimit, async (req, res) => {
    try {
      const source = await catalog();
      sweep();
      if (rooms.size >= 30) return res.status(429).json({ error: 'All rooms are in use' });
      let code = makeCode();
      while (rooms.has(code)) code = makeCode();
      const host = capability(),
        hostViewer = capability(),
        queue = mixSongs(source.songs, []);
      const now = queue.shift();
      const room = {
        code,
        host,
        hostViewer,
        catalog: source,
        created: Date.now(),
        hostSeen: Date.now(),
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
        reserve: null,
        history: [now.id],
        blocked: new Set(),
        failures: 0,
        members: new Map([[hostViewer, 0]]),
        guestSeen: new Map(),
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
  router.get('/:code/state', (req, res) => res.json(snapshot(res.locals.room, res.locals.token)));
  router.put('/:code/vote', (req, res) => {
    const { room, token } = res.locals;
    if (token === room.host || token === room.hostViewer)
      return res.status(403).json({error: 'Only guests can vote.'});
    const { round, choice, previous } = req.body;
    if (room.phase !== 'open' || round !== room.round || previous !== room.members.get(token))
      return res.status(409).json({ error: 'The ballot changed. Check your current choice.' });
    if (choice !== null && choice !== 0 && choice !== 1) return res.sendStatus(400);
    if(Date.now()-(room.lastVote.get(token)||0)<100) return res.status(429).json({error:'Please wait a moment before changing your vote.'});
    room.lastVote.set(token,Date.now());
    const previousChoice = room.votes.has(token);
    if (choice === null) room.votes.delete(token);
    else room.votes.set(token, choice);
    count(choice === null ? 'vote_removed' : previousChoice ? 'vote_changed' : 'vote_cast');
    room.members.set(token, previous + 1);
    room.version++;
    res.json(snapshot(room, token));
  });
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
        source = await catalog();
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
          room.reserve = null;
          room.result = null;
          openRound(room);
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
    count('room_closed'); rooms.delete(res.locals.room.code);
    res.json({ closed: true });
  });
  return router;
}
module.exports = { createPartyRouter };
