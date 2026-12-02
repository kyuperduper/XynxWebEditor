'use strict';

/* 무음 컷 후보 미리 듣기 — 후보(silences)에서 남길 구간 계산
   · 고른 무음만 지우고 나머지는 남긴다
   · 클립이 쓰는 구간([start,end]) 밖의 후보는 무시한다
   · 전부 무음이면 남길 구간이 없고, 무음이 없으면 클립 전체가 남는다
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load() {
  const sandbox = { window: {}, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean, isFinite };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'state.js'), 'utf8'), sandbox, { filename: 'state.js' });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'autocut.js'), 'utf8'), sandbox, { filename: 'autocut.js' });
  return sandbox.window.SE.autocut;
}

const AC = load();

test('keepSegmentsFromSilences — 고른 무음만 지운다', () => {
  const keep = AC.keepSegmentsFromSilences(
    [{ start: 1, end: 2 }, { start: 4, end: 4.5 }], 0, 6);
  assert.equal(keep.map(s => `${s.start}-${s.end}`).join(','), '0-1,2-4,4.5-6');
});

test('keepSegmentsFromSilences — 클립 구간 밖 후보는 무시 · 앞뒤 무음도 자른다', () => {
  const keep = AC.keepSegmentsFromSilences(
    [{ start: 0, end: 0.8 }, { start: 2.5, end: 5 }, { start: 5.2, end: 8 }], 1, 4);
  assert.equal(keep.map(s => `${s.start}-${s.end}`).join(','), '1-2.5');
});

test('keepSegmentsFromSilences — 전부 무음이면 빈 배열, 무음이 없으면 전체', () => {
  assert.equal(AC.keepSegmentsFromSilences([{ start: 0, end: 3 }], 0, 3).length, 0);
  const all = AC.keepSegmentsFromSilences([], 0.5, 2.5);
  assert.equal(all.map(s => `${s.start}-${s.end}`).join(','), '0.5-2.5');
});

test('후보를 미리 듣고 고른 구간만 자르면 남는 길이가 맞는다', () => {
  const sandbox = { window: {}, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean, isFinite };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'state.js'), 'utf8'), sandbox, { filename: 'state.js' });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'autocut.js'), 'utf8'), sandbox, { filename: 'autocut.js' });
  const SE = sandbox.window.SE;
  const p = SE.state.createProject();
  p.clips.push(SE.state.createClip({ kind: 'video', mediaId: 'm1', sourceDuration: 6, start: 0, end: 6 }));
  /* 1~2초와 4~4.5초만 무음으로 고른다 → 4.5초가 남는다 */
  const keep = SE.autocut.keepSegmentsFromSilences([{ start: 1, end: 2 }, { start: 4, end: 4.5 }], 0, 6);
  const out = SE.autocut.cutClip(p, p.clips[0].id, keep);
  assert.equal(out.changed, true);
  assert.ok(Math.abs(SE.state.duration(p) - 4.5) < 1e-6, '남는 길이 ' + SE.state.duration(p));
});
