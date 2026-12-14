'use strict';

/* v69 — 말하는 단어 강조 · 자막 글꼴 · 스타일 프리셋 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWeb, makeCtx, fakeStorage, plain } = require('./v69-helpers');
const eq = (a, b, m) => assert.deepEqual(plain(a), b, m);

function base() {
  const SE = loadWeb(['state.js']);
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'm1', sourceDuration: 20, start: 0, end: 20 }));
  return { SE, S, p };
}

test('normalizeSubtitle — 글꼴·강조·단어(상대 초)를 정리하고 저장/불러오기에서 지킨다', () => {
  const { S, p } = base();
  const sub = S.normalizeSubtitle({
    text: '안녕 하세요 여러분', start: 2, end: 4, fontFamily: 'serif', hl: 'color', hlColor: '#ff0000',
    words: [{ w: '안녕', s: 0, e: 0.5 }, { w: '하세요', s: 0.6, e: 1.1 }, { w: '여러분', s: 1.2, e: 9 }, { w: '', s: 1, e: 2 }],
  }, p);
  assert.equal(sub.fontFamily, 'serif');
  assert.equal(sub.hl, 'color');
  assert.equal(sub.hlColor, '#FF0000');
  assert.equal(sub.words.length, 3);
  assert.equal(sub.words[2].e, 2, '자막 길이(2초)를 넘는 단어 끝은 잘린다');
  const bad = S.normalizeSubtitle({ text: 'x', start: 0, end: 1, fontFamily: 'comic', hl: 'blink' }, p);
  assert.equal(bad.fontFamily, 'pretendard');
  assert.equal(bad.hl, 'none');
  p.subtitles.push(sub);
  const back = S.fromJSON(JSON.parse(JSON.stringify(S.toJSON(p))));
  const r = back.subtitles[0];
  assert.equal(r.fontFamily, 'serif');
  assert.equal(r.hl, 'color');
  eq(r.words.map(w => w.w), ['안녕', '하세요', '여러분']);
});

test('wordTimings — 단어 수가 같으면 받아쓰기 시간, 다르면 글자 수 비율', () => {
  const { S, p } = base();
  const sub = S.normalizeSubtitle({
    text: '하나 둘 셋', start: 10, end: 13,
    words: [{ w: '하나', s: 0, e: 0.4 }, { w: '둘', s: 1, e: 1.3 }, { w: '셋', s: 2, e: 2.5 }],
  }, p);
  const t = S.wordTimings(sub);
  eq(t.map(w => [w.s, w.e]), [[10, 11], [11, 12], [12, 13]]);
  eq(t.map(w => [w.a, w.b]), [[0, 2], [3, 4], [5, 6]]);
  sub.text = '하나 둘 셋 넷';   /* 글을 고쳐 낱말 수가 달라졌다 */
  const t2 = S.wordTimings(sub);
  assert.equal(t2.length, 4);
  assert.equal(t2[0].s, 10);
  assert.equal(t2[3].e, 13);
  /* 글자 수 비율: 하나(2) 둘(1) 셋(1) 넷(1) = 5 */
  assert.ok(Math.abs((t2[0].e - t2[0].s) - 1.2) < 0.01);
});

test('activeWordIndex — 강조가 꺼져 있으면 -1, 켜져 있으면 그 시각의 낱말', () => {
  const { S, p } = base();
  const sub = S.normalizeSubtitle({ text: 'a bb', start: 0, end: 3, hl: 'none' }, p);
  assert.equal(S.activeWordIndex(sub, 0.5), -1);
  sub.hl = 'box';
  assert.equal(S.activeWordIndex(sub, 0.5), 0);
  assert.equal(S.activeWordIndex(sub, 2.5), 1);
  assert.equal(S.activeWordIndex(sub, 3.1), -1);
});

test('applySubPreset — 모양만 바꾸고 글·시간·위치·단어는 그대로', () => {
  const { S, p } = base();
  const sub = S.normalizeSubtitle({ text: '글', start: 1, end: 2, x: 0.3, y: 0.4, words: [{ w: '글', s: 0, e: 1 }] }, p);
  S.applySubPreset(sub, 'shorts');
  assert.equal(sub.hl, 'color');
  assert.equal(sub.background, 'outline');
  assert.equal(sub.text, '글');
  assert.equal(sub.start, 1);
  assert.equal(sub.x, 0.3);
  assert.equal(sub.words.length, 1);
  for (const pr of S.SUB_PRESETS) {
    const n = S.normalizeSubtitle(Object.assign({ text: 't', start: 0, end: 1 }, pr.style), p);
    for (const k of Object.keys(pr.style)) {
      const v = pr.style[k];
      assert.equal(typeof v === 'string' && v.startsWith('#') ? n[k].toUpperCase() : n[k], typeof v === 'string' && v.startsWith('#') ? v.toUpperCase() : v, `${pr.id}.${k} 는 정리 후에도 그대로`);
    }
  }
});

