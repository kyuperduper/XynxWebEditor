'use strict';

/* audio.js — 페이드가 걸린 분리 오디오의 AudioBuffer 재생 (v50) 회귀 테스트

   왜: iOS Safari 는 <video>.volume 이 읽기 전용이고, <video> 에 createMediaElementSource 를 걸면
   버벅이거나 무음이 된다. WAV 로 인코딩해 <audio src="blob:"> 로 트는 것도 iOS 에서 불안정하다.
   그래서 페이드가 걸린 순수 오디오(영상에서 분리한 소리·일반 오디오 파일)만 원본을 한 번 디코딩해
   AudioBufferSourceNode → GainNode → destination 으로 직접 재생한다 (v53 에서 일반 오디오까지 확대).
   v56: 볼륨 < 100% 조건은 걷어냈다 — 기본 볼륨 0.8 때문에 모든 오디오가 디코딩되던 것을 막고,
   페이드가 걸린 아이템만 버퍼 경로를 탄다. BGM 은 요소 재생으로 돌아갔다.

   확인 항목
   1) _needsBuffer — 페이드가 걸린 순수 오디오(분리 오디오·일반 오디오)만 true (v56)
   2) 디코딩 캐시 — 같은 mediaId 를 두 번 디코딩하지 않는다 (진행 중 중복 방지)
   3) 디코딩 실패는 bufferFailed 에 남기고 <video> 폴백을 유지한다
   4) 재생 중 sync — BufferSource 가 페이드 위치(offset)에서 시작하고 GainNode 값이 페이드 곡선을 따른다
   5) 일시정지(!playing) → BufferSource 중지 · AudioContext 가 running 이 아니면 <video> 로 폴백
   6) 위치가 크게 어긋나면(시크) 이전 소스를 멈추고 새로 건다 — 재생 중 임계치는 0.6초
   7) clearAudioBufferCache — 버퍼·진행 중·실패 표시를 비우고 늦게 끝난 디코딩은 되살리지 않는다
   8) dropMedia — 원본이 사라지면 요소·버퍼를 함께 걷어낸다

   v52 추가: 디코딩 중에는 요소를 세워 두지 않고 먼저 재생하고(3b), 페이드인 시작 gain 0 에도
   보이스를 유지하며(4c), 잔차 0.6초 미만으로는 stop/start 하지 않는다(4d) · BGM 도 같다(6b·6c).
   v53: 일반 오디오 트랙도 _needsBuffer 대상 — tests/audio-track-fade.test.js 가 맡는다.
   v56: BGM 은 디코딩 경로를 쓰지 않는다 — 6b·6c 를 BGM 요소 재생 회귀로 교체.
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web');
const STATE_JS = fs.readFileSync(path.join(WEB, 'js', 'state.js'), 'utf8');
const AUDIO_JS = fs.readFileSync(path.join(WEB, 'js', 'audio.js'), 'utf8');

const SR = 48000;

/* ---------------------------------------------------------------- 가짜 브라우저 */
function makeElement(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    style: {}, dataset: {}, paused: true, muted: false, volume: 1,
    currentTime: 0, duration: 20, readyState: 2, playsInline: false, preload: '',
    play() { el.paused = false; return Promise.resolve(); },
    pause() { el.paused = true; },
    load() {}, remove() {}, removeAttribute() {}, appendChild() {}, addEventListener() {},
  };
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
    close() {},
  };
  return ctx;
}

/* 오디오 파일 스텁 — arrayBuffer() 는 필요하면 지연시킬 수 있다 */
function makeFile(name, opts) {
  const o = opts || {};
  return {
    name: name || 'take.mp4',
    type: o.type || 'video/mp4',
    size: o.size || 2048,
    arrayBuffer: o.arrayBuffer || (async () => new ArrayBuffer(64)),
  };
}

