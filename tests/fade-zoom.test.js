'use strict';

/* 화면 페이드 인/아웃 · V1 축소(줌 < 1) 단위 테스트 (v23)
   ·
   1) fadeAlpha(clip, local) — 클립 앞 local<fadeIn 이면 alpha = local/fadeIn,
      끝 dur-local<fadeOut 이면 alpha = (dur-local)/fadeOut, 가운데는 1
      (local/render.py 의 FFmpeg fade=t=in/out 과 같은 곡선 · 소리 afade 와도 같은 곡선)
   2) computeCrop — zoom 0.2~8 을 모두 받아 축소(zoom<1)면 dw·dh 가 화면보다 작아지고
      ox·oy 가 화면 가운데(팬 -1~1 이면 그 안 여백)에 놓인다 (FFmpeg pad+crop 과 동일)
   3) state.normalizeClip · normalizeKeyframes — crop.zoom·키프레임 scale 이 0.2 까지 내려간다
   4) drawClipFrame — fadeIn 구간에서는 그린 픽셀의 알파가 작고, 가운데는 1 (캔버스 스텁)

   실행: node --test tests/fade-zoom.test.js
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

/* ---------------------------------------------------------------- 로더 */
function loadModule(file, extra) {
  const code = fs.readFileSync(path.join(__dirname, '..', 'web', 'js', file), 'utf8');
  const sandbox = Object.assign({
    window: {}, console, Date, Math, JSON, Number, String, Array, Object, Set, Map,
    Boolean, parseFloat, parseInt, isFinite, requestAnimationFrame: (fn) => fn(),
  }, extra || {});
  vm.runInNewContext(code, sandbox, { filename: file });
  return sandbox.window;
}

const WIN = loadModule('state.js');
const S = WIN.SE.state;

/* render-core.js 는 document.createElement('canvas') 를 쓰므로 최소 스텁을 준다 */
function makeCtx(record) {
  const ctx = {
    canvas: { width: 1080, height: 1920 },
    _alpha: 1,
    set globalAlpha(v) { this._alpha = v; if (record) record.push(v); },
    get globalAlpha() { return this._alpha; },
    filter: 'none',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    globalCompositeOperation: 'source-over',
    save() {}, restore() {}, translate() {}, scale() {}, setTransform() {},
    clearRect() {}, fillRect() {}, strokeRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
    arcTo() {}, arc() {}, closePath() {}, fill() {}, stroke() {}, clip() {}, rect() {},
    setLineDash() {},
    fillText() {}, strokeText() {}, measureText: () => ({ width: 10 }),
    createRadialGradient: () => ({ addColorStop() {} }),
    createLinearGradient: () => ({ addColorStop() {} }),
    createPattern: () => null,
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    putImageData() {},
    drawImage(...args) { if (record) record.push({ draw: args.slice(1).map(n => Math.round(n)) }); },
  };
  return ctx;
}

const doc = {
  createElement: () => ({ width: 0, height: 0, getContext: () => makeCtx(), tagName: 'CANVAS' }),
};
/* window 하나를 state.js·render-core.js 가 함께 쓴다 (SE.state 가 보이도록) */
const W = Object.assign({}, WIN, { document: doc });
const WIN2 = loadModule('render-core.js', { window: W });
const R = WIN2.SE.render;

function clip(over) {
  return Object.assign(S.createClip({
    kind: 'video', mediaId: 'm1', name: 'a.mp4', width: 1920, height: 1080,
    sourceDuration: 10, start: 0, end: 4,
  }), over || {});
}

/* ---------------------------------------------------------------- 1) fadeAlpha */
test('fadeAlpha — 페이드 인은 앞에서 0→1, 가운데는 1', () => {
  const c = clip({ fadeIn: 1.0, fadeOut: 0 });
  assert.equal(R.fadeAlpha(c, 0), 0);
  assert.equal(R.fadeAlpha(c, 0.25), 0.25);
  assert.equal(R.fadeAlpha(c, 0.5), 0.5);
  assert.equal(R.fadeAlpha(c, 1.0), 1);
  assert.equal(R.fadeAlpha(c, 2.5), 1);
  assert.equal(R.fadeAlpha(c, 4), 1);
});

