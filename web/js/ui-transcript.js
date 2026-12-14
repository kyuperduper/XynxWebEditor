/* ============================================================
   ui-transcript.js — v69 대본 편집 시트
   · S1 자막의 단어를 대본처럼 늘어놓는다 (단어를 누르면 지울 표시, 다시 누르면 취소)
   · 「군말 고르기」는 음·어·um·uh 같은 낱말을 한꺼번에 표시한다
   · 「표시한 단어 잘라내기」는 그 시간만큼 V1 영상을 잘라 내고 뒤를 당긴다 (Undo 한 번에 되돌림)
   모델·계산은 transcript.js 의 순수 함수를 쓴다.
   ============================================================ */
(function (global) {
  'use strict';
  const SE = (global.SE = global.SE || {});

  function create(ctx) {
    const { $, esc, app, toast, commit } = ctx;
    const picked = new Set();

    function fmt(t) {
      const m = Math.floor(t / 60);
      const s = Math.floor(t % 60);
      return `${m}:${String(s).padStart(2, '0')}`;
    }

    function render() {
      const words = SE.transcript.collectWords(app.project);
      const valid = new Set(words.map(w => w.key));
      for (const k of Array.from(picked)) if (!valid.has(k)) picked.delete(k);
      $('sheetTitle').textContent = '대본 편집';
      if (!words.length) {
        $('sheetBody').innerHTML = `<div class="sheet-note">S1 자막이 없습니다. 자막 시트의 <b>AI 자동 자막</b>으로 받아쓰기를 만든 뒤
          여기서 단어를 지우면 그 부분의 영상이 함께 잘립니다.</div>`;
        return;
      }
      const timed = words.filter(w => w.timed).length;
      const fillers = words.filter(w => w.filler).length;
      let lastSub = '';
      const body = words.map(w => {
        const brk = w.subId !== lastSub ? `${lastSub ? '</p>' : ''}<p class="tr-line"><span class="tr-time">${fmt(w.start)}</span>` : '';
        lastSub = w.subId;
        const cls = ['tr-word'];
        if (picked.has(w.key)) cls.push('cut');
        if (w.filler) cls.push('filler');
        return `${brk}<button type="button" class="${cls.join(' ')}" data-trkey="${esc(w.key)}" title="${w.start.toFixed(2)}초">${esc(w.w)}</button>`;
      }).join('') + '</p>';
      const cutSec = SE.transcript.removalSpans(words, Array.from(picked)).reduce((n, s) => n + s.end - s.start, 0);
      $('sheetBody').innerHTML = `
        <div class="row wrap" style="margin-bottom:10px">
          <button class="btn ghost small" id="trFillers" type="button">군말 고르기 (${fillers})</button>
          <button class="btn ghost small" id="trClear" type="button" ${picked.size ? '' : 'disabled'}>표시 지우기</button>
        </div>
        <div class="tr-script" id="trScript">${body}</div>
        <div class="section">
          <button class="btn primary block" id="trApply" type="button" ${picked.size ? '' : 'disabled'}>표시한 단어 ${picked.size}개 잘라내기 (${cutSec.toFixed(1)}초)</button>
          <p class="hint">단어를 누르면 지울 표시가 됩니다. 잘라 내면 V1 영상과 자막·오디오·PIP 가 함께 당겨지고, 실행 취소 한 번으로 되돌릴 수 있습니다.
          ${timed < words.length ? `단어 ${words.length - timed}개는 단어 시간이 없어 글자 수 비율로 짐작한 시간이라 경계가 조금 어긋날 수 있습니다.` : ''}</p>
        </div>`;
      $('trScript').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-trkey]');
        if (!btn) return;
        const k = btn.dataset.trkey;
        if (picked.has(k)) picked.delete(k); else picked.add(k);
        render();
      });
      $('trFillers').addEventListener('click', () => {
        for (const k of SE.transcript.findFillers(words)) picked.add(k);
        render();
        if (!fillers) toast('찾은 군말이 없습니다', '', 1500);
      });
      $('trClear').addEventListener('click', () => { picked.clear(); render(); });
      $('trApply').addEventListener('click', () => {
        SE.history.before('대본 편집 자르기');
        const res = SE.transcript.applyCuts(app.project, Array.from(picked));
        picked.clear();
        commit();
        render();
        if (res.ok) {
          const skip = res.skipped.length ? ` · ${res.skipped.length}개 클립은 역재생·사진·속도 곡선이라 건너뜀` : '';
          toast(`${res.removedSec.toFixed(1)}초 잘라냄${skip}`, 'ok', 2200);
        } else {
          toast(res.skipped.length ? '자를 수 있는 클립이 없습니다 (역재생·사진·속도 곡선)' : '잘라 낼 구간이 너무 짧습니다', 'err', 2200);
        }
      });
    }

    function open() {
      ctx.openSheet('transcript');   /* openSheet 가 renderSheet → render() 를 부른다 */
    }

    return { render, open, picked };
  }

  SE.uiTranscript = { create };
})(window);
