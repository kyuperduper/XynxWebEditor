'use strict';

/* v66 — 오디오 간 디졸브 (Audio Crossfade / Dissolve)

   요구: 같은 오디오 트랙(A1·A2…)에서 맞닿은 두 블록 사이에서도 V1 클립 전환처럼
   등출력(cos/sin) 크로스페이드로 끊김 없이 넘겨야 한다. 그리고 iOS 에서도 들려야 하므로
   디졸브가 걸린 블록은 반드시 AudioBuffer + GainNode 경로를 탄다.

   확인 항목
   1) normalizeAudioItem — transition 기본값 {none,0} · dissolve 보존 · 0.1~3.0 클램프 · audioItemJSON 저장
   2) 기하 — 원본 여유가 있으면 경계 양쪽 d/2 크로스페이드(cross), 없으면 앞/뒤 페이드(fade)
   3) 게인 — cos² + sin² = 1 (등출력), 창 양 끝 값 1/0, 진행에 따라 단조
   4) activeAudioItems — 크로스페이드 창에서는 두 블록이 함께 활성, 창 밖은 하나
   5) _needsBuffer — 디졸브 블록(앞·뒤 모두)은 버퍼 경로
   6) TrackMixer — 두 버퍼 보이스가 cos/sin 게인으로 동시에 울린다 (볼륨·마스터 반영)
   7) 블록 밖(꼬리 여유)에서도 보이스가 살아 있다 — _inTail 예외
   8) 내보내기 setMixControlled — 요소 volume 1, 곡선은 믹서 GainNode 가 맡는다
   9) 겹쳐 놓은 두 블록(overlap)도 디졸브 구간으로 쓴다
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

function makeBuffer(seconds) {
  const len = Math.round((seconds || 2) * SR);
  return {
    length: len, numberOfChannels: 2, sampleRate: SR, duration: len / SR,
    getChannelData: () => new Float32Array(len),
  };
}

function makeContext(state) {
  const ctx = {
    state: state || 'running',
    currentTime: 0,
    destination: { name: 'destination' },
    sources: [], gains: [], decodeCalls: 0,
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
    createMediaElementSource() { throw new Error('요소 경로 라우팅 금지'); },
    async decodeAudioData() { ctx.decodeCalls += 1; return makeBuffer(30); },
    close() {},
  };
  return ctx;
}

function makeFile(name) {
  return {
    name: name || 'voice.mp3', type: 'audio/mpeg', size: 2048,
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
  const sandbox = {
    window: win, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean,
    Promise, Error, Float32Array, Uint8Array, Int16Array, DataView, ArrayBuffer,
    parseFloat, parseInt, isFinite, setTimeout, clearTimeout,
    document: win.document, URL: win.URL, AudioContext: win.AudioContext,
  };
  vm.createContext(sandbox);
  vm.runInContext(STATE_JS, sandbox, { filename: 'state.js' });
  vm.runInContext(AUDIO_JS, sandbox, { filename: 'audio.js' });
  return { SE: win.SE, sandbox, decoders };
}

/* 두 블록이 맞닿은 프로젝트.
   a: [0, 10) 원본 20초(뒤 여유 10초), b: [10, 20) trimStart 2(앞 여유 2초) */
function pairProject(SE, opts) {
  const o = opts || {};
  const S = SE.state;
  const p = S.createProject();
  const track = S.addTrack(p, 'audio');
  const a = S.normalizeAudioItem({
    id: 'a1', mediaId: 'ma', name: 'a.wav',
    start: 0, duration: 10, trimStart: 0, trimEnd: 10,
    sourceDuration: o.aSource || 20, volume: 1, muted: false, fadeIn: 0, fadeOut: 0,
    transition: o.dissolve === false ? null : { type: 'dissolve', duration: o.duration === undefined ? 1 : o.duration },
    trackId: track.id,
  });
  const b = S.normalizeAudioItem({
    id: 'b1', mediaId: 'mb', name: 'b.wav',
    start: o.bStart === undefined ? 10 : o.bStart, duration: 10,
    trimStart: o.bTrimStart === undefined ? 2 : o.bTrimStart,
    trimEnd: o.bTrimStart === undefined ? 12 : o.bTrimStart + 10,
    sourceDuration: o.bSource || 20, volume: 1, muted: false, fadeIn: 0, fadeOut: 0,
    trackId: track.id,
  });
  track.items.push(a, b);
  S.syncTracks(p);
  return { project: p, track, a, b };
}

