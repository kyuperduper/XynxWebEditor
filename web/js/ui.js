/* ============================================================
   ui.js — 화면 조립과 편집 동작
   · 상단 바(비율·실행취소·엔진·내보내기)
   · 프리뷰 직접 조작(자막 드래그 + 중앙 스냅, 클립 팬/줌)
   · 멀티트랙 타임라인(timeline.js)
   · 컨텍스트 툴바 + 하단/사이드 시트
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  const S = SE.state;
  const R = SE.render;
  const X = SE.exporters;
  const $ = (id) => document.getElementById(id);

  let aiLang = 'auto';   /* AI 자동 자막 언어 (자동/한국어/영어) */
  let pendingTrack = { id: '', kind: '' };   /* 트랙에 파일을 놓을 때 대상 */
  let aiStatus = { text: '', kind: '' };   /* 시트를 다시 그려도 남는 AI 자막 상태 */
  let lastExport = null;   /* v61 — 마지막 내보내기 결과(blob·저장 위치). [다시 저장]이 쓴다 */
  let exportKind = 'local';  /* 지금 내보내기 경로('local'|'browser') — 모달 문구용 */
  /* 무음 구간 자동 컷 설정 — 시트를 닫았다 열어도 유지 (localStorage 에도 저장) */
  const AC_KEY = 'xynx_autocut_settings';
  const autoCut = { noiseDb: -35, minSilenceSec: 0.45, padSec: 0.08, scope: 'clip', autoCaption: false, status: '', kind: '', busy: false, candidates: [], detectBusy: false, preview: -1 };
  try {
    const savedAc = JSON.parse((global.localStorage && global.localStorage.getItem(AC_KEY)) || 'null');
    if (savedAc && typeof savedAc === 'object') {
      if (Number.isFinite(Number(savedAc.noiseDb))) autoCut.noiseDb = Math.max(-60, Math.min(-15, Number(savedAc.noiseDb)));
      if (Number.isFinite(Number(savedAc.minSilenceSec))) autoCut.minSilenceSec = Math.max(0.2, Math.min(2, Number(savedAc.minSilenceSec)));
      if (Number.isFinite(Number(savedAc.padSec))) autoCut.padSec = Math.max(0, Math.min(0.5, Number(savedAc.padSec)));
      autoCut.autoCaption = !!savedAc.autoCaption;
      autoCut.scope = savedAc.scope === 'all' ? 'all' : 'clip';
    }
  } catch (e) { /* ignore */ }
  function saveAutoCutSettings() {
    try {
      global.localStorage.setItem(AC_KEY, JSON.stringify({
        noiseDb: autoCut.noiseDb, minSilenceSec: autoCut.minSilenceSec, padSec: autoCut.padSec,
        autoCaption: autoCut.autoCaption, scope: autoCut.scope,
      }));
    } catch (e) { /* ignore */ }
  }

  const app = {
    project: S.createProject(),
    selection: { kind: null, id: null },
    /* 사용자가 비율 칩을 직접 골랐는지 — 첫 미디어 자동 비율보다 우선한다 */
    aspectChosen: false,
    player: null,
    bgm: null,
    sfx: null,
    timeline: null,
    mixer: null,
    engine: { ok: false, info: null },
    exporting: false,
    abortCtrl: null,
    ready: false,
    restoring: false,
    sessionReady: false,
    sheet: null,
    gesture: null,
    clipboard: null,
  };

  let drawPending = false;
  let saveSuspended = false;
  let engineTimer = null;

  /* ---------------------------------------------------------------- 공통 */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* 같은 키의 토스트는 새 노드를 쌓지 않고 한 자리에서 글자·타이머만 갱신한다.
     (줌 % 처럼 연속 입력으로 계속 바뀌는 안내가 화면을 가득 채우지 않도록)
     키 없는 일반 토스트도 같은 규칙으로 **단일 슬롯**('')을 함께 쓴다 —
     연달아 뜬 안내가 위아래로 쌓이지 않고 한 자리에서 교체된다.
     예외: 오류(kind='err')는 자기 자리('err')를 가진다 — 뒤에 뜨는 성공 안내가
     방금 난 오류를 덮어 버리면 무엇이 잘못됐는지 사용자가 볼 수 없다. */
  const keyedToasts = new Map();   /* key('' = 일반 · 'err' = 오류) → { el, hideTimer, removeTimer } */

  function toast(message, kind, ms, opts) {
    const wrap = $('toastWrap');
    if (!wrap) return null;
    const givenKey = opts && typeof opts === 'object' ? String(opts.key || '') : '';
    /* 오류는 자기 자리 — 성공 안내가 덮지 않는다 */
    const key = givenKey || (kind === 'err' ? 'err' : '');
    const life = ms || 3200;
    const paint = (el) => {
      el.className = 'toast' + (kind ? ' ' + kind : '');
      el.textContent = message;
      el.style.opacity = '';
      el.style.transition = '';
    };
    const schedule = (slot) => {
      slot.hideTimer = setTimeout(() => {
        slot.el.style.opacity = '0';
        slot.el.style.transition = 'opacity .25s';
        slot.removeTimer = setTimeout(() => {
          slot.el.remove();
          if (keyedToasts.get(slot.key) === slot) keyedToasts.delete(slot.key);
        }, 260);
      }, life);
    };

    /* 키가 없으면 '' 슬롯 — 일반 토스트도 한 자리에서 교체된다 */
    {
      const live = keyedToasts.get(key);
      if (live && live.el && live.el.isConnected) {
        clearTimeout(live.hideTimer);
        clearTimeout(live.removeTimer);
        paint(live.el);
        /* 제자리 갱신이지만 최신 안내가 맨 아래(가장 가깝게) 오도록 순서만 올린다 */
        if (wrap.lastElementChild !== live.el) wrap.appendChild(live.el);
        schedule(live);
        return live.el;
      }
    }

    const el = document.createElement('div');
    paint(el);
    wrap.appendChild(el);
    const slot = { key, el, hideTimer: 0, removeTimer: 0 };
    schedule(slot);
    keyedToasts.set(key, slot);
    return el;
  }

  function setProgress(p) {
    const v = Math.max(0, Math.min(1, p || 0));
    const bar = $('progressBar') || $('modalBar');
    if (bar) bar.style.width = (v * 100).toFixed(1) + '%';
  }

  function clipAt(t) {
    const map = S.mapOutputTime(app.project, t);
    return map.clip;
  }

  /* 클립·레이어는 슬롯별 <video> 를 쓴다 — 같은 원본이라도 클립마다 독립된 요소라
     V1 과 V2 가 같은 영상을 다른 시점으로 동시에 재생해도 프레임이 겹치지 않는다.
     단, 커팅으로 이어진 연속 컷 체인(V1)은 첫 클립의 <video> 하나를 이어 쓴다. */
  function getSource(clip) {
    if (!clip || !clip.mediaId) return null;
    const headId = S.seamlessHeadId ? S.seamlessHeadId(app.project, clip) : '';
    if (SE.media && SE.media.sourceFor) return SE.media.sourceFor(clip, 'clip', headId);
    const item = SE.library.get(clip.mediaId);
    if (!item) return null;
    return clip.kind === 'image' ? item.image : item.video;
  }

  function getPipSource(pip) {
    if (!pip || !pip.mediaId) return null;
    if (SE.media && SE.media.sourceFor) return SE.media.sourceFor(pip, 'pip');
    const item = SE.library.get(pip.mediaId);
    if (!item) return null;
    return pip.kind === 'video' ? item.video : item.image;
  }

  function selectedClip() {
    if (app.selection.kind === 'clip') return (app.project.clips || []).find(c => c.id === app.selection.id) || null;
    if (app.selection.kind === 'layer') return findLayer(app.selection.id);
    return null;
  }

  function findLayer(id) {
    for (const track of S.tracksOf(app.project, 'video')) {
      if (track.legacy === 'clips') continue;
      const hit = S.trackItems(app.project, track).find(it => it.id === id);
      if (hit) return hit;
    }
    return null;
  }

  function layerTrackOf(id) {
    for (const track of S.tracksOf(app.project, 'video')) {
      if (track.legacy === 'clips') continue;
      if (S.trackItems(app.project, track).some(it => it.id === id)) return track;
    }
    return null;
  }

  /* 없어진 클립·레이어의 슬롯 <video> 를 정리한다 (메모리·디코더 회수) */
  function pruneSurfaces(project) {
    if (!SE.library || !SE.library.releaseSurfaces) return;
    const alive = { clip: new Set(), pip: new Set() };
    for (const c of (project && project.clips) || []) if (c && c.id) alive.clip.add('clip:' + c.id);
    for (const track of S.tracksOf(project, 'video')) {
      if (track.legacy === 'clips') continue;
      for (const it of S.trackItems(project, track)) if (it && it.id) alive.clip.add('clip:' + it.id);
    }
    for (const p of (project && project.pips) || []) if (p && p.id) alive.pip.add('pip:' + p.id);
    for (const item of SE.library.list()) {
      if (!item.surfaces || !item.surfaces.size) continue;
      const keep = new Set();
      for (const key of item.surfaces.keys()) {
        if (alive.clip.has(key) || alive.pip.has(key)) keep.add(key);
      }
      if (keep.size !== item.surfaces.size) SE.library.releaseSurfaces(item.id, keep);
    }
  }

  /* 재생 중에 살려 둘 슬롯 <video> 키 — 활성 클립 주변(±SURFACE_WINDOW)과 레이어·PIP.
     긴 타임라인에서 클립 하나가 <video>(디코더) 하나를 계속 쥐고 있으면 모바일에서 메모리·CPU 가
     버티지 못한다. 플레이어가 활성 클립을 옮길 때마다 이 목록 밖의 슬롯을 걷어낸다. */
  const SURFACE_WINDOW = 2;
  function surfaceKeepKeys(project, at) {
    const keep = new Set();
    const tl = S.timeline(project);
    const t = typeof at === 'number' ? at : (app.player ? app.player.currentTime() : 0);
    const map = S.mapOutputTime(project, t);
    const idx = map.index || 0;
    const headOf = (c) => 'clip:' + (S.seamlessHeadId ? S.seamlessHeadId(project, c) : (c.id || c.mediaId || ''));
    for (let i = Math.max(0, idx - SURFACE_WINDOW); i <= Math.min(tl.items.length - 1, idx + SURFACE_WINDOW); i++) {
      const c = tl.items[i] && tl.items[i].clip;
      if (c) keep.add(headOf(c));
    }
    /* 레이어는 수가 적고 프리롤이 없어 미리 열어 둔다 (닿는 순간 바로 그린다) */
    for (const track of S.tracksOf(project, 'video')) {
      if (track.legacy === 'clips') continue;
      for (const it of S.trackItems(project, track)) keep.add(headOf(it));
    }
    for (const pip of project.pips || []) if (pip && pip.id) keep.add('pip:' + pip.id);
    return keep;
  }

  function selectedAudioItem() {
    if (app.selection.kind !== 'aitem') return null;
    return findAudioItemById(app.selection.id);
  }
  /* 자유 오디오 트랙(A1·A2…)의 블록을 id 로 찾는다 — razor·분할이 선택 상태와 무관하게 쓴다 */
  function findAudioItemById(id) {
    if (!id) return null;
    for (const track of S.tracksOf(app.project, 'audio')) {
      if (track.legacy) continue;
      const hit = S.trackItems(app.project, track).find(it => it.id === id);
      if (hit) return hit;
    }
    return null;
  }
  /* 자막을 id 로 — 레거시 S1 배열과 S2 트랙 둘 다 */
  function findSubItem(id) {
    if (!id) return null;
    const legacy = (app.project.subtitles || []).find(s => s.id === id);
    if (legacy) return legacy;
    for (const track of S.tracksOf(app.project, 'subtitle')) {
      if (track.legacy === 'subtitles') continue;
      const hit = S.trackItems(app.project, track).find(s => s.id === id);
      if (hit) return hit;
    }
    return null;
  }
  /* 분할 대상 판단 — 선택한 블록(V2 레이어·분리 오디오·자막)이면 그 종류와 시간 범위.
     '분할' 버튼이 예전처럼 무조건 V1 을 자르던 것을 막기 위해 splitAtPlayhead 가 먼저 본다. */
  function selectionSplitTarget() {
    const sel = app.selection || {};
    if (sel.kind === 'layer') {
      const item = findLayer(sel.id);
      if (!item) return null;
      const start = S.num(item.tlStart, 0);
      return { kind: 'layer', id: item.id, start, end: start + S.clipDuration(item), label: '블록' };
    }
    if (sel.kind === 'aitem') {
      const item = findAudioItemById(sel.id);
      if (!item) return null;
      const start = S.num(item.start, 0);
      return { kind: 'aitem', id: item.id, start, end: start + S.audioItemDuration(item), label: '오디오 블록' };
    }
    if (sel.kind === 'sub') {
      const sub = findSubItem(sel.id);
      if (!sub) return null;
      return { kind: 'sub', id: sub.id, start: S.num(sub.start, 0), end: S.num(sub.end, 0), label: '자막' };
    }
    return null;
  }
  function activeClip() {
    return selectedClip() || clipAt(app.player ? app.player.currentTime() : 0);
  }
  function selectedSub() {
    if (app.selection.kind !== 'sub') return null;
    return (app.project.subtitles || []).find(s => s.id === app.selection.id) || null;
  }
  function selectedPip() {
    if (app.selection.kind !== 'pip') return null;
    return (app.project.pips || []).find(p => p.id === app.selection.id) || null;
  }
  function selectedSfx() {
    if (app.selection.kind !== 'sfx') return null;
    return (app.project.sfx || []).find(s => s.id === app.selection.id) || null;
  }
  function select(kind, id) {
    app.selection = { kind: kind || null, id: id || null };
    if (!kind) showSplitDelete(false);   /* 선택을 풀면 맥락 '삭제'도 거둔다 */
    requestDraw();
    refreshToolbar();
    if (app.timeline) app.timeline.render();
    /* v61 — 타임라인 클릭 말고 다른 경로(자막 목록·프리뷰 안내 등)로 선택이 바뀌어도
       열려 있는 인스펙터 시트가 그 대상을 따라간다. */
    if (app.sheet) {
      followSheetSelection();
      if (app.sheet && FOLLOW_SHEETS[app.sheet.kind]) refreshSheet();
    }
  }

  /* ---------- 분할 직후 맥락 '삭제' 버튼 ----------
     분할을 누르면 하단 툴바의 '분할' 오른쪽에 '삭제'가 나타난다(한 손으로 분할→삭제).
     삭제 실행·선택 해제·다른 편집 명령·실행취소/다시실행이면 다시 숨긴다. */
  function showSplitDelete(on) {
    const btn = $('btnSplitDelete');
    if (!btn) return;
    btn.hidden = !on;
    if (on) btn.disabled = !app.selection.kind;
  }

  /* ---------------------------------------------------------------- 저장 */
  function markDirty() {
    if (!app.sessionReady || saveSuspended || app.restoring || !SE.storage) return;
    SE.storage.saveProjectSoon(() => app.project);
  }
  function flushSave() {
    if (!app.sessionReady || saveSuspended || app.restoring || !SE.storage) return;
    return SE.storage.flushProject(() => app.project);
  }

  /* Ctrl / Cmd + S — 디바운스를 기다리지 않고 지금 편집을 기기에 바로 저장한다.
     브라우저의 '페이지 저장(HTML)' 창은 shortcuts.js 가 saveProject 액션으로 돌려주고
     키 핸들러가 preventDefault 하므로 뜨지 않는다(v60). 결과는 저장 상태 배지·토스트로 알린다. */
  async function saveNow() {
    if (!SE.storage || !app.sessionReady || saveSuspended || app.restoring) return;
    for (const item of SE.library.unsaved()) await SE.library.persistItem(item);
    const ok = await SE.storage.flushProject(() => app.project, { explicit: true });
    if (projectsOpen()) await renderProjects();
    if (ok && ok.conflict) {
      toast('다른 탭에서 먼저 저장해 이 작업은 사본으로 저장했습니다.', '', 4000);
    } else if (!ok) {
      toast(SE.storage.lastError() || '프로젝트를 저장하지 못했습니다.', 'err', 4000);
    } else if (SE.library.unsaved().length) {
      toast('편집 내용은 저장했지만 저장되지 않은 원본이 있습니다.', 'err', 4000);
    } else {
      toast('이 브라우저에 프로젝트를 저장했습니다.', 'ok', 1800);
    }
  }

  /* ---------- 저장 상태 배지 · 저장 경고 시트 ----------
     · 변경됨 → 저장 중 → 저장됨 / 오류 / 충돌(다른 탭이 먼저 저장)
     · 기기에 저장하지 못한 미디어 파일명을 보여 주고, 즉시 project.json 백업을 제공한다. */
  const saveUi = { mediaFailed: [] };

  function saveStatusLabel(st) {
    switch (st && st.status) {
      case 'dirty': return '변경됨';
      case 'saving': return '저장 중';
      case 'error': return '저장 오류';
      case 'conflict': return '충돌 · 사본';
      case 'saved': return '저장됨';
      default: return '저장됨';
    }
  }

  function refreshSaveChip(st) {
    const chip = $('saveChip');
    if (!chip) return;
    const info = st || (SE.storage && SE.storage.saveStatus ? SE.storage.saveStatus() : { status: 'idle' });
    const failed = (SE.library && SE.library.unsaved) ? SE.library.unsaved().length : saveUi.mediaFailed.length;
    const bad = failed > 0 && (info.status === 'saved' || info.status === 'idle');
    const state = bad ? 'media-error' : (info.status || 'idle');
    chip.dataset.state = state;
    const brandDot = $('brandSaveDot');
    if (brandDot) brandDot.dataset.state = state;
    const text = $('saveChipText');
    const label = bad ? ('미저장 원본 ' + failed + '개') :
      (!SE.storage.getActiveProjectId() && ['idle', 'saved'].includes(state) ? '새 작업' : saveStatusLabel(info));
    if (text) text.textContent = label;
    const menuState = $('projectMenuState');
    menuState.dataset.state = state;
    menuState.textContent = '이 브라우저 · ' + label;
    if (state === 'saved') {
      const result = SE.storage.lastSaveResult();
      if (result && result.ok && result.id === SE.storage.getActiveProjectId()) setProjectName(result.name);
    }
    if (state === 'conflict') SE.storage.listProjects().then(syncProjectBadge);
    const when = info.at ? new Date(info.at) : null;
    const hhmm = when ? String(when.getHours()).padStart(2, '0') + ':' + String(when.getMinutes()).padStart(2, '0') : '';
    chip.title = '저장 상태: ' + (bad ? '기기에 저장 못한 파일 ' + failed + '개' : saveStatusLabel(info))
      + (when ? ' · 마지막 저장 ' + hhmm : '')
      + (info.error ? ' · ' + info.error : '')
      + ' — 눌러서 백업·다시 저장';
  }

  /* 미디어 저장 실패(용량 초과 등) — media.js 가 부른다 */
  function mediaSaveFailed(item) {
    if (!item) return;
    if (!saveUi.mediaFailed.some(x => x.id === item.id)) {
      saveUi.mediaFailed.push({ id: item.id, name: item.name || '미디어', error: item.saveError || '저장 공간 부족' });
    }
    refreshSaveChip();
    toast(`'${item.name || '미디어'}'을(를) 기기에 저장하지 못했습니다 — 지금 project.json 으로 백업하세요.`, 'err', 6200);
    if (document.hidden) return;
    openSheet('storage');
  }

  function renderStorageSheet() {
    const info = (SE.storage && SE.storage.saveStatus) ? SE.storage.saveStatus() : { status: 'idle' };
    const unsaved = (SE.library && SE.library.unsaved) ? SE.library.unsaved() : [];
    const conflict = info.conflict;
    $('sheetTitle').textContent = '저장 상태';
    const rows = unsaved.map(it => `<li><b>${esc(it.name || '미디어')}</b><em>${esc(it.saveError || '저장 공간 부족')}</em></li>`).join('');
    const cache = storageView.cache;
    const cacheLine = cache
      ? `이 프로젝트의 미디어 <b>${cache.count}개 · ${fmtBytes(cache.bytes)}</b>가 기기 저장소에 있습니다.`
      : '이 프로젝트의 미디어 캐시 용량을 계산하는 중…';
    $('sheetBody').innerHTML = `
      <div class="sheet-note ${info.status === 'error' || unsaved.length ? 'warn' : ''}">
        상태: <b>${esc(saveStatusLabel(info))}</b>
        ${info.at ? ' · 마지막 저장 ' + esc(new Date(info.at).toLocaleTimeString('ko-KR')) : ''}
        ${info.error ? '<br>' + esc(info.error) : ''}
      </div>
      ${unsaved.length ? `
      <div class="section">
        <p class="section-title">기기에 저장하지 못한 파일 ${unsaved.length}개</p>
        <ul class="storage-list">${rows}</ul>
        <p class="hint">이 파일들은 브라우저 저장 공간(IndexedDB)이 부족해 새로고침하면 사라질 수 있습니다.
          아래 <b>project.json 지금 백업</b>으로 편집 내용을 파일로 남기고, 영상은 원본을 다시 골라 연결하세요.</p>
      </div>` : ''}
      ${conflict ? `
      <div class="section">
        <p class="section-title">다른 탭이 먼저 저장했습니다</p>
        <p class="hint">이 탭의 편집은 <b>사본</b>으로 보관했습니다. 프로젝트 보관함에서 사본을 열어 이어서 편집할 수 있습니다.</p>
      </div>` : ''}
      <div class="section" id="sec-storageCache">
        <p class="section-title">미디어 캐시</p>
        <p class="hint">${cacheLine}${cache && cache.missing ? ` · 원본을 다시 연결할 파일 ${cache.missing}개` : ''}</p>
        ${storageView.confirm ? `
        <div class="sheet-note warn">타임라인·자막·효과는 그대로 두고 <b>이 프로젝트의 미디어 파일·썸네일·파형 캐시만</b> 지웁니다.
          다른 프로젝트가 쓰는 원본은 남깁니다. 원본은 나중에 '원본 다시 연결'로 다시 붙일 수 있습니다.</div>
        <div class="row wrap">
          <button class="btn danger small" id="btnClearCacheGo" type="button" ${storageView.busy ? 'disabled' : ''}>캐시 비우기</button>
          <button class="btn ghost small" id="btnClearCacheCancel" type="button">취소</button>
        </div>` : `
        <div class="row wrap">
          <button class="btn small" id="btnClearCache" type="button" ${(cache && cache.count) || storageView.busy ? '' : 'disabled'}>이 프로젝트 캐시 비우기 (편집본 유지)</button>
          <button class="btn ghost small" id="btnRelinkMedia" type="button">원본 다시 연결</button>
        </div>`}
        <p class="hint">편집본은 그대로라 캐시를 비워도 타임라인·자막·효과 설정이 살아 있습니다. 다만 미리보기는 비어
          보이므로, 계속 편집하려면 <b>원본 다시 연결</b>로 같은 파일을 골라 주세요.</p>
      </div>
      <div class="section">
        <div class="row wrap">
          <button class="btn primary small" id="btnBackupJson" type="button">project.json 지금 백업</button>
          <button class="btn ghost small" id="btnRetrySave" type="button">다시 저장</button>
          ${conflict ? '<button class="btn ghost small" id="btnOpenLibrary" type="button">프로젝트 보관함</button>' : ''}
        </div>
        <p class="hint">영상·자막·효과 등 편집 내용 전체가 project.json 하나에 담깁니다. 원본 영상 파일은 포함되지 않습니다.</p>
      </div>`;
    if ($('btnBackupJson')) $('btnBackupJson').addEventListener('click', () => {
      X.saveProject(app.project);
      toast('project.json 을 저장했습니다 — 이 파일로 편집 내용을 되살릴 수 있습니다.', 'ok', 4200);
    });
    if ($('btnRetrySave')) $('btnRetrySave').addEventListener('click', async () => {
      await saveNow();
      if (app.sheet && app.sheet.kind === 'storage') renderStorageSheet();
    });
    if ($('btnOpenLibrary')) $('btnOpenLibrary').addEventListener('click', () => { closeSheet(); openProjects(); });
    if ($('btnClearCache')) $('btnClearCache').addEventListener('click', () => {
      storageView.confirm = true;
      renderStorageSheet();
    });
    if ($('btnClearCacheCancel')) $('btnClearCacheCancel').addEventListener('click', () => {
      storageView.confirm = false;
      renderStorageSheet();
    });
    if ($('btnClearCacheGo')) $('btnClearCacheGo').addEventListener('click', () => { clearProjectCache(); });
    if ($('btnRelinkMedia')) $('btnRelinkMedia').addEventListener('click', () => {
      const refs = missingMedia();
      closeSheet();
      openRelinkSheet(refs);
    });
    /* 용량을 모르거나 1.5초 넘게 지난 값이면 다시 계산해 이 자리만 갱신한다 */
    if ((!storageView.cache || Date.now() - (storageView.at || 0) > 1500) && !storageView.loading) refreshStorageCache();
  }

  /* 이 프로젝트의 미디어 캐시 용량 — 목록을 읽는 동안에는 시트를 다시 그리지 않는다 */
  const storageView = { cache: null, at: 0, confirm: false, busy: false, loading: false };

  function fmtBytes(n) {
    const b = Math.max(0, Number(n) || 0);
    if (b >= 1024 * 1024 * 1024) return (b / (1024 * 1024 * 1024)).toFixed(1) + 'GB';
    if (b >= 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + 'MB';
    if (b >= 1024) return Math.round(b / 1024) + 'KB';
    return b + 'B';
  }

  function refreshStorageCache() {
    if (!SE.storage || typeof SE.storage.projectMediaCache !== 'function') return Promise.resolve(null);
    if (storageView.loading) return Promise.resolve(storageView.cache);
    storageView.loading = true;
    return Promise.resolve(SE.storage.projectMediaCache(app.project)).then((info) => {
      storageView.loading = false;
      const prev = storageView.cache;
      storageView.cache = info || null;
      storageView.at = Date.now();
      const same = !!(prev && info && prev.count === info.count && prev.bytes === info.bytes);
      if (!same && app.sheet && app.sheet.kind === 'storage') renderStorageSheet();
      return storageView.cache;
    }).catch(() => {
      storageView.loading = false;
      /* 실패해도 '0개'로 두어 다시 그리기를 반복하지 않는다 */
      storageView.cache = { ids: [], count: 0, bytes: 0, missing: 0, total: 0, error: true };
      storageView.at = Date.now();
      return null;
    });
  }

  /* '이 프로젝트 캐시 비우기 (편집본 유지)' — 저장 레코드 + 메모리의 라이브러리 항목/버퍼를 함께 비운다 */
  async function clearProjectCache() {
    if (storageView.busy) return 0;
    if (!SE.storage || typeof SE.storage.clearProjectMediaCache !== 'function') return 0;
    storageView.busy = true;
    let res = null;
    try {
      res = await SE.storage.clearProjectMediaCache(app.project);
    } catch (e) {
      res = { ok: false, cleared: [], bytes: 0, error: e && e.message ? e.message : String(e) };
    }
    storageView.busy = false;
    storageView.confirm = false;
    storageView.cache = null;
    const cleared = (res && res.cleared) || [];
    for (const id of cleared) {
      try { if (app.mixer && app.mixer.dropMedia) app.mixer.dropMedia(id); } catch (e) { /* ignore */ }
      try { if (app.player && app.player.dropAudioCache) app.player.dropAudioCache(id); } catch (e) { /* ignore */ }
      try { if (SE.library && SE.library.dispose) SE.library.dispose(id); } catch (e) { /* ignore */ }
    }
    /* 편집본은 그대로 — 타임라인·미리보기만 다시 그린다 (저장 내용은 건드리지 않는다) */
    try { app.player.sync(true); } catch (e) { /* ignore */ }
    drawPreview();
    if (app.timeline) app.timeline.render();
    refreshToolbar();
    refreshSaveChip();
    if (app.sheet && app.sheet.kind === 'storage') renderStorageSheet();
    if (res && res.ok === false) toast(res.error || '캐시를 비우지 못했습니다.', 'err', 5200);
    else if (!cleared.length) toast('비울 미디어 캐시가 없습니다 — 이 프로젝트의 원본이 이미 기기에 없습니다.', 'ok', 3600);
    else toast(`이 프로젝트 캐시를 비웠습니다 — ${cleared.length}개 · ${fmtBytes(res.bytes)} (편집본은 그대로). 원본은 '원본 다시 연결'로 다시 붙일 수 있습니다.`, 'ok', 6200);
    return cleared.length;
  }

  /* ---------------------------------------------------------------- 프로젝트 보관함
     편집은 프로젝트마다 따로 저장된다 (SE.storage 의 projects 스토어).
     · 열기/전환: 지금 작업을 먼저 저장하고, 보관함의 그 프로젝트를 앱으로 불러온다.
     · 새로 만들기 / 이름 바꾸기 / 복제 / 삭제(확인 한 번) 를 이 모달에서 한다. */
  const projectsView = { renameId: '', confirmId: '', items: [] };

  function fmtProjWhen(ms) {
    const t = Number(ms) || 0;
    if (!t) return '';
    const d = new Date(t);
    const now = new Date();
    const pad = (n) => (n < 10 ? '0' + n : String(n));
    const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    const sameDay = d.getFullYear() === now.getFullYear()
      && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    if (sameDay) return '오늘 ' + hm;
    if (d.getFullYear() === now.getFullYear()) return (d.getMonth() + 1) + '월 ' + d.getDate() + '일 ' + hm;
    return d.getFullYear() + '. ' + (d.getMonth() + 1) + '. ' + d.getDate() + '.';
  }
  function fmtProjLen(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const m = Math.floor(s / 60);
    const r = Math.floor(s % 60);
    return m + ':' + (r < 10 ? '0' + r : String(r));
  }
  function projMetaLine(p) {
    const bits = [];
    if (p.updatedAt) bits.push(fmtProjWhen(p.updatedAt) + ' 수정');
    bits.push(p.durationSec ? fmtProjLen(p.durationSec) : '0:00');
    if (p.ratio) bits.push(String(p.ratio));
    bits.push('클립 ' + (Number(p.clipCount) || 0));
    return bits.join(' · ');
  }

  function projCardHtml(p) {
    const active = !!p.active;
    const thumb = p.thumb
      ? `<img src="${esc(p.thumb)}" alt="">`
      : SE.icons.icon('film', '', 20);
    const editing = projectsView.renameId === p.id;
    const confirming = projectsView.confirmId === p.id;
    const head = editing ? `
      <div class="proj-rename">
        <label class="proj-name-field"><span>프로젝트 이름</span>
          <input type="text" class="proj-name-input" maxlength="80" value="${esc(p.name)}" aria-label="프로젝트 이름">
        </label>
        <div class="proj-row">
          <button class="proj-btn primary" type="button" data-proj="save">저장</button>
          <button class="proj-btn ghost" type="button" data-proj="cancel">취소</button>
        </div>
      </div>` : `
      <button class="proj-open" type="button" data-proj="open" aria-label="${esc(p.name)} 열기">
        <span class="proj-thumb${p.thumb ? '' : ' empty'}">${thumb}</span>
        <span class="proj-body">
          <b class="proj-name">${esc(p.name)}</b>
          <em class="proj-meta">${esc(projMetaLine(p))}</em>
        </span>
        ${active ? '<span class="proj-now">사용 중</span>' : ''}
      </button>
      <div class="proj-row">
        <button class="proj-btn" type="button" data-proj="rename">이름 바꾸기</button>
        <button class="proj-btn" type="button" data-proj="duplicate">복제</button>
        <button class="proj-btn danger" type="button" data-proj="delete">삭제</button>
      </div>`;
    return `<article class="proj-card${active ? ' sel' : ''}${editing ? ' renaming' : ''}" data-project-id="${esc(p.id)}" role="listitem">
      ${head}
      ${confirming ? `
      <div class="proj-confirm">
        <span>「${esc(p.name)}」을(를) 삭제할까요? 되돌릴 수 없습니다.</span>
        <div class="proj-row">
          <button class="proj-btn danger" type="button" data-proj="confirm-delete">삭제</button>
          <button class="proj-btn ghost" type="button" data-proj="cancel">취소</button>
        </div>
      </div>` : ''}
    </article>`;
  }

  function projectsOpen() {
    const layer = $('projectLibrary');
    return !!(layer && !layer.hidden);
  }

  async function openProjects(focusName = false) {
    const layer = $('projectLibrary');
    if (!app.sessionReady || app.restoring || app.exporting || saveSuspended || projectsOpen()) return;
    app.player.pause();
    projectsView.renameId = '';
    projectsView.confirmId = '';
    $('projectNewName').value = '';
    $('btnProjects').setAttribute('aria-expanded', 'true');
    layer.hidden = false;
    $('projectsList').textContent = '불러오는 중…';
    (focusName ? $('projectNewName') : $('btnProjectsClose')).focus();
    // 메뉴 열람만으로 수정 시각과 저장 세대를 바꾸지 않는다.
    if (SE.storage.saveStatus().status === 'dirty') await flushSave();
    await renderProjects();
    refreshSaveChip();
  }

  function closeProjects() {
    if (saveSuspended) return;
    $('projectLibrary').hidden = true;
    $('btnProjects').setAttribute('aria-expanded', 'false');
    $('btnProjects').focus();
    projectsView.renameId = '';
    projectsView.confirmId = '';
  }

  async function renderProjects() {
    const list = $('projectsList');
    if (!list) return;
    const items = SE.storage ? await SE.storage.listProjects() : [];
    projectsView.items = items;
    if ($('projectsCount')) $('projectsCount').textContent = items.length + '개';
    syncProjectBadge(items);
    list.innerHTML = items.length
      ? items.map(projCardHtml).join('')
      : '<p class="proj-empty">아직 저장된 프로젝트가 없습니다.<br><b>+ 새 프로젝트</b>로 시작하세요.</p>';
  }

  function setProjectName(name) {
    const title = name || '제목 없음';
    $('currentProjectName').textContent = title;
    $('projectMenuName').textContent = title;
    $('btnProjects').title = title + ' · 새 프로젝트, 최근 프로젝트, 저장 및 백업';
    $('btnProjects').setAttribute('aria-label', '프로젝트 메뉴 · ' + title);
    document.title = title + ' · XynxWebEditor';
  }

  function syncProjectBadge(items) {
    const cur = items.find(p => p.active);
    setProjectName(cur && cur.name);
  }

  /* 지금 작업을 프로젝트에 저장하고, 보관함의 프로젝트를 편집기에 올린다 */
  async function loadActiveProjectFromStorage(reportMissing = true) {
    if (!SE.storage) return false;
    app.restoring = true;
    let fromStore = false;
    try {
      const saved = await SE.storage.loadProject({ includeEmpty: true });
      fromStore = !!(saved && saved.source === 'project');
      if (!fromStore && SE.storage.getActiveProjectId()) throw new Error('저장된 프로젝트를 읽을 수 없습니다.');
      SE.library.disposeAll();
      if (app.bgm) app.bgm.clear();
      try { app.player.pause(); app.player.t = 0; } catch (e) { /* ignore */ }
      app.project = saved && saved.project ? saved.project : S.createProject();
      app.selection = { kind: null, id: null };
      /* 저장된 프로젝트는 그 비율을 그대로, 빈 새 프로젝트는 첫 미디어 비율을 따르게 */
      app.aspectChosen = !!(saved && saved.project && !saved.empty);
      app.sheet = null;
      if ($('sheetLayer')) $('sheetLayer').hidden = true;
      if ($('sheetBody')) $('sheetBody').innerHTML = '';
      if (SE.history && SE.history.reset) SE.history.reset();
      /* 프로젝트가 바뀌면 AI 편집 대화도 새로 시작한다 */
      if (SE.aiEditor && SE.aiEditor.reset) SE.aiEditor.reset();
      syncCanvas();
      app.timeline.render();
      drawPreview();
      updateTransport();
      refreshToolbar();
      refreshUndo();
      await restoreProjectMedia(app.project);
      app.bgm.apply(app.project);
      /* 프로젝트를 바꿔 열 때 — V1·V2·PIP·A2·BGM 전 트랙에서 빠진 원본을 정확히 알린다 */
      const missing = missingMedia();
      if (reportMissing && missing.length) setTimeout(() => reportMissingMedia(missing), 60);
    } catch (err) {
      toast('프로젝트를 열지 못했습니다: ' + (err && err.message ? err.message : err), 'err', 4600);
      return false;
    } finally {
      app.restoring = false;
    }
    /* 저장소에서 그대로 읽은 프로젝트는 새로 쓰지 않는다 (열기만 한 탭이 세대를 올리지 않게) */
    if (fromStore && SE.storage.markClean) SE.storage.markClean();
    else markDirty();
    if (SE.storage) {
      try { syncProjectBadge(await SE.storage.listProjects()); } catch (e) { /* ignore */ }
    }
    return true;
  }

  async function changeProject(select, reportMissing = true) {
    const db = SE.storage;
    if (!db || !app.sessionReady || app.restoring || app.exporting || saveSuspended) return null;
    saveSuspended = true;
    try {
      const ok = await db.flushProject(() => app.project);
      const result = db.lastSaveResult();
      const used = new Set(db.collectMediaRefs(app.project).map(ref => ref.id));
      const unsaved = SE.library.unsaved().some(item => used.has(item.id));
      if ((!ok && !(result && result.empty)) || unsaved) {
        toast('저장하지 못한 작업이 있어 전환을 멈췄습니다. 저장 상태를 확인하거나 JSON으로 백업하세요.', 'err', 5000);
        return null;
      }
      if (ok && ok.conflict) {
        await renderProjects();
        toast('다른 탭과 충돌해 사본을 만들었습니다. 작업을 확인한 뒤 다시 열어 주세요.', '', 4500);
        return null;
      }
      const previous = db.getActiveProjectId();
      const res = await select(db);
      if (!res || !res.ok) {
        toast((res && res.error) || '프로젝트를 열지 못했습니다.', 'err');
        return null;
      }
      if (!await loadActiveProjectFromStorage(reportMissing)) {
        if (previous) await db.switchProject(previous);
        return null;
      }
      return res;
    } finally {
      saveSuspended = false;
      refreshSaveChip();
    }
  }

  async function switchProjectTo(id) {
    return !!id && !!(await changeProject(db => db.switchProject(id)));
  }

  async function newProject(name = '') {
    const res = await changeProject(db => db.createProject(name));
    if (res) {
      closeProjects();
      toast('「' + res.name + '」 프로젝트를 만들었습니다.', 'ok', 2400);
    }
    return res;
  }

  // 파일을 열어도 기존 작업의 자동 저장 대상은 덮어쓰지 않는다.
  async function importProject(project, file, reportMissing = true) {
    const name = file.name.replace(/\.json$/i, '').slice(0, 80);
    return changeProject(async db => {
      const saved = await db.saveProjectAs('', project, { name });
      return saved.ok ? db.switchProject(saved.id) : saved;
    }, reportMissing);
  }

  async function handleProjectAction(action, card) {
    if (saveSuspended) return;
    const id = card && card.dataset ? card.dataset.projectId : '';
    const hit = projectsView.items.find(p => p.id === id);
    if (!id || !hit) return;
    const list = $('projectsList');
    if (action === 'open') {
      if (hit.active) { closeProjects(); return; }
      const ok = await switchProjectTo(id);
      if (ok) closeProjects();
      if (ok) toast(`「${hit.name}」 프로젝트를 열었습니다.`, 'ok', 3200);
      return;
    }
    if (action === 'rename') {
      projectsView.renameId = id;
      projectsView.confirmId = '';
      await renderProjects();
      const input = list && list.querySelector(`[data-project-id="${id}"] .proj-name-input`);
      if (input) { try { input.focus(); input.select(); } catch (e) { /* ignore */ } }
      return;
    }
    if (action === 'save') {
      const input = card.querySelector('.proj-name-input');
      const res = await SE.storage.renameProject(id, input ? input.value : '');
      if (!res || !res.ok) { toast((res && res.error) || '이름을 바꾸지 못했습니다.', 'err', 3200); return; }
      projectsView.renameId = '';
      await renderProjects();
      toast('프로젝트 이름을 바꿨습니다.', 'ok', 2200);
      return;
    }
    if (action === 'duplicate') {
      const res = await SE.storage.duplicateProject(id);
      if (!res || !res.ok) { toast((res && res.error) || '복제하지 못했습니다.', 'err', 3200); return; }
      await renderProjects();
      toast(`「${res.name}」 로 복제했습니다.`, 'ok', 2600);
      return;
    }
    if (action === 'delete') {
      projectsView.confirmId = id;
      projectsView.renameId = '';
      await renderProjects();
      return;
    }
    if (action === 'cancel') {
      projectsView.confirmId = '';
      projectsView.renameId = '';
      await renderProjects();
      return;
    }
    if (action === 'confirm-delete') {
      const res = await SE.storage.deleteProject(id);
      projectsView.confirmId = '';
      if (!res || !res.ok) { toast((res && res.error) || '삭제하지 못했습니다.', 'err', 3200); return; }
      if (res.deletedActive) await loadActiveProjectFromStorage();
      await renderProjects();
      toast(`「${hit.name}」 프로젝트를 삭제했습니다.`, 'ok', 2800);
    }
  }

  /* ---------------------------------------------------------------- 그리기 */
  const PREVIEW_MIN_W = 240;      /* 너무 작은 백업 버퍼는 글자가 뭉개진다 */
  const PREVIEW_MAX_W = 540;      /* 고해상도 폰(DPR 3)에서도 프레임 비용을 묶어 둔다 */
  const PREVIEW_MAX_W_DESKTOP = 1280;  /* 데스크톱 — 1080p급 선명도(출력 해상도는 넘지 않는다) */
  let previewCtx = null;

  /* 이 기기의 프리뷰 백업 버퍼 최대 폭 — 폰은 540(프레임 비용), 맥·윈도우는 1280(선명도).
     판별은 내보내기 엔진이 쓰는 것과 같은 isMobileDevice() 하나로 맞춘다. */
  function previewMaxW() {
    try {
      if (SE.exporters && typeof SE.exporters.isMobileDevice === 'function' && SE.exporters.isMobileDevice()) {
        return PREVIEW_MAX_W;
      }
    } catch (e) { /* 판별 실패 → 데스크톱 */ }
    return PREVIEW_MAX_W_DESKTOP;
  }
  let previewBackingKey = '';

  /* 프리뷰 캔버스의 화면 크기(px) — 예전 레이아웃(max-width/height + auto)과 같은 결과:
     .preview-wrap 안에 프로젝트 비율을 지킨 채 꼭 맞게. 캔버스의 픽셀 수와 분리해 둔다
     (픽셀 수를 줄여도 화면 크기는 그대로 — 프리뷰가 작아지지 않는다). */
  function previewFit() {
    const wrap = $('previewWrap');
    const outW = app.project.output.width || 1080;
    const outH = app.project.output.height || 1920;
    const aspect = outW / Math.max(1, outH);
    const availW = wrap ? wrap.clientWidth : 0;
    const availH = wrap ? wrap.clientHeight : 0;
    if (!(availW > 8 && availH > 8)) return { cssW: 0, cssH: 0, aspect };
    const w = Math.max(1, Math.floor(Math.min(availW, availH * aspect)));
    const h = Math.max(1, Math.floor(w / aspect));
    return { cssW: w, cssH: h, aspect };
  }

  /* 프리뷰 캔버스의 실제 픽셀 수 — 화면에 보이는 크기(×DPR)에 맞춘다.
     예전에는 항상 출력 해상도(1080×1920)로 그려서, 217×385 로 보이는 프리뷰에 매 프레임
     200만 픽셀을 채웠다(영상 소스 drawImage 한 장에 10ms+, 60fps 예산의 대부분).
     보이는 만큼만 그리면 같은 화면을 약 1/10 비용으로 그린다. 내보내기·렌더는
     별도 캔버스를 출력 해상도로 그대로 쓴다(export.js) — 이 함수는 미리보기만 바꾼다. */
  function previewBacking(fit) {
    const outW = app.project.output.width || 1080;
    const outH = app.project.output.height || 1920;
    const box = fit || previewFit();
    if (!(box.cssW > 0)) return [outW, outH];   /* 아직 레이아웃 전 — 출력 해상도로 둔다 */
    const dpr = Math.min(3, Math.max(1, global.devicePixelRatio || 1));
    const shown = Math.round(box.cssW * dpr);
    /* 출력 해상도를 넘지 않게(더 선명해도 의미 없다) · 최소 폭은 지키고 최대 비용은 묶는다 */
    const w = Math.min(outW, previewMaxW(), Math.max(PREVIEW_MIN_W, shown));
    const h = Math.max(2, Math.round(w * outH / Math.max(1, outW)));
    return [w, h];
  }

  function syncCanvas() {
    const canvas = $('preview');
    if (!canvas) return;
    const fit = previewFit();
    if (fit.cssW > 0) {
      const cw = fit.cssW + 'px';
      const chh = fit.cssH + 'px';
      if (canvas.style.width !== cw) canvas.style.width = cw;
      if (canvas.style.height !== chh) canvas.style.height = chh;
    } else if (canvas.style.width) {
      canvas.style.width = '';
      canvas.style.height = '';
    }
    const size = previewBacking(fit);
    const key = size[0] + 'x' + size[1];
    if (previewBackingKey !== key) {
      previewBackingKey = key;
      if (canvas.width !== size[0]) canvas.width = size[0];
      if (canvas.height !== size[1]) canvas.height = size[1];
      previewCtx = null;      /* 크기가 바뀌면 컨텍스트 상태도 새로 잡는다 */
    }
    canvas.setAttribute('aria-label', `${app.project.aspect || '사용자 지정'} 미리보기`);
    syncAspectChips();
  }

  /* 화면 크기·패널 열림으로 프리뷰 상자가 달라졌을 때 — 캔버스 픽셀 수만 따라 맞춘다 */
  function syncPreviewSize() {
    const before = previewBackingKey;
    syncCanvas();
    if (before !== previewBackingKey) drawPreview();
  }

  function syncAspectChips() {
    const cur = app.project.aspect || S.aspectByRatio(app.project.output.width, app.project.output.height);
    document.querySelectorAll('[data-aspect]').forEach(btn => {
      const on = btn.dataset.aspect === cur;
      btn.classList.toggle('sel', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  /* 오디오 컨텍스트 상태 읽기 — 첫 터치에서 깨울지 판단하는 데 쓴다(v55).
     iOS 는 'suspended' 외에 전화·알림 뒤 'interrupted' 도 돌려준다 — 둘 다 깨워야 한다. */
  function audioCtx() {
    try { return (SE.sfx && SE.sfx.sharedContext) ? SE.sfx.sharedContext() : null; }
    catch (e) { return null; }
  }
  function audioAsleep() {
    const c = audioCtx();
    return !!c && c.state !== 'running';
  }

  function requestDraw() {
    if (drawPending) return;
    drawPending = true;
    requestAnimationFrame(() => { drawPending = false; drawPreview(); });
  }

  function drawPreview() {
    const canvas = $('preview');
    if (!canvas) return;
    const ctx = previewCtx || (previewCtx = canvas.getContext('2d', { alpha: false }));
    const t = app.player ? app.player.currentTime() : 0;
    /* 미디어가 없으면 안전영역 점선·상단 UI 안내를 그리지 않는다 — 빈 캔버스를 깔끔하게 */
    const guides = !!($('safeZone') && $('safeZone').checked)
      && (S.hasVisualMedia ? S.hasVisualMedia(app.project) : S.hasContent(app.project));
    R.drawFrame(ctx, app.project, t, {
      getSource,
      getPipSource,
      guides,
      /* 재생 중에만 보간 품질을 낮춘다 — 멈춘 화면·내보내기는 high */
      playing: !!(app.player && app.player.playing),
    });
    updateOverlay();
  }

  /* 회전할 수 있는 선택 항목 — 클립(V1)·자유 레이어(V2)·PIP. 자막은 회전하지 않는다. */
  function rotatableSelection() {
    const sel = app.selection || {};
    if (sel.kind === 'clip') return selectedClip();
    if (sel.kind === 'layer') return findLayer(sel.id);
    if (sel.kind === 'pip') return (app.project.pips || []).find(p => p.id === sel.id) || selectedPip();
    return null;
  }

  /* 프리뷰 회전 손잡이 드래그 — 박스 중심에서 손가락까지의 각도 변화를 그대로 각도로 쓴다.
     0°/±90°/180° 근처(4°)는 가볍게 붙고, 도는 동안 각도를 토스트로 보여 준다. */
  const ROT_SNAP = [0, 90, -90, 180, -180];
  function startRotationDrag(e) {
    const item = rotatableSelection();
    if (!item || !$('pvSel')) return;
    const box = $('pvSel').getBoundingClientRect();
    const cx = box.left + box.width / 2;
    const cy = box.top + box.height / 2;
    const startDeg = S.rotationOf(item);
    const startAng = Math.atan2(e.clientY - cy, e.clientX - cx);
    const pid = e.pointerId;
    SE.history.begin('화면 회전');
    const move = (ev) => {
      if (ev.pointerId !== undefined && pid !== undefined && ev.pointerId !== pid) return;
      const ang = Math.atan2(ev.clientY - cy, ev.clientX - cx);
      let deg = S.normalizeRotation(startDeg + (ang - startAng) * 180 / Math.PI);
      for (const t of ROT_SNAP) if (Math.abs(deg - t) <= 4) deg = t;
      item.rotation = S.round(deg, 1);
      touch();
      pushRotToast(item.rotation);
    };
    const up = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      SE.history.end();
      commit();
      if (app.timeline) app.timeline.render();
      pushRotToast(S.rotationOf(item));
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  }

  /* 회전 각도 토스트 — 같은 자리에서 계속 바뀐다 (쌓이지 않는다) */
  function pushRotToast(deg) {
    toast(`화면 회전 ${Math.round(deg)}°`, '', 1100, { key: 'pv-rot' });
  }

  /* 선택한 자막/PIP/클립의 점선 박스 + 중앙 스냅 가이드 (캔버스 위 좌표 → 화면 좌표)
     · 클립(V1)·PIP·자유 레이어는 하늘색 바운딩 박스 + 모서리 핸들로 "지금 화면에서 차지한 영역"을 보여 준다.
     · 이 박스는 DOM 오버레이(.pv-sel)라 프리뷰에만 보이고 영상 내보내기/렌더에는 절대 들어가지 않는다. */
  function updateOverlay() {
    const pvSel = $('pvSel');
    const pvGuide = $('pvGuide');
    if (!pvSel || !pvGuide) return;
    const canvas = $('preview');
    const wrap = $('previewWrap');
    const sub = selectedSub();
    const pip = selectedPip();
    const clipSel = selectedClip();
    const isLayerSel = app.selection.kind === 'layer';
    let show = false;
    let boxKind = '';
    if (sub && String(sub.text || '').trim()) {
      const t = app.player.currentTime();
      if (t >= sub.start - 0.001 && t <= sub.end + 0.001) {
        const ctx = canvas.getContext('2d');
        const L = R.layoutSubtitle(ctx, sub, canvas.width, canvas.height);
        const cr = canvas.getBoundingClientRect();
        const wr = wrap.getBoundingClientRect();
        const sc = cr.width / (canvas.width || 1);
        pvSel.style.left = (cr.left - wr.left + L.box.x * sc) + 'px';
        pvSel.style.top = (cr.top - wr.top + L.box.y * sc) + 'px';
        pvSel.style.width = (L.box.w * sc) + 'px';
        pvSel.style.height = (L.box.h * sc) + 'px';
        $('pvTag').textContent = '자막 · 탭 편집 · 드래그 이동';
        show = true;
      }
    } else if (pip) {
      const t = app.player.currentTime();
      const src = getPipSource(pip);
      if (src && t >= pip.start - 0.001 && t <= pip.start + pip.duration + 0.001) {
        const r = R.pipRect(pip, canvas.width, canvas.height, src, t);
        const cr = canvas.getBoundingClientRect();
        const wr = wrap.getBoundingClientRect();
        const sc = cr.width / (canvas.width || 1);
        pvSel.style.left = (cr.left - wr.left + r.x * sc) + 'px';
        pvSel.style.top = (cr.top - wr.top + r.y * sc) + 'px';
        pvSel.style.width = (r.w * sc) + 'px';
        pvSel.style.height = (r.h * sc) + 'px';
        $('pvTag').textContent = 'PIP · 드래그 이동 · 핀치 크기';
        boxKind = 'pip';
        show = true;
      }
    } else if (clipSel) {
      /* 선택된 V1 클립 / 자유 트랙 레이어 — 화면에서 실제로 그려지는 영역을 감싼다 */
      const t = app.player.currentTime();
      const map = S.mapOutputTime(app.project, t);
      const active = isLayerSel
        ? (t >= S.num(clipSel.tlStart, 0) - 0.001 && t <= S.layerEnd(clipSel) + 0.001)
        : !!(map.clip && !map.pastEnd && map.clip.id === clipSel.id);
      const src = getSource(clipSel);
      let rect = null;
      if (active && src) {
        if (isLayerSel) {
          const lr = R.layerRect(clipSel, canvas.width, canvas.height, src);
          rect = { x: lr.x, y: lr.y, w: lr.w, h: lr.h };
        } else {
          rect = R.clipRect(clipSel, canvas.width, canvas.height, map.local, src);
        }
      }
      if (rect) {
        /* 캔버스 밖으로 나간 부분은 캔버스 경계에 맞춰 핸들이 화면 안에 보이게 */
        const x0 = Math.max(0, rect.x);
        const y0 = Math.max(0, rect.y);
        const x1 = Math.min(canvas.width, rect.x + rect.w);
        const y1 = Math.min(canvas.height, rect.y + rect.h);
        if (x1 - x0 > 2 && y1 - y0 > 2) {
          const cr = canvas.getBoundingClientRect();
          const wr = wrap.getBoundingClientRect();
          const sc = cr.width / (canvas.width || 1);
          pvSel.style.left = (cr.left - wr.left + x0 * sc) + 'px';
          pvSel.style.top = (cr.top - wr.top + y0 * sc) + 'px';
          pvSel.style.width = ((x1 - x0) * sc) + 'px';
          pvSel.style.height = ((y1 - y0) * sc) + 'px';
          const zoom = isLayerSel ? (clipSel.scale === undefined ? 1 : clipSel.scale) : (rect.zoom === undefined ? 1 : rect.zoom);
          $('pvTag').textContent = (isLayerSel ? '레이어' : '클립')
            + ` ${Math.round(zoom * 100)}% · 핀치로 축소 · 드래그 이동`;
          boxKind = 'clip';
          show = true;
        }
      }
    }
    /* 선택 항목의 회전 각도 — 박스 자체를 같은 각도로 돌리고(안쪽 손잡이도 함께 돈다) 회전 손잡이를 보인다.
       자막은 회전 대상이 아니다. */
    const rotItem = show ? rotatableSelection() : null;
    const rotDeg = rotItem ? S.rotationOf(rotItem) : 0;
    pvSel.style.transform = rotDeg ? `rotate(${rotDeg}deg)` : '';
    pvSel.dataset.rotatable = rotItem ? '1' : '0';
    /* 박스가 위쪽에 붙어 있으면 손잡이가 프리뷰 밖으로 나간다 — 박스 안으로 들인다 */
    const boxTop = parseFloat(pvSel.style.top || '0') || 0;
    pvSel.classList.toggle('knob-in', boxTop < 48);
    if ($('pvRot')) $('pvRot').hidden = !rotItem;
    if ($('pvRotLine')) $('pvRotLine').hidden = !rotItem;
    pvSel.hidden = !show;
    pvSel.classList.toggle('clip', boxKind === 'clip');
    pvSel.classList.toggle('pip', boxKind === 'pip');

    const guideOn = !!(app.gesture && app.gesture.snapX && show);
    pvGuide.hidden = !guideOn;
    if (guideOn) {
      const cr = canvas.getBoundingClientRect();
      const wr = wrap.getBoundingClientRect();
      pvGuide.style.left = (cr.left - wr.left + cr.width / 2) + 'px';
    }
    const drop = $('dropHint');
    if (drop) drop.hidden = S.hasContent(app.project);
  }

  /* 재생 중에는 프레임마다 불린다 — 바뀐 글자·아이콘만 DOM 에 쓴다.
     (예전에는 매 프레임 재생 아이콘 SVG 를 innerHTML 로 다시 만들고 시간·클립 칩을
      무조건 다시 썼다. 2분+ 프로젝트에서 프레임마다 스타일 계산을 유발했다) */
  const transportCache = { time: '', total: '', chip: '', playing: null };

  function setText(id, text, key) {
    if (transportCache[key] === text) return;
    const node = $(id);
    if (node) node.textContent = text;
    transportCache[key] = text;
  }

  function updateTransport() {
    if (!app.player) return;
    const t = app.player.currentTime();
    const total = S.duration(app.project);
    setText('timeCur', S.fmtTime(t, true), 'time');
    setText('timeTotal', S.fmtTime(total, true), 'total');
    if ($('dockTotal')) setText('dockTotal', S.fmtTime(total, true), 'total');
    const tl = S.timeline(app.project);
    const idx = (S.mapOutputTime(app.project, Math.min(t, Math.max(0, total - 0.001))).index || 0) + 1;
    setText('clipChip', `클립 ${tl.items.length ? Math.min(idx, tl.items.length) : 0}/${tl.items.length}`, 'chip');
    const playing = app.player.playing;
    const playBtn = $('btnPlay');
    if (playBtn && transportCache.playing !== playing) {
      transportCache.playing = playing;
      playBtn.innerHTML = SE.icons.icon(playing ? 'pause' : 'play', 'play-ico', 15);
      playBtn.setAttribute('aria-label', playing ? '일시정지' : '재생');
      playBtn.setAttribute('aria-pressed', playing ? 'true' : 'false');
    }
    if (app.timeline) app.timeline.updatePlayhead();
    refreshKeyframeBtn();
  }

  function touch() {
    markDirty();
    requestDraw();
    updateTransport();
  }

  function commit() {
    /* v64 — 자석 붙이기(자동 붙임)가 켜져 있으면 어떤 경로로 편집했든 빈틈 없이 이어 붙인다
       (타임라인 드래그·시트 길이 입력·AI 편집·붙여넣기 모두 같은 규칙) */
    if (app.project && app.project.magnet) S.closeAllGaps(app.project);
    if (S.syncTracks) S.syncTracks(app.project);
    if (S.preparePips) S.preparePips(app.project);
    if (S.prepareSfx) S.prepareSfx(app.project);
    /* 클립·레이어·PIP 가 줄었으면 슬롯 <video> 를 즉시 회수한다 —
       재생 중에 삭제하고 일시정지해도 사라진 요소가 계속 재생되던 문제 */
    pruneSurfaces(app.project);
    markDirty();
    requestDraw();
    updateTransport();
    refreshToolbar();
    refreshUndo();
    refreshSheet();
    if (app.timeline) app.timeline.render();
  }

  /* ================================================================ v64 — V1 자유 배치 · 자석 붙이기
     자석 붙이기(OFF 기본)가 켜져 있으면 클립 추가·길이 조절·삭제 뒤 빈 공간을 닫아
     캡컷처럼 빈틈 없이 이어 붙인다. 꺼져 있으면 클립은 제자리를 지키고 빈 공간이 남는다. */
  function paintMagnetBtn() {
    const btn = $('btnAutoJoin');
    if (!btn) return;
    const on = !!app.project.magnet;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.title = on
      ? '자석 붙이기 켜짐 — 클립이 빈틈 없이 이어 붙습니다 (누르면 끄기 · 자유 배치)'
      : '자석 붙이기 꺼짐 — 자유 배치 (빈 공간 허용) · 누르면 켜기 (캡컷식 자동 붙임)';
  }

  function applyMagnetIfOn() {
    if (!app.project || !app.project.magnet) return 0;
    return S.closeAllGaps(app.project);
  }

  function toggleMagnet() {
    SE.history.before('자석 붙이기');
    const on = S.setMagnet(app.project, !app.project.magnet);
    commit();
    paintMagnetBtn();
    flushSave();
    toast(on
      ? '자석 붙이기 켜짐 — 클립 추가·길이 조절·삭제 시 빈틈 없이 이어 붙습니다.'
      : '자석 붙이기 꺼짐 — 자유 배치. 클립 길이를 줄여도 뒤 클립은 제자리에 있습니다.', 'ok', 2600);
    return on;
  }

  /* V1 빈 공간을 한 번에 당긴다 (0초부터 빈틈 없이) */
  function closeAllV1Gaps() {
    const gaps = S.v1Gaps(app.project);
    if (!gaps.length) { toast('V1 에 빈 공간이 없습니다.', '', 1600); return 0; }
    SE.history.before('빈 공간 당기기');
    const total = gaps.reduce((n, g) => n + g.duration, 0);
    S.closeAllGaps(app.project);
    commit();
    flushSave();
    toast(`빈 공간 ${gaps.length}곳(합 ${total.toFixed(2)}초)을 당겨 붙였습니다.`, 'ok', 2400);
    return gaps.length;
  }

  function closeGapBeforeClip(clipId) {
    const gap = S.gapBeforeClip(app.project, clipId);
    if (gap <= S.GAP_EPS) { toast('이 클립 앞에 빈 공간이 없습니다.', '', 1600); return 0; }
    SE.history.before('앞 빈 공간 붙이기');
    S.closeGapBefore(app.project, clipId);
    commit();
    flushSave();
    toast(`앞 빈 공간 ${gap.toFixed(2)}초를 당겨 붙였습니다.`, 'ok', 1800);
    return gap;
  }

  /* V1 클립 삭제 — mode: 'inplace'(빈 공간 유지, 기본) | 'ripple'(뒤 클립 당기기) */
  function deleteClipById(clipId, mode) {
    const clips = app.project.clips || [];
    const i = clips.findIndex(c => c.id === clipId);
    if (i < 0) return false;
    const title = mode === 'ripple' ? '클립 리플 삭제' : '클립 삭제';
    SE.history.before(title);
    if (mode === 'ripple') {
      S.rippleDeleteClip(app.project, clipId);
    } else {
      S.deleteClipInPlace(app.project, clipId);
      if (app.project.magnet) S.closeAllGaps(app.project);
    }
    const last = clips[clips.length - 1];
    if (last) last.transition = { type: 'none', duration: S.DEFAULT_TRANSITION.duration };
    app.selection = { kind: null, id: null };
    /* 지운 자리(앞 클립 끝)로 플레이헤드 — 기존 삭제 규칙 그대로 */
    if (!clips.length || i === 0) app.player.seek(0);
    else app.player.seek(S.clipEnd(app.project, clips[i - 1]));
    S.prepareSubtitles(app.project);
    commit();
    flushSave();
    toast(mode === 'ripple' ? '클립을 지우고 뒤 클립을 당겼습니다.' : '클립을 삭제했습니다. (빈 공간은 그대로)', 'ok', 1900);
    return true;
  }

  /* 우클릭한 클립을 플레이헤드에서 분할 */
  function splitClipAtPlayhead(clipId) {
    const t = app.player.currentTime();
    const it = S.timeline(app.project).items.find(x => x.clip.id === clipId);
    if (!it) return false;
    if (t <= it.outStart + S.CLIP_MIN * 0.5 || t >= it.outEnd - S.CLIP_MIN * 0.5) {
      toast('플레이헤드를 이 클립 안(양끝에서 조금 안쪽)으로 옮기면 그 자리에서 나뉩니다.', 'err', 2800);
      return false;
    }
    return splitAtTime(t);
  }

  /* ---------------------------------------------------------------- 클립 생성/추가 */
  function makeClip(item) {
    return S.createClip({
      kind: item.kind === 'image' ? 'image' : 'video',
      mediaId: item.id,
      name: item.name,
      width: item.width,
      height: item.height,
      sourceDuration: item.duration,
      start: 0,
      end: item.kind === 'image' ? S.IMAGE_DEFAULT_DURATION : (item.duration || 5),
      speed: 1,
      volume: 1,
      muted: false,
      crop: { zoom: 1, panX: 0, panY: 0 },
      filter: { preset: 'none', brightness: 0, contrast: 1, saturation: 1 },
      transition: { type: 'none', duration: S.DEFAULT_TRANSITION.duration },
    });
  }

  function unboundClips() {
    /* mediaId 가 없거나, 이 기기에 그 미디어가 없는 클립 */
    /* 모션 카드는 원본 미디어가 없는 것이 정상이다 — 다시 연결 대상이 아니다 */
    return (app.project.clips || []).filter(c => c && c.kind !== 'motion' && (!c.mediaId || !SE.library.get(c.mediaId)));
  }

  function bindMediaToUnbound(item) {
    let bound = 0;
    for (const clip of unboundClips()) {
      if (item.kind === 'image' && clip.kind !== 'image') continue;
      clip.mediaId = item.id;
      if (!clip.name) clip.name = item.name;
      clip.width = item.width;
      clip.height = item.height;
      clip.sourceDuration = item.duration;
      if (clip.kind === 'video') {
        clip.start = Math.min(clip.start, Math.max(0, item.duration - 0.2));
        clip.end = Math.min(clip.end || item.duration, item.duration);
        if (clip.end - clip.start < S.CLIP_MIN) clip.end = Math.min(item.duration, clip.start + S.CLIP_MIN);
      }
      bound += 1;
    }
    return bound;
  }

  /* 같은 File 객체가 한 번의 선택으로 두 번 처리되는 것을 막는다.
     라벨(label for=) 중복 클릭·더블탭·중복 change 이벤트로 같은 선택이 두 번 들어오면
     클립이 두 벌 생겨 '고르지 않은 클립이 끼어든' 것처럼 보였다 (v57).
     File 객체 동일성으로 보므로, 사용자가 같은 파일을 다시 고르는 정상 동작은 막지 않는다. */
  const seenFiles = new WeakSet();
  function freshFiles(list) {
    const out = [];
    for (const f of Array.from(list || [])) {
      if (!f || typeof f !== 'object') continue;
      if (seenFiles.has(f)) continue;
      seenFiles.add(f);
      out.push(f);
    }
    return out;
  }

  /* ---------------------------------------------------------------- 미디어 가져오기 (ui-import.js)
     가져오기 화면·고르면 바로 넣기·누락 원본 다시 연결·샘플 시작은 ui-import.js 로 분리했다.
     여기서는 기존 호출 이름을 그대로 유지하는 얇은 위임만 둔다 (E2E·단축키·드롭 경로 호환). */
  const importUi = (SE.uiImport && typeof SE.uiImport.create === 'function')
    ? SE.uiImport.create({
      app, $, esc, toast, S,
      openMedia: (file, job, opts) => openMedia(file, job, opts),
      insertMediaItems: (items) => insertMediaItems(items),
      applyBgmItem: (item, opts) => applyBgmItem(item, opts),
      unboundClips: () => unboundClips(),
      bindToUnbound: (item) => bindToUnbound(item),
      freshFiles: (list) => freshFiles(list),
      commit: () => commit(),
      markDirty: () => markDirty(),
      openSheet: (kind, id, focus) => openSheet(kind, id, focus),
      closeSheet: () => closeSheet(),
      drawPreview: () => drawPreview(),
      updateTransport: () => updateTransport(),
      refreshToolbar: () => refreshToolbar(),
      timelineRender: () => { if (app.timeline) app.timeline.render(); },
      importProject: (project, file) => importProject(project, file, false),
      readProject: (file) => X.readProjectFile(file),
      afterRelink: () => {
        S.prepareSubtitles(app.project);
        app.player.sync(true);
        drawPreview();
        refreshToolbar();
        markDirty();
      },
    })
    : null;

  /* 드래그&드롭 한 길 — 폴더·project.json 이면 폴더 흐름, 아니면 종전처럼 바로 타임라인에 */
  function handleDropped(dataTransfer, ev) {
    if (!dataTransfer) return;
    /* 한 번의 드롭이 두 곳에서 처리되는 것을 막는다 — 미리보기·시트·document 리스너가
       겹쳐 돌면 같은 영상이 두 번 들어가거나, 원본 연결한 폴더가 클립으로도 들어왔다. */
    if (ev && ev.__xynxDropHandled) return;
    if (ev) ev.__xynxDropHandled = true;
    if (importUi && importUi.dropEntries) {
      const entries = importUi.dropEntries(dataTransfer);
      if (entries.some(en => en && en.isDirectory)) { importUi.openDroppedEntries(entries); return; }
    }
    /* 파일 목록은 여기서 걸러 두지 않는다 — 중복 방지는 실제로 넣는 importFiles 가 한다
       (여기서 freshFiles 로 표시해 버리면 곧바로 부르는 addFiles 가 '이미 본 파일'로 건너뛴다) */
    const files = Array.from((dataTransfer && dataTransfer.files) || []);
    if (!files.length) return;
    if (importUi && files.some(f => importUi.isJsonFile && importUi.isJsonFile(f))) {
      importUi.openFilesAsProject(files);
      return;
    }
    addFiles(files);
  }

  function openMediaImport(opts) {
    if (!importUi) { $('fileMedia').click(); return; }
    return importUi.open(opts);
  }
  function closeMediaImport(opts) {
    if (!importUi) return;
    return importUi.close(opts);
  }
  function mediaImportOpen() {
    return !!(importUi && importUi.isOpen && importUi.isOpen());
  }
  function importFiles(files) {
    return importUi ? importUi.importFiles(files) : Promise.resolve(0);
  }
  function openRelinkSheet(refs) {
    return importUi ? importUi.openRelink(refs) : 0;
  }
  function missingMedia() {
    return importUi && importUi.missingRefs ? importUi.missingRefs() : [];
  }
  /* 프로젝트를 열었는데 원본이 없을 때 — 전 트랙 누락 목록을 정확히 안내하고 재연결 시트를 연다 */
  function reportMissingMedia(refs, opts) {
    const list = refs || missingMedia();
    if (!list.length) return 0;
    const bits = [];
    let v1 = 0;
    for (const r of list) if ((r.where || []).some(w => /^V1/.test(w))) v1 += 1;
    if (v1) bits.push('V1 클립 ' + v1 + '개');
    const others = list.length - v1;
    if (others) bits.push('다른 트랙 원본 ' + others + '개');
    toast(`원본이 없는 미디어 ${list.length}개(${bits.join(' · ')}) — 골라서 다시 연결하세요.`, 'err', 6000);
    if (!(opts && opts.silent)) openRelinkSheet(list);
    return list.length;
  }

  /* 파일 하나를 열면서 진행 바에 단계·%를 흘려보낸다.
     job 을 넘기지 않으면 이 파일만의 작업을 만들어 finally 에서 반드시 정리한다. */
  async function openMedia(file, job, opts) {
    opts = opts || {};
    if (job) return openMediaInJob(file, job, opts);
    const own = SE.importProgress.begin({ total: 1, label: opts.label || '미디어 가져오는 중' });
    try {
      return await openMediaInJob(file, own, opts);
    } finally {
      own.finish();
    }
  }

  async function openMediaInJob(file, job, opts) {
    opts = opts || {};
    const handle = job.file({
      name: (file && file.name) || 'media',
      size: (file && file.size) || 0,
      kind: opts.kind || SE.media.kindOf(file),
    });
    const report = (stage, pct, detail) => handle.stage(stage, pct, detail);
    let item;
    try {
      item = opts.restoreId
        ? await SE.library.restore(opts.restoreId, { report })
        : await SE.library.add(file, { id: opts.id, persist: opts.persist, report, meta: opts.meta });
    } catch (err) {
      handle.fail(err && err.message ? err.message : String(err));
      throw err;
    }
    if (item && item.error) handle.fail(item.error);
    /* 예전 저장본(meta 없음)을 복원했다 — 다음 복원부터 빠르도록 meta 를 채워 둔다 */
    if (item && !item.error && opts.persist === false && opts.id && !opts.meta
        && SE.storage && SE.storage.saveMediaMeta && SE.media && SE.media.metaOf) {
      try { await SE.storage.saveMediaMeta(opts.id, SE.media.metaOf(item)); } catch (e) { /* ignore */ }
    }
    return item;
  }

  /* 고른 미디어는 중간 대기열 없이 로딩이 끝나는 즉시 타임라인으로 — 실제 일은 ui-import.js 가 한다
     (사진첩·파일 앱·드래그&드롭이 모두 이 한 길로 들어온다) */
  function addFiles(fileList) {
    return importFiles(fileList);
  }

  /* 프로젝트에 있던 빈 클립(mediaId 없는 클립)에 방금 고른 미디어를 연결한다 */
  function bindToUnbound(item) {
    SE.history.before('영상 연결');
    const n = bindMediaToUnbound(item);
    S.prepareSubtitles(app.project);
    commit();
    toast(`프로젝트의 빈 클립 ${n}개에 영상을 연결했습니다.`, 'ok');
    return n;
  }

  /* 이미 열린 미디어 아이템들을 받은 순서 그대로 V1 타임라인 끝에 붙인다.
     고르면 바로 넣기(ui-import.js)도 이 규칙을 쓴다.
     첫 미디어일 때는 그 해상도로 프로젝트 비율을 자동 선택한다. */
  function insertMediaItems(items) {
    const list = (items || []).filter(Boolean);
    if (!list.length) return { added: 0, autoAspect: '' };
    SE.history.before('클립 추가');
    let added = 0;
    let autoAspect = '';
    for (const item of list) {
      if (!autoAspect) autoAspect = autoAspectForItem(item);
      const clip = makeClip(item);
      /* v64 — 새 클립은 타임라인 끝(마지막 클립이 끝나는 자리)에 이어 붙인다 */
      clip.tlStart = S.round(S.v1Tail(app.project), 3);
      app.project.clips.push(clip);
      app.selection = { kind: 'clip', id: clip.id };
      added += 1;
    }
    if (!added) return { added: 0, autoAspect: '' };
    applyMagnetIfOn();
    app.player.seek(S.clipStart(app.project, app.selection.id) + 0.01);
    commit();
    toast(added === 1 ? '클립을 추가했습니다.' : `클립 ${added}개를 추가했습니다.`, 'ok');
    if (autoAspect) {
      toast(`첫 미디어가 ${autoAspect === '16:9' ? '가로' : (autoAspect === '1:1' ? '정사각' : '세로')}형이라 `
        + `화면 비율을 ${autoAspect} 로 맞췄습니다 (${app.project.output.width}×${app.project.output.height}).`, '', 4200);
    }
    return { added, autoAspect };
  }

  /* 첫 미디어의 실제 해상도에 맞춰 프로젝트 비율을 고른다.
     · 빈 프로젝트이고, 사용자가 비율 칩을 직접 고른 적이 없을 때만
     · 가로 영상 → 16:9 · 세로 영상 → 9:16 · 정사각 → 1:1
     이미 같은 비율이면 아무것도 하지 않고 '', 바꿨으면 적용한 비율 id 를 돌려준다. */
  function autoAspectForItem(item) {
    if (!item || app.aspectChosen) return '';
    if (!S.hasVisualMedia || !S.aspectForMedia) return '';
    /* 이 아이템은 아직 타임라인에 들어가기 전이다 — 지금 비어 있어야 '첫 미디어'다 */
    if (S.hasVisualMedia(app.project)) return '';
    const id = S.aspectForMedia(item.width, item.height);
    if (!id) return '';
    const cur = app.project.aspect || S.aspectByRatio(app.project.output.width, app.project.output.height);
    if (id === cur && app.project.output.width === (S.aspectById(id) || {}).width) return '';
    SE.history.before('비율 자동');
    S.applyAspect(app.project, id);
    syncCanvas();
    app.timeline.render();
    refreshToolbar();
    return id;
  }

  /* ---------------------------------------------------------------- 편집 명령 */
  function splitAtTime(t) {
    const map = S.mapOutputTime(app.project, t);
    const clip = map.clip;
    if (!clip) { toast('해당 위치에 클립이 없습니다.', 'err'); return false; }
    const tl = S.timeline(app.project);
    const it = tl.items[map.index];
    const local = t - it.outStart;
    if (local < S.CLIP_MIN || it.dur - local < S.CLIP_MIN) {
      toast('클립이 너무 짧아 이 위치에서는 나눌 수 없습니다.', 'err');
      return false;
    }
    SE.history.before('클립 분할');
    const idx = map.index;
    const first = clip;
    /* v64 — 두 조각은 원래 자리에 맞붙은 채로 남는다 (뒤 클립은 제자리) */
    const startOut = it.outStart;
    first.tlStart = S.round(startOut, 3);
    let second;
    if (S.isStill(clip)) {
      const dur = it.dur;
      second = S.normalizeClip({ ...S.toJSON(app.project).clips[idx], id: null, start: 0, end: S.round(dur - local, 3), tlStart: S.round(startOut + local, 3) });
      first.start = 0;
      first.end = S.round(local, 3);
    } else {
      const cut = S.round(clip.start + local * (clip.speed || 1), 3);
      second = S.normalizeClip({ ...S.toJSON(app.project).clips[idx], id: null, start: cut, end: clip.end, tlStart: S.round(startOut + local, 3) });
      first.end = cut;
    }
    /* 원래 전환은 뒤쪽 클립이 이어받는다 */
    second.transition = { ...(clip.transition || S.DEFAULT_TRANSITION) };
    clip.transition = { type: 'none', duration: S.DEFAULT_TRANSITION.duration };
    /* 키프레임도 자른 자리에서 이어지게 둘로 나눈다 — 경계에서 확대·위치·불투명도가 풀리지 않는다 */
    const kf = S.splitClipKeyframes(clip.keyframes, local, local, S.round(it.dur - local, 3));
    if (kf) {
      first.keyframes = kf.first;
      second.keyframes = kf.second;
    }
    app.project.clips.splice(idx + 1, 0, second);
    app.selection = { kind: 'clip', id: second.id };
    commit();
    /* 분할 직후 바로 지울 수 있게 "분할" 오른쪽에 "삭제"를 드러낸다 */
    showSplitDelete(true);
    flushSave();   /* 확정 편집 — 디바운스를 기다리지 않고 바로 저장 */
    toast('클립을 분할했습니다.', 'ok', 1600);
    return true;
  }

  function splitAtPlayhead() {
    const t = app.player.currentTime();
    /* 선택한 블록이 V2 레이어·분리 오디오·자막이면 **그 블록을 자른다**.
       예전에는 선택을 보지 않고 늘 V1 을 잘라, V2 를 골라 두고 '자르기'를 누르면 V1 이 잘렸다. */
    const target = selectionSplitTarget();
    if (target) {
      if (t <= target.start + 0.02 || t >= target.end - 0.02) {
        toast(`선택한 ${target.label}(${target.start.toFixed(2)}~${target.end.toFixed(2)}초)에 플레이헤드가 없습니다`
          + ' — 자를 곳으로 플레이헤드를 옮겨 주세요. 선택을 풀면 V1 을 자릅니다.', 'err', 3400);
        return false;
      }
      return !!splitItemAtTime(target.kind, target.id, t);
    }
    return splitAtTime(t);
  }

  function rippleTrimStart() {
    const t = app.player.currentTime();
    const map = S.mapOutputTime(app.project, t);
    const clip = map.clip;
    if (!clip) { toast('플레이헤드 위치에 클립이 없습니다.', 'err'); return false; }
    const tl = S.timeline(app.project);
    const it = tl.items[map.index];
    const local = t - it.outStart;
    if (local <= 0.02) { toast('이미 클립 시작점입니다.', '', 1400); return false; }
    if (it.dur - local < S.CLIP_MIN) { toast('남는 클립 길이가 너무 짧습니다.', 'err'); return false; }
    SE.history.before('앞부분 리플 트림');
    if (S.isStill(clip)) {
      clip.start = 0;
      clip.end = S.round(it.dur - local, 3);
    } else {
      clip.start = S.round(clip.start + local * (clip.speed || 1), 3);
    }
    app.selection = { kind: 'clip', id: clip.id };
    app.player.seek(it.outStart);
    commit();
    toast('앞부분 리플 트림 (Q)', 'ok', 1500);
    return true;
  }

  function rippleTrimEnd() {
    const t = app.player.currentTime();
    const map = S.mapOutputTime(app.project, t);
    const clip = map.clip;
    if (!clip) { toast('플레이헤드 위치에 클립이 없습니다.', 'err'); return false; }
    const tl = S.timeline(app.project);
    const it = tl.items[map.index];
    const local = t - it.outStart;
    if (it.dur - local <= 0.02) { toast('이미 클립 끝점입니다.', '', 1400); return false; }
    if (local < S.CLIP_MIN) { toast('남는 클립 길이가 너무 짧습니다.', 'err'); return false; }
    SE.history.before('뒷부분 리플 트림');
    if (S.isStill(clip)) {
      clip.start = 0;
      clip.end = S.round(local, 3);
    } else {
      clip.end = S.round(clip.start + local * (clip.speed || 1), 3);
    }
    app.selection = { kind: 'clip', id: clip.id };
    app.player.seek(S.round(it.outStart + local, 3));
    commit();
    toast('뒷부분 리플 트림 (W)', 'ok', 1500);
    return true;
  }

  function selectClipAtPlayhead() {
    const map = S.mapOutputTime(app.project, app.player.currentTime());
    if (!map.clip) { toast('플레이헤드 위치에 클립이 없습니다.', '', 1400); return false; }
    select('clip', map.clip.id);
    toast(`클립 ${map.index + 1} 선택 (D)`, '', 1200);
    return true;
  }

  function toggleMuteSelection() {
    const clip = selectedClip();
    if (clip) {
      SE.history.before('클립 음소거');
      clip.muted = !clip.muted;
      app.player.sync(true);
      commit();
      toast(clip.muted ? '선택 클립 음소거 켜짐 (M)' : '선택 클립 음소거 꺼짐 (M)', '', 1400);
      return;
    }
    SE.history.before('전체 음소거');
    app.project.audio.muted = !app.project.audio.muted;
    app.player.sync(true);
    commit();
    toast(app.project.audio.muted ? '전체 음소거 켜짐 (M)' : '전체 음소거 꺼짐 (M)', '', 1400);
  }

  function applyDefaultTransition() {
    const clip = selectedClip() || activeClip();
    if (!clip) { toast('전환을 적용할 클립이 없습니다.', 'err'); return false; }
    const idx = app.project.clips.indexOf(clip);
    if (idx < 0 || idx >= app.project.clips.length - 1) {
      toast('다음 클립이 있어야 전환을 적용할 수 있습니다.', '', 1800);
      return false;
    }
    /* v64 — 두 클립이 맞붙어 있을 때만 (빈 공간이 끼면 전환을 걸 수 없다) */
    const nextItem = S.timeline(app.project).items[idx + 1];
    if (!nextItem || !nextItem.abuts) {
      toast('두 클립 사이에 빈 공간이 있어 전환을 넣을 수 없습니다 — 앞 빈 공간을 붙이거나 클립을 맞대 주세요.', 'err', 2800);
      return false;
    }
    SE.history.before('기본 전환 적용');
    const cur = (clip.transition && clip.transition.type) || 'none';
    if (cur === 'none') {
      clip.transition = { type: 'dissolve', duration: S.DEFAULT_TRANSITION.duration };
      commit();
      toast('디졸브 전환 적용 (Ctrl+D)', 'ok', 1500);
    } else {
      clip.transition = { type: 'none', duration: S.DEFAULT_TRANSITION.duration };
      commit();
      toast('전환 해제 (Ctrl+D)', '', 1500);
    }
    return true;
  }

  function copySelection() {
    const sel = app.selection;
    if (!sel || !sel.kind) { toast('복사할 항목을 먼저 선택하세요.', '', 1600); return false; }
    if (sel.kind === 'clip') {
      const clip = selectedClip();
      if (!clip) return false;
      app.clipboard = { kind: 'clip', data: JSON.parse(JSON.stringify(clip)), at: app.player.currentTime() };
      toast('클립을 복사했습니다 (Ctrl+C)', '', 1300);
      return true;
    }
    if (sel.kind === 'sub') {
      const sub = selectedSub();
      if (!sub) return false;
      app.clipboard = { kind: 'sub', data: JSON.parse(JSON.stringify(sub)), at: app.player.currentTime() };
      toast('자막을 복사했습니다 (Ctrl+C)', '', 1300);
      return true;
    }
    return copyTarget(sel.kind, sel.id);
  }

  function pasteClipboard() {
    return pasteTarget({ at: app.player.currentTime() });
  }

  function toggleFullscreen() {
    const stage = $('stage');
    const on = stage.classList.toggle('fullscreen');
    $('btnFullscreen').innerHTML = SE.icons.icon(on ? 'collapse' : 'expand', '', 14);
    requestDraw();
    return on;
  }

  function renderShortcutsGrid() {
    const grid = $('shortcutsGrid');
    if (!grid || !SE.shortcuts || grid.dataset.built === '1') return;
    grid.innerHTML = SE.shortcuts.SHORTCUT_GROUPS.map((group) => {
      const rows = group.items.map((item) => {
        const keysHtml = item.keys
          .map((k) => `<kbd class="sc-key">${esc(k)}</kbd>`)
          .join('<span class="sc-plus">+</span>');
        return `<div class="sc-row"><span class="sc-label">${esc(item.label)}</span><span class="sc-keys">${keysHtml}</span></div>`;
      }).join('');
      return `<div class="sc-group"><div class="sc-group-title">${esc(group.title)}</div>${rows}</div>`;
    }).join('');
    grid.dataset.built = '1';
  }

  function openShortcutsModal() {
    const pop = $('shortcutsPopover');
    if (!pop) return;
    renderShortcutsGrid();
    pop.hidden = false;
  }

  function closeShortcutsModal() {
    const pop = $('shortcutsPopover');
    if (pop) pop.hidden = true;
  }

  function toggleShortcutsModal() {
    const pop = $('shortcutsPopover');
    if (!pop) return;
    if (pop.hidden) openShortcutsModal(); else closeShortcutsModal();
  }

  function stepEditPoint(dir) {
    if (!SE.shortcuts) return;
    const tl = S.timeline(app.project);
    const pts = SE.shortcuts.editPointsFromItems(tl.items, tl.total);
    const cur = app.player.currentTime();
    const target = dir < 0 ? SE.shortcuts.prevEditPoint(pts, cur) : SE.shortcuts.nextEditPoint(pts, cur);
    app.player.seek(target);
    /* 편집점이 보이는 구간을 넘어갔으면 타임라인이 플레이헤드를 따라간다 (v60) */
    if (app.timeline) app.timeline.ensurePlayheadVisible();
    requestDraw();
    updateTransport();
  }

  function shuttle(direction) {
    if (!SE.shortcuts) return;
    const next = SE.shortcuts.nextShuttleRate(app.player.shuttleRate, app.player.playing, direction);
    if (!next.playing) {
      app.player.pause();
      toast('일시정지 (K)', '', 900);
    } else {
      app.player.setShuttle(next.rate);
      const label = next.rate < 0 ? `역재생 ${next.rate}× (J)` : `재생 ${next.rate}× (L)`;
      toast(label, '', 1000);
    }
  }

  function handleShortcutAction(action) {
    const frame = SE.shortcuts ? SE.shortcuts.FRAME_SECONDS : (1 / 30);
    switch (action) {
      case 'escape':
        if (SE.aiEditor && SE.aiEditor.isOpen && SE.aiEditor.isOpen()) { SE.aiEditor.close(); return; }
        if ($('mediaImport') && !$('mediaImport').hidden) { closeMediaImport(); return; }
        if ($('projectLibrary') && !$('projectLibrary').hidden) { closeProjects(); return; }
        if ($('shortcutsPopover') && !$('shortcutsPopover').hidden) { closeShortcutsModal(); return; }
        if (!$('enginePopover').hidden) { closeEngineSettings(); return; }
        if (app.sheet) { closeSheet(); return; }
        if ($('stage').classList.contains('fullscreen')) { toggleFullscreen(); return; }
        if (app.timeline && app.timeline.tool === 'razor') { app.timeline.setTool('select', true); return; }
        return;
      case 'toggleHelp': toggleShortcutsModal(); return;
      case 'undo': doUndo('실행취소 (Ctrl+Z)'); return;
      case 'redo': doRedo('다시실행 (Ctrl+Shift+Z)'); return;
      case 'togglePlay': {
        const wasSuspended = audioAsleep();
        app.player.toggle();
        if (app.player.playing) app.player.sync(false);
        const ready = app.kickAudio ? app.kickAudio() : null;
        if (wasSuspended && ready && ready.then) ready.then(() => { try { if (app.player.playing) app.player.sync(false); } catch (e) { /* ignore */ } }).catch(() => {});
        return;
      }
      case 'shuttleReverse': shuttle(-1); return;
      case 'shuttleStop': shuttle(0); return;
      case 'shuttleForward': shuttle(1); return;
      case 'stepPrevFrame': app.player.pause(); app.player.seek(app.player.currentTime() - frame); if (app.timeline) app.timeline.ensurePlayheadVisible(); return;
      case 'stepNextFrame': app.player.pause(); app.player.seek(app.player.currentTime() + frame); if (app.timeline) app.timeline.ensurePlayheadVisible(); return;
      case 'stepPrev5Frames': app.player.pause(); app.player.seek(app.player.currentTime() - frame * 5); if (app.timeline) app.timeline.ensurePlayheadVisible(); return;
      case 'stepNext5Frames': app.player.pause(); app.player.seek(app.player.currentTime() + frame * 5); if (app.timeline) app.timeline.ensurePlayheadVisible(); return;
      case 'prevEditPoint': stepEditPoint(-1); return;
      case 'nextEditPoint': stepEditPoint(1); return;
      case 'seekStart': app.player.seek(0); if (app.timeline) app.timeline.ensurePlayheadVisible(); requestDraw(); return;
      case 'seekEnd': app.player.seek(app.player.duration()); if (app.timeline) app.timeline.ensurePlayheadVisible(); requestDraw(); return;
      case 'zoomIn': if (app.timeline) app.timeline.zoomBy(1.35, true); return;
      case 'zoomOut': if (app.timeline) app.timeline.zoomBy(1 / 1.35, true); return;
      case 'zoomFit': if (app.timeline) app.timeline.fitToView(true); return;
      case 'toggleSnap': if (app.timeline) app.timeline.toggleSnap(); return;
      case 'toggleFullscreen': toggleFullscreen(); return;
      case 'toolSelect': if (app.timeline) app.timeline.setTool('select', true); return;
      case 'toolRazor': if (app.timeline) app.timeline.setTool('razor', true); return;
      case 'splitAtPlayhead': splitAtPlayhead(); return;
      case 'rippleTrimStart': rippleTrimStart(); return;
      case 'rippleTrimEnd': rippleTrimEnd(); return;
      case 'deleteSelection': deleteSelection(); return;
      case 'moveClipLeft': moveClip(-1); return;
      case 'moveClipRight': moveClip(1); return;
      case 'selectAtPlayhead': selectClipAtPlayhead(); return;
      case 'addSubtitle': addSubtitleAtPlayhead(); return;
      case 'openSpeed': {
        const c = selectedClip() || activeClip();
        if (c) openClipSheet(c.id, 'speed');
        else toast('속도를 조절할 클립이 없습니다.', 'err');
        return;
      }
      case 'freezeFrame': freezeFrame(); return;
      case 'toggleMute': toggleMuteSelection(); return;
      case 'applyDefaultTransition': applyDefaultTransition(); return;
      case 'copySelection': copySelection(); return;
      case 'pasteClipboard': pasteClipboard(); return;
      case 'duplicateClip': duplicateClip(); return;
      case 'importMedia': openMediaImport(); return;
      case 'openExport': openExportSheet(); return;
      case 'saveProject': saveNow(); return;
      default: return;
    }
  }

  function deleteSelection() {
    showSplitDelete(false);   /* 맥락 삭제는 한 번 쓰고 거둔다 */
    const sel = app.selection;
    const t0 = app.player ? app.player.currentTime() : 0;
    const deleted = deleteSelectionInner(sel);
    /* 삭제한 클립·레이어·PIP 의 <video> 슬롯을 곧바로 멈추고 걷어낸다 */
    if (deleted) {
      pruneSurfaces(app.project);
      /* PIP 등 삭제가 새로고침으로 되살아나지 않게 디바운스를 건너뛰고 즉시 저장 */
      flushSave();
      /* 삭제 뒤 타임라인 스크롤이 플레이헤드를 따라간다 (v60).
         · 클립을 지우면 플레이헤드가 그 자리(앞 클립 끝·0초)로 옮겨 간다 → 화면 밖이면 따라간다
         · 오디오·자막처럼 플레이헤드가 그대로인 삭제는, 보이는 구간이 비었을 때만 따라간다
           (다른 곳을 보고 지우는 중에 사용자가 맞춘 스크롤을 빼앗지 않는다) */
      if (app.timeline) {
        const moved = app.player && Math.abs(app.player.currentTime() - t0) > 0.05;
        app.timeline.ensurePlayheadVisible({ onlyWhenEmpty: !moved });
      }
    }
    return deleted;
  }

  function deleteSelectionInner(sel) {
    if (sel.kind === 'layer') {
      const track = layerTrackOf(sel.id);
      if (!track) return false;
      if (track.locked) { toast(`${track.name} 트랙은 잠겨 있습니다.`, 'err'); return false; }
      const i = S.trackItems(app.project, track).findIndex(it => it.id === sel.id);
      if (i < 0) return false;
      SE.history.before('레이어 삭제');
      S.trackItems(app.project, track).splice(i, 1);
      app.selection = { kind: null, id: null };
      commit();
      toast('레이어를 삭제했습니다. (원본 파일은 기기에 남아 있습니다)');
      return true;
    }
    if (sel.kind === 'aitem') {
      const track = S.tracksOf(app.project, 'audio').find(tr => !tr.legacy && S.trackItems(app.project, tr).some(it => it.id === sel.id));
      if (!track) return false;
      if (track.locked) { toast(`${track.name} 트랙은 잠겨 있습니다.`, 'err'); return false; }
      SE.history.before('오디오 삭제');
      track.items = S.trackItems(app.project, track).filter(it => it.id !== sel.id);
      app.selection = { kind: null, id: null };
      commit();
      toast('오디오 클립을 삭제했습니다.');
      return true;
    }
    if (sel.kind === 'clip') {
      const i = app.project.clips.findIndex(c => c.id === sel.id);
      if (i < 0) return false;
      SE.history.before('클립 삭제');
      app.project.clips.splice(i, 1);
      if (app.project.magnet) S.closeAllGaps(app.project);
      const last = app.project.clips[app.project.clips.length - 1];
      if (last) last.transition = { type: 'none', duration: S.DEFAULT_TRANSITION.duration };
      app.selection = { kind: null, id: null };
      /* 컷하고 지운 자리로 플레이헤드 — 사용자가 정한 규칙:
         ① 지운 클립이 첫 클립(i===0)이었으면 0초
         ② 아니면 바로 앞 클립(i-1)의 끝 — 이어서 그 자리에서 컷하기 좋다
         ③ 남는 클립이 없으면 0초 (②는 클립이 있을 때만) */
      if (!app.project.clips.length || i === 0) app.player.seek(0);
      else app.player.seek(S.clipEnd(app.project, app.project.clips[i - 1]));
      S.prepareSubtitles(app.project);
      commit();
      toast('클립을 삭제했습니다. (원본 파일은 기기에 남아 있습니다)');
      return true;
    }
    if (sel.kind === 'sub') {
      const i = app.project.subtitles.findIndex(s => s.id === sel.id);
      if (i < 0) return false;
      SE.history.before('자막 삭제');
      app.project.subtitles.splice(i, 1);
      app.selection = { kind: null, id: null };
      commit();
      toast('자막을 삭제했습니다.');
      return true;
    }
    if (sel.kind === 'bgm') {
      clearBgm();
      return true;
    }
    if (sel.kind === 'pip') {
      const i = (app.project.pips || []).findIndex(p => p.id === sel.id);
      if (i < 0) return false;
      SE.history.before('PIP 삭제');
      app.project.pips.splice(i, 1);
      app.selection = { kind: null, id: null };
      commit();
      toast('PIP 오버레이를 삭제했습니다.');
      return true;
    }
    if (sel.kind === 'sfx') {
      const i = (app.project.sfx || []).findIndex(s => s.id === sel.id);
      if (i < 0) return false;
      SE.history.before('효과음 삭제');
      app.project.sfx.splice(i, 1);
      app.selection = { kind: null, id: null };
      commit();
      toast('효과음을 삭제했습니다.');
      return true;
    }
    toast('삭제할 항목을 먼저 선택하세요.', 'err');
    return false;
  }

  function moveClip(dir) {
    const clip = selectedClip();
    if (!clip) { toast('옮길 클립을 먼저 선택하세요.', 'err'); return; }
    const i = app.project.clips.indexOf(clip);
    const j = i + dir;
    if (j < 0 || j >= app.project.clips.length) {
      toast(dir < 0 ? '이미 첫 번째 클립입니다.' : '이미 마지막 클립입니다.');
      return;
    }
    SE.history.before('클립 순서');
    const other = app.project.clips[j];
    /* v64 — 순서를 바꾸면 두 클립이 타임라인 자리도 맞바꿔 선다 */
    const aStart = S.num(clip.tlStart, 0);
    const bStart = S.num(other.tlStart, 0);
    app.project.clips.splice(i, 1);
    app.project.clips.splice(j, 0, clip);
    clip.tlStart = S.round(bStart, 3);
    other.tlStart = S.round(aStart, 3);
    S.normalizeClipLayout(app.project);
    applyMagnetIfOn();
    const last = app.project.clips[app.project.clips.length - 1];
    if (last) last.transition = { type: 'none', duration: S.DEFAULT_TRANSITION.duration };
    commit();
    toast(`클립을 ${j + 1}번째로 옮겼습니다.`, 'ok');
  }

  function duplicateClip() {
    const clip = selectedClip();
    if (!clip) { toast('복제할 클립을 먼저 선택하세요.', 'err'); return; }
    SE.history.before('클립 복제');
    const i = app.project.clips.indexOf(clip);
    const raw = JSON.parse(JSON.stringify(clip));
    raw.id = null;
    const copy = S.normalizeClip(raw);
    copy.transition = { type: 'none', duration: S.DEFAULT_TRANSITION.duration };
    /* v64 — 복제본은 원본 바로 뒤(끝)에 놓는다. 뒤 클립은 겹치지 않게만 밀린다. */
    copy.tlStart = S.round(S.clipEnd(app.project, clip), 3);
    app.project.clips.splice(i + 1, 0, copy);
    S.normalizeClipLayout(app.project);
    applyMagnetIfOn();
    app.selection = { kind: 'clip', id: copy.id };
    commit();
    toast('클립을 복제했습니다.', 'ok');
  }

  /* ---------------------------------------------------------------- PIP */
  /* 사진·스티커·영상을 타임라인 위에 얹는다. 시작은 플레이헤드. */
  async function addPipFiles(fileList) {
    const files = Array.from(fileList || []).filter(f => SE.media.kindOf(f) !== 'audio');
    if (!files.length) return 0;
    if (!(app.project.clips || []).length) { toast('PIP 를 얹으려면 먼저 영상을 추가하세요.', 'err'); return 0; }
    const targets = files.slice(0, 4);
    const job = SE.importProgress.begin({ total: targets.length, label: '오버레이 가져오는 중' });
    SE.history.before('PIP 추가');
    let added = 0;
    let autoAspect = '';
    const total = S.duration(app.project);
    const start = S.clamp(app.player.currentTime(), 0, Math.max(0, total - S.PIP_MIN));
    try {
      for (const file of targets) {
        try {
          const item = await openMedia(file, job);
          if (item.error) { toast(`'${file.name}' 을(를) 열지 못했습니다: ${item.error}`, 'err', 4200); continue; }
          if (!autoAspect) autoAspect = autoAspectForItem(item);
          const dur = item.kind === 'video' ? Math.min(item.duration || 3, 5) : 3;
          const pip = S.normalizePip({
            mediaId: item.id, name: item.name, kind: item.kind === 'video' ? 'video' : 'image',
            start, duration: Math.min(dur, Math.max(S.PIP_MIN, total - start)),
            x: 0.72, y: 0.28, scale: 0.32, opacity: 1,
          });
          app.project.pips.push(pip);
          app.selection = { kind: 'pip', id: pip.id };
          added += 1;
        } catch (err) {
          toast(`'${file.name}' 을(를) 열지 못했습니다: ${err.message}`, 'err', 4200);
        }
      }
    } finally {
      job.finish();
    }
    if (added) {
      commit();
      toast(added === 1 ? 'PIP 오버레이를 추가했습니다.' : `PIP ${added}개를 추가했습니다.`, 'ok');
    }
    return added;
  }

  function addPipFile() {
    if ($('filePip')) $('filePip').click();
  }

  /* ---------------------------------------------------------------- SFX */
  function addSfx(kind, at) {
    const meta = S.sfxKind(kind);
    const total = S.duration(app.project);
    if (total <= 0.1) { toast('먼저 영상을 추가하세요.', 'err'); return null; }
    SE.history.before('효과음 추가');
    const start = S.clamp(at === undefined ? app.player.currentTime() : at, 0, Math.max(0, total - 0.1));
    const block = S.normalizeSfx({ kind: meta.id, name: meta.label, start, duration: meta.duration, volume: 0.8 });
    app.project.sfx.push(block);
    app.selection = { kind: 'sfx', id: block.id };
    commit();
    toast(`효과음 '${meta.label}' 을(를) ${start.toFixed(1)}초에 놓았습니다.`, 'ok', 2400);
    return block;
  }

  /* ---------------------------------------------------------------- 프리즈 프레임 */
  /* 현재 프레임을 1.5초 정지 클립으로 끼워 넣는다 */
  function freezeFrame() {
    const t = app.player.currentTime();
    const map = S.mapOutputTime(app.project, t);
    const clip = map.clip;
    if (!clip || clip.kind === 'image') { toast('영상 클립 위에서 프리즈 프레임을 만들 수 있습니다.', 'err'); return null; }
    if (!clip.mediaId) { toast('미디어가 연결되지 않은 클립입니다.', 'err'); return null; }
    const tl = S.timeline(app.project);
    const it = tl.items[map.index];
    const local = S.clamp(t - it.outStart, 0, it.dur);
    const srcAt = clip.kind === 'freeze' ? clip.freezeAt : (clip.start + local * (clip.speed || 1));
    SE.history.before('프리즈 프레임');
    const still = S.normalizeClip({
      kind: 'freeze', mediaId: clip.mediaId, name: (clip.name || '영상') + ' · 프리즈',
      width: clip.width, height: clip.height, sourceDuration: clip.sourceDuration,
      start: 0, end: 1.5, speed: 1, freezeAt: srcAt,
      crop: { ...clip.crop }, filter: { ...clip.filter }, visual: { ...clip.visual },
      transition: { type: 'none', duration: S.DEFAULT_TRANSITION.duration },
    });
    /* v64 — 플레이헤드 자리에 끼워 넣고, 뒤 클립은 그 길이만큼 민다 (삽입) */
    still.tlStart = S.round(it.outStart + local, 3);
    S.shiftClipsAfter(app.project, clip.id, S.clipDuration(still));
    app.project.clips.splice(map.index + 1, 0, still);
    S.normalizeClipLayout(app.project);
    applyMagnetIfOn();
    app.selection = { kind: 'clip', id: still.id };
    commit();
    app.player.seek(S.clipStart(app.project, still.id) + 0.02);
    toast('현재 프레임을 1.5초 프리즈 클립으로 넣었습니다.', 'ok');
    return still;
  }

  /* ---------------------------------------------------------------- 속도 커브 */
  /* 같은 원본 구간을 여러 조각으로 나눠 서로 다른 배속을 준다.
     각 조각은 평범한 클립이라 프리뷰·브라우저 내보내기·FFmpeg 결과가 같다. */
  function setSpeedCurve(clip, preset) {
    if (!clip) return false;
    const curve = S.SPEED_CURVES.find(c => c.id === preset) || S.SPEED_CURVES[0];
    const clips = app.project.clips;
    const idx = clips.findIndex(c => c.id === clip.id);
    if (idx < 0) return false;

    /* 커브 묶음의 원본 구간·기본 배속 구하기 */
    let group = clip.speedCurve;
    let srcStart = group ? group.srcStart : clip.start;
    let srcEnd = group ? group.srcEnd : clip.end;
    let base = group ? group.base : clip.speed;
    let from = idx;
    let count = 1;
    if (group) {
      from = idx - (group.index || 0);
      count = group.count || 1;
      from = Math.max(0, from);
    }
    if (srcEnd - srcStart < S.CLIP_MIN) return false;

    SE.history.before('속도 커브');
    const template = JSON.parse(JSON.stringify(S.toJSON(app.project).clips[from] || clip));
    const steps = curve.steps;
    const pieces = [];
    let consumed = 0;
    for (let i = 0; i < steps.length; i++) {
      const isLast = i === steps.length - 1;
      const span = isLast ? (srcEnd - srcStart) - consumed : (srcEnd - srcStart) * (1 / steps.length);
      const s = S.round(srcStart + consumed, 3);
      const e = S.round(Math.min(srcEnd, s + span), 3);
      consumed += span;
      if (e - s < 0.05) continue;
      const piece = S.normalizeClip(Object.assign({}, template, {
        id: null, start: s, end: e, speed: S.round(base * steps[i], 3),
        transition: i === 0 ? template.transition : { type: 'none', duration: S.DEFAULT_TRANSITION.duration },
        keyframes: [], speedCurve: null,
      }));
      pieces.push(piece);
    }
    if (!pieces.length) return false;
    /* v64 — 조각들은 원래 자리에서 이어 진다 */
    const baseStart = S.clipStart(app.project, clip.id);
    let at = baseStart;
    for (const piece of pieces) {
      piece.tlStart = S.round(at, 3);
      at += S.clipDuration(piece);
    }
    const gid = 'cg_' + Math.random().toString(36).slice(2, 8);
    pieces.forEach((p, i) => {
      p.speedCurve = preset === 'none' ? null : {
        preset, group: gid, index: i, count: pieces.length,
        srcStart: S.round(srcStart, 3), srcEnd: S.round(srcEnd, 3), base: S.round(base, 3),
      };
    });
    clips.splice(from, count, ...pieces);
    S.normalizeClipLayout(app.project);
    applyMagnetIfOn();
    const lastClip = clips[clips.length - 1];
    if (lastClip) lastClip.transition = { type: 'none', duration: S.DEFAULT_TRANSITION.duration };
    app.selection = { kind: 'clip', id: pieces[0].id };
    commit();
    toast(preset === 'none'
      ? `커브를 풀었습니다 (${base}× 단일 클립).`
      : `속도 커브 '${curve.label}' — ${pieces.length}조각으로 나눴습니다.`, 'ok');
    return true;
  }

  function applyReverse(clip, on) {
    if (!clip) return;
    SE.history.before('역재생');
    clip.reverse = !!on;
    commit();
    toast(on ? '이 클립을 거꾸로 재생합니다.' : '정방향 재생으로 되돌렸습니다.', '', 2200);
  }

  /* ---------------------------------------------------------------- 키프레임 */
  function clipLocalTime(clip) {
    const t = app.player ? app.player.currentTime() : 0;
    const map = S.mapOutputTime(app.project, t);
    if (map.clip && map.clip.id === clip.id) return S.clamp(map.local, 0, S.clipDuration(clip));
    return 0;
  }

  function addKeyframe(clip) {
    if (!clip) return null;
    const local = clipLocalTime(clip);
    const cur = S.keyframeAt(clip.keyframes, local) || {
      x: clip.crop.panX, y: clip.crop.panY, scale: clip.crop.zoom,
      opacity: clip.opacity === undefined ? 1 : clip.opacity,
    };
    SE.history.before('키프레임');
    const list = (clip.keyframes || []).filter(k => Math.abs(k.t - local) > 0.08);
    list.push({ t: S.round(local, 3), x: cur.x, y: cur.y, scale: cur.scale, opacity: cur.opacity });
    clip.keyframes = S.normalizeKeyframes(list, S.clipDuration(clip));
    commit();
    toast(`키프레임 추가 — ${local.toFixed(2)}초`, 'ok', 1800);
    return clip.keyframes;
  }

  /* 플레이헤드 근처 키프레임을 고치거나, 없으면 하나 만들어 돌려준다 */
  function keyframeSlot(list, local, limit, fallback) {
    if (!list || !list.length) return null;
    const t = Math.max(0, local);
    let best = -1, bd = 1e9;
    list.forEach((k, i) => { const d = Math.abs(k.t - t); if (d < bd) { bd = d; best = i; } });
    if (best >= 0 && bd <= limit) return list[best];
    const cur = S.keyframeAt(list, t) || fallback;
    const k = { t: S.round(t, 3), x: cur.x, y: cur.y, scale: cur.scale, opacity: cur.opacity };
    list.push(k);
    list.sort((a, b) => a.t - b.t);
    return k;
  }

  /* ---------- ◆+ 키프레임 단축 버튼 (재생 바 오른쪽) ----------
     선택한 클립(V1·레이어) 또는 PIP 의 플레이헤드 위치에 키프레임이 있으면 삭제, 없으면 추가한다. */
  const KF_HIT = 0.12;          /* 이 시간(초) 안에 키프레임이 있으면 '있는 것'으로 본다 */
  let kfBtnSig = '';

  function keyframeNear(list, local) {
    let best = -1, bd = 1e9;
    (list || []).forEach((k, i) => { const d = Math.abs(k.t - local); if (d < bd) { bd = d; best = i; } });
    return bd <= KF_HIT ? best : -1;
  }

  /* 지금 선택한 대상과 플레이헤드 로컬 시간 (클립 밖이면 local=null) */
  function keyframeTarget() {
    if (!app.player) return null;
    const t = app.player.currentTime();
    const pip = selectedPip();
    if (pip) {
      const inside = t >= pip.start - 0.001 && t <= pip.start + pip.duration + 0.001;
      return { kind: 'pip', obj: pip, local: inside ? S.clamp(t - pip.start, 0, pip.duration) : null, dur: pip.duration };
    }
    const clip = selectedClip();
    if (!clip) return null;
    if (app.selection.kind === 'layer') {
      const start = S.num(clip.tlStart, 0);
      const inside = t >= start - 0.001 && t <= S.layerEnd(clip) + 0.001;
      return { kind: 'layer', obj: clip, local: inside ? S.clamp(t - start, 0, S.clipDuration(clip)) : null, dur: S.clipDuration(clip) };
    }
    const map = S.mapOutputTime(app.project, t);
    if (!map.clip || map.clip.id !== clip.id) return { kind: 'clip', obj: clip, local: null, dur: S.clipDuration(clip) };
    return { kind: 'clip', obj: clip, local: S.clamp(map.local, 0, S.clipDuration(clip)), dur: S.clipDuration(clip) };
  }

  function refreshKeyframeBtn() {
    const btn = $('btnKeyframe');
    if (!btn) return;
    const tgt = keyframeTarget();
    if (!tgt) {
      if (kfBtnSig !== 'hidden') { btn.hidden = true; btn.classList.remove('on'); }
      kfBtnSig = 'hidden';
      return;
    }
    const inside = tgt.local !== null;
    const list = tgt.obj.keyframes || [];
    const at = inside ? keyframeNear(list, tgt.local) : -1;
    const sig = (inside ? 'in' : 'out') + (at >= 0 ? '+' : '-') + (tgt.local === null ? '' : tgt.local.toFixed(2));
    if (sig === kfBtnSig) return;
    kfBtnSig = sig;
    btn.hidden = false;
    btn.classList.toggle('on', at >= 0);
    btn.setAttribute('aria-pressed', at >= 0 ? 'true' : 'false');
    btn.dataset.state = at >= 0 ? 'on' : 'off';
    const hint = !inside
      ? '플레이헤드가 선택한 클립 밖에 있습니다 — 클립 안으로 옮긴 뒤 다시 누르세요'
      : (at >= 0
        ? `키프레임 ${list[at].t.toFixed(2)}초 — 눌러서 삭제`
        : `현재 위치(${tgt.local.toFixed(2)}초)에 키프레임 추가 ◆+`);
    btn.title = hint;
    btn.setAttribute('aria-label', hint);
  }

  function toggleKeyframeAtPlayhead() {
    const tgt = keyframeTarget();
    if (!tgt) return null;
    if (tgt.local === null) {
      toast('플레이헤드가 선택한 클립 밖에 있습니다 — 클립 안으로 옮긴 뒤 다시 눌러 주세요.', '', 2600);
      return null;
    }
    const local = tgt.local;
    const obj = tgt.obj;
    const list = (obj.keyframes || []).slice();
    const at = keyframeNear(list, local);
    SE.history.before(at >= 0 ? '키프레임 삭제' : '키프레임 추가');
    if (at >= 0) {
      list.splice(at, 1);
      obj.keyframes = S.normalizeKeyframes(list, tgt.dur);
      commit();
      toast(`키프레임 삭제 — ${local.toFixed(2)}초`, '', 1800);
    } else {
      const fallback = tgt.kind === 'pip'
        ? { x: 0, y: 0, scale: 1, opacity: 1 }
        : {
          x: obj.crop ? obj.crop.panX : 0,
          y: obj.crop ? obj.crop.panY : 0,
          scale: obj.crop ? obj.crop.zoom : 1,
          opacity: obj.opacity === undefined ? 1 : obj.opacity,
        };
      const cur = S.keyframeAt(list, local) || fallback;
      list.push({ t: S.round(local, 3), x: cur.x, y: cur.y, scale: cur.scale, opacity: cur.opacity });
      obj.keyframes = S.normalizeKeyframes(list, tgt.dur);
      commit();
      toast(`키프레임 추가 — ${local.toFixed(2)}초`, 'ok', 1800);
    }
    kfBtnSig = '';
    refreshKeyframeBtn();
    refreshSheet();
    return obj.keyframes;
  }

  /* 타임라인 맨 앞·맨 뒤 페이드 핸들(◐/◑) — 탭하면 0.8초 페이드 인/아웃 토글 */
  const FADE_TAP = 0.8;
  function toggleFade(clipId, which) {
    const c = (app.project.clips || []).find(x => x.id === clipId);
    if (!c) return;
    const key = which === 'in' ? 'fadeIn' : 'fadeOut';
    const label = which === 'in' ? '페이드 인' : '페이드 아웃';
    const on = !(Number(c[key]) > 0);
    SE.history.before(label);
    c[key] = on ? S.round(Math.min(FADE_TAP, Math.max(0.2, S.clipDuration(c))), 2) : 0;
    commit();
    toast(on
      ? `${label} ${c[key].toFixed(1)}초 — 화면과 소리가 함께 ${which === 'in' ? '나타납니다' : '사라집니다'}`
      : `${label}을 껐습니다`,
      'ok', 2200);
    return c[key];
  }


  /* ---------- AI 누끼 상태 문구 ---------- */
  function bgStatusText(cfg) {
    if (!cfg || !cfg.enabled || cfg.mode === 'original') {
      return '누끼를 켜면 인물만 남기고 배경을 바꿉니다. 내보내기는 로컬 엔진 rembg 가 처리합니다.';
    }
    const seg = SE.segment ? SE.segment.info() : { message: '' };
    const parts = [seg.message];
    if (cfg.maskPath) parts.push('내보내기용 마스크 준비됨');
    return parts.filter(Boolean).join(' · ');
  }

  function refreshBgStatus(id, cfg) {
    const el = $(id);
    if (el) el.textContent = bgStatusText(cfg);
  }

  /* ---------- AI 자동 자막 ---------- */
  async function runAutoCaptions(scope) {
    const clip = activeClip();
    const targets = scope === 'all' ? (app.project.clips || []).slice() : (clip ? [clip] : []);
    if (!targets.length) { toast('자막을 만들 클립이 없습니다.', 'err'); return; }
    const statusEl = $('aiCaptionsStatus');
    const setStatus = (text, kind) => {
      aiStatus = { text, kind: kind || '' };
      if (!statusEl) return;
      statusEl.textContent = text;
      statusEl.style.color = kind === 'err' ? '#ff9db5' : (kind === 'ok' ? '#9ef0c0' : '');
    };
    setStatus('렌더 엔진에 연결하는 중…');
    try {
      const feats = await SE.ai.features();
      const st = feats.autoCaptions || {};
      if (!st.installed && !st.mocked) {
        setStatus(st.hint || '로컬 엔진에 faster-whisper 가 필요합니다.', 'err');
        toast('AI 자막 엔진이 설치되어 있지 않습니다 — 안내를 확인하세요.', 'err', 5200);
        return;
      }
    } catch (e) {
      setStatus('렌더 엔진에 연결하지 못했습니다 — 상단 엔진 배지에서 주소를 확인하세요.', 'err');
      return;
    }
    SE.history.before('AI 자동 자막');
    let made = 0;
    const warns = [];
    for (const c of targets) {
      const item = SE.library.get(c.mediaId);
      if (!item || !item.file) { warns.push(`${c.name || '클립'} 원본 파일이 없습니다.`); continue; }
      setStatus(`${c.name || '클립'} 받아쓰는 중… (처음에는 모델을 내려받아 오래 걸릴 수 있습니다)`);
      try {
        const res = await SE.ai.autoCaptions({ file: item.file, language: aiLang });
        if (!res || !res.ok) {
          warns.push((res && (res.error || res.hint)) || '자막을 만들지 못했습니다.');
          continue;
        }
        const subs = SE.ai.segmentsToSubtitles(app.project, c, res.segments || []);
        if (subs.length) {
          app.project.subtitles.push(...subs);
          made += subs.length;
        } else {
          warns.push(`${c.name || '클립'} 에서 인식된 음성이 없습니다.`);
        }
      } catch (e) {
        warns.push(e && e.message ? e.message : String(e));
      }
    }
    if (made) {
      commit();
      setStatus(`${made}개 자막을 추가했습니다 · ${(SE.ai.LANGUAGES.find(l => l.id === aiLang) || {}).label || aiLang}`, 'ok');
      toast(`AI 자동 자막 ${made}개를 추가했습니다.`, 'ok', 3800);
      refreshSheet();
    } else {
      setStatus(warns[0] || '자막을 만들지 못했습니다.', 'err');
      if (warns.length) toast(warns[0], 'err', 5200);
    }
  }

  /* ---------- AI 자동 편집 — 무음 구간 자동 컷 ---------- */
  function acStatus(text, kind) {
    autoCut.status = text || '';
    autoCut.kind = kind || '';
    const el = $('acStatus');
    if (!el) return;
    el.textContent = autoCut.status;
    el.style.color = kind === 'err' ? '#ff9db5' : (kind === 'ok' ? '#9ef0c0' : '');
  }

  function acTargets(scope) {
    const clips = (app.project.clips || []).filter(c => c && c.kind === 'video');
    if (scope === 'all') return clips.slice();
    const cur = activeClip();
    return cur && clips.some(c => c.id === cur.id) ? [cur] : (clips[0] ? [clips[0]] : []);
  }

  function acTargetHint() {
    const list = acTargets(autoCut.scope);
    if (!list.length) return '무음 컷을 적용할 영상 클립이 없습니다 — 먼저 영상을 추가하세요.';
    if (autoCut.scope === 'all') return `V1 영상 클립 ${list.length}개의 무음을 차례로 찾아 자릅니다.`;
    const c = list[0];
    const idx = (app.project.clips || []).indexOf(c);
    return `선택한 클립 ${idx + 1} (${c.name || '이름 없음'}) 의 무음을 찾아 자릅니다.`;
  }

  /* 무음 후보 한 줄 — 미리 듣기(재생)와 선택 체크 */
  function acCandidateRows() {
    return (autoCut.candidates || []).map((c, i) => {
      const clip = (app.project.clips || []).find(x => x.id === c.clipId);
      const idx = clip ? (app.project.clips || []).indexOf(clip) + 1 : 0;
      return `<div class="ac-cand${c.selected ? ' sel' : ''}${autoCut.preview === i ? ' playing' : ''}" data-ac-cand="${i}">
        <label class="ac-cand-pick"><input type="checkbox" data-acsel="${i}" ${c.selected ? 'checked' : ''} aria-label="이 무음 구간 자르기"></label>
        <span class="ac-cand-body">
          <b>${c.start.toFixed(2)} ~ ${c.end.toFixed(2)}초</b>
          <em>${(c.end - c.start).toFixed(2)}초 무음${idx ? ' · 클립 ' + idx : ''}</em>
        </span>
        <button class="btn ghost tiny ac-cand-play" type="button" data-acprev="${i}">${autoCut.preview === i ? '■ 멈춤' : '▶ 미리 듣기'}</button>
      </div>`;
    }).join('');
  }

  function stopSilencePreview() {
    if (autoCut.previewTimer) { clearTimeout(autoCut.previewTimer); autoCut.previewTimer = null; }
    if (autoCut.previewEl) {
      try { autoCut.previewEl.pause(); } catch (e) { /* ignore */ }
      try { autoCut.previewEl.remove(); } catch (e) { /* ignore */ }
      autoCut.previewEl = null;
    }
    if (autoCut.preview >= 0) { autoCut.preview = -1; if (app.sheet && app.sheet.kind === 'autocut') renderAutoCutSheet(); }
  }

  /* 무음 후보 구간만 원본에서 재생한다 — 컷을 적용하기 전에 귀로 확인 */
  function previewSilence(index) {
    const c = (autoCut.candidates || [])[index];
    if (!c) return false;
    if (autoCut.preview === index) { stopSilencePreview(); return false; }
    stopSilencePreview();
    const clip = (app.project.clips || []).find(x => x.id === c.clipId);
    const item = clip && SE.library.get(clip.mediaId);
    if (!item || !item.url) { toast('원본 파일이 없어 미리 들을 수 없습니다.', 'err'); return false; }
    const el = document.createElement('video');
    el.src = item.url;
    el.preload = 'auto';
    el.playsInline = true;
    el.style.cssText = 'position:fixed;left:-4px;top:-4px;width:2px;height:2px;opacity:0.001;pointer-events:none;z-index:-1';
    document.body.appendChild(el);
    autoCut.previewEl = el;
    autoCut.preview = index;
    const stopIn = Math.max(120, (c.end - c.start) * 1000 + 140);
    const start = () => {
      try { el.currentTime = Math.max(0, c.start); } catch (e) { /* ignore */ }
      try {
        const p = el.play();
        if (p && p.catch) p.catch(() => {});
      } catch (e) { /* ignore */ }
      autoCut.previewTimer = setTimeout(stopSilencePreview, stopIn);
    };
    if (el.readyState >= 1) start();
    else el.addEventListener('loadedmetadata', start, { once: true });
    renderAutoCutSheet();
    return true;
  }

  /* 무음 후보 찾기 — 프로젝트는 그대로 두고 후보 목록만 만든다 */
  async function detectSilences() {
    if (autoCut.detectBusy || autoCut.busy) return [];
    const targets = acTargets(autoCut.scope);
    if (!targets.length) {
      acStatus('무음 컷을 적용할 영상 클립이 없습니다 — 영상을 먼저 추가하세요.', 'err');
      return [];
    }
    autoCut.detectBusy = true;
    acStatus('무음 구간을 찾는 중…');
    renderAutoCutSheet();
    const warns = [];
    const cands = [];
    try {
      let feats = null;
      try { feats = await SE.ai.features(); } catch (e) {
        acStatus('렌더 엔진에 연결하지 못했습니다 — 상단 엔진 배지에서 주소를 확인하세요.', 'err');
        return [];
      }
      const st = (feats && feats.autoCut) || {};
      if (!st.installed) {
        acStatus(st.warning || '엔진의 ffmpeg 에 silencedetect 필터가 없어 무음 컷을 쓸 수 없습니다.', 'err');
        return [];
      }
      for (let i = 0; i < targets.length; i++) {
        const clip = targets[i];
        const item = SE.library.get(clip.mediaId);
        if (!item || !item.file) { warns.push((clip.name || '클립') + ': 원본 파일이 없습니다.'); continue; }
        acStatus(`${clip.name || '클립'} 무음 분석 중… (${i + 1}/${targets.length})`);
        let res = null;
        try {
          res = await SE.ai.autoCut({ file: item.file, noiseDb: autoCut.noiseDb, minSilenceSec: autoCut.minSilenceSec, padSec: autoCut.padSec });
        } catch (e) {
          warns.push((clip.name || '클립') + ': ' + ((e && e.message) || e));
          continue;
        }
        if (!res || !res.ok) {
          warns.push((clip.name || '클립') + ': ' + ((res && (res.error || res.hint)) || '무음 구간을 찾지 못했습니다.'));
          continue;
        }
        if (res.hasAudio === false) { warns.push((clip.name || '클립') + ': 오디오 트랙이 없습니다.'); continue; }
        for (const s of (res.silences || [])) {
          const a = Math.max(clip.start, Number(s.start) || 0);
          const b = Math.min(clip.end, Number(s.end) || 0);
          if (b - a < 0.15) continue;
          cands.push({ clipId: clip.id, start: a, end: b, selected: true });
        }
      }
      autoCut.candidates = cands;
      const msg = cands.length
        ? `무음 후보 ${cands.length}개를 찾았습니다 — 미리 듣고 고른 구간만 자르세요.` + (warns.length ? ' ' + warns[0] : '')
        : (warns.length ? warns[0] : '자를 만한 무음 구간이 없었습니다 — 감도를 낮춰(소음 기준을 올려) 다시 시도해 보세요.');
      acStatus(msg, cands.length ? 'ok' : (warns.length ? 'err' : ''));
      return cands;
    } finally {
      autoCut.detectBusy = false;
      renderAutoCutSheet();
    }
  }

  /* 고른 후보 구간만 잘라낸다 */
  function applySilenceCandidates() {
    const picked = (autoCut.candidates || []).filter(c => c.selected);
    if (!picked.length) { toast('자를 무음 구간을 먼저 고르세요.', 'err'); return 0; }
    const byClip = new Map();
    for (const c of picked) {
      if (!byClip.has(c.clipId)) byClip.set(c.clipId, []);
      byClip.get(c.clipId).push({ start: c.start, end: c.end });
    }
    SE.history.before('무음 구간 자르기');
    let removed = 0; let cutClips = 0; let pieces = 0;
    for (const [clipId, silences] of byClip) {
      const clip = (app.project.clips || []).find(c => c.id === clipId);
      if (!clip) continue;
      const keep = SE.autocut.keepSegmentsFromSilences(silences, clip.start, clip.end);
      const out = SE.autocut.cutClip(app.project, clipId, keep);
      if (out && out.changed) { removed += out.removedSec || 0; cutClips += 1; pieces += out.count || 0; }
    }
    commit();
    autoCut.candidates = [];
    stopSilencePreview();
    const msg = `무음 ${picked.length}구간 · ${removed.toFixed(1)}초를 잘라냈습니다${pieces ? ' (클립 ' + pieces + '개)' : ''}. 실행 취소로 되돌릴 수 있어요.`;
    acStatus(msg, 'ok');
    toast(msg, 'ok', 4600);
    renderAutoCutSheet();
    return cutClips;
  }

  function renderAutoCutSheet() {
    const total = S.duration(app.project);
    const cands = autoCut.candidates || [];
    const picked = cands.filter(c => c.selected).length;
    $('sheetTitle').textContent = '자동 편집 · 무음 컷';
    $('sheetBody').innerHTML = `
      <div class="sheet-note">말이 없는 구간을 찾아 <b>잘라내고 빈틈을 당깁니다</b>. 자막·레이어·효과음도 함께 당겨지고, <b>실행 취소(Ctrl+Z) 한 번</b>으로 통째로 되돌립니다.</div>
      <div class="section" id="sec-ac-scope">
        <p class="section-title">대상</p>
        <div class="chip-row">
          <button class="chip-btn${autoCut.scope === 'clip' ? ' sel' : ''}" data-acscope="clip" type="button">선택 클립</button>
          <button class="chip-btn${autoCut.scope === 'all' ? ' sel' : ''}" data-acscope="all" type="button">V1 전체</button>
        </div>
        <p class="hint" id="acTargetHint">${esc(acTargetHint())}</p>
      </div>
      <div class="section" id="sec-ac-sense">
        <p class="section-title">무음 감도</p>
        <div class="field">
          <div class="field-head"><label for="acNoise">소음 기준</label><output id="acNoiseVal">${autoCut.noiseDb} dB</output></div>
          <input type="range" id="acNoise" min="-60" max="-15" step="1" value="${autoCut.noiseDb}">
        </div>
        <div class="field">
          <div class="field-head"><label for="acMin">최소 무음 길이</label><output id="acMinVal">${autoCut.minSilenceSec.toFixed(2)}초</output></div>
          <input type="range" id="acMin" min="0.2" max="2" step="0.05" value="${autoCut.minSilenceSec}">
        </div>
        <div class="field">
          <div class="field-head"><label for="acPad">앞뒤 여유</label><output id="acPadVal">${autoCut.padSec.toFixed(2)}초</output></div>
          <input type="range" id="acPad" min="0" max="0.5" step="0.01" value="${autoCut.padSec}">
        </div>
        <p class="hint">소음 기준보다 조용한 구간이 최소 무음 길이 이상 이어지면 잘라냅니다. 앞뒤 여유는 말소리 옆에 남겨 둘 숨 쉴 틈입니다. 엔진의 FFmpeg silencedetect 가 실제 파형으로 판단합니다.</p>
      </div>
      <div class="section" id="sec-ac-candidates">
        <p class="section-title">무음 후보 미리 듣기</p>
        <div class="row wrap">
          <button class="btn small" id="btnDetectSilence" type="button" ${autoCut.detectBusy ? 'disabled' : ''}>${SE.icons.icon('play', '', 13)}<span>${autoCut.detectBusy ? '무음 찾는 중…' : '무음 구간 찾기'}</span></button>
          <span class="hint" id="acCandCount">${cands.length ? cands.length + '개 후보 · ' + picked + '개 선택' : '찾은 뒤 ▶ 로 그 구간만 들어 볼 수 있습니다.'}</span>
        </div>
        ${cands.length ? `<div class="ac-cands" id="acCands">${acCandidateRows()}</div>
          <button class="btn primary block small" id="btnApplyCands" type="button" ${picked ? '' : 'disabled'}>선택한 ${picked}개 무음 구간 자르기</button>` : '<div class="ac-cands" id="acCands"></div>'}
      </div>
      <div class="section" id="sec-ac-together">
        <p class="section-title">함께 실행</p>
        <label class="switch"><input type="checkbox" id="acAutoCaption" ${autoCut.autoCaption ? 'checked' : ''}><span>무음 컷 후 자동 자막까지 만들기</span></label>
        <p class="hint">자르고 남은 말소리를 faster-whisper 로 받아써 자막을 붙입니다 (엔진에 자막 엔진도 필요).</p>
      </div>
      <div class="section">
        <div class="row wrap">
          <button class="btn primary" id="btnRunAutoCut" type="button" ${autoCut.busy ? 'disabled' : ''}>${SE.icons.icon('cut', '', 14)}<span>${autoCut.busy ? '무음 찾는 중…' : '한 번에 무음 자동 컷'}</span></button>
          <button class="btn ghost small" id="btnAutoCutReset" type="button">기본값</button>
        </div>
        <p class="hint" id="acStatus" ${autoCut.kind === 'err' ? 'style="color:#ff9db5"' : (autoCut.kind === 'ok' ? 'style="color:#9ef0c0"' : '')}>${esc(autoCut.status || '자동 편집은 선택한 클립(또는 V1 전체)을 원본 미디어 기준으로 분석합니다.')}</p>
      </div>`;

    $('sheetBody').querySelectorAll('[data-acscope]').forEach(btn => {
      btn.addEventListener('click', () => {
        autoCut.scope = btn.dataset.acscope === 'all' ? 'all' : 'clip';
        autoCut.candidates = [];
        saveAutoCutSettings();
        renderAutoCutSheet();
      });
    });
    const bind = (id, key, fmt, outId, min, max) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('input', () => {
        const v = Math.max(min, Math.min(max, Number(el.value)));
        autoCut[key] = v;
        if ($(outId)) $(outId).textContent = fmt(v);
        saveAutoCutSettings();
      });
    };
    bind('acNoise', 'noiseDb', (v) => `${Math.round(v)} dB`, 'acNoiseVal', -60, -15);
    bind('acMin', 'minSilenceSec', (v) => `${v.toFixed(2)}초`, 'acMinVal', 0.2, 2);
    bind('acPad', 'padSec', (v) => `${v.toFixed(2)}초`, 'acPadVal', 0, 0.5);
    if ($('acAutoCaption')) {
      $('acAutoCaption').addEventListener('change', (e) => {
        autoCut.autoCaption = !!e.target.checked;
        saveAutoCutSettings();
      });
    }
    if ($('btnDetectSilence')) $('btnDetectSilence').addEventListener('click', () => { detectSilences(); });
    $('sheetBody').querySelectorAll('[data-acprev]').forEach(btn => {
      btn.addEventListener('click', () => previewSilence(Number(btn.dataset.acprev)));
    });
    $('sheetBody').querySelectorAll('[data-acsel]').forEach(chk => {
      chk.addEventListener('change', () => {
        const c = autoCut.candidates[Number(chk.dataset.acsel)];
        if (!c) return;
        c.selected = !!chk.checked;
        const pickedNow = autoCut.candidates.filter(x => x.selected).length;
        if ($('acCandCount')) $('acCandCount').textContent = autoCut.candidates.length + '개 후보 · ' + pickedNow + '개 선택';
        if ($('btnApplyCands')) {
          $('btnApplyCands').disabled = pickedNow === 0;
          $('btnApplyCands').textContent = '선택한 ' + pickedNow + '개 무음 구간 자르기';
        }
        const row = chk.closest('[data-ac-cand]');
        if (row) row.classList.toggle('sel', !!chk.checked);
      });
    });
    if ($('btnApplyCands')) $('btnApplyCands').addEventListener('click', () => applySilenceCandidates());
    if ($('btnRunAutoCut')) $('btnRunAutoCut').addEventListener('click', () => runAutoCut());
    if ($('btnAutoCutReset')) {
      $('btnAutoCutReset').addEventListener('click', () => {
        autoCut.noiseDb = -35;
        autoCut.minSilenceSec = 0.45;
        autoCut.padSec = 0.08;
        saveAutoCutSettings();
        acStatus('기본값으로 되돌렸습니다 (소음 -35dB · 최소 0.45초 · 여유 0.08초).', 'ok');
        renderAutoCutSheet();
      });
    }
  }

  function openAutoCutSheet(scope) {
    if (scope) {
      autoCut.scope = scope === 'all' ? 'all' : 'clip';
      saveAutoCutSettings();
    }
    if (!acTargets(autoCut.scope).length) {
      toast('무음 컷을 적용할 영상 클립이 없습니다 — 영상을 먼저 추가하세요.', 'err', 3400);
      return;
    }
    openSheet('autocut');
  }

  /* 무음 구간 자동 컷 실행 — 엔진 감지 → 클립 분할·무음 삭제·ripple → (선택) 자동 자막 */
  async function runAutoCut(scopeArg) {
    if (autoCut.busy) return;
    const scope = scopeArg || autoCut.scope;
    const targets = acTargets(scope);
    if (!targets.length) {
      acStatus('무음 컷을 적용할 영상 클립이 없습니다 — 영상을 먼저 추가하세요.', 'err');
      toast('무음 컷을 적용할 영상 클립이 없습니다.', 'err', 3400);
      return;
    }
    autoCut.busy = true;
    acStatus('렌더 엔진에 연결하는 중…');
    if ($('btnRunAutoCut')) $('btnRunAutoCut').disabled = true;
    try {
      let feats = null;
      try { feats = await SE.ai.features(); } catch (e) {
        acStatus('렌더 엔진에 연결하지 못했습니다 — 상단 엔진 배지에서 주소를 확인하세요.', 'err');
        toast('렌더 엔진에 연결하지 못했습니다 — 무음 컷은 로컬 엔진이 필요합니다.', 'err', 5200);
        return;
      }
      const st = (feats && feats.autoCut) || {};
      if (!st.installed) {
        acStatus(st.warning || '엔진의 ffmpeg 에 silencedetect 필터가 없어 무음 컷을 쓸 수 없습니다.', 'err');
        toast(st.warning || '무음 컷 엔진(ffmpeg silencedetect)이 설치되어 있지 않습니다.', 'err', 5200);
        return;
      }

      const ids = targets.map(c => c.id);
      let cutClips = 0;
      let removed = 0;
      let pieces = 0;
      let scanned = 0;
      const warns = [];
      SE.history.before('무음 구간 자동 컷');
      for (let i = 0; i < ids.length; i++) {
        const clip = (app.project.clips || []).find(c => c.id === ids[i]);
        if (!clip) continue;
        const name = clip.name || '클립';
        const item = SE.library.get(clip.mediaId);
        if (!item || !item.file) { warns.push(`${name}: 원본 파일이 없어 건너뛰었습니다.`); continue; }
        acStatus(`${name} 무음 분석 중… (${i + 1}/${ids.length})`);
        let res = null;
        try {
          res = await SE.ai.autoCut({
            file: item.file, noiseDb: autoCut.noiseDb,
            minSilenceSec: autoCut.minSilenceSec, padSec: autoCut.padSec,
          });
        } catch (e) {
          warns.push(`${name}: ${e && e.message ? e.message : e}`);
          continue;
        }
        if (!res || !res.ok) {
          const why = (res && (res.error || res.hint)) || '무음 구간을 찾지 못했습니다.';
          warns.push(`${name}: ${why}`);
          if (res && res.status === 'engine-missing') break;
          continue;
        }
        if (res.hasAudio === false) { warns.push(`${name}: 오디오 트랙이 없습니다.`); continue; }
        scanned += 1;
        const out = SE.autocut.cutClip(app.project, clip.id, res.keepSegments || []);
        if (!out.ok) {
          if (out.reason === 'all-silence') warns.push(`${name}: 전부 무음이라 건너뛰었습니다.`);
          else if (out.reason === 'static') warns.push(`${name}: 사진 클립은 무음 컷 대상이 아닙니다.`);
          continue;
        }
        if (out.changed) {
          cutClips += 1;
          removed += out.removedSec || 0;
          pieces += out.count || 0;
          if (out.firstId) app.selection = { kind: 'clip', id: out.firstId };
        }
      }
      commit();

      if (cutClips) {
        const summary = `무음 ${cutClips}클립 자동 컷 · ${removed.toFixed(1)}초 제거 · 클립 ${pieces}개로 나눴습니다.`;
        acStatus(warns.length ? `${summary} ${warns[0]}` : summary, 'ok');
        toast(`무음 자동 컷 — ${removed.toFixed(1)}초를 덜어냈습니다. 실행 취소로 되돌릴 수 있어요.`, 'ok', 4600);
      } else if (warns.length) {
        acStatus(warns[0], 'err');
        toast(warns[0], 'err', 5200);
      } else {
        acStatus(scanned ? '자를 만한 무음 구간이 없었습니다 — 감도를 낮춰(소음 기준을 올려) 다시 시도해 보세요.' : '분석한 클립이 없습니다.', '');
        toast('무음 구간을 찾지 못했습니다 — 소음 기준을 -30dB 정도로 올려 보세요.', '', 4200);
      }

      if (cutClips && autoCut.autoCaption) {
        acStatus('자동 자막을 만드는 중…');
        await runAutoCaptions(scope === 'all' ? 'all' : 'clip');
        if (autoCut.status.indexOf('자막') < 0) acStatus('무음 컷 완료 · 자막 생성 결과는 자막 시트에서 확인하세요.', 'ok');
      }
    } finally {
      autoCut.busy = false;
      if (projectsOpen()) await renderProjects();
      refreshSheet();
    }
  }

  function addSubtitleAtPlayhead() {
    if (!app.project.clips.length) { toast('먼저 미디어를 추가하세요.', 'err'); return null; }
    const total = S.duration(app.project);
    const t = S.clamp(app.player.currentTime(), 0, Math.max(0, total - 0.3));
    SE.history.before('자막 추가');
    const sub = S.normalizeSubtitle({
      ...S.DEFAULT_SUBTITLE,
      text: '새 자막',
      start: S.round(t, 2),
      end: S.round(Math.min(total, t + 2.5), 2),
      x: 0.5,
      y: 0.82,
    }, app.project);
    app.project.subtitles.push(sub);
    app.selection = { kind: 'sub', id: sub.id };
    commit();
    openSubSheet(sub.id);
    setTimeout(() => { const ta = $('subText'); if (ta) { ta.focus(); ta.select(); } }, 80);
    return sub;
  }

  /* ---------------------------------------------------------------- BGM */
  async function setBgmFile(file, opts) {
    opts = opts || {};
    try {
      const item = await openMedia(file, opts.job, { label: opts.silent ? 'BGM 복원' : 'BGM 추가' });
      if (item.error) { toast('오디오를 열지 못했습니다: ' + item.error, 'err'); return; }
      applyBgmItem(item, opts);
    } catch (err) {
      toast('오디오를 열지 못했습니다: ' + err.message, 'err', 4500);
    }
  }

  /* 이미 열린 오디오 아이템을 BGM 으로 붙인다 (고르면 바로 넣을 때도 같은 규칙) */
  function applyBgmItem(item, opts) {
    opts = opts || {};
    if (!item) return false;
    SE.history.before('BGM 추가');
    const dur = item.duration || 0;
    const prev = app.project.bgm || {};
    app.project.bgm = S.normalizeBgm({
      volume: prev.volume === undefined ? 0.35 : prev.volume,
      loop: true,
      muted: false,
      name: item.name,
      mediaId: item.id,
      duration: dur,
      trackStart: 0,
      trimStart: 0,
      trimEnd: dur,
    });
    app.bgm.loadUrl(item.url, item.name, item.id);
    app.bgm.apply(app.project);
    commit();
    toast('BGM 을 추가했습니다: ' + item.name, 'ok');
    return true;
  }

  function clearBgm() {
    if (!app.project.bgm.mediaId && !app.project.bgm.name) { toast('BGM 이 없습니다.'); return; }
    SE.history.before('BGM 제거');
    const vol = app.project.bgm.volume;
    app.project.bgm = { ...S.DEFAULT_BGM, volume: vol };
    if (app.bgm) app.bgm.clear();
    app.selection = { kind: null, id: null };
    commit();
    toast('BGM 을 뺐습니다.');
  }

  /* ---------------------------------------------------------------- 시트 */
  /* 데스크톱(≥900px)에서 뒤쪽 타임라인·툴바를 가리지 않는 '인스팩터' 시트.
     v60 은 오디오 클립 시트만 인스팩터였다. v61: 프리뷰를 보며 값을 조절하는 편집 시트는 모두
     인스팩터로 두어 백드롭의 blur 가 프리뷰를 흐리게 가리지 않고, 타임라인 클릭도 막지 않는다.
     (내보내기·저장소·원본 연결·Suno·무음 자동 컷처럼 작업을 막는 대화상자만 모달로 남긴다.) */
  const INSPECTOR_SHEETS = {
    clip: true, sub: true, audio: true, pip: true, sfx: true, aitem: true,
    transition: true, aspect: true, captions: true, adissolve: true, transcript: true, voiceover: true, translate: true,
  };
  /* 선택을 따라가는 시트 — 한 대상(클립·자막·오디오…)을 편집하는 시트만 */
  const FOLLOW_SHEETS = { clip: true, sub: true, pip: true, sfx: true, aitem: true, transition: true };

  function openSheet(kind, id, focus) {
    app.sheet = { kind, id: id || null, focus: focus || '' };
    const layer = $('sheetLayer');
    layer.hidden = false;
    layer.classList.toggle('inspector', !!INSPECTOR_SHEETS[kind]);
    renderSheet();
    if (focus) {
      const node = document.getElementById('sec-' + focus);
      if (node && node.scrollIntoView) setTimeout(() => node.scrollIntoView({ block: 'nearest' }), 30);
    }
  }
  function closeSheet() {
    try { stopSilencePreview(); } catch (e) { /* 아직 정의 전이면 무시 */ }
    /* v69 — 녹음 중에 시트를 닫으면 정지하고 넣는다 (녹음을 잃지 않게) */
    try { if (voiceoverUi && voiceoverUi.busy()) voiceoverUi.finish(); } catch (e) { /* 아직 정의 전이면 무시 */ }
    app.sheet = null;
    const layer = $('sheetLayer');
    layer.hidden = true;
    layer.classList.remove('inspector');
    $('sheetBody').innerHTML = '';
  }
  function refreshSheet() {
    if (app.sheet) renderSheet();
  }

  /* 선택이 바뀌면 열려 있는 인스팩터 시트가 그 대상을 따라간다.
     (예: 클립 시트를 연 채 다른 클립을 클릭 → 시트 내용도 그 클립으로. 자막을 고르면 자막 시트로.
      오디오 믹서·비율·자막 목록 같은 '도구' 시트는 선택과 무관하므로 건드리지 않는다.) */
  function sheetTargetFor(sel) {
    if (!sel || !sel.kind) return null;
    if (sel.kind === 'clip' || sel.kind === 'layer') return { kind: 'clip', id: sel.id };
    if (sel.kind === 'sub') return { kind: 'sub', id: sel.id };
    if (sel.kind === 'pip') return { kind: 'pip', id: sel.id };
    if (sel.kind === 'sfx') return { kind: 'sfx', id: sel.id };
    if (sel.kind === 'aitem') return { kind: 'aitem', id: sel.id };
    if (sel.kind === 'bgm') return { kind: 'audio', id: null };
    return null;
  }
  function followSheetSelection() {
    const s = app.sheet;
    if (!s || !INSPECTOR_SHEETS[s.kind] || !FOLLOW_SHEETS[s.kind]) return;
    const sel = app.selection || {};
    if (!sel.kind) { closeSheet(); return; }
    const target = sheetTargetFor(sel);
    if (!target) return;                       /* 시트가 없는 선택(트랙 등)은 그대로 둔다 */
    if (s.kind === target.kind && (s.id || null) === (target.id || null)) return;
    s.kind = target.kind;
    s.id = target.id;
    s.focus = '';
    $('sheetLayer').classList.toggle('inspector', !!INSPECTOR_SHEETS[target.kind]);
    renderSheet();
  }
  function renderSheet() {
    const s = app.sheet;
    if (!s) return;
    if (s.kind === 'clip') renderClipSheet(s.id);
    else if (s.kind === 'sub') renderSubSheet(s.id);
    else if (s.kind === 'audio') renderAudioSheet();
    else if (s.kind === 'aspect') renderAspectSheet();
    else if (s.kind === 'export') renderExportSheet();
    else if (s.kind === 'transition') renderTransitionSheet(s.id);
    else if (s.kind === 'adissolve') renderAudioDissolveSheet(s.id);
    else if (s.kind === 'pip') renderPipSheet(s.id);
    else if (s.kind === 'sfx') renderSfxSheet(s.id);
    else if (s.kind === 'aitem') renderAudioItemSheet(s.id);
    else if (s.kind === 'autocut') renderAutoCutSheet();
    else if (s.kind === 'captions') { if (captionUi) captionUi.render(); }
    else if (s.kind === 'transcript') { if (transcriptUi) transcriptUi.render(); }
    else if (s.kind === 'voiceover') { if (voiceoverUi) voiceoverUi.render(); }
    else if (s.kind === 'translate') { if (translateUi) translateUi.render(); }
    else if (s.kind === 'storage') renderStorageSheet();
    else if (s.kind === 'relink') { if (importUi) importUi.renderRelink(); }
    else if (s.kind === 'suno') { if (SE.suno) SE.suno.renderSheet(); }
    else if (s.kind === 'motion') { if (SE.motionUi) SE.motionUi.renderSheet(); }
  }

  function openClipSheet(id, focus) {
    const layer = id ? findLayer(id) : null;
    const clip = (app.project.clips || []).find(c => c.id === id) || layer || selectedClip() || activeClip();
    if (!clip) { toast('클립을 먼저 선택하세요.', 'err'); return; }
    app.selection = { kind: layer ? 'layer' : 'clip', id: clip.id };
    refreshToolbar();
    if (layer && (S.num(layer.tlStart, 0) > app.player.currentTime() || S.layerEnd(layer) < app.player.currentTime())) {
      app.player.seek(S.num(layer.tlStart, 0) + 0.02);
    }
    openSheet('clip', clip.id, focus);
  }
  function openSubSheet(id, focus) {
    const sub = (app.project.subtitles || []).find(s => s.id === id) || selectedSub();
    if (!sub) return;
    app.selection = { kind: 'sub', id: sub.id };
    if (sub.start > app.player.currentTime() || sub.end < app.player.currentTime()) app.player.seek(sub.start + 0.01);
    refreshToolbar();
    requestDraw();
    openSheet('sub', sub.id, focus);
  }
  function openAudioSheet() {
    const ai = selectedAudioItem();
    if (ai) { openAudioItemSheet(ai.id); return; }
    /* BGM 블록을 고르고 열었으면 BGM(페이드) 자리로 바로 스크롤 */
    const bgmSel = app.selection && app.selection.kind === 'bgm';
    openSheet('audio', null, bgmSel ? 'bgm' : '');
  }
  /* Suno 로 만든 곡을 BGM(A1) 또는 자유 오디오 트랙(A2)에 넣는다 */
  function openSunoSheet(target) {
    if (!SE.suno) return;
    if (target) SE.suno.setTarget(target);
    if (SE.suno.resetBackend) SE.suno.resetBackend();   /* 엔진을 그사이 켰을 수 있다 */
    openSheet('suno');
    SE.suno.renderSheet();
  }
  function insertSunoAudio(item, target) {
    if (!item || !item.id) return false;
    if ((target || 'A1') === 'A2') {
      SE.history.before('Suno 오디오 추가');
      let track = S.tracksOf(app.project, 'audio').find(t => !t.legacy);
      if (!track) track = S.addTrack(app.project, 'audio');
      if (!track) { toast('오디오 트랙을 추가하지 못했습니다.', 'err'); return false; }
      const dur = Math.max(0.2, item.duration || 3);
      const audio = S.normalizeAudioItem({
        mediaId: item.id, name: item.name, start: 0, duration: dur,
        trimStart: 0, trimEnd: dur, sourceDuration: dur,
        loop: false, volume: 0.8, muted: false, trackId: track.id,
      });
      track.items.push(audio);
      app.selection = { kind: 'aitem', id: audio.id };
      commit();
      return true;
    }
    return applyBgmItem(item, {});
  }
  function openPipSheet(id, focus) {
    const pip = (app.project.pips || []).find(p => p.id === id) || selectedPip();
    if (!pip) { toast('PIP 를 먼저 선택하세요.', 'err'); return; }
    app.selection = { kind: 'pip', id: pip.id };
    if (app.player.currentTime() < pip.start || app.player.currentTime() > pip.start + pip.duration) {
      app.player.seek(pip.start + 0.02);
    }
    refreshToolbar();
    openSheet('pip', pip.id, focus);
  }
  function openSfxSheet(id) {
    const sfx = id ? (app.project.sfx || []).find(s => s.id === id) : selectedSfx();
    if (sfx) app.selection = { kind: 'sfx', id: sfx.id };
    openSheet('sfx', sfx ? sfx.id : null);
  }
  /* ---------------------------------------------------------------- 트랙에 미디어 추가 */
  function beginAddToTrack(trackId) {
    const track = S.trackById(app.project, trackId);
    if (!track) return null;
    if (track.locked) { toast(`${track.name} 트랙은 잠겨 있습니다.`, 'err', 2200); return null; }
    pendingTrack = { id: track.id, kind: track.type };
    return track;
  }

  function addTrackMedia(trackId) {
    const track = beginAddToTrack(trackId);
    if (!track || track.type !== 'video') return;
    $('fileTrackMedia').click();
  }

  function addTrackAudio(trackId) {
    const track = beginAddToTrack(trackId);
    if (!track || track.type !== 'audio') return;
    $('fileAudioTrack').click();
  }

  async function addTrackMediaFiles(fileList) {
    const track = S.trackById(app.project, pendingTrack.id);
    if (!track || track.locked) { toast('파일을 놓을 트랙이 없습니다.', 'err', 2400); return 0; }
    /* 같은 선택이 change 이벤트 중복·더블탭으로 두 번 들어오면 여기서 걸러 낸다 (v57) */
    const files = freshFiles(fileList);
    if (!files.length) return 0;
    const targets = files.filter(f => track.type === 'audio' ? SE.media.kindOf(f) === 'audio' : SE.media.kindOf(f) !== 'audio');
    if (!targets.length) { toast(track.type === 'audio' ? '오디오 파일을 골라 주세요.' : '영상이나 사진을 골라 주세요.', 'err', 2400); return 0; }
    const job = SE.importProgress.begin({ total: targets.length, label: `${track.name} 트랙에 추가하는 중` });
    SE.history.before(`${track.name} 트랙에 추가`);
    let added = 0;
    let autoAspect = '';
    /* 여러 파일을 고르면 플레이헤드 위치부터 **고른 순서대로 이어 붙인다**.
       예전에는 시작 위치(at)를 루프 밖에서 한 번만 잡아, 고른 파일이 모두 같은 자리에 겹쳐 쌓였다.
       파일마다 방금 놓은 블록의 길이만큼 커서를 뒤로 밀어 겹치지 않게 한다. */
    let cursor = Math.max(0, app.player.currentTime());
    try {
      for (const file of targets) {
        try {
          const item = await openMedia(file, job);
          if (item.error) { toast(`'${file.name}' 을(를) 열지 못했습니다: ${item.error}`, 'err', 4200); continue; }
          if (track.type === 'audio') {
            const dur = Math.max(0.2, item.duration || 3);
            const audio = S.normalizeAudioItem({
              mediaId: item.id, name: item.name, start: cursor, duration: dur,
              trimStart: 0, trimEnd: dur, sourceDuration: dur,
              loop: false, volume: 0.8, muted: false, trackId: track.id,
            });
            track.items.push(audio);
            app.selection = { kind: 'aitem', id: audio.id };
            cursor = S.round(audio.start + S.audioItemDuration(audio), 3);
          } else {
            if (!autoAspect) autoAspect = autoAspectForItem(item);
            const clip = makeClip(item);
            const layer = S.normalizeLayerItem({
              ...S.clipJSON(clip), id: clip.id, tlStart: cursor, trackId: track.id,
            });
            track.items.push(layer);
            app.selection = { kind: 'layer', id: layer.id };
            cursor = S.round(S.num(layer.tlStart, 0) + S.clipDuration(layer), 3);
          }
          added += 1;
        } catch (err) {
          toast(`'${file.name}' 을(를) 열지 못했습니다: ${err.message}`, 'err', 4200);
        }
      }
    } finally {
      job.finish();
    }
    if (added) {
      commit();
      toast(`${track.name} 트랙에 ${added}개를 놓았습니다.`, 'ok', 2400);
      if (autoAspect) toast(`첫 미디어에 맞춰 화면 비율을 ${autoAspect} 로 맞췄습니다.`, '', 3200);
    }
    return added;
  }

  /* ---------------------------------------------------------------- v3 트랙 관리 */
  function trackToast(msg, kind, opts) { toast(msg, kind || '', 2000, opts); }
  /* 드래그로 항목을 다른 트랙에 놓았을 때 — 타임라인 제스처 토스트와 같은 자리를 써서 겹치지 않는다 */
  const TRACK_DROP_TOAST = { key: 'tl-gesture' };

  function toggleTrack(trackId, key) {
    const track = S.trackById(app.project, trackId);
    if (!track) return;
    const allowed = ['muted', 'solo', 'hidden', 'locked'];
    if (!allowed.includes(key)) return;
    SE.history.before(`${track.name} 트랙 ${key}`);
    track[key] = !track[key];
    if (key === 'solo' && track.solo) track.muted = false;
    if (key === 'locked' && track.locked && app.selection.kind) {
      /* 잠근 트랙의 선택은 해제 */
      const selTrack = layerTrackOf(app.selection.id)
        || S.tracksOf(app.project, 'audio').find(t => S.trackItems(app.project, t).some(it => it.id === app.selection.id));
      if (selTrack && selTrack.id === track.id) app.selection = { kind: null, id: null };
    }
    app.player.sync(true);
    commit();
    const labels = {
      muted: track.muted ? '음소거 켜짐' : '음소거 꺼짐',
      solo: track.solo ? '솔로 켜짐 — 이 트랙만 들립니다' : '솔로 꺼짐',
      hidden: track.hidden ? '숨김 — 프리뷰·렌더에서 빠집니다' : '다시 보임',
      locked: track.locked ? '잠금 — 편집이 막힙니다' : '잠금 해제',
    };
    trackToast(`${track.name}: ${labels[key]}`, key === 'locked' && track.locked ? '' : 'ok');
  }

  function addTrack(type) {
    const names = { video: '비디오', audio: '오디오', subtitle: '자막' };
    const kind = ['video', 'audio', 'subtitle'].includes(type) ? type : 'video';
    SE.history.before(`${names[kind]} 트랙 추가`);
    const track = S.addTrack(app.project, kind);
    if (!track) { toast('트랙을 더 만들 수 없습니다 (최대 12개).', 'err'); return null; }
    commit();
    toast(`${track.name} ${names[kind]} 트랙을 추가했습니다.`, 'ok', 2200);
    return track;
  }

  function removeTrack(trackId) {
    const track = S.trackById(app.project, trackId);
    if (!track) return false;
    const res = S.removeTrack(app.project, trackId);
    if (!res.ok) {
      if (res.reason === 'core') toast(`${track.name} 는 기본 트랙이라 지울 수 없습니다.`, '', 2200);
      else toast(`${track.name} 에 클립이 남아 있어 지울 수 없습니다. 먼저 비워 주세요.`, 'err', 2600);
      return false;
    }
    SE.history.before('트랙 삭제');
    commit();
    toast(`${track.name} 트랙을 지웠습니다.`, '', 1800);
    return true;
  }

  /* 같은 타입의 다른 트랙으로 블록을 옮긴다 (V1 ↔ V2 · A1 ↔ A2 · S1 ↔ S2) */
  function moveItemToTrack(kind, id, toTrackId) {
    const p = app.project;
    const to = S.trackById(p, toTrackId);
    if (!to || to.locked) return false;

    if (kind === 'clip') {
      if (to.type !== 'video' || to.legacy === 'clips') return false;
      const idx = p.clips.findIndex(c => c.id === id);
      if (idx < 0) return false;
      const tl = S.timeline(p);
      const it = tl.items.find(x => x.clip.id === id);
      const start = it ? it.outStart : 0;
      const raw = S.clipJSON(p.clips[idx]);
      p.clips.splice(idx, 1);
      const last = p.clips[p.clips.length - 1];
      if (last) last.transition = { type: 'none', duration: S.DEFAULT_TRANSITION.duration };
      const layer = S.normalizeLayerItem({ ...raw, id: raw.id, tlStart: start, trackId: to.id });
      to.items.push(layer);
      app.selection = { kind: 'layer', id: layer.id };
      S.prepareSubtitles(p);
      commit();
      trackToast(`클립을 ${to.name} 로 옮겼습니다.`, 'ok', TRACK_DROP_TOAST);
      return true;
    }

    if (kind === 'layer') {
      const from = layerTrackOf(id);
      const item = findLayer(id);
      if (!from || !item || to.type !== 'video') return false;
      if (to.legacy === 'clips') {
        const raw = S.layerJSON(item);
        const atTL = S.num(item.tlStart, 0);
        from.items = S.trackItems(p, from).filter(x => x.id !== id);
        /* v64 — 레이어를 V1 으로 내리면 그 타임라인 자리 그대로 선다 */
        const clip = S.normalizeClip({
          ...raw, tlStart: atTL,
          transition: { type: 'none', duration: S.DEFAULT_TRANSITION.duration },
        });
        const tl = S.timeline(p);
        let at = p.clips.length;
        for (let i = 0; i < tl.items.length; i++) {
          if (atTL < tl.items[i].outStart + tl.items[i].dur / 2) { at = i; break; }
        }
        p.clips.splice(at, 0, clip);
        S.normalizeClipLayout(p);
        app.selection = { kind: 'clip', id: clip.id };
        commit();
        trackToast(`레이어를 ${to.name} 로 옮겼습니다.`, 'ok', TRACK_DROP_TOAST);
        return true;
      }
      from.items = S.trackItems(p, from).filter(x => x.id !== id);
      item.trackId = to.id;
      to.items.push(item);
      app.selection = { kind: 'layer', id: item.id };
      commit();
      trackToast(`레이어를 ${to.name} 로 옮겼습니다.`, 'ok', TRACK_DROP_TOAST);
      return true;
    }

    if (kind === 'sub') {
      if (to.type !== 'subtitle') return false;
      const sub = (p.subtitles || []).find(s => s.id === id) || S.trackItems(p, S.tracksOf(p, 'subtitle')[0] || {}).find(s => s.id === id);
      let fromTrack = S.tracksOf(p, 'subtitle').find(t => S.trackItems(p, t).some(s => s.id === id));
      if (!sub || !fromTrack || fromTrack.id === to.id) return false;
      fromTrack.items = S.trackItems(p, fromTrack).filter(s => s.id !== id);
      if (fromTrack.legacy === 'subtitles') p.subtitles = fromTrack.items;
      if (to.legacy === 'subtitles') p.subtitles.push(sub); else to.items.push(sub);
      app.selection = { kind: 'sub', id: sub.id };
      commit();
      trackToast(`자막을 ${to.name} 로 옮겼습니다.`, 'ok', TRACK_DROP_TOAST);
      return true;
    }

    if (kind === 'aitem') {
      if (to.type !== 'audio') return false;
      const item = selectedAudioItem();
      const from = S.tracksOf(p, 'audio').find(t => !t.legacy && S.trackItems(p, t).some(it => it.id === id));
      if (!item || !from) return false;
      from.items = from.items.filter(it => it.id !== id);
      if (to.legacy === 'bgm') {
        p.bgm = bgmFromAudioItem(item);
        if (app.bgm) {
          const lib = SE.library.get(item.mediaId);
          if (lib) app.bgm.loadUrl(lib.url, lib.name, lib.id);
          app.bgm.apply(p);
        }
        app.selection = { kind: 'bgm', id: 'bgm' };
      } else if (to.legacy === 'sfx') {
        /* SFX 레인은 효과음 전용 — 옮길 수 없다 */
        from.items.push(item);
        return false;
      } else {
        item.trackId = to.id;
        to.items.push(item);
        app.selection = { kind: 'aitem', id: item.id };
      }
      commit();
      trackToast(`오디오를 ${to.name} 로 옮겼습니다.`, 'ok', TRACK_DROP_TOAST);
      return true;
    }

    if (kind === 'bgm') {
      if (to.type !== 'audio') return false;
      const bgm = p.bgm;
      if (!bgm || !bgm.mediaId) return false;
      if (to.legacy === 'bgm') return false;
      const item = audioItemFromBgm(bgm, to.id);
      p.bgm = { ...S.DEFAULT_BGM, volume: bgm.volume };
      if (app.bgm) app.bgm.clear();
      to.items.push(item);
      app.selection = { kind: 'aitem', id: item.id };
      commit();
      trackToast(`BGM 을 ${to.name} 로 옮겼습니다.`, 'ok', TRACK_DROP_TOAST);
      return true;
    }
    return false;
  }

  function audioItemFromBgm(bgm, trackId) {
    return S.normalizeAudioItem({
      mediaId: bgm.mediaId, name: bgm.name,
      start: bgm.trackStart, duration: S.bgmLength(bgm),
      trimStart: bgm.trimStart, trimEnd: bgm.trimEnd,
      sourceDuration: bgm.duration, loop: bgm.loop,
      volume: bgm.volume, muted: bgm.muted, trackId,
    });
  }

  function bgmFromAudioItem(item) {
    return S.normalizeBgm({
      volume: item.volume, loop: item.loop && true, muted: item.muted, name: item.name,
      mediaId: item.mediaId, duration: item.sourceDuration || item.trimEnd,
      trackStart: item.start, trimStart: item.trimStart, trimEnd: item.trimEnd,
    });
  }

  /* 잠긴 트랙은 자르지 않는다 */
  function splitItemAtTime(kind, id, t) {
    const p = app.project;
    if (kind === 'layer') {
      const track = layerTrackOf(id);
      const item = findLayer(id);
      if (!item || !track) return null;
      if (track.locked) { toast(`${track.name} 트랙은 잠겨 있습니다 — 자물쇠를 먼저 풀어 주세요.`, '', 2400); return null; }
      const local = t - S.num(item.tlStart, 0);
      const dur = S.clipDuration(item);
      if (local < S.CLIP_MIN || dur - local < S.CLIP_MIN) { toast('블록이 너무 짧아 이 위치에서는 나눌 수 없습니다.', 'err'); return null; }
      SE.history.before('레이어 분할');
      const raw = S.layerJSON(item);
      const second = S.normalizeLayerItem({ ...raw, id: null, tlStart: S.round(t, 3), trackId: track.id });
      if (S.isStill(item)) {
        second.start = 0; second.end = S.round(dur - local, 3);
        item.start = 0; item.end = S.round(local, 3);
      } else {
        const cut = S.round(item.start + local * (item.speed || 1), 3);
        second.start = cut; second.end = item.end;
        item.end = cut;
      }
      track.items.push(second);
      app.selection = { kind: 'layer', id: second.id };
      commit();
      showSplitDelete(true);
      flushSave();
      toast('블록을 분할했습니다.', 'ok', 1500);
      return second;
    }
    if (kind === 'sub') {
      const sub = findSubItem(id);
      const track = S.tracksOf(p, 'subtitle').find(tr => S.trackItems(p, tr).some(s => s.id === id));
      if (!sub || !track) return null;
      if (track.locked) { toast(`${track.name} 트랙은 잠겨 있습니다 — 자물쇠를 먼저 풀어 주세요.`, '', 2400); return null; }
      if (t <= sub.start + 0.1 || t >= sub.end - 0.1) {
        toast('자막이 너무 짧아 이 위치에서는 나눌 수 없습니다.', 'err');
        return null;
      }
      SE.history.before('자막 분할');
      const copy = S.normalizeSubtitle({ ...S.subtitleJSON(sub), id: null, start: t }, p);
      sub.end = S.round(t, 2);
      if (track.legacy === 'subtitles') p.subtitles.push(copy); else track.items.push(copy);
      app.selection = { kind: 'sub', id: copy.id };
      commit();
      showSplitDelete(true);
      flushSave();
      toast('자막을 분할했습니다.', 'ok', 1400);
      return copy;
    }
    if (kind === 'aitem') {
      /* 예전에는 selectedAudioItem() 만 썼다 — razor 처럼 선택을 바꾸지 않고 부르는 길에서는
         엉뚡한 블록을 자르거나 아예 못 찾았다. id 로 먼저 찾는다. */
      const item = findAudioItemById(id) || (app.selection.kind === 'aitem' ? selectedAudioItem() : null);
      const track = S.tracksOf(p, 'audio').find(tr => !tr.legacy && S.trackItems(p, tr).some(it => it.id === item.id));
      if (!item || !track) return null;
      if (track.locked) { toast(`${track.name} 트랙은 잠겨 있습니다 — 자물쇠를 먼저 풀어 주세요.`, '', 2400); return null; }
      const local = t - item.start;
      const dur = S.audioItemDuration(item);
      if (local < 0.1 || dur - local < 0.1) {
        toast('오디오 블록 양끝에서 0.1초 안쪽은 나눌 수 없습니다 — 자를 곳으로 플레이헤드를 옮겨 주세요.', 'err', 2600);
        return null;
      }
      SE.history.before('오디오 분할');
      const cutSrc = S.audioItemSourceAt(item, local);
      const second = S.normalizeAudioItem({
        ...S.audioItemJSON(item), id: null, start: S.round(t, 3),
        duration: S.round(dur - local, 3), trimStart: cutSrc, trackId: track.id,
      });
      item.duration = S.round(local, 3);
      item.trimEnd = cutSrc;
      item.loop = false;
      track.items.push(second);
      app.selection = { kind: 'aitem', id: second.id };
      commit();
      showSplitDelete(true);
      flushSave();
      toast('오디오를 분할했습니다.', 'ok', 1400);
      return second;
    }
    return null;
  }

  function openAudioItemSheet(id) {
    const item = (S.tracksOf(app.project, 'audio')
      .map(tr => S.trackItems(app.project, tr)).flat().find(it => it.id === id)) || selectedAudioItem();
    if (!item) return;
    app.selection = { kind: 'aitem', id: item.id };
    openSheet('aitem', item.id);
  }

  function openAspectSheet() { openSheet('aspect'); }
  function openExportSheet() { openSheet('export'); }
  function openTransitionSheet(index) {
    const clips = app.project.clips || [];
    if (!clips[index] || !clips[index + 1]) return;
    app.selection = { kind: 'clip', id: clips[index].id };
    openSheet('transition', clips[index].id);
  }

  /* 슬라이더: 끄는 동안 한 단계로 묶고, 손을 떼면 저장 */
  function liveRange(input, label, apply) {
    const begin = () => { SE.history.begin(label); };
    input.addEventListener('focus', begin, { once: true });
    input.addEventListener('pointerdown', begin);
    input.addEventListener('input', () => { apply(S.num(input.value, 0)); touch(); });
    input.addEventListener('change', () => { SE.history.end(); commit(); });
  }

  /* ---------- 클립 시트 ---------- */
  /* ---------------------------------------------------------------- 오디오 분리 (J·L 컷)
     비디오 클립의 소리만 자유 오디오 트랙(A1·A2…) 블록으로 떼어 낸다.
     원본 영상은 음소거되고, 떼어 낸 블록은 원본 길이(sourceDuration)까지 양끝을 늘일 수 있다.
     이후 영상을 더 자르거나 지워도 오디오 블록은 남아 계속 재생·내보내기 된다. */
  function detachInfoFor(clip) {
    if (!clip) return { ok: false, note: '분리할 클립을 고르세요.' };
    const kind = clip.kind || 'video';
    if (kind === 'image') return { ok: false, note: '사진 클립에는 떼어 낼 소리가 없습니다.' };
    if (kind === 'freeze') return { ok: false, note: '프리즈 프레임에는 소리가 없습니다.' };
    if (!clip.mediaId) return { ok: false, note: '원본 미디어가 연결되지 않아 소리를 뗄 수 없습니다.' };
    if (!SE.library.get(clip.mediaId)) return { ok: false, note: '원본 파일이 이 기기에 없습니다 — 미디어를 다시 연결해 주세요.' };
    const dup = S.detachedItemFor ? S.detachedItemFor(app.project, clip) : null;
    if (dup) {
      const track = S.tracksOf(app.project, 'audio').find(tr => S.trackItems(app.project, tr).some(it => it.id === dup.id));
      return { ok: true, detached: dup, note: `이미 분리된 소리가 ${track ? track.name : '오디오'} 트랙에 있습니다. 영상은 음소거 상태입니다. 다시 분리하면 소리가 겹칩니다.` };
    }
    return { ok: true, note: '이 클립의 소리만 A1·A2 트랙으로 떼어 냅니다. 원본 영상은 음소거되고, 떼어 낸 블록은 원본 길이까지 양끝을 늘일 수 있습니다.' };
  }

  /* 버튼·시트에서 부르는 실행 — 기록(Undo)·선택·안내까지 맡는다 */
  function detachClipAudio(clipId) {
    const clip = (app.project.clips || []).find(c => c.id === clipId) || findLayer(clipId);
    if (!clip) return null;
    const info = detachInfoFor(clip);
    if (!info.ok) { toast(info.note, 'err', 3200); return null; }
    if (info.detached) toast('이미 분리된 클립입니다 — 소리가 두 번 나지 않게 한 번만 분리합니다.', '', 3000);
    SE.history.before('오디오 분리');
    const res = S.detachClipAudio(app.project, clip.id);
    if (!res.ok) {
      const msg = {
        image: '사진 클립에는 소리가 없습니다.',
        freeze: '프리즈 프레임에는 소리가 없습니다.',
        'no-media': '원본 미디어가 연결되지 않았습니다.',
        detached: '이미 분리된 클립입니다.',
        'no-track': '오디오 트랙을 더 만들 수 없습니다 (최대 12개).',
      }[res.reason] || '오디오를 분리하지 못했습니다.';
      toast(msg, 'err', 3200);
      return null;
    }
    app.selection = { kind: 'aitem', id: res.item.id };
    app.player.seek(Math.max(0, S.num(res.item.start, 0) + 0.02));
    commit();
    toast(`${res.track.name} 트랙으로 오디오를 분리했습니다 — 영상은 음소거됐고, 블록 양끝을 끌어 원본 길이까지 늘릴 수 있습니다.`, 'ok', 4400);
    return res;
  }

  /* v69 — 자동 리프레임: 피사체를 따라가는 위치 키프레임을 만든다 (reframe.js) */
  let reframing = false;
  /* ---------- v69 — 프리뷰 사본(프록시) ---------- */
  function proxySectionHtml(c) {
    const item = SE.library.get(c.mediaId);
    const st = SE.proxy.status(item);
    const pr = SE.proxy.prefs();
    const dims = item ? `${item.width || '?'}×${item.height || '?'}` : '?';
    let line = '';
    if (st.state === 'ready') line = `${st.active === false ? '원본으로 보는 중' : `사본(${st.width}×${st.pxHeight})으로 보는 중`} · 원본 ${dims}`;
    else if (st.state === 'making') line = `${st.height}p 사본을 만드는 중… (엔진)`;
    else if (st.state === 'skipped') line = `원본(${dims})이 이미 작아 사본이 필요 없습니다.`;
    else if (st.state === 'error') line = '사본을 못 만들었습니다: ' + st.error;
    else line = `원본 ${dims} · ${SE.proxy.shouldProxy(item) ? '무거운 영상이라 사본을 권합니다.' : '사본 없이 원본으로 봅니다.'}`;
    return `
      <div class="section" id="sec-proxy">
        <p class="section-title">프리뷰 사본 (프록시)</p>
        <p class="hint" id="proxyLine">${esc(line)}</p>
        <div class="row wrap">
          ${st.state === 'ready'
            ? `<button class="btn ghost small" id="btnProxyToggle" type="button">${st.active === false ? '사본으로 보기' : '원본으로 보기'}</button>
               <button class="btn ghost small" id="btnProxyDrop" type="button">사본 지우기</button>`
            : `<button class="btn small" id="btnProxyMake" type="button" ${st.state === 'making' || !item || !item.file ? 'disabled' : ''}><span>${st.state === 'error' ? '다시 만들기' : '사본 만들기'}</span></button>`}
          <select id="proxyHeight" aria-label="사본 해상도">
            ${SE.proxy.HEIGHTS.map(h => `<option value="${h}" ${h === pr.height ? 'selected' : ''}>${h}p</option>`).join('')}
          </select>
        </div>
        <label class="switch" style="margin-top:8px"><input type="checkbox" id="proxyAuto" ${pr.auto ? 'checked' : ''}><span>큰 영상(QHD·4K·고비트레이트)은 자동으로 사본 만들기</span></label>
        <p class="hint">프리뷰만 가벼운 사본을 쓰고, 렌더와 내보내기는 언제나 원본입니다. 렌더 엔진이 있어야 만들 수 있습니다.</p>
      </div>`;
  }

  function bindProxySection(c) {
    const item = SE.library.get(c.mediaId);
    const rerender = () => { if (app.sheet && app.sheet.kind === 'clip' && app.sheet.id === c.id) renderClipSheet(c.id); };
    if ($('btnProxyMake')) $('btnProxyMake').addEventListener('click', async () => {
      const p = rerender;
      try {
        const st = await SE.proxy.make(item, { height: SE.proxy.prefs().height });
        toast(st.state === 'skipped' ? '원본이 이미 작아 사본을 만들지 않았습니다.' : '프리뷰를 사본으로 바꿨습니다. 내보내기는 원본으로 합니다.', 'ok', 3200);
      } catch (err) {
        toast('프리뷰 사본 실패: ' + ((err && err.message) || err), 'err', 5200);
      }
      p();
    });
    if ($('btnProxyToggle')) $('btnProxyToggle').addEventListener('click', async () => {
      await SE.proxy.setActive(item, SE.proxy.status(item).active === false);
      rerender();
    });
    if ($('btnProxyDrop')) $('btnProxyDrop').addEventListener('click', async () => { await SE.proxy.drop(item); rerender(); });
    if ($('proxyHeight')) $('proxyHeight').addEventListener('change', (e) => { SE.proxy.setPrefs({ height: Number(e.target.value) }); });
    if ($('proxyAuto')) $('proxyAuto').addEventListener('change', (e) => { SE.proxy.setPrefs({ auto: e.target.checked }); });
  }

  async function runReframe(clip) {
    if (reframing || !SE.reframe || !clip) return;
    reframing = true;
    const btn = $('btnReframe');
    if (btn) { btn.disabled = true; btn.querySelector('span').textContent = '분석 중… 0%'; }
    try {
      const res = await SE.reframe.reframeClip(app.project, clip, {
        onProgress: (p) => { const b = $('btnReframe'); if (b) b.querySelector('span').textContent = `분석 중… ${Math.round(p * 100)}%`; },
      });
      if (!res.keyframes) { toast(res.reason || '리프레임할 것이 없습니다.', '', 4200); return; }
      SE.history.before('자동 리프레임');
      clip.keyframes = res.keyframes;
      commit();
      toast(`자동 리프레임 — 키프레임 ${res.keyframes.length}개 (${res.by === 'face' ? '얼굴 기준' : '움직임·윤곽 기준'})`, 'ok', 3600);
    } catch (err) {
      toast('자동 리프레임 실패: ' + ((err && err.message) || err), 'err', 5200);
    } finally {
      reframing = false;
      if (app.sheet && app.sheet.kind === 'clip') renderClipSheet(clip.id);
    }
  }

  function renderClipSheet(id) {
    const p = app.project;
    const idx = p.clips.findIndex(c => c.id === id);
    const isLayer = idx < 0;
    const c = isLayer ? findLayer(id) : p.clips[idx];
    if (!c) { closeSheet(); return; }
    /* v63 — 모션 카드는 클립 시트 대신 카드 전용 인스팩터 */
    if (c.kind === 'motion' && SE.motionUi) { SE.motionUi.renderClipSheet(c, isLayer, idx); return; }
    const item = SE.library.get(c.mediaId);
    const f = c.filter || S.DEFAULT_FILTER;
    const detachInfo = detachInfoFor(c);
    $('sheetTitle').textContent = isLayer
      ? `레이어 · ${c.kind === 'image' ? '사진' : '영상'}`
      : `클립 ${idx + 1} · ${c.kind === 'image' ? '사진' : '영상'}`;
    $('sheetBody').innerHTML = `
      <div class="sheet-note">${esc(c.name || '이름 없음')}<br>
        원본 ${c.width || '?'}×${c.height || '?'} · 소스 ${c.start.toFixed(1)}~${c.end.toFixed(1)}초 · 타임라인 <b>${S.clipDuration(c).toFixed(2)}초</b>
        ${item ? '' : ' · <b style="color:#ff9db5">미디어를 다시 열 수 없습니다</b>'}</div>

      <div class="section" id="sec-rotate">
        <p class="section-title">화면 회전</p>
        <div class="row wrap">
          <button class="btn ghost small" id="btnRotCCW" type="button" aria-label="반시계 90도">↺ 90°</button>
          <button class="btn ghost small" id="btnRotCW" type="button" aria-label="시계 90도">↻ 90°</button>
          <span class="spacer"></span>
          <button class="btn ghost small" id="btnRotReset" type="button">0° 초기화</button>
        </div>
        <div class="field" style="margin-top:8px">
          <div class="field-head"><label for="clipRotRange">기울임 각도</label><output id="clipRotVal">${S.rotationOf(c).toFixed(0)}°</output></div>
          <div class="range-num">
            <input type="range" id="clipRotRange" min="-180" max="180" step="1" value="${S.rotationOf(c)}" aria-label="회전 각도">
            <input type="number" id="clipRotNum" min="-180" max="180" step="1" value="${S.rotationOf(c)}" aria-label="회전 각도 직접 입력">
          </div>
        </div>
        <p class="hint">프리뷰 위 <b>회전 손잡이</b>로도 직접 돌릴 수 있습니다. 0°·±90°·180° 근처는 자동으로 붙고,
          내보내기(브라우저·FFmpeg)도 프리뷰와 같은 각도로 나갑니다.</p>
      </div>

      <div class="section">
        <p class="section-title">속도</p>
        <div class="chip-row">
          ${S.SPEEDS.map(v => `<button class="chip-btn${Math.abs(c.speed - v) < 0.001 ? ' sel' : ''}" data-speed="${v}" type="button">${v}×</button>`).join('')}
        </div>
        <p class="hint">배속을 바꾸면 클립 길이와 소리 속도가 함께 바뀝니다.</p>
      </div>

      <div class="section" id="sec-curve">
        <p class="section-title">속도 커브</p>
        <div class="chip-row">
          ${S.SPEED_CURVES.map(cv => `<button class="chip-btn${(c.speedCurve ? c.speedCurve.preset : 'none') === cv.id ? ' sel' : ''}" data-curve="${cv.id}" type="button">${cv.label}</button>`).join('')}
        </div>
        <p class="hint">가속·감속·점프는 구간을 조각내 각기 다른 배속을 줍니다. 프리뷰·내보내기·FFmpeg 결과가 같습니다.</p>
        <div class="row wrap" style="margin-top:8px">
          <label class="switch"><input type="checkbox" id="clipReverse" ${c.reverse ? 'checked' : ''}><span>역재생</span></label>
          <span class="spacer"></span>
          <button class="btn ghost tiny" id="btnFreeze" type="button">${SE.icons.icon('freeze', '', 12)}<span>프리즈 프레임</span></button>
        </div>
      </div>

      <div class="section" id="sec-color">
        <p class="section-title">색감 · 필터</p>
        <div class="chip-row">
          ${S.FILTER_PRESETS.map(fr => `<button class="chip-btn${f.preset === fr.id ? ' sel' : ''}" data-preset="${fr.id}" type="button">${fr.label}</button>`).join('')}
        </div>
        <div class="field" style="margin-top:10px">
          <div class="field-head"><label for="fBright">밝기</label><output id="fBrightVal">${Math.round(f.brightness * 100)}</output></div>
          <input type="range" id="fBright" min="-50" max="50" step="1" value="${Math.round(f.brightness * 100)}">
        </div>
        <div class="field">
          <div class="field-head"><label for="fContrast">대비</label><output id="fContrastVal">${Math.round(f.contrast * 100)}</output></div>
          <input type="range" id="fContrast" min="50" max="200" step="1" value="${Math.round(f.contrast * 100)}">
        </div>
        <div class="field">
          <div class="field-head"><label for="fSat">채도</label><output id="fSatVal">${Math.round(f.saturation * 100)}</output></div>
          <input type="range" id="fSat" min="0" max="200" step="1" value="${Math.round(f.saturation * 100)}">
        </div>
        <p class="hint">프리뷰(Canvas 필터)와 FFmpeg(eq) 에 <b>같은 값</b>이 적용됩니다.</p>
      </div>

      <div class="section" id="sec-sound">
        <p class="section-title">소리</p>
        <div class="field">
          <div class="field-head"><label for="clipVol">클립 볼륨</label><output id="clipVolVal">${Math.round(c.volume * 100)}%</output></div>
          <input type="range" id="clipVol" min="0" max="300" step="1" value="${Math.round(c.volume * 100)}">
        </div>
        <label class="switch"><input type="checkbox" id="clipMute" ${c.muted ? 'checked' : ''}><span>이 클립 음소거</span></label>
        <div class="grid2" style="margin-top:10px">
          <label class="field"><span>페이드 인 <b id="fadeInVal">${c.fadeIn.toFixed(1)}</b>초</span><input type="range" id="clipFadeIn" min="0" max="5" step="0.1" value="${c.fadeIn}"></label>
          <label class="field"><span>페이드 아웃 <b id="fadeOutVal">${c.fadeOut.toFixed(1)}</b>초</span><input type="range" id="clipFadeOut" min="0" max="5" step="0.1" value="${c.fadeOut}"></label>
        </div>
        <p class="section-title" style="margin-top:12px">음성 프리셋</p>
        <div class="chip-row">
          ${S.VOICE_PRESETS.map(v => `<button class="chip-btn${(c.voice || 'none') === v.id ? ' sel' : ''}" data-voice="${v.id}" type="button">${v.label}</button>`).join('')}
        </div>
        <label class="switch" style="margin-top:10px"><input type="checkbox" id="clipDenoise" ${c.denoise ? 'checked' : ''}><span>노이즈 감소 (highpass·afftdn)</span></label>
        <p class="section-title" style="margin-top:12px">오디오 분리 (J·L 컷)</p>
        <div class="row wrap">
          <button class="btn small" id="btnDetachAudio" type="button" ${detachInfo.ok ? '' : 'disabled'}>${SE.icons.icon('music', '', 13)}<span>오디오 분리</span></button>
        </div>
        <p class="hint">${esc(detachInfo.note)}</p>
      </div>

      <div class="section" id="sec-autocut">
        <p class="section-title">AI 자동 편집 · 무음 컷</p>
        <div class="row wrap">
          <button class="btn small" id="btnOpenAutoCut" type="button">${SE.icons.icon('cut', '', 13)}<span>무음 구간 자동 컷</span></button>
          <button class="btn ghost small" id="btnOpenAutoCutAll" type="button">V1 전체</button>
        </div>
        <p class="hint">말이 없는 구간을 찾아 잘라내고 빈틈을 당깁니다 (엔진의 FFmpeg silencedetect). 감도·최소 무음 길이·앞뒤 여유를 조절하려면 열어서 실행하세요.</p>
      </div>

      <div class="section" id="sec-keyframe">
        <p class="section-title">키프레임 (위치·크기·투명도)</p>
        <div class="row wrap">
          <button class="btn small" id="btnKfAdd" type="button">${SE.icons.icon('keyframe', '', 13)}<span>현재 위치에 키프레임</span></button>
          ${(c.keyframes || []).length ? `<button class="btn ghost small" id="btnKfClear" type="button">모두 지우기</button>` : ''}
          ${c.kind === 'video' && SE.reframe ? `<button class="btn small" id="btnReframe" type="button">${SE.icons.icon('fit', '', 13)}<span>자동 리프레임</span></button>` : ''}
        </div>
        ${c.kind === 'video' && SE.reframe ? '<p class="hint">자동 리프레임: 얼굴(없으면 움직임이 몰린 곳)을 찾아 화면이 피사체를 따라가도록 위치 키프레임을 만듭니다. 이 클립의 키프레임을 바꿉니다 (되돌리기 가능).</p>' : ''}
        ${(c.keyframes || []).length ? `<div class="kf-list">${c.keyframes.map((k, i) => `<span class="kf-chip">${k.t.toFixed(2)}s <b>×${k.scale.toFixed(2)}</b> <em>${Math.round(k.opacity * 100)}%</em><button type="button" data-kf-del="${i}" aria-label="키프레임 삭제">×</button></span>`).join('')}</div>` : '<p class="hint">키프레임이 없으면 화면 맞춤(줌·위치) 값이 그대로 쓰입니다.</p>'}
        <p class="hint">키프레임이 있으면 프리뷰 드래그·휠 줌이 플레이헤드와 가장 가까운 키프레임에 기록됩니다.</p>
      </div>

      ${c.kind === 'video' && SE.proxy ? proxySectionHtml(c) : ''}

      <div class="section" id="sec-visual">
        <p class="section-title">비주얼 이펙트</p>
        <div class="chip-row">
          ${S.VISUAL_EFFECTS.map(v => `<button class="chip-btn${(c.visual.effect || 'none') === v.id ? ' sel' : ''}" data-visual="${v.id}" type="button">${v.label}</button>`).join('')}
        </div>
        <div class="field" style="margin-top:10px">
          <div class="field-head"><label for="visPower">강도</label><output id="visPowerVal">${Math.round((c.visual.intensity === undefined ? 1 : c.visual.intensity) * 100)}</output></div>
          <input type="range" id="visPower" min="0" max="200" step="5" value="${Math.round((c.visual.intensity === undefined ? 1 : c.visual.intensity) * 100)}" ${c.visual.effect === 'none' ? 'disabled' : ''}>
        </div>
        <p class="hint">비네트·블러·글리치(RGB 시프트)·그레인·흔들림·레트로·거울 — FFmpeg 렌더에도 같은 이펙트가 들어갑니다.</p>
      </div>

      <div class="section" id="sec-chroma">
        <p class="section-title">크로마키</p>
        <label class="switch"><input type="checkbox" id="chromaOn" ${c.chroma.enabled ? 'checked' : ''}><span>크로마키 사용 (초록 배경 지우기)</span></label>
        <div class="grid2" style="margin-top:10px">
          <label class="field"><span>키 색상</span><input type="color" id="chromaColor" value="${(c.chroma.color || '#00FF00').toLowerCase()}"></label>
          <label class="field"><span>유사도 <b id="chromaSimVal">${Math.round(c.chroma.similarity * 100)}</b></span><input type="range" id="chromaSim" min="1" max="100" step="1" value="${Math.round(c.chroma.similarity * 100)}"></label>
        </div>
        <div class="field">
          <div class="field-head"><label for="chromaBlend">경계 부드러움</label><output id="chromaBlendVal">${Math.round(c.chroma.blend * 100)}</output></div>
          <input type="range" id="chromaBlend" min="0" max="100" step="1" value="${Math.round(c.chroma.blend * 100)}">
        </div>
        <p class="hint">키 색과 가까운 픽셀을 투명하게 만듭니다 (웹 픽셀 키잉 = FFmpeg chromakey).</p>
      </div>

      <div class="section" id="sec-bgremove">
        <p class="section-title">AI 누끼 (배경 제거)</p>
        <label class="switch"><input type="checkbox" id="bgRemoveOn" ${c.bgRemove.enabled ? 'checked' : ''}><span>인물만 남기고 배경 지우기</span></label>
        <div class="chip-row" style="margin-top:10px">
          ${S.BG_MODES.map(m => `<button class="chip-btn${c.bgRemove.mode === m.id ? ' sel' : ''}" data-bgmode="${m.id}" type="button" ${c.bgRemove.enabled ? '' : 'disabled'}>${m.label}</button>`).join('')}
        </div>
        <div class="grid2" style="margin-top:10px">
          <label class="field"><span>배경 색</span><input type="color" id="bgRemoveColor" value="${(c.bgRemove.color || '#101014').toLowerCase()}" ${c.bgRemove.enabled && c.bgRemove.mode === 'solid' ? '' : 'disabled'}></label>
          <label class="field"><span>경계·블러 <b id="bgFeatherVal">${Math.round((c.bgRemove.feather === undefined ? 0.35 : c.bgRemove.feather) * 100)}</b></span><input type="range" id="bgFeather" min="0" max="100" step="5" value="${Math.round((c.bgRemove.feather === undefined ? 0.35 : c.bgRemove.feather) * 100)}"></label>
        </div>
        <p class="hint" id="bgRemoveStatus">${esc(bgStatusText(c.bgRemove))}</p>
      </div>

      <div class="section" id="sec-frame">
        <p class="section-title">화면 맞춤</p>
        <div class="row between">
          <span class="hint" style="margin:0">줌 ${(c.crop.zoom).toFixed(2)}× · 위치 ${c.crop.panX.toFixed(2)}, ${c.crop.panY.toFixed(2)}</span>
          <button class="btn ghost tiny" id="btnResetCrop" type="button">중앙 초기화</button>
        </div>
        <p class="hint">프리뷰에서 클립을 직접 끌어 옮기고, 휠/핀치로 확대·축소(0.2~4×)할 수 있습니다 — 화면보다 작게 줄여 여백을 만들 수도 있습니다.</p>
      </div>

      ${isLayer ? `<div class="section" id="sec-layer">
        <p class="section-title">레이어 배치</p>
        <div class="grid2">
          <label class="field"><span>시작 (초)</span><input type="number" id="layerStart" min="0" step="0.1" value="${(+c.tlStart).toFixed(1)}"></label>
          <label class="field"><span>크기 (%)</span><input type="number" id="layerScale" min="5" max="200" step="1" value="${Math.round((c.scale === undefined ? 1 : c.scale) * 100)}"></label>
        </div>
        <div class="field">
          <div class="field-head"><label for="layerX">가로 위치</label><output id="layerXVal">${Math.round((c.x === undefined ? 0.5 : c.x) * 100)}%</output></div>
          <input type="range" id="layerX" min="0" max="100" step="1" value="${Math.round((c.x === undefined ? 0.5 : c.x) * 100)}">
        </div>
        <div class="field">
          <div class="field-head"><label for="layerY">세로 위치</label><output id="layerYVal">${Math.round((c.y === undefined ? 0.5 : c.y) * 100)}%</output></div>
          <input type="range" id="layerY" min="0" max="100" step="1" value="${Math.round((c.y === undefined ? 0.5 : c.y) * 100)}">
        </div>
        <div class="field">
          <div class="field-head"><label for="layerOpacity">투명도</label><output id="layerOpacityVal">${Math.round((c.opacity === undefined ? 1 : c.opacity) * 100)}%</output></div>
          <input type="range" id="layerOpacity" min="0" max="100" step="1" value="${Math.round((c.opacity === undefined ? 1 : c.opacity) * 100)}">
        </div>
        <p class="hint">V1 위에 겹쳐 그려집니다. 위치·크기·투명도는 프리뷰와 FFmpeg overlay 에 똑같이 적용됩니다.</p>
      </div>` : ''}

      <div class="section">
        <p class="section-title">${isLayer ? '레이어 관리' : '클립 관리'}</p>
        <div class="row wrap">
          ${isLayer ? '' : `<button class="btn small" id="btnClipPrev" type="button">${SE.icons.icon('chevron-left', '', 14)}<span>앞으로</span></button>
          <button class="btn small" id="btnClipNext" type="button"><span>뒤로</span>${SE.icons.icon('chevron-right', '', 14)}</button>
          <button class="btn small" id="btnClipDup" type="button">${SE.icons.icon('copy', '', 14)}<span>복제</span></button>`}
          <button class="btn danger small" id="btnClipDel" type="button">${SE.icons.icon('trash', '', 14)}<span>삭제</span></button>
        </div>
      </div>`;

    if (isLayer) {
      const track = layerTrackOf(c.id);
      const bindNum = (id2, key, lo, hi) => {
        const el2 = $(id2);
        if (!el2) return;
        el2.addEventListener('change', (e) => {
          if (track && track.locked) { toast(`${track.name} 트랙은 잠겨 있습니다.`, 'err'); return; }
          SE.history.before('레이어 배치');
          c[key] = S.clamp(S.num(e.target.value, c[key]), lo, hi);
          commit();
          renderClipSheet(c.id);
        });
      };
      bindNum('layerStart', 'tlStart', 0, 3600);
      bindNum('layerScale', 'scale', 0.05, 2);
      const rng = (id2, key, out) => {
        const el2 = $(id2);
        if (!el2) return;
        liveRange(el2, '레이어 배치', (v) => {
          c[key] = v / 100;
          $(out).textContent = Math.round(v) + '%';
          if (app.player) app.player.sync(true);
        });
      };
      rng('layerX', 'x', 'layerXVal');
      rng('layerY', 'y', 'layerYVal');
      rng('layerOpacity', 'opacity', 'layerOpacityVal');
    }
    /* 화면 회전 — 90° 버튼·슬라이더·숫자·0° 초기화 (클립·레이어 공통) */
    {
      const setRot = (deg) => {
        c.rotation = S.round(S.normalizeRotation(deg), 1);
        if ($('clipRotRange')) $('clipRotRange').value = String(c.rotation);
        if ($('clipRotNum')) $('clipRotNum').value = String(c.rotation);
        if ($('clipRotVal')) $('clipRotVal').textContent = `${Math.round(c.rotation)}°`;
      };
      const applyRot = (deg) => {
        SE.history.before('화면 회전');
        setRot(deg);
        commit();
        renderClipSheet(c.id);
        if (app.timeline) app.timeline.render();
        pushRotToast(c.rotation);
      };
      if ($('btnRotCW')) $('btnRotCW').addEventListener('click', () => applyRot(S.rotationOf(c) + 90));
      if ($('btnRotCCW')) $('btnRotCCW').addEventListener('click', () => applyRot(S.rotationOf(c) - 90));
      if ($('btnRotReset')) $('btnRotReset').addEventListener('click', () => applyRot(0));
      if ($('clipRotRange')) {
        liveRange($('clipRotRange'), '화면 회전', (v) => {
          c.rotation = S.round(S.normalizeRotation(v), 1);
          $('clipRotNum').value = String(c.rotation);
          $('clipRotVal').textContent = `${Math.round(c.rotation)}°`;
          if (app.timeline) app.timeline.render();
        });
      }
      if ($('clipRotNum')) {
        $('clipRotNum').addEventListener('change', (e) => {
          applyRot(S.num(e.target.value, S.rotationOf(c)));
        });
      }
    }

    $('sheetBody').querySelectorAll('[data-speed]').forEach(btn => {
      btn.addEventListener('click', () => {
        SE.history.before('속도');
        c.speed = S.num(btn.dataset.speed, 1);
        if (c.speedCurve) c.speedCurve = null;
        commit();
        renderClipSheet(c.id);
      });
    });
    $('sheetBody').querySelectorAll('[data-curve]').forEach(btn => {
      btn.addEventListener('click', () => {
        const ok = setSpeedCurve(c, btn.dataset.curve);
        if (ok) renderClipSheet(app.selection.id);
      });
    });
    $('sheetBody').querySelectorAll('[data-visual]').forEach(btn => {
      btn.addEventListener('click', () => {
        SE.history.before('비주얼 이펙트');
        c.visual = S.normalizeVisual({ ...(c.visual || {}), effect: btn.dataset.visual });
        commit();
        renderClipSheet(c.id);
      });
    });
    liveRange($('visPower'), '이펙트 강도', (v) => {
      c.visual = S.normalizeVisual({ ...(c.visual || {}), intensity: v / 100 });
      $('visPowerVal').textContent = Math.round(v);
    });
    $('sheetBody').querySelectorAll('[data-voice]').forEach(btn => {
      btn.addEventListener('click', () => {
        SE.history.before('음성 프리셋');
        c.voice = btn.dataset.voice;
        commit();
        renderClipSheet(c.id);
        toast(`음성: ${(S.VOICE_PRESETS.find(v => v.id === c.voice) || {}).label || '기본'}`, '', 1800);
      });
    });
    if ($('clipReverse')) $('clipReverse').addEventListener('change', (e) => {
      applyReverse(c, e.target.checked);
      renderClipSheet(c.id);
    });
    if ($('btnFreeze')) $('btnFreeze').addEventListener('click', () => { closeSheet(); freezeFrame(); });
    liveRange($('clipFadeIn'), '페이드 인', (v) => { c.fadeIn = S.round(S.clamp(v, 0, 5), 2); $('fadeInVal').textContent = c.fadeIn.toFixed(1); });
    liveRange($('clipFadeOut'), '페이드 아웃', (v) => { c.fadeOut = S.round(S.clamp(v, 0, 5), 2); $('fadeOutVal').textContent = c.fadeOut.toFixed(1); });
    $('clipDenoise').addEventListener('change', (e) => {
      SE.history.before('노이즈 감소');
      c.denoise = e.target.checked;
      commit();
      if (app.player) app.player.sync(true);
    });
    $('chromaOn').addEventListener('change', (e) => {
      SE.history.before('크로마키');
      c.chroma = S.normalizeChroma({ ...(c.chroma || {}), enabled: e.target.checked });
      commit();
      renderClipSheet(c.id);
    });
    $('chromaColor').addEventListener('input', (e) => { SE.history.begin('키 색상'); c.chroma = S.normalizeChroma({ ...c.chroma, color: e.target.value }); touch(); });
    $('chromaColor').addEventListener('change', () => { SE.history.end(); commit(); });
    liveRange($('chromaSim'), '크로마 유사도', (v) => {
      c.chroma = S.normalizeChroma({ ...c.chroma, similarity: v / 100 });
      $('chromaSimVal').textContent = Math.round(v);
    });
    liveRange($('chromaBlend'), '크로마 블렌드', (v) => {
      c.chroma = S.normalizeChroma({ ...c.chroma, blend: v / 100 });
      $('chromaBlendVal').textContent = Math.round(v);
    });
    $('bgRemoveOn').addEventListener('change', (e) => {
      SE.history.before('AI 누끼');
      c.bgRemove = S.normalizeBgRemove({ ...(c.bgRemove || {}), enabled: e.target.checked });
      if (c.bgRemove.enabled) {
        const p = SE.segment.ensure();
        refreshBgStatus('bgRemoveStatus', c.bgRemove);
        p.then(() => refreshBgStatus('bgRemoveStatus', c.bgRemove));
      }
      commit();
      renderClipSheet(c.id);
      if (app.player) app.player.sync(true);
    });
    $('sheetBody').querySelectorAll('[data-bgmode]').forEach(btn => {
      btn.addEventListener('click', () => {
        SE.history.before('누끼 배경');
        c.bgRemove = S.normalizeBgRemove({ ...(c.bgRemove || {}), mode: btn.dataset.bgmode });
        commit();
        renderClipSheet(c.id);
      });
    });
    if ($('bgRemoveColor')) $('bgRemoveColor').addEventListener('input', (e) => {
      SE.history.begin('누끼 배경색');
      c.bgRemove = S.normalizeBgRemove({ ...(c.bgRemove || {}), color: e.target.value });
      touch();
    });
    if ($('bgRemoveColor')) $('bgRemoveColor').addEventListener('change', () => { SE.history.end(); commit(); });
    liveRange($('bgFeather'), '누끼 경계', (v) => {
      c.bgRemove = S.normalizeBgRemove({ ...(c.bgRemove || {}), feather: v / 100 });
      $('bgFeatherVal').textContent = Math.round(v);
    });
    if ($('btnKfAdd')) $('btnKfAdd').addEventListener('click', () => { addKeyframe(c); renderClipSheet(c.id); });
    if ($('btnOpenAutoCut')) $('btnOpenAutoCut').addEventListener('click', () => openAutoCutSheet('clip'));
    if ($('btnOpenAutoCutAll')) $('btnOpenAutoCutAll').addEventListener('click', () => openAutoCutSheet('all'));
    if ($('btnReframe')) $('btnReframe').addEventListener('click', () => runReframe(c));
    if (c.kind === 'video' && SE.proxy) bindProxySection(c);
    if ($('btnKfClear')) $('btnKfClear').addEventListener('click', () => {
      SE.history.before('키프레임');
      c.keyframes = [];
      commit();
      renderClipSheet(c.id);
    });
    $('sheetBody').querySelectorAll('[data-kf-del]').forEach(b => {
      b.addEventListener('click', () => {
        SE.history.before('키프레임');
        c.keyframes.splice(Number(b.dataset.kfDel), 1);
        commit();
        renderClipSheet(c.id);
      });
    });
    $('sheetBody').querySelectorAll('[data-preset]').forEach(btn => {
      btn.addEventListener('click', () => {
        const preset = S.filterPreset(btn.dataset.preset);
        SE.history.before('색감');
        c.filter = { preset: preset.id, brightness: preset.brightness, contrast: preset.contrast, saturation: preset.saturation };
        commit();
        renderClipSheet(c.id);
      });
    });
    liveRange($('fBright'), '밝기', (v) => {
      c.filter = { ...(c.filter || S.DEFAULT_FILTER), preset: 'custom', brightness: v / 100 };
      $('fBrightVal').textContent = Math.round(c.filter.brightness * 100);
    });
    liveRange($('fContrast'), '대비', (v) => {
      c.filter = { ...(c.filter || S.DEFAULT_FILTER), preset: 'custom', contrast: v / 100 };
      $('fContrastVal').textContent = Math.round(c.filter.contrast * 100);
    });
    liveRange($('fSat'), '채도', (v) => {
      c.filter = { ...(c.filter || S.DEFAULT_FILTER), preset: 'custom', saturation: v / 100 };
      $('fSatVal').textContent = Math.round(c.filter.saturation * 100);
    });
    liveRange($('clipVol'), '볼륨', (v) => {
      c.volume = S.clamp(v / 100, 0, 3);   /* v61 — 300% 까지 (작은 말소리 키우기) */
      $('clipVolVal').textContent = Math.round(c.volume * 100) + '%';
    });
    $('clipMute').addEventListener('change', (e) => {
      SE.history.before('음소거');
      c.muted = e.target.checked;
      commit();
      renderClipSheet(c.id);
    });
    if ($('btnDetachAudio')) $('btnDetachAudio').addEventListener('click', () => {
      const made = detachClipAudio(c.id);
      if (made) renderClipSheet(c.id);
    });
    $('btnResetCrop').addEventListener('click', () => {
      SE.history.before('화면 맞춤');
      c.crop = { zoom: 1, panX: 0, panY: 0 };
      commit();
      renderClipSheet(c.id);
    });
    if ($('btnClipPrev')) $('btnClipPrev').addEventListener('click', () => { moveClip(-1); renderClipSheet(c.id); });
    if ($('btnClipNext')) $('btnClipNext').addEventListener('click', () => { moveClip(1); renderClipSheet(c.id); });
    if ($('btnClipDup')) $('btnClipDup').addEventListener('click', () => { duplicateClip(); closeSheet(); });
    $('btnClipDel').addEventListener('click', () => { deleteSelection(); closeSheet(); });
  }

  /* ---------- 자막 시트 ---------- */
  function renderSubSheet(id) {
    const sub = (app.project.subtitles || []).find(s => s.id === id);
    if (!sub) { closeSheet(); return; }
    const total = S.duration(app.project);
    $('sheetTitle').textContent = '자막';
    $('sheetBody').innerHTML = `
      <div class="field">
        <label class="field-head" for="subText"><span>문구</span></label>
        <textarea id="subText" rows="2" maxlength="240" placeholder="예) 오늘의 꿀팁 3가지">${esc(sub.text)}</textarea>
      </div>
      <div class="grid2">
        <label class="field"><span>시작 (초)</span><input type="number" id="subStart" min="0" max="${total.toFixed(2)}" step="0.1" value="${sub.start.toFixed(1)}"></label>
        <label class="field"><span>끝 (초)</span><input type="number" id="subEnd" min="0" max="${total.toFixed(2)}" step="0.1" value="${sub.end.toFixed(1)}"></label>
      </div>
      <div class="row" style="margin:-4px 0 12px">
        <button class="btn ghost tiny" id="subStartHere" type="button">시작 ← 현재</button>
        <button class="btn ghost tiny" id="subEndHere" type="button">끝 ← 현재</button>
        <span class="spacer"></span>
        <button class="btn ghost tiny" id="subCenter" type="button">가운데로</button>
      </div>
      <div class="section" id="sec-caption-list">
        <button class="btn block small" id="btnCaptionList" type="button">자막 목록 교정 · SRT</button>
        <button class="btn block small" id="btnTranscript" type="button" style="margin-top:8px">대본으로 영상 편집 · 군말 삭제</button>
        <button class="btn block small" id="btnTranslate" type="button" style="margin-top:8px">자막 번역 트랙 만들기</button>
        <p class="hint">전체 자막을 한눈에 보고 한 줄씩 고칩니다 (S1 + S2…). 이전/다음 자막으로 옮기며 SRT 로 내보낼 수 있습니다.</p>
      </div>
      <div class="section" id="sec-ai-captions">
        <p class="section-title">AI 자동 자막</p>
        <div class="chip-row">
          ${SE.ai.LANGUAGES.map(l => `<button class="chip-btn${aiLang === l.id ? ' sel' : ''}" data-ailang="${l.id}" type="button">${l.label}</button>`).join('')}
        </div>
        <div class="row wrap" style="margin-top:10px">
          <button class="btn small" id="btnAiCaptions" type="button">${SE.icons.icon('captions', '', 13)}<span>이 클립 자동 자막</span></button>
          <button class="btn ghost small" id="btnAiCaptionsAll" type="button">전체 클립</button>
        </div>
        <p class="hint" id="aiCaptionsStatus" ${aiStatus.kind === 'err' ? 'style="color:#ff9db5"' : (aiStatus.kind === 'ok' ? 'style="color:#9ef0c0"' : '')}>${esc(aiStatus.text || '로컬 엔진의 faster-whisper 가 음성을 받아 타임코드 자막을 만듭니다. 미설치면 설치 명령을 안내합니다.')}</p>
      </div>
      <div class="section">
        <p class="section-title">애니메이션</p>
        <div class="chip-row">
          ${S.SUB_ANIMS.map(a => `<button class="chip-btn${(sub.anim || 'none') === a.id ? ' sel' : ''}" data-anim="${a.id}" type="button">${a.label}</button>`).join('')}
        </div>
        <p class="hint">페이드·팝·슬라이드·타이핑 — 프리뷰와 FFmpeg(ASS) 렌더가 같은 곡선을 씁니다.</p>
      </div>
      <div class="section" id="sec-sub-fade">
        <p class="section-title">페이드 인 · 아웃</p>
        <div class="field">
          <div class="field-head"><label for="subFadeInRange">페이드 인 (초)</label><output id="subFadeInVal">${S.num(sub.fadeIn, 0).toFixed(1)}초</output></div>
          <div class="range-num">
            <input type="range" id="subFadeInRange" min="0" max="5" step="0.1" value="${S.num(sub.fadeIn, 0).toFixed(1)}">
            <input type="number" id="subFadeIn" min="0" max="5" step="0.1" value="${S.num(sub.fadeIn, 0).toFixed(1)}" aria-label="자막 페이드 인 직접 입력">
          </div>
        </div>
        <div class="field">
          <div class="field-head"><label for="subFadeOutRange">페이드 아웃 (초)</label><output id="subFadeOutVal">${S.num(sub.fadeOut, 0).toFixed(1)}초</output></div>
          <div class="range-num">
            <input type="range" id="subFadeOutRange" min="0" max="5" step="0.1" value="${S.num(sub.fadeOut, 0).toFixed(1)}">
            <input type="number" id="subFadeOut" min="0" max="5" step="0.1" value="${S.num(sub.fadeOut, 0).toFixed(1)}" aria-label="자막 페이드 아웃 직접 입력">
          </div>
        </div>
        <p class="hint">자막이 나타나고 사라지는 시간입니다 — 애니메이션과 함께 적용되고, 프리뷰·브라우저 내보내기·FFmpeg(ASS \fad) 렌더가 같은 값을 씁니다.</p>
      </div>
      <div class="section" id="sec-sub-presets">
        <p class="section-title">스타일 프리셋</p>
        <div class="chip-row">
          ${(SE.subStyle ? SE.subStyle.allPresets() : []).map(pr => `<button class="chip-btn" data-subpreset="${esc(pr.id)}" type="button">${esc(pr.label)}${pr.user ? ' ★' : ''}</button>`).join('')}
        </div>
        <div class="row wrap" style="margin-top:10px">
          <label class="switch"><input type="checkbox" id="subPresetAll"><span>모든 자막에 적용</span></label>
          <span class="spacer"></span>
          <button class="btn ghost tiny" id="btnSubPresetSave" type="button">지금 모양 저장</button>
        </div>
        <p class="hint">프리셋은 글꼴·색·배경·애니메이션·단어 강조만 바꿉니다. ★ 는 이 기기에 저장한 내 프리셋(길게 누르면 삭제)입니다.</p>
      </div>
      <div class="section" id="sec-sub-highlight">
        <p class="section-title">말하는 단어 강조</p>
        <div class="chip-row">
          ${S.SUB_HIGHLIGHTS.map(h => `<button class="chip-btn${(sub.hl || 'none') === h.id ? ' sel' : ''}" data-subhl="${h.id}" type="button">${h.label}</button>`).join('')}
        </div>
        <div class="grid2" id="subHlRow" ${(sub.hl || 'none') === 'none' ? 'hidden' : ''}>
          <label class="field"><span>강조색</span><input type="color" id="subHlColor" value="${(sub.hlColor || '#FFE14D').toLowerCase()}"></label>
          <p class="hint" style="align-self:center">${(sub.words || []).length ? `단어 시간 ${(sub.words || []).length}개` : '단어 시간이 없어 글자 수로 나눕니다'}</p>
        </div>
        <p class="hint">AI 자동 자막은 단어마다 시간을 받아 와 정확히 맞습니다. 문구를 고쳐 낱말 수가 달라지면 글자 수 비율로 나눕니다.</p>
      </div>
      <div class="section">
        <p class="section-title">모양</p>
        <label class="field"><span>글꼴</span>
          <select id="subFont">
            ${S.SUB_FONTS.map(f => `<option value="${f.id}"${(sub.fontFamily || 'pretendard') === f.id ? ' selected' : ''}>${esc(f.label)}</option>`).join('')}
          </select>
        </label>
        <p class="hint" style="margin-top:-6px">Pretendard 만 앱에 들어 있습니다. 다른 글꼴은 이 기기와 렌더 엔진 컴퓨터에 깔려 있어야 같은 모양이 나옵니다.</p>
        <div class="field">
          <div class="field-head"><label for="subSize">글자 크기</label><output id="subSizeVal">${sub.fontSize}px</output></div>
          <input type="range" id="subSize" min="20" max="140" step="1" value="${sub.fontSize}">
        </div>
        <div class="grid2">
          <label class="field"><span>글자색</span><input type="color" id="subColor" value="${sub.color.toLowerCase()}"></label>
          <label class="field"><span>배경</span>
            <select id="subBg">
              <option value="box"${sub.background === 'box' ? ' selected' : ''}>반투명 박스</option>
              <option value="outline"${sub.background === 'outline' ? ' selected' : ''}>외곽선</option>
              <option value="none"${sub.background === 'none' ? ' selected' : ''}>없음</option>
            </select>
          </label>
        </div>
        <div class="grid2" id="subBgRow" ${sub.background === 'box' ? '' : 'hidden'}>
          <label class="field"><span>박스색</span><input type="color" id="subBgColor" value="${sub.bgColor.toLowerCase()}"></label>
          <label class="field"><span>불투명도</span><input type="range" id="subBgOpacity" min="0" max="100" step="5" value="${Math.round(sub.bgOpacity * 100)}"></label>
        </div>
        <label class="switch"><input type="checkbox" id="subBold" ${sub.bold ? 'checked' : ''}><span>굵게</span></label>
      </div>
      <div class="section">
        <div class="row">
          <button class="btn small" id="btnSubDup" type="button">${SE.icons.icon('copy', '', 14)}<span>복제</span></button>
          <span class="spacer"></span>
          <button class="btn danger small" id="btnSubDel" type="button">${SE.icons.icon('trash', '', 14)}<span>삭제</span></button>
        </div>
      </div>`;

    const ta = $('subText');
    const beginText = () => SE.history.begin('자막 문구');
    ta.addEventListener('focus', beginText, { once: true });
    ta.addEventListener('input', () => { sub.text = ta.value.slice(0, 240); touch(); });
    ta.addEventListener('blur', () => { SE.history.end(); setTimeout(commit, 0); });
    ta.addEventListener('change', () => { SE.history.end(); setTimeout(commit, 0); });

    const clampTime = () => {
      const len = sub.end - sub.start;
      sub.start = S.round(S.clamp(sub.start, 0, Math.max(0, total - 0.2)), 2);
      sub.end = S.round(S.clamp(Math.max(sub.end, sub.start + 0.2), 0, total || len), 2);
    };
    $('subStart').addEventListener('change', (e) => {
      SE.history.before('자막 시간'); sub.start = S.num(e.target.value, sub.start); clampTime(); commit(); renderSubSheet(sub.id);
    });
    $('subEnd').addEventListener('change', (e) => {
      SE.history.before('자막 시간'); sub.end = S.num(e.target.value, sub.end); clampTime(); commit(); renderSubSheet(sub.id);
    });
    $('subStartHere').addEventListener('click', () => {
      SE.history.before('자막 시간'); sub.start = S.round(app.player.currentTime(), 2); clampTime(); commit(); renderSubSheet(sub.id);
    });
    $('subEndHere').addEventListener('click', () => {
      SE.history.before('자막 시간'); sub.end = S.round(app.player.currentTime(), 2); clampTime(); commit(); renderSubSheet(sub.id);
    });
    $('subCenter').addEventListener('click', () => {
      SE.history.before('자막 위치'); sub.x = 0.5; commit(); renderSubSheet(sub.id);
    });
    liveRange($('subSize'), '자막 크기', (v) => { sub.fontSize = Math.round(v); $('subSizeVal').textContent = v + 'px'; });
    /* v61 — 자막 페이드 인/아웃 (프리뷰·내보내기 공통) */
    const subFade = (key, sliderId, numId, outId) => {
      const apply = (v) => {
        sub[key] = S.round(S.clamp(v, 0, 5), 2);
        if ($(numId)) $(numId).value = sub[key].toFixed(1);
        if ($(outId)) $(outId).textContent = sub[key].toFixed(1) + '초';
        if (app.timeline) app.timeline.render();
        requestDraw();
      };
      liveRange($(sliderId), key === 'fadeIn' ? '자막 페이드 인' : '자막 페이드 아웃', apply);
      $(numId).addEventListener('change', (e) => {
        SE.history.before(key === 'fadeIn' ? '자막 페이드 인' : '자막 페이드 아웃');
        apply(S.num(e.target.value, 0));
        commit();
        renderSubSheet(sub.id);
      });
    };
    subFade('fadeIn', 'subFadeInRange', 'subFadeIn', 'subFadeInVal');
    subFade('fadeOut', 'subFadeOutRange', 'subFadeOut', 'subFadeOutVal');
    $('subColor').addEventListener('input', (e) => { SE.history.begin('자막 색'); sub.color = e.target.value; touch(); });
    $('subColor').addEventListener('change', () => { SE.history.end(); commit(); });
    $('subBg').addEventListener('change', (e) => {
      SE.history.before('자막 배경'); sub.background = e.target.value; commit(); renderSubSheet(sub.id);
    });
    $('sheetBody').querySelectorAll('[data-ailang]').forEach(btn => {
      btn.addEventListener('click', () => {
        aiLang = btn.dataset.ailang;
        renderSubSheet(sub.id);
      });
    });
    if ($('btnCaptionList')) $('btnCaptionList').addEventListener('click', () => {
      const list = SE.captions ? SE.captions.collect(app.project) : [];
      const at = list.findIndex(x => x.id === sub.id);
      openCaptionList(at >= 0 ? at : 0);
    });
    if ($('btnTranscript')) $('btnTranscript').addEventListener('click', () => { if (transcriptUi) transcriptUi.open(); });
    if ($('btnTranslate')) $('btnTranslate').addEventListener('click', () => { if (translateUi) translateUi.open(); });
    if ($('btnAiCaptions')) $('btnAiCaptions').addEventListener('click', () => runAutoCaptions('clip'));
    if ($('btnAiCaptionsAll')) $('btnAiCaptionsAll').addEventListener('click', () => runAutoCaptions('all'));
    $('sheetBody').querySelectorAll('[data-anim]').forEach(btn => {
      btn.addEventListener('click', () => {
        SE.history.before('자막 애니메이션');
        sub.anim = btn.dataset.anim;
        commit();
        renderSubSheet(sub.id);
        toast(`자막 애니메이션: ${(S.SUB_ANIMS.find(a => a.id === sub.anim) || {}).label || '없음'}`, '', 1700);
      });
    });
    $('subBgColor').addEventListener('input', (e) => { SE.history.begin('자막 배경색'); sub.bgColor = e.target.value; touch(); });
    $('subBgColor').addEventListener('change', () => { SE.history.end(); commit(); });
    liveRange($('subBgOpacity'), '자막 배경', (v) => { sub.bgOpacity = S.clamp(v / 100, 0, 1); });
    $('subBold').addEventListener('change', (e) => {
      SE.history.before('자막 굵기'); sub.bold = e.target.checked; commit();
    });
    /* v69 — 글꼴·단어 강조·스타일 프리셋 */
    $('subFont').addEventListener('change', (e) => {
      SE.history.before('자막 글꼴'); sub.fontFamily = e.target.value; commit(); requestDraw();
    });
    $('sheetBody').querySelectorAll('[data-subhl]').forEach(btn => {
      btn.addEventListener('click', () => {
        SE.history.before('단어 강조');
        sub.hl = btn.dataset.subhl;
        commit();
        renderSubSheet(sub.id);
      });
    });
    if ($('subHlColor')) {
      $('subHlColor').addEventListener('input', (e) => { SE.history.begin('강조색'); sub.hlColor = e.target.value; touch(); });
      $('subHlColor').addEventListener('change', () => { SE.history.end(); commit(); });
    }
    $('sheetBody').querySelectorAll('[data-subpreset]').forEach(btn => {
      const id = btn.dataset.subpreset;
      let pressTimer = null;
      if (id.startsWith('user-')) {
        const cancel = () => { if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; } };
        btn.addEventListener('pointerdown', () => {
          pressTimer = setTimeout(() => {
            pressTimer = null;
            btn.dataset.longpress = '1';
            if (global.confirm && !global.confirm('이 내 프리셋을 지울까요?')) return;
            SE.subStyle.removeUserPreset(id);
            renderSubSheet(sub.id);
          }, 650);
        });
        btn.addEventListener('pointerup', cancel);
        btn.addEventListener('pointerleave', cancel);
      }
      btn.addEventListener('click', () => {
        if (btn.dataset.longpress) { delete btn.dataset.longpress; return; }
        SE.history.before('자막 스타일 프리셋');
        const all = $('subPresetAll') && $('subPresetAll').checked;
        const n = all ? SE.subStyle.applyPresetAll(app.project, id) : (SE.subStyle.applyPreset(sub, id) ? 1 : 0);
        commit();
        renderSubSheet(sub.id);
        const pr = SE.subStyle.findPreset(id);
        toast(`${pr ? pr.label : '프리셋'} — 자막 ${n}개에 적용`, '', 1700);
      });
    });
    $('btnSubPresetSave').addEventListener('click', () => {
      const name = global.prompt ? global.prompt('프리셋 이름', '내 스타일') : '내 스타일';
      if (name === null) return;
      const saved = SE.subStyle.saveUserPreset(name, sub);
      toast(saved ? `"${saved.label}" 저장됨` : '이 기기에 저장하지 못했습니다', saved ? '' : 'err', 1800);
      renderSubSheet(sub.id);
    });
    $('btnSubDup').addEventListener('click', () => {
      SE.history.before('자막 복제');
      const copy = S.normalizeSubtitle({ ...sub, id: null, start: Math.min(total - 0.3, sub.end + 0.1), end: Math.min(total, sub.end + 1.6) }, app.project);
      app.project.subtitles.push(copy);
      app.selection = { kind: 'sub', id: copy.id };
      commit();
      renderSubSheet(copy.id);
    });
    $('btnSubDel').addEventListener('click', () => { deleteSelection(); closeSheet(); });
  }

  /* ---------- 오디오 시트 ---------- */
  let beatBusy = false;
  let beatEvery = 1;
  function renderAudioSheet() {
    const p = app.project;
    const bgm = p.bgm || S.DEFAULT_BGM;
    const item = bgm.mediaId ? SE.library.get(bgm.mediaId) : null;
    const clip = selectedClip() || activeClip();
    const detachInfo = clip ? detachInfoFor(clip) : { ok: false, note: '분리할 클립을 고르세요.' };
    if (!p.ducking) p.ducking = S.normalizeDucking(null);
    const duck = p.ducking;
    $('sheetTitle').textContent = '오디오 · BGM';
    $('sheetBody').innerHTML = `
      ${clip ? `<div class="section">
        <p class="section-title">선택한 클립 소리 (${esc(clip.name || '클립')})</p>
        <div class="field">
          <div class="field-head"><label for="audioClipVol">클립 볼륨</label><output id="audioClipVolVal">${Math.round((clip.volume ?? 1) * 100)}%</output></div>
          <input type="range" id="audioClipVol" min="0" max="300" step="1" value="${Math.round((clip.volume ?? 1) * 100)}">
        </div>
        <label class="switch"><input type="checkbox" id="audioClipMute" ${clip.muted ? 'checked' : ''}><span>이 클립만 음소거</span></label>
        <div class="row wrap" style="margin-top:10px">
          <button class="btn small" id="btnDetachAudioSheet" type="button" ${detachInfo.ok ? '' : 'disabled'}>${SE.icons.icon('music', '', 13)}<span>오디오 분리 (J·L 컷)</span></button>
        </div>
        <p class="hint">${esc(detachInfo.note)}</p>
      </div>` : ''}

      <div class="section">
        <p class="section-title">원본 클립 소리</p>
        <div class="field">
          <div class="field-head"><label for="masterVol">전체 볼륨</label><output id="masterVolVal">${Math.round(p.audio.volume * 100)}%</output></div>
          <input type="range" id="masterVol" min="0" max="100" step="1" value="${Math.round(p.audio.volume * 100)}">
        </div>
        <label class="switch"><input type="checkbox" id="masterMute" ${p.audio.muted ? 'checked' : ''}><span>원본 소리 모두 음소거</span></label>
      </div>

      <div class="section" id="sec-bgm">
        <p class="section-title">BGM</p>
        <div class="sheet-note" style="margin-bottom:8px">${bgm.mediaId ? `${esc(bgm.name || 'BGM')} · ${S.fmtTime(bgm.trackStart)} 시작 · ${S.bgmLength(bgm).toFixed(1)}초 사용` : 'BGM 없음 — 아래에서 오디오 파일을 고르세요.'}</div>
        <div class="row wrap">
          <button class="btn small" id="btnBgmPick" type="button">${SE.icons.icon('music', '', 14)}<span>BGM 선택</span></button>
          <button class="btn ghost small" id="btnBgmClear" type="button" ${bgm.mediaId ? '' : 'disabled'}>제거</button>
          ${bgm.mediaId ? '<button class="btn ghost small" id="btnBgmStart" type="button">0초로</button>' : ''}
        </div>
        <div class="field" style="margin-top:10px">
          <div class="field-head"><label for="bgmVol">BGM 볼륨</label><output id="bgmVolVal">${Math.round((bgm.volume || 0) * 100)}%</output></div>
          <input type="range" id="bgmVol" min="0" max="100" step="1" value="${Math.round((bgm.volume || 0) * 100)}">
        </div>
        <label class="switch"><input type="checkbox" id="bgmLoop" ${bgm.loop !== false ? 'checked' : ''}><span>BGM 반복</span></label>
        <div class="field" style="margin-top:10px">
          <div class="field-head"><label for="bgmFadeInRange">페이드 인 (초)</label><output id="bgmFadeInVal">${S.num(bgm.fadeIn, 0).toFixed(1)}초</output></div>
          <div class="range-num">
            <input type="range" id="bgmFadeInRange" min="0" max="5" step="0.1" value="${S.num(bgm.fadeIn, 0).toFixed(1)}" ${bgm.mediaId ? '' : 'disabled'}>
            <input type="number" id="bgmFadeIn" min="0" max="5" step="0.1" value="${S.num(bgm.fadeIn, 0).toFixed(1)}" ${bgm.mediaId ? '' : 'disabled'} aria-label="BGM 페이드 인 직접 입력">
          </div>
        </div>
        <div class="field">
          <div class="field-head"><label for="bgmFadeOutRange">페이드 아웃 (초)</label><output id="bgmFadeOutVal">${S.num(bgm.fadeOut, 0).toFixed(1)}초</output></div>
          <div class="range-num">
            <input type="range" id="bgmFadeOutRange" min="0" max="5" step="0.1" value="${S.num(bgm.fadeOut, 0).toFixed(1)}" ${bgm.mediaId ? '' : 'disabled'}>
            <input type="number" id="bgmFadeOut" min="0" max="5" step="0.1" value="${S.num(bgm.fadeOut, 0).toFixed(1)}" ${bgm.mediaId ? '' : 'disabled'} aria-label="BGM 페이드 아웃 직접 입력">
          </div>
        </div>
        <p class="hint">타임라인 오디오 트랙에서 BGM 블록을 끌어 위치를 옮기고, 양끝을 끌어 쓸 구간을 정합니다.
          페이드는 블록 시작·끝에서 그대로 줄어듭니다 — 프리뷰와 내보내기(MP4)에 같은 값이 적용됩니다.</p>
      </div>

      <div class="section" id="sec-ducking">
        <p class="section-title">배경음 자동 줄이기 · 음량 맞추기</p>
        <label class="switch"><input type="checkbox" id="duckOn" ${duck.enabled ? 'checked' : ''}><span>말소리가 나오면 BGM 줄이기</span></label>
        <div ${duck.enabled ? '' : 'hidden'} id="duckRows">
          <div class="field" style="margin-top:8px">
            <div class="field-head"><label for="duckAmount">줄이는 양</label><output id="duckAmountVal">${Math.round(duck.amount * 100)}%</output></div>
            <input type="range" id="duckAmount" min="10" max="95" step="5" value="${Math.round(duck.amount * 100)}">
          </div>
          <div class="field">
            <div class="field-head"><label for="duckSens">말소리 감도</label><output id="duckSensVal">${Math.round((1 - duck.sensitivity) * 100)}</output></div>
            <input type="range" id="duckSens" min="20" max="98" step="2" value="${Math.round((1 - duck.sensitivity) * 100)}">
          </div>
          <p class="hint" id="duckInfo">말소리 구간 ${(duck.intervals || []).length}개 — V1 영상 소리의 파형으로 찾습니다. A2 블록은 블록 시트에서 「말소리 나올 때 자동으로 줄이기」를 켜면 함께 줄어듭니다.</p>
        </div>
        <label class="switch" style="margin-top:8px"><input type="checkbox" id="loudnormOn" ${p.output.loudnorm ? 'checked' : ''}><span>내보낼 때 음량 맞추기 (-14 LUFS, FFmpeg 렌더)</span></label>
        <p class="hint">유튜브 쇼츠·릴스·틱톡이 맞추는 크기로 전체 음량을 고릅니다. 브라우저 내보내기에는 적용되지 않습니다.</p>
      </div>

      <div class="section" id="sec-beats">
        <p class="section-title">비트에 맞춰 컷</p>
        ${(() => {
          const ok = !!(p.beats && p.bgm && p.beats.mediaId === p.bgm.mediaId);
          return `
        <div class="row wrap">
          <button class="btn small" id="btnBeatAnalyze" type="button" ${p.bgm && p.bgm.mediaId ? '' : 'disabled'}>${SE.icons.icon('music', '', 14)}<span>${ok ? '비트 다시 찾기' : 'BGM 비트 찾기'}</span></button>
          <select id="beatEvery" aria-label="몇 비트마다">
            ${[1, 2, 4, 8].map(n => `<option value="${n}" ${n === beatEvery ? 'selected' : ''}>${n}비트마다</option>`).join('')}
          </select>
          <button class="btn small" id="btnBeatSnap" type="button" ${ok && p.clips.length ? '' : 'disabled'}><span>V1 컷 맞추기</span></button>
        </div>
        <label class="switch" style="margin-top:8px"><input type="checkbox" id="beatShow" ${ok && p.beats.show !== false ? 'checked' : ''} ${ok ? '' : 'disabled'}><span>타임라인에 비트 표시</span></label>
        <p class="hint" id="beatInfo">${ok ? `${p.beats.bpm} BPM · 비트 ${p.beats.source.length}개. ` : ''}V1 클립 끝을 0.6초 안에서 가장 가까운 비트로 옮기고 뒤 클립을 붙여 따라오게 합니다. 원본이 모자란 클립은 그대로 둡니다. 자막·레이어는 따라 움직이지 않습니다.</p>`;
        })()}
      </div>

      <div class="section">
        <p class="section-title">내레이션</p>
        <button class="btn small" id="btnVoiceover" type="button">${SE.icons.icon('music', '', 14)}<span>내레이션 녹음</span></button>
        <p class="hint">플레이헤드부터 영상을 보며 마이크로 녹음하고, 끝나면 내레이션 트랙에 바로 놓습니다.</p>
      </div>

      <div class="section">
        <p class="section-title">AI 음악 (Suno)</p>
        <div class="suno-inline">
          <div class="suno-inline-text"><b>Suno로 음악 만들기</b>
            <em>분위기만 적으면 BGM 을 만들어 A1·A2 트랙에 바로 넣습니다. 생성은 Suno 크레딧을 씁니다.</em></div>
          <button class="btn small" id="btnSunoOpen" type="button">${SE.icons.icon('suno', '', 14)}<span>Suno</span></button>
        </div>
      </div>

      <div class="section">
        <p class="section-title">효과음 (SFX)</p>
        <div class="sheet-note" style="margin-bottom:8px">내장 효과음 ${(p.sfx || []).length}개 배치됨 — 12종을 외부 파일 없이 씁니다.</div>
        <button class="btn small" id="btnSfxOpen" type="button">${SE.icons.icon('sparkle', '', 14)}<span>효과음 넣기</span></button>
        <p class="hint">타임라인 효과음 트랙에서 블록을 끌어 위치를 옮깁니다.</p>
      </div>

      <div class="section">
        <p class="section-title">오디오만 추출</p>
        <div class="row wrap">
          <button class="btn small" id="btnExtractWeb" type="button">WAV (웹)</button>
          <button class="btn small" id="btnExtractLocal" type="button">M4A (FFmpeg)</button>
        </div>
        <p class="hint">선택한 클립(없으면 첫 클립)의 구간을 오디오 파일로 저장합니다.</p>
      </div>`;

    if (clip && $('audioClipVol')) {
      liveRange($('audioClipVol'), '클립 볼륨', (v) => {
        clip.volume = S.clamp(v / 100, 0, 3);   /* v61 — 300% 까지 */
        $('audioClipVolVal').textContent = Math.round(clip.volume * 100) + '%';
        if (app.player) app.player.sync(true);
      });
      $('audioClipMute').addEventListener('change', (e) => {
        SE.history.before('클립 음소거'); clip.muted = e.target.checked; commit();
        if (app.player) app.player.sync(true);
      });
      if ($('btnDetachAudioSheet')) $('btnDetachAudioSheet').addEventListener('click', () => {
        const made = detachClipAudio(clip.id);
        if (made) { renderAudioSheet(); renderClipSheet(clip.id); }
      });
    }
    liveRange($('masterVol'), '전체 볼륨', (v) => {
      p.audio.volume = S.clamp(v / 100, 0, 1);
      $('masterVolVal').textContent = Math.round(p.audio.volume * 100) + '%';
      if (app.player) app.player.sync(true);
    });
    $('masterMute').addEventListener('change', (e) => {
      SE.history.before('음소거'); p.audio.muted = e.target.checked; commit();
      if (app.player) app.player.sync(true);
    });
    $('btnBgmPick').addEventListener('click', () => $('fileBgm').click());
    $('btnBgmClear').addEventListener('click', () => { clearBgm(); renderAudioSheet(); });
    if ($('btnBgmStart')) $('btnBgmStart').addEventListener('click', () => {
      SE.history.before('BGM 위치'); p.bgm.trackStart = 0; commit(); renderAudioSheet();
    });
    liveRange($('bgmVol'), 'BGM 볼륨', (v) => {
      p.bgm.volume = S.clamp(v / 100, 0, 1);
      $('bgmVolVal').textContent = Math.round(p.bgm.volume * 100) + '%';
      app.bgm.apply(p);
    });
    /* v61 — BGM 페이드 인/아웃 (프리뷰·내보내기 공통) */
    const bgmFade = (key, sliderId, numId, outId) => {
      const apply = (v) => {
        p.bgm[key] = S.round(S.clamp(v, 0, 5), 2);
        if ($(numId)) $(numId).value = p.bgm[key].toFixed(1);
        if ($(outId)) $(outId).textContent = p.bgm[key].toFixed(1) + '초';
        if (app.timeline) app.timeline.render();
        if (app.player) app.player.sync(true);
      };
      liveRange($(sliderId), key === 'fadeIn' ? 'BGM 페이드 인' : 'BGM 페이드 아웃', apply);
      $(numId).addEventListener('change', (e) => {
        SE.history.before(key === 'fadeIn' ? 'BGM 페이드 인' : 'BGM 페이드 아웃');
        apply(S.num(e.target.value, 0));
        commit();
        renderAudioSheet();
      });
    };
    if ($('bgmFadeInRange')) bgmFade('fadeIn', 'bgmFadeInRange', 'bgmFadeIn', 'bgmFadeInVal');
    if ($('bgmFadeOutRange')) bgmFade('fadeOut', 'bgmFadeOutRange', 'bgmFadeOut', 'bgmFadeOutVal');
    $('bgmLoop').addEventListener('change', (e) => {
      SE.history.before('BGM 반복'); p.bgm.loop = e.target.checked; commit();
    });
    $('btnExtractWeb').addEventListener('click', () => runExtractAudio('web'));
    $('btnExtractLocal').addEventListener('click', () => runExtractAudio('local'));
    if ($('btnSfxOpen')) $('btnSfxOpen').addEventListener('click', () => openSfxSheet(null));
    if ($('btnSunoOpen')) $('btnSunoOpen').addEventListener('click', () => openSunoSheet('A1'));
    /* v69 — 배경음 자동 줄이기 · 음량 맞추기 */
    const reDuck = () => {
      p.ducking.sig = '';
      if (SE.ducking) SE.ducking.ensure(p);
      if ($('duckInfo')) $('duckInfo').textContent = `말소리 구간 ${(p.ducking.intervals || []).length}개 — V1 영상 소리의 파형으로 찾습니다.`;
    };
    if ($('btnVoiceover')) $('btnVoiceover').addEventListener('click', () => { if (voiceoverUi) voiceoverUi.open(); });
    /* v69 — 비트에 맞춰 컷 */
    if ($('btnBeatAnalyze')) $('btnBeatAnalyze').addEventListener('click', async () => {
      if (beatBusy || !SE.beats) return;
      beatBusy = true;
      const btn = $('btnBeatAnalyze');
      btn.disabled = true; btn.querySelector('span').textContent = '비트 찾는 중…';
      try {
        const r = await SE.beats.analyzeBgm(p);
        if (!r.source.length) { toast('이 음악에서 박자를 찾지 못했습니다.', '', 4200); return; }
        SE.history.before('BGM 비트 찾기');
        p.beats = SE.beats.normalize({ mediaId: r.mediaId, bpm: r.bpm, source: r.source, show: true });
        commit();
        toast(`${r.bpm} BPM · 비트 ${r.source.length}개를 찾았습니다.`, 'ok', 3200);
      } catch (err) {
        toast('비트 찾기 실패: ' + ((err && err.message) || err), 'err', 5200);
      } finally {
        beatBusy = false;
        if (app.sheet && app.sheet.kind === 'audio') renderAudioSheet();
      }
    });
    if ($('beatEvery')) $('beatEvery').addEventListener('change', (e) => { beatEvery = Number(e.target.value) || 1; });
    if ($('btnBeatSnap')) $('btnBeatSnap').addEventListener('click', () => {
      const plan = SE.beats.snapPlan(p, SE.beats.timelineBeats(p), { every: beatEvery });
      const moved = plan.filter(x => x.snapped && Math.abs(x.shift) > 0.001).length;
      if (!moved) { toast('이미 비트에 맞거나, 0.6초 안에 맞출 비트가 없습니다.', '', 3600); return; }
      SE.history.before('비트에 맞춰 컷');
      SE.beats.applySnap(p, plan);
      commit();
      toast(`클립 ${moved}개의 컷을 비트에 맞췄습니다.`, 'ok', 3200);
    });
    if ($('beatShow')) $('beatShow').addEventListener('change', (e) => {
      if (!p.beats) return;
      SE.history.before('비트 표시'); p.beats.show = e.target.checked; commit();
    });
    $('duckOn').addEventListener('change', (e) => {
      SE.history.before('배경음 자동 줄이기');
      p.ducking = S.normalizeDucking(Object.assign({}, p.ducking, { enabled: e.target.checked }));
      reDuck();
      commit();
      renderAudioSheet();
    });
    liveRange($('duckAmount'), '줄이는 양', (v) => {
      p.ducking.amount = S.clamp(v / 100, 0.1, 0.95);
      $('duckAmountVal').textContent = Math.round(v) + '%';
    });
    liveRange($('duckSens'), '말소리 감도', (v) => {
      p.ducking.sensitivity = S.clamp(1 - v / 100, 0.02, 0.8);
      $('duckSensVal').textContent = String(Math.round(v));
      reDuck();
    });
    $('loudnormOn').addEventListener('change', (e) => {
      SE.history.before('음량 맞추기'); p.output.loudnorm = e.target.checked; commit();
    });
  }

  /* ---------- 자유 오디오 클립 시트 ---------- */
  function renderAudioItemSheet(id) {
    const item = S.tracksOf(app.project, 'audio').map(tr => S.trackItems(app.project, tr)).flat().find(it => it.id === id) || selectedAudioItem();
    if (!item) { closeSheet(); return; }
    const track = S.tracksOf(app.project, 'audio').find(tr => S.trackItems(app.project, tr).some(it => it.id === item.id));
    const lib = SE.library.get(item.mediaId);
    const len = S.audioItemDuration(item);
    const total = Math.max(10, S.duration(app.project), item.start + len + 5);
    const maxDur = item.loop ? Math.max(60, len, total) : Math.max(len, item.sourceDuration || (lib && lib.duration) || 60);
    const volPct = Math.round((item.volume === undefined ? 0.8 : item.volume) * 100);
    const fi = S.clamp(S.num(item.fadeIn, 0), 0, 5);
    const fo = S.clamp(S.num(item.fadeOut, 0), 0, 5);
    $('sheetTitle').textContent = '오디오 클립';
    $('sheetBody').innerHTML = `
      <div class="sheet-note">${esc(item.name || '오디오')} · <b>${track ? esc(track.name) : '오디오 트랙'}</b>
        ${item.sourceKind === 'video' || (lib && lib.kind === 'video') ? ' · 영상 분리 소리 (원본 ' + (item.sourceDuration || 0).toFixed(1) + '초)' : ''}
        ${lib ? '' : ' · <b style="color:#ff9db5">미디어를 다시 열 수 없습니다</b>'}<br>
        ${item.start.toFixed(2)}초 ~ ${(item.start + len).toFixed(2)}초 (길이 ${len.toFixed(2)}초)${item.loop ? ' · 반복' : ''}</div>
      <div class="sheet-card">
        <p class="section-title">위치 · 길이</p>
        <div class="field">
          <div class="field-head"><label for="aitemStartRange">시작 시간 (초)</label><button class="btn ghost small" id="btnAitemHere" type="button">현재 위치로</button></div>
          <div class="range-num">
            <input type="range" id="aitemStartRange" min="0" max="${total.toFixed(1)}" step="0.1" value="${item.start.toFixed(1)}">
            <input type="number" id="aitemStart" min="0" step="0.1" value="${item.start.toFixed(1)}">
          </div>
        </div>
        <div class="field">
          <div class="field-head"><label for="aitemDurRange">길이 (초)</label><output id="aitemDurVal">${len.toFixed(1)}초</output></div>
          <div class="range-num">
            <input type="range" id="aitemDurRange" min="0.1" max="${maxDur.toFixed(1)}" step="0.1" value="${len.toFixed(1)}">
            <input type="number" id="aitemDur" min="0.1" step="0.1" value="${len.toFixed(1)}">
          </div>
        </div>
      </div>
      <div class="sheet-card">
        <p class="section-title">볼륨 · 페이드</p>
        <div class="field">
          <div class="field-head"><label for="aitemVol">볼륨 (%)</label><output id="aitemVolVal">${volPct}%</output></div>
          <div class="range-num">
            <input type="range" id="aitemVol" min="0" max="300" step="1" value="${volPct}">
            <input type="number" id="aitemVolNum" min="0" max="300" step="1" value="${volPct}">
          </div>
        </div>
        <div class="field">
          <div class="field-head"><label for="aitemFadeInRange">페이드 인 (초)</label><output id="aitemFadeInVal">${fi.toFixed(1)}초</output></div>
          <div class="range-num">
            <input type="range" id="aitemFadeInRange" min="0" max="5" step="0.1" value="${fi.toFixed(1)}">
            <input type="number" id="aitemFadeIn" min="0" max="5" step="0.1" value="${fi.toFixed(1)}">
          </div>
        </div>
        <div class="field">
          <div class="field-head"><label for="aitemFadeOutRange">페이드 아웃 (초)</label><output id="aitemFadeOutVal">${fo.toFixed(1)}초</output></div>
          <div class="range-num">
            <input type="range" id="aitemFadeOutRange" min="0" max="5" step="0.1" value="${fo.toFixed(1)}">
            <input type="number" id="aitemFadeOut" min="0" max="5" step="0.1" value="${fo.toFixed(1)}">
          </div>
        </div>
      </div>
      <div class="sheet-card">
        <p class="section-title">다음 블록과의 디졸브</p>
        ${(() => {
          const nb = audioNeighborsOf(item.id);
          const b = nb && nb.b;
          if (!b) return '<p class="hint">같은 트랙에서 이어지는 다음 블록이 없습니다.</p>';
          const bd = S.audioDissolveBoundary(item, b);
          const tr = item.transition || S.DEFAULT_AUDIO_TRANSITION;
          const on = tr.type === 'dissolve';
          if (!bd) return `<p class="hint">다음 블록 <b>${esc(b.name || '오디오')}</b> 과(와) 맞닿아 있지 않아 디졸브를 걸 수 없습니다.</p>`;
          const geo = S.audioDissolvePair(item, b);
          const shown = geo ? (geo.mode === 'fade' ? geo.d : geo.length) : S.num(tr.duration, 0.5);
          return `<div class="chip-row">
              <button class="chip-btn${on ? '' : ' sel'}" data-adnext="none" type="button">없음</button>
              <button class="chip-btn${on ? ' sel' : ''}" data-adnext="dissolve" type="button">디졸브</button>
            </div>
            <div class="field" style="margin-top:10px">
              <div class="field-head"><label for="aitemAdDur">길이</label><output id="aitemAdDurVal">${shown.toFixed(2)}초</output></div>
              <input type="range" id="aitemAdDur" min="20" max="300" step="5" value="${Math.round(S.num(tr.duration, 0.5) * 100)}" ${on ? '' : 'disabled'}>
            </div>
            <p class="hint">${geo && geo.mode === 'fade'
              ? '원본 여유가 없어 경계 앞/뒤 페이드로 넘깁니다.'
              : (geo ? `경계 앞 ${geo.left.toFixed(2)}초 + 뒤 ${geo.right.toFixed(2)}초를 겹쳐 등출력으로 섞습니다.` : '')}</p>`;
        })()}
      </div>
      <div class="sheet-card">
        <label class="switch"><input type="checkbox" id="aitemLoop" ${item.loop ? 'checked' : ''}><span>블록 길이만큼 반복</span></label>
        <label class="switch" style="margin-top:8px"><input type="checkbox" id="aitemMute" ${item.muted ? 'checked' : ''}><span>이 오디오 클립 음소거</span></label>
        <label class="switch" style="margin-top:8px"><input type="checkbox" id="aitemDuck" ${item.duck ? 'checked' : ''}><span>말소리 나올 때 자동으로 줄이기</span></label>
      </div>
      <div class="row between wrap" style="margin-top:10px">
        <button class="btn ghost small" id="btnAitemGlobalAudio" type="button">전체 오디오·BGM</button>
        <button class="btn ghost small" id="btnAitemDelete" type="button">${SE.icons.icon('trash', '', 13)}<span>삭제</span></button>
      </div>
      <p class="hint">타임라인에서 같은 오디오 트랙끼리 위아래로 끌어 옮길 수 있습니다 (A1 ↔ A2).</p>`;
    const syncPlayer = () => { if (app.player) app.player.sync(true); };
    liveRange($('aitemStartRange'), '오디오 시작', (v) => {
      item.start = S.round(Math.max(0, v), 2);
      $('aitemStart').value = item.start.toFixed(1);
      syncPlayer();
    });
    $('aitemStart').addEventListener('change', (e) => {
      SE.history.before('오디오 시작');
      item.start = S.round(Math.max(0, S.num(e.target.value, item.start)), 2);
      commit(); renderAudioItemSheet(item.id);
    });
    $('btnAitemHere').addEventListener('click', () => {
      SE.history.before('오디오 시작');
      item.start = S.round(Math.max(0, app.player ? app.player.currentTime() : 0), 2);
      commit(); renderAudioItemSheet(item.id);
    });
    liveRange($('aitemDurRange'), '오디오 길이', (v) => {
      item.duration = S.round(Math.max(0.1, v), 2);
      $('aitemDur').value = item.duration.toFixed(1);
      $('aitemDurVal').textContent = item.duration.toFixed(1) + '초';
      syncPlayer();
    });
    $('aitemDur').addEventListener('change', (e) => {
      SE.history.before('오디오 길이');
      item.duration = S.round(Math.max(0.1, S.num(e.target.value, item.duration)), 2);
      commit(); renderAudioItemSheet(item.id);
    });
    liveRange($('aitemVol'), '오디오 볼륨', (v) => {
      item.volume = S.clamp(v / 100, 0, 3);   /* v61 — 300% 까지 */
      const pct = Math.round(item.volume * 100);
      $('aitemVolVal').textContent = pct + '%';
      $('aitemVolNum').value = pct;
      syncPlayer();
    });
    $('aitemVolNum').addEventListener('change', (e) => {
      SE.history.before('오디오 볼륨');
      item.volume = S.clamp(S.num(e.target.value, 80) / 100, 0, 3);
      commit(); renderAudioItemSheet(item.id);
    });
    liveRange($('aitemFadeInRange'), '페이드 인', (v) => {
      item.fadeIn = S.round(S.clamp(v, 0, 5), 2);
      $('aitemFadeIn').value = item.fadeIn.toFixed(1);
      $('aitemFadeInVal').textContent = item.fadeIn.toFixed(1) + '초';
      if (app.timeline) app.timeline.render();
      syncPlayer();
    });
    $('aitemFadeIn').addEventListener('change', (e) => {
      SE.history.before('페이드 인');
      item.fadeIn = S.round(S.clamp(S.num(e.target.value, 0), 0, 5), 2);
      commit(); renderAudioItemSheet(item.id);
    });
    liveRange($('aitemFadeOutRange'), '페이드 아웃', (v) => {
      item.fadeOut = S.round(S.clamp(v, 0, 5), 2);
      $('aitemFadeOut').value = item.fadeOut.toFixed(1);
      $('aitemFadeOutVal').textContent = item.fadeOut.toFixed(1) + '초';
      if (app.timeline) app.timeline.render();
      syncPlayer();
    });
    $('aitemFadeOut').addEventListener('change', (e) => {
      SE.history.before('페이드 아웃');
      item.fadeOut = S.round(S.clamp(S.num(e.target.value, 0), 0, 5), 2);
      commit(); renderAudioItemSheet(item.id);
    });
    $('aitemLoop').addEventListener('change', (e) => { SE.history.before('오디오 반복'); item.loop = e.target.checked; commit(); });
    $('aitemMute').addEventListener('change', (e) => { SE.history.before('오디오 음소거'); item.muted = e.target.checked; commit(); });
    $('aitemDuck').addEventListener('change', (e) => {
      SE.history.before('오디오 자동 줄이기'); item.duck = e.target.checked; commit();
      if (item.duck && !(app.project.ducking && app.project.ducking.enabled)) toast('오디오 시트에서 「배경음 자동 줄이기」를 켜야 적용됩니다', '', 2400);
    });
    /* v66 — 다음 블록과의 오디오 디졸브 */
    const nbNext = audioNeighborsOf(item.id);
    const nextItem = nbNext && nbNext.b;
    $('sheetBody').querySelectorAll('[data-adnext]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!nextItem) return;
        setAudioDissolve(item.id, nextItem.id, btn.dataset.adnext, S.num(item.transition && item.transition.duration, 0.5));
        renderAudioItemSheet(item.id);
      });
    });
    if ($('aitemAdDur')) {
      const dur = $('aitemAdDur');
      dur.addEventListener('pointerdown', () => SE.history.begin('오디오 디졸브 길이'));
      dur.addEventListener('input', () => {
        item.transition = S.normalizeAudioTransition({ type: 'dissolve', duration: S.num(dur.value, 50) / 100 });
        const g = nextItem ? S.audioDissolvePair(item, nextItem) : null;
        $('aitemAdDurVal').textContent = (g ? (g.mode === 'fade' ? g.d : g.length) : 0).toFixed(2) + '초';
        touch();
        if (app.timeline) app.timeline.render();
      });
      dur.addEventListener('change', () => { SE.history.end(); commit(); flushSave(); });
    }
    $('btnAitemGlobalAudio').addEventListener('click', () => openSheet('audio'));
    $('btnAitemDelete').addEventListener('click', () => { deleteSelection(); closeSheet(); });
  }

  /* ---------- PIP 시트 ---------- */
  function renderPipSheet(id) {
    const pip = (app.project.pips || []).find(p => p.id === id) || selectedPip();
    if (!pip) { closeSheet(); return; }
    const total = S.duration(app.project);
    const item = SE.library.get(pip.mediaId);
    $('sheetTitle').textContent = 'PIP 오버라이';
    $('sheetBody').innerHTML = `
      <div class="sheet-note">${esc(pip.name || '오버레이')} · ${pip.kind === 'image' ? '사진' : '영상'}
        ${item ? '' : ' · <b style="color:#ff9db5">미디어를 다시 열 수 없습니다</b>'}<br>
        ${pip.start.toFixed(2)}초 ~ ${(pip.start + pip.duration).toFixed(2)}초 (${pip.duration.toFixed(2)}초)</div>
      <div class="grid2">
        <label class="field"><span>시작 (초)</span><input type="number" id="pipStart" min="0" max="${total.toFixed(2)}" step="0.1" value="${pip.start.toFixed(1)}"></label>
        <label class="field"><span>길이 (초)</span><input type="number" id="pipDur" min="${S.PIP_MIN}" max="${S.PIP_MAX}" step="0.1" value="${pip.duration.toFixed(1)}"></label>
      </div>
      <div class="row" style="margin:-4px 0 12px">
        <button class="btn ghost tiny" id="pipStartHere" type="button">시작 ← 현재</button>
        <span class="spacer"></span>
        <button class="btn ghost tiny" id="pipCenter" type="button">가운데로</button>
      </div>
      <div class="section">
        <p class="section-title">위치 · 크기</p>
        <div class="field">
          <div class="field-head"><label for="pipScale">크기 (화면 폭 대비)</label><output id="pipScaleVal">${Math.round(pip.scale * 100)}%</output></div>
          <input type="range" id="pipScale" min="5" max="150" step="1" value="${Math.round(pip.scale * 100)}">
        </div>
        <div class="grid2">
          <div class="field">
            <div class="field-head"><label for="pipX">가로</label><output id="pipXVal">${Math.round(pip.x * 100)}</output></div>
            <input type="range" id="pipX" min="0" max="100" step="1" value="${Math.round(pip.x * 100)}">
          </div>
          <div class="field">
            <div class="field-head"><label for="pipY">세로</label><output id="pipYVal">${Math.round(pip.y * 100)}</output></div>
            <input type="range" id="pipY" min="0" max="100" step="1" value="${Math.round(pip.y * 100)}">
          </div>
        </div>
        <div class="field">
          <div class="field-head"><label for="pipOpacity">투명도</label><output id="pipOpacityVal">${Math.round(pip.opacity * 100)}%</output></div>
          <input type="range" id="pipOpacity" min="0" max="100" step="1" value="${Math.round(pip.opacity * 100)}">
        </div>
        <p class="hint">프리뷰에서 직접 끌어 옮기고, 두 손가락(또는 휠)로 크기를 바꿉니다.</p>
      </div>
      <div class="section" id="sec-pip-rotate">
        <p class="section-title">화면 회전</p>
        <div class="row wrap">
          <button class="btn ghost small" id="pipRotCCW" type="button" aria-label="반시계 90도">↺ 90°</button>
          <button class="btn ghost small" id="pipRotCW" type="button" aria-label="시계 90도">↻ 90°</button>
          <span class="spacer"></span>
          <button class="btn ghost small" id="pipRotReset" type="button">0° 초기화</button>
        </div>
        <div class="field" style="margin-top:8px">
          <div class="field-head"><label for="pipRotRange">기울임 각도</label><output id="pipRotVal">${S.rotationOf(pip).toFixed(0)}°</output></div>
          <div class="range-num">
            <input type="range" id="pipRotRange" min="-180" max="180" step="1" value="${S.rotationOf(pip)}" aria-label="PIP 회전 각도">
            <input type="number" id="pipRotNum" min="-180" max="180" step="1" value="${S.rotationOf(pip)}" aria-label="PIP 회전 각도 직접 입력">
          </div>
        </div>
      </div>
      <div class="section">
        <p class="section-title">크로마키</p>
        <label class="switch"><input type="checkbox" id="pipChromaOn" ${pip.chroma.enabled ? 'checked' : ''}><span>크로마키 사용</span></label>
        <div class="grid2" style="margin-top:10px">
          <label class="field"><span>키 색상</span><input type="color" id="pipChromaColor" value="${(pip.chroma.color || '#00FF00').toLowerCase()}"></label>
          <label class="field"><span>유사도 <b id="pipChromaSimVal">${Math.round(pip.chroma.similarity * 100)}</b></span><input type="range" id="pipChromaSim" min="1" max="100" step="1" value="${Math.round(pip.chroma.similarity * 100)}"></label>
        </div>
      </div>
      <div class="section" id="sec-pip-bgremove">
        <p class="section-title">AI 누끼 (배경 제거)</p>
        <label class="switch"><input type="checkbox" id="pipBgRemoveOn" ${pip.bgRemove.enabled ? 'checked' : ''}><span>PIP 인물만 남기기</span></label>
        <div class="chip-row" style="margin-top:10px">
          ${S.BG_MODES.map(m => `<button class="chip-btn${pip.bgRemove.mode === m.id ? ' sel' : ''}" data-pipbgmode="${m.id}" type="button" ${pip.bgRemove.enabled ? '' : 'disabled'}>${m.label}</button>`).join('')}
        </div>
        <div class="grid2" style="margin-top:10px">
          <label class="field"><span>배경 색</span><input type="color" id="pipBgColor" value="${(pip.bgRemove.color || '#101014').toLowerCase()}" ${pip.bgRemove.enabled && pip.bgRemove.mode === 'solid' ? '' : 'disabled'}></label>
          <label class="field"><span>경계·블러 <b id="pipBgFeatherVal">${Math.round((pip.bgRemove.feather === undefined ? 0.35 : pip.bgRemove.feather) * 100)}</b></span><input type="range" id="pipBgFeather" min="0" max="100" step="5" value="${Math.round((pip.bgRemove.feather === undefined ? 0.35 : pip.bgRemove.feather) * 100)}"></label>
        </div>
        <p class="hint" id="pipBgStatus">${esc(bgStatusText(pip.bgRemove))}</p>
      </div>
      <div class="section">
        <p class="section-title">키프레임 (위치·크기·투명도)</p>
        <div class="row wrap">
          <button class="btn small" id="pipKfAdd" type="button">${SE.icons.icon('keyframe', '', 13)}<span>현재 위치에 키프레임</span></button>
          ${(pip.keyframes || []).length ? `<button class="btn ghost small" id="pipKfClear" type="button">모두 지우기</button>` : ''}
        </div>
        ${(pip.keyframes || []).length ? `<div class="kf-list">${pip.keyframes.map((k, i) => `<span class="kf-chip">${k.t.toFixed(2)}s <b>×${k.scale.toFixed(2)}</b><button type="button" data-pkf-del="${i}" aria-label="키프레임 삭제">×</button></span>`).join('')}</div>` : ''}
      </div>
      <div class="section">
        <div class="row">
          <span class="spacer"></span>
          <button class="btn danger small" id="btnPipDel" type="button">${SE.icons.icon('trash', '', 14)}<span>삭제</span></button>
        </div>
      </div>`;

    /* PIP 화면 회전 — 90° 버튼·슬라이더·숫자·0° 초기화 */
    {
      const setPipRot = (deg) => {
        pip.rotation = S.round(S.normalizeRotation(deg), 1);
        if ($('pipRotRange')) $('pipRotRange').value = String(pip.rotation);
        if ($('pipRotNum')) $('pipRotNum').value = String(pip.rotation);
        if ($('pipRotVal')) $('pipRotVal').textContent = `${Math.round(pip.rotation)}°`;
      };
      const applyPipRot = (deg) => {
        SE.history.before('PIP 회전');
        setPipRot(deg);
        commit();
        renderPipSheet(pip.id);
        pushRotToast(pip.rotation);
      };
      if ($('pipRotCW')) $('pipRotCW').addEventListener('click', () => applyPipRot(S.rotationOf(pip) + 90));
      if ($('pipRotCCW')) $('pipRotCCW').addEventListener('click', () => applyPipRot(S.rotationOf(pip) - 90));
      if ($('pipRotReset')) $('pipRotReset').addEventListener('click', () => applyPipRot(0));
      if ($('pipRotRange')) {
        liveRange($('pipRotRange'), 'PIP 화면 회전', (v) => {
          pip.rotation = S.round(S.normalizeRotation(v), 1);
          $('pipRotNum').value = String(pip.rotation);
          $('pipRotVal').textContent = `${Math.round(pip.rotation)}°`;
        });
      }
      if ($('pipRotNum')) {
        $('pipRotNum').addEventListener('change', (e) => applyPipRot(S.num(e.target.value, S.rotationOf(pip))));
      }
    }

    liveRange($('pipScale'), 'PIP 크기', (v) => {
      pip.scale = S.round(S.clamp(v / 100, 0.05, 1.5), 3);
      $('pipScaleVal').textContent = Math.round(v) + '%';
    });
    liveRange($('pipX'), 'PIP 가로', (v) => { pip.x = S.round(v / 100, 4); $('pipXVal').textContent = Math.round(v); });
    liveRange($('pipY'), 'PIP 세로', (v) => { pip.y = S.round(v / 100, 4); $('pipYVal').textContent = Math.round(v); });
    liveRange($('pipOpacity'), 'PIP 투명도', (v) => {
      pip.opacity = S.round(S.clamp(v / 100, 0, 1), 3);
      $('pipOpacityVal').textContent = Math.round(v) + '%';
    });
    $('pipStart').addEventListener('change', (e) => {
      SE.history.before('PIP 시간');
      pip.start = S.round(S.clamp(S.num(e.target.value, pip.start), 0, Math.max(0, total - 0.2)), 2);
      commit(); renderPipSheet(pip.id);
    });
    $('pipDur').addEventListener('change', (e) => {
      SE.history.before('PIP 길이');
      pip.duration = S.round(S.clamp(S.num(e.target.value, pip.duration), S.PIP_MIN, S.PIP_MAX), 2);
      commit(); renderPipSheet(pip.id);
    });
    $('pipStartHere').addEventListener('click', () => {
      SE.history.before('PIP 시간');
      pip.start = S.round(app.player.currentTime(), 2);
      commit(); renderPipSheet(pip.id);
    });
    $('pipCenter').addEventListener('click', () => {
      SE.history.before('PIP 위치');
      pip.x = 0.5; pip.y = 0.5;
      commit(); renderPipSheet(pip.id);
    });
    $('pipChromaOn').addEventListener('change', (e) => {
      SE.history.before('크로마키');
      pip.chroma = S.normalizeChroma({ ...pip.chroma, enabled: e.target.checked });
      commit(); renderPipSheet(pip.id);
    });
    $('pipChromaColor').addEventListener('input', (e) => { SE.history.begin('키 색상'); pip.chroma = S.normalizeChroma({ ...pip.chroma, color: e.target.value }); touch(); });
    $('pipChromaColor').addEventListener('change', () => { SE.history.end(); commit(); });
    liveRange($('pipChromaSim'), '크로마 유사도', (v) => {
      pip.chroma = S.normalizeChroma({ ...pip.chroma, similarity: v / 100 });
      $('pipChromaSimVal').textContent = Math.round(v);
    });
    $('pipBgRemoveOn').addEventListener('change', (e) => {
      SE.history.before('PIP 누끼');
      pip.bgRemove = S.normalizeBgRemove({ ...(pip.bgRemove || {}), enabled: e.target.checked });
      if (pip.bgRemove.enabled) {
        const p = SE.segment.ensure();
        refreshBgStatus('pipBgStatus', pip.bgRemove);
        p.then(() => refreshBgStatus('pipBgStatus', pip.bgRemove));
      }
      commit();
      renderPipSheet(pip.id);
    });
    $('sheetBody').querySelectorAll('[data-pipbgmode]').forEach(btn => {
      btn.addEventListener('click', () => {
        SE.history.before('PIP 누끼 배경');
        pip.bgRemove = S.normalizeBgRemove({ ...(pip.bgRemove || {}), mode: btn.dataset.pipbgmode });
        commit();
        renderPipSheet(pip.id);
      });
    });
    if ($('pipBgColor')) $('pipBgColor').addEventListener('input', (e) => {
      SE.history.begin('PIP 누끼 색');
      pip.bgRemove = S.normalizeBgRemove({ ...(pip.bgRemove || {}), color: e.target.value });
      touch();
    });
    if ($('pipBgColor')) $('pipBgColor').addEventListener('change', () => { SE.history.end(); commit(); });
    liveRange($('pipBgFeather'), 'PIP 누끼 경계', (v) => {
      pip.bgRemove = S.normalizeBgRemove({ ...(pip.bgRemove || {}), feather: v / 100 });
      $('pipBgFeatherVal').textContent = Math.round(v);
    });
    $('pipKfAdd').addEventListener('click', () => {
      SE.history.before('키프레임');
      const local = Math.max(0, app.player.currentTime() - pip.start);
      const list = (pip.keyframes || []).filter(k => Math.abs(k.t - local) > 0.08);
      list.push({ t: S.round(local, 3), x: 0, y: 0, scale: 1, opacity: pip.opacity });
      pip.keyframes = S.normalizeKeyframes(list, pip.duration);
      commit(); renderPipSheet(pip.id);
    });
    if ($('pipKfClear')) $('pipKfClear').addEventListener('click', () => {
      SE.history.before('키프레임'); pip.keyframes = []; commit(); renderPipSheet(pip.id);
    });
    $('sheetBody').querySelectorAll('[data-pkf-del]').forEach(b => {
      b.addEventListener('click', () => {
        SE.history.before('키프레임');
        pip.keyframes.splice(Number(b.dataset.pkfDel), 1);
        commit(); renderPipSheet(pip.id);
      });
    });
    $('btnPipDel').addEventListener('click', () => { deleteSelection(); closeSheet(); });
  }

  /* ---------- 효과음 시트 ---------- */
  function renderSfxSheet(id) {
    const total = S.duration(app.project);
    const block = id ? (app.project.sfx || []).find(s => s.id === id) : null;
    $('sheetTitle').textContent = '효과음';
    const at = S.round(app.player.currentTime(), 2);
    $('sheetBody').innerHTML = `
      <div class="sheet-note">플레이헤드 <b>${at.toFixed(2)}초</b> 에 놓을 효과음을 고르세요. 12가지는 브라우저와 FFmpeg 가 같은 수식으로 만들어 외부 파일이 필요 없습니다.</div>
      <div class="sfx-grid">
        ${S.SFX_KINDS.map(k => `<button class="sfx-pick" type="button" data-sfx="${k.id}">
          <span class="sfx-ico">${SE.icons.icon('sparkle', '', 15)}</span>
          <b>${k.label}</b><small>${k.duration.toFixed(2)}초</small></button>`).join('')}
      </div>
      ${block ? `
      <div class="section" style="margin-top:16px">
        <p class="section-title">선택한 효과음</p>
        <div class="grid2">
          <label class="field"><span>시작 (초)</span><input type="number" id="sfxStart" min="0" max="${Math.max(0, total).toFixed(2)}" step="0.1" value="${block.start.toFixed(1)}"></label>
          <label class="field"><span>길이 (초)</span><input type="number" id="sfxDur" min="0.05" max="${S.sfxKind(block.kind).duration}" step="0.05" value="${block.duration.toFixed(2)}"></label>
        </div>
        <div class="field">
          <div class="field-head"><label for="sfxVol">볼륨</label><output id="sfxVolVal">${Math.round(block.volume * 100)}%</output></div>
          <input type="range" id="sfxVol" min="0" max="100" step="1" value="${Math.round(block.volume * 100)}">
        </div>
        <div class="field">
          <div class="field-head"><label for="sfxFadeInRange">페이드 인 (초)</label><output id="sfxFadeInVal">${S.num(block.fadeIn, 0).toFixed(1)}초</output></div>
          <div class="range-num">
            <input type="range" id="sfxFadeInRange" min="0" max="5" step="0.1" value="${S.num(block.fadeIn, 0).toFixed(1)}">
            <input type="number" id="sfxFadeIn" min="0" max="5" step="0.1" value="${S.num(block.fadeIn, 0).toFixed(1)}" aria-label="효과음 페이드 인 직접 입력">
          </div>
        </div>
        <div class="field">
          <div class="field-head"><label for="sfxFadeOutRange">페이드 아웃 (초)</label><output id="sfxFadeOutVal">${S.num(block.fadeOut, 0).toFixed(1)}초</output></div>
          <div class="range-num">
            <input type="range" id="sfxFadeOutRange" min="0" max="5" step="0.1" value="${S.num(block.fadeOut, 0).toFixed(1)}">
            <input type="number" id="sfxFadeOut" min="0" max="5" step="0.1" value="${S.num(block.fadeOut, 0).toFixed(1)}" aria-label="효과음 페이드 아웃 직접 입력">
          </div>
        </div>
        <button class="btn ghost small" id="sfxPreview" type="button">${SE.icons.icon('play', '', 12)}<span>미리 듣기</span></button>
      </div>` : ''}
      <p class="hint">타임라인 효과음 트랙에서 블록을 끌어 위치를 옮기고, 양끝을 끌어 길이를 줄일 수 있습니다.
        페이드 인/아웃은 블록 시작·끝에 적용됩니다.</p>`;

    $('sheetBody').querySelectorAll('[data-sfx]').forEach(btn => {
      btn.addEventListener('click', () => {
        const made = addSfx(btn.dataset.sfx);
        if (made) renderSfxSheet(made.id);
      });
    });
    if (block) {
      $('sfxStart').addEventListener('change', (e) => {
        SE.history.before('효과음 위치');
        block.start = S.round(S.clamp(S.num(e.target.value, block.start), 0, Math.max(0, total - 0.1)), 3);
        commit(); renderSfxSheet(block.id);
      });
      $('sfxDur').addEventListener('change', (e) => {
        SE.history.before('효과음 길이');
        block.duration = S.round(S.clamp(S.num(e.target.value, block.duration), 0.05, S.sfxKind(block.kind).duration), 3);
        commit(); renderSfxSheet(block.id);
      });
      liveRange($('sfxVol'), '효과음 볼륨', (v) => {
        block.volume = S.round(S.clamp(v / 100, 0, 1), 3);
        $('sfxVolVal').textContent = Math.round(v) + '%';
      });
      /* v61 — 효과음 페이드 인/아웃 */
      const sfxFade = (key, sliderId, numId, outId) => {
        const apply = (v) => {
          block[key] = S.round(S.clamp(v, 0, 5), 2);
          if ($(numId)) $(numId).value = block[key].toFixed(1);
          if ($(outId)) $(outId).textContent = block[key].toFixed(1) + '초';
          if (app.timeline) app.timeline.render();
        };
        liveRange($(sliderId), key === 'fadeIn' ? '효과음 페이드 인' : '효과음 페이드 아웃', apply);
        $(numId).addEventListener('change', (e) => {
          SE.history.before(key === 'fadeIn' ? '효과음 페이드 인' : '효과음 페이드 아웃');
          apply(S.num(e.target.value, 0));
          commit();
          renderSfxSheet(block.id);
        });
      };
      sfxFade('fadeIn', 'sfxFadeInRange', 'sfxFadeIn', 'sfxFadeInVal');
      sfxFade('fadeOut', 'sfxFadeOutRange', 'sfxFadeOut', 'sfxFadeOutVal');
      $('sfxPreview').addEventListener('click', () => previewSfx(block));
    }
  }

  function previewSfx(block) {
    try {
      const ctx = SE.sfx.sharedContext();
      if (!ctx) { toast('이 브라우저에서는 미리 듣기를 지원하지 않습니다.', 'err'); return; }
      const buf = SE.sfx.buffer(block.kind, ctx);
      if (!buf) return;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      const gain = ctx.createGain();
      const dur = Math.max(0.05, block.duration);
      const vol = Math.max(0, Math.min(1, block.volume));
      const fi = Math.min(dur, Math.max(0, S.num(block.fadeIn, 0)));
      const fo = Math.min(dur, Math.max(0, S.num(block.fadeOut, 0)));
      const t0 = ctx.currentTime;
      gain.gain.setValueAtTime(fi > 0 ? 0 : vol, t0);
      if (fi > 0) gain.gain.linearRampToValueAtTime(vol, t0 + fi);
      if (fo > 0) {
        gain.gain.setValueAtTime(vol, Math.max(t0, t0 + dur - fo));
        gain.gain.linearRampToValueAtTime(0, t0 + dur);
      }
      src.connect(gain); gain.connect(ctx.destination);
      src.start(0, 0, dur);
    } catch (e) { /* ignore */ }
  }

  /* ---------- 비율 시트 ---------- */
  function renderAspectSheet() {
    const cur = app.project.aspect;
    $('sheetTitle').textContent = '화면 비율';
    $('sheetBody').innerHTML = `
      <p class="sheet-note">비율을 바꾸면 프리뷰·브라우저 내보내기·FFmpeg 렌더 해상도가 함께 바뀝니다. 원본은 cover 로 채우고 클립별 줌·위치로 맞춥니다.</p>
      <div class="aspect-row">
        ${S.ASPECTS.map(a => `
          <button class="aspect-opt${cur === a.id ? ' sel' : ''}" data-aspect-opt="${a.id}" type="button">
            <b>${a.label}</b><small>${a.width}×${a.height}</small><small>${a.name}</small>
          </button>`).join('')}
      </div>
      <p class="hint">현재 결과: ${app.project.output.width}×${app.project.output.height} · ${S.ASPECTS.find(a => a.id === cur) ? S.ASPECTS.find(a => a.id === cur).note : ''}</p>`;
    $('sheetBody').querySelectorAll('[data-aspect-opt]').forEach(btn => {
      btn.addEventListener('click', () => { setAspect(btn.dataset.aspectOpt); renderAspectSheet(); });
    });
  }

  /* ---------- 오디오 디졸브 시트 (v66) ---------- */
  /* 한 오디오 블록과 같은 트랙에서 시간순으로 이웃한 블록들 */
  function audioNeighborsOf(aId) {
    const a = findAudioItemById(aId);
    if (!a) return null;
    for (const track of S.tracksOf(app.project, 'audio')) {
      if (track.legacy) continue;
      const items = S.sortedAudioItems(app.project, track);
      const i = items.findIndex(it => it.id === a.id);
      if (i < 0) continue;
      return { a, b: items[i + 1] || null, prev: items[i - 1] || null, track };
    }
    return null;
  }

  /* 두 블록 사이 오디오 디졸브를 켜거나 끈다 (히스토리·저장·타임라인 다시 그리기 포함) */
  function setAudioDissolve(aId, bId, type, duration) {
    const a = findAudioItemById(aId);
    const b = bId ? findAudioItemById(bId) : null;
    if (!a) return false;
    if (type === 'dissolve') {
      const bd = b ? S.audioDissolveBoundary(a, b) : null;
      if (!bd) { toast('두 오디오 블록이 맞닿아 있어야 디졸브를 걸 수 있습니다.', 'err', 2400); return false; }
    }
    SE.history.before('오디오 디졸브');
    a.transition = S.normalizeAudioTransition({ type, duration });
    commit();
    flushSave();
    if (app.timeline) app.timeline.render();
    if (type === 'dissolve' && b) {
      const geo = S.audioDissolvePair(a, b);
      if (geo && geo.mode === 'fade') toast(`오디오 디졸브 ${geo.d.toFixed(1)}초 — 원본 여유가 없어 경계 앞/뒤 페이드로 넘깁니다.`, 'ok', 2400);
      else if (geo) toast(`오디오 디졸브 ${geo.length.toFixed(1)}초 — 두 블록을 겹쳐 넘깁니다.`, 'ok', 2200);
    } else if (type !== 'dissolve') {
      toast('오디오 디졸브를 껐습니다.', '', 1600);
    }
    return true;
  }

  /* 타임라인의 ⋈ 버튼·컨텍스트 메뉴가 여는 시트 — 앞 블록 id 로 연다 */
  function openAudioDissolveSheet(aId, bId) {
    const nb = audioNeighborsOf(aId);
    if (!nb || !nb.b) { toast('이어지는 다음 오디오 블록이 없습니다.', '', 2000); return; }
    app.selection = { kind: 'aitem', id: nb.a.id };
    openSheet('adissolve', nb.a.id);
  }

  function renderAudioDissolveSheet(aId) {
    const nb = audioNeighborsOf(aId);
    if (!nb || !nb.b) { closeSheet(); return; }
    const a = nb.a, b = nb.b;
    const tr = a.transition || S.DEFAULT_AUDIO_TRANSITION;
    const on = tr.type === 'dissolve';
    const geo = S.audioDissolvePair(a, b);
    const bd = S.audioDissolveBoundary(a, b);
    const boundary = bd ? bd.boundary : S.num(a.start, 0) + S.audioItemDuration(a);
    const curDur = S.num(tr.duration, 0.5);
    let state = '두 블록이 맞닿아 있지 않아 디졸브를 걸 수 없습니다 (같은 트랙에서 이어 붙이세요).';
    if (bd && on && geo) {
      state = geo.mode === 'fade'
        ? `원본 여유가 없어 경계 앞 ${(geo.d / 2).toFixed(2)}초 페이드아웃 + 뒤 ${(geo.d / 2).toFixed(2)}초 페이드인으로 넘깁니다.`
        : `실제 크로스페이드 ${geo.length.toFixed(2)}초 — 경계 앞 ${geo.left.toFixed(2)}초 + 뒤 ${geo.right.toFixed(2)}초를 겹쳐 등출력(cos/sin)으로 섞습니다.`;
    }
    $('sheetTitle').textContent = '오디오 디졸브';
    $('sheetBody').innerHTML = `
      <div class="sheet-note">${esc(a.name || '오디오')} → ${esc(b.name || '오디오')} · 경계 ${boundary.toFixed(2)}초
        · 원본 여유 앞 ${S.audioHeadRoom(b).toFixed(2)}초 / 뒤 ${S.audioTailRoom(a).toFixed(2)}초</div>
      <div class="chip-row">
        <button class="chip-btn${on ? '' : ' sel'}" data-ad="none" type="button">없음</button>
        <button class="chip-btn${on ? ' sel' : ''}" data-ad="dissolve" type="button">디졸브</button>
      </div>
      <div class="field" style="margin-top:14px">
        <div class="field-head"><label for="adDur">디졸브 길이</label><output id="adDurVal">${(geo ? (geo.mode === 'fade' ? geo.d : geo.length) : curDur).toFixed(2)}초</output></div>
        <input type="range" id="adDur" min="20" max="300" step="5" value="${Math.round(curDur * 100)}" ${on ? '' : 'disabled'}>
      </div>
      <div class="row wrap" style="margin-top:10px">
        ${[0.3, 0.5, 1, 2].map(v => `<button class="btn ghost small" data-adv="${v}" type="button" ${on ? '' : 'disabled'}>${v}초</button>`).join('')}
      </div>
      <p class="hint">${esc(state)}<br>
        두 블록이 같은 트랙에서 맞닿아 있으면(0.08초 이내) 경계 양쪽으로 반씩 겹쳐 끊김 없이 넘깁니다.
        영상 길이는 그대로이고, 소리만 겹칩니다. 앞 블록의 원본 뒤쪽·뒤 블록의 앞쪽이 남아 있을수록 진짜 크로스페이드가 됩니다.</p>`;
    $('sheetBody').querySelectorAll('[data-ad]').forEach(btn => {
      btn.addEventListener('click', () => {
        setAudioDissolve(a.id, b.id, btn.dataset.ad, curDur);
        renderAudioDissolveSheet(a.id);
      });
    });
    const dur = $('adDur');
    if (dur) {
      dur.addEventListener('pointerdown', () => SE.history.begin('오디오 디졸브 길이'));
      dur.addEventListener('input', () => {
        a.transition = S.normalizeAudioTransition({ type: 'dissolve', duration: S.num(dur.value, 50) / 100 });
        const g = S.audioDissolvePair(a, b);
        $('adDurVal').textContent = (g ? (g.mode === 'fade' ? g.d : g.length) : 0).toFixed(2) + '초';
        touch();
        if (app.timeline) app.timeline.render();
      });
      dur.addEventListener('change', () => { SE.history.end(); commit(); flushSave(); });
    }
    $('sheetBody').querySelectorAll('[data-adv]').forEach(btn => {
      btn.addEventListener('click', () => {
        setAudioDissolve(a.id, b.id, 'dissolve', S.num(btn.dataset.adv, 0.5));
        renderAudioDissolveSheet(a.id);
      });
    });
  }

  /* ---------- 전환 시트 ---------- */
  function renderTransitionSheet(id) {
    const clips = app.project.clips || [];
    const i = clips.findIndex(c => c.id === id);
    if (i < 0 || !clips[i + 1]) { closeSheet(); return; }
    const clip = clips[i];
    const tr = clip.transition || S.DEFAULT_TRANSITION;
    const eff = S.transitionDuration(clip, clips[i + 1], tr);
    $('sheetTitle').textContent = `전환 · 클립 ${i + 1} → ${i + 2}`;
    $('sheetBody').innerHTML = `
      <div class="chip-row">
        ${S.TRANSITION_TYPES.map(t => `<button class="chip-btn${tr.type === t ? ' sel' : ''}" data-tt="${t}" type="button">${S.transitionLabel(t)}</button>`).join('')}
      </div>
      <div class="field" style="margin-top:14px">
        <div class="field-head"><label for="trDur">전환 길이</label><output id="trDurVal">${(eff || tr.duration).toFixed(2)}초</output></div>
        <input type="range" id="trDur" min="10" max="100" step="5" value="${Math.round(tr.duration * 100)}" ${tr.type === 'none' ? 'disabled' : ''}>
      </div>
      <p class="hint">페이드는 검정을 거쳐 넘어가고, 디졸브는 겹쳐지며, 와이프는 오른쪽에서 밀려옵니다. 전환은 클립 경계 양쪽에 반씩 걸치므로 <b>영상 길이는 그대로</b>입니다(두 클립 길이의 절반을 넘지 않게 자동으로 줄어듭니다). 커팅한 경계에 넣으면 같은 장면이 이어져 화면이 튀지 않습니다.</p>
      <div class="row" style="margin-top:12px">
        <button class="btn ghost small" id="btnTrClear" type="button">전환 없음</button>
      </div>`;
    $('sheetBody').querySelectorAll('[data-tt]').forEach(btn => {
      btn.addEventListener('click', () => {
        SE.history.before('전환');
        clip.transition = S.normalizeTransition({ ...tr, type: btn.dataset.tt });
        commit();
        renderTransitionSheet(id);
        toast(`전환: ${S.transitionLabel(btn.dataset.tt)}`, 'ok', 1600);
      });
    });
    const dur = $('trDur');
    dur.addEventListener('pointerdown', () => SE.history.begin('전환 길이'));
    dur.addEventListener('input', () => {
      clip.transition = S.normalizeTransition({ ...clip.transition, duration: S.num(dur.value, 40) / 100 });
      $('trDurVal').textContent = S.transitionDuration(clip, clips[i + 1], clip.transition).toFixed(2) + '초';
      touch();
    });
    dur.addEventListener('change', () => { SE.history.end(); commit(); });
    $('btnTrClear').addEventListener('click', () => {
      SE.history.before('전환');
      clip.transition = { type: 'none', duration: S.DEFAULT_TRANSITION.duration };
      commit();
      renderTransitionSheet(id);
    });
  }

  /* ---------- 내보내기 시트 (ui-export.js) ---------- */
  const exportUi = (SE.uiExport && typeof SE.uiExport.create === 'function')
    ? SE.uiExport.create({
      $, esc, S, X, app, toast,
      subtitleSupport: (info) => subtitleSupport(info),
      runExport: (kind) => runExport(kind),
      clearSavedState: () => clearSavedState(),
      /* v59 — 내보내기 시트의 「폴더째 열기」 → importUi.openFolder()
         (project.json + 같은 폴더 원본을 한 번에 열어 자동 연결) */
      openFolder: () => (importUi ? importUi.openFolder() : Promise.resolve({ opened: 0 })),
    })
    : null;

  /* ---------- 자막 목록 교정 시트 (ui-captions.js) ---------- */
  const captionUi = (SE.uiCaptions && typeof SE.uiCaptions.create === 'function')
    ? SE.uiCaptions.create({
      $, esc, S, app, toast, commit,
      openSheet: (kind, id, focus) => openSheet(kind, id, focus),
      select: (kind, id) => select(kind, id),
      drawPreview: () => drawPreview(),
      updateTransport: () => updateTransport(),
      addSubtitleAtPlayhead: () => addSubtitleAtPlayhead(),
      downloadBlob: (blob, name) => X.downloadBlob(blob, name),
      baseName: (project) => X.baseName(project),
    })
    : null;

  function openCaptionList(index) {
    if (captionUi) captionUi.open(index);
  }

  /* ---------- v69 대본 편집 시트 (ui-transcript.js) ---------- */
  const transcriptUi = (SE.uiTranscript && typeof SE.uiTranscript.create === 'function')
    ? SE.uiTranscript.create({ $, esc, app, toast, commit, openSheet: (kind, id, focus) => openSheet(kind, id, focus) })
    : null;

  /* ---------- v69 자막 번역 트랙 시트 (ui-translate.js) ---------- */
  const translateUi = (SE.uiTranslate && typeof SE.uiTranslate.create === 'function' && SE.translate)
    ? SE.uiTranslate.create({ $, esc, app, toast, commit, openSheet: (kind, id, focus) => openSheet(kind, id, focus) })
    : null;

  /* ---------- v69 내레이션 녹음 시트 (ui-voiceover.js) ---------- */
  const voiceoverUi = (SE.uiVoiceover && typeof SE.uiVoiceover.create === 'function' && SE.voiceover)
    ? SE.uiVoiceover.create({ $, app, toast, commit, openSheet: (kind, id, focus) => openSheet(kind, id, focus) })
    : null;

  function renderExportSheet() {
    if (exportUi) exportUi.render();
  }
  /* 내보내기 실행 화면이 지금 경로의 처리 위치·전송 목적지를 한 줄로 알려 준다 */
  function exportRouteLine() {
    if (!exportUi) return '';
    const plan = exportUi.plan();
    const row = plan.active === 'engine' ? plan.engine : plan.browser;
    return row.where + ' · 전송: ' + (row.destination || '—');
  }

  /* ---------------------------------------------------------------- 툴바 */
  function refreshToolbar() {
    const hasClips = (app.project.clips || []).length > 0;
    const clip = selectedClip();
    const i = clip ? app.project.clips.indexOf(clip) : -1;
    const set = (cmd, disabled) => {
      const b = document.querySelector(`.ctx-btn[data-cmd="${cmd}"]`);
      if (b) b.disabled = !!disabled;
    };    set('media', false);
    /* V1 클립이 없어도 선택한 V2·A2·자막 블록이 있으면 자를 수 있다 (v57) */
    set('split', !hasClips && !selectionSplitTarget());
    set('speed', !(clip || activeClip()));
    set('subtitle', !hasClips);
    set('audio', false);
    set('ratio', false);
    /* 맨 끝 '삭제' 는 id 로 콕 집는다 — 분할 직후 '삭제'(#btnSplitDelete)와 같은 data-cmd 를 쓴다 */
    if ($('btnCtxDelete')) $('btnCtxDelete').disabled = !app.selection.kind;
    set('filter', !(clip || activeClip()));
    set('motion', false);
    set('left', !clip || i <= 0);
    set('right', !clip || i < 0 || i >= app.project.clips.length - 1);
    set('duplicate', !clip);
    /* ◆+ 키프레임 버튼은 클립(V1·레이어)·PIP 가 선택됐을 때만 재생 바에 보인다 */
    refreshKeyframeBtn();
  }

  /* 하단 툴바 가로 스크롤 — 끝까지 밀면 오른쪽 페이드를 감춘다(스와이프 힌트) */
  function bindContextScroll() {
    const bar = $('contextBar');
    const sc = $('ctxScroll') || bar;
    if (!bar || !sc) return;
    const update = () => {
      const max = sc.scrollWidth - sc.clientWidth;
      bar.dataset.end = (max <= 1 || sc.scrollLeft >= max - 2) ? '1' : '0';
    };
    sc.addEventListener('scroll', update, { passive: true });
    global.addEventListener('resize', update);
    if (global.ResizeObserver) {
      try { new global.ResizeObserver(update).observe(sc); } catch (_e) { /* ignore */ }
    }
    update();
    SE.ui.updateContextScroll = update;
  }

  function refreshUndo() {
    const h = SE.history;
    if ($('btnUndo')) $('btnUndo').disabled = !h.canUndo();
    if ($('btnRedo')) $('btnRedo').disabled = !h.canRedo();
    /* 모바일 타임라인 헤더의 Undo/Redo (상단바 버튼과 같은 상태) */
    if ($('btnTlUndo')) $('btnTlUndo').disabled = !h.canUndo();
    if ($('btnTlRedo')) $('btnTlRedo').disabled = !h.canRedo();
  }

  /* 실행취소/다시실행 공통 — 되돌린 결과를 곧바로 기기에 저장한다 */
  function doUndo(label) {
    const ok = SE.history.undo();
    showSplitDelete(false);
    if (ok) { toast(label || '실행취소', '', 1400); flushSave(); }
    return ok;
  }
  function doRedo(label) {
    const ok = SE.history.redo();
    showSplitDelete(false);
    if (ok) { toast(label || '다시실행', '', 1400); flushSave(); }
    return ok;
  }

  function runCommand(cmd) {
    /* 다른 편집 명령을 고르면 분할 직후의 맥락 '삭제'는 거둔다 */
    if (cmd !== 'delete') showSplitDelete(false);
    switch (cmd) {
      case 'media': openMediaImport(); break;
      case 'split': splitAtPlayhead(); break;
      case 'speed': openClipSheet((activeClip() || {}).id); break;
      case 'subtitle': addSubtitleAtPlayhead(); break;
      case 'audio': openAudioSheet(); break;
      case 'ratio': openAspectSheet(); break;
      case 'motion': openSheet('motion'); break;
      case 'delete': deleteSelection(); break;
      case 'filter': openClipSheet((activeClip() || {}).id, 'color'); break;
      case 'left': moveClip(-1); break;
      case 'right': moveClip(1); break;
      case 'duplicate': duplicateClip(); break;
      default: break;
    }
  }

  /* ---------------------------------------------------------------- 프리뷰 직접 조작 */
  function canvasPoint(e) {
    const canvas = $('preview');
    const r = canvas.getBoundingClientRect();
    return {
      x: (e.clientX - r.left) * (canvas.width / Math.max(1, r.width)),
      y: (e.clientY - r.top) * (canvas.height / Math.max(1, r.height)),
      rect: r,
    };
  }

  function hitSubtitle(pt) {
    const canvas = $('preview');
    const ctx = canvas.getContext('2d');
    const t = app.player.currentTime();
    const list = S.activeSubtitles(app.project, t).slice().reverse();
    for (const sub of list) {
      const L = R.layoutSubtitle(ctx, sub, canvas.width, canvas.height);
      const pad = 12;
      if (pt.x >= L.box.x - pad && pt.x <= L.box.x + L.box.w + pad
        && pt.y >= L.box.y - pad && pt.y <= L.box.y + L.box.h + pad) return sub;
    }
    return null;
  }

  function hitPip(pt) {
    const canvas = $('preview');
    const t = app.player.currentTime();
    const list = S.activePips(app.project, t).slice().reverse();
    for (const pip of list) {
      const src = getPipSource(pip);
      if (!src) continue;
      const r = R.pipRect(pip, canvas.width, canvas.height, src, t);
      if (pt.x >= r.x - 6 && pt.x <= r.x + r.w + 6 && pt.y >= r.y - 6 && pt.y <= r.y + r.h + 6) return pip;
    }
    return null;
  }

  /* ---------------------------------------------------------------- 프리뷰 포인터 제스처
     · 한 손가락 — 자막·PIP 이동 / 화면 팬. document 리스너가 그 pointerId 만 따른다.
     · 두 손가락 — 핀치 크기 조절. 시작되는 순간 진행 중이던 한 손가락 제스처는 접는다.
       (겹치면 두 손가락 좌표가 번갈아 들어와 PIP 가 부들부들 떨리고 중앙 스냅선이 깜빡였다)
     · pointerup/pointercancel 은 document·window 에서 받는다 — 캔버스 밖에서 떼도 상태가 남지 않는다. */
  const pvPointers = new Map();   /* 캔버스에 닿아 있는 손가락 (pointerId → 마지막 좌표) */
  let pvPinch = null;             /* 진행 중인 핀치 */

  /* 제스처 리스너를 모두 떼고 app.gesture 를 비운다 (히스토리는 여기서 건드리지 않는다) */
  function detachGesture() {
    const g = app.gesture;
    if (!g) return null;
    if (g.listeners) {
      document.removeEventListener('pointermove', g.listeners.move);
      document.removeEventListener('pointerup', g.listeners.up);
      document.removeEventListener('pointercancel', g.listeners.cancel);
      g.listeners = null;
    }
    app.gesture = null;
    return g;
  }

  /* 진행 중인 한 손가락 제스처를 흔적 없이 접는다 — 핀치 시작·창 블러·놓친 pointerup.
     실제로 움직였으면 그 편집을 확정하고, 아니면 히스토리에 잡아 둔 자리만 되돌린다.
     탭으로 끝난 것이 아니므로 편집 시트는 열지 않는다. */
  function cancelGesture() {
    const g = detachGesture();
    if (!g) return;
    if (g.moved) { SE.history.end(); commit(); }
    else SE.history.abort();
    if ($('pvGuide')) $('pvGuide').hidden = true;
    requestDraw();
  }

  function startGesture(e, data) {
    detachGesture();                       /* 안전망 — 보통은 pointerdown 이 미리 정리한다 */
    app.gesture = data;
    data.pointerId = e.pointerId;
    data.startX = e.clientX;
    data.startY = e.clientY;
    data.rect = $('preview').getBoundingClientRect();
    const move = (ev) => onGestureMove(ev);
    const up = (ev) => {
      if (ev && ev.pointerId !== undefined && ev.pointerId !== data.pointerId) return;
      onGestureEnd();
    };
    const cancel = (ev) => {
      if (ev && ev.pointerId !== undefined && ev.pointerId !== data.pointerId) return;
      cancelGesture();
    };
    data.listeners = { move, up, cancel };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', cancel);
  }

  function onGestureMove(e) {
    const g = app.gesture;
    if (!g) return;
    /* 핀치 중에는 한 손가락 이동이 끼어들지 않고, 다른 손가락(pointerId)의 이동도 무시한다
       — 두 좌표가 번갈아 들어오면 위치가 매 프레임 튀어 PIP 가 떨린다 */
    if (pvPinch) return;
    if (e && e.pointerId !== undefined && g.pointerId !== undefined && e.pointerId !== g.pointerId) return;
    const canvas = $('preview');
    const dx = (e.clientX - g.startX) * (canvas.width / Math.max(1, g.rect.width));
    const dy = (e.clientY - g.startY) * (canvas.height / Math.max(1, g.rect.height));
    if (!g.moved && Math.hypot(e.clientX - g.startX, e.clientY - g.startY) < 2) return;
    g.moved = true;

    if (g.kind === 'sub') {
      const sub = g.sub;
      const nx = S.clamp(g.origX + dx / canvas.width, 0.02, 0.98);
      const ny = S.clamp(g.origY + dy / canvas.height, 0.02, 0.98);
      g.snapX = Math.abs(nx - 0.5) < 0.025;
      sub.x = S.round(g.snapX ? 0.5 : nx, 4);
      sub.y = S.round(ny, 4);
      touch();
      return;
    }
    if (g.kind === 'pip') {
      const pip = g.pip;
      const local = Math.max(0, app.player.currentTime() - pip.start);
      const slot = keyframeSlot(pip.keyframes, local, 0.35, { x: 0, y: 0, scale: 1, opacity: 1 });
      const nx = S.clamp(g.origX + dx / canvas.width, 0, 1);
      const ny = S.clamp(g.origY + dy / canvas.height, 0, 1);
      g.snapX = Math.abs(nx - 0.5) < 0.02;
      if (slot) {
        slot.x = S.round(S.clamp((g.snapX ? 0.5 : nx) - pip.x, -1, 1) * 2, 3);
        slot.y = S.round(S.clamp(ny - pip.y, -1, 1) * 2, 3);
        pip.keyframes = S.normalizeKeyframes(pip.keyframes, pip.duration);
      } else {
        pip.x = S.round(g.snapX ? 0.5 : nx, 4);
        pip.y = S.round(ny, 4);
      }
      touch();
      return;
    }
    if (g.kind === 'pan') {
      const clip = g.clip;
      const item = SE.library.get(clip.mediaId);
      if (!item) return;
      const c = R.computeCrop(item.width, item.height, canvas.width, canvas.height, g.origZoom, g.origPanX, g.origPanY);
      /* 확대(화면 밖으로 나간 양)든 축소(화면 안 여백)든 '적용할 수 있는 폭' 만큼 팬한다 */
      const overX = Math.abs(c.dw - canvas.width);
      const overY = Math.abs(c.dh - canvas.height);
      const nx = overX > 2 ? S.clamp(g.origPanX + (dx * 2) / overX, -1, 1) : g.origPanX;
      const ny = overY > 2 ? S.clamp(g.origPanY + (dy * 2) / overY, -1, 1) : g.origPanY;
      const slot = keyframeSlot(clip.keyframes, g.local, 0.35, { x: g.origPanX, y: g.origPanY, scale: g.origZoom, opacity: 1 });
      if (slot) {
        slot.x = S.round(nx, 3);
        slot.y = S.round(ny, 3);
        clip.keyframes = S.normalizeKeyframes(clip.keyframes, S.clipDuration(clip));
      } else {
        clip.crop.panX = nx;
        clip.crop.panY = ny;
      }
      touch();
    }
  }

  function onGestureEnd() {
    const g = detachGesture();
    if (!g) return;
    if (g.moved) { SE.history.end(); commit(); }
    else {
      SE.history.abort();
      /* 움직이지 않고 탭만 했다면: 자막/PIP 는 바로 편집 시트를 연다 */
      if (g.kind === 'sub') { $('pvGuide').hidden = true; openSubSheet(g.sub.id); return; }
      if (g.kind === 'pip') { $('pvGuide').hidden = true; openPipSheet(g.pip.id); return; }
    }
    if ($('pvGuide')) $('pvGuide').hidden = true;
    requestDraw();
  }

  /* PIP 가 화면에서 차지하는 배율 — 기본 scale × 지금 위치의 키프레임 배율.
     핀치는 이 '화면에 보이는 배율' 을 기준으로 잡아야 시작 순간에 튀지 않는다. */
  function pipAbsScale(pip) {
    const local = Math.max(0, app.player ? app.player.currentTime() - pip.start : 0);
    const kf = S.keyframeAt(pip.keyframes, local);
    return S.clamp((pip.scale || 0.3) * (kf && kf.scale ? kf.scale : 1), 0.05, 1.5);
  }

  function clipAbsZoom(clip) {
    if (!clip || !clip.crop) return 1;
    const kf = S.keyframeAt(clip.keyframes, clipLocalTime(clip));
    return S.clamp(kf && kf.scale ? kf.scale : (clip.crop.zoom || 1), S.CROP_ZOOM_MIN, S.CROP_ZOOM_MAX);
  }

  /* 두 번째 손가락이 닿은 순간 — 한 손가락 제스처를 먼저 접고 핀치 히스토리를 연다 */
  function beginPinch() {
    const [a, b] = Array.from(pvPointers.values());
    const pip = selectedPip();
    const clip = pip ? null : selectedClip();
    cancelGesture();                       /* 팬·위치 이동은 여기서 끝 — 탭 시트는 열지 않는다 */
    pvPinch = {
      dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      pip,
      clip,
      base: pip ? pipAbsScale(pip) : (clip ? clipAbsZoom(clip) : 1),
      moved: false,
    };
    if (pvPinch.dist <= 4) return;         /* 거의 겹친 두 손가락 — 배율이 폭주하므로 핀치를 열지 않는다 */
    SE.history.begin(pip ? 'PIP 크기' : '확대');
    if ($('pvGuide')) $('pvGuide').hidden = true;
  }

  /* 남은 두 손가락 거리로 기준을 다시 잡는다 — 손가락이 하나 빠지거나 더 닿아도 배율이 튀지 않게 */
  function rebasePinch() {
    const p = pvPinch;
    if (!p || pvPointers.size < 2) return;
    const [a, b] = Array.from(pvPointers.values());
    p.dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
    if (p.pip) p.base = pipAbsScale(p.pip);
    else if (p.clip) p.base = clipAbsZoom(p.clip);
  }

  /* 핀치 중 — 크기(pip.scale·키프레임 또는 crop.zoom·키프레임)만 부드럽게 바꾸고 위치는 건드리지 않는다 */
  function applyPinch() {
    const p = pvPinch;
    if (!p || pvPointers.size < 2 || !(p.dist > 4)) return;
    const [a, b] = Array.from(pvPointers.values());
    const dist = Math.hypot(a.x - b.x, a.y - b.y);
    if (!(dist > 0)) return;
    const ratio = dist / p.dist;
    if (!Number.isFinite(ratio) || ratio <= 0) return;
    if (Math.abs(ratio - 1) < 0.004 && !p.moved) return;   /* 아직 손가락이 눈에 띄게 벌어지지 않았다 */

    if (p.pip) {
      const pip = p.pip;
      const next = S.clamp(p.base * ratio, 0.05, 1.5);
      const local = Math.max(0, app.player.currentTime() - pip.start);
      const slot = keyframeSlot(pip.keyframes, local, 0.35, { x: 0, y: 0, scale: 1, opacity: 1 });
      if (slot) { slot.scale = S.round(S.clamp(next / Math.max(0.02, pip.scale), 1, 4), 3); pip.keyframes = S.normalizeKeyframes(pip.keyframes, pip.duration); }
      else pip.scale = S.round(next, 3);
      p.moved = true;
      touch();
      return;
    }
    const clip = p.clip;
    if (!clip || !clip.crop) return;
    const next = S.clamp(p.base * ratio, S.CROP_ZOOM_MIN, S.CROP_ZOOM_MAX);
    const local = clipLocalTime(clip);
    const slot = keyframeSlot(clip.keyframes, local, 0.35, { x: 0, y: 0, scale: p.base, opacity: 1 });
    if (slot) { slot.scale = S.round(next, 3); clip.keyframes = S.normalizeKeyframes(clip.keyframes, S.clipDuration(clip)); }
    else clip.crop.zoom = next;
    p.moved = true;
    touch();
  }

  /* 핀치 종료 — 움직였으면 한 단계로 확정, 아니면 히스토리에 남긴 자리만 되돌린다 */
  function endPinch() {
    const p = pvPinch;
    pvPinch = null;
    if (!p) return;
    if (p.moved) { SE.history.end(); commit(); }
    else SE.history.abort();
    if ($('pvGuide')) $('pvGuide').hidden = true;
    requestDraw();
  }

  function bindPreview() {
    /* 1회 바인딩 가드 — 같은 캔버스에 포인터·휠 리스너를 두 번 붙이면 한 번의 터치가
       두 번 처리되어 제스처·핀치가 겹친다. 재초기화가 필요한 테스트는 bindPreview.reset() */
    if (bindPreview._bound) return;
    bindPreview._bound = true;
    const canvas = $('preview');
    const wrap = $('previewWrap');

    /* 프리뷰 회전 손잡이 — 캔버스 팬 제스처로 번지지 않게 여기서 따로 잡는다 */
    const rotKnob = $('pvRot');
    if (rotKnob) {
      rotKnob.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (app.exporting) return;
        startRotationDrag(e);
      });
    }

    canvas.addEventListener('pointerdown', (e) => {
      if (app.exporting) return;
      pvPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pvPointers.size === 2) { beginPinch(); return; }
      if (pvPointers.size > 2) return;
      /* 놓친 pointerup 으로 굳은 제스처가 남아 있으면 먼저 접는다 (히스토리도 함께 정리) */
      if (app.gesture) cancelGesture();
      const pt = canvasPoint(e);
      const sub = hitSubtitle(pt);
      if (sub) {
        select('sub', sub.id);
        if (sub.start > app.player.currentTime() || sub.end < app.player.currentTime()) app.player.seek(sub.start + 0.01);
        SE.history.begin('자막 위치');
        startGesture(e, { kind: 'sub', sub, origX: sub.x, origY: sub.y });
        requestDraw();
        return;
      }
      const pip = hitPip(pt);
      if (pip) {
        select('pip', pip.id);
        SE.history.begin('PIP 위치');
        startGesture(e, { kind: 'pip', pip, origX: pip.x, origY: pip.y });
        requestDraw();
        return;
      }
      const clip = clipAt(app.player.currentTime());
      if (!clip) return;
      if (app.selection.kind !== 'clip' || app.selection.id !== clip.id) select('clip', clip.id);
      SE.history.begin('화면 이동');
      const local = clipLocalTime(clip);
      const cur = S.keyframeAt(clip.keyframes, local);
      startGesture(e, {
        kind: 'pan', clip, local,
        origPanX: cur ? cur.x : clip.crop.panX,
        origPanY: cur ? cur.y : clip.crop.panY,
        origZoom: cur ? cur.scale : clip.crop.zoom,
      });
    });

    /* 손가락 추적은 document 에서 — 캔버스 밖으로 나가거나 그 밖에서 떼도 상태가 비워진다 */
    const onDocMove = (e) => {
      if (!pvPointers.has(e.pointerId)) return;
      pvPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pvPinch) applyPinch();
    };
    const onDocUp = (e) => {
      if (!pvPointers.delete(e.pointerId)) return;
      if (!pvPinch) return;
      if (pvPointers.size < 2) endPinch();
      else rebasePinch();          /* 손가락 하나가 빠져도 남은 둘로 배율이 튀지 않게 */
    };
    document.addEventListener('pointermove', onDocMove);
    document.addEventListener('pointerup', onDocUp);
    document.addEventListener('pointercancel', onDocUp);
    /* 앱이 백그라운드로 가면 pointerup 을 못 받는다 — 굳은 손가락·핀치를 남기지 않는다 */
    const resetPointers = () => {
      pvPointers.clear();
      if (pvPinch) endPinch();
      cancelGesture();
    };
    global.addEventListener('blur', resetPointers);
    document.addEventListener('visibilitychange', () => { if (document.hidden) resetPointers(); });

    canvas.addEventListener('wheel', (e) => {
      const pip = selectedPip();
      if (pip) {
        e.preventDefault();
        SE.history.begin('PIP 크기');
        const factor = Math.exp(-e.deltaY * 0.0015);
        const local = Math.max(0, app.player.currentTime() - pip.start);
        const slot = keyframeSlot(pip.keyframes, local, 0.35, { x: 0, y: 0, scale: 1, opacity: 1 });
        if (slot) { slot.scale = S.round(S.clamp(((slot.scale || 1) * factor), 1, 4), 3); pip.keyframes = S.normalizeKeyframes(pip.keyframes, pip.duration); }
        else pip.scale = S.round(S.clamp((pip.scale || 0.3) * factor, 0.05, 1.5), 3);
        touch();
        SE.history.end();
        return;
      }
      const clip = selectedClip();
      if (!clip) return;
      e.preventDefault();
      SE.history.begin('확대');
      const factor = Math.exp(-e.deltaY * 0.0015);
      const local = clipLocalTime(clip);
      const slot = keyframeSlot(clip.keyframes, local, 0.35, { x: 0, y: 0, scale: clip.crop.zoom, opacity: 1 });
      if (slot) { slot.scale = S.round(S.clamp((slot.scale || 1) * factor, S.CROP_ZOOM_MIN, S.CROP_ZOOM_MAX), 3); clip.keyframes = S.normalizeKeyframes(clip.keyframes, S.clipDuration(clip)); }
      else clip.crop.zoom = S.clamp((clip.crop.zoom || 1) * factor, S.CROP_ZOOM_MIN, S.CROP_ZOOM_MAX);
      touch();
      SE.history.end();
    }, { passive: false });

    wrap.addEventListener('dragover', (e) => { e.preventDefault(); $('dropHint').classList.add('drag'); });
    wrap.addEventListener('dragleave', () => $('dropHint').classList.remove('drag'));
    wrap.addEventListener('drop', (e) => {
      e.preventDefault();
      $('dropHint').classList.remove('drag');
      /* 끌어다 놓은 파일도 그 자리에서 바로 타임라인에 — 순서를 다시 물지 않는다.
         폴더나 project.json 이 섞여 있으면 '폴더 열기' 흐름으로 원본까지 자동 연결한다. */
      handleDropped(e.dataTransfer, e);
    });    $('dropHint').addEventListener('click', () => openMediaImport());
    if ($('btnMediaClose')) $('btnMediaClose').addEventListener('click', () => closeMediaImport());
    if ($('mediaImport')) {
      $('mediaImport').addEventListener('click', (e) => { if (e.target === $('mediaImport')) closeMediaImport(); });
    }
    /* 가져오기 화면(샘플·누락 원본 재연결) 바인딩은 ui-import.js 가 맡는다 */
    if (importUi) importUi.bindStatic();

    /* 화면 어디에든 폴더·project.json 을 끌어다 놓으면 폴더 흐름으로 (미리보기 밖 드롭 포함) */
    document.addEventListener('dragover', (e) => {
      if (!e.dataTransfer) return;
      if (Array.from(e.dataTransfer.types || []).indexOf('Files') < 0) return;
      e.preventDefault();
    });
    document.addEventListener('drop', (e) => {
      if (!e.dataTransfer) return;
      if (e.defaultPrevented) return;   /* 미리보기·누락 원본 시트 등이 이미 맡았다 — 두 번 넣지 않는다 */
      if (Array.from(e.dataTransfer.types || []).indexOf('Files') < 0) return;
      if (e.target && e.target.closest && e.target.closest('input,textarea,[contenteditable="true"]')) return;
      const pv = $('previewWrap');
      if (pv && e.target && pv.contains(e.target)) return;   /* 미리보기 드롭은 위 핸들러가 처리 */
      /* 시트·가져오기 화면 안의 드롭은 그 화면이 맡는다 — 특히 "누락 원본 다시 연결" 시트에
         폴더를 놓으면 연결만 하고 V1 클립으로 또 들어오면 안 된다 (v57). */
      for (const box of ['sheetLayer', 'mediaImport']) {
        const node = $(box);
        if (node && e.target && node.contains(e.target)) return;
      }
      e.preventDefault();
      handleDropped(e.dataTransfer, e);
    });
  }
  /* 테스트·재초기화용 — 다음 bindPreview() 호출이 다시 리스너를 붙이게 한다 */
  bindPreview.reset = () => { bindPreview._bound = false; };

  /* ---------------------------------------------------------------- 내보내기 실행 */
  function openModal(title, status) {
    $('renderModal').hidden = false;
    $('renderModalTitle').textContent = title;
    $('renderModalStatus').textContent = status;
    setProgress(0);
    const cancel = $('btnCancelExport');
    if (cancel) cancel.disabled = false;
  }
  function closeModal() { $('renderModal').hidden = true; setProgress(0); lastExport = null; }

  /* ---------------------------------------------------------------- 내보내기 모달 (v61)
     · 단계 바: 1) 미디어 준비/전송  2) 렌더링(녹화)  3) 파일 저장 — 단계마다 자기 바만 움직인다
     · 완료/실패해도 모달을 자동으로 닫지 않는다. 결과 배지(저장 경로·오류 원인)를 보여 주고
       [다시 저장] [다른 폴더에 저장] [닫기] 를 제공한다. */
  const EXP_ROWS = {
    prep: { step: 'expStepPrep', bar: 'expPrepBar', val: 'expPrepVal' },
    render: { step: 'expStepRender', bar: 'expRenderBar', val: 'expRenderVal' },
    save: { step: 'expStepSave', bar: 'expSaveBar', val: 'expSaveVal' },
  };

  function expState(stage, state, pct, text) {
    const r = EXP_ROWS[stage];
    if (!r) return;
    const step = $(r.step);
    if (step) step.dataset.state = state;
    const bar = $(r.bar);
    if (bar) bar.style.width = (pct === null || pct === undefined) ? '0%'
      : (Math.max(0, Math.min(1, Number(pct) || 0)) * 100).toFixed(1) + '%';
    const val = $(r.val);
    if (val && text !== undefined) val.textContent = text;
  }

  function expReset(kind) {
    const steps = $('expSteps');
    if (steps) steps.hidden = false;
    const res = $('expResult');
    if (res) { res.hidden = true; res.className = 'exp-result'; res.innerHTML = ''; }
    expState('prep', kind === 'local' ? 'active' : 'done', kind === 'local' ? 0 : 1, kind === 'local' ? '0%' : '건너뜀');
    expState('render', 'idle', 0, '대기');
    expState('save', 'idle', 0, '대기');
    const rn = $('expRenderName');
    if (rn) rn.textContent = kind === 'local' ? '2단계 · FFmpeg 렌더링' : '2단계 · 녹화(실시간)';
    expActions('running');
    lastExport = null;
  }

  /* 오디오 추출처럼 단계가 없는 작업 — 단계 바·결과 배지를 감춘다 */
  function expResetSimple() {
    const steps = $('expSteps');
    if (steps) steps.hidden = true;
    const res = $('expResult');
    if (res) { res.hidden = true; res.className = 'exp-result'; res.innerHTML = ''; }
    expActions('running');
  }

  /* 버튼 영역 — 실행 중에는 '취소'만, 끝나면 결과에 맞는 버튼들 */
  function expActions(mode) {
    const wrap = $('expActions');
    if (!wrap) return;
    if (mode === 'running') {
      wrap.innerHTML = '<button class="btn ghost" id="btnCancelExport" type="button">취소</button>';
      return;
    }
    const btns = [];
    btns.push('<button class="btn ghost" id="btnExportClose" type="button">닫기</button>');
    if (lastExport && lastExport.blob) {
      btns.push('<button class="btn ghost" id="btnExportSaveAgain" type="button">다시 저장</button>');
      btns.push('<button class="btn" id="btnExportSaveOther" type="button">다른 폴더에 저장</button>');
    }
    if (mode === 'error') btns.push('<button class="btn ghost" id="btnExportRetry" type="button">다시 내보내기</button>');
    wrap.innerHTML = btns.reverse().join('');
  }

  function expStageLabel(stage) {
    return {
      prep: '1단계 · 미디어 준비/전송', upload: '1단계 · 미디어 준비/전송',
      'render-start': '2단계 · 렌더 시작', render: '2단계 · 렌더링', record: '2단계 · 녹화',
      download: '3단계 · 결과 내려받기', save: '3단계 · 파일 저장',
    }[stage] || '내보내기';
  }

  function expOnProgress(info) {
    if (!info) return;
    const stage = info.stage || 'render';
    const pct = Number(info.stagePct);
    const shown = Number.isFinite(pct) ? pct : 0;
    const status = $('renderModalStatus');
    if (stage === 'prep') {
      if (info.phase === 'hash') {
        expState('prep', 'active', shown, Math.round(shown * 100) + '%');
        if (status) status.textContent = `1단계 · 미디어 확인(해시) 중… ${Math.round((info.pct || 0) * 100)}%`;
      } else if (info.indeterminate) {
        expState('prep', 'active', null, '전송 중…');
        if (status) status.textContent = '1단계 · 미디어를 엔진으로 전송하는 중… (전송량은 엔진이 알려 주지 않습니다)';
      } else {
        const mb = ((info.bytes || 0) / 1048576).toFixed(1);
        const totalMb = ((info.total || 0) / 1048576).toFixed(1);
        const cache = info.cached ? ` · 캐시 재사용 ${info.cached}개` : '';
        expState('prep', 'active', shown, `${mb}/${totalMb}MB`);
        if (status) status.textContent = `1단계 · 업로드 ${Math.round(shown * 100)}% · ${mb}/${totalMb}MB`
          + (info.speed ? ` · ${info.speed}` : '') + cache;
      }
      return;
    }
    if (stage === 'render') {
      expState('prep', 'done', 1, '완료');
      const p = Math.max(0.01, Math.min(1, shown || (info.pct || 0)));
      expState('render', 'active', p, Math.round(p * 100) + '%');
      if (status) {
        const label = exportKind === 'local' ? 'FFmpeg 렌더링' : '녹화';
        status.textContent = `2단계 · ${label} ${Math.round(p * 100)}%`
          + (info.retry ? ` · 연결이 끊겨 다시 확인 중 (${info.retry}회)` : '')
          + (info.cached ? ` · 캐시 재사용 ${info.cached}개` : '');
      }
      return;
    }
    if (stage === 'save') {
      expState('save', 'active', shown, '저장 중…');
      if (status) status.textContent = '3단계 · 파일을 저장하는 중…';
    }
  }

  function fmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024 * 1024) return (n / 1073741824).toFixed(2) + 'GB';
    if (n >= 1024 * 1024) return (n / 1048576).toFixed(2) + 'MB';
    return Math.max(1, Math.round(n / 1024)) + 'KB';
  }

  function expShowResult(ok, data) {
    const box = $('expResult');
    if (!box) return;
    box.hidden = false;
    box.className = 'exp-result ' + (ok ? 'ok' : 'err');
    const warns = (data.warnings || []).filter(Boolean);
    const warnHtml = warns.length
      ? `<span class="exp-warn">참고: ${esc(warns.slice(0, 3).join(' · '))}${warns.length > 3 ? ' 외 ' + (warns.length - 3) + '건' : ''}</span>`
      : '';
    if (!ok) {
      const err = data.err || {};
      const msg = (err && err.message) || '알 수 없는 오류';
      const stage = (err && err.stage) || 'render';
      const bits = [];
      if (err && err.httpStatus) bits.push(`HTTP ${err.httpStatus}`);
      if (err && err.detail && err.detail !== msg) bits.push(String(err.detail));
      if (err && err.tries) bits.push(`${err.tries}회 시도`);
      box.innerHTML = `<b>내보내기 실패</b> — ${esc(expStageLabel(stage))}<br>${esc(msg)}`
        + (bits.length ? `<span class="exp-path">${esc(bits.join(' · '))}</span>` : '')
        + `<span class="exp-warn">엔진 주소: ${esc((SE.exporters && SE.exporters.engineBase()) || '')} — 엔진이 켜져 있는지 확인한 뒤 [다시 내보내기]를 눌러 주세요.</span>`;
      $('renderModalTitle').textContent = '내보내기 실패';
      $('renderModalStatus').textContent = '실패 — 닫기를 누를 때까지 이 창을 열어 둡니다.';
      expActions('error');
      return;
    }
    const saved = data.saved || {};
    const name = data.filename || saved.filename || '파일';
    const size = fmtSize(data.size);
    let where;
    if (saved.method === 'folder' || saved.method === 'file') {
      where = `<b>저장 완료</b> · ${esc(name)} (${size})`
        + `<span class="exp-path">${esc(saved.path || name)}</span>`;
    } else if (saved.method === 'download') {
      where = `<b>내보내기 완료 — 다운로드 폴더로 저장을 요청했습니다</b> · ${esc(name)} (${size})`
        + `<span class="exp-path">브라우저 다운로드 폴더</span>`
        + `<span class="exp-warn">파일이 보이지 않으면 브라우저가 자동 다운로드를 막았을 수 있습니다 — [다시 저장]을 누르거나 [다른 폴더에 저장]으로 위치를 직접 고르세요.</span>`;
    } else {
      where = `<b>내보내기는 끝났지만 저장에 실패했습니다</b> · ${esc(name)} (${size})`
        + `<span class="exp-path">${esc(saved.error || '저장 오류')}</span>`;
    }
    if (saved.fallback) {
      where += `<span class="exp-warn">출력 폴더에 쓰지 못해 다운로드로 대신했습니다 (${esc(saved.error || '권한/경로 오류')})</span>`;
    }
    box.innerHTML = where + warnHtml;
    $('renderModalTitle').textContent = '내보내기 결과';
    $('renderModalStatus').textContent = (saved.method === 'download')
      ? '완료 — [닫기]를 누르면 이 창을 닫습니다.' : '완료 — [닫기]를 누르면 이 창을 닫습니다.';
    expActions('ok');
  }

  /* 결과 모달의 [다시 저장] — 같은 목적지에 한 번 더 쓴다(다른 폴더에서 실패했으면 다운로드) */
  async function expSaveAgain() {
    const token = lastExport;
    if (!token || !token.blob) return;
    let target = token.target;
    if (!target || target.mode === 'download') target = { mode: 'download' };
    const saved = await X.saveResult(target, token.blob, token.filename);
    /* 그사이 새 내보내기가 시작됐거나 모달을 닫았으면 결과 화면을 건드리지 않는다 */
    if (lastExport !== token) return;
    token.saved = saved;
    expShowResult(true, { kind: token.kind, filename: token.filename, size: token.blob.size, saved, warnings: [] });
    toast(saved.ok !== false ? `저장했습니다: ${saved.path}` : '저장에 실패했습니다.', saved.ok !== false ? 'ok' : 'err', 4200);
  }

  /* [다른 폴더에 저장] — 폴더를 고르고 같은 blob 을 다시 쓴다 (제스처 안에서 권한 요청) */
  async function expSaveToOther() {
    const token = lastExport;
    if (!token || !token.blob) return;
    try {
      const dir = await X.pickOutDir();
      const saved = await X.saveResult({ mode: 'folder', dir }, token.blob, token.filename);
      if (lastExport !== token) return;
      token.saved = saved;
      token.target = { mode: 'folder', dir };
      expShowResult(true, { kind: token.kind, filename: token.filename, size: token.blob.size, saved, warnings: [] });
      if (app.sheet && app.sheet.kind === 'export') renderExportSheet();
      toast(saved.ok !== false ? `저장했습니다: ${saved.path}` : '저장에 실패했습니다.', saved.ok !== false ? 'ok' : 'err', 4200);
    } catch (err) {
      if (err && err.name === 'AbortError') { toast('폴더 선택을 취소했습니다.', '', 2600); return; }
      toast('폴더에 저장하지 못했습니다: ' + ((err && err.message) || err), 'err', 5200);
    }
  }
  function setBusy(busy) {
    app.exporting = busy;
    ['btnExport', 'btnAddClip'].forEach(id => { if ($(id)) $(id).disabled = busy; });
    if (busy) {
      if ($('btnUndo')) $('btnUndo').disabled = true;
      if ($('btnRedo')) $('btnRedo').disabled = true;
      if ($('btnTlUndo')) $('btnTlUndo').disabled = true;
      if ($('btnTlRedo')) $('btnTlRedo').disabled = true;
    }
    document.querySelectorAll('.ctx-btn').forEach(b => { b.disabled = busy || b.disabled; });
    if (!busy) { refreshToolbar(); refreshUndo(); }
  }

  async function runExport(kind) {
    if (app.exporting) return;
    if (S.duration(app.project) <= 0.05) { toast('먼저 미디어를 추가하세요.', 'err'); return; }
    /* v63 — 모션 카드는 파일이 없다(정상). kind 를 함께 넘겨 아래 검사들이 건너뛴다 */
    const files = app.project.clips.map(c => ({ mediaId: c.mediaId, file: (SE.library.get(c.mediaId) || {}).file, name: c.name, kind: c.kind }));
    const bgmItem = app.project.bgm.mediaId ? SE.library.get(app.project.bgm.mediaId) : null;
    const pipFiles = (app.project.pips || []).map(p => ({ mediaId: p.mediaId, file: (SE.library.get(p.mediaId) || {}).file, name: p.name }));
    const trackFiles = [];
    const seenTrack = new Set();
    for (const tr of S.tracksOf(app.project, 'video')) {
      if (tr.legacy === 'clips') continue;
      for (const it of S.trackItems(app.project, tr)) {
        if (!it.mediaId || seenTrack.has(it.mediaId)) continue;
        seenTrack.add(it.mediaId);
        trackFiles.push({ mediaId: it.mediaId, file: (SE.library.get(it.mediaId) || {}).file, name: it.name, kind: it.kind });
      }
    }
    for (const tr of S.tracksOf(app.project, 'audio')) {
      if (tr.legacy) continue;
      for (const it of S.trackItems(app.project, tr)) {
        if (!it.mediaId || seenTrack.has(it.mediaId)) continue;
        seenTrack.add(it.mediaId);
        trackFiles.push({ mediaId: it.mediaId, file: (SE.library.get(it.mediaId) || {}).file, name: it.name, kind: 'audio' });
      }
    }

    if (kind === 'local') {
      /* V1 클립이 비어 있어도 V2·V3 레이어나 PIP 만 있으면 검정 캔버스 위에 합쳐 내보낸다 */
      const hasPipMedia = pipFiles.some(f => f && f.file);
      const hasTrackMedia = trackFiles.some(f => f && f.file);
      const mediaFiles = files.filter(f => f && f.kind !== 'motion');
      if (!files.length && !hasPipMedia && !hasTrackMedia) { toast('내보낼 미디어가 없습니다. V1 클립이나 V2 레이어·PIP 를 먼저 추가해 주세요.', 'err', 5200); return; }
      if (mediaFiles.some(f => !f.file)) { toast('원본 파일이 없는 클립이 있습니다. 미디어를 다시 추가해 주세요.', 'err', 4800); return; }
      if (pipFiles.some(f => !f.file)) { toast('원본 파일이 없는 PIP 가 있습니다. 다시 추가해 주세요.', 'err', 4800); return; }
      if (trackFiles.some(f => !f.file)) { toast('원본 파일이 없는 트랙 클립이 있습니다. 미디어를 다시 추가해 주세요.', 'err', 4800); return; }
      if (!app.engine.ok) {
        const eng = await refreshEngine(true);
        if (!eng.ok) { toast('FFmpeg 엔진에 연결할 수 없습니다. 엔진 배지에서 주소를 확인하세요.', 'err', 5000); return; }
      }
      if (mediaFiles.some(f => !f.file)) { toast('업로드할 파일이 없습니다.', 'err'); return; }
      /* 엔진이 libass 자막 필터를 못 쓰면 자막 있는 프로젝트는 렌더가 실패한다 — 먼저 막고 안내 */
      const libass = subtitleSupport(app.engine && app.engine.info);
      if (!libass.ok && (app.project.subtitles || []).length) {
        toast('이 FFmpeg 엔진에는 libass 자막 필터가 없습니다 — 자막을 끄거나 브라우저 내보내기를 쓰세요.', 'err', 6000);
        return;
      }
    }

    /* v61 — 저장 목적지를 제스처 안에서 확정한다.
       출력 폴더의 권한 요청과 '다른 이름으로 저장' 대화상자는 클릭 직후에만 열 수 있다. */
    /* v69 — 브라우저 내보내기는 되면 WebCodecs 빠른 경로(MP4), 안 되면 실시간 녹화 */
    const fastOk = kind !== 'local' && !!SE.fastExport && SE.fastExport.enabled()
      && SE.fastExport.support().ok && SE.fastExport.check(app.project).ok;
    const ext = (kind === 'local' || fastOk) ? 'mp4' : (((X.pickMime && X.pickMime()) || '').includes('mp4') ? 'mp4' : 'webm');
    const guessName = `${X.baseName(app.project)}_${X.aspectTag(app.project)}.${ext}`;
    let target = { mode: 'download' };
    try {
      target = await X.prepareSaveTarget(guessName);
    } catch (err) {
      if (err && err.name === 'AbortError') { toast('저장 위치 선택을 취소했습니다.', '', 2800); return; }
      toast('저장 위치를 열지 못했습니다: ' + ((err && err.message) || err), 'err', 5200);
      return;
    }

    if (target.mode === 'download' && X.outMode() === 'folder') {
      toast('출력 폴더를 쓸 수 없어(권한 없음) 이번에는 브라우저 다운로드 폴더로 저장합니다.', '', 5200);
    }

    exportKind = kind === 'local' ? 'local' : 'browser';
    app.abortCtrl = new AbortController();
    setBusy(true);
    closeSheet();
    openModal(kind === 'local' ? 'FFmpeg 고화질 렌더' : '브라우저 내보내기',
      kind === 'local'
        ? '1단계 · 미디어를 확인하고 엔진으로 보냅니다 · ' + exportRouteLine()
        : (fastOk ? '이 기기 브라우저에서 프레임을 하나씩 그려 MP4 로 만듭니다 · 기기 밖으로 보내지 않음' : '이 기기 브라우저에서 실시간 녹화합니다 (길이만큼 걸립니다) · 기기 밖으로 보내지 않음'));
    expReset(kind);

    try {
      const onProgress = (p, info) => {
        setProgress(p);
        expOnProgress(info);
      };

      let result;
      if (kind === 'local') {
        result = await X.renderLocal({
          files, project: app.project, onProgress, signal: app.abortCtrl.signal,
          bgmFile: bgmItem ? bgmItem.file : null,
          pipFiles,
          trackFiles,
        });
      } else {
        app.player.pause();
        /* v69 — 프리뷰 사본을 쓰던 영상은 내보내는 동안 원본으로 (끝나면 사본으로 돌린다) */
        const restoreProxies = SE.proxy ? await SE.proxy.useOriginals() : null;
        try {
        if (fastOk) {
          try {
            result = await SE.fastExport.run({ project: app.project, player: app.player, onProgress, signal: app.abortCtrl.signal });
          } catch (err) {
            if (err && err.name === 'AbortError') throw err;
            /* 빠른 경로가 중간에 실패하면 실시간 녹화로 한 번 더 — 결과 화면에 이유를 남긴다 */
            toast('빠른 내보내기를 못 해 실시간 녹화로 바꿉니다: ' + ((err && err.message) || err), '', 5200);
            result = await X.exportBrowser({ project: app.project, player: app.player, onProgress, signal: app.abortCtrl.signal });
            result.warnings = (result.warnings || []).concat(['빠른 내보내기 실패 → 실시간 녹화: ' + ((err && err.message) || err)]);
            if (!/\.mp4$/.test(result.filename) && target && target.mode !== 'download') {
              result.warnings.push('저장 위치는 .mp4 이름으로 정해졌지만 실제 파일은 WebM 입니다.');
            }
          }
        } else {
          result = await X.exportBrowser({ project: app.project, player: app.player, onProgress, signal: app.abortCtrl.signal });
        }
        } finally {
          if (restoreProxies) { try { await restoreProxies(); } catch (e) { /* 원본으로 남아도 프리뷰만 무거워진다 */ } }
        }
        app.player.seek(0);
      }

      /* 3단계 — 고른 출력 폴더에 직접 쓰거나 다운로드를 요청한다 (v61) */
      expState('prep', 'done', 1, '완료');
      expState('render', 'done', 1, '100%');
      expState('save', 'active', 0, '저장 중…');
      $('renderModalStatus').textContent = '3단계 · 파일을 저장하는 중…';
      setProgress(0.995);
      let saved;
      try {
        saved = await X.saveResult(target, result.blob, result.filename);
      } catch (err) {
        saved = { ok: false, method: 'none', path: '', error: (err && err.message) || String(err) };
      }
      lastExport = { blob: result.blob, filename: result.filename, target, saved, kind };
      setProgress(1);
      const okSave = saved && saved.ok !== false;
      expState('save', okSave ? 'done' : 'fail', 1, okSave ? '완료' : '실패');
      expShowResult(true, {
        kind, filename: result.filename, size: result.blob.size, saved,
        warnings: result.warnings || [],
      });
      const where = saved ? saved.path : result.filename;
      const cacheNote = (X.lastUpload && X.lastUpload() && X.lastUpload().cached) ? ` (캐시 재사용 ${X.lastUpload().cached}개)` : '';
      toast(okSave
        ? (saved.method === 'download' ? `내보내기 완료 — 다운로드 폴더로 저장을 요청했습니다${cacheNote}` : `저장 완료: ${where}${cacheNote}`)
        : `내보내기는 끝났지만 저장에 실패했습니다 — 다시 저장을 눌러 주세요.`,
      okSave ? 'ok' : 'err', 4600);
      /* 알림을 켜 둔 사용자에게는 백그라운드에서도 완료를 알린다(권한 없으면 조용히 넘어간다) */
      if (SE.notify) {
        SE.notify.notifyExportResult({
          ok: okSave,
          filename: result.filename,
          body: okSave
            ? `${result.filename} (${(result.blob.size / 1048576).toFixed(2)}MB)${cacheNote}`
            : `파일 저장 실패: ${(saved && saved.error) || '알 수 없는 오류'}`,
        }).catch(() => {});
      }
      refreshExportCacheInfo();
    } catch (err) {
      const aborted = err && err.name === 'AbortError';
      if (aborted) {
        toast('내보내기를 취소했습니다.', '', 3200);
        closeModal();
      } else {
        /* v61 — 모달을 닫지 않는다. 어느 단계에서 무엇이 났는지 그대로 보여 주고,
           사용자가 '닫기'를 누를 때만 닫는다(예전에는 1.1초 뒤 자동으로 꺼져 실패를 못 봤다). */
        const st = (err && err.stage) || 'render';
        expState('prep', st === 'prep' || st === 'upload' ? 'fail' : 'done', null, st === 'prep' || st === 'upload' ? '실패' : '완료');
        if (st !== 'render' && st !== 'render-start' && st !== 'download') expState('render', 'idle', 0, '대기');
        else expState('render', 'fail', null, '실패');
        expState('save', 'idle', 0, '대기');
        lastExport = null;
        expShowResult(false, { kind, err });
        toast('내보내기 실패 — ' + ((err && err.message) || '알 수 없는 오류'), 'err', 7000);
        if (SE.notify) {
          SE.notify.notifyExportResult({ ok: false, error: (err && err.message) || '알 수 없는 오류' }).catch(() => {});
        }
        if (kind === 'local') refreshEngine(false);
      }
    } finally {
      setBusy(false);
      app.abortCtrl = null;
    }
  }

  function refreshExportCacheInfo() {
    /* 시트가 열려 있으면 업로드 캐시 결과를 보여준다 */
    if (!app.sheet || app.sheet.kind !== 'export') return;
    renderExportSheet();
  }

  /* ---------------------------------------------------------------- 오디오 추출 */
  async function runExtractAudio(kind) {
    if (app.exporting) return;
    const clip = selectedClip() || activeClip();
    if (!clip) { toast('오디오를 추출할 클립이 없습니다.', 'err'); return; }
    const item = SE.library.get(clip.mediaId);
    if (!item || !item.file) { toast('원본 파일이 없습니다.', 'err'); return; }
    const start = clip.kind === 'video' ? clip.start : 0;
    const end = clip.kind === 'video' ? clip.end : 0;

    app.abortCtrl = new AbortController();
    setBusy(true);
    expResetSimple();
    openModal(kind === 'local' ? 'FFmpeg 오디오 추출' : '브라우저 오디오 추출',
      kind === 'local' ? '원본에서 오디오를 M4A 로 추출합니다…' : `${start.toFixed(1)}~${end.toFixed(1)}초를 WAV 로 디코딩합니다…`);
    setProgress(0.15);
    try {
      let result;
      if (kind === 'local') {
        if (!app.engine.ok) await refreshEngine(false);
        result = await X.extractAudioLocal({ file: item.file, start, end, format: 'm4a', name: item.name, signal: app.abortCtrl.signal });
      } else {
        const out = await SE.audio.extractRangeToWav(item.file, start, end || item.duration);
        const stem = String(item.name || 'audio').replace(/\.[^.]+$/, '');
        result = { blob: out.blob, filename: `${stem}_audio.wav` };
      }
      setProgress(1);
      X.downloadBlob(result.blob, result.filename);
      $('renderModalStatus').textContent = '완료 · 다운로드 폴더를 확인하세요.';
      toast(`오디오를 추출했습니다: ${result.filename}`, 'ok', 4000);
      setTimeout(closeModal, 1000);
    } catch (err) {
      toast('오디오 추출 실패: ' + err.message, 'err', 5000);
      closeModal();
    } finally {
      setBusy(false);
      app.abortCtrl = null;
    }
  }

  /* ---------------------------------------------------------------- 엔진 상태 */
  /* /health 의 features 로 libass 자막 렌더 가능 여부를 판단한다.
     · subtitlesAss/assFilter → ass 필터 사용 가능
     · subtitlesFilter 만 true → subtitles 필터(libass)로 대체 사용
     · 둘 다 false → 자막을 그릴 수 없다 (정보가 없으면 경고하지 않는다) */
  function subtitleSupport(info) {
    const f = (info && info.features) || {};
    if (f.subtitlesAss === true || f.assFilter === true) return { ok: true, filter: 'ass' };
    if (f.subtitlesFilter === true) return { ok: true, filter: 'subtitles' };
    if (f.subtitlesAss === false || f.assFilter === false || f.subtitlesFilter === false) {
      const warns = (info && info.warnings) || [];
      const note = Array.isArray(warns) ? (warns.find(w => /libass/i.test(String(w))) || '') : '';
      return {
        ok: false,
        filter: '',
        message: '이 엔진의 ffmpeg 에는 libass 자막 필터(ass/subtitles)가 없어 자막 렌더를 할 수 없습니다.',
        note: note || '',
      };
    }
    return { ok: true, filter: '', unknown: true };
  }

  function engineSourceLabel(source) {
    if (source === 'remote') return '외부 서버';
    if (source === 'local') return '로컬 엔진';
    if (source === 'embedded') return '동봉 엔진';
    return '엔진';
  }

  function engineModeLabel(mode) {
    if (mode === 'local') return '로컬만';
    if (mode === 'remote') return '외부 서버';
    return '자동(로컬 우선)';
  }

  function engineSummary(res, url) {
    const mode = X.engineMode();
    const source = (res && res.activeSource) || '';
    if (res && res.ok) {
      const info = res.info || {};
      const raw = info.ffmpegVersion || '';
      const m = raw.match(/(\d+\.\d+(?:\.\d+)?)/);
      const ver = m ? 'ffmpeg ' + m[1] : (raw ? raw.slice(0, 24) : 'ffmpeg');
      const up = info.upload ? ' · 청크 캐시' : '';
      const head = `${engineSourceLabel(source)} · ${url} · ${ver}${up}`;
      const via = (mode === 'auto' && source === 'remote' && !X.isMobileDevice() && X.remoteEngineUrl())
        ? ' (로컬이 꺼져 있어 자동 전환)' : '';
      const subs = subtitleSupport(info);
      if (!subs.ok) {
        return {
          text: `${head}${via} — ⚠ 자막(libass) 미지원: 이 엔진에서는 자막이 있는 프로젝트를 FFmpeg 로 내보낼 수 없습니다.`
            + (subs.note ? ` (${subs.note})` : ''),
          kind: 'warn',
        };
      }
      return { text: head + via, kind: 'ok' };
    }
    const why = (res && res.error) || '응답 없음';
    const target = url || '주소 없음';
    const hints = [];
    if (mode === 'remote' && !X.remoteEngineUrl()) hints.push('외부 서버 주소를 입력하고 저장하세요.');
    if (mode === 'auto' && !X.remoteEngineUrl()) hints.push('외부 서버 주소를 저장해 두면 로컬이 꺼져 있을 때 자동으로 전환합니다.');
    if (/loopback|address space|Failed to fetch|NetworkError/i.test(why) && /^https:/i.test(global.location.protocol)) {
      hints.push('공개 페이지에서 127.0.0.1 접근이 차단되었습니다. 엔진이 함께 여는 /app/ 로 열거나 외부 서버 주소를 넣으세요.');
    }
    return { text: `연결 안 됨 · ${engineModeLabel(mode)} · ${target} · ${why}` + (hints.length ? `\n${hints.join(' ')}` : ''), kind: 'err' };
  }

  function setEngineStatus(text, kind) {
    const el = $('engineStatus');
    el.textContent = text;
    el.className = 'popover-status' + (kind ? ' ' + kind : '');
  }

  async function refreshEngine(showToast) {
    const badge = $('engineBadge');
    if (!badge) return { ok: false };
    badge.className = 'engine-badge';
    $('engineText').textContent = '엔진 확인 중…';
    const res = await X.checkEngine();
    const base = (res && res.url) || X.engineBase();
    const source = (res && res.activeSource) || 'none';
    app.engine = res;
    app.engineSource = source;
    if (res.ok) {
      const subs = subtitleSupport(res.info);
      badge.className = subs.ok ? 'engine-badge ok' : 'engine-badge warn';
      $('engineText').textContent = source === 'remote' ? '외부 엔진' : (source === 'embedded' ? '동봉 엔진' : '로컬 엔진');
      badge.title = `${engineSourceLabel(source)} · ${engineModeLabel(X.engineMode())}\n${base}\n${(res.info && res.info.ffmpegVersion) || 'ffmpeg'}\n폰트: ${res.info && res.info.font ? res.info.font.family : '?'}`
        + (subs.ok ? '' : `\n⚠ 자막(libass) 미지원 — 자막이 있는 프로젝트의 FFmpeg 렌더가 실패합니다.`);
      app.bgm.apply(app.project);
    } else {
      badge.className = 'engine-badge off';
      $('engineText').textContent = '엔진';
      badge.title = `${base || '주소 없음'}\n연결되지 않았습니다 (${res.error || '응답 없음'}).\n눌러서 엔진 설정을 열 수 있습니다.`;
    }
    if (!$('enginePopover').hidden) {
      syncEngineControls();
      const s = engineSummary(res, base);
      setEngineStatus(s.text, s.kind);
    }
    if (showToast && res.ok) {
      toast(source === 'remote'
        ? '외부 서버 렌더 엔진에 연결되었습니다.'
        : 'FFmpeg 렌더 엔진에 연결되었습니다.', 'ok');
    }
    if (showToast && !res.ok) toast('FFmpeg 엔진에 연결하지 못했습니다. 엔진 설정에서 주소를 확인하세요.', 'err', 4200);
    if (app.sheet && app.sheet.kind === 'export') renderExportSheet();
    return res;
  }

  /* 설정 화면의 칩·입력값을 현재 저장 상태에 맞춘다 */
  function syncEngineControls() {
    const mode = X.engineMode();
    const chips = document.querySelectorAll('#enginePopover .engine-mode');
    for (const chip of chips) {
      const on = chip.dataset.mode === mode;
      chip.classList.toggle('on', on);
      chip.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    const remoteEl = $('engineRemote');
    if (remoteEl && document.activeElement !== remoteEl) remoteEl.value = X.remoteEngineUrl();
    const tokenEl = $('engineToken');
    if (tokenEl && document.activeElement !== tokenEl) tokenEl.value = X.engineToken ? X.engineToken() : '';
    const fb = $('engineFallback');
    if (fb) fb.checked = X.fallbackRemote();
    const fbRow = $('engineFallbackRow');
    if (fbRow) fbRow.classList.toggle('disabled', mode === 'local');
    const advEl = $('engineUrl');
    if (advEl && document.activeElement !== advEl) advEl.value = X.engineBase();
  }

  function openEngineSettings() {
    syncEngineControls();
    const res = app.engine;
    if (res && res.info) {
      const s = engineSummary(res, (res && res.url) || X.engineBase());
      setEngineStatus(s.text, s.kind);
    } else {
      setEngineStatus(`현재 설정 · ${engineModeLabel(X.engineMode())} · ${X.engineBase() || '주소 없음'}`
        + (res && res.ok ? '' : ' — 연결 확인 중…'), '');
    }
    $('enginePopover').hidden = false;
  }
  function closeEngineSettings() { $('enginePopover').hidden = true; }

  /* 모드 칩 — 한 번 눌러 바로 전환하고 다시 연결한다 */
  async function setEngineModeUi(mode) {
    X.setEngineMode(mode);
    syncEngineControls();
    setEngineStatus('엔진 확인 중…');
    const res = await refreshEngine(false);
    if (mode === 'remote' && !X.remoteEngineUrl()) {
      toast('외부 서버 주소를 먼저 입력하고 저장하세요.', '', 3600);
      return res;
    }
    /* 전환 결과는 팝오버 안 상태 줄과 상단 배지에 바로 보인다 — 토스트는 오류만 */
    if (!res.ok) toast(`${engineModeLabel(mode)} — 연결하지 못했습니다.`, 'err', 3600);
    return res;
  }

  /* 외부 서버 주소 저장 (Enter·포커스아웃) */
  async function saveEngineRemote() {
    const el = $('engineRemote');
    if (!el) return null;
    const before = X.remoteEngineUrl();
    const url = X.setRemoteEngineUrl(el.value);
    el.value = url;
    if (url === before) return null;
    if (!url) {
      setEngineStatus('외부 서버 주소를 지웠습니다.', 'warn');
      if (X.engineMode() === 'remote') await refreshEngine(false);
      return null;
    }
    const res = await refreshEngine(false);
    toast(`외부 서버 주소를 저장했습니다 — ${url}`, 'ok', 3200);
    return res;
  }

  async function toggleEngineFallback() {
    const on = !!( $('engineFallback') && $('engineFallback').checked );
    X.setFallbackRemote(on);
    if (X.engineMode() === 'local') {
      setEngineStatus('로컬만 모드에서는 자동 폴백을 쓰지 않습니다.', 'warn');
      return null;
    }
    /* 상태 줄·토글 자체로 충분하다 — 토스트는 쓰지 않는다 */
    return refreshEngine(false);
  }

  async function probeEngineInput() {
    const mode = X.engineMode();
    const remoteVal = $('engineRemote') ? X.normalizeRemoteUrl($('engineRemote').value) : '';
    const url = (mode === 'remote' && remoteVal)
      ? remoteVal
      : X.normalizeEngineUrl($('engineUrl') ? $('engineUrl').value : X.engineBase());
    if ($('engineUrl') && mode !== 'remote') $('engineUrl').value = url;
    setEngineStatus('확인 중… ' + url);
    const res = await X.checkEngine(2500, url);
    const s = engineSummary(res, url);
    setEngineStatus(s.text, s.kind);
    return res;
  }

  async function saveEngineInput() {
    const remoteEl = $('engineRemote');
    if (remoteEl) { const v = X.setRemoteEngineUrl(remoteEl.value); remoteEl.value = v; }
    const tokenEl = $('engineToken');
    if (tokenEl && X.setEngineToken) {
      const before = X.engineToken();
      const token = X.setEngineToken(tokenEl.value);
      tokenEl.value = token;
      if (token !== before) {
        setEngineStatus(token ? '액세스 토큰을 저장했습니다.' : '액세스 토큰을 지웠습니다.',
          token ? 'ok' : 'warn');
      }
    }
    const advEl = $('engineUrl');
    if (advEl && advEl.value.trim()) {
      const typed = X.normalizeEngineUrl(advEl.value);
      if (typed !== X.engineBase()) {
        X.setEngineBase(typed);
        if (X.isLocalUrl(typed)) {
          X.setEngineMode('local');
        } else {
          X.setRemoteEngineUrl(typed);
          X.setEngineMode('remote');
          if (remoteEl) remoteEl.value = X.remoteEngineUrl();
        }
      }
    }
    syncEngineControls();
    closeEngineSettings();
    const res = await refreshEngine(false);
    toast(res.ok
      ? `${engineSourceLabel(res.activeSource)}에 연결했습니다 — ${X.engineBase()}`
      : '엔진 설정을 저장했지만 지금은 연결되지 않습니다.', res.ok ? 'ok' : 'err', 3600);
    return res;
  }

  async function resetEngineInput() {
    X.setEngineMode('auto');
    X.setFallbackRemote(true);
    X.resetEngineBase();
    if (X.setEngineToken) X.setEngineToken('');
    syncEngineControls();
    closeEngineSettings();
    toast('엔진 설정을 기본값(자동 · 로컬 우선)으로 되돌렸습니다.', 'ok', 3600);
    return refreshEngine(false);
  }

  /* ---------------------------------------------------------------- 프로젝트 열기/복원 */
  function applyProject(project) {
    app.project = project;
    showSplitDelete(false);   /* 문서가 통째로 바뀌면 맥락 삭제도 거둔다 */
    if (S.syncTracks) S.syncTracks(project);
    paintMagnetBtn();
    pruneSurfaces(project);
    if (app.selection.kind === 'layer' && !findLayer(app.selection.id)) app.selection = { kind: null, id: null };
    if (app.selection.kind === 'aitem' && !selectedAudioItem()) app.selection = { kind: null, id: null };
    if (app.selection.kind === 'clip' && !project.clips.some(c => c.id === app.selection.id)) app.selection = { kind: null, id: null };
    if (app.selection.kind === 'sub' && !project.subtitles.some(s => s.id === app.selection.id)) app.selection = { kind: null, id: null };
    if (app.selection.kind === 'bgm' && !project.bgm.mediaId) app.selection = { kind: null, id: null };
    if (app.selection.kind === 'pip' && !(project.pips || []).some(p => p.id === app.selection.id)) app.selection = { kind: null, id: null };
    if (app.selection.kind === 'sfx' && !(project.sfx || []).some(s => s.id === app.selection.id)) app.selection = { kind: null, id: null };
    syncCanvas();
    const total = S.duration(project);
    app.player.t = S.clamp(app.player.t, 0, Math.max(0, total));
    app.player.sync(true);
    app.timeline.render();
    drawPreview();
    updateTransport();
    refreshToolbar();
    refreshUndo();
    refreshSheet();
    markDirty();
  }

  async function openProjectFile(file) {
    try {
      const project = await X.readProjectFile(file);
      const res = await importProject(project, file);
      if (res) {
        if (projectsOpen()) closeProjects();
        toast('「' + res.name + '」을 새 프로젝트로 열었습니다.', 'ok', 2600);
      }
    } catch (err) {
      toast(err.message, 'err', 5000);
    }
  }

  /* ---------------------------------------------------------------- 복원/초기화 */
  async function restoreSession(opts) {
    opts = opts || {};
    const out = { project: false, media: 0, engine: false, bgm: false };
    if (!SE.storage) return out;
    app.restoring = true;
    try {
      if (opts.fresh) {
        // 새 편집 링크로 열어도 이전 프로젝트와 원본은 유지한다.
        await SE.storage.ensureActiveProject();
        const created = await SE.storage.createProject('');
        if (!created.ok) toast(created.error || '새 프로젝트를 만들지 못했습니다.', 'err', 4500);
        out.created = created.ok;
      }
      try {
        const eng = await SE.storage.loadEngineUrl();
        if (eng && eng.restored && eng.url) out.engine = true;
      } catch (e) { /* ignore */ }
      /* 기기 저장소가 비워졌을 때만 — IndexedDB 백업에서 모드·외부 서버 주소 복원 */
      try {
        const cfg = await SE.storage.loadEngineConfig();
        if (cfg && cfg.restored) out.engine = true;
      } catch (e) { /* ignore */ }

      let saved = null;
      try { saved = await SE.storage.loadProject({ includeEmpty: true }); } catch (e) { saved = null; }
      const restored = await restoreProjectMedia(saved ? saved.project : null);
      out.project = restored.project && !saved.empty;
      app.aspectChosen = !!out.project;
      out.media = restored.media;
      out.bgm = restored.bgm;
      out.source = saved ? (saved.source || '') : '';
      out.savedAt = saved ? (saved.savedAt || 0) : 0;
      out.missing = missingMedia();
      if (out.missing.length) setTimeout(() => reportMissingMedia(out.missing), 900);
    } finally {
      app.restoring = false;
    }
    return out;
  }

  /* 프로젝트 JSON 을 앱에 올리고 그 프로젝트가 쓰는 미디어를 IndexedDB 에서 다시 연다.
     · 첫 실행 복원과 프로젝트 전환이 같은 규칙을 쓴다. */
  async function restoreProjectMedia(project) {
    const out = { project: false, media: 0, bgm: false };
    if (project) { app.project = project; out.project = true; }

    /* 미디어 복원 — 진행 바에 파일명·단계를 보여 준다 */
    const ids = new Set();
    for (const c of app.project.clips || []) if (c.mediaId) ids.add(c.mediaId);
    for (const p of app.project.pips || []) if (p.mediaId) ids.add(p.mediaId);
    for (const tr of S.tracksOf(app.project, 'video')) {
      if (tr.legacy === 'clips') continue;
      for (const it of S.trackItems(app.project, tr)) if (it.mediaId) ids.add(it.mediaId);
    }
    for (const tr of S.tracksOf(app.project, 'audio')) {
      if (tr.legacy) continue;
      for (const it of S.trackItems(app.project, tr)) if (it.mediaId) ids.add(it.mediaId);
    }
    if (app.project.bgm.mediaId && app.project.bgm.mediaId !== 'bgm') ids.add(app.project.bgm.mediaId);
    if (ids.size) {
      /* delayMs — 400ms 안에 끝나는 복원이면 진행 바를 띄우지 않는다(새로 열 때 깜박임 방지).
         썸네일·필름스트립·파형은 IndexedDB 메타데이터 캐시에서 그대로 재사용한다. */
      const job = SE.importProgress.begin({ total: ids.size, label: '저장된 작업 복원 중', delayMs: 400 });
      try {
        for (const id of ids) {
          if (SE.library.get(id)) continue;
          try {
            const rec = await SE.storage.loadMedia(id);
            if (!rec || !rec.file) continue;
            const it = await openMedia(rec.file, job, { id, persist: false, meta: rec.meta || null });
            if (it) out.media += 1;
          } catch (e) { /* ignore */ }
        }
      } finally {
        job.finish();
      }
    }
    /* BGM: 예전 키(current-bgm) 호환 */
    if (app.project.bgm.mediaId) {
      let bitem = SE.library.get(app.project.bgm.mediaId);
      if (!bitem) {
        const legacy = await SE.storage.loadMedia(SE.storage.LEGACY_BGM_ID);
        if (legacy) bitem = await openMedia(legacy.file, null, { id: app.project.bgm.mediaId, persist: true, label: 'BGM 복원' });
      }
      if (bitem) {
        app.bgm.loadUrl(bitem.url, bitem.name, bitem.id);
        app.project.bgm.name = app.project.bgm.name || bitem.name;
        if (!app.project.bgm.duration) {
          app.project.bgm.duration = bitem.duration || 0;
          app.project.bgm.trimEnd = bitem.duration || 0;
        }
        out.bgm = true;
      }
    }
    /* v1 저장본: current-video → 비어 있는 클립에 연결 */
    if (unboundClips().length) {
      const legacy = await SE.storage.loadLegacyVideo();
      if (legacy && legacy.file) {
        const item = await openMedia(legacy.file, null, { id: 'legacy-video', persist: true, label: '영상 복원' });
        if (bindMediaToUnbound(item)) out.media += 1;
      }
    }
    app.bgm.apply(app.project);
    return out;
  }

  async function clearSavedState() {
    saveSuspended = true;
    try {
      if (SE.storage) await SE.storage.clearWorkspace();
      app.project = S.createProject();
      app.selection = { kind: null, id: null };
      app.aspectChosen = false;   /* 새 작업 — 첫 미디어 비율을 다시 자동으로 맞춘다 */
      SE.library.disposeAll();
      if (app.bgm) app.bgm.clear();
      app.player.pause();
      app.player.t = 0;
      SE.history.reset();
      syncCanvas();
      app.timeline.render();
      drawPreview();
      updateTransport();
      refreshToolbar();
      closeSheet();
      setProjectName('');
      SE.storage.markClean();
      toast('저장된 영상과 편집 내용을 지웠습니다.', 'ok', 3600);
    } finally {
      saveSuspended = false;
    }
  }

  function takeNewQueryParam() {
    try {
      const params = new URLSearchParams(global.location.search || '');
      if (!params.has('new')) return false;
      params.delete('new');
      const qs = params.toString();
      const clean = global.location.pathname + (qs ? '?' + qs : '') + global.location.hash;
      if (global.history && global.history.replaceState) global.history.replaceState(null, '', clean);
      return true;
    } catch (e) { return false; }
  }

  function setAspect(id) {
    SE.history.before('비율');
    app.aspectChosen = true;   /* 직접 고른 비율은 첫 미디어 자동 비율보다 우선한다 */
    S.applyAspect(app.project, id);
    syncCanvas();
    app.timeline.render();
    drawPreview();
    refreshToolbar();
    markDirty();
    refreshUndo();
    toast(`비율 ${app.project.aspect} · ${app.project.output.width}×${app.project.output.height}`, 'ok', 2200);
  }

  /* ---------------------------------------------------------------- 초기화 */
  /* ================================================================ v64 — 타임라인 우클릭 컨텍스트 메뉴
     timeline.js 가 대상({kind,id,trackId,time})과 마우스 좌표를 넘긴다.
     모든 편집은 history.before 로 감싸 Undo 한 번으로 돌아간다. */
  function clipById(id) { return (app.project.clips || []).find(c => c && c.id === id) || null; }
  function pipById(id) { return (app.project.pips || []).find(p => p && p.id === id) || null; }
  function sfxById(id) { return (app.project.sfx || []).find(b => b && b.id === id) || null; }

  function layerTrackOfId(id) {
    for (const tr of S.tracksOf(app.project, 'video')) {
      if (tr.legacy === 'clips') continue;
      if (S.trackItems(app.project, tr).some(it => it.id === id)) return tr;
    }
    return null;
  }

  /* ---------- 복사·붙여넣기 (클립·레이어·PIP·오디오·자막·효과음) ---------- */
  function copyTarget(kind, id) {
    let data = null;
    if (kind === 'clip') { const c = clipById(id); if (c) data = S.clipJSON(c); }
    else if (kind === 'layer') { const it = findLayer(id); if (it) data = S.layerJSON(it); }
    else if (kind === 'aitem') { const it = findAudioItemById(id); if (it) data = S.audioItemJSON(it); }
    else if (kind === 'sub') { const s = findSubItem(id); if (s) data = S.subtitleJSON(s); }
    else if (kind === 'pip') { const p = pipById(id); if (p) data = JSON.parse(JSON.stringify(p)); }
    else if (kind === 'sfx') { const b = sfxById(id); if (b) data = JSON.parse(JSON.stringify(b)); }
    else if (kind === 'bgm') {
      const b = app.project.bgm;
      if (b && b.mediaId) data = JSON.parse(JSON.stringify(b));
      kind = 'bgm';
    }
    if (!data) { toast('복사할 항목을 찾지 못했습니다.', 'err'); return false; }
    app.clipboard = { kind, data, at: app.player.currentTime() };
    const name = { clip: '클립', layer: '레이어', aitem: '오디오 블록', sub: '자막', pip: 'PIP', sfx: '효과음', bgm: 'BGM' }[kind] || '항목';
    toast(`${name}을(를) 복사했습니다 (Ctrl+C)`, '', 1400);
    return true;
  }

  /* 붙여넣기 — at(초) 자리에. V1 클립은 고른 클립 끝 또는 at 자리에 놓는다 */
  function pasteTarget(opts) {
    const o = opts || {};
    const cb = app.clipboard;
    if (!cb) { toast('복사한 항목이 없습니다.', '', 1500); return false; }
    const at = S.round(Math.max(0, S.num(o.at, app.player.currentTime())), 3);
    const raw = JSON.parse(JSON.stringify(cb.data));
    raw.id = null;
    if (cb.kind === 'clip') {
      SE.history.before('클립 붙여넣기');
      const copy = S.normalizeClip(raw);
      copy.transition = { type: 'none', duration: S.DEFAULT_TRANSITION.duration };
      copy.tlStart = at;
      const clips = app.project.clips;
      let ins = clips.length;
      for (let i = 0; i < clips.length; i++) { if (S.num(clips[i].tlStart, 0) >= at - 0.001) { ins = i; break; } }
      clips.splice(ins, 0, copy);
      S.normalizeClipLayout(app.project);
      applyMagnetIfOn();
      app.selection = { kind: 'clip', id: copy.id };
      commit();
      flushSave();
      toast('클립을 붙여넣었습니다 (Ctrl+V)', 'ok', 1500);
      return true;
    }
    if (cb.kind === 'layer') {
      const tracks = S.tracksOf(app.project, 'video').filter(t => t.legacy !== 'clips' && !t.locked);
      const track = (o.trackId && S.trackById(app.project, o.trackId) && S.trackById(app.project, o.trackId).legacy !== 'clips')
        ? S.trackById(app.project, o.trackId) : tracks[0];
      if (!track) { toast('붙여넣을 비디오 트랙이 없습니다 — 먼저 V2 트랙을 추가하세요.', 'err', 2600); return false; }
      SE.history.before('레이어 붙여넣기');
      const item = S.normalizeLayerItem({ ...raw, id: null, tlStart: at, trackId: track.id });
      if (!Array.isArray(track.items)) track.items = [];
      track.items.push(item);
      app.selection = { kind: 'layer', id: item.id };
      commit();
      flushSave();
      toast(`${track.name} 에 레이어를 붙여넣었습니다.`, 'ok', 1800);
      return true;
    }
    if (cb.kind === 'aitem') {
      SE.history.before('오디오 붙여넣기');
      const dur = Math.max(0.05, S.num(raw.duration, 1));
      const track = S.freeAudioTrack(app.project, at, dur);
      if (!track) { toast('오디오 트랙을 더 만들 수 없습니다.', 'err'); return false; }
      const item = S.normalizeAudioItem({ ...raw, id: null, start: at, trackId: track.id });
      if (!Array.isArray(track.items)) track.items = [];
      track.items.push(item);
      app.selection = { kind: 'aitem', id: item.id };
      commit();
      flushSave();
      toast(`${track.name} 에 오디오를 붙여넣었습니다.`, 'ok', 1800);
      return true;
    }
    if (cb.kind === 'pip') {
      SE.history.before('PIP 붙여넣기');
      const pip = S.normalizePip({ ...raw, id: null, start: at });
      app.project.pips.push(pip);
      app.selection = { kind: 'pip', id: pip.id };
      commit();
      flushSave();
      toast('PIP 를 붙여넣었습니다.', 'ok', 1600);
      return true;
    }
    if (cb.kind === 'sfx') {
      SE.history.before('효과음 붙여넣기');
      const block = S.normalizeSfx({ ...raw, id: null, start: at });
      app.project.sfx.push(block);
      app.selection = { kind: 'sfx', id: block.id };
      commit();
      flushSave();
      toast('효과음을 붙여넣었습니다.', 'ok', 1600);
      return true;
    }
    if (cb.kind === 'sub') {
      const len = Math.max(0.4, S.num(raw.end, 2) - S.num(raw.start, 0));
      SE.history.before('자막 붙여넣기');
      const copy = S.normalizeSubtitle({ ...raw, id: null, start: at, end: at + len });
      app.project.subtitles.push(copy);
      app.selection = { kind: 'sub', id: copy.id };
      commit();
      flushSave();
      toast('자막을 붙여넣었습니다.', 'ok', 1500);
      return true;
    }
    if (cb.kind === 'bgm') {
      SE.history.before('BGM 붙여넣기');
      app.project.bgm = { ...S.normalizeBgm(raw), trackStart: at };
      commit();
      toast('BGM 을 붙여넣었습니다.', 'ok', 1600);
      return true;
    }
    return false;
  }

  /* 오디오·영상 블록 음소거 토글 (종류별) */
  function toggleMuteTarget(target) {
    const p = app.project;
    const kind = target.kind;
    let obj = null;
    if (kind === 'clip') obj = clipById(target.id);
    else if (kind === 'layer') obj = findLayer(target.id);
    else if (kind === 'aitem') obj = findAudioItemById(target.id);
    else if (kind === 'bgm') obj = p.bgm;
    if (!obj) return false;
    SE.history.before('음소거');
    obj.muted = !obj.muted;
    app.player.sync(true);
    commit();
    toast(obj.muted ? '음소거 켰습니다.' : '음소거를 껐습니다.', '', 1400);
    return true;
  }

  /* PIP 플레이헤드 분할 */
  function splitPipAtTime(id, t) {
    const p = app.project;
    const pip = pipById(id);
    if (!pip) return null;
    const local = t - S.num(pip.start, 0);
    const dur = S.num(pip.duration, 0);
    if (local < 0.15 || dur - local < 0.15) {
      toast('PIP 양끝에서 0.15초 안쪽은 나눌 수 없습니다 — 자를 곳으로 플레이헤드를 옮겨 주세요.', 'err', 2600);
      return null;
    }
    SE.history.before('PIP 분할');
    const second = S.normalizePip({ ...JSON.parse(JSON.stringify(pip)), id: null, start: S.round(t, 3), duration: S.round(dur - local, 3) });
    const kf = S.splitClipKeyframes(pip.keyframes, local, local, S.round(dur - local, 3));
    if (kf) { pip.keyframes = kf.first; second.keyframes = kf.second; }
    pip.duration = S.round(local, 3);
    p.pips.push(second);
    app.selection = { kind: 'pip', id: second.id };
    commit();
    flushSave();
    toast('PIP 를 분할했습니다.', 'ok', 1400);
    return second;
  }

  /* 대상별 ‘플레이헤드에서 분할’ */
  function splitTargetAtPlayhead(target) {
    const t = app.player.currentTime();
    const kind = target.kind;
    if (kind === 'clip') return splitClipAtPlayhead(target.id);
    if (kind === 'pip') return !!splitPipAtTime(target.id, t);
    if (kind === 'layer' || kind === 'sub' || kind === 'aitem') {
      const res = splitItemAtTime(kind, target.id, t);
      return !!res;
    }
    return false;
  }

  function openTimelineContextMenu(target, x, y) {
    if (!target || !SE.contextMenu) return;
    const p = app.project;
    const kind = target.kind;
    if (kind === 'adissolve') {
      const a = findAudioItemById(target.aId);
      const b = findAudioItemById(target.bId);
      const cur = (a && a.transition) || S.DEFAULT_AUDIO_TRANSITION;
      SE.contextMenu.open({
        x, y, title: `오디오 디졸브 · ${a ? (a.name || '오디오') : ''} → ${b ? (b.name || '오디오') : ''}`,
        items: [
          { label: '디졸브 0.5초 넣기', icon: 'transition',
            action: () => setAudioDissolve(target.aId, target.bId, 'dissolve', 0.5) },
          { label: '디졸브 1초 넣기', icon: 'transition',
            action: () => setAudioDissolve(target.aId, target.bId, 'dissolve', 1) },
          { sep: true },
          { label: cur.type === 'none' ? '디졸브 없음' : '디졸브 제거', icon: 'close', disabled: cur.type === 'none',
            action: () => setAudioDissolve(target.aId, target.bId, 'none', 0.5) },
          { label: '디졸브 설정 열기…', icon: 'fx', action: () => openAudioDissolveSheet(target.aId, target.bId) },
        ],
      });
      return;
    }
    if (kind === 'transition') {
      const clips = p.clips || [];
      const a = clips[target.index];
      const b = clips[target.index + 1];
      const tl = S.timeline(p);
      const abuts = tl.items[target.index + 1] && tl.items[target.index + 1].abuts;
      const cur = (a && a.transition) || S.DEFAULT_TRANSITION;
      SE.contextMenu.open({
        x, y, title: `전환 · ${a ? (a.name || '클립') : ''} → ${b ? (b.name || '클립') : ''}`,
        items: [
          { label: '디졸브 0.5초 넣기', icon: 'transition', disabled: !abuts,
            action: () => setTransitionAt(target.index, 'dissolve', 0.5) },
          { label: '페이드 0.5초 넣기', icon: 'transition', disabled: !abuts,
            action: () => setTransitionAt(target.index, 'fade', 0.5) },
          { sep: true },
          { label: cur.type === 'none' ? '전환 없음' : `전환 제거 (${S.transitionLabel(cur.type)})`, icon: 'close', disabled: cur.type === 'none',
            action: () => setTransitionAt(target.index, 'none', 0.5) },
          { label: '전환 설정 열기…', icon: 'fx', action: () => openTransitionSheet(target.index) },
        ],
      });
      return;
    }

    if (kind === 'empty' || kind === 'track') {
      const trackId = target.trackId || '';
      const track = trackId ? S.trackById(p, trackId) : null;
      const laneKind = target.lane || (track ? track.type : '');
      const at = S.round(Math.max(0, S.num(target.time, 0)), 3);
      const items = [];
      if (app.clipboard) {
        items.push({ label: `여기에 붙여넣기 (${clipboardLabel()})`, icon: 'copy', shortcut: 'Ctrl+V',
          action: () => pasteTarget({ at, trackId }) });
        items.push({ sep: true });
      }
      /* 빈 트랙 공간 — 어느 레인에서든 같은 기본 항목을 준다 (계획: 미디어·자막·모션 카드) */
      items.push({ label: '미디어 추가…', icon: 'media', action: () => openMediaImport() });
      items.push({ label: '모션 카드 추가', icon: 'sparkle', action: () => { if (SE.motionUi) SE.motionUi.insert('title', { at }); } });
      items.push({ label: '자막 추가', icon: 'captions', action: () => { app.player.seek(at); addSubtitleAtPlayhead(); } });
      if (laneKind === 'audio') {
        items.push({ label: '오디오 클립 추가…', icon: 'music', action: () => { if (trackId && S.trackById(p, trackId) && S.trackById(p, trackId).type === 'audio') addTrackAudio(trackId); else $('fileAudioTrack') && $('fileAudioTrack').click(); } });
        items.push({ label: 'BGM 고르기…', icon: 'music', action: () => openSheet('audio', null, 'bgm') });
      }
      const gaps = S.v1Gaps(p);
      items.push({ sep: true });
      items.push({ label: gaps.length ? `V1 빈 공간 모두 당기기 (${gaps.length}곳)` : 'V1 빈 공간 모두 당기기', icon: 'join',
        disabled: !gaps.length, action: () => closeAllV1Gaps() });
      SE.contextMenu.open({ x, y, title: track ? `${track.name} 트랙` : '타임라인', items });
      return;
    }

    /* 블록 종류별 공통 항목 */
    const isClip = kind === 'clip';
    const isLayer = kind === 'layer';
    const clip = isClip ? clipById(target.id) : (isLayer ? findLayer(target.id) : null);
    const label = clip ? (clip.name || S.clipKindLabel(clip)) : ({ layer: '레이어', aitem: '오디오', sub: '자막', pip: 'PIP', sfx: '효과음', bgm: 'BGM' }[kind] || '항목');
    const items = [];
    const canSplit = kind !== 'bgm' && kind !== 'sfx';
    items.push({ label: '플레이헤드에서 분할', icon: 'cut', shortcut: 'Ctrl+K', disabled: !canSplit,
      action: () => splitTargetAtPlayhead(target) });
    items.push({ label: '복제', icon: 'copy', action: () => duplicateTarget(target) });
    items.push({ label: '복사', icon: 'copy', shortcut: 'Ctrl+C', action: () => copyTarget(kind, target.id) });
    items.push({ label: '붙여넣기', icon: 'paste', shortcut: 'Ctrl+V', disabled: !app.clipboard,
      action: () => pasteTarget({ at: S.round(Math.max(0, S.num(target.time, 0)), 3), trackId: target.trackId }) });
    const muteTarget = isClip ? clip : (isLayer ? clip : (kind === 'aitem' ? findAudioItemById(target.id) : (kind === 'bgm' ? p.bgm : null)));
    const canMute = !!muteTarget && (isClip ? (clip.kind || 'video') === 'video' : true);
    if (canMute) {
      items.push({ sep: true });
      items.push({ label: '음소거', icon: 'mute', checked: !!muteTarget.muted, action: () => toggleMuteTarget(target) });
    }
    if (isClip && (clip.kind || 'video') === 'video') {
      const info = detachInfoFor(clip);
      items.push({ label: info.detached ? '오디오 분리됨 (다시 분리)' : '오디오 분리', icon: 'music',
        disabled: !info.ok, action: () => detachClipAudio(clip.id) });
    }
    /* v66 — 오디오 블록: 다음 블록과의 디졸브 */
    if (kind === 'aitem') {
      const nb = audioNeighborsOf(target.id);
      if (nb) {
        const next = nb.b;
        const on = !!(nb.a.transition && nb.a.transition.type === 'dissolve');
        items.push({ label: on ? '다음 블록과 디졸브 해제' : '다음 블록과 디졸브 0.5초', icon: 'transition',
          disabled: !next || (!on && !S.audioDissolveBoundary(nb.a, next)),
          action: () => setAudioDissolve(nb.a.id, next ? next.id : '', on ? 'none' : 'dissolve', 0.5) });
        if (next) items.push({ label: '디졸브 설정 열기…', icon: 'fx', action: () => openAudioDissolveSheet(nb.a.id, next.id) });
      }
    }
    if (isClip) {
      const gap = S.gapBeforeClip(p, clip.id);
      items.push({ label: '앞 빈 공간 붙이기', icon: 'join', disabled: gap <= S.GAP_EPS,
        action: () => closeGapBeforeClip(clip.id) });
    }
    items.push({ sep: true });
    items.push({ label: '편집 시트 열기', icon: 'settings', action: () => openSheetForTarget(target) });
    items.push({ sep: true });
    if (isClip) {
      items.push({ label: '삭제 (빈 공간 유지)', icon: 'trash', danger: true, shortcut: 'Del',
        action: () => deleteClipById(clip.id, 'inplace') });
      items.push({ label: '리플 삭제 (뒤 클립 당기며)', icon: 'trash', danger: true,
        action: () => deleteClipById(clip.id, 'ripple') });
    } else {
      items.push({ label: '삭제', icon: 'trash', danger: true, shortcut: 'Del',
        action: () => { app.selection = { kind, id: target.id }; deleteSelection(); } });
    }
    SE.contextMenu.open({ x, y, title: label, items });
  }

  function clipboardLabel() {
    const cb = app.clipboard;
    if (!cb) return '';
    return { clip: '클립', layer: '레이어', aitem: '오디오', sub: '자막', pip: 'PIP', sfx: '효과음', bgm: 'BGM' }[cb.kind] || '항목';
  }

  function duplicateTarget(target) {
    const kind = target.kind;
    if (kind === 'clip') {
      const clip = clipById(target.id);
      if (!clip) return false;
      app.selection = { kind: 'clip', id: clip.id };
      duplicateClip();
      return true;
    }
    if (!copyTarget(kind, target.id)) return false;
    const at = S.round(S.num(target.time, 0) + 0.0, 3);
    const obj = kind === 'sub' ? findSubItem(target.id) : null;
    const startAt = kind === 'sub' && obj ? S.num(obj.start, at) : at;
    return pasteTarget({ at: startAt, trackId: target.trackId });
  }

  function openSheetForTarget(target) {
    const kind = target.kind;
    if (kind === 'clip' || kind === 'layer') openClipSheet(target.id);
    else if (kind === 'sub') openSubSheet(target.id);
    else if (kind === 'aitem') openAudioItemSheet(target.id);
    else if (kind === 'pip') openPipSheet(target.id);
    else if (kind === 'sfx') openSfxSheet();
    else if (kind === 'bgm') openSheet('audio', null, 'bgm');
  }

  function setTransitionAt(index, type, duration) {
    const clips = app.project.clips || [];
    const clip = clips[index];
    if (!clip) return false;
    const next = clips[index + 1];
    if (!next && type !== 'none') { toast('다음 클립이 있어야 전환을 넣을 수 있습니다.', '', 2000); return false; }
    SE.history.before('전환');
    clip.transition = S.normalizeTransition({ type, duration });
    commit();
    flushSave();
    toast(type === 'none' ? '전환을 제거했습니다.' : `${S.transitionLabel(type)} ${duration}초를 넣었습니다.`, 'ok', 1800);
    return true;
  }

  function init() {
    $('btnUndo').addEventListener('click', () => doUndo());
    $('btnRedo').addEventListener('click', () => doRedo());
    /* 모바일 타임라인 헤더의 Undo/Redo — 상단바 버튼과 같은 동작·토스트·저장 */
    if ($('btnTlUndo')) $('btnTlUndo').addEventListener('click', () => doUndo());
    if ($('btnTlRedo')) $('btnTlRedo').addEventListener('click', () => doRedo());

    document.querySelectorAll('[data-aspect]').forEach(btn => {
      btn.addEventListener('click', () => setAspect(btn.dataset.aspect));
    });

    app.bgm = new SE.audio.BgmController();
    app.sfx = new SE.sfx.SfxController();
    app.player = new SE.Player(() => app.project, getSource, () => {
      updateTransport();
      requestDraw();
    });
    app.mixer = new SE.audio.TrackMixer();
    app.player.setBgm(app.bgm);
    app.player.setSfx(app.sfx);
    app.player.setMixer(app.mixer);
    app.player.setPipSource(getPipSource);
    /* 활성 클립이 바뀔 때만 — 재생 창 주변 슬롯만 남기고 나머지 <video> 를 걷어낸다.
       프리롤로 세워 둔 다음 클립 슬롯과 방금 쓴 1080p 슬롯은 재생 중에 지우지 않는다. */
    app.player.onClipIndex = () => {
      if (!SE.library || !SE.library.retain) return;
      const protect = new Set(app.player.liveElements());
      if (app.player.prerollElements) {
        for (const el of app.player.prerollElements()) protect.add(el);
      }
      try {
        SE.library.retain(surfaceKeepKeys(app.project), protect, { playing: !!app.player.playing });
      } catch (e) { /* ignore */ }
    };

    SE.history.bind(() => app.project, applyProject, () => { refreshUndo(); });

    app.timeline = new SE.TimelineView({
      getProject: () => app.project,
      getSelection: () => app.selection,
      select: (kind, id) => { app.selection = { kind, id }; },
      onSelect: () => {
        const sub = selectedSub();
        if (sub && (sub.start > app.player.currentTime() || sub.end < app.player.currentTime())) app.player.seek(sub.start + 0.01);
        refreshToolbar();
        requestDraw();
        /* 열려 있는 오디오 클립 시트가 새 선택을 따라간다 (데스크톱에서는 시트를 연 채로 고른다) */
        followSheetSelection();
        refreshSheet();
      },
      touch: () => { markDirty(); requestDraw(); updateTransport(); },
      commit: () => { markDirty(); requestDraw(); updateTransport(); refreshToolbar(); refreshUndo(); refreshSheet(); },
      getTime: () => app.player.currentTime(),
      isPlaying: () => app.player.playing,
      seek: (t) => { app.player.seek(t); requestDraw(); updateTransport(); },
      /* 재생 중 플레이헤드·눈금자를 끌면 먼저 깨끗하게 멈추고(프레임 미리보기), 놓으면 다시 재생한다.
         재생 루프와 드래그가 동시에 시각을 밀어 서로 싸우던 문제의 수정. */
      pauseForScrub: () => { app.player.pause(); requestDraw(); updateTransport(); },
      resumeAfterScrub: () => {
        const wasSuspended = audioAsleep();
        const ready = kickAudio();
        if (!app.player.playing) app.player.play();
        /* 컨텍스트가 이번 제스처로 깨어난 경우에만 한 번 더 — 이미 running 이면 sync 를 겹치지 않는다(v55) */
        if (wasSuspended && ready && ready.then) ready.then(() => { try { app.player.sync(false); } catch (e) { /* ignore */ } }).catch(() => {});
        requestDraw(); updateTransport();
      },
      toggleFade: (id, which) => toggleFade(id, which),
      openTransition: (i) => openTransitionSheet(i),
      /* v66 — 오디오 블록 경계의 ⋈ 버튼 */
      openAudioDissolve: (aId, bId) => openAudioDissolveSheet(aId, bId),
      openClip: (id) => openClipSheet(id),
      openSub: (id) => openSubSheet(id),
      openAudio: () => openAudioSheet(),
      openPip: (id) => openPipSheet(id),
      openSfx: (id) => openSfxSheet(id),
      /* v61 — 선택된 BGM 블록을 한 번 더 클릭 → 오디오 시트의 BGM 페이드 자리로 */
      openBgm: () => openSheet('audio', null, 'bgm'),
      addPip: () => addPipFile(),
      splitAtTime,
      splitItemAtTime,
      toggleTrack,
      addTrack,
      removeTrack,
      moveItemToTrack,
      openAudioItem: (id) => openAudioItemSheet(id),
      addTrackMedia,
      addTrackAudio,
      /* v64 — 마우스 우클릭 컨텍스트 메뉴 · 클립 배치가 바뀐 뒤 마무리 · 자석 붙이기 */
      contextMenu: (target, x, y) => openTimelineContextMenu(target, x, y),
      afterLayoutChange: () => { if (app.project.magnet) S.closeAllGaps(app.project); },
      toast,
    });
    if ($('btnAutoJoin')) $('btnAutoJoin').addEventListener('click', () => toggleMagnet());
    paintMagnetBtn();

    bindPreview();

    /* 내장 AI 편집 채팅 — 타임라인을 보고 말로 고치는 에이전트 */
    if (SE.aiEditor && SE.aiEditor.init) {
      SE.aiEditor.init({
        getProject: () => app.project,
        getSelection: () => app.selection,
        getPlayhead: () => (app.player ? app.player.currentTime() : 0),
        seek: (t) => { if (app.player) app.player.seek(t); requestDraw(); updateTransport(); },
        commit: () => commit(),
        toast: (m, k, ms) => toast(m, k, ms),
      });
    }

    /* 썸네일·필름스트립·파형이 준비되면 타임라인과 프리뷰를 갱신한다 */
    /* v69 — 프리뷰 사본 상태가 바뀌면 (자동으로 만들어진 경우 포함) 열린 클립 시트를 새로 그린다 */
    if (SE.proxy) SE.proxy.onChange(() => {
      if (!app.sheet || app.sheet.kind !== 'clip' || !$('sec-proxy')) return;
      const focus = global.document && global.document.activeElement;
      if (focus && $('sheetBody') && $('sheetBody').contains(focus) && /INPUT|TEXTAREA|SELECT/.test(focus.tagName)) return;
      renderClipSheet(app.sheet.id);
    });
    SE.library.onChange(() => {
      requestDraw();
      if (app.timeline) app.timeline._schedule();
    });

    $('btnPlay').addEventListener('click', () => {
      const wasSuspended = audioAsleep();
      const ready = kickAudio();
      app.player.toggle();
      if (app.player.playing) {
        app.player.sync(false);
        /* resume 이 완료되는 즉시 한 번 더 — 버퍼+GainNode 경로로 갈아타게 한다(v54).
           이번 제스처로 컨텍스트가 깨어난 경우에만 겹쳐 부른다(v55 — 이미 running 이면 한 번으로 충분) */
        if (wasSuspended && ready && ready.then) ready.then(() => { if (app.player.playing) app.player.sync(false); }).catch(() => {});
      }
    });
    $('btnToStart').addEventListener('click', () => { app.player.seek(0); requestDraw(); });
    $('safeZone').addEventListener('change', requestDraw);
    /* ◆+ 키프레임 단축 버튼 — 플레이헤드 위치에 추가/삭제 토글 */
    if ($('btnKeyframe')) $('btnKeyframe').addEventListener('click', () => toggleKeyframeAtPlayhead());
    $('btnFullscreen').addEventListener('click', () => toggleFullscreen());
    $('btnAddClip').addEventListener('click', () => openMediaImport());
    if ($('fileTrackMedia')) $('fileTrackMedia').addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (files.length) addTrackMediaFiles(files);
    });
    if ($('fileAudioTrack')) $('fileAudioTrack').addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (files.length) addTrackMediaFiles(files);
    });
    if ($('btnAddTrack')) {
      $('btnAddTrack').addEventListener('click', (e) => {
        e.stopPropagation();
        const menu = $('addTrackMenu');
        menu.hidden = !menu.hidden;
        $('btnAddTrack').setAttribute('aria-expanded', menu.hidden ? 'false' : 'true');
      });
    }
    if ($('addTrackMenu')) {
      $('addTrackMenu').addEventListener('click', (e) => {
        const sunoBtn = e.target.closest('[data-suno-open]');
        if (sunoBtn) {
          $('addTrackMenu').hidden = true;
          $('btnAddTrack').setAttribute('aria-expanded', 'false');
          openSunoSheet(sunoBtn.dataset.sunoOpen || 'A1');
          return;
        }
        const b = e.target.closest('[data-track-add]');
        if (!b) return;
        addTrack(b.dataset.trackAdd);
        $('addTrackMenu').hidden = true;
        $('btnAddTrack').setAttribute('aria-expanded', 'false');
      });
      document.addEventListener('pointerdown', (e) => {
        if ($('addTrackMenu').hidden) return;
        if (e.target.closest('.track-add-wrap')) return;
        $('addTrackMenu').hidden = true;
        $('btnAddTrack').setAttribute('aria-expanded', 'false');
      });
    }
    $('btnExport').addEventListener('click', openExportSheet);

    document.querySelectorAll('.ctx-btn').forEach(btn => {
      btn.addEventListener('click', () => runCommand(btn.dataset.cmd));
    });
    bindContextScroll();

    $('fileMedia').addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (!files.length) return;
      /* 고르면 바로 타임라인 — 모달을 닫고 기다리게 하지 않는다 */
      addFiles(files);
    });
    if ($('fileMediaFile')) $('fileMediaFile').addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (!files.length) return;
      addFiles(files);
    });
    if ($('filePip')) $('filePip').addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (files.length) addPipFiles(files).then(n => { if (n) openPipSheet(app.selection.id); });
    });
    $('fileBgm').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f) setBgmFile(f);
    });
    $('fileProject').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      closeMediaImport();
      if (f) openProjectFile(f);
    });
    /* project.json + 영상들을 한꺼 번에 골랐을 때 — 파일 이름으로 자동 연결 */
    if ($('fileFolder')) {
      $('fileFolder').addEventListener('change', (e) => {
        const files = Array.from((e.target && e.target.files) || []);
        e.target.value = '';
        if (files.length && importUi) importUi.openFilesAsProject(files);
      });
    }

    $('sheetClose').addEventListener('click', closeSheet);
    $('sheetBackdrop').addEventListener('click', closeSheet);

    if ($('btnShortcuts')) $('btnShortcuts').addEventListener('click', toggleShortcutsModal);
    if ($('btnShortcutsClose')) $('btnShortcutsClose').addEventListener('click', closeShortcutsModal);
    if ($('shortcutsPopover')) {
      $('shortcutsPopover').addEventListener('click', (e) => {
        if (e.target === $('shortcutsPopover')) closeShortcutsModal();
      });
    }

    if ($('saveChip')) {
      $('saveChip').addEventListener('click', () => {
        const info = (SE.storage && SE.storage.saveStatus) ? SE.storage.saveStatus() : null;
        const unsaved = (SE.library && SE.library.unsaved) ? SE.library.unsaved() : [];
        if (!unsaved.length && (!info || info.status === 'saved' || info.status === 'idle' || info.status === 'dirty' || info.status === 'saving')) {
          toast(info && info.at
            ? '저장 상태: ' + saveStatusLabel(info) + ' · ' + new Date(info.at).toLocaleTimeString('ko-KR')
            : '저장 상태: ' + saveStatusLabel(info), 'ok', 2200);
        } else {
          openSheet('storage');
        }
      });
    }
    if (SE.storage && SE.storage.onSaveStatus) SE.storage.onSaveStatus((st) => refreshSaveChip(st));
    refreshSaveChip();
    $('engineBadge').addEventListener('click', openEngineSettings);
    $('btnEngineSettings').addEventListener('click', openEngineSettings);
    $('btnEngineClose').addEventListener('click', closeEngineSettings);
    $('btnEngineCheck').addEventListener('click', () => probeEngineInput());
    $('btnEngineSave').addEventListener('click', () => saveEngineInput());
    $('btnEngineReset').addEventListener('click', () => resetEngineInput());
    for (const chip of document.querySelectorAll('#enginePopover .engine-mode')) {
      chip.addEventListener('click', () => { setEngineModeUi(chip.dataset.mode); });
    }
    if ($('engineRemote')) {
      $('engineRemote').addEventListener('change', () => { saveEngineRemote(); });
      $('engineRemote').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); $('engineRemote').blur(); saveEngineRemote(); }
      });
    }
    if ($('engineFallback')) $('engineFallback').addEventListener('change', () => { toggleEngineFallback(); });
    if ($('engineToken')) {
      /* 토큰은 저장 버튼(또는 Enter)으로만 반영한다 — 입력 중 재연결 방지 */
      $('engineToken').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); $('engineToken').blur(); saveEngineInput(); }
      });
    }
    $('engineUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveEngineInput(); } });
    $('enginePopover').addEventListener('click', (e) => { if (e.target === $('enginePopover')) closeEngineSettings(); });

    /* 프로젝트 보관함 — 상단 브랜드 버튼으로 열고, 카드에서 열기·이름·복제·삭제 */
    if ($('btnProjects')) $('btnProjects').addEventListener('click', () => { openProjects(); });
    if ($('btnProjectsClose')) $('btnProjectsClose').addEventListener('click', closeProjects);
    if ($('projectLibrary')) {
      $('projectLibrary').addEventListener('click', (e) => {
        if (e.target === $('projectLibrary')) closeProjects();
      });
    }
    $('projectCreate').addEventListener('submit', e => {
      e.preventDefault();
      newProject($('projectNewName').value.trim());
    });
    $('btnQuickNew').addEventListener('click', () => openProjects(true));
    $('btnProjectSave').addEventListener('click', saveNow);
    $('btnMenuSave').addEventListener('click', saveNow);
    $('btnProjectBackup').addEventListener('click', () => X.saveProject(app.project));
    $('btnProjectFolder').addEventListener('click', () => {
      closeProjects();
      importUi.openFolder().catch(err => toast(err.message, 'err', 4000));
    });
    $('btnProjectFile').addEventListener('click', () => $('fileProject').click());
    if ($('projectsList')) {
      const onProj = (e) => {
        const btn = e.target.closest('[data-proj]');
        if (!btn) return;
        const card = e.target.closest('[data-project-id]');
        const action = btn.dataset.proj;
        if (!card) return;
        if (action === 'save' || action === 'cancel') { e.preventDefault(); }
        handleProjectAction(action, card);
      };
      $('projectsList').addEventListener('click', onProj);
      /* 이름 입력 중 Enter 로 저장 */
      $('projectsList').addEventListener('keydown', (e) => {
        if (!e.target.classList || !e.target.classList.contains('proj-name-input')) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          const card = e.target.closest('[data-project-id]');
          if (card) handleProjectAction('save', card);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          const card = e.target.closest('[data-project-id]');
          if (card) handleProjectAction('cancel', card);
        }
      });
    }

    /* 모달 버튼 — 단계/결과에 따라 다시 그리므로 위임으로 한 번만 묶는다 */
    if ($('expActions')) {
      $('expActions').addEventListener('click', (e) => {
        const id = e.target && e.target.id;
        if (id === 'btnCancelExport') {
          if (app.abortCtrl) app.abortCtrl.abort();
          closeModal();
          setBusy(false);
        } else if (id === 'btnExportClose') {
          closeModal();
        } else if (id === 'btnExportSaveAgain') {
          expSaveAgain().catch((err) => toast('다시 저장하지 못했습니다: ' + ((err && err.message) || err), 'err', 5000));
        } else if (id === 'btnExportSaveOther') {
          expSaveToOther();
        } else if (id === 'btnExportRetry') {
          closeModal();
          openExportSheet();
        }
      });
    }

    document.addEventListener('keydown', (e) => {
      if (!SE.shortcuts) return;
      if (projectsOpen()) {
        if (e.key === 'Escape' && !e.defaultPrevented) closeProjects();
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveNow(); }
        if (e.key === 'Tab') {
          const controls = $('projectLibrary').querySelectorAll('button:not(:disabled),input');
          const first = controls[0], last = controls[controls.length - 1];
          if (e.shiftKey && e.target === first) { e.preventDefault(); last.focus(); }
          if (!e.shiftKey && e.target === last) { e.preventDefault(); first.focus(); }
        }
        return;
      }
      const typing = SE.shortcuts.isTypingTarget(e.target);
      const sel = global.getSelection ? String(global.getSelection() || '') : '';
      const action = SE.shortcuts.resolveAction(e, { typing, hasTextSelection: sel.length > 0 });
      if (!action) return;
      e.preventDefault();
      handleShortcutAction(action);
    });

    /* 스페이스로 재생 — 바로 앞에 누른 토글(안전영역 체크박스·타임라인 줌·툴바 버튼)이
       같은 스페이스에 반응하지 않게 keyup 에서도 막는다(v59).
       keydown 의 preventDefault 만으로는 브라우저에 따라 keyup 단계에서 click 이 만들어져
       체크박스가 꺼졌다 켜지거나 버튼이 다시 눌리는 경로가 남는다. 글자 입력칸은 건드리지 않는다. */
    document.addEventListener('keyup', (e) => {
      if (projectsOpen() || !(e.code === 'Space' || e.key === ' ')) return;
      const t = e.target;
      if (!t || (SE.shortcuts && SE.shortcuts.isTypingTarget(t))) return;
      const tag = String(t.tagName || '').toLowerCase();
      if (tag === 'button' || tag === 'input' || tag === 'select' || tag === 'a' || tag === 'summary') {
        e.preventDefault();
      }
    }, true);

    /* 토글·슬라이더를 마우스로 누른 뒤에는 포커스를 돌려준다 — 다음 스페이스가 그 컨트롤로
       가지 않고 재생으로 간다. 값은 그대로 두고 포커스만 뗀다. */
    ['safeZone', 'tlZoom'].forEach((id) => {
      const el = $(id);
      if (el) el.addEventListener('change', () => { try { el.blur(); } catch (e) { /* ignore */ } });
    });

    if (global.ResizeObserver) {
      new ResizeObserver(() => { syncPreviewSize(); drawPreview(); }).observe($('previewWrap'));
    }
    global.addEventListener('resize', () => { syncPreviewSize(); drawPreview(); updateTransport(); });
    global.addEventListener('pagehide', flushSave);
    global.addEventListener('beforeunload', flushSave);
    document.addEventListener('visibilitychange', () => { if (document.hidden) flushSave(); });

    /* 첫 손가락·키 입력에서 오디오 컨텍스트를 깨운다 — 음성 변조·노이즈 감소·AudioBuffer 페이드로
       WebAudio 경로를 쓰는 소리는 컨텍스트가 suspended 면 나지 않는다(iOS 자동재생 정책).
       resume() 은 제스처 안에서 불러야 확실히 먹으므로 재생·스크럽 버튼에서도 함께 부른다.
       v55: 깨울 필요가 없을 때는 아무 일도 하지 않는다. v54 는 컨텍스트가 이미 running 이어도
       터치·키 입력마다 player.sync(false) + requestDraw() 를 돌려, 타임라인을 만지거나 스크롤할
       때마다 무거운 동기화·프리뷰 다시 그리기가 끼어들어 v50 보다 뚝뚝 끊겼다.
       실제로 suspended → running 으로 깨어났을 때(또는 자동재생 차단 playBlocked)만 한 번 sync 한다. */
    const kickAudio = () => {
      const wasSuspended = audioAsleep();
      /* 자동재생 정책으로 막혔던 재생을 제스처가 생긴 지금 다시 시도한다 (이때만 sync) */
      if (app.player && app.player.playing && app.player.playBlocked) {
        try { app.player.sync(false); } catch (e) { /* ignore */ }
      }
      /* 이미 돌고 있으면 깨울 것도, 다시 그릴 것도 없다 — 여기서 끝낸다 */
      if (!wasSuspended) return null;
      let ready = null;
      try {
        if (SE.audio && SE.audio.ensureRunning) ready = SE.audio.ensureRunning();
        else {
          const c = audioCtx();
          if (c && c.state === 'suspended' && c.resume) ready = c.resume();
        }
      } catch (e) { /* ignore */ }
      /* 실제로 running 이 된 뒤 한 번만 — TrackMixer·BgmController 가 그 프레임에
         <audio> 요소 경로에서 AudioBuffer + GainNode 경로로 갈아탄다(v54) */
      const resync = () => {
        const c = audioCtx();
        if (c && c.state !== 'running') return;
        try { if (app.player) app.player.sync(false); } catch (e) { /* ignore */ }
        requestDraw();
      };
      if (ready && ready.then) return ready.then(resync).catch(() => null);
      resync();
      return ready;
    };
    document.addEventListener('pointerdown', kickAudio, true);
    document.addEventListener('keydown', kickAudio, true);
    app.kickAudio = kickAudio;


    const qEngine = X.applyEngineQueryParam();
    const fresh = takeNewQueryParam();

    syncCanvas();
    app.timeline.render();
    drawPreview();
    updateTransport();
    refreshToolbar();
    setProgress(0);

    restoreSession({ fresh }).then((res) => {
      app.sessionReady = true;
      app.ready = true;
      syncCanvas();
      app.player.seek(0);
      app.timeline.render();
      drawPreview();
      updateTransport();
      refreshToolbar();
      refreshUndo();
      /* 저장소에서 연 프로젝트는 그 자체로 저장된 상태다 */
      if (res.source === 'project' && SE.storage && SE.storage.markClean) SE.storage.markClean(res.savedAt);
      else if (res.project) markDirty();
      else refreshSaveChip();
      if (res.engine) toast('저장된 렌더 엔진 주소를 복원했습니다.', '', 3000);
      if (qEngine.changed) toast('?engine= 주소를 저장했습니다: ' + qEngine.url, 'ok', 4000);
      if (res.created) toast('새 편집을 시작합니다.', '', 2400);
      if (res.project) toast('이전 작업을 복원했습니다 · 클립·자막·BGM 이 그대로 이어집니다.', 'ok', 3600);
      if (SE.storage) {
        SE.storage.listProjects().then((items) => syncProjectBadge(items)).catch(() => {});
      }
      refreshEngine(false);
    }).catch(() => {
      app.sessionReady = true;
      app.ready = true;
      refreshEngine(false);
    });

    engineTimer = setInterval(() => { if (!document.hidden && !app.exporting) refreshEngine(false); }, 25000);

    global.__shorts = app;
  }

  SE.ui = {
    app, init, toast, commit, touch, drawPreview, requestDraw, refreshToolbar, refreshSheet,
    addFiles, splitAtTime, splitAtPlayhead, rippleTrimStart, rippleTrimEnd, selectClipAtPlayhead,
    toggleMuteSelection, applyDefaultTransition, copySelection, pasteClipboard, toggleFullscreen,
    openShortcutsModal, closeShortcutsModal, toggleShortcutsModal, handleShortcutAction,
    deleteSelection, moveClip, duplicateClip, addSubtitleAtPlayhead,
    setBgmFile, clearBgm, setAspect, openClipSheet, openSubSheet, openAudioSheet, openAspectSheet,
    openExportSheet, openTransitionSheet, openAudioDissolveSheet, setAudioDissolve, closeSheet, runExport, runExtractAudio,
    refreshEngine, openEngineSettings, closeEngineSettings, probeEngineInput, saveEngineInput,
    resetEngineInput, setEngineModeUi, saveEngineRemote, toggleEngineFallback, syncEngineControls,
    openMediaImport, closeMediaImport, restoreSession, clearSavedState, applyProject, markDirty, flushSave,
    mediaSaveFailed, openStorageSheet: () => openSheet('storage'), openCaptionList, refreshSaveChip,
    /* 저장 상태 시트 — 이 프로젝트 캐시 비우기(편집본 유지) · 진단용 */
    clearProjectCache: () => clearProjectCache(), projectCache: () => refreshStorageCache(),
    /* 캡컷식 순서 지정 대기열 대신 — 고르면 바로 타임라인 */
    importFiles, startSample: () => (importUi ? importUi.startSample() : 0), openRelink: (refs) => openRelinkSheet(refs), missingMedia,
    /* 폴더·JSON+영상 자동 연결 (테스트·진단용) */
    openFilesAsProject: (files) => (importUi ? importUi.openFilesAsProject(files) : null),
    openFolder: () => (importUi ? importUi.openFolder() : null),
    relinkState: () => (importUi && importUi.relinkState ? importUi.relinkState() : { refs: [], busy: false }),
    handleDropped,
    select, selectedClip, activeClip, updateTransport,
    /* 분할 직후 맥락 '삭제' 버튼 상태 — 테스트·진단용 */
    showSplitDelete, splitDeleteVisible: () => { const b = $('btnSplitDelete'); return !!(b && !b.hidden); },
    /* 프리뷰 포인터 상태 — 테스트·진단용 (손가락 수·핀치 여부·진행 중인 제스처) */
    bindPreview,
    previewGestureState: () => ({
      pointers: pvPointers.size,
      pinching: !!pvPinch,
      gesture: app.gesture ? app.gesture.kind : null,
      pinchMoved: pvPinch ? !!pvPinch.moved : false,
    }),
    addPipFiles, addPipFile, addSfx, openPipSheet, openSfxSheet, previewSfx,
    freezeFrame, setSpeedCurve, applyReverse, addKeyframe, keyframeSlot, getPipSource,
    toggleKeyframeAtPlayhead, refreshKeyframeBtn, keyframeTarget, toggleFade,
    runAutoCaptions, bgStatusText,
    /* 프로젝트 보관함 (멀티 프로젝트) */
    openProjects, closeProjects, renderProjects, newProject, switchProjectTo,
    handleProjectAction, loadActiveProjectFromStorage, projectsOpen: () => projectsOpen(),
    /* AI 자동 편집 — 무음 구간 자동 컷 */
    openAutoCutSheet, runAutoCut, detectSilences, applySilenceCandidates, previewSilence, stopSilencePreview,
    autoCutState: () => ({ ...autoCut, targets: acTargets(autoCut.scope).map(c => c.id) }),
    autoCutCandidates: () => autoCut.candidates.map(c => ({ ...c })),
    /* v3 트랙 */
    toggleTrack, addTrack, removeTrack, moveItemToTrack, splitItemAtTime,
    openAudioItemSheet, openSunoSheet, insertSunoAudio, findLayer, layerTrackOf, selectedAudioItem,
    /* v63 — 모션 카드 · Motion.md 시트 */
    openSheet, openMotionSheet: () => openSheet('motion'),
    beginAddToTrack, addTrackMediaFiles,
    /* 오디오 분리 (J·L 컷) */
    detachClipAudio, detachInfoFor,
  };
})(window);
