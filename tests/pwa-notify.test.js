'use strict';

/* PWA 알림 회귀 테스트 — 내보내기 완료/실패 알림
   ·
   1) notify.js — 권한 허용(granted) · 거부(denied) · 미지원(Notification 없음) · 아이폰 일반 탭(홈 화면 아님)
      환경에서 알림이 조용히 동작하거나 조용히 넘어가는지 (예외가 새어 나오지 않는지)
   2) 사용자가 토글을 끄면(enabled=false) 권한이 있어도 알림을 보내지 않는다
   3) SW 가 있으면 reg.showNotification(아이콘 icons/icon-192.png?v=17 · tag xynx-export), 없으면 페이지 Notification 폴백
   4) sw.js — push / notificationclick 핸들러가 등록되고, 푸시 본문·기본 아이콘·창 포커스/openWindow 가 맞는지

   실행: node --test tests/pwa-notify.test.js
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const JS = path.join(__dirname, '..', 'web', 'js');
const SW = path.join(__dirname, '..', 'web', 'sw.js');

/* ---------------------------------------------------------------- 가짜 환경 */
function makeStorage(init) {
  const map = new Map(Object.entries(init || {}));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    _map: map,
  };
}

function makeNotification(permission, opts) {
  const o = opts || {};
  const calls = { request: 0, shown: [] };
  function FakeNotification(title, options) { calls.shown.push({ title, options }); }
  FakeNotification.permission = permission;
  FakeNotification.requestPermission = (cb) => {
    calls.request += 1;
    const next = o.nextPermission || permission;
    FakeNotification.permission = next;
    if (typeof cb === 'function') cb(next);
    return o.legacy ? undefined : Promise.resolve(next);
  };
  FakeNotification._calls = calls;
  return FakeNotification;
}

/* notify.js 를 가짜 window 로 실행한다 */
function loadNotify(env) {
  const e = env || {};
  const sandbox = { console, setTimeout, clearTimeout, Promise, Date, Math, JSON, String, Number, Object, Array, Error, RegExp };
  sandbox.window = sandbox;
  const nav = { userAgent: e.userAgent || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/126 Safari/537.36' };
  if (e.ios) nav.userAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
  if (e.standalone !== undefined) nav.standalone = e.standalone;
  if (e.serviceWorker) nav.serviceWorker = e.serviceWorker;
  sandbox.navigator = nav;
  sandbox.localStorage = makeStorage(e.storage);
  sandbox.matchMedia = (q) => ({ matches: !!(e.displayModeStandalone && /standalone/.test(q)), media: q, addEventListener() {} });
  if (e.notification !== null) sandbox.Notification = e.notification || makeNotification(e.permission || 'granted', e.notificationOpts);
  vm.runInContext(fs.readFileSync(path.join(JS, 'notify.js'), 'utf8'), vm.createContext(sandbox), { filename: 'notify.js' });
  return { SE: sandbox.SE, sandbox, Notification: sandbox.Notification };
}

function fakeSW(reg) {
  return { ready: reg && reg.ready !== undefined ? reg.ready : Promise.resolve(reg) };
}

function regStub(shown, opts) {
  const o = opts || {};
  return {
    showNotification: async (title, options) => {
      if (o.throws) throw new Error('showNotification 실패');
      shown.push({ title, options });
    },
  };
}

/* ---------------------------------------------------------------- notify.js */
test('권한 허용 + 설정 켜짐 → SW 알림으로 완료를 알린다 (아이콘·태그·renotify)', async () => {
  const shown = [];
  const { SE } = loadNotify({ permission: 'granted', serviceWorker: fakeSW(regStub(shown)) });
  const ok = await SE.notify.notifyExportResult({ ok: true, filename: 'xynx_9x16.mp4' });
  assert.equal(ok, true);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].title, '내보내기 완료');
  assert.match(shown[0].options.body, /xynx_9x16\.mp4/);
  assert.equal(shown[0].options.icon, 'icons/icon-192.png?v=17');
  assert.equal(shown[0].options.badge, 'icons/favicon-32.png?v=17');
  assert.equal(shown[0].options.tag, 'xynx-export');
  assert.equal(shown[0].options.renotify, true);
});

test('실패(ok:false) → "내보내기 실패" 알림에 오류 문구', async () => {
  const shown = [];
  const { SE } = loadNotify({ permission: 'granted', serviceWorker: fakeSW(regStub(shown)) });
  const ok = await SE.notify.notifyExportResult({ ok: false, error: '엔진 연결 끊김' });
  assert.equal(ok, true);
  assert.equal(shown[0].title, '내보내기 실패');
  assert.match(shown[0].options.body, /엔진 연결 끊김/);
});

