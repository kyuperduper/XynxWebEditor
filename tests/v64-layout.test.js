'use strict';

/* v64 — V1 자유 배치 · 빈 공간(갭) · 자석 붙이기 회귀 테스트 (DOM·브라우저 없이 100% 돈다)

  A. 마이그레이션 — tlStart 가 없는 예전 저장본은 순차 누적으로 채운다 (하위 호환)
  B. timeline() — 각 클립이 자기 자리에 서고, 사이에 빈 공간이 생긴다 (길이 = 마지막 끝)
  C. 전환 — 두 클립이 실제로 맞붙어 있을 때만. 갭이 끼면 transitionDuration/tdIn = 0
  D. 길이 조절 — 앞 클립을 줄여도 뒤 클립·자막·오디오 자리는 그대로
  E. 제자리 삭제 / 리플 삭제 / 앞 빈 공간 붙이기 / 빈 공간 모두 당기기
  F. 자석 붙이기(project.magnet) — 켜면 빈틈 없이 이어 붙는다
  G. 겹침 정리(normalizeClipLayout) — 뒤 클립이 앞 클립 끝으로 밀린다
  H. mapOutputTime — 갭 구간은 clip:null · gap:true (검정 + 무음)
  I. 저장 왕복 — tlStart · magnet 유지, 예전 JSON 은 마이그레이션
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadState() {
  const sandbox = {
    window: {}, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean,
    parseFloat, parseInt, isFinite, setTimeout, clearTimeout,
  };
  sandbox.globalThis = sandbox;
  const code = fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'state.js'), 'utf8');
  vm.runInNewContext(code, sandbox, { filename: 'state.js' });
  return sandbox.window.SE.state;
}

const S = loadState();

function clip(id, start, end, extra) {
  return S.normalizeClip(Object.assign({
    id, kind: 'video', mediaId: 'm_' + id, name: id + '.mp4',
    start, end, speed: 1, sourceDuration: 30,
    transition: { type: 'none', duration: 0.4 },
  }, extra || {}));
}

function project(specs) {
  const p = S.createProject();
  p.clips = specs;
  S.syncTracks(p);
  return p;
}

/* ================================================================ A. 마이그레이션 */
test('A1 — tlStart 가 없는 예전 클립은 순차 누적으로 이어 붙는다', () => {
  const p = project([clip('a', 0, 4), clip('b', 0, 3), clip('c', 0, 2)]);
  assert.equal(S.clipHasTLStart(p.clips[0]), false);
  S.migrateClips(p);
  assert.equal(JSON.stringify(p.clips.map(c => c.tlStart)), '[0,4,7]');
  const tl = S.timeline(p);
  assert.equal(tl.total, 9);
  assert.equal(JSON.stringify(tl.items.map(it => it.outStart)), '[0,4,7]');
  assert.equal(JSON.stringify(tl.items.map(it => it.gapBefore)), '[0,0,0]');
});

test('A2 — 이미 있는 tlStart 는 건드리지 않는다 (자유 배치 보존)', () => {
  const p = project([
    clip('a', 0, 4, { tlStart: 0 }),
    clip('b', 0, 3, { tlStart: 6 }),
  ]);
  S.migrateClips(p);
  assert.equal(JSON.stringify(p.clips.map(c => c.tlStart)), '[0,6]');
  assert.equal(S.v1Gaps(p).length, 1);
  assert.equal(S.v1Gaps(p)[0].duration, 2);
});

/* ================================================================ B. 타임라인 배치 */
test('B1 — 빈 공간이 있으면 전체 길이는 마지막 클립 끝', () => {
  const p = project([
    clip('a', 0, 2, { tlStart: 0 }),
    clip('b', 0, 3, { tlStart: 4 }),
  ]);
  const tl = S.timeline(p);
  assert.equal(tl.items[0].outStart, 0);
  assert.equal(tl.items[0].outEnd, 2);
  assert.equal(tl.items[1].outStart, 4);
  assert.equal(tl.items[1].outEnd, 7);
  assert.equal(tl.total, 7);
  assert.equal(tl.items[1].gapBefore, 2);
  assert.equal(tl.items[1].abuts, false);
  assert.equal(S.duration(p), 7);
});

