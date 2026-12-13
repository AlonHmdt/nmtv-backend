// Local-only entry point. A snapshot of public music blocks also works without a catalogue process.
require('dotenv').config();
const express = require('express');
const path = require('node:path');
const { existsSync, readFileSync } = require('node:fs');
const { createPartyRouter } = require('./rooms');
const { createCatalog } = require('./mix');
const sample = require('./sample.json');
const app = express();
const upstream = process.env.CATALOG_URL || 'http://127.0.0.1:3001/api';
const publicDir = path.resolve(process.env.PARTY_DIST || '../nmtv-frontend/dist/nmtv-music-channel/browser');
if (!existsSync(path.join(publicDir, 'index.html')))
  throw Error('Build the frontend with npm run build:party first');

async function loadBlock(channel) {
  try {
    const response = await fetch(upstream + '/channel/' + channel + '/next', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(18000),
    });
    if (!response.ok) throw Error('Catalogue request failed');
    const block = await response.json();
    if (!block.items?.some(item => item && !item.isBumper)) throw Error('Empty block');
    return block;
  } catch {
    return sampleBlock(channel);
  }
}

function sampleBlock(channel, excludeIds = []) {
  const source = Object.hasOwn(sample, channel) ? sample[channel] : null;
  if (!source) return null;
  const filtered = source.filter(item => !excludeIds.includes(item.id));
  return {playlistId:'sample-'+channel,playlistLabel:'Local preview',items:filtered.some(v=>!v.isBumper)?filtered:source};
}
app.disable('x-powered-by');
const clips = new Map(Object.values(sample).flat().map(clip => [clip.id, clip]));
app.use('/api/party', createPartyRouter(createCatalog(loadBlock), {findClip: id => clips.get(id)}));
// Keep regular TV navigation working in this preview, exposing only the reader endpoints.
app.use('/api', express.json(), async (req, res) => {
  const reads = /^\/(ready|special-event|channel\/[\w-]+|video\/year|validate-playlist\/[\w-]+)$/;
  const posts = /^\/channel\/(?:[\w-]+\/next|noa\/load)$/;
  if (!((req.method === 'GET' && reads.test(req.path)) || (req.method === 'POST' && posts.test(req.path))))
    return res.sendStatus(404);
  try {
    const response = await fetch(upstream + req.url, {
      method: req.method,
      headers: { 'Content-Type': 'application/json' },
      body: req.method === 'POST' ? JSON.stringify(req.body || {}) : undefined,
      signal: AbortSignal.timeout(18000),
    });
    res
      .status(response.status)
      .type('application/json')
      .send(await response.text());
  } catch {
    if (req.path === '/ready') return res.json({ready:true,mode:'local-preview',specialEvent:{enabled:false}});
    if (req.path === '/video/year') return res.json({year:null});
    const channel = req.path.match(/^\/channel\/([\w-]+)(?:\/next)?$/)?.[1];
    const block = channel && sampleBlock(channel, Array.isArray(req.body?.excludeIds) ? req.body.excludeIds : []);
    if (block) return res.json(block);
    res.status(503).json({ error: 'This channel needs the regular local catalogue.' });
  }
});
const index = readFileSync(path.join(publicDir, 'index.html'), 'utf8').replace(
  /<script[^>]+cloud[^>]+umami[^>]*><\/script>/g,
  '',
);
app.get(['/', '/index.html'], (req, res) => res.type('html').send(index));
app.use(express.static(publicDir, { index: false }));
app.get(/.*/, (req, res) => res.type('html').send(index));
const server = app.listen(Number(process.env.PARTY_PORT || 4210), process.env.PARTY_HOST || '0.0.0.0', () =>
  console.log('Local Party Mode ready'),
);

require('../remote/server').attachRemote(server);
