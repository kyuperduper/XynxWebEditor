'use strict';

/* v69 — 비트에 맞춘 자동 컷: 박자 찾기 · 타임라인 비트 · 컷 맞추기 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWeb, plain } = require('./v69-helpers');

const near = (a, b, tol, m) => assert.ok(Math.abs(a - b) <= (tol || 1e-3), `${m || ''} ${a} ≈ ${b}`);
const load = () => loadWeb(['state.js', 'beats.js']);

/* 딸깍 소리(짧은 감쇠 잡음)를 bpm 마다 넣은 신호 — 약한 바탕 잡음 포함 */
function clickTrack(bpm, seconds, rate, offset) {
  const n = Math.floor(seconds * rate);
  const x = new Float32Array(n);
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
  for (let i = 0; i < n; i++) x[i] = rnd() * 0.01;
  const period = 60 / bpm;
  for (let t = offset || 0; t < seconds; t += period) {
    const s = Math.floor(t * rate);
    for (let i = 0; i < 0.03 * rate && s + i < n; i++) x[s + i] += rnd() * 1.6 * Math.exp(-i / (0.006 * rate));
  }
  return x;
}

test('detectBeats — 120 BPM 딸깍 소리에서 템포와 비트 시각을 찾는다', () => {
  const SE = load();
  const rate = 22050;
  const r = SE.beats.detectBeats(clickTrack(120, 12, rate, 0.25), rate);
  near(r.bpm, 120, 3, 'bpm');
  assert.ok(r.beats.length >= 20, `비트 수 ${r.beats.length}`);
  /* 찾은 비트가 실제 딸깍 시각(0.25 + 0.5k)에서 한 프레임(≈46ms) 안이어야 한다 */
  let worst = 0;
  for (const b of r.beats) { const k = Math.round((b - 0.25) / 0.5); worst = Math.max(worst, Math.abs(b - (0.25 + 0.5 * k))); }
  assert.ok(worst < 0.05, `가장 큰 오차 ${worst}`);
});

test('detectBeats — 90 BPM 도 잡고, 너무 짧은 소리는 빈 결과', () => {
  const SE = load();
  const rate = 22050;
  near(SE.beats.detectBeats(clickTrack(90, 14, rate, 0.1), rate).bpm, 90, 3, 'bpm');
  assert.deepEqual(plain(SE.beats.detectBeats(new Float32Array(2000), rate).beats), []);
});

test('beatsOnTimeline — 다듬기 · 시작 위치 · 반복을 반영한다', () => {
  const SE = load();
  const src = [0.5, 1, 1.5, 2, 2.5, 3, 3.5];
  const bgm = { trackStart: 2, trimStart: 1, trimEnd: 3, loop: false };
  assert.deepEqual(plain(SE.beats.beatsOnTimeline(src, bgm, 100)), [2, 2.5, 3, 3.5]);
  const looped = SE.beats.beatsOnTimeline(src, { ...bgm, loop: true }, 7);
  assert.deepEqual(plain(looped), [2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5, 6, 6.5, 7]);
});

function project(SE, durs) {
  const S = SE.state;
  const p = S.createProject('9:16');
  let t = 0;
  p.clips = durs.map((d, i) => {
    const c = S.normalizeClip({ id: 'c' + i, mediaId: 'm' + i, name: 'c' + i, start: 0, end: d, sourceDuration: d + 0.4, tlStart: t });
    t += d;
    return c;
  });
  S.syncTracks(p);
  return p;
}

test('snapPlan — 클립 경계가 가장 가까운 비트로 가고, 뒤 클립이 따라온다', () => {
  const SE = load();
  const S = SE.state;
  const p = project(SE, [1.8, 2.3, 1.1]);
  const beats = []; for (let t = 0; t < 10; t += 0.5) beats.push(Math.round(t * 1000) / 1000);
  const plan = SE.beats.snapPlan(p, beats, { maxShift: 0.3 });
  assert.deepEqual(plain(plan.map(x => x.snapped)), [true, true, true]);
  SE.beats.applySnap(p, plan);
  const tl = S.timeline(p);
  /* 1.8→2.0, 2.0+2.3=4.3→4.5, 4.5+1.1=5.6→5.5 */
  near(tl.items[0].outEnd, 2); near(tl.items[1].outStart, 2); near(tl.items[1].outEnd, 4.5);
  near(tl.items[2].outEnd, 5.5);
  assert.ok(tl.items.every(it => it.gapBefore < 1e-3), '빈 공간이 생기지 않는다');
});

test('snapPlan — 원본이 모자라거나 비트가 멀면 그대로, N 비트마다 · 배속 반영', () => {
  const SE = load();
  const S = SE.state;
  const p = project(SE, [1.8]);
  p.clips[0].sourceDuration = 1.85; /* 2.0 까지 늘일 원본이 없다 */
  const beats = [0, 0.5, 1, 1.5, 2, 2.5, 3];
  const plan = SE.beats.snapPlan(p, beats, { maxShift: 0.3 });
  /* 2.0 은 원본 밖, 1.5 는 0.3초보다 멀다 → 그대로 */
  assert.equal(plan[0].snapped, false);
  near(plan[0].end, 1.8);

  const q = project(SE, [3]);
  q.clips[0].speed = 2; /* 결과 1.5초 */
  const plan2 = SE.beats.snapPlan(q, beats, { every: 2, maxShift: 0.6 });
  /* 2 비트마다 = 0,1,2,3 → 1.5 에서 가까운 1 또는 2 (같은 거리면 먼저 것) */
  near(plan2[0].end, 2 * 1, 1e-3, '결과 1초 = 원본 2초');
  void S;
});

test('저장 · 불러오기 — 비트가 프로젝트와 함께 남고, BGM 이 바뀌면 안 그린다', () => {
  const SE = load();
  const S = SE.state;
  const p = S.createProject('9:16');
  p.bgm = { ...p.bgm, mediaId: 'song', name: 'song', trimStart: 0, trimEnd: 4, duration: 4, trackStart: 0, loop: false };
  p.beats = { mediaId: 'song', bpm: 120, source: [0, 0.5, 1, 1.5] };
  const back = S.fromJSON(JSON.parse(JSON.stringify(S.toJSON(p))));
  assert.deepEqual(plain(back.beats), { mediaId: 'song', bpm: 120, source: [0, 0.5, 1, 1.5], show: true });
  assert.deepEqual(plain(SE.beats.timelineBeats(back)), [0, 0.5, 1, 1.5]);
  back.bgm.mediaId = 'other';
  assert.deepEqual(plain(SE.beats.timelineBeats(back)), []);
  assert.equal(SE.beats.normalize({ mediaId: 'x' }), null);
});
