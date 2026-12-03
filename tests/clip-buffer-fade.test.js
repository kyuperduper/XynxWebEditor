'use strict';

/* 전 트랙 AudioBuffer 오디오 페이드 (v51) 회귀 테스트

   왜: iOS Safari 는 <video>.volume · <audio>.volume 이 읽기 전용(1.0)이라 요소 볼륨으로 페이드를
   만들 수 없다. v50 은 '영상에서 분리한 오디오'만 AudioBuffer 로 우회했고, V1·V2 비디오 클립·BGM
   그리고 오클루전으로 화면 <video> 를 멈춘 클립의 소리는 여전히 요소 경로에 남아 있었다.
   v51 은 화면 요소를 muted 로 두고 ClipAudioRouter(AudioBufferSourceNode → GainNode)가 소리를 낸다.

   확인 항목
   1) 페이드가 걸린 V1 클립 → 버퍼 보이스 1개 · <video> 는 muted 로 화면만 · 페이드 곡선이 GainNode 에 반영
   2) 볼륨 < 1 도 버퍼 경로 / 페이드·볼륨 조절이 없으면 요소 경로 그대로
   3) 음소거 클립·이미지·프리즈·역재생은 버퍼 경로를 쓰지 않는다
   4) V2 레이어 클립도 같은 경로 (키 l:<clipId>)
   5) 오클루전으로 화면에서 빠진 V1 도 소리는 버퍼로 계속 난다 (<video> 는 쉼)
   6) setBufferPath(false) — 내보내기는 요소 경로로 돌아간다
   7) speed 가 BufferSource.playbackRate 에 반영된다
   8) BGM(A1) — 볼륨<1 이면 버퍼로, 볼륨 1 이면 요소로 (loop·offset 포함)
   9) 같은 mediaId 의 분리 오디오가 겹칠 때 한쪽만 페이드여도 공용 요소를 세우지 않는다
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

let CTX = null;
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
  CTX = ctx;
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

function loadAll() {
  const doc = {
    body: { appendChild() {} },
    createElement: (tag) => makeElement(tag),
  };
  const win = {
    document: doc,
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL() {} },
    Blob: class Blob { constructor(parts, cfg) { this.parts = parts; this.type = (cfg && cfg.type) || ''; } },
    AudioContext: function AudioContextStub() { return makeContext('running'); },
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
  return win.SE;
}

/* ---------------------------------------------------------------- 도우미 */
function projectWithClip(over) {
  const SE = ENV.SE;
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip(Object.assign({
    id: 'c1', kind: 'video', mediaId: 'm1', name: 'take.mp4',
    sourceDuration: 20, start: 0, end: 4, speed: 1, volume: 1,
    fadeIn: 0, fadeOut: 0,
  }, over || {})));
  S.syncTracks(p);
  return p;
}

function addLayer(p, over) {
  const S = ENV.SE.state;
  const v2 = S.addTrack(p, 'video');
  const item = S.normalizeLayerItem(Object.assign({
    id: 'L1', kind: 'video', mediaId: 'm2', name: 'over.mp4',
    tlStart: 0, start: 0, end: 4, x: 0.5, y: 0.5, scale: 1,
    width: 1080, height: 1920, volume: 1, speed: 1,
  }, over || {}));
  v2.items.push(item);
  S.syncTracks(p);
  return item;
}

function withLibrary(ids) {
  const SE = ENV.SE;
  SE.library = {
    get: (id) => (ids[id] ? Object.assign({ id }, ids[id]) : null),
    has: (id) => !!ids[id],
    list: () => [],
  };
}

function makePlayer(project, sources) {
  const SE = ENV.SE;
  const p = { project };
  const player = new SE.Player(() => p.project, (clip) => {
    if (!clip) return null;
    return sources[clip.id] || sources[clip.mediaId] || null;
  }, () => {});
  player.getPipSource = () => null;
  return player;
}

async function settle(player) {
  const router = player.clipAudio;
  if (!router) return;
  const jobs = Array.from(router.pending.values());
  if (jobs.length) await Promise.all(jobs);
}

const ENV = { SE: null };
ENV.SE = loadAll();
const SE = ENV.SE;
const S = SE.state;

function freshEnv(state) {
  ENV.SE = loadAll();
  const ctx = makeContext(state || 'running');
  ENV.SE.sfx = { sharedContext: () => ctx };
  return { SE: ENV.SE, ctx };
}