function loadAudio(opts) {
  const o = opts || {};
  const decoders = [];
  /* audio.js 는 (function(global){...})(window) 이므로 브라우저 API 는 window 에 둔다 */
  const win = {
    document: { body: { appendChild() {} }, createElement: (tag) => makeElement(tag) },
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL() {} },
    Blob: class Blob {
      constructor(parts, cfg) { this.parts = parts; this.type = (cfg && cfg.type) || ''; this.size = 8; }
    },
    /* decodeFile 은 디코딩 전용 AudioContext 를 새로 만든다 */
    AudioContext: function AudioContextStub() {
      const ctx = makeContext('running');
      decoders.push(ctx);
      return ctx;
    },
  };
  const sandbox = {
    window: win, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean,
    Promise, Error, Float32Array, Uint8Array, Int16Array, DataView, ArrayBuffer,
    parseFloat, parseInt, isFinite, setTimeout, clearTimeout,
    document: win.document, URL: win.URL, Blob: win.Blob, AudioContext: win.AudioContext,
    totalDecodeCalls: () => decoders.reduce((n, c) => n + c.decodeCalls, 0),
  };
  void o;
  vm.createContext(sandbox);
  vm.runInContext(STATE_JS, sandbox, { filename: 'state.js' });
  vm.runInContext(AUDIO_JS, sandbox, { filename: 'audio.js' });
  return { SE: win.SE, sandbox, decoders };
}

/* 영상 클립에서 소리를 떼어 낸 오디오 아이템 하나 (페이드 1초) 를 가진 프로젝트 */
function detachedProject(SE, fades) {
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({
    id: 'c1', kind: 'video', mediaId: 'm1', name: 'take.mp4',
    sourceDuration: 20, start: 0, end: 8, speed: 1, volume: 1,
    fadeIn: fades === false ? 0 : 1, fadeOut: fades === false ? 0 : 1,
  }));
  S.syncTracks(p);
  S.detachClipAudio(p, 'c1');
  const track = S.tracksOf(p, 'audio').filter(t => !t.legacy)[0];
  const item = S.trackItems(p, track)[0];
  return { project: p, track, item };
}

function withLibrary(SE, file) {
  SE.library = {
    get: (id) => (id === 'm1' ? { id: 'm1', kind: 'video', name: 'take.mp4', url: 'blob:orig', file } : null),
    has: (id) => id === 'm1',
    list: () => [],
  };
}

/* ---------------------------------------------------------------- 1) 판단 규칙 */
test('1) _needsBuffer — 페이드가 걸린 순수 오디오면 버퍼 재생을 쓴다 (v56)', () => {
  const { SE } = loadAudio();
  const mixer = new SE.audio.TrackMixer();
  assert.equal(mixer._needsBuffer({ mediaId: 'm1', sourceKind: 'video', kind: 'audio', volume: 1, fadeIn: 0.5 }), true);
  assert.equal(mixer._needsBuffer({ mediaId: 'm1', sourceKind: 'video', kind: 'audio', volume: 1, fadeOut: 2 }), true);
  assert.equal(mixer._needsBuffer({ mediaId: 'm1', sourceKind: 'video', kind: 'audio', volume: 1, fadeIn: 0, fadeOut: 0 }), false, '페이드 없음 + 볼륨 1');
  assert.equal(mixer._needsBuffer({ mediaId: 'm1', sourceKind: 'audio', volume: 1, fadeIn: 1 }), true, 'v53: 일반 오디오도 같은 버퍼 경로');
  assert.equal(mixer._needsBuffer({ mediaId: 'm1', sourceKind: 'audio', volume: 0.8, fadeIn: 0 }), false, 'v56: 볼륨 < 100% 만으로는 버퍼 경로가 아니다');
  assert.equal(mixer._needsBuffer({ mediaId: 'm1', kind: 'video', volume: 1, fadeIn: 1 }), false, 'V1·V2 비디오 클립 본체는 요소 경로');
  assert.equal(mixer._needsBuffer({ mediaId: '', sourceKind: 'video', fadeIn: 1 }), false, '원본 없음');
});

/* ---------------------------------------------------------------- 2) 디코딩 캐시 */
test('2) 디코딩 캐시 — 같은 mediaId 를 두 번 디코딩하지 않고 진행 중 요청은 같은 Promise 를 쓴다', async () => {
  const { SE, decoders } = loadAudio();
  withLibrary(SE, makeFile());
  const { item } = detachedProject(SE);
  const mixer = new SE.audio.TrackMixer();
  const first = mixer._decodeBuffer(item);
  const second = mixer._decodeBuffer(item);
  assert.equal(first, second, '진행 중 중복 디코딩을 막는다');
  const buf = await first;
  assert.ok(buf && buf.length > 0, 'AudioBuffer 를 받았다');
  assert.equal(mixer.bufferFor('m1'), buf, 'mediaId → AudioBuffer 로 캐시된다');
  assert.equal(mixer.bufferPending.size, 0, '끝나면 pending 이 비워진다');
  const decodeCalls = decoders.reduce((n, c) => n + c.decodeCalls, 0);
  assert.equal(decodeCalls, 1, '실제 디코딩은 1회');
  await mixer._decodeBuffer(item);
  const after = decoders.reduce((n, c) => n + c.decodeCalls, 0);
  assert.equal(after, 1, '캐시된 뒤에는 다시 디코딩하지 않는다');
});

