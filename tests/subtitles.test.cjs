'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const C = require('../src/core.js');
const root = path.resolve(__dirname, '..');
const fixture = format => fs.readFileSync(path.join(__dirname, 'fixtures', `manual.${format}`), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
const SHARD_KEY = 'ytloon.shard.v2.vsynthetic';
const shardKeys = store => Object.keys(store).filter(k => k.startsWith('ytloon.shard.v2.'));
const cacheText = store => { const keys = shardKeys(store); return keys.length ? keys.map(k => store[k]).join('\n') : undefined; };
const cacheCount = store => shardKeys(store).reduce((n, k) => n + Object.keys(JSON.parse(store[k]).t).length, 0);
const requestURL = 'https://www.youtube.com/api/timedtext?v=synthetic&lang=en&signature=PRIVATE_SENTINEL';
function harness(mode = 'translate', options = {}) {
  // `shared` passes one live store object so two executions can run against it concurrently.
  const store = options.shared || Object.assign({'ytloon.deepseek.key': 'TEST_ONLY_NOT_A_REAL_CREDENTIAL'}, options.store);
  const results = [], calls = [], gets = [], logs = [], timers = new Map(); let serial = 0;
  let now = Date.now(); const epoch = now;
  function advance(ms) {
    const target = now + ms;
    for (;;) {
      const due = [...timers].filter(([,t]) => t.at <= target).sort((a,b) => a[1].at - b[1].at)[0];
      if (!due) break;
      now = due[1].at; timers.delete(due[0]); due[1].fn();
    }
    now = target;
  }
  const ctx = {
    Date: class extends Date { static now() { return now; } },
    $request: {url: options.url || requestURL, headers: options.requestHeaders || {'User-Agent': 'TEST_UA'}},
    $response: {status: options.status || 200, headers: {'Content-Type': 'application/json', 'Content-Length': '9', 'Content-Encoding': 'gzip', ETag: 'stale'}, body: options.body === undefined ? fixture('json3') : options.body},
    $argument: options.args === undefined ? {enabled: true, max_calls: 4, concurrency: 2} : options.args,
    $done: r => results.push(plain(r)),
    $persistentStore: {read: k => store[k], write: (v, k) => { if (options.storageFails) return false; if (v == null) delete store[k]; else store[k] = v; return true; }},
    $httpClient: {post: (opt, cb) => { calls.push({options: plain(opt), cb}); if (options.throwHTTP) throw new Error('network PRIVATE_SENTINEL'); },
      // Native-track probes answer at once with an empty track unless a test supplies bodies or holds them.
      get: (opt, cb) => { gets.push({options: plain(opt), cb}); if (!options.holdNative) cb(null, {status: 200}, (options.native || {})[new URL(opt.url).searchParams.get('lang')] || ''); }},
    console: {log: message => logs.push(message)},
    setTimeout: (fn, delay) => { timers.set(++serial, {fn, at: now + delay}); return serial; }, clearTimeout: id => timers.delete(id)
  };
  if (options.noClearTimeout) delete ctx.clearTimeout;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'dist', `yt-${mode}.js`), 'utf8'), ctx, {timeout: 1000});
  return {store, results, calls, gets, logs, timers, epoch, advance, elapse(ms) { now += ms; }, now: () => now, respond(index = 0, customize) {
    const call = calls[index], input = JSON.parse(JSON.parse(call.options.body).messages[1].content).subtitles;
    let outer = {choices: [{finish_reason: 'stop', message: {content: JSON.stringify({translations: input.map(c => ({id: c.id, text: '译文 ' + c.id}))})}}]};
    if (customize) outer = customize(outer, input);
    call.cb(null, {status: 200}, typeof outer === 'string' ? outer : JSON.stringify(outer));
  }, deadline() { advance(22000); }};
}

