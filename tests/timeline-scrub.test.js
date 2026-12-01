'use strict';

/* 타임라인 스크럽 감각 회귀 테스트 (v16) — 아이폰 실기 피드백 "드래그는 되는데 느낌이 이상하다"
   ·
   1) 스크럽(_scrub = true) 중 두 번째 손가락이 잡혀도 줌 배율·scrollLeft 가 변하지 않는다
      (핀치 줌 setZoom 이 스크럽 도중 발동하면 눈금자 간격·플레이헤드가 같이 튄다)
   2) 눈금자·플레이헤드 손가락 드래그는 플레이헤드 DOM 을 즉시 1:1 로 움직이고,
      무거운 seek() 는 requestAnimationFrame 으로 프레임당 1회만 호출된다 (iOS 버벅임 제거)
   3) 손가락 드래그 중에는 snapTime 자석에 끌리지 않고(연속 시간), 손을 뗄 때 아주 가까운(≤5px)
      경계에만 얇게 붙는다 — 마우스 드래그는 종전처럼 이동 중에도 스냅
   4) 스크럽 중 두 번째 손가락은 스크럽을 새로 시작하지 못하고, pointerup 뒤에는 상태가 풀린다

   실행: node --test tests/timeline-scrub.test.js
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

/* ---------------------------------------------------------------- 가짜 DOM */
class FakeEl {
  constructor(id, cls) {
    this.id = id || '';
    this.className = cls || '';
    this._sel = this.className ? '.' + this.className.split(' ')[0] : '#' + this.id;
    this.style = { setProperty() {}, removeProperty() {} };
    this.handlers = Object.create(null);
    this.dataset = {};
    this.hidden = false;
    this.title = '';
    this.attrs = {};
    this.innerHTML = '';
    this.scrollLeft = 0;
    this.clientWidth = 320;
    this.scrollWidth = 1000;
    this.value = '1';
    this.captured = [];
    this.classList = {
      _set: new Set((this.className || '').split(' ').filter(Boolean)),
      add: (c) => this.classList._set.add(c),
      remove: (c) => this.classList._set.delete(c),
      contains: (c) => this.classList._set.has(c),
      toggle: (c, on) => {
        const want = on === undefined ? !this.classList._set.has(c) : !!on;
        if (want) this.classList._set.add(c); else this.classList._set.delete(c);
        return want;
      },
    };
  }
  addEventListener(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); }
  removeEventListener(type, fn) {
    const list = this.handlers[type] || [];
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  dispatch(type, ev) {
    const e = Object.assign({
      type, target: this, currentTarget: this, clientX: 0, clientY: 0,
      pointerId: 1, pointerType: 'touch', preventDefault() {}, stopPropagation() {},
    }, ev || {});
    (this.handlers[type] || []).slice().forEach(fn => fn(e));
    return e;
  }
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return this.attrs[k]; }
  removeAttribute(k) { delete this.attrs[k]; }
  setPointerCapture(id) { this.captured.push(id); }
  releasePointerCapture() {}
  getBoundingClientRect() { return { left: 0, top: 0, right: 800, bottom: 100, width: 800, height: 100 }; }
  closest(sel) {
    if (!sel) return null;
    return String(sel).split(',').map(s => s.trim()).some(s => s === this._sel) ? this : null;
  }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  getContext() {
    return {
      setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {},
      fillRect() {}, fillStyle: '', strokeStyle: '',
    };
  }
}

const IDS = ['tlScroll', 'tlContent', 'tlRuler', 'trackHeads', 'tlLanes', 'playhead',
  'snapLine', 'razorLine', 'tlZoom', 'btnSnap', 'btnToolSelect', 'btnToolRazor', 'btnZoomFit'];
const CLASSES = { tlContent: 'tl-content', tlRuler: 'tl-ruler', playhead: 'tl-playhead' };

