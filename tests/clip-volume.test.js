'use strict';

/* v62 — 비디오 클립 볼륨 100% 초과(최대 300%)가 프리뷰에서 실제로 들리는가.

   사용자 제보: "볼륨 키우는 게 일단 프리뷰에선 확인이 안 돼. 키워도 그대로네.
   비디오랑 합쳐진 오디오에 해봤는데."

   원인: V1·V2 비디오 클립의 소리는 <video>.volume 으로 내는데, volume 은 1.0(100%)이 상한이라
   100~300% 로 올려도 프리뷰에서는 아무 변화가 없었다.

   수정(v62): volume > 100%(또는 음성 보정 speech) 클립만 원본 오디오를 디코딩해
   AudioBufferSourceNode → GainNode 로 내고, <video> 는 무음으로 둔다 (createMediaElementSource 금지).
   이 테스트가 확인하는 것:
     1) 100%   → 요소 경로 그대로 (volume 1.0, 버퍼 목소리 없음)
     2) 300%   → 버퍼 목소리 GainNode 값 3.0 (100% vs 300% 가 실제로 3배)
     3) 150%   → 1.5
     4) 페이드 인 중에는 3.0 × 페이드 곡선 (프리뷰 소리도 함께 작아진다)
     5) 버퍼 목소리가 소리를 내는 동안 <video> 는 무음 (두 번 들리지 않는다)
     6) 음성 보정(speech) → highpass 90Hz + 컴프레서를 거친다
     7) 역재생 클립은 버퍼 목소리를 쓰지 않는다 (요소 경로 — 역재생은 버퍼로 못 낸다)

   실행: node --test tests/clip-volume.test.js
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web', 'js');

/* ---------------------------------------------------------------- 가짜 <video> */
class FakeVideo {
  constructor(label) {
    this.label = label || '';
    this.dataset = {};
    this.style = { cssText: '' };
    this._ct = 0;
    this.paused = true;
    this.duration = 10;
    this.readyState = 2;
    this.playbackRate = 1;
    this.volume = 1;
    this.muted = true;
    this.playsInline = false;
    this.preload = '';
    this.crossOrigin = '';
    this.src = '';
    this.calls = { play: 0, pause: 0, seeks: [] };
  }
  get currentTime() { return this._ct; }
  set currentTime(v) { this.calls.seeks.push(v); this._ct = v; }
  addEventListener() {}
  removeEventListener() {}
  remove() {}
  load() {}
  play() { this.calls.play += 1; this.paused = false; return Promise.resolve(); }
  pause() { this.calls.pause += 1; this.paused = true; }
  removeAttribute() {}
}

/* ---------------------------------------------------------------- 가짜 WebAudio */
class FakeParam {
  constructor(v) { this.value = v; this.targets = []; }
  setTargetAtTime(v) { this.value = v; this.targets.push(v); }
}
class FakeNode {
  constructor(kind) { this.kind = kind; this.connected = []; }
  connect(n) { this.connected.push(n); return n; }
  disconnect() { this.connected = []; }
}
class FakeCtx {
  constructor() {
    this.state = 'running';
    this.currentTime = 0;
    this.destination = new FakeNode('dest');
    this.created = { source: [], gain: [], filter: [], comp: [] };
    this.closed = false;
  }
  createBufferSource() {
    const s = new FakeNode('source');
    s.buffer = null;
    s.playbackRate = new FakeParam(1);
    s.loop = false;
    s.onended = null;
    s.started = null;
    s.stopped = false;
    s.start = (when, offset) => { s.started = { when, offset }; };
    s.stop = () => { s.stopped = true; };
    this.created.source.push(s);
    return s;
  }
  createGain() {
    const g = new FakeNode('gain');
    g.gain = new FakeParam(1);
    this.created.gain.push(g);
    return g;
  }
  createBiquadFilter() {
    const f = new FakeNode('filter');
    f.type = 'lowpass';
    f.frequency = new FakeParam(350);
    this.created.filter.push(f);
    return f;
  }
  createDynamicsCompressor() {
    const c = new FakeNode('comp');
    c.threshold = new FakeParam(-24);
    c.knee = new FakeParam(30);
    c.ratio = new FakeParam(12);
    c.attack = new FakeParam(0.003);
    c.release = new FakeParam(0.25);
    this.created.comp.push(c);
    return c;
  }
  decodeAudioData() {
    return Promise.resolve({ duration: 10, length: 480000, numberOfChannels: 2, sampleRate: 48000 });
  }
  close() { this.closed = true; return Promise.resolve(); }
}