/* ---------------------------------------------------------------- 3) 실패 폴백 */
test('3) 디코딩 실패는 bufferFailed 에 남기고 <video> 폴백을 유지한다', async () => {
  const { SE } = loadAudio();
  withLibrary(SE, makeFile('broken.mp4', { arrayBuffer: async () => { throw new Error('읽기 실패'); } }));
  const { project, item } = detachedProject(SE);
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };

  const buf = await mixer._decodeBuffer(item);
  assert.equal(buf, null, '디코딩 실패');
  assert.equal(mixer.bufferFailed.has('m1'), true, '실패를 기록한다');
  assert.equal(mixer.bufferFor('m1'), null);

  mixer.sync(project, 0.5, true);
  assert.equal(mixer.bufSources.size, 0, '버퍼 재생을 맡지 않는다');
  const el = mixer.els.get('m1');
  assert.ok(el && el.tagName === 'VIDEO', '<video> 요소로 폴백');
  assert.equal(el.paused, false, '폴백 요소가 재생된다');
});

test('3b) 디코딩 중에는 <video> 요소로 먼저 재생하고, 디코딩이 끝난 뒤에만 요소를 세운다', async () => {
  const { SE } = loadAudio();
  let release = null;
  const gate = new Promise((res) => { release = res; });
  withLibrary(SE, makeFile('slow.mp4', { arrayBuffer: async () => { await gate; return new ArrayBuffer(64); } }));
  const { project } = detachedProject(SE);
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };

  /* 재생 중인데 아직 디코딩 전 — 요소를 세워 두지 않고 <video> 로 먼저 재생한다 (무음 구간 방지) */
  mixer.sync(project, 0.5, true);
  const el = mixer.els.get('m1');
  assert.ok(el && el.tagName === 'VIDEO', '디코딩 중에도 <video> 로 소리를 낸다');
  assert.equal(el.paused, false, '기다리지 않고 재생');
  assert.equal(mixer.bufSources.size, 0, '아직 버퍼 소리는 없다');
  assert.equal(mixer.bufferPending.size, 1, '디코딩은 진행 중');

  release();
  await mixer.bufferPending.get('m1');
  mixer.sync(project, 0.5, true);
  assert.equal(mixer.bufSources.size, 1, '디코딩이 끝나면 버퍼로 재생한다');
  assert.equal(el.paused, true, '그때서야 요소를 세운다');
  assert.equal(el.muted, true, '요소는 음소거 (이중 재생 방지)');
});

/* ---------------------------------------------------------------- 4) 재생·페이드 */
test('4) 재생 중 sync — BufferSource 가 페이드 위치에서 시작하고 GainNode 가 페이드 곡선을 따른다', async () => {
  const { SE } = loadAudio();
  withLibrary(SE, makeFile());
  const { project, item } = detachedProject(SE);
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(item);

  /* 시작 0.5초 지점 — fadeIn 1초의 50% */
  mixer.sync(project, 0.5, true);
  assert.equal(mixer.bufSources.size, 1, '아이템 하나에 BufferSource 하나');
  const cur = mixer.bufSources.get(item.id);
  assert.ok(cur && cur.src.started, 'BufferSource 를 걸었다');
  assert.equal(cur.src.buffer, mixer.bufferFor('m1'));
  assert.ok(Math.abs(cur.src.started.off - 0.5) < 0.001, 'offset = 파일 안 위치(trimStart+local)');
  assert.ok(Math.abs(cur.gain.gain.value - 0.5) < 0.01, `페이드 인 50% → gain 0.5 (실제 ${cur.gain.gain.value})`);
  assert.equal(mixer.els.size, 0, '버퍼가 맡으면 <video> 를 만들지 않는다');

  /* 1.5초 — 페이드 인이 끝나 gain 1 */
  ctx.currentTime += 1;
  mixer.sync(project, 1.5, true);
  assert.equal(mixer.bufSources.size, 1, '계속 같은 소스를 쓴다');
  assert.equal(ctx.sources.length, 1, '새 소스를 만들지 않는다');
  const g = mixer.bufSources.get(item.id).gain.gain.value;
  assert.ok(Math.abs(g - 1) < 0.01, `페이드 인 뒤 gain 1 (실제 ${g})`);

  /* 끝 0.5초 — fadeOut 1초의 50% */
  ctx.currentTime += 6;
  mixer.sync(project, 7.5, true);
  const go = mixer.bufSources.get(item.id).gain.gain.value;
  assert.ok(Math.abs(go - 0.5) < 0.01, `페이드 아웃 50% → gain 0.5 (실제 ${go})`);
});