test('B2 — 첫 클립 앞의 빈 공간도 갭 목록에 들어간다', () => {
  const p = project([clip('a', 0, 2, { tlStart: 1.5 })]);
  const gaps = S.v1Gaps(p);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].index, 0);
  assert.equal(gaps[0].start, 0);
  assert.equal(gaps[0].duration, 1.5);
  assert.equal(S.timeline(p).total, 3.5);
});

/* ================================================================ C. 전환과 갭 */
test('C1 — 맞붙은 경계에서만 전환이 적용된다', () => {
  const p = project([
    clip('a', 0, 2, { tlStart: 0, transition: { type: 'dissolve', duration: 0.6 } }),
    clip('b', 0, 2, { tlStart: 2 }),
  ]);
  const tl = S.timeline(p);
  assert.equal(tl.items[1].abuts, true);
  assert.equal(tl.items[1].tdIn, 0.6);
  assert.equal(tl.total, 4, '전환은 길이를 줄이지 않는다');
});

test('C2 — 갭이 끼면 전환을 표시·적용하지 않는다 (값은 보존)', () => {
  const p = project([
    clip('a', 0, 2, { tlStart: 0, transition: { type: 'dissolve', duration: 0.6 } }),
    clip('b', 0, 2, { tlStart: 3 }),
  ]);
  const tl = S.timeline(p);
  assert.equal(tl.items[1].abuts, false);
  assert.equal(tl.items[1].tdIn, 0);
  assert.equal(p.clips[0].transition.type, 'dissolve', '데이터는 남아 다시 붙이면 되살아난다');
  /* 다시 맞붙이면 전환이 돌아온다 */
  p.clips[1].tlStart = 2;
  S.timeline(p);
  assert.equal(S.timeline(p).items[1].tdIn, 0.6);
});

/* ================================================================ D. 길이 조절 */
test('D1 — 앞 클립을 줄여도 뒤 클립은 제자리 (빈 공간이 생긴다)', () => {
  const p = project([
    clip('a', 0, 4, { tlStart: 0 }),
    clip('b', 0, 3, { tlStart: 4 }),
  ]);
  p.clips[0].end = 2.5;                 /* 4 → 2.5초로 다듬기 */
  const tl = S.timeline(p);
  assert.equal(tl.items[0].outEnd, 2.5);
  assert.equal(tl.items[1].outStart, 4, '뒤 클립 시작 불변');
  assert.equal(S.clipStart(p, 'b'), 4);
  assert.equal(S.v1Gaps(p)[0].duration, 1.5);
});

test('D2 — 자막·오디오도 따라 밀리지 않는다', () => {
  const p = project([
    clip('a', 0, 4, { tlStart: 0 }),
    clip('b', 0, 3, { tlStart: 4 }),
  ]);
  p.subtitles = [S.normalizeSubtitle({ id: 's', text: '안녕', start: 4.2, end: 6 }, p)];
  const track = S.tracksOf(p, 'audio')[0];
  track.items.push(S.normalizeAudioItem({ id: 'au', mediaId: 'x', start: 4.5, duration: 2, trimStart: 0, trimEnd: 2, trackId: track.id }));
  p.clips[0].end = 1;
  assert.equal(p.subtitles[0].start, 4.2);
  assert.equal(track.items[0].start, 4.5);
});

