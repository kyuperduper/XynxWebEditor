'use strict';

/* v54 — lib.url 만 있는 원본의 오디오 디코딩 폴백 · 재생 중 드리프트 임계치 1.0초 (audio.js)

   왜 ①: TrackMixer._decodeBuffer 는 lib.file 이 없으면 곧바로 포기했다. 프로젝트를 IndexedDB 에서
   다시 열면 라이브러리 항목에 url 만 남는 경우가 있어(파일 객체는 새로 고침 뒤 사라진다), 페이드가
   걸린 오디오 트랙이 버퍼 경로를 못 타고 요소 경로로 떨어졌다 — iOS 는 <audio>.volume 이 읽기
   전용이라 그 구간이 무음이 된다. 이제 url 을 fetch 해 바이트를 읽어 디코딩한다.
   왜 ②: 재생 중 재생 위치 드리프트로 보이스를 다시 거는 임계치가 0.6초였다. 0.6초 잔차마다
   AudioBufferSourceNode 를 stop/start 하면 보이스가 끊겨 소리가 계곡처럼 되감기는 에코가 생겼다.
   재생 중에는 1.0초까지 기다린다.

   확인 항목
   1) lib.url 만 있어도 fetch(url) → decodeAudioData 로 버퍼를 들인다 (TrackMixer)
   2) 그 버퍼로 버퍼 보이스가 울리고 요소는 세워 둔다
   3) fetch 가 실패하면 bufferFailed 로 기록하고 요소 경로를 유지한다 (예외 없음)
   4) TrackMixer 재생 중 드리프트 — 0.8초는 유지, 1.0초를 넘으면 다시 건다
   5) v56: BGM 은 lib.url 만 있어도 fetch·디코딩 없이 <audio> 요소로만 재생한다
   6) v56: BGM 재생 중 반복 구간 내 위치 이동은 stop/start 없이 시크로 따라간다
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web');
const read = (f) => fs.readFileSync(path.join(WEB, 'js', f), 'utf8');

function makeElement(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    style: {}, dataset: {}, paused: true, muted: false, volume: 1,
    currentTime: 0, duration: 20, readyState: 2, playsInline: false, preload: '', src: '',
    playbackRate: 1, playCalls: 0,
    play() { el.paused = false; el.playCalls += 1; return Promise.resolve(); },
    pause() { el.paused = true; },
    load() {}, remove() {}, removeAttribute() {}, appendChild() {}, addEventListener() {},
  };
  return el;
}

function makeBuffer(seconds, channels) {
  const len = Math.round((seconds || 2) * 48000);
  const data = [];
  for (let c = 0; c < (channels || 2); c++) data.push(new Float32Array(len));
  return { length: len, numberOfChannels: data.length, sampleRate: 48000, duration: len / 48000, getChannelData: (c) => data[c] };
}

function makeContext(state) {
  const ctx = {
    state: state || 'running', currentTime: 0, destination: { name: 'destination' },
    sources: [], gains: [], decodeCalls: 0, mediaElementSourceCalls: 0,
    createBufferSource() {
      const src = {
        buffer: null, loop: false, loopStart: 0, loopEnd: 0, playbackRate: { value: 1 }, stopped: false,
        connect() {}, disconnect() {}, start(when, off) { src.started = { when, off }; }, stop() { src.stopped = true; },
      };
      ctx.sources.push(src);
      return src;
    },
    createGain() {
      const node = { gain: { value: 1, setTargetAtTime(v) { node.gain.value = v; } }, connect() {}, disconnect() {} };
      ctx.gains.push(node);
      return node;
    },
    createMediaElementSource() { ctx.mediaElementSourceCalls += 1; return { connect() {}, disconnect() {} }; },
    async decodeAudioData() { ctx.decodeCalls += 1; return makeBuffer(20, 2); },
    close() {},
  };
  return ctx;
}

/* fetch 계측 — lib.url 폴백이 실제로 그 URL 을 읽는지 확인한다 */
function loadAudio(opts) {
  const o = opts || {};
  const decoders = [];
  const fetches = [];
  const win = {
    document: { body: { appendChild() {} }, createElement: (tag) => makeElement(tag) },
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL() {} },
    AudioContext: function AudioContextStub() {
      const ctx = makeContext('running');
      if (o.decodedSeconds) ctx.decodeAudioData = async () => { ctx.decodeCalls += 1; return makeBuffer(o.decodedSeconds, 2); };
      decoders.push(ctx);
      return ctx;
    },
    fetch: o.fetch || (async (url) => {
      fetches.push(String(url));
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(64) };
    }),
  };
  const sandbox = {
    window: win, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean,
    Promise, Error, Float32Array, Uint8Array, Int16Array, DataView, ArrayBuffer,
    parseFloat, parseInt, isFinite, setTimeout, clearTimeout,
    document: win.document, URL: win.URL, AudioContext: win.AudioContext, fetch: win.fetch,
  };
  vm.createContext(sandbox);
  vm.runInContext(read('state.js'), sandbox, { filename: 'state.js' });
  vm.runInContext(read('audio.js'), sandbox, { filename: 'audio.js' });
  return { SE: win.SE, sandbox, fetches, decodeCalls: () => decoders.reduce((n, c) => n + c.decodeCalls, 0) };
}

