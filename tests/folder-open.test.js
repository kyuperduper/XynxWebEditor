'use strict';

/* v42 — 모바일에서 저장한 project.json 을 PC 에서 열 때 같은 폴더의 원본을 자동 연결하는 회귀 테스트
   1) pickProjectJson — 폴더 안의 여러 JSON 중 프로젝트 파일을 고른다
   2) matchRefs — 파일명(대소문자·유니코드 정규화) 매칭, 같은 이름이면 종류(확장자) 우선, 파일 재사용 없음
   3) openFilesAsProject — JSON+영상을 한꺼번에 주면 프로젝트를 열고 누락 원본을 그대로 연결한다
      (연결은 프로젝트의 mediaId 그대로 → V1·V2·PIP·A2·BGM 참조가 한 번에 살아난다)
   4) clipEnd — 클립 삭제 후 플레이헤드 이동 규칙(앞 클립의 끝)이 쓰는 값, 전환 겹침 반영

   실행: node --test tests/folder-open.test.js
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web');
const STATE_JS = fs.readFileSync(path.join(WEB, 'js', 'state.js'), 'utf8');
const IMPORT_JS = fs.readFileSync(path.join(WEB, 'js', 'ui-import.js'), 'utf8');

function makeEl(id) {
  return {
    id, hidden: false, textContent: '', innerHTML: '', value: '', accept: '', files: null,
    dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {}, removeEventListener() {}, click() {},
    querySelectorAll() { return []; }, querySelector() { return null; },
  };
}

/* ui-import.js 를 vm 안에서 띄우고, 프로젝트 열기 콜백을 기록한다 */
function load({ project, missing = [] } = {}) {
  const els = new Map();
  const el = (id) => { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); };
  const win = {};
  const sandbox = {
    window: win, console, setTimeout, clearTimeout, Date, Math, JSON, Number, String,
    Array, Object, Set, Map, Boolean, Promise, Error, isFinite, parseFloat, parseInt,
    Intl, RegExp, AbortController: function AbortController() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(STATE_JS, sandbox, { filename: 'state.js' });
  const SE = win.SE;

  const opened = new Map();
  const toasts = [];
  const calls = { applied: 0, read: 0, afterRelink: 0 };
  let current = project || SE.state.createProject();

  SE.media = {
    kindOf(file) {
      const n = String((file && file.name) || '').toLowerCase();
      if (/\.(mp3|wav|m4a|aac|ogg|flac|opus|weba)$/.test(n)) return 'audio';
      if (/\.(png|jpe?g|webp|gif|bmp|avif|heic|heif)$/.test(n)) return 'image';
      return 'video';
    },
  };
  SE.importProgress = { begin: () => ({ file: () => ({ stage() {}, fail() {} }), finish() {} }) };
  SE.library = { has: (id) => opened.has(id), get: () => null, dispose: (id) => opened.delete(id) };
  SE.storage = { missingMediaRefs: (json, has) => missing.filter((r) => !has(r.id)) };
  SE.history = { before() {} };
  SE.exporters = { readProjectFile: () => { calls.read += 1; return Promise.resolve(win.__nextProject || project); } };

  const ctx = {
    app: { project: current },
    S: SE.state,
    $: (id) => el(id),
    esc: (s) => String(s == null ? '' : s),
    toast: (message, kind) => toasts.push({ message, kind: kind || '' }),
    openMedia: async (file, job, opts) => {
      const id = (opts && opts.id) || 'm_new';
      const item = { id, kind: SE.media.kindOf(file), name: file.name, duration: 5, error: '' };
      opened.set(id, item);
      return item;
    },
    applyProject: (p) => { calls.applied += 1; current = p; ctx.app.project = p; },
    readProject: (file) => { calls.read += 1; return Promise.resolve(win.__nextProject || project); },
    afterRelink: () => { calls.afterRelink += 1; },
    openSheet: () => {}, closeSheet: () => {}, insertMediaItems: () => {}, applyBgmItem: () => {},
    unboundClips: () => [], bindToUnbound: () => 0, commit: () => {}, markDirty: () => {},
    drawPreview: () => {}, updateTransport: () => {}, refreshToolbar: () => {}, timelineRender: () => {},
  };

  vm.runInContext(IMPORT_JS, sandbox, { filename: 'ui-import.js' });
  const ui = SE.uiImport.create(ctx);
  return { ui, SE, ctx, toasts, opened, calls, win };
}

