'use strict';

/* 화면 회전(rotation) 단위 테스트 (v60)
   1) normalizeRotation — −180 ~ +180 으로 접는다 (450 → 90, −270 → 90, 360 → 0, 숫자 아님 → 0)
   2) normalizeClip / normalizeLayerItem / normalizePip — rotation 을 저장·정규화한다
   3) toJSON(clipJSON) 왕복 — 저장 → 다시 열기에서 각도가 그대로
   4) 클립 분할 — 두 조각 모두 같은 각도를 이어받는다
   5) 복사·붙여넣기·복제 경로(깊은 복사 + normalizeClip)도 각도를 유지한다
   6) 레이어(V2) JSON 왕복에서도 유지
   7) render-core 의 clipMotion 이 회전을 읽는다 (프레임 중심 회전 렌더의 입력값)

   실행: node --test rotation.test.js
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadState() {
  const code = fs.readFileSync(path.join(__dirname, 'web', 'js', 'state.js'), 'utf8');
  const sandbox = {
    window: {}, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean,
    parseFloat, parseInt, isFinite,
  };
  vm.runInNewContext(code, sandbox, { filename: 'state.js' });
  return sandbox.window.SE.state;
}

const S = loadState();

test('normalizeRotation — −180~+180 으로 접는다', () => {
  assert.equal(S.normalizeRotation(0), 0);
  assert.equal(S.normalizeRotation(90), 90);
  assert.equal(S.normalizeRotation(-90), -90);
  assert.equal(S.normalizeRotation(180), 180);
  assert.equal(S.normalizeRotation(-180), 180);     /* 180 과 같은 자리 — 한 값으로 */
  assert.equal(S.normalizeRotation(450), 90);       /* 한 바퀴 + 90 */
  assert.equal(S.normalizeRotation(-270), 90);
  assert.equal(S.normalizeRotation(360), 0);
  assert.equal(S.normalizeRotation(725), 5);
  assert.equal(S.normalizeRotation('45'), 45);
  assert.equal(S.normalizeRotation(undefined), 0);
  assert.equal(S.normalizeRotation('abc'), 0);
  assert.equal(S.normalizeRotation(NaN), 0);
  assert.equal(S.normalizeRotation(Infinity), 0);
});

test('rotationOf — 없는 항목은 0, 숫자는 정규화', () => {
  assert.equal(S.rotationOf(null), 0);
  assert.equal(S.rotationOf({}), 0);
  assert.equal(S.rotationOf({ rotation: 30 }), 30);
  assert.equal(S.rotationOf({ rotation: -300 }), 60);
});

test('normalizeClip / normalizePip — rotation 을 들고 있는다', () => {
  const c = S.normalizeClip({ id: 'c1', kind: 'video', sourceDuration: 10, start: 0, end: 5, rotation: 33.33 });
  assert.equal(c.rotation, 33.33);
  const c2 = S.normalizeClip({ id: 'c2', kind: 'video', sourceDuration: 10, start: 0, end: 5, rotation: 400 });
  assert.equal(c2.rotation, 40);
  assert.equal(S.normalizeClip({ id: 'c3', kind: 'video', sourceDuration: 10, start: 0, end: 5 }).rotation, 0);
  const pip = S.normalizePip({ id: 'p1', mediaId: 'm', start: 0, duration: 2, rotation: -90 });
  assert.equal(pip.rotation, -90);
});

