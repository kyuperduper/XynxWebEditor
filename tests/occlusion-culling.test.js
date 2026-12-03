'use strict';

/* 오클루전 컬링 (v51) 회귀 테스트
   왜: V1 위에 화면 전체를 불투명하게 덮는 V2 레이어가 있으면, 그 아래 V1·하위 레이어는
   화면에 보이지 않는다. 그런데도 매 프레임 drawImage 하고 <video> 디코더를 함께 돌리면
   발열·버벅임만 늘어난다. 그래서 '위 레이어가 아래를 완전히 가리는가'를 판정해
   그리기·디코딩을 건너뛴다.

   확인 항목
   1) layerOpaqueCover — 화면 전체를 불투명하게 덮는 조건(불투명도·페이드·크롬·블렌드·모양·회전·줌·위치)
   2) opaqueCoverIndex — 가장 위쪽 덮음 레이어를 고르고, 지금 그릴 수 없는 레이어는 건너뛴다
   3) occlusionAt — skipV1 · 가려진 하위 레이어 목록
   4) drawFrame — 덮이면 V1 drawImage 를 건너뛰고 홀드 프레임을 버린다 / 덮지 않으면 그대로 그린다
   5) drawFrame — 덮는 레이어의 원본이 없거나 준비 전이면 V1 을 계속 그린다 (검은 화면 방지)
   6) 보간 품질 — 재생 중 'low', 일시정지·내보내기 'high'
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
const R = loadModule('render-core.js', { window: Object.assign({}, WIN, { document: doc }) }).SE.render;

/* ---------------------------------------------------------------- 도우미 */
const W = 1080;
const H = 1920;

function video(over) {
  return Object.assign({ tagName: 'VIDEO', readyState: 4, seeking: false, videoWidth: 1080, videoHeight: 1920 }, over || {});
}
function image(over) {
  return Object.assign({ tagName: 'IMG', naturalWidth: 1080, naturalHeight: 1920 }, over || {});
}

function layerItem(over) {
  return S.normalizeLayerItem(Object.assign({
    id: 'L1', kind: 'image', mediaId: 'm2', name: 'p.png',
    tlStart: 0, start: 0, end: 4, x: 0.5, y: 0.5, scale: 1,
    width: 1080, height: 1920,
  }, over || {}));
}

/* 아직 project 모델에 없는 확장 필드(블렌드·모서리·회전·마스크)까지 확인할 때 쓰는 날것 레이어 */
function rawItem(over) {
  return Object.assign({
    id: 'L1', kind: 'image', mediaId: 'm2', name: 'p.png',
    width: 1080, height: 1920, x: 0.5, y: 0.5, scale: 1, opacity: 1,
    crop: { zoom: 1, panX: 0, panY: 0 },
  }, over || {});
}

function layer(item, track, local) {
  return { track: track || { hidden: false }, item, local: local === undefined ? 0 : local };
}

function projectWithLayer(layerOver, clipOver) {
  const p = S.createProject();
  p.clips.push(S.normalizeClip(Object.assign({
    id: 'C1', kind: 'video', mediaId: 'm1', name: 'a.mp4',
    sourceDuration: 10, start: 0, end: 4, width: 1080, height: 1920,
  }, clipOver || {})));
  S.syncTracks(p);
  const v2 = S.addTrack(p, 'video');
  const item = layerItem(Object.assign({ trackId: v2.id }, layerOver || {}));
  v2.items.push(item);
  S.syncTracks(p);
  return { project: p, item, track: v2 };
}

function preview(w, h) {
  const canvas = new FakeCanvas();
  canvas.width = w || W;
  canvas.height = h || H;
  return canvas;
}

function draw(canvas, project, t, sources, opts) {
  canvas.paints.length = 0;
  const map = R.drawFrame(canvas.getContext('2d'), project, t,
    Object.assign({ getSource: (clip) => sources[clip && clip.mediaId] || null }, opts || {}));
  const media = canvas.paints.filter(p => p.fromCanvas === null).map(p => p.src);
  const canvases = canvas.paints.filter(p => p.fromCanvas !== null).map(p => p.src);
  return { map, media, canvases };
}