function makeDom() {
  const els = {};
  for (const id of IDS) els[id] = new FakeEl(id, CLASSES[id] || '');
  const doc = new FakeEl('', 'document');
  doc._el = els;
  doc.getElementById = (id) => els[id] || null;
  doc.querySelector = () => null;
  doc.querySelectorAll = () => [];
  doc.createElement = () => new FakeEl('', '');
  doc.documentElement = new FakeEl('', 'html');
  doc.body = new FakeEl('', 'body');
  return { doc, els };
}

/* ---------------------------------------------------------------- 로더 */
function loadTimeline(opts) {
  const { doc, els } = makeDom();
  const rafs = new Map();
  let rafSeq = 0;
  const seekCalls = [];
  const zooms = [];

  const sandbox = {
    console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean, Error,
    parseFloat, parseInt, isFinite,
    document: doc,
    requestAnimationFrame: (cb) => { const id = ++rafSeq; rafs.set(id, cb); return id; },
    cancelAnimationFrame: (id) => rafs.delete(id),
  };
  sandbox.window = sandbox;
  sandbox.matchMedia = () => ({
    matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  });
  sandbox.addEventListener = (type, fn) => doc.addEventListener(type, fn);
  sandbox.devicePixelRatio = 2;

  const load = (file) => {
    const code = fs.readFileSync(path.join(__dirname, '..', 'web', 'js', file), 'utf8');
    vm.runInNewContext(code, sandbox, { filename: file });
  };
  load('state.js');
  load('timeline.js');
  const SE = sandbox.SE;

  const project = opts.project;
  const baseOpts = Object.assign({
    getProject: () => project,
    getSelection: () => ({ kind: null, id: null }),
    select() {},
    getTime: () => 0,
    isPlaying: () => false,
    seek: (t) => { seekCalls.push(t); },
    toast() {},
    commit() {},
    touch() {},
    openTransition() {}, openClip() {}, openSub() {}, openAudio() {}, openPip() {}, openSfx() {},
    splitAtTime() {}, splitItemAtTime() {}, toggleTrack() {}, addTrack() {}, removeTrack() {},
    moveItemToTrack() {}, addTrackMedia() {}, addTrackAudio() {},
  }, opts.opts || {});

  const tl = new SE.TimelineView(baseOpts);
  /* render·updatePlayhead 는 이 테스트의 관심 밖 — 스텁으로 분리한다 */
  let renders = 0;
  tl.render = () => { renders++; };
  tl.updatePlayhead = () => {};
  const origSetZoom = tl.setZoom.bind(tl);
  tl.setZoom = (z, r, a) => { zooms.push(z); return origSetZoom(z, r, a); };

  const pump = () => {
    const cbs = [...rafs.values()];
    rafs.clear();
    cbs.forEach(cb => cb());
  };
  return { tl, els, doc, seekCalls, zooms, pump, sandbox, renders: () => renders, SE, project };
}

function clipProject() {
  /* 총 길이 10초 · 클립 경계 1.0s 가 자석 스냅 지점이 된다 (pps 60 → 1초 = 60px) */
  return {
    app: 'shorts-editor', version: 3, aspect: '9:16',
    clips: [
      { id: 'c0', kind: 'video', mediaId: '', name: 'a.mp4', start: 0, end: 1, speed: 1 },
      { id: 'c1', kind: 'video', mediaId: '', name: 'b.mp4', start: 0, end: 9, speed: 1 },
    ],
    subtitles: [], pips: [], sfx: [], tracks: [],
    bgm: { mediaId: '', name: '', duration: 0, trackStart: 0, trimStart: 0, trimEnd: 0 },
  };
}

/* 눈금자 위를 손가락으로 누르는 pointerdown 이벤트 */
function rulerDown(h, x, pointerId, pointerType) {
  return h.els.tlContent.dispatch('pointerdown', {
    target: h.els.tlRuler, currentTarget: h.els.tlContent,
    clientX: x, clientY: 20, pointerId: pointerId || 1,
    pointerType: pointerType || 'touch',
  });
}