/* ================================================================ E. 삭제 · 빈 공간 */
test('E1 — 제자리 삭제는 빈 공간을 남기고, 리플 삭제는 뒤 클립을 당긴다', () => {
  const a = project([clip('a', 0, 2, { tlStart: 0 }), clip('b', 0, 2, { tlStart: 2 }), clip('c', 0, 2, { tlStart: 4 })]);
  S.deleteClipInPlace(a, 'b');
  assert.equal(a.clips.length, 2);
  assert.equal(S.clipStart(a, 'c'), 4, '제자리 삭제 — 뒤 클립 그대로');
  assert.equal(S.v1Gaps(a)[0].duration, 2);

  const b = project([clip('a', 0, 2, { tlStart: 0 }), clip('b', 0, 2, { tlStart: 2 }), clip('c', 0, 2, { tlStart: 4 })]);
  const res = S.rippleDeleteClip(b, 'b');
  assert.equal(res.duration, 2);
  assert.equal(S.clipStart(b, 'c'), 2, '리플 삭제 — 뒤 클립이 2초 당겨진다');
  assert.equal(S.v1Gaps(b).length, 0);
});

test('E2 — 앞 빈 공간 붙이기 · 빈 공간 모두 당기기', () => {
  const p = project([
    clip('a', 0, 2, { tlStart: 0 }),
    clip('b', 0, 2, { tlStart: 3 }),
    clip('c', 0, 2, { tlStart: 8 }),
  ]);
  assert.equal(S.gapBeforeClip(p, 'b'), 1);
  assert.equal(S.closeGapBefore(p, 'b'), 1);
  assert.equal(S.clipStart(p, 'b'), 2);
  assert.equal(S.clipStart(p, 'c'), 8, '뒤 클립은 그대로');

  const n = S.closeAllGaps(p);
  assert.equal(n, 1);
  assert.equal(JSON.stringify(p.clips.map(c => c.tlStart)), '[0,2,4]');
});

/* ================================================================ F. 자석 붙이기 */
test('F1 — 자석 붙이기를 켜면 빈 공간이 닫히고, 끄면 유지된다', () => {
  const p = project([clip('a', 0, 2, { tlStart: 0 }), clip('b', 0, 2, { tlStart: 5 })]);
  assert.equal(S.hasV1Gaps(p), true);
  assert.equal(S.setMagnet(p, true), true);
  assert.equal(p.magnet, true);
  assert.equal(S.hasV1Gaps(p), false);
  assert.equal(S.clipStart(p, 'b'), 2);
  S.setMagnet(p, false);
  assert.equal(p.magnet, false);
  p.clips[0].end = 1;
  assert.equal(S.timeline(p).items[1].outStart, 2, '끈 뒤에는 길이를 줄여도 뒤가 붙어 오지 않는다');
  assert.equal(S.hasV1Gaps(p), true);
});

/* ================================================================ G. 겹침 정리 */
test('G1 — 겹치게 놓으면 뒤 클립이 앞 클립 끝으로 밀린다', () => {
  const p = project([clip('a', 0, 2, { tlStart: 0 }), clip('b', 0, 2, { tlStart: 4 })]);
  p.clips[1].tlStart = 1;               /* a(0~2) 위로 겹치게 이동 */
  S.normalizeClipLayout(p);
  assert.equal(p.clips[0].tlStart, 0);
  assert.equal(p.clips[1].tlStart, 2);
  assert.equal(S.v1Gaps(p).length, 0);
});

test('G2 — 배열 순서는 타임라인 순서로 정리된다', () => {
  const p = project([clip('a', 0, 2, { tlStart: 5 }), clip('b', 0, 2, { tlStart: 0 })]);
  S.normalizeClipLayout(p);
  assert.equal(JSON.stringify(p.clips.map(c => c.id)), '["b","a"]');
  assert.deepEqual(p.clips.map(c => c.tlStart), [0, 5]);
});

