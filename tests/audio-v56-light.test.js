'use strict';

/* v56 — 오디오 경량화(v50 복구) 회귀 테스트

   왜: v51~v55 는 iOS <audio>.volume 읽기 전용 제약을 피하려고 '볼륨 < 100%' 오디오를 모두
   decodeAudioData 로 AudioBuffer 로 풀어 들었다. BGM 기본 볼륨이 0.35, 가져온 오디오 기본
   볼륨이 0.8 이라 프로젝트를 열면 BGM 곡 전체와 모든 오디오 아이템을 32bit float 로 디코딩했고,
   그 CPU·메모리 폭주가 v50 보다 훨씬 버벅이는 원인이었다(아이폰 실기 제보).
   v56 은 v50 처럼 BGM 을 <audio> 요소로만 재생하고, TrackMixer 도 '페이드가 걸린 순수 오디오'만
   버퍼 경로를 타게 좁혔다. v55 의 장점(플레이헤드·kickAudio 0회 sync·프리롤·계곡 루프 방지)은
   player.js/ui.js/timeline.js 쪽이라 이 파일에서 건드리지 않는다 — tests/player-resync-v54.test.js
   와 editor_v55_check.py 가 계속 지킨다.

   확인 항목
   1) BGM — 프로젝트 열기·재생·볼륨 변경·시크를 거쳐도 decodeAudioData 0회, BufferSource 0개
   2) BGM — 볼륨은 요소 값으로 주고, 음소거는 요소 정지로 처리한다
   3) TrackMixer — 페이드 없는 오디오 여러 개(기본 볼륨 0.8)를 재생해도 디코딩 0회 · 요소만 사용
   4) TrackMixer — 페이드가 걸린 아이템 하나만 디코딩한다 (v50 페이드 기능 유지)
   5) 페이드 없는 아이템의 볼륨은 요소 값으로 근사한다 (버퍼 GainNode 를 만들지 않는다)
   6) 내보내기 setBufferPath(false→true) 왕복 — BGM 요소가 계속 들리게 남는다 (요소 탭 믹싱)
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

function makeContext(state, counter) {
  const ctx = {
    state: state || 'running',
    currentTime: 0,
    destination: { name: 'destination' },
    sources: [],
    gains: [],
    mediaElementSourceCalls: 0,
    createBufferSource() {
      const src = {
        buffer: null, loop: false, loopStart: 0, loopEnd: 0, playbackRate: { value: 1 }, stopped: false,
        connect() {}, disconnect() {}, start(when, off) { src.started = { when, off }; }, stop() { src.stopped = true; },
      };
      ctx.sources.push(src);
      if (counter) counter.sources += 1;
      return src;
    },
    createGain() {
      const node = { gain: { value: 1, setTargetAtTime(v) { node.gain.value = v; } }, connect() {}, disconnect() {} };
      ctx.gains.push(node);
      return node;
    },
    createMediaElementSource() { ctx.mediaElementSourceCalls += 1; return { connect() {}, disconnect() {} }; },
    async decodeAudioData() {
      if (counter) counter.decode += 1;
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

/* decodeAudioData 계수기 — decodeFile 은 디코딩 전용 AudioContext 를 새로 만든다 */
function loadAudio() {
  const counter = { decode: 0, sources: 0 };
  const decoders = [];
  const win = {
    document: { body: { appendChild() {} }, createElement: (tag) => makeElement(tag) },
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL() {} },
    AudioContext: function AudioContextStub() {
      const ctx = makeContext('running', counter);
      decoders.push(ctx);
      return ctx;
    },
    fetch: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(64) }),
  };
  const sandbox = {
    window: win, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean,
    Promise, Error, Float32Array, Uint8Array, Int16Array, DataView, ArrayBuffer,
    parseFloat, parseInt, isFinite, setTimeout, clearTimeout,
    document: win.document, URL: win.URL, AudioContext: win.AudioContext, fetch: win.fetch,
  };
  vm.createContext(sandbox);
  vm.runInContext(STATE_JS, sandbox, { filename: 'state.js' });
  vm.runInContext(AUDIO_JS, sandbox, { filename: 'audio.js' });
  const decodeCalls = () => counter.decode;
  return { SE: win.SE, sandbox, counter, decoders, decodeCalls };
}