function library(SE, ids) {
  SE.library = {
    get: (id) => (ids.includes(id) ? { id, kind: 'audio', name: id + '.wav', url: 'blob:' + id, file: makeFile(id + '.wav'), duration: 30 } : null),
    has: (id) => ids.includes(id),
    list: () => [],
  };
}

/* ---------------------------------------------------------------- 1) 데이터 모델 */
test('1) normalizeAudioItem — transition 기본값·보존·클램프 (저장/불러오기/복제)', () => {
  const { SE } = loadAudio();
  const S = SE.state;
  const plain = S.normalizeAudioItem({ mediaId: 'm', duration: 3, trimEnd: 3, sourceDuration: 3 });
  assert.equal(plain.transition.type, 'none', '기본은 꺼짐');
  assert.equal(plain.transition.duration, 0);

  const on = S.normalizeAudioItem({ mediaId: 'm', duration: 3, trimEnd: 3, sourceDuration: 3, transition: { type: 'dissolve', duration: 0.75 } });
  assert.equal(on.transition.type, 'dissolve');
  assert.equal(on.transition.duration, 0.75);

  const tiny = S.normalizeAudioItem({ mediaId: 'm', duration: 3, trimEnd: 3, sourceDuration: 3, transition: { type: 'dissolve', duration: 0.01 } });
  assert.equal(tiny.transition.duration, 0.1, '최소 0.1초로 올린다');
  const huge = S.normalizeAudioItem({ mediaId: 'm', duration: 3, trimEnd: 3, sourceDuration: 3, transition: { type: 'dissolve', duration: 9 } });
  assert.equal(huge.transition.duration, 3, '최대 3.0초로 자른다');

  const alias = S.normalizeAudioItem({ mediaId: 'm', duration: 3, trimEnd: 3, sourceDuration: 3, transitionOut: { type: 'dissolve', duration: 0.5 } });
  assert.equal(alias.transition.type, 'dissolve', 'transitionOut 이름도 읽는다');

  assert.equal(S.normalizeAudioItem({ mediaId: 'm', duration: 3, trimEnd: 3, transition: { type: 'none', duration: 2 } }).transition.duration,
    0, '꺼짐은 길이 0');
  assert.equal(S.audioItemJSON(on).transition.type, 'dissolve', '프로젝트 JSON 에 저장된다');
  assert.equal(S.normalizeAudioItem(S.audioItemJSON(on)).transition.duration, on.transition.duration, '저장→불러오기 왕복');
});

