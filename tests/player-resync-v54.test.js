'use strict';

/* v54 — 소리 계곡 루프(에코 반복) · V1+V2 겹침 버벅임 회귀 테스트 (player.js)

   왜: v53 까지 _apply 는 재생 중 드리프트가 0.22초만 넘어도 <video>.currentTime 을 다시 썼다.
   iOS 는 currentTime 을 다시 쓰면 그 요소의 디코더·오디오 파이프라인을 새로 세우는데, 그 일이
   촘촘히 반복되면 소리가 계곡처럼 되감기며 같은 구간이 반복됐다(아이폰 실기 화면 녹화 제보).
   또 _checkUnmute 는 소리를 깨우려고 같은 위치를 currentTime 에 다시 써서 스스로 되감기를 만들었다.
   V1·V2 가 겹쳐 두 <video> 가 동시에 디코딩할 때는 시크·속도 재설정 한 번이 두 디코더를 함께
   흔들어 화면이 버벅였다.

   확인 항목 (v55 수치 — v54 는 0.85초 · 1.5초였다)
   1) 재생 중 재시크 임계치 0.45초 — 0.2~0.4초 드리프트로는 시크하지 않는다 (v53 은 0.22초)
   2) 요소별 재시크 쿨다운 0.8초 — 연달아 시크하지 않는다 (5초 재생에 8회 이하)
   3) _checkUnmute 는 currentTime 을 되감지 않고 play() 만 다시 건다
   4) V1+V2 동시 디코딩 중에는 playbackRate 를 0.02 미만 차이로 다시 쓰지 않는다
   5) V1+V2 동시 디코딩 중에는 클립 첫 프레임 촘촘 보정(0.05초) 시크를 건너뛴다
   6) 겹침이 끝나면 원래대로 동작한다 (보정·속도 반영)
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web');
const read = (f) => fs.readFileSync(path.join(WEB, 'js', f), 'utf8');

/* ---------------------------------------------------------------- 가짜 브라우저 */
function makeElement(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    style: {}, dataset: {}, paused: true, muted: false, volume: 1,
    currentTime: 0, duration: 20, readyState: 2, playsInline: false, preload: '', src: '',
    playbackRate: 1, playCalls: 0,
    listeners: {},
    play() { el.paused = false; el.playCalls += 1; return Promise.resolve(); },
    pause() { el.paused = true; },
    load() {}, remove() {}, removeAttribute() {}, appendChild() {},
    addEventListener(ev, fn) { (el.listeners[ev] = el.listeners[ev] || []).push(fn); },
  };
  return el;
}

function makeImage() {
  const el = makeElement('img');
  el.naturalWidth = 1080;
  el.naturalHeight = 1920;
  delete el.playbackRate;
  return el;
}

function makeBuffer(seconds, channels) {
  const len = Math.round((seconds || 2) * 48000);
  const data = [];
  for (let c = 0; c < (channels || 2); c++) data.push(new Float32Array(len));
  return { length: len, numberOfChannels: data.length, sampleRate: 48000, duration: len / 48000, getChannelData: (c) => data[c] };
}

function makeContext() {
  const ctx = {
    state: 'running', currentTime: 0, destination: { name: 'destination' },
    sources: [], gains: [], decodeCalls: 0,
    createBufferSource() {
      const src = {
        buffer: null, loop: false, loopStart: 0, loopEnd: 0, playbackRate: { value: 1 }, stopped: false,
        connect() {}, disconnect() {}, start() {}, stop() { src.stopped = true; },
      };
      ctx.sources.push(src);
      return src;
    },
    createGain() {
      const node = { gain: { value: 1, setTargetAtTime(v) { node.gain.value = v; } }, connect() {}, disconnect() {} };
      ctx.gains.push(node);
      return node;
    },
    createMediaElementSource() { throw new Error('v54: 요소를 WebAudio 로 라우팅하면 안 된다'); },
    async decodeAudioData() { ctx.decodeCalls += 1; return makeBuffer(20, 2); },
    resume() { ctx.state = 'running'; return Promise.resolve(); },
    close() {},
  };
  return ctx;
}

function makeFile() {
  return { name: 'take.mp4', type: 'video/mp4', size: 2048, arrayBuffer: async () => new ArrayBuffer(64) };
}

