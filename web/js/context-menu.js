/* ============================================================
   context-menu.js — 타임라인 마우스 우클릭 컨텍스트 메뉴 (v64)
   · 다크 테마 팝업, 뷰포트 경계 자동 보정
   · 바깥 클릭 · Esc · 스크롤 · 창 크기 변경으로 닫힘
   · 항목: { label, icon, shortcut, checked, danger, disabled, sep, action }
   · 키보드: ↑/↓ 이동, Enter 실행, Esc 닫기
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  let host = null;        /* 화면에 떠 있는 메뉴 요소 */
  let closer = null;      /* 바깥 클릭·스크롤 감시 해제 */

  function close() {
    if (closer) { closer(); closer = null; }
    if (host && host.parentNode) host.parentNode.removeChild(host);
    host = null;
  }

  function isOpen() { return !!host; }

  function place(menu, x, y) {
    const vw = global.innerWidth || 1024;
    const vh = global.innerHeight || 768;
    const rect = menu.getBoundingClientRect();
    const margin = 6;
    let left = x;
    let top = y;
    if (left + rect.width + margin > vw) left = Math.max(margin, vw - rect.width - margin);
    if (top + rect.height + margin > vh) top = Math.max(margin, vh - rect.height - margin);
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
  }

  function itemsOf(menu) {
    return Array.from(menu.querySelectorAll('.ctx-item:not([disabled])'));
  }

  function focusItem(menu, dir) {
    const list = itemsOf(menu);
    if (!list.length) return;
    const cur = list.indexOf(global.document.activeElement);
    let next = cur + dir;
    if (next < 0) next = list.length - 1;
    if (next >= list.length) next = 0;
    if (cur < 0 && dir < 0) next = list.length - 1;
    if (cur < 0 && dir > 0) next = 0;
    list[next].focus();
  }

  /* opts: { x, y, title, items } */
  function open(opts) {
    close();
    const o = opts || {};
    const items = (o.items || []).filter(Boolean);
    if (!items.length) return null;
    const menu = global.document.createElement('div');
    menu.className = 'ctx-menu';
    menu.setAttribute('role', 'menu');
    if (o.title) {
      const head = global.document.createElement('div');
      head.className = 'ctx-head';
      head.textContent = o.title;
      menu.appendChild(head);
    }
    for (const item of items) {
      if (item.sep) {
        const sep = global.document.createElement('div');
        sep.className = 'ctx-sep';
        sep.setAttribute('role', 'separator');
        menu.appendChild(sep);
        continue;
      }
      const btn = global.document.createElement('button');
      btn.type = 'button';
      btn.className = 'ctx-item' + (item.danger ? ' danger' : '') + (item.checked ? ' checked' : '');
      btn.setAttribute('role', 'menuitem');
      btn.disabled = !!item.disabled;
      const icon = item.icon && SE.icons ? SE.icons.icon(item.icon, '', 13) : '';
      btn.innerHTML = `<span class="ctx-ico">${icon}</span>`
        + `<span class="ctx-label">${String(item.label || '')}</span>`
        + (item.shortcut ? `<span class="ctx-key">${String(item.shortcut)}</span>` : '')
        + (item.checked ? '<span class="ctx-check">✓</span>' : '');
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        close();
        try { item.action && item.action(); } catch (err) { if (SE.ui && SE.ui.toast) SE.ui.toast(String(err && err.message || err), 'err'); }
      });
      menu.appendChild(btn);
    }
    menu.style.visibility = 'hidden';
    global.document.body.appendChild(menu);
    place(menu, o.x || 0, o.y || 0);
    menu.style.visibility = '';
    host = menu;

    const doc = global.document;
    const onDown = (ev) => { if (!menu.contains(ev.target)) close(); };
    const onScroll = () => close();
    const onResize = () => close();
    const onKey = (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); close(); return; }
      if (ev.key === 'ArrowDown') { ev.preventDefault(); focusItem(menu, 1); return; }
      if (ev.key === 'ArrowUp') { ev.preventDefault(); focusItem(menu, -1); return; }
      if (ev.key === 'Tab') { ev.preventDefault(); focusItem(menu, ev.shiftKey ? -1 : 1); }
    };
    doc.addEventListener('pointerdown', onDown, true);
    doc.addEventListener('keydown', onKey, true);
    global.addEventListener('scroll', onScroll, true);
    global.addEventListener('resize', onResize);
    closer = () => {
      doc.removeEventListener('pointerdown', onDown, true);
      doc.removeEventListener('keydown', onKey, true);
      global.removeEventListener('scroll', onScroll, true);
      global.removeEventListener('resize', onResize);
    };
    const first = itemsOf(menu)[0];
    if (first) first.focus({ preventScroll: true });
    return { close, el: menu };
  }

  SE.contextMenu = { open, close, isOpen };
})(typeof window !== 'undefined' ? window : globalThis);
