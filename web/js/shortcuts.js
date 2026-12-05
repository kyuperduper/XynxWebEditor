/* ============================================================
   shortcuts.js — 프리미어 프로 스타일 키보드 단축키 매핑 · 순수 로직
   · 물리 키(e.code) 기준 매칭 → 한글 입력(IME) 상태에서도 C/V/J/K/L/Q/W/S 정상 동작
   · 입력창(input/textarea/select/contentEditable) 포커스 시 Esc 외 단축키 차단
     (Ctrl/Cmd+S 저장만 예외 — 브라우저의 '페이지 저장' 창을 어디서든 막는다)
   · 브라우저/Node 양쪽에서 실행 가능 (node --test 단위 테스트 지원)
   ============================================================ */
(function (root) {
  'use strict';

  const FRAME_SECONDS = 1 / 30;
  const SHUTTLE_STEPS = [1, 2, 4];

  const SHORTCUT_GROUPS = [
    {
      title: '재생 · 셔틀 · 이동',
      items: [
        { keys: ['Space'], label: '재생 / 일시정지' },
        { keys: ['J', 'K', 'L'], label: '역방향 셔틀(-1×/-2×/-4×) · 정지 · 정방향 셔틀' },
        { keys: ['←', '→'], label: '1프레임 뒤로 / 앞으로' },
        { keys: ['Shift', '←/→'], label: '5프레임 뒤로 / 앞으로' },
        { keys: ['↑', '↓'], label: '이전 / 다음 편집점(클립 경계)으로 이동' },
        { keys: ['Home', 'End'], label: '타임라인 처음 / 끝으로 이동' },
      ],
    },
    {
      title: '타임라인 보기 · 줌',
      items: [
        { keys: ['='], label: '타임라인 확대 (플레이헤드 기준)' },
        { keys: ['-'], label: '타임라인 축소 (플레이헤드 기준)' },
        { keys: ['/', '\\'], label: '전체 타임라인 한눈에 맞추기 (Shift+Z)' },
        { keys: ['S'], label: '자석 스냅 켜기 / 끄기' },
        { keys: ['`'], label: '프리뷰 전체화면 토글' },
      ],
    },
    {
      title: '도구 · 컷 · 리플 편집',
      items: [
        { keys: ['V'], label: '선택 도구 (Selection)' },
        { keys: ['C'], label: '자르기 도구 (Razor — 클립 클릭으로 분할)' },
        { keys: ['Ctrl', 'K'], label: '플레이헤드 위치 즉시 분할 (Add Edit)' },
        { keys: ['Q'], label: '앞부분 리플 트림 (클립 시작 → 플레이헤드)' },
        { keys: ['W'], label: '뒷부분 리플 트림 (플레이헤드 → 클립 끝)' },
        { keys: ['Del'], label: '선택 항목 삭제 (Backspace)' },
        { keys: ['Alt', '←/→'], label: '선택 클립 순서 앞 / 뒤로 이동' },
      ],
    },
    {
      title: '클립 · 자막 · 프로젝트',
      items: [
        { keys: ['D'], label: '플레이헤드 위치 클립 선택' },
        { keys: ['T'], label: '플레이헤드 위치에 자막 추가 (N)' },
        { keys: ['R'], label: '클립 속도 / 배속 설정 열기' },
        { keys: ['F'], label: '프리즈 프레임 삽입' },
        { keys: ['M'], label: '선택 클립 (또는 전체) 음소거 토글' },
        { keys: ['Ctrl', 'D'], label: '기본 전환(디졸브) 적용 / 해제' },
        { keys: ['Ctrl', 'C/V'], label: '선택 클립·자막 복사 / 붙여넣기' },
        { keys: ['Ctrl', 'Shift', 'D'], label: '선택 클립 복제' },
        { keys: ['Ctrl', 'Z/Y'], label: '실행취소 / 다시실행 (Ctrl+Shift+Z)' },
        { keys: ['Ctrl', 'I'], label: '미디어 파일 가져오기' },
        { keys: ['Ctrl', 'S'], label: '지금 저장 (브라우저 페이지 저장 대신)' },
        { keys: ['Ctrl', 'M'], label: '내보내기 열기' },
        { keys: ['?'], label: '단축키 안내 열기 / 닫기 (Esc 닫기)' },
      ],
    },
  ];

  /* 실제로 글자를 치는 입력칸인가 — 단축키를 막아야 하는 대상만 true.
     <input> 이라고 다 막으면 안 된다: 안전영역 체크박스·타임라인 줌 슬라이더처럼
     한 번 클릭해 포커스가 남은 컨트롤이 스페이스·S·V 같은 단축키를 통째로 먹고,
     preventDefault 도 걸리지 않아 스페이스가 그 토글을 켜고 끄던 원인(v59). */
  const TEXT_INPUT_TYPES = [
    'text', 'search', 'url', 'tel', 'email', 'password', 'number',
    'date', 'datetime-local', 'month', 'time', 'week', '',
  ];

  function isTypingTarget(target) {
    if (!target) return false;
    const tag = String(target.tagName || '').toLowerCase();
    if (tag === 'textarea' || tag === 'select') return true;
    if (tag === 'input') {
      /* type 이 없으면 브라우저는 text 로 본다. checkbox/radio/range/button/file/color 등은
         글자 입력이 아니므로 단축키를 막지 않는다 */
      const type = String(target.type || 'text').toLowerCase();
      return TEXT_INPUT_TYPES.indexOf(type) >= 0;
    }
    if (target.isContentEditable) return true;
    return false;
  }

  /**
   * 키보드 이벤트를 에디터 액션 이름으로 변환한다.
   * @param {object} evt - { code, key, ctrlKey, metaKey, shiftKey, altKey }
   * @param {object} [ctx] - { typing, hasTextSelection }
   * @returns {string|null}
   */
  function resolveAction(evt, ctx) {
    if (!evt) return null;
    const code = String(evt.code || '');
    const key = String(evt.key || '');
    const mod = !!(evt.ctrlKey || evt.metaKey);
    const shift = !!evt.shiftKey;
    const alt = !!evt.altKey;
    const typing = !!(ctx && ctx.typing);
    const hasTextSelection = !!(ctx && ctx.hasTextSelection);

    if (code === 'Escape' || key === 'Escape') return 'escape';

    /* Ctrl / Cmd + S — 브라우저의 '웹페이지 저장(HTML)' 창을 띄우지 않고 프로젝트를 저장한다.
       입력칸에 포커스가 있어도 액션을 돌려야 preventDefault 가 걸려 브라우저 창이 뜨지 않는다 —
       그래서 타이핑 차단(아래 typing)보다 먼저 처리한다. */
    if (mod && !alt && (code === 'KeyS' || key.toLowerCase() === 's')) return 'saveProject';

    if (typing) return null;

    /* Ctrl / Cmd 조합 단축키 */
    if (mod && !alt) {
      if (code === 'KeyZ' || key.toLowerCase() === 'z') return shift ? 'redo' : 'undo';
      if (code === 'KeyY' || key.toLowerCase() === 'y') return 'redo';
      if (code === 'KeyK' || key.toLowerCase() === 'k') return 'splitAtPlayhead';
      if (code === 'KeyD' || key.toLowerCase() === 'd') return shift ? 'duplicateClip' : 'applyDefaultTransition';
      if (code === 'KeyM' || key.toLowerCase() === 'm') return 'openExport';
      if (code === 'KeyI' || key.toLowerCase() === 'i') return 'importMedia';
      if ((code === 'KeyC' || key.toLowerCase() === 'c') && !shift) {
        return hasTextSelection ? null : 'copySelection';
      }
      if ((code === 'KeyV' || key.toLowerCase() === 'v') && !shift) {
        return hasTextSelection ? null : 'pasteClipboard';
      }
      if (code === 'Equal' || code === 'NumpadAdd' || key === '=' || key === '+') return 'zoomIn';
      if (code === 'Minus' || code === 'NumpadSubtract' || key === '-') return 'zoomOut';
      if (code === 'Backslash' || code === 'Slash') return 'zoomFit';
      return null;
    }

    /* Alt 조합 단축키 */
    if (alt && !mod) {
      if (code === 'ArrowLeft' || key === 'ArrowLeft') return 'moveClipLeft';
      if (code === 'ArrowRight' || key === 'ArrowRight') return 'moveClipRight';
      return null;
    }

    if (mod || alt) return null;

    /* 도움말: ? (Shift + /) */
    if ((code === 'Slash' && shift) || key === '?') return 'toggleHelp';

    /* 줌: = / + / - / / / \ / Shift+Z */
    if (code === 'Equal' || code === 'NumpadAdd' || key === '=' || key === '+') return 'zoomIn';
    if (code === 'Minus' || code === 'NumpadSubtract' || key === '-') return 'zoomOut';
    if (code === 'Slash' || code === 'Backslash' || key === '/' || key === '\\') return 'zoomFit';
    if (shift && (code === 'KeyZ' || key.toLowerCase() === 'z')) return 'zoomFit';

    /* 재생 · 탐색 */
    if (code === 'Space' || key === ' ') return 'togglePlay';
    if (code === 'ArrowLeft' || key === 'ArrowLeft') return shift ? 'stepPrev5Frames' : 'stepPrevFrame';
    if (code === 'ArrowRight' || key === 'ArrowRight') return shift ? 'stepNext5Frames' : 'stepNextFrame';
    if (code === 'ArrowUp' || key === 'ArrowUp') return 'prevEditPoint';
    if (code === 'ArrowDown' || key === 'ArrowDown') return 'nextEditPoint';
    if (code === 'Home' || key === 'Home') return 'seekStart';
    if (code === 'End' || key === 'End') return 'seekEnd';
    if (code === 'Delete' || code === 'Backspace' || key === 'Delete' || key === 'Backspace') return 'deleteSelection';
    if (code === 'Backquote' || key === '`' || key === '~') return 'toggleFullscreen';

    /* 단일 문자 단축키 (물리 키 code 기준 → 한글 IME 상태에서도 동작) */
    if (shift) {
      if (code === 'KeyC') return 'splitAtPlayhead';
      return null;
    }

    switch (code) {
      case 'KeyJ': return 'shuttleReverse';
      case 'KeyK': return 'shuttleStop';
      case 'KeyL': return 'shuttleForward';
      case 'KeyV': return 'toolSelect';
      case 'KeyC': return 'toolRazor';
      case 'KeyS': return 'toggleSnap';
      case 'KeyQ': return 'rippleTrimStart';
      case 'KeyW': return 'rippleTrimEnd';
      case 'KeyD': return 'selectAtPlayhead';
      case 'KeyT':
      case 'KeyN': return 'addSubtitle';
      case 'KeyR': return 'openSpeed';
      case 'KeyF': return 'freezeFrame';
      case 'KeyM': return 'toggleMute';
      default: break;
    }

    /* code 가 없는 가상 키보드 폴백 */
    const low = key.toLowerCase();
    if (low === 'j') return 'shuttleReverse';
    if (low === 'k') return 'shuttleStop';
    if (low === 'l') return 'shuttleForward';
    if (low === 'v') return 'toolSelect';
    if (low === 'c') return 'toolRazor';
    if (low === 's') return 'toggleSnap';
    if (low === 'q') return 'rippleTrimStart';
    if (low === 'w') return 'rippleTrimEnd';
    if (low === 'd') return 'selectAtPlayhead';
    if (low === 't' || low === 'n') return 'addSubtitle';
    if (low === 'r') return 'openSpeed';
    if (low === 'f') return 'freezeFrame';
    if (low === 'm') return 'toggleMute';

    return null;
  }

  /**
   * 프리미어 J / K / L 셔틀 배속 상태 계산
   * @param {number} currentRate - 현재 배속 (음수=역방향, 양수=정방향)
   * @param {boolean} playing - 현재 재생 중인지 여부
   * @param {-1|0|1} direction - -1(J), 0(K), +1(L)
   * @returns {{ playing: boolean, rate: number }}
   */
  function nextShuttleRate(currentRate, playing, direction) {
    if (direction === 0) return { playing: false, rate: 1 };
    const sign = direction < 0 ? -1 : 1;
    if (!playing || Math.sign(currentRate || 0) !== sign) {
      return { playing: true, rate: sign * SHUTTLE_STEPS[0] };
    }
    const mag = Math.abs(currentRate || 1);
    const idx = SHUTTLE_STEPS.findIndex((s) => s > mag + 0.01);
    const nextMag = idx >= 0 ? SHUTTLE_STEPS[idx] : SHUTTLE_STEPS[SHUTTLE_STEPS.length - 1];
    return { playing: true, rate: sign * nextMag };
  }

  /**
   * 타임라인 아이템 목록에서 정렬된 고유 편집점(초) 목록을 만든다.
   * @param {Array<{outStart:number, outEnd:number}>} items
   * @param {number} totalDuration
   * @returns {number[]}
   */
  function editPointsFromItems(items, totalDuration) {
    const raw = [0];
    for (const it of items || []) {
      if (Number.isFinite(it.outStart)) raw.push(Math.max(0, it.outStart));
      if (Number.isFinite(it.outEnd)) raw.push(Math.max(0, it.outEnd));
    }
    if (Number.isFinite(totalDuration) && totalDuration > 0) raw.push(totalDuration);
    raw.sort((a, b) => a - b);
    const uniq = [];
    for (const t of raw) {
      if (!uniq.length || Math.abs(t - uniq[uniq.length - 1]) > 0.004) uniq.push(t);
    }
    return uniq;
  }

  function prevEditPoint(points, currentTime) {
    if (!points || !points.length) return 0;
    const t = Number(currentTime) || 0;
    for (let i = points.length - 1; i >= 0; i--) {
      if (points[i] < t - 0.01) return points[i];
    }
    return points[0];
  }

  function nextEditPoint(points, currentTime) {
    if (!points || !points.length) return Number(currentTime) || 0;
    const t = Number(currentTime) || 0;
    for (let i = 0; i < points.length; i++) {
      if (points[i] > t + 0.01) return points[i];
    }
    return points[points.length - 1];
  }

  /**
   * 전체 타임라인이 스크롤 뷰포트에 딱 맞도록 줌 배율을 계산한다.
   */
  function computeFitZoom(totalDuration, viewportWidth, basePps, minZoom, maxZoom) {
    const dur = Math.max(0.4, Number(totalDuration) || 0.4);
    const vw = Math.max(120, (Number(viewportWidth) || 640) - 36);
    const pps = Number(basePps) || 60;
    const lo = Number(minZoom) || 0.08;
    const hi = Number(maxZoom) || 8;
    const ideal = vw / (dur * pps);
    return Math.min(hi, Math.max(lo, Math.round(ideal * 1000) / 1000));
  }

  const api = {
    FRAME_SECONDS,
    SHUTTLE_STEPS,
    SHORTCUT_GROUPS,
    isTypingTarget,
    resolveAction,
    nextShuttleRate,
    editPointsFromItems,
    prevEditPoint,
    nextEditPoint,
    computeFitZoom,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    const SE = (root.SE = root.SE || {});
    SE.shortcuts = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
