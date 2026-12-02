'use strict';

/* 편집 기록(Undo/Redo) 회귀 테스트 — 실제 state.js · history.js 를 vm 에서 돌린다.

   고친 결함: bind() 가 초기 JSON 을 '마지막 상태'로 넣어 두어 초기화 직후 첫 편집의
   before() 가 같은 상태로 판정 → 첫 Undo 가 아무것도 되돌리지 못했다.
   또 toJSON 의 exportedAt(저장 시각)이 스냅샷마다 달라 중복 판정 자체가 흔들렸다. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web');

function load() {
  const win = {};
  const sandbox = {
    window: win, console, setTimeout, clearTimeout, Date, Math, JSON, Number, String,
    Array, Object, Set, Map, Boolean, Promise, Error, isFinite, parseFloat, parseInt, URL,
  };
  vm.createContext(sandbox);
  for (const name of ['state.js', 'history.js']) {
    vm.runInContext(fs.readFileSync(path.join(WEB, 'js', name), 'utf8'), sandbox, { filename: name });
  }
  return { SE: win.SE, S: win.SE.state };
}

const { SE, S } = load();

/* 자막·레이어가 살아 있는 프로젝트 — 클립 없는 빈 프로젝트는 fromJSON 이 자막을 버린다 */
function freshProject() {
  const project = S.createProject();
  project.clips = [S.createClip({
    kind: 'video', mediaId: 'm1', name: 'clip.mp4',
    start: 0, end: 10, sourceDuration: 10, width: 1080, height: 1920,
  })];
  return project;
}

function setup(project) {
  const holder = { project: project || freshProject() };
  SE.history.reset();
  SE.history.bind(() => holder.project, (next) => { holder.project = next; }, () => {});
  return holder;
}

function addSubtitle(project, text) {
  project.subtitles.push({
    id: 'sub_' + (project.subtitles.length + 1) + '_' + text,
    text, start: 0, end: 1, x: 0.5, y: 0.8,
    position: 'auto', fontSize: 0, color: '#ffffff', bold: true,
    background: false, bgColor: '#000000', bgOpacity: 0.5, anim: 'none',
  });
  return project;
}

test('bind 직후 첫 편집 — Undo 한 번으로 되돌아간다', () => {
  const holder = setup();
  const before = holder.project.subtitles.length;

  SE.history.before('자막 추가');
  addSubtitle(holder.project, '첫 편집');
  assert.equal(holder.project.subtitles.length, before + 1);

  assert.equal(SE.history.canUndo(), true, '첫 편집도 기록되어야 한다');
  assert.equal(SE.history.undo(), true);
  assert.equal(holder.project.subtitles.length, before, '첫 편집이 되돌려진다');
  assert.equal(SE.history.canUndo(), false);
  assert.equal(SE.history.canRedo(), true);
});

test('첫 드래그(begin~end) — 한 단계만 쌓이고 Undo 로 되돌아간다', () => {
  const holder = setup();
  const start = holder.project.subtitles.length;

  SE.history.begin('자막 드래그');
  addSubtitle(holder.project, '드래그 1');
  addSubtitle(holder.project, '드래그 2');
  SE.history.end();

  assert.equal(SE.history.past.length, 1, '제스처 1회 = 1단계');
  assert.equal(SE.history.undo(), true);
  assert.equal(holder.project.subtitles.length, start);
});

test('AI 일괄 편집(before 1회) — 한 배치가 Undo 1회로 통째로 되돌아간다', () => {
  const holder = setup();
  const start = holder.project.subtitles.length;

  SE.history.before('AI 편집');
  addSubtitle(holder.project, 'AI 1');
  addSubtitle(holder.project, 'AI 2');
  holder.project.aspect = '16:9';

  assert.equal(SE.history.undo(), true);
  assert.equal(holder.project.subtitles.length, start);
  assert.equal(holder.project.aspect, '9:16', '배치의 다른 변경도 함께 되돌아간다');
});

