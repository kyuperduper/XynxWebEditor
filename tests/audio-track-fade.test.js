'use strict';

/* TrackMixer — 일반 오디오 트랙의 페이드·볼륨도 AudioBuffer 로 (v53) 회귀 테스트

   왜: v52 까지 TrackMixer 는 '영상에서 분리한 소리'(sourceKind='video')에 페이드가 걸린 경우만
   AudioBuffer 로 재생했다. 일반 오디오 파일을 A2 트랙에 올려 페이드를 걸면 요소 경로로 빠지면서
   <audio> 에 createMediaElementSource 를 걸었고, iOS Safari 는 <audio src="blob:"> 를 라우팅하면
   소리가 통째로 무음이 된다 → "페이드가 먹은 트랙은 소리가 여전히 안 난다"는 아이폰 제보.
   또 페이드 인 시작(gain 0)에 요소를 muted 로 띄운 뒤 풀던 순서도 iOS 에서 늦게/안 먹혔다.

   확인 항목
   1) _needsBuffer — 페이드가 걸린 일반 오디오·분리 오디오만 true, 볼륨만 낮은 아이템·V1·V2 클립 본체는 false (v56)
   2) 일반 오디오 + 페이드 → AudioBufferSource + GainNode 로 재생하고 요소를 만들지 않는다
   3) 기본 볼륨(0.8)만 있고 페이드가 없으면 버퍼 경로를 타지 않는다 — 요소 재생·디코딩 0회 (v56)
   4) 요소 폴백 — 페이드 인 시작에도 muted 를 걸지 않고 volume 만 0 에서 올린다
   5) 요소 폴백 — 의도가 없을 때(음소거)만 muted, createMediaElementSource 는 어느 경로에서도 0회
   6) MAX_BUFFER_SEC(240초) 넘는 원본은 디코딩하지 않고 요소 경로로 둔다
   7) 내보내기(setBufferPath(false))에서도 createMediaElementSource 를 걸지 않는다
   8) 버퍼 총량 상한(360초) — 넘치면 오래된 버퍼부터 버리고, 재생 중인 원본은 남긴다 (iPhone RAM 보호)
   9) BGM — v56 부터 볼륨과 무관하게 <audio> 요소로만 재생하고 디코딩하지 않는다 (v50 경량 경로 복구)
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
    currentTime: 0, duration: 20, readyState: 2, playsInline: false, preload: '', src: '',
    playbackRate: 1,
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
    mediaElementSourceCalls: 0,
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
    /* v53 에서 TrackMixer 요소 경로는 이 API 를 부르지 않아야 한다 */
    createMediaElementSource() {
      ctx.mediaElementSourceCalls += 1;
      return { connect() {}, disconnect() {} };
    },
    async decodeAudioData() {
      ctx.decodeCalls += 1;
      return makeBuffer(30, 2);
    },
    close() {},
  };
  return ctx;
}

function makeFile(name, opts) {
  const o = opts || {};
  return {
    name: name || 'voice.mp3',
    type: o.type || 'audio/mpeg',
    size: o.size || 2048,
    arrayBuffer: o.arrayBuffer || (async () => new ArrayBuffer(64)),
  };
}

/* audio.js 는 (function(global){...})(window) 이므로 브라우저 API 는 window 에 둔다 */
function loadAudio() {
  const decoders = [];
  const win = {
    document: { body: { appendChild() {} }, createElement: (tag) => makeElement(tag) },
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL() {} },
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
    document: win.document, URL: win.URL, AudioContext: win.AudioContext,
  };
  vm.createContext(sandbox);
  vm.runInContext(STATE_JS, sandbox, { filename: 'state.js' });
  vm.runInContext(AUDIO_JS, sandbox, { filename: 'audio.js' });
  return { SE: win.SE, sandbox, decoders, decodeCalls: () => decoders.reduce((n, c) => n + c.decodeCalls, 0) };
}

