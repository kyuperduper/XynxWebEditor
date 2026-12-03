'use strict';

/* 오디오 분리(J·L 컷) 회귀 테스트 — state.detachClipAudio
   1) V1 비디오 클립의 소리만 A 오디오 트랙 블록으로 떼어 내고 원본 클립은 음소거된다
   2) 떼어 낸 블록은 원본 영상 전체 길이(sourceDuration)를 들고 있어 영상보다 길게 늘일 수 있다
   3) 같은 구간을 두 번 분리하지 않는다 (allowDuplicate 로만 다시 만든다)
   4) 사진·프리즈·원본 없는 클립은 분리하지 않는다
   5) 그 시각에 비어 있는 레인을 먼저 쓰고, 없으면 A 트랙을 새로 만든다 (겹치지 않게)
   6) 저장 → 다시 열기(JSON 왕복)를 거쳐도 분리된 오디오와 음소거가 유지된다
   7) 원본 비디오 클립을 잘라내거나 지워도 오디오 블록은 남아 계속 재생된다
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadState() {
  const code = fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'state.js'), 'utf8');
  const sandbox = {
    window: {}, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean,
    parseFloat, parseInt, isFinite,
  };
  vm.runInNewContext(code, sandbox, { filename: 'state.js' });
  return sandbox.window.SE.state;
}

const S = loadState();

function videoProject() {
  const p = S.createProject();
  p.clips.push(S.normalizeClip({
    id: 'v1a', kind: 'video', mediaId: 'm1', name: 'take.mp4',
    sourceDuration: 12, start: 1.5, end: 5, speed: 1, volume: 0.8,
  }));
  p.clips.push(S.normalizeClip({
    id: 'v1b', kind: 'video', mediaId: 'm2', name: 'second.mp4',
    sourceDuration: 8, start: 0, end: 3, speed: 1,
  }));
  S.syncTracks(p);
  return p;
}

function audioTracks(p) { return S.tracksOf(p, 'audio').filter(t => !t.legacy); }
function allAudioItems(p) { return audioTracks(p).flatMap(t => S.trackItems(p, t)); }

test('1) 비디오 클립의 소리를 오디오 트랙으로 떼어 내고 원본은 음소거된다', () => {
  const p = videoProject();
  const clip = p.clips[0];
  const res = S.detachClipAudio(p, 'v1a');
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(clip.muted, true, '원본 클립은 음소거');
  const item = allAudioItems(p)[0];
  assert.equal(item.mediaId, 'm1');
  assert.equal(item.sourceKind, 'video', '영상에서 분리한 소리임을 남긴다');
  assert.equal(+item.start.toFixed(3), 0, '타임라인 시작 위치 = 클립 시작(0초)');
  assert.equal(+item.trimStart.toFixed(3), 1.5, '클립의 원본 시작이 trimStart 로');
  assert.equal(+item.trimEnd.toFixed(3), 5, '클립의 원본 끝이 trimEnd 로');
  assert.ok(Math.abs(S.audioItemDuration(item) - 3.5) < 0.01, '블록 길이 = 클립 길이');
  assert.equal(+item.volume.toFixed(3), 0.8, '클립 볼륨을 그대로 이어받는다');
  const track = audioTracks(p).find(t => S.trackItems(p, t).some(it => it.id === item.id));
  assert.ok(track && /^A\d+$/.test(track.name), '자유 오디오 트랙(A1·A2…)에 놓인다: ' + (track && track.name));
});

test('2) 떼어 낸 블록은 원본 영상 전체 길이까지 늘일 수 있다 (영상보다 긴 J 컷)', () => {
  const p = videoProject();
  const res = S.detachClipAudio(p, 'v1a');
  assert.equal(res.ok, true);
  const item = res.item;
  assert.equal(+item.sourceDuration.toFixed(3), 12, '원본 전체 길이(12초)를 들고 있다');
  /* 영상 클립은 3.5초지만 원본은 12초 — trimEnd 를 10초로 늘려도 원본 안이다 */
  item.trimEnd = 10;
  item.duration = 8.5;
  assert.ok(S.audioItemSourceAt(item, 8.4) <= 12, '원본 범위 안에서 소리를 읽는다');
  assert.equal(+S.audioItemSourceAt(item, 0.5).toFixed(3), 2.0, 'trimStart 부터 이어 읽는다');
});

