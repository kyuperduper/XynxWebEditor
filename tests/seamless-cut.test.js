'use strict';

/* 연속 컷 경계 튐 제거 회귀 테스트 (v36) — 커팅·커팅 후 속도 조절에서 화면/소리 튐
   1) state.seamlessJoin · seamlessChains — 같은 원본·이어진 시점·전환 없음·일반 비디오인
      인접 클립만 하나의 연속 컷 체인이 된다 (image·freeze·reverse·다른 원본·시점 불연속·전환 제외)
   2) media.sourceFor(clip, prefix, slotId) — 체인에 속한 클립이 첫 클립의 슬롯(<video> 하나)을 공유한다
   3) player.sync — 연속 컷 경계를 넘을 때 <video> 를 갈아타지 않는다(pause·재-seek 없음, rate 만 전환)
   4) player.sync — 비연속 경계는 3초 전에 슬롯(<video>)을 준비하고 1.6초 전에 시작 시점으로 시크,
      0.18초 전부터 muted play() 로 데운다. 일괄 pause 루프가 그것을 멈추지 않는다.
   5) fadeFactor — 클립 시작/끝 10ms 마이크로 페이드, 연속 컷 체인 내부 경계에서는 감쇠 생략

   실행: node --test tests/seamless-cut.test.js
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web', 'js');

/* ---------------------------------------------------------------- 가짜 <video> */
class FakeVideo {
  constructor(label) {
    this.label = label || '';
    this.dataset = {};
    this.style = { cssText: '' };
    this._ct = 0;
    this.paused = true;
    this.duration = 10;
    this.readyState = 2;
    this.playbackRate = 1;
    this.volume = 1;
    this.muted = true;
    this.playsInline = false;
    this.preload = '';
    this.crossOrigin = '';
    this.src = '';
    this.calls = { play: 0, pause: 0, seeks: [] };
  }
  get currentTime() { return this._ct; }
  set currentTime(v) { this.calls.seeks.push(v); this._ct = v; }
  addEventListener() {}
  removeEventListener() {}
  remove() {}
  load() {}
  play() { this.calls.play += 1; this.paused = false; return Promise.resolve(); }
  pause() { this.calls.pause += 1; this.paused = true; }
  removeAttribute() {}
}

/* ---------------------------------------------------------------- 로더 */
function loadSandbox(files) {
  const videos = [];
  const fakeDoc = {
    body: { appendChild() {} },
    createElement(tag) {
      const el = new FakeVideo('created:' + tag);
      videos.push(el);
      return el;
    },
  };
  const sandbox = {
    window: {}, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, WeakMap,
    Boolean, parseFloat, parseInt, isFinite, Promise, Uint8ClampedArray,
    document: fakeDoc,
    navigator: { userAgent: 'node-test', language: 'ko' },
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    fetch: () => Promise.reject(new Error('no network')),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    setTimeout, clearTimeout,
    indexedDB: undefined,
    Image: function Image() { return { naturalWidth: 0, naturalHeight: 0 }; },
    FileReader: function FileReader() {},
  };
  sandbox.globalThis = sandbox;
  sandbox.window.window = sandbox.window;
  sandbox.window.console = console;
  sandbox.window.document = fakeDoc;
  sandbox.window.navigator = sandbox.navigator;
  sandbox.window.URL = sandbox.URL;
  sandbox.window.fetch = sandbox.fetch;
  sandbox.window.localStorage = sandbox.localStorage;
  sandbox.window.setTimeout = setTimeout;
  sandbox.window.clearTimeout = clearTimeout;
  sandbox.window.requestAnimationFrame = sandbox.requestAnimationFrame;
  sandbox.window.cancelAnimationFrame = sandbox.cancelAnimationFrame;
  if (files) {
    for (const file of files) {
      const code = fs.readFileSync(path.join(WEB, file), 'utf8');
      vm.runInNewContext(code, sandbox.window, { filename: file });
    }
  }
  return sandbox.window;
}

const WIN = loadSandbox(['state.js', 'media.js', 'player.js']);
const S = WIN.SE.state;
const SE = WIN.SE;

/* ---------------------------------------------------------------- 도우미 */
function projectWith(clips) {
  const p = S.createProject();
  for (const raw of clips) p.clips.push(S.normalizeClip(raw));
  return p;
}