test('권한 거부(denied) → 알림을 보내지 않고 조용히 false (예외 없음)', async () => {
  const shown = [];
  const { SE } = loadNotify({ permission: 'denied', serviceWorker: fakeSW(regStub(shown)) });
  const ok = await SE.notify.notifyExportResult({ ok: true, filename: 'a.mp4' });
  assert.equal(ok, false);
  assert.equal(shown.length, 0);
  assert.equal(SE.notify.notifyReady().permission, 'denied');
  assert.match(SE.notify.notifyReady().hint, /차단/);
});

test('사용자가 토글을 끄면 권한이 있어도 알림을 보내지 않는다', async () => {
  const shown = [];
  const { SE } = loadNotify({ permission: 'granted', serviceWorker: fakeSW(regStub(shown)), storage: { xynx_notify_export: '0' } });
  assert.equal(SE.notify.notifyReady().effective, false);
  const ok = await SE.notify.notifyExportResult({ ok: true, filename: 'a.mp4' });
  assert.equal(ok, false);
  assert.equal(shown.length, 0);
});

test('Notification 미지원 환경 → unsupported · 알림 없음 · 예외 없음', async () => {
  const { SE } = loadNotify({ notification: null });
  const st = SE.notify.notifyReady();
  assert.equal(st.supported, false);
  assert.equal(st.permission, 'unsupported');
  assert.equal(st.available, false);
  assert.match(st.hint, /지원하지 않습니다/);
  assert.equal(await SE.notify.notifyExportResult({ ok: true, filename: 'a.mp4' }), false);
  assert.equal(await SE.notify.requestNotifyPermission(), 'unsupported');
});

test('아이폰 일반 탭(홈 화면 아님) → 알림 잠금 · 권한 요청도 하지 않는다', async () => {
  const Notification = makeNotification('default');
  const { SE } = loadNotify({ ios: true, standalone: false, notification: Notification });
  const st = SE.notify.notifyReady();
  assert.equal(st.iosNeedsInstall, true);
  assert.equal(st.available, false);
  assert.equal(st.canAsk, false);
  assert.match(st.hint, /홈 화면에 추가/);
  const perm = await SE.notify.requestNotifyPermission();
  assert.equal(perm, 'unsupported');
  assert.equal(Notification._calls.request, 0, '홈 화면이 아니면 권한 창을 띄우지 않는다');
});

test('아이폰이라도 홈 화면(PWA)이면 알림을 쓸 수 있다', async () => {
  const { SE } = loadNotify({ ios: true, standalone: true, permission: 'granted' });
  const st = SE.notify.notifyReady();
  assert.equal(st.available, true);
  assert.equal(st.effective, true);
});

test('requestNotifyPermission — 허용이면 granted, 거부면 denied (요청 1회)', async () => {
  const allow = loadNotify({ permission: 'default', notificationOpts: { nextPermission: 'granted' } });
  assert.equal(await allow.SE.notify.requestNotifyPermission(), 'granted');
  assert.equal(allow.Notification._calls.request, 1);

  const deny = loadNotify({ permission: 'default', notificationOpts: { nextPermission: 'denied' } });
  assert.equal(await deny.SE.notify.requestNotifyPermission(), 'denied');
  assert.equal(deny.Notification._calls.request, 1);
});

test('구 Safari 콜백형 requestPermission 도 권한 결과를 돌려준다', async () => {
  const Notification = makeNotification('default', { legacy: true, nextPermission: 'granted' });
  const { SE } = loadNotify({ permission: 'default', notification: Notification });
  assert.equal(await SE.notify.requestNotifyPermission(), 'granted');
});

test('서비스 워커가 없으면 페이지 Notification 으로 폴백한다', async () => {
  const shown = [];
  const Notification = makeNotification('granted');
  const origCtor = Notification;
  function Spy(title, options) { shown.push({ title, options }); }
  Spy.permission = origCtor.permission;
  Spy.requestPermission = origCtor.requestPermission;
  const { SE } = loadNotify({ notification: Spy });
  const ok = await SE.notify.notifyExportResult({ ok: true, filename: 'b.mp4' });
  assert.equal(ok, true);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].title, '내보내기 완료');
});

test('SW ready 가 실패해도 페이지 Notification 폴백으로 살아난다', async () => {
  const shown = [];
  function Spy(title, options) { shown.push({ title, options }); }
  Spy.permission = 'granted';
  Spy.requestPermission = () => Promise.resolve('granted');
  const { SE } = loadNotify({ notification: Spy, serviceWorker: { ready: Promise.reject(new Error('no reg')) } });
  assert.equal(await SE.notify.notifyExportResult({ ok: true, filename: 'c.mp4' }), true);
  assert.equal(shown.length, 1);
});

test('showNotification 이 던져도 예외가 새지 않고 페이지 Notification 으로 폴백한다', async () => {
  const shown = [];
  function Spy(title, options) { shown.push({ title, options }); }
  Spy.permission = 'granted';
  Spy.requestPermission = () => Promise.resolve('granted');
  const { SE } = loadNotify({ notification: Spy, serviceWorker: fakeSW(regStub([], { throws: true })) });
  assert.equal(await SE.notify.notifyExportResult({ ok: true, filename: 'd.mp4' }), true);
  assert.equal(shown.length, 1);
});