/* 문서 레벨 pointermove / pointerup (스크럽 리스너가 여기에 붙는다) */
function docMove(h, x, pointerId) {
  return h.doc.dispatch('pointermove', { clientX: x, clientY: 20, pointerId: pointerId || 1 });
}
function docUp(h, x, pointerId) {
  return h.doc.dispatch('pointerup', { clientX: x, clientY: 20, pointerId: pointerId || 1 });
}

const headPx = (h) => parseFloat(h.els.playhead.style.left || '0');

/* ================================================================ 테스트 */
test('스크럽 중 두 번째 손가락이 잡혀도 줌·스크롤이 변하지 않는다', () => {
  const h = loadTimeline({ project: clipProject() });
  const tl = h.tl;

  /* 손가락 스침으로 남아 있던 이전 포인터(정리되지 않은 상태)를 흉내낸다 */
  tl._pointers.set(99, { x: 10, y: 10 });

  rulerDown(h, 60, 1, 'touch');
  assert.equal(tl._scrub, true);
  assert.equal(tl._pointers.size, 0, '스크럽 시작 시 포인터 추적을 비운다');
  assert.equal(tl._pinch, null);

  /* 두 번째 손가락이 내려와 두 손가락 거리가 크게 벌어진다 (핀치 제스처) */
  h.els.tlScroll.dispatch('pointerdown', { clientX: 60, clientY: 20, pointerId: 1 });
  h.els.tlScroll.dispatch('pointerdown', { clientX: 300, clientY: 20, pointerId: 2 });
  for (let i = 1; i <= 6; i++) {
    h.els.tlScroll.dispatch('pointermove', { clientX: 60 - i * 10, clientY: 20, pointerId: 1 });
    h.els.tlScroll.dispatch('pointermove', { clientX: 300 + i * 20, clientY: 20, pointerId: 2 });
  }
  assert.equal(tl.zoom, 1, '스크럽 중 줌 배율이 변하지 않는다');
  assert.equal(h.els.tlScroll.scrollLeft, 0, 'scrollLeft 가 튀지 않는다');
  assert.equal(tl._pinch, null, '스크럽 중에는 핀치 상태가 만들어지지 않는다');
  assert.equal(tl._pointers.size, 0, '스크럽 중 두 번째 손가락은 추적되지 않는다');
  assert.equal(h.renders(), 0, '스크럽 중 setZoom→render 가 발동하지 않는다');

  /* 두 번째 손가락이 눌러도 스크럽이 새로 시작되지 않는다 (재시작 금지) */
  const before = h.seekCalls.length;
  h.els.tlContent.dispatch('pointerdown', {
    target: h.els.tlRuler, currentTarget: h.els.tlContent,
    clientX: 400, clientY: 20, pointerId: 2, pointerType: 'touch',
  });
  assert.equal(h.seekCalls.length, before, '두 번째 손가락이 스크럽을 새로 시작하지 않는다');
  assert.equal(headPx(h), 60, '플레이헤드는 첫 손가락 위치를 유지한다');

  docUp(h, 60, 1);
  assert.equal(tl._scrub, false, 'pointerup 뒤 스크럽 상태가 풀린다');
});

test('스크럽이 아닐 때 두 손가락 핀치 줌은 그대로 동작한다', () => {
  const h = loadTimeline({ project: clipProject() });
  h.els.tlScroll.dispatch('pointerdown', { clientX: 100, clientY: 20, pointerId: 11 });
  h.els.tlScroll.dispatch('pointerdown', { clientX: 200, clientY: 20, pointerId: 12 });
  h.els.tlScroll.dispatch('pointermove', { clientX: 40, clientY: 20, pointerId: 11 });
  h.els.tlScroll.dispatch('pointermove', { clientX: 260, clientY: 20, pointerId: 12 });
  assert.ok(h.tl.zoom > 1.5, '두 손가락을 벌리면 줌이 커진다: ' + h.tl.zoom);
  assert.ok(h.zooms.length > 0, 'setZoom 이 호출된다');
});