test('sub-style — 내 프리셋 저장·적용·삭제, 모든 자막 트랙에 한꺼번에', () => {
  const ls = fakeStorage();
  const SE = loadWeb(['state.js', 'sub-style.js'], { localStorage: ls });
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'm1', sourceDuration: 20, start: 0, end: 20 }));
  p.subtitles.push(S.normalizeSubtitle({ text: '하나', start: 0, end: 1, color: '#123456', fontFamily: 'mono', hl: 'box' }, p));
  const s2 = S.addTrack(p, 'subtitle');
  s2.items.push(S.normalizeSubtitle({ text: '둘', start: 1, end: 2 }, p));
  const saved = SE.subStyle.saveUserPreset('내 것', p.subtitles[0]);
  assert.ok(saved && saved.id.startsWith('user-'));
  assert.equal(SE.subStyle.userPresets().length, 1);
  assert.equal(SE.subStyle.allPresets().length, S.SUB_PRESETS.length + 1);
  const n = SE.subStyle.applyPresetAll(p, saved.id);
  assert.equal(n, 2);
  assert.equal(s2.items[0].color, '#123456');
  assert.equal(s2.items[0].fontFamily, 'mono');
  assert.equal(s2.items[0].text, '둘');
  SE.subStyle.saveUserPreset('내 것', s2.items[0]);   /* 같은 이름은 덮어쓴다 */
  assert.equal(SE.subStyle.userPresets().length, 1);
  SE.subStyle.removeUserPreset(SE.subStyle.userPresets()[0].id);
  assert.equal(SE.subStyle.userPresets().length, 0);
});

test('render-core — 줄바꿈된 자막에서 강조 낱말 위치를 찾고, 글자색 강조를 그린다', () => {
  const SE = loadWeb(['state.js', 'render-core.js'], { document: { createElement: () => ({ getContext: () => makeCtx() }) } });
  const R = SE.render;
  const text = 'ab cd\nef gh';
  const lines = ['ab ', 'cd', 'ef gh'];
  eq(Array.from(R.lineOffsets(text, lines)), [0, 3, 6]);
  eq(R.highlightSpans(text, lines, { a: 3, b: 5 }).map(x => [x.line, x.from, x.to]), [[1, 0, 2]]);
  eq(R.highlightSpans(text, lines, { a: 9, b: 11 }).map(x => [x.line, x.from, x.to]), [[2, 3, 5]]);
  assert.ok(R.fontFor({ bold: true, fontFamily: 'serif' }, 40).includes('Noto Serif KR'));

  const S = SE.state;
  const sub = S.normalizeSubtitle({ text: '하나 둘', start: 0, end: 2, hl: 'color', hlColor: '#00ff00', background: 'none' }, null, { clampTo: false });
  const ctx = makeCtx();
  R.drawSubtitle(ctx, sub, 1080, 1920, null, 1.5);   /* 둘째 낱말 시간 */
  const hits = ctx.calls.filter(c => c.op === 'fillText' && c.style === '#00FF00');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].text, '둘');
  assert.equal(hits[0].align, 'left');
  const ctx2 = makeCtx();
  sub.hl = 'box';
  R.drawSubtitle(ctx2, sub, 1080, 1920, null, 0.2);
  assert.ok(ctx2.calls.some(c => c.op === 'fill' && c.style === '#00FF00'), '상자 강조는 낱말 뒤에 색 상자를 채운다');
  const ctx3 = makeCtx();
  sub.anim = 'typewriter';
  R.drawSubtitle(ctx3, sub, 1080, 1920, null, 1.9);
  assert.ok(!ctx3.calls.some(c => c.style === '#00FF00'), '타자기 효과에서는 강조하지 않는다 (FFmpeg 와 같게)');
});

test('ai.segmentsToSubtitles — 단어 시간을 자막 시작 기준 상대 초로 옮긴다', () => {
  const SE = loadWeb(['state.js', 'ai.js']);
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'a', sourceDuration: 10, start: 0, end: 4 }));
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'b', sourceDuration: 10, start: 2, end: 8, speed: 2 }));
  const clip = p.clips[1];   /* 타임라인 4초부터, 2배속 */
  const subs = SE.ai.segmentsToSubtitles(p, clip, [{
    start: 4, end: 6, text: '빠른 말',
    words: [{ word: '빠른', start: 4, end: 4.8 }, { word: '말', start: 5, end: 6 }],
  }], { style: { hl: 'color' } });
  assert.equal(subs.length, 1);
  assert.equal(subs[0].start, 5);   /* 4 + (4-2)/2 */
  assert.equal(subs[0].hl, 'color');
  eq(subs[0].words.map(w => [w.w, w.s]), [['빠른', 0], ['말', 0.5]]);
});
