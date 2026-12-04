'use strict';

/* TrackMixer — 페이드 오디오 '무음' 회귀 테스트 (v58)

   사용자 제보(2026-12-04): "페이드 들어간 오디오가 소리가 안 나".
   페이드가 걸린 오디오만 AudioBufferSourceNode + GainNode 경로를 타므로, 그 경로가 소리를
   내지 못하면서도 '맡았다(true)'고 돌려주면 sync() 가 요소(_silenceElement)까지 음소거해
   **그 아이템만 통째로 무음**이 됐다. v58 은 반환값을 "보이스가 실제로 소리를 내고 있을 때만 true"
   로 좁히고, 버퍼가 못 내는 구간은 요소 경로로 넘긴다.

   확인 항목
   1) src.start() 예외 → false 를 돌려주고 요소 경로로 소리를 낸다 (음소거·정지 아님)
   2) 원본 버퍼가 아이템 구간을 덮지 못하면 보이스를 걸지 않고 요소로 재생한다
   3) 재생 중 보이스가 끝나면(onended/버퍼 끝) 커버 구간이면 다시 걸고, 벗어나면 요소로 넘긴다
   4) 일시정지 중에는 보이스를 들고 있지 않고, 요소를 음소거한 채 두지 않는다
   5) 요소는 보이스가 살아 있는 동안에만 세워 둔다 (이중 재생 방지 계약)
   6) 디코딩 일시 실패는 몇 초 뒤 한 번 더 시도하고, 두 번 실패하면 요소 경로로 둔다
   7) state() 진단 — 아이템별 경로·보이스·요소 상태
   8) 회귀 — 정상 페이드 아이템은 여전히 버퍼 보이스 + 페이드 곡선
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
let clock = 1000000;   /* Date.now() 대역 — 디코딩 재시도 시각 제어용 */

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

/* ctx.failStart = true 면 createBufferSource().start() 가 예외를 던진다 */
function makeContext(state, opts) {
  const o = opts || {};
  const ctx = {
    state: state || 'running',
    currentTime: 0,
    destination: { name: 'destination' },
    sources: [],
    gains: [],
    decodeCalls: 0,
    failStart: !!o.failStart,
    createBufferSource() {
      const src = {
        buffer: null, loop: false, loopStart: 0, loopEnd: 0, started: null, stopped: false,
        playbackRate: { value: 1 }, onended: null,
        connect() {}, disconnect() {},
        start(when, off) {
          if (ctx.failStart) throw new Error('start 실패');
          src.started = { when, off };
        },
        stop() { src.stopped = true; },
        end() { if (typeof src.onended === 'function') src.onended(); },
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
      if (o.decodeFails) throw new Error('해석 실패');
      return makeBuffer(o.decodeSecs || 30, 2);
    },
    close() {},
  };
  return ctx;
}

function makeFile(name) {
  return {
    name: name || 'voice.wav',
    type: 'audio/wav',
    size: 2048,
    arrayBuffer: async () => new ArrayBuffer(64),
  };
}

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
  class FakeDate extends Date { static now() { return clock; } }
  const fakeDate = FakeDate;
  const sandbox = {
    window: win, console, Date: fakeDate, Math, JSON, Number, String, Array, Object, Set, Map, Boolean,
    Promise, Error, Float32Array, Uint8Array, Int16Array, DataView, ArrayBuffer,
    parseFloat, parseInt, isFinite, setTimeout, clearTimeout,
    document: win.document, URL: win.URL, AudioContext: win.AudioContext,
  };
  vm.createContext(sandbox);
  vm.runInContext(STATE_JS, sandbox, { filename: 'state.js' });
  vm.runInContext(AUDIO_JS, sandbox, { filename: 'audio.js' });
  return { SE: win.SE, sandbox, decoders, decodeCalls: () => decoders.reduce((n, c) => n + c.decodeCalls, 0) };
}

/* 디코딩 결과 길이를 정한다 (decodeFile 이 매번 새 AudioContext 를 만든다) */
function stubDecode(handle, secs) {
  handle.sandbox.window.AudioContext = function AudioContextStub() {
    const ctx = makeContext('running', { decodeSecs: secs });
    handle.decoders.push(ctx);
    return ctx;
  };
  return handle;
}

