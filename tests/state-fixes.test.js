'use strict';

/* 상태 모델 회귀 테스트 — 코드 리뷰 수정 2건
   · v3 JSON 에서 V1(clips) 이 비어 있고 V2 레이어만 있을 때 레이어가 V1 으로 승격되어
     위치·크기·타임라인 좌표를 잃지 않는지 (state.js distributeTracks)
   · 다시 열 때 V1 보다 뒤에 있는 S2 자막 시간이 V1 길이로 잘리지 않는지 (state.js fromJSON)
   · V1 이 비어도 V2·자막·오디오가 있으면 살아 있는 프로젝트로 보는지 (state.js hasContent)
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

/* V1 이 비어 있고 V2 레이어·A2 오디오·S2 자막만 있는 v3 프로젝트 */
function v3OnlyLayers(overrides) {
  const project = {
    app: 'shorts-editor',
    version: 3,
    aspect: '9:16',
    output: { width: 1080, height: 1920, fps: 30, crf: 18, preset: 'medium' },
    audio: { volume: 1, muted: false },
    bgm: { volume: 0.3, loop: true, muted: false, name: '', mediaId: '', duration: 0, trackStart: 0, trimStart: 0, trimEnd: 0 },
    clips: [],
    subtitles: [],
    pips: [],
    sfx: [],
    tracks: [
      { id: 'v1', type: 'video', name: 'V1', order: 1, legacy: 'clips', items: [] },
      {
        id: 'v2', type: 'video', name: 'V2', order: 2, legacy: null,
        items: [{
          id: 'L1', kind: 'video', mediaId: 'm1', name: 'layer.mp4',
          start: 0, end: 2, speed: 1, volume: 0.4, muted: false,
          crop: { zoom: 1, panX: 0, panY: 0 },
          filter: { preset: 'none', brightness: 0, contrast: 1, saturation: 1 },
          transition: { type: 'none', duration: 0 },
          tlStart: 1.5, trackId: 'v2', x: 0.25, y: 0.3, scale: 0.4,
        }],
      },
      { id: 's1', type: 'subtitle', name: 'S1', order: 1, legacy: 'subtitles', items: [] },
      { id: 'a1', type: 'audio', name: 'A1', order: 1, legacy: 'bgm', items: [] },
      {
        id: 'a2', type: 'audio', name: 'A2', order: 2, legacy: null,
        items: [{
          id: 'A2i', kind: 'audio', mediaId: 'm2', name: 'a.m4a',
          start: 2, duration: 3, trimStart: 0, trimEnd: 3, sourceDuration: 3,
          loop: false, volume: 1, muted: false, fadeIn: 0, fadeOut: 0, trackId: 'a2',
        }],
      },
      {
        id: 's2', type: 'subtitle', name: 'S2', order: 2, legacy: null, hidden: false,
        items: [{ id: 'S2a', start: 4.0, end: 4.8, text: 'V1 뒤 자막', position: 'bottom' }],
      },
    ],
  };
  return Object.assign(project, overrides || {});
}

test('V1 이 비어 있어도 V2 레이어는 V1 으로 승격되지 않고 좌표를 유지한다', () => {
  const p = S.fromJSON(v3OnlyLayers());
  assert.equal((p.clips || []).length, 0, 'V1 클립은 비어 있어야 한다');
  const v2 = S.tracksOf(p, 'video').find(t => t.legacy !== 'clips');
  assert.ok(v2, 'V2 레이어 트랙이 남아 있어야 한다');
  const items = S.trackItems(p, v2);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, 'L1');
  assert.equal(items[0].tlStart, 1.5, '타임라인 위치 유지');
  assert.equal(items[0].x, 0.25, '가로 위치 유지');
  assert.equal(items[0].y, 0.3, '세로 위치 유지');
  assert.equal(items[0].scale, 0.4, '크기 유지');
  assert.equal(Number(S.duration(p).toFixed(2)), 5.0, 'A2 오디오 끝(2+3)이 프로젝트 길이');
});

test('다시 열어도 V1 이후(4.0~4.8초)의 S2 자막이 잘리지 않는다', () => {
  const p = S.fromJSON(v3OnlyLayers());
  const s2 = S.tracksOf(p, 'subtitle').find(t => t.legacy !== 'subtitles');
  assert.ok(s2, 'S2 자막 트랙이 남아 있어야 한다');
  const items = S.trackItems(p, s2);
  assert.equal(items.length, 1, 'S2 자막 1개 유지');
  assert.equal(items[0].start, 4.0, '시작 시간 유지');
  assert.equal(items[0].end, 4.8, '끝 시간 유지');
});

test('V1 이 비어 있어도 V2·오디오가 있으면 내용 있는 프로젝트다', () => {
  const p = S.fromJSON(v3OnlyLayers());
  assert.equal(S.hasContent(p), true);
  const empty = S.createProject();
  assert.equal(S.hasContent(empty), false);
});

test('legacy 없는 첫 비디오 트랙은 예전처럼 V1 으로 읽는다(하위 호환)', () => {
  const raw = {
    app: 'shorts-editor',
    output: { width: 1080, height: 1920, fps: 30 },
    clips: [],
    tracks: [{
      id: 't1', type: 'video', name: 'V1', items: [{
        id: 'c1', kind: 'video', mediaId: 'm1', start: 0, end: 2, speed: 1,
      }],
    }],
  };
  const p = S.fromJSON(raw);
  assert.equal(p.clips.length, 1, 'legacy 없는 첫 트랙은 V1 클립으로 읽힌다');
});

test('저장 → 다시 읽기 왕복에서 V2 레이어 좌표가 그대로다', () => {
  const p = S.fromJSON(v3OnlyLayers());
  const json = S.toJSON(p);
  const again = S.fromJSON(json);
  const v2 = S.tracksOf(again, 'video').find(t => t.legacy !== 'clips');
  const item = S.trackItems(again, v2)[0];
  assert.equal(item.tlStart, 1.5);
  assert.equal(item.x, 0.25);
  assert.equal(item.y, 0.3);
  assert.equal(item.scale, 0.4);
  assert.equal(again.clips.length, 0);
});