test('플레이헤드는 즉시 손가락을 따라오고 seek 은 프레임당 1회만 호출된다', () => {
  const h = loadTimeline({ project: clipProject() });
  const tl = h.tl;
  tl.snap = false;                       /* rAF·1:1 만 따로 확인 */

  rulerDown(h, 60, 1, 'touch');          /* t = 1.0s (pps 60) */
  h.pump();
  assert.equal(h.seekCalls.length, 1);
  assert.equal(headPx(h), 60);

  /* 한 프레임 안에 몰린 5번의 이동 — 화면은 1:1, seek 은 아직 1회 */
  for (const x of [66, 72, 78, 84, 90]) docMove(h, x, 1);
  assert.equal(headPx(h), 90, '플레이헤드 DOM 은 마지막 손가락 x 에 즉시 맞춰진다');
  assert.equal(h.seekCalls.length, 1, '프레임이 지나기 전에는 seek 이 더 늘지 않는다');

  h.pump();
  assert.equal(h.seekCalls.length, 2, '프레임당 seek 은 1회');
  assert.equal(h.seekCalls.at(-1), 90 / 60, '그 프레임의 마지막 손가락 위치로 탐색한다');

  docUp(h, 90, 1);
  assert.equal(h.seekCalls.length, 3, '손을 떼면 마지막 위치를 1회 확정한다');
  assert.equal(h.seekCalls.at(-1), 90 / 60);
  assert.equal(tl._scrub, false);
});

test('손가락 드래그는 자석에 끌리지 않고, 뗄 때 아주 가까운 경계에만 붙는다', () => {
  const h = loadTimeline({ project: clipProject() });   /* 클립 경계 1.0s = 스냅 지점 */
  const tl = h.tl;
  assert.equal(tl.snap, true);

  /* 1) 경계 1.2px 옆 (t=1.02) — 드래그 중에는 연속 시간 그대로 */
  rulerDown(h, 30, 1, 'touch');          /* 0.5s */
  h.pump();
  docMove(h, 61.2, 1);                   /* 1.02s — 자석 임계(9px) 안이지만 끌리지 않는다 */
  assert.equal(headPx(h), 61.2, '드래그 중 플레이헤드는 손가락에 1:1 (스냅 없음)');
  h.pump();
  assert.equal(h.seekCalls.at(-1), 1.02, '드래그 중 탐색 시간도 연속값');
  docUp(h, 61.2, 1);
  assert.equal(h.seekCalls.at(-1), 1.0, '손을 뗄 때 1.2px 거리면 얇게 스냅');

  /* 2) 경계에서 7.2px (자석 임계 안, 얇은 스냅 5px 밖) — 뗄 때도 붙지 않는다 */
  const h2 = loadTimeline({ project: clipProject() });
  rulerDown(h2, 30, 1, 'touch');
  h2.pump();
  docMove(h2, 67.2, 1);                  /* 1.12s */
  h2.pump();
  docUp(h2, 67.2, 1);
  assert.equal(h2.seekCalls.at(-1), 1.12, '5px 넘게 떨어져 있으면 손을 떼도 스냅하지 않는다');

  /* 3) 마우스는 종전처럼 이동 중에도 스냅한다 (데스크톱 회귀 방지) */
  const h3 = loadTimeline({ project: clipProject() });
  rulerDown(h3, 30, 7, 'mouse');
  h3.pump();
  docMove(h3, 67.2, 7);
  h3.pump();
  assert.equal(h3.seekCalls.at(-1), 1.0, '마우스 드래그는 이동 중 스냅 유지');
});

