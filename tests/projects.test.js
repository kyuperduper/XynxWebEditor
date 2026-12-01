'use strict';

/* 멀티 프로젝트 보관함 회귀 테스트 (web/js/storage.js)
   · IndexedDB v2 — projects 스토어 + state.activeProjectId
   · 예전 단일 저장본(state.project)은 첫 실행 때 '내 프로젝트 1' 로 옮겨진다
   · 목록 · 새 프로젝트 · 전환 · 이름 · 복제 · 삭제
   · 저장은 지금 연 프로젝트로만 가고, 빈 프로젝트는 보관함에 유령을 만들지 않는다
   · pruneUnusedMedia 는 다른 프로젝트가 쓰는 미디어를 절대 지우지 않는다
   (실제 브라우저 IndexedDB 대신 메모리 가짜 IDB 를 쓴다 — 동작 규칙은 같다)
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web');
const STATE_JS = fs.readFileSync(path.join(WEB, 'js', 'state.js'), 'utf8');
const STORAGE_JS = fs.readFileSync(path.join(WEB, 'js', 'storage.js'), 'utf8');

/* ---------------------------------------------------------------- 가짜 IndexedDB */
function makeRequest() {
  return { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
}

function makeIndexedDB() {
  const dbs = new Map();   /* name → { version, stores: Map(name → Map(key → value)) } */

  function makeDb(rec) {
    return {
      objectStoreNames: { contains: (name) => rec.stores.has(name) },
      createObjectStore(name) {
        if (!rec.stores.has(name)) rec.stores.set(name, new Map());
        return { name, keyPath: null };
      },
      transaction(storeNames) {
        const names = Array.isArray(storeNames) ? storeNames.slice() : [storeNames];
        for (const n of names) {
          if (!rec.stores.has(n)) throw new Error('NotFoundError: ' + n);
        }
        const tx = {
          oncomplete: null, onerror: null, onabort: null, error: null,
          objectStore(name) {
            const map = rec.stores.get(name);
            return {
              get(key) { const r = makeRequest(); r.result = map.get(key); return r; },
              put(value, key) { const r = makeRequest(); map.set(key, value); r.result = key; return r; },
              delete(key) { const r = makeRequest(); map.delete(key); return r; },
              clear() { map.clear(); return makeRequest(); },
              getAllKeys() { const r = makeRequest(); r.result = Array.from(map.keys()); return r; },
            };
          },
        };
        setTimeout(() => { try { if (tx.oncomplete) tx.oncomplete(); } catch (e) { /* ignore */ } }, 0);
        return tx;
      },
    };
  }

  function open(name, version) {
    const req = makeRequest();
    setTimeout(() => {
      let rec = dbs.get(name);
      if (!rec) { rec = { version: 0, stores: new Map() }; dbs.set(name, rec); }
      const db = makeDb(rec);
      const target = version || 1;
      if (target > (rec.version || 0)) {
        rec.version = target;
        req.result = db;
        try { if (req.onupgradeneeded) req.onupgradeneeded(); } catch (e) { /* ignore */ }
      }
      req.result = db;
      if (req.onsuccess) req.onsuccess();
    }, 0);
    return req;
  }

  return { open, _dbs: dbs };
}

function makeLocalStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    clear: () => map.clear(),
    _map: map,
  };
}

