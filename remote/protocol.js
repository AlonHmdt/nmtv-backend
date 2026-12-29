const { SOURCE_CHANNELS, validChannels } = require('../party/channels');
// Keep this allowlist in sync with nmtv-frontend/src/app/remote/protocol.ts.
// A peer cannot relay arbitrary objects or choose a destination.
const actions = new Set([
  'powerOn', 'powerOff', 'watch', 'volumeUp', 'volumeDown', 'mute', 'channelUp',
  'channelDown', 'fullscreen', 'vcr', 'partyIntro', 'partyCancel', 'partyEnter',
  'partyStart', 'partyCaptions', 'partyShuffle', 'partyEnd', 'lyrics', 'setup',
]);
const channels = new Set(['rock', 'hiphop', '2000s', '1990s', '1980s', 'live', 'shows', 'random', 'noa', 'special']);
const text = limit => value => typeof value === 'string' && Buffer.byteLength(value) <= limit;
const bool = value => typeof value === 'boolean';
const url = value => text(2048)(value) && (
  value === '' || (URL.canParse(value) && ['http:', 'https:'].includes(new URL(value).protocol))
);

function validCommand({ action, value }) {
  if (action === 'partyToggle') return SOURCE_CHANNELS.includes(value);
  if (action === 'partyVote') return typeof value === 'string' && /^[A-Z2-9]{6}:\d{1,10}:\d{1,10}:[01x]$/.test(value);
  if (action === 'tune' || action === 'mixRead') return channels.has(value);
  if (action !== 'mixSave') return actions.has(action) && value === undefined;
  if (!text(4096)(value)) return false;
  try {
    const mix = JSON.parse(value);
    return mix && channels.has(mix.channel) &&
      Object.keys(mix).every(key => key === 'channel' || key === 'playlists') &&
      Array.isArray(mix.playlists) && mix.playlists.length <= 5 &&
      mix.playlists.every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id));
  } catch {
    return false;
  }
}

const fields = {
  off: bool,
  mode: value => ['remote', 'intro', 'lobby', 'party'].includes(value),
  device: value => ['desktop', 'tv', 'apk'].includes(value),
  channel: text(64),
  special: text(256),
  specialIcon: text(128),
  partyEnabled: bool,
  partyChannels: validChannels,
  setupAvailable: bool,
  title: text(1024),
  videoId: text(64),
  muted: bool,
  volume: value => Number.isFinite(value) && value >= 0 && value <= 100,
  fullscreen: bool,
  vcr: bool,
  partyCaptions: bool,
  notice: value => ['fullscreen', 'sound', 'play', 'setup', ''].includes(value),
  voteCount: value => Number.isSafeInteger(value) && value >= 0,
  tuning: bool,
  partyYear: value => value === null || (Number.isInteger(value) && value >= 1000 && value <= 9999),
  partyPhase: value => ['', 'lobby', 'loading', 'break', 'open', 'paused', 'locked', 'linear', 'stalled'].includes(value),
  partyStatus: value => ['', 'offline', 'refresh', 'retrying'].includes(value),
  deadline: value => value === null || (Number.isSafeInteger(value) && value >= 0 && value < 8640000000000000),
  optionIds: value => Array.isArray(value) && [0, 2].includes(value.length) &&
    value.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id)),
  resultTitles: value => Array.isArray(value) && [0, 2].includes(value.length) && value.every(text(768)),
  resultCounts: value => Array.isArray(value) && [0, 2].includes(value.length) &&
    value.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 50),
  winner: value => value === null || value === 0 || value === 1,
  winnerId: value => typeof value === 'string' && (value === '' || /^[A-Za-z0-9_-]{11}$/.test(value)),
  participants: value => Number.isSafeInteger(value) && value >= 0,
  roomCode: text(64),
  invite: url,
  options: value => Array.isArray(value) && value.length <= 2 && value.every(text(512)),
  shuffled: bool,
  ballot: value => typeof value === 'string' && (value === '' || /^[A-Z2-9]{6}:\d{1,10}:\d{1,10}$/.test(value)),
  vote: value => value === 0 || value === 1 || value === null,
  mix: text(4096),
  lyrics: url,
  feedback: text(2048),
};

function validPatch(state) {
  return state && typeof state === 'object' && !Array.isArray(state) &&
    Object.entries(state).every(([key, value]) => Object.hasOwn(fields, key) && fields[key](value));
}

module.exports = { validPatch, validCommand };