/* performance.now 를 우리가 돌리는 시계로 — 쿨다운(0.8초)을 결정적으로 검증한다 */
function loadAll(ctx, clock) {
  const doc = {
    body: { appendChild() {} },
    createElement: (tag) => (tag === 'canvas' ? makeCanvas() : makeElement(tag)),
  };
  const win = {
    document: doc,
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL() {} },
    AudioContext: function AudioContextStub() { return ctx; },
    fetch: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(64) }),
    performance: { now: () => clock.now },
  };
  const sandbox = {
    window: win, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean,
    Promise, Error, Float32Array, Uint8Array, Int16Array, DataView, ArrayBuffer, Uint8ClampedArray,
    WeakMap, WeakSet, parseFloat, parseInt, isFinite, setTimeout, clearTimeout,
    document: doc, URL: win.URL, AudioContext: win.AudioContext, fetch: win.fetch,
    performance: win.performance,
    requestAnimationFrame: (fn) => fn(),
  };
  vm.createContext(sandbox);
  for (const f of ['state.js', 'render-core.js', 'audio.js', 'player.js']) {
    vm.runInContext(read(f), sandbox, { filename: f });
  }
  win.SE.sfx = { sharedContext: () => ctx };
  return win.SE;
}

function makeCanvas() {
  const ctx2d = new Proxy({}, {
    get: (t, k) => {
      if (k === 'canvas') return null;
      return () => ({ addColorStop() {}, data: new Uint8ClampedArray(4), width: 1, height: 1 });
    },
    set: () => true,
  });
  return { tagName: 'CANVAS', width: 300, height: 150, getContext: () => ctx2d };
}

const ENV = {};

function freshEnv() {
  const clock = { now: 1000 };
  const ctx = makeContext();
  ENV.clock = clock;
  ENV.ctx = ctx;
  ENV.SE = loadAll(ctx, clock);
  return ENV;
}

function withLibrary(ids) {
  ENV.SE.library = {
    get: (id) => (ids[id] ? Object.assign({ id }, ids[id]) : null),
    has: (id) => !!ids[id],
    list: () => [], touch() {},
  };
}

function makePlayer(project, sources) {
  const player = new ENV.SE.Player(() => project, (clip) => {
    if (!clip) return null;
    return sources[clip.id] || sources[clip.mediaId] || null;
  }, () => {});
  player.getPipSource = () => null;
  return player;
}

function videoProject2Clips(over) {
  const S = ENV.SE.state;
  const p = S.createProject();
  const a = S.createClip(Object.assign({
    id: 'c1', kind: 'video', mediaId: 'm1', name: 'a.mp4',
    sourceDuration: 20, start: 0, end: 10, speed: 1, volume: 1, fadeIn: 0, fadeOut: 0,
  }, (over && over.c1) || {}));
  const b = S.createClip(Object.assign({
    id: 'c2', kind: 'video', mediaId: 'm2', name: 'b.mp4',
    sourceDuration: 20, start: 10, end: 19, speed: 1, volume: 1, fadeIn: 0, fadeOut: 0,
  }, (over && over.c2) || {}));
  p.clips.push(a, b);
  S.syncTracks(p);
  return p;
}

function addVideoLayer(p, over) {
  const S = ENV.SE.state;
  const v2 = S.addTrack(p, 'video');
  const item = S.normalizeLayerItem(Object.assign({
    id: 'L1', kind: 'video', mediaId: 'mv', name: 'over.mp4',
    tlStart: 0, start: 0, end: 9, x: 0.5, y: 0.5, scale: 1,
    width: 1080, height: 1920, volume: 1, speed: 1, trackId: v2.id,
  }, over || {}));
  v2.items.push(item);
  S.syncTracks(p);
  return item;
}

function addImageLayer(p, over) {
  const S = ENV.SE.state;
  const v2 = S.addTrack(p, 'video');
  const item = S.normalizeLayerItem(Object.assign({
    id: 'I1', kind: 'image', mediaId: 'mi', name: 'cover.png',
    tlStart: 0, start: 0, end: 9, x: 0.5, y: 0.5, scale: 1,
    width: 1080, height: 1920, trackId: v2.id,
  }, over || {}));
  v2.items.push(item);
  S.syncTracks(p);
  return item;
}

