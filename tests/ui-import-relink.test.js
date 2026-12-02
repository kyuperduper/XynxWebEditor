'use strict';

/* ui-import.js — 누락 원본 '다시 연결' 검증 회귀 테스트
   · 원래 슬롯의 종류(kind)와 다른 파일은 연결하지 않고 누락 목록에 남긴다
     (openMedia 를 부르지 않아 원래 자리를 덮어쓰지 않는다)
   · 같은 종류라도 새 원본이 짧으면, 영향을 받는 클립·트랙을 경고 토스트로 알려 준다
   · 파일 선택 창의 accept 를 대상 종류에 맞추고, 끝나면 원래 값으로 되돌린다
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web');
const STATE_JS = fs.readFileSync(path.join(WEB, 'js', 'state.js'), 'utf8');
const STORAGE_JS = fs.readFileSync(path.join(WEB, 'js', 'storage.js'), 'utf8');
const IMPORT_JS = fs.readFileSync(path.join(WEB, 'js', 'ui-import.js'), 'utf8');

/* media.js 의 kindOf 와 같은 규칙 (media.js 는 DOM 이 필요해 통째로 싣지 않는다) */
function kindOf(file) {
  const name = String((file && file.name) || '').toLowerCase();
  const type = String((file && file.type) || '').toLowerCase();
  if (type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif)$/.test(name)) return 'image';
  if (type.startsWith('audio/') || /\.(mp3|wav|m4a|aac|ogg|flac|opus|weba)$/.test(name)) return 'audio';
  return 'video';
}

function makeEl(id) {
  const el = {
    id, hidden: false, textContent: '', innerHTML: '', value: '', accept: 'video/*,audio/*,image/*',
    files: null, clicks: 0,
    addEventListener() {},
    click() { el.clicks += 1; },
    querySelectorAll() { return []; },
  };
  return el;
}

function loadImport() {
  const els = new Map();
  const el = (id) => { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); };

  const toasts = [];
  const opened = new Map();
  const calls = { openMedia: 0, afterRelink: 0 };

  const win = {};
  const sandbox = {
    window: win, console, setTimeout, clearTimeout, Date, Math, JSON, Number, String,
    Array, Object, Set, Map, Boolean, Promise, Error, isFinite, parseFloat, parseInt,
  };
  vm.createContext(sandbox);
  vm.runInContext(STATE_JS, sandbox, { filename: 'state.js' });
  const SE = win.SE;

  SE.media = { kindOf };
  SE.importProgress = {
    begin: () => ({ file: () => ({ stage() {}, fail() {} }), finish() {} }),
  };
  SE.library = {
    has: (id) => opened.has(id),
    dispose: (id) => opened.delete(id),
  };
  vm.runInContext(STORAGE_JS, sandbox, { filename: 'storage.js' });
  SE.storage.deleteMedia = () => Promise.resolve(true);

  const project = SE.state.createProject();
  const app = { project };

  const ctx = {
    app, S: SE.state,
    $: (id) => el(id),
    esc: (s) => String(s == null ? '' : s),
    toast: (message, kind) => toasts.push({ message, kind: kind || '' }),
    openMedia: async (file, job, opts) => {
      calls.openMedia += 1;
      const id = (opts && opts.id) || 'm_new';
      const item = { id, kind: kindOf(file), name: file.name, duration: Number(file.duration) || 0, error: '' };
      opened.set(id, item);
      return item;
    },
    afterRelink: () => { calls.afterRelink += 1; },
    openSheet: () => {},
    closeSheet: () => {},
    insertMediaItems: () => {},
    applyBgmItem: () => {},
    unboundClips: () => [],
    bindToUnbound: () => 0,
    commit: () => {},
    markDirty: () => {},
    drawPreview: () => {},
    updateTransport: () => {},
    refreshToolbar: () => {},
    timelineRender: () => {},
  };

  vm.runInContext(IMPORT_JS, sandbox, { filename: 'ui-import.js' });
  const ui = SE.uiImport.create(ctx);
  return { ui, ctx, SE, app, toasts, opened, calls, el };
}

function videoFile(name, duration) {
  return { name: name || 'clip.mp4', type: 'video/mp4', size: 10, duration };
}

function audioFile(name, duration) {
  return { name: name || 'sound.m4a', type: 'audio/mp4', size: 10, duration };
}

function imageFile(name) {
  return { name: name || 'photo.jpg', type: 'image/jpeg', size: 10 };
}

function errToasts(toasts) {
  return toasts.filter((t) => t.kind === 'err').map((t) => t.message);
}

