const { production, remoteEnabled } = require('./feature');
const { WebSocketServer, WebSocket } = require('ws');
const { createSessions } = require('./sessions');

function allowedOrigins(env, production) {
  const origins = new Set(['https://nmtv.online', 'https://nmtv.vercel.app']);
  if (!production) {
    for (const port of [4200, 4201, 4210, 4246, 61403]) {
      for (const host of ['localhost', '127.0.0.1']) origins.add(`http://${host}:${port}`);
    }
  }
  for (const origin of (env.REMOTE_ORIGINS || '').split(',').map(value => value.trim())) {
    if (!origin || origin.includes('*') || !URL.canParse(origin)) continue;
    const url = new URL(origin);
    if (url.origin === origin && (url.protocol === 'https:' || (!production && url.protocol === 'http:'))) {
      origins.add(origin);
    }
  }
  return origins;
}

function attachRemote(server, env = process.env, now = Date.now) {
  if (!remoteEnabled(env)) return;

  const origins = allowedOrigins(env, production(env));
  const sessions = createSessions(now);
  const attempts = new Map();
  const wss = new WebSocketServer({
    server,
    path: '/ws/remote',
    perMessageDeflate: false,
    maxPayload: 16 * 1024,
    maxFragments: 128,
    maxBufferedChunks: 256,
    closeTimeout: 3000,
    verifyClient({ req, origin }, accept) {
      // No credentials in the URL. HTTP CORS and Express middleware don't cover upgrades.
      if (req.url !== '/ws/remote' || !origins.has(origin)) return accept(false, 403);
      if (wss.clients.size >= 1024) return accept(false, 503);
      // Don't trust a client-supplied X-Forwarded-For.
      const address = req.socket.remoteAddress;
      let bucket = attempts.get(address);
      if (!bucket || now() >= bucket.until) {
        if (attempts.size >= 4096) return accept(false, 429);
        bucket = { count: 0, until: now() + 60_000 };
        attempts.set(address, bucket);
      }
      accept(++bucket.count <= 120, 429);
    },
  });

  wss.on('connection', socket => {
    socket.handshakeDeadline = now() + 10_000;
    socket.nextPing = now() + 20_000;
    socket.on('pong', () => { socket.waiting = false; });
    socket.on('error', () => socket.terminate());
    socket.on('close', () => sessions.drop(socket));

    let resetAt = now() + 1000;
    let count = 0;
    socket.on('message', (data, binary) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (now() >= resetAt) {
        count = 0;
        resetAt = now() + 1000;
      }
      if (++count > 40) return socket.close(1008);
      if (binary) return socket.close(1003);
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return socket.close(1007);
      }
      if (!message || typeof message.type !== 'string') return socket.close(1008);
      sessions.receive(socket, message);
    });
  });

  const maintenance = setInterval(() => {
    const time = now();
    sessions.sweep();
    for (const [key, bucket] of attempts) {
      if (time >= bucket.until) attempts.delete(key);
    }
    for (const socket of wss.clients) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (!socket.room && time >= socket.handshakeDeadline) {
        socket.terminate();
      } else if (time >= socket.nextPing) {
        if (socket.waiting) socket.terminate();
        else {
          socket.waiting = true;
          socket.nextPing = time + 20_000;
          socket.ping();
        }
      }
    }
  }, 1000).unref();

  wss.on('close', () => clearInterval(maintenance));
  server.on('close', () => wss.close());
  return wss;
}

module.exports = { attachRemote };
