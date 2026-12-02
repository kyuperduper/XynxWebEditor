'use strict';

/* storage.js 저장 복구 회귀 테스트
   · collectMediaRefs / missingMediaRefs — V1·V2·A2·PIP·BGM 전 트랙 참조
   · 저장 실패(용량 초과) 시 상태가 error 로 남고 lastError 가 남는다
   · 프로젝트 id + rev — 두 탭이 같은 프로젝트를 고칠 때 오래된 쓰기가 최신 편집을 덮지 않고
     사본으로 보존된다
   · 저장 상태 전이 dirty → saving → saved
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web');
const STATE_JS = fs.readFileSync(path.join(WEB, 'js', 'state.js'), 'utf8');
const STORAGE_JS = fs.readFileSync(path.join(WEB, 'js', 'storage.js'), 'utf8');

const { makeIndexedDB } = require('./fake-idb');

function makeLocalStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    clear: () => map.clear(),
  };
}

/* db 를 넘기면 같은 IndexedDB 를 쓰는 두 번째 '탭'이 된다 */
function loadStorage(db) {
  db = db || makeIndexedDB();
  const localStorage = makeLocalStorage();
  const win = { localStorage, indexedDB: db };
  win.console = console;
  win.setTimeout = setTimeout;
  win.clearTimeout = clearTimeout;
  win.File = class File { constructor(parts, name, opts) { this.name = name; this.type = (opts && opts.type) || ''; this.size = 3; } };
  const sandbox = {
    window: win, console, setTimeout, clearTimeout, Date, Math, JSON, Number, String,
    Array, Object, Set, Map, Boolean, Promise, Error, isFinite, parseFloat, parseInt,
    File: win.File, Blob: class Blob {},
  };
  vm.createContext(sandbox);
  vm.runInContext(STATE_JS, sandbox, { filename: 'state.js' });
  win.SE.ui = { toast() {} };
  vm.runInContext(STORAGE_JS, sandbox, { filename: 'storage.js' });
  return { SE: win.SE, win, db, localStorage };
}

/* V1·V2·PIP·A2·BGM 을 모두 쓰는 프로젝트 JSON 를 만든다 */
function asNum(v) { return v; }

function richProject(SE) {
  const S = SE.state;
  const p = S.createProject();
  p.clips.push(S.createClip({ kind: 'video', mediaId: 'm_v1', name: 'v1.mp4', sourceDuration: 4, start: 0, end: 4 }));
  p.pips.push(S.normalizePip({ mediaId: 'm_pip', kind: 'image', start: 0.5, duration: 2 }, p));
  p.bgm.mediaId = 'm_bgm';
  p.bgm.name = 'bgm.mp3';
  p.bgm.duration = 5;
  const v2 = S.addTrack(p, 'video');
  v2.items.push(S.normalizeLayerItem({ mediaId: 'm_v2', kind: 'video', name: 'v2.mp4', start: 0, end: 2, tlStart: asNum(1), trackId: v2.id }));
  const a2 = S.addTrack(p, 'audio');
  a2.items.push(S.normalizeAudioItem({ mediaId: 'm_a2', name: 'a2.m4a', start: 0, duration: 3, trackId: a2.id }, p));
  return p;
}

test('collectMediaRefs — V1·V2·PIP·A2·BGM 을 위치 이름과 함께 모두 모은다', () => {
  const { SE } = loadStorage();
  const json = SE.state.toJSON(richProject(SE));
  const refs = SE.storage.collectMediaRefs(json);
  const ids = new Set(refs.map(r => r.id));
  for (const id of ['m_v1', 'm_v2', 'm_pip', 'm_a2', 'm_bgm']) {
    assert.ok(ids.has(id), id + ' 누락 — ' + Array.from(ids).join(','));
  }
  const v2 = refs.find(r => r.id === 'm_v2');
  assert.match(v2.where, /^V2 /, v2.where);
  const a2 = refs.find(r => r.id === 'm_a2');
  assert.match(a2.where, /^A2 /, a2.where);
  assert.equal(refs.filter(r => r.id === 'm_v1').length, 1, 'legacy 트랙과 중복으로 세지 않는다');
});

test('missingMediaRefs — 기기에 없는 파일만 골라 위치와 함께 알려 준다', () => {
  const { SE } = loadStorage();
  const json = SE.state.toJSON(richProject(SE));
  const have = new Set(['m_v1', 'm_bgm']);
  const missing = SE.storage.missingMediaRefs(json, (id) => have.has(id));
  assert.equal(missing.map(m => m.id).sort().join(','), 'm_a2,m_pip,m_v2');
  const pip = missing.find(m => m.id === 'm_pip');
  assert.equal(pip.where.join(','), 'PIP 1');
  assert.equal(missing.find(m => m.id === 'm_v2').kind, 'video');
  assert.equal(missing.find(m => m.id === 'm_a2').kind, 'audio');
});

