/* ============================================================
   ui-voiceover.js — v69 내레이션 녹음 시트
   · 플레이헤드에서 재생하며 녹음 → 정지하면 '내레이션' 트랙에 바로 놓는다.
   · 녹음 중에는 입력 레벨과 흐른 시간을 보여 준다. 되돌리기 한 번에 지울 수 있다.
   ============================================================ */
(function (global) {
  'use strict';
  const SE = (global.SE = global.SE || {});

  function create(ctx) {
    const { $, app, toast, commit } = ctx;
    const V = SE.voiceover;
    let rec = null;
    let phase = 'idle';

    function fmt(t) {
      const m = Math.floor(t / 60);
      const s = (t % 60).toFixed(1);
      return `${m}:${s.padStart(4, '0')}`;
    }

    function paint(p, extra) {
      const btn = $('btnVoRec');
      const st = $('voStatus');
      if (!btn || !st) return;
      btn.disabled = false;
      btn.classList.remove('danger');
      if (p === 'countdown') { st.textContent = `${(extra && extra.n) || ''}…`; btn.textContent = '취소'; }
      else if (p === 'arming') { st.textContent = '마이크를 여는 중…'; btn.textContent = '취소'; }
      else if (p === 'recording') { st.textContent = '녹음 중'; btn.textContent = '■ 정지하고 넣기'; btn.classList.add('danger'); }
      else if (p === 'saving') { st.textContent = '넣는 중…'; btn.disabled = true; }
      else { st.textContent = '준비됨'; btn.textContent = '● 녹음 시작'; }
    }

    function recorder() {
      if (rec) return rec;
      rec = V.createRecorder({
        app, player: app.player,
        onState: (p, extra) => { phase = p; paint(p, extra); },
        onLevel: (peak) => {
          const bar = $('voLevel');
          if (bar) {
            bar.style.width = Math.round(Math.min(1, peak) * 100) + '%';
            bar.classList.toggle('hot', peak > 0.95);
          }
        },
        onTick: (sec) => { const st = $('voStatus'); if (st && phase === 'recording') st.textContent = '녹음 중 ' + fmt(sec); },
      });
      return rec;
    }

    async function toggle() {
      const r = recorder();
      if (phase === 'idle') {
        try { await r.start({ startAt: app.player.currentTime() }); }
        catch (err) {
          await r.stop(true);
          const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
          toast(denied ? '마이크 권한이 없습니다 — 브라우저 주소창의 권한에서 마이크를 허용해 주세요.' : '녹음을 시작하지 못했습니다: ' + ((err && err.message) || err), 'err', 5200);
        }
        return;
      }
      if (phase !== 'recording') { await r.stop(true); return; }
      const result = await r.stop(false);
      if (!result) return;
      try {
        SE.history.before('내레이션 녹음');
        const placed = await V.place(app.project, result, (file, opts) => SE.library.add(file, opts));
        app.selection = { kind: 'aitem', id: placed.audio.id };
        commit();
        toast(`내레이션을 ${placed.track.name} 트랙 ${placed.audio.start.toFixed(1)}초에 넣었습니다 (${placed.audio.duration.toFixed(1)}초).`, 'ok', 4200);
      } catch (err) {
        toast('녹음을 넣지 못했습니다: ' + ((err && err.message) || err), 'err', 5200);
      }
      if (app.sheet && app.sheet.kind === 'voiceover') render();
    }

    function render() {
      const pr = V.prefs();
      const sup = V.support();
      $('sheetTitle').textContent = '내레이션 녹음';
      $('sheetBody').innerHTML = `
        <div class="sheet-note">플레이헤드(${app.player.currentTime().toFixed(1)}초)부터 영상을 재생하면서 녹음합니다.
          정지하면 <b>${V.TRACK_NAME}</b> 트랙의 그 자리에 바로 놓이고, 배경음 자동 줄이기가 켜져 있으면 말하는 동안 BGM 이 줄어듭니다.</div>
        ${sup.ok ? '' : `<div class="sheet-note warn">⚠ ${sup.secure ? '이 브라우저는 마이크 녹음을 지원하지 않습니다.' : '마이크는 https 주소에서만 쓸 수 있습니다.'}</div>`}
        <div class="section">
          <div class="vo-meter"><div class="vo-level" id="voLevel"></div></div>
          <p class="vo-status" id="voStatus">${phase === 'idle' ? '준비됨' : ''}</p>
          <button class="btn primary block" id="btnVoRec" type="button" ${sup.ok ? '' : 'disabled'}>● 녹음 시작</button>
        </div>
        <div class="section">
          <p class="section-title">설정</p>
          <label class="switch"><input type="checkbox" id="voCount" ${pr.countIn ? 'checked' : ''}><span>3초 세고 시작</span></label>
          <label class="switch"><input type="checkbox" id="voMute" ${pr.mutePreview ? 'checked' : ''}><span>녹음하는 동안 영상 소리 끄기 (헤드폰이 없을 때)</span></label>
          <div class="field" style="margin-top:8px">
            <div class="field-head"><label for="voLat">지연 보정</label><output id="voLatVal">${pr.latencyMs ? pr.latencyMs + 'ms' : '자동'}</output></div>
            <input type="range" id="voLat" min="0" max="400" step="10" value="${pr.latencyMs}">
          </div>
          <p class="hint">말이 화면보다 늦게 들리면 지연 보정을 올리세요 (0 = 기기가 알려 주는 값).</p>
        </div>`;
      $('btnVoRec').addEventListener('click', toggle);
      paint(phase, {});
      $('voCount').addEventListener('change', (e) => V.setPrefs({ countIn: !!e.target.checked }));
      $('voMute').addEventListener('change', (e) => V.setPrefs({ mutePreview: !!e.target.checked }));
      $('voLat').addEventListener('input', (e) => {
        const ms = Number(e.target.value) || 0;
        V.setPrefs({ latencyMs: ms });
        $('voLatVal').textContent = ms ? ms + 'ms' : '자동';
      });
    }

    function open() { ctx.openSheet('voiceover'); }
    function busy() { return phase !== 'idle'; }
    /* 시트를 닫으면: 녹음 중이면 정지하고 넣는다(녹음을 잃지 않게), 준비 중이면 취소 */
    function finish() {
      if (!rec || phase === 'idle') return;
      if (phase === 'recording') toggle(); else rec.stop(true);
    }

    return { render, open, busy, finish };
  }

  SE.uiVoiceover = { create };
})(window);