/* ---------------------------------------------------------------- 2) 기하 */
test('2) 기하 — 원본 여유가 있으면 경계 양쪽 d/2 크로스페이드, 없으면 앞/뒤 페이드', () => {
  const { SE } = loadAudio();
  const S = SE.state;
  const { a, b } = pairProject(SE, { duration: 1 });
  const geo = S.audioDissolvePair(a, b);
  assert.ok(geo, '디졸브 기하가 있다');
  assert.equal(geo.mode, 'cross', '여유가 있으니 진짜 크로스페이드');
  assert.equal(geo.boundary, 10);
  assert.ok(Math.abs(geo.left - 0.5) < 1e-9 && Math.abs(geo.right - 0.5) < 1e-9, '경계 양쪽 0.5초');
  assert.ok(Math.abs(geo.start - 9.5) < 1e-9 && Math.abs(geo.end - 10.5) < 1e-9);

  /* 원본 여유 0 — 꼬리·앞머리 모두 없음 */
  const noRoom = pairProject(SE, { duration: 1, aSource: 10, bTrimStart: 0, bSource: 20 });
  const geo2 = S.audioDissolvePair(noRoom.a, noRoom.b);
  assert.equal(geo2.mode, 'fade', '여유가 없으면 앞/뒤 페이드로 넘긴다');
  assert.ok(Math.abs(geo2.start - 9.5) < 1e-9 && Math.abs(geo2.end - 10.5) < 1e-9);

  /* 한쪽만 여유가 있어도 그만큼 겹친다 */
  const half = pairProject(SE, { duration: 1, aSource: 10, bTrimStart: 2 });
  const geo3 = S.audioDissolvePair(half.a, half.b);
  assert.equal(geo3.mode, 'cross');
  assert.ok(Math.abs(geo3.left - 0.5) < 1e-9, '뒤 블록 앞머리 여유만큼 당긴다');
  assert.ok(Math.abs(geo3.right - 0) < 1e-9, '앞 블록 꼬리 여유는 없다');

  /* 꺼져 있으면 null, 떨어져 있으면 null */
  assert.equal(S.audioDissolvePair(pairProject(SE, { dissolve: false }).a, pairProject(SE, { dissolve: false }).b), null);
  const far = pairProject(SE);
  far.b.start = 12;
  assert.equal(S.audioDissolveBoundary(far.a, far.b), null, '0.08초 넘게 떨어지면 이어진 경계가 아니다');
});

/* ---------------------------------------------------------------- 3) 등출력 게인 */
test('3) 게인 — cos² + sin² = 1 (등출력), 창 양 끝은 1/0', () => {
  const { SE } = loadAudio();
  const S = SE.state;
  const { a, b } = pairProject(SE, { duration: 1 });
  const geo = S.audioDissolvePair(a, b);
  assert.ok(Math.abs(S.audioDissolveGain(geo, 'out', 9.4) - 1) < 1e-9, '창 앞은 앞 블록 가득');
  assert.ok(Math.abs(S.audioDissolveGain(geo, 'in', 9.4) - 0) < 1e-9, '창 앞은 뒤 블록 0');
  assert.ok(Math.abs(S.audioDissolveGain(geo, 'out', 10.6) - 0) < 1e-9, '창 뒤는 앞 블록 0');
  assert.ok(Math.abs(S.audioDissolveGain(geo, 'in', 10.6) - 1) < 1e-9, '창 뒤는 뒤 블록 가득');
  let prevOut = Infinity;
  for (let i = 0; i <= 20; i++) {
    const t = 9.5 + i * 0.05;
    const go = S.audioDissolveGain(geo, 'out', t);
    const gi = S.audioDissolveGain(geo, 'in', t);
    assert.ok(Math.abs(go * go + gi * gi - 1) < 1e-9, `등출력 @${t.toFixed(2)} (${go.toFixed(3)}² + ${gi.toFixed(3)}²)`);
    assert.ok(go <= prevOut + 1e-9, '앞 블록은 단조 감소');
    prevOut = go;
  }
  /* 경계(10초)에서 각 0.7071 */
  assert.ok(Math.abs(S.audioDissolveGain(geo, 'out', 10) - Math.SQRT1_2) < 1e-6);
  assert.ok(Math.abs(S.audioDissolveGain(geo, 'in', 10) - Math.SQRT1_2) < 1e-6);
});