for (const format of ['json3', 'srv3', 'srv1', 'vtt']) {
  test(`${format}: merges original and translation into same cue`, () => {
    const d = C.parse(fixture(format));
    assert.equal(d.format, format); assert.equal(d.cues.length, 2);
    assert.equal(d.cues[0].text, 'Hello world & friends.');
    const output = d.render({0: '你好 <世界> & 朋友', 1: '欢迎'}), parsed = C.parse(output);
    assert.equal(parsed.cues[0].text, '你好 <世界> & 朋友\nHello world & friends.');
    assert.equal(parsed.cues[1].text, '欢迎\nWelcome!');
  });
}
test('JSON3 retains event timings, window definitions and unrelated properties', () => {
  const original = JSON.parse(fixture('json3'));
  const output = JSON.parse(C.parse(fixture('json3')).render({0: '你好'}));
  assert.deepEqual(output.events[0], original.events[0]);
  assert.deepEqual(output.events[2].segs, original.events[2].segs);
  assert.equal(output.events[2].tStartMs, original.events[2].tStartMs);
  assert.equal(output.events[2].dDurationMs, original.events[2].dDurationMs);
  assert.equal(output.wpWinPositions[0].ahHorPos, 50);
  assert.equal(output.events[1].tStartMs, 1000); assert.equal(output.events[1].dDurationMs, 2500);
  assert.equal(output.events[1].wWinId, 1);
});
test('SRV3 retains pen and timing attributes while updating layout', () => {
  const input = fixture('srv3'), out = C.parse(input).render({0: '测试'});
  assert.equal(input.match(/<pen\b[^>]*>/)[0], out.match(/<pen\b[^>]*>/)[0]);
  assert.ok(out.includes('<p t="1000" d="2500" wp="0"'));
});
test('VTT keeps header, note, cue identifier, settings and CRLF', () => {
  const out = C.parse(fixture('vtt').replace(/\n/g, '\r\n')).render({1: '欢迎'});
  assert.ok(out.includes('Language: en\r\n')); assert.ok(out.includes('NOTE Synthetic'));
  assert.ok(out.includes('1\r\n00:00:01.000 --> 00:00:03.500 align:start position:10%'));
  assert.ok(out.includes('欢迎\r\nWelcome!')); assert.equal(/[^\r]\n/.test(out), false);
});
test('VTT final newline does not create a detached translated block', () => {
  const out = C.parse(fixture('vtt')).render({1: '欢迎'});
  assert.ok(out.includes('欢迎\nWelcome!')); assert.equal(C.parse(out).cues.length, 2);
});
for (const [name, body] of [
  ['invalid JSON', '{oops'], ['HTML error', '<html>error</html>'], ['binary', new Uint8Array([1,2])],
  ['empty body', ''], ['body limit', 'x'.repeat(4000001)], ['protobuf-like', '\u0000\u0001abc'],
  ['rolling JSON', JSON.stringify({events: [{aAppend: 1}]})],
  ['rolling XML', '<timedtext format="3"><body><p a="1" t="0" d="2">a</p></body></timedtext>'],
  ['DTD', '<!DOCTYPE x><transcript></transcript>'],
  ['mismatched XML', '<transcript><text start="0" dur="1">x</text></wrong>'],
  ['unsupported XML inline', '<transcript><text start="0" dur="1"><i>x</i></text></transcript>'],
  ['bad entity', '<transcript><text start="0" dur="1">&fake;</text></transcript>'],
  ['invalid uppercase XML entity', '<transcript><text start="0" dur="1">&AMP;</text></transcript>'],
  ['bad timing', 'WEBVTT\n\n00:00:06.000 --> 00:00:05.000\nx'],
  ['invalid JSON3 timing', JSON.stringify({events: [{tStartMs: -1, dDurationMs: 3, segs: [{utf8: 'x'}]}]})]
]) test(`${name}: original response passes through without API`, () => {
  const h = harness('translate', {body}); assert.deepEqual(h.results, [{}]); assert.equal(h.calls.length, 0);
});
test('URL allowlist rejects lookalike and unrelated endpoints', () => {
  for (const url of ['https://www.youtube.com.evil.invalid/api/timedtext', 'https://www.youtube.com/api/timedtextother', 'https://youtubei.googleapis.com/youtubei/v1/player', 'http://www.youtube.com/api/timedtext']) {
    assert.equal(C.URL_RE.test(url), false); assert.equal(harness('translate', {url}).calls.length, 0);
  }
  assert.equal(C.URL_RE.test('https://video.google.com/api/timedtext?x=1'), true);
});
test('non-200 responses pass through untouched', () => { assert.deepEqual(harness('translate', {status: 403}).results, [{}]); });
test('translation disabled by default with no local settings', () => { assert.equal(harness('translate', {args: null}).calls.length, 0); });
test('missing local key causes zero requests', () => {
  const h = harness('translate', {store: {'ytloon.deepseek.key': ''}}); assert.equal(h.calls.length, 0); assert.deepEqual(h.results, [{}]);
});
test('valid API result is merged; key and signed URL never appear in logs/cache/payload', () => {
  const h = harness(); assert.equal(h.calls.length, 1);
  const opt = h.calls[0].options, payload = JSON.parse(opt.body);
  assert.equal(opt.url, 'https://api.deepseek.com/chat/completions');
  assert.equal(opt.insecure, false); assert.equal(opt['auto-redirect'], false); assert.equal(opt['auto-cookie'], false);
  assert.equal(payload.response_format.type, 'json_object'); assert.equal(payload.thinking.type, 'disabled');
  assert.equal(payload.stream, false); assert.equal(opt.timeout, 12000);
  h.respond(); assert.equal(h.results.length, 1); assert.ok(h.results[0].body.includes('译文'));
  assert.ok(cacheText(h.store));
  for (const text of [h.logs.join(' '), cacheText(h.store), opt.body]) {
    assert.equal(text.includes('TEST_ONLY_NOT_A_REAL_CREDENTIAL'), false); assert.equal(text.includes('PRIVATE_SENTINEL'), false);
  }
});
test('plugin-setting key is used, saved for prewarm, and never logged', () => {
  const h = harness('translate', {store: {'ytloon.deepseek.key': ''}, args: {enabled: true, max_calls: 4, concurrency: 2, api_key: ' sk-PLUGIN_ONLY_TEST_KEY '}});
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].options.headers.Authorization, 'Bearer sk-PLUGIN_ONLY_TEST_KEY');
  assert.equal(h.store['ytloon.deepseek.key'], 'sk-PLUGIN_ONLY_TEST_KEY');
  h.respond();
  const logs = h.logs.join(' ');
  assert.ok(logs.includes('key=plugin')); assert.equal(logs.includes('PLUGIN_ONLY_TEST_KEY'), false);
  assert.equal(h.store['ytloon.pending.v1'].includes('PLUGIN_ONLY_TEST_KEY'), false);
});
test('changing the plugin-setting key clears the auth cooldown; an unchanged key keeps it', () => {
  const until = String(Date.now() + 300000), args = {enabled: true, max_calls: 4, concurrency: 2, api_key: 'sk-FIXED_PLUGIN_KEY'};
  assert.equal(harness('translate', {store: {'ytloon.cooldown.v1': until}, args}).calls.length, 1);
  const same = harness('translate', {store: {'ytloon.deepseek.key': 'sk-FIXED_PLUGIN_KEY', 'ytloon.cooldown.v1': until}, args});
  assert.equal(same.calls.length, 0); assert.ok(same.logs.some(s => s.includes('result=COOLDOWN')));
});
test('plugin-setting key overrides the stored key; empty setting falls back to it', () => {
  const a = harness('translate', {args: {enabled: true, max_calls: 4, concurrency: 2, api_key: 'sk-NEW_PLUGIN_KEY'}});
  assert.equal(a.calls[0].options.headers.Authorization, 'Bearer sk-NEW_PLUGIN_KEY');
  const b = harness('translate', {args: {enabled: true, max_calls: 4, concurrency: 2, api_key: ''}});
  assert.equal(b.calls[0].options.headers.Authorization, 'Bearer TEST_ONLY_NOT_A_REAL_CREDENTIAL');
  b.respond(); assert.ok(b.logs.some(s => s.includes('key=local')));
});
test('malformed plugin-setting key causes zero requests and is not logged or saved', () => {
  const h = harness('translate', {args: {enabled: true, max_calls: 4, concurrency: 2, api_key: 'sk-BAD KEY_SENTINEL'}});
  assert.equal(h.calls.length, 0); assert.deepEqual(h.results, [{}]);
  assert.ok(h.logs.some(s => s.includes('result=BAD_PLUGIN_KEY')));
  assert.equal(h.logs.join(' ').includes('KEY_SENTINEL'), false);
  assert.equal(h.store['ytloon.deepseek.key'], 'TEST_ONLY_NOT_A_REAL_CREDENTIAL');
});
test('translate plugin exposes an empty Key setting and passes it to the script', () => {
  const plugin = fs.readFileSync(path.join(root, 'plugins/YouTube-translate.plugin'), 'utf8');
  assert.ok(plugin.includes('api_key = input,"",type=string')); assert.ok(plugin.includes('${api_key}, ${thinking}, ${thinking_effort}}'));
});
test('cached replay requires zero HTTP requests even after key is removed', () => {
  const a = harness(); a.respond();
  const b = harness('translate', {store: Object.assign({}, a.store, {'ytloon.deepseek.key': ''})});
  assert.equal(b.calls.length, 0); assert.ok(b.results[0].body.includes('译文'));
});
test('expired cache, model, target and source changes each miss cache', () => {
  const a = harness(); a.respond();
  const expired = {...JSON.parse(a.store[SHARD_KEY]), e: 1};
  assert.equal(harness('translate', {store: {...a.store, [SHARD_KEY]: JSON.stringify(expired)}}).calls.length, 1);
  for (const args of [{enabled:true, model:'different-model'}, {enabled:true, target:'ja'}]) assert.equal(harness('translate', {store:a.store, args}).calls.length, 1);
  assert.equal(harness('translate', {store:a.store, url:requestURL.replace('lang=en', 'lang=ja')}).calls.length, 1);
});
test('cache corruption recovers; storage failure still returns valid translated subtitles', () => {
  const h = harness('translate', {store:{[SHARD_KEY]:'broken','ytloon.index.v2':'broken'}, storageFails:true}); h.respond();
  assert.ok(h.results[0].body.includes('译文')); assert.ok(h.logs.some(x => x.includes('cache_write_failed')));
});
for (const status of [401,403,429,400,402,422,302]) test(`HTTP ${status} falls back without retry and starts classified cooldown`, () => {
  const h = harness(); h.calls[0].cb(null, {status}, 'PRIVATE_SERVER_BODY');
  assert.deepEqual(h.results, [{}]); assert.ok(Number(h.store['ytloon.cooldown.v1']) > Date.now());
  assert.equal(harness('translate', {store:h.store}).calls.length, 0);
  assert.equal(h.logs.join(' ').includes('PRIVATE_SERVER_BODY'), false);
  assert.equal(Number(h.store['ytloon.cooldown.v1']) - h.now(), [401,403].includes(status) ? 300000 : 60000);
  h.advance(1000); assert.equal(h.calls.length, 1);
});
test('network error and synchronous HTTP throw each finish once', () => {
  const h = harness(); h.calls[0].cb('PRIVATE_SENTINEL', null, null); assert.deepEqual(h.results,[{}]);
  const b = harness('translate', {throwHTTP:true}); assert.deepEqual(b.results,[{}]);
  assert.equal(h.logs.join(' ').includes('PRIVATE_SENTINEL'), false);
});
for (const [name, transform] of [
  ['invalid outer JSON', () => 'not json'],
  ['truncated finish reason', x => { x.choices[0].finish_reason = 'length'; return x; }],
  ['empty result', x => { x.choices[0].message.content = ''; return x; }],
  ['missing id', (x,input) => { x.choices[0].message.content = JSON.stringify({translations:input.slice(1).map(c=>({id:c.id,text:'one'}))}); return x; }],
  ['duplicate id', x => { x.choices[0].message.content = '{"translations":[{"id":0,"text":"one"},{"id":0,"text":"two"}]}'; return x; }],
  ['unknown id', x => { x.choices[0].message.content = '{"translations":[{"id":0,"text":"one"},{"id":9,"text":"two"}]}'; return x; }]
]) test(`${name}: rejects whole batch, no bad cache`, () => {
  const h = harness(); h.respond(0, transform);
  for (let i=1; i<h.calls.length; i++) h.respond(i,transform);
  assert.deepEqual(h.results,[{}]); assert.equal(cacheText(h.store),undefined);
  assert.equal(h.store['ytloon.cooldown.v1'], undefined); assert.ok(h.calls.length <= 3);
  assert.equal(harness('translate', {store:h.store}).calls.length, 1);
});
test('global deadline ignores late and duplicate callbacks; done exactly once', () => {
  const h = harness(); h.deadline(); h.respond(); h.respond(); assert.deepEqual(h.results,[{}]); assert.equal(cacheText(h.store),undefined);
});
test('identical source cue is translated once then mapped to all IDs', () => {
  const body = JSON.stringify({events:[0,1].map(i=>({tStartMs:i*1000,dDurationMs:900,segs:[{utf8:'same'}]}))});
  const h = harness('translate',{body});
  assert.equal(JSON.parse(JSON.parse(h.calls[0].options.body).messages[1].content).subtitles.length,1);
  h.respond(); assert.equal((h.results[0].body.match(/译文/g)||[]).length,2);
});
test('bounded requests: max two active and four total, remainder stays original', () => {
  const body = JSON.stringify({events:Array.from({length:150},(_,i)=>({tStartMs:i*1000,dDurationMs:900,segs:[{utf8:`cue ${i}`}]}))});
  const h = harness('translate',{body}); assert.equal(h.calls.length,2);
  h.respond(0); assert.equal(h.calls.length,3); h.respond(1); assert.equal(h.calls.length,4);
  h.respond(2); h.respond(3); assert.equal(h.results.length,1); assert.equal(h.calls.length,4);
  const events=JSON.parse(h.results[0].body).events;
  assert.equal(events.filter(e=>e.segs[0].utf8.includes('译文')).length,96);
  assert.equal(events[149].segs[0].utf8,'cue 149');
});
test('partial success survives a second batch failure', () => {
  const body = JSON.stringify({events:Array.from({length:30},(_,i)=>({tStartMs:i*1000,dDurationMs:900,segs:[{utf8:`cue ${i}`}]}))});
  const h = harness('translate',{body}); h.respond(0); h.calls[1].cb(null,{status:429},'');
  assert.ok(h.results[0].body.includes('译文')); assert.equal(JSON.parse(h.results[0].body).events[29].segs[0].utf8,'cue 29');
});
test('header adjustment removes stale metadata and preserves Content-Type', () => {
  assert.deepEqual(C.headers({'content-length':'1','CONTENT-ENCODING':'gzip',ETag:'x','Content-Type':'text/vtt','Cache-Control':'public',Server:'test'}),{'Content-Type':'text/vtt',Server:'test','Cache-Control':'no-store'});
});
test('UTF8 cache size counts Chinese and emoji correctly', () => { assert.equal(C.utf8size('a中😀'),Buffer.byteLength('a中😀')); });
test('cache shards are evicted oldest first by total bytes and shard count; current track stays', () => {
  const now = Date.now(), store = {}, index = {m:1, s:{}};
  for (let i = 0; i < 8; i++) { index.s['old'+i] = [now+100000+i, 1048576]; store['ytloon.shard.v2.old'+i] = 'x'; }
  store['ytloon.index.v2'] = JSON.stringify(index);
  const h = harness('translate',{store}); h.respond();
  const saved = JSON.parse(h.store['ytloon.index.v2']), ids = Object.keys(saved.s);
  assert.ok(ids.includes('vsynthetic')); assert.ok(ids.reduce((n,id)=>n+saved.s[id][1],0) <= 6291456);
  assert.equal(h.store['ytloon.shard.v2.old0'], undefined); assert.equal(h.store['ytloon.shard.v2.old7'], 'x');
  for (const id of Object.keys(index.s)) assert.equal(ids.includes(id), h.store['ytloon.shard.v2.'+id] === 'x');
  const many = {m:1, s:{}}; for (let i = 0; i < 450; i++) many.s['t'+i] = [now+100000+i, 10];
  const b = harness('translate',{store:{'ytloon.index.v2':JSON.stringify(many)}}); b.respond();
  assert.equal(Object.keys(JSON.parse(b.store['ytloon.index.v2']).s).length, 400);
});
test('expired shards are removed from storage when the index is updated', () => {
  const store = {'ytloon.index.v2':JSON.stringify({m:1,s:{gone:[1,100]}}), 'ytloon.shard.v2.gone':'x'};
  const h = harness('translate',{store}); h.respond();
  assert.equal(h.store['ytloon.shard.v2.gone'], undefined); assert.equal(JSON.parse(h.store['ytloon.index.v2']).s.gone, undefined);
});
test('cache merges fresh concurrent entries at completion', () => {
  const h=harness(); h.store[SHARD_KEY]=JSON.stringify({e:Date.now()+10000,t:{parallel:'其他'}});
  h.respond(); assert.equal(JSON.parse(h.store[SHARD_KEY]).t.parallel,'其他');
});
test('legacy single-key cache is deleted without being read; key and settings remain', () => {
  let touched = false; const store = {'ytloon.deepseek.key':'TEST_ONLY_NOT_A_REAL_CREDENTIAL','ytloon.settings.v1':'{}'};
  Object.defineProperty(store, 'ytloon.cache.v1', {get(){ touched = true; return '[]'; }, enumerable:true, configurable:true});
  const h = harness('translate',{shared:store}); h.respond();
  assert.equal(touched, false); assert.equal(Object.prototype.hasOwnProperty.call(h.store,'ytloon.cache.v1'), false);
  assert.ok(h.store['ytloon.deepseek.key']); assert.ok(h.store['ytloon.settings.v1']); assert.equal(JSON.parse(h.store['ytloon.index.v2']).m, 1);
});
test('each video gets its own shard and never reads another video shard', () => {
  const a = harness(); a.respond();
  const reads = [], store = new Proxy({...a.store}, {get(t,k){ if (typeof k==='string') reads.push(k); return t[k]; }});
  const b = harness('translate',{shared:store, url:requestURL.replace('v=synthetic','v=otherVideo1')});
  assert.equal(b.calls.length,1); assert.equal(reads.includes(SHARD_KEY), false);
  b.respond(); assert.ok(store['ytloon.shard.v2.votherVideo1']); assert.ok(store[SHARD_KEY]);
  const noID = harness('translate',{url:requestURL.replace('v=synthetic&','')}); noID.respond();
  assert.ok(Object.keys(noID.store).some(k=>/^ytloon\.shard\.v2\.h[0-9a-z]+$/.test(k)));
});
test('duplicate request for a track in progress waits for the peer instead of translating again', () => {
  const a = harness(); assert.equal(a.calls.length,1);
  const b = harness('translate',{shared:a.store}); assert.equal(b.calls.length,0);
  a.respond(); b.advance(1000);
  assert.equal(b.calls.length,0); assert.ok(b.results[0].body.includes('译文'));
  assert.ok(b.logs.some(s=>s.includes('result=COMPLETE')&&/waited_ms=[1-9]/.test(s)));
  assert.equal(a.store['ytloon.lock.v2.vsynthetic'], undefined);
});
test('waiting request translates the remainder when the peer stops early, and ignores stale locks', () => {
  const store = {'ytloon.deepseek.key':'TEST_ONLY_NOT_A_REAL_CREDENTIAL','ytloon.lock.v2.vsynthetic':String(Date.now()+3000)+':peer'};
  const b = harness('translate',{shared:store}); assert.equal(b.calls.length,0);
  b.advance(3000); assert.equal(b.calls.length,1); b.respond(); assert.ok(b.results[0].body.includes('译文'));
  const stale = harness('translate',{store:{'ytloon.lock.v2.vsynthetic':'1:dead'}}); assert.equal(stale.calls.length,1);
});
test('waiting request returns peer checkpoints at its own deadline', () => {
  const a = harness('translate',{body:manyCues(200),args:{enabled:true}});
  const b = harness('translate',{shared:a.store,body:manyCues(200),args:{enabled:true}}); assert.equal(b.calls.length,0);
  for (let i=0;i<4;i++) a.respond(i);
  b.advance(22000); const events = JSON.parse(b.results[0].body).events;
  assert.equal(events.filter(e=>e.segs[0].utf8.includes('译文')).length,96); assert.equal(b.calls.length,0);
  assert.ok(b.logs.some(s=>s.includes('result=PEER_PARTIAL')||s.includes('result=DEADLINE')));
});
test('repeated identical request does not rewrite the pending snapshot', () => {
  const h = harness('translate',{body:manyCues(30),noClearTimeout:true}); h.deadline();
  const marked = {...JSON.parse(h.store['ytloon.pending.v1']), marker:1};
  h.store['ytloon.pending.v1'] = JSON.stringify(marked);
  const again = harness('translate',{body:manyCues(30),store:h.store}); again.deadline();
  assert.equal(JSON.parse(again.store['ytloon.pending.v1']).marker, 1);
  const other = harness('translate',{body:manyCues(31),store:h.store}); other.deadline();
  assert.equal(JSON.parse(other.store['ytloon.pending.v1']).marker, undefined);
});
test('API reordered IDs map to correct cues', () => {
  const h=harness(); h.respond(0,(x)=>{const content=JSON.parse(x.choices[0].message.content); content.translations.reverse(); x.choices[0].message.content=JSON.stringify(content); return x;});
  assert.ok(JSON.parse(h.results[0].body).events[1].segs[0].utf8.startsWith('译文 0\n'));
});
test('API translations are escaped for XML and VTT', () => {
  for (const format of ['srv3','srv1','vtt']) {
    const h=harness('translate',{body:fixture(format)});
    h.respond(0,(x,input)=>{x.choices[0].message.content=JSON.stringify({translations:input.map(c=>({id:c.id,text:'<script> & 文'}))});return x;});
    assert.ok(h.results[0].body.includes('&lt;script&gt; &amp; 文')); assert.equal(h.results[0].body.includes('<script>'),false);
  }
});
test('new config overrides local defaults and legacy query string is parsed', () => {
  const h=harness('translate',{args:'enabled=true&target=ja&model=deepseek-flash'});
  assert.ok(JSON.parse(h.calls[0].options.body).messages[0].content.includes('into ja'));
  assert.equal(harness('translate',{args:{enabled:false},store:{'ytloon.settings.v1':'{"enabled":true}'}}).calls.length,0);
});
test('overlong cues stay original without an API request', () => {
  const body=JSON.stringify({events:[{tStartMs:0,dDurationMs:1000,segs:[{utf8:'a'.repeat(801)}]}]});
  const h=harness('translate',{body}); assert.equal(h.calls.length,0); assert.deepEqual(h.results,[{}]);
});
test('JSON3 centers left/right windows and preserves vertical placement, rows and styles', () => {
  const input=JSON.parse(fixture('json3'));
  input.wpWinPositions=[{apPoint:6,ahHorPos:20,avVerPos:90,rcRows:3},{apPoint:2,ahHorPos:80,avVerPos:8}];
  input.wsWinStyles=[{juJustifCode:0,mhModeHint:1},{juJustifCode:1,sdScrollDir:3}];
  input.events[1].wpWinPosId=1; input.events[1].wsWinStyleId=1;
  const out=JSON.parse(C.parse(JSON.stringify(input)).render({0:'中文'}));
  assert.deepEqual(out.wpWinPositions,[{apPoint:7,ahHorPos:50,avVerPos:90,rcRows:3},{apPoint:1,ahHorPos:50,avVerPos:8}]);
  assert.equal(out.wsWinStyles[0].juJustifCode,2); assert.equal(out.wsWinStyles[1].juJustifCode,2);
  assert.equal(out.wsWinStyles[0].mhModeHint,1); assert.equal(out.wsWinStyles[1].sdScrollDir,3);
  assert.equal(out.events[1].wpWinPosId,1); assert.equal(out.events[1].wsWinStyleId,1);
  assert.equal(out.events[1].segs[0].utf8,'中文\nHello world & friends.');
});
test('JSON3 missing layout arrays receive referenced centered defaults', () => {
  const input={events:[{tStartMs:10,dDurationMs:2000,segs:[{utf8:'Original'}]}]};
  const out=JSON.parse(C.parse(JSON.stringify(input)).render({0:'中文'}));
  const e=out.events[0], p=out.wpWinPositions[e.wpWinPosId], s=out.wsWinStyles[e.wsWinStyleId];
  assert.equal(p.apPoint,7); assert.equal(p.ahHorPos,50); assert.equal(s.juJustifCode,2);
  assert.equal(e.tStartMs,10); assert.equal(e.dDurationMs,2000);
});
test('JSON3 cues inherit the correct parent window instead of moving to default window', () => {
  const input={wpWinPositions:[{apPoint:6,avVerPos:95},{apPoint:2,avVerPos:5}],wsWinStyles:[{},{juJustifCode:1}],events:[
    {id:8,tStartMs:0,wpWinPosId:1,wsWinStyleId:1},
    {wWinId:8,tStartMs:100,dDurationMs:1000,segs:[{utf8:'Original'}]}
  ]};
  const out=JSON.parse(C.parse(JSON.stringify(input)).render({0:'中文'}));
  assert.equal(out.events[1].wpWinPosId,1); assert.equal(out.events[1].wsWinStyleId,1);
  assert.equal(out.wpWinPositions[1].avVerPos,5); assert.equal(out.wpWinPositions[1].apPoint,1);
});
test('SRV3 centers existing layouts and supplies referenced defaults without ID collisions', () => {
  const body='<timedtext format="3"><head><wp id="0" ap="6" ah="20" av="90"/><ws id="0" ju="0" pd="0"/></head><body><p t="100" d="2000" wp="0" ws="0">Original</p><p t="3000" d="1000">Other</p></body></timedtext>';
  const out=C.parse(body).render({0:'中文'});
  assert.equal(C.parse(out).cues[0].text,'中文\nOriginal');
  const existingPos=out.match(/<wp id="0"[^>]*>/)[0], existingStyle=out.match(/<ws id="0"[^>]*>/)[0];
  assert.ok(existingPos.includes('ap="7"')); assert.ok(existingPos.includes('ah="50"')); assert.ok(existingPos.includes('av="90"'));
  assert.ok(existingStyle.includes('ju="2"')); assert.ok(existingStyle.includes('pd="0"'));
  assert.ok(out.includes('<p t="3000" d="1000" wp="1" ws="1">Other</p>'));
  assert.equal((out.match(/<wp id="0"/g)||[]).length,1);
});
test('SRV3 absent or self-closing head is expanded into a valid centered document', () => {
  for (const head of ['','<head/>','<head></head>']) {
    const out=C.parse('<timedtext format="3">'+head+'<body><p t="0" d="1000">Original</p></body></timedtext>').render({0:'中文'});
    assert.equal(C.parse(out).cues.length,1); assert.ok(out.includes('ju="2"')); assert.ok(out.includes('ah="50"'));
    assert.equal((out.match(/<head>/g)||[]).length,1);
  }
});
test('VTT translated cue centers and removes conflicting region while preserving timestamps and markup', () => {
  const input='WEBVTT\n\nlabel\n00:00:01.000 --> 00:00:02.000 align:start position:10% size:30% region:left line:90%\n<c.yellow>Original</c>\n';
  const out=C.parse(input).render({0:'中文'});
  assert.ok(out.includes('label\n00:00:01.000 --> 00:00:02.000 line:90% align:center position:50%,center size:100%'));
  assert.ok(out.includes('\n中文\n<c.yellow>Original</c>'));
  assert.equal(out.includes('region:left'),false); assert.equal(out.includes('align:start'),false);
});
test('empty translation map keeps every original format byte-for-byte', () => {
  for (const f of ['json3','srv3','srv1','vtt']) assert.equal(C.parse(fixture(f)).render({}),fixture(f));
});
test('Loon runtime without clearTimeout still returns once and ignores its late timer', () => {
  const h=harness('translate',{noClearTimeout:true}); h.respond(); h.deadline();
  assert.equal(h.results.length,1); assert.ok(h.results[0].body.includes('译文'));
});

