'use strict';

/* v69 — 배경음 자동 줄이기(오토 더킹) */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWeb, plain } = require('./v69-helpers');

const eq = (a, b, m) => assert.deepEqual(plain(a), b, m);
const near = (a, b, tol, m) => assert.ok(Math.abs(a - b) <= (tol || 1e-3), `${m || ''} ${a} ≈ ${b}`);

function load() { return loadWeb(['state.js', 'ducking.js']); }

/* 10초 원본, 100칸 파형: 2~4초·6~6.5초에 소리 */
function peaks() {
  const p = new Float32Array(100);
  for (let i = 20; i < 40; i += 1) p[i] = 0.6;
  for (let i = 60; i < 65; i += 1) p[i] = 0.5;
  p[80] = 0.05;   /* 작은 잡음 — 감도 아래 */
  return p;
}

test('speechInSource — 최대치 대비 감도 이상인 칸만, 짧은 소리는 버린다', () => {
  const D = load().ducking;
  eq(D.speechInSource(peaks(), 10, 0, 10, 0.18).map(x => [Math.round(x.start * 10) / 10, Math.round(x.end * 10) / 10]), [[2, 4], [6, 6.5]]);
  eq(D.speechInSource(peaks(), 10, 3, 10, 0.18).map(x => [x.start, x.end]), [[3, 4], [6, 6.5]], '클립이 쓰는 구간으로 자른다');
});

test('mergeIntervals — 올라오기 전에 다시 내려갈 구간은 합친다', () => {
  const D = load().ducking;
  eq(D.mergeIntervals([{ start: 5, end: 6 }, { start: 1, end: 2 }, { start: 2.5, end: 3 }], 0.1, 0.4, 0), [{ start: 1, end: 3 }, { start: 5, end: 6 }]);
  const many = [];
  for (let i = 0; i < 400; i += 1) many.push({ start: i * 10, end: i * 10 + 1 + (i % 3) * 0.1 });
  assert.equal(D.mergeIntervals(many, 0.1, 0.1, 0).length, D.MAX_INTERVALS);
});

test('detect — V1 배치·배속·역재생을 타임라인 시각으로 옮긴다', () => {
  const SE = load();
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'a', sourceDuration: 10, start: 2, end: 10, speed: 2 }));   /* 0~4초 */
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'b', sourceDuration: 10, start: 0, end: 10, reverse: true })); /* 4~14초 */
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'c', sourceDuration: 10, start: 0, end: 10, muted: true }));   /* 음소거 — 건너뜀 */
  const got = SE.ducking.detect(p, () => ({ peaks: peaks(), duration: 10 }), { attack: 0.01, release: 0.01, hold: 0 });
  /* a: 소스 2~4 → 0~1, 6~6.5 → 2~2.25 · b(역재생): 소스 6~6.5 → 4+3.5~4+4, 2~4 → 4+6~4+8 */
  eq(got.map(x => [Math.round(x.start * 100) / 100, Math.round(x.end * 100) / 100]), [[0, 1], [2, 2.25], [7.5, 8], [10, 12]]);
});

test('gainAt — attack 동안 내려가고 구간 안은 낮게, release 동안 올라온다', () => {
  const D = load().ducking;
  const d = D.normalize({ enabled: true, amount: 0.6, attack: 0.2, release: 0.5, intervals: [{ start: 1, end: 2 }, { start: 5, end: 6 }] });
  near(D.gainAt(d, 0.5), 1);
  near(D.gainAt(d, 0.9), 0.7);
  near(D.gainAt(d, 1.5), 0.4);
  near(D.gainAt(d, 2.25), 0.7);
  near(D.gainAt(d, 3), 1);
  near(D.gainAt(d, 5.5), 0.4);
  near(D.gainAt(Object.assign({}, d, { enabled: false }), 1.5), 1);
});

test('ensure — 배치가 같으면 다시 계산하지 않고, 바뀌면 다시 찾는다', () => {
  const SE = load();
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'a', sourceDuration: 10, start: 0, end: 10 }));
  p.ducking = S.normalizeDucking({ enabled: true });
  let calls = 0;
  const get = () => { calls += 1; return { peaks: peaks(), duration: 10 }; };
  SE.ducking.ensure(p, get);
  const first = calls;
  SE.ducking.ensure(p, get);
  assert.equal(calls, first + 0, '서명이 같으면 파형을 다시 읽지 않는다');
  assert.equal(p.ducking.intervals.length, 2);
  p.clips[0].start = 3;
  SE.ducking.ensure(p, get);
  assert.ok(calls > first);
  assert.equal(p.ducking.intervals[0].start, 0);
});

test('저장/불러오기 — 더킹 설정·구간, 오디오 블록 duck, 음량 맞추기를 지킨다', () => {
  const SE = load();
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'a', sourceDuration: 10, start: 0, end: 10 }));
  p.ducking = S.normalizeDucking({ enabled: true, amount: 0.7, intervals: [{ start: 1, end: 2 }], sig: 'x' });
  p.output.loudnorm = true;
  const a2 = S.addTrack(p, 'audio');
  a2.items.push(S.normalizeAudioItem({ mediaId: 'm', start: 0, duration: 5, duck: true, trackId: a2.id }));
  const back = S.fromJSON(JSON.parse(JSON.stringify(S.toJSON(p))));
  assert.equal(back.ducking.enabled, true);
  assert.equal(back.ducking.amount, 0.7);
  assert.equal(back.output.loudnorm, true);
  const items = S.tracksOf(back, 'audio').filter(t => !t.legacy).map(t => S.trackItems(back, t)).flat();
  assert.equal(items[0].duck, true);
});
