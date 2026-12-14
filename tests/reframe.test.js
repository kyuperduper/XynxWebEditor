'use strict';

/* v69 — 자동 리프레임: 피사체 중심 찾기 · 카메라 경로 · 팬 값 · 키프레임 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWeb } = require('./v69-helpers');

const near = (a, b, tol, m) => assert.ok(Math.abs(a - b) <= (tol || 1e-3), `${m || ''} ${a} ≈ ${b}`);
function load() { return loadWeb(['state.js', 'render-core.js', 'reframe.js']); }

/* 64×36 어두운 바탕에 밝은 네모 하나(가로 cx 비율) */
function frame(cx, cy) {
  const w = 64, h = 36;
  const g = new Uint8Array(w * h).fill(20);
  const x0 = Math.round(cx * w) - 4, y0 = Math.round((cy || 0.5) * h) - 4;
  for (let y = y0; y < y0 + 8; y++) for (let x = x0; x < x0 + 8; x++) if (x >= 0 && x < w && y >= 0 && y < h) g[y * w + x] = 230;
  return { gray: g, w, h };
}

test('saliencyCenter — 밝은 피사체 쪽으로 무게 중심이 간다', () => {
  const R = load().reframe;
  const a = frame(0.2);
  const c = R.saliencyCenter(a.gray, a.w, a.h, null);
  near(c.cx, 0.2, 0.05);
  near(c.cy, 0.5, 0.08);
  assert.ok(c.conf > 0.15, 'conf ' + c.conf);
  const flat = R.saliencyCenter(new Uint8Array(64 * 36).fill(50), 64, 36, null);
  assert.equal(flat.conf, 0, '빈 화면은 확신 0');
});

test('faceCenter — 큰 얼굴이 더 끌어당기고, 얼굴은 화면 위쪽에 오도록', () => {
  const R = load().reframe;
  const c = R.faceCenter([{ x: 0.1, y: 0.2, w: 0.2, h: 0.3 }, { x: 0.8, y: 0.2, w: 0.05, h: 0.08 }]);
  assert.ok(c.cx < 0.3, 'cx ' + c.cx);
  assert.ok(c.cy > 0.35 && c.cy < 0.5, 'cy ' + c.cy);
});

test('panFor — computeCrop 에 넣으면 피사체가 화면 가운데에 온다', () => {
  const SE = load();
  const R = SE.reframe;
  const v = { w: 1920, h: 1080 }, o = { w: 1080, h: 1920 };
  for (const cx of [0.3, 0.5, 0.62]) {
    const p = R.panFor({ cx, cy: 0.5 }, v, o, 1);
    const cr = SE.render.computeCrop ? SE.render.computeCrop(v.w, v.h, o.w, o.h, 1, p.x, 0) : null;
    if (cr) near(cr.ox + cx * cr.dw, o.w / 2, 2, 'cx ' + cx);
    assert.equal(p.y, 0, '세로는 여유가 없다');
  }
  near(R.panFor({ cx: 0.0, cy: 0.5 }, v, o, 1).x, 1, 1e-9, '끝은 ±1 로 막는다');
  assert.equal(R.hasSlack(v, { w: 1920, h: 1080 }, 1), false);
  assert.equal(R.hasSlack(v, o, 1), true);
});

test('camera — 작은 흔들림은 무시하고, 큰 이동은 천천히 따라간다', () => {
  const R = load().reframe;
  const pts = [];
  for (let i = 0; i <= 40; i++) pts.push({ t: i * 0.25, v: i < 20 ? 0.3 + (i % 2 ? 0.02 : -0.02) : 0.7 });
  const out = R.camera(pts, { deadZone: 0.06, smooth: 0.6, maxSpeed: 0.45 });
  const early = out.slice(1, 20).map(p => p.v);
  assert.ok(Math.max(...early) - Math.min(...early) < 0.03, '흔들림 무시');
  for (let i = 1; i < out.length; i++) assert.ok(Math.abs(out[i].v - out[i - 1].v) <= 0.45 * 0.25 + 1e-9, '최대 속도');
  near(out[out.length - 1].v, 0.7, 0.03, '끝에는 따라잡는다');
});

test('plan — 왼쪽→오른쪽으로 가는 피사체를 따라가는 키프레임 (24개 이하)', () => {
  const SE = load();
  const R = SE.reframe;
  const clip = SE.state.normalizeClip({ id: 'c', mediaId: 'm', kind: 'video', start: 0, end: 30, sourceDuration: 30 });
  const samples = [];
  for (let i = 0; i <= 60; i++) {
    const t = i * 0.5;
    const cx = t < 10 ? 0.25 : (t < 20 ? 0.25 + (t - 10) * 0.05 : 0.75);
    samples.push(Object.assign({ t }, frame(cx)));
  }
  const centers = R.analyze(samples);
  const kfs = R.plan(centers, { w: 1920, h: 1080 }, { w: 1080, h: 1920 }, clip);
  assert.ok(kfs.length >= 2 && kfs.length <= 24, 'kf ' + kfs.length);
  assert.ok(kfs[0].x > 0.4, '처음엔 왼쪽 피사체 → 그림을 오른쪽으로 민다 ' + kfs[0].x);
  assert.ok(kfs[kfs.length - 1].x < -0.4, '끝엔 오른쪽 ' + kfs[kfs.length - 1].x);
  for (let i = 1; i < kfs.length; i++) assert.ok(kfs[i].x <= kfs[i - 1].x + 0.05, '한 방향으로 간다');
  assert.ok(kfs.every(k => k.scale === 1 && k.opacity === 1));
  const mid = SE.state.keyframeAt(kfs, 15);
  assert.ok(mid.x < 0.4 && mid.x > -0.4, '가운데쯤 ' + mid.x);
});

test('plan — 키프레임이 많아야 할 경로도 24개로 줄인다', () => {
  const SE = load();
  const R = SE.reframe;
  const clip = SE.state.normalizeClip({ id: 'c', mediaId: 'm', kind: 'video', start: 0, end: 120, sourceDuration: 120 });
  const centers = [];
  for (let i = 0; i <= 240; i++) centers.push({ t: i * 0.5, cx: 0.5 + 0.35 * Math.sin(i / 6), cy: 0.5, conf: 1, by: 'face' });
  const kfs = R.plan(centers, { w: 1920, h: 1080 }, { w: 1080, h: 1920 }, clip);
  assert.ok(kfs.length <= 24 && kfs.length >= 6, 'kf ' + kfs.length);
});