function loadStorage() {
  const db = makeIndexedDB();
  const localStorage = makeLocalStorage();
  const win = { localStorage, indexedDB: db };
  win.console = console;
  win.setTimeout = setTimeout;
  win.clearTimeout = clearTimeout;
  win.File = class File {
    constructor(parts, name, opts) {
      this.name = name;
      this.type = (opts && opts.type) || '';
      this.size = 3;
    }
  };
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

/* SE.state 로 만든 진짜 프로젝트 */
function makeProject(SE, opts) {
  opts = opts || {};
  const S = SE.state;
  const p = S.createProject();
  (opts.media || []).forEach((m, i) => {
    p.clips.push(S.createClip({
      kind: 'video', mediaId: m, name: `clip${i + 1}.mp4`,
      width: 1080, height: 1920, sourceDuration: opts.sourceDuration || 6,
      start: 0, end: opts.sourceDuration || 6, speed: 1,
    }));
  });
  if (opts.subtitleAt !== undefined) {
    p.subtitles.push(S.normalizeSubtitle({ text: '자막', start: opts.subtitleAt, end: opts.subtitleAt + 1.2 }, p));
  }
  return p;
}

/* ---------------------------------------------------------------- 1) 마이그레이션 */
test('첫 실행 — 예전 단일 저장본이 첫 프로젝트로 옮겨진다', async () => {
  const env = loadStorage();
  const { SE, db } = env;
  const legacyProject = makeProject(SE, { media: ['m_legacy'] });
  const json = SE.state.toJSON(legacyProject);
  /* v1 DB: state 스토어에 단일 'project' 레코드만 있다 */
  db._dbs.set('xynx_studio_db', {
    version: 1,
    stores: new Map([
      ['state', new Map([['project', { project: json, savedAt: 1700000000000 }]])],
      ['media', new Map([['m_legacy', { id: 'm_legacy', blob: 'x' }]])],
    ]),
  });

  const list = await SE.storage.listProjects();
  assert.equal(list.length, 1, '예전 저장본 1개');
  assert.equal(list[0].name, '내 프로젝트 1');
  assert.equal(list[0].active, true);
  assert.equal(list[0].clipCount, 1);
  assert.ok(list[0].durationSec >= 5.9, '길이 메타: ' + list[0].durationSec);
  assert.ok(SE.storage.getActiveProjectId(), '활성 프로젝트 id 가 잡힌다');

  const loaded = await SE.storage.loadProject();
  assert.ok(loaded && loaded.project, '예전 저장본을 그대로 연다');
  assert.equal(loaded.project.clips.length, 1);
  assert.equal(loaded.project.clips[0].mediaId, 'm_legacy');
});

test('DB 버전 2 · projects 스토어 · 하위 호환 상수', () => {
  const { SE } = loadStorage();
  assert.equal(SE.storage.DB_VERSION, 2);
  assert.equal(SE.storage.STORE_PROJECTS, 'projects');
  assert.equal(SE.storage.STORE_STATE, 'state', '기존 스토어 이름 유지');
  assert.equal(SE.storage.STORE_MEDIA, 'media', '기존 미디어 스토어 유지');
  assert.equal(SE.storage.ACTIVE_PROJECT_KEY, 'activeProjectId');
  for (const fn of ['listProjects', 'getActiveProjectId', 'saveProjectAs', 'createProject',
    'switchProject', 'renameProject', 'duplicateProject', 'deleteProject', 'pruneUnusedMedia']) {
    assert.equal(typeof SE.storage[fn], 'function', fn);
  }
});

/* ---------------------------------------------------------------- 2) 저장 */
test('saveProjectNow — 지금 연 프로젝트로 저장되고 메타(클립·길이·비율)가 채워진다', async () => {
  const { SE } = loadStorage();
  const project = makeProject(SE, { media: ['m1', 'm2'], sourceDuration: 4, subtitleAt: 1 });
  const ok = await SE.storage.saveProjectNow(project);
  assert.equal(ok, true);

  const list = await SE.storage.listProjects();
  assert.equal(list.length, 1);
  assert.equal(list[0].clipCount, 2);
  assert.equal(list[0].durationSec, 8);
  assert.equal(list[0].ratio, project.aspect);
  assert.ok(list[0].createdAt > 0 && list[0].updatedAt > 0);
  assert.equal(list[0].active, true);

  /* 같은 프로젝트에 다시 저장 — 새 프로젝트가 생기지 않는다 */
  project.clips.push(SE.state.createClip({ kind: 'video', mediaId: 'm3', sourceDuration: 2, start: 0, end: 2 }));
  await SE.storage.saveProjectNow(project);
  const again = await SE.storage.listProjects();
  assert.equal(again.length, 1, '같은 id 로 갱신');
  assert.equal(again[0].clipCount, 3);
  assert.equal(again[0].createdAt, list[0].createdAt, 'createdAt 보존');
});

test('빈 새 편집은 보관함에 유령 프로젝트를 만들지 않는다', async () => {
  const { SE } = loadStorage();
  const ok = await SE.storage.saveProjectNow(SE.state.createProject());
  assert.equal(ok, false);
  assert.equal((await SE.storage.listProjects()).length, 0);
  assert.equal(await SE.storage.loadProject(), null);
});

test('createProject / switchProject — 활성이 저장소에 남고 빈 프로젝트는 null 로 열린다', async () => {
  const { SE } = loadStorage();
  const a = makeProject(SE, { media: ['m1'] });
  await SE.storage.saveProjectNow(a);
  const firstId = SE.storage.getActiveProjectId();

  const made = await SE.storage.createProject('두 번째 작업');
  assert.equal(made.ok, true);
  assert.equal(made.name, '두 번째 작업');
  assert.equal(SE.storage.getActiveProjectId(), made.id, '새 프로젝트가 바로 활성');
  assert.equal(await SE.storage.loadProject(), null, '빈 프로젝트');

  const list = await SE.storage.listProjects();
  assert.equal(list.length, 2);
  assert.equal(list.filter(p => p.active).length, 1);
  assert.equal(list.find(p => p.active).id, made.id);

  /* 저장하면 두 번째 프로젝트에만 쓰인다 */
  const b = makeProject(SE, { media: ['m2'] });
  await SE.storage.saveProjectNow(b);
  assert.equal((await SE.storage.listProjects()).length, 2, '프로젝트가 늘지 않는다');

  const sw = await SE.storage.switchProject(firstId);
  assert.equal(sw.ok, true);
  assert.equal(SE.storage.getActiveProjectId(), firstId);
  const loaded = await SE.storage.loadProject();
  assert.equal(loaded.project.clips[0].mediaId, 'm1', 'A 의 미디어가 돌아온다');

  const missing = await SE.storage.switchProject('nope');
  assert.equal(missing.ok, false, '없는 id 는 실패');
  assert.equal(SE.storage.getActiveProjectId(), firstId, '실패하면 활성 유지');
});

test('saveProjectAs — 지정한 id 로만 쓰고 활성 프로젝트는 바꾸지 않는다', async () => {
  const { SE } = loadStorage();
  await SE.storage.saveProjectNow(makeProject(SE, { media: ['m1'] }));
  const activeBefore = SE.storage.getActiveProjectId();
  const res = await SE.storage.saveProjectAs('p_fixed', makeProject(SE, { media: ['m9'], sourceDuration: 3 }), { name: '고정 id' });
  assert.equal(res.ok, true);
  assert.equal(res.id, 'p_fixed');
  assert.equal(SE.storage.getActiveProjectId(), activeBefore, '활성은 그대로');
  const list = await SE.storage.listProjects();
  const fixed = list.find(p => p.id === 'p_fixed');
  assert.ok(fixed, '지정한 id 로 저장');
  assert.equal(fixed.name, '고정 id');
  assert.equal(fixed.clipCount, 1);
});

/* ---------------------------------------------------------------- 3) 이름·복제·삭제 */
test('renameProject — 이름을 바꾸고 공백 이름은 거부한다', async () => {
  const { SE } = loadStorage();
  await SE.storage.saveProjectNow(makeProject(SE, { media: ['m1'] }));
  const id = SE.storage.getActiveProjectId();
  const res = await SE.storage.renameProject(id, '  무음 컷 테스트  ');
  assert.equal(res.ok, true);
  assert.equal(res.name, '무음 컷 테스트');
  assert.equal((await SE.storage.listProjects())[0].name, '무음 컷 테스트');
  const empty = await SE.storage.renameProject(id, '   ');
  assert.equal(empty.ok, false);
  assert.equal((await SE.storage.listProjects())[0].name, '무음 컷 테스트');
});

test('duplicateProject — 사본을 만들고 원본은 그대로 둔다', async () => {
  const { SE } = loadStorage();
  await SE.storage.saveProjectNow(makeProject(SE, { media: ['m1'], subtitleAt: 1 }));
  const id = SE.storage.getActiveProjectId();
  const copy = await SE.storage.duplicateProject(id);
  assert.equal(copy.ok, true);
  assert.notEqual(copy.id, id);
  assert.match(copy.name, /사본/);
  const list = await SE.storage.listProjects();
  assert.equal(list.length, 2);
  const original = list.find(p => p.id === id);
  assert.equal(original.clipCount, 1, '원본 유지');
  assert.equal(SE.storage.getActiveProjectId(), id, '복제해도 활성은 원본');

  const again = await SE.storage.duplicateProject(id);
  assert.equal(again.ok, true);
  assert.notEqual(again.name, copy.name, '사본 이름이 겹치지 않는다');
});

test('deleteProject — 지금 연 프로젝트를 지우면 최근 프로젝트로 넘어간다', async () => {
  const { SE } = loadStorage();
  const a = makeProject(SE, { media: ['m1'] });
  await SE.storage.saveProjectNow(a);
  const aId = SE.storage.getActiveProjectId();
  await SE.storage.createProject('B');
  const bId = SE.storage.getActiveProjectId();
  await SE.storage.saveProjectNow(makeProject(SE, { media: ['m2'] }));

  const del = await SE.storage.deleteProject(bId);
  assert.equal(del.ok, true);
  assert.equal(del.deletedActive, true);
  assert.equal(del.activeId, aId, '남은 프로젝트로 활성 이동');
  const list = await SE.storage.listProjects();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, aId);
  assert.equal(list[0].active, true);
  const loaded = await SE.storage.loadProject();
  assert.equal(loaded.project.clips[0].mediaId, 'm1');

  /* 마지막 하나를 지우면 활성 없음 + 저장본도 비운다 */
  const last = await SE.storage.deleteProject(aId);
  assert.equal(last.ok, true);
  assert.equal(last.activeId, '');
  assert.equal(SE.storage.getActiveProjectId(), '');
  assert.equal((await SE.storage.listProjects()).length, 0);
  /* 지운 프로젝트가 예전 단일 저장본이나 미러로 되살아나지 않는다 */
  assert.equal(await SE.storage.loadProject(), null);
  assert.equal((await SE.storage.listProjects()).length, 0, '다시 열어도 유령이 없다');
});