const LIB = {
  m1: { kind: 'video', file: makeFile(), url: 'blob:m1' },
  m2: { kind: 'video', file: makeFile(), url: 'blob:m2' },
  mv: { kind: 'video', file: makeFile(), url: 'blob:mv' },
  mi: { kind: 'image' },
};

/* ---------------------------------------------------------------- 1) 임계치 */
test('1) 재생 중에는 0.45초까지 기다린다 — 0.4초 드리프트로 시크하지 않는다 (v55)', () => {
  freshEnv();
  withLibrary(LIB);
  const p = videoProject2Clips();
  const el = makeElement('video');
  const player = makePlayer(p, { c1: el });
  player.playing = true;
  player.t = 1.0;
  el.currentTime = 1.0;
  player.sync(false);          /* 첫 프레임 — 같은 위치라 시크 없음 */

  /* 요소가 0.35초 뒤처진 상태 (v53 이면 0.22초를 넘어 즉시 시크했다) */
  el.currentTime = 0.65;
  player.t = 1.0;
  player.sync(false);
  assert.equal(player.audioState().writes.seeks, 0, '0.35초 드리프트로는 시크하지 않는다');

  el.currentTime = 0.6;        /* 0.4초 뒤처짐 — 새 임계치(0.45) 안쪽 */
  player.sync(false);
  assert.equal(player.audioState().writes.seeks, 0, '0.4초도 아직 기다린다');

  el.currentTime = 0.5;        /* 0.5초 — 임계치를 넘었다 */
  player.sync(false);
  assert.equal(player.audioState().writes.seeks, 1, '0.45초를 넘으면 한 번 맞춘다');
  assert.ok(Math.abs(el.currentTime - 1.0) < 0.01, '맞춘 위치로 이동');
});

test('2) 요소별 재시크 쿨다운 0.8초 — 재생 5초 동안 시크는 8회 이하다 (v55)', () => {
  const { clock } = freshEnv();
  withLibrary(LIB);
  const p = videoProject2Clips();
  const el = makeElement('video');
  const player = makePlayer(p, { c1: el });
  player.playing = true;
  let t = 1.0;
  el.currentTime = 1.0;
  player.t = t;
  player.sync(false);

  /* 요소가 재생 클록의 절반 속도로만 나아간다 → 드리프트가 계속 쌓인다 */
  for (let i = 0; i < 150; i++) {           /* 150프레임 × 33ms ≈ 5초 */
    clock.now += 33;
    t += 0.033;
    el.currentTime += 0.016;
    player.t = t;
    player.sync(false);
  }
  const writes = player.audioState().writes.seeks;
  /* v53(0.22초 임계·쿨다운 없음)이면 0.017초/프레임 × 50프레임마다 = 5초에 20회 안팎이었다 */
  assert.ok(writes >= 3, `한 번은 맞춘다 (실제 ${writes}회)`);
  assert.ok(writes <= 8, `0.8초 쿨다운으로 8회 이하 (실제 ${writes}회)`);
  assert.equal(el.paused, false, '재생은 계속된다');
});

test('3) _checkUnmute 는 currentTime 을 되감지 않는다 — play() 만 다시 건다', () => {
  const { clock } = freshEnv();
  withLibrary(LIB);
  const p = videoProject2Clips();
  const el = makeElement('video');
  const player = makePlayer(p, { c1: el });
  el.paused = true;
  el.currentTime = 3.2;
  player._armUnmute(el);            /* 경계에서 언뮤트한 요소 */
  clock.now += 700;                 /* UNMUTE_GUARD(0.6초)가 지났다 */
  player._checkUnmute(el, 1);
  assert.equal(el.currentTime, 3.2, '같은 위치를 다시 쓰지 않는다 (에코 루프 제거)');
  assert.equal(el.paused, false, '재생은 다시 건다');
  assert.ok(el.playCalls >= 2, `play() 재시도 (실제 ${el.playCalls}회)`);
});

