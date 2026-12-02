/* ============================================================
   ui-captions.js — 한국어 쇼츠용 자막 목록 교정 시트

   · 프로젝트의 모든 자막(S1·S2…)을 한 화면 목록으로 본다
   · 한 줄씩 바로 고친다 (입력하면 타임라인·프리뷰에 즉시 반영)
   · 이전/다음 자막으로 이동하며 그 시각으로 프리뷰를 옮긴다
   · SRT 로 내보낸다
   마크업·동작만 담당하고 자막 모델·SRT 는 captions.js 의 순수 함수를 쓴다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  function create(ctx) {
    const { $, esc, S, app, toast, commit, openSheet } = ctx;
    const state = { index: 0, focused: '' };
    let historyOpen = false;      /* 한 입력창에서 연속 입력을 한 단계 Undo 로 묶는다 */

    function list() { return SE.captions.collect(app.project); }

    function name() {
      const base = ctx.baseName ? ctx.baseName(app.project) : 'shorts';
      return base + '-자막.srt';
    }

    function seekTo(sub) {
      if (!sub) return;
      const at = Math.max(0, Number(sub.start) || 0);
      try { app.player.seek(Math.min(at + 0.01, Math.max(0, S.duration(app.project) - 0.01))); } catch (e) { /* ignore */ }
      ctx.select && ctx.select('sub', sub.id);
      ctx.drawPreview && ctx.drawPreview();
      ctx.updateTransport && ctx.updateTransport();
    }

    function rowHtml(entry, i) {
      const sel = i === state.index ? ' sel' : '';
      return `<div class="cap-row${sel}" data-cap-row="${i}" data-cap-id="${esc(entry.id)}">
        <button class="cap-time" type="button" data-cap-seek="${i}" title="이 자막 시각으로 이동">${esc(SE.captions.fmtClock(entry.start))}</button>
        <div class="cap-body">
          <textarea class="cap-text" rows="${/\n/.test(entry.text) ? 2 : 1}" maxlength="240"
            data-cap-text="${i}" aria-label="자막 ${i + 1} 문구">${esc(entry.text)}</textarea>
          <span class="cap-meta">${esc(entry.trackName)} · ${esc(SE.captions.fmtClock(entry.end))}까지</span>
        </div>
      </div>`;
    }

    function render() {
      const items = list();
      if (state.index >= items.length) state.index = Math.max(0, items.length - 1);
      $('sheetTitle').textContent = '자막 목록 교정';
      if (!items.length) {
        $('sheetBody').innerHTML = `
          <div class="sheet-note">아직 자막이 없습니다. 타임라인의 <b>자막</b> 버튼으로 추가하거나,
          AI 자동 자막(자막 시트 → AI 자동 자막)으로 만든 뒤 여기서 한 줄씩 고치세요.</div>
          <div class="section"><button class="btn primary block" id="capAdd" type="button">현재 위치에 자막 추가</button></div>`;
        const add = $('capAdd');
        if (add) add.addEventListener('click', () => {
          const sub = ctx.addSubtitleAtPlayhead && ctx.addSubtitleAtPlayhead();
          if (sub) { state.index = Math.max(0, list().length - 1); open(); }
        });
        return;
      }
      const cur = items[state.index] || items[0];
      $('sheetBody').innerHTML = `
        <div class="sheet-note">자막 <b>${items.length}개</b>를 한 화면에서 고칩니다. 글자를 고치면 타임라인·프리뷰에 바로 반영되고,
        <b>실행 취소 한 번</b>으로 한 줄 수정을 되돌립니다.</div>
        <div class="row wrap cap-tools">
          <button class="btn ghost small" id="capPrev" type="button" ${state.index <= 0 ? 'disabled' : ''}>◀ 이전</button>
          <span class="cap-count">${state.index + 1} / ${items.length}</span>
          <button class="btn ghost small" id="capNext" type="button" ${state.index >= items.length - 1 ? 'disabled' : ''}>다음 ▶</button>
          <span class="spacer"></span>
          <button class="btn small" id="capSrt" type="button">SRT 내보내기</button>
        </div>
        <div class="cap-list" role="list">
          ${items.map(rowHtml).join('')}
        </div>
        <p class="hint">이전/다음은 그 자막의 시작 시각으로 재생 바를 옮깁니다. 빈 줄은 저장할 때 목록에서 빠집니다.</p>`;

      $('sheetBody').querySelectorAll('[data-cap-seek]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const i = Number(btn.dataset.capSeek);
          state.index = i;
          const entry = list()[i];
          if (entry) seekTo(entry.sub);
          render();
          focusInput(i);
        });
      });
      $('sheetBody').querySelectorAll('[data-cap-text]').forEach((el) => {
        const i = Number(el.dataset.capText);
        el.addEventListener('focus', () => {
          state.index = i;
          state.focused = el.dataset.capText;
          historyOpen = false;
        });
        el.addEventListener('input', () => {
          const entry = list()[i];
          if (!entry) return;
          if (!historyOpen) {
            historyOpen = true;
            try { SE.history.before('자막 수정'); } catch (e) { /* ignore */ }
          }
          if (SE.captions.setText(entry.sub, el.value)) {
            commit();
            const meta = el.parentElement && el.parentElement.querySelector('.cap-meta');
            if (meta) meta.textContent = entry.trackName + ' · ' + SE.captions.fmtClock(entry.end) + '까지';
          }
        });
        el.addEventListener('blur', () => { historyOpen = false; });
        el.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            move(1);
          } else if (e.key === 'ArrowUp' && !e.shiftKey) {
            e.preventDefault(); move(-1);
          } else if (e.key === 'ArrowDown' && !e.shiftKey) {
            e.preventDefault(); move(1);
          }
        });
      });
      if ($('capPrev')) $('capPrev').addEventListener('click', () => move(-1));
      if ($('capNext')) $('capNext').addEventListener('click', () => move(1));
      if ($('capSrt')) $('capSrt').addEventListener('click', exportSRT);
      /* 시트를 다시 그려도 보던 자막에 그대로 머문다 */
      if (state.focused && document.activeElement && document.activeElement.classList.contains('cap-text')) {
        focusInput(state.index);
      }
    }

    function focusInput(i) {
      const el = document.querySelector(`[data-cap-text="${i}"]`);
      if (!el) return;
      try { el.focus({ preventScroll: false }); } catch (e) { /* ignore */ }
      try { el.setSelectionRange(el.value.length, el.value.length); } catch (e) { /* ignore */ }
      const row = el.closest('.cap-row');
      if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
    }

    function move(dir) {
      const items = list();
      const next = SE.captions.step(items, state.index, dir);
      if (next < 0) {
        toast(dir < 0 ? '첫 자막입니다.' : '마지막 자막입니다.', '', 1600);
        return;
      }
      state.index = next;
      seekTo(items[next].sub);
      render();
      focusInput(next);
    }

    function exportSRT() {
      const items = list();
      const srt = SE.captions.toSRT(items);
      if (!srt) { toast('내보낼 자막이 없습니다.', 'err'); return ''; }
      ctx.downloadBlob(new Blob([srt], { type: 'application/x-subrip;charset=utf-8' }), name());
      toast(`SRT 를 내보냈습니다 · 자막 ${items.length}개`, 'ok', 3000);
      return srt;
    }

    function open(index) {
      if (Number.isFinite(index)) state.index = Math.max(0, Number(index));
      openSheet('captions');
    }

    return { render, list, open, move, exportSRT, seekTo, state: () => ({ index: state.index }), name };
  }

  SE.uiCaptions = { create };
})(window);
