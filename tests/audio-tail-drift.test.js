'use strict';

/* v65 — 분리 오디오의 꼬리(원본 구간을 넘어선 구간)와 요소 재시크 드리프트 (사용자 제보: 소리 튐)

   왜: v64 까지 audio.js TrackMixer.sync() 의 요소 경로는
     ① 원본 구간이 끝난 꼬리에서도 <video>/<audio>.currentTime 을 trimEnd 로 계속 덮어써
        0.28초마다 소리가 되감기며 뚝뚝 튀었고,
     ② 재생 중 드리프트 임계치가 0.28초·쿨다운 없음이라 미세한 지터만으로도 시크가 반복됐다.
   버퍼 경로도 꼬리에서 보이스를 계속 trimEnd 에 묶어 두고 1초마다 다시 걸었다.

   고친 규칙
   1) !loop 이고 local >= (trimEnd - trimStart) - 0.02 인 꼬리에서는 요소를 되감지 않고 조용히 멈춘다
      (버퍼 보이스도 멈춘다).
   2) 요소 경로 재생 중 임계치 0.65초 + 같은 원본(mediaId) 1.2초 재시크 쿨다운.
      일시정지·스크럽 중(!playing)·방금 멈춰 있던 요소·1초 넘는 큰 시크는 즉시 맞춘다.
   3) 새 버퍼 보이스는 0 에서 gain 까지 8ms 마이크로 페이드로 시작한다.

   실행: node --test tests/audio-tail-drift.test.js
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
    _t: 0, duration: 20, readyState: 2, playsInline: false, preload: '', src: '',
    playbackRate: 1, seeks: 0,
    play() { el.paused = false; return Promise.resolve(); },
    pause() { el.paused = true; },
    load() {}, remove() {}, removeAttribute() {}, appendChild() {}, addEventListener() {},
  };
  /* currentTime 쓰기 횟수를 센다 — 되감기(재시크)가 일어났는지 판정한다 */
  Object.defineProperty(el, 'currentTime', {
    get: () => el._t,
    set: (v) => { el._t = Number(v) || 0; el.seeks += 1; },
  });
  return el;
}

function makeBuffer(seconds) {
  const len = Math.round((seconds || 30) * SR);
  return {
    length: len, numberOfChannels: 2, sampleRate: SR, duration: len / SR,
    getChannelData: () => new Float32Array(len),
  };
}

function makeContext() {
  const ctx = {
    state: 'running', currentTime: 0, destination: { name: 'destination' },
    sources: [], gains: [], decodeCalls: 0,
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
      const node = { connect() {}, disconnect() {} };
      const gain = { _v: 0, events: [] };
      Object.defineProperty(gain, 'value', {
        get: () => gain._v,
        set: (v) => { gain._v = v; gain.events.push({ kind: 'value', v }); },
      });
      gain.setTargetAtTime = (v, t, tc) => { gain.events.push({ kind: 'ramp', v, t, tc }); gain._v = v; };
      node.gain = gain;
      ctx.gains.push(node);
      return node;
    },
    async decodeAudioData() { ctx.decodeCalls += 1; return makeBuffer(30); },
    close() {},
  };
  return ctx;
}

function makeFile() {
  return { name: 'take.mp4', type: 'video/mp4', size: 2048, arrayBuffer: async () => new ArrayBuffer(64) };
}

/* performance.now 를 우리 시계로 — 재시크 쿨다운(1.2초)을 결정적으로 검증한다 */
function loadAudio(clock) {
  const win = {
    document: { body: { appendChild() {} }, createElement: (tag) => makeElement(tag) },
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL() {} },
    Blob: class Blob { constructor(p, c) { this.parts = p; this.type = (c && c.type) || ''; this.size = 8; } },
    AudioContext: function AudioContextStub() { return makeContext(); },
    performance: { now: () => clock.now },
  };
  const sandbox = {
    window: win, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean,
    Promise, Error, Float32Array, Uint8Array, Int16Array, DataView, ArrayBuffer,
    parseFloat, parseInt, isFinite, setTimeout, clearTimeout,
    document: win.document, URL: win.URL, Blob: win.Blob, AudioContext: win.AudioContext,
    performance: win.performance,
  };
  vm.createContext(sandbox);
  vm.runInContext(STATE_JS, sandbox, { filename: 'state.js' });
  vm.runInContext(AUDIO_JS, sandbox, { filename: 'audio.js' });
  return win.SE;
}

/* 오디오 블록 하나짜리 프로젝트 — opts 로 트림 구간·길이·페이드를 바꾼다 */
function audioProject(SE, opts) {
  const o = opts || {};
  const S = SE.state;
  const p = S.createProject();
  const a = S.addTrack(p, 'audio');
  const item = S.normalizeAudioItem({
    id: 'a0', mediaId: 'm1', name: 'take.mp4', sourceKind: 'video',
    start: 0,
    duration: o.duration == null ? 4 : o.duration,
    trimStart: 0,
    trimEnd: o.trimEnd == null ? 4 : o.trimEnd,
    sourceDuration: 30, volume: 1, muted: false,
    fadeIn: o.fadeIn || 0, fadeOut: o.fadeOut || 0,
    trackId: a.id,
  });
  a.items.push(item);
  S.syncTracks(p);
  return { project: p, item, track: a };
}