const manyCues = (n = 100) => JSON.stringify({events:Array.from({length:n},(_,i)=>({
  tStartMs:i*1000, dDurationMs:900, segs:[{utf8:'cue '+i}]
}))});
const httpFailure = (h, i, status = 503, headers = {}) => h.calls[i].cb(null, {status, headers}, 'PRIVATE_SERVER_BODY');

for (const status of [500,502,503,504]) test('HTTP '+status+' retries once after backoff then caches success', () => {
  const h = harness();
  httpFailure(h,0,status); assert.equal(h.results.length,0); assert.equal(h.store['ytloon.cooldown.v1'],undefined);
  h.advance(749); assert.equal(h.calls.length,1);
  h.advance(1); assert.equal(h.calls.length,2); assert.equal(h.calls[0].options.body,h.calls[1].options.body);
  h.respond(1); assert.ok(h.results[0].body.includes('译文')); assert.ok(cacheText(h.store));
  assert.ok(h.logs.some(x=>x.includes('api_error=HTTP_SERVER status='+status) && x.includes('retry_in_ms=750')));
  assert.equal(h.store['ytloon.cooldown.v1'],undefined);
});

for (const error of ['ETIMEDOUT PRIVATE_SENTINEL', {code:-1001, message:'PRIVATE_SENTINEL'},
  'The network connection was lost.', {code:'ECONNRESET',message:'PRIVATE_SENTINEL'}, 'EAI_AGAIN']) {
  test('temporary network error gets bounded retry: '+(typeof error==='string'?error.split(' ')[0]:error.code), () => {
    const h=harness(); h.calls[0].cb(error,null,null); h.advance(750);
    assert.equal(h.calls.length,2); h.respond(1); assert.equal(h.results.length,1);
    assert.equal(h.logs.join(' ').includes('PRIVATE_SENTINEL'),false);
  });
}