/* ---------------------------------------------------------------- 1) 판정 규칙 */
test('1) 화면 전체를 불투명하게 덮는 레이어만 덮는다', () => {
  const item = layerItem();
  assert.equal(R.layerOpaqueCover(layer(item), W, H, { w: 1080, h: 1920 }), true, '가운데 scale 1 · 불투명 · 페이드 없음');

  assert.equal(R.layerOpaqueCover(layer(layerItem({ opacity: 0.6 })), W, H, { w: 1080, h: 1920 }), false, '반투명');
  assert.equal(R.layerOpaqueCover(layer(layerItem({ fadeIn: 1 }), null, 0.3), W, H, { w: 1080, h: 1920 }), false, '페이드 인 중');
  assert.equal(R.layerOpaqueCover(layer(layerItem({ fadeOut: 1 }), null, 3.8), W, H, { w: 1080, h: 1920 }), false, '페이드 아웃 중');
  assert.equal(R.layerOpaqueCover(layer(layerItem({ fadeIn: 1 }), null, 2), W, H, { w: 1080, h: 1920 }), true, '페이드가 끝나면 덮는다');
  assert.equal(R.layerOpaqueCover(layer(layerItem({ chroma: { enabled: true, color: '#00ff00', similarity: 0.3, blend: 0.1 } })), W, H, { w: 1080, h: 1920 }), false, '크로마키');
  assert.equal(R.layerOpaqueCover(layer(layerItem({ bgRemove: { enabled: true, mode: 'blur' } })), W, H, { w: 1080, h: 1920 }), false, '누끼(마스크)');
  assert.equal(R.layerOpaqueCover(layer(layerItem({ visual: { effect: 'shake', intensity: 1 } })), W, H, { w: 1080, h: 1920 }), false, '흔들림');
  assert.equal(R.layerOpaqueCover(layer(rawItem({ blendMode: 'multiply' })), W, H, { w: 1080, h: 1920 }), false, '블렌드 모드');
  assert.equal(R.layerOpaqueCover(layer(rawItem({ blendMode: 'normal' })), W, H, { w: 1080, h: 1920 }), true, '기본 블렌드');
  assert.equal(R.layerOpaqueCover(layer(rawItem({ cornerRadius: 24 })), W, H, { w: 1080, h: 1920 }), false, '모서리 둥글기');
  assert.equal(R.layerOpaqueCover(layer(rawItem({ mask: { enabled: true, shape: 'circle' } })), W, H, { w: 1080, h: 1920 }), false, '원형 마스크');
  assert.equal(R.layerOpaqueCover(layer(rawItem({ rotation: 5 })), W, H, { w: 1080, h: 1920 }), false, '회전');
  assert.equal(R.layerOpaqueCover(layer(layerItem({ scale: 0.8 })), W, H, { w: 1080, h: 1920 }), false, '작게 배치(여백)');
  assert.equal(R.layerOpaqueCover(layer(layerItem({ x: 0.6 })), W, H, { w: 1080, h: 1920 }), false, '오른쪽으로 치우침');
  assert.equal(R.layerOpaqueCover(layer(layerItem({ crop: { zoom: 0.5, panX: 0, panY: 0 } })), W, H, { w: 1080, h: 1920 }), false, '크롭 축소(화면보다 작게)');
  assert.equal(R.layerOpaqueCover(layer(layerItem(), { hidden: true }), W, H, { w: 1080, h: 1920 }), false, '숨긴 트랙');
  assert.equal(R.layerOpaqueCover(layer(layerItem({ mediaId: '' })), W, H, { w: 1080, h: 1920 }), false, '미디어 없음');
});

test('1b) 원본 비율을 모르면 덮는다고 단정하지 않는다', () => {
  const item = layerItem({ width: 0, height: 0 });
  assert.equal(R.layerOpaqueCover(layer(item), W, H, null), false, '메타 없음 → 판단 보류');
  assert.equal(R.layerOpaqueCover(layer(item), W, H, { w: 1080, h: 1920 }), true, '실제 프레임 크기를 알면 판단한다');
  assert.equal(R.layerOpaqueCover(layer(item), W, H, { w: 1920, h: 1080 }), false, '가로 원본은 세로 화면을 못 덮는다');
});

/* ---------------------------------------------------------------- 2) 위쪽 우선 */
test('2) opaqueCoverIndex — 가장 위쪽의 덮음 레이어를 고르고, 그릴 수 없는 레이어는 건너뛴다', () => {
  const a = layer(layerItem({ id: 'A', mediaId: 'ma', scale: 0.6 }));
  const b = layer(layerItem({ id: 'B', mediaId: 'mb' }));
  const c = layer(layerItem({ id: 'C', mediaId: 'mc', opacity: 0.5 }), null, 0);
  assert.equal(R.opaqueCoverIndex([a, b, c], W, H, null), 1, 'B(아래에서 두 번째)가 덮고 C 는 반투명');
  assert.equal(R.opaqueCoverIndex([a, c], W, H, null), -1, '덮는 레이어 없음');
  assert.equal(R.opaqueCoverIndex([a, b], W, H, (l) => (l.item.id === 'B' ? false : null)), -1, '그릴 수 없는 B 는 덮지 않는다');
  assert.equal(R.opaqueCoverIndex([a, b], W, H, (l) => ({ w: l.item.id === 'B' ? 1920 : 1080, h: l.item.id === 'B' ? 1080 : 1920 })), -1,
    'B 는 가로 원본이라 못 덮는다');
});