/* A2 트랙에 올린 일반 오디오 아이템 하나 (sourceKind = '') */
function audioProject(SE, opts) {
  const o = opts || {};
  const S = SE.state;
  const p = S.createProject();
  const track = S.addTrack(p, 'audio');
  const sourceDuration = o.sourceDuration || 20;
  const item = S.normalizeAudioItem({
    mediaId: o.mediaId || 'a1',
    name: 'voice.mp3',
    start: 0,
    duration: o.duration || 8,
    trimStart: 0,
    trimEnd: o.duration || 8,
    sourceDuration,
    loop: false,
    volume: o.volume === undefined ? 1 : o.volume,
    muted: !!o.muted,
    fadeIn: o.fadeIn === undefined ? 1 : o.fadeIn,
    fadeOut: o.fadeOut === undefined ? 1 : o.fadeOut,
    trackId: track.id,
  });
  track.items.push(item);
  S.syncTracks(p);
  return { project: p, track, item };
}

function withLibrary(SE, file, kind, id) {
  const mediaId = id || 'a1';
  SE.library = {
    get: (mid) => (mid === mediaId ? { id: mediaId, kind: kind || 'audio', name: file.name, url: 'blob:orig', file, duration: 20 } : null),
    has: (mid) => mid === mediaId,
    list: () => [],
  };
}

/* 여러 원본을 한 라이브러리에 — 버퍼 총량 상한 테스트용 */
function mediaSet(ids, dur) {
  const out = {};
  for (const id of ids) {
    out[id] = { id, kind: 'audio', name: `${id}.wav`, url: 'blob:orig', file: makeFile(`${id}.wav`), duration: dur };
  }
  return out;
}

/* 아이템 여러 개를 한 오디오 트랙에 (시작 시각만 다르게). v56: 볼륨만 낮으면 버퍼 경로가 아니므로
   페이드를 걸어 버퍼 경로를 타게 한다 (상한·LRU 는 버퍼를 쓰는 아이템으로 확인해야 한다) */
function audioTimeline(SE, specs, dur) {
  const S = SE.state;
  const p = S.createProject();
  const track = S.addTrack(p, 'audio');
  const items = specs.map((sp) => {
    const it = S.normalizeAudioItem({
      id: sp.id, mediaId: sp.mediaId, name: `${sp.mediaId}.wav`,
      start: sp.start, duration: dur, trimStart: 0, trimEnd: dur, sourceDuration: dur,
      volume: 0.8, muted: false, fadeIn: 1, fadeOut: 0, trackId: track.id,
    });
    track.items.push(it);
    return it;
  });
  S.syncTracks(p);
  return { project: p, track, items };
}

/* 디코딩 결과의 길이를 정한다 — decodeFile 이 매번 새 AudioContext 를 만든다 */
function stubDecodeLength(handle, secs) {
  handle.sandbox.window.AudioContext = function AudioContextStub() {
    const ctx = makeContext('running');
    ctx.decodeAudioData = async () => { ctx.decodeCalls += 1; return makeBuffer(secs, 2); };
    handle.decoders.push(ctx);
    return ctx;
  };
  return handle;
}

