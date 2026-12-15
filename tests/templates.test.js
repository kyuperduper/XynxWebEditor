'use strict';

/* v69 — 텍스트 템플릿 · 스티커 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadWeb, plain } = require('./v69-helpers');

const load = () => loadWeb(['state.js', 'motion.js', 'templates.js']);

test('텍스트 템플릿 — 모든 값이 카드 규칙 안이라 정규화해도 그대로다 (프리뷰·FFmpeg 같은 필드)', () => {
  const SE = load();
  const S = SE.state;
  const T = SE.templates;
  assert.ok(T.TEXT_TEMPLATES.length >= 8);
  const ids = new Set();
  for (const t of T.TEXT_TEMPLATES) {
    assert.ok(!ids.has(t.id), '중복 id ' + t.id); ids.add(t.id);
    const m = plain(T.templateMotion(t.id));
    for (const [k, v] of Object.entries(t.motion)) assert.deepEqual(m[k], v, `${t.id}.${k}`);
    assert.ok(S.MOTION_LAYOUT_IDS.includes(m.layout) && S.MOTION_ANIM_IDS.includes(m.anim));
  }
  assert.equal(T.templateMotion('없음'), null);
});

test('applyTemplate — 문구는 지키고 모양만, 빈 카드엔 템플릿 문구', () => {
  const SE = load();
  const T = SE.templates;
  const S = SE.state;
  const mine = S.normalizeMotion({ layout: 'title', title: '우리 가족 여행', subtitle: '', eyebrow: '', anim: 'none', accent: '#000000' });
  const out = plain(T.applyTemplate(mine, 'neon'));
  assert.equal(out.title, '우리 가족 여행');
  assert.equal(out.eyebrow, '');
  assert.equal(out.layout, 'center');
  assert.equal(out.accent, '#FF2BD6');
  assert.equal(out.anim, 'zoomIn');
  const empty = plain(T.applyTemplate(S.normalizeMotion({ layout: 'color' }), 'subscribe'));
  assert.equal(empty.title, '구독하고\n다음 편 받기');
  const replaced = plain(T.applyTemplate(mine, 'minimal', { keepText: false }));
  assert.equal(replaced.title, 'Less, but better');
});

/* 아주 작은 XML 검사: 태그가 짝이 맞고, 속성 따옴표가 닫히는지 */
function wellFormed(xml) {
  const stack = [];
  const re = /<(\/?)([a-zA-Z]+)((?:\s+[a-zA-Z:-]+="[^"<]*")*)\s*(\/?)>/g;
  let m, last = 0, text = '';
  while ((m = re.exec(xml))) {
    text += xml.slice(last, m.index); last = re.lastIndex;
    if (m[1]) { if (stack.pop() !== m[2]) return false; }
    else if (!m[4]) stack.push(m[2]);
  }
  text += xml.slice(last);
  return stack.length === 0 && !/[<>]/.test(text);
}

test('스티커 — SVG 가 올바르고, 색·글자를 바꿀 수 있고, 글자는 이스케이프된다', () => {
  const SE = load();
  const T = SE.templates;
  assert.ok(T.STICKERS.length >= 10);
  for (const st of T.STICKERS) {
    for (const color of T.STICKER_COLORS) {
      const svg = T.stickerSvg(st.id, { color });
      assert.ok(wellFormed(svg), `${st.id} ${color}`);
      assert.ok(svg.includes(color.toUpperCase()), `${st.id} 색 ${color}`);
    }
  }
  const evil = T.stickerSvg('bubble', { text: '<b>&"' });
  assert.ok(wellFormed(evil));
  assert.ok(evil.includes('&lt;b&gt;&amp;&quot;'));
  assert.ok(T.stickerSvg('burst', { text: '' }).includes('>NEW<'), '빈 글자는 기본 문구');
  assert.ok(T.stickerSvg('tag', { text: '123456789' }).includes('>12345678<'), '8자까지');
  assert.ok(T.stickerSvg('star', { color: 'red' }).includes('#FFD34E'), '잘못된 색은 기본색');
  assert.equal(T.stickerSvg('nope'), '');
});

test('스티커 — 바탕색에 맞는 글자색과 파일 이름', () => {
  const SE = load();
  const T = SE.templates;
  assert.equal(T.inkOn('#FFD34E'), '#111111');
  assert.equal(T.inkOn('#111111'), '#FFFFFF');
  assert.equal(T.inkOn('#FF3B3B'), '#FFFFFF');
  assert.ok(T.stickerSvg('subscribe', { color: '#FFFFFF' }).includes('fill="#111111"'));
  assert.equal(T.fileName('heart', { color: '#FF3B3B' }), 'sticker-heart-ff3b3b.png');
});
