const {test} = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const {createSongInfo} = require('./song-info');

test('another clip resolves verified matches independently and shares lookups across guests', async t => {
  const old = process.env.GENIUS_ACCESS_TOKEN;
  process.env.GENIUS_ACCESS_TOKEN = 'test';
  t.after(() => {
    if (old === undefined) delete process.env.GENIUS_ACCESS_TOKEN;
    else process.env.GENIUS_ACCESS_TOKEN = old;
  });
  const get = t.mock.method(axios,'get', async url => {
    if (url.includes('api.genius.com')) return {data:{response:{hits:[{result:{
      title:'Example',primary_artist:{name:'Example Band'},id:123,url:'https://genius.com/Example-band-example-lyrics'
    }}]}}};
    if (url.includes('/url?')) return {data:{relations:[{recording:{id:'example-recording'}}]}};
    return {data:{'artist-credit':[{name:'Example Band'}],relations:[
      {type:'instrument',attributes:['guitar'],artist:{name:'Example Guitarist'}},
      {type:'performance',work:{relations:[{type:'composer',artist:{name:'Example Composer'}}]}}
    ]}};
  });
  const info=createSongInfo();
  const clip={id:'abcdefghijk',song:'Example',artist:'Example Band'};
  assert.deepEqual(info(clip),{});
  for (let i=0;i<40 && !info(clip).credits;i++) await new Promise(resolve=>setTimeout(resolve,100));
  assert.equal(info(clip).genius.id,123);
  assert.deepEqual(info(clip).credits.rows.map(r=>r.role),['Artist','guitar','Composed by']);
  assert.equal(get.mock.callCount(),3);
});
