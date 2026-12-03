'use strict';

/* 클립 분할 키프레임 재정렬 회귀 테스트 (v39)
   · state.splitClipKeyframes — 자른 자리의 보간값을 앞 클립 끝점(t=local)과 뒤 클립 시작점(t=0)에
     같이 넣어 확대(scale)·위치(x,y)·불투명도(opacity)가 경계에서 100%로 풀리지 않는다
   · 원본 키프레임 곡선이 두 조각에서 그대로 재현된다 (경계 앞뒤 표본 비교)
   · ui.js splitAtTime · ai-editor split_clip 이 같은 규칙을 쓴다
   · 키프레임이 없는 클립은 종전과 같다

   실행: node --test tests/split-keyframes.test.js
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web');
const SRC = (f) => fs.readFileSync(path.join(WEB, 'js', f), 'utf8');

function load(files) {
  const win = {};
  const sandbox = {
    window: win, console, setTimeout, clearTimeout, Date, Math, JSON, Number, String,
    Array, Object, Set, Map, Boolean, Promise, Error, isFinite, parseFloat, parseInt, URL,
    fetch: () => Promise.reject(new Error('no network')),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { createElement: () => ({ width: 0, height: 0, getContext: () => null, style: {} }) },
  };
  vm.createContext(sandbox);
  for (const f of files) vm.runInContext(SRC(f), sandbox, { filename: f });
  return { SE: win.SE, S: win.SE.state, AI: win.SE.aiEditor };
}

const { SE, S, AI } = load(['state.js', 'history.js', 'autocut.js', 'ai-editor.js']);

/* 클립 로컬 시간 t 에서의 모양 — render-core.clipMotion 과 같은 규칙 (키프레임이 있으면 crop 은 무시) */
function motion(clip, t) {
  const kf = S.keyframeAt(clip.keyframes, t);
  return {
    scale: kf ? kf.scale : clip.crop.zoom,
    x: kf ? kf.x : clip.crop.panX,
    y: kf ? kf.y : clip.crop.panY,
    opacity: (clip.opacity === undefined ? 1 : clip.opacity) * (kf ? kf.opacity : 1),
  };
}

/* vm 안에서 만든 객체는 프로토타입이 달라 deepEqual 이 실패한다 — 값만 비교한다 */
function sameNum(actual, expected, eps, label) {
  assert.ok(Math.abs(actual - expected) <= eps, `${label || ''} ${actual} ≠ ${expected}`);
}

function sameShape(a, b, eps, label) {
  for (const k of ['scale', 'x', 'y', 'opacity']) sameNum(a[k], b[k], eps, `${label || ''}.${k}`);
}

function keyedClip(over) {
  return S.normalizeClip(Object.assign({
    id: 'K', kind: 'video', mediaId: 'm1', name: 'k.mp4', sourceDuration: 10,
    start: 0, end: 6,
    keyframes: [
      { t: 0, x: 0, y: 0, scale: 1, opacity: 1 },
      { t: 1.5, x: 0.2, y: -0.1, scale: 1.2, opacity: 0.9 },
      { t: 4.5, x: -0.4, y: 0.3, scale: 2, opacity: 0.6 },
      { t: 6, x: 0.1, y: 0.1, scale: 1.4, opacity: 1 },
    ],
  }, over || {}));
}

/* ui.js splitAtTime 과 같은 순서로 두 조각을 만든다 */
function splitProject(project, index, local) {
  const clip = project.clips[index];
  const dur = S.clipDuration(clip);
  const first = clip;
  const second = S.normalizeClip(Object.assign(S.clipJSON(clip), { id: null, start: clip.start + local * (clip.speed || 1), end: clip.end }));
  first.end = S.round(clip.start + local * (clip.speed || 1), 3);
  second.transition = { ...(clip.transition || S.DEFAULT_TRANSITION) };
  const kf = S.splitClipKeyframes(clip.keyframes, local, local, S.round(dur - local, 3));
  if (kf) { first.keyframes = kf.first; second.keyframes = kf.second; }
  project.clips.splice(index + 1, 0, second);
  return { first, second };
}

