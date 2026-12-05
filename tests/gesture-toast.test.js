'use strict';

/* 타임라인 드래그·다듬기 실시간 안내(v45) — 제자리 교체 토스트
   ·
   1) 클립·레이어·자막·오디오·BGM·PIP·효과음을 끌거나 다듬는 동안 안내 문구가
      항상 같은 키('tl-gesture')의 단일 슬롯으로만 나간다 (토스트가 위아래로 쌓이지 않는다)
   2) 값은 매 이동마다 프로젝트에서 새로 읽어 숫자만 갱신된다
      (앞/뒤 다듬기 · 값 (길이) / 트랙 이동·다듬기 · 시작s~끝s)
   3) V1 클립 순서 이동은 "순서 이동 · 이름 → n번째"

   실행: node --test tests/gesture-toast.test.js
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
    this.scrollWidth = 1000;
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

/* UI 의 toast() 와 같은 규칙 — 키마다 슬롯 하나, 같은 키는 글자만 교체된다 */
function makeToastLog() {
  const slots = new Map();
  const calls = [];
  const fn = (msg, kind, ms, opts) => {
    const key = String((opts && opts.key) || '');
    calls.push({ msg, kind, ms, key });
    slots.set(key, msg);            /* 제자리 교체 */
    return msg;
  };
  return { fn, slots, calls };
}

/* ---------------------------------------------------------------- 로더 */
function loadTimeline(opts) {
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
  /* 실행취소 스택은 이 테스트의 관심 밖 — _onUp 이 부르는 훅만 조용히 받아 둔다 */
  SE.history = SE.history || { begin() {}, end() {}, abort() {}, before() {} };

  const toast = makeToastLog();
  const project = opts.project;
  const baseOpts = Object.assign({
    getProject: () => project,
    getSelection: () => ({ kind: null, id: null }),
    select() {},
    getTime: () => 0,
    isPlaying: () => false,
    seek() {},
    toast: toast.fn,
    commit() {},
    touch() {},
    openTransition() {}, openClip() {}, openSub() {}, openAudio() {}, openPip() {}, openSfx() {},
    splitAtTime() {}, splitItemAtTime() {}, toggleTrack() {}, addTrack() {}, removeTrack() {},
    moveItemToTrack() {}, addTrackMedia() {}, addTrackAudio() {},
  }, opts.opts || {});

  const tl = new SE.TimelineView(baseOpts);
  tl.render = () => {};
  tl.updatePlayhead = () => {};
  const pump = () => {
    const cbs = [...rafs.values()];
    rafs.clear();
    cbs.forEach(cb => cb());
  };
  return { tl, SE, project, toast, pump, els };
}

/* ---------------------------------------------------------------- 프로젝트 */
function buildProject(S) {
  const p = S.createProject();
  p.clips = [
    { id: 'c0', kind: 'video', mediaId: 'm0', name: 'a.mp4', start: 0, end: 4, speed: 1, sourceDuration: 30 },
    { id: 'c1', kind: 'video', mediaId: 'm1', name: 'b.mp4', start: 0, end: 3, speed: 1, sourceDuration: 30 },
  ];
  p.subtitles = [{ id: 's0', text: '안녕', start: 1, end: 3 }];
  p.pips = [{ id: 'pz', name: '로고', mediaId: 'm2', start: 2, duration: 2 }];
  p.sfx = [{ id: 'fx0', kind: 'pop', name: '팝', start: 1, duration: 0.6 }];
  p.bgm = { mediaId: 'm3', name: 'bgm.mp3', duration: 30, trackStart: 0, trimStart: 0, trimEnd: 10 };
  S.syncTracks(p);
  const v2 = S.addTrack(p, 'video');
  v2.items.push(S.normalizeLayerItem({ id: 'lay0', mediaId: 'm4', name: '레이어', start: 0, end: 3, tlStart: 1, trackId: v2.id }));
  const a2 = S.addTrack(p, 'audio');
  a2.items.push(S.normalizeAudioItem({
    id: 'a0', mediaId: 'm5', name: '음악.mp3', start: 2, duration: 3,
    trimStart: 0, trimEnd: 3, sourceDuration: 20, trackId: a2.id,
  }));
  S.syncTracks(p);
  return { p, v2, a2 };
}

const sx = (h, x) => h.tl._onMove({ clientX: x, clientY: 0, pointerId: 1 });