test('저장 상태 — 변경됨 → 저장 중 → 저장됨, 마지막 저장 시각이 남는다', { timeout: 5000 }, async (t) => {
  const { SE } = loadStorage();
  const seen = [];
  const completed = new Promise((resolve) => {
    const unsubscribe = SE.storage.onSaveStatus((info) => {
      seen.push(info.status);
      if (info.status === 'saved' || info.status === 'error') resolve(info);
    });
    t.after(unsubscribe);
  });
  SE.storage.saveProjectSoon(() => richProject(SE));
  assert.equal(SE.storage.saveStatus().status, 'dirty');
  const st = await completed;
  assert.equal(st.status, 'saved', st.error);
  assert.deepEqual(seen.filter(s => s !== 'dirty').slice(0, 2), ['saving', 'saved']);
  assert.ok(st.at > 0);
});

test('저장 실패 — 용량 초과에서도 편집은 살아 있고 상태가 error 로 남는다', async () => {
  const { SE, db } = loadStorage();
  await SE.storage.saveProjectNow(richProject(SE));       /* 첫 저장은 성공 */
  assert.equal(SE.storage.saveStatus().status, 'saved');
  const quota = new Error('quota exceeded');
  quota.name = 'QuotaExceededError';
  db.faults.store = 'projects';
  db.faults.error = quota;
  const project = richProject(SE);
  project.clips[0].name = '바뀐 이름.mp4';
  const ok = await SE.storage.saveProjectNow(project);
  assert.equal(ok, false);
  const st = SE.storage.saveStatus();
  assert.equal(st.status, 'error');
  assert.match(st.error, /편집 내용 저장/);
  assert.ok(SE.storage.lastError().length > 0);
});

test('두 탭 충돌 — 늦은 쓰기가 최신 편집을 덮지 않고 사본으로 보존된다', async () => {
  const db = makeIndexedDB();
  const tabA = loadStorage(db);
  const tabB = loadStorage(db);
  await tabA.SE.storage.saveProjectNow(richProject(tabA.SE));   /* rev 1 */
  const pid = tabA.SE.storage.getActiveProjectId();
  assert.ok(pid);

  /* A 가 프로젝트를 연 시점(rev 1) */
  const loadedA = await tabA.SE.storage.loadProject();
  assert.equal(loadedA.rev, 1);

  /* B 가 먼저 저장 (rev 2) — 같은 저장본을 연 뒤 그 객체를 고친다 */
  await tabB.SE.storage.switchProject(pid);
  const bLoaded = await tabB.SE.storage.loadProject();
  const bProject = bLoaded.project;
  bProject.clips[0].name = 'B 의 최신 편집.mp4';
  assert.equal(await tabB.SE.storage.saveProjectNow(bProject), true);
  assert.equal((await tabB.SE.storage.listProjects()).find(p => p.id === pid).clipCount, 1);

  /* A 는 rev 1 을 연 채로 계속 편집하고 있었다 (다시 읽지 않는다) */
  const aProject = loadedA.project;
  aProject.clips[0].name = 'A 의 늦은 편집.mp4';
  const res = await tabA.SE.storage.saveProjectNow(aProject, { baseRev: 1 });
  assert.equal(res.ok, false);
  assert.equal(res.conflict, true);
  assert.ok(res.copyId && res.copyId !== pid, '사본 id: ' + res.copyId);
  assert.equal(tabA.SE.storage.saveStatus().status, 'conflict');

  /* 원본(pid)은 B 의 편집 그대로 */
  const records = await tabB.SE.storage.listProjects();
  const original = await tabB.SE.storage.loadProject();
  assert.equal(records.length, 2, '원본 + 사본');
  assert.equal(original.project.clips[0].name, 'B 의 최신 편집.mp4');

  /* A 의 다음 저장은 사본으로 이어진다 — 남의 최신 편집을 다시 덮지 않는다 */
  aProject.clips[0].name = 'A 의 후속 편집.mp4';
  assert.equal(await tabA.SE.storage.saveProjectNow(aProject), true);
  const after = await tabB.SE.storage.listProjects();
  assert.equal(after.length, 2);
  const copy = after.find(p => p.id === res.copyId);
  assert.ok(copy, '사본이 보관함에 있다');
  const copyLoaded = await tabA.SE.storage.loadProject();
  assert.equal(copyLoaded.project.clips[0].name, 'A 의 후속 편집.mp4');
  /* 원본은 여전히 B 것 */
  const originalAgain = await tabB.SE.storage.loadProject();
  assert.equal(originalAgain.project.clips[0].name, 'B 의 최신 편집.mp4');
});