test('포인터 캡처를 걸어 눈금자를 벗어난 손가락도 놓치지 않고, 실패해도 동작한다', () => {
  const h = loadTimeline({ project: clipProject() });
  rulerDown(h, 60, 5, 'touch');
  assert.deepEqual(h.els.tlContent.captured, [5], 'content 에 setPointerCapture(pointerId)');

  /* 캡처 API 가 없거나 던지는 구형 환경에서도 스크럽은 계속된다 */
  const h2 = loadTimeline({ project: clipProject() });
  h2.els.tlContent.setPointerCapture = () => { throw new Error('not supported'); };
  assert.doesNotThrow(() => rulerDown(h2, 60, 6, 'touch'));
  assert.equal(h2.tl._scrub, true);
  docMove(h2, 120, 6);
  assert.equal(headPx(h2), 120);
  docUp(h2, 120, 6);
  assert.equal(h2.tl._scrub, false);
});

test('스크럽 도중 다른 손가락의 이동은 무시하고 첫 손가락만 따른다', () => {
  const h = loadTimeline({ project: clipProject() });
  h.tl.snap = false;
  rulerDown(h, 60, 1, 'touch');
  h.pump();
  docMove(h, 90, 1);
  docMove(h, 400, 2);              /* 핀치한 두 번째 손가락 이동 */
  assert.equal(headPx(h), 90, '두 번째 손가락 이동이 플레이헤드를 끌고 가지 않는다');
  h.pump();
  assert.equal(h.seekCalls.at(-1), 1.5);
});

test('빈 레인을 잠시 눌렀을 때는 두 손가락 핀치 줌이 그대로 되고, 톡 스크럽은 취소된다', () => {  const h = loadTimeline({ project: clipProject() });
  const lane = new FakeEl('', 'tl-lane');
  h.els.tlContent.dispatch('pointerdown', {
    target: lane, currentTarget: h.els.tlContent, clientX: 120, clientY: 60,
    pointerId: 21, pointerType: 'touch',
  });
  assert.equal(h.tl._scrub, true, '빈 레인 누름은 톡 스크럽 대기 상태');
  assert.equal(h.tl._scrubDrag, false, '플레이헤드 드래그는 아니다 → 핀치 허용');

  /* 두 손가락을 벌리면 핀치 줌이 동작하고 대기 중이던 톡은 취소된다 */
  h.els.tlScroll.dispatch('pointerdown', { clientX: 120, clientY: 60, pointerId: 21 });
  h.els.tlScroll.dispatch('pointerdown', { clientX: 220, clientY: 60, pointerId: 22 });
  h.els.tlScroll.dispatch('pointermove', { clientX: 60, clientY: 60, pointerId: 21 });
  h.els.tlScroll.dispatch('pointermove', { clientX: 280, clientY: 60, pointerId: 22 });
  assert.ok(h.tl.zoom > 1.5, '핀치 줌이 동작한다: ' + h.tl.zoom);
  assert.equal(h.tl._scrub, false, '핀치가 시작되면 대기 중이던 톡 스크럽은 취소');

  /* 손을 떼도 취소된 톡이 재생 위치를 바꾸지 않는다 */
  const before = h.seekCalls.length;
  docUp(h, 120, 21);
  assert.equal(h.seekCalls.length, before, '취소된 톡은 seek 하지 않는다');
});

test('pointerup 을 놓친 채 블러되면 스크럽 상태가 굳지 않는다', () => {
  const h = loadTimeline({ project: clipProject() });
  rulerDown(h, 60, 1, 'touch');
  h.pump();
  assert.equal(h.tl._scrub, true);
  h.doc.dispatch('blur', {});
  assert.equal(h.tl._scrub, false, '블러되면 스크럽 상태를 푼다');
  assert.equal(h.tl._scrubDrag, false);
  assert.equal(h.tl._scrubReset, null);

  /* 다시 스크럽할 수 있다 */
  const n = h.seekCalls.length;
  rulerDown(h, 120, 2, 'touch');
  h.pump();
  assert.equal(h.tl._scrub, true);
  assert.ok(h.seekCalls.length > n);
});