test('3) occlusionAt — skipV1 과 가려진 하위 레이어 목록', () => {
  const { project, item } = projectWithLayer();
  const occl = R.occlusionAt(project, 1, W, H);
  assert.equal(occl.skipV1, true);
  assert.equal(occl.coverIndex, 0);
  assert.equal(occl.hidden.size, 0, '덮는 레이어 아래에 다른 레이어는 없다');

  const p2 = projectWithLayer();
  const v3 = S.addTrack(p2.project, 'video');
  v3.items.push(S.normalizeLayerItem({ id: 'TOP', kind: 'image', mediaId: 'm3', tlStart: 0, start: 0, end: 4, scale: 1, width: 1080, height: 1920 }));
  S.syncTracks(p2.project);
  const occl2 = R.occlusionAt(p2.project, 1, W, H);
  assert.equal(occl2.coverIndex, 1, '가장 위 레이어가 덮는다');
  assert.equal(occl2.hidden.size, 1, '아래 레이어는 가려졌다');
  assert.equal(occl2.hidden.has(p2.item), true);

  /* 덮는 레이어가 없으면 아무것도 숨기지 않는다 */
  const dark = projectWithLayer({ opacity: 0.5 });
  const occl3 = R.occlusionAt(dark.project, 1, W, H);
  assert.equal(occl3.skipV1, false);
  assert.equal(occl3.hidden.size, 0);
});

/* ---------------------------------------------------------------- 4) drawFrame */
test('4) drawFrame — 덮이면 V1 drawImage 를 건너뛰고 홀드 프레임을 버린다', () => {
  const { project } = projectWithLayer({ opacity: 0.6 }, {});
  const v = video();
  const img = image();
  const src = { m1: v, m2: img };
  const cv = preview();

  R.resetHold();
  let out = draw(cv, project, 1, src);
  assert.deepEqual(out.media, [v, img], '반투명 레이어면 V1 과 레이어를 모두 그린다');
  assert.equal(R.holdInfo().valid, true, 'V1 정상 프레임은 홀드에 담긴다');

  /* 레이어를 불투명하게 — 다음 프레임부터 V1 을 그리지 않는다 */
  project.tracks.find(t => t.type === 'video' && !t.legacy).items[0].opacity = 1;
  out = draw(cv, project, 1, src);
  assert.deepEqual(out.media, [img], 'V1 drawImage 를 건너뛴다');
  assert.equal(R.holdInfo().valid, false, '가려진 V1 의 낡은 홀드 프레임을 버린다');

  /* 다시 드러나면 V1 을 새로 그린다 (옛 프레임이 새지 않음) */
  project.tracks.find(t => t.type === 'video' && !t.legacy).items[0].opacity = 0.6;
  out = draw(cv, project, 1, src);
  assert.deepEqual(out.media, [v, img]);
  assert.equal(R.holdInfo().valid, true);
});

test('5) 덮는 레이어를 그릴 수 없으면 V1 을 계속 그린다 (검은 화면 방지)', () => {
  const { project } = projectWithLayer();
  const v = video();
  const cv = preview();

  /* 레이어 원본이 없다 (미디어 유실) */
  let out = draw(cv, project, 1, { m1: v });
  assert.deepEqual(out.media, [v], '원본 없는 레이어는 V1 을 가리지 않는다');

  /* 레이어 <video> 가 아직 준비 전(readyState<2) — 덮는 것으로 치지 않고 V1 을 계속 그린다 */
  const late = video({ readyState: 1 });
  out = draw(cv, project, 1, { m1: v, m2: late });
  assert.equal(out.media.includes(v), true, '준비 전 레이어는 V1 을 가리지 않는다');
  assert.equal(R.holdInfo().valid, true, 'V1 홀드도 유지된다');

  /* 준비되면 그때 가린다 */
  late.readyState = 4;
  out = draw(cv, project, 1, { m1: v, m2: late });
  assert.deepEqual(out.media, [late]);
});

test('5b) 덮는 레이어 위의 레이어는 그대로 그린다', () => {
  const { project } = projectWithLayer();
  const v3 = S.addTrack(project, 'video');
  v3.items.push(S.normalizeLayerItem({ id: 'TOP', kind: 'image', mediaId: 'm3', tlStart: 0, start: 0, end: 4, scale: 1, x: 0.5, y: 0.5, opacity: 0.85, width: 1080, height: 1920 }));
  S.syncTracks(project);
  const v = video();
  const img = image();
  const top = image({ naturalWidth: 1080, naturalHeight: 1920 });
  const cv = preview();
  const out = draw(cv, project, 1, { m1: v, m2: img, m3: top });
  assert.equal(out.media.includes(v), false, 'V1 은 그리지 않는다');
  assert.equal(out.media.includes(img), true, '덮는 레이어는 그린다');
  assert.equal(out.media.includes(top), true, '그 위 레이어도 그린다');
});

/* ---------------------------------------------------------------- 6) 보간 품질 */
test('6) 보간 품질 — 재생 중 low · 일시정지/내보내기 high', () => {
  const { project } = projectWithLayer({ opacity: 0.6 });
  const v = video();
  const cv = preview();
  const src = { m1: v, m2: image() };

  draw(cv, project, 1, src, { playing: true });
  assert.equal(R.smoothingQuality(), 'low', '재생 중에는 low');
  draw(cv, project, 1, src, { playing: false });
  assert.equal(R.smoothingQuality(), 'high', '일시정지에는 high');
  draw(cv, project, 1, src, { playing: true });
  draw(cv, project, 1, src);          /* 내보내기 — playing 미지정 */
  assert.equal(R.smoothingQuality(), 'high', '내보내기(drawFrame 기본)는 high');
});