/* ---------------------------------------------------------------- 1) 값 */
test('splitClipKeyframes — 경계값이 앞 끝점·뒤 시작점에 같이 들어간다', () => {
  const clip = keyedClip();
  const kf = S.splitClipKeyframes(clip.keyframes, 2.5, 2.5, 3.5);
  assert.ok(kf, '키프레임이 있으면 나뉜다');

  const mid = S.keyframeAt(clip.keyframes, 2.5);
  const end = kf.first[kf.first.length - 1];
  assert.ok(Math.abs(end.t - 2.5) < 1e-9, '앞 클립 끝점 t=2.5: ' + end.t);
  sameShape(end, mid, 0.002, '앞 끝점');
  assert.equal(kf.second[0].t, 0, '뒤 클립 시작점 t=0');
  sameShape(kf.second[0], mid, 0.002, '뒤 시작점');

  /* 100%(scale 1·x/y 0·opacity 1)로 풀리지 않는다 */
  assert.notEqual(kf.second[0].scale, 1);
  assert.notEqual(kf.first[kf.first.length - 1].scale, 1);

  /* 뒤 클립 키프레임은 t-local 로 당겨진다 */
  const tail = kf.second[kf.second.length - 1];
  assert.ok(Math.abs(tail.t - 3.5) < 1e-9, '6초 키프레임 → 3.5초: ' + tail.t);
  assert.equal(tail.scale, 2 * 0.7);      /* 4.5초(2.0) → 2.0초, 마지막은 6초(1.4) */
  assert.equal(kf.second[1].t, 2, '4.5초 → 2.0초');
});

test('splitClipKeyframes — 키프레임이 없으면 null (종전과 같다)', () => {
  assert.equal(S.splitClipKeyframes([], 1, 1, 2), null);
  assert.equal(S.splitClipKeyframes(undefined, 1, 1, 2), null);
});

test('splitClipKeyframes — 자를 지점 앞/뒤에 키프레임이 없어도 시작값을 지킨다', () => {
  const list = S.normalizeKeyframes([{ t: 1, x: 0, y: 0, scale: 1.5, opacity: 1 }], 4);
  const early = S.splitClipKeyframes(list, 0.5, 0.5, 3.5);   /* 첫 키프레임(1초)보다 앞에서 자름 */
  assert.deepEqual([early.first[0].t, early.first[0].scale], [0, 1.5], '앞 조각은 원래 값 그대로');
  assert.equal(early.first[early.first.length - 1].scale, 1.5);
  assert.equal(early.second[0].scale, 1.5);

  const late = S.splitClipKeyframes(list, 3, 3, 1);          /* 마지막 키프레임 뒤에서 자름 */
  assert.equal(late.first[late.first.length - 1].t, 3);
  assert.equal(late.first[late.first.length - 1].scale, 1.5);
  assert.equal(late.second.length, 1, '뒤 조각은 그 값 하나로 고정');
  assert.deepEqual([late.second[0].t, late.second[0].scale], [0, 1.5]);
});

test('splitClipKeyframes — local 이 조각 길이 밖이면 그 안으로 자른다', () => {
  const clip = keyedClip();
  const over = S.splitClipKeyframes(clip.keyframes, 99, 2, 4);
  assert.ok(over.first.every(k => k.t <= 2 + 1e-9), '앞 조각 t 는 길이를 넘지 않는다');
  const under = S.splitClipKeyframes(clip.keyframes, -5, 2, 4);
  assert.ok(under.first.every(k => k.t >= 0));
});

