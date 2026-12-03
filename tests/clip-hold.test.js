'use strict';

/* 클립 경계 프레임 홀드 회귀 테스트 (v39)
   · 다음 클립의 <video> 가 seeking 이거나 readyState < 2 인 동안 render.drawFrame 이
     미완성 프레임/플레이스홀더 대신 직전에 정상으로 그린 프레임(오프스크린 홀드)을 유지한다
   · readyState >= 2 && !seeking 으로 정상 그린 프레임만 홀드에 담긴다
   · 프로젝트가 비었거나 해상도/비율이 바뀌면 홀드가 버려진다
   · 전환(fade/dissolve) 구간에서도 준비되지 않은 쪽은 그리지 않고 홀드를 쓴다

   실행: node --test tests/clip-hold.test.js
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

/* ---------------------------------------------------------------- 캔버스 스텁 */
let seq = 0;

function makeCtx(canvas) {
  const ctx = {
    canvas,
    paints: [],
    globalAlpha: 1,
    filter: 'none',
    globalCompositeOperation: 'source-over',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'top',
    save() {}, restore() {}, translate() {}, scale() {}, setTransform() {},
    clearRect() { canvas.blank = true; },
    fillRect() { canvas.blank = false; },
    strokeRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, arcTo() {}, arc() {},
    closePath() {}, fill() {}, stroke() {}, clip() {}, rect() {}, setLineDash() {},
    fillText() { canvas.blank = false; }, strokeText() {},
    measureText: () => ({ width: 10 }),
    createRadialGradient: () => ({ addColorStop() {} }),
    createLinearGradient: () => ({ addColorStop() {} }),
    createPattern: () => null,
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    putImageData() {},
    drawImage(src) {
      canvas.blank = false;
      ctx.paints.push({ src, fromCanvas: src && src.tagName === 'CANVAS' ? src.id : null });
      canvas.paints.push(ctx.paints[ctx.paints.length - 1]);
    },
  };
  return ctx;
}

class FakeCanvas {
  constructor() {
    this.id = 'cv' + (++seq);
    this.tagName = 'CANVAS';
    this.width = 300;
    this.height = 150;
    this.blank = true;
    this.paints = [];
    this._ctx = null;
  }
  getContext() {
    if (!this._ctx) this._ctx = makeCtx(this);
    return this._ctx;
  }
}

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

const created = [];
const doc = {
  createElement(tag) {
    const c = new FakeCanvas(tag);
    created.push(c);
    return c;
  },
};
const W = Object.assign({}, WIN, { document: doc });
const R = loadModule('render-core.js', { window: W }).SE.render;

/* ---------------------------------------------------------------- 도우미 */
function video(over) {
  return Object.assign({ tagName: 'VIDEO', readyState: 4, seeking: false, videoWidth: 1080, videoHeight: 1920 }, over || {});
}

function twoClipProject(transition) {
  const p = S.createProject();
  p.clips.push(S.normalizeClip({
    id: 'A', kind: 'video', mediaId: 'm1', name: 'a.mp4',
    sourceDuration: 10, start: 0, end: 2,
    transition: transition || { type: 'none', duration: 0.4 },
  }));
  p.clips.push(S.normalizeClip({
    id: 'B', kind: 'video', mediaId: 'm2', name: 'b.mp4',
    sourceDuration: 10, start: 0, end: 2,
  }));
  return p;
}

function preview(w, h) {
  const canvas = new FakeCanvas();
  canvas.width = w || 1080;
  canvas.height = h || 1920;
  return canvas;
}

/* 한 프레임 그리고, 이번 프레임에서 실제로 그려진 '미디어' 와 '캔버스(홀드)' 목록을 돌려준다 */
function draw(canvas, project, t, sources, opts) {
  canvas.paints.length = 0;
  const map = R.drawFrame(canvas.getContext('2d'), project, t,
    Object.assign({ getSource: (clip) => sources[clip.mediaId] || null }, opts || {}));
  const media = canvas.paints.filter(p => p.fromCanvas === null).map(p => p.src);
  const canvases = canvas.paints.filter(p => p.fromCanvas !== null).map(p => p.src);
  return { map, media, canvases };
}

const isHold = (canvas, list) => list.some(c => c === created[0]);