const file = (name, type) => ({ name, type: type || '', size: 100 });

test('1) pickProjectJson — project…json 을 우선 고른다', () => {
  const { ui } = load();
  const a = file('notes.json', 'application/json');
  const b = file('project.json', 'application/json');
  const c = file('clip.mp4', 'video/mp4');
  assert.equal(ui.pickProjectJson([a, c, b]), b);
  assert.equal(ui.pickProjectJson([a, c]), a, '하나뿐인 JSON 은 그것');
  assert.equal(ui.pickProjectJson([c]), null, 'JSON 이 없으면 null');
});

test('2) matchRefs — 이름·정규화·종류·재사용 없음', () => {
  const { ui } = load();
  const refs = [
    { id: 'm1', name: 'IMG_0001.MOV', kind: 'video' },
    { id: 'm2', name: 'photo.png', kind: 'image' },
    { id: 'm3', name: 'bgm.m4a', kind: 'audio' },
    { id: 'm4', name: 'missing.mp4', kind: 'video' },
  ];
  const files = [
    file('img_0001.mov'),          /* 대소문자 다름 */
    file('photo.png'),
    file('bgm.m4a'),
    file('project.json', 'application/json'),
  ];
  const r = ui.matchRefs(refs, files);
  assert.equal(r.pairs.length, 3);
  assert.equal(r.pairs[0].ref.id, 'm1');
  assert.equal(r.pairs[0].file.name, 'img_0001.mov');
  assert.equal(r.unmatched.map((x) => x.id).join(','), 'm4');
  assert.ok(!r.pairs.some((p) => p.file.name === 'project.json'), 'JSON 은 후보에서 뺀다');

  /* 같은 이름이 여럿이면 종류가 맞는 것을 고르고, 한 파일을 두 번 쓰지 않는다 */
  const dup = ui.matchRefs(
    [{ id: 'a', name: 'same.mp4', kind: 'video' }, { id: 'b', name: 'same.mp4', kind: 'video' }],
    [file('same.mp4'), file('same.mp4')],
  );
  assert.equal(dup.pairs.length, 2);
  assert.notEqual(dup.pairs[0].file, dup.pairs[1].file);
});

test('2b) matchRefs — 이름이 정규화(유니코드 NFC·공백)로 같으면 연결한다', () => {
  const { ui } = load();
  const refs = [{ id: 'n1', name: '영상 1.mp4', kind: 'video' }];
  const files = [file('영상 1.MP4')];
  const r = ui.matchRefs(refs, files);
  assert.equal(r.pairs.length, 1);
  assert.equal(r.unmatched.length, 0);
});

test('3) openFilesAsProject — JSON+영상을 함께 주면 프로젝트를 열고 원본을 그대로 연결', async () => {
  const S = (() => {
    const { SE } = load();
    return SE.state;
  })();
  const project = S.createProject();
  project.clips.push(S.createClip({ kind: 'video', mediaId: 'm_v1', name: 'v1.mp4', sourceDuration: 5, start: 0, end: 5 }));
  const missing = [{ id: 'm_v1', name: 'v1.mp4', kind: 'video', where: ['V1 클립 1'] }];
  const { ui, calls, opened, toasts } = load({ project, missing });

  const res = await ui.openFilesAsProject([file('project.json', 'application/json'), file('v1.mp4', 'video/mp4')]);
  assert.equal(calls.read, 1, 'project.json 을 읽는다');
  assert.equal(calls.applied, 1, '프로젝트를 앱에 올린다');
  assert.equal(res.attached, 1);
  assert.equal(res.missing, 0);
  assert.ok(opened.has('m_v1'), '프로젝트의 mediaId 그대로 등록한다');
  assert.equal(calls.afterRelink, 1);
  assert.ok(toasts.some((t) => /자동으로 연결/.test(t.message)), JSON.stringify(toasts));
});

