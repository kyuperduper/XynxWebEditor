'use strict';

/* 프로젝트 종료 시각(프리뷰 ↔ FFmpeg) 회귀 테스트
   · 영상 클립 합(6.0s)보다 마지막 자막(6.0s)이 길지 않으면 프로젝트 길이는 6.0s
   · v62 — 전환(dissolve/fade/와이프)은 경계 양쪽에 걸칠 뿐 길이를 줄이지 않는다
   · V2 레이어·A2 오디오·PIP·효과음·BGM 도 종료 시각에 포함된다
   · tests/fixtures/duration-parity.json 은 render_check.py 도 같은 파일로 렌더해
     '같은 입력 → 같은 길이' 를 확인하는 기준 프로젝트다.
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const STATE_JS = fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'state.js'), 'utf8');
const FIXTURE = path.join(__dirname, 'fixtures', 'duration-parity.json');

function loadState() {
  const sandbox = { window: {}, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean, parseFloat, parseInt, isFinite };
  vm.runInNewContext(STATE_JS, sandbox, { filename: 'state.js' });
  return sandbox.window.SE.state;
}

const S = loadState();
const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));

test('기준 프로젝트 — 영상 6.0s(전환 1개 포함) + 마지막 자막 6.0s → 프로젝트 길이 6.0s', () => {
  const p = S.fromJSON(JSON.parse(JSON.stringify(fixture)));
  const clipTotal = S.timeline(p).total;
  assert.ok(Math.abs(clipTotal - 6.0) < 1e-6, '클립 합 ' + clipTotal);
  assert.ok(Math.abs(S.duration(p) - 6.0) < 1e-6, '프로젝트 길이 ' + S.duration(p));
});

test('prepareSubtitles / fromJSON 왕복 — 끝 자막이 잘리지 않는다', () => {
  const p = S.fromJSON(JSON.parse(JSON.stringify(fixture)));
  S.prepareSubtitles(p);
  assert.equal(p.subtitles.length, 1);
  assert.equal(p.subtitles[0].end, 6.0, '자막 끝 ' + p.subtitles[0].end);
  const again = S.fromJSON(S.toJSON(p));
  assert.ok(Math.abs(S.duration(again) - 6.0) < 1e-6, '왕복 길이 ' + S.duration(again));
});

test('자막을 영상 끝 뒤에 붙이면 프로젝트 길이가 늘어난다', () => {
  const p = S.fromJSON(JSON.parse(JSON.stringify(fixture)));
  /* 자막 시트에서 끝 시각을 늘리면(그대로 대입) 프로젝트 끝도 늘어난다 */
  p.subtitles[0].end = 7.4;
  assert.ok(Math.abs(S.duration(p) - 7.4) < 1e-6, '길이 ' + S.duration(p));
});

test('S2 자막 트랙·V2 레이어·A2 오디오·PIP·효과음도 종료 시각에 들어간다', () => {
  const p = S.fromJSON(JSON.parse(JSON.stringify(fixture)));
  const s2 = S.addTrack(p, 'subtitle');
  s2.items.push(S.normalizeSubtitle({ start: 6.5, end: 7.0, text: 'S2 자막' }, p));
  /* normalizeSubtitle 이 현재 길이(7.0)로 자르지 않게 직접 값을 둔다 */
  s2.items[0].start = 6.5; s2.items[0].end = 7.0;
  assert.ok(Math.abs(S.duration(p) - 7.0) < 1e-6, 'S2 ' + S.duration(p));

  const v2 = S.addTrack(p, 'video');
  v2.items.push(S.normalizeLayerItem({ mediaId: 'm1', kind: 'video', name: 'layer', start: 0, end: 1, tlStart: 8.0, trackId: v2.id }));
  assert.ok(Math.abs(S.duration(p) - 9.0) < 1e-6, 'V2 ' + S.duration(p));

  const a2 = S.addTrack(p, 'audio');
  a2.items.push(S.normalizeAudioItem({ mediaId: 'm2', name: 'a', start: 9.0, duration: 1.5, trackId: a2.id }, p));
  assert.ok(Math.abs(S.duration(p) - 10.5) < 1e-6, 'A2 ' + S.duration(p));

  p.pips.push(S.normalizePip({ mediaId: 'm3', kind: 'image', start: 10.0, duration: 1.2 }, p));
  assert.ok(Math.abs(S.duration(p) - 11.2) < 1e-6, 'PIP ' + S.duration(p));

  p.sfx.push(S.normalizeSfx({ kind: 'pop', start: 11.0, duration: 0.5 }, p));
  assert.ok(Math.abs(S.duration(p) - 11.2) < 1e-6, 'SFX·PIP 끝 ' + S.duration(p));

  p.bgm.mediaId = 'm9'; p.bgm.duration = 4; p.bgm.trimStart = 0; p.bgm.trimEnd = 4; p.bgm.trackStart = 12;
  assert.ok(Math.abs(S.duration(p) - 16.0) < 1e-6, 'BGM ' + S.duration(p));
});

test('자막만 있는 구간도 프리뷰가 멈추지 않고 끝까지 그린다', () => {
  const p = S.fromJSON(JSON.parse(JSON.stringify(fixture)));
  /* 5.8~6.0 은 클립이 끝난 뒤지만 자막이 남아 있는 구간 */
  const map = S.mapOutputTime(p, 5.9);
  assert.ok(map.clip, '마지막 클립 위에 자막이 얹힌다');
  const subs = S.activeSubtitles(p, 5.9);
  assert.equal(subs.length, 1, '5.9초에 자막이 보인다');
});
