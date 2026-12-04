'use strict';

/* V1·V2 비디오 클립 소리 = <video> 요소 경로 (v52) 회귀 테스트

   왜: v51 은 페이드·볼륨<1·오클루전 클립의 소리를 ClipAudioRouter(AudioBufferSourceNode)로
   냈다. 비디오 파일 전체를 decodeAudioData 로 풀면 iPhone 에서 메모리·CPU 가 폭주해
   영상까지 버벅이고, 0.25초 오차마다 stop/start 하며 소리가 끊겼다.
   v52 는 V1·V2 비디오 클립을 원래의 <video> 요소 재생 경로로 되돌린다.
   오클루전 컬링(그리기 생략)은 유지하되, 가려진 클립도 소리가 나야 하면(hear) <video> 를
   멈추지 않는다 — 화면에서 빠졌다고 요소를 세우면 그 클립의 소리까지 죽는다.

   확인 항목
   1) 페이드가 걸린 V1 클립 — 디코딩 0회 · 버퍼 보이스 없음 · <video> 가 소리를 내고 페이드가 요소 볼륨에 반영
   2) 볼륨<1 도 요소 볼륨 / 페이드·볼륨 조절이 없으면 그대로 요소
   3) 오클루전 — 가려진 V1 이라도 hear 면 <video> 는 계속 재생 (그리기만 생략)
   4) 오클루전 — 가려지고 음소거(hear=false)면 <video> 를 쉬게 한다 (디코더 절약)
   5) 가려진 하위 V2 레이어도 hear 면 계속 재생 · 음소거면 쉰다
   6) setBufferPath(false)/setOcclusionCull(false) — 내보내기에서도 요소 경로 그대로 (버퍼 없음)
   7) speed 가 <video>.playbackRate 에 반영된다
   8) ClipAudioRouter 클래스는 더 이상 존재하지 않는다 (무거운 디코딩 경로 제거)
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web');
const read = (f) => fs.readFileSync(path.join(WEB, 'js', f), 'utf8');

const SR = 48000;

/* ---------------------------------------------------------------- 가짜 브라우저 */
function makeElement(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    style: {}, dataset: {}, paused: true, muted: false, volume: 1,
    currentTime: 0, duration: 20, readyState: 2, playsInline: false, preload: '', src: '',
    playbackRate: 1,
    listeners: {},
    play() { el.paused = false; return Promise.resolve(); },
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
  const len = Math.round((seconds || 2) * SR);
  const data = [];
  for (let c = 0; c < (channels || 2); c++) data.push(new Float32Array(len));
  return {
    length: len, numberOfChannels: data.length, sampleRate: SR, duration: len / SR,
    getChannelData: (c) => data[c],
  };
}

function makeContext(state) {
  const ctx = {
    state: state || 'running',
    currentTime: 0,
    destination: { name: 'destination' },
    sources: [],
    gains: [],
    decodeCalls: 0,
    createBufferSource() {
      const src = {
        buffer: null, loop: false, loopStart: 0, loopEnd: 0, started: null, stopped: false,
        playbackRate: { value: 1 },
        connect() {}, disconnect() {},
        start(when, off) { src.started = { when, off }; },
        stop() { src.stopped = true; },
      };
      ctx.sources.push(src);
      return src;
    },
    createGain() {
      const node = {
        gain: { value: 1, setTargetAtTime(v) { node.gain.value = v; } },
        connect() {}, disconnect() {},
      };
      ctx.gains.push(node);
      return node;
    },
    async decodeAudioData() {
      ctx.decodeCalls += 1;
      return makeBuffer(30, 2);
    },
    resume() { ctx.state = 'running'; return Promise.resolve(); },
    close() {},
  };
  return ctx;
}

function makeFile(name, opts) {
  const o = opts || {};
  return {
    name: name || 'take.mp4',
    type: o.type || 'video/mp4',
    size: 2048,
    arrayBuffer: o.arrayBuffer || (async () => new ArrayBuffer(64)),
  };
}