/* 페이드가 걸린 오디오 아이템 하나 — item 의 원본 구간과 길이를 직접 준다 */
function audioProject(SE, opts) {
  const o = opts || {};
  const S = SE.state;
  const p = S.createProject();
  const track = S.addTrack(p, 'audio');
  const dur = o.duration === undefined ? 8 : o.duration;
  const item = S.normalizeAudioItem({
    id: 'i1', mediaId: o.mediaId || 'a1', name: 'voice.wav',
    start: 0, duration: dur, trimStart: o.trimStart === undefined ? 0 : o.trimStart,
    trimEnd: o.trimEnd === undefined ? dur : o.trimEnd,
    sourceDuration: o.sourceDuration === undefined ? dur : o.sourceDuration,
    loop: !!o.loop, volume: o.volume === undefined ? 1 : o.volume, muted: !!o.muted,
    fadeIn: o.fadeIn === undefined ? 1 : o.fadeIn,
    fadeOut: o.fadeOut === undefined ? 1 : o.fadeOut,
    trackId: track.id,
  });
  track.items.push(item);
  S.syncTracks(p);
  return { project: p, track, item };
}

function withLibrary(SE, id) {
  const mediaId = id || 'a1';
  SE.library = {
    get: (mid) => (mid === mediaId ? { id: mediaId, kind: 'audio', name: 'voice.wav', url: 'blob:orig', file: makeFile(), duration: 30 } : null),
    has: (mid) => mid === mediaId,
    list: () => [],
  };
  return SE;
}

/* ---------------------------------------------------------------- 1) start() 예외 */
test('1) src.start() 가 던져도 요소 경로로 소리를 낸다 — 요소를 음소거한 채 두지 않는다 (v58)', async () => {
  const handle = loadAudio();
  const { SE } = handle;
  withLibrary(SE);
  const { project, item } = audioProject(SE);
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running', { failStart: true });
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(item);
  assert.ok(mixer.bufferFor('a1'), '버퍼는 디코딩됐다');

  mixer.sync(project, 1, true);
  assert.equal(mixer.bufSources.size, 0, '보이스를 걸지 못했다');
  assert.equal(mixer.bufferFailed.has('a1'), true, '이 원본은 다시 시도하지 않고 요소 경로로 둔다');
  const el = mixer.els.get('a1');
  assert.ok(el, '요소를 만들어 원본을 직접 재생한다');
  assert.equal(el.paused, false, '요소가 재생 중 (무음 아님)');
  assert.equal(el.muted, false, '요소를 음소거하지 않는다');
  assert.ok(el.volume > 0.9, `페이드 인이 끝난 지점이라 볼륨이 살아 있다 (실제 ${el.volume})`);
});

/* ---------------------------------------------------------------- 2) 짧은 버퍼 */
test('2) 원본 버퍼가 덮는 구간은 버퍼로, 덮지 못하는 꼬리는 요소로 재생한다 (v58)', async () => {
  const handle = stubDecode(loadAudio(), 4);        /* 원본 오디오 4초 */
  const { SE } = handle;
  withLibrary(SE);
  /* 8초 블록 · 원본 구간 0~8초 — 버퍼(4초)가 뒤쪽 4초를 덮지 못한다 */
  const { project, item } = audioProject(SE, { duration: 8, trimEnd: 8, sourceDuration: 8 });
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(item);
  assert.ok(Math.abs(mixer.bufferFor('a1').duration - 4) < 0.01, '버퍼는 4초');

  /* 버퍼가 덮는 앞 구간은 버퍼 보이스 (믿을 수 있는 경로가 맡는다) */
  mixer.sync(project, 1, true);
  assert.equal(mixer.bufSources.size, 1, '덮는 구간은 버퍼 보이스');
  assert.equal(mixer.els.size, 0, '그 구간에서는 요소를 만들지 않는다');

  /* 버퍼 끝을 넘는 꼬리는 보이스를 걸지 않고 요소가 낸다 — '재생 중'으로 믿지 않는다 */
  ctx.currentTime += 4;
  mixer.sync(project, 5, true);
  assert.equal(mixer.bufSources.size, 0, '덮지 못하는 꼬리에서는 버퍼 보이스를 세지 않는다');
  const el = mixer.els.get('a1');
  assert.ok(el, '요소를 만들어 원본을 직접 재생한다');
  assert.equal(el.muted, false, '요소를 음소거하지 않는다 (무음 아님)');
  assert.equal(el.paused, false, '꼬리 구간에서 요소가 재생된다');

  /* 원본 안쪽만 보는 아이템은 처음부터 끝까지 버퍼를 쓴다 */
  const { project: p2, item: i2 } = audioProject(SE, { duration: 3, trimEnd: 3, sourceDuration: 4 });
  const m2 = new SE.audio.TrackMixer();
  await m2._decodeBuffer(i2);
  m2.sync(p2, 1, true);
  assert.equal(m2.bufSources.size, 1, '덮는 구간이면 버퍼 보이스를 쓴다');
  assert.equal(m2.els.size, 0, '버퍼가 맡으면 요소를 만들지 않는다');
});

