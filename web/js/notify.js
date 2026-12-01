/* ============================================================
   notify.js — PWA 알림 (내보내기 완료/실패)
   · 의존성 없음. Notification + Service Worker 만 쓴다.
   · iOS Safari 는 16.4+ 에서, 그것도 '홈 화면에 추가'한 PWA 에서만 알림을 허용한다
     → 일반 탭에서는 토글을 잠그고 안내 문구를 보여준다(notifyReady().iosNeedsInstall).
   · 권한이 없거나 미지원 환경에서는 조용히 false 를 돌려준다 — 호출부의 토스트만 남는다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  const KEY = 'xynx_notify_export';        /* '0' 이면 사용자가 끈 것 */
  const ICON = 'icons/icon-192.png?v=17';
  const BADGE = 'icons/favicon-32.png?v=17';
  const TAG = 'xynx-export';

  function nav() { return global.navigator || {}; }

  function isIOS() {
    const n = nav();
    const ua = String(n.userAgent || '');
    if (/iPad|iPhone|iPod/.test(ua)) return true;
    /* iPadOS 13+ 는 데스크톱 UA 로 온다 */
    return n.platform === 'MacIntel' && (n.maxTouchPoints || 0) > 1;
  }

  function isStandalone() {
    try {
      if (nav().standalone === true) return true;                       /* iOS 홈 화면 */
      const mm = global.matchMedia;
      return !!(mm && mm('(display-mode: standalone)').matches);        /* 설치된 PWA */
    } catch (e) { return false; }
  }

  function supported() {
    return typeof global.Notification !== 'undefined' && !!global.Notification;
  }

  function permission() {
    if (!supported()) return 'unsupported';
    return global.Notification.permission || 'default';
  }

  function enabled() {
    try {
      const v = global.localStorage && global.localStorage.getItem(KEY);
      return v !== '0';
    } catch (e) { return true; }                                        /* 사생활 모드 */
  }

  function setEnabled(on) {
    try { global.localStorage.setItem(KEY, on ? '1' : '0'); } catch (e) { /* ignore */ }
    return enabled();
  }

  function swContainer() {
    const sw = nav().serviceWorker;
    return sw || null;
  }

  /* UI 토글·힌트가 이 상태만 보고 그린다 */
  function notifyReady() {
    const perm = permission();
    const on = enabled();
    const ios = isIOS();
    const standalone = isStandalone();
    /* iOS Safari 일반 탭: 알림 API 자체가 없다(또는 있어도 권한을 못 받는다) */
    const iosNeedsInstall = ios && !standalone;
    const avail = supported() && !iosNeedsInstall;
    const canAsk = avail && perm === 'default';

    let hint;
    if (iosNeedsInstall) {
      hint = '아이폰은 홈 화면에 추가한 앱에서만 알림을 받을 수 있습니다. 공유 → 홈 화면에 추가 후 다시 열어 주세요.';
    } else if (!supported()) {
      hint = '이 브라우저는 알림을 지원하지 않습니다 — 완료되면 화면 안내로 알려 드립니다.';
    } else if (perm === 'denied') {
      hint = '알림이 차단되어 있습니다 — 브라우저 설정에서 이 사이트의 알림을 허용해 주세요.';
    } else if (perm === 'default') {
      hint = '켜면 알림 권한을 묻습니다. 내보내기가 끝나면(화면을 내려도) 알려 드립니다.';
    } else if (on) {
      hint = '내보내기 완료·실패를 알림으로 알려 드립니다. 앱을 내려도 알림이 뜹니다.';
    } else {
      hint = '알림이 꺼져 있습니다 — 완료되면 화면 안내로만 알려 드립니다.';
    }

    return {
      supported: supported(),
      permission: perm,
      enabled: on,
      available: avail,
      canAsk,
      ios,
      standalone,
      iosNeedsInstall,
      effective: avail && on && perm === 'granted',
      hint,
    };
  }

  /* 사용자 클릭에서만 부른다 (브라우저가 제스처 없는 요청을 막는다) */
  async function requestNotifyPermission() {
    const st = notifyReady();
    if (!st.available) return 'unsupported';   /* 미지원·아이폰 일반 탭: 권한 창 자체를 띄우지 않는다 */
    if (st.permission === 'granted' || st.permission === 'denied') return st.permission;
    try {
      let settled = false;
      return await new Promise((resolve) => {
        const finish = (r) => { if (!settled) { settled = true; resolve(r || permission()); } };
        const out = global.Notification.requestPermission(finish);   /* 콜백형(구 Safari)도 같은 호출로 받는다 */
        if (out && typeof out.then === 'function') out.then(finish, () => finish(permission()));
        else setTimeout(() => finish(permission()), 0);               /* 콜백이 안 오면 현재 권한으로 */
      });
    } catch (e) {
      return permission();
    }
  }

  /* navigator.serviceWorker.ready 는 등록이 없으면 영원히 안 끝난다 → 시간 제한 */
  function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      let done = false;
      const t = setTimeout(() => { if (!done) { done = true; reject(new Error('timeout')); } }, ms);
      Promise.resolve(promise).then(
        (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } },
        (e) => { if (!done) { done = true; clearTimeout(t); reject(e); } },
      );
    });
  }

  /* 알림 한 건 — SW 알림(백그라운드·화면 꺼짐에서도 뜬다) → 페이지 Notification 순 */
  async function show(title, opts) {
    const options = Object.assign(
      { body: '', icon: ICON, badge: BADGE, tag: TAG, renotify: true },
      opts || {},
    );
    const sw = swContainer();
    if (sw && sw.ready) {
      try {
        const reg = await withTimeout(sw.ready, 1500);
        if (reg && typeof reg.showNotification === 'function') {
          await reg.showNotification(title, options);
          return true;
        }
      } catch (e) { /* 등록 없음/권한 없음 → 아래 폴백 */ }
    }
    try {
      if (supported() && permission() === 'granted') {
        new global.Notification(title, options);   /* eslint-disable-line no-new */
        return true;
      }
    } catch (e) { /* 미지원 */ }
    return false;
  }

  /* 내보내기 종료 훅 — 권한·설정이 없으면 조용히 false */
  async function notifyExportResult(result) {
    const r = result || {};
    const st = notifyReady();
    if (!st.enabled || st.permission !== 'granted') return false;
    const ok = r.ok !== false;
    const name = r.filename ? String(r.filename) : '';
    const title = r.title || (ok ? '내보내기 완료' : '내보내기 실패');
    let body = r.body;
    if (!body) {
      body = ok
        ? (name ? `${name} 내보내기를 마쳤습니다.` : '영상 내보내기를 마쳤습니다.')
        : `오류: ${r.error || '알 수 없는 오류'}`;
    }
    try {
      return await show(title, {
        body,
        icon: r.icon || ICON,
        badge: BADGE,
        tag: TAG,
        renotify: true,
        data: { url: './?export=1' },
      });
    } catch (e) {
      return false;
    }
  }

  SE.notify = {
    KEY, ICON, BADGE, TAG,
    notifyReady,
    ready: notifyReady,
    permission,
    enabled,
    setEnabled,
    requestNotifyPermission,
    notifyExportResult,
    show,
  };
})(typeof window !== 'undefined' ? window : globalThis);
