/* ============================================================
   main.js — 부트스트랩
   ============================================================ */
(function () {
  'use strict';
  function boot() {
    try {
      window.SE.ui.init();
    } catch (e) {
      console.error(e);
      const s = document.getElementById('statusText');
      if (s) { s.textContent = '초기화 오류: ' + e.message; s.className = 'status err'; }
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