test('3) 같은 구간은 두 번 분리하지 않는다', () => {
  const p = videoProject();
  assert.equal(S.detachClipAudio(p, 'v1a').ok, true);
  const again = S.detachClipAudio(p, 'v1a');
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'detached');
  assert.equal(allAudioItems(p).length, 1, '오디오 블록은 하나만');
  const forced = S.detachClipAudio(p, 'v1a', { allowDuplicate: true });
  assert.equal(forced.ok, true, '명시적으로 허용하면 또 만든다');
  assert.equal(allAudioItems(p).length, 2);
});

test('4) 사진·프리즈·원본 없는 클립은 분리하지 않는다', () => {
  const p = videoProject();
  p.clips.push(S.normalizeClip({ id: 'pic', kind: 'image', mediaId: '', start: 0, end: 3 }));
  assert.equal(S.detachClipAudio(p, 'pic').reason, 'image');
  const freeze = S.normalizeClip({ id: 'fz', kind: 'freeze', mediaId: 'm1', start: 0, end: 2, freezeAt: 1 });
  p.clips.push(freeze);
  assert.equal(S.detachClipAudio(p, 'fz').reason, 'freeze');
  const noMedia = S.normalizeClip({ id: 'nm', kind: 'video', mediaId: '', start: 0, end: 2 });
  p.clips.push(noMedia);
  assert.equal(S.detachClipAudio(p, 'nm').reason, 'no-media');
  assert.equal(allAudioItems(p).length, 0);
});

test('5) 비어 있는 레인을 먼저 쓰고, 겹치면 새 트랙을 만든다', () => {
  const p = videoProject();
  const first = S.detachClipAudio(p, 'v1a');
  assert.equal(first.ok, true);
  const lane1 = first.track.id;
  /* 두 번째 클립은 타임라인 3.5초에서 시작 — 첫 블록(0~3.5초)과 겹치지 않으므로 같은 레인 */
  const second = S.detachClipAudio(p, 'v1b');
  assert.equal(second.ok, true);
  assert.equal(second.track.id, lane1, '겹치지 않으면 같은 A 레인을 다시 쓴다');
  /* 같은 구간에 하나 더 놓으면 새 레인 */
  const third = S.detachClipAudio(p, 'v1a', { allowDuplicate: true });
  assert.equal(third.ok, true);
  assert.notEqual(third.track.id, lane1, '같은 시각에 겹치면 새 레인');
  assert.equal(audioTracks(p).length, 2);
});

test('6) 저장 → 다시 열기(JSON 왕복)에도 분리된 오디오와 음소거가 남는다', () => {
  const p = videoProject();
  S.detachClipAudio(p, 'v1a');
  const json = JSON.parse(JSON.stringify(S.toJSON(p)));
  const back = S.fromJSON(json);
  const clip = back.clips.find(c => c.id === 'v1a');
  assert.equal(clip.muted, true, '다시 열어도 클립은 음소거');
  const items = allAudioItems(back);
  assert.equal(items.length, 1);
  assert.equal(items[0].mediaId, 'm1');
  assert.equal(items[0].sourceKind, 'video');
  assert.ok(Math.abs(items[0].trimStart - 1.5) < 0.01 && Math.abs(items[0].trimEnd - 5) < 0.01);
});

test('7) 원본 비디오를 잘라내거나 지워도 오디오 블록은 남아 계속 재생된다', () => {
  const p = videoProject();
  S.detachClipAudio(p, 'v1a');
  /* V1 클립을 지운다 (영상은 사라지고 오디오만 남는 J 컷) */
  p.clips = p.clips.filter(c => c.id !== 'v1a');
  S.syncTracks(p);
  const active = S.activeAudioItems(p, 1.0);
  assert.equal(active.length, 1, '1초 지점에서 분리된 소리가 살아 있다');
  assert.equal(active[0].item.mediaId, 'm1');
  assert.ok(Math.abs(active[0].local - 1.0) < 0.01);
  assert.ok(Math.abs(S.audioItemSourceAt(active[0].item, active[0].local) - 2.5) < 0.01,
    '원본 2.5초(trimStart 1.5 + 1.0)를 읽는다');
  /* 영상을 더 자르고 클립을 하나 더 지워도 남는다 */
  p.clips = p.clips.filter(c => c.id !== 'v1b');
  S.syncTracks(p);
  assert.equal(S.activeAudioItems(p, 2.0).length, 1);
});