/* ================================================================ 테스트 */
test('모든 제스처 안내는 같은 키(tl-gesture)의 슬롯 하나만 쓴다', () => {
  const h0 = loadTimeline({ project: {} });
  const { p } = buildProject(h0.SE.state);
  const h = loadTimeline({ project: p });
  const tl = h.tl;

  tl._gesture('가');
  tl._gesture('나');
  tl._gesture('다');

  assert.equal(h.toast.calls.length, 3);
  assert.deepEqual([...new Set(h.toast.calls.map(c => c.key))], ['tl-gesture']);
  assert.equal(h.toast.slots.size, 1, '토스트 슬롯이 하나만 쓰인다');
  assert.equal([...h.toast.slots.values()][0], '다', '마지막 값만 남는다');
});

test('V1 클립 앞/뒤 다듬기 — 값과 길이가 같은 자리에서 갱신된다', () => {
  const h0 = loadTimeline({ project: {} });
  const { p } = buildProject(h0.SE.state);
  const h = loadTimeline({ project: p });
  const tl = h.tl;
  tl.pps = 60;

  tl._drag = {
    kind: 'clip', id: 'c0', mode: 'trim-r', trackId: '', startX: 0, startY: 0,
    pps: 60, moved: true, orig: { start: 0, end: 4 },
  };
  sx(h, 30);                       /* +0.5초 */
  let text = [...h.toast.slots.values()][0];
  assert.equal(text, '뒤 다듬기 · 4.50s (길이 4.5s)', text);

  sx(h, 60);                       /* +1.0초 */
  text = [...h.toast.slots.values()][0];
  assert.equal(text, '뒤 다듬기 · 5.00s (길이 5.0s)', text);
  assert.equal(h.toast.slots.size, 1, '다듬는 동안 토스트는 하나뿐');

  tl._drag = {
    kind: 'clip', id: 'c0', mode: 'trim-l', trackId: '', startX: 0, startY: 0,
    pps: 60, moved: true, orig: { start: 0, end: 5 },
  };
  sx(h, 30);                       /* 앞을 0.5초 당김 → 원본 인점 0.5초 */
  text = [...h.toast.slots.values()][0];
  assert.equal(text, '앞 다듬기 · 0.50s (길이 4.5s)', text);
  assert.equal(h.toast.slots.size, 1);
});

test('V1 클립 자유 이동 — 자리(초)와 앞 빈 공간을 보여 준다 (v64)', () => {
  const h0 = loadTimeline({ project: {} });
  const { p } = buildProject(h0.SE.state);
  const h = loadTimeline({ project: p });
  const tl = h.tl;
  tl.pps = 60;

  /* c1(0~3초, 자리 4초)을 오른쪽으로 1초 민다 → 자리 5초, 앞 빈 공간 1초 */
  tl._drag = {
    kind: 'clip', id: 'c1', mode: 'move', trackId: '', startX: 0, startY: 0,
    pps: 60, moved: true, orig: { start: 0, end: 3, tlStart: 4, dur: 3 },
  };
  sx(h, 60);
  assert.equal(h0.SE.state.round(p.clips[1].tlStart, 3), 5, '클립이 5초 자리로 이동');
  assert.equal(h0.SE.state.clipStart(p, 'c0'), 0, '앞 클립은 제자리');
  assert.equal(h0.SE.state.clipStart(p, 'c1'), 5, '뒤 클립은 옮긴 자리에');
  assert.equal([...h.toast.slots.values()][0], 'b.mp4 이동 · 5.00초 (앞 빈 공간 1.00s)');
});

test('레이어·자막·오디오·BGM·PIP·효과음 — 트랙 이름과 시작~끝·길이', () => {
  const h0 = loadTimeline({ project: {} });
  const { p, v2, a2 } = buildProject(h0.SE.state);
  const h = loadTimeline({ project: p });
  const F = (d) => h.tl._gestureFor(d, p);

  assert.equal(F({ kind: 'layer', id: 'lay0', mode: 'move', trackId: v2.id }),
    `V2 레이어 이동 · 1.00s~4.00s`);
  assert.equal(F({ kind: 'layer', id: 'lay0', mode: 'trim-r', trackId: v2.id }),
    `V2 레이어 다듬기 · 1.00s~4.00s (길이 3.0s)`);
  const s1 = h0.SE.state.tracksOf(p, 'subtitle')[0];
  assert.equal(F({ kind: 'sub', id: 's0', mode: 'move', trackId: s1.id }), 'S1 이동 · 1.00s~3.00s');
  assert.equal(F({ kind: 'sub', id: 's0', mode: 'trim-l', trackId: s1.id }), 'S1 다듬기 · 1.00s~3.00s (길이 2.0s)');
  assert.equal(F({ kind: 'aitem', id: 'a0', mode: 'move', trackId: a2.id }), 'A2 이동 · 2.00s~5.00s');
  assert.equal(F({ kind: 'aitem', id: 'a0', mode: 'trim-r', trackId: a2.id }), 'A2 다듬기 · 2.00s~5.00s (길이 3.0s)');
  assert.equal(F({ kind: 'bgm', id: 'bgm', mode: 'move' }), 'BGM 이동 · 0.00s~10.00s');
  assert.equal(F({ kind: 'pip', id: 'pz', mode: 'move' }), '로고 이동 · 2.00s~4.00s');
  assert.equal(F({ kind: 'sfx', id: 'fx0', mode: 'trim-l' }), '팝 다듬기 · 1.00s~1.60s (길이 0.6s)');
});

