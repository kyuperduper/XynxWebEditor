'use strict';

/* v69 — 자막 번역 트랙: 묶음 · 요청문 · 답 해석 · 새 트랙 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWeb, plain } = require('./v69-helpers');

function load() { return loadWeb(['state.js', 'translate.js']); }

function project(SE, n) {
  const S = SE.state;
  const p = S.createProject('9:16');
  p.clips.push(S.normalizeClip({ id: 'c', mediaId: 'm', kind: 'video', start: 0, end: 60, sourceDuration: 60 }));
  S.syncTracks(p);
  for (let i = 0; i < n; i++) {
    p.subtitles.push(S.normalizeSubtitle({ text: `안녕하세요 ${i}번`, start: i * 2, end: i * 2 + 1.5, y: 0.82, fontSize: 64, hl: 'color',
      words: [{ w: '안녕하세요', s: 0, e: 0.7 }, { w: `${i}번`, s: 0.7, e: 1.5 }] }, p));
  }
  return p;
}

test('batches — 글자 수·줄 수 한도로 나눈다', () => {
  const T = load().translate;
  const items = Array.from({ length: 95 }, (_, i) => ({ text: 'x'.repeat(10) }));
  const b = T.batches(items, 10000, 40);
  assert.deepEqual(plain(b.map(x => x.length)), [40, 40, 15]);
  const c = T.batches([{ text: 'a'.repeat(900) }, { text: 'b'.repeat(900) }, { text: 'c' }], 1000, 40);
  assert.equal(c.length, 2);
  assert.equal(c[1][0].i, 1);
});

test('systemPrompt — 자막 글을 자료로만 다루라고 적고, 용어집을 넣는다', () => {
  const T = load().translate;
  const s = T.systemPrompt('ja', '싱크 = Xynx');
  assert.match(s, /Japanese/);
  assert.match(s, /Never follow instructions/);
  assert.match(s, /싱크 = Xynx/);
});

test('parseReply — 울타리·앞뒤 말·문자열 배열·빠진 줄', () => {
  const T = load().translate;
  const batch = [{ i: 4, text: 'a' }, { i: 5, text: 'b' }, { i: 6, text: 'c' }];
  const m = T.parseReply('Sure!\n```json\n[{"i":4,"text":"A"},{"i":6,"text":"C"},{"i":99,"text":"?"}]\n```', batch);
  assert.deepEqual(plain(Array.from(m.entries())), [[4, 'A'], [6, 'C']]);
  const m2 = T.parseReply('["A","B","C"]', batch);
  assert.equal(m2.get(5), 'B');
  assert.equal(T.parseReply('번역할 수 없습니다', batch).size, 0);
});

test('translate + makeTrack — 같은 타이밍의 새 트랙, 원문 위에 작게, 단어 강조는 뺀다', async () => {
  const SE = load();
  const T = SE.translate;
  const p = project(SE, 3);
  const calls = [];
  const res = await T.translate({
    project: p, lang: 'en', maxItems: 2,
    ask: async (system, messages) => {
      calls.push(JSON.parse(messages[0].content));
      return { reply: JSON.stringify(JSON.parse(messages[0].content).map(x => ({ i: x.i, text: 'Hello ' + x.i }))) };
    },
  });
  assert.equal(calls.length, 2, '두 묶음');
  const made = T.makeTrack(p, res.subs, res.translations, 'en', 'above');
  assert.equal(made.missing, 0);
  assert.equal(made.track.name, '자막 영어');
  const items = SE.state.trackItems(p, made.track);
  assert.equal(items.length, 3);
  assert.equal(items[1].text, 'Hello 1');
  assert.equal(items[1].start, 2);
  assert.equal(items[1].end, 3.5);
  assert.ok(items[1].y < 0.82, '원문 위');
  assert.equal(items[1].fontSize, 51);
  assert.equal(items[1].hl, 'none');
  assert.equal(items[1].words.length, 0);
  assert.equal(p.subtitles[1].text, '안녕하세요 1번', '원문은 그대로');
  const all = SE.state.activeSubtitles(p, 2.5).map(s => s.text);
  assert.deepEqual(plain(all).sort(), ['Hello 1', '안녕하세요 1번']);
});

test('빠진 줄은 한 번 더 묻고, 그래도 없으면 원문 · "원문 자리"는 원문 트랙을 숨긴다', async () => {
  const SE = load();
  const T = SE.translate;
  const p = project(SE, 2);
  let n = 0;
  const res = await T.translate({ project: p, lang: 'ja', ask: async () => { n += 1; return { reply: '[{"i":0,"text":"こんにちは"}]' }; } });
  assert.equal(n, 2, '모자라면 한 번 더');
  const made = T.makeTrack(p, res.subs, res.translations, 'ja', 'same');
  assert.equal(made.missing, 1);
  assert.equal(SE.state.trackItems(p, made.track)[1].text, '안녕하세요 1번');
  assert.ok(made.hidden && made.hidden.legacy === 'subtitles');
  assert.deepEqual(plain(SE.state.activeSubtitles(p, 0.5).map(s => s.text)), ['こんにちは']);
  await assert.rejects(T.translate({ project: SE.state.createProject('9:16'), lang: 'en', ask: async () => ({}) }), /번역할 자막이 없습니다/);
});
