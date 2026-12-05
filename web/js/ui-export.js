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
          <button class="btn block" id="btnDoBrowser" type="button" style="margin-bottom:8px">${SE.icons.icon('globe', '', 15)}<span>브라우저에서 내보내기 (실시간)</span></button>
          <p class="hint">원격 엔진에는 <b>바뀐 미디어만</b> 4MB 청크로 병렬 업로드합니다. 큰 파일도 <b>내용 해시(SHA-256)</b>로 확인해 이미 올린 파일은 건너뜁니다.</p>
        </div>
        <div class="section" id="sec-routes">
          <p class="section-title">처리 위치 · 전송</p>
          ${routeHtml(p, 'browser')}
          ${routeHtml(p, 'engine')}
          <p class="hint">업로드 중 <b>취소</b>를 누르면 진행 중인 요청이 끊기고 남은 청크는 보내지 않습니다. 다시 내보내면 이미 올린 조각부터 이어서 보냅니다.</p>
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
          <button class="btn ghost small" id="btnClearSaved" type="button">저장된 작업 초기화</button>
          <p class="hint">영상·편집 내용은 이 브라우저(IndexedDB)에 자동 저장됩니다. 위 버튼은 이 기기의 저장본만 지웁니다.</p>
        </div>`;
      $('btnDoLocal').addEventListener('click', () => ctx.runExport('local'));
      $('btnDoBrowser').addEventListener('click', () => ctx.runExport('browser'));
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
      $('btnClearSaved').addEventListener('click', () => ctx.clearSavedState());
    }

    return { render, plan, notifyState, refreshNotifyRow, onNotifyToggle };
  }

  SE.uiExport = { create };
})(window);