test('exhausted transient retry writes only 10s cooldown and blocks subsequent responses', () => {
  const h=harness(); httpFailure(h,0); h.advance(750); httpFailure(h,1);
  assert.deepEqual(h.results,[{}]); assert.equal(Number(h.store['ytloon.cooldown.v1'])-h.now(),10000);
  assert.equal(harness('translate',{store:h.store}).calls.length,0);
  h.deadline(); h.respond(1); assert.equal(h.calls.length,2); assert.equal(h.results.length,1);
});

test('unknown network error and TLS errors do not blindly retry', () => {
  for (const error of ['PRIVATE_SENTINEL', {code:'CERT_HAS_EXPIRED',message:'PRIVATE_SENTINEL'}]) {
    const h=harness(); h.calls[0].cb(error,null,null); h.advance(750);
    assert.deepEqual(h.results,[{}]); assert.equal(h.calls.length,1);
    assert.ok(h.logs.some(x=>x.includes('api_error=NETWORK status=0')));
    assert.equal(Number(h.store['ytloon.cooldown.v1'])-h.epoch,10000);
  }
});

test('HTTP auth/rate-limit status wins over a simultaneous network error', () => {
  for (const status of [401,403,429]) {
    const h=harness(); h.calls[0].cb('ETIMEDOUT PRIVATE_SENTINEL',{status},'PRIVATE_SERVER_BODY');
    assert.deepEqual(h.results,[{}]); assert.equal(h.calls.length,1);
    assert.ok(h.logs[0].includes('status='+status));
  }
});

test('Retry-After supports case-insensitive seconds/date, defaults and bounded cooldown', () => {
  for (const [value,expected] of [['120',120000],['99999999',300000],['0',60000],['PRIVATE_SENTINEL',60000]]) {
    const h=harness(); httpFailure(h,0,429,{'rEtRy-AfTeR':value});
    assert.equal(Number(h.store['ytloon.cooldown.v1'])-h.now(),expected);
    assert.equal(h.logs.join(' ').includes('PRIVATE_SENTINEL'),false);
  }
  const h=harness(), date=new Date(h.now()+180000).toUTCString();
  httpFailure(h,0,429,{'Retry-After':date});
  assert.equal(Number(h.store['ytloon.cooldown.v1']),Date.parse(date));
});

test('parallel transient failure and success cannot shorten or clear auth cooldown', () => {
  const h=harness('translate',{body:manyCues()});
  httpFailure(h,0,401); const until=h.store['ytloon.cooldown.v1'];
  httpFailure(h,1,503); assert.equal(h.store['ytloon.cooldown.v1'],until);
  assert.equal(h.calls.length,2); assert.deepEqual(h.results,[{}]);
  const b=harness('translate',{body:manyCues(30)});
  httpFailure(b,0,403); b.respond(1);
  assert.ok(b.results[0].body.includes('译文')); assert.ok(b.store['ytloon.cooldown.v1']);
});

test('pending retry is suppressed by another batch auth failure, even without clearTimeout', () => {
  const h=harness('translate',{body:manyCues(),noClearTimeout:true});
  httpFailure(h,0); httpFailure(h,1,401); const until=h.store['ytloon.cooldown.v1'];
  h.advance(750); assert.equal(h.calls.length,2); assert.deepEqual(h.results,[{}]);
  assert.equal(h.store['ytloon.cooldown.v1'],until); h.deadline(); assert.equal(h.results.length,1);
});

test('retry rechecks cooldown written by another script execution', () => {
  const h=harness(); httpFailure(h,0);
  const until=String(h.now()+300000); h.store['ytloon.cooldown.v1']=until;
  h.advance(750); assert.equal(h.calls.length,1); assert.deepEqual(h.results,[{}]);
  assert.equal(h.store['ytloon.cooldown.v1'],until);
});

test('two simultaneous retries reserve slots: at most two active and four HTTP calls total', () => {
  const h=harness('translate',{body:manyCues()});
  httpFailure(h,0); httpFailure(h,1); h.advance(750);
  assert.equal(h.calls.length,4); h.respond(2); h.respond(3);
  assert.equal(h.calls.length,4); assert.equal(h.results.length,1);
  assert.equal(JSON.parse(h.results[0].body).events.filter(e=>e.segs[0].utf8.includes('译文')).length,48);
});

test('request cap prevents retry after all four calls have been spent', () => {
  const h=harness('translate',{body:manyCues()});
  h.respond(0); h.respond(1); httpFailure(h,2); h.respond(3);
  h.advance(750); assert.equal(h.calls.length,4); assert.equal(h.results.length,1);
  assert.equal(Number(h.store['ytloon.cooldown.v1'])-h.epoch,10000);
});

test('JSON validation failure continues queued batches without global cooldown', () => {
  const h=harness('translate',{body:manyCues()});
  h.respond(0,()=>'{PRIVATE_SENTINEL'); assert.equal(h.calls.length,3);
  h.respond(1); h.respond(2); h.respond(3);
  assert.equal(h.calls.length,4); assert.equal(h.store['ytloon.cooldown.v1'],undefined);
  const events=JSON.parse(h.results[0].body).events;
  assert.equal(events[0].segs[0].utf8,'cue 0'); assert.ok(events[24].segs[0].utf8.includes('译文'));
  assert.ok(h.logs.some(x=>x.includes('result=API_FALLBACK')));
});

for (const [code, transform] of [
  ['API_JSON_OUTER',()=>'{PRIVATE_SENTINEL'],
  ['API_SCHEMA',()=>null],
  ['API_SCHEMA',()=>({choices:[]})],
  ['API_SCHEMA',x=>{x.choices[0].message.content='null';return x;}],
  ['API_JSON_INNER',x=>{x.choices[0].message.content='{PRIVATE_SENTINEL';return x;}],
  ['API_FINISH_LENGTH',x=>{x.choices[0].finish_reason='length';return x;}],
  ['API_FINISH_FILTER',x=>{x.choices[0].finish_reason='content_filter';return x;}],
  ['API_FINISH_OTHER',x=>{x.choices[0].finish_reason='PRIVATE_SENTINEL';return x;}],
  ['API_BODY_LIMIT',()=> 'x'.repeat(100001)]
]) test('safe actionable validator classification: '+code, () => {
  const h=harness(); h.respond(0,transform);
  for (let i=1; i<h.calls.length; i++) h.respond(i,transform);
  assert.ok(h.logs.some(x=>x.includes('api_error='+code+' status=200')));
  assert.equal(h.logs.join(' ').includes('PRIVATE_SENTINEL'),false);
  assert.equal(cacheText(h.store),undefined); assert.equal(h.store['ytloon.cooldown.v1'],undefined);
  assert.deepEqual(h.results,[{}]); assert.ok(h.calls.length<=3);
});

test('timeout retry fits remaining time, with 500ms margin inside the 22s deadline', () => {
  const h=harness(); h.advance(12000); h.calls[0].cb('timeout',null,null);
  h.advance(750); assert.equal(h.calls.length,2); assert.equal(h.calls[1].options.timeout,8750);
  h.advance(8000); h.respond(1); assert.ok(h.results[0].body.includes('译文'));
  assert.ok(h.now()-h.epoch < 22000);
});

test('insufficient time skips retry and new batches without discarding active success', () => {
  const h=harness(); h.advance(18000); httpFailure(h,0);
  assert.equal(h.calls.length,1); assert.deepEqual(h.results,[{}]);
  const b=harness('translate',{body:manyCues()});
  b.advance(18000); b.respond(0); assert.equal(b.results.length,0); assert.equal(b.calls.length,2);
  b.respond(1); assert.equal(b.results.length,1); assert.ok(b.results[0].body.includes('译文'));
});

test('late timer scheduling cannot start a retry with too little time', () => {
  const h=harness(); httpFailure(h,0);
  const retry=[...h.timers.values()].find(t=>t.at-h.epoch===750);
  h.elapse(18000); retry.fn();
  assert.equal(h.calls.length,1); assert.deepEqual(h.results,[{}]);
});

test('missing HTTP callback returns partial success at 22s, ignores late/duplicate callback', () => {
  const h=harness('translate',{body:manyCues(30),noClearTimeout:true});
  h.respond(0); h.advance(21999); assert.equal(h.results.length,0);
  h.advance(1); assert.ok(h.results[0].body.includes('译文'));
  const saved=cacheText(h.store); h.respond(1); h.respond(0);
  assert.equal(cacheText(h.store),saved); assert.equal(h.results.length,1);
  assert.ok(h.logs.some(x=>x.includes('result=DEADLINE')));
});

test('callback after absolute deadline is ignored even before timer has fired', () => {
  const h=harness(); h.elapse(22000); h.respond();
  assert.deepEqual(h.results,[{}]); assert.equal(cacheText(h.store),undefined);
});

test('success in the final processing margin is preserved before the absolute deadline', () => {
  const h=harness(); h.elapse(21600); h.respond();
  assert.ok(h.results[0].body.includes('译文')); assert.equal(h.results.length,1);
});

test('duplicate callbacks during backoff cannot schedule another retry or mutate cache', () => {
  const h=harness(); httpFailure(h,0); httpFailure(h,0); h.respond(0);
  h.advance(750); assert.equal(h.calls.length,2); h.respond(1);
  assert.equal(h.results.length,1); assert.ok(h.results[0].body.includes('译文'));
});

test('diagnostics never include key, Authorization, subtitle text, signed URL or response body', () => {
  const body=JSON.stringify({events:[{tStartMs:0,dDurationMs:1000,segs:[{utf8:'PRIVATE_SUBTITLE'}]}]});
  const h=harness('translate',{body});
  h.calls[0].cb({code:'ETIMEDOUT',message:'Authorization Bearer TEST_ONLY_NOT_A_REAL_CREDENTIAL PRIVATE_SUBTITLE PRIVATE_SENTINEL'},null,null);
  h.advance(750); httpFailure(h,1,503);
  const logs=h.logs.join(' ');
  for (const secret of ['Authorization','TEST_ONLY_NOT_A_REAL_CREDENTIAL','PRIVATE_SUBTITLE','PRIVATE_SENTINEL','PRIVATE_SERVER_BODY']) assert.equal(logs.includes(secret),false);
});

