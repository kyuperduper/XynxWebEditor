'use strict';

/* V1 이 끝나고 오디오·BGM·자막만 남은 구간 (v59)
   · mapOutputTime 은 tOut > V1 클립 합(tl.total) 일 때 pastEnd = true — 마지막 클립을 활성으로 보지 않는다
   · 끝점 정각(t === tl.total)은 기존 동작 그대로(pastEnd = false) — 마지막 프레임·선택·분할 호환
   · clip 은 기존 호출부 호환을 위해 그대로 두되, 그리는 쪽(render-core)·재생하는 쪽(player)이 pastEnd 를 본다
   · render-core.drawFrame 은 pastEnd 구간에서 V1 을 그리지 않는다(검은 배경 + V2·자막만)
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const STATE_JS = fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'state.js'), 'utf8');
const RENDER_JS = fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'render-core.js'), 'utf8');

function loadState() {
  const sandbox = {
    window: {}, console, Date, Math, JSON, Number, String, Array, Object,
    Set, Map, Boolean, parseFloat, parseInt, isFinite,
  };
  vm.runInNewContext(STATE_JS, sandbox, { filename: 'state.js' });
  return sandbox.window.SE.state;
}

/* V1 클립 2초 + A1 오디오 5초 (오디오만 남는 꼬리 3초) */
function tailProject(S) {
  const p = S.createProject();
  p.clips.push(S.createClip({
    id: 'c1', kind: 'video', mediaId: 'm1', name: 'v1.mp4',
    sourceDuration: 10, start: 0, end: 2, speed: 1, volume: 1, muted: false,
  }));
  const tr = S.addTrack(p, 'audio');
  tr.items.push(S.normalizeAudioItem({
    mediaId: 'm2', name: 'bgm.m4a', start: 0, duration: 5,
    trimStart: 0, trimEnd: 5, sourceDuration: 5, trackId: tr.id,
  }, p));
  S.syncTracks(p);
  return { p, trackId: tr.id };
}

test('V1 이 끝난 구간은 pastEnd — 마지막 클립을 활성으로 되돌려 주지 않는다', () => {
  const S = loadState();
  const { p } = tailProject(S);
  assert.ok(Math.abs(S.timeline(p).total - 2) < 1e-6, 'V1 클립 합 ' + S.timeline(p).total);
  assert.ok(Math.abs(S.duration(p) - 5) < 1e-6, '프로젝트 길이 ' + S.duration(p));

  const inside = S.mapOutputTime(p, 1.0);
  assert.equal(inside.pastEnd, false);
  assert.equal(inside.clip.id, 'c1');
  assert.ok(Math.abs(inside.local - 1.0) < 1e-6);

  /* 끝점 정각 — 기존 동작(마지막 프레임) 그대로 */
  const atEnd = S.mapOutputTime(p, 2.0);
  assert.equal(atEnd.pastEnd, false, 't === tl.total 는 pastEnd 가 아니다');
  assert.equal(atEnd.clip.id, 'c1');

  for (const t of [2.01, 3.0, 4.999, 5.0]) {
    const m = S.mapOutputTime(p, t);
    assert.equal(m.pastEnd, true, 't=' + t);
    assert.equal(m.clip.id, 'c1', 'clip 은 호환을 위해 마지막 클립을 가리킨다');
    assert.ok(Math.abs(m.local - 2) < 1e-6, 'local 은 클립 끝에 붙어 있다');
  }
});

test('V1 만 있는 프로젝트 — 끝을 넘겨도 pastEnd 이고 프로젝트 길이는 그대로 끝', () => {
  const S = loadState();
  const p = S.createProject();
  p.clips.push(S.createClip({
    id: 'c1', kind: 'video', mediaId: 'm1', name: 'v1.mp4',
    sourceDuration: 10, start: 0, end: 2, speed: 1,
  }));
  S.syncTracks(p);
  assert.equal(S.mapOutputTime(p, 2).pastEnd, false);
  assert.equal(S.mapOutputTime(p, 2.5).pastEnd, true);
  assert.equal(S.mapOutputTime(p, 2).clip.id, 'c1');
});

test('클립이 없는 프로젝트는 pastEnd 가 아니라 clip 없음이다', () => {
  const S = loadState();
  const p = S.createProject();
  const m = S.mapOutputTime(p, 3.0);
  assert.equal(m.clip, null);
  assert.equal(m.pastEnd, false);
});

test('render-core.drawFrame — V1 이 끝난 구간은 마지막 프레임을 그리지 않는다(검은 배경)', () => {
  const calls = [];
  const state = loadState();
  const sandbox = {
    window: { SE: { state } }, console, Date, Math, JSON, Number, String, Array, Object,
    Set, Map, Boolean, parseFloat, parseInt, isFinite, document: { createElement: () => ({ getContext: () => null }) },
  };
  sandbox.window.SE.render = {};
  vm.runInNewContext(RENDER_JS, sandbox, { filename: 'render-core.js' });
  const R = sandbox.window.SE.render;

  const { p } = tailProject(state);
  /* 그리기 호출을 기록하는 가짜 2D 컨텍스트 */
  const ctx = new Proxy({ canvas: { width: 320, height: 180 } }, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === 'measureText') return () => ({ width: 10 });
      return (...args) => { calls.push(String(prop)); return undefined; };
    },
    set(target, prop, value) { target[prop] = value; return true; },
  });
  const src = { videoWidth: 1280, videoHeight: 720, readyState: 4, currentTime: 0, duration: 10, tagName: 'VIDEO', paused: false };
  const opts = { getSource: () => src, getPipSource: () => null };

  calls.length = 0;
  const before = R.drawFrame(ctx, p, 1.0, opts);
  assert.equal(before.pastEnd, false);
  assert.ok(calls.includes('drawImage'), 'V1 구간에서는 클립 프레임을 그린다');

  calls.length = 0;
  const after = R.drawFrame(ctx, p, 3.0, opts);
  assert.equal(after.pastEnd, true);
  assert.ok(!calls.includes('drawImage'), 'V1 이 끝난 구간에서는 클립 프레임을 그리지 않는다: ' + calls.join(','));
  assert.ok(calls.includes('fillRect'), '배경(검정)은 채운다');
});