/* ================================================================ H. 결과 시간 매핑 */
test('H1 — 갭 구간은 clip:null · gap:true (프리뷰 검정 + 무음)', () => {
  const p = project([clip('a', 0, 2, { tlStart: 0 }), clip('b', 0, 2, { tlStart: 4 })]);
  const inside = S.mapOutputTime(p, 1);
  assert.equal(inside.clip.id, 'a');
  assert.equal(inside.gap, false);
  const gap = S.mapOutputTime(p, 3);
  assert.equal(gap.clip, null);
  assert.equal(gap.gap, true);
  assert.equal(gap.index, 0, '직전 클립 인덱스');
  const after = S.mapOutputTime(p, 5);
  assert.equal(after.clip.id, 'b');
  const lead = project([clip('a', 0, 2, { tlStart: 1 })]);
  assert.equal(S.mapOutputTime(lead, 0.5).gap, true);
  assert.equal(S.mapOutputTime(lead, 0.5).clip, null);
});

test('H2 — 끝점 정각은 마지막 클립의 끝 프레임 (pastEnd 아님)', () => {
  const p = project([clip('a', 0, 2, { tlStart: 0 }), clip('b', 0, 2, { tlStart: 4 })]);
  const end = S.mapOutputTime(p, 6);
  assert.equal(end.clip.id, 'b');
  assert.equal(end.pastEnd, false);
});

/* ================================================================ I. 저장 왕복 */
test('I1 — tlStart·magnet 이 JSON 왕복에 유지된다', () => {
  const p = project([clip('a', 0, 2, { tlStart: 0 }), clip('b', 0, 2, { tlStart: 5 })]);
  p.magnet = true;
  const json = S.toJSON(p);
  assert.equal(JSON.stringify(json.clips.map(c => c.tlStart)), '[0,5]');
  assert.equal(json.magnet, true);
  const back = S.fromJSON(json);
  assert.equal(JSON.stringify(back.clips.map(c => c.tlStart)), '[0,5]');
  assert.equal(back.magnet, true);
  assert.equal(S.v1Gaps(back)[0].duration, 3);
});

test('I2 — 예전 JSON(tlStart 없음)은 읽을 때 순차 누적으로 마이그레이션', () => {
  const legacy = {
    app: 'shorts-editor', version: 3,
    output: { width: 1080, height: 1920, fps: 30 },
    clips: [
      { id: 'a', kind: 'video', mediaId: 'm1', start: 0, end: 3 },
      { id: 'b', kind: 'video', mediaId: 'm2', start: 0, end: 2 },
    ],
  };
  const p = S.fromJSON(legacy);
  assert.equal(JSON.stringify(p.clips.map(c => c.tlStart)), '[0,3]');
  assert.equal(S.timeline(p).total, 5);
  assert.equal(S.v1Gaps(p).length, 0);
});

test('I3 — 저장된 겹침은 읽을 때 정리된다', () => {
  const bad = {
    app: 'shorts-editor', version: 3,
    output: { width: 1080, height: 1920, fps: 30 },
    clips: [
      { id: 'a', kind: 'video', mediaId: 'm1', start: 0, end: 3, tlStart: 0 },
      { id: 'b', kind: 'video', mediaId: 'm2', start: 0, end: 2, tlStart: 1 },
    ],
  };
  const p = S.fromJSON(bad);
  assert.equal(S.clipStart(p, 'b'), 3);
});

/* ================================================================ J. 복제·분할 자리 */
test('J1 — 복제본은 원본 뒤에 놓이고 뒤 클립은 밀려난다', () => {
  const p = project([clip('a', 0, 2, { tlStart: 0 }), clip('b', 0, 2, { tlStart: 2 })]);
  const copy = S.normalizeClip(Object.assign(S.clipJSON(p.clips[0]), { id: null, tlStart: S.clipEnd(p, p.clips[0]) }));
  p.clips.splice(1, 0, copy);
  S.normalizeClipLayout(p);
  assert.equal(S.clipStart(p, copy.id), 2);
  assert.equal(S.clipStart(p, 'b'), 4);
});