/* ---------------------------------------------------------------- 1) V1 페이드 */
test('1) 페이드가 걸린 V1 클립 — 버퍼로 소리를 내고 <video> 는 muted 로 화면만 그린다', async () => {
  const { ctx } = freshEnv();
  withLibrary({ m1: { kind: 'video', file: makeFile(), url: 'blob:orig' } });
  const p = projectWithClip({ fadeIn: 1, fadeOut: 1 });
  const el = makeElement('video');
  const player = makePlayer(p, { m1: el });
  player.playing = true;
  player.t = 0.5;

  player.sync(false);
  await settle(player);
  player.sync(false);

  assert.equal(player.clipAudio.voices.size, 1, 'BufferSource 보이스 1개');
  const voice = player.clipAudio.voices.get('c:c1');
  assert.ok(voice, '클립 키로 보이스가 걸린다');
  assert.ok(Math.abs(voice.src.started.off - 0.5) < 0.001, '원본 0.5초 지점에서 시작');
  assert.ok(Math.abs(voice.gain.gain.value - 0.5) < 0.02, `페이드 인 50% → gain 0.5 (실제 ${voice.gain.gain.value})`);
  assert.equal(el.muted, true, '<video> 는 음소거 (소리는 버퍼)');
  assert.equal(el.paused, false, '화면을 위해 <video> 는 계속 재생');
  assert.equal(ctx.sources.length, 1);

  /* 페이드 인이 끝나면 gain 1 */
  ctx.currentTime += 1;
  player.t = 1.6;
  player.sync(false);
  assert.ok(Math.abs(player.clipAudio.voices.get('c:c1').gain.gain.value - 1) < 0.02);

  /* 끝 0.5초 전 — 페이드 아웃 50% */
  ctx.currentTime += 2;
  player.t = 3.5;
  player.sync(false);
  const out = player.clipAudio.voices.get('c:c1').gain.gain.value;
  assert.ok(Math.abs(out - 0.5) < 0.05, `페이드 아웃 50% → gain 0.5 (실제 ${out})`);

  /* 일시정지하면 보이스를 멈춘다 */
  player.playing = false;
  player.sync(true);
  assert.equal(player.clipAudio.voices.size, 0, '일시정지 → 버퍼 정지');
});

/* ---------------------------------------------------------------- 2) 볼륨 / 요소 경로 */
test('2) 볼륨<1 은 버퍼, 페이드·볼륨 조절이 없으면 요소 경로 그대로', async () => {
  freshEnv();
  withLibrary({ m1: { kind: 'video', file: makeFile(), url: 'blob:orig' } });
  const p = projectWithClip({ volume: 0.4 });
  const el = makeElement('video');
  const player = makePlayer(p, { m1: el });
  player.playing = true;
  player.t = 2;

  player.sync(false);
  await settle(player);
  player.sync(false);
  assert.equal(player.clipAudio.voices.size, 1, '볼륨 0.4 도 버퍼 경로');
  assert.ok(Math.abs(player.clipAudio.voices.get('c:c1').gain.gain.value - 0.4) < 0.02);
  assert.equal(el.muted, true);

  /* 페이드·볼륨 조절이 없는 클립은 요소 볼륨 그대로 */
  const p2 = projectWithClip({});
  const el2 = makeElement('video');
  const player2 = makePlayer(p2, { m1: el2 });
  player2.playing = true;
  player2.t = 2;
  player2.sync(false);
  assert.equal(player2.clipAudio.voices.size, 0, '버퍼 경로를 쓰지 않는다');
  assert.equal(el2.muted, false, '요소가 소리를 낸다');
  assert.ok(Math.abs(el2.volume - 1) < 0.001);
});

/* ---------------------------------------------------------------- 3) 제외 조건 */
test('3) 음소거·이미지·프리즈·역재생은 버퍼 경로를 쓰지 않는다', async () => {
  freshEnv();
  withLibrary({ m1: { kind: 'video', file: makeFile() }, m2: { kind: 'image' } });
  const cases = [
    { name: '음소거', over: { muted: true, fadeIn: 1 }, src: () => makeElement('video') },
    { name: '이미지', over: { kind: 'image', fadeIn: 1 }, src: () => makeImage() },
    { name: '프리즈', over: { kind: 'freeze', fadeIn: 1 }, src: () => makeElement('video') },
    { name: '역재생', over: { reverse: true, fadeIn: 1 }, src: () => makeElement('video') },
  ];
  for (const c of cases) {
    const p = projectWithClip(c.over);
    const el = c.src();
    const player = makePlayer(p, { m1: el });
    player.playing = true;
    player.t = 2;
    player.sync(false);
    await settle(player);
    player.sync(false);
    assert.equal(player.clipAudio.voices.size, 0, `${c.name}: 버퍼 보이스 없음`);
  }
});

