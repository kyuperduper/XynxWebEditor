/* ============================================================
   ui-translate.js — v69 자막 번역 트랙 시트
   · 언어·자리를 고르고 번역하면 새 자막 트랙(S2…)에 같은 타이밍으로 넣는다.
   · AI 설정은 AI 편집의 설정(제공자·모델·키)을 그대로 쓴다.
   ============================================================ */
(function (global) {
  'use strict';
  const SE = (global.SE = global.SE || {});

  function create(ctx) {
    const { $, esc, app, toast, commit } = ctx;
    const T = SE.translate;
    const S = SE.state;
    const st = { lang: 'en', placement: 'above', source: '', glossary: '', busy: false, ctrl: null };

    function aiLine() {
      const A = SE.aiEditor;
      if (!A) return { ready: false, text: 'AI 모듈을 불러오지 못했습니다.' };
      const s = A.settingsState(A.getSettings());
      return { ready: s.ready, text: s.mock ? '모의 모드 — 실제 번역 대신 [언어] 표시만 붙입니다.' : (s.ready ? 'AI 편집 설정으로 번역합니다.' : s.reason) };
    }

    function render() {
      const tracks = S.tracksOf(app.project, 'subtitle');
      const ai = aiLine();
      $('sheetTitle').textContent = '자막 번역 트랙';
      $('sheetBody').innerHTML = `
        <div class="sheet-note">자막을 번역해 <b>새 자막 트랙</b>에 같은 타이밍으로 넣습니다. 원문 자막은 그대로 남습니다.<br>
          자막 글을 AI 제공자에게 보냅니다 — ${esc(ai.text)}</div>
        <div class="section">
          <p class="section-title">원문 트랙</p>
          <select id="trSource">
            ${tracks.map(t => `<option value="${t.legacy === 'subtitles' ? '' : esc(t.id)}" ${(st.source || '') === (t.legacy === 'subtitles' ? '' : t.id) ? 'selected' : ''}>${esc(t.name)} · ${S.trackItems(app.project, t).length}개</option>`).join('')}
          </select>
        </div>
        <div class="section">
          <p class="section-title">언어</p>
          <div class="chip-row">${T.LANGS.map(l => `<button class="chip-btn${st.lang === l.id ? ' sel' : ''}" data-tlang="${l.id}" type="button">${l.label}</button>`).join('')}</div>
        </div>
        <div class="section">
          <p class="section-title">자리</p>
          <div class="chip-row">${T.PLACEMENTS.map(p => `<button class="chip-btn${st.placement === p.id ? ' sel' : ''}" data-tplace="${p.id}" type="button">${p.label}</button>`).join('')}</div>
        </div>
        <div class="section">
          <p class="section-title">용어집 (선택)</p>
          <textarea id="trGloss" rows="3" placeholder="한 줄에 하나: 원문 = 번역 (예: 싱크 = Xynx)">${esc(st.glossary)}</textarea>
        </div>
        <div class="section">
          <button class="btn primary block" id="btnTrRun" type="button" ${ai.ready ? '' : 'disabled'}>${st.busy ? '번역 중… (누르면 취소)' : '번역해서 새 트랙 만들기'}</button>
          <p class="hint" id="trProg"></p>
        </div>`;
      $('trSource').addEventListener('change', (e) => { st.source = e.target.value; });
      $('trGloss').addEventListener('input', (e) => { st.glossary = e.target.value; });
      $('sheetBody').querySelectorAll('[data-tlang]').forEach(b => b.addEventListener('click', () => { st.lang = b.dataset.tlang; render(); }));
      $('sheetBody').querySelectorAll('[data-tplace]').forEach(b => b.addEventListener('click', () => { st.placement = b.dataset.tplace; render(); }));
      $('btnTrRun').addEventListener('click', run);
      if (st.busy) $('btnTrRun').disabled = false;
    }

    async function run() {
      if (st.busy) { if (st.ctrl) st.ctrl.abort(); return; }
      st.busy = true;
      st.ctrl = new AbortController();
      render();
      try {
        const res = await T.translate({
          project: app.project, lang: st.lang, trackId: st.source || '', glossary: st.glossary, signal: st.ctrl.signal,
          onProgress: (p) => { const el = $('trProg'); if (el) el.textContent = `${Math.round(p * 100)}%`; },
        });
        SE.history.before('자막 번역 트랙');
        const made = T.makeTrack(app.project, res.subs, res.translations, res.lang, st.placement, st.source || '');
        commit();
        toast(`${made.track.name} 트랙을 만들었습니다 — ${res.subs.length}줄`
          + (made.missing ? ` (번역이 빠진 ${made.missing}줄은 원문)` : '')
          + (made.hidden ? ` · 원문 트랙 ${made.hidden.name} 은 숨겼습니다` : ''), made.missing ? '' : 'ok', 5200);
      } catch (err) {
        if (!(err && err.name === 'AbortError')) toast('번역 실패: ' + ((err && err.message) || err), 'err', 6000);
      } finally {
        st.busy = false;
        st.ctrl = null;
        if (app.sheet && app.sheet.kind === 'translate') render();
      }
    }

    function open() { ctx.openSheet('translate'); }
    return { render, open };
  }

  SE.uiTranslate = { create };
})(window);
