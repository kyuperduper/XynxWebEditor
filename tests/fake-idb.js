'use strict';

/* 테스트용 가짜 IndexedDB — 실제 브라우저 IndexedDB 의 동작 규칙을 따른다.

   왜 필요한가
     · 요청(get·put·getAll…)의 결과는 '동기 반환'이 아니라 onsuccess 콜백으로 온다.
     · 트랜잭션은 요청이 모두 끝난 뒤에야 oncomplete 가 온다.
     · 같은 DB 의 트랜잭션은 직렬화된다 — 특히 readwrite 두 개가 겹치면 뒤 트랜잭션은
       앞 트랜잭션이 커밋한 값을 읽는다. (storage.js 동시 저장 레이스 회귀 테스트의 전제)

   faults.store / faults.error 를 지정하면 그 스토어의 put 이 그 오류로 실패한다.
   faults.readStore 를 지정하면 그 스토어의 getAllKeys 가 실패한다 (목록 읽기 실패 흉내).
*/

function makeRequest() {
  return { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
}

function makeIndexedDB() {
  const dbs = new Map();
  const faults = { store: '', error: null, readStore: '' };

  function makeDb(rec) {
    if (!rec.lock) rec.lock = Promise.resolve();
    return {
      objectStoreNames: { contains: (name) => rec.stores.has(name) },
      createObjectStore(name) {
        if (!rec.stores.has(name)) rec.stores.set(name, new Map());
        return { name, keyPath: null };
      },
      transaction(storeNames) {
        const names = Array.isArray(storeNames) ? storeNames.slice() : [storeNames];
        for (const n of names) if (!rec.stores.has(n)) throw new Error('NotFoundError: ' + n);
        const tx = { oncomplete: null, onerror: null, onabort: null, error: null, _done: false };
        const queue = [];
        let release = () => {};
        const gate = new Promise((res) => { release = res; });
        const prevLock = rec.lock;
        rec.lock = gate;
        let acquired = false;
        let draining = false;

        function finish(how, err) {
          if (tx._done) return;
          tx._done = true;
          if (err) tx.error = err;
          release();
          const handler = how === 'error' ? tx.onerror : how === 'abort' ? tx.onabort : tx.oncomplete;
          if (handler) { try { handler(); } catch (e) { /* 테스트 핸들러 오류는 무시 */ } }
        }

        function pump() {
          if (draining || tx._done) return;
          draining = true;
          const step = () => {
            if (tx._done) { draining = false; return; }
            const op = queue.shift();
            if (!op) {
              draining = false;
              setTimeout(() => {
                if (tx._done) return;
                if (queue.length) { pump(); return; }
                finish('complete');
              }, 0);
              return;
            }
            setTimeout(() => {
              if (tx._done) { draining = false; return; }
              let err = null;
              try { op.run(); } catch (e) { err = e; }
              if (err) {
                op.req.error = err;
                draining = false;
                finish('error', err);
                return;
              }
              try { if (op.req.onsuccess) op.req.onsuccess(); } catch (e) { /* ignore */ }
              step();
            }, 0);
          };
          step();
        }

        prevLock.then(() => { acquired = true; pump(); });

        tx.objectStore = (name) => {
          const map = rec.stores.get(name);
          if (!map) throw new Error('NotFoundError: ' + name);
          const add = (req, run) => {
            queue.push({ req, run });
            if (acquired && !draining) pump();
            return req;
          };
          return {
            get(key) { const r = makeRequest(); return add(r, () => { r.result = map.get(key); }); },
            getAll() { const r = makeRequest(); return add(r, () => { r.result = Array.from(map.values()); }); },
            put(value, key) {
              const r = makeRequest();
              return add(r, () => {
                if (faults.store && faults.store === name && faults.error) throw faults.error;
                map.set(key, value);
                r.result = key;
              });
            },
            delete(key) { const r = makeRequest(); return add(r, () => { map.delete(key); r.result = undefined; }); },
            clear() { const r = makeRequest(); return add(r, () => { map.clear(); r.result = undefined; }); },
            getAllKeys() {
              const r = makeRequest();
              return add(r, () => {
                if (faults.readStore && faults.readStore === name) throw new Error('읽기 실패 (테스트)');
                r.result = Array.from(map.keys());
              });
            },
          };
        };
        tx.abort = () => finish('abort');
        return tx;
      },
    };
  }

  function open(name, version) {
    const req = makeRequest();
    setTimeout(() => {
      let rec = dbs.get(name);
      if (!rec) { rec = { version: 0, stores: new Map(), lock: Promise.resolve() }; dbs.set(name, rec); }
      if (!rec.lock) rec.lock = Promise.resolve();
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

  return { open, _dbs: dbs, faults };
}

module.exports = { makeRequest, makeIndexedDB };
