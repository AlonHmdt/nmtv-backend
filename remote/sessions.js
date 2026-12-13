const { randomBytes, randomInt } = require('node:crypto');
const { WebSocket } = require('ws');
const { validPatch, validCommand } = require('./protocol');

const secret = () => randomBytes(32).toString('base64url');
const online = socket => socket?.readyState === WebSocket.OPEN;

function send(socket, message) {
  if (!online(socket)) return;
  if (socket.bufferedAmount > 64 * 1024) return socket.terminate();
  socket.send(JSON.stringify(message));
}

function end(socket, reason) {
  if (!socket) return;
  // Detach before the close handshake so stale events cannot affect a successor.
  socket.room = null;
  if (!online(socket)) return;
  send(socket, { type: 'ended', reason });
  socket.close(1000);
}

function createSessions(now) {
  const rooms = new Set();
  const tokens = new Map();
  const invites = new Map();

  function cancel(room, reason = 'expired') {
    invites.delete(room.invite);
    room.invite = room.code = null;
    room.inviteUntil = null;
    end(room.pending, reason);
    room.pending = null;
  }

  function invite(room) {
    cancel(room);
    room.invite = secret();
    room.inviteUntil = now() + 120_000;
    invites.set(room.invite, room);
    send(room.tv, { type: 'invite', invite: room.invite });
  }

  function revoke(room, reason) {
    rooms.delete(room);
    tokens.delete(room.tvToken);
    tokens.delete(room.phoneToken);
    cancel(room, reason);
    end(room.tv, reason);
    end(room.phone, reason);
  }

  // Check deadlines on every operation as well as the timer. Messages arriving
  // between cleanup ticks cannot redeem an expired invitation or revive standby.
  function expired(room) {
    if (!room) return true;
    const time = now();
    if (time >= room.offUntil || time >= room.lostUntil) {
      revoke(room, 'expired');
      return true;
    }
    if (room.inviteUntil !== null && time >= room.inviteUntil) {
      cancel(room);
      send(room.tv, { type: 'expired' });
    }
    return false;
  }

  function standby(room) {
    if (!room.state.off || !room.phoneToken) room.offUntil = Infinity;
    else if (room.offUntil === Infinity) room.offUntil = now() + 600_000;
  }

  function paired(room, socket) {
    const token = socket === room.tv ? room.tvToken : room.phoneToken;
    send(socket, { type: 'paired', token, state: room.state });
  }

  function start(socket, message) {
    if (message.type === 'create') {
      if (rooms.size >= 512) return end(socket, 'busy');
      const room = {
        tv: socket, tvToken: secret(), phone: null, phoneToken: null, state: {},
        offUntil: Infinity, lostUntil: Infinity,
      };
      rooms.add(room);
      tokens.set(room.tvToken, room);
      socket.room = room;
      send(socket, { type: 'created', token: room.tvToken });
      invite(room);
      return;
    }

    if (message.type === 'claim') {
      const room = invites.get(message.invite);
      if (expired(room) || !room.invite || !online(room.tv)) return end(socket, 'expired');
      // Atomically consume the QR secret. The displayed digits alone grant nothing.
      invites.delete(room.invite);
      room.invite = null;
      room.code = String(randomInt(10_000)).padStart(4, '0');
      socket.room = room;
      room.pending = socket;
      const pending = { type: 'pending', code: room.code };
      send(room.tv, pending);
      send(socket, pending);
      return;
    }

    if (message.type !== 'resume') return socket.close(1008);
    const room = tokens.get(message.token);
    if (expired(room)) return end(socket, 'expired');
    const tv = message.token === room.tvToken;
    socket.room = room;
    if (tv) {
      end(room.tv, 'superseded');
      room.tv = socket;
      room.lostUntil = Infinity;
      cancel(room);
      if (!room.phoneToken) {
        send(socket, { type: 'created', token: room.tvToken });
        return invite(room);
      }
    } else {
      end(room.phone, 'superseded');
      room.phone = socket;
    }
    paired(room, socket);
    const peer = tv ? room.phone : room.tv;
    if (online(peer)) send(peer, { type: 'online' });
    else send(socket, { type: 'offline' });
  }

  function receive(socket, message) {
    const room = socket.room;
    if (!room) return start(socket, message);
    if (expired(room)) return;
    if (socket !== room.tv && socket !== room.phone) return socket.close(1008);
    if (message.type === 'disconnect') return revoke(room, 'disconnected');

    if (socket === room.phone) {
      if (message.type !== 'command' || !validCommand(message)) return socket.close(1008);
      // Never queue commands while a TV is offline.
      send(room.tv, { type: 'command', action: message.action, value: message.value });
      return;
    }

    switch (message.type) {
      case 'invite':
        return invite(room);
      case 'decline':
        return cancel(room, 'declined');
      case 'cancel':
        return cancel(room);
      case 'approve':
        if (!online(room.pending) || message.code !== room.code) return;
        tokens.delete(room.phoneToken);
        end(room.phone, 'replaced');
        room.phone = room.pending;
        room.pending = null;
        cancel(room);
        room.phoneToken = secret();
        tokens.set(room.phoneToken, room);
        standby(room);
        paired(room, room.tv);
        paired(room, room.phone);
        return;
      case 'state':
        if (!validPatch(message.state)) return socket.close(1008);
        Object.assign(room.state, message.state);
        standby(room);
        return send(room.phone, { type: 'state', state: message.state });
      default:
        socket.close(1008);
    }
  }

  function drop(socket) {
    const room = socket.room;
    if (!room) return;
    socket.room = null;
    if (room.pending === socket) {
      room.pending = null;
      cancel(room);
      send(room.tv, { type: 'expired' });
    } else if (room.tv === socket) {
      room.tv = null;
      room.lostUntil = now() + 120_000;
      cancel(room);
      send(room.phone, { type: 'offline' });
    } else if (room.phone === socket) {
      room.phone = null;
      send(room.tv, { type: 'offline' });
    }
  }

  return { receive, drop, sweep: () => rooms.forEach(expired) };
}

module.exports = { createSessions };