/* 원본 m1 을 0~2, 2~5 로 커팅한 두 클립 (뒤 클립은 속도 2배) */
function cutProject(extra) {
  const a = Object.assign({ id: 'A1', kind: 'video', mediaId: 'm1', name: 'a', sourceDuration: 10, start: 0, end: 2, speed: 1 }, extra && extra.a);
  const b = Object.assign({ id: 'A2', kind: 'video', mediaId: 'm1', name: 'a', sourceDuration: 10, start: 2, end: 5, speed: 2 }, extra && extra.b);
  return projectWith([a, b]);
}

/* 라이브러리에 원본 m1 을 올린 것으로 꾸민다 (실제 <video> 는 FakeVideo) */
function installMedia(id, video) {
  SE.library.items.set(id, { id, kind: 'video', video, url: 'blob:' + id, surfaces: new Map() });
}

function makePlayer(project) {
  const getSource = (clip) => SE.media.sourceFor(clip, 'clip', S.seamlessHeadId(project, clip));
  return new SE.Player(() => project, getSource, () => {});
}

/* ---------------------------------------------------------------- 1) 체인 판정 */
test('1) seamlessJoin — 커팅으로 이어진 같은 원본 클립만 연속 컷 체인이다', () => {
  const [a, b] = cutProject().clips;
  assert.equal(S.seamlessJoin(a, b), true, '같은 원본·이어진 시점·전환 없음 → 이어진다');

  const img = S.normalizeClip({ kind: 'image', mediaId: 'm1', id: 'IMG', end: 3 });
  assert.equal(S.seamlessJoin(a, img), false, 'image 클립은 체인 밖');
  const frz = S.normalizeClip({ kind: 'freeze', mediaId: 'm1', id: 'FRZ' });
  assert.equal(S.seamlessJoin(a, frz), false, 'freeze 클립은 체인 밖');
  const rev = S.normalizeClip({ id: 'REV', kind: 'video', mediaId: 'm1', start: 2, end: 5, reverse: true });
  assert.equal(S.seamlessJoin(a, rev), false, '역재생 클립은 체인 밖');
  const other = S.normalizeClip({ id: 'B1', kind: 'video', mediaId: 'm2', start: 2, end: 5 });
  assert.equal(S.seamlessJoin(a, other), false, '다른 원본은 체인 밖');
  const gap = S.normalizeClip({ id: 'A2g', kind: 'video', mediaId: 'm1', start: 2.5, end: 5 });
  assert.equal(S.seamlessJoin(a, gap), false, '시점이 이어지지 않으면(0.5초 구멍) 체인 밖');
  const near = S.normalizeClip({ id: 'A2n', kind: 'video', mediaId: 'm1', start: 2.02, end: 5 });
  assert.equal(S.seamlessJoin(a, near), true, '0.03초 이내 오차는 이어진 것으로 본다');

  /* v62 — 커팅한 경계에 전환을 넣으면 같은 그림이 이어지므로 한 요소를 그대로 이어 쓴다
     (같은 원본·같은 구도·페이드 없음 → identityBoundary) */
  const pa = projectWith([{ id: 'T1', kind: 'video', mediaId: 'm1', start: 0, end: 2, transition: { type: 'fade', duration: 0.5 } },
    { id: 'T2', kind: 'video', mediaId: 'm1', start: 2, end: 5 }]);
  assert.equal(S.seamlessChains(pa).headOf.get('T2'), 'T1', '같은 그림이 이어지는 전환 경계는 한 슬롯을 이어 쓴다');
  /* 다른 원본으로 넘어가는 전환은 두 요소를 동시에 돌려야 한다 */
  const pb = projectWith([{ id: 'U1', kind: 'video', mediaId: 'm1', start: 0, end: 2, transition: { type: 'fade', duration: 0.5 } },
    { id: 'U2', kind: 'video', mediaId: 'm2', start: 0, end: 5 }]);
  assert.equal(S.seamlessChains(pb).headOf.get('U2'), 'U2', '다른 원본으로 넘어가는 전환 경계는 각자 슬롯을 쓴다');
  /* 같은 원본이라도 구도(색감·확대)가 다르면 섞어 넘겨야 한다 */
  const pc = projectWith([{ id: 'V1', kind: 'video', mediaId: 'm1', start: 0, end: 2, transition: { type: 'dissolve', duration: 0.4 },
    filter: { preset: 'none', brightness: 0, contrast: 1, saturation: 1 } },
  { id: 'V2', kind: 'video', mediaId: 'm1', start: 2, end: 5,
    filter: { preset: 'mono', brightness: 0, contrast: 1, saturation: 0 } }]);
  assert.equal(S.seamlessChains(pc).headOf.get('V2'), 'V2', '구도가 다른 전환은 두 요소로 섞는다');
});