const innerFailure = x => { x.choices[0].message.content='{PRIVATE_SENTINEL'; return x; };
const inputOf = call => JSON.parse(JSON.parse(call.options.body).messages[1].content).subtitles;
for (const [code,change] of [
  ['API_JSON_INNER',innerFailure],
  ['API_SCHEMA',x=>{x.choices[0].message.content='{"translations":[]}';return x;}],
  ['API_FINISH_LENGTH',x=>{x.choices[0].finish_reason='length';return x;}]
]) test(code+' splits once and caches validated child replies',()=>{
  const h=harness('translate',{body:manyCues(24)});
  h.respond(0,change); assert.equal(h.calls.length,3);
  assert.equal(inputOf(h.calls[1]).length,12); assert.equal(inputOf(h.calls[2]).length,12);
  assert.deepEqual(inputOf(h.calls[1]).concat(inputOf(h.calls[2])),inputOf(h.calls[0]));
  assert.equal(cacheText(h.store),undefined);
  h.respond(1); h.respond(2);
  assert.equal(cacheCount(h.store),24);
  assert.ok(h.logs.some(s=>s.includes('action=split')&&s.includes('cues=24')));
  assert.equal(h.results.length,1);
});
test('failed child cannot split again; valid sibling survives',()=>{
  const h=harness(); h.respond(0,innerFailure); h.respond(1,innerFailure); h.respond(2);
  assert.equal(h.calls.length,3); assert.equal(h.results.length,1);
  assert.equal(cacheCount(h.store),1);
  assert.deepEqual(JSON.parse(h.results[0].body).events[1].segs,JSON.parse(fixture('json3')).events[1].segs);
});
test('single cue retries validation once after backoff',()=>{
  const h=harness('translate',{body:manyCues(1)}); h.respond(0,innerFailure);
  h.advance(749); assert.equal(h.calls.length,1); h.advance(1); h.respond(1);
  assert.equal(h.calls.length,2); assert.ok(h.results[0].body.includes('译文'));
  const b=harness('translate',{body:manyCues(1)}); b.respond(0,innerFailure); b.advance(750); b.respond(1,innerFailure);
  assert.deepEqual(b.results,[{}]); assert.equal(b.calls.length,2);
});
test('parallel malformed batches and late recovery respect budget/deadline',()=>{
  const h=harness('translate',{body:manyCues(100)});
  h.respond(0,innerFailure); h.respond(1,innerFailure);
  assert.equal(h.calls.length,4); h.respond(2); h.respond(3);
  assert.equal(h.calls.length,4); assert.equal(h.results.length,1);
  const b=harness(); b.elapse(18000); b.respond(0,innerFailure);
  assert.equal(b.calls.length,1); assert.deepEqual(b.results,[{}]);
});
test('auth during split stops queued child',()=>{
  const h=harness('translate',{body:manyCues(100)}); h.respond(0,innerFailure);
  httpFailure(h,1,401); h.respond(2); assert.equal(h.calls.length,3);
  assert.equal(h.results.length,1); assert.ok(h.results[0].body.includes('译文'));
});
test('repeat request advances past the first 96 cached cues',()=>{
  const h=harness('translate',{body:manyCues(150)}); for(let i=0;i<h.calls.length;i++) h.respond(i);
  const b=harness('translate',{body:manyCues(150),store:h.store});
  assert.equal(inputOf(b.calls[0])[0].id,96);
  for(let i=0;i<b.calls.length;i++) b.respond(i);
  assert.ok(JSON.parse(b.results[0].body).events[149].segs[0].utf8.includes('译文'));
});
test('remote subscriptions use configured branch and bundles match source',()=>{
  const config=require('../subscription.json');
  for(const mode of ['translate']) {
    const script=fs.readFileSync(path.join(root,'dist','yt-'+mode+'.js'),'utf8');
    assert.ok(script.endsWith(fs.readFileSync(path.join(root,'src/'+mode+'.js'),'utf8').replace(/__YTLOON_VERSION__/g, require('../package.json').version)));
    assert.ok(script.includes(fs.readFileSync(path.join(root,'src/core.js'),'utf8')));
    for(const legacy of ['']) {
      const plugin=fs.readFileSync(path.join(root,'plugins','YouTube-'+mode+legacy+'.plugin'),'utf8');
      assert.ok(plugin.includes('https://raw.githubusercontent.com/'+config.repository+'/'+config.ref+'/dist/yt-'+mode+'.js'));
    }
  }
});

function completeWaves(h, delay=8000) {
  let next=0, maxActive=0;
  while(!h.results.length) {
    const end=h.calls.length; maxActive=Math.max(maxActive,end-next);
    if(end===next) {h.advance(delay);continue;}
    h.advance(delay);
    for(;next<end;next++) h.respond(next);
  }
  return maxActive;
}
test('default full-track mode translates 2400 cues with fast replies, including final cue',()=>{
  const h=harness('translate',{body:manyCues(2400),args:{enabled:true}});
  assert.equal(h.calls.length,8);
  for(let i=0;i<h.calls.length;i++) h.respond(i);
  assert.equal(h.calls.length,100); assert.equal(h.results.length,1);
  assert.ok(JSON.parse(h.results[0].body).events[2399].segs[0].utf8.includes('译文'));
  assert.equal(cacheCount(h.store),2400);
  assert.ok(h.logs.some(s=>s.includes('result=COMPLETE ')));
});
test('slow long track resumes in manual prewarm and subsequent response is fully cached',()=>{
  const body=manyCues(2400), h=harness('translate',{body,args:{enabled:true}});
  assert.equal(completeWaves(h),8);
  assert.ok(h.logs.some(s=>s.includes('result=DEADLINE')));
  assert.ok(cacheCount(h.store)<2400);
  const snapshot=h.store['ytloon.pending.v1'];
  assert.equal(snapshot.includes('PRIVATE_SENTINEL'),false);
  assert.equal(snapshot.includes('TEST_ONLY_NOT_A_REAL_CREDENTIAL'),false);
  const worker=harness('prewarm',{store:h.store});
  assert.equal(completeWaves(worker),8); assert.deepEqual(worker.results,[{}]);
  assert.equal(cacheCount(worker.store),2400);
  const replay=harness('translate',{body,store:worker.store,args:{enabled:true}});
  assert.equal(replay.calls.length,0);
  assert.equal(JSON.parse(replay.results[0].body).events.filter(e=>e.segs[0].utf8.includes('译文')).length,2400);
});
test('prewarm missing/expired job never calls API; checkpoint survives unfinished run',()=>{
  assert.equal(harness('prewarm').calls.length,0);
  assert.equal(harness('prewarm',{store:{'ytloon.pending.v1':JSON.stringify({expires:0})}}).calls.length,0);
  const h=harness('translate',{body:manyCues(600),args:{enabled:true}}); h.deadline();
  const w=harness('prewarm',{store:h.store});
  for(let i=0;i<4;i++) w.respond(i);
  assert.equal(cacheCount(w.store),96);
  w.advance(270000); assert.equal(w.results.length,1);
  const resumed=harness('prewarm',{store:w.store});
  assert.equal(inputOf(resumed.calls[0])[0].id,96);
  resumed.advance(270000);
});
test('manual prewarm ignores stale manual start and keeps strict failure fallback',()=>{
  const h=harness('translate',{body:manyCues(150),args:{enabled:true,start_seconds:100}}); h.deadline();
  const w=harness('prewarm',{store:h.store}); assert.equal(inputOf(w.calls[0])[0].id,0);
  httpFailure(w,0,401); for(let i=1;i<w.calls.length;i++) w.respond(i);
  assert.equal(w.results.length,1); assert.ok(w.store['ytloon.cooldown.v1']);
});
test('thinking switch is off by default and only the plugin switch turns it on',()=>{
  const off=harness('translate',{args:{enabled:true,thinking:'false'}}), payloadOff=JSON.parse(off.calls[0].options.body);
  assert.equal(payloadOff.thinking.type,'disabled'); assert.equal(payloadOff.max_tokens,4096); assert.equal('reasoning_effort' in payloadOff,false);
  assert.equal(off.calls[0].options.timeout,12000);
  off.respond(); assert.ok(off.logs.some(s=>s.includes(' thinking=off ')));
  // Strength alone never turns thinking on.
  assert.equal(JSON.parse(harness('translate',{args:{enabled:true,thinking_effort:'max'}}).calls[0].options.body).thinking.type,'disabled');
  const on=harness('translate',{args:{enabled:true,thinking:'true'}}), payload=JSON.parse(on.calls[0].options.body);
  assert.equal(payload.thinking.type,'enabled'); assert.equal(payload.reasoning_effort,'low'); assert.equal(payload.max_tokens,16384);
  assert.equal(on.calls[0].options.timeout,18000);
  // Reasoning text comes back beside the JSON answer and may exceed the non-thinking body limit.
  on.respond(0,o=>{o.choices[0].message.reasoning_content='x'.repeat(150000); return o;});
  assert.ok(on.results[0].body.includes('译文')); assert.ok(on.logs.some(s=>s.includes(' thinking=low ')));
  assert.equal(on.logs.join(' ').includes('xxxx'),false);
});
test('thinking strength selects reasoning_effort and token budget; unknown values fall back to low',()=>{
  for(const [value,effort,tokens] of [['high','high',32768],['max','max',65536],['medium','low',16384],['','low',16384]]){
    const h=harness('translate',{args:{enabled:true,thinking:true,thinking_effort:value}}), payload=JSON.parse(h.calls[0].options.body);
    assert.equal(payload.reasoning_effort,effort); assert.equal(payload.max_tokens,tokens); assert.equal(h.calls[0].options.timeout,18000);
  }
});
test('prewarm keeps the thinking setting of the track it resumes',()=>{
  const h=harness('translate',{body:manyCues(600),args:{enabled:true,thinking:true,thinking_effort:'high'}}); h.deadline();
  const cfg=JSON.parse(h.store['ytloon.pending.v1']).cfg; assert.equal(cfg.thinking,true); assert.equal(cfg.thinking_effort,'high');
  const w=harness('prewarm',{store:h.store,args:null}), payload=JSON.parse(w.calls[0].options.body);
  assert.equal(payload.thinking.type,'enabled'); assert.equal(payload.reasoning_effort,'high'); assert.equal(w.calls[0].options.timeout,120000);
  w.advance(270000);
});
test('translate plugin exposes the thinking settings off by default and passes them to the script',()=>{
  const plugin=fs.readFileSync(path.join(root,'plugins/YouTube-translate.plugin'),'utf8');
  assert.match(plugin,/^thinking = switch,false,/m); assert.match(plugin,/^thinking_effort = select,"low","high","max",/m);
  assert.ok(plugin.includes('${api_key}, ${thinking}, ${thinking_effort}}'));
});
test('prewarm subscription points to worker and gives it a 300s runtime',()=>{
  const plugin=fs.readFileSync(path.join(root,'plugins/YouTube-prewarm.plugin'),'utf8');
  assert.ok(plugin.includes('generic then script'));assert.ok(plugin.includes('timeout=300'));
  assert.ok(plugin.includes(require('../subscription.json').ref+'/dist/yt-prewarm.js'));
});

