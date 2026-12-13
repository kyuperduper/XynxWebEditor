'use strict';
/* 미디어 캐시 비우기·정리 안전장치(M4) 회귀 — web/js/storage.js
   프로젝트 목록을 읽지 못했을 때 '다른 프로젝트가 없다'로 착각해
   다른 프로젝트의 원본 미디어를 지우면 안 된다.
   브라우저 대신 node:vm 과 아주 작은 가짜 IndexedDB 로 실행한다. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'storage.js'), 'utf8');

/* get/put/delete/getAllKeys/clear 만 흉내 내는 가짜 IndexedDB.
   failKeysOf 에 스토어 이름을 넣으면 그 스토어의 getAllKeys 가 실패한다. */
function fakeIndexedDB() {
  const stores = new Map();
  const failKeysOf = new Set();
  const db = {
    objectStoreNames: { contains: (n) => stores.has(n) },
    createObjectStore: (n) => { stores.set(n, new Map()); },
    transaction(name) {
      const data = stores.get(name);
      const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
      let failed = false;
      const req = (fn) => {
        const r = { result: undefined };
        try { r.result = fn(); } catch (e) { failed = true; tx.error = e; }
        return r;
      };
      tx.objectStore = () => ({
        get: (k) => req(() => data.get(k)),
        put: (v, k) => req(() => { data.set(k, v); }),
        delete: (k) => req(() => { data.delete(k); }),
        clear: () => req(() => data.clear()),
        getAllKeys: () => req(() => {
          if (failKeysOf.has(name)) throw new Error('읽기 실패 (테스트)');
          return Array.from(data.keys());
        }),
      });
      tx.abort = () => { failed = true; };
      setTimeout(() => {
        if (failed) { if (tx.onerror) tx.onerror(); }
        else if (tx.oncomplete) tx.oncomplete();
      }, 0);
      return tx;
    },
  };
  return {
    stores, failKeysOf,
    open() {
      const r = { result: db, onupgradeneeded: null, onsuccess: null, onerror: null };
      setTimeout(() => { if (r.onupgradeneeded) r.onupgradeneeded(); if (r.onsuccess) r.onsuccess(); }, 0);
      return r;
    },
  };
}

function loadStorage() {
  const idb = fakeIndexedDB();
  const ls = new Map();
  const win = {
    indexedDB: idb,
    localStorage: {
      getItem: (k) => (ls.has(k) ? ls.get(k) : null),
      setItem: (k, v) => { ls.set(k, String(v)); },
      removeItem: (k) => { ls.delete(k); },
    },
    setTimeout, clearTimeout, console: { log() {}, warn() {}, error() {} },
    /* state.js 대신 — 프로젝트를 그대로 JSON 으로 */
    SE: { state: { toJSON: (p) => JSON.parse(JSON.stringify(p)) } },
  };
  vm.runInNewContext(SRC, { window: win, setTimeout, clearTimeout, console: win.console, Date, Math, JSON, Promise });
  return { S: win.SE.storage, idb };
}

async function seed(S, idb) {
  await S.ready();
  const media = idb.stores.get('media');
  media.set('m_mine', { name: 'mine.mp4', size: 10 });
  media.set('m_shared', { name: 'shared.mp4', size: 20 });
  media.set('m_other', { name: 'other.mp4', size: 30 });
  media.set('m_orphan', { name: 'orphan.mp4', size: 40 });
  const projects = idb.stores.get('projects');
  projects.set('p_other', { id: 'p_other', project: { clips: [{ mediaId: 'm_other' }, { mediaId: 'm_shared' }] } });
  projects.set('p_mine', { id: 'p_mine', project: { clips: [{ mediaId: 'm_mine' }, { mediaId: 'm_shared' }] } });
  const sw = await S.switchProject('p_mine');   /* 지금 연 프로젝트 */
  assert.equal(sw.ok, true);
}

const mine = { clips: [{ mediaId: 'm_mine', start: 0, end: 1 }, { mediaId: 'm_shared', start: 0, end: 1 }] };

test('정상일 때 캐시 비우기는 다른 프로젝트가 쓰는 미디어를 남긴다', async () => {
  const { S, idb } = loadStorage();
  await seed(S, idb);
  const res = await S.clearProjectMediaCache(mine);
  assert.equal(res.ok, true);
  assert.deepEqual(Array.from(res.cleared), ['m_mine'], '이 프로젝트만 쓰는 미디어는 지운다');
  assert.ok(idb.stores.get('media').has('m_shared'), '다른 프로젝트도 쓰는 미디어는 남는다');
  assert.ok(idb.stores.get('media').has('m_other'));
});

test('프로젝트 목록을 못 읽으면 캐시 비우기는 아무것도 지우지 않는다', async () => {
  const { S, idb } = loadStorage();
  await seed(S, idb);
  idb.failKeysOf.add('projects');
  const res = await S.clearProjectMediaCache(mine);
  assert.equal(res.ok, false);
  assert.deepEqual(Array.from(res.cleared), []);
  assert.equal(idb.stores.get('media').size, 4, '미디어 네 개가 모두 남는다');
});

test('프로젝트 목록을 못 읽으면 미디어 정리는 아무것도 지우지 않는다', async () => {
  const { S, idb } = loadStorage();
  await seed(S, idb);
  idb.failKeysOf.add('projects');
  const res = await S.pruneMedia([]);
  assert.equal(res.ok, false);
  assert.equal(idb.stores.get('media').size, 4);
});

test('정상일 때 미디어 정리는 어느 프로젝트도 안 쓰는 것만 지운다', async () => {
  const { S, idb } = loadStorage();
  await seed(S, idb);
  const res = await S.pruneMedia([]);
  assert.equal(res.ok, true);
  assert.deepEqual(Array.from(res.removed), ['m_orphan']);
  assert.deepEqual(Array.from(idb.stores.get('media').keys()).sort(), ['m_mine', 'm_other', 'm_shared']);
});

test('화면용 프로젝트 목록은 읽기 실패에도 빈 목록을 돌려준다', async () => {
  const { S, idb } = loadStorage();
  await seed(S, idb);
  idb.failKeysOf.add('projects');
  const list = await S.listProjects();
  assert.ok(Array.isArray(list));
});
