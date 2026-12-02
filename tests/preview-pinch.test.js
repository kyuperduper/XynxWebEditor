'use strict';

/* 프리뷰 핀치 떨림 회귀 테스트 (v34) — 아이폰 실기 제보
   "PIP 를 한 손가락으로 잡은 뒤 두 번째 손가락으로 크기를 바꾸면 PIP 가 부들부들 떨리고
    빨간 중앙 스냅선이 깜빡인다"

   원인: 첫 손가락이 연 제스처(document pointermove)를 두 번째 손가락의 핀치가 끊지 않아,
        두 손가락 좌표가 번갈아 onGestureMove 로 들어와 위치가 매 프레임 점프했다.
        또 pointerup/pointercancel 이 canvas 에만 붙어 캔버스 밖에서 손을 떼면 유령 포인터가 남았다.

   이 테스트는 web/js/ui.js 를 가짜 DOM 에서 실제로 불러 bindPreview 를 돌린다 (로직 복제 없음).
   1) PIP 한 손가락 → 두 번째 손가락(핀치) 중에는 x·y 가 고정되고 scale 만 바뀐다
   2) 핀치 중 다른 손가락(pointerId) 이동은 위치를 건드리지 않는다
   3) 핀치 한 번은 Undo 한 단계 — 움직이지 않았으면 단계가 쌓이지 않는다
   4) 캔버스 밖에서 손을 떼도 유령 포인터가 남지 않고, 다음 한 손가락이 곧바로 동작한다
   5) 창 블러·pointercancel 로도 굳은 손가락·핀치가 남지 않는다

   실행: node --test tests/preview-pinch.test.js
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web', 'js');

/* ---------------------------------------------------------------- 가짜 DOM */
class FakeEl {
  constructor(id, cls) {
    this.id = id || '';
    this.className = cls || '';
    this.style = { setProperty() {}, removeProperty() {} };
    this.handlers = Object.create(null);
    this.dataset = {};
    this.hidden = false;
    this.title = '';
    this.attrs = {};
    this.innerHTML = '';
    this.textContent = '';
    this.disabled = false;
    this.value = '';
    this.checked = false;
    this.scrollLeft = 0;
    this.clientWidth = 320;
    this.scrollWidth = 1000;
    this.width = 1080;
    this.height = 1920;
    this.children = [];
    this.parentNode = null;
    this.classList = {
      _set: new Set((cls || '').split(' ').filter(Boolean)),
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
    (this.handlers[type] || []).slice().forEach((fn) => fn(e));
    /* 실제 DOM 처럼 위로 버블링한다 — canvas 밖(body)에서 뗀 pointerup 이 document 리스너에 닿는다 */
    if (this.parentNode && !e._bubbled) {
      e._bubbled = true;
      this.parentNode.dispatch(type, e);
    }
    return e;
  }
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return this.attrs[k]; }
  removeAttribute(k) { delete this.attrs[k]; }
  setPointerCapture() {}
  releasePointerCapture() {}
  getBoundingClientRect() { return { left: 0, top: 0, right: 400, bottom: 225, width: 400, height: 225 }; }
  getContext() {
    return {
      canvas: this, setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
      stroke() {}, fillRect() {}, save() {}, restore() {}, drawImage() {},
      fillStyle: '', strokeStyle: '', globalAlpha: 1,
    };
  }
  appendChild(c) { this.children.push(c); c.parentNode = this; return c; }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  closest() { return null; }
  focus() {}
  click() {}
}

function makeDoc() {
  const map = new Map();
  const doc = new FakeEl('', 'document');
  doc.hidden = false;
  doc.getElementById = (id) => {
    if (!map.has(id)) map.set(id, new FakeEl(id, ''));
    return map.get(id);
  };
  doc.querySelector = () => null;
  doc.querySelectorAll = () => [];
  doc.createElement = () => new FakeEl('', '');
  doc.documentElement = new FakeEl('', 'html');
  doc.body = new FakeEl('', 'body');
  doc.body.parentNode = doc;          /* body 에서 뗀 이벤트가 document 로 버블링한다 */
  doc._map = map;
  return doc;
}