test('4b) 페이드가 걸린 아이템의 볼륨·음소거도 GainNode 로 반영된다', async () => {
  const { SE } = loadAudio();
  withLibrary(SE, makeFile());
  const { project, item } = detachedProject(SE);
  item.volume = 0.4;
  item.fadeIn = 1;
  item.fadeOut = 0;                    /* v56: 버퍼 경로는 페이드가 있어야 한다 */
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(item);
  mixer.sync(project, 2, true);
  const cur = mixer.bufSources.get(item.id);
  assert.ok(Math.abs(cur.gain.gain.value - 0.4) < 0.02, '아이템 볼륨 0.4 (페이드 인 끝)');
  item.muted = true;
  mixer.sync(project, 2, true);
  assert.ok(mixer.bufSources.get(item.id).gain.gain.value < 0.01, '음소거 → gain 0');
});

/* ---------------------------------------------------------------- 4c) 페이드인 시작 · 드리프트 */
test('4c) 페이드인 시작(gain 0)에도 보이스를 걸고 GainNode 0 에서 올린다', async () => {
  const { SE } = loadAudio();
  withLibrary(SE, makeFile());
  const { project, item } = detachedProject(SE);
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(item);

  mixer.sync(project, 0, true);                        /* 페이드 인 첫 지점 — gain 0 */
  const cur = mixer.bufSources.get(item.id);
  assert.ok(cur, 'gain 0 이어도 보이스를 건다 (다음 프레임에 다시 거는 끊김 없음)');
  assert.ok(Math.abs(cur.gain.gain.value) < 0.01, 'GainNode 는 0 에서 시작');

  ctx.currentTime += 0.25;
  mixer.sync(project, 0.25, true);
  const same = mixer.bufSources.get(item.id);
  assert.equal(same.src, cur.src, '같은 소스를 이어 쓴다');
  assert.ok(same.gain.gain.value > 0.2, '페이드가 자연스럽게 올라온다');
});

test('4d) 재생 중 위치 잔차 0.25~0.6초로는 다시 걸지 않는다 (임계치 0.6초)', async () => {
  const { SE } = loadAudio();
  withLibrary(SE, makeFile());
  const { project, item } = detachedProject(SE);
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(item);

  mixer.sync(project, 1, true);
  const first = mixer.bufSources.get(item.id).src;

  /* ctx 0.5초 흐르는 동안 타임라인은 0.2초만 진행 → 잔차 0.3초 */
  ctx.currentTime += 0.5;
  mixer.sync(project, 1.2, true);
  assert.equal(mixer.bufSources.get(item.id).src, first, '0.3초 잔차로는 stop/start 하지 않는다');

  /* 잔차가 0.6초를 넘으면 다시 건다 */
  ctx.currentTime += 1.0;
  mixer.sync(project, 1.2, true);
  assert.notEqual(mixer.bufSources.get(item.id).src, first, '0.6초를 넘으면 새 위치에서 다시 건다');
  assert.equal(ctx.sources.length, 2);
});

/* ---------------------------------------------------------------- 5) 정지·폴백 */
test('5) 일시정지·정지에서 BufferSource 를 멈추고, AudioContext 가 running 이 아니면 <video> 로 폴백한다', async () => {
  const { SE } = loadAudio();
  withLibrary(SE, makeFile());
  const { project, item } = detachedProject(SE);
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(item);

  mixer.sync(project, 0.5, true);
  const src = mixer.bufSources.get(item.id).src;
  mixer.sync(project, 0.5, false);
  assert.equal(mixer.bufSources.size, 0, '재생이 아니면 소스를 멈춘다');
  assert.equal(src.stopped, true, 'stop() 을 불렀다');

  mixer.sync(project, 0.5, true);
  assert.equal(mixer.bufSources.size, 1);
  mixer.pause();
  assert.equal(mixer.bufSources.size, 0, 'pause() 가 버퍼 재생도 멈춘다');

  ctx.state = 'suspended';
  mixer.sync(project, 0.5, true);
  assert.equal(mixer.bufSources.size, 0, 'suspended 면 버퍼 재생을 맡지 않는다');
  const el = mixer.els.get('m1');
  assert.ok(el && el.tagName === 'VIDEO', '<video> 로 폴백');
});