/* ---------------------------------------------------------------- 4) 활성 블록 */
test('4) activeAudioItems — 크로스페이드 창에서 두 블록이 함께 활성', () => {
  const { SE } = loadAudio();
  const S = SE.state;
  const { project } = pairProject(SE, { duration: 1 });
  const at9 = S.activeAudioItems(project, 9.0);
  assert.equal(at9.length, 1, '창 앞은 앞 블록만');
  assert.equal(at9[0].item.id, 'a1');
  assert.equal(at9[0].dissolve, null);

  const mid = S.activeAudioItems(project, 10.0);
  assert.equal(mid.length, 2, '경계에서는 두 블록이 함께 활성: ' + mid.map((e) => e.item.id).join(','));
  const ea = mid.find((e) => e.item.id === 'a1');
  const eb = mid.find((e) => e.item.id === 'b1');
  assert.ok(Math.abs(ea.dissolve.gain - Math.SQRT1_2) < 1e-6 && ea.dissolve.role === 'out');
  assert.ok(Math.abs(eb.dissolve.gain - Math.SQRT1_2) < 1e-6 && eb.dissolve.role === 'in');
  assert.ok(ea.local >= 9.999, '경계에서 앞 블록은 자기 끝에 있다: ' + ea.local);
  assert.ok(eb.local >= -1e-9, '경계에서 뒤 블록은 자기 시작에 있다: ' + eb.local);
  assert.ok(ea.sourceOpts.tail > 0 && eb.sourceOpts.head > 0);

  /* 창 앞쪽에서는 뒤 블록이 자기 시작보다 앞을 미리 읽는다 */
  const early = S.activeAudioItems(project, 9.6);
  const eb2 = early.find((e) => e.item.id === 'b1');
  assert.ok(eb2 && eb2.local < 0, '뒤 블록은 자기 시작 전으로 당겨 읽는다: ' + (eb2 && eb2.local));
  assert.ok(eb2.sourceOpts.head > 0, '앞머리 여유를 쓴다');

  const after = S.activeAudioItems(project, 10.8);
  assert.equal(after.length, 1, '창 뒤는 뒤 블록만');
  assert.equal(after[0].item.id, 'b1');
});

/* ---------------------------------------------------------------- 5~7) TrackMixer */
test('5) _needsBuffer — 디졸브가 걸린 블록은 버퍼 경로', () => {
  const { SE } = loadAudio();
  const mixer = new SE.audio.TrackMixer();
  assert.equal(mixer._needsBuffer({ mediaId: 'm', kind: 'audio', volume: 1, fadeIn: 0, fadeOut: 0, transition: { type: 'dissolve', duration: 1 } }), true);
  assert.equal(mixer._needsBuffer({ mediaId: 'm', kind: 'audio', volume: 1, fadeIn: 0, fadeOut: 0, transition: { type: 'none', duration: 0 } }), false);
});

test('6) TrackMixer — 두 버퍼 보이스가 cos/sin 게인으로 동시에 울린다', async () => {
  const { SE } = loadAudio();
  library(SE, ['ma', 'mb']);
  const { project, a, b } = pairProject(SE, { duration: 1 });
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(a);
  await mixer._decodeBuffer(b);
  assert.ok(mixer.bufferFor('ma') && mixer.bufferFor('mb'), '두 원본 모두 디코딩됨');

  mixer.sync(project, 10, true);            /* 경계 — 각 0.7071 */
  assert.equal(mixer.bufSources.size, 2, '두 보이스가 동시에');
  const va = mixer.bufSources.get('a1');
  const vb = mixer.bufSources.get('b1');
  assert.ok(va && vb, '앞·뒤 블록 보이스');
  assert.ok(Math.abs(va.gain.gain.value - Math.SQRT1_2) < 1e-3, '앞 블록 게인 0.707: ' + va.gain.gain.value);
  assert.ok(Math.abs(vb.gain.gain.value - Math.SQRT1_2) < 1e-3, '뒤 블록 게인 0.707: ' + vb.gain.gain.value);
  assert.ok(va.src.started.off > 9.9, '앞 블록은 자기 끝(10초)에서 꼬리를 읽기 시작한다: ' + va.src.started.off);
  assert.ok(vb.src.started.off < 2.1 && vb.src.started.off > 1.4, '뒤 블록은 앞머리(trimStart 2)를 앞당겨 읽는다: ' + vb.src.started.off);
  assert.equal(mixer.els.size, 0, '요소 경로로 새지 않는다');

  /* 볼륨·마스터가 곱해진다 */
  mixer.sync(project, 9.75, true);
  assert.ok(Math.abs(mixer.bufSources.get('a1').gain.gain.value - Math.cos(0.25 * Math.PI / 2)) < 1e-3);
  assert.ok(Math.abs(mixer.bufSources.get('b1').gain.gain.value - Math.sin(0.25 * Math.PI / 2)) < 1e-3);
  project.audio.volume = 0.5;
  mixer.sync(project, 9.75, true);
  assert.ok(Math.abs(mixer.bufSources.get('a1').gain.gain.value - 0.5 * Math.cos(0.25 * Math.PI / 2)) < 1e-3, '마스터 볼륨 반영');
});

