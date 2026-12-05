const test = require('node:test');
const assert = require('node:assert/strict');
const shortcuts = require('./web/js/shortcuts.js');

test('resolveAction maps Premiere zoom and fit shortcuts (=, -, /, \\, Shift+Z)', () => {
  assert.equal(shortcuts.resolveAction({ code: 'Equal', key: '=' }), 'zoomIn');
  assert.equal(shortcuts.resolveAction({ code: 'NumpadAdd', key: '+' }), 'zoomIn');
  assert.equal(shortcuts.resolveAction({ code: 'Minus', key: '-' }), 'zoomOut');
  assert.equal(shortcuts.resolveAction({ code: 'NumpadSubtract', key: '-' }), 'zoomOut');
  assert.equal(shortcuts.resolveAction({ code: 'Slash', key: '/' }), 'zoomFit');
  assert.equal(shortcuts.resolveAction({ code: 'Backslash', key: '\\' }), 'zoomFit');
  assert.equal(shortcuts.resolveAction({ code: 'KeyZ', key: 'Z', shiftKey: true }), 'zoomFit');
  assert.equal(shortcuts.resolveAction({ code: 'Slash', key: '?', shiftKey: true }), 'toggleHelp');
});

test('resolveAction maps Premiere tools, cut, ripple trim, shuttle, and navigation', () => {
  assert.equal(shortcuts.resolveAction({ code: 'KeyV', key: 'v' }), 'toolSelect');
  assert.equal(shortcuts.resolveAction({ code: 'KeyC', key: 'c' }), 'toolRazor');
  assert.equal(shortcuts.resolveAction({ code: 'KeyK', key: 'k', ctrlKey: true }), 'splitAtPlayhead');
  assert.equal(shortcuts.resolveAction({ code: 'KeyK', key: 'k', metaKey: true }), 'splitAtPlayhead');
  assert.equal(shortcuts.resolveAction({ code: 'KeyC', key: 'C', shiftKey: true }), 'splitAtPlayhead');
  assert.equal(shortcuts.resolveAction({ code: 'KeyQ', key: 'q' }), 'rippleTrimStart');
  assert.equal(shortcuts.resolveAction({ code: 'KeyW', key: 'w' }), 'rippleTrimEnd');
  assert.equal(shortcuts.resolveAction({ code: 'KeyS', key: 's' }), 'toggleSnap');
  assert.equal(shortcuts.resolveAction({ code: 'KeyJ', key: 'j' }), 'shuttleReverse');
  assert.equal(shortcuts.resolveAction({ code: 'KeyK', key: 'k' }), 'shuttleStop');
  assert.equal(shortcuts.resolveAction({ code: 'KeyL', key: 'l' }), 'shuttleForward');
  assert.equal(shortcuts.resolveAction({ code: 'Space', key: ' ' }), 'togglePlay');
  assert.equal(shortcuts.resolveAction({ code: 'ArrowLeft', key: 'ArrowLeft' }), 'stepPrevFrame');
  assert.equal(shortcuts.resolveAction({ code: 'ArrowRight', key: 'ArrowRight' }), 'stepNextFrame');
  assert.equal(shortcuts.resolveAction({ code: 'ArrowLeft', key: 'ArrowLeft', shiftKey: true }), 'stepPrev5Frames');
  assert.equal(shortcuts.resolveAction({ code: 'ArrowRight', key: 'ArrowRight', shiftKey: true }), 'stepNext5Frames');
  assert.equal(shortcuts.resolveAction({ code: 'ArrowUp', key: 'ArrowUp' }), 'prevEditPoint');
  assert.equal(shortcuts.resolveAction({ code: 'ArrowDown', key: 'ArrowDown' }), 'nextEditPoint');
  assert.equal(shortcuts.resolveAction({ code: 'Home', key: 'Home' }), 'seekStart');
  assert.equal(shortcuts.resolveAction({ code: 'End', key: 'End' }), 'seekEnd');
  assert.equal(shortcuts.resolveAction({ code: 'Backquote', key: '`' }), 'toggleFullscreen');
  assert.equal(shortcuts.resolveAction({ code: 'KeyD', key: 'd' }), 'selectAtPlayhead');
  assert.equal(shortcuts.resolveAction({ code: 'KeyD', key: 'd', ctrlKey: true }), 'applyDefaultTransition');
  assert.equal(shortcuts.resolveAction({ code: 'KeyD', key: 'D', ctrlKey: true, shiftKey: true }), 'duplicateClip');
  assert.equal(shortcuts.resolveAction({ code: 'KeyM', key: 'm' }), 'toggleMute');
  assert.equal(shortcuts.resolveAction({ code: 'KeyM', key: 'm', ctrlKey: true }), 'openExport');
  assert.equal(shortcuts.resolveAction({ code: 'KeyI', key: 'i', ctrlKey: true }), 'importMedia');
  assert.equal(shortcuts.resolveAction({ code: 'KeyT', key: 't' }), 'addSubtitle');
  assert.equal(shortcuts.resolveAction({ code: 'KeyR', key: 'r' }), 'openSpeed');
  assert.equal(shortcuts.resolveAction({ code: 'KeyF', key: 'f' }), 'freezeFrame');
  assert.equal(shortcuts.resolveAction({ code: 'ArrowLeft', key: 'ArrowLeft', altKey: true }), 'moveClipLeft');
  assert.equal(shortcuts.resolveAction({ code: 'ArrowRight', key: 'ArrowRight', altKey: true }), 'moveClipRight');
  assert.equal(shortcuts.resolveAction({ code: 'Delete', key: 'Delete' }), 'deleteSelection');
  assert.equal(shortcuts.resolveAction({ code: 'Backspace', key: 'Backspace' }), 'deleteSelection');
});