function withLibrary(SE) {
  SE.library = {
    get: (id) => (id === 'm1' ? { id: 'm1', kind: 'video', name: 'take.mp4', url: 'blob:orig', file: makeFile() } : null),
    has: (id) => id === 'm1',
    list: () => [],
  };
}

function freshEnv() {
  const clock = { now: 1000 };
  const SE = loadAudio(clock);
  withLibrary(SE);
  const ctx = makeContext();
  SE.sfx = { sharedContext: () => ctx };
  return { SE, ctx, clock, mixer: new SE.audio.TrackMixer() };
}

/* ================================================================ 꼬리 */
test('1) 원본 구간이 끝난 꼬리에서는 요소를 다시 되감지 않고 조용히 멈춘다', () => {
  const { SE, mixer } = freshEnv();
  /* 원본 0~4초를 타임라인 6초로 늘린 블록 — 4초 뒤는 원본에 없는 꼬리 */
  const { project, item } = audioProject(SE, { duration: 6, trimEnd: 4 });
  assert.equal(SE.state.audioItemDuration(item), 6);

  mixer.sync(project, 0.5, true);
  const el = mixer.els.get('m1');
  assert.ok(el, '<video> 요소로 재생');
  assert.equal(el.paused, false, '꼬리 앞 구간은 재생한다');
  const seeksBefore = el.seeks;
  const atBefore = el.currentTime;
  assert.ok(Math.abs(atBefore - 0.5) < 0.05, `재생 위치 0.5초 (실제 ${atBefore})`);

  /* 꼬리(5초)로 들어간다 — 예전에는 여기서 currentTime 을 trimEnd(4) 로 덮어썼다 */
  el.currentTime = 4.9;
  el.seeks = 0;
  mixer.sync(project, 5, true);
  assert.equal(el.seeks, 0, '꼬리에서 currentTime 을 다시 쓰지 않는다 (되감기·튐 없음)');
  assert.ok(Math.abs(el.currentTime - 4.9) < 0.001, '재생 위치를 그대로 둔다');
  assert.equal(el.paused, true, '원본이 끝난 꼬리는 조용히 멈춘다');
  assert.equal(el.muted, true, '소리를 내지 않는다');
  assert.equal(seeksBefore >= 0, true);

  /* 꼬리 전으로 돌아오면 다시 재생한다 */
  el.currentTime = 1.0;
  mixer.sync(project, 1, true);
  assert.equal(el.paused, false, '꼬리 앞으로 돌아오면 다시 재생');
});

test('2) 경계 판정 — 원본 구간 끝 0.02초 안쪽부터 꼬리다', () => {
  const { SE, mixer } = freshEnv();
  const { project } = audioProject(SE, { duration: 6, trimEnd: 4 });
  assert.equal(mixer._inTail({ trimStart: 0, trimEnd: 4 }, 3.9), false, '3.9초는 아직 원본 안');
  assert.equal(mixer._inTail({ trimStart: 0, trimEnd: 4 }, 3.985), true, '끝 0.02초 안쪽은 꼬리');
  assert.equal(mixer._inTail({ trimStart: 0, trimEnd: 4 }, 5), true, '5초는 꼬리');
  assert.equal(mixer._inTail({ trimStart: 2, trimEnd: 4, loop: true }, 5), false, '반복 블록은 꼬리가 없다');
  void project;
});

test('3) 페이드가 걸린(버퍼) 블록도 꼬리에서는 보이스를 멈춘다', async () => {
  const { SE, mixer, ctx } = freshEnv();
  const { project, item } = audioProject(SE, { duration: 6, trimEnd: 4, fadeIn: 1 });
  await mixer._decodeBuffer(item);
  assert.ok(mixer.bufferFor('m1'), '원본을 디코딩해 두었다');

  mixer.sync(project, 3, true);
  assert.equal(mixer.bufSources.size, 1, '원본 안 구간은 버퍼 보이스가 낸다');
  assert.ok(ctx.sources.length >= 1);

  mixer.sync(project, 5, true);
  assert.equal(mixer.bufSources.size, 0, '꼬리에서는 보이스를 걸지 않는다');
  assert.equal(mixer._syncBuffer({ item, local: 5, track: null }, ctx, 1), false, '직접 불러도 꼬리는 false');
});