function loadAll(ctx) {
  const doc = {
    body: { appendChild() {} },
    createElement: (tag) => makeElement(tag),
  };
  const win = {
    document: doc,
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL() {} },
    Blob: class Blob { constructor(parts, cfg) { this.parts = parts; this.type = (cfg && cfg.type) || ''; } },
    AudioContext: function AudioContextStub() { return ctx; },
    fetch: async () => ({ arrayBuffer: async () => new ArrayBuffer(64) }),
  };
  const sandbox = {
    window: win, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean,
    Promise, Error, Float32Array, Uint8Array, Int16Array, DataView, ArrayBuffer, Uint8ClampedArray,
    parseFloat, parseInt, isFinite, setTimeout, clearTimeout,
    document: doc, URL: win.URL, Blob: win.Blob, AudioContext: win.AudioContext, fetch: win.fetch,
    requestAnimationFrame: (fn) => fn(),
  };
  vm.createContext(sandbox);
  for (const f of ['state.js', 'render-core.js', 'audio.js', 'player.js']) {
    vm.runInContext(read(f), sandbox, { filename: f });
  }
  win.SE.sfx = { sharedContext: () => ctx };
  return win.SE;
}

/* ---------------------------------------------------------------- 도우미 */
const ENV = { SE: null, ctx: null };

function freshEnv(state) {
  ENV.ctx = makeContext(state || 'running');
  ENV.SE = loadAll(ENV.ctx);
  return { SE: ENV.SE, ctx: ENV.ctx };
}

const SE = () => ENV.SE;
const S = () => ENV.SE.state;

function projectWithClip(over) {
  const St = S();
  const p = St.createProject();
  p.clips.push(St.createClip(Object.assign({
    id: 'c1', kind: 'video', mediaId: 'm1', name: 'take.mp4',
    sourceDuration: 20, start: 0, end: 4, speed: 1, volume: 1,
    fadeIn: 0, fadeOut: 0,
  }, over || {})));
  St.syncTracks(p);
  return p;
}

function addLayer(p, over) {
  const St = S();
  const v2 = St.addTrack(p, 'video');
  const item = St.normalizeLayerItem(Object.assign({
    id: 'L1', kind: 'video', mediaId: 'm2', name: 'over.mp4',
    tlStart: 0, start: 0, end: 4, x: 0.5, y: 0.5, scale: 1,
    width: 1080, height: 1920, volume: 1, speed: 1, trackId: v2.id,
  }, over || {}));
  v2.items.push(item);
  St.syncTracks(p);
  return item;
}

function withLibrary(ids) {
  const se = SE();
  se.library = {
    get: (id) => (ids[id] ? Object.assign({ id }, ids[id]) : null),
    has: (id) => !!ids[id],
    list: () => [],
    touch() {},
  };
}

function makePlayer(project, sources) {
  const se = SE();
  const p = { project };
  const player = new se.Player(() => p.project, (clip) => {
    if (!clip) return null;
    return sources[clip.id] || sources[clip.mediaId] || null;
  }, () => {});
  player.getPipSource = () => null;
  return player;
}

/* ---------------------------------------------------------------- 1) V1 페이드 */
test('1) 페이드가 걸린 V1 클립 — 디코딩 없이 <video> 가 소리를 내고 페이드가 요소 볼륨에 실린다', () => {
  const { ctx } = freshEnv();
  withLibrary({ m1: { kind: 'video', file: makeFile(), url: 'blob:orig' } });
  const p = projectWithClip({ fadeIn: 1, fadeOut: 1 });
  const el = makeElement('video');
  const player = makePlayer(p, { m1: el });
  player.playing = true;
  player.t = 0.5;

  player.sync(false);
  player.sync(false);

  assert.equal(ctx.decodeCalls, 0, '비디오 클립을 decodeAudioData 로 풀지 않는다');
  assert.equal(ctx.sources.length, 0, 'AudioBufferSourceNode 를 만들지 않는다');
  assert.equal(el.paused, false, '<video> 가 직접 재생한다');
  assert.equal(el.muted, false, '요소가 소리를 낸다');
  assert.ok(Math.abs(el.volume - 0.5) < 0.02, `페이드 인 50% → 요소 볼륨 0.5 (실제 ${el.volume})`);
  assert.ok(Math.abs(el.currentTime - 0.5) < 0.05, '원본 0.5초 지점에 맞춰진다');

  /* 페이드 인이 끝나면 볼륨 1 */
  player.t = 2;
  player.sync(false);
  assert.ok(Math.abs(el.volume - 1) < 0.02, `페이드 인 뒤 볼륨 1 (실제 ${el.volume})`);

  /* 끝 0.5초 전 — 페이드 아웃 50% */
  player.t = 3.5;
  player.sync(false);
  assert.ok(Math.abs(el.volume - 0.5) < 0.03, `페이드 아웃 50% → 볼륨 0.5 (실제 ${el.volume})`);

  /* 일시정지하면 <video> 도 멈춘다 */
  player.playing = false;
  player.sync(true);
  assert.equal(el.paused, true, '일시정지 → 요소 정지');
});