test('resolveAction works under Korean IME input using physical e.code', () => {
  assert.equal(shortcuts.resolveAction({ code: 'KeyC', key: 'ㅊ' }), 'toolRazor');
  assert.equal(shortcuts.resolveAction({ code: 'KeyV', key: 'ㅍ' }), 'toolSelect');
  assert.equal(shortcuts.resolveAction({ code: 'KeyQ', key: 'ㅂ' }), 'rippleTrimStart');
  assert.equal(shortcuts.resolveAction({ code: 'KeyW', key: 'ㅈ' }), 'rippleTrimEnd');
  assert.equal(shortcuts.resolveAction({ code: 'KeyS', key: 'ㄴ' }), 'toggleSnap');
  assert.equal(shortcuts.resolveAction({ code: 'KeyJ', key: 'ㅓ' }), 'shuttleReverse');
  assert.equal(shortcuts.resolveAction({ code: 'KeyK', key: 'ㅏ' }), 'shuttleStop');
  assert.equal(shortcuts.resolveAction({ code: 'KeyL', key: 'ㅣ' }), 'shuttleForward');
  assert.equal(shortcuts.resolveAction({ code: 'KeyK', key: 'ㅏ', ctrlKey: true }), 'splitAtPlayhead');
});

test('resolveAction suppresses editing keys while typing or copying selected text', () => {
  assert.equal(shortcuts.resolveAction({ code: 'KeyC', key: 'c' }, { typing: true }), null);
  assert.equal(shortcuts.resolveAction({ code: 'Space', key: ' ' }, { typing: true }), null);
  assert.equal(shortcuts.resolveAction({ code: 'Escape', key: 'Escape' }, { typing: true }), 'escape');
  assert.equal(shortcuts.resolveAction({ code: 'KeyC', key: 'c', ctrlKey: true }, { hasTextSelection: true }), null);
  assert.equal(shortcuts.resolveAction({ code: 'KeyC', key: 'c', ctrlKey: true }, { hasTextSelection: false }), 'copySelection');
  assert.equal(shortcuts.resolveAction({ code: 'KeyV', key: 'v', ctrlKey: true }, { hasTextSelection: false }), 'pasteClipboard');
});

