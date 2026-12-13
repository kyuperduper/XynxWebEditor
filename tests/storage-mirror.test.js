'use strict';

/* storage.js — localStorage 미러 크기·키 정리 (M5) 회귀 테스트

   1) 작은 프로젝트를 저장하면 미러에 그 프로젝트 id 가 함께 적힌다
   2) IndexedDB 가 될 때 큰 프로젝트는 미러에 쓰지 않고, 예전 미러도 지운다
   3) 저장 공간이 모자라 미러를 못 써도 경고·오류를 남기지 않고 오래된 미러를 지운다
   4) 지금 프로젝트의 레코드가 없을 때 다른 프로젝트의 미러를 불러오지 않는다 (같은 id 면 불러온다)
   5) IndexedDB 가 없으면 크기와 상관없이 미러에 쓰고 다시 불러온다
   6) 예전 형식(프로젝트 JSON 그대로) 미러도 첫 실행 마이그레이션에 쓰인다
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
const MIRROR = 'xynx_studio_project';

function makeLocalStorage(limit) {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      if (limit && String(v).length > limit) {
        const err = new Error('quota'); err.name = 'QuotaExceededError'; throw err;
      }
      map.set(k, String(v));
    },
    removeItem: (k) => { map.delete(k); },
    clear: () => map.clear(),
  };
}

function loadStorage(opts) {
  opts = opts || {};
  const db = opts.noIdb ? undefined : makeIndexedDB();
  const ls = opts.localStorage || makeLocalStorage(opts.lsLimit);
  const toasts = [];
  const warnings = [];
  const quietConsole = { log() {}, warn: (...a) => warnings.push(a.join(' ')), error() {} };
  const win = { localStorage: ls, indexedDB: db, console: quietConsole };
  win.setTimeout = setTimeout;
  win.clearTimeout = clearTimeout;
  const sandbox = {
    window: win, console: quietConsole, setTimeout, clearTimeout, Date, Math, JSON, Number, String,
    Array, Object, Set, Map, Boolean, Promise, Error, isFinite, parseFloat, parseInt,
    Blob: class Blob {},
  };
  vm.createContext(sandbox);
  vm.runInContext(STATE_JS, sandbox, { filename: 'state.js' });
  win.SE.ui = { toast: (m) => toasts.push(m) };
  vm.runInContext(STORAGE_JS, sandbox, { filename: 'storage.js' });
  return { S: win.SE.storage, SE: win.SE, db, ls, toasts, warnings };
}

function projectJson(id, subtitleChars) {
  const json = {
    app: 'shorts-editor', version: 1,
    clips: [{ mediaId: 'm_' + id, name: id + '.mp4', kind: 'video', start: 0, end: 2, duration: 2 }],
    subtitles: [],
  };
  if (subtitleChars) {
    for (let i = 0; i < Math.ceil(subtitleChars / 200); i++) {
      json.subtitles.push({ id: 's' + i, start: i * 0.01, end: i * 0.01 + 0.5, text: 'x'.repeat(200) });
    }
  }
  return json;
}

function mirrorOf(ls) {
  const raw = ls.getItem(MIRROR);
  return raw ? JSON.parse(raw) : null;
}

test('작은 프로젝트는 미러에 프로젝트 id 와 함께 저장된다', async () => {
  const { S, SE, ls } = loadStorage();
  await S.ready();
  const project = SE.state.fromJSON(projectJson('a'));
  assert.equal(await S.saveProjectNow(project), true);
  await S.saveProjectNow(project);                     /* 두 번째 저장 땐 id 가 정해져 있다 */
  const m = mirrorOf(ls);
  assert.equal(m.v, 2);
  assert.equal(m.id, S.getActiveProjectId());
  assert.ok(m.id, 'id 가 비어 있지 않다');
  assert.equal(m.project.clips.length, 1);
});

test('IndexedDB 가 되면 큰 프로젝트는 미러에 쓰지 않고 예전 미러를 지운다', async () => {
  const { S, SE, ls } = loadStorage();
  await S.ready();
  ls.setItem(MIRROR, JSON.stringify(projectJson('old')));
  const big = SE.state.fromJSON(projectJson('big', S.MIRROR_MAX_CHARS + 50000));
  assert.ok(JSON.stringify(SE.state.toJSON(big)).length > S.MIRROR_MAX_CHARS, '테스트 프로젝트가 상한보다 크다');
  assert.equal(await S.saveProjectNow(big), true, 'IndexedDB 저장은 그대로 된다');
  assert.equal(ls.getItem(MIRROR), null);
});

test('미러 저장 공간이 모자라도 경고 없이 넘어가고 오래된 미러를 지운다', async () => {
  const { S, SE, ls, toasts } = loadStorage({ lsLimit: 2000 });
  await S.ready();
  ls.map.set(MIRROR, JSON.stringify(projectJson('old')));
  const project = SE.state.fromJSON(projectJson('mid', 5000));
  assert.equal(await S.saveProjectNow(project), true);
  assert.equal(ls.getItem(MIRROR), null, '오래된 미러가 남지 않는다');
  assert.equal(toasts.length, 0, '저장 공간 경고를 띄우지 않는다');
  assert.equal(S.lastError(), '');
});

test('다른 프로젝트의 미러는 지금 프로젝트로 불러오지 않는다', async () => {
  const { S, SE, db, ls } = loadStorage();
  await S.ready();
  assert.equal(await S.saveProjectNow(SE.state.fromJSON(projectJson('a'))), true);
  const id = S.getActiveProjectId();
  /* 지금 프로젝트의 레코드가 사라지고, 미러에는 다른 프로젝트 사본만 있다 */
  const stores = db._dbs.get('xynx_studio_db').stores;
  stores.get('projects').set(id, { id, name: 'a' });
  stores.get('state').delete('project');               /* 예전 단일 저장본도 없다 */
  ls.setItem(MIRROR, JSON.stringify({ v: 2, id: 'p_someone_else', savedAt: 1, project: projectJson('b') }));
  assert.equal(await S.loadProject(), null, '남의 사본을 불러오지 않는다');
  ls.setItem(MIRROR, JSON.stringify({ v: 2, id, savedAt: 1, project: projectJson('a2') }));
  const loaded = await S.loadProject();
  assert.ok(loaded && loaded.source === 'localStorage', '같은 프로젝트의 사본은 불러온다');
  assert.equal(loaded.project.clips[0].name, 'a2.mp4');
});

test('IndexedDB 가 없으면 크기와 상관없이 미러에 쓰고 다시 불러온다', async () => {
  const ls = makeLocalStorage();
  const first = loadStorage({ noIdb: true, localStorage: ls });
  const big = first.SE.state.fromJSON(projectJson('big', first.S.MIRROR_MAX_CHARS + 1000));
  await first.S.saveProjectNow(big);
  assert.ok(ls.getItem(MIRROR), '미러가 저장된다');
  const second = loadStorage({ noIdb: true, localStorage: ls });
  const loaded = await second.S.loadProject();
  assert.ok(loaded && loaded.source === 'localStorage');
  assert.equal(loaded.project.clips[0].name, 'big.mp4');
});

test('예전 형식 미러도 첫 실행 마이그레이션에 쓰인다', async () => {
  const ls = makeLocalStorage();
  ls.setItem(MIRROR, JSON.stringify(projectJson('legacy')));
  const { S } = loadStorage({ localStorage: ls });
  const loaded = await S.loadProject();
  assert.ok(loaded, '예전 미러에서 첫 프로젝트를 만든다');
  assert.equal(loaded.source, 'project');
  assert.equal(loaded.project.clips[0].name, 'legacy.mp4');
});
