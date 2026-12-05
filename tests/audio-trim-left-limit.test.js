'use strict';

/* v65 — 오디오 블록 앞 핸들의 왼쪽 한계 (사용자 제보: 비디오에서 오디오 분리 후 왼쪽 핸들을
   앞으로 늘리면 소리가 튐)

   왜: v64 까지 aitem trim-l 의 하한이 0 이었다. 그래서 원본 선두(trimStart)보다 더 왼쪽으로 당기면
   trimStart 는 0 에 묶인 채 start 만 앞으로 가고 duration 만 커져,
   duration > (trimEnd - trimStart) 인 '꼬리'가 생겼다. 그 블록은 뒷부분이 원본 구간을 넘어
   소리가 밀리고, 재생기가 꼬리에서 0.28초마다 trimEnd 로 되감아 소리가 뚝뚝 튀었다.

   고친 규칙: 하한을 max(0, start - trimStart) 로 둔다 — 원본에 실제로 남은 앞부분만큼만 왼쪽으로
   늘어난다(앞을 자른 블록은 잘린 그만큼만 J 컷으로 늘어난다). 반복(loop) 블록도 같은 하한을 쓴다.

   확인 항목
   1) 원본 선두보다 왼쪽으로는 늘어나지 않는다 (duration = trimEnd - trimStart, 꼬리 없음)
   2) 분리 직후 블록(trimStart 0)은 왼쪽으로 전혀 늘어나지 않는다
   3) 앞을 잘라 둔 블록은 잘린 만큼만 정확히 J 컷으로 늘어난다
   4) 중간까지 당기면 늘어난 만큼 trimStart 가 줄고 duration 이 늘어난다 (꼬리 없음)
   5) 반복(loop) 블록도 같은 하한에서 멈춘다
   6) 한계에 닿으면 안내 문구에 '· 원본 앞머리까지' 가 붙는다

   실행: node --test tests/audio-trim-left-limit.test.js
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
    this.textContent = '';
    this.scrollLeft = 0;
    this.clientWidth = 320;
    this.scrollWidth = 7200;
    this.value = '1';
    this.captured = [];
    this.children = [];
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
  appendChild(n) { this.children.push(n); return n; }
  remove() {}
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
function loadTimeline(project) {
  const { doc, els } = makeDom();
  const rafs = new Map();
  let rafSeq = 0;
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
  SE.history = SE.history || { begin() {}, end() {}, abort() {}, before() {} };

  const toasts = [];
  const baseOpts = {
    getProject: () => project,
    getSelection: () => ({ kind: null, id: null }),
    select() {},
    getTime: () => 0,
    isPlaying: () => false,
    seek() {},
    toast: (msg) => { toasts.push(msg); return msg; },
    commit() {},
    touch() {},
    openTransition() {}, openClip() {}, openSub() {}, openAudio() {}, openPip() {}, openSfx() {},
    splitAtTime() {}, splitItemAtTime() {}, toggleTrack() {}, addTrack() {}, removeTrack() {},
    moveItemToTrack() {}, addTrackMedia() {}, addTrackAudio() {},
  };
  const tl = new SE.TimelineView(baseOpts);
  tl.render = () => {};
  tl.updatePlayhead = () => {};
  return { tl, SE, toasts, els, project };
}

/* ---------------------------------------------------------------- 픽스처 */
/* 원본 12초 · 오디오 블록 하나. opts 로 시작·길이·트림 구간을 바꾼다 */
function buildProject(S, opts) {
  const o = opts || {};
  const p = S.createProject();
  p.clips = [{ id: 'c0', kind: 'video', mediaId: 'm0', name: 'a.mp4', start: 0, end: 3, speed: 1, sourceDuration: 12 }];
  S.syncTracks(p);
  const a = S.addTrack(p, 'audio');
  a.items.push(S.normalizeAudioItem({
    id: 'a0', mediaId: 'm0', name: 'a.mp4', sourceKind: 'video',
    start: o.start == null ? 2 : o.start,
    duration: o.duration == null ? 3 : o.duration,
    trimStart: o.trimStart == null ? 1.5 : o.trimStart,
    trimEnd: o.trimEnd == null ? 4.5 : o.trimEnd,
    sourceDuration: 12, volume: 1, trackId: a.id,
  }));
  S.syncTracks(p);
  return { p, track: a };
}

/* 손가락을 끄는 것과 같은 _drag 상태를 만든 뒤 px 만큼 민다 (pps 60 → 60px = 1초) */
function drag(h, fromX, toX) {
  const tl = h.tl;
  const item = tl._findAudioItem(h.project, 'a0');
  tl.pps = 60;
  tl._beginDrag({ clientX: fromX, clientY: 40, pointerId: 1 }, {
    kind: 'aitem', id: 'a0', mode: 'trim-l', trackId: item.trackId, wasSelected: true,
    orig: { start: item.start, duration: item.duration, trimStart: item.trimStart, trimEnd: item.trimEnd },
  });
  tl._onMove({ clientX: toX, clientY: 40, pointerId: 1 });
  return tl._findAudioItem(h.project, 'a0');
}

const near = (a, b, eps) => Math.abs(a - b) < (eps == null ? 0.01 : eps);
const tailOf = (item) => item.duration - (item.trimEnd - item.trimStart);