test('3b) openFilesAsProject — JSON 이 없으면 지금 프로젝트의 누락 원본만 폴더에서 찾는다', async () => {
  const S = (() => { const { SE } = load(); return SE.state; })();
  const project = S.createProject();
  project.clips.push(S.createClip({ kind: 'video', mediaId: 'm_x', name: 'take.mp4', sourceDuration: 5, start: 0, end: 5 }));
  const missing = [{ id: 'm_x', name: 'take.mp4', kind: 'video', where: ['V1 클립 1'] }];
  const { ui, calls, opened } = load({ project, missing });
  const res = await ui.openFilesAsProject([file('take.mp4', 'video/mp4'), file('other.mp4', 'video/mp4')]);
  assert.equal(calls.read, 0, 'JSON 이 없으니 읽지 않는다');
  assert.equal(res.opened, 0);
  assert.equal(res.attached, 1, '이름이 맞는 파일만 연결');
  assert.ok(opened.has('m_x'));
});

test('3c) openFilesAsProject — 이름이 하나도 안 맞으면 연결하지 않고 알린다', async () => {
  const S = (() => { const { SE } = load(); return SE.state; })();
  const project = S.createProject();
  project.clips.push(S.createClip({ kind: 'video', mediaId: 'm_y', name: 'a.mp4', sourceDuration: 5, start: 0, end: 5 }));
  const missing = [{ id: 'm_y', name: 'a.mp4', kind: 'video', where: ['V1 클립 1'] }];
  const { ui, opened, toasts } = load({ project, missing });
  const res = await ui.openFilesAsProject([file('b.mp4', 'video/mp4')]);
  assert.equal(res.attached, 0);
  assert.equal(opened.size, 0);
  assert.ok(toasts.some((t) => t.kind === 'err'), JSON.stringify(toasts));
});

test('4) clipEnd — 클립 삭제 뒤 플레이헤드가 갈 앞 클립의 끝 (v62 — 전환은 길이를 바꾸지 않는다)', () => {
  const { SE } = load();
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'm1', start: 0, end: 2 }));
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'm2', start: 0, end: 3 }));
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'm3', start: 0, end: 4 }));
  assert.equal(S.clipEnd(p, p.clips[0]), 2);
  assert.equal(S.clipEnd(p, p.clips[1]), 5);
  assert.equal(S.clipEnd(p, p.clips[2]), 9);
  /* v62 — 전환은 경계 양쪽에 걸칠 뿐 클립 배치를 당기지 않는다 (타임라인 길이 불변) */
  p.clips[0].transition = { type: 'fade', duration: 0.5 };
  assert.equal(S.clipDuration(p.clips[0]), 2);
  assert.equal(S.clipEnd(p, p.clips[0]), 2, '클립 자체의 끝은 그대로');
  assert.equal(S.clipEnd(p, p.clips[1]), 5, 'B 는 A 끝(2초)에서 정확히 시작한다');
  assert.equal(S.timeline(p).total, 9, '전환을 넣어도 전체 길이는 그대로');
});

test('4b) timeline 캐시 — 클립을 고치면 새 배치를 돌려준다', () => {
  const { SE } = load();
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'm1', start: 0, end: 2 }));
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'm2', start: 0, end: 3 }));
  const a = S.timeline(p);
  assert.equal(a.total, 5);
  assert.equal(S.timeline(p), a, '같은 상태면 같은 결과를 재사용한다 (프레임마다 새 객체를 만들지 않는다)');
  p.clips[0].end = 4;
  const b = S.timeline(p);
  assert.equal(b.total, 7, '클립 길이를 바꾸면 다시 계산');
  assert.notEqual(b, a);
  p.clips.splice(1, 1);
  assert.equal(S.timeline(p).total, 4, '클립을 지우면 다시 계산');
});