test('1) seamlessChains — 커팅 3조각은 첫 조각의 체인 하나로 묶인다', () => {
  const p = projectWith([
    { id: 'C1', kind: 'video', mediaId: 'm1', start: 0, end: 2 },
    { id: 'C2', kind: 'video', mediaId: 'm1', start: 2, end: 3.5, speed: 0.5 },
    { id: 'C3', kind: 'video', mediaId: 'm1', start: 3.5, end: 6, speed: 3 },
  ]);
  const info = S.seamlessChains(p);
  assert.equal(info.headOf.get('C1'), 'C1');
  assert.equal(info.headOf.get('C2'), 'C1');
  assert.equal(info.headOf.get('C3'), 'C1');
  assert.equal(info.chains.length, 1);
  assert.equal(info.chains[0].ids.join('>'), 'C1>C2>C3');
  assert.equal(S.seamlessHeadId(p, p.clips[2]), 'C1', '마지막 조각도 첫 조각의 <video> 를 쓴다');
});

test('1) seamlessChains — 다른 원본이 끼면 체인이 끊긴다', () => {
  const p = projectWith([
    { id: 'D1', kind: 'video', mediaId: 'm1', start: 0, end: 2 },
    { id: 'D2', kind: 'video', mediaId: 'm2', start: 2, end: 4 },
    { id: 'D3', kind: 'video', mediaId: 'm2', start: 4, end: 6 },
  ]);
  const info = S.seamlessChains(p);
  assert.equal(info.headOf.get('D2'), 'D2');
  assert.equal(info.headOf.get('D3'), 'D2');
  assert.equal(info.chains.length, 2);
  /* V2 레이어처럼 project.clips 밖의 항목은 자기 슬롯을 유지한다 */
  const layer = S.normalizeClip({ id: 'L1', kind: 'video', mediaId: 'm1', start: 0, end: 2 });
  assert.equal(S.seamlessHeadId(p, layer), 'L1');
});

/* ---------------------------------------------------------------- 2) 슬롯 공유 */
test('2) sourceFor — 체인 클립은 첫 클립의 <video> 하나를 공유한다', () => {
  const p = cutProject();
  const main = new FakeVideo('m1');
  installMedia('m1', main);
  const [a, b] = p.clips;
  const elA = SE.media.sourceFor(a, 'clip', S.seamlessHeadId(p, a));
  const elB = SE.media.sourceFor(b, 'clip', S.seamlessHeadId(p, b));
  assert.ok(elA && elB, '요소를 만든다');
  assert.equal(elA, elB, '커팅으로 이어진 두 클립은 같은 <video>');
  assert.equal(elB.dataset.xynxSlot, 'clip:A1', '슬롯 이름도 첫 클립 것');

  /* 시점이 떨어진 같은 원본(비연속)은 종전처럼 독립 슬롯 — V1/V2 동시 재생이 겹치지 않는다 */
  const q = projectWith([
    { id: 'E1', kind: 'video', mediaId: 'm1', start: 0, end: 2 },
    { id: 'E2', kind: 'video', mediaId: 'm1', start: 5, end: 7 },
  ]);
  const el1 = SE.media.sourceFor(q.clips[0], 'clip', S.seamlessHeadId(q, q.clips[0]));
  const el2 = SE.media.sourceFor(q.clips[1], 'clip', S.seamlessHeadId(q, q.clips[1]));
  assert.notEqual(el1, el2, '비연속 경계는 각자 <video>');
});