/* V1 클립 하나가 원본 m_v1 을 0~8초에서 쓴다 */
function projectWithClip(SE) {
  const p = SE.state.createProject();
  p.clips.push(SE.state.createClip({
    kind: 'video', mediaId: 'm_v1', name: 'v1.mp4', width: 1080, height: 1920,
    sourceDuration: 8, start: 0, end: 8, speed: 1,
  }));
  return p;
}

const V1_REF = { id: 'm_v1', name: 'v1.mp4', kind: 'video', where: ['V1 클립 1'] };

test('프리즈 프레임만 남아도 원본 영상을 연결하고 원본 캡처 시각으로 길이를 확인한다', async () => {
  for (const [duration, tooShort] of [[3, true], [8, false]]) {
    const env = loadImport();
    env.app.project.clips.push(env.SE.state.createClip({
      kind: 'freeze', mediaId: 'm_v1', name: 'v1.mp4', width: 1080, height: 1920,
      start: 0, end: 1.5, freezeAt: 5, sourceDuration: 8,
    }));
    assert.equal(env.ui.openRelink(), 1);
    env.ui.pickRelinkTarget('m_v1');
    assert.equal(env.el('fileRelink').accept, 'video/*');
    assert.equal(await env.ui.attachRelink(videoFile('v1.mp4', duration)), 1);
    assert.equal(env.ui.relinkState().refs.length, 0);
    assert.equal(errToasts(env.toasts).some((message) => /V1 클립 1.*5초/.test(message)), tooShort);
  }
});

test('종류가 다르면 연결하지 않고 누락 목록에 남긴다', async () => {
  const env = loadImport();
  env.app.project = projectWithClip(env.SE);
  env.ui.openRelink([V1_REF]);
  assert.equal(env.ui.relinkState().refs.length, 1);

  env.ui.pickRelinkTarget('m_v1');
  const result = await env.ui.attachRelink(audioFile('bgm.mp3', 30));

  assert.equal(result, 0, '연결되지 않는다');
  assert.equal(env.calls.openMedia, 0, 'openMedia 를 부르지 않아 원래 자리를 덮어쓰지 않는다');
  assert.equal(env.opened.has('m_v1'), false, '라이브러리에 다른 종류가 올라가지 않는다');
  const refs = env.ui.relinkState().refs;
  assert.equal(refs.length, 1, '누락 목록이 유지된다');
  assert.equal(refs[0].id, 'm_v1');
  const errs = errToasts(env.toasts);
  assert.equal(errs.length, 1);
  assert.match(errs[0], /영상/);
  assert.match(errs[0], /오디오/);
});

test('사진 자리에 영상을 고르면 막고, 같은 종류(사진)는 통과시킨다', async () => {
  const env = loadImport();
  const ref = { id: 'm_pip', name: 'pip.png', kind: 'image', where: ['PIP 1'] };
  env.ui.openRelink([ref]);
  env.ui.pickRelinkTarget('m_pip');
  assert.equal(await env.ui.attachRelink(videoFile('clip.mp4', 10)), 0);
  assert.equal(env.ui.relinkState().refs.length, 1);
  assert.equal(await env.ui.attachRelink(imageFile('pip-again.png')), 1);
  assert.equal(env.ui.relinkState().refs.length, 0);
});

test('파일 선택 창 accept 를 대상 종류에 맞추고 끝나면 되돌린다', async () => {
  const env = loadImport();
  env.app.project = projectWithClip(env.SE);
  const input = env.el('fileRelink');
  assert.equal(input.accept, 'video/*,audio/*,image/*');
  env.ui.openRelink([V1_REF]);

  env.ui.pickRelinkTarget('m_v1');
  assert.equal(input.accept, 'video/*', '영상 자리에는 영상만 보여 준다');
  assert.equal(input.clicks, 1, '파일 선택 창을 연다');

  await env.ui.attachRelink(videoFile('v1-new.mp4', 8));
  assert.equal(input.accept, 'video/*,audio/*,image/*', '원래 accept 로 돌아온다');
});

test('같은 종류라도 원본이 짧으면 영향을 받는 클립을 경고한다', async () => {
  const env = loadImport();
  env.app.project = projectWithClip(env.SE);
  env.ui.openRelink([V1_REF]);
  env.ui.pickRelinkTarget('m_v1');

  const result = await env.ui.attachRelink(videoFile('v1-short.mp4', 3));
  assert.equal(result, 1, '연결은 된다');
  assert.equal(env.ui.relinkState().refs.length, 0);
  const errs = errToasts(env.toasts);
  assert.equal(errs.length, 1, errs.join(' | '));
  assert.match(errs[0], /짧습니다/);
  assert.match(errs[0], /V1 클립 1/, '영향받는 클립을 이름으로 알려 준다');
  assert.match(errs[0], /8초/);
  assert.match(errs[0], /3초/);
});

