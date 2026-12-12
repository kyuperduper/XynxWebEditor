/* ============================================================
   icons.js — XynxWebEditor 커스텀 벡터 아이콘 세트
   · 24×24 그리드 · stroke 1.6 · round cap/join · currentColor
   · 이모지 대신 <use href="#i-이름"> 로 어디서나 재사용
   · SE.icons.icon('cut', 'cls', 20) → <svg …> 문자열
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  /* 공통 stroke 아이콘 (fill 없음) */
  const STROKE = {
    /* 실행취소 / 다시실행 */
    undo: '<path d="M9.4 5.4 4.4 10.4l5 5"/><path d="M4.4 10.4h8.9a5.3 5.3 0 0 1 0 10.6h-2.4"/>',
    redo: '<path d="M14.6 5.4l5 5-5 5"/><path d="M19.6 10.4h-8.9a5.3 5.3 0 0 0 0 10.6h2.4"/>',

    /* 설정 */
    settings: '<path d="M3.6 7.4h4.6M17.2 7.4h3.2"/><circle cx="12.7" cy="7.4" r="2.1"/>' +
      '<path d="M3.6 16.6h3.2M14.6 16.6h5.8"/><circle cx="11.3" cy="16.6" r="2.1"/>',

    /* 재생 컨트롤 */
    play: '<path d="M8.6 5.9c0-.9 1-1.4 1.7-.9l8.1 5.2c.6.4.6 1.3 0 1.7l-8.1 5.2c-.7.5-1.7 0-1.7-.9z" fill="currentColor" stroke="none"/>',
    pause: '<rect x="7.5" y="5.5" width="3.4" height="13" rx="1.4" fill="currentColor" stroke="none"/>' +
      '<rect x="13.1" y="5.5" width="3.4" height="13" rx="1.4" fill="currentColor" stroke="none"/>',
    'skip-start': '<path d="M6.4 5.8v12.4"/><path d="M18.6 6.8 10 12l8.6 5.2z"/>',
    expand: '<path d="M9.2 4.2H4.2v5"/><path d="M14.8 4.2h5v5"/><path d="M19.8 14.8v5h-5"/><path d="M4.2 14.8v5h5"/>',
    collapse: '<path d="M4.4 9.2h4.8V4.4"/><path d="M19.6 9.2h-4.8V4.4"/><path d="M19.6 14.8h-4.8v4.8"/><path d="M4.4 14.8h4.8v4.8"/>',
    'zoom-in': '<circle cx="10.8" cy="10.8" r="6.2"/><path d="M10.8 8.2v5.2M8.2 10.8h5.2"/><path d="m15.4 15.4 4.2 4.2"/>',

    /* 타임라인 트랙 헤더 */
    ruler: '<rect x="3.2" y="8.4" width="17.6" height="7.2" rx="1.6"/><path d="M7 8.4v3.1M10.4 8.4v4.6M13.8 8.4v3.1M17.2 8.4v4.6"/>',
    film: '<rect x="3.2" y="4.8" width="17.6" height="14.4" rx="2.6"/><path d="M7.4 4.8v14.4M16.6 4.8v14.4"/>' +
      '<path d="M3.2 9.4h4.2M3.2 14.6h4.2M16.6 9.4h4.2M16.6 14.6h4.2"/>',
    captions: '<rect x="3.2" y="5.2" width="17.6" height="13.6" rx="3"/>' +
      '<path d="M10.4 10.5a2.5 2.5 0 1 0 0 3"/><path d="M16.8 10.5a2.5 2.5 0 1 0 0 3"/>',
    music: '<path d="M9.6 17.2V7.1l7.8-1.7v10"/><circle cx="7.3" cy="17.4" r="2.3"/><circle cx="15.1" cy="15.5" r="2.3"/>',
    /* Suno — 음표 + 반짝임 (AI 작곡) */
    suno: '<path d="M9.8 17.2V7.4l6.9-1.5v8.5"/><circle cx="7.5" cy="17.6" r="2.3"/><circle cx="14.4" cy="16.1" r="2.3"/>' +
      '<path d="M19.2 4.1v2.9M17.75 5.55h2.9"/>',
    image: '<rect x="3.4" y="5" width="17.2" height="14" rx="2.8"/><circle cx="8.6" cy="10.1" r="1.5"/>' +
      '<path d="m4.2 17.6 4.4-4 3 2.7 2.8-2.4 5.4 4.6"/>',

    /* 하단 툴바 */
    plus: '<rect x="3.6" y="3.6" width="16.8" height="16.8" rx="4.2"/><path d="M12 8.2v7.6M8.2 12h7.6"/>',
    cut: '<circle cx="6.6" cy="6.4" r="2.3"/><circle cx="6.6" cy="17.6" r="2.3"/><path d="M8.6 7.9 19.4 18M8.6 16.1 19.4 6"/>',
    speed: '<path d="M4.6 17.6a8.4 8.4 0 1 1 14.8 0"/><path d="M12 13.4 16.2 9.6"/><circle cx="12" cy="13.8" r="1.3" fill="currentColor" stroke="none"/>',
    filter: '<circle cx="12" cy="12" r="8.1"/><path d="M12 3.9a8.1 8.1 0 0 0 0 16.2z" fill="currentColor" stroke="none"/>',
    'chevron-left': '<path d="M14.4 5.8 8.2 12l6.2 6.2"/>',
    'chevron-right': '<path d="M9.6 5.8 15.8 12l-6.2 6.2"/>',
    copy: '<rect x="8.6" y="8.6" width="11.4" height="11.4" rx="2.6"/>' +
      '<path d="M15.4 5.9a2.3 2.3 0 0 0-2.3-2.3H6.2a2.6 2.6 0 0 0-2.6 2.6v6.9a2.3 2.3 0 0 0 2.3 2.3"/>',
    paste: '<path d="M9.4 4.8H7.8a2.2 2.2 0 0 0-2.2 2.2v11a2.2 2.2 0 0 0 2.2 2.2h8.4a2.2 2.2 0 0 0 2.2-2.2v-11a2.2 2.2 0 0 0-2.2-2.2h-1.6"/>' +
      '<rect x="9.4" y="3.2" width="5.2" height="3.4" rx="1.2"/>',
    trash: '<path d="M4.4 7.2h15.2"/><path d="M9.4 7.2V5.6a1.6 1.6 0 0 1 1.6-1.6h2a1.6 1.6 0 0 1 1.6 1.6v1.6"/>' +
      '<path d="m6.3 7.2.9 11.1a1.9 1.9 0 0 0 1.9 1.7h5.8a1.9 1.9 0 0 0 1.9-1.7l.9-11.1"/>' +
      '<path d="M10.4 11v5.2M13.6 11v5.2"/>',
    ratio: '<rect x="3" y="6.4" width="7.8" height="11.2" rx="1.8"/><rect x="13.2" y="9" width="7.8" height="6" rx="1.6"/>',

    /* 타임라인 · 시트 */
    transition: '<path d="M4.6 5.4 13 12l-8.4 6.6z"/><path d="M19.4 5.4 11 12l8.4 6.6z"/>',
    repeat: '<path d="M17.6 7.6A6.8 6.8 0 0 0 5.9 9.9"/><path d="M6.4 16.4A6.8 6.8 0 0 0 18.1 14.1"/>' +
      '<path d="M18.6 3.9v3.7h-3.7"/><path d="M5.4 20.1v-3.7h3.7"/>',
    globe: '<circle cx="12" cy="12" r="8.2"/><path d="M3.8 12h16.4"/>' +
      '<path d="M12 3.8c2.2 2.3 3.4 5.2 3.4 8.2S14.2 18 12 20.2C9.8 18 8.6 15.1 8.6 12S9.8 6.1 12 3.8z"/>',
    bolt: '<path d="M13.6 3.4 6.4 13.6h4.6l-1 7 7.2-10.2h-4.6z"/>',
    close: '<path d="M6.5 6.5 17.5 17.5M17.5 6.5 6.5 17.5"/>',
    /* 진행 상태 — 스피너(회전) · 완료 체크 */
    spinner: '<circle cx="12" cy="12" r="8.2" opacity=".26"/><path d="M12 3.8a8.2 8.2 0 0 1 8.2 8.2"/>',
    check: '<path d="m5.2 12.4 4.4 4.4 9.2-9.4"/>',
    download: '<path d="M12 4.2v10.4"/><path d="m7.8 10.6 4.2 4.2 4.2-4.2"/><path d="M4.6 17.4v1.2a1.8 1.8 0 0 0 1.8 1.8h11.2a1.8 1.8 0 0 0 1.8-1.8v-1.2"/>',
    save: '<path d="M4 4h12l4 4v12H4zM8 4v6h7V4M8 20v-6h8v6"/>',
    folder: '<path d="M3.4 7.8a2.4 2.4 0 0 1 2.4-2.4h3l2 2.4h7.4a2.4 2.4 0 0 1 2.4 2.4v7.4a2.4 2.4 0 0 1-2.4 2.4H5.8a2.4 2.4 0 0 1-2.4-2.4z"/>',
    reset: '<path d="M4.6 12a7.4 7.4 0 1 0 2.4-5.5"/><path d="M4.2 4.6v4.2h4.2"/>',

    /* 1차 확장 — PIP · 효과음 · 자석 · 크로마키 · 이펙트 · 키프레임 */
    pip: '<rect x="3.2" y="4.6" width="17.6" height="14.8" rx="2.8"/><rect x="12" y="10.2" width="6.6" height="6.2" rx="1.4" fill="currentColor" stroke="none"/>',
    sparkle: '<path d="M12 4.2l1.5 4.3 4.3 1.5-4.3 1.5L12 15.8l-1.5-4.3L6.2 10l4.3-1.5z"/>' +
      '<path d="M18.4 15.4l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z"/>',
    magnet: '<path d="M6.4 4.8v6.6a5.6 5.6 0 0 0 11.2 0V4.8"/><path d="M6.4 9.6h3.4M14.2 9.6h3.4"/>' +
      '<path d="M6.4 4.8h3.4M14.2 4.8h3.4"/>',
    /* v64 — 자석 붙이기(자동 붙임): 두 조각이 맞물리는 사슬 고리 */
    join: '<path d="M9.4 8.2H7.8a3.8 3.8 0 0 0 0 7.6h1.6"/><path d="M14.6 8.2h1.6a3.8 3.8 0 0 1 0 7.6h-1.6"/>' +
      '<path d="M8.6 12h6.8"/>',
    /* v64 — 빈 공간(갭) */
    gap: '<path d="M4.4 12h3.2M16.4 12h3.2"/><path d="M9.4 8.4v7.2M14.6 8.4v7.2"/>',
    key: '<circle cx="8.6" cy="8.6" r="3.6"/><path d="M11.2 11.2 19 19"/><path d="M16 16l2-2M18.2 18.2l2-2"/>',
    fx: '<path d="M5.2 18.8V9.4M9.6 18.8V4.6M14 18.8v-6.4M18.4 18.8V7.2"/><path d="M3.2 18.8h17.6"/>',
    keyframe: '<path d="M12 4.6l5.4 7.4-5.4 7.4-5.4-7.4z"/>',
    reverse: '<path d="M19 6.4 11.4 12 19 17.6z"/><path d="M9.4 6.4 4.6 12l4.8 5.6z"/>',
    freeze: '<rect x="3.4" y="5" width="17.2" height="14" rx="2.8"/><path d="M12 8.4v7.2M8.4 12h7.2"/>',
    anim: '<path d="M4.6 16.8c2.8 0 3.4-9.6 6.2-9.6s3.4 9.6 6.2 9.6"/><circle cx="19.4" cy="6.4" r="1.4"/>',
    curve: '<path d="M3.6 18.4c4.4 0 6.4-12.8 10.4-12.8 2.4 0 3.8 3.6 6.4 3.6"/><path d="M3.6 18.4h17"/>',
    cursor: '<path d="M6.2 4.6 17.8 12l-5.2 1.2-2.2 5.2z"/>',
    fit: '<path d="M4.4 7.4v9.2M19.6 7.4v9.2M8.2 12h7.6M10.4 9.6 8 12l2.4 2.4M13.6 9.6 16 12l-2.4 2.4"/>',
    keyboard: '<rect x="3" y="6" width="18" height="12" rx="2.6"/><path d="M6.8 10h.01M10.2 10h.01M13.8 10h.01M17.2 10h.01M7.4 14h9.2"/>',

    /* v3 트랙 헤더 — 음소거 · 솔로 · 눈 · 잠금 */
    mute: '<path d="M4.2 9.4h3.1l4.3-3.4v12l-4.3-3.4H4.2z"/><path d="m15.8 9.4 4 5.2M19.8 9.4l-4 5.2"/>',
    solo: '<circle cx="12" cy="12" r="8.2"/><circle cx="12" cy="12" r="2.4" fill="currentColor" stroke="none"/>' +
      '<path d="M12 3.8v3.2M12 17v3.2M3.8 12h3.2M17 12h3.2"/>',
    eye: '<path d="M2.8 12S6 6.4 12 6.4 21.2 12 21.2 12 18 17.6 12 17.6 2.8 12 2.8 12z"/>' +
      '<circle cx="12" cy="12" r="2.6"/>',
    'eye-off': '<path d="M4.2 4.6 19.8 19.4"/><path d="M9.6 6.9A9.7 9.7 0 0 1 12 6.4c6 0 9.2 5.6 9.2 5.6a17 17 0 0 1-3.7 4.1"/>' +
      '<path d="M6.3 8.3A16.8 16.8 0 0 0 2.8 12S6 17.6 12 17.6a9 9 0 0 0 3.6-.7"/>',
    lock: '<rect x="4.8" y="10.4" width="14.4" height="9.2" rx="2.4"/><path d="M8.2 10.4V8a3.8 3.8 0 0 1 7.6 0v2.4"/>' +
      '<path d="M12 14v2.2"/>',
    unlock: '<rect x="4.8" y="10.4" width="14.4" height="9.2" rx="2.4"/><path d="M8.2 10.4V8a3.8 3.8 0 0 1 7.3-1.6"/>' +
      '<path d="M12 14v2.2"/>',
  };

  /* 브랜드 마크 (24 그리드) */
  const BRAND = {
    logo: '<rect x="3" y="4.4" width="18" height="15.2" rx="4" fill="none"/>' +
      '<path d="M10.2 9.1v5.8l4.9-2.9z" fill="currentColor" stroke="none"/>',
    media: '<rect x="2.8" y="4.8" width="18.4" height="14.4" rx="3.6"/>' +
      '<path d="M10.3 9v6l5.1-3z" fill="currentColor" stroke="none"/>',
  };

  const cache = {};
  /* 트랙 헤더용 보조 이름 */
  STROKE.sound = STROKE.music;
  const names = Object.keys(STROKE).concat(Object.keys(BRAND));

  function symbol(name) {
    if (cache[name]) return cache[name];
    const body = STROKE[name] || BRAND[name] || STROKE.plus;
    const s = '<symbol id="i-' + name + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' + body + '</symbol>';
    cache[name] = s;
    return s;
  }

  function spriteMarkup() {
    return '<svg id="se-icon-sprite" aria-hidden="true" focusable="false" ' +
      'style="position:absolute;width:0;height:0;overflow:hidden" xmlns="http://www.w3.org/2000/svg">' +
      names.map(symbol).join('') + '</svg>';
  }

  function mount() {
    if (!document.body || document.getElementById('se-icon-sprite')) return;
    document.body.insertAdjacentHTML('afterbegin', spriteMarkup());
  }

  /* <svg class="ico …" width=size height=size><use href="#i-name"/></svg> */
  function icon(name, cls, size) {
    const px = size || 20;
    const klass = 'ico' + (cls ? ' ' + cls : '');
    return '<svg class="' + klass + '" width="' + px + '" height="' + px + '" viewBox="0 0 24 24" ' +
      'aria-hidden="true" focusable="false"><use href="#i-' + name + '"/></svg>';
  }

  function has(name) { return !!STROKE[name] || !!BRAND[name]; }

  SE.icons = { icon, mount, has, names, spriteMarkup };

  /* 스프라이트는 가능한 한 빨리 문서에 넣는다(파싱 중이어도 body 가 있으면 즉시) */
  if (document.body) mount();
  document.addEventListener('DOMContentLoaded', mount, { once: true });
  /* 안전망: bfcache 복원 등으로 다시 그려질 때 */
  global.addEventListener('pageshow', mount);
})(window);