/* ---------------------------------------------------------------- 4) 겹침 */
test('4) V1+V2 동시 디코딩 중에는 playbackRate 를 0.02 미만 차이로 다시 쓰지 않는다', () => {
  freshEnv();
  withLibrary(LIB);
  const p = videoProject2Clips({ c1: { speed: 1.01 } });
  addVideoLayer(p, { scale: 0.4 });        /* 화면을 덮지 않는 V2 — V1 과 함께 디코딩된다 */
  const v1 = makeElement('video');
  const v2 = makeElement('video');
  const player = makePlayer(p, { c1: v1, mv: v2, L1: v2 });
  player.playing = true;
  player.t = 2;
  v1.currentTime = 2;
  v2.currentTime = 2;

  player.sync(false);
  const st = player.audioState();
  assert.equal(st.overlap, true, 'V1·V2 가 함께 디코딩 중');
  assert.equal(st.writes.rates, 0, '1% 속도 차이는 겹침 중에 다시 쓰지 않는다');
  assert.equal(v1.paused, false, 'V1 재생 유지');
  assert.equal(v2.paused, false, 'V2 재생 유지');

  /* 겹침이 끝나면(레이어 제거) 속도는 정확히 반영된다 */
  p.tracks.find(tr => tr.items && tr.items.some(it => it.id === 'L1')).items.length = 0;
  ENV.SE.state.syncTracks(p);
  player.sync(false);
  assert.equal(player.audioState().overlap, false, '이제 겹침이 아니다');
  assert.ok(player.audioState().writes.rates >= 1, '속도 1.01 을 요소에 반영한다');
  assert.ok(Math.abs(v1.playbackRate - 1.01) < 0.001, `playbackRate 1.01 (실제 ${v1.playbackRate})`);
});
test('5) V1+V2 동시 디코딩 중에는 클립 첫 프레임 촘촘 보정(0.05초)을 건너뛴다', () => {
  freshEnv();
  withLibrary(LIB);
  const p = videoProject2Clips();
  addVideoLayer(p, { scale: 0.4 });
  const v1 = makeElement('video');
  const v2 = makeElement('video');
  const player = makePlayer(p, { c1: v1, mv: v2, L1: v2 });
  player.playing = true;
  player.t = 1.0;
  v1.currentTime = 0.7;                     /* 클립 시작 프레임에서 0.3초 늦다 */
  v2.currentTime = 1.0;
  player.sync(false);
  assert.equal(player.audioState().overlap, true);
  assert.equal(player.audioState().writes.seeks, 0, '겹침 중에는 그 시크를 건너뛴다');

  /* V2 레이어를 걷어내면 겹침이 끝난다 — 첫 프레임 촘촘 보정이 다시 동작한다 */
  p.tracks.find(tr => tr.items && tr.items.some(it => it.id === 'L1')).items.length = 0;
  ENV.SE.state.syncTracks(p);
  player._resyncFor = '';
  v1.currentTime = 0.7;
  player.sync(false);
  assert.equal(player.audioState().overlap, false, '겹침 종료');
  assert.equal(player.audioState().writes.seeks, 1, '첫 프레임 촘촘 보정이 다시 동작한다');
  assert.ok(Math.abs(v1.currentTime - 1.0) < 0.01, '시작 위치로 맞춘다');
});

/* ---------------------------------------------------------------- 6) 임계치 상수 */
test('6) 역재생·스크럽은 여전히 촘촘히 맞추고, 정지 중에는 0.04초로 맞춘다', () => {
  freshEnv();
  withLibrary(LIB);
  const p = videoProject2Clips({ c1: { reverse: true } });
  const el = makeElement('video');
  const player = makePlayer(p, { c1: el });
  player.playing = true;
  player.t = 1.0;
  el.currentTime = 0.9;                     /* 0.1초 어긋남 — 역재생은 0.05 임계 */
  player.sync(false);
  assert.equal(player.audioState().writes.seeks, 1, '역재생은 촘촘히 맞춘다');

  const p2 = videoProject2Clips();
  const el2 = makeElement('video');
  const player2 = makePlayer(p2, { c1: el2 });
  player2.playing = false;
  player2.t = 1.0;
  el2.currentTime = 0.9;
  player2.sync(true);
  assert.equal(player2.audioState().writes.seeks, 1, '정지·스크럽은 0.04~0.06초로 맞춘다');
});