test('두 탭이 동시에 저장해도 둘 다 보존된다 — 한 트랜잭션 안에서 읽고 쓰는 원자적 저장', async () => {
  const db = makeIndexedDB();
  const tabA = loadStorage(db);
  const tabB = loadStorage(db);
  await tabA.SE.storage.saveProjectNow(richProject(tabA.SE));   /* rev 1 */
  const pid = tabA.SE.storage.getActiveProjectId();
  assert.ok(pid);
  await tabB.SE.storage.switchProject(pid);

  /* 두 탭이 같은 리비전(1)을 연 채로 각자 편집했다 */
  const aLoaded = await tabA.SE.storage.loadProject();
  const bLoaded = await tabB.SE.storage.loadProject();
  assert.equal(aLoaded.rev, 1);
  assert.equal(bLoaded.rev, 1);
  const aProject = aLoaded.project;
  const bProject = bLoaded.project;
  aProject.clips[0].name = 'A 동시 편집.mp4';
  bProject.clips[0].name = 'B 동시 편집.mp4';

  /* 동시에 저장 — 저장소가 트랜잭션을 직렬화하므로 한쪽은 원본, 다른 쪽은 사본 */
  const [aRes, bRes] = await Promise.all([
    tabA.SE.storage.saveProjectNow(aProject, { baseRev: 1 }),
    tabB.SE.storage.saveProjectNow(bProject, { baseRev: 1 }),
  ]);
  const direct = [aRes, bRes].filter(r => r === true || (r && r.ok === true));
  const conflicts = [aRes, bRes].filter(r => r && r.conflict === true);
  assert.equal(direct.length, 1, '한쪽은 원본에 저장: ' + JSON.stringify([aRes, bRes]));
  assert.equal(conflicts.length, 1, '다른 쪽은 사본으로 보존: ' + JSON.stringify([aRes, bRes]));

  /* 저장소에 두 편집이 모두 남는다 (덮어쓰기 없음) */
  const store = db._dbs.get('xynx_studio_db').stores.get('projects');
  const raws = Array.from(store.values());
  assert.equal(raws.length, 2, '원본 + 사본: ' + raws.map(r => r.name).join(','));
  const names = raws.map(r => r.project.clips[0].name).sort();
  assert.deepEqual(names, ['A 동시 편집.mp4', 'B 동시 편집.mp4']);
  const original = raws.find(r => r.id === pid);
  const copy = raws.find(r => r.id !== pid);
  assert.equal(original.rev, 2, '원본은 한 번만 덮였다');
  assert.equal(copy.rev, 1);
  assert.equal(copy.conflictOf, pid, '사본은 원본을 가리킨다');

  /* 둘 다 다시 열린다 */
  const firstLoaded = await tabA.SE.storage.switchProject(original.id).then(() => tabA.SE.storage.loadProject());
  assert.equal(firstLoaded.project.clips[0].name, original.project.clips[0].name);
  const secondLoaded = await tabA.SE.storage.switchProject(copy.id).then(() => tabA.SE.storage.loadProject());
  assert.equal(secondLoaded.project.clips[0].name, copy.project.clips[0].name);

  /* 보관함에도 2개, 목록에서 둘 다 집힌다 */
  const list = await tabB.SE.storage.listProjects();
  assert.equal(list.length, 2);
  assert.equal(list.filter(p => p.clipCount === 1).length, 2);
});

test('같은 탭에서 연속 저장은 rev 를 하나씩 올린다', async () => {
  const { SE } = loadStorage();
  await SE.storage.saveProjectNow(richProject(SE));
  const pid = SE.storage.getActiveProjectId();
  assert.equal(SE.storage.revOf(pid), 1);
  await SE.storage.saveProjectNow(richProject(SE));
  assert.equal(SE.storage.revOf(pid), 2);
  const loaded = await SE.storage.loadProject();
  assert.equal(loaded.rev, 2);
});

test('다른 탭을 열기만 한 자동 저장은 충돌이 아니다 — 내용이 같으면 세대만 넘어간다', async () => {
  const db = makeIndexedDB();
  const tabA = loadStorage(db);
  const tabB = loadStorage(db);
  await tabA.SE.storage.saveProjectNow(richProject(tabA.SE));
  const pid = tabA.SE.storage.getActiveProjectId();
  await tabA.SE.storage.loadProject();

  /* B 를 열면 자동 저장이 한 번 돌아 rev 2 가 된다 (내용은 같다) */
  await tabB.SE.storage.switchProject(pid);
  const bLoaded = await tabB.SE.storage.loadProject();
  assert.equal(await tabB.SE.storage.saveProjectNow(bLoaded.project), true);
  assert.equal(tabB.SE.storage.saveStatus().status, 'saved');

  /* A 의 다음 편집은 사본이 아니라 원본에 이어서 저장된다 */
  const aLoaded = await tabA.SE.storage.loadProject();
  const aProject = aLoaded.project;
  aProject.clips[0].name = 'A 계속 편집.mp4';
  assert.equal(await tabA.SE.storage.saveProjectNow(aProject), true);
  assert.equal(tabA.SE.storage.saveStatus().status, 'saved');
  const list = await tabA.SE.storage.listProjects();
  assert.equal(list.length, 1, '사본이 생기지 않는다: ' + list.map(p => p.name).join(','));
  assert.equal((await tabA.SE.storage.loadProject()).project.clips[0].name, 'A 계속 편집.mp4');
});