test('7) 블록 밖(꼬리 여유)에서도 보이스가 살아 있다 — _inTail 예외', async () => {
  const { SE } = loadAudio();
  library(SE, ['ma', 'mb']);
  const { project, a } = pairProject(SE, { duration: 1 });
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  await mixer._decodeBuffer(a);
  assert.equal(mixer._inTail(a, 10.2), true, '블록 밖은 원래 꼬리(무음) 구간');
  mixer.sync(project, 10.2, true);
  const va = mixer.bufSources.get('a1');
  assert.ok(va, '디졸브 꼬리에서는 보이스가 계속 울린다');
  assert.ok(va.gain.gain.value < 0.5 && va.gain.gain.value > 0, '줄어드는 중: ' + va.gain.gain.value);
});

test('8) 내보내기 setMixControlled — 요소 volume 은 1, 곡선은 믹서 GainNode 가 맡는다', async () => {
  const { SE } = loadAudio();
  library(SE, ['ma', 'mb']);
  const { project } = pairProject(SE, { duration: 1 });
  const mixer = new SE.audio.TrackMixer();
  const ctx = makeContext('running');
  SE.sfx = { sharedContext: () => ctx };
  mixer.setBufferPath(false);          /* 내보내기 — 요소 탭 */
  mixer.setMixControlled(true);
  mixer.sync(project, 10, true);
  const el = mixer.els.get('mb');
  assert.ok(el, '요소를 만든다');
  assert.equal(el.volume, 1, '볼륨은 믹서 GainNode 가 맡으므로 요소는 1');
  assert.equal(el.muted, false);

  mixer.setMixControlled(false);
  mixer.sync(project, 10, true);
  assert.ok(Math.abs(mixer.els.get('mb').volume - Math.SQRT1_2) < 1e-3, '평소에는 요소 volume 에 곡선을 쓴다');
});

/* ---------------------------------------------------------------- 9) 겹친 배치 */
test('9) 겹쳐 놓은 두 블록도 그 겹침을 디졸브 구간으로 쓴다', () => {
  const { SE } = loadAudio();
  const S = SE.state;
  const { a, b } = pairProject(SE, { duration: 4, bStart: 9 });
  a.transition = S.normalizeAudioTransition({ type: 'dissolve', duration: 1 });
  const bd = S.audioDissolveBoundary(a, b);
  assert.ok(bd, '1초 겹친 배치는 이어진 경계로 본다');
  assert.ok(Math.abs(bd.over - 1) < 1e-9, '겹친 길이 1초');
  const geo = S.audioDissolvePair(a, b);
  assert.equal(geo.mode, 'cross');
  assert.ok(Math.abs(geo.left - 0.5) < 1e-9 && Math.abs(geo.right - 0.5) < 1e-9);
  const at = S.activeAudioItems(pairProject(SE, { duration: 4, bStart: 9 }).project, 9.0);
  assert.equal(at.length, 2, '겹친 구간은 원래도 두 블록이 함께 난다');
});