function library(SE, items) {
  const set = {};
  for (const it of items) set[it.id] = it;
  SE.library = {
    get: (id) => set[id] || null,
    has: (id) => !!set[id],
    list: () => Object.values(set),
  };
  return set;
}

/* 오디오 트랙에 아이템 여러 개 — 옵션으로 페이드 여부·볼륨을 정한다 */
function timeline(SE, specs) {
  const S = SE.state;
  const p = S.createProject();
  const track = S.addTrack(p, 'audio');
  const items = specs.map((sp) => {
    const dur = sp.duration || 8;
    const it = S.normalizeAudioItem({
      id: sp.id, mediaId: sp.mediaId, name: `${sp.mediaId}.mp3`,
      start: sp.start || 0, duration: dur, trimStart: 0, trimEnd: dur, sourceDuration: sp.sourceDuration || 20,
      loop: false, volume: sp.volume === undefined ? 0.8 : sp.volume, muted: !!sp.muted,
      fadeIn: sp.fadeIn === undefined ? 0 : sp.fadeIn, fadeOut: sp.fadeOut === undefined ? 0 : sp.fadeOut,
      trackId: track.id,
    });
    track.items.push(it);
    return it;
  });
  S.syncTracks(p);
  return { project: p, track, items };
}

function bgmProject(SE, opts) {
  const o = opts || {};
  const p = SE.state.createProject();
  p.bgm = Object.assign({}, p.bgm, {
    name: 'bgm.mp3', mediaId: 'b1', volume: o.volume === undefined ? 0.35 : o.volume,
    muted: !!o.muted, trackStart: 0, trimStart: 0, trimEnd: o.trimEnd || 30, loop: o.loop !== false,
  });
  return p;
}

/* ---------------------------------------------------------------- 1) BGM 무디코딩 */
test('1) BGM — 프로젝트 열기·재생·볼륨 변경·시크를 거쳐도 decodeAudioData 0회 (v56)', () => {
  const { SE, decodeCalls, counter } = loadAudio();
  library(SE, [{ id: 'b1', kind: 'audio', name: 'bgm.mp3', url: 'blob:bgm', file: makeFile('bgm.mp3'), duration: 200 }]);
  const bgm = new SE.audio.BgmController();
  const ctx = makeContext('running', counter);
  SE.sfx = { sharedContext: () => ctx };
  const p = bgmProject(SE, { volume: 0.35, trimEnd: 200 });

  bgm.load(makeFile('bgm.mp3'), 'b1');
  bgm.apply(p);
  for (const t of [0, 1, 3.5, 12, 40]) bgm.syncTo(t, true);
  p.bgm.volume = 0.1;
  bgm.apply(p);
  bgm.syncTo(41, true);
  bgm.syncTo(42, false);
  bgm.playFrom(5);
  bgm.pause();

  assert.equal(decodeCalls(), 0, 'BGM 은 곡을 풀지 않는다 (v51~v55 는 여기서 200초 곡을 디코딩했다)');
  assert.equal(counter.sources, 0, 'AudioBufferSourceNode 를 만들지 않는다');
  assert.equal(ctx.mediaElementSourceCalls, 0, '요소를 WebAudio 로 라우팅하지 않는다');
  assert.equal(bgm.el.paused, true, '마지막 pause() 뒤에는 멈춰 있다');
});