/* ================================================================ 드리프트 */
test('4) 재생 중 0.3초 드리프트로는 시크하지 않고 0.66초에서 한 번 맞춘다 (임계치 0.65)', () => {
  const { SE, mixer, clock } = freshEnv();
  const { project } = audioProject(SE, { duration: 10, trimEnd: 10 });

  mixer.sync(project, 1, true);                 /* 첫 프레임 — 요소를 세우고 위치를 맞춘다 */
  const el = mixer.els.get('m1');
  assert.ok(el);
  clock.now += 5000;                            /* 쿨다운이 지난 상태 */
  el.seeks = 0;

  el.currentTime = 0.7;                         /* 0.3초 뒤처짐 */
  el.seeks = 0;
  mixer.sync(project, 1, true);
  assert.equal(el.seeks, 0, '0.3초는 그냥 둔다 (v64 는 0.28초라 시크했다)');

  el.currentTime = 0.34;                        /* 0.66초 뒤처짐 */
  el.seeks = 0;
  mixer.sync(project, 1, true);
  assert.equal(el.seeks, 1, '0.65초를 넘으면 한 번 맞춘다');
  assert.ok(Math.abs(el.currentTime - 1) < 0.01, '맞춘 위치로 이동');
});

test('5) 같은 원본 요소는 1.2초 안에서 다시 시크하지 않는다 (쿨다운)', () => {
  const { SE, mixer, clock } = freshEnv();
  const { project } = audioProject(SE, { duration: 10, trimEnd: 10 });

  mixer.sync(project, 1, true);
  const el = mixer.els.get('m1');
  clock.now += 5000;
  el.currentTime = 0.3;                         /* 0.7초 뒤처짐 */
  el.seeks = 0;
  mixer.sync(project, 1, true);
  assert.equal(el.seeks, 1, '한 번 맞춘다');

  clock.now += 300;                             /* 0.3초 뒤에 또 0.7초 벌어짐 */
  el.currentTime = 0.3;
  el.seeks = 0;
  mixer.sync(project, 1, true);
  assert.equal(el.seeks, 0, '쿨다운(1.2초) 안에서는 다시 쓰지 않는다');

  clock.now += 1000;                            /* 누적 1.3초 */
  el.currentTime = 0.3;
  el.seeks = 0;
  mixer.sync(project, 1, true);
  assert.equal(el.seeks, 1, '쿨다운이 지나면 맞춘다');
});

test('6) 1초 넘게 벌어진 진짜 시크는 쿨다운을 기다리지 않는다', () => {
  const { SE, mixer, clock } = freshEnv();
  const { project } = audioProject(SE, { duration: 12, trimEnd: 12 });

  mixer.sync(project, 1, true);
  const el = mixer.els.get('m1');
  clock.now += 5000;
  el.currentTime = 0.3;
  el.seeks = 0;
  mixer.sync(project, 1, true);
  assert.equal(el.seeks, 1, '한 번 맞춘다');

  /* 바로 다음 프레임에 타임라인이 5초로 점프 (사용자가 플레이헤드를 옮김) */
  el.seeks = 0;
  mixer.sync(project, 5, true);
  assert.equal(el.seeks, 1, '큰 시크는 즉시 맞춘다');
  assert.ok(Math.abs(el.currentTime - 5) < 0.01);
});

test('7) 일시정지·스크럽 중에는 0.06초로 촘촘히 맞춘다', () => {
  const { SE, mixer } = freshEnv();
  const { project } = audioProject(SE, { duration: 10, trimEnd: 10 });
  mixer.sync(project, 1, false);
  const el = mixer.els.get('m1');
  el.seeks = 0;
  el.currentTime = 0.85;                        /* 0.15초 어긋남 — 재생 중이면 그냥 둘 값 */
  el.seeks = 0;
  mixer.sync(project, 1, false);
  assert.equal(el.seeks, 1, '정지 중에는 맞춘다');
  assert.ok(Math.abs(el.currentTime - 1) < 0.01);
});

/* ================================================================ 마이크로 페이드 */
test('8) 새 버퍼 보이스는 0 에서 gain 까지 시작 시각 기준 8ms 마이크로 페이드로 올라간다', async () => {
  const { SE, mixer, ctx } = freshEnv();
  const { project, item } = audioProject(SE, { duration: 4, trimEnd: 4, fadeIn: 1 });
  await mixer._decodeBuffer(item);

  mixer.sync(project, 0.5, true);               /* 페이드 인 50% → gain 0.5 */
  const cur = mixer.bufSources.get(item.id);
  assert.ok(cur, '보이스를 걸었다');
  const gain = cur.gain.gain;
  const values = gain.events.filter(e => e.kind === 'value');
  assert.equal(values[0] && values[0].v, 0, 'gain 은 0 에서 시작한다 (0→gain 튐 없음)');
  const ramp = gain.events.filter(e => e.kind === 'ramp').pop();
  assert.ok(ramp, '목표 gain 까지 램프를 건다');
  assert.ok(Math.abs(ramp.v - 0.5) < 0.01, `램프 목표 0.5 (실제 ${ramp.v})`);
  assert.ok(ramp.t >= cur.startedAt - 0.001, `램프는 시작 시각(${cur.startedAt})부터`);
  assert.ok(ramp.tc <= 0.02, `마이크로 페이드 시상수 (실제 ${ramp.tc})`);
  assert.ok(ctx.gains.length >= 1);
});
