'use strict';

/* v69 기능 테스트 공용 로더 — 여러 web/js 파일을 한 window 에 차례로 싣는다. */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const JS = path.join(__dirname, '..', 'web', 'js');

function loadWeb(files, extra) {
  const win = Object.assign({}, extra && extra.window);
  const sandbox = Object.assign({
    window: win, console, Date, Math, JSON, Number, String, Array, Object, Set, Map,
    Boolean, parseFloat, parseInt, isFinite, Promise, Uint8Array, Uint8ClampedArray,
    Float32Array, Int16Array, Uint32Array, DataView, ArrayBuffer, TextEncoder, TextDecoder,
    setTimeout, clearTimeout, RegExp, Error, Symbol, Infinity, NaN,
    requestAnimationFrame: (fn) => fn(),
  }, extra || {});
  sandbox.window = win;
  for (const k of Object.keys(extra || {})) if (k !== 'window') win[k] = extra[k];
  const ctx = vm.createContext(sandbox);
  for (const f of files) {
    const code = fs.readFileSync(path.join(JS, f), 'utf8');
    vm.runInContext(code, ctx, { filename: f });
  }
  return win.SE;
}

/* 글자 하나 = 10px 로 재는 캔버스 스텁. 그린 글을 calls 에 남긴다. */
function makeCtx(calls) {
  const rec = calls || [];
  return {
    calls: rec,
    canvas: { width: 1080, height: 1920 },
    globalAlpha: 1, filter: 'none', font: '', fillStyle: '#000', strokeStyle: '#000',
    textAlign: 'center', textBaseline: 'middle', lineWidth: 1,
    save() { rec.push({ op: 'save' }); }, restore() { rec.push({ op: 'restore' }); },
    translate() {}, scale() {}, setTransform() {}, rotate() {},
    clearRect() {}, fillRect(...a) { rec.push({ op: 'fillRect', a, style: this.fillStyle }); }, strokeRect() {},
    beginPath() {}, moveTo() {}, lineTo() {}, arcTo() {}, arc() {}, closePath() {},
    fill() { rec.push({ op: 'fill', style: this.fillStyle }); }, stroke() {}, clip() {}, rect() {},
    setLineDash() {}, drawImage() {},
    fillText(text, x, y) { rec.push({ op: 'fillText', text, x, y, style: this.fillStyle, align: this.textAlign }); },
    strokeText(text, x, y) { rec.push({ op: 'strokeText', text, x, y }); },
    measureText: (t) => ({ width: String(t).length * 10 }),
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    putImageData() {},
  };
}

function fakeStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
  };
}

/* vm 안에서 만든 배열·객체는 다른 realm 이라 deepStrictEqual 이 실패한다 — JSON 으로 옮겨 비교 */
function plain(x) { return x === undefined ? x : JSON.parse(JSON.stringify(x)); }

module.exports = { loadWeb, makeCtx, fakeStorage, plain, JS };