/* ---------------------------------------------------------------- 로더 */
function load() {
  const videos = [];
  const fakeDoc = {
    body: { appendChild() {} },
    createElement(tag) { const el = new FakeVideo('created:' + tag); videos.push(el); return el; },
  };
  const sandbox = {
    window: {}, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, WeakMap, WeakSet,
    Boolean, parseFloat, parseInt, isFinite, Promise, Uint8ClampedArray, Float32Array,
    document: fakeDoc,
    navigator: { userAgent: 'node-test', language: 'ko' },
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    fetch: () => Promise.reject(new Error('no network')),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    setTimeout, clearTimeout,
    indexedDB: undefined,
    AudioContext: FakeCtx,
    Image: function Image() { return { naturalWidth: 0, naturalHeight: 0 }; },
    FileReader: function FileReader() {},
  };
  sandbox.globalThis = sandbox;
  sandbox.window.window = sandbox.window;
  Object.assign(sandbox.window, {
    console, document: fakeDoc, navigator: sandbox.navigator, URL: sandbox.URL,
    fetch: sandbox.fetch, localStorage: sandbox.localStorage,
    setTimeout, clearTimeout, requestAnimationFrame: sandbox.requestAnimationFrame,
    cancelAnimationFrame: sandbox.cancelAnimationFrame,
    AudioContext: FakeCtx, IndexedDB: undefined,
  });
  for (const f of ['state.js', 'media.js', 'audio.js', 'player.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(WEB, f), 'utf8'), sandbox.window, { filename: f });
  }
  const SE = sandbox.window.SE;
  const ctx = new FakeCtx();
  SE.sfx = { sharedContext: () => ctx };
  return { SE, ctx, videos, lib: SE.library.items, FakeVideo };
}

function addMedia(env, id, kind) {
  env.lib.set(id, {
    id, kind: kind || 'video', name: id + '.mp4', duration: 10,
    file: { name: id + '.mp4', arrayBuffer: () => Promise.resolve(new ArrayBuffer(1024)) },
    video: new env.FakeVideo(id), url: 'blob:' + id, surfaces: new Map(),
  });
}

function makePlayer(env, clips) {
  const p = env.SE.state.createProject();
  for (const raw of clips) p.clips.push(env.SE.state.normalizeClip(raw));
  const getSource = (clip) => env.SE.media.sourceFor(clip, 'clip', env.SE.state.seamlessHeadId(p, clip));
  return { p, player: new env.SE.Player(() => p, getSource, () => {}) };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test('1) 볼륨 100% — 요소 경로 그대로 (버퍼 목소리 없음)', async () => {
  const env = load();
  addMedia(env, 'm1');
  const { player } = makePlayer(env, [{ id: 'c1', kind: 'video', mediaId: 'm1', start: 0, end: 4, volume: 1 }]);
  player.playing = true;
  player.t = 1.0;
  const map = player.sync(false);
  const st = player.audioState();
  assert.equal(st.clipAudioPath, 'element');
  assert.equal(st.clipVoices.length, 0);
  assert.equal(st.clips[0].volume, 1, '요소 volume 1.0');
  assert.equal(map.clip.id, 'c1');
});

test('2) 볼륨 300% — 프리뷰 소리가 GainNode 3.0 으로 실제로 3배', async () => {
  const env = load();
  addMedia(env, 'm1');
  const { player } = makePlayer(env, [{ id: 'c1', kind: 'video', mediaId: 'm1', start: 0, end: 4, volume: 3 }]);
  player.playing = true;
  player.t = 1.0;
  player.sync(false);                 /* 디코딩 시작 (아직 요소 경로) */
  await tick(); await tick();
  env.ctx.currentTime = 0.05;
  player.sync(false);                 /* 준비된 뒤 — 버퍼 목소리가 소리를 낸다 */
  const st = player.audioState();
  assert.equal(st.clipAudioPath, 'buffer', JSON.stringify(st.clipVoices));
  assert.equal(st.clipVoices.length, 1);
  assert.ok(Math.abs(st.clipVoices[0].gain - 3) < 1e-6, 'GainNode = 3.0 (300%): ' + st.clipVoices[0].gain);
  assert.equal(env.ctx.created.gain[0].gain.value, 3, '실제 GainNode 값도 3.0');
  assert.equal(st.clips[0].volume, 0, '<video> 는 무음 (두 번 들리지 않는다)');
  assert.equal(st.clips[0].muted, true);
});

test('3) 볼륨 150% — GainNode 1.5', async () => {
  const env = load();
  addMedia(env, 'm1');
  const { player } = makePlayer(env, [{ id: 'c1', kind: 'video', mediaId: 'm1', start: 0, end: 4, volume: 1.5 }]);
  player.playing = true;
  player.t = 1.0;
  player.sync(false);
  await tick(); await tick();
  env.ctx.currentTime = 0.05;
  player.sync(false);
  const st = player.audioState();
  assert.equal(st.clipAudioPath, 'buffer');
  assert.ok(Math.abs(st.clipVoices[0].gain - 1.5) < 1e-6, '1.5: ' + st.clipVoices[0].gain);
});

test('4) 페이드 인 중에는 300% × 페이드 곡선 (프리뷰 소리도 함께 올라온다)', async () => {
  const env = load();
  addMedia(env, 'm1');
  const { player } = makePlayer(env, [{ id: 'c1', kind: 'video', mediaId: 'm1', start: 0, end: 4, volume: 3, fadeIn: 1 }]);
  player.playing = true;
  player.t = 0.5;                     /* fadeIn 1초의 절반 → ×0.5 */
  player.sync(false);
  await tick(); await tick();
  env.ctx.currentTime = 0.05;
  player.sync(false);
  const st = player.audioState();
  assert.equal(st.clipAudioPath, 'buffer');
  assert.ok(Math.abs(st.clipVoices[0].gain - 1.5) < 1e-3, '3.0 × 0.5 = 1.5: ' + st.clipVoices[0].gain);
});

test('5) 볼륨 0%·음소거 클립은 버퍼 목소리를 걸지 않는다', async () => {
  const env = load();
  addMedia(env, 'm1');
  const { player } = makePlayer(env, [{ id: 'c1', kind: 'video', mediaId: 'm1', start: 0, end: 4, volume: 0 }]);
  player.playing = true;
  player.t = 1.0;
  player.sync(false);
  await tick(); await tick();
  player.sync(false);
  const st = player.audioState();
  assert.equal(st.clipAudioPath, 'element');
  assert.equal(env.ctx.created.source.length, 0, '보이스를 만들지 않는다');
});

test('6) 음성 보정(speech) — highpass 90Hz + 컴프레서를 거친다 (볼륨 100%여도)', async () => {
  const env = load();
  addMedia(env, 'm1');
  const { player } = makePlayer(env, [{
    id: 'c1', kind: 'video', mediaId: 'm1', start: 0, end: 4, volume: 1, voice: 'speech',
  }]);
  player.playing = true;
  player.t = 1.0;
  player.sync(false);
  await tick(); await tick();
  env.ctx.currentTime = 0.05;
  player.sync(false);
  const st = player.audioState();
  assert.equal(st.clipAudioPath, 'buffer', 'speech 는 버퍼 목소리로 낸다');
  assert.equal(env.ctx.created.filter.length, 1, 'highpass 필터');
  assert.equal(env.ctx.created.filter[0].type, 'highpass');
  assert.equal(env.ctx.created.filter[0].frequency.value, 90);
  assert.equal(env.ctx.created.comp.length, 1, '컴프레서');
  assert.ok(env.ctx.created.comp[0].ratio.value >= 2, '컴프레서 비율');
});

test('7) 역재생 클립은 버퍼 목소리를 쓰지 않는다 (요소 경로)', async () => {
  const env = load();
  addMedia(env, 'm1');
  const { player } = makePlayer(env, [{
    id: 'c1', kind: 'video', mediaId: 'm1', start: 0, end: 4, volume: 3, reverse: true,
  }]);
  player.playing = true;
  player.t = 1.0;
  player.sync(false);
  await tick(); await tick();
  player.sync(false);
  const st = player.audioState();
  assert.equal(st.clipAudioPath, 'element');
  assert.equal(env.ctx.created.source.length, 0);
});

test('8) 정지·시크하면 보이스를 멈춘다 (일시정지 중 소리가 남지 않는다)', async () => {
  const env = load();
  addMedia(env, 'm1');
  const { player } = makePlayer(env, [{ id: 'c1', kind: 'video', mediaId: 'm1', start: 0, end: 4, volume: 3 }]);
  player.playing = true;
  player.t = 1.0;
  player.sync(false);
  await tick(); await tick();
  env.ctx.currentTime = 0.05;
  player.sync(false);
  assert.equal(player.audioState().clipAudioPath, 'buffer');
  player.pause();
  const st = player.audioState();
  assert.equal(st.clipAudioPath, 'element');
  assert.equal(st.clipVoices.length, 0);
  assert.equal(env.ctx.created.source[0].stopped, true, '보이스를 stop() 했다');
});

test('9) 내보내기(요소 탭)에서는 버퍼 목소리를 쓰지 않는다 — 녹화에 소리가 담기게', async () => {
  const env = load();
  addMedia(env, 'm1');
  const { player } = makePlayer(env, [{ id: 'c1', kind: 'video', mediaId: 'm1', start: 0, end: 4, volume: 3 }]);
  player.setBufferPath(false);
  player.playing = true;
  player.t = 1.0;
  player.sync(false);
  await tick(); await tick();
  player.sync(false);
  const st = player.audioState();
  assert.equal(st.clipAudioPath, 'element');
  assert.equal(env.ctx.created.source.length, 0);
});
