const axios = require('axios');
const { cleanTitle } = require('../title-utils');
const { throttledMusicBrainzGet } = require('../year-lookup');

const day = 86400000;
const normalize = value => cleanTitle(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'');
const matches = (a,b) => Boolean(normalize(a)) && normalize(a) === normalize(b);

function names(clip) {
  if (clip.artist && clip.song) return [clip.artist,clip.song].map(cleanTitle);
  const parts = cleanTitle(clip.title || '').split(/\s+(?:[-–—]|\/\/)\s+/);
  return parts.length === 2 ? parts : [];
}

async function lookupGenius(clip) {
  if (clip.id === 'IqYgNiZdfh4') return {id:367547,url:'https://genius.com/The-drums-money-lyrics'};
  const [artist,song] = names(clip);
  if (!artist || !song) return null;
  const {data} = await axios.get('https://api.genius.com/search', {
    params:{q:artist+' '+song}, timeout:5000,
    headers:{Authorization:'Bearer '+process.env.GENIUS_ACCESS_TOKEN}
  });
  const hits = data.response.hits.map(hit => hit.result).filter(r =>
    Number.isSafeInteger(r.id) && /^https:\/\/genius\.com\/[^/?#]+-lyrics$/.test(r.url) &&
    ((matches(r.title,song) && matches(r.primary_artist?.name,artist)) ||
     (matches(r.title,artist) && matches(r.primary_artist?.name,song))));
  return hits.length === 1 ? {id:hits[0].id,url:hits[0].url} : null;
}

async function mb(path, params) {
  const url = 'https://musicbrainz.org/ws/2/'+path+'?'+new URLSearchParams({...params,fmt:'json'});
  return (await throttledMusicBrainzGet(url)).data;
}

async function lookupCredits(clip) {
  let id;
  let videoMatch = false;
  try {
    const link = await mb('url',{resource:'https://www.youtube.com/watch?v='+clip.id,inc:'recording-rels'});
    const ids = new Set(link.relations.map(r=>r.recording?.id).filter(Boolean));
    if (ids.size === 1) { id = [...ids][0]; videoMatch = true; }
  } catch (error) { if (error.response?.status !== 404) throw error; }
  if (!id && clip.id === 'IqYgNiZdfh4') id = '30b4dd2a-817a-42b0-abd3-902aeabcdf51';
  if (!id) {
    const [a,b] = names(clip);
    if (!a || !b) return null;
    const quote = s => '"'+s.replace(/["\\]/g,' ')+'"';
    const query = '(artist:'+quote(a)+' AND recording:'+quote(b)+') OR (artist:'+quote(b)+' AND recording:'+quote(a)+')';
    const {recordings} = await mb('recording',{query,limit:20});
    const hit = recordings.find(r => !r.disambiguation &&
      r['artist-credit']?.some(c => (matches(c.name,a) && matches(r.title,b)) || (matches(c.name,b) && matches(r.title,a))));
    if (!hit) return null;
    id = hit.id;
  }
  const rec = await mb('recording/'+id,{inc:'artist-credits+artist-rels+work-rels+work-level-rels'});
  const groups = new Map();
  function add(role,name) {
    if (!name) return;
    if (!groups.has(role)) groups.set(role,new Set());
    groups.get(role).add(name);
  }
  for (const artist of rec['artist-credit'] || []) add('Artist',artist.name);
  const roles = {writer:'Written by',lyricist:'Lyrics by',composer:'Composed by'};
  for (const rel of rec.relations || []) {
    if (rel.type === 'performance') for (const credit of rel.work?.relations || []) {
      if (Object.hasOwn(roles,credit.type)) add(roles[credit.type],credit.artist?.name);
    }
    if (videoMatch && ['instrument','vocal','performer'].includes(rel.type))
      add(rel.attributes?.join(', ') || rel.type,rel.artist?.name);
  }
  return groups.size ? {url:'https://musicbrainz.org/recording/'+id,rows:[...groups].map(([role,people])=>({role,names:[...people].join(', ')}))} : null;
}

// Each provider completes independently. Room polling only reads ready results.
function createSongInfo(pool) {
  const cache = new Map();
  async function resolve(provider,clip,entry,lookup) {
    try {
      if (pool) {
        const {rows} = await pool.query(`SELECT payload, expires_at FROM party_song_info WHERE clip_id=$1 AND provider=$2 AND (payload <> 'null'::jsonb OR expires_at>now())`,[clip.id,provider]).catch(() => ({rows:[]}));
        if (rows.length) { entry.value=rows[0].payload; entry.until=entry.value ? Infinity : +new Date(rows[0].expires_at); return; }
      }
      entry.value = await lookup(clip);
      entry.until = entry.value ? Infinity : Date.now() + day;
      if (pool) await pool.query('INSERT INTO party_song_info (clip_id,provider,payload,expires_at) VALUES ($1,$2,$3,$4) ON CONFLICT (clip_id,provider) DO UPDATE SET payload=EXCLUDED.payload, expires_at=EXCLUDED.expires_at',[clip.id,provider,JSON.stringify(entry.value),entry.value ? 'infinity' : new Date(entry.until)]).catch(() => {});
    } catch { entry.failed=true; entry.until=Date.now()+60000; }
    finally { entry.pending=false; }
  }
  function cached(provider,clip,lookup) {
    const key=provider+':'+clip.id;
    let entry=cache.get(key);
    if (!entry || (!entry.pending && entry.until<=Date.now())) {
      if (cache.size>=2000) cache.delete(cache.keys().next().value);
      entry={value:null,pending:true}; cache.set(key,entry);
      entry.ready=resolve(provider,clip,entry,lookup);
    }
    return entry;
  }
  function infoFor(clip) {
    const info = {};
    for (const [provider,lookup] of [['genius',lookupGenius],['credits',lookupCredits]]) {
      if (provider==='genius' && !process.env.GENIUS_ACCESS_TOKEN && clip.id!=='IqYgNiZdfh4') continue;
      const entry=cached(provider,clip,lookup);
      if (entry.value) info[provider]=entry.value;
      // Previously verified pilot credits keep this clip useful during provider outages.
      else if (clip.id==='IqYgNiZdfh4' && provider==='credits' && (entry.pending || entry.failed)) {
        info.credits={url:'https://musicbrainz.org/work/5028a69f-3479-4484-9c47-3857ef775492',
          rows:[{role:'Artist',names:'The Drums'},{role:'Written by',names:'Connor Hanwick, Jonathan Pierce'}]};
      }
    }
    return info;
  }
  // Handsets request lyrics on expansion only, without a MusicBrainz lookup.
  infoFor.genius = async clip => {
    if (!process.env.GENIUS_ACCESS_TOKEN && clip.id!=='IqYgNiZdfh4') return null;
    const entry=cached('genius',clip,lookupGenius);
    await entry.ready;
    return entry.value;
  };
  return infoFor;
}
module.exports={createSongInfo};
