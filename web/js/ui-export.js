/* ============================================================
   ui-export.js — 내보내기 시트

   · 브라우저 내보내기 / FFmpeg 고화질 MP4 두 길의 '처리 위치'와 '전송 목적지'를
     지금 연결된 엔진에 맞춰 보여 준다 (export.js processingPlan).
   · 프로젝트 파일 저장·열기, 기기 저장 초기화, 완료 알림 설정.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  function create(ctx) {
    const { $, esc, S, X, app, toast } = ctx;

    function notifyState() {
      try { return (SE.notify && SE.notify.notifyReady()) ? SE.notify.notifyReady() : null; }
      catch (e) { return null; }
    }

    function refreshNotifyRow() {
      const chk = $('chkNotifyExport');
      const hint = $('notifyHint');
      if (!chk) return;
      const nf = notifyState();
      if (!nf) { chk.checked = false; chk.disabled = true; return; }
      chk.disabled = !nf.available;
      chk.checked = !!(nf.available && nf.enabled && nf.permission === 'granted');
      if (hint) hint.textContent = nf.hint;
    }

    async function onNotifyToggle(chk) {
      if (!SE.notify) return;
      if (!chk.checked) {
        SE.notify.setEnabled(false);
        refreshNotifyRow();
        return;
      }
      SE.notify.setEnabled(true);
      const perm = await SE.notify.requestNotifyPermission();
      if (perm !== 'granted') {
        SE.notify.setEnabled(false);
        toast(perm === 'denied'
          ? '알림이 차단되어 있습니다 — 브라우저 설정에서 이 사이트의 알림을 허용해 주세요.'
          : '알림 권한을 받지 못했습니다. 완료되면 화면 안내로 알려 드립니다.',
        perm === 'denied' ? 'err' : '', 4200);
      } else {
        toast('내보내기가 끝나면 알림으로 알려 드립니다.', 'ok', 2600);
      }
      refreshNotifyRow();
    }

    /* v69 — 빠른 내보내기(WebCodecs) 상태: 지원 · 켜짐 · 이 프로젝트에 쓸 수 있는지 */
    function fastState() {
      const F = SE.fastExport;
      if (!F) return { sup: false, pref: false, on: false, hint: '빠른 내보내기 모듈을 불러오지 못했습니다.' };
      const sup = F.support();
      const pref = F.enabled();
      const chk = F.check(app.project);
      let hint;
      if (!sup.ok) hint = '이 브라우저는 WebCodecs 인코더가 없어 실시간 녹화로 내보냅니다 (Chrome·Edge·최신 Safari 에서 지원).';
      else if (!pref) hint = '꺼져 있습니다 — 영상 길이만큼 실시간으로 녹화합니다.';
      else if (!chk.ok) hint = '이 프로젝트에는 ' + chk.reasons.join(', ') + ' 이(가) 있어 실시간 녹화로 내보냅니다.';
      else hint = '프레임을 하나씩 그려 MP4(H.264·AAC)로 만듭니다. 기기가 빠르면 실제 길이보다 빨리 끝납니다.';
      return { sup: sup.ok, pref, on: sup.ok && pref && chk.ok, hint };
    }

    /* 지금 실제로 어디서 처리되는지 — 두 버튼 아래에 나란히 보여 준다 */
    function plan() {
      const active = X.activeEngine ? X.activeEngine() : { source: 'none' };
      return X.processingPlan({ engineOk: !!(app.engine && app.engine.ok), source: active.source, base: active.url });
    }

    function routeHtml(p, kind) {
      const row = kind === 'browser' ? p.browser : p.engine;
      const on = kind === 'engine' ? p.active === 'engine' : p.active === 'browser';
      const badge = row.available
        ? (on ? '<span class="route-badge on">지금 경로</span>' : '<span class="route-badge">사용 가능</span>')
        : '<span class="route-badge off">연결 안 됨</span>';
      return `<div class="route-row${on ? ' on' : ''}${row.available ? '' : ' off'}" data-route="${kind}">
        <div class="route-head"><b>${esc(row.where)}</b>${badge}</div>
        <div class="route-dest">처리: ${esc(row.processor)}</div>
        <div class="route-dest">전송: <code>${esc(row.destination || '—')}</code></div>
        <div class="route-note">${esc(row.transfer)}</div>
      </div>`;
    }

    /* v61 — 출력 폴더(저장 위치). File System Access 는 비동기(권한을 묻지 않고 확인)라
       시트를 그린 뒤 따로 칠한다. */
    let outInfo = null;
    async function paintOutTarget() {
      try { outInfo = await X.outTargetInfo(); }
      catch (e) { outInfo = { supported: false, mode: 'download', ask: false, label: '브라우저 기본 다운로드 폴더' }; }
      const note = $('outTargetNote');
      if (!note) return;
      const permWarn = (outInfo.mode === 'folder' && outInfo.dirName && outInfo.permission !== 'granted')
        ? '<br><b style="color:#ffe0ab">다음 내보내기를 시작할 때 이 폴더의 접근을 한 번 허용해야 합니다.</b>' : '';
      const askNote = outInfo.ask ? '<br>내보낼 때마다 파일 이름을 묻습니다.' : '';
      note.innerHTML = `지금 저장 위치: <b>${esc(outInfo.label)}</b>${askNote}${permWarn}`;
      document.querySelectorAll('#sec-output [data-outmode]').forEach((b) => {
        b.classList.toggle('sel', b.dataset.outmode === outInfo.mode);
      });
      const pick = $('btnPickOutDir');
      if (pick) pick.disabled = !outInfo.supported;
    }

    async function onPickOutDir() {
      try {
        const h = await X.pickOutDir();
        toast(`출력 폴더를 정했습니다: ${h.name} — 완료된 파일이 이 폴더에 바로 저장됩니다.`, 'ok', 4200);
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        toast('출력 폴더를 열지 못했습니다: ' + ((err && err.message) || err), 'err', 5200);
      }
      await paintOutTarget();
    }

    function render() {
      const total = S.duration(app.project);
      const eng = app.engine || { ok: false, info: null };
      const subs = ctx.subtitleSupport(eng.info);
      const subCount = (app.project.subtitles || []).length;
      const subWarn = (eng.ok && !subs.ok)
        ? `<div class="sheet-note warn">⚠ 이 엔진의 ffmpeg 에는 <b>libass 자막 필터</b>가 없습니다 — `
          + (subCount
              ? `자막 ${subCount}개가 있는 이 프로젝트는 <b>FFmpeg 고화질 MP4</b> 로 내보낼 수 없습니다. `
              : '자막을 추가하면 <b>FFmpeg 고화질 MP4</b> 내보내기가 실패합니다. ')
          + `브라우저 내보내기를 쓰거나 libass 포함 ffmpeg 로 엔진을 다시 설치하세요.</div>`
        : '';
      const p = plan();
      const nf = notifyState();
      const fast = fastState();
      $('sheetTitle').textContent = '내보내기';
      $('sheetBody').innerHTML = `
        <div class="sheet-note">
          결과 ${app.project.output.width}×${app.project.output.height} (${app.project.aspect}) · ${S.fmtTime(total, true)} · 클립 ${app.project.clips.length}개 · 자막 ${app.project.subtitles.length}개 · PIP ${(app.project.pips || []).length}개
          ${app.project.bgm.mediaId ? ' · BGM 포함' : ''}<br>
          엔진: <b>${eng.ok ? '연결됨' : '미연결'}</b> — ${esc(X.engineBase())}${(eng.ok && !subs.ok) ? ' · <b>자막(libass) 미지원</b>' : ''}
        </div>
        ${subWarn}
        <div class="section">
          <button class="btn primary block" id="btnDoLocal" type="button" style="margin-bottom:8px">${SE.icons.icon('bolt', '', 15)}<span>FFmpeg 고화질 MP4</span></button>
          <button class="btn block" id="btnDoBrowser" type="button" style="margin-bottom:8px">${SE.icons.icon('globe', '', 15)}<span>${fast.on ? '브라우저에서 내보내기 (빠른 MP4)' : '브라우저에서 내보내기 (실시간)'}</span></button>
          <label class="switch"><input type="checkbox" id="chkFastExport" ${fast.pref ? 'checked' : ''} ${fast.sup ? '' : 'disabled'}><span>빠른 내보내기 (WebCodecs · 프레임이 빠지지 않음)</span></label>
          <p class="hint" id="fastExportHint">${esc(fast.hint)}</p>
          <p class="hint">원격 엔진에는 <b>바뀐 미디어만</b> 4MB 청크로 병렬 업로드합니다. 큰 파일도 <b>내용 해시(SHA-256)</b>로 확인해 이미 올린 파일은 건너뜁니다.</p>
        </div>
        <div class="section" id="sec-routes">
          <p class="section-title">처리 위치 · 전송</p>
          ${routeHtml(p, 'browser')}
          ${routeHtml(p, 'engine')}
          <p class="hint">업로드 중 <b>취소</b>를 누르면 진행 중인 요청이 끊기고 남은 청크는 보내지 않습니다. 다시 내보내면 이미 올린 조각부터 이어서 보냅니다.</p>
        </div>
        <div class="section" id="sec-output">
          <p class="section-title">저장 위치</p>
          <div class="sheet-note" id="outTargetNote" style="margin-bottom:8px">지금 저장 위치: <b>확인 중…</b></div>
          <div class="chip-row">
            <button class="chip-btn" data-outmode="download" type="button">브라우저 다운로드</button>
            <button class="chip-btn" data-outmode="folder" type="button" ${X.outSupported() ? '' : 'disabled title="이 브라우저는 폴더 지정을 지원하지 않습니다"'}>출력 폴더</button>
          </div>
          <div class="row wrap" style="margin-top:8px">
            <button class="btn small" id="btnPickOutDir" type="button" ${X.outSupported() ? '' : 'disabled'}>${SE.icons.icon('folder', '', 13)}<span>출력 폴더 선택</span></button>
            <button class="btn ghost small" id="btnDefaultOut" type="button">기본값으로</button>
          </div>
          <label class="switch" style="margin-top:8px"><input type="checkbox" id="chkOutAsk" ${X.outAsk() ? 'checked' : ''} ${X.outSupported() ? '' : 'disabled'}><span>내보낼 때마다 파일 이름 묻기 (다른 이름으로 저장)</span></label>
          <p class="hint">폴더를 고르면 완성된 MP4 가 다운로드 폴더를 거치지 않고 그 폴더에 바로 저장됩니다.
            Chrome·Edge 데스크톱에서 동작하며, 그 밖의 브라우저·폰은 기본 다운로드로 저장합니다.</p>
        </div>
        <div class="section">
          <p class="section-title">완료 알림</p>
          <label class="switch"><input type="checkbox" id="chkNotifyExport" ${nf && nf.available && nf.enabled && nf.permission === 'granted' ? 'checked' : ''} ${nf && nf.available ? '' : 'disabled'}><span>내보내기 완료 시 알림 받기</span></label>
          <p class="hint" id="notifyHint">${nf ? esc(nf.hint) : '알림 모듈을 불러오지 못했습니다 — 완료되면 화면 안내로 알려 드립니다.'}</p>
        </div>
        <div class="section">
          <p class="section-title">프로젝트 파일</p>
          <div class="row wrap">
            <button class="btn ghost small" id="btnSaveJson" type="button">project.json 저장</button>
            <button class="btn ghost small" id="btnOpenJson" type="button">프로젝트 열기</button>
            <button class="btn ghost small" id="btnOpenFolder" type="button" title="project.json 과 같은 폴더의 영상·오디오를 한 번에 열고 자동으로 연결합니다">폴더째 열기</button>
          </div>
          <p class="hint">「폴더째 열기」는 project.json 과 같은 폴더의 원본을 파일 이름으로 찾아 한 번에 연결합니다 — 누락된 원본을 따로 고를 필요가 없습니다.</p>
        </div>
        <div class="section">
          <p class="section-title">기기 저장</p>
          <button class="btn ghost small" id="btnClearSaved" type="button">모든 프로젝트 및 원본 삭제</button>
          <p class="hint">영상·편집 내용은 이 브라우저(IndexedDB)에 자동 저장됩니다. 삭제하면 이 브라우저에 저장된 모든 프로젝트와 미디어를 복구할 수 없습니다.</p>
        </div>`;
      $('btnDoLocal').addEventListener('click', () => ctx.runExport('local'));
      $('btnDoBrowser').addEventListener('click', () => ctx.runExport('browser'));
      const chkFast = $('chkFastExport');
      if (chkFast) chkFast.addEventListener('change', () => {
        if (SE.fastExport) SE.fastExport.setEnabled(!!chkFast.checked);
        render();
      });
      /* v61 — 저장 위치 */
      document.querySelectorAll('#sec-output [data-outmode]').forEach((b) => {
        b.addEventListener('click', async () => {
          if (b.dataset.outmode === 'folder' && X.outMode() !== 'folder') {
            await onPickOutDir();
            if (X.outMode() === 'folder') return;
          }
          X.setOutMode(b.dataset.outmode);
          await paintOutTarget();
        });
      });
      if ($('btnPickOutDir')) $('btnPickOutDir').addEventListener('click', onPickOutDir);
      if ($('btnDefaultOut')) $('btnDefaultOut').addEventListener('click', async () => {
        await X.resetOutTarget();
        await paintOutTarget();
        toast('저장 위치를 브라우저 기본 다운로드 폴더로 되돌렸습니다.', '', 3200);
      });
      if ($('chkOutAsk')) $('chkOutAsk').addEventListener('change', async (e) => {
        X.setOutAsk(!!e.target.checked);
        await paintOutTarget();
      });
      paintOutTarget();
      const chkNotify = $('chkNotifyExport');
      if (chkNotify) chkNotify.addEventListener('change', () => onNotifyToggle(chkNotify));
      $('btnSaveJson').addEventListener('click', () => {
        if (!S.hasContent(app.project)) { toast('먼저 미디어를 추가하세요.', 'err'); return; }
        X.saveProject(app.project);
        toast('project.json 을 저장했습니다.', 'ok');
      });
      $('btnOpenJson').addEventListener('click', () => $('fileProject').click());
      const openFolderBtn = $('btnOpenFolder');
      if (openFolderBtn) openFolderBtn.addEventListener('click', () => {
        /* v59 — project.json 만 고르면 브라우저 보안상 같은 폴더 원본에 손댈 수 없어
           「누락된 원본 연결」을 한 번 더 거쳐야 했다. 폴더째 열면 project.json + 원본을
           한 번에 열고 파일 이름으로 자동 연결한다(ui-import.js openFolder). */
        if (typeof ctx.openFolder !== 'function') { toast('폴더 열기를 쓸 수 없습니다.', 'err'); return; }
        Promise.resolve(ctx.openFolder()).catch((err) => {
          toast('폴더를 열지 못했습니다: ' + ((err && err.message) || err), 'err', 5200);
        });
      });
      $('btnClearSaved').addEventListener('click', () => {
        if (global.confirm('이 브라우저의 모든 프로젝트와 저장된 원본을 삭제할까요? 되돌릴 수 없습니다.')) ctx.clearSavedState();
      });
    }

    return { render, plan, notifyState, refreshNotifyRow, onNotifyToggle, fastState };
  }

  SE.uiExport = { create };
})(window);
