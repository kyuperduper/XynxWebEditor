'use strict';

/* 자막 · BGM · 효과음 페이드 인/아웃 (v61) 회귀 테스트

   왜: 사용자가 "오디오 맨 마지막에 등장하는거엔 페이드 기능이 안보여"라고 했다. BGM 시트에는 페이드
   조절이 아예 없었고, 효과음·자막에는 페이드 필드 자체가 없어 프리뷰·브라우저 내보내기·FFmpeg 가
   서로 다른 소리/화면을 냈다. v61 은 세 곳에 fadeIn/fadeOut(초)을 추가하고 한 곡선(S.fadeFactor)을
   프리뷰·내보내기·FFmpeg 가 함께 쓴다.

   확인 항목
   1) normalizeSubtitle · normalizeBgm · normalizeSfx 가 페이드를 0~5초로 정규화한다
   2) subtitleJSON · bgmItemJSON · serializeTrack(sfx) 가 페이드를 잃지 않는다 (저장·복원)
   3) 자막 분할·복제가 쓰는 subtitleJSON 경로에서도 페이드가 유지된다
   4) A1(BGM) 레거시 트랙 JSON 을 다시 읽어도 페이드가 살아 있다 (distributeTracks)
   5) fadeFactor — 양끝 곡선이 0→1→0 이고, 둘이 겹치면 작은 쪽을 쓴다
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const STATE_JS = fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'state.js'), 'utf8');

function load() {
  const sandbox = { window: {}, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean, parseFloat, parseInt, isFinite };
  vm.runInNewContext(STATE_JS, sandbox, { filename: 'state.js' });
  return sandbox.window.SE;
}

function projectWithClip(S) {
  const p = S.createProject();
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'm1', sourceDuration: 10, start: 0, end: 10 }));
  return p;
}

test('normalizeSubtitle — 페이드를 0~5초로 자르고 반올림한다', () => {
  const S = load().state;
  const p = projectWithClip(S);
  const a = S.normalizeSubtitle({ text: 'hi', start: 1, end: 5 }, p);
  assert.equal(a.fadeIn, 0);
  assert.equal(a.fadeOut, 0);
  const b = S.normalizeSubtitle({ text: 'hi', start: 1, end: 5, fadeIn: 2.34, fadeOut: 9 }, p);
  assert.equal(b.fadeIn, 2.34);
  assert.equal(b.fadeOut, 5, '최대 5초');
  const c = S.normalizeSubtitle({ text: 'hi', start: 1, end: 5, fadeIn: -3, fadeOut: 'x' }, p);
  assert.equal(c.fadeIn, 0);
  assert.equal(c.fadeOut, 0);
});

test('normalizeBgm — BGM 페이드도 0~5초 · 기본 0', () => {
  const S = load().state;
  const d = S.normalizeBgm({ mediaId: 'b1', duration: 30, trimEnd: 30 });
  assert.equal(d.fadeIn, 0);
  assert.equal(d.fadeOut, 0);
  const b = S.normalizeBgm({ mediaId: 'b1', duration: 30, trimEnd: 30, fadeIn: 1.5, fadeOut: 8 });
  assert.equal(b.fadeIn, 1.5);
  assert.equal(b.fadeOut, 5);
});

test('normalizeSfx — 효과음 페이드 · 기본 0', () => {
  const S = load().state;
  const kind = S.SFX_KINDS[0];
  const s = S.normalizeSfx({ kind: kind.id, start: 1 });
  assert.equal(s.fadeIn, 0);
  assert.equal(s.fadeOut, 0);
  const t = S.normalizeSfx({ kind: kind.id, start: 1, fadeIn: 0.4, fadeOut: 12 });
  assert.equal(t.fadeIn, 0.4);
  assert.equal(t.fadeOut, 5);
});

test('저장 · 복원 — 자막·BGM·효과음 페이드가 JSON 왕복에서 살아 있다', () => {
  const S = load().state;
  const p = projectWithClip(S);
  p.subtitles.push(S.normalizeSubtitle({ text: '자막', start: 1, end: 4, fadeIn: 0.8, fadeOut: 1.2 }, p));
  p.bgm = S.normalizeBgm({ mediaId: 'b1', name: 'bgm', duration: 30, trimStart: 0, trimEnd: 30,
    trackStart: 1, fadeIn: 2, fadeOut: 3 });
  p.sfx.push(S.normalizeSfx({ kind: S.SFX_KINDS[0].id, start: 2, fadeIn: 0.3, fadeOut: 0.6 }));

  const json = JSON.parse(JSON.stringify(S.toJSON(p)));
  const subJson = json.subtitles[0];
  assert.equal(subJson.fadeIn, 0.8);
  assert.equal(subJson.fadeOut, 1.2);
  assert.equal(json.bgm.fadeIn, 2);
  assert.equal(json.bgm.fadeOut, 3);
  assert.equal(json.sfx[0].fadeIn, 0.3);
  assert.equal(json.sfx[0].fadeOut, 0.6);

  const back = S.fromJSON(json);
  assert.equal(back.subtitles[0].fadeIn, 0.8);
  assert.equal(back.subtitles[0].fadeOut, 1.2);
  assert.equal(back.bgm.fadeIn, 2);
  assert.equal(back.bgm.fadeOut, 3);
  assert.equal(back.sfx[0].fadeIn, 0.3);
  assert.equal(back.sfx[0].fadeOut, 0.6);
});

test('자막 분할·복제 — subtitleJSON 경로에서 페이드가 유지된다', () => {
  const S = load().state;
  const p = projectWithClip(S);
  const sub = S.normalizeSubtitle({ text: '나눌 자막', start: 1, end: 5, fadeIn: 0.5, fadeOut: 1.5 }, p);
  p.subtitles.push(sub);
  /* ui.js splitItemAtTime 과 같은 식: subtitleJSON → id 없이 → normalizeSubtitle */
  const copy = S.normalizeSubtitle({ ...S.subtitleJSON(sub), id: null, start: 3 }, p);
  assert.equal(copy.fadeIn, 0.5);
  assert.equal(copy.fadeOut, 1.5);
  assert.notEqual(copy.id, sub.id);
  /* 복제(btnSubDup) 경로 — 원본 객체 펼치기 */
  const dup = S.normalizeSubtitle({ ...sub, id: null, start: 5.2, end: 7 }, p);
  assert.equal(dup.fadeIn, 0.5);
  assert.equal(dup.fadeOut, 1.5);
});