test('fadeAlpha — 페이드 아웃은 끝에서 1→0', () => {
  const c = clip({ fadeIn: 0, fadeOut: 2 });
  assert.equal(R.fadeAlpha(c, 0), 1);
  assert.equal(R.fadeAlpha(c, 2), 1);
  assert.equal(R.fadeAlpha(c, 3), 0.5);
  assert.equal(R.fadeAlpha(c, 3.5), 0.25);
  assert.equal(R.fadeAlpha(c, 4), 0);
});

test('fadeAlpha — 둘 다 있으면 겹치는 구간에서 더 어두운 쪽(곱/최소)을 따른다', () => {
  const c = clip({ fadeIn: 3, fadeOut: 3 });
  /* 1초: 인 1/3, 아웃은 아직 1 → 1/3 */
  assert.ok(Math.abs(R.fadeAlpha(c, 1) - 1 / 3) < 1e-9);
  /* 2초(가운데): 인 2/3, 아웃 2/3 → 2/3 */
  assert.ok(Math.abs(R.fadeAlpha(c, 2) - 2 / 3) < 1e-9);
  /* 3초: 인 1, 아웃 1/3 → 1/3 */
  assert.ok(Math.abs(R.fadeAlpha(c, 3) - 1 / 3) < 1e-9);
});

test('fadeAlpha — 페이드가 없으면 늘 1 (기존 클립 결과 불변)', () => {
  const c = clip();
  for (const t of [0, 0.01, 1, 3.99, 4]) assert.equal(R.fadeAlpha(c, t), 1);
});

test('fadeAlpha — 클립보다 긴 페이드는 클립 길이로 잘린다', () => {
  const c = clip({ fadeIn: 5, fadeOut: 5 });   /* 4초 클립 */
  assert.equal(R.fadeAlpha(c, 0), 0);
  assert.ok(Math.abs(R.fadeAlpha(c, 2) - 0.5) < 1e-9);
  assert.equal(R.fadeAlpha(c, 4), 0);
});

/* ---------------------------------------------------------------- 2) computeCrop */
test('computeCrop — 줌 1 미만이면 화면보다 작게 줄고 가운데에 놓인다', () => {
  const vw = 720, vh = 1280, ow = 1080, oh = 1920;   /* 세로 영상 → 세로 화면 */
  const c = R.computeCrop(vw, vh, ow, oh, 0.5, 0, 0);
  assert.equal(c.dw, 540);            /* 720 * 1.5 * 0.5 */
  assert.equal(c.dh, 960);
  assert.ok(c.dw < ow && c.dh < oh, '축소인데 화면보다 크다');
  assert.equal(c.ox, Math.round((ow - c.dw) / 2));
  assert.equal(c.oy, Math.round((oh - c.dh) / 2));
});

test('computeCrop — 축소 상태에서 팬 -1/0/1 은 화면 안 여백 안에서만 움직인다', () => {
  const vw = 720, vh = 1280, ow = 1080, oh = 1920;
  const c0 = R.computeCrop(vw, vh, ow, oh, 0.5, 0, 0);
  const restX = (ow - c0.dw) / 2;
  const left = R.computeCrop(vw, vh, ow, oh, 0.5, -1, 0);
  const right = R.computeCrop(vw, vh, ow, oh, 0.5, 1, 0);
  assert.equal(left.ox, 0, '왼쪽 끝에 붙는다');
  assert.equal(right.ox, ow - c0.dw, '오른쪽 끝에 붙는다');
  assert.ok(left.ox < c0.ox && c0.ox < right.ox, '중앙이 그 사이');
  assert.ok(Math.abs(c0.ox - restX) <= 1);
});

test('computeCrop — 줌 1 이상은 종전과 같은 크롭 (회귀)', () => {
  const vw = 1920, vh = 1080, ow = 1080, oh = 1920;   /* 가로 영상 → 세로 화면 */
  const c = R.computeCrop(vw, vh, ow, oh, 1.15, 0.2, 0);
  /* base = max(1080/1920, 1920/1080) = 1.7778 → dw = 1920*1.7778*1.15 */
  assert.equal(c.dw, Math.round(1920 * (1920 / 1080) * 1.15 / 2) * 2);
  assert.ok(c.dw > ow);
  assert.equal(c.oy, Math.round((oh - c.dh) / 2));
  assert.equal(c.cx, Math.max(0, -c.ox));
});

test('computeCrop — 줌 0.2(최소)·4(최대) 로 제한된다', () => {
  const vw = 1080, vh = 1920, ow = 1080, oh = 1920;
  const lo = R.computeCrop(vw, vh, ow, oh, 0.01, 0, 0);
  const hi = R.computeCrop(vw, vh, ow, oh, 99, 0, 0);
  assert.equal(lo.dw, R.computeCrop(vw, vh, ow, oh, 0.2, 0, 0).dw);
  assert.equal(hi.dw, R.computeCrop(vw, vh, ow, oh, 4, 0, 0).dw);
});

