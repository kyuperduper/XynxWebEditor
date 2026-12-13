'use strict';

/* storage.js — 미디어 캐시 비우기·정리 안전장치 (M4) 회귀 테스트

   프로젝트 목록을 읽지 못했을 때 '다른 프로젝트가 없다'로 착각해
   다른 프로젝트의 원본 미디어를 지우면 안 된다.
   1) 정상일 때 캐시 비우기는 이 프로젝트만 쓰는 미디어만 지운다
   2) 목록을 못 읽으면 캐시 비우기는 아무것도 지우지 않고 ok:false
   3) 목록을 못 읽으면 미디어 정리(pruneMedia)도 아무것도 지우지 않는다
   4) 정상일 때 미디어 정리는 어느 프로젝트도 안 쓰는 것만 지우고 그 id 를 돌려준다
   5) 화면용 프로젝트 목록은 읽기 실패에도 배열을 돌려준다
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

function loadStorage() {
  const db = makeIndexedDB();
  const win = { localStorage: makeLocalStorage(), indexedDB: db, console };
  win.setTimeout = setTimeout;
  win.clearTimeout = clearTimeout;
  const sandbox = {
    window: win, console, setTimeout, clearTimeout, Date, Math, JSON, Number, String,
    Array, Object, Set, Map, Boolean, Promise, Error, isFinite, parseFloat, parseInt,
    Blob: class Blob {},
  };
  vm.createContext(sandbox);
  vm.runInContext(STATE_JS, sandbox, { filename: 'state.js' });
  win.SE.ui = { toast() {} };
  vm.runInContext(STORAGE_JS, sandbox, { filename: 'storage.js' });
  return { S: win.SE.storage, SE: win.SE, db };
}

function storeOf(db, name) {
  return db._dbs.get('xynx_studio_db').stores.get(name);
}

function projectJson(ids) {
  return { app: 'shorts-editor', version: 1, clips: ids.map((id) => ({ mediaId: id, name: id + '.mp4', kind: 'video', start: 0, end: 1, duration: 1 })) };
}

async function seed(S, db) {
  await S.ready();
  const media = storeOf(db, 'media');
  for (const [id, size] of [['m_mine', 10], ['m_shared', 20], ['m_other', 30], ['m_orphan', 40]]) {
    media.set(id, { name: id + '.mp4', size, type: 'video/mp4' });
  }
  const projects = storeOf(db, 'projects');
  projects.set('p_other', { id: 'p_other', name: 'other', project: projectJson(['m_other', 'm_shared']) });
  projects.set('p_mine', { id: 'p_mine', name: 'mine', project: projectJson(['m_mine', 'm_shared']) });
  const sw = await S.switchProject('p_mine');
  assert.equal(sw.ok, true);
}

function mine(SE) { return SE.state.fromJSON(projectJson(['m_mine', 'm_shared'])); }

test('정상일 때 캐시 비우기는 다른 프로젝트가 쓰는 미디어를 남긴다', async () => {
  const { S, SE, db } = loadStorage();
  await seed(S, db);
  const res = await S.clearProjectMediaCache(mine(SE));
  assert.equal(res.ok, true);
  assert.deepEqual(Array.from(res.cleared), ['m_mine']);
  assert.ok(storeOf(db, 'media').has('m_shared'), '다른 프로젝트도 쓰는 미디어는 남는다');
  assert.ok(storeOf(db, 'media').has('m_other'));
});

test('프로젝트 목록을 못 읽으면 캐시 비우기는 아무것도 지우지 않는다', async () => {
  const { S, SE, db } = loadStorage();
  await seed(S, db);
  db.faults.readStore = 'projects';
  const res = await S.clearProjectMediaCache(mine(SE));
  assert.equal(res.ok, false);
  assert.deepEqual(Array.from(res.cleared), []);
  assert.equal(storeOf(db, 'media').size, 4, '미디어 네 개가 모두 남는다');
});

test('프로젝트 목록을 못 읽으면 미디어 정리는 아무것도 지우지 않는다', async () => {
  const { S, db } = loadStorage();
  await seed(S, db);
  db.faults.readStore = 'projects';
  const res = await S.pruneMedia([]);
  assert.equal(res.ok, false);
  assert.equal(storeOf(db, 'media').size, 4);
});

test('정상일 때 미디어 정리는 어느 프로젝트도 안 쓰는 것만 지운다', async () => {
  const { S, db } = loadStorage();
  await seed(S, db);
  const res = await S.pruneMedia([]);
  assert.equal(res.ok, true);
  assert.deepEqual(Array.from(res.removed), ['m_orphan']);
  assert.deepEqual(Array.from(storeOf(db, 'media').keys()).sort(), ['m_mine', 'm_other', 'm_shared']);
});

test('화면용 프로젝트 목록은 읽기 실패에도 배열을 돌려준다', async () => {
  const { S, db } = loadStorage();
  await seed(S, db);
  db.faults.readStore = 'projects';
  const list = await S.listProjects();
  assert.ok(Array.isArray(list), '빈 배열이라도 배열이어야 화면이 그려진다');
});