test('A1(BGM) 트랙 JSON 을 다시 읽어도 페이드가 살아 있다', () => {
  const S = load().state;
  const p = projectWithClip(S);
  p.bgm = S.normalizeBgm({ mediaId: 'b1', name: 'bgm', duration: 20, trimEnd: 20, fadeIn: 2.5, fadeOut: 4 });
  const json = JSON.parse(JSON.stringify(S.toJSON(p)));
  /* legacy A1 트랙을 첫 번째로 옮긴 '오래된 저장' 형태 — distributeTracks 가 project.bgm 으로 되돌린다 */
  const a1 = json.tracks.find(t => t.legacy === 'bgm');
  assert.ok(a1, 'A1 트랙이 있다');
  assert.equal(a1.items[0].fadeIn, 2.5);
  assert.equal(a1.items[0].fadeOut, 4);
  const raw = {
    app: 'shorts-editor', version: 3, aspect: '16:9',
    outputWidth: 1920, outputHeight: 1080,
    clips: [], bgm: {}, subtitles: [], pips: [], sfx: [],
    tracks: [
      { id: 'v1', type: 'video', name: 'V1', order: 1, legacy: 'clips',
        items: [{ id: 'c1', kind: 'video', mediaId: 'm1', name: 'a.mp4', start: 0, end: 10 }] },
      { id: 'a1', type: 'audio', name: 'A1', order: 1, legacy: 'bgm',
        items: [{ id: 'bgm', kind: 'audio', mediaId: 'b1', name: 'bgm', start: 1, duration: 20,
          trimStart: 0, trimEnd: 20, sourceDuration: 20, volume: 0.35, loop: true,
          fadeIn: 2.5, fadeOut: 4 }] },
    ],
  };
  const back = S.fromJSON(raw);
  assert.equal(back.bgm.mediaId, 'b1');
  assert.equal(back.bgm.fadeIn, 2.5);
  assert.equal(back.bgm.fadeOut, 4);
});

test('fadeFactor — 0→1→0 곡선, 겹치면 작은 쪽, 범위를 벗어나도 0~1', () => {
  const S = load().state;
  assert.equal(S.fadeFactor(0, 0, 1, 4), 1, '페이드 없음 = 그대로');
  assert.equal(S.fadeFactor(1, 0, 0, 4), 0, '페이드 인 시작 = 0');
  assert.equal(S.fadeFactor(1, 0, 0.5, 4), 0.5);
  assert.equal(S.fadeFactor(1, 0, 1, 4), 1);
  assert.equal(S.fadeFactor(0, 1, 4, 4), 0, '끝 = 0');
  assert.equal(S.fadeFactor(0, 1, 3.5, 4), 0.5);
  assert.equal(S.fadeFactor(0, 1, 3, 4), 1);
  /* 3초짜리 블록에 인 2 + 아웃 2 — 가운데(1.5초)에서 둘 다 0.75 씩 겹친다 → 작은 쪽 */
  assert.equal(S.fadeFactor(2, 2, 1.5, 3), 0.75);
  assert.equal(S.fadeFactor(2, 2, 0, 3), 0);
  assert.equal(S.fadeFactor(2, 2, 3, 3), 0);
  assert.equal(S.fadeFactor(5, 5, -1, 3), 0, '범위 밖은 0~1');
  assert.equal(S.fadeFactor(0, 0, 99, 3), 1);
});