test('clipRect — 축소 클립의 화면 사각형이 그려지는 자리와 같다', () => {
  const src = { tagName: 'IMG', naturalWidth: 720, naturalHeight: 1280 };
  const c = clip({ crop: { zoom: 0.5, panX: 0, panY: 0 } });
  const r = R.clipRect(c, 1080, 1920, 0, src);
  const crop = R.computeCrop(720, 1280, 1080, 1920, 0.5, 0, 0);
  assert.deepEqual([r.x, r.y, r.w, r.h], [crop.ox, crop.oy, crop.dw, crop.dh]);
});

/* ---------------------------------------------------------------- 3) state 범위 */
test('state — crop.zoom 은 0.2~4 를 받는다 (1 아래 허용)', () => {
  const c = S.normalizeClip({ kind: 'video', mediaId: 'm', sourceDuration: 5, start: 0, end: 3, crop: { zoom: 0.25, panX: 0, panY: 0 } });
  assert.equal(c.crop.zoom, 0.25);
  const lo = S.normalizeClip({ kind: 'video', mediaId: 'm', sourceDuration: 5, start: 0, end: 3, crop: { zoom: 0.01 } });
  assert.equal(lo.crop.zoom, 0.2);
});

test('state — 키프레임 scale 도 0.2~4 를 받는다', () => {
  const list = S.normalizeKeyframes([{ t: 0, x: 0, y: 0, scale: 0.3, opacity: 1 }], 4);
  assert.equal(list[0].scale, 0.3);
  const lo = S.normalizeKeyframes([{ t: 0, scale: 0.05 }], 4);
  assert.equal(lo[0].scale, 0.2);
  const hi = S.normalizeKeyframes([{ t: 0, scale: 9 }], 4);
  assert.equal(hi[0].scale, 4);
});

/* ---------------------------------------------------------------- 4) drawClipFrame */
test('drawClipFrame — 페이드 인 구간의 알파가 시간에 따라 커진다', () => {
  const c = clip({ fadeIn: 1, fadeOut: 0 });
  const src = { tagName: 'IMG', naturalWidth: 1920, naturalHeight: 1080 };
  const seen = [];
  for (const t of [0, 0.25, 0.5, 1, 2]) {
    const rec = [];
    const ctx = makeCtx(rec);
    R.drawClipFrame(ctx, { clips: [c] }, c, src, 1080, 1920, t);
    seen.push(+rec[0].toFixed(3));
  }
  assert.deepEqual(seen, [0, 0.25, 0.5, 1, 1]);
});

test('drawClipFrame — 축소 클립은 화면보다 작은 사각형에 그린다', () => {
  const c = clip({ crop: { zoom: 0.4, panX: 0, panY: 0 } });
  const src = { tagName: 'IMG', naturalWidth: 720, naturalHeight: 1280 };
  const rec = [];
  R.drawClipFrame(makeCtx(rec), { clips: [c] }, c, src, 1080, 1920, 0);
  const draw = rec.find(x => x && x.draw);
  assert.ok(draw, 'drawImage 가 호출되지 않았다');
  const [sx, sy, sw, sh, dx, dy, dw, dh] = draw.draw;
  assert.deepEqual([sx, sy, sw, sh], [0, 0, 720, 1280]);
  assert.ok(dw < 1080 || dh < 1920, '축소인데 화면보다 크다');
  assert.ok(dx >= 0 && dy >= 0, '화면 밖(음수)에 그렸다');
});

test('drawClipFrame — 내보내기용 그리기에는 선택 바운딩 박스가 없다 (픽셀 3회만)', () => {
  /* 바운딩 박스는 DOM(.pv-sel) 오버레이라 캔버스에는 아무 것도 더 그리지 않는다:
     배경 채우기는 drawFrame 몫이고 drawClipFrame 은 drawImage 한 번만 쓴다 */
  const c = clip();
  const src = { tagName: 'IMG', naturalWidth: 1920, naturalHeight: 1080 };
  const rec = [];
  R.drawClipFrame(makeCtx(rec), { clips: [c] }, c, src, 1080, 1920, 1);
  assert.equal(rec.filter(x => x && x.draw).length, 1);
});
