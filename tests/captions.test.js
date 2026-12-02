'use strict';

/* captions.js — 자막 목록·SRT 회귀 테스트
   · S1 + S2 자막 트랙을 타임라인 순서로 모은다
   · SRT 시간 형식과 빈 자막 처리
   · 한 줄 교정은 글만 바꾸고 시간은 건드리지 않는다
   · 이전/다음 이동 경계
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const JS = path.join(__dirname, '..', 'web', 'js');
const STATE_JS = fs.readFileSync(path.join(JS, 'state.js'), 'utf8');
const CAPTIONS_JS = fs.readFileSync(path.join(JS, 'captions.js'), 'utf8');

function load() {
  const sandbox = { window: {}, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean, parseFloat, parseInt, isFinite };
  vm.runInNewContext(STATE_JS, sandbox, { filename: 'state.js' });
  vm.runInNewContext(CAPTIONS_JS, sandbox, { filename: 'captions.js' });
  return sandbox.window.SE;
}

function projectWithCaptions(SE) {
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'm1', sourceDuration: 8, start: 0, end: 8 }));
  p.subtitles.push(S.normalizeSubtitle({ text: '첫 번째 대사', start: 0.5, end: 2.0 }, p));
  p.subtitles.push(S.normalizeSubtitle({ text: '  ', start: 3.0, end: 3.5 }, p));
  const s2 = S.addTrack(p, 'subtitle');
  s2.items.push(S.normalizeSubtitle({ text: 'S2 두 번째 대사', start: 1.0, end: 2.5 }, p));
  s2.items.push(S.normalizeSubtitle({ text: 'S2 마지막 대사', start: 6.0, end: 7.2 }, p));
  return p;
}

test('collect — S1·S2 자막을 시간 순으로 모으고 빈 자막은 뺀다', () => {
  const SE = load();
  const list = SE.captions.collect(projectWithCaptions(SE));
  assert.equal(list.length, 3, list.map(x => x.text).join(' | '));
  assert.equal(list.map(x => x.text).join('|'), '첫 번째 대사|S2 두 번째 대사|S2 마지막 대사');
  assert.equal(list[0].trackName, 'S1');
  assert.equal(list[1].trackName, 'S2');
  assert.ok(list[0].sub && typeof list[0].sub === 'object', '실제 자막 객체를 들고 있다');
});

test('toSRT — 표준 SRT 형식과 타임스탬프', () => {
  const SE = load();
  const list = SE.captions.collect(projectWithCaptions(SE));
  const srt = SE.captions.toSRT(list);
  assert.match(srt, /^1\n00:00:00,500 --> 00:00:02,000\n첫 번째 대사\n/);
  assert.match(srt, /2\n00:00:01,000 --> 00:00:02,500\nS2 두 번째 대사\n/);
  assert.equal(SE.captions.toSRT([]), '');
  assert.equal(SE.captions.srtStamp(3661.25), '01:01:01,250');
});

test('setText — 글만 바꾸고 시간은 그대로', () => {
  const SE = load();
  const list = SE.captions.collect(projectWithCaptions(SE));
  const first = list[0];
  const before = { start: first.sub.start, end: first.sub.end, x: first.sub.x };
  assert.equal(SE.captions.setText(first.sub, '고친 첫 대사'), true);
  assert.equal(first.sub.text, '고친 첫 대사');
  assert.equal([first.sub.start, first.sub.end, first.sub.x].join(','), [before.start, before.end, before.x].join(','));
  assert.equal(SE.captions.setText(first.sub, '고친 첫 대사'), false, '같은 글은 변경 없음');
  SE.captions.setText(first.sub, 'x'.repeat(400));
  assert.equal(first.sub.text.length, 240, '자막 길이 상한');
});

test('step — 이전/다음 자막 이동과 양 끝 경계', () => {
  const SE = load();
  const list = SE.captions.collect(projectWithCaptions(SE));
  assert.equal(SE.captions.step(list, -1, 1), 0);
  assert.equal(SE.captions.step(list, -1, -1), 2);
  assert.equal(SE.captions.step(list, 0, 1), 1);
  assert.equal(SE.captions.step(list, 2, 1), -1);
  assert.equal(SE.captions.step(list, 0, -1), -1);
  assert.equal(SE.captions.step([], 0, 1), -1);
});

test('label — 트랙 이름과 시작 시각', () => {
  const SE = load();
  const list = SE.captions.collect(projectWithCaptions(SE));
  assert.equal(SE.captions.label(list[0]), 'S1 · 0:00.5');
  assert.equal(SE.captions.label(list[2]), 'S2 · 0:06.0');
});
