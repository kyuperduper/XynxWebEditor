'use strict';

/* v54 — V2 가 화면을 불투명하게 덮은 동안 다음 V1 클립 프리롤을 멈춘다 (player.js)

   왜: V2 레이어가 화면 전체를 불투명하게 덮고 있어 V1 이 보이지 않는데도, 경계 3초 전부터
   다음 V1 클립의 <video> 를 하나 더 만들어 시크·워밍(재생)까지 돌렸다. 그러면 같은 순간에
   <video> 디코더가 셋(V1·V2·프리롤) 동시에 돌아 iPhone 하드웨어 디코더가 감당하지 못하고
   화면과 소리가 함께 버벅였다. 덮인 V1 은 화면에 보이지 않으므로 프리롤을 미룰 수 있다.
   (V1 소리가 살아 있어도 마찬가지다 — 소리는 이미 재생 중인 요소가 계속 낸다.)

   확인 항목
   1) 덮이지 않았을 때는 프리롤이 정상으로 준비된다 (대조군)
   2) V2 가 화면 전체를 덮으면(V1 소리 유지) 프리롤을 중단하고 다음 클립 요소를 재생하지 않는다
   3) 덮임이 끝나면 프리롤이 다시 준비된다
   4) 프리롤 중단이 현재 재생 중인 V1 요소를 멈추지 않는다
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web');
const read = (f) => fs.readFileSync(path.join(WEB, 'js', f), 'utf8');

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

const clock = { now: 1000 };
const ctx = {
  state: 'running', currentTime: 0, destination: {},
  createBufferSource() {
    return { buffer: null, loop: false, loopStart: 0, loopEnd: 0, playbackRate: { value: 1 }, connect() {}, disconnect() {}, start() {}, stop() {} };
  },
  createGain() { const n = { gain: { value: 1, setTargetAtTime(v) { n.gain.value = v; } }, connect() {}, disconnect() {} }; return n; },
  createMediaElementSource() { throw new Error('v54: 요소 라우팅 금지'); },
  async decodeAudioData() { return null; },
  resume() { return Promise.resolve(); },
  close() {},
};

function makeCanvas() {
  const c2d = new Proxy({}, { get: () => () => ({ addColorStop() {}, data: new Uint8ClampedArray(4), width: 1, height: 1 }), set: () => true });
  return { tagName: 'CANVAS', width: 300, height: 150, getContext: () => c2d };
}

const doc = {
  body: { appendChild() {} },
  createElement: (tag) => (tag === 'canvas' ? makeCanvas() : makeElement(tag)),
};
const win = {
  document: doc,
  URL: { createObjectURL: () => 'blob:fake', revokeObjectURL() {} },
  AudioContext: function AudioContextStub() { return ctx; },
  fetch: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }),
  performance: { now: () => clock.now },
};
const sandbox = {
  window: win, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean,
  Promise, Error, Float32Array, Uint8Array, Int16Array, DataView, ArrayBuffer, Uint8ClampedArray,
  WeakMap, WeakSet, parseFloat, parseInt, isFinite, setTimeout, clearTimeout,
  document: doc, URL: win.URL, AudioContext: win.AudioContext, fetch: win.fetch,
  performance: win.performance, requestAnimationFrame: (fn) => fn(),
};
vm.createContext(sandbox);
for (const f of ['state.js', 'render-core.js', 'audio.js', 'player.js']) {
  vm.runInContext(read(f), sandbox, { filename: f });
}
win.SE.sfx = { sharedContext: () => ctx };

const SE = win.SE;
const S = SE.state;

SE.library = {
  get: (id) => ({ id, kind: 'video', file: { name: id + '.mp4', arrayBuffer: async () => new ArrayBuffer(8) }, url: 'blob:' + id }),
  has: () => true, list: () => [], touch() {},
};

/* V1 두 클립(0~10, 10~19) + V2 레이어 하나 */
function build(over) {
  const p = S.createProject();
  p.clips.push(S.createClip({ id: 'c1', kind: 'video', mediaId: 'm1', name: 'a.mp4', sourceDuration: 20, start: 0, end: 10, speed: 1, volume: 1, fadeIn: 0, fadeOut: 0 }));
  p.clips.push(S.createClip({ id: 'c2', kind: 'video', mediaId: 'm2', name: 'b.mp4', sourceDuration: 20, start: 10, end: 19, speed: 1, volume: 1, fadeIn: 0, fadeOut: 0 }));
  S.syncTracks(p);
  const v2 = S.addTrack(p, 'video');
  const item = S.normalizeLayerItem(Object.assign({
    id: 'L1', kind: 'image', mediaId: 'mi', name: 'cover.png',
    tlStart: 0, start: 0, end: 19, x: 0.5, y: 0.5, scale: 1,
    width: 1080, height: 1920, trackId: v2.id,
  }, over || {}));
  v2.items.push(item);
  S.syncTracks(p);
  return { project: p, layer: item, track: v2 };
}