/* ---------------------------------------------------------------- 6) 시크 드리프트 */
test('6) 위치가 크게 어긋나면(시크) 이전 소스를 멈추고 새 위치에서 다시 건다', async () => {
  const { SE } = loadAudio();
  withLibrary(SE, makeFile());
  const { project, item } = detachedProject(SE);
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(item);

  mixer.sync(project, 0.5, true);
  const first = mixer.bufSources.get(item.id).src;
  /* ctx 시간은 그대로, 타임라인만 5초 앞으로 — 실제 재생 위치와 4.5초 벌어짐 */
  mixer.sync(project, 5.0, true);
  assert.equal(first.stopped, true, '어긋난 소스는 멈춘다');
  assert.equal(ctx.sources.length, 2, '새 소스를 건다');
  const cur = mixer.bufSources.get(item.id);
  assert.ok(Math.abs(cur.src.started.off - 5.0) < 0.001, '새 위치에서 시작');
});

/* ---------------------------------------------------------------- 6b) BGM (v56) */
test('6b) BGM — v56 은 디코딩 없이 <audio> 요소로만 재생한다 (기본 볼륨 0.35 도 버퍼 안 씀)', async () => {
  const { SE } = loadAudio();
  let decodeCalls = 0;
  withLibrary(SE, makeFile('bgm.mp3', { type: 'audio/mpeg' }));
  const bgm = new SE.audio.BgmController();
  const p = SE.state.createProject();
  p.bgm = Object.assign({}, p.bgm, { name: 'bgm.mp3', mediaId: 'm1', volume: 0.35, muted: false, trackStart: 0, trimStart: 0, trimEnd: 11, loop: true });
  bgm.load(makeFile('bgm.mp3', { type: 'audio/mpeg' }), 'm1');
  bgm.apply(p);
  const ctx = makeContext('running');
  const origDecode = ctx.decodeAudioData;
  ctx.decodeAudioData = async (...a) => { decodeCalls += 1; return origDecode(...a); };
  SE.sfx = { sharedContext: () => ctx };

  bgm.syncTo(1, true);
  assert.equal(bgm.el.paused, false, '요소로 재생한다');
  assert.equal(bgm.el.muted, false, '요소가 소리를 낸다');
  assert.ok(Math.abs(bgm.el.volume - 0.35) < 0.01, `볼륨 0.35 는 요소 값 (실제 ${bgm.el.volume})`);
  assert.equal(decodeCalls, 0, 'decodeAudioData 0회 — 프로젝트를 열어도 곡 전체를 풀지 않는다');
  assert.equal(typeof bgm._decodeBuffer, 'undefined', 'v56: BGM 에는 디코딩 경로가 없다');
  assert.equal(typeof bgm._syncBuffer, 'undefined');
  assert.equal(typeof bgm._stopVoice, 'undefined');
  assert.equal(bgm.bufferState().enabled, false, 'bufferState() 호환 형태');
});

/* ---------------------------------------------------------------- 6c) BGM 위치 */
test('6c) BGM 요소 재생 — 타임라인 위치를 따른 시크·반복 구간 재생·일시정지', () => {
  const { SE } = loadAudio();
  withLibrary(SE, makeFile('bgm.mp3', { type: 'audio/mpeg' }));
  const bgm = new SE.audio.BgmController();
  const p = SE.state.createProject();
  p.bgm = Object.assign({}, p.bgm, { name: 'bgm.mp3', mediaId: 'm1', volume: 0.35, muted: false, trackStart: 0, trimStart: 2, trimEnd: 10, loop: true });
  bgm.load(makeFile('bgm.mp3', { type: 'audio/mpeg' }), 'm1');
  bgm.apply(p);
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };

  bgm.el.duration = 20;
  bgm.syncTo(3, true);
  assert.ok(Math.abs(bgm.el.currentTime - 5) < 0.01, `trimStart 2 + 3초 = 5 (실제 ${bgm.el.currentTime})`);
  bgm.syncTo(9, true);                        /* len 8 → 9 % 8 = 1 → trimStart 2 + 1 = 3 */
  assert.ok(Math.abs(bgm.el.currentTime - 3) < 0.01, `반복 구간 안 (실제 ${bgm.el.currentTime})`);

  bgm.syncTo(5, false);
  assert.equal(bgm.el.paused, true, '일시정지');
  bgm.syncTo(-1, true);                       /* 시작 전 — 재생하지 않는다 */
  assert.equal(bgm.el.paused, true);
});

