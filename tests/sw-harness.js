'use strict';

/* 서비스 워커 테스트 하네스 — web/sw.js 를 vm 에서 그대로 실행한다.
   버전 문자열을 소스에서 찾는 대신, 실제 모듈이 내보내는 CACHE_NAME·SHELL·isApiRequest 와
   activate/CLEAR_CACHE 동작을 검사해 버전업 때 생기는 오경보를 없앤다. */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SW_PATH = path.join(__dirname, '..', 'web', 'sw.js');
const WEB_DIR = path.join(__dirname, '..', 'web');

function loadSW(initialKeys) {
  const src = fs.readFileSync(SW_PATH, 'utf8');
  const handlers = {};
  const state = { keys: new Set(initialKeys || []), deleted: [], opened: [] };
  const cacheStub = {
    put: async () => {},
    match: async () => undefined,
    keys: async () => [],
    addAll: async () => {},
  };
  const cachesApi = {
    keys: async () => Array.from(state.keys),
    delete: async (key) => { state.deleted.push(key); return state.keys.delete(key); },
    open: async (name) => { state.opened.push(name); state.keys.add(name); return cacheStub; },
    match: async () => undefined,
  };
  const self = {
    location: { origin: 'https://editor.test' },
    registration: {
      scope: 'https://editor.test/XynxWebEditor/',
      navigationPreload: { disable: async () => {} },
    },
    clients: {
      claim: async () => {},
      matchAll: async () => [],
      openWindow: async () => {},
    },
    skipWaiting: async () => {},
    addEventListener: (type, fn) => { handlers[type] = fn; },
  };
  const ctx = {
    self, caches: cachesApi, handlers, state,
    fetch: async () => { throw new Error('offline — 테스트에서는 네트워크를 쓰지 않는다'); },
    Request: class Request { constructor(url, init) { this.url = String(url); this.init = init || {}; } },
    Response: class Response { constructor(body, init) { this.body = body; this.status = (init && init.status) || 200; } },
    URL, console, setTimeout, clearTimeout, Promise, JSON, Object, Array, String, Number, Math, Date, Error,
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx, { filename: 'sw.js' });
  return {
    ctx,
    handlers,
    deleted: () => state.deleted.slice(),
    keys: () => Array.from(state.keys),
    cacheName: () => vm.runInContext('CACHE_NAME', ctx),
    shell: () => Array.from(vm.runInContext('SHELL', ctx)),
    isApi: (url) => vm.runInContext(`isApiRequest(new URL(${JSON.stringify(url)}))`, ctx),
    dispatch: async (type, event) => {
      let waited;
      handlers[type]({ ...(event || {}), waitUntil: (p) => { waited = p; } });
      if (waited) await waited;
      return waited;
    },
  };
}

module.exports = { loadSW, SW_PATH, WEB_DIR };