test('충분히 긴 원본에는 경고하지 않는다', async () => {
  const env = loadImport();
  env.app.project = projectWithClip(env.SE);
  env.ui.openRelink([V1_REF]);
  env.ui.pickRelinkTarget('m_v1');
  assert.equal(await env.ui.attachRelink(videoFile('v1-long.mp4', 10)), 1);
  assert.deepEqual(errToasts(env.toasts), []);
});

test('트림한 클립은 원본 전체 길이가 아니라 쓰는 구간으로 판단한다 (오경고 없음)', async () => {
  const env = loadImport();
  const S = env.SE.state;
  const p = S.createProject();
  /* 원본은 30초짜리였고 4초만 쓰는 클립 */
  p.clips.push(S.createClip({
    kind: 'video', mediaId: 'm_trim', name: 'trim.mp4',
    sourceDuration: 30, start: 2, end: 6, speed: 1,
  }));
  env.app.project = p;
  const use = env.ui.requiredSourceUse('m_trim');
  assert.equal(use.end, 6, 'sourceDuration(30) 이 아니라 end(6)');

  env.ui.openRelink([{ id: 'm_trim', name: 'trim.mp4', kind: 'video', where: ['V1 클립 1'] }]);
  env.ui.pickRelinkTarget('m_trim');
  assert.equal(await env.ui.attachRelink(videoFile('trim-new.mp4', 7)), 1);
  assert.deepEqual(errToasts(env.toasts), [], '7초면 충분하다');
});

test('오디오 트랙과 BGM 의 trimEnd 도 길이 기준에 들어간다', async () => {
  const env = loadImport();
  const S = env.SE.state;
  const p = S.createProject();
  const a2 = S.addTrack(p, 'audio');
  a2.items.push(S.normalizeAudioItem({ mediaId: 'm_a', name: 'a.m4a', start: 0, duration: 12, trimEnd: 12, trackId: a2.id }, p));
  p.bgm.mediaId = 'm_bgm';
  p.bgm.name = 'bgm.mp3';
  p.bgm.duration = 20;
  p.bgm.trimEnd = 20;
  env.app.project = p;

  const use = env.ui.requiredSourceUse('m_a');
  assert.equal(use.end, 12);
  assert.equal(use.where.join(','), a2.name + ' 1');
  assert.equal(env.ui.requiredSourceUse('m_bgm').end, 20);
  assert.equal(env.ui.requiredSourceUse('m_bgm').where.join(','), 'BGM');

  env.ui.openRelink([
    { id: 'm_a', name: 'a.m4a', kind: 'audio', where: [a2.name + ' 1'] },
    { id: 'm_bgm', name: 'bgm.mp3', kind: 'audio', where: ['BGM'] },
  ]);
  env.ui.pickRelinkTarget('m_a');
  assert.equal(await env.ui.attachRelink(audioFile('a-short.m4a', 5)), 1);
  const errs = errToasts(env.toasts);
  assert.equal(errs.length, 1);
  assert.match(errs[0], /12초/);
  assert.ok(errs[0].includes(a2.name + ' 1'), errs[0]);

  env.ui.pickRelinkTarget('m_bgm');
  assert.equal(await env.ui.attachRelink(audioFile('bgm.mp3', 20)), 1);
  assert.equal(errToasts(env.toasts).length, 1, '20초는 충분하므로 새 경고가 없다');
});

test('원본을 열지 못하면 누락 목록을 그대로 둔다', async () => {
  const env = loadImport();
  env.app.project = projectWithClip(env.SE);
  env.ui.openRelink([V1_REF]);
  env.ui.pickRelinkTarget('m_v1');
  env.ctx.openMedia = async () => ({ error: '코덱을 열 수 없습니다.' });
  assert.equal(await env.ui.attachRelink(videoFile('broken.mp4', 8)), 0);
  assert.equal(env.ui.relinkState().refs.length, 1, '누락 목록 유지');
  const errs = errToasts(env.toasts);
  assert.equal(errs.length, 1);
  assert.match(errs[0], /열지 못했습니다/);

  /* openMedia 가 예외를 던져도 같다 */
  env.ctx.openMedia = async () => { throw new Error('읽기 실패'); };
  assert.equal(await env.ui.attachRelink(videoFile('broken.mp4', 8)), 0);
  assert.equal(env.ui.relinkState().refs.length, 1);
  assert.match(errToasts(env.toasts)[1], /읽기 실패/);
});