test('four-hour 14400-cue track survives prewarm and fully cached replay',()=>{
 const body=manyCues(14400), capture=harness('translate',{body,args:{enabled:true}}); capture.deadline();
 const worker=harness('prewarm',{store:capture.store});
 for(let i=0;i<worker.calls.length;i++) worker.respond(i);
 assert.equal(cacheCount(worker.store),14400);
 const replay=harness('translate',{body,store:worker.store,args:{enabled:true}});
 assert.equal(replay.calls.length,0);
 assert.equal(JSON.parse(replay.results[0].body).events.filter(e=>e.segs[0].utf8.includes('译文')).length,14400);
});
test('prewarm recovers missing callback and ignores late original success',()=>{
 const h=harness('translate',{body:manyCues(48),args:{enabled:true}});h.deadline();
 const w=harness('prewarm',{store:h.store}); w.respond(1); w.advance(30750);
 assert.equal(w.calls.length,3);w.respond(2);const saved=cacheText(w.store);w.respond(0);
 assert.equal(cacheText(w.store),saved);assert.equal(w.results.length,1);
 assert.equal(cacheCount(w.store),48);
});
test('prewarm repeated transient failure does not abandon later batches',()=>{
 const h=harness('translate',{body:manyCues(240),args:{enabled:true,concurrency:1}});h.deadline();
 const w=harness('prewarm',{store:h.store});httpFailure(w,0,503);w.advance(750);httpFailure(w,1,503);
 for(let i=2;i<w.calls.length;i++) w.respond(i);
 assert.equal(w.results.length,1);assert.equal(cacheCount(w.store),216);
});
test('release ignores old start offsets',()=>{const h=harness('translate',{body:manyCues(2),args:{enabled:true,start_seconds:100}});assert.equal(inputOf(h.calls[0])[0].id,0);h.respond();assert.equal(h.results.length,1);});

