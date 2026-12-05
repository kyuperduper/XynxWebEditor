'use strict';

/* v66 — 타임라인의 오디오 디졸브 UI (Chromium 없이 마크업만 확인)

   같은 오디오 트랙에서 맞닿은 두 블록 경계에 ⋈ 버튼(.atr-btn)이 서고, 디졸브가 켜져 있으면
   크로스페이드 구간에 X자 밴드(.aitem-dissolve)가 그려진다. 버튼은 data-atr-a/data-atr-b 로
   두 블록을 알려 주고, 시각 표시는 pointer-events:none 이라 블록 드래그를 막지 않는다.

   실행: node --test tests/audio-dissolve-timeline.test.js
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web', 'js');

function load() {
  const sandbox = {
    window: {}, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean,
    Promise, parseFloat, parseInt, isFinite, setTimeout, clearTimeout,
    document: {
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, addEventListener() {}, appendChild() {} }),
      addEventListener() {},
    },
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    navigator: { userAgent: 'node' }, URL: {},
    addEventListener() {},
  };
  sandbox.globalThis = sandbox;
  sandbox.window.window = sandbox.window;
  Object.assign(sandbox.window, sandbox);
  vm.createContext(sandbox);
  for (const f of ['state.js', 'icons.js', 'timeline.js']) {
    vm.runInContext(fs.readFileSync(path.join(WEB, f), 'utf8'), sandbox, { filename: f });
  }
  return sandbox.window.SE;
}

function twoItems(SE, opts) {
  const o = opts || {};
  const S = SE.state;
  const p = S.createProject();
  const track = S.addTrack(p, 'audio');
  const a = S.normalizeAudioItem({
    id: 'a', mediaId: 'ma', start: 0, duration: 5, trimStart: 0, trimEnd: 4.5, sourceDuration: 5,
    transition: o.transition === undefined ? { type: 'dissolve', duration: 0.6 } : o.transition,
    trackId: track.id,
  });
  const b = S.normalizeAudioItem({
    id: 'b', mediaId: 'mb', start: o.bStart === undefined ? 5 : o.bStart, duration: 5,
    trimStart: 0.5, trimEnd: 5, sourceDuration: 5, trackId: track.id,
  });
  track.items.push(a, b);
  S.syncTracks(p);
  return { project: p, track, a, b };
}

function view(SE, pps) {
  const v = Object.create(SE.TimelineView.prototype);
  v.pps = pps || 100;
  return v;
}

test('1) 디졸브가 켜진 경계 — X자 밴드 + 켜진 ⋈ 버튼', () => {
  const SE = load();
  const { a, b } = twoItems(SE);
  const html = view(SE)._audioDissolveHtml([a, b]);
  assert.match(html, /class="aitem-dissolve cross"/, '크로스페이드 밴드');
  assert.match(html, /style="left:470\.0px;width:60\.0px"/, '4.7~5.3초 구간(0.6초)');
  assert.match(html, /class="atr-btn on"/, '켜진 상태의 경계 버튼');
  assert.match(html, /data-atr-a="a"/);
  assert.match(html, /data-atr-b="b"/);
  assert.match(html, /style="left:500\.0px"/, '경계(5초)에 버튼');
  assert.match(html, /<svg viewBox="0 0 100 100"[\s\S]*<line/, '두 대각선(디졸브 표시)');
});

test('2) 디졸브가 꺼진 경계 — 밴드 없이 ⋈ 버튼만', () => {
  const SE = load();
  const { a, b } = twoItems(SE, { transition: null });
  const html = view(SE)._audioDissolveHtml([a, b]);
  assert.doesNotMatch(html, /aitem-dissolve/, '밴드가 없다');
  assert.match(html, /class="atr-btn"/, '버튼은 있어 바로 켤 수 있다');
  assert.doesNotMatch(html, /atr-btn on/);
});

test('3) 떨어진 두 블록 — 경계 버튼을 그리지 않는다', () => {
  const SE = load();
  const { a, b } = twoItems(SE, { bStart: 6.5 });
  const html = view(SE)._audioDissolveHtml([a, b]);
  assert.equal(html, '', '이어진 경계가 아니면 아무것도 그리지 않는다');
});

test('4) 원본 여유가 없는 경계 — 점선(fade) 밴드로 구분한다', () => {
  const SE = load();
  const S = SE.state;
  const p = S.createProject();
  const track = S.addTrack(p, 'audio');
  const a = S.normalizeAudioItem({
    id: 'a', mediaId: 'ma', start: 0, duration: 4, trimStart: 0, trimEnd: 4, sourceDuration: 4,
    transition: { type: 'dissolve', duration: 0.8 }, trackId: track.id,
  });
  const b = S.normalizeAudioItem({
    id: 'b', mediaId: 'mb', start: 4, duration: 4, trimStart: 0, trimEnd: 4, sourceDuration: 4,
    trackId: track.id,
  });
  track.items.push(a, b);
  S.syncTracks(p);
  const html = view(SE)._audioDissolveHtml([a, b]);
  assert.match(html, /class="aitem-dissolve fade"/, '앞/뒤 페이드 모드 표시');
  assert.match(html, /원본 여유가 없어/, '이유를 title 로 알려 준다');
});

test('5) 세 블록 — 각 경계마다 버튼이 서고 디졸브는 켜진 곳만 밴드', () => {
  const SE = load();
  const S = SE.state;
  const { project, track, a, b } = twoItems(SE);
  const c = S.normalizeAudioItem({
    id: 'c', mediaId: 'mc', start: 10, duration: 3, trimStart: 0, trimEnd: 3, sourceDuration: 3, trackId: track.id,
  });
  track.items.push(c);
  S.syncTracks(project);
  const html = view(SE)._audioDissolveHtml(S.sortedAudioItems(project, track));
  assert.equal((html.match(/class="atr-btn/g) || []).length, 2, '경계 두 곳');
  assert.equal((html.match(/aitem-dissolve/g) || []).length, 1, '켜진 곳 한 곳만');
  assert.match(html, /data-atr-a="b" data-atr-b="c"/, 'b→c 경계에도 버튼');
});