/* ---------------------------------------------------------------- 2) 볼륨 1 미만 */
test('2) 볼륨<1 도 요소 볼륨 · 페이드·볼륨 조절이 없으면 그대로 요소 경로', () => {
  freshEnv();
  withLibrary({ m1: { kind: 'video', file: makeFile(), url: 'blob:orig' } });
  const p = projectWithClip({ volume: 0.4 });
  const el = makeElement('video');
  const player = makePlayer(p, { m1: el });
  player.playing = true;
  player.t = 2;
  player.sync(false);
  assert.equal(player.audioState().clipAudioPath, 'element', '요소 경로');
  assert.equal(ENV.ctx.decodeCalls, 0, '디코딩 0회');
  assert.equal(el.muted, false);
  assert.ok(Math.abs(el.volume - 0.4) < 0.02, `볼륨 0.4 (실제 ${el.volume})`);

  const p2 = projectWithClip({});
  const el2 = makeElement('video');
  const player2 = makePlayer(p2, { m1: el2 });
  player2.playing = true;
  player2.t = 2;
  player2.sync(false);
  assert.equal(el2.muted, false);
  assert.ok(Math.abs(el2.volume - 1) < 0.001);
});

/* ---------------------------------------------------------------- 3) 가려진 V1 · 소리 O */
test('3) 오클루전 — 가려진 V1 이라도 소리가 나야 하면 <video> 를 멈추지 않는다', () => {
  freshEnv();
  withLibrary({ m1: { kind: 'video', file: makeFile(), url: 'blob:orig' }, m2: { kind: 'image' } });
  const p = projectWithClip({ fadeIn: 0.5, fadeOut: 0.5 });
  addLayer(p, { kind: 'image', mediaId: 'm2' });          /* 화면 전체를 덮는 불투명 레이어 */
  const v1 = makeElement('video');
  const img = makeImage();
  const player = makePlayer(p, { m1: v1, m2: img, L1: img });
  player.playing = true;
  player.t = 1;

  player.sync(false);
  player.sync(false);

  const st = player.audioState();
  assert.equal(st.occluded.v1, true, 'V1 은 화면에서 가려졌다');
  assert.equal(v1.paused, false, '<video> 는 계속 재생한다 (소리)');
  assert.equal(player.liveElements().has(v1), true, '디코더를 놓지 않는다');
  assert.equal(ENV.ctx.decodeCalls, 0, '디코딩 없음');
});

/* ---------------------------------------------------------------- 4) 가려진 V1 · 소리 X */
test('4) 오클루전 — 가려지고 음소거(hear=false)면 <video> 를 쉬게 한다', () => {
  freshEnv();
  withLibrary({ m1: { kind: 'video', file: makeFile(), url: 'blob:orig' }, m2: { kind: 'image' } });
  const p = projectWithClip({});
  addLayer(p, { kind: 'image', mediaId: 'm2' });
  const v1 = makeElement('video');
  const img = makeImage();
  const player = makePlayer(p, { m1: v1, m2: img, L1: img });
  player.playing = true;
  player.t = 1;

  /* 먼저 소리가 나는 상태로 재생해 요소를 붙잡게 한다 */
  p.tracks.find(t => t.legacy === 'clips').mute = false;
  player.sync(false);
  assert.equal(v1.paused, false);

  /* 클립을 음소거 — 가려져 있고 소리도 없으니 쉰다 */
  p.clips[0].muted = true;
  player.sync(false);
  assert.equal(v1.paused, true, '가려지고 음소거면 <video> 를 멈춘다');
  assert.equal(player.liveElements().has(v1), false, '디코더를 붙잡지 않는다');
});

