'use strict';

/* v66 — 분리 전 비디오 클립(V1·V2)의 페이드 인/아웃이 iOS 에서도 들리는가.

   사용자 제보: 비디오 클립(오디오를 떼지 않은 상태)에 페이드 인/아웃을 걸어도 아이폰 프리뷰에서
   소리가 서서히 커지거나 작아지지 않았다.

   원인: 클립 소리는 <video> 요소가 내는데, iOS Safari 의 <video>.volume 은 읽기 전용(1.0 고정)이라
   요소 volume 으로 만든 페이드가 아예 먹지 않았다. 100% 초과 볼륨·음성 보정만 쓰던
   WebAudio 버퍼 목소리(ClipVoiceMixer) 경로로 페이드 클립이 가지 않았던 것이 원인.

   수정(v66)
     · Player._wantClipVoice — fadeIn/fadeOut > 0 인 비디오 클립도 버퍼 목소리 경로 (이미지·프리즈·역재생 제외)
     · ClipVoiceMixer.syncAll — gain 이 0 인 페이드 인 시작에도 '의도(intent)'가 있으면 보이스를 걸어 두고
       setTargetAtTime 으로 올린다 (그 프레임에 요소로 새지 않게). 드리프트 재시크 0.25 → 0.65초.

   확인 항목
   1) _wantClipVoice — 페이드가 걸린 V1 비디오 클립은 true, 페이드 없으면 종전대로 요소 경로
   2) 페이드 인 시작(gain 0)에서도 보이스가 살아 있고 이후 곡선대로 올라간다
   3) 새 보이스는 GainNode 0 에서 시작해 setTargetAtTime 으로 목표 gain 까지 간다
   4) 의도가 없는 클립(음소거)은 보이스를 걸지 않는다
   5) 재시크 임계치가 0.65초로 완화됐다 (페이드 중 0.25~0.65초 오차로 다시 걸지 않는다)
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web', 'js');

class FakeVideo {
  constructor(label) {
    this.label = label || '';
    this.dataset = {}; this.style = { cssText: '' };
    this._ct = 0; this.paused = true; this.duration = 10; this.readyState = 2;
    this.playbackRate = 1; this.volume = 1; this.muted = true; this.playsInline = false;
    this.preload = ''; this.crossOrigin = ''; this.src = '';
    this.calls = { play: 0, pause: 0, seeks: [] };
  }
  get currentTime() { return this._ct; }
  set currentTime(v) { this.calls.seeks.push(v); this._ct = v; }
  addEventListener() {} removeEventListener() {} remove() {} load() {}
  play() { this.calls.play += 1; this.paused = false; return Promise.resolve(); }
  pause() { this.calls.pause += 1; this.paused = true; }
  removeAttribute() {}
}

class FakeParam {
  constructor(v) { this.value = v; this.targets = []; }
  setTargetAtTime(v) { this.value = v; this.targets.push(v); }
}
class FakeNode {
  constructor(kind) { this.kind = kind; }
  connect(n) { return n; }
  disconnect() {}
}
class FakeCtx {
  constructor() {
    this.state = 'running'; this.currentTime = 0;
    this.destination = new FakeNode('dest');
    this.created = { source: [], gain: [], filter: [], comp: [] };
  }
  createBufferSource() {
    const s = new FakeNode('source');
    s.buffer = null; s.playbackRate = new FakeParam(1); s.loop = false;
    s.onended = null; s.started = null; s.stopped = false;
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
    f.type = 'lowpass'; f.frequency = new FakeParam(350);
    this.created.filter.push(f);
    return f;
  }
  createDynamicsCompressor() {
    const c = new FakeNode('comp');
    c.threshold = new FakeParam(-24); c.knee = new FakeParam(30); c.ratio = new FakeParam(12);
    c.attack = new FakeParam(0.003); c.release = new FakeParam(0.25);
    this.created.comp.push(c);
    return c;
  }
  decodeAudioData() {
    return Promise.resolve({ duration: 10, length: 480000, numberOfChannels: 2, sampleRate: 48000 });
  }
  close() { return Promise.resolve(); }
}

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

function addMedia(env, id) {
  env.lib.set(id, {
    id, kind: 'video', name: id + '.mp4', duration: 10,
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

test('1) _wantClipVoice — 페이드가 걸린 비디오 클립은 버퍼 목소리 경로, 없으면 요소 경로', () => {
  const env = load();
  addMedia(env, 'm1');
  const { player } = makePlayer(env, [{ id: 'c1', kind: 'video', mediaId: 'm1', start: 0, end: 4, volume: 1 }]);
  /* 준비 판단(ready)은 디코딩 결과에 달렸으므로 여기서는 '경로 선택 규칙'만 본다 */
  player.clipVoice.ready = () => true;
  const base = { id: 'c1', kind: 'video', mediaId: 'm1', volume: 1, sourceDuration: 10 };
  assert.equal(player._wantClipVoice(base, 1), false, '페이드 없음 → 요소 경로');
  assert.equal(player._wantClipVoice(Object.assign({}, base, { fadeIn: 1 }), 0.5), true, '페이드 인');
  assert.equal(player._wantClipVoice(Object.assign({}, base, { fadeOut: 2 }), 0.2), true, '페이드 아웃');
  assert.equal(player._wantClipVoice(Object.assign({}, base, { kind: 'image', fadeIn: 1 }), 1), false, '이미지');
  assert.equal(player._wantClipVoice(Object.assign({}, base, { kind: 'freeze', fadeIn: 1 }), 1), false, '프리즈');
  assert.equal(player._wantClipVoice(Object.assign({}, base, { fadeIn: 1, reverse: true }), 1), false, '역재생');
  player.setBufferPath(false);
  assert.equal(player._wantClipVoice(Object.assign({}, base, { fadeIn: 1 }), 1), false, '내보내기는 요소 탭');
});

