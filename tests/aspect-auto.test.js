'use strict';

/* 첫 미디어 비율 자동 선택 · 빈 프로젝트 안전영역 판단 회귀 테스트 (state.js)
   · 가로 영상(w > h) → 16:9 · 세로 영상(h > w) → 9:16 · 정사각(w === h) → 1:1
   · 프리셋과 정확히 맞는 비율(4:5 등)은 그 프리셋을 그대로 쓴다
   · 해상도를 모르면 비율을 바꾸지 않는다('')
   · hasVisualMedia — 클립·V2 레이어·PIP 가 있을 때만 true (자막·BGM·효과음만 있으면 false)
     → 빈 캔버스에서는 안전영역 점선 프레임을 그리지 않는다
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadState() {
  const code = fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'state.js'), 'utf8');
  const sandbox = { window: {}, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean, parseFloat, parseInt, isFinite };
  vm.runInNewContext(code, sandbox, { filename: 'state.js' });
  return sandbox.window.SE.state;
}

const S = loadState();

test('가로 영상(1920×1080) → 16:9', () => {
  assert.equal(S.aspectForMedia(1920, 1080), '16:9');
  assert.equal(S.aspectForMedia(1280, 720), '16:9');
  assert.equal(S.aspectForMedia(3840, 2160), '16:9');
});

test('세로 영상(1080×1920) → 9:16', () => {
  assert.equal(S.aspectForMedia(1080, 1920), '9:16');
  assert.equal(S.aspectForMedia(720, 1280), '9:16');
  assert.equal(S.aspectForMedia(1080, 1440), '9:16', '3:4 처럼 프리셋에 없는 세로 비율은 9:16');
});

test('정사각(1080×1080) → 1:1', () => {
  assert.equal(S.aspectForMedia(1080, 1080), '1:1');
  assert.equal(S.aspectForMedia(512, 512), '1:1');
});

test('프리셋과 정확히 맞는 비율은 그 프리셋을 쓴다', () => {
  assert.equal(S.aspectForMedia(1080, 1350), '4:5');
  assert.equal(S.aspectForMedia(1921, 1080), '16:9');
});

test('해상도를 모르면 비율을 고르지 않는다', () => {
  assert.equal(S.aspectForMedia(0, 0), '');
  assert.equal(S.aspectForMedia(0, 1080), '');
  assert.equal(S.aspectForMedia(undefined, undefined), '');
  assert.equal(S.aspectForMedia('abc', 'def'), '');
});

test('적용하면 출력 해상도도 그 비율로 바뀐다', () => {
  const p = S.createProject();
  assert.equal(p.aspect, '9:16');
  S.applyAspect(p, S.aspectForMedia(1920, 1080));
  assert.equal(p.aspect, '16:9');
  assert.equal(p.output.width, 1920);
  assert.equal(p.output.height, 1080);
});

test('빈 프로젝트는 화면에 그릴 미디어가 없다 — 안전영역 숨김', () => {
  const p = S.createProject();
  assert.equal(S.hasVisualMedia(p), false);
});

test('자막·BGM 만 있는 프로젝트도 안전영역을 그리지 않는다', () => {
  const p = S.createProject();
  p.subtitles = [{ id: 's1', start: 0, end: 2, text: '자막', x: 0.5, y: 0.8, fontSize: 60, color: '#FFFFFF', background: 'box' }];
  p.bgm = { ...p.bgm, mediaId: 'bgm', name: 'bgm.mp3' };
  p.sfx = [{ id: 'f1', kind: 'whoosh', name: '휙', start: 0.5, duration: 0.6, volume: 0.8 }];
  assert.equal(S.hasVisualMedia(p), false);
});

test('클립이 들어오면 안전영역을 그린다', () => {
  const p = S.createProject();
  p.clips = [{ id: 'c1', kind: 'video', mediaId: 'm1', start: 0, end: 2, speed: 1 }];
  assert.equal(S.hasVisualMedia(p), true);
});

test('V1 이 비고 V2 레이어만 있어도 미디어가 있는 것으로 본다', () => {
  const p = S.createProject();
  const v2 = (p.tracks || []).find(t => t.id === 'v2') || null;
  const track = v2 || { id: 'v2', type: 'video', name: 'V2', order: 2, legacy: null, items: [] };
  track.items = [{ id: 'L1', kind: 'video', mediaId: 'm1', start: 0, end: 2, speed: 1, tlStart: 0, trackId: 'v2' }];
  if (!v2) p.tracks.push(track);
  assert.equal(S.hasVisualMedia(p), true);
});

test('PIP 만 있어도 미디어가 있는 것으로 본다', () => {
  const p = S.createProject();
  p.pips = [{ id: 'p1', mediaId: 'm2', kind: 'image', start: 0, duration: 2, x: 0.5, y: 0.5, scale: 0.3 }];
  assert.equal(S.hasVisualMedia(p), true);
});

test('미디어가 연결되지 않은 빈 클립만 있으면 그릴 것이 없다', () => {
  const p = S.createProject();
  p.clips = [{ id: 'c1', kind: 'video', mediaId: '', start: 0, end: 2, speed: 1 }];
  assert.equal(S.hasVisualMedia(p), false);
});