test('Undo 뒤 새 편집 — 이전 Redo 가 무효화된다', () => {
  const holder = setup();

  SE.history.before('편집 A');
  addSubtitle(holder.project, 'A');
  SE.history.before('편집 B');
  addSubtitle(holder.project, 'B');

  assert.equal(SE.history.undo(), true);
  assert.equal(SE.history.canRedo(), true, 'Undo 직후에는 다시 실행이 남아 있다');

  /* 되돌린 상태에서 새로 편집 */
  SE.history.before('편집 C');
  addSubtitle(holder.project, 'C');

  assert.equal(SE.history.canRedo(), false, '새 편집이 이전 Redo 를 지운다');
  assert.equal(SE.history.redo(), false);
  assert.equal(holder.project.subtitles.map((s) => s.text).join('|'), 'A|C');

  assert.equal(SE.history.undo(), true, '새 편집도 되돌릴 수 있다');
  assert.equal(holder.project.subtitles.map((s) => s.text).join('|'), 'A');
});

test('바뀐 게 없는 before() 연속 호출 — 기록을 쌓지 않는다', () => {
  const holder = setup();
  SE.history.before('아무것도 안 바뀜');
  SE.history.before('아무것도 안 바뀜');
  assert.equal(SE.history.past.length, 1);
  /* 실제 변경 뒤에는 다시 쌓인다 */
  addSubtitle(holder.project, '변경');
  SE.history.before('변경');
  assert.equal(SE.history.past.length, 2);
  assert.equal(SE.history.undo(), true);
  assert.equal(holder.project.subtitles.length, 1);
  assert.equal(SE.history.undo(), true);
  assert.equal(holder.project.subtitles.length, 0);
});

test('exportedAt 같은 휘발성 필드가 달라도 같은 편집으로 판정한다', () => {
  const holder = setup();
  const realToJSON = S.toJSON;
  let tick = 0;
  S.toJSON = (p) => {
    const out = realToJSON(p);
    out.exportedAt = new Date(1700000000000 + (tick += 1) * 1000).toISOString();
    return out;
  };
  try {
    SE.history.before('첫 편집');
    assert.equal(SE.history.past.length, 1);
    SE.history.before('같은 상태');
    assert.equal(SE.history.past.length, 1, '시각만 다른 같은 상태는 중복');
    addSubtitle(holder.project, '변경');
    assert.equal(SE.history.undo(), true);
    assert.equal(holder.project.subtitles.length, 0, '휘발성 필드가 섞여도 첫 편집을 되돌린다');
  } finally {
    S.toJSON = realToJSON;
  }
});

test('새 문서를 열면(reset) 그 문서의 첫 편집도 되돌릴 수 있다', () => {
  const holder = setup();
  SE.history.before('이전 문서 편집');
  addSubtitle(holder.project, '이전 문서');

  holder.project = freshProject();
  SE.history.reset();
  assert.equal(SE.history.canUndo(), false, '새 문서는 기록이 비어 있다');
  assert.equal(SE.history.canRedo(), false);

  SE.history.before('새 문서 첫 편집');
  addSubtitle(holder.project, '새 문서');
  assert.equal(SE.history.undo(), true);
  assert.equal(holder.project.subtitles.length, 0);
});

test('드래그만 하고 값이 안 바뀌면(begin~abort) 기록이 남지 않는다', () => {
  const holder = setup();
  SE.history.begin('자막 드래그');
  SE.history.abort();
  assert.equal(SE.history.past.length, 0);
  assert.equal(SE.history.canUndo(), false);
});

test('Undo/Redo 를 오가도 내용이 정확히 복원된다', () => {
  const holder = setup();
  SE.history.before('편집 1');
  addSubtitle(holder.project, '하나');
  holder.project.aspect = '1:1';

  SE.history.undo();
  assert.equal(holder.project.subtitles.length, 0);
  assert.equal(holder.project.aspect, '9:16');

  SE.history.redo();
  /* fromJSON 은 자막을 정규화하므로 필드 값이 아니라 내용으로 비교한다 */
  assert.equal(holder.project.subtitles.map((s) => s.text).join('|'), '하나');
  assert.equal(holder.project.aspect, '1:1');
});

test('기록은 60단계까지만 남는다', () => {
  const holder = setup();
  for (let i = 0; i < 75; i += 1) {
    SE.history.before('편집 ' + i);
    addSubtitle(holder.project, 's' + i);
  }
  assert.equal(SE.history.past.length, 60);
  while (SE.history.canUndo()) SE.history.undo();
  assert.equal(holder.project.subtitles.length, 75 - 60, '가장 오래된 15단계는 밀려난다');
});