/* ---------------------------------------------------------------- 5) 가려진 V2 */
test('5) 가려진 하위 V2 레이어 — hear 면 계속 재생, 음소거면 쉰다', () => {
  freshEnv();
  withLibrary({
    m1: { kind: 'video', file: makeFile(), url: 'blob:orig' },
    m2: { kind: 'video', file: makeFile(), url: 'blob:orig' },
    m3: { kind: 'image' },
  });
  const p = projectWithClip({});
  const mid = addLayer(p, { id: 'L1', kind: 'video', mediaId: 'm2' });
  /* 맨 위에 화면을 덮는 불투명 이미지 */
  const v3 = S().addTrack(p, 'video');
  v3.items.push(S().normalizeLayerItem({
    id: 'TOP', kind: 'image', mediaId: 'm3', name: 'top.png',
    tlStart: 0, start: 0, end: 4, x: 0.5, y: 0.5, scale: 1, width: 1080, height: 1920, trackId: v3.id,
  }));
  S().syncTracks(p);

  const v1 = makeElement('video');
  const v2 = makeElement('video');
  const top = makeImage();
  const player = makePlayer(p, { m1: v1, m2: v2, L1: v2, m3: top, TOP: top });
  player.playing = true;
  player.t = 1;

  player.sync(false);
  const st = player.audioState();
  assert.equal(st.occluded.v1, true, 'V1 이 가려졌다');
  assert.equal(st.occluded.below, 1, '아래 V2 레이어 L1 이 가려졌다');
  assert.equal(v2.paused, false, '가려진 레이어도 소리가 나면 계속 재생');

  mid.muted = true;
  player.sync(false);
  assert.equal(v2.paused, true, '음소거된 가려진 레이어는 쉰다');
});

/* ---------------------------------------------------------------- 6) 내보내기 경로 */
test('6) 내보내기(setBufferPath(false) + setOcclusionCull(false)) — 요소 경로 그대로, 버퍼 없음', () => {
  freshEnv();
  withLibrary({ m1: { kind: 'video', file: makeFile() } });
  const p = projectWithClip({ fadeIn: 1 });
  const el = makeElement('video');
  const player = makePlayer(p, { m1: el });
  player.playing = true;
  player.t = 1;
  player.sync(false);
  assert.equal(el.muted, false);

  player.setBufferPath(false);
  player.setOcclusionCull(false);
  player.sync(false);
  assert.equal(ENV.ctx.sources.length, 0, '내보내기에서도 클립 버퍼 보이스 없음');
  assert.equal(el.paused, false, '요소가 소리를 낸다 (탭 대상)');
  player.setBufferPath(true);
  player.setOcclusionCull(true);
  player.sync(false);
  assert.equal(ENV.ctx.sources.length, 0, '복귀해도 요소 경로');
});

/* ---------------------------------------------------------------- 7) 속도 */
test('7) speed 가 <video>.playbackRate 에 반영된다', () => {
  freshEnv();
  withLibrary({ m1: { kind: 'video', file: makeFile() } });
  const p = projectWithClip({ speed: 2, fadeIn: 1 });
  const el = makeElement('video');
  const player = makePlayer(p, { m1: el });
  player.playing = true;
  player.t = 0.5;
  player.sync(false);
  assert.equal(el.playbackRate, 2, '배속이 <video>.playbackRate 에 실린다');
  assert.ok(Math.abs(el.currentTime - 1) < 0.06, `원본 1초 지점(0.5×2배속) — 실제 ${el.currentTime}`);
});

/* ---------------------------------------------------------------- 8) 라우터 제거 */
test('8) ClipAudioRouter 는 더 이상 없다 — 무거운 클립 디코딩 경로가 사라졌다', () => {
  freshEnv();
  assert.equal(SE().audio.ClipAudioRouter, undefined, 'audio.js 에서 제거됨');
  const player = makePlayer(projectWithClip({}), {});
  assert.equal('clipAudio' in player, false, 'player 가 라우터를 만들지 않는다');
  assert.equal(typeof player._bufferWanted, 'undefined', '_bufferWanted 경로도 제거');
});
