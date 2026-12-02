'use strict';

/* bindPreview 1회 바인딩 가드 회귀 테스트 (v35)

   bindPreview() 는 프리뷰 캔버스에 포인터·휠 리스너를, document·window 에 제스처 추적 리스너를 붙인다.
   초기화 경로가 한 번 더 돌면 같은 리스너가 두 벌 붙어 한 번의 터치가 두 번 처리되고,
   핀치·제스처 상태가 서로를 덮어써 프리뷰가 떨린다.
   → 두 번째 호출은 아무것도 붙이지 않고, bindPreview.reset() 뒤에만 다시 붙는다.

   실행: node --test tests/bindpreview-guard.test.js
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
    this.children = [];
    this.parentNode = null;
    this.classList = {
      _set: new Set(String(cls || '').split(' ').filter(Boolean)),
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
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return this.attrs[k]; }
  removeAttribute(k) { delete this.attrs[k]; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 400, bottom: 225, width: 400, height: 225 }; }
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
  doc.getElementById = (id) => {
    if (!map.has(id)) map.set(id, new FakeEl(id, ''));
    return map.get(id);
  };
  doc.querySelector = () => null;
  doc.querySelectorAll = () => [];
  doc.createElement = () => new FakeEl('', '');
  doc.documentElement = new FakeEl('', 'html');
  doc.body = new FakeEl('', 'body');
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
    requestAnimationFrame: () => 0,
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
  SE.render = { drawFrame() {}, layoutSubtitle: () => ({ box: { x: 0, y: 0, w: 1, h: 1 } }), pipRect: () => null };
  SE.library = { get: () => null, list: () => [] };
  SE.media = null;
  SE.storage = null;

  run('ui.js');

  const ui = SE.ui;
  const canvas = doc.getElementById('preview');
  const wrap = doc.getElementById('previewWrap');
  canvas.width = 400;
  canvas.height = 225;
  ui.bindPreview();                    /* 제품 초기화 경로와 같은 1회 호출 */

  const counts = () => ({
    canvasDown: (canvas.handlers.pointerdown || []).length,
    canvasWheel: (canvas.handlers.wheel || []).length,
    docMove: (doc.handlers.pointermove || []).length,
    docUp: (doc.handlers.pointerup || []).length,
    wrapDrag: (wrap.handlers.dragover || []).length,
  });
  return { SE, ui, doc, canvas, wrap, counts };
}

/* ================================================================ 테스트 */
test('bindPreview 는 처음 한 번만 리스너를 붙인다', () => {
  const h = loadEditor();
  const c = h.counts();
  assert.equal(c.canvasDown, 1, '프리뷰 pointerdown 리스너는 하나');
  assert.equal(c.docMove, 1, 'document pointermove 리스너는 하나');
  assert.equal(c.docUp, 1, 'document pointerup 리스너는 하나');
  assert.ok(c.canvasWheel >= 1, '휠(확대/축소) 리스너가 붙는다');
});

test('bindPreview 를 다시 불러도 리스너가 늘지 않는다', () => {
  const h = loadEditor();
  const before = h.counts();

  h.ui.bindPreview();
  h.ui.bindPreview();

  assert.deepEqual(h.counts(), before, '두 번째·세 번째 호출은 아무것도 붙이지 않는다');
});

test('bindPreview.reset() 뒤에는 다시 바인딩된다', () => {
  const h = loadEditor();
  const before = h.counts();

  h.ui.bindPreview.reset();
  assert.equal(typeof h.ui.bindPreview.reset, 'function', '테스트·재초기화용 reset 이 노출된다');
  h.ui.bindPreview();

  const after = h.counts();
  assert.equal(after.canvasDown, before.canvasDown + 1, 'reset 뒤 한 번 더 붙는다');
  assert.equal(after.docMove, before.docMove + 1);
  assert.equal(after.docUp, before.docUp + 1);
});