test('오디오·자막 다듬기 — 이동 중 숫자만 바뀌고 토스트는 하나', () => {
  const h0 = loadTimeline({ project: {} });
  const { p, a2 } = buildProject(h0.SE.state);
  const h = loadTimeline({ project: p });
  const tl = h.tl;
  tl.pps = 60;

  tl._drag = {
    kind: 'aitem', id: 'a0', mode: 'trim-r', trackId: a2.id, startX: 0, startY: 0,
    pps: 60, moved: true,
    orig: { start: 2, duration: 3, trimStart: 0, trimEnd: 3 },
  };
  sx(h, 15);                       /* +0.25초 */
  assert.equal([...h.toast.slots.values()][0], 'A2 다듬기 · 2.00s~5.25s (길이 3.3s)');
  sx(h, 30);                       /* +0.5초 */
  assert.equal([...h.toast.slots.values()][0], 'A2 다듬기 · 2.00s~5.50s (길이 3.5s)');
  assert.equal(h.toast.slots.size, 1, '토스트가 쌓이지 않는다');

  tl._drag = {
    kind: 'aitem', id: 'a0', mode: 'move', trackId: a2.id, startX: 0, startY: 0,
    pps: 60, moved: true,
    orig: { start: 2, duration: 3.5, trimStart: 0, trimEnd: 3.5 },
  };
  sx(h, 30);
  assert.equal([...h.toast.slots.values()][0], 'A2 이동 · 2.50s~6.00s');
  assert.equal(h.toast.slots.size, 1);
});

test('사진 클립은 원본 인점이 없으므로 길이만 보여 준다', () => {
  const h0 = loadTimeline({ project: {} });
  const p = h0.SE.state.createProject();
  p.clips = [{ id: 'img', kind: 'image', name: '사진.jpg', start: 0, end: 3 }];
  h0.SE.state.syncTracks(p);
  const h = loadTimeline({ project: p });
  assert.equal(h.tl._gestureFor({ kind: 'clip', id: 'img', mode: 'trim-l' }, p), '앞 다듬기 · 길이 3.0s');
  assert.equal(h.tl._gestureFor({ kind: 'clip', id: 'img', mode: 'trim-r' }, p), '뒤 다듬기 · 길이 3.0s');
});

/* ------------------------------------------------ 가장자리 자동 스크롤 (v45) */
/* 가짜 #tlScroll — 뷰포트 320px, 내용 7200px (2분 × 60px/s) */
function scrollBox(h, left, width, content) {
  const sc = h.els.tlScroll;
  sc.clientWidth = width;
  sc.scrollWidth = Math.max(content, width);
  sc.getBoundingClientRect = () => ({ left, top: 0, right: left + width, bottom: 120, width, height: 120 });
  return sc;
}