/* ---------------------------------------------------------------- 7) 캐시 비우기 */
test('7) clearAudioBufferCache — 버퍼·진행 중·실패 표시를 비우고 늦게 끝난 디코딩은 되살리지 않는다', async () => {
  const { SE } = loadAudio();
  let release = null;
  const gate = new Promise((res) => { release = res; });
  withLibrary(SE, makeFile('slow.mp4', { arrayBuffer: async () => { await gate; return new ArrayBuffer(64); } }));
  const { project, item } = detachedProject(SE);
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };

  const pending = mixer._decodeBuffer(item);
  assert.equal(mixer.bufferPending.size, 1, '디코딩 진행 중');
  const n = mixer.clearAudioBufferCache('m1');
  assert.equal(n, 1, '진행 중이던 항목도 비운다');
  release();
  await pending;
  assert.equal(mixer.bufferFor('m1'), null, '캐시를 비운 뒤 늦게 끝난 디코딩은 버린다');
  assert.equal(mixer.bufferPending.size, 0, 'pending 정리');

  /* 정상 캐시도 비운다 */
  withLibrary(SE, makeFile());
  await mixer._decodeBuffer(item);
  assert.ok(mixer.bufferFor('m1'));
  mixer.sync(project, 0.5, true);
  assert.equal(mixer.bufSources.size, 1);
  mixer.clearAudioBufferCache();
  assert.equal(mixer.bufferFor('m1'), null, '버퍼가 비워졌다');
  assert.equal(mixer.bufSources.size, 0, '재생 중이던 소스도 멈춘다');
});

/* ---------------------------------------------------------------- 8) 원본 제거 */
test('8) dropMedia — 원본이 사라지면 요소와 버퍼를 함께 걷어낸다', async () => {
  const { SE } = loadAudio();
  withLibrary(SE, makeFile());
  const { project, item } = detachedProject(SE);
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(item);
  /* 버퍼 재생은 요소를 만들지 않는다 — 요소 폴백 경로로 한 번 만들어 두고 확인한다 */
  mixer.setBufferPath(false);
  mixer.sync(project, 0.5, true);
  const el = mixer.els.get('m1');
  assert.ok(el, '폴백 요소가 생겼다');
  assert.equal(mixer.element('m1'), el);
  mixer.setBufferPath(true);
  mixer.sync(project, 0.5, true);

  assert.equal(mixer.dropMedia('m1'), true);
  assert.equal(mixer.els.has('m1'), false, '요소를 걷어냈다');
  assert.equal(mixer.bufferFor('m1'), null, '버퍼도 걷어냈다');
  assert.equal(mixer.bufSources.size, 0, '재생 중인 소스도 멈췄다');
});

/* ---------------------------------------------------------------- 9) 내보내기 */
test('9) setBufferPath(false) — 내보내기 중에는 버퍼 재생을 끄고 요소 탭 믹싱을 쓴다', async () => {
  const { SE } = loadAudio();
  withLibrary(SE, makeFile());
  const { project, item } = detachedProject(SE);
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(item);

  mixer.setBufferPath(false);
  mixer.sync(project, 0.5, true);
  assert.equal(mixer.bufSources.size, 0, '버퍼 재생을 멈춘다');
  const el = mixer.els.get('m1');
  assert.ok(el && el.tagName === 'VIDEO', '내보내기 믹서가 탭할 <video> 요소를 쓴다');
  assert.equal(mixer.element('m1'), el, 'element() 로 내보내기에 넘길 수 있다');

  mixer.setBufferPath(true);
  mixer.sync(project, 0.5, true);
  assert.equal(mixer.bufSources.size, 1, '끝나면 다시 버퍼 재생');
});