test('SW 도 페이지 Notification 도 실패하면 false — 예외는 밖으로 새지 않는다', async () => {
  function Broken() { throw new Error('알림을 만들 수 없음'); }
  Broken.permission = 'granted';
  Broken.requestPermission = () => Promise.resolve('granted');
  const { SE } = loadNotify({ notification: Broken, serviceWorker: fakeSW(regStub([], { throws: true })) });
  assert.equal(await SE.notify.notifyExportResult({ ok: true, filename: 'e.mp4' }), false);
  assert.equal(await SE.notify.show('x', { body: 'y' }), false);
});

/* ---------------------------------------------------------------- sw.js */
function loadSW() {
  const handlers = {};
  const events = { shown: [], focused: [], opened: [] };
  const self = {
    location: { origin: 'https://example.github.io', href: 'https://example.github.io/XynxWebEditor/web/sw.js' },
    addEventListener: (type, fn) => { (handlers[type] = handlers[type] || []).push(fn); },
    skipWaiting: () => Promise.resolve(),
    registration: {
      showNotification: (title, options) => { events.shown.push({ title, options }); return Promise.resolve(); },
      navigationPreload: null,
    },
    clients: {
      claim: () => Promise.resolve(),
      matchAll: () => Promise.resolve(events.matchAllResult || []),
      openWindow: (url) => { events.opened.push(url); return Promise.resolve(); },
    },
  };
  const sandbox = {
    self, console, setTimeout, clearTimeout, Promise, Date, Math, JSON, String, Number, Object, Array, Error, RegExp, URL,
    caches: { keys: () => Promise.resolve([]), open: () => Promise.resolve({ put: () => Promise.resolve(), match: () => Promise.resolve(undefined), keys: () => Promise.resolve([]) }), delete: () => Promise.resolve(true) },
    fetch: () => Promise.resolve({ ok: true, clone: () => ({}) }),
    Request: function Request() {},
    Response: function Response() {},
  };
  vm.runInContext(fs.readFileSync(SW, 'utf8'), vm.createContext(sandbox), { filename: 'sw.js' });
  return { handlers, events, self };
}

function fire(handler, event) {
  let waited;
  const e = Object.assign({ waitUntil: (p) => { waited = p; } }, event);
  handler(e);
  return waited;
}

test('sw.js — push · notificationclick 핸들러가 등록되어 있다', () => {
  const { handlers } = loadSW();
  assert.equal(typeof handlers.push, 'object');
  assert.equal(handlers.push.length, 1);
  assert.equal(handlers.notificationclick.length, 1);
});

test('sw.js push — 본문 JSON 을 그대로 알림으로 (기본 아이콘 icons/icon-192.png?v=17)', async () => {
  const { handlers, events } = loadSW();
  await fire(handlers.push[0], { data: { json: () => ({ title: '렌더 완료', body: 'xynx.mp4 준비됨' }) } });
  assert.equal(events.shown.length, 1);
  assert.equal(events.shown[0].title, '렌더 완료');
  assert.equal(events.shown[0].options.body, 'xynx.mp4 준비됨');
  assert.equal(events.shown[0].options.icon, 'icons/icon-192.png?v=17');
  assert.equal(events.shown[0].options.badge, 'icons/favicon-32.png?v=17');
});

test('sw.js push — 본문이 없거나 JSON 이 아니어도 기본 제목으로 뜬다', async () => {
  const { handlers, events } = loadSW();
  await fire(handlers.push[0], { data: null });
  assert.equal(events.shown[0].title, 'XynxWebEditor');

  await fire(handlers.push[0], { data: { json: () => { throw new Error('not json'); }, text: () => '평문 본문' } });
  assert.equal(events.shown[1].options.body, '평문 본문');
});

test('sw.js notificationclick — 열린 편집기 창이 있으면 그 창에 포커스', async () => {
  const { handlers, events } = loadSW();
  const focused = [];
  events.matchAllResult = [
    { url: 'https://other.example/x', focus: () => { throw new Error('다른 오리진'); } },
    { url: 'https://example.github.io/XynxWebEditor/web/', focus: () => { focused.push('editor'); return Promise.resolve(); } },
  ];
  let closed = 0;
  await fire(handlers.notificationclick[0], {
    notification: { data: { url: './?export=1' }, close: () => { closed += 1; } },
  });
  assert.equal(closed, 1, '누른 알림은 닫는다');
  assert.deepEqual(focused, ['editor']);
  assert.equal(events.opened.length, 0);
});

test('sw.js notificationclick — 열린 창이 없으면 새 창을 연다', async () => {
  const { handlers, events } = loadSW();
  events.matchAllResult = [];
  await fire(handlers.notificationclick[0], { notification: { data: null, close: () => {} } });
  assert.deepEqual(events.opened, ['./']);
});