/* ---------------------------------------------------------------- 2) BGM 볼륨·음소거 */
test('2) BGM — 볼륨은 요소 값, 음소거는 요소 정지 (디코딩 없이)', () => {
  const { SE } = loadAudio();
  library(SE, [{ id: 'b1', kind: 'audio', name: 'bgm.mp3', url: 'blob:bgm', file: makeFile('bgm.mp3') }]);
  const bgm = new SE.audio.BgmController();
  const p = bgmProject(SE, { volume: 0.35 });
  bgm.load(makeFile('bgm.mp3'), 'b1');
  bgm.apply(p);
  assert.ok(Math.abs(bgm.el.volume - 0.35) < 0.001, `apply 가 요소 볼륨 0.35 (실제 ${bgm.el.volume})`);

  bgm.syncTo(2, true);
  assert.equal(bgm.el.paused, false, '재생');
  assert.equal(bgm.el.muted, false, '무음 아님');

  p.bgm.volume = 0.8;
  bgm.syncTo(3, true);
  assert.ok(Math.abs(bgm.el.volume - 0.8) < 0.001, `syncTo 가 요소 볼륨 0.8 (실제 ${bgm.el.volume})`);

  p.bgm.muted = true;
  bgm.apply(p);
  bgm.syncTo(4, true);
  assert.equal(bgm.el.paused, true, '음소거 → 요소 정지');
  assert.ok(bgm.el.volume <= 0.001, '볼륨도 0');
});

/* ---------------------------------------------------------------- 3) 페이드 없는 오디오 */
test('3) TrackMixer — 페이드 없는 오디오 여러 개(기본 볼륨 0.8)를 재생해도 디코딩 0회 · 요소만', () => {
  const { SE, decodeCalls, counter } = loadAudio();
  library(SE, ['a1', 'a2', 'a3', 'a4'].map((id) => ({ id, kind: 'audio', name: `${id}.mp3`, url: `blob:${id}`, file: makeFile(`${id}.mp3`), duration: 20 })));
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running', counter);
  SE.sfx = { sharedContext: () => ctx };
  const { project } = timeline(SE, [
    { id: 'i1', mediaId: 'a1', start: 0 },
    { id: 'i2', mediaId: 'a2', start: 0 },
    { id: 'i3', mediaId: 'a3', start: 0 },
    { id: 'i4', mediaId: 'a4', start: 0 },
  ]);

  mixer.sync(project, 1, true);
  assert.equal(decodeCalls(), 0, 'decodeAudioData 0회 (v56 의 핵심)');
  assert.equal(mixer.audioBuffers.size, 0, '버퍼 캐시 없음');
  assert.equal(mixer.bufSources.size, 0, '버퍼 보이스 없음');
  assert.equal(mixer.els.size, 4, '원본마다 <audio> 요소 하나');
  for (const el of mixer.els.values()) {
    assert.equal(el.paused, false, '네 요소 모두 재생 중');
    assert.equal(el.muted, false, '무음 아님');
    assert.ok(Math.abs(el.volume - 0.8) < 0.01, `볼륨 0.8 은 요소 값 (실제 ${el.volume})`);
  }
  assert.equal(ctx.mediaElementSourceCalls, 0, 'createMediaElementSource 0회');
});

/* ---------------------------------------------------------------- 4) 페이드 아이템만 디코딩 */
test('4) TrackMixer — 페이드가 걸린 아이템만 디코딩한다 (v50 페이드 기능 유지)', async () => {
  const { SE, decodeCalls, counter } = loadAudio();
  library(SE, ['a1', 'a2', 'a3'].map((id) => ({ id, kind: 'audio', name: `${id}.mp3`, url: `blob:${id}`, file: makeFile(`${id}.mp3`), duration: 20 })));
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running', counter);
  SE.sfx = { sharedContext: () => ctx };
  const { project, items } = timeline(SE, [
    { id: 'i1', mediaId: 'a1', start: 0, fadeIn: 1, fadeOut: 1 },
    { id: 'i2', mediaId: 'a2', start: 0 },
    { id: 'i3', mediaId: 'a3', start: 0, volume: 0.3 },
  ]);
  assert.equal(mixer._needsBuffer(items[0]), true, '페이드 아이템 → 버퍼');
  assert.equal(mixer._needsBuffer(items[1]), false, '페이드 없음 → 요소');
  assert.equal(mixer._needsBuffer(items[2]), false, '낮은 볼륨만 → 요소 (v56)');

  mixer.sync(project, 1, true);
  await mixer.bufferPending.get('a1');
  mixer.sync(project, 1, true);

  assert.equal(decodeCalls(), 1, '페이드 아이템 하나만 디코딩 (1회)');
  assert.equal(mixer.audioBuffers.size, 1, '버퍼 캐시도 하나');
  assert.equal(mixer.bufSources.size, 1, '페이드 아이템은 버퍼 보이스');
  const voice = mixer.bufSources.get('i1');
  assert.ok(voice && Math.abs(voice.gain.gain.value - 0.8) < 0.01, `페이드 인 뒤 gain 0.8 (아이템 기본 볼륨, 실제 ${voice && voice.gain.gain.value})`);
  assert.equal(mixer.els.has('a2'), true, '페이드 없는 원본은 요소로');
  assert.equal(mixer.els.has('a3'), true, '낮은 볼륨 원본도 요소로');
  assert.ok(Math.abs(mixer.els.get('a3').volume - 0.3) < 0.01, '낮은 볼륨은 요소 값으로 근사');
});