test('overlapping same-window bilingual cues stop at next start without shifting text IDs',()=>{
 const input={events:[{tStartMs:0,dDurationMs:5000,wWinId:1,segs:[{utf8:'Look at their gym leader.'}]},{tStartMs:2000,dDurationMs:4000,wWinId:1,segs:[{utf8:'Shirtless and ripped.'}]}]};
 const out=JSON.parse(C.parse(JSON.stringify(input)).render({0:'看看他们的道馆馆主。',1:'赤膊又健壮。'}));
 assert.equal(out.events[0].dDurationMs,2000);assert.equal(out.events[1].dDurationMs,4000);
 assert.equal(out.events[1].segs[0].utf8,'赤膊又健壮。\nShirtless and ripped.');
 assert.equal(out.events[1].tStartMs,2000);
});
test('overlap repair preserves separate windows, gaps, simultaneous starts and passthrough',()=>{
 const input={events:[{tStartMs:0,dDurationMs:5000,wWinId:1,segs:[{utf8:'A'}]},{tStartMs:1000,dDurationMs:500,wWinId:2,segs:[{utf8:'B'}]},{tStartMs:6000,dDurationMs:1000,wWinId:1,segs:[{utf8:'C'}]},{tStartMs:6000,dDurationMs:1000,wWinId:1,segs:[{utf8:'D'}]}]};
 const body=JSON.stringify(input),doc=C.parse(body);assert.equal(doc.render({}),body);
 const out=JSON.parse(doc.render({0:'甲',1:'乙',2:'丙',3:'丁'}));
 assert.deepEqual(out.events.map(e=>[e.tStartMs,e.dDurationMs]),input.events.map(e=>[e.tStartMs,e.dDurationMs]));
});
test('overlap repair uses time order and also clears preceding untranslated cue',()=>{
 const body=JSON.stringify({events:[{tStartMs:2000,dDurationMs:1000,segs:[{utf8:'B'}]},{tStartMs:0,dDurationMs:5000,segs:[{utf8:'A'}]}]});
 const out=JSON.parse(C.parse(body).render({0:'乙'}));assert.equal(out.events[1].dDurationMs,2000);assert.equal(out.events[1].segs[0].utf8,'A');
});
function sentenceSample() {
 return JSON.stringify({events:[
 {tStartMs:92000,dDurationMs:4000,segs:[{utf8:'Let me ',tOffsetMs:0},{utf8:'read to you ',tOffsetMs:500},{utf8:"its blurb from Let's Go.",tOffsetMs:1000},{utf8:' The stone city ',tOffsetMs:2000}]},
 {tStartMs:95000,dDurationMs:4000,segs:[{utf8:'that rests ',tOffsetMs:0},{utf8:'at the foot ',tOffsetMs:500},{utf8:'of a great rocky mountain.',tOffsetMs:1000},{utf8:' This is rugged.',tOffsetMs:2000}]}
 ]});
}
test('sentence sync binds complete source sentence and translation to the same interval',()=>{
 const body=sentenceSample(),d=C.sentenceParse(body);
 assert.equal(d.cues.length,3);assert.equal(d.cues[1].text,'The stone city that rests at the foot of a great rocky mountain.');
 const out=JSON.parse(d.render({0:'让我读简介。',1:'这座石头城坐落在一座巨大的岩石山脚下。',2:'这里崎岖。'}));
 assert.equal(out.events[1].tStartMs,94000);assert.equal(out.events[1].dDurationMs,3000);
 assert.equal(out.events[1].segs[0].utf8,'这座石头城坐落在一座巨大的岩石山脚下。\nThe stone city that rests at the foot of a great rocky mountain.');
 assert.equal(d.render({}),body);
 const h=harness('translate',{body});assert.equal(inputOf(h.calls[0])[1].text,d.cues[1].text);h.respond();assert.equal(h.results.length,1);
});
test('sentence sync does not estimate missing timing or merge multiple windows',()=>{
 for(const mutate of [d=>{delete d.events[0].segs[1].tOffsetMs;},d=>{d.events[1].wWinId=5;},d=>{d.events[1].tStartMs=92000;}]){
 const d=JSON.parse(sentenceSample());mutate(d);const body=JSON.stringify(d);
 assert.deepEqual(C.sentenceParse(body).cues,C.parse(body).cues);
 }
});
function srvSentences() {
 return '<timedtext format="3"><body><p t="92000" d="4000"><s t="0">Let me read its blurb.</s><s t="2000"> The stone city that rests</s></p><p t="96000" d="5000"><s t="0">at the foot of a great rocky mountain.</s><s t="3000"> This is rugged.</s></p></body></timedtext>';
}
test('SRV3 sentence reconstruction preserves format and binds bilingual text to one interval',()=>{
 const body=srvSentences(),d=C.sentenceParse(body);assert.equal(d.format,'srv3');assert.equal(d.sentenceMode,'srv3_estimated');
 assert.equal(d.cues[1].text,'The stone city that rests at the foot of a great rocky mountain.');
 const out=d.render({0:'让我读简介。',1:'这座石头城坐落在巨大的岩石山脚下。',2:'这里崎岖。'}),parsed=C.parse(out);
 assert.equal(parsed.cues[1].text,'这座石头城坐落在巨大的岩石山脚下。\nThe stone city that rests at the foot of a great rocky mountain.');
 assert.equal(parsed.cues[1].startSeconds,94);assert.ok(out.includes('t="94000" d="5000"'));assert.equal(d.render({}),body);
});
test('SRV3 plain cues can split multiple sentences and preserve XML entities',()=>{
 const body='<timedtext format="3"><body><p t="0" d="8000">One &amp; two. Three &lt; four. Five and six.</p></body></timedtext>';
 const d=C.sentenceParse(body);assert.equal(d.cues.length,3);assert.equal(d.cues[0].text,'One & two.');
 const parsed=C.parse(d.render({0:'一与二。',1:'三小于四。',2:'五和六。'}));assert.equal(parsed.cues.length,3);assert.ok(parsed.cues[1].text.includes('Three < four.'));
});
test('SRV3 new sentence cache namespace bypasses old translations without clearing key',()=>{
 const body=srvSentences(),d=C.sentenceParse(body),old={e:Date.now()+86400000,t:Object.fromEntries(d.cues.map(c=>[C.hash(JSON.stringify(['prompt-v1','deepseek-flash','zh-Hans','en',c.text])),'OLD_TRANSLATION']))};
 const h=harness('translate',{body,store:{[SHARD_KEY]:JSON.stringify(old)}});assert.ok(h.calls.length);h.respond();
 assert.ok(h.logs.some(s=>s.includes('sentence=srv3_estimated')));assert.equal(h.results[0].body.includes('OLD_TRANSLATION'),false);
 assert.ok(h.store['ytloon.deepseek.key']);assert.ok(Object.values(JSON.parse(h.store[SHARD_KEY]).t).includes('OLD_TRANSLATION'));
 const replay=harness('translate',{body,store:h.store});assert.equal(replay.calls.length,0);assert.ok(replay.results[0].body.includes('译文'));
});
function longSentence() {
 // Manual-caption style: one long sentence with source line breaks inside cues.
 const words='Not that the current mini-LED\nMac Pros looked bad ever, but this one gets you that crazy 10 million\nto 1 contrast ratio because what OLED has always been good at is pitch-black blacks...'.split(/(?<=\s)/);
 return JSON.stringify({events:[0,1].map(k=>{const part=words.slice(k*20,k*20+20);return {tStartMs:k*5000,dDurationMs:5000,segs:part.map((w,j)=>({utf8:w,tOffsetMs:j*200}))};})});
}
test('long sentences split at clauses so bilingual cues fit a phone player',()=>{
 const d=C.sentenceParse(longSentence());assert.equal(d.sentenceMode,'json3_wordtimed');
 assert.deepEqual(d.cues.map(c=>c.text),['Not that the current mini-LED Mac Pros looked bad ever,','but this one gets you that crazy 10 million to 1 contrast ratio','because what OLED has always been good at is pitch-black blacks...']);
 for(const c of d.cues){assert.ok(c.text.length<=90);assert.equal(c.text.includes('\n'),false);}
});
test('sentence cues obey hard width and duration limits without punctuation',()=>{
 const segs=Array.from({length:60},(_,j)=>({utf8:'word ',tOffsetMs:j*100}));
 const d=C.sentenceParse(JSON.stringify({events:[{tStartMs:0,dDurationMs:6000,segs}]}));
 assert.ok(d.cues.length>=4);for(const c of d.cues) assert.ok(c.text.length<=90);
 // A slow sentence that fits the width stays whole; only pauses and the 45s bound end it.
 const slow=Array.from({length:6},(_,j)=>({tStartMs:j*3000,dDurationMs:3000,segs:[{utf8:'a ',tOffsetMs:0},{utf8:'b ',tOffsetMs:1000}]}));
 assert.deepEqual(C.sentenceParse(JSON.stringify({events:slow})).cues.map(c=>[c.startSeconds,c.text]),[[0,'a b a b a b a b a b a b']]);
 const endless=Array.from({length:30},(_,j)=>({tStartMs:j*2000,dDurationMs:2000,segs:[{utf8:'w ',tOffsetMs:0},{utf8:'x ',tOffsetMs:1000}]}));
 assert.ok(C.sentenceParse(JSON.stringify({events:endless})).cues.every((c,i,a)=>!a[i+1]||a[i+1].startSeconds-c.startSeconds<=45));
 const cjk=Array.from({length:40},(_,j)=>({utf8:'字字',tOffsetMs:j*100}));
 assert.ok(C.sentenceParse(JSON.stringify({events:[{tStartMs:0,dDurationMs:5000,segs:cjk}]})).cues.every(c=>c.text.replace(/ /g,'').length*2<=90));
});
function wordTrack(text) {
 const w=text.split(/(?<=\s)/);
 return JSON.stringify({events:[{tStartMs:0,dDurationMs:w.length*300+300,segs:w.map((x,j)=>({utf8:x,tOffsetMs:j*300}))}]});
}
const leadsOn=/^(?:i|a|an|the|to|of|my|your|and|or|but|is|was|that|in|on|for|with)$/i;
test('sentences that fit the width are never split, even with commas',()=>{
 for(const s of ['Honestly, I love you.','Well, if you ask me, this is the best phone I have used all year.']){
  assert.deepEqual(C.sentenceParse(wordTrack(s)).cues.map(c=>c.text),[s]);
 }
});
test('long sentences split evenly at natural breaks and never end a cue on a leading word',()=>{
 for(const s of [
  'After all of these years of waiting and hoping and wondering what I would say to you I really love you more than words can say.',
  'I think the most important thing about this phone is that it finally fixes the battery problem that everyone has been complaining about for years.',
  'so what we did was we took the camera apart and we found that the sensor is actually the same one from last year but the processing is completely different and that changes everything'
 ]){
  const cues=C.sentenceParse(wordTrack(s)).cues;
  assert.ok(cues.length>=2); assert.equal(cues.map(c=>c.text).join(' '),s);
  for(const c of cues){ assert.ok(c.text.length<=90); assert.ok(c.text.length>=35); assert.equal(leadsOn.test(c.text.split(' ').pop().replace(/[.,]$/,'')),false,c.text); }
 }
 assert.ok(C.sentenceParse(wordTrack('After all of these years of waiting and hoping and wondering what I would say to you I really love you more than words can say.')).cues.some(c=>c.text.includes('I really love you')));
});
test('split pieces share the sentence interval back to back',()=>{
 const cues=JSON.parse(C.sentenceParse(wordTrack('I think the most important thing about this phone is that it finally fixes the battery problem that everyone has been complaining about for years.')).render({0:'甲',1:'乙'})).events;
 assert.equal(cues[0].tStartMs+cues[0].dDurationMs,cues[1].tStartMs);
});
function asrSrv3() {
 // Auto-caption layout: a line's first <s> has no t, and line durations overlap the next lines.
 return '<?xml version="1.0" encoding="utf-8" ?><timedtext format="3"><head><ws id="0"/><ws id="1" mh="2" ju="0" sd="3"/><wp id="0"/><wp id="1" ap="6" ah="20" av="100" rc="2" cc="40"/></head><body><w t="0" id="1" wp="1" ws="1"/>'
  + '<p t="18800" d="7160" w="1"><s ac="0">Most</s><s t="239" ac="0"> people</s><s t="559" ac="0"> pick</s><s t="1040" ac="0"> their</s></p>'
  + '<p t="21800" d="7319" w="1"><s ac="0">starter.</s><s t="1000" ac="0"> Others</s><s t="1239" ac="0"> get</s><s t="1479" ac="0"> one</s><s t="1800" ac="0"> from</s><s t="2520" ac="0"> a</s><s t="2840" ac="0"> professor</s><s t="3399" ac="0"> who</s></p>'
  + '<p t="25960" d="4319" w="1"><s ac="0">lives</s><s t="1079" ac="0"> in</s><s t="1319" ac="0"> town.</s><s t="1720" ac="0"> So</s><s t="2440" ac="0"> how</s><s t="2680" ac="0"> does</s></p>'
  + '<p t="29119" d="5241" w="1"><s ac="0">that</s><s t="300" ac="0"> work?</s></p></body></timedtext>';
}
test('auto captions rebuild whole sentences across rolling lines using real word times',()=>{
 const d=C.sentenceParse(asrSrv3());assert.equal(d.sentenceMode,'srv3_wordtimed');
 assert.deepEqual(d.cues.map(c=>[c.startSeconds,c.text]),[[18.8,'Most people pick their starter.'],[22.8,'Others get one from a professor who lives in town.'],[27.68,'So how does that work?']]);
 const out=C.parse(d.render({0:'大多数人会自己选初始宝可梦。',1:'其他人从镇上的博士那里得到一只。',2:'那是怎么回事？'}));
 assert.deepEqual(out.cues.map(c=>c.text.split('\n')[1]),d.cues.map(c=>c.text));
 const h=harness('translate',{body:asrSrv3()});h.respond();assert.ok(h.logs.some(s=>s.includes('sentence=srv3_wordtimed')));
});
test('auto caption word times past the next line start are estimated inside the line, not dropped',()=>{
 const body=asrSrv3().replace('<s t="2680" ac="0"> does</s>','<s t="3500" ac="0"> does</s>');
 const d=C.sentenceParse(body);assert.equal(d.sentenceMode,'srv3_estimated');
 assert.equal(d.cues.map(c=>c.text).join(' '),'Most people pick their starter. Others get one from a professor who lives in town. So how does that work?');
 for(let i=1;i<d.cues.length;i++) assert.ok(d.cues[i].startSeconds>d.cues[i-1].startSeconds);
});
const ev=(t,d,text)=>({tStartMs:t,dDurationMs:d,segs:[{utf8:text}]});
const nativeEnglish=()=>JSON.stringify({events:[ev(0,3000,'Most people pick their starter.'),ev(3000,3000,'Others get one from a professor.'),ev(6000,2000,'AAAAHHH!'),ev(8000,3000,'So how does that work?')]});
// Separately timed native track: styled layers repeat cues, zero-width spaces pad text, one cue straddles a boundary.
const nativeChinese=()=>JSON.stringify({events:[ev(0,2500,'​大多数人自己选'),ev(0,2500,'​大多数人自己选'),ev(2500,800,'初始宝可梦。'),ev(3300,2700,'其他人从博士那里得到。'),ev(8100,2800,'那是怎么回事？')]});
const nativeTexts=h=>JSON.parse(h.results[0].body).events.filter(e=>e.segs).map(e=>e.segs[0].utf8);
test('native Chinese subtitles are shown instead of translating; uncovered lines stay English only',()=>{
 const h=harness('translate',{body:nativeEnglish(),native:{'zh-Hans':nativeChinese()}});
 assert.equal(h.calls.length,0); assert.equal(h.results.length,1);
 assert.deepEqual(nativeTexts(h),['大多数人自己选 初始宝可梦。\nMost people pick their starter.','其他人从博士那里得到。\nOthers get one from a professor.','AAAAHHH!','那是怎么回事？\nSo how does that work?']);
 const line=h.logs.find(s=>s.includes('result='));assert.match(line,/result=NATIVE /);assert.match(line,/ native=zh-Hans:3 /);
 const probe=h.gets.find(g=>g.options.url.includes('lang=zh-Hans'));
 assert.equal(probe.options.headers['X-YTLoon'],'native');assert.equal(probe.options.headers['User-Agent'],'TEST_UA');assert.ok(probe.options.url.includes('signature=PRIVATE_SENTINEL'));
 assert.equal(cacheText(h.store),undefined);assert.equal(h.store['ytloon.pending.v1'],undefined);
});
test('native Chinese works for new users who have not entered a key yet',()=>{
 const h=harness('translate',{body:nativeEnglish(),store:{'ytloon.deepseek.key':''},native:{'zh-Hans':nativeChinese()}});
 assert.equal(h.calls.length,0);assert.ok(h.logs.some(s=>s.includes('result=NATIVE')&&s.includes('key=none')));
 assert.ok(nativeTexts(h)[0].startsWith('大多数人自己选'));
});
test('native track prefers Simplified, falls back to Traditional, then to DeepSeek',()=>{
 const both=harness('translate',{body:nativeEnglish(),native:{'zh-Hans':nativeChinese(),'zh-Hant':nativeChinese().replace('其他人','其他人(繁)')}});
 assert.ok(!nativeTexts(both).join().includes('(繁)'));
 const hant=harness('translate',{body:nativeEnglish(),native:{'zh-Hant':nativeChinese().replace('其他人','其他人(繁)')}});
 assert.ok(nativeTexts(hant).join().includes('(繁)'));assert.ok(hant.logs.some(s=>s.includes('native=zh-Hant:3')));
 const none=harness('translate',{body:nativeEnglish()});assert.equal(none.calls.length,1);none.respond();
 assert.ok(none.results[0].body.includes('译文'));assert.ok(none.logs.some(s=>/ native=none native_ms=\d+ /.test(s)));
 assert.deepEqual(none.gets.map(g=>new URL(g.options.url).searchParams.get('lang')),['zh-Hans','zh-Hant','zh-CN','zh-TW','zh-HK','zh']);
 const ja=harness('translate',{body:nativeEnglish(),args:{enabled:true,target:'ja'}});assert.deepEqual(ja.gets.map(g=>new URL(g.options.url).searchParams.get('lang')),['ja']);
});
test('slow or failing native probes fall back to DeepSeek after the probe timeout',()=>{
 const h=harness('translate',{body:nativeEnglish(),holdNative:true});assert.equal(h.calls.length,0);
 h.gets[0].cb('ETIMEDOUT',null,null);for(const g of h.gets.slice(2)) g.cb(null,{status:200},'');
 h.advance(2499);assert.equal(h.calls.length,0);
 h.advance(1);assert.equal(h.calls.length,1);h.gets[1].cb(null,{status:200},nativeChinese());
 h.respond();assert.ok(h.results[0].body.includes('译文'));assert.equal(h.results.length,1);
 assert.ok(h.logs.some(s=>/ native=timeout:zh-Hant;error:zh-Hans native_ms=2500 /.test(s)));
 const broken=harness('translate',{body:nativeEnglish(),native:{'zh-Hans':'<html>not subtitles</html>'}});assert.equal(broken.calls.length,1);
 broken.respond();assert.ok(broken.logs.some(s=>s.includes(' native=unusable:zh-Hans ')));
});
test('native probes decide as soon as the preferred available language is known',()=>{
 const hant=nativeChinese().replace('其他人','其他人(繁)');
 // Simplified answers first: used at once, lower-priority probes are not waited for.
 const fast=harness('translate',{body:nativeEnglish(),holdNative:true});fast.gets[0].cb(null,{status:200},nativeChinese());
 assert.equal(fast.results.length,1);assert.ok(fast.logs.some(s=>/result=NATIVE .* native=zh-Hans:3 native_ms=0 /.test(s)));
 // Simplified is empty, Traditional has content: used without waiting for zh-CN and the rest.
 const next=harness('translate',{body:nativeEnglish(),holdNative:true});next.gets[1].cb(null,{status:200},hant);
 assert.equal(next.results.length,0);next.gets[0].cb(null,{status:200},'');
 assert.equal(next.results.length,1);assert.ok(nativeTexts(next).join().includes('(繁)'));
 // Simplified still pending: Traditional waits for it, at most the probe timeout.
 const wait=harness('translate',{body:nativeEnglish(),holdNative:true});wait.gets[1].cb(null,{status:200},hant);
 wait.advance(2499);assert.equal(wait.results.length,0);wait.advance(1);
 assert.equal(wait.results.length,1);assert.ok(wait.logs.some(s=>s.includes('native=zh-Hant:3 native_ms=2500')));
 // A late Simplified answer after the decision changes nothing.
 wait.gets[0].cb(null,{status:200},nativeChinese());assert.equal(wait.results.length,1);
});
test('the script passes its own native probe through and prewarm never probes',()=>{
 const probe=harness('translate',{body:nativeChinese(),requestHeaders:{'x-ytloon':'native'}});
 assert.deepEqual(probe.results,[{}]);assert.equal(probe.gets.length+probe.calls.length,0);assert.ok(probe.logs.some(s=>s.includes('result=NATIVE_PROBE')));
 const h=harness('translate',{body:manyCues(30),noClearTimeout:true});h.deadline();
 const w=harness('prewarm',{store:h.store});assert.equal(w.gets.length,0);assert.ok(w.calls.length>0);
});
// Styled SRV3 as on big channels: two layers per cue (pen 3/4), zero-width padding, dialogue that
// moves between positions, and a native track with extra on-screen notes shown alongside dialogue.
function styledSrv3(lines) {
 const zw='&#8203;', layer=(t,d,wp,text,pen)=>'<p t="'+t+'" d="'+d+'" wp="'+wp+'" ws="1"><s p="1">'+zw+'</s><s>'+zw+'</s><s p="'+pen+'">'+text.split(' ').map((w,i)=>i?'</s><s p="'+pen+'" t="'+i*150+'">'+w+' ':w+zw+' '+zw+' ').join('')+'</s><s p="1" t="'+(text.split(' ').length*150)+'">'+zw+'</s></p>';
 return '<?xml version="1.0" encoding="utf-8" ?><timedtext format="3"><head><pen id="1" fc="#000000"/><pen id="3" b="1" et="4"/><pen id="4" b="1" et="3"/><ws id="0"/><ws id="1" ju="2"/><wp id="0"/><wp id="1" ap="7" ah="50" av="98"/><wp id="2" ap="4" ah="50" av="78"/></head><body>'
  + lines.map(([t,d,wp,text])=>layer(t,d,wp,text,3)+layer(t,d,wp,text,4)).join('') + '</body></timedtext>';
}
test('styled native track: both layers get the same Chinese and on-screen notes are left out',()=>{
 const english=styledSrv3([[100,3534,1,'I am racing the fastest man'],[3667,1733,2,'and if I win'],[5467,1733,2,'I keep the money'],[7267,1967,2,'but if I lose'],[9300,2535,2,'he keeps it all'],[11868,1132,1,'Let us go']]);
 const chinese=styledSrv3([[0,3367,1,'我要和最快的人赛跑'],[3434,1599,1,'如果我赢了'],[5100,1734,1,'钱归我'],[5300,1601,2,'第一站：体育场'],[6901,1800,1,'但如果我输了'],[6968,1733,2,'奖金：十万美元'],[8767,2633,1,'钱全归他'],[8801,1666,2,'计时开始'],[11467,1467,1,'出发吧']]);
 const h=harness('translate',{body:english,native:{'zh-Hans':chinese}});
 assert.equal(h.calls.length,0);assert.ok(h.logs.some(s=>/result=NATIVE .* native=zh-Hans:12 /.test(s)));
 const cues=C.parse(h.results[0].body).cues.map(c=>c.text.replace(/​/g,'').replace(/\s+/g,' ').trim());
 assert.equal(cues.length,12);
 for(let i=0;i<12;i+=2) assert.equal(cues[i],cues[i+1]);
 assert.deepEqual(cues.filter((_,i)=>i%2===0).map(t=>t.split(' ')[0]),['我要和最快的人赛跑','如果我赢了','钱归我','但如果我输了','钱全归他','出发吧']);
 assert.equal(cues.some(t=>/体育场|十万美元|计时开始/.test(t)),false);
});
test('a video confirmed to have no native track and fully cached skips the probe next time',()=>{
 const first=harness('translate',{body:nativeEnglish()});assert.equal(first.gets.length,6);first.respond();
 assert.equal(JSON.parse(first.store[SHARD_KEY]).n,'zh');
 const again=harness('translate',{body:nativeEnglish(),store:first.store});
 assert.equal(again.gets.length,0);assert.equal(again.calls.length,0);assert.ok(again.results[0].body.includes('译文'));
 // Partial cache still probes: the probe costs little next to the translation still needed.
 const longer=harness('translate',{body:JSON.stringify({events:[...JSON.parse(nativeEnglish()).events,ev(12000,2000,'New line.')]}),store:first.store});
 assert.equal(longer.gets.length,6);
});
test('a cache from before the flag is probed once, then flagged without retranslating',()=>{
 const first=harness('translate',{body:nativeEnglish()});first.respond();
 const legacy={...JSON.parse(first.store[SHARD_KEY])};delete legacy.n;
 const probe=harness('translate',{body:nativeEnglish(),store:{...first.store,[SHARD_KEY]:JSON.stringify(legacy)}});
 assert.equal(probe.gets.length,6);assert.equal(probe.calls.length,0);assert.equal(JSON.parse(probe.store[SHARD_KEY]).n,'zh');
 assert.equal(harness('translate',{body:nativeEnglish(),store:probe.store}).gets.length,0);
});
test('timeouts never mark a video as lacking a native track; native always wins over an old cache',()=>{
 const slow=harness('translate',{body:nativeEnglish(),holdNative:true});slow.advance(5000);slow.respond();
 assert.equal(JSON.parse(slow.store[SHARD_KEY]).n,undefined);
 assert.equal(harness('translate',{body:nativeEnglish(),store:slow.store}).gets.length,6);
 // Translated by DeepSeek before native support: the shard is complete but unflagged, so the probe runs and native wins.
 const native=harness('translate',{body:nativeEnglish(),store:slow.store,native:{'zh-Hans':nativeChinese()}});
 assert.equal(native.calls.length,0);assert.ok(native.logs.some(s=>s.includes('result=NATIVE')));
 assert.ok(nativeTexts(native)[0].startsWith('大多数人自己选'));
});
test('a native cue merging two source lines is shown on both, not only the later one',()=>{
 const english=JSON.stringify({events:[ev(10000,2000,'until you have an entire neighborhood.'),ev(12000,2500,"But what's a city without a school?"),ev(14600,1900,'So of course, we have to build that, too.'),ev(16500,2500,'One hundred THOUSAND pounds of concrete later,'),ev(19000,1000,'WOOO!')]});
 const chinese=JSON.stringify({events:[ev(10200,4200,'直到建成一个完整的社区 但没有学校怎么能叫社区呢?'),ev(14700,4200,'所以我们当然也要建一所学校 浇筑了45吨混凝土后')]});
 const h=harness('translate',{body:english,native:{'zh-Hans':chinese}});
 assert.deepEqual(nativeTexts(h).map(t=>t.split('\n')[0]),['直到建成一个完整的社区 但没有学校怎么能叫社区呢?','直到建成一个完整的社区 但没有学校怎么能叫社区呢?','所以我们当然也要建一所学校 浇筑了45吨混凝土后','所以我们当然也要建一所学校 浇筑了45吨混凝土后','WOOO!']);
 // One source line covering several native cues still lists them once each, in time order.
 const one=C.alignNative(C.parse(JSON.stringify({events:[ev(0,6000,'A long single line.')]})).cues,C.parse(JSON.stringify({events:[ev(3000,3000,'后半'),ev(0,3000,'前半')]})).cues);
 assert.equal(one[0],'前半 后半');
});
test('native URL swaps only the language and drops auto-caption and machine-translation markers',()=>{
 const url='https://www.youtube.com/api/timedtext?v=x&caps=asr&kind=asr&lang=en&tlang=fr&fmt=srv3&pot=P&signature=S';
 assert.equal(C.nativeURL(url,'zh-Hans'),'https://www.youtube.com/api/timedtext?v=x&caps=asr&lang=zh-Hans&fmt=srv3&pot=P&signature=S');
 assert.equal(C.nativeURL('https://www.youtube.com/api/timedtext?v=x&kind=asr','zh-Hant'),'https://www.youtube.com/api/timedtext?v=x&lang=zh-Hant');
 const aligned=C.alignNative(C.parse(nativeEnglish()).cues,C.parse(nativeChinese()).cues);
 assert.deepEqual(Object.keys(aligned),['0','1','3']);for(const v of Object.values(aligned)) assert.equal(/​/.test(v),false);
});
test('bilingual output collapses source line breaks below the translation',()=>{
 const body='<timedtext format="3"><body><p t="0" d="3000">First line<br/>second line</p></body></timedtext>';
 assert.equal(C.parse(C.parse(body).render({0:'第一行第二行'})).cues[0].text,'第一行第二行\nFirst line second line');
});
test('Simplified and Traditional Chinese tracks pass through without translation',()=>{
 const zh=JSON.stringify({events:[{tStartMs:0,dDurationMs:2000,segs:[{utf8:'這是繁體中文字幕。'}]},{tStartMs:2000,dDurationMs:2000,segs:[{utf8:'这是简体中文 iPhone 字幕。'}]}]});
 for(const lang of ['zh-Hans','zh-Hant','zh-TW','zh-HK','zh-CN','zh','zh_TW']){
  const h=harness('translate',{body:zh,url:requestURL.replace('lang=en','lang='+lang)});
  assert.equal(h.calls.length,0);assert.deepEqual(h.results,[{}]);assert.ok(h.logs.some(s=>s.includes('result=SAME_LANGUAGE')));
 }
 // Missing or mislabeled language codes fall back to the track text.
 for(const url of [requestURL,requestURL.replace('lang=en','lang=auto'),requestURL.replace('lang=en&','')]) assert.equal(harness('translate',{body:zh,url}).calls.length,0);
 assert.equal(harness('translate',{body:zh,url:requestURL.replace('lang=en','lang=zh-Hant'),args:{enabled:true,target:'ja'}}).calls.length,1);
});
test('Japanese and English tracks still translate; YouTube Chinese auto-translation passes through',()=>{
 const ja=JSON.stringify({events:[{tStartMs:0,dDurationMs:2000,segs:[{utf8:'これは日本語の字幕です。'}]}]});
 assert.equal(harness('translate',{body:ja,url:requestURL.replace('lang=en','lang=ja')}).calls.length,1);
 assert.equal(harness('translate',{}).calls.length,1);
 assert.equal(harness('translate',{body:ja,url:requestURL.replace('lang=en','lang=ja&tlang=zh-Hant')}).calls.length,0);
});
test('SRV3 multiple windows fall back without merging separate speakers',()=>{
 const body=srvSentences().replace('t="92000"','w="1" t="92000"').replace('t="96000"','w="2" t="96000"');
 const d=C.sentenceParse(body);assert.equal(d.sentenceMode,'fallback_multiwindow');assert.deepEqual(d.cues,C.parse(body).cues);
});
test('bundles log the package.json version and keep no build placeholder', () => {
  const {version, releaseDate} = require('../package.json');
  for (const mode of ['translate', 'prewarm']) {
    const bundle = fs.readFileSync(path.join(root, 'dist', `yt-${mode}.js`), 'utf8');
    assert.ok(bundle.startsWith(`/* YT Loon ${version}.`));
    assert.ok(bundle.includes(`" version=${version} elapsed_ms="`));
    assert.equal(bundle.includes('__YTLOON_VERSION__'), false);
  }
  assert.ok(fs.readFileSync(path.join(root, 'dist', 'YouTube-translate.plugin'), 'utf8').includes(`#!date = ${releaseDate}\n`));
});