/* ---------------------------------------------------------------- 4) V2 레이어 */
test('4) V2 레이어 클립도 같은 버퍼 경로를 쓴다 (키 l:<id>)', async () => {
  freshEnv();
  withLibrary({ m1: { kind: 'video', file: makeFile() }, m2: { kind: 'video', file: makeFile() } });
  const p = projectWithClip({});
  const item = addLayer(p, { fadeIn: 0.5, fadeOut: 0.5 });
  const v1 = makeElement('video');
  const v2 = makeElement('video');
  const player = makePlayer(p, { m1: v1, m2: v2, L1: v2 });
  player.playing = true;
  player.t = 1;

  player.sync(false);
  await settle(player);
  player.sync(false);
  const voice = player.clipAudio.voices.get('l:L1');
  assert.ok(voice, '레이어 키 l:L1 보이스');
  assert.ok(Math.abs(voice.gain.gain.value - 1) < 0.02, '페이드가 끝난 구간 gain 1');
  assert.equal(v2.muted, true, '레이어 <video> 도 muted');
  assert.equal(v1.muted, false, 'V1 은 요소 경로 그대로');
});

/* ---------------------------------------------------------------- 5) 오클루전 */
test('5) 오클루전으로 화면에서 빠진 V1 도 소리는 버퍼로 계속 난다', async () => {
  freshEnv();
  withLibrary({ m1: { kind: 'video', file: makeFile() }, m2: { kind: 'image' } });
  const p = projectWithClip({ fadeIn: 1, fadeOut: 1 });
  addLayer(p, { kind: 'image', mediaId: 'm2' });      /* 화면 전체를 덮는 불투명 레이어 */
  const v1 = makeElement('video');
  const img = makeImage();
  const player = makePlayer(p, { m1: v1, m2: img, L1: img });
  player.playing = true;
  player.t = 1;

  player.sync(false);
  await settle(player);
  player.sync(false);

  const st = player.audioState();
  assert.equal(st.occluded.v1, true, 'V1 이 가려졌다');
  assert.equal(v1.paused, true, '가려진 V1 <video> 는 쉰다');
  assert.equal(player.liveElements().has(v1), false, '디코더를 붙잡지 않는다');
  assert.equal(player.clipAudio.voices.size, 1, '소리는 버퍼가 계속 낸다');
  assert.ok(Math.abs(player.clipAudio.voices.get('c:c1').gain.gain.value - 1) < 0.02);

  /* 가려진 채 페이드 아웃 구간이면 gain 이 줄어든다 */
  player.t = 3.6;
  player.sync(false);
  assert.ok(player.clipAudio.voices.get('c:c1').gain.gain.value < 0.5, '가려져 있어도 페이드 곡선이 산다');
});

/* ---------------------------------------------------------------- 6) 내보내기 */
test('6) setBufferPath(false) — 내보내기에서는 요소 경로로 돌아가고 보이스를 멈춘다', async () => {
  freshEnv();
  withLibrary({ m1: { kind: 'video', file: makeFile() } });
  const p = projectWithClip({ fadeIn: 1 });
  const el = makeElement('video');
  const player = makePlayer(p, { m1: el });
  player.playing = true;
  player.t = 1;
  player.sync(false);
  await settle(player);
  player.sync(false);
  assert.equal(player.clipAudio.voices.size, 1);

  player.setBufferPath(false);
  player.sync(false);
  assert.equal(player.clipAudio.voices.size, 0, '보이스를 멈춘다');
  assert.equal(el.muted, false, '요소가 소리를 낸다 (내보내기 탭)');

  player.setBufferPath(true);
  player.sync(false);
  assert.equal(player.clipAudio.voices.size, 1, '끝나면 다시 버퍼');
});

/* ---------------------------------------------------------------- 7) 속도 */
test('7) speed 가 BufferSource.playbackRate 에 반영된다', async () => {
  const { ctx } = freshEnv();
  withLibrary({ m1: { kind: 'video', file: makeFile() } });
  const p = projectWithClip({ speed: 2, fadeIn: 1 });
  const el = makeElement('video');
  const player = makePlayer(p, { m1: el });
  player.playing = true;
  player.t = 0.5;
  player.sync(false);
  await settle(player);
  player.sync(false);
  const v = player.clipAudio.voices.get('c:c1');
  assert.equal(v.src.playbackRate.value, 2, '2배속');
  assert.equal(v.rate, 2);
  void ctx;
});