/* A2 트랙에 올린 일반 오디오 아이템 하나 */
function audioProject(SE, opts) {
  const o = opts || {};
  const S = SE.state;
  const p = S.createProject();
  const track = S.addTrack(p, 'audio');
  const dur = o.duration || 8;
  const item = S.normalizeAudioItem({
    id: 'i1', mediaId: o.mediaId || 'a1', name: 'voice.wav',
    start: 0, duration: dur, trimStart: 0, trimEnd: dur, sourceDuration: o.sourceDuration || 20,
    loop: false, volume: o.volume === undefined ? 0.8 : o.volume, muted: false,
    fadeIn: o.fadeIn === undefined ? 1 : o.fadeIn, fadeOut: 0, trackId: track.id,
  });
  track.items.push(item);
  S.syncTracks(p);
  return { project: p, track, item };
}

/* 저장된 file 없이 url 만 있는 라이브러리 항목 (새로 고침 뒤 IndexedDB 복원 상황) */
function libraryUrlOnly(SE, url) {
  SE.library = {
    get: (id) => (id === 'a1' ? { id: 'a1', kind: 'audio', name: 'voice.wav', url, duration: 20 } : null),
    has: (id) => id === 'a1',
    list: () => [], touch() {},
  };
}

test('1) lib.url 만 있어도 fetch(url) → decodeAudioData 로 버퍼를 들인다 (TrackMixer)', async () => {
  const { SE, fetches, decodeCalls } = loadAudio({ decodedSeconds: 8 });
  libraryUrlOnly(SE, 'blob:restored-a1');
  const mixer = new SE.audio.TrackMixer();
  const { item } = audioProject(SE);
  const buf = await mixer._decodeBuffer(item);
  assert.ok(buf, '버퍼를 들였다');
  assert.deepEqual(fetches, ['blob:restored-a1'], `원본 URL 을 읽었다 (실제 ${JSON.stringify(fetches)})`);
  assert.equal(decodeCalls(), 1, 'decodeAudioData 1회');
  assert.ok(mixer.bufferFor('a1'), 'mediaId a1 의 버퍼 캐시');
});

test('2) 그 버퍼로 버퍼 보이스가 울리고 요소는 세워 둔다', async () => {
  const { SE } = loadAudio({ decodedSeconds: 8 });
  libraryUrlOnly(SE, 'blob:restored-a1');
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  const { project, item } = audioProject(SE);
  await mixer._decodeBuffer(item);
  mixer.sync(project, 1, true);
  const voice = mixer.bufSources.get('i1');
  assert.ok(voice, 'AudioBufferSourceNode 보이스가 울린다');
  assert.ok(voice.src.started, '재생을 걸었다');
  const el = mixer.element('a1');
  assert.ok(!el || (el.paused === true && el.muted === true), '요소는 세워 둔다 (이중 재생 방지)');
  assert.equal(ctx.mediaElementSourceCalls, 0, '요소를 WebAudio 로 라우팅하지 않는다');
});

test('3) fetch 가 실패하면 bufferFailed 로 기록하고 요소 경로를 유지한다', async () => {
  const { SE } = loadAudio({ fetch: async () => { throw new Error('404'); } });
  libraryUrlOnly(SE, 'blob:gone');
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  const { project, item } = audioProject(SE);
  const buf = await mixer._decodeBuffer(item);
  assert.equal(buf, null, '디코딩 실패는 null');
  assert.equal(mixer.bufferFailed.has('a1'), true, '다시 시도하지 않도록 기록');
  mixer.sync(project, 1, true);
  assert.equal(mixer.bufSources.size, 0, '보이스를 만들지 않는다');
  const el = mixer.element('a1');
  assert.ok(el, '요소 경로로 폴백한다');
  assert.equal(el.muted, false, '요소는 소리를 낸다');
  assert.equal(el.paused, false, '요소가 재생 중');
  assert.equal(ctx.mediaElementSourceCalls, 0, '요소 라우팅은 여전히 하지 않는다');
});

test('4) TrackMixer 재생 중 드리프트 — 0.8초는 유지, 1.0초를 넘으면 다시 건다 (v54)', async () => {
  const { SE } = loadAudio({ decodedSeconds: 8 });
  libraryUrlOnly(SE, 'blob:restored-a1');
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  const { project, item } = audioProject(SE);
  await mixer._decodeBuffer(item);
  mixer.sync(project, 1, true);
  const first = mixer.bufSources.get('i1');
  assert.ok(first);

  mixer.sync(project, 1.8, true);            /* 0.8초 어긋남 — v53(0.6) 이면 다시 걸었다 */
  assert.equal(mixer.bufSources.get('i1'), first, '0.8초 드리프트로는 보이스를 유지한다');
  assert.equal(first.src.stopped, false, '끊지 않는다');

  mixer.sync(project, 3.0, true);            /* 2.0초 어긋남 — 1.0초를 넘었다 */
  const second = mixer.bufSources.get('i1');
  assert.notEqual(second, first, '1.0초를 넘으면 다시 건다');
  assert.equal(first.src.stopped, true, '이전 보이스는 정지');
});

