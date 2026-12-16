const SOURCE_CHANNELS = ['rock', 'hiphop', '1980s', '1990s', '2000s'];

function validChannels(ids) {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= SOURCE_CHANNELS.length &&
    new Set(ids).size === ids.length && ids.every(id => SOURCE_CHANNELS.includes(id));
}

// Filter room-local lists only. A clip can belong to more than one channel.
function forChannels(catalog, ids) {
  if (ids.length === SOURCE_CHANNELS.length) return catalog;
  return {
    songs: catalog.songs.filter(song => ids.includes(song.source)),
    bumpers: catalog.bumpers.filter(item => !item.source || ids.includes(item.source)),
  };
}

module.exports = { SOURCE_CHANNELS, validChannels, forChannels };