/* ---------------------------------------------------------------- 3) 경계 통과 */
test('3) 연속 컷 경계 — <video> 를 갈아타지 않고 playbackRate 만 바뀐다', () => {
  const p = cutProject();
  installMedia('m1', new FakeVideo('m1'));
  const player = makePlayer(p);
  /* 앞 클립을 절반쯤 재생한 상태 */
  player.t = 1.5;
  player.sync(false);
  const el = SE.media.sourceFor(p.clips[0], 'clip', S.seamlessHeadId(p, p.clips[0]));
  assert.equal(el.playbackRate, 1, '앞 클립은 1배속');
  el.calls.pause = 0;
  el.calls.seeks.length = 0;

  /* 경계 직전 — 실제 재생처럼 요소가 2.0초(원본 시점)까지 와 있는 상태 */
  el._ct = 2.0;
  el.paused = false;
  player.playing = true;
  el.calls.pause = 0;
  el.calls.seeks.length = 0;

  /* 경계 통과 — 뒤 클립(2배속) 구간 */
  player.t = 2.01;
  const map = player.sync(false);
  assert.equal(map.clip.id, 'A2');
  assert.equal(el.paused, false, '같은 요소가 그대로 이어서 재생된다 (pause 없음)');
  assert.equal(el.calls.pause, 0, '경계에서 요소를 멈추지 않는다');
  assert.equal(el.playbackRate, 2, '뒤 클립 속도로만 바뀐다');
  assert.equal(el.muted, false, '소리도 끊기지 않는다');
  assert.ok(Math.abs(map.srcTime - 2.02) < 0.001, '원본 시점은 끊김 없이 이어진다: ' + map.srcTime);
  assert.ok(Math.abs(el.currentTime - 2.0) < 0.03, '같은 요소가 그 자리에서 이어 재생된다(재-seek 없음): ' + el.currentTime);
  assert.deepEqual(el.calls.seeks, [], '경계에서 재-seek 하지 않는다 (화면 튐 없음)');
});

test('3) 실제 재생 루프 시뮬레이션 — 커팅 경계를 지나도 pause·seek 없이 이어진다', () => {
  const p = projectWith([
    { id: 'R1', kind: 'video', mediaId: 'm1', start: 0, end: 2, speed: 1 },
    { id: 'R2', kind: 'video', mediaId: 'm1', start: 2, end: 5, speed: 1.5 },
  ]);
  installMedia('m1', new FakeVideo('m1'));
  const player = makePlayer(p);
  const video = SE.media.sourceFor(p.clips[0], 'clip', S.seamlessHeadId(p, p.clips[0]));
  assert.equal(video, SE.media.sourceFor(p.clips[1], 'clip', S.seamlessHeadId(p, p.clips[1])),
    '두 클립이 같은 <video> 를 쓴다');
  player.playing = true;
  /* 1.9초에서 시작해 경계(2.0)를 지나 2.4초까지 60fps 로 돌린다 */
  player.t = 1.9;
  player.sync(false);
  video.calls.pause = 0;
  video.calls.seeks.length = 0;
  const dt = 1 / 60;
  let worst = 0;
  for (let i = 0; i < 30; i++) {
    player.t += dt;
    const map = player.sync(false);
    /* 실제 <video> 처럼 재생 중이면 playbackRate 만큼 스스로 나아간다 */
    if (!video.paused) video._ct += dt * video.playbackRate;
    worst = Math.max(worst, Math.abs(video.currentTime - map.srcTime));
  }
  assert.equal(video.calls.pause, 0, '경계에서 요소를 멈추지 않는다');
  assert.equal(video.calls.seeks.length, 0, '경계에서 재-seek 하지 않는다');
  assert.ok(worst < 0.06, '원본 시점과의 차이가 한 프레임 이내: ' + worst.toFixed(3));
  assert.equal(video.playbackRate, 1.5, '뒤 클립 속도로 이어 재생');
});