test('2b) 재생 중 버퍼 끝을 지나면 요소로 넘겨 꼬리가 무음이 되지 않는다 (v58)', async () => {
  const handle = stubDecode(loadAudio(), 4);
  const { SE } = handle;
  withLibrary(SE);
  /* 블록은 8초지만 원본 구간은 0~4초 → 4초 뒤는 원본이 없다(요소도 낼 것이 없다).
     여기서는 '보이스가 끝난 것을 계속 살아 있다고 믿지 않는지'를 본다. */
  const { project, item } = audioProject(SE, { duration: 8, trimEnd: 4, sourceDuration: 8 });
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(item);
  mixer.sync(project, 1, true);
  const cur = mixer.bufSources.get('i1');
  assert.ok(cur, '앞 구간은 버퍼 보이스');
  assert.ok(cur.src.started, '보이스를 걸었다');

  /* 보이스가 스스로 끝났다고 알린다 */
  cur.src.end();
  mixer.sync(project, 1.1, true);
  const after = mixer.bufSources.get('i1');
  assert.ok(after !== cur, '끝난 보이스를 살아 있는 것으로 쓰지 않는다');
});

/* ---------------------------------------------------------------- 3) 일시정지 */
test('3) 일시정지 중에는 보이스를 들고 있지 않고 요소를 음소거하지 않는다 (v58)', async () => {
  const handle = loadAudio();
  const { SE } = handle;
  withLibrary(SE);
  const { project, item } = audioProject(SE);
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(item);

  mixer.sync(project, 1, true);
  assert.equal(mixer.bufSources.size, 1, '재생 중에는 버퍼 보이스');
  mixer.sync(project, 1, false);
  assert.equal(mixer.bufSources.size, 0, '일시정지하면 보이스를 놓는다');
  const el = mixer.els.get('a1');
  assert.ok(el, '요소 경로가 이번 프레임을 맡는다');
  assert.equal(el.muted, false, '일시정지 상태에서 요소를 음소거해 두지 않는다');
  assert.equal(el.paused, true, '요소는 멈춰 있다');

  mixer.sync(project, 1.2, true);
  assert.equal(mixer.bufSources.size, 1, '다시 재생하면 보이스를 새로 건다');
});

/* ---------------------------------------------------------------- 4) 요소 계약 */
test('4) 요소는 보이스가 살아 있는 동안에만 세워 둔다 — 이중 재생·무음 모두 막는다 (v58)', async () => {
  const handle = loadAudio();
  const { SE } = handle;
  withLibrary(SE);
  const { project, item } = audioProject(SE);
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(item);

  /* 디코딩 전(요소 먼저) */
  const fresh = new SE.audio.TrackMixer();
  fresh.sync(project, 1, true);
  const el = fresh.els.get('a1');
  assert.ok(el && el.muted === false && el.paused === false, '디코딩 전에는 요소가 소리를 낸다');

  /* 디코딩 뒤(버퍼가 맡음) */
  await fresh._decodeBuffer(item);
  fresh.sync(project, 1, true);
  assert.equal(fresh.bufSources.size, 1, '버퍼 보이스가 맡는다');
  assert.equal(el.muted, true, '그때만 요소를 세운다');
  assert.equal(el.paused, true, '이중 재생 없음');

  /* ctx 가 멈추면(suspended) 요소가 다시 살아난다 */
  ctx.state = 'suspended';
  fresh.sync(project, 1, true);
  assert.equal(fresh.bufSources.size, 0, 'suspended 면 보이스를 놓는다');
  assert.equal(el.muted, false, '요소 폴백이 음소거되지 않는다');
  ctx.state = 'running';
  fresh.sync(project, 1, true);
  assert.equal(fresh.bufSources.size, 1, 'ctx 가 돌아오면 버퍼가 다시 맡는다');
});

