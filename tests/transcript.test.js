'use strict';

/* v69 — 대본 편집(단어를 지우면 영상이 잘린다) · 군말 자동 고르기 · 자막 단어까지 당기는 리플 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWeb, plain } = require('./v69-helpers');

const eq = (a, b, m) => assert.deepEqual(plain(a), b, m);

function setup() {
  const SE = loadWeb(['state.js', 'autocut.js', 'transcript.js']);
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'm1', sourceDuration: 20, start: 0, end: 10 }));
  /* 0~4초: "안녕 음 여러분 반가워요" — 단어 시간이 있다 */
  p.subtitles.push(S.normalizeSubtitle({
    text: '안녕 음 여러분 반가워요', start: 0, end: 4,
    words: [{ w: '안녕', s: 0, e: 0.8 }, { w: '음', s: 1, e: 1.6 }, { w: '여러분', s: 1.6, e: 2.6 }, { w: '반가워요', s: 2.8, e: 3.8 }],
  }, p));
  p.subtitles.push(S.normalizeSubtitle({ text: '다음 문장', start: 5, end: 7 }, p));
  return { SE, S, p };
}

test('isFiller — 낱말 전체가 군말일 때만', () => {
  const { SE } = setup();
  const T = SE.transcript;
  for (const w of ['음', '음...', '어어', 'Um,', 'uh', '으으으음', 'Hmm']) assert.equal(T.isFiller(w), true, w);
  for (const w of ['음악', '어제', 'umbrella', '아버지', '']) assert.equal(T.isFiller(w), false, w);
});

test('collectWords · removalSpans — 단어 시간과 가까운 구간 합치기', () => {
  const { SE } = setup();
  const T = SE.transcript;
  const p = setup().p;
  const words = T.collectWords(p);
  assert.equal(words.length, 6);
  eq(words.slice(0, 4).map(w => [w.w, w.start, w.end, w.filler]), [
    ['안녕', 0, 1, false], ['음', 1, 1.6, true], ['여러분', 1.6, 2.8, false], ['반가워요', 2.8, 4, false],
  ]);
  assert.equal(words[4].timed, false, '단어 정보가 없는 자막은 글자 비율');
  eq(T.findFillers(words), [words[1].key]);
  eq(T.removalSpans(words, [words[1].key, words[2].key]), [{ start: 1, end: 2.8 }]);
  eq(T.removalSpans(words, [words[0].key, words[3].key]), [{ start: 0, end: 1 }, { start: 2.8, end: 4 }]);
});

test('applyCuts — 군말을 지우면 영상이 그만큼 짧아지고 자막 글·단어도 당겨진다', () => {
  const { SE, S, p } = setup();
  const T = SE.transcript;
  const before = S.duration(p);
  const words = T.collectWords(p);
  const res = T.applyCuts(p, T.findFillers(words));
  assert.equal(res.ok, true);
  assert.equal(res.removedSec, 0.6);
  assert.ok(Math.abs(S.duration(p) - (before - 0.6)) < 0.01);
  assert.equal(p.clips.length, 2, '클립이 군말 앞뒤 두 조각으로 나뉜다');
  const first = p.subtitles[0];
  assert.equal(first.text, '안녕 여러분 반가워요', '지운 낱말은 자막 글에서도 빠진다');
  eq(first.words.map(w => [w.w, w.s]), [['안녕', 0], ['여러분', 1], ['반가워요', 2.2]]);
  assert.equal(first.end, 3.4);
  assert.equal(p.subtitles[1].start, 4.4, '뒤 자막도 당겨진다');
});

test('applyCuts — 자막 전체 단어를 지우면 자막도 사라지고, S2 트랙도 함께 당겨진다', () => {
  const { SE, S, p } = setup();
  const T = SE.transcript;
  const s2 = S.addTrack(p, 'subtitle');
  s2.items.push(S.normalizeSubtitle({ text: 'Hello everyone', start: 0, end: 4, words: [{ w: 'Hello', s: 0, e: 1 }, { w: 'everyone', s: 1.6, e: 2.6 }] }, p));
  s2.items.push(S.normalizeSubtitle({ text: 'next', start: 5, end: 7 }, p));
  const words = T.collectWords(p);
  const keys = words.filter(w => w.subId === p.subtitles[0].id).map(w => w.key);
  const res = T.applyCuts(p, keys);
  assert.equal(res.ok, true);
  assert.equal(p.subtitles.length, 1);
  assert.equal(p.subtitles[0].text, '다음 문장');
  assert.equal(p.subtitles[0].start, 1);
  assert.equal(s2.items.length, 1, 'S2 의 같은 구간 자막도 단어가 다 잘려 사라진다');
  assert.equal(s2.items[0].start, 1);
});

test('planCuts — 역재생·사진 클립은 건너뛰고, 2배속 클립은 원본 시간으로 바꾼다', () => {
  const SE = loadWeb(['state.js', 'autocut.js', 'transcript.js']);
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'a', sourceDuration: 20, start: 2, end: 10, speed: 2 }));
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'b', sourceDuration: 20, start: 0, end: 4, reverse: true }));
  const { plans, skipped } = SE.transcript.planCuts(p, [{ start: 1, end: 2 }, { start: 5, end: 6 }]);
  assert.equal(plans.length, 1);
  eq(plans[0].keepSegments, [{ start: 2, end: 4 }, { start: 6, end: 10 }]);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].reason, 'reverse');
});
