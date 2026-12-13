function production(env) {
  return env.NODE_ENV === 'production' || !!env.RENDER || !!env.RENDER_SERVICE_ID;
}

function remoteEnabled(env = process.env) {
  return env.REMOTE_ENABLED ? env.REMOTE_ENABLED === 'true' : !production(env);
}

module.exports = { production, remoteEnabled };