/* ---------------------------------------------------------------- 1) 판단 규칙 */
test('1) _needsBuffer — 페이드가 걸린 순수 오디오만 버퍼 재생을 쓴다 (v56)', () => {
  const { SE } = loadAudio();
  const mixer = new SE.audio.TrackMixer();
  assert.equal(mixer._needsBuffer({ mediaId: 'a1', kind: 'audio', volume: 1, fadeIn: 1 }), true, '일반 오디오 + 페이드 인');
  assert.equal(mixer._needsBuffer({ mediaId: 'a1', sourceKind: '', volume: 1, fadeOut: 2 }), true, 'sourceKind 없는 일반 오디오 + 페이드 아웃');
  assert.equal(mixer._needsBuffer({ mediaId: 'm1', sourceKind: 'video', kind: 'audio', volume: 1, fadeIn: 0.5 }), true, '분리 오디오 + 페이드');
  assert.equal(mixer._needsBuffer({ mediaId: 'a1', kind: 'audio', volume: 0.8, fadeIn: 0, fadeOut: 0 }), false, 'v56: 볼륨 < 100% 만으로는 버퍼 경로를 타지 않는다');
  assert.equal(mixer._needsBuffer({ mediaId: 'a1', kind: 'audio', volume: 0.3, fadeIn: 1, fadeOut: 0 }), true, '낮은 볼륨 + 페이드는 여전히 버퍼');
  assert.equal(mixer._needsBuffer({ mediaId: 'a1', kind: 'audio', volume: 1, fadeIn: 0, fadeOut: 0 }), false, '페이드 없음 + 볼륨 1 → 요소 경로');
  assert.equal(mixer._needsBuffer({ mediaId: 'm1', kind: 'video', volume: 1, fadeIn: 1 }), false, 'V1·V2 비디오 클립 본체는 요소 경로 (v52)');
  assert.equal(mixer._needsBuffer({ mediaId: '', kind: 'audio', fadeIn: 1 }), false, '원본 없음');
});

/* ---------------------------------------------------------------- 2) 일반 오디오 버퍼 재생 */
test('2) 일반 오디오 + 페이드 — AudioBufferSource + GainNode 로 재생하고 <audio> 요소를 만들지 않는다', async () => {
  const { SE } = loadAudio();
  withLibrary(SE, makeFile('voice.mp3'), 'audio');
  const { project, item } = audioProject(SE, { volume: 1, fadeIn: 1, fadeOut: 1 });
  assert.equal(item.sourceKind, '', '일반 오디오는 sourceKind 가 비어 있다');
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(item);

  mixer.sync(project, 0.5, true);          /* fadeIn 1초의 50% */
  assert.equal(mixer.bufSources.size, 1, '버퍼 보이스를 건다');
  const cur = mixer.bufSources.get(item.id);
  assert.ok(cur.src.started, 'BufferSource 를 시작했다');
  assert.ok(Math.abs(cur.gain.gain.value - 0.5) < 0.01, `GainNode 가 페이드 곡선 (실제 ${cur.gain.gain.value})`);
  assert.equal(mixer.els.size, 0, '<audio> 요소를 만들지 않는다');
  assert.equal(ctx.mediaElementSourceCalls, 0, 'createMediaElementSource 를 부르지 않는다');

  ctx.currentTime += 1;
  mixer.sync(project, 1.5, true);
  assert.equal(ctx.sources.length, 1, '재생 중에는 소스를 다시 걸지 않는다');
  assert.ok(Math.abs(mixer.bufSources.get(item.id).gain.gain.value - 1) < 0.01, '페이드 인 뒤 gain 1');
});

/* ---------------------------------------------------------------- 3) 기본 볼륨 0.8 */
test('3) 기본 볼륨 0.8 + 페이드 없음 → 버퍼 경로를 타지 않는다 (디코딩 0회, v56)', async () => {
  const { SE, decodeCalls } = loadAudio();
  withLibrary(SE, makeFile('music.mp3'), 'audio');
  const { project, item } = audioProject(SE, { volume: 0.8, fadeIn: 0, fadeOut: 0 });
  assert.equal(item.volume, 0.8, '가져온 오디오의 기본 볼륨');
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };

  mixer.sync(project, 2, true);
  assert.equal(mixer._needsBuffer(item), false, '페이드가 없으면 버퍼 대상이 아니다');
  assert.equal(decodeCalls(), 0, 'decodeAudioData 를 부르지 않는다 (v56: 디코딩 폭주 제거)');
  assert.equal(mixer.bufSources.size, 0, '버퍼 보이스를 만들지 않는다');
  assert.equal(mixer.audioBuffers.size, 0, '버퍼 캐시도 비어 있다');
  const el = mixer.els.get('a1');
  assert.ok(el && el.tagName === 'AUDIO', '<audio> 요소로 재생한다');
  assert.equal(el.paused, false, '재생 중');
  assert.equal(el.muted, false, '무음이 아니다');
  assert.ok(Math.abs(el.volume - 0.8) < 0.01, `볼륨은 요소 값으로 근사 (실제 ${el.volume})`);
  assert.equal(ctx.mediaElementSourceCalls, 0);
});