/* ---------------------------------------------------------------- 8) BGM */
test('8) BGM — 볼륨<1 이면 AudioBuffer, 볼륨 1 이면 요소 경로 (loop·offset)', async () => {
  const { SE: se, ctx } = freshEnv();
  const p = S.createProject();
  p.bgm = Object.assign({}, p.bgm, {
    name: 'bgm.mp3', mediaId: 'm9', volume: 0.35, muted: false,
    trackStart: 0, trimStart: 1, trimEnd: 11, loop: true,
  });
  const bgm = new se.audio.BgmController();
  bgm.loadUrl('blob:bgm', 'bgm.mp3', 'm9');
  withLibrary({ m9: { kind: 'audio', file: makeFile('bgm.mp3', { type: 'audio/mpeg' }), url: 'blob:bgm' } });
  bgm.apply(p);
  bgm.syncTo(2, false);
  await bgm._decodeBuffer();
  bgm.syncTo(2, true);

  assert.ok(bgm.buffer, 'BGM 원본을 디코딩했다');
  assert.equal(bgm.voice ? 1 : 0, 1, '버퍼 보이스로 울린다');
  assert.equal(bgm.el.muted, true, '<audio> 는 쉰다');
  assert.equal(bgm.el.paused, true);
  assert.ok(Math.abs(bgm.voice.gain.gain.value - 0.35) < 0.01, '볼륨 0.35 는 GainNode');
  assert.ok(Math.abs(bgm.voice.offset - 3) < 0.001, 'trimStart 1 + 2초 = 파일 3초 지점');
  assert.equal(bgm.voice.loop, true);
  assert.equal(bgm.voice.loopStart, 1);
  assert.equal(bgm.voice.loopEnd, 11);

  /* 타임라인을 크게 건너뛰면 새 위치에서 다시 건다 */
  const first = bgm.voice.src;
  ctx.currentTime += 1;
  bgm.syncTo(8, true);
  assert.equal(first.stopped, true, '어긋난 소스는 멈춘다');
  assert.ok(Math.abs(bgm.voice.offset - 9) < 0.001, 'trimStart 1 + 8초');

  /* 볼륨 1 이면 요소 경로 (버퍼 보이스 없음) */
  p.bgm.volume = 1;
  bgm.apply(p);
  bgm.syncTo(2, true);
  assert.equal(bgm.voice, null, '볼륨 1 은 요소로');
  assert.equal(bgm.el.paused, false, '<audio> 가 재생된다');
  assert.equal(bgm.el.muted, false);

  /* 내보내기 중에는 버퍼를 끄고 요소 경로 */
  p.bgm.volume = 0.35;
  bgm.apply(p);
  bgm.setBufferPath(false);
  bgm.syncTo(2, true);
  assert.equal(bgm.voice, null);
  assert.equal(bgm.el.paused, false);
  assert.equal(bgm.el.muted, false);
  bgm.setBufferPath(true);
  bgm.syncTo(2, true);
  assert.ok(bgm.voice, '끝나면 다시 버퍼');
});

/* ---------------------------------------------------------------- 9) 공용 요소 */
test('9) 같은 mediaId 의 분리 오디오가 겹치면 공용 요소를 세우지 않는다', async () => {
  const { SE: se } = freshEnv();
  const mixer = new se.audio.TrackMixer();
  withLibrary({ m1: { kind: 'video', file: makeFile(), url: 'blob:orig' } });
  const p = S.createProject();
  const track = S.addTrack(p, 'audio');
  track.items.push(S.normalizeAudioItem({
    id: 'a1', mediaId: 'm1', name: 'take.mp4', sourceKind: 'video',
    start: 0, duration: 4, trimStart: 0, trimEnd: 4, sourceDuration: 20,
    volume: 1, fadeIn: 1, fadeOut: 1, trackId: track.id,
  }));
  track.items.push(S.normalizeAudioItem({
    id: 'a2', mediaId: 'm1', name: 'take.mp4', sourceKind: 'video',
    start: 0, duration: 4, trimStart: 5, trimEnd: 9, sourceDuration: 20,
    volume: 1, fadeIn: 0, fadeOut: 0, trackId: track.id,
  }));
  S.syncTracks(p);
  await mixer._decodeBuffer(track.items[0]);

  mixer.sync(p, 0.5, true);
  assert.equal(mixer.bufSources.size, 0, '버퍼로 빼앗지 않는다');
  const el = mixer.els.get('m1');
  assert.ok(el, '공용 요소 하나');
  assert.equal(el.muted, false, '요소가 세워지지 않았다 (두 블록 모두 들린다)');
  assert.equal(el.paused, false);

  /* 페이드 블록 하나만 있으면 그때는 버퍼로 (요소 없이) */
  track.items.splice(1, 1);
  S.syncTracks(p);
  mixer.sync(p, 0.5, true);
  assert.equal(mixer.bufSources.size, 1, '단독 페이드 블록은 버퍼로');
  assert.equal(mixer.els.get('m1').paused, true, '공용 요소는 세워 둔다');
});