/* ---------------------------------------------------------------- 1) 정상 프레임만 홀드 */
test('readyState>=2 && !seeking 프레임만 홀드에 담긴다', () => {
  const p = twoClipProject();
  const a = video();
  const b = video();
  const src = { m1: a, m2: b };
  const cv = preview();

  R.resetHold();
  assert.equal(R.holdInfo().valid, false);

  /* 아직 준비 전(readyState 1) — 그리지 않고, 홀드도 비어 있다 */
  a.readyState = 1;
  let out = draw(cv, p, 0.2, src);
  assert.deepEqual(out.media, [], '준비 안 된 <video> 는 그리지 않는다');
  assert.equal(R.holdInfo().valid, false, '준비 안 된 프레임은 홀드에 담지 않는다');
  assert.equal(out.map.clip.id, 'A');

  /* 정상 프레임 — 그리고 홀드에 담긴다 */
  a.readyState = 4;
  out = draw(cv, p, 0.5, src);
  assert.deepEqual(out.media, [a]);
  const info = R.holdInfo();
  assert.equal(info.valid, true, '정상 프레임은 홀드에 담긴다');
  assert.deepEqual([info.width, info.height], [1080, 1920]);

  /* seeking 중 — 미완성 프레임 대신 직전 유효 프레임(홀드 캔버스)을 그린다 */
  a.seeking = true;
  out = draw(cv, p, 1.0, src);
  assert.deepEqual(out.media, [], 'seeking 중인 <video> 는 그리지 않는다');
  assert.ok(isHold(cv, out.canvases), '직전 유효 프레임을 그린다');
  assert.equal(out.canvases.length, 1);

  /* seek 가 끝났지만 readyState 가 1 이면 여전히 홀드 */
  a.seeking = false;
  a.readyState = 1;
  out = draw(cv, p, 1.2, src);
  assert.deepEqual(out.media, []);
  assert.ok(isHold(cv, out.canvases), 'readyState<2 도 홀드');
});

test('경계를 넘어 다음 클립이 준비될 때까지 직전 클립 프레임을 유지한다', () => {
  const p = twoClipProject();
  const a = video();
  const b = video({ readyState: 1 });     /* 새로 붙은 <video> — 아직 디코딩 전 */
  const src = { m1: a, m2: b };
  const cv = preview();

  R.resetHold();
  let out = draw(cv, p, 1.9, src);
  assert.deepEqual(out.media, [a]);

  /* 경계 통과 — 다음 클립이 준비 전: 배경/플레이스홀더 대신 A 의 마지막 프레임 */
  out = draw(cv, p, 2.05, src);
  assert.equal(out.map.clip.id, 'B');
  assert.deepEqual(out.media, [], 'B 의 미완성 프레임을 그리지 않는다');
  assert.ok(isHold(cv, out.canvases), 'A 의 유효 프레임을 유지한다');

  /* B 가 디코딩되면 그때부터 B 를 그린다 */
  b.readyState = 2;
  out = draw(cv, p, 2.1, src);
  assert.deepEqual(out.media, [b], '준비되면 다음 클립을 그린다');
  assert.deepEqual(out.canvases, [], '이제 홀드를 쓰지 않는다');
});

test('분할 직후(같은 <video> 를 띄우는 순간)에도 검정 화면이 없다', () => {
  const p = S.createProject();
  p.clips.push(S.normalizeClip({ id: 'C', kind: 'video', mediaId: 'm1', sourceDuration: 10, start: 0, end: 3 }));
  const a = video();
  const cv = preview();
  R.resetHold();
  draw(cv, p, 1.0, { m1: a });

  /* seek 직후 — seeking 이 풀릴 때까지는 홀드 프레임 */
  a.seeking = true;
  const out = draw(cv, p, 2.5, { m1: a });
  assert.deepEqual(out.media, []);
  assert.ok(isHold(cv, out.canvases));
});