/* ================================================================ 테스트 */
test('1) 원본 선두보다 왼쪽으로는 늘어나지 않는다 (duration = trimEnd - trimStart)', () => {
  const h0 = loadTimeline({});
  const { p } = buildProject(h0.SE.state);
  const h = loadTimeline(p);
  const before = h.tl._findAudioItem(p, 'a0');
  assert.ok(near(before.trimStart, 1.5), '원본 1.5초부터 시작하는 블록');

  /* 750 → 150px : 손가락 10초를 왼쪽으로 — 원본 선두(1.5초)를 훨씬 지나친다 */
  const item = drag(h, 750, 150);
  assert.ok(near(item.start, 0.5), `시작은 원본 선두에서 멈춘다 (실제 ${item.start})`);
  assert.ok(near(item.trimStart, 0), `trimStart 는 0 까지만 내려간다 (실제 ${item.trimStart})`);
  assert.ok(near(item.duration, 4.5), `길이는 trimEnd 까지 (실제 ${item.duration})`);
  assert.ok(tailOf(item) < 0.002, `꼬리가 없다 — duration ${item.duration} vs 원본 구간 ${item.trimEnd - item.trimStart}`);
  assert.equal(item.trimEnd, 4.5, '끝(원본 안 끝 지점)은 그대로');
});

test('2) 분리 직후 블록(trimStart 0)은 왼쪽으로 전혀 늘어나지 않는다', () => {
  const h0 = loadTimeline({});
  const { p } = buildProject(h0.SE.state, { start: 0, duration: 3.5, trimStart: 0, trimEnd: 3.5 });
  const h = loadTimeline(p);
  const item = drag(h, 740, 140);
  assert.equal(item.start, 0, '시작이 0 에서 움직이지 않는다');
  assert.equal(item.trimStart, 0);
  assert.ok(near(item.duration, 3.5), `길이도 그대로 (실제 ${item.duration})`);
  assert.ok(tailOf(item) < 0.002, '꼬리가 생기지 않는다');
});

test('3) 앞을 잘라 둔 블록은 잘린 만큼만 정확히 J 컷으로 늘어난다', () => {
  const h0 = loadTimeline({});
  /* 원본 3~5초 구간을 5초 자리에서 2초 — 앞 3초가 잘려 있다 */
  const { p } = buildProject(h0.SE.state, { start: 5, duration: 2, trimStart: 3, trimEnd: 5 });
  const h = loadTimeline(p);
  const item = drag(h, 750, 150);           /* 10초 왼쪽으로 */
  assert.ok(near(item.start, 2), `start 는 5 - 3 = 2 에서 멈춘다 (실제 ${item.start})`);
  assert.ok(near(item.trimStart, 0), `trimStart 0 (실제 ${item.trimStart})`);
  assert.ok(near(item.duration, 5), `잘린 앞 3초만큼 늘어 5초 (실제 ${item.duration})`);
  assert.ok(tailOf(item) < 0.002, '꼬리 없음');
});

test('4) 중간까지 당기면 늘어난 만큼 trimStart 가 줄고 duration 이 늘어난다', () => {
  const h0 = loadTimeline({});
  const { p } = buildProject(h0.SE.state);
  const h = loadTimeline(p);
  const item = drag(h, 400, 376);           /* 왼쪽으로 0.4초 */
  assert.ok(near(item.start, 1.6), `start 1.6 (실제 ${item.start})`);
  assert.ok(near(item.trimStart, 1.1), `trimStart 1.1 (실제 ${item.trimStart})`);
  assert.ok(near(item.duration, 3.4), `duration 3.4 (실제 ${item.duration})`);
  assert.ok(near(item.trimEnd, 4.5), '끝은 고정');
  assert.ok(tailOf(item) < 0.002, '꼬리 없음');
});

test('5) 반복(loop) 블록도 같은 하한에서 멈춘다', () => {
  const h0 = loadTimeline({});
  /* 원본 구간 1.5~4.5(3초)를 8초 길이로 늘려 반복 재생 중인 블록 */
  const { p } = buildProject(h0.SE.state, { start: 2, duration: 8, trimStart: 1.5, trimEnd: 4.5 });
  const item0 = p.tracks.find(t => t.items && t.items.some(it => it.id === 'a0')).items.find(it => it.id === 'a0');
  item0.loop = true;
  const h = loadTimeline(p);
  const item = drag(h, 750, 150);
  assert.equal(item.loop, true, '반복은 유지된다');
  assert.ok(near(item.start, 0.5), `start 는 원본 선두에서 멈춘다 (실제 ${item.start})`);
  assert.ok(near(item.trimStart, 0), `trimStart 0 (실제 ${item.trimStart})`);
  assert.ok(near(item.duration, 9.5), `길이는 늘어난다 (실제 ${item.duration})`);
  assert.ok(near(item.trimEnd, 4.5), '반복 구간의 끝은 그대로');
});

test('6) 한계에 닿으면 안내 문구가 원본 앞머리에서 멈춘 이유를 알려 준다', () => {
  const h0 = loadTimeline({});
  const { p } = buildProject(h0.SE.state);
  const h = loadTimeline(p);
  drag(h, 750, 150);
  const text = h.toasts[h.toasts.length - 1] || '';
  assert.match(text, /원본 앞머리까지/, `한계 안내 문구 (실제 ${JSON.stringify(text)})`);
  assert.match(text, /다듬기/, '다듬기 안내 형식은 그대로');

  /* 한계에 닿지 않은 보통 다듬기에는 붙지 않는다 */
  const h2 = loadTimeline(buildProject(h0.SE.state).p);
  drag(h2, 400, 430);                        /* 오른쪽으로 0.5초 */
  const t2 = h2.toasts[h2.toasts.length - 1] || '';
  assert.doesNotMatch(t2, /원본 앞머리까지/, `보통 다듬기 (실제 ${JSON.stringify(t2)})`);
});