function makePlayer(project, sources) {
  const player = new SE.Player(() => project, (clip) => (clip ? sources[clip.id] || sources[clip.mediaId] || null : null), () => {});
  player.getPipSource = () => null;
  return player;
}

test('1) 대조군 — 덮지 않는 V2 면 경계 3초 전에 다음 V1 클립을 준비한다', () => {
  const { project } = build({ scale: 0.4 });       /* 작게 배치 — V1 을 덮지 않는다 */
  const v1 = makeElement('video');
  const v2 = makeElement('video');
  const img = makeImage();
  const player = makePlayer(project, { c1: v1, m1: v1, c2: v2, m2: v2, mi: img, L1: img });
  player.playing = true;
  player.t = 7.5;                                   /* 다음 클립까지 2.5초 */
  player.sync(false);
  const st = player.prerollState();
  assert.ok(st, '프리롤이 준비된다');
  assert.equal(st.clipId, 'c2', '다음 클립을 준비한다');
  assert.equal(player.audioState().occluded.v1, false, 'V1 은 덮이지 않았다');
  assert.equal(v1.paused, false, 'V1 은 재생 중');
});

test('2) V2 가 화면 전체를 덮으면 — V1 소리가 살아 있어도 프리롤을 중단한다 (v54)', () => {
  const { project } = build();                      /* 화면 전체를 덮는 불투명 레이어 */
  const v1 = makeElement('video');
  const v2 = makeElement('video');
  const img = makeImage();
  const player = makePlayer(project, { c1: v1, m1: v1, c2: v2, m2: v2, mi: img, L1: img });
  player.playing = true;
  player.t = 7.5;
  player.sync(false);

  const st = player.audioState();
  assert.equal(st.occluded.v1, true, 'V1 은 V2 에 덮였다');
  assert.equal(st.clips[0].want, true, 'V1 은 소리가 나야 한다 (의도)');
  assert.equal(v1.paused, false, 'V1 요소는 계속 재생해 소리를 낸다');
  assert.equal(player.prerollState(), null, '프리롤은 중단됐다 (세 번째 디코더를 돌리지 않는다)');
  assert.equal(player.prerollElements().size, 0, '프리롤 요소를 붙잡고 있지 않다');
  assert.equal(v2.paused, true, '다음 클립 요소는 재생하지 않는다');
  assert.ok(player.audioState().live <= 2, `동시에 붙잡은 요소는 V1·V2 뿐 (실제 ${player.audioState().live})`);
});

test('3) 덮임이 끝나면 프리롤이 다시 준비된다', () => {
  const { project, track } = build();
  const v1 = makeElement('video');
  const v2 = makeElement('video');
  const img = makeImage();
  const player = makePlayer(project, { c1: v1, m1: v1, c2: v2, m2: v2, mi: img, L1: img });
  player.playing = true;
  player.t = 7.5;
  player.sync(false);
  assert.equal(player.prerollState(), null, '덮인 동안은 준비하지 않는다');

  /* 레이어를 걷어내면 덮임이 끝난다 */
  track.items.length = 0;
  S.syncTracks(project);
  player.sync(false);
  const st = player.prerollState();
  assert.ok(st, '덮임이 끝나자 프리롤이 시작된다');
  assert.equal(st.clipId, 'c2');
});

test('4) 프리롤 중단은 재생 중인 V1 요소를 멈추지 않는다', () => {
  const { project } = build();
  const v1 = makeElement('video');
  const v2 = makeElement('video');
  const img = makeImage();
  const player = makePlayer(project, { c1: v1, m1: v1, c2: v2, m2: v2, mi: img, L1: img });
  player.playing = true;
  player.t = 7.5;
  player.sync(false);
  player.sync(false);
  player.sync(false);
  assert.equal(v1.paused, false, 'V1 은 계속 재생');
  assert.equal(v1.muted, false, 'V1 소리도 그대로');
  assert.equal(player.prerollState(), null);
  assert.equal(player.audioState().occluded.v1, true);
});