/* ---------------------------------------------------------------- 2) 초기화 */
test('빈 프로젝트(!map.clip) 는 홀드를 버리고 플레이스홀더를 그린다', () => {
  const p = twoClipProject();
  const a = video();
  const cv = preview();
  R.resetHold();
  draw(cv, p, 0.5, { m1: a, m2: video() });
  assert.equal(R.holdInfo().valid, true);

  const empty = S.createProject();
  const out = draw(cv, empty, 0, {});
  assert.equal(out.map.clip, null);
  assert.equal(R.holdInfo().valid, false, '빈 프로젝트면 홀드를 버린다');

  /* 홀드가 없으니 준비 안 된 클립에서 예전 프레임이 새어 나오지 않는다 */
  const cv2 = preview();
  a.readyState = 1;
  const out2 = draw(cv2, p, 0.5, { m1: a, m2: video() });
  assert.deepEqual(out2.media, []);
  assert.equal(out2.canvases.length, 0, '이전 프로젝트의 프레임을 그리지 않는다');
});

test('해상도·비율이 바뀌면 홀드를 버린다', () => {
  const p = twoClipProject();
  const a = video();
  const src = { m1: a, m2: video() };
  const cv = preview(1080, 1920);
  R.resetHold();
  draw(cv, p, 0.5, src);
  assert.deepEqual([R.holdInfo().width, R.holdInfo().height], [1080, 1920]);

  /* 다른 프로젝트(해상도 변경) — 정상 프레임을 그리면 새 크기로 홀드가 다시 잡힌다 */
  S.applyAspect(p, '16:9');
  const cv16 = preview(p.output.width, p.output.height);
  a.readyState = 1;
  let out = draw(cv16, p, 0.3, src);
  assert.equal(out.canvases.length, 0, '다른 해상도의 홀드를 그리지 않는다');
  a.readyState = 4;
  out = draw(cv16, p, 0.4, src);
  assert.deepEqual([R.holdInfo().width, R.holdInfo().height], [p.output.width, p.output.height]);
});

test('다른 프로젝트의 홀드는 쓰지 않는다', () => {
  const p1 = twoClipProject();
  const p2 = twoClipProject();
  const a = video();
  const src = { m1: a, m2: video() };
  const cv = preview();
  R.resetHold();
  draw(cv, p1, 0.5, src);
  assert.equal(R.holdInfo().valid, true);

  a.readyState = 1;
  const out = draw(cv, p2, 0.5, src);
  assert.equal(out.canvases.length, 0, '프로젝트가 다르면 홀드를 쓰지 않는다');
});

/* ---------------------------------------------------------------- 3) 전환 구간 */
test('전환 구간 — 준비 안 된 들어오는 클립은 그리지 않고 나가는 클립 프레임을 지킨다', () => {
  const p = twoClipProject({ type: 'dissolve', duration: 0.6 });
  const a = video();
  const b = video({ readyState: 1 });
  const src = { m1: a, m2: b };
  const cv = preview();
  R.resetHold();

  /* 전환 전 — A 를 정상으로 그려 홀드를 만들어 둔다 */
  draw(cv, p, 1.0, src);
  assert.equal(R.holdInfo().valid, true);

  /* 전환 중 B 가 준비 전 — B 픽셀을 섞지 않는다 (검정/깨진 프레임 방지) */
  const out = draw(cv, p, 1.9, src, {});
  assert.equal(out.map.clip.id, 'A');
  assert.ok(out.map.transition && out.map.transition.type === 'dissolve');
  assert.deepEqual(out.media, [a], 'A 만 그린다');

  /* fade 도 같다 — 준비 안 된 B 는 검정으로 넘어가지 않고 A 프레임을 유지 */
  const p2 = twoClipProject({ type: 'fade', duration: 0.6 });
  const cv2 = preview();
  R.resetHold();
  draw(cv2, p2, 1.0, src);
  const out2 = draw(cv2, p2, 1.95, src);
  assert.equal(out2.map.transition.type, 'fade');
  assert.ok(out2.media.length <= 1, '준비 안 된 클립은 그리지 않는다');
});

/* ---------------------------------------------------------------- 4) 내보내기 경로 */
test('이미지 클립과 freeze 는 늘 그릴 수 있다 (sourceDrawable)', () => {
  const img = { tagName: 'IMG', naturalWidth: 1080, naturalHeight: 1920 };
  assert.equal(R.sourceDrawable(img), true);
  assert.equal(R.sourceDrawable(video()), true);
  assert.equal(R.sourceDrawable(video({ readyState: 1 })), false);
  assert.equal(R.sourceDrawable(video({ seeking: true })), false);
  assert.equal(R.sourceDrawable(null), false);
});