/* ---------------------------------------------------------------- 5) 볼륨 근사 */
test('5) 페이드 없는 아이템의 볼륨은 요소 값으로 근사 — GainNode 를 만들지 않는다', () => {
  const { SE, counter } = loadAudio();
  library(SE, [{ id: 'a1', kind: 'audio', name: 'a1.mp3', url: 'blob:a1', file: makeFile('a1.mp3') }]);
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running', counter);
  SE.sfx = { sharedContext: () => ctx };
  const { project, items } = timeline(SE, [{ id: 'i1', mediaId: 'a1', start: 0, volume: 0.5 }]);
  const item = items[0];

  mixer.sync(project, 0.1, true);
  const el = mixer.els.get('a1');
  assert.ok(Math.abs(el.volume - 0.5) < 0.01, `요소 볼륨 0.5 (실제 ${el.volume})`);
  assert.equal(mixer.bufSources.size, 0, '버퍼 보이스 없음');
  assert.equal(ctx.gains.length, 0, 'GainNode 를 만들지 않는다');

  item.volume = 0.2;
  mixer.sync(project, 0.2, true);
  assert.ok(Math.abs(el.volume - 0.2) < 0.01, '볼륨 변경도 요소에 바로 반영');

  project.audio.muted = true;
  mixer.sync(project, 0.3, true);
  assert.equal(el.muted, true, '마스터 음소거 → 요소 muted');
});

/* ---------------------------------------------------------------- 6) 내보내기 왕복 */
test('6) 내보내기 setBufferPath(false→true) 왕복 — BGM 요소는 음소거되지 않고 남는다', () => {
  const { SE } = loadAudio();
  library(SE, [{ id: 'b1', kind: 'audio', name: 'bgm.mp3', url: 'blob:bgm', file: makeFile('bgm.mp3') }]);
  const bgm = new SE.audio.BgmController();
  const p = bgmProject(SE, { volume: 0.4 });
  bgm.load(makeFile('bgm.mp3'), 'b1');
  bgm.apply(p);
  bgm.syncTo(1, true);

  assert.equal(bgm.setBufferPath(false), false, '버퍼 경로 끔');
  assert.equal(bgm.el.muted, false, '내보내기는 요소 소리를 탭한다 — 음소거 금지');
  assert.ok(Math.abs(bgm.el.volume - 0.4) < 0.01, '볼륨 유지');
  bgm.syncTo(1.2, true);
  assert.equal(bgm.el.paused, false, '내보내기 중에도 재생');

  assert.equal(bgm.setBufferPath(true), true, '버퍼 경로 복귀(상태만)');
  bgm.syncTo(1.4, true);
  assert.equal(bgm.el.paused, false, '복귀 뒤에도 요소 재생 그대로');
  assert.equal(bgm.bufferState().enabled, false, 'BGM 은 여전히 버퍼를 쓰지 않는다');
});