/* ---------------------------------------------------------------- 2) 곡선 재현 */
test('분할 전후 곡선이 경계에서 끊기지 않는다 (표본 비교)', () => {
  const project = S.createProject();
  const orig = keyedClip();
  project.clips.push(orig);
  const before = [];
  for (let t = 0; t <= 6 + 1e-9; t += 0.05) before.push(motion(orig, t));

  const { first, second } = splitProject(project, 0, 2.5);
  const d1 = S.clipDuration(first);
  const d2 = S.clipDuration(second);
  assert.ok(Math.abs(d1 - 2.5) < 1e-6, '앞 조각 2.5초: ' + d1);
  assert.ok(Math.abs(d2 - 3.5) < 1e-6, '뒤 조각 3.5초: ' + d2);

  const after = [];
  for (let t = 0; t <= 6 + 1e-9; t += 0.05) {
    after.push(t <= 2.5 ? motion(first, Math.min(t, d1)) : motion(second, t - 2.5));
  }
  let worst = 0;
  for (let i = 0; i < before.length; i++) {
    for (const k of ['scale', 'x', 'y', 'opacity']) {
      worst = Math.max(worst, Math.abs(before[i][k] - after[i][k]));
    }
  }
  assert.ok(worst < 0.002, '분할 전후 최대 차이: ' + worst.toFixed(4));

  /* 경계 바로 앞/뒤 */
  const a = motion(first, d1);
  const b = motion(second, 0);
  sameShape(a, b, 0.002, '경계');
});

test('자주 쓰는 경우 — 확대 1→2, 페이드 1→0.2 클립을 가운데서 나눈다', () => {
  const project = S.createProject();
  project.clips.push(keyedClip({
    end: 4,
    keyframes: [
      { t: 0, x: 0, y: 0, scale: 1, opacity: 1 },
      { t: 4, x: 0.3, y: 0, scale: 2, opacity: 0.2 },
    ],
  }));
  const { first, second } = splitProject(project, 0, 2);
  const endOfFirst = motion(first, S.clipDuration(first));
  const startOfSecond = motion(second, 0);
  assert.ok(Math.abs(endOfFirst.scale - 1.5) < 0.002, '경계 확대 1.5: ' + endOfFirst.scale);
  assert.ok(Math.abs(endOfFirst.opacity - 0.6) < 0.002, '경계 불투명도 0.6: ' + endOfFirst.opacity);
  assert.ok(Math.abs(endOfFirst.x - 0.15) < 0.002, '경계 x 0.15: ' + endOfFirst.x);
  sameShape(startOfSecond, endOfFirst, 0.002, '경계');
  assert.ok(startOfSecond.scale > 1.4, '뒤 클립이 100% 로 풀리지 않는다');
});

/* ---------------------------------------------------------------- 3) 배선 */
test('ui.js splitAtTime 이 state.splitClipKeyframes 를 쓴다', () => {
  const code = SRC('ui.js');
  assert.match(code, /S\.splitClipKeyframes\(/, 'ui.js 가 키프레임 분할을 호출한다');
  assert.match(code, /first\.keyframes = kf\.first/, '앞 클립 키프레임을 바꿔 넣는다');
  assert.match(code, /second\.keyframes = kf\.second/, '뒤 클립 키프레임을 바꿔 넣는다');
});

test('ai-editor split_clip 액션도 키프레임을 나눈다', () => {
  const project = S.createProject();
  project.clips.push(keyedClip());
  const before = S.keyframeAt(project.clips[0].keyframes, 2.5);
  const out = AI.applyActions(project, [{ kind: 'split_clip', t: 2.5 }], { playhead: 2.5 });
  assert.ok(out.applied.length === 1, JSON.stringify(out));
  assert.equal(project.clips.length, 2);
  const [first, second] = project.clips;
  assert.ok(first.keyframes.length >= 2 && second.keyframes.length >= 2, '두 조각 모두 키프레임을 갖는다');
  const a = motion(first, S.clipDuration(first));
  const b = motion(second, 0);
  sameNum(a.scale, before.scale, 0.002, '경계 확대 유지');
  sameShape(a, b, 0.002, '경계');
});

test('키프레임이 없는 클립 분할은 종전과 똑같다', () => {
  const project = S.createProject();
  project.clips.push(S.normalizeClip({ id: 'N', kind: 'video', mediaId: 'm1', sourceDuration: 10, start: 0, end: 4 }));
  const out = AI.applyActions(project, [{ kind: 'split_clip', t: 2 }], { playhead: 2 });
  assert.equal(out.applied.length, 1, JSON.stringify(out.warnings));
  assert.equal(project.clips[0].keyframes.length, 0);
  assert.equal(project.clips[1].keyframes.length, 0);
  assert.equal(project.clips[0].end, 2);
  assert.equal(project.clips[1].start, 2);
});