/* ---------------------------------------------------------------- 로더 */
function loadEditor() {
  const doc = makeDoc();
  const sandbox = {
    console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean, Error, Promise,
    parseFloat, parseInt, isFinite, NaN, Infinity,
    document: doc,
    requestAnimationFrame: () => 0,      /* 그리기는 이 테스트의 관심 밖 */
    cancelAnimationFrame: () => {},
    setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval: () => {},
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    location: { href: 'http://localhost/', search: '', origin: 'http://localhost' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
    localStorage: {
      _d: {},
      getItem(k) { return this._d[k] === undefined ? null : this._d[k]; },
      setItem(k, v) { this._d[k] = String(v); },
      removeItem(k) { delete this._d[k]; },
    },
    devicePixelRatio: 2,
    navigator: { userAgent: 'node', maxTouchPoints: 5, clipboard: null, onLine: true },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.addEventListener = (t, fn) => doc.addEventListener(t, fn);
  sandbox.removeEventListener = (t, fn) => doc.removeEventListener(t, fn);

  const run = (file) => {
    const code = fs.readFileSync(path.join(WEB, file), 'utf8');
    vm.runInNewContext(code, sandbox, { filename: file });
  };
  run('state.js');
  run('history.js');

  const SE = sandbox.SE;
  SE.icons = { icon: () => '<svg></svg>' };
  /* 렌더러는 스텁 — 히트 테스트용 사각형만 돌려준다 (PIP 은 화면 가운데 큰 사각형) */
  SE.render = {
    drawFrame() {},
    layoutSubtitle: () => ({ box: { x: -9999, y: -9999, w: 1, h: 1 } }),
    pipRect: () => ({ x: 0, y: 0, w: 320, h: 320 }),
    computeCrop: (iw, ih, W, H, zoom) => ({ dw: W * (zoom || 1), dh: H * (zoom || 1) }),
  };
  const item = { id: 'm1', kind: 'image', name: 'a.png', width: 720, height: 1280, image: {}, video: null, duration: 5 };
  SE.library = { get: (id) => (id === 'm1' ? item : null), list: () => [item] };
  SE.media = null;
  SE.storage = null;

  run('ui.js');

  const ui = SE.ui;
  const app = ui.app;
  const canvas = doc.getElementById('preview');
  canvas.parentNode = doc;
  canvas.width = 400;                 /* 캔버스 좌표 = 화면 좌표(1:1) 로 두고 본다 */
  canvas.height = 225;
  /* PIP 크기 조절은 '편집 길이가 있는 프로젝트' 에서만 의미가 있다 — 클립 하나를 깔아 둔다 */
  app.project.clips.push(SE.state.createClip({
    id: 'c1', kind: 'image', mediaId: 'm1', name: 'a.png',
    start: 0, end: 5, speed: 1, volume: 1, muted: false,
  }));
  app.project.pips.push(SE.state.normalizePip({
    id: 'p1', mediaId: 'm1', kind: 'image', name: 'a.png',
    start: 0, duration: 4, x: 0.5, y: 0.5, scale: 0.35, opacity: 1,
    keyframes: [],
  }));
  app.player = { currentTime: () => 0, seek() {}, playing: false, sync() {}, pause() {} };
  SE.history.bind(() => app.project, (snap) => { Object.assign(app.project, snap); }, () => {});
  ui.bindPreview();

  return { SE, ui, app, doc, canvas: doc.getElementById('preview'), state: () => ui.previewGestureState() };
}

/* 손가락 이벤트 */
function down(h, x, y, id) {
  return h.canvas.dispatch('pointerdown', { clientX: x, clientY: y, pointerId: id, pointerType: 'touch' });
}
function move(h, x, y, id) {
  return h.doc.dispatch('pointermove', { clientX: x, clientY: y, pointerId: id, pointerType: 'touch' });
}
function up(h, x, y, id) {
  return h.doc.dispatch('pointerup', { clientX: x, clientY: y, pointerId: id, pointerType: 'touch' });
}
const pip = (h) => h.app.project.pips[0];

/* ================================================================ 테스트 */
test('한 손가락으로 잡은 PIP 에 두 번째 손가락이 닿으면 핀치로 넘어가고 위치는 고정된다', () => {
  const h = loadEditor();
  const p = pip(h);

  down(h, 10, 10, 11);
  assert.equal(h.state().gesture, 'pip', 'PIP 한 손가락 제스처가 시작된다');
  assert.equal(h.state().pinching, false);

  /* 첫 손가락이 조금 끌린 상태에서 두 번째 손가락이 닿는다 */
  move(h, 50, 10, 11);                /* x 0.5 → 0.6 (중앙 스냅 밖으로) */
  const x0 = p.x, y0 = p.y;
  assert.notEqual(x0, 0.5, '끌린 만큼 위치가 먼저 움직였다');

  down(h, 110, 10, 12);
  assert.equal(h.state().pinching, true, '두 손가락이면 핀치가 열린다');
  assert.equal(h.state().gesture, null, '진행 중이던 한 손가락 제스처는 접힌다');
  assert.equal(h.state().pointers, 2);

  /* 두 손가락이 함께 움직여도(서로 다른 좌표) PIP 위치는 그대로, 크기만 변한다 */
  const scale0 = p.scale;
  for (let i = 1; i <= 5; i++) {
    move(h, 50 - i * 6, 10 + i * 3, 11);      /* 1번 손가락은 왼쪽 위로 */
    move(h, 110 + i * 14, 10 + i * 3, 12);    /* 2번 손가락은 오른쪽으로 */
  }
  assert.equal(p.x, x0, '핀치 중 PIP x 는 흔들리지 않는다');
  assert.equal(p.y, y0, '핀치 중 PIP y 는 흔들리지 않는다');
  assert.ok(p.scale > scale0 * 1.2, '두 손가락을 벌리면 PIP 가 커진다: ' + p.scale);

  /* 다른 손가락만 움직여도(pointerId 불일치·핀치 중) 위치는 그대로 */
  const x1 = p.x, y1 = p.y;
  move(h, 300, 210, 11);
  assert.equal(p.x, x1);
  assert.equal(p.y, y1);

  /* 손가락 하나를 떼면 핀치는 끝나고, 남은 손가락 상태도 이어진다 */
  up(h, 300, 210, 11);
  assert.equal(h.state().pinching, false, '두 손가락이 아니게 되면 핀치가 끝난다');
  assert.equal(h.state().pointers, 1);
  up(h, 150, 40, 12);
  assert.equal(h.state().pointers, 0, '손을 떼면 추적이 비워진다');
});

test('핀치 중에는 다른 pointerId 의 이동이 PIP 위치를 끌고 가지 않는다', () => {
  const h = loadEditor();
  const p = pip(h);
  down(h, 10, 10, 21);
  const x0 = p.x, y0 = p.y;
  /* 시작한 손가락이 아닌 pointerId 의 이동은 무시된다 */
  move(h, 300, 300, 99);
  assert.equal(p.x, x0, '다른 손가락 이동은 위치를 바꾸지 않는다');
  assert.equal(p.y, y0);
  assert.equal(h.state().gesture, 'pip', '제스처는 그대로 살아 있다');
  /* 취소로 제스처를 닫는다 (탭이면 편집 시트가 열리므로 — 그 동작은 아래 별도 테스트) */
  h.doc.dispatch('pointercancel', { clientX: 10, clientY: 10, pointerId: 21 });
  assert.equal(h.state().gesture, null);
});

test('핀치 한 번은 Undo 한 단계로 쌓이고, 움직이지 않은 핀치는 쌓이지 않는다', () => {
  const h = loadEditor();
  const p = pip(h);
  const past = () => h.SE.history.past.length;

  /* PIP 를 먼저 골라 두고(한 손가락 탭이 고른다) 두 손가락을 곧바로 대고 벌린다 */
  h.ui.select('pip', 'p1');
  down(h, 40, 60, 31);
  down(h, 120, 60, 32);
  assert.equal(h.state().pinching, true);
  assert.equal(past(), 1, '핀치 직전 상태가 한 번만 기록된다');

  const scale0 = p.scale;
  move(h, 20, 60, 31);
  move(h, 140, 60, 32);
  move(h, 0, 60, 31);
  move(h, 160, 60, 32);
  assert.ok(p.scale > scale0, '크기가 바뀐다');
  up(h, 0, 60, 31);
  up(h, 160, 60, 32);
  assert.equal(past(), 1, '핀치 여러 프레임이 한 단계로 묶인다');
  assert.equal(h.state().pinching, false);

  /* 되돌리면 핀치 이전 크기로 돌아간다 */
  h.SE.history.undo();
  assert.ok(Math.abs(pip(h).scale - scale0) < 1e-6, 'Undo 로 핀치 전 크기로 돌아온다');

  /* 움직이지 않고 손만 댔다 뗀 핀치는 히스토리에 남지 않는다 */
  h.SE.history.reset();
  down(h, 40, 60, 41);
  down(h, 120, 60, 42);
  up(h, 40, 60, 41);
  up(h, 120, 60, 42);
  assert.equal(past(), 0, '움직이지 않은 핀치는 Undo 단계를 만들지 않는다');
});

test('캔버스 밖에서 손을 떼도 유령 포인터가 남지 않는다', () => {
  const h = loadEditor();
  const p = pip(h);

  down(h, 10, 10, 51);
  assert.equal(h.state().pointers, 1);
  assert.equal(h.state().gesture, 'pip');

  /* 캔버스가 아니라 문서(body)에서 손을 뗀다 — 종전에는 canvas 리스너만 있어 여기서 놓쳤다 */
  h.doc.body.dispatch('pointerup', { clientX: 500, clientY: 500, pointerId: 51 });
  assert.equal(h.state().pointers, 0, '유령 포인터가 남지 않는다');
  assert.equal(h.state().gesture, null, '제스처도 끝난다');
  assert.equal(h.state().pinching, false);

  /* 다음 한 손가락이 곧바로 다시 잡는다 (핀치로 오인하지 않는다) */
  down(h, 10, 10, 52);
  assert.equal(h.state().gesture, 'pip', '한 손가락 제스처가 새로 시작된다');
  assert.equal(h.state().pinching, false, '유령 포인터가 남아 있으면 곧바로 핀치가 됐을 것');
  move(h, 30, 10, 52);
  assert.notEqual(p.x, 0.5, '다시 끌면 PIP 가 움직인다');
  up(h, 30, 10, 52);
  assert.equal(h.state().pointers, 0);
});

test('pointercancel·창 블러로도 굳은 손가락과 핀치가 남지 않는다', () => {
  const h = loadEditor();
  const p = pip(h);

  down(h, 40, 60, 61);
  down(h, 120, 60, 62);
  assert.equal(h.state().pinching, true);
  /* iOS 가 핀치 도중 손가락을 cancel 하는 경우 */
  h.doc.dispatch('pointercancel', { clientX: 0, clientY: 0, pointerId: 61 });
  assert.equal(h.state().pointers, 1);
  h.doc.dispatch('pointercancel', { clientX: 0, clientY: 0, pointerId: 62 });
  assert.equal(h.state().pointers, 0, 'pointercancel 로도 추적이 비워진다');
  assert.equal(h.state().pinching, false);
  assert.equal(h.SE.history.gesture, false, '열린 히스토리 묶음이 남지 않는다');

  /* 앱이 백그라운드로 갈 때(blur) */
  down(h, 10, 10, 63);
  down(h, 110, 10, 64);
  assert.equal(h.state().pinching, true);
  p.scale = 0.35;
  h.doc.dispatch('blur', {});
  assert.equal(h.state().pointers, 0, '블러되면 손가락 추적을 비운다');
  assert.equal(h.state().pinching, false);
  assert.equal(h.state().gesture, null);
  assert.equal(h.SE.history.gesture, false);
});

test('빈 곳에서 시작한 두 손가락 핀치는 클립 확대만 바꾸고 화면 이동(팬)은 건드리지 않는다', () => {
  const h = loadEditor();
  const clip = h.app.project.clips[0];
  clip.crop = { zoom: 1, panX: 0, panY: 0 };
  clip.keyframes = [];

  /* PIP 사각형 밖(오른쪽 아래)에서 한 손가락으로 시작하면 화면 팬 제스처 */
  down(h, 360, 200, 71);
  assert.equal(h.state().gesture, 'pan');
  down(h, 390, 210, 72);
  assert.equal(h.state().pinching, true, '두 번째 손가락이 닿으면 핀치로 넘어간다');
  assert.equal(h.state().gesture, null, '팬은 접힌다 (화면이 두 좌표를 번갈아 따라가지 않는다)');

  move(h, 300, 150, 71);
  move(h, 260, 120, 72);
  assert.equal(clip.crop.panX, 0, '핀치 중에는 화면 이동이 끼어들지 않는다');
  assert.equal(clip.crop.panY, 0);
  assert.ok(clip.crop.zoom > 1.2, '두 손가락을 벌리면 클립이 확대된다: ' + clip.crop.zoom);

  up(h, 300, 150, 71);
  up(h, 260, 120, 72);
  assert.equal(h.state().pinching, false);
  assert.equal(h.state().pointers, 0);
});

test('PIP 톡 누르기는 그대로 편집 시트를 열고, 핀치로 넘어가면 시트를 열지 않는다', () => {
  const h = loadEditor();

  /* 1) 움직이지 않고 톡 — 편집 시트 */
  down(h, 10, 10, 81);
  up(h, 10, 10, 81);
  assert.equal(h.ui.app.sheet && h.ui.app.sheet.kind, 'pip', '톡 누르면 PIP 편집 시트가 열린다');
  h.ui.closeSheet();

  /* 2) 두 번째 손가락이 닿아 핀치가 되면 한 손가락 탭으로 끝나지 않는다 */
  down(h, 10, 10, 82);
  down(h, 110, 10, 83);
  up(h, 10, 10, 82);
  up(h, 110, 10, 83);
  assert.equal(h.ui.app.sheet, null, '핀치 뒤에는 시트가 열리지 않는다');
  assert.equal(h.SE.history.past.length, 0, '움직이지 않은 핀치는 Undo 단계도 만들지 않는다');
});

test('프리뷰 캔버스는 touch-action:none — iOS Safari 의 기본 줌·스크롤이 제스처에 끼어들지 않는다', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'web', 'css', 'style.css'), 'utf8');
  const block = (sel) => {
    const i = css.indexOf(sel + '{');
    assert.ok(i >= 0, sel + ' 규칙이 없다');
    return css.slice(i, css.indexOf('}', i));
  };
  assert.match(block('#preview'), /touch-action\s*:\s*none/, '#preview 에 touch-action:none 이 필요하다');
  assert.match(block('.preview-wrap'), /touch-action\s*:\s*none/, '.preview-wrap 에도 필요하다 (캔버스 밖 여백)');
});