/* ---------------------------------------------------------------- 4) 페이드 인 시작 · muted */
test('4) 요소 폴백 — 페이드 인 시작(gain 0)에도 muted 를 걸지 않고 volume 만 올린다', () => {
  const { SE } = loadAudio();
  withLibrary(SE, makeFile('voice.mp3'), 'audio');
  const { project, item } = audioProject(SE, { volume: 1, fadeIn: 1, fadeOut: 1 });
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  mixer.setBufferPath(false);               /* 내보내기·디코딩 전과 같은 요소 경로 */

  mixer.sync(project, 0, true);             /* 페이드 인 시작 — gain 0 */
  const el = mixer.els.get('a1');
  assert.ok(el && el.tagName === 'AUDIO', '일반 오디오는 <audio> 요소로 연다');
  assert.equal(el.paused, false, '재생을 건다');
  assert.equal(el.muted, false, 'v53: 페이드 인 시작에 muted 를 걸지 않는다 (iOS 늦은 unmute 회피)');
  assert.ok(el.volume <= 0.001, `볼륨은 0 에서 시작 (실제 ${el.volume})`);

  mixer.sync(project, 0.5, true);
  assert.equal(el.muted, false, '페이드가 올라오는 동안에도 unmuted');
  assert.ok(Math.abs(el.volume - 0.5) < 0.01, `volume 이 페이드 곡선을 따른다 (실제 ${el.volume})`);

  mixer.sync(project, 7.5, true);           /* fadeOut 50% */
  assert.equal(el.muted, false);
  assert.ok(Math.abs(el.volume - 0.5) < 0.01, `페이드 아웃도 volume (실제 ${el.volume})`);

  mixer.sync(project, 2, false);            /* 재생 정지 */
  assert.equal(el.paused, true, '정지하면 요소도 멈춘다');
  assert.equal(ctx.mediaElementSourceCalls, 0, '요소 경로에서도 createMediaElementSource 0회');
});

/* ---------------------------------------------------------------- 5) 음소거 의도 */
test('5) muted 는 의도에서만 온다 — 음소거 아이템만 muted, 트랙 음소거도 muted', () => {
  const { SE } = loadAudio();
  withLibrary(SE, makeFile('voice.mp3'), 'audio');
  const { project, item, track } = audioProject(SE, { volume: 1, fadeIn: 0, fadeOut: 0, muted: true });
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  mixer.setBufferPath(false);

  mixer.sync(project, 1, true);
  const el = mixer.els.get('a1');
  assert.equal(el.muted, true, '음소거 아이템은 muted');
  assert.ok(el.volume <= 0.001, '볼륨도 0');

  item.muted = false;
  mixer.sync(project, 1, true);
  assert.equal(el.muted, false, '음소거를 풀면 다시 소리 낼 의도');

  track.muted = true;
  mixer.sync(project, 1, true);
  assert.equal(el.muted, true, '트랙 음소거도 muted');
  track.muted = false;

  project.audio.muted = true;
  mixer.sync(project, 1, true);
  assert.equal(el.muted, true, '마스터 음소거도 muted');
});