test('5) v56: BGM 은 lib.url 만 있어도 fetch·디코딩 없이 <audio> 요소로만 재생한다 (loadUrl)', async () => {
  const { SE, fetches, decodeCalls } = loadAudio({ decodedSeconds: 8 });
  const bgm = new SE.audio.BgmController();
  const p = SE.state.createProject();
  p.bgm = Object.assign({}, p.bgm, {
    name: 'bgm.wav', mediaId: 'b1', volume: 0.35, muted: false,
    trackStart: 0, trimStart: 0, trimEnd: 8, loop: true,
  });
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  bgm.loadUrl('blob:restored-b1', 'bgm.wav', 'b1');
  bgm.apply(p);
  bgm.syncTo(1, true);
  assert.equal(bgm.el.src, 'blob:restored-b1', 'URL 을 요소에 바로 건다');
  assert.equal(bgm.el.paused, false, '요소로 재생한다');
  assert.equal(bgm.el.muted, false, '무음이 아니다');
  assert.ok(Math.abs(bgm.el.volume - 0.35) < 0.01, '볼륨은 요소 값');
  assert.deepEqual(fetches, [], 'fetch 하지 않는다 (디코딩 폴백 없음, v56)');
  assert.equal(decodeCalls(), 0, 'decodeAudioData 0회');
  const st = bgm.bufferState();
  assert.equal(st.enabled, false, 'bufferState() 호환 형태 (enabled=false)');
  assert.equal(st.hasBuffer, false);
  assert.equal(st.failed, false);
  assert.equal(st.voices, 0);
});

test('6) v56: BGM 재생 중 위치 이동은 stop/start 없이 요소 시크로 따라간다', () => {
  const { SE } = loadAudio({ decodedSeconds: 8 });
  const bgm = new SE.audio.BgmController();
  const p = SE.state.createProject();
  p.bgm = Object.assign({}, p.bgm, {
    name: 'bgm.wav', mediaId: 'b1', volume: 0.35, muted: false,
    trackStart: 0, trimStart: 0, trimEnd: 8, loop: false,
  });
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  bgm.loadUrl('blob:restored-b1', 'bgm.wav', 'b1');
  bgm.apply(p);
  bgm.syncTo(1, true);
  const el = bgm.el;
  assert.equal(el.paused, false);

  bgm.syncTo(1.8, true);                      /* 0.8초 차 — 요소 시크로 따라간다 */
  assert.ok(Math.abs(el.currentTime - 1.8) < 0.01, `currentTime 1.8 (실제 ${el.currentTime})`);
  assert.equal(el.paused, false, '재생을 끊지 않는다');
  assert.equal(ctx.sources.length, 0, 'AudioBufferSourceNode 를 만들지 않는다');
});

test('7) 요소 폴백은 재생 시작(starting)에 volume 0 을 먼저 쓰지 않는다 (v54)', async () => {
  const { SE } = loadAudio({ decodedSeconds: 8 });
  libraryUrlOnly(SE, 'blob:restored-a1');
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  mixer.setBufferPath(false);                         /* 내보내기 경로 — 요소로 낸다 */
  const { project } = audioProject(SE, { volume: 1, fadeIn: 2 });
  mixer.sync(project, 0.8, false);                    /* 일단 세워 둔다 */
  const el = mixer.element('a1');
  assert.ok(el, '요소를 만들었다');

  /* volume 쓰기를 기록한다 */
  let v = el.volume;
  const writes = [];
  Object.defineProperty(el, 'volume', {
    configurable: true,
    get() { return v; },
    set(nv) { writes.push(Number(nv)); v = nv; },
  });
  el.paused = true;                                   /* 재생 시작 상태 */
  el.currentTime = 0.8;
  writes.length = 0;
  mixer.sync(project, 0.8, true);                     /* 페이드 인 40% 지점에서 재생 시작 */
  assert.ok(writes.length > 0, 'volume 을 쓴다');
  const fadeGain = Math.round(0.4 * 100) / 100;
  assert.ok(writes[0] > 0.05, `첫 쓰기가 0 이 아니다 (실제 ${writes[0]})`);
  assert.ok(Math.abs(writes[0] - fadeGain) < 0.12, `페이드 곡선 값(≈${fadeGain})으로 시작한다 (실제 ${writes[0]})`);
  assert.equal(el.muted, false, '처음부터 unmuted 로 재생한다');
  assert.equal(el.paused, false, '재생을 걸었다');
});