/* ---------------------------------------------------------------- 4) 프리롤 */
test('4) 비연속 경계 — 3초 전 슬롯 준비·1.6초 전 시크·0.18초 전 워밍, 일괄 pause 가 멈추지 않는다', () => {
  const p = projectWith([
    { id: 'P1', kind: 'video', mediaId: 'm1', start: 0, end: 2, speed: 1 },
    { id: 'P2', kind: 'video', mediaId: 'm1', start: 5, end: 7, speed: 0.5 },
  ]);
  installMedia('m1', new FakeVideo('m1'));
  const player = makePlayer(p);
  const next = SE.media.sourceFor(p.clips[1], 'clip', S.seamlessHeadId(p, p.clips[1]));
  assert.notEqual(next, SE.media.sourceFor(p.clips[0], 'clip', S.seamlessHeadId(p, p.clips[0])));

  /* 아직 1.6초 넘게 남았을 때는 시크하지 않는다 (슬롯만 만들어 메타데이터를 받는 단계) */
  player.t = 0.2;
  player.sync(false);
  assert.equal(next.calls.seeks.length, 0, '프리롤 시크 전에는 건드리지 않는다');
  assert.equal(next.calls.play, 0, '시크 전에는 재생하지 않는다');
  assert.equal(next.muted, true, '경계 전에는 소리를 내지 않는다');

  /* 남은 0.5초 — 시작 시점·속도를 미리 맞춘다 */
  player.t = 1.5;
  player.sync(false);
  assert.equal(next.playbackRate, 0.5, '다음 클립 속도로 미리 맞춘다');
  assert.ok(next.calls.seeks.length >= 1 && Math.abs(next.calls.seeks[next.calls.seeks.length - 1] - 5) < 0.001,
    '시작 원본 시각(5초)으로 미리 seek: ' + JSON.stringify(next.calls.seeks));
  assert.equal(next.paused, true, '일시정지·스크러빙 중에는 play() 하지 않는다');
  assert.equal(next.calls.play, 0);

  /* 남은 0.05초 — 디코딩·오디오 스타트를 muted 로 데운다 */
  player.playing = true;
  player.t = 1.95;
  player.sync(false);
  const warmSeek = next.calls.seeks[next.calls.seeks.length - 1];
  assert.ok(Math.abs(next.currentTime - (5 - 0.5 * 0.05)) <= 0.03,
    '경계 도달 순간 시작 시점에 닿도록 그만큼 앞에서 굴린다: ' + next.currentTime + ' (마지막 seek ' + warmSeek + ')');
  assert.ok(next.calls.seeks.length <= 2, '프리롤 seek 은 한 번만 (오차가 작으면 다시 시크하지 않는다)');
  assert.equal(next.calls.play, 1, '경계 직전 워밍업 play()');
  assert.equal(next.paused, false);
  assert.equal(next.muted, true, '워밍업 중에는 소리를 내지 않는다');
  assert.equal(next.volume, 0, '워밍업 중에는 소리를 내지 않는다');

  /* 워밍업 중 같은 프레임이 반복되어도 다시 seek·play 하지 않는다 */
  player.sync(false);
  assert.ok(next.calls.seeks.length <= 2, '같은 프레임이 반복되어도 더 시크하지 않는다');
  assert.equal(next.calls.play, 1);

  /* 워밍업 도중 재생을 멈추면 붙잡아 둔다 (소리 없이 계속 디코딩하지 않게) */
  player.playing = false;
  player.t = 1.97;
  player.sync(true);
  assert.equal(next.paused, true, '일시정지하면 프리롤 요소도 멈춘다');

  /* 경계를 넘으면 실제 소리가 켜진다 */
  player.playing = true;
  player.t = 2.2;
  player.sync(false);
  assert.equal(next.muted, false, '경계 뒤에는 소리가 켜진다');
  assert.ok(Math.abs(next.currentTime - 5.1) < 0.2, '이어진 시점에서 재생: ' + next.currentTime);
});

test('4) 전환이 걸린 경계 — 두 요소를 동시에 돌리므로 프리롤하지 않는다', () => {
  const p = projectWith([
    { id: 'X1', kind: 'video', mediaId: 'm1', start: 0, end: 2, transition: { type: 'fade', duration: 0.5 } },
    { id: 'X2', kind: 'video', mediaId: 'm2', start: 0, end: 3 },
  ]);
  installMedia('m1', new FakeVideo('m1'));
  installMedia('m2', new FakeVideo('m2'));
  const player = makePlayer(p);
  const next = SE.media.sourceFor(p.clips[1], 'clip', S.seamlessHeadId(p, p.clips[1]));
  player.t = 1.85;                       /* 전환 구간(1.5~2.0) */
  const map = player.sync(false);
  assert.ok(map.transition && map.transition.type === 'fade');
  assert.equal(next.muted, false, '전환 중에는 크로스페이드 볼륨을 쓴다');
  assert.ok(Math.abs(next.currentTime - (0 + map.transition.nextLocal)) < 0.25);
});