test('deleteProject — 다른 프로젝트를 지워도 활성은 그대로', async () => {
  const { SE } = loadStorage();
  await SE.storage.saveProjectNow(makeProject(SE, { media: ['m1'] }));
  const aId = SE.storage.getActiveProjectId();
  await SE.storage.createProject('B');
  const bId = SE.storage.getActiveProjectId();
  const res = await SE.storage.deleteProject(aId);
  assert.equal(res.ok, true);
  assert.equal(res.deletedActive, false);
  assert.equal(SE.storage.getActiveProjectId(), bId);
  const missing = await SE.storage.deleteProject('nope');
  assert.equal(missing.ok, false);
});

/* ---------------------------------------------------------------- 4) 미디어 보존 */
test('pruneUnusedMedia — 다른 프로젝트의 미디어는 남기고 아무도 안 쓰는 것만 지운다', async () => {
  const { SE } = loadStorage();
  const A = makeProject(SE, { media: ['m_a'] });
  await SE.storage.saveProjectNow(A);
  const aId = SE.storage.getActiveProjectId();
  await SE.storage.createProject('B');
  const bId = SE.storage.getActiveProjectId();
  await SE.storage.saveProjectNow(makeProject(SE, { media: ['m_b'] }));

  await SE.storage.saveMedia('m_a', { name: 'a.mp4', type: 'video/mp4', size: 10 });
  await SE.storage.saveMedia('m_b', { name: 'b.mp4', type: 'video/mp4', size: 10 });
  await SE.storage.saveMedia('m_orphan', { name: 'c.mp4', type: 'video/mp4', size: 10 });

  /* 활성(B)에서만 쓰는 id 만 넘겨도, A 가 쓰는 m_a 는 살아 있어야 한다 */
  await SE.storage.pruneUnusedMedia(['m_b']);
  const left = Array.from((await SE.storage.listMedia()).map(m => m.id)).sort();
  assert.equal(left.join(','), 'm_a,m_b', '다른 프로젝트 미디어 보존 · 미사용만 삭제: ' + left.join(','));

  /* B 를 지우고 예전 단일 저장본도 비우면 m_b 는 이제 미사용 → 지운다 */
  await SE.storage.deleteProject(bId);
  await SE.storage.clearProject();
  await SE.storage.switchProject(aId);
  await SE.storage.pruneUnusedMedia([]);
  const left2 = Array.from((await SE.storage.listMedia()).map(m => m.id));
  assert.equal(left2.join(','), 'm_a', 'A 미디어만 남는다: ' + left2.join(','));
});

test('clearWorkspace — 보관함·미디어·저장본을 모두 비운다', async () => {
  const { SE } = loadStorage();
  await SE.storage.saveProjectNow(makeProject(SE, { media: ['m1'] }));
  await SE.storage.createProject('B');
  await SE.storage.clearWorkspace();
  assert.equal((await SE.storage.listProjects()).length, 0);
  assert.equal((await SE.storage.listMedia()).length, 0);
  assert.equal(SE.storage.getActiveProjectId(), '');
  assert.equal(await SE.storage.loadProject(), null);
});