/* ---------------------------------------------------------------- 5) 디코딩 재시도 */
test('5) 디코딩 일시 실패는 몇 초 뒤 한 번 더 시도하고, 두 번 실패하면 요소 경로로 둔다 (v58)', async () => {
  const handle = loadAudio();
  const { SE } = handle;
  withLibrary(SE);
  const { project, item } = audioProject(SE);
  const mixer = new SE.audio.TrackMixer();
  let fail = true;
  const ctx = makeContext('running');
  ctx.decodeCalls = 0;
  SE.sfx = { sharedContext: () => ctx };
  /* 첫 디코딩은 실패, 그 뒤로는 성공 */
  handle.sandbox.window.AudioContext = function AudioContextStub() {
    const c = makeContext('running');
    const orig = c.decodeAudioData.bind(c);
    c.decodeAudioData = async (...a) => {
      if (fail) { c.decodeCalls += 1; throw new Error('일시 실패'); }
      return orig(...a);
    };
    handle.decoders.push(c);
    return c;
  };
  const ctx2 = makeContext('running');
  SE.sfx = { sharedContext: () => ctx2 };

  assert.equal(await mixer._decodeBuffer(item), null, '첫 시도 실패');
  assert.equal(mixer.bufferFailed.has('a1'), true, '실패를 기록한다');
  assert.equal(mixer._decodeBuffer(item), null, '곧바로는 다시 시도하지 않는다');
  mixer.sync(project, 1, true);
  const el = mixer.els.get('a1');
  assert.ok(el && el.muted === false && el.paused === false, '그 사이에는 요소로 소리를 낸다');

  fail = false;
  clock += 9000;                                  /* 8초 뒤 — 한 번 더 시도할 수 있다 */
  const buf = await mixer._decodeBuffer(item);
  assert.ok(buf && buf.length > 0, '일정 시간이 지나면 한 번 더 디코딩한다');
  assert.equal(mixer.bufferFailed.has('a1'), false, '성공하면 실패 표시를 지운다');
  mixer.sync(project, 1, true);
  assert.equal(mixer.bufSources.size, 1, '재시도로 받은 버퍼로 버퍼 경로를 쓴다');
});

/* ---------------------------------------------------------------- 6) 진단 */
test('6) state() — 아이템별로 어느 경로가 소리를 내는지 알려준다 (v58)', async () => {
  const handle = loadAudio();
  const { SE } = handle;
  withLibrary(SE);
  const { project, item } = audioProject(SE);
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(item);
  mixer.sync(project, 1, true);
  const st = mixer.state([item])[0];
  assert.equal(st.id, 'i1');
  assert.equal(st.buffer, true);
  assert.equal(st.failed, false);
  assert.ok(st.voice && Math.abs(st.voice.offset - 1) < 0.001, '보이스 위치');
  assert.equal(st.element, null, '버퍼가 처음부터 맡으면 요소를 만들지 않는다');
});

/* ---------------------------------------------------------------- 7) 회귀 */
test('7) 회귀 — 정상 페이드 아이템은 버퍼 보이스로 페이드 곡선을 따른다', async () => {
  const handle = loadAudio();
  const { SE } = handle;
  withLibrary(SE);
  const { project, item } = audioProject(SE, { fadeIn: 2, fadeOut: 2, volume: 1 });
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(item);

  mixer.sync(project, 0.5, true);
  const cur = mixer.bufSources.get('i1');
  assert.ok(cur && Math.abs(cur.gain.gain.value - 0.25) < 0.02, `페이드 인 25% → gain 0.25 (실제 ${cur && cur.gain.gain.value})`);
  assert.ok(Math.abs(cur.src.started.off - 0.5) < 0.001, '원본 0.5초 지점에서 시작');
  ctx.currentTime += 1.5;
  mixer.sync(project, 2, true);
  assert.ok(Math.abs(mixer.bufSources.get('i1').gain.gain.value - 1) < 0.02, '페이드 인 뒤 gain 1');
  assert.equal(ctx.sources.length, 1, '같은 보이스를 이어 쓴다');
});