test('3) 체인 뒤에 전환이 붙어도 — 체인 요소와 다음 클립 요소가 따로 산다', () => {
  const p = projectWith([
    { id: 'K1', kind: 'video', mediaId: 'm1', start: 0, end: 2 },
    { id: 'K2', kind: 'video', mediaId: 'm1', start: 2, end: 5, transition: { type: 'fade', duration: 0.4 } },
    { id: 'K3', kind: 'video', mediaId: 'm2', start: 0, end: 3 },
  ]);
  installMedia('m1', new FakeVideo('m1'));
  installMedia('m2', new FakeVideo('m2'));
  const player = makePlayer(p);
  const elK1 = SE.media.sourceFor(p.clips[0], 'clip', S.seamlessHeadId(p, p.clips[0]));
  const elK2 = SE.media.sourceFor(p.clips[1], 'clip', S.seamlessHeadId(p, p.clips[1]));
  const elK3 = SE.media.sourceFor(p.clips[2], 'clip', S.seamlessHeadId(p, p.clips[2]));
  assert.equal(elK1, elK2, '커팅된 앞뒤는 같은 <video>');
  assert.notEqual(elK2, elK3, '전환 상대는 자기 <video>');

  player.playing = true;
  player.t = 5.0;                       /* v62 — 경계(5.0초) 정각 = 페이드 50% */
  const map = player.sync(false);
  assert.ok(map.transition && map.transition.type === 'fade');
  assert.equal(map.transition.fromClip.id, 'K2', '나가는 쪽');
  assert.equal(map.transition.toClip.id, 'K3', '들어오는 쪽');
  assert.ok(Math.abs(map.transition.progress - 0.5) < 1e-6, '경계 정각은 50%: ' + map.transition.progress);
  assert.equal(elK2.paused, false, '체인 요소는 계속 재생');
  assert.equal(elK3.paused, false, '들어오는 클립도 재생');
  assert.ok(elK2.volume > 0.2 && elK2.volume < 0.8, '크로스페이드 중간 볼륨: ' + elK2.volume);
  assert.ok(elK3.volume > 0.2 && elK3.volume < 0.8, '크로스페이드 중간 볼륨: ' + elK3.volume);
});

/* ---------------------------------------------------------------- 5) 마이크로 페이드 */
test('5) fadeFactor — 시작·끝 10ms 마이크로 페이드, 연속 컷 내부 경계는 감쇠 없음', () => {
  const p = cutProject();
  const [a, b] = p.clips;
  S.seamlessInfo(p);                       /* 체인 판단 갱신 */

  assert.ok(Math.abs(SE.playerFade(a, 0.005) - 0.5) < 1e-9, '시작 5ms → 0.5');
  assert.ok(Math.abs(SE.playerFade(a, 0.0025) - 0.25) < 1e-9, '시작 2.5ms → 0.25');
  assert.equal(SE.playerFade(a, 0.5), 1, '가운데는 그대로');
  assert.equal(SE.playerFade(a, 1.995), 1, '연속 컷 뒤로 이어지는 끝 경계는 감쇠 생략');
  assert.equal(SE.playerFade(b, 0.004), 1, '연속 컷 앞에서 이어진 시작 경계는 감쇠 생략');
  assert.ok(Math.abs(SE.playerFade(b, S.clipDuration(b) - 0.005) - 0.5) < 1e-9,
    '체인 마지막 클립의 끝은 10ms 페이드');

  /* 앞뒤가 이어지지 않는 클립은 양 끝 모두 10ms 페이드 (틱/팝 방지) */
  const solo = S.normalizeClip({ id: 'S1', kind: 'video', mediaId: 'm9', start: 0, end: 2 });
  S.seamlessInfo(projectWith([solo]));
  assert.ok(Math.abs(SE.playerFade(solo, 0.005) - 0.5) < 1e-9);
  assert.ok(Math.abs(SE.playerFade(solo, 1.995) - 0.5) < 1e-9);

  /* 사용자가 건 페이드 인/아웃 은 종전처럼 그대로 (마이크로 페이드보다 길다) */
  const faded = S.normalizeClip({ id: 'F1', kind: 'video', mediaId: 'm9', start: 0, end: 4, fadeIn: 1, fadeOut: 1 });
  S.seamlessInfo(projectWith([faded]));
  assert.ok(Math.abs(SE.playerFade(faded, 0.5) - 0.5) < 1e-9, '페이드 인 1초의 절반 → 0.5');
  assert.ok(Math.abs(SE.playerFade(faded, 3.5) - 0.5) < 1e-9, '페이드 아웃 1초의 절반 → 0.5');
});

test('5) 연속 컷 경계에서 소리 게인이 0으로 꺾이지 않는다', () => {
  const p = cutProject();
  installMedia('m1', new FakeVideo('m1'));
  const player = makePlayer(p);
  const [a] = p.clips;
  const durA = S.clipDuration(a);
  const gA = player.gains({ clip: a, local: durA - 0.002 });
  assert.ok(gA.get('A1') > 0.7, '체인 끝 경계에서 게인이 살아 있다: ' + gA.get('A1'));
  const gB = player.gains({ clip: p.clips[1], local: 0.002 });
  assert.ok(gB.get('A2') > 0.7, '체인 시작 경계에서 게인이 살아 있다: ' + gB.get('A2'));
});
