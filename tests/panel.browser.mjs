import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const live = process.argv.includes('--live');
const haUrl = process.env.YM_HA_URL || 'http://homeassistant.local:8123';
const sshTarget = process.env.YM_HA_SSH || 'homeassistant';
const source = live
  ? await (await fetch(`${haUrl}/api/yandex_music_chaos/static/panel.js?v=0.4.9`)).text()
  : await readFile(new URL('../custom_components/yandex_music_chaos/www/panel.js', import.meta.url), 'utf8');
const calls = [];
const errors = [];
const players = [
  {entity_id:'media_player.one',name:'Station One',source:true,is_yandex_station:true,state:'idle',volume:0.5},
  {entity_id:'media_player.two',name:'Station Two',is_yandex_station:true,state:'playing',volume:0.27,title:'Current song',artist:'Artist',media_id:'12345'},
  {entity_id:'media_player.tv',name:'Unselected TV',state:'playing',volume:1,title:'TV show'},
];
const track = {id:'1',title:'Test song',artists:'Artist',duration:180};
const selectedSources = new Map();
const directOutputs = new Map();
const likedIds = new Set(['1','2']);
let failLike = false;
const radioSessions = {};
const sourceList = ['Station','media_player.shield','media_player.shield_3'];
const waveStations = [
  {seed:'activity:commute',category:'activity',title:'В дороге'},
  {seed:'genre:allrock',category:'genre',genre_parent:'allrock',title:'Рок'},
  {seed:'genre:blues',category:'genre',genre_parent:'blues',title:'Блюз'},
  {seed:'genre:sport',category:'genre',genre_parent:'other',title:'Спортивная музыка'},
  {seed:'local:test',category:'local',title:'Региональная волна'},
  {seed:'tempo:fast',category:'tempo',title:'Быстрее'},
  {seed:'mix:test',category:'mix',title:'Микс'},
  {seed:'author:test',category:'author',title:'Исполнитель'},
  {seed:'editorial:station-25',category:'editorial',title:'Узбекская народная музыка'},
  ...Array.from({length:41},(_,i)=>({seed:`micro-genre:rock-${i}`,category:'genre',genre_parent:'allrock',genre_family:i<20?'Классический рок':'Альтернативный рок',title:i===0?'Тяжёлый рок':`Рок-направление ${i}`})),
  ...Array.from({length:65},(_,i)=>({seed:`genre:regional-${i}`,category:'genre',genre_parent:'ethnic',title:i===0?'Турецкая альтернатива':i===1?'Израильский рок':`Национальная музыка ${i}`})),
];

function remoteGet(path) {
  // The Supervisor credential stays on HA; never send it to this browser or log it.
  const script = `import os,urllib.request,urllib.error\nr=urllib.request.Request('http://supervisor/core/api/'+${JSON.stringify(path)},headers={'Authorization':'Bearer '+os.environ['SUPERVISOR_TOKEN']})\ntry:\n with urllib.request.urlopen(r,timeout=45) as f: print(f.read().decode())\nexcept urllib.error.HTTPError as e:\n print(e.read().decode()); raise SystemExit(e.code)\n`;
  return new Promise((resolve,reject) => {
    const child=spawn('ssh',['-o','BatchMode=yes',sshTarget,'python3 -']);
    let output='',stderr='';
    child.stdout.on('data',x=>output+=x);
    child.stderr.on('data',x=>stderr+=x);
    child.on('close',code=>{
      if(code) reject(new Error(`HA request ${path}: ${code} ${stderr} ${output.slice(0,200)}`));
      else {try {resolve(JSON.parse(output));} catch(e){reject(e);}}
    });
    child.stdin.end(script);
  });
}