/* ---------------------------------------------------------------- 6) 아주 긴 파일 */
test('6) MAX_BUFFER_SEC(240초) 넘는 원본은 디코딩하지 않고 요소 경로로 둔다', async () => {
  const { SE, decodeCalls } = loadAudio();
  withLibrary(SE, makeFile('long.mp3'), 'audio');
  const { project, item } = audioProject(SE, { volume: 1, fadeIn: 1, fadeOut: 1, sourceDuration: 600, duration: 600 });
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };

  const buf = await mixer._decodeBuffer(item);
  assert.equal(buf, null, '긴 파일은 버퍼로 들지 않는다');
  assert.equal(decodeCalls(), 0, '디코딩도 하지 않는다 (RAM 보호)');
  assert.equal(mixer.bufferFailed.has('a1'), true, '요소 경로로 남긴다');

  mixer.sync(project, 1, true);
  assert.equal(mixer.bufSources.size, 0);
  const el = mixer.els.get('a1');
  assert.ok(el && el.paused === false, '요소로 소리를 낸다 (무음이 되지 않는다)');
  assert.equal(el.muted, false);
  assert.equal(ctx.mediaElementSourceCalls, 0);
});

/* ---------------------------------------------------------------- 7) 내보내기 */
test('7) setBufferPath(false) — 내보내기 요소 경로에서도 createMediaElementSource 0회', async () => {
  const { SE } = loadAudio();
  withLibrary(SE, makeFile('voice.mp3'), 'audio');
  const { project, item } = audioProject(SE, { volume: 0.6, fadeIn: 1, fadeOut: 1 });
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(item);

  mixer.setBufferPath(false);
  mixer.sync(project, 0.5, true);
  assert.equal(mixer.bufSources.size, 0, '버퍼 보이스를 멈춘다');
  const el = mixer.element('a1');
  assert.ok(el && el.tagName === 'AUDIO', '내보내기 믹서가 탭할 <audio> 를 쓴다');
  assert.equal(el.muted, false, '소리 낼 의도는 유지된다');
  assert.ok(el.volume > 0, `volume 으로 근사 (실제 ${el.volume})`);
  assert.equal(ctx.mediaElementSourceCalls, 0);
});

/* ---------------------------------------------------------------- 9) 버퍼 총량 상한 */
test('8) 버퍼 총량 상한(360초) — 넘치면 오래된 버퍼부터 버린다 (RAM 보호)', async () => {
  const handle = loadAudio();
  const { SE } = handle;
  stubDecodeLength(handle, 150);
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  const libs = mediaSet(['a1', 'a2', 'a3'], 150);
  SE.library = { get: (id) => libs[id] || null, has: (id) => !!libs[id], list: () => [] };
  const { items } = audioTimeline(SE, [
    { id: 'i1', mediaId: 'a1', start: 0 },
    { id: 'i2', mediaId: 'a2', start: 300 },
    { id: 'i3', mediaId: 'a3', start: 600 },
  ], 150);

  await mixer._decodeBuffer(items[0]);
  await mixer._decodeBuffer(items[1]);
  assert.equal(mixer.audioBuffers.size, 2, '150초 둘 = 300초는 상한 안');

  await mixer._decodeBuffer(items[2]);
  assert.equal(mixer.bufferFor('a3') !== null, true, '세 번째를 들였다');
  assert.equal(mixer.bufferFor('a1'), null, '가장 오래된 a1 을 버렸다');
  assert.equal(mixer.bufferFor('a2') !== null, true);
  const total = Array.from(mixer.audioBuffers.values()).reduce((n, b) => n + b.duration, 0);
  assert.ok(total <= 360, `총 길이 ${total}초 ≤ 360초`);
  assert.equal(mixer.bufferFailed.has('a1'), false, '버린 원본은 다음에 다시 디코딩할 수 있다');
});