test('toJSON → fromJSON 왕복에서 각도가 그대로 (클립·레이어·PIP)', () => {
  const p = S.createProject();
  p.output = { ...p.output, width: 1080, height: 1920 };
  p.clips.push(S.normalizeClip({ id: 'c1', kind: 'video', mediaId: 'm1', sourceDuration: 10,
    start: 0, end: 5, rotation: 12.5 }));
  const layerTrack = S.addTrack(p, 'video');
  layerTrack.items.push(S.normalizeLayerItem({ id: 'L1', kind: 'video', mediaId: 'm2',
    sourceDuration: 5, start: 0, end: 3, tlStart: 1, trackId: layerTrack.id, rotation: -42 }));
  p.pips.push(S.normalizePip({ id: 'p1', mediaId: 'm3', start: 0, duration: 2, rotation: 90 }));

  const json = JSON.parse(JSON.stringify(S.toJSON(p)));
  assert.equal(json.clips[0].rotation, 12.5);
  const layerJson = (json.tracks || []).flatMap(t => t.items || []).find(it => it.id === 'L1');
  assert.ok(layerJson, '레이어가 JSON 에 없다');
  assert.equal(layerJson.rotation, -42);
  assert.equal(json.pips[0].rotation, 90);

  const back = S.fromJSON ? S.fromJSON(json) : S.hydrateProject(json);
  assert.equal(back.clips[0].rotation, 12.5, '다시 연 클립의 각도');
  const backLayer = S.videoLayers(back, 1.5).find(x => x.item.id === 'L1');
  assert.ok(backLayer, '다시 연 레이어가 그 시각에 없다');
  assert.equal(backLayer.item.rotation, -42);
  assert.equal(back.pips[0].rotation, 90);
});

test('클립 분할 — 두 조각 모두 각도를 이어받는다', () => {
  /* ui.js splitAtTime 은 S.toJSON(project).clips[idx] 를 복사해 normalizeClip 으로 두 번째 조각을 만든다 */
  const p = S.createProject();
  p.clips.push(S.normalizeClip({ id: 'c1', kind: 'video', mediaId: 'm1', sourceDuration: 10,
    start: 0, end: 6, rotation: 75 }));
  const first = p.clips[0];
  const raw = S.toJSON(p).clips[0];
  const second = S.normalizeClip({ ...raw, id: null, start: 3, end: 6 });
  first.end = 3;
  assert.equal(first.rotation, 75);
  assert.equal(second.rotation, 75, '뒤 조각도 같은 각도');
});

test('복사·붙여넣기(깊은 복사 + normalizeClip)도 각도를 유지한다', () => {
  const clip = S.normalizeClip({ id: 'c1', kind: 'video', mediaId: 'm1', sourceDuration: 10,
    start: 0, end: 6, rotation: -135 });
  const copied = JSON.parse(JSON.stringify(clip));
  copied.id = null;
  const pasted = S.normalizeClip(copied);
  assert.notEqual(pasted.id, clip.id);
  assert.equal(pasted.rotation, -135);
});

test('render-core clipMotion 이 회전을 읽는다', () => {
  const code = fs.readFileSync(path.join(__dirname, 'web', 'js', 'render-core.js'), 'utf8');
  const sandbox = {
    window: { SE: { state: S } }, console, Date, Math, JSON, Number, String, Array, Object,
    Set, Map, Boolean, parseFloat, parseInt, isFinite,
    document: { createElement: () => ({ getContext: () => ({}) }) },
  };
  sandbox.window.SE.state = S;
  vm.runInNewContext(code, sandbox, { filename: 'render-core.js' });
  const R = sandbox.window.SE.render;
  assert.ok(R && typeof R.clipMotion === 'function', 'render-core 를 불러오지 못했다');
  const clip = S.normalizeClip({ id: 'c1', kind: 'video', sourceDuration: 10, start: 0, end: 5, rotation: 45 });
  assert.equal(R.clipMotion(clip, 0).rotation, 45);
  assert.equal(R.clipMotion(S.normalizeClip({ id: 'c2', kind: 'video', sourceDuration: 10, start: 0, end: 5 }), 0).rotation, 0);
  /* 키프레임이 있어도 회전은 기본 변환 그대로 (키프레임 축은 위치·크기·투명도) */
  clip.keyframes = S.normalizeKeyframes([{ t: 0, x: 0.1, y: 0, scale: 1.2, opacity: 1 }], 5);
  assert.equal(R.clipMotion(clip, 1).rotation, 45);
});
