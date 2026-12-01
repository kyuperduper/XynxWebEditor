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

  /* ── 앱 셸 높이 동기화 ────────────────────────────────────────
     iOS 홈 화면(PWA)·사파리에서 100dvh 가 실제 화면보다 짧게 잡혀
     하단 툴바 아래가 비어 보이는 문제를 막는다.
     · window.innerHeight = 지금 보이는 높이 (키보드·주소창 변화에 맞춰 갱신)
     · 홈 화면 PWA 로 실행 중이면 화면 전체 높이(screen.height)도 후보로 본다
     · 값이 크게 변할 때만 갱신해 스크롤 중 덜컥거림을 막는다 */
  const root = document.documentElement;
  let lastH = 0;

  function applyHeight() {
    const inner = global.innerHeight || 0;
    const dvh = root.clientHeight || 0;
    const standalone = (global.matchMedia && global.matchMedia('(display-mode: standalone)').matches)
      || global.navigator.standalone === true;
    let h = Math.max(inner, dvh);
    if (standalone) {
      const screenH = (global.screen && global.screen.height) || 0;
      if (screenH && screenH - h > 0 && screenH - h < 160) h = screenH;
    }
    if (!h || Math.abs(h - lastH) < 1) return;
    lastH = h;
    root.style.setProperty('--app-h', h + 'px');
  }

  SE.pwa.syncViewportHeight = applyHeight;
  applyHeight();
  global.addEventListener('resize', applyHeight);
  global.addEventListener('orientationchange', () => setTimeout(applyHeight, 120));
  if (global.visualViewport) global.visualViewport.addEventListener('resize', applyHeight);
  if (document.readyState !== 'complete') global.addEventListener('load', applyHeight);

  if (document.readyState === 'complete') register();
  else global.addEventListener('load', register);
})(window);
