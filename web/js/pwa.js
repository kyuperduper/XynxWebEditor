/* ============================================================
   pwa.js — 서비스 워커 등록 (오프라인 셸 캐시)
   · http/https 에서만 등록한다 (file:// 에서는 조용히 건너뛴다)
   · 등록 실패는 편집 기능에 영향이 없으므로 콘솔 경고만 남긴다
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  function register() {
    const nav = global.navigator;
    if (!nav || !('serviceWorker' in nav)) return;
    const proto = global.location && global.location.protocol;
    if (proto !== 'http:' && proto !== 'https:') return;

    nav.serviceWorker.register('sw.js', { scope: './' }).then((reg) => {
      SE.pwa = Object.assign(SE.pwa || {}, { registration: reg });
      /* 새 배포를 기다리지 않고 바로 활성화 */
      if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' });
      reg.addEventListener('updatefound', () => {
        const sw = reg.installing;
        if (!sw) return;
        sw.addEventListener('statechange', () => {
          if (sw.state === 'installed' && reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' });
        });
      });
      return nav.serviceWorker.ready;
    }).then(() => {
      SE.pwa = Object.assign(SE.pwa || {}, { active: true });
    }).catch((err) => {
      SE.pwa = Object.assign(SE.pwa || {}, { error: String(err && err.message || err) });
      if (global.console) console.warn('[pwa] 서비스 워커 등록 실패:', err && err.message);
    });
  }

  SE.pwa = SE.pwa || {};
  SE.pwa.register = register;

  if (document.readyState === 'complete') register();
  else global.addEventListener('load', register);
})(window);