test('2) 페이드 인 시작(gain 0)에서도 보이스가 살아 있고 곡선대로 올라간다', async () => {
  const env = load();
  addMedia(env, 'm1');
  const { player } = makePlayer(env, [{ id: 'c1', kind: 'video', mediaId: 'm1', start: 0, end: 4, volume: 1, fadeIn: 2 }]);
  player.playing = true;
  player.t = 0;
  player.sync(false);                 /* 첫 프레임 — 디코딩만 걸린다 */
  await tick(); await tick();
  env.ctx.currentTime = 0.05;
  player.sync(false);                 /* 디코딩 완료 — 보이스를 0 에서 건다 */
  let st = player.audioState();
  assert.equal(st.clipAudioPath, 'buffer', JSON.stringify(st.clipVoices));
  assert.ok(st.clipVoices[0].gain < 0.05, '페이드 인 시작 gain≈0: ' + st.clipVoices[0].gain);
  assert.equal(env.ctx.created.source.length, 1, '보이스를 걸어 두어 <video> 가 풀볼륨으로 새지 않는다');
  assert.equal(st.clips[0].muted, true, '<video> 는 무음');

  player.t = 1.0;                     /* 페이드 2초의 절반 */
  env.ctx.currentTime = 1.05;
  player.sync(false);
  st = player.audioState();
  assert.ok(Math.abs(st.clipVoices[0].gain - 0.5) < 0.02, '페이드 곡선 0.5: ' + st.clipVoices[0].gain);
  player.t = 2.5;                     /* 페이드 끝난 뒤 */
  env.ctx.currentTime = 2.55;
  player.sync(false);
  assert.ok(Math.abs(player.audioState().clipVoices[0].gain - 1) < 0.02, '끝나면 가득');
});

test('3) 새 보이스는 0 에서 시작해 setTargetAtTime 으로 목표 gain 까지 간다', async () => {
  const env = load();
  addMedia(env, 'm1');
  const { player } = makePlayer(env, [{ id: 'c1', kind: 'video', mediaId: 'm1', start: 0, end: 4, volume: 1, fadeOut: 2 }]);
  player.playing = true;
  player.t = 1.0;
  player.sync(false);
  await tick(); await tick();
  env.ctx.currentTime = 1.05;
  player.sync(false);
  const gainNode = env.ctx.created.gain[0];
  assert.ok(gainNode, 'GainNode 생성');
  assert.ok(Array.isArray(gainNode.gain.targets) && gainNode.gain.targets.length >= 1, 'setTargetAtTime 으로 올린다');
  assert.ok(Math.abs(gainNode.gain.value - 1) < 0.02, '목표 gain 1: ' + gainNode.gain.value);
});

test('4) 음소거된 페이드 클립은 보이스를 걸지 않는다', async () => {
  const env = load();
  addMedia(env, 'm1');
  const { player } = makePlayer(env, [{ id: 'c1', kind: 'video', mediaId: 'm1', start: 0, end: 4, volume: 1, fadeIn: 1, muted: true }]);
  player.playing = true;
  player.t = 0.5;
  player.sync(false);
  await tick(); await tick();
  player.sync(false);
  assert.equal(env.ctx.created.source.length, 0, '보이스를 만들지 않는다');
  assert.equal(player.audioState().clipAudioPath, 'element');
});

test('5) ClipVoiceMixer 재시크 임계치 0.65초 — 0.3초 오차로 다시 걸지 않는다', async () => {
  const env = load();
  addMedia(env, 'm1');
  const { player } = makePlayer(env, [{ id: 'c1', kind: 'video', mediaId: 'm1', start: 0, end: 6, volume: 1, fadeIn: 1 }]);
  player.playing = true;
  player.t = 1.0;
  player.sync(false);
  await tick(); await tick();
  env.ctx.currentTime = 1.0;
  player.sync(false);
  assert.equal(env.ctx.created.source.length, 1, '보이스 1개');
  /* 0.3초 어긋나게 시간을 밀어도 같은 보이스를 계속 쓴다 */
  player.t = 1.3;
  env.ctx.currentTime = 1.0;          /* ctx 시계는 그대로 — played(1.0) 와 want(1.3) 차 0.3 */
  player.sync(false);
  assert.equal(env.ctx.created.source.length, 1, '0.3초 오차로 재시작하지 않는다');
  assert.equal(env.ctx.created.source[0].stopped, false);
  /* 0.9초 어긋나면 다시 건다 */
  player.t = 1.9;
  env.ctx.currentTime = 1.0;
  player.sync(false);
  assert.equal(env.ctx.created.source[0].stopped, true, '0.65초를 넘으면 새로 건다');
  assert.equal(env.ctx.created.source.length, 2);
});