test('9) 버퍼 총량 상한 — 재생 중인 보이스의 원본은 버리지 않는다', async () => {
  const handle = loadAudio();
  const { SE } = handle;
  stubDecodeLength(handle, 150);
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  const libs = mediaSet(['a1', 'a2', 'a3'], 150);
  SE.library = { get: (id) => libs[id] || null, has: (id) => !!libs[id], list: () => [] };
  const { project, items } = audioTimeline(SE, [
    { id: 'i1', mediaId: 'a1', start: 0 },
    { id: 'i2', mediaId: 'a2', start: 300 },
    { id: 'i3', mediaId: 'a3', start: 600 },
  ], 150);

  await mixer._decodeBuffer(items[0]);
  await mixer._decodeBuffer(items[1]);
  mixer.sync(project, 1, true);                     /* a1 만 재생 중(보이스 있음) */
  assert.equal(mixer.bufSources.size, 1, 'a1 보이스 하나');
  await mixer._decodeBuffer(items[2]);
  assert.equal(mixer.bufferFor('a1') !== null, true, '재생 중인 a1 은 남긴다 (소리가 끊기지 않게)');
  assert.equal(mixer.bufferFor('a2'), null, '대기 중이던 a2 를 버려 자리를 만들었다');
  assert.equal(mixer.bufferFor('a3') !== null, true, 'a3 를 들였다');
  assert.equal(mixer.bufSources.size, 1, '재생 중인 보이스는 그대로');
});

/* ---------------------------------------------------------------- 10) BGM */
test('10) BGM — v56 부터 볼륨과 무관하게 <audio> 요소로만 재생하고 디코딩하지 않는다', async () => {
  const { SE, decodeCalls } = loadAudio();
  withLibrary(SE, makeFile('bgm.mp3'), 'audio', 'b1');
  const bgm = new SE.audio.BgmController();
  const p = SE.state.createProject();
  p.bgm = Object.assign({}, p.bgm, {
    name: 'bgm.mp3', mediaId: 'b1', volume: 1, muted: false,
    trackStart: 0, trimStart: 0, trimEnd: 11, loop: true,
  });
  bgm.load(makeFile('bgm.mp3'), 'b1');
  bgm.apply(p);
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };

  bgm.syncTo(1, true);                       /* 볼륨 1 → 요소 경로 */
  assert.equal(bgm.el.paused, false, '요소로 재생');
  assert.equal(bgm.el.muted, false, '무음이 아니다');
  assert.ok(Math.abs(bgm.el.volume - 1) < 0.01, `요소 볼륨 1 (실제 ${bgm.el.volume})`);
  assert.equal(ctx.mediaElementSourceCalls, 0, 'BGM 요소도 라우팅하지 않는다');

  /* 기본 BGM 볼륨 0.35 — v51~v55 는 여기서 곡 전체를 디코딩했다 */
  p.bgm.volume = 0.35;
  bgm.apply(p);
  bgm.syncTo(1, true);
  assert.equal(bgm.el.paused, false, '볼륨 0.35 여도 요소 재생 그대로');
  assert.equal(bgm.el.muted, false, '요소가 소리를 낸다');
  assert.ok(Math.abs(bgm.el.volume - 0.35) < 0.01, `요소 볼륨 0.35 (실제 ${bgm.el.volume})`);
  assert.equal(decodeCalls(), 0, 'v56: BGM 은 decodeAudioData 를 부르지 않는다');
  assert.equal(bgm.bufferState().enabled, false, 'bufferState() 는 호환 형태로 남는다');
  assert.equal(bgm.bufferState().hasBuffer, false);
  assert.equal(bgm.bufferState().voices, 0);

  /* 내보내기 → 원래대로 (요소 탭이 BGM 소리를 섞는다) */
  bgm.setBufferPath(false);
  assert.equal(bgm.el.muted, false, '내보내기에서도 요소가 음소거되지 않는다');
  assert.ok(Math.abs(bgm.el.volume - 0.35) < 0.01);
  bgm.setBufferPath(true);

  /* 음소거·재생 정지 */
  p.bgm.muted = true;
  bgm.apply(p);
  bgm.syncTo(1, true);
  assert.equal(bgm.el.paused, true, '음소거면 요소를 멈춘다');
});