test('가장자리 자동 스크롤 — 오른쪽 끝에 대고 있으면 뷰포트가 흐르고 클립이 계속 늘어난다', () => {
  const h0 = loadTimeline({ project: {} });
  const { p } = buildProject(h0.SE.state);
  p.clips[0].sourceDuration = 200;                 /* 2분짜리 원본 — 다듬을 여지가 충분하다 */
  const h = loadTimeline({ project: p });
  const tl = h.tl;
  tl.pps = 60;
  const sc = scrollBox(h, 0, 320, 7200);

  tl._drag = {
    kind: 'clip', id: 'c0', mode: 'trim-r', trackId: '', startX: 100, startY: 60,
    pps: 60, moved: false, orig: { start: 0, end: 4 },
  };
  tl._onMove({ clientX: 310, clientY: 60, pointerId: 1 });   /* 오른쪽 가장자리 10px 안쪽 */
  assert.ok(tl._edgeRaf, '가장자리에 닿으면 자동 스크롤 루프가 돈다');

  const endBefore = p.clips[0].end;
  const textBefore = [...h.toast.slots.values()][0];
  let lastScroll = sc.scrollLeft;
  for (let i = 0; i < 10; i++) {
    h.pump();
    assert.ok(sc.scrollLeft > lastScroll, `프레임마다 오른쪽으로 흐른다 (${lastScroll} → ${sc.scrollLeft})`);
    lastScroll = sc.scrollLeft;
  }
  assert.ok(p.clips[0].end > endBefore + 0.5,
    `손가락이 멈춰 있어도 클립이 계속 늘어난다 (${endBefore} → ${p.clips[0].end})`);
  const textAfter = [...h.toast.slots.values()][0];
  assert.equal(h.toast.slots.size, 1, '스크롤 중에도 토스트는 한 자리');
  assert.notEqual(textAfter, textBefore, '제스처 토스트도 계속 갱신된다');
  assert.match(textAfter, /^뒤 다듬기 · [\d.]+s \(길이 [\d.]+s\)$/, textAfter);

  /* 뷰포트 밖으로 나가면 루프가 즉시 멈춘다 */
  tl._onMove({ clientX: 160, clientY: 60, pointerId: 1 });
  assert.equal(tl._edgeRaf, 0, '가장자리에서 벗어나면 루프가 멈춘다');
  const frozen = sc.scrollLeft;
  h.pump();
  assert.equal(sc.scrollLeft, frozen, '멈춘 뒤에는 스크롤이 더 흐르지 않는다');
});

test('자동 스크롤은 뷰포트 끝에서 멈추고, 손을 떼면 즉시 정지한다', () => {
  const h0 = loadTimeline({ project: {} });
  const { p } = buildProject(h0.SE.state);
  p.clips[0].sourceDuration = 300;
  const h = loadTimeline({ project: p });
  const tl = h.tl;
  tl.pps = 60;
  const sc = scrollBox(h, 0, 320, 600);
  sc.scrollLeft = 274;                              /* 끝 6px 앞 */

  tl._drag = {
    kind: 'clip', id: 'c0', mode: 'trim-r', trackId: '', startX: 0, startY: 60,
    pps: 60, moved: true, orig: { start: 0, end: 4 },
  };
  tl._onMove({ clientX: 315, clientY: 60, pointerId: 1 });
  h.pump();
  assert.equal(sc.scrollLeft, 280, '끝(280px)에서 멈춘다');
  h.pump();
  assert.equal(tl._edgeRaf, 0, '끝에 닿으면 rAF 루프를 끝낸다');

  /* 중간에서 다시 가장자리로 — 루프 재시작 후 손을 떼면 멈춘다 */
  sc.scrollLeft = 0;
  tl._onMove({ clientX: 315, clientY: 60, pointerId: 1 });
  assert.ok(tl._edgeRaf);
  tl._onUp({ clientX: 315, clientY: 60, pointerId: 1 });
  assert.equal(tl._edgeRaf, 0, 'pointerup 즉시 자동 스크롤이 멈춘다');
  const scrolled = sc.scrollLeft;
  h.pump();
  assert.equal(sc.scrollLeft, scrolled, '손을 뗀 뒤에는 흐르지 않는다');
  assert.equal(tl._drag, null);
});

test('가장자리가 아니면 자동 스크롤 루프를 만들지 않는다 (플레이헤드 스크럽과 무관)', () => {
  const h0 = loadTimeline({ project: {} });
  const { p, a2 } = buildProject(h0.SE.state);
  const h = loadTimeline({ project: p });
  const tl = h.tl;
  tl.pps = 60;
  const sc = scrollBox(h, 0, 320, 7200);

  tl._drag = {
    kind: 'aitem', id: 'a0', mode: 'move', trackId: a2.id, startX: 100, startY: 60,
    pps: 60, moved: false, orig: { start: 2, duration: 3, trimStart: 0, trimEnd: 3 },
  };
  tl._onMove({ clientX: 160, clientY: 60, pointerId: 1 });
  assert.equal(tl._edgeRaf, 0, '가운데에서는 루프가 돌지 않는다');
  assert.equal(sc.scrollLeft, 0);
  assert.equal(tl.opts.toast !== undefined, true);
  /* 이동 자체는 그대로 */
  assert.ok(p.tracks.some(t => (t.items || []).some(it => it.id === 'a0' && it.start === 3)));
});