const browser = await chromium.launch({headless:true});
try {
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  page.on('pageerror',error=>errors.push(error.message));
  await page.exposeFunction('testCallApi', async (method,path,body) => {
    calls.push({method,path,body});
    assert.ok(!path.startsWith('/'), `callApi must receive a relative API path: ${path}`);
    if(live && method==='GET') return remoteGet(path);
    if(method==='POST') {
      if(path.endsWith('/like')) {
        await new Promise(resolve=>setTimeout(resolve,80));
        if(failLike) throw new Error('Like request failed');
        if(body.liked) likedIds.add(body.track_id); else likedIds.delete(body.track_id);
        return {ok:true,track_id:body.track_id,liked:body.liked};
      }
      if(path.endsWith('/outputs')) {
        const player=players.find(p=>p.entity_id===body.entity_id);
        if(body.direct && body.source!=='Station') {
          directOutputs.set(body.entity_id,body.source);
          Object.assign(player,{direct_output:true,output_entity:body.source,input_source:body.source,source_list:sourceList});
        } else {
          directOutputs.delete(body.entity_id);
          Object.assign(player,{direct_output:false,output_entity:undefined,input_source:body.source});
        }
        return {players};
      }
      if(path.endsWith('/outputs/command')) {
        if(body.action==='stop') {
          directOutputs.delete(body.entity_id);delete radioSessions[body.entity_id];
          const player=players.find(p=>p.entity_id===body.entity_id);
          Object.assign(player,{state:'idle',direct_output:false,output_entity:undefined,input_source:'Station'});
          selectedSources.set(body.entity_id,'Station');
        }
        return {players,radio:radioSessions};
      }
      if(path.endsWith('/playback')) return {players,radio:radioSessions};
      if(path.endsWith('/radio')) {
        radioSessions[body.entity_id] = {active:true,station:body.by_current?'track:12345':'user:onyourwave',tracks:[track,{...track,id:'2'}],index:0};
        return {radio:radioSessions};
      }
      if(path.endsWith('/radio/control')) {
        if(['detach','stop'].includes(body.action)) delete radioSessions[body.entity_id];
        else if(radioSessions[body.entity_id]) radioSessions[body.entity_id].index = body.action==='previous'?0:1;
        return {handled:true,radio:radioSessions};
      }
      if(path.endsWith('/select_source')) selectedSources.set(body.entity_id[0],body.source);
      return {ok:true}; // Never play/stop/change volume/source on real devices in this UI test.
    }
    if(path.startsWith('states/')) return {attributes:{media_content_id:'12345',source:selectedSources.get(path.slice(7))||'Station',source_list:sourceList}};
    if(path.endsWith('/like')) return {track_ids:[...likedIds]};
    if(path.includes('/outputs?')) return {sources:sourceList.filter(s=>s!=='Station').map(source=>({source,entity_id:source}))};
    if(path.endsWith('/config')) return {target_entities:players.slice(0,2).map(p=>p.entity_id)};
    if(path.endsWith('/status')) return {authorized:true,account:{login:'Test'},players,playback:{queue:[],index:-1}};
    if(path.endsWith('/players')) return {players,playback:{queue:[],index:-1,radio:radioSessions}};
    if(path.endsWith('/wave/settings')) return {mood_energy:'all',moods:[{value:'all',name:'Любое'},{value:'calm',name:'Спокойное из API'}]};
    if(path.endsWith('/wave/stations')) return {stations:waveStations};
    if(path.endsWith('/playlists')) return {playlists:[{uid:'1',kind:'1',title:'Playlist',count:1}]};
    if(path.endsWith('/recommendations')) return {shelves:[{title:'An arbitrary title supplied by Yandex',items:[{type:'playlist',uid:'1',kind:'2',title:'Recommended playlist',count:2},{type:'album',id:'9',title:'Recommended album'}]}]};
    if(path.endsWith('/podcasts')) return {title:'Podcast catalog title from Yandex',items:[{type:'album',id:'12',title:'Podcast show'}]};
    if(path.includes('/audiobooks?')) return {title:'Аудиокниги',shelves:[{id:'catalog',title:'Books from API',items:[{type:'album',id:'31',media_kind:'audiobook',title:'Actual book',artist:'Book author'}]}],next_page:null};
    return {tracks:[track,{id:'2',title:'Another entry',artists:'Other artist',duration:120}]};
  });
  // Simulates the HA sidebar and a light HA theme, inside an embedded panel.
  await page.setContent('<style>body{margin:0;color:black;--primary-text-color:black}#ha-sidebar{position:absolute;width:220px;height:100vh;background:#eee}#panel{position:absolute;inset:0 0 0 220px}</style><aside id="ha-sidebar">HA</aside><div id="panel"></div>');
  await page.addScriptTag({type:'module',content:source});
  await page.evaluate(()=>{
    const el=document.createElement('yandex-music-chaos-panel');
    el.hass={callApi:window.testCallApi};
    document.querySelector('#panel').append(el);
  });
  await page.locator('#ym-recommendations .ym-card').first().waitFor({timeout:60000});
  await page.locator('.ym-track').first().waitFor({timeout:60000});
  assert.equal(await page.locator('#ym-error:not(.hidden)').count(),0);
  if (!live) {
    const explanation = await page.evaluate(async()=>{
      const el=document.querySelector('yandex-music-chaos-panel');
      const original=el.hass.callApi;
      el.hass.callApi=async()=>{throw {message:'Response error: 409',body:{error:'Внешний плеер недоступен'}};};
      try {await el.api('/outputs'); return null;}
      catch(error) {return error.message;}
      finally {el.hass.callApi=original;}
    });
    assert.equal(explanation,'Внешний плеер недоступен');
  }
  assert.ok(await page.locator('.ym-track').count()>0);
  assert.ok(await page.locator('.ym-station').count()>1);
  assert.equal(await page.locator('.ym-sidebar input, .ym-sidebar [data-station]').count(),0);
  const shownStations = await page.locator('.ym-station').count();
  const metrics = await page.evaluate(()=>{
    const el=document.querySelector('yandex-music-chaos-panel'),root=el.shadowRoot;
    const rect=node=>{const r=node.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,bottom:r.bottom}};
    return {shell:rect(root.querySelector('.ym-shell')),player:rect(root.querySelector('.ym-player-area')),main:rect(root.querySelector('.ym-main')),color:getComputedStyle(root.querySelector('h1')).color,version:root.querySelector('.ym-version').textContent};
  });
  assert.equal(metrics.shell.height,900);
  assert.equal(metrics.player.y,0);
  assert.ok(Math.abs(metrics.main.y-metrics.player.bottom)<1);
  assert.ok(metrics.main.bottom>900);
  assert.notEqual(metrics.color,'rgb(0, 0, 0)');
  assert.equal(metrics.version,'0.5.0');
  // Wheel events must scroll the actual workspace, including over its sticky player.
  for(const surface of ['.ym-main','.ym-player-area','.ym-sidebar','.ym-card-row']) {
    await page.evaluate(()=>document.querySelector('yandex-music-chaos-panel').querySelector('.ym-workspace').scrollTop=0);
    const bounds=await page.locator(surface).first().boundingBox();
    await page.mouse.move(bounds.x+40,Math.min(bounds.y+30,850));
    await page.mouse.wheel(0,450);
    await page.waitForTimeout(100);
    assert.ok(await page.evaluate(()=>document.querySelector('yandex-music-chaos-panel').querySelector('.ym-workspace').scrollTop)>0, `Wheel did not scroll over ${surface}`);
  }
  await page.evaluate(()=>document.querySelector('yandex-music-chaos-panel').querySelector('.ym-workspace').scrollTop=0);
  await mkdir(new URL('../artifacts/',import.meta.url),{recursive:true});
  await page.screenshot({path:fileURLToPath(new URL(`../artifacts/panel-${live?'live':'test'}-desktop.png`,import.meta.url)),fullPage:true});

  // Opening a recommendation must produce a usable track list, without starting sound.
  const playlistCard=page.locator('#ym-recommendations [data-playlist-uid]').first();
  const playlistTitle=await playlistCard.getAttribute('data-title');
  await playlistCard.click();
  await page.locator('.ym-list-toolbar').waitFor({timeout:60000});
  assert.ok(await page.locator('.ym-track').count()>0);
  assert.equal(await page.locator('#ym-heading').textContent(),playlistTitle);
  await page.locator('[data-section="home"]').click();
  await page.locator('#ym-recommendations [data-album]').first().waitFor();
  const albumCard=page.locator('#ym-recommendations [data-album]').first();
  const albumTitle=await albumCard.getAttribute('data-title');
  await albumCard.click();
  await page.locator('.ym-list-toolbar').waitFor({timeout:60000});
  assert.ok(await page.locator('.ym-track').count()>0);
  assert.equal(await page.locator('#ym-heading').textContent(),albumTitle);
  await page.locator('[data-section="home"]').click();
  await page.locator('#ym-recommendations .ym-card').first().waitFor();
  await page.locator('[data-section="podcasts"]').click();
  await page.locator('.ym-card-grid [data-album]').first().waitFor({timeout:60000});
  assert.ok(await page.locator('.ym-card').count()>0);
  await page.locator('[data-section="search"]').click();
  await page.locator('.ym-search-welcome').waitFor();
  await page.locator('[data-search-query="Сказки"]').click();
  await page.locator('#ym-content .ym-track, #ym-content .ym-card').first().waitFor({timeout:60000});
  await page.locator('[data-section="home"]').click();
  await page.locator('#ym-recommendations .ym-card').first().waitFor();
  await page.locator('[data-action="input-source"]').click();
  await page.locator('[data-input-source]').first().waitFor({timeout:60000});
  await page.keyboard.press('Escape');
  await page.locator('[data-section="audiobooks"]').click();
  await page.locator('#ym-content [data-album]').first().waitFor({timeout:60000});
  const bookTitle=await page.locator('#ym-content [data-album]').first().getAttribute('data-title');
  await page.locator('#ym-content [data-album]').first().click();
  await page.locator('.ym-list-toolbar').waitFor({timeout:60000});
  assert.equal(await page.locator('#ym-heading').textContent(),bookTitle);
  assert.ok(await page.locator('.ym-track').count()>0);
  await page.locator('[data-section="home"]').click();
  await page.locator('#ym-recommendations h2').first().waitFor();

  if(!live){
    // Hearts are independent buttons: no playback command on add/remove, and
    // no optimistic success when the service rejects a mutation.
    await page.locator('#ym-like-current').waitFor({state:'visible'});
    await page.waitForTimeout(100);
    const currentLikeId=await page.locator('#ym-like-current').getAttribute('data-like-id');
    const playbackWrites=()=>calls.filter(c=>c.method==='POST' && !c.path.endsWith('/like')).length;
    const beforeLikes=playbackWrites();
    await page.locator('#ym-like-current').evaluate(button=>{button.click();button.click();});
    await page.waitForTimeout(120);
    assert.equal(calls.filter(c=>c.method==='POST' && c.path.endsWith('/like') && c.body.track_id===currentLikeId).length,1);
    assert.equal(await page.locator('#ym-like-current').getAttribute('aria-pressed'),'true');
    await page.locator('#ym-like-current').click();
    await page.waitForTimeout(120);
    assert.equal(await page.locator('#ym-like-current').getAttribute('aria-pressed'),'false');
    assert.equal(playbackWrites(),beforeLikes);
    await page.locator('#ym-like-current').evaluate(button=>button.click());
    await page.locator('[data-station="media_player.one"]').click();
    await page.waitForTimeout(120);
    assert.equal(calls.findLast(c=>c.path.endsWith('/like') && c.method==='POST').body.track_id,currentLikeId);
    assert.equal(await page.locator('#ym-like-current').isDisabled(),true);
    await page.locator('[data-station="media_player.two"]').click();
    assert.equal(await page.locator('#ym-like-current').getAttribute('aria-pressed'),'true');
    await page.locator('#ym-like-current').click();
    await page.waitForTimeout(120);
    await page.evaluate(async()=>{
      const el=document.querySelector('yandex-music-chaos-panel');
      const original=el.api.bind(el);
      let release;
      el.api=(path,options)=>path==='/like' && !options?.method ? new Promise(resolve=>{release=resolve;}) : original(path,options);
      const stale=el.loadLikes();
      await el.toggleLike('888');
      release({track_ids:[]});
      await stale;
      if(!el._likedIds.has('888'))throw Error('Stale like read overwrote confirmed mutation');
      el.api=original;
      await el.toggleLike('888');
    });
    const rowHeart=page.locator('#ym-content .ym-track-row [data-like-id="1"]').first();
    assert.equal(await rowHeart.getAttribute('aria-pressed'),'true');
    failLike=true;
    await rowHeart.click();
    await page.waitForTimeout(120);
    assert.equal(await rowHeart.getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('#ym-error').isVisible(),true);
    failLike=false;
    await rowHeart.click();
    await page.waitForTimeout(120);
    assert.equal(await rowHeart.getAttribute('aria-pressed'),'false');
    await rowHeart.click();
    await page.waitForTimeout(120);
    assert.equal(await rowHeart.getAttribute('aria-pressed'),'true');
    assert.equal(playbackWrites(),beforeLikes);
    // Direct output reads receiver progress, sends controls only to the backend
    // route, and returns to the native path when explicitly disabled.
    await page.locator('[data-station="media_player.two"]').click();
    await page.locator('[data-action="input-source"]').click();
    await page.locator('#ym-direct-output').check();
    await page.locator('[data-input-source="media_player.shield"]').click();
    await page.waitForTimeout(80);
    assert.deepEqual(calls.findLast(c=>c.path.endsWith('/outputs')).body,{entity_id:'media_player.two',source:'media_player.shield',direct:true});
    await page.evaluate(()=>{
      const el=document.querySelector('yandex-music-chaos-panel');
      el.hass={...el.hass,states:{'media_player.two':{state:'paused',attributes:{media_position:180,media_title:'Station already finished'}},'media_player.shield':{state:'playing',attributes:{media_position:173,media_position_updated_at:new Date().toISOString(),media_duration:180,volume_level:.21}}}};
    });
    assert.equal(await page.locator('#ym-seek').inputValue(),'173');
    await page.waitForFunction(()=>Number(document.querySelector('yandex-music-chaos-panel').querySelector('#ym-seek').value)>=174,null,{timeout:2500});
    assert.ok(Number(await page.locator('#ym-seek').inputValue())>=174, 'Receiver timeline must progress between HA polls');
    await page.evaluate(()=>{
      const el=document.querySelector('yandex-music-chaos-panel');
      const player=el._players.find(p=>p.entity_id==='media_player.two');
      Object.assign(player,{transport_polling:true,position:100,position_updated_at:new Date().toISOString()});
      el.hass={...el.hass,states:{'media_player.shield':{state:'playing',attributes:{media_position:2,media_duration:180,volume_level:.21}}}};
    });
    assert.ok(Number(await page.locator('#ym-seek').inputValue())>=100,'HEOS transport progress must survive stale HA slot progress');
    await page.evaluate(()=>{document.querySelector('yandex-music-chaos-panel')._players.find(p=>p.entity_id==='media_player.two').transport_polling=false;});
    await page.evaluate(()=>{
      const el=document.querySelector('yandex-music-chaos-panel');
      el.hass={...el.hass,states:{'media_player.shield':{state:'paused',attributes:{media_position:175,media_duration:180,volume_level:.21}}}};
    });
    await page.waitForTimeout(1100);
    assert.equal(await page.locator('#ym-seek').inputValue(),'175','Paused receiver timeline must stay still');
    assert.notEqual(await page.locator('#ym-now-title').textContent(),'Station already finished');
    await page.locator('#ym-volume').evaluate(el=>{el.value='.32';el.dispatchEvent(new Event('change',{bubbles:true}));});
    await page.waitForTimeout(80);
    assert.equal(calls.findLast(c=>c.path.endsWith('/outputs/command')).body.level,.32);
    await page.evaluate(async()=>{
      const el=document.querySelector('yandex-music-chaos-panel');
      await el.playTracks([{id:'12',title:'Receiver test'}],0,['media_player.two']);
    });
    assert.equal(calls.findLast(c=>c.path.endsWith('/playback')).body.queue[0].id,'12');
    await page.locator('[data-action="input-source"]').click();
    await page.locator('#ym-direct-output').uncheck();
    await page.locator('[data-input-source="Station"]').click();
    await page.waitForTimeout(80);
    assert.equal(calls.findLast(c=>c.path.endsWith('/outputs')).body.direct,false);
    await page.evaluate(()=>{const el=document.querySelector('yandex-music-chaos-panel');el.hass={...el.hass,states:{}};});
    // A HA push between mouse down/up must not replace or move the pressed card.
    await page.evaluate(()=>{
      const el=document.querySelector('yandex-music-chaos-panel');
      el.selectStation('media_player.two');
      el._pressedButton=el.querySelector('[data-station="media_player.one"]');
    });
    const beforeSelectWrites=calls.filter(c=>c.method==='POST').length;
    const oneBounds=await page.locator('[data-station="media_player.one"]').boundingBox();
    await page.mouse.move(oneBounds.x+50,oneBounds.y+20);
    await page.mouse.down();
    await page.evaluate(()=>{
      const el=document.querySelector('yandex-music-chaos-panel');
      el.hass={...el.hass,states:{'media_player.one':{state:'playing',attributes:{media_title:'Other room song',media_content_id:'111',volume_level:0.5,source:'Station',source_list:['Station']}}}};
      if(el.querySelector('[data-station="media_player.one"]')!==el._pressedButton)throw Error('Pressed button replaced');
    });
    await page.mouse.up();
    assert.equal(await page.locator('#ym-now-title').textContent(),'Other room song');
    assert.equal(calls.filter(c=>c.method==='POST').length,beforeSelectWrites);
    await page.evaluate(async()=>{
      const el=document.querySelector('yandex-music-chaos-panel');
      el.hass={...el.hass,states:{}};
      await el.refreshPlayers();
      el.selectStation('media_player.two');
    });

    await page.locator('[data-section="search"]').click();
    await page.locator('.ym-search-welcome').waitFor();
    assert.ok((await page.locator('[data-section="search"]').getAttribute('class')).includes('active'));
    await page.locator('#ym-search').fill('a global query');
    await page.locator('#ym-search').press('Enter');
    await page.locator('.ym-track').first().waitFor();
    assert.ok(calls.some(c=>c.path.includes('/search?q=a%20global%20query')));
    await page.locator('[data-section="likes"]').click();
    await page.locator('.ym-list-toolbar').waitFor();
    const globalCalls=calls.filter(c=>c.path.includes('/search?')).length;
    await page.locator('#ym-search').fill('Other artist');
    await page.locator('#ym-search').press('Enter');
    assert.equal(await page.locator('.ym-track').count(),1);
    assert.equal(await page.locator('.ym-track-main strong').textContent(),'Another entry');
    assert.equal(calls.filter(c=>c.path.includes('/search?')).length,globalCalls);
    await page.locator('#ym-search').fill('');
    assert.equal(await page.locator('.ym-track').count(),2);
    await page.locator('.ym-track-row [data-like-id="2"]').click();
    await page.waitForTimeout(120);
    assert.equal(await page.locator('.ym-track').count(),1,'Unlike must remove the row from the current favorites page');
    await page.locator('[data-section="home"]').click();
    await page.locator('#ym-recommendations h2').waitFor();
    await page.locator('[data-action="input-source"]').click();
    await page.locator('[data-input-source="media_player.shield"]').waitFor();
    await page.locator('[data-input-source="media_player.shield"]').click();
    await page.waitForTimeout(100);
    const sourceChange=calls.findLast(c=>c.path.endsWith('/outputs') && c.method==='POST');
    assert.deepEqual(sourceChange.body,{entity_id:'media_player.two',source:'media_player.shield',direct:false});
    assert.ok((await page.locator('#ym-input-source-name').textContent()).includes('media_player.shield'));
    assert.equal(await page.locator('#ym-now-title').textContent(),'Current song');
    assert.equal(await page.locator('.ym-station').count(),2);
    assert.equal(await page.locator('[data-station="media_player.tv"]').count(),0);
    assert.equal(await page.locator('#ym-recommendations h2').textContent(),'An arbitrary title supplied by Yandex');
    await page.locator('[data-station="media_player.one"]').click();
    assert.equal(await page.locator('#ym-now-title').textContent(),'Ничего не играет');
    assert.equal(await page.locator('#ym-volume').inputValue(),'0.5');
    await page.locator('[data-cmd="toggle"]').click();
    await page.waitForTimeout(80);
    assert.deepEqual(calls.findLast(c=>c.path.endsWith('/media_play_pause')).body.entity_id,['media_player.one']);
    await page.locator('[data-station="media_player.two"]').click();
    assert.equal(await page.locator('#ym-volume').inputValue(),'0.27');
    // Wave ownership, native track delivery, mood API and seed follow the selected speaker.
    await page.locator('[data-section="wave"]').click();
    await page.locator('#ym-wave-mood:not([disabled])').waitFor();
    await page.locator('#ym-wave-stations [data-wave-seed]').first().waitFor();
    assert.equal(await page.locator('#ym-wave-stations [data-wave-seed]').count(),waveStations.length);
    assert.equal(await page.locator('[data-wave-group="genre:allrock"]').count(),1);
    assert.equal(await page.locator('[data-wave-group="genre:ethnic"] [data-wave-seed]').count(),66);
    const genreLabels=await page.locator('[data-wave-group^="genre:"] > summary').evaluateAll(nodes=>nodes.map(node=>node.firstChild.textContent.trim()));
    assert.equal(genreLabels.filter(label=>label==='Рок').length,1);
    assert.ok(genreLabels.includes('Блюз'));
    assert.equal(new Set(genreLabels).size,genreLabels.length, 'Genre group labels must be unique');
    const groupKeys=await page.locator('[data-wave-group]').evaluateAll(nodes=>nodes.map(node=>node.dataset.waveGroup));
    assert.deepEqual(groupKeys.slice(-4),['local','tempo','mix','author']);
    assert.equal(await page.locator('[data-wave-group="tempo"] [data-wave-seed="genre:sport"]').count(),1);
    assert.equal(await page.locator('[data-wave-group="genre:other"]').count(),0);
    assert.equal(await page.locator('[data-wave-group="genre:ethnic"] [data-wave-seed="editorial:station-25"]').count(),1);
    assert.ok(genreLabels.every(label=>!/[·\d]/.test(label)));
    const beforeGenreSearch=calls.filter(c=>c.path.includes('/search?')).length;
    await page.locator('#ym-search').fill('турецкая');
    assert.equal(await page.locator('#ym-wave-stations [data-wave-seed]:visible').count(),1);
    assert.equal(await page.locator('#ym-wave-stations [data-wave-seed]:visible strong').textContent(),'Турецкая альтернатива');
    await page.locator('#ym-search').press('Enter');
    assert.equal(calls.filter(c=>c.path.includes('/search?')).length,beforeGenreSearch);
    await page.locator('#ym-search').fill('ТЯЖЕЛЫЙ');
    assert.equal(await page.locator('#ym-wave-stations [data-wave-seed]:visible strong').textContent(),'Тяжёлый рок');
    await page.locator('#ym-search').fill('узбекская народная');
    assert.equal(await page.locator('#ym-wave-stations [data-wave-seed]:visible').getAttribute('data-wave-seed'),'editorial:station-25');
    await page.locator('#ym-search').fill('этническая израильский');
    assert.equal(await page.locator('#ym-wave-stations [data-wave-seed]:visible').count(),1);
    await page.locator('#ym-wave-stations [data-wave-seed]:visible').click();
    await page.waitForTimeout(60);
    assert.deepEqual(calls.findLast(c=>c.path.endsWith('/radio')).body,{entity_id:'media_player.two',by_current:false,mode:'seed',seed:'genre:regional-1'});
    await page.locator('#ym-search').fill('НетТакогоЖанра');
    assert.equal(await page.locator('#ym-wave-stations [data-wave-seed]:visible').count(),0);
    assert.equal(await page.locator('.ym-wave-search-empty:visible').count(),1);
    await page.locator('#ym-search').fill('');
    assert.equal(await page.locator('[data-wave-group="genre:allrock"]').getAttribute('open'),null);
    await page.locator('[data-wave-group="genre:allrock"] > summary').click();
    await page.locator('#ym-search').fill('турецкая');
    await page.locator('#ym-search').fill('');
    assert.notEqual(await page.locator('[data-wave-group="genre:allrock"]').getAttribute('open'),null);
    assert.equal(await page.locator('#ym-wave-mood option[value="calm"]').textContent(),'Спокойное из API');
    await page.locator('#ym-wave-mood').selectOption('calm');
    await page.locator('[data-action="mood-wave"]').click();
    await page.waitForTimeout(60);
    assert.deepEqual(calls.findLast(c=>c.path.endsWith('/radio')).body,{entity_id:'media_player.two',by_current:false,mood_energy:'calm'});
    await page.locator('[data-cmd="next"]').click();
    await page.waitForTimeout(60);
    assert.equal(calls.findLast(c=>c.path.endsWith('/radio/control')).body.entity_id,'media_player.two');
    await page.locator('[data-station="media_player.one"]').click();
    const radioWrites=calls.filter(c=>c.path.endsWith('/radio/control')).length;
    await page.locator('[data-cmd="toggle"]').click();
    await page.waitForTimeout(60);
    assert.equal(calls.filter(c=>c.path.endsWith('/radio/control')).length,radioWrites);
    await page.locator('[data-station="media_player.two"]').click();
    await page.evaluate(()=>{const el=document.querySelector('yandex-music-chaos-panel');el._players.find(p=>p.entity_id==='media_player.two').media_id='12345';el.updateNowPlaying();});
    await page.locator('[data-action="track-wave"]').click();
    await page.waitForTimeout(60);
    assert.deepEqual(calls.findLast(c=>c.path.endsWith('/radio')).body,{entity_id:'media_player.two',by_current:true,mode:'track'});
    await page.evaluate(()=>{const el=document.querySelector('yandex-music-chaos-panel');el._players.find(p=>p.entity_id==='media_player.two').media_id='12345';el.updateNowPlaying();});
    await page.locator('[data-action="genre-wave"]').click();
    await page.waitForTimeout(60);
    assert.deepEqual(calls.findLast(c=>c.path.endsWith('/radio')).body,{entity_id:'media_player.two',by_current:true,mode:'genre'});
    await page.locator('[data-action="input-source"]').click();
    await page.locator('#ym-direct-output').check();
    await page.locator('#ym-input-source-dialog [data-action="close-dialog"]').click();
    await page.locator('[data-cmd="stop"]').click();
    await page.waitForTimeout(60);
    assert.equal(calls.findLast(c=>c.path.endsWith('/outputs/command')).body.action,'stop');
    assert.match(await page.locator('#ym-input-source-name').textContent(),/Station/);
    await page.locator('[data-action="input-source"]').click();
    assert.equal(await page.locator('#ym-direct-output').isChecked(),true,'Stop must preserve the checkbox preference independently of the selected output');
    await page.locator('#ym-input-source-dialog [data-action="close-dialog"]').click();
    await page.locator('[data-section="home"]').click();
    await page.locator('#ym-recommendations h2').waitFor();
    assert.ok(!(await page.locator('[data-station="media_player.two"]').getAttribute('class')).includes('playing'));
    await page.locator('#ym-volume').evaluate(el=>{el.value='0.31';el.dispatchEvent(new Event('change',{bubbles:true}));});
    await page.waitForTimeout(100);
    const cmd=calls.findLast(c=>c.path.endsWith('/volume_set'));
    assert.deepEqual(cmd.body.entity_id,['media_player.two']);
    assert.equal(cmd.body.volume_level,0.31);
    // Push a state change as HA does, without waiting for polling.
    await page.evaluate(()=>{
      const el=document.querySelector('yandex-music-chaos-panel');
      el.hass={...el.hass,states:{'media_player.two':{state:'paused',attributes:{volume_level:0.43,media_title:'Changed song',media_content_id:'12345',source:'Station',source_list:['Station','media_player.shield','media_player.shield_3']}}}};
    });
    assert.equal(await page.locator('#ym-now-title').textContent(),'Changed song');
    // A focused slider is intentionally left alone until it loses focus.
    await page.locator('#ym-search').focus();
    await page.evaluate(()=>document.querySelector('yandex-music-chaos-panel').syncPlayerStates());
    assert.equal(await page.locator('#ym-volume').inputValue(),'0.43');
    await page.locator('[data-action="sources"]').click();
    assert.equal(await page.locator('[data-source]').count(),2);
    await page.locator('[data-source="media_player.two"]').uncheck();
    await page.locator('[data-source="media_player.one"]').check();
    await page.locator('[data-action="send-current"]').click();
    await page.waitForTimeout(150);
    const transfer=calls.findLast(c=>c.path.endsWith('/play_media'));
    assert.deepEqual(transfer.body.entity_id,['media_player.one']);
    assert.equal(transfer.body.media_content_id,'12345');
    assert.equal(transfer.body.media_content_type,'track');
    assert.equal(await page.locator('#ym-player-name').textContent(),'Station One');
    // Reconnect must resume polling; repeated module imports must not throw.
    await page.evaluate(()=>{const el=document.querySelector('yandex-music-chaos-panel');el.remove();document.querySelector('#panel').append(el);if(!el._pollTimer)throw Error('Polling not resumed');});
  }
  await page.addScriptTag({type:'module',content:source+'\n// second import'});
  // An earlier, slower request must never replace a newer navigation result.
  await page.evaluate(async()=>{
    const el=document.querySelector('yandex-music-chaos-panel');
    el._catalogCache.clear();
    const original=el.api.bind(el);
    el.api=async path=>{
      if(path==='/likes'){await new Promise(r=>setTimeout(r,80));return {tracks:[{id:'slow',title:'Slow old result'}]};}
      return original(path);
    };
    await Promise.all([el.loadSection('likes'),el.loadSection('wave')]);
    el.api=original;
  });
  assert.equal(await page.locator('#ym-heading').textContent(),'Моя волна');
  assert.equal(await page.locator('#ym-content .ym-track').count(),0);
  assert.equal(await page.locator('.ym-wave-banner').count(),1);
  assert.ok(!calls.some(c=>c.path==='yandex_music_chaos/v1/wave'), 'The wave page must not request a five-track preview');
  await page.locator('#ym-wave-stations [data-wave-seed]').first().waitFor({state:'attached',timeout:60000});
  const genreGroups=page.locator('[data-wave-group^="genre:"]');
  assert.ok(await genreGroups.count()<=30, 'Base genres must stay compact');
  const categoryOrder=await page.locator('[data-wave-group]').evaluateAll(nodes=>nodes.map(node=>node.dataset.waveGroup));
  const bottomCategories=['local','tempo','mix','author'].filter(key=>categoryOrder.includes(key));
  assert.deepEqual(categoryOrder.slice(-bottomCategories.length),bottomCategories);
  assert.equal(await page.locator('[data-wave-group="tempo"] [data-wave-seed="genre:sport"]').count(),1);
  assert.equal(await page.locator('[data-wave-group="genre:ethnic"] [data-wave-seed="editorial:station-25"]').count(),1);
  const genreRows=page.locator('[data-wave-group^="genre:"]:not([data-wave-group="genre:ethnic"]) .ym-wave-station-row');
  for(const row of await genreRows.all()) assert.ok(await row.locator('[data-wave-seed]').count()<=30, 'Use semantic subfamilies for long branches');
  if(!live) {
    // Search typed before a slow catalog response must be applied on arrival.
    await page.evaluate(()=>{
      const el=document.querySelector('yandex-music-chaos-panel');
      const original=el.api.bind(el);
      el.api=async path=>{
        if(path==='/wave/stations')await new Promise(resolve=>{el._releaseStations=resolve;});
        return original(path);
      };
      el._pendingStations=el.loadWaveStations(el._sectionRevision).finally(()=>{el.api=original;});
    });
    await page.locator('#ym-search').fill('турецкая');
    await page.evaluate(async()=>{const el=document.querySelector('yandex-music-chaos-panel');el._releaseStations();await el._pendingStations;});
    assert.equal(await page.locator('#ym-wave-stations [data-wave-seed]:visible').count(),1);
    await page.setViewportSize({width:390,height:844});
    await page.evaluate(()=>document.querySelector('#panel').style.left='0');
    await page.locator('#ym-search').scrollIntoViewIfNeeded();
    await page.screenshot({path:fileURLToPath(new URL('../artifacts/wave-search-mobile.png',import.meta.url)),fullPage:true});
    await page.locator('#ym-search').fill('');
  }
  for(const size of [{width:320,height:740},{width:390,height:844},{width:768,height:1024},{width:844,height:390}]) {
    await page.setViewportSize(size);
    await page.evaluate(()=>document.querySelector('#panel').style.left='0');
    const mobileVolume=await page.locator('#ym-volume').boundingBox();
    assert.ok(mobileVolume?.width>50);
    assert.ok(mobileVolume.width>size.width*0.5, 'Volume should use the freed label space');
    const [info, controls, timeline, volume, stop] = await Promise.all(['.ym-now','.ym-controls','.ym-timeline','.ym-volume','.ym-controls [data-cmd="stop"]'].map(s=>page.locator(s).boundingBox()));
    if(size.width<=800) assert.ok(info.y+info.height<=controls.y+1 && controls.y+controls.height<=timeline.y+1 && timeline.y+timeline.height<=volume.y+1);
    assert.ok(stop && stop.x>=controls.x && stop.x+stop.width<=size.width, 'Stop must stay in the controls row');
    for(const action of ['track-wave','genre-wave']) {
      const label=page.locator(`[data-action="${action}"] > span`);
      assert.ok(await label.isVisible(), 'Mobile wave actions must keep their text');
      assert.ok((await label.boundingBox()).width>50);
    }
    await page.locator('#ym-volume').scrollIntoViewIfNeeded();
    const visibleVolume=await page.locator('#ym-volume').boundingBox();
    assert.ok(visibleVolume.y>=0 && visibleVolume.y+visibleVolume.height<=size.height);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    const playSize=await page.locator('[data-cmd="toggle"]').boundingBox();
    assert.ok(playSize.width>=44 && playSize.height>=44);
    const heart=await page.locator('#ym-like-current').boundingBox();
    assert.ok(heart.width>=44 && heart.x>=0 && heart.x+heart.width<=size.width,'Current-track heart must remain visible on mobile');
    await page.locator('[data-action="sources"]').click();
    const dialog=await page.locator('#ym-sources-dialog').boundingBox();
    assert.ok(dialog.x>=0 && dialog.x+dialog.width<=size.width+1);
    await page.keyboard.press('Escape');
    await page.locator('[data-action="input-source"]').click();
    const inputDialog=await page.locator('#ym-input-source-dialog').boundingBox();
    assert.ok(inputDialog.x>=0 && inputDialog.x+inputDialog.width<=size.width+1);
    if(size.width===390 && size.height===844) await page.screenshot({path:fileURLToPath(new URL('../artifacts/direct-output-dialog-mobile.png',import.meta.url))});
    await page.keyboard.press('Escape');
  }
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:fileURLToPath(new URL(`../artifacts/panel-${live?'live':'test'}-mobile.png`,import.meta.url)),fullPage:true});
  // HA can mount custom panels inside a container without an explicit height.
  // The panel must fill the remaining viewport instead of ending at content height.
  await page.evaluate(()=>{
    const parent=document.querySelector('#panel');
    parent.style.cssText='position:relative;margin-top:42px;height:auto;';
    dispatchEvent(new Event('resize'));
  });
  await page.waitForTimeout(40);
  const naturalHeight=await page.locator('yandex-music-chaos-panel').boundingBox();
  assert.equal(naturalHeight.y+naturalHeight.height,844);
  if(!live) {
    const touchContext=await browser.newContext({hasTouch:true,isMobile:true,viewport:{width:390,height:844}});
    const touchPage=await touchContext.newPage();
    await touchPage.setContent('<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}#panel{height:100dvh}</style><div id="panel"></div>');
    await touchPage.addScriptTag({type:'module',content:source});
    await touchPage.evaluate(players=>{
      const el=document.createElement('yandex-music-chaos-panel');
      el.hass={callApi:async(method,path)=>{
        if(method!=='GET')throw Error('Selecting a speaker must not send playback commands');
        if(path.endsWith('/status'))return {players:players.map(p=>({...p,state:'playing',title:p.name+' song'})),account:{}};
        if(path.startsWith('states/'))return {attributes:{source_list:['Station'],source:'Station'}};
        return {tracks:[],playlists:[],shelves:[]};
      }};
      document.querySelector('#panel').append(el);
    },players);
    await touchPage.locator('[data-station="media_player.two"]').waitFor();
    await touchPage.locator('[data-station="media_player.two"]').tap();
    assert.equal(await touchPage.locator('#ym-now-title').textContent(),'Station Two song');
    await touchPage.locator('[data-station="media_player.one"]').tap();
    assert.equal(await touchPage.locator('#ym-now-title').textContent(),'Station One song');
    // Verify shuffle button on native station & 320px/390px mobile controls layout
    const shuffleBtn=touchPage.locator('[data-cmd="shuffle"]');
    assert.equal(await shuffleBtn.getAttribute('aria-pressed'),'false');
    await shuffleBtn.tap();
    assert.equal(await shuffleBtn.getAttribute('aria-pressed'),'true');
    const fits390=await touchPage.evaluate(()=>{const c=document.querySelector('yandex-music-chaos-panel').shadowRoot.querySelector('.ym-controls');return c.scrollWidth<=c.clientWidth;});
    assert.ok(fits390,'Controls overflowed at 390px');
    await touchPage.setViewportSize({width:320,height:640});
    const fits320=await touchPage.evaluate(()=>{const c=document.querySelector('yandex-music-chaos-panel').shadowRoot.querySelector('.ym-controls');return c.scrollWidth<=c.clientWidth;});
    assert.ok(fits320,'Controls overflowed at 320px');
    await touchContext.close();
  }
  if(!live) {
    // Verify direct_output shuffle command & radio disable state
    const shuf=page.locator('[data-cmd="shuffle"]');
    assert.equal(await shuf.getAttribute('aria-pressed'),'false');
    await page.evaluate(()=>{
      const el=document.querySelector('yandex-music-chaos-panel');
      el._players=el._players.map(p=>p.entity_id===el._selectedPlayerId?{...p,direct_output:true,shuffle:false,queue_rev:1}:p);
      el.updateNowPlaying();
    });
    const callsBefore=calls.length;
    await shuf.click();
    for(let i=0;i<50&&!calls.slice(callsBefore).some(c=>c.path.endsWith('/outputs/command')&&c.body?.action==='shuffle');i++) await page.waitForTimeout(10);
    await page.waitForFunction(()=>!document.querySelector('yandex-music-chaos-panel')._refreshing);
    const shufCall=calls.slice(callsBefore).find(c=>c.path.endsWith('/outputs/command')&&c.body?.action==='shuffle');
    assert.ok(shufCall&&shufCall.body.enabled===true,'Direct output shuffle command not sent');
    await page.evaluate(()=>{
      const el=document.querySelector('yandex-music-chaos-panel');
      el._radioRevision=(el._radioRevision||0)+1;
      el._radioSessions[el._selectedPlayerId]={active:true,station:'user:onyourwave',tracks:[],index:-1};
      el.updateNowPlaying();
    });
    assert.equal(await shuf.isDisabled(),true);
  }
  assert.deepEqual(errors,[]);
  if(process.argv.includes('--docs')) {
    assert.ok(live,'Use --live --docs to capture the current public catalog');
    const { captureDocs } = await import('../scripts/capture_docs.mjs');
    console.log(JSON.stringify({screenshots:await captureDocs(browser,source,remoteGet)}));
  }
  console.log(JSON.stringify({live,requests:calls.length,stations:shownStations,mobileSizes:4,metrics,errors}));
} finally {await browser.close();}