test('isTypingTarget — 글자 입력칸만 true, 체크박스·슬라이더·버튼은 false (v59)', () => {
  const el = (tagName, type) => ({ tagName, type, isContentEditable: false });
  /* 실제로 글자를 치는 칸 */
  for (const type of ['text', 'search', 'url', 'tel', 'email', 'password', 'number',
    'date', 'datetime-local', 'month', 'time', 'week']) {
    assert.equal(shortcuts.isTypingTarget(el('INPUT', type)), true, type);
  }
  assert.equal(shortcuts.isTypingTarget(el('INPUT', undefined)), true, 'type 미지정 = text');
  assert.equal(shortcuts.isTypingTarget(el('INPUT', '')), true, '빈 type = text');
  assert.equal(shortcuts.isTypingTarget(el('TEXTAREA')), true);
  assert.equal(shortcuts.isTypingTarget(el('SELECT')), true);
  assert.equal(shortcuts.isTypingTarget({ tagName: 'DIV', isContentEditable: true }), true);
  /* 글자 입력이 아닌 컨트롤 — 여기서 포커스가 남아도 단축키를 막으면 안 된다 */
  for (const type of ['checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'file', 'color']) {
    assert.equal(shortcuts.isTypingTarget(el('INPUT', type)), false, type);
  }
  assert.equal(shortcuts.isTypingTarget(el('BUTTON', 'button')), false);
  assert.equal(shortcuts.isTypingTarget(el('DIV')), false);
  assert.equal(shortcuts.isTypingTarget(null), false);
});

test('체크박스·슬라이더에 포커스가 남아도 Space 재생과 V/C/S 단축키가 동작한다 (v59)', () => {
  for (const type of ['checkbox', 'range']) {
    const typing = shortcuts.isTypingTarget({ tagName: 'INPUT', type, isContentEditable: false });
    assert.equal(shortcuts.resolveAction({ code: 'Space', key: ' ' }, { typing }), 'togglePlay', type);
    assert.equal(shortcuts.resolveAction({ code: 'KeyS', key: 's' }, { typing }), 'toggleSnap', type);
    assert.equal(shortcuts.resolveAction({ code: 'KeyV', key: 'v' }, { typing }), 'toolSelect', type);
    assert.equal(shortcuts.resolveAction({ code: 'KeyC', key: 'c' }, { typing }), 'toolRazor', type);
    assert.equal(shortcuts.resolveAction({ code: 'ArrowLeft', key: 'ArrowLeft' }, { typing }), 'stepPrevFrame', type);
  }
  /* 글자 입력칸에서는 그대로 막힌다 (Esc 만 통과) */
  const inText = shortcuts.isTypingTarget({ tagName: 'INPUT', type: 'text', isContentEditable: false });
  assert.equal(shortcuts.resolveAction({ code: 'Space', key: ' ' }, { typing: inText }), null);
  assert.equal(shortcuts.resolveAction({ code: 'Escape', key: 'Escape' }, { typing: inText }), 'escape');
});

test('resolveAction maps Ctrl/Cmd+S to saveProject instead of the browser page save (v60)', () => {
  /* 브라우저 기본 '웹페이지 저장(HTML)' 창을 막아야 하므로 preventDefault 가 걸리는 액션이어야 한다 */
  assert.equal(shortcuts.resolveAction({ code: 'KeyS', key: 's', ctrlKey: true }), 'saveProject');
  assert.equal(shortcuts.resolveAction({ code: 'KeyS', key: 's', metaKey: true }), 'saveProject');
  /* 한글 IME 상태에서도 물리 키(code)로 같다 */
  assert.equal(shortcuts.resolveAction({ code: 'KeyS', key: 'ㄴ', metaKey: true }), 'saveProject');
  /* 글자 입력칸에 포커스가 있어도(타이핑 중) 브라우저 저장 창은 뜨지 않아야 한다 */
  assert.equal(shortcuts.resolveAction({ code: 'KeyS', key: 's', metaKey: true }, { typing: true }), 'saveProject');
  assert.equal(shortcuts.resolveAction({ code: 'KeyS', key: 's', ctrlKey: true }, { typing: true }), 'saveProject');
  /* 수정키 없는 S 는 종전대로 자석 스냅 */
  assert.equal(shortcuts.resolveAction({ code: 'KeyS', key: 's' }), 'toggleSnap');
  assert.equal(shortcuts.resolveAction({ code: 'KeyS', key: 's' }, { typing: true }), null);
  /* 도움말 목록에도 나온다 */
  const items = shortcuts.SHORTCUT_GROUPS.flatMap(g => g.items);
  assert.ok(items.some(it => it.keys.join('+') === 'Ctrl+S' && /저장/.test(it.label)),
    '단축키 도움말에 Ctrl+S 저장 항목이 없다');
});

test('nextShuttleRate steps J/K/L like Premiere Pro', () => {
  assert.deepEqual(shortcuts.nextShuttleRate(1, false, 1), { playing: true, rate: 1 });
  assert.deepEqual(shortcuts.nextShuttleRate(1, true, 1), { playing: true, rate: 2 });
  assert.deepEqual(shortcuts.nextShuttleRate(2, true, 1), { playing: true, rate: 4 });
  assert.deepEqual(shortcuts.nextShuttleRate(4, true, 1), { playing: true, rate: 4 });
  assert.deepEqual(shortcuts.nextShuttleRate(2, true, -1), { playing: true, rate: -1 });
  assert.deepEqual(shortcuts.nextShuttleRate(-1, true, -1), { playing: true, rate: -2 });
  assert.deepEqual(shortcuts.nextShuttleRate(-2, true, -1), { playing: true, rate: -4 });
  assert.deepEqual(shortcuts.nextShuttleRate(-4, true, 0), { playing: false, rate: 1 });
});

test('editPoints navigation steps cleanly across clip boundaries', () => {
  const pts = shortcuts.editPointsFromItems(
    [
      { outStart: 0, outEnd: 3.5 },
      { outStart: 3.5, outEnd: 8.0 },
      { outStart: 8.0, outEnd: 12.2 },
    ],
    12.2
  );
  assert.deepEqual(pts, [0, 3.5, 8.0, 12.2]);
  assert.equal(shortcuts.nextEditPoint(pts, 0), 3.5);
  assert.equal(shortcuts.nextEditPoint(pts, 3.5), 8.0);
  assert.equal(shortcuts.nextEditPoint(pts, 5.1), 8.0);
  assert.equal(shortcuts.prevEditPoint(pts, 8.0), 3.5);
  assert.equal(shortcuts.prevEditPoint(pts, 5.1), 3.5);
  assert.equal(shortcuts.prevEditPoint(pts, 0), 0);
});

test('computeFitZoom fits short, medium, and long sequences within bounds', () => {
  assert.ok(shortcuts.computeFitZoom(10, 636, 60, 0.08, 8) === 1);
  const longFit = shortcuts.computeFitZoom(120, 636, 60, 0.08, 8);
  assert.ok(longFit >= 0.08 && longFit < 0.1, `expected ~0.083, got ${longFit}`);
  assert.equal(shortcuts.computeFitZoom(0.5, 1200, 60, 0.08, 8), 8);
});
