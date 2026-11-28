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

  const app = {
    project: S.createProject(),
    selection: { kind: null, id: null },
    player: null,
    bgm: null,
    timeline: null,
    engine: { ok: false, info: null },
    exporting: false,
    abortCtrl: null,
    ready: false,
    restoring: false,
    sessionReady: false,
    sheet: null,
    gesture: null,
  };

  let drawPending = false;
  let saveSuspended = false;
  let engineTimer = null;

  /* ---------------------------------------------------------------- 공통 */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function toast(message, kind, ms) {
    const wrap = $('toastWrap');
    if (!wrap) return;
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = message;
    wrap.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity .25s';
      setTimeout(() => el.remove(), 260);
    }, ms || 3200);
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

  function getSource(clip) {
    const item = SE.library.get(clip && clip.mediaId);
    if (!item) return null;
    return clip.kind === 'image' ? item.image : item.video;
  }

  function selectedClip() {
    if (app.selection.kind !== 'clip') return null;
    return (app.project.clips || []).find(c => c.id === app.selection.id) || null;
  }
  function activeClip() {
    return selectedClip() || clipAt(app.player ? app.player.currentTime() : 0);
  }
  function selectedSub() {
    if (app.selection.kind !== 'sub') return null;
    return (app.project.subtitles || []).find(s => s.id === app.selection.id) || null;
  }
  function select(kind, id) {
    app.selection = { kind: kind || null, id: id || null };
    requestDraw();
    refreshToolbar();
    if (app.timeline) app.timeline.render();
  }

  /* ---------------------------------------------------------------- 저장 */
  function markDirty() {
    if (!app.sessionReady || saveSuspended || app.restoring || !SE.storage) return;
    SE.storage.saveProjectSoon(() => app.project);
  }
  function flushSave() {
    if (!app.sessionReady || saveSuspended || app.restoring || !SE.storage) return;
    SE.storage.flushProject(() => app.project);
  }

  /* ---------------------------------------------------------------- 그리기 */
  function syncCanvas() {
    const canvas = $('preview');
    const w = app.project.output.width || 1080;
    const h = app.project.output.height || 1920;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    canvas.setAttribute('aria-label', `${app.project.aspect || '사용자 지정'} 미리보기`);
    syncAspectChips();
  }

  function syncAspectChips() {
    const cur = app.project.aspect || S.aspectByRatio(app.project.output.width, app.project.output.height);
    document.querySelectorAll('[data-aspect]').forEach(btn => {
      const on = btn.dataset.aspect === cur;
      btn.classList.toggle('sel', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function requestDraw() {
    if (drawPending) return;
    drawPending = true;
    requestAnimationFrame(() => { drawPending = false; drawPreview(); });
  }

  function drawPreview() {
    const canvas = $('preview');
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { alpha: false });
    const t = app.player ? app.player.currentTime() : 0;
    R.drawFrame(ctx, app.project, t, {
      getSource,
      guides: $('safeZone') ? $('safeZone').checked : false,
    });
    updateOverlay();
  }

  /* 선택한 자막의 점선 박스 + 중앙 스냅 가이드 (캔버스 위 좌표 → 화면 좌표) */
  function updateOverlay() {
    const pvSel = $('pvSel');
    const pvGuide = $('pvGuide');
    if (!pvSel || !pvGuide) return;
    const canvas = $('preview');
    const wrap = $('previewWrap');
    const sub = selectedSub();
    let show = false;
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
    }
    pvSel.hidden = !show;

    const guideOn = !!(app.gesture && app.gesture.snapX && show);
    pvGuide.hidden = !guideOn;
    if (guideOn) {
      const cr = canvas.getBoundingClientRect();
      const wr = wrap.getBoundingClientRect();
      pvGuide.style.left = (cr.left - wr.left + cr.width / 2) + 'px';
    }
    const drop = $('dropHint');
    if (drop) drop.hidden = (app.project.clips || []).length > 0;
  }

  function updateTransport() {
    if (!app.player) return;
    const t = app.player.currentTime();
    const total = S.duration(app.project);
    $('timeCur').textContent = S.fmtTime(t, true);
    $('timeTotal').textContent = S.fmtTime(total, true);
    if ($('dockTotal')) $('dockTotal').textContent = S.fmtTime(total, true);
    const tl = S.timeline(app.project);
    const idx = (S.mapOutputTime(app.project, Math.min(t, Math.max(0, total - 0.001))).index || 0) + 1;
    $('clipChip').textContent = `클립 ${tl.items.length ? Math.min(idx, tl.items.length) : 0}/${tl.items.length}`;
    const playing = app.player.playing;
    const playBtn = $('btnPlay');
    playBtn.innerHTML = SE.icons.icon(playing ? 'pause' : 'play', 'play-ico', 15);
    playBtn.setAttribute('aria-label', playing ? '일시정지' : '재생');
    playBtn.setAttribute('aria-pressed', playing ? 'true' : 'false');
    if (app.timeline) app.timeline.updatePlayhead();
  }

  function touch() {
    markDirty();
    requestDraw();
    updateTransport();
  }

  function commit() {
    markDirty();
    requestDraw();
    updateTransport();
    refreshToolbar();
    refreshUndo();
    refreshSheet();
    if (app.timeline) app.timeline.render();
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
    return (app.project.clips || []).filter(c => !c.mediaId || !SE.library.get(c.mediaId));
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

  async function addFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const videoFiles = [];
    let bgmCount = 0;
    for (const file of files) {
      const kind = SE.media.kindOf(file);
      if (kind === 'audio') { await setBgmFile(file); bgmCount += 1; continue; }
      videoFiles.push(file);
    }
    if (!videoFiles.length) { if (bgmCount) commit(); return; }

    /* 프로젝트를 먼저 열고 영상을 나중에 고른 경우: 비어 있는 클립에 그대로 연결 */
    if (videoFiles.length === 1 && unboundClips().length) {
      try {
        const item = await SE.library.add(videoFiles[0]);
        if (item.error) { toast('미디어를 열지 못했습니다: ' + item.error, 'err', 4500); return; }
        SE.history.before('영상 연결');
        const n = bindMediaToUnbound(item);
        S.prepareSubtitles(app.project);
        commit();
        toast(`프로젝트의 빈 클립 ${n}개에 영상을 연결했습니다.`, 'ok');
        return;
      } catch (err) {
        toast('미디어를 열지 못했습니다: ' + err.message, 'err', 4500);
        return;
      }
    }

    SE.history.before('클립 추가');
    let added = 0;
    for (const file of videoFiles) {
      try {
        const item = await SE.library.add(file);
        if (item.error) { toast(`'${file.name}' 을(를) 열지 못했습니다: ${item.error}`, 'err', 4500); continue; }
        const clip = makeClip(item);
        app.project.clips.push(clip);
        app.selection = { kind: 'clip', id: clip.id };
        added += 1;
      } catch (err) {
        toast(`'${file.name}' 을(를) 열지 못했습니다: ${err.message}`, 'err', 4500);
      }
    }
    if (added) {
      app.player.seek(S.clipStart(app.project, app.selection.id) + 0.01);
      commit();
      toast(added === 1 ? '클립을 추가했습니다.' : `클립 ${added}개를 추가했습니다.`, 'ok');
    }
  }

  /* ---------------------------------------------------------------- 편집 명령 */
  function splitAtPlayhead() {
    const t = app.player.currentTime();
    const map = S.mapOutputTime(app.project, t);
    const clip = map.clip;
    if (!clip) { toast('플레이헤드 위치에 클립이 없습니다.', 'err'); return false; }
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
    let second;
    if (clip.kind === 'image') {
      const dur = it.dur;
      second = S.normalizeClip({ ...S.toJSON(app.project).clips[idx], id: null, start: 0, end: dur - local });
      first.start = 0;
      first.end = S.round(local, 3);
    } else {
      const cut = S.round(clip.start + local * (clip.speed || 1), 3);
      second = S.normalizeClip({ ...S.toJSON(app.project).clips[idx], id: null, start: cut, end: clip.end });
      first.end = cut;
    }
    /* 원래 전환은 뒤쪽 클립이 이어받는다 */
    second.transition = { ...(clip.transition || S.DEFAULT_TRANSITION) };
    clip.transition = { type: 'none', duration: S.DEFAULT_TRANSITION.duration };
    app.project.clips.splice(idx + 1, 0, second);
    app.selection = { kind: 'clip', id: second.id };
    commit();
    toast('플레이헤드 위치에서 클립을 나눴습니다.', 'ok');
    return true;
  }

  function deleteSelection() {
    const sel = app.selection;
    if (sel.kind === 'clip') {
      const i = app.project.clips.findIndex(c => c.id === sel.id);
      if (i < 0) return;
      SE.history.before('클립 삭제');
      app.project.clips.splice(i, 1);
      const last = app.project.clips[app.project.clips.length - 1];
      if (last) last.transition = { type: 'none', duration: S.DEFAULT_TRANSITION.duration };
      app.selection = { kind: null, id: null };
      if (!app.project.clips.length) app.player.seek(0);
      S.prepareSubtitles(app.project);
      commit();
      toast('클립을 삭제했습니다. (원본 파일은 기기에 남아 있습니다)');
      return;
    }
    if (sel.kind === 'sub') {
      const i = app.project.subtitles.findIndex(s => s.id === sel.id);
      if (i < 0) return;
      SE.history.before('자막 삭제');
      app.project.subtitles.splice(i, 1);
      app.selection = { kind: null, id: null };
      commit();
      toast('자막을 삭제했습니다.');
      return;
    }
    if (sel.kind === 'bgm') {
      clearBgm();
      return;
    }
    toast('삭제할 항목을 먼저 선택하세요.', 'err');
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
    app.project.clips.splice(i, 1);
    app.project.clips.splice(j, 0, clip);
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
    app.project.clips.splice(i + 1, 0, copy);
    app.selection = { kind: 'clip', id: copy.id };
    commit();
    toast('클립을 복제했습니다.', 'ok');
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
      const item = await SE.library.add(file);
      if (item.error) { toast('오디오를 열지 못했습니다: ' + item.error, 'err'); return; }
      SE.history.before(opts.silent ? 'BGM 복원' : 'BGM 추가');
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
      if (!opts.silent) toast('BGM 을 추가했습니다: ' + item.name, 'ok');
    } catch (err) {
      toast('오디오를 열지 못했습니다: ' + err.message, 'err', 4500);
    }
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
  function openSheet(kind, id, focus) {
    app.sheet = { kind, id: id || null, focus: focus || '' };
    $('sheetLayer').hidden = false;
    renderSheet();
    if (focus) {
      const node = document.getElementById('sec-' + focus);
      if (node && node.scrollIntoView) setTimeout(() => node.scrollIntoView({ block: 'nearest' }), 30);
    }
  }
  function closeSheet() {
    app.sheet = null;
    $('sheetLayer').hidden = true;
    $('sheetBody').innerHTML = '';
  }
  function refreshSheet() {
    if (app.sheet) renderSheet();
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
  }

  function openClipSheet(id, focus) {
    const clip = (app.project.clips || []).find(c => c.id === id) || selectedClip() || activeClip();
    if (!clip) { toast('클립을 먼저 선택하세요.', 'err'); return; }
    app.selection = { kind: 'clip', id: clip.id };
    refreshToolbar();
    openSheet('clip', clip.id, focus);
  }
  function openSubSheet(id) {
    const sub = (app.project.subtitles || []).find(s => s.id === id) || selectedSub();
    if (!sub) return;
    app.selection = { kind: 'sub', id: sub.id };
    if (sub.start > app.player.currentTime() || sub.end < app.player.currentTime()) app.player.seek(sub.start + 0.01);
    refreshToolbar();
    requestDraw();
    openSheet('sub', sub.id);
  }
  function openAudioSheet() { openSheet('audio'); }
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
  function renderClipSheet(id) {
    const p = app.project;
    const idx = p.clips.findIndex(c => c.id === id);
    if (idx < 0) { closeSheet(); return; }
    const c = p.clips[idx];
    const item = SE.library.get(c.mediaId);
    const f = c.filter || S.DEFAULT_FILTER;
    $('sheetTitle').textContent = `클립 ${idx + 1} · ${c.kind === 'image' ? '사진' : '영상'}`;
    $('sheetBody').innerHTML = `
      <div class="sheet-note">${esc(c.name || '이름 없음')}<br>
        원본 ${c.width || '?'}×${c.height || '?'} · 소스 ${c.start.toFixed(1)}~${c.end.toFixed(1)}초 · 타임라인 <b>${S.clipDuration(c).toFixed(2)}초</b>
        ${item ? '' : ' · <b style="color:#ff9db5">미디어를 다시 열 수 없습니다</b>'}</div>

      <div class="section">
        <p class="section-title">속도</p>
        <div class="chip-row">
          ${S.SPEEDS.map(v => `<button class="chip-btn${Math.abs(c.speed - v) < 0.001 ? ' sel' : ''}" data-speed="${v}" type="button">${v}×</button>`).join('')}
        </div>
        <p class="hint">배속을 바꾸면 클립 길이와 소리 속도가 함께 바뀝니다.</p>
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
          <input type="range" id="clipVol" min="0" max="100" step="1" value="${Math.round(c.volume * 100)}">
        </div>
        <label class="switch"><input type="checkbox" id="clipMute" ${c.muted ? 'checked' : ''}><span>이 클립 음소거</span></label>
      </div>

      <div class="section" id="sec-frame">
        <p class="section-title">화면 맞춤</p>
        <div class="row between">
          <span class="hint" style="margin:0">줌 ${(c.crop.zoom).toFixed(2)}× · 위치 ${c.crop.panX.toFixed(2)}, ${c.crop.panY.toFixed(2)}</span>
          <button class="btn ghost tiny" id="btnResetCrop" type="button">중앙 초기화</button>
        </div>
        <p class="hint">프리뷰에서 클립을 직접 끌어 옮기고, 휠/핀치로 확대할 수 있습니다.</p>
      </div>

      <div class="section">
        <p class="section-title">클립 관리</p>
        <div class="row wrap">
          <button class="btn small" id="btnClipPrev" type="button">${SE.icons.icon('chevron-left', '', 14)}<span>앞으로</span></button>
          <button class="btn small" id="btnClipNext" type="button"><span>뒤로</span>${SE.icons.icon('chevron-right', '', 14)}</button>
          <button class="btn small" id="btnClipDup" type="button">${SE.icons.icon('copy', '', 14)}<span>복제</span></button>
          <button class="btn danger small" id="btnClipDel" type="button">${SE.icons.icon('trash', '', 14)}<span>삭제</span></button>
        </div>
      </div>`;

    $('sheetBody').querySelectorAll('[data-speed]').forEach(btn => {
      btn.addEventListener('click', () => {
        SE.history.before('속도');
        c.speed = S.num(btn.dataset.speed, 1);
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
      c.volume = S.clamp(v / 100, 0, 1);
      $('clipVolVal').textContent = Math.round(c.volume * 100) + '%';
    });
    $('clipMute').addEventListener('change', (e) => {
      SE.history.before('음소거');
      c.muted = e.target.checked;
      commit();
    });
    $('btnResetCrop').addEventListener('click', () => {
      SE.history.before('화면 맞춤');
      c.crop = { zoom: 1, panX: 0, panY: 0 };
      commit();
      renderClipSheet(c.id);
    });
    $('btnClipPrev').addEventListener('click', () => { moveClip(-1); renderClipSheet(c.id); });
    $('btnClipNext').addEventListener('click', () => { moveClip(1); renderClipSheet(c.id); });
    $('btnClipDup').addEventListener('click', () => { duplicateClip(); closeSheet(); });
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
      <div class="section">
        <p class="section-title">모양</p>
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
    ta.addEventListener('blur', () => { SE.history.end(); commit(); });
    ta.addEventListener('change', () => { SE.history.end(); commit(); });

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
    $('subColor').addEventListener('input', (e) => { SE.history.begin('자막 색'); sub.color = e.target.value; touch(); });
    $('subColor').addEventListener('change', () => { SE.history.end(); commit(); });
    $('subBg').addEventListener('change', (e) => {
      SE.history.before('자막 배경'); sub.background = e.target.value; commit(); renderSubSheet(sub.id);
    });
    $('subBgColor').addEventListener('input', (e) => { SE.history.begin('자막 배경색'); sub.bgColor = e.target.value; touch(); });
    $('subBgColor').addEventListener('change', () => { SE.history.end(); commit(); });
    liveRange($('subBgOpacity'), '자막 배경', (v) => { sub.bgOpacity = S.clamp(v / 100, 0, 1); });
    $('subBold').addEventListener('change', (e) => {
      SE.history.before('자막 굵기'); sub.bold = e.target.checked; commit();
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
  function renderAudioSheet() {
    const p = app.project;
    const bgm = p.bgm || S.DEFAULT_BGM;
    const item = bgm.mediaId ? SE.library.get(bgm.mediaId) : null;
    $('sheetTitle').textContent = '오디오 · BGM';
    $('sheetBody').innerHTML = `
      <div class="section">
        <p class="section-title">원본 클립 소리</p>
        <div class="field">
          <div class="field-head"><label for="masterVol">전체 볼륨</label><output id="masterVolVal">${Math.round(p.audio.volume * 100)}%</output></div>
          <input type="range" id="masterVol" min="0" max="100" step="1" value="${Math.round(p.audio.volume * 100)}">
        </div>
        <label class="switch"><input type="checkbox" id="masterMute" ${p.audio.muted ? 'checked' : ''}><span>원본 소리 모두 음소거</span></label>
      </div>

      <div class="section">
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
        <p class="hint">타임라인 오디오 트랙에서 BGM 블록을 끌어 위치를 옮기고, 양끝을 끌어 쓸 구간을 정합니다.</p>
      </div>

      <div class="section">
        <p class="section-title">오디오만 추출</p>
        <div class="row wrap">
          <button class="btn small" id="btnExtractWeb" type="button">WAV (웹)</button>
          <button class="btn small" id="btnExtractLocal" type="button">M4A (FFmpeg)</button>
        </div>
        <p class="hint">선택한 클립(없으면 첫 클립)의 구간을 오디오 파일로 저장합니다.</p>
      </div>`;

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
    $('bgmLoop').addEventListener('change', (e) => {
      SE.history.before('BGM 반복'); p.bgm.loop = e.target.checked; commit();
    });
    $('btnExtractWeb').addEventListener('click', () => runExtractAudio('web'));
    $('btnExtractLocal').addEventListener('click', () => runExtractAudio('local'));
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
      <p class="hint">페이드는 검정을 거쳐 넘어가고, 디졸브는 겹쳐지며, 와이프는 오른쪽에서 밀려옵니다. 두 클립 길이의 절반을 넘지 않게 자동으로 줄어듭니다.</p>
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

  /* ---------- 내보내기 시트 ---------- */
  function renderExportSheet() {
    const total = S.duration(app.project);
    const eng = app.engine;
    $('sheetTitle').textContent = '내보내기';
    $('sheetBody').innerHTML = `
      <div class="sheet-note">
        결과 ${app.project.output.width}×${app.project.output.height} (${app.project.aspect}) · ${S.fmtTime(total, true)} · 클립 ${app.project.clips.length}개 · 자막 ${app.project.subtitles.length}개
        ${app.project.bgm.mediaId ? ' · BGM 포함' : ''}<br>
        엔진: <b>${eng.ok ? '연결됨' : '미연결'}</b> — ${esc(X.engineBase())}
      </div>
      <div class="section">
        <button class="btn primary block" id="btnDoLocal" type="button" style="margin-bottom:8px">${SE.icons.icon('bolt', '', 15)}<span>FFmpeg 고화질 MP4</span></button>
        <button class="btn block" id="btnDoBrowser" type="button" style="margin-bottom:8px">${SE.icons.icon('globe', '', 15)}<span>브라우저에서 내보내기 (실시간)</span></button>
        <p class="hint">원격 엔진에는 <b>바뀐 미디어만</b> 4MB 청크로 병렬 업로드하고, 이미 올린 파일은 해시로 확인해 건너뜁니다.</p>
      </div>
      <div class="section">
        <p class="section-title">프로젝트 파일</p>
        <div class="row wrap">
          <button class="btn ghost small" id="btnSaveJson" type="button">project.json 저장</button>
          <button class="btn ghost small" id="btnOpenJson" type="button">프로젝트 열기</button>
        </div>
      </div>
      <div class="section">
        <p class="section-title">기기 저장</p>
        <button class="btn ghost small" id="btnClearSaved" type="button">저장된 작업 초기화</button>
        <p class="hint">영상·편집 내용은 이 브라우저(IndexedDB)에 자동 저장됩니다. 위 버튼은 이 기기의 저장본만 지웁니다.</p>
      </div>`;
    $('btnDoLocal').addEventListener('click', () => runExport('local'));
    $('btnDoBrowser').addEventListener('click', () => runExport('browser'));
    $('btnSaveJson').addEventListener('click', () => {
      if (!app.project.clips.length) { toast('먼저 미디어를 추가하세요.', 'err'); return; }
      X.saveProject(app.project);
      toast('project.json 을 저장했습니다.', 'ok');
    });
    $('btnOpenJson').addEventListener('click', () => $('fileProject').click());
    $('btnClearSaved').addEventListener('click', () => clearSavedState());
  }

  /* ---------------------------------------------------------------- 툴바 */
  function refreshToolbar() {
    const hasClips = (app.project.clips || []).length > 0;
    const clip = selectedClip();
    const i = clip ? app.project.clips.indexOf(clip) : -1;
    const set = (cmd, disabled) => {
      const b = document.querySelector(`.ctx-btn[data-cmd="${cmd}"]`);
      if (b) b.disabled = !!disabled;
    };
    set('media', false);
    set('split', !hasClips);
    set('speed', !(clip || activeClip()));
    set('subtitle', !hasClips);
    set('audio', false);
    set('ratio', false);
    set('delete', !app.selection.kind);
    set('filter', !(clip || activeClip()));
    set('left', !clip || i <= 0);
    set('right', !clip || i < 0 || i >= app.project.clips.length - 1);
    set('duplicate', !clip);
  }

  function refreshUndo() {
    const h = SE.history;
    if ($('btnUndo')) $('btnUndo').disabled = !h.canUndo();
    if ($('btnRedo')) $('btnRedo').disabled = !h.canRedo();
  }

  function runCommand(cmd) {
    switch (cmd) {
      case 'media': $('fileMedia').click(); break;
      case 'split': splitAtPlayhead(); break;
      case 'speed': openClipSheet((activeClip() || {}).id); break;
      case 'subtitle': addSubtitleAtPlayhead(); break;
      case 'audio': openAudioSheet(); break;
      case 'ratio': openAspectSheet(); break;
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

  function startGesture(e, data) {
    app.gesture = data;
    data.startX = e.clientX;
    data.startY = e.clientY;
    data.rect = $('preview').getBoundingClientRect();
    const move = (ev) => onGestureMove(ev);
    const up = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      onGestureEnd();
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
  }

  function onGestureMove(e) {
    const g = app.gesture;
    if (!g) return;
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
    if (g.kind === 'pan') {
      const clip = g.clip;
      const item = SE.library.get(clip.mediaId);
      if (!item) return;
      const c = R.computeCrop(item.width, item.height, canvas.width, canvas.height, clip.crop.zoom, clip.crop.panX, clip.crop.panY);
      const overX = c.dw - canvas.width;
      const overY = c.dh - canvas.height;
      if (overX > 2) clip.crop.panX = S.clamp(g.origPanX + (dx * 2) / overX, -1, 1);
      if (overY > 2) clip.crop.panY = S.clamp(g.origPanY + (dy * 2) / overY, -1, 1);
      touch();
    }
  }

  function onGestureEnd() {
    const g = app.gesture;
    app.gesture = null;
    if (!g) return;
    if (g.moved) { SE.history.end(); commit(); }
    else {
      SE.history.abort();
      /* 움직이지 않고 탭만 했다면: 자막은 바로 편집 시트를 연다 */
      if (g.kind === 'sub') { $('pvGuide').hidden = true; openSubSheet(g.sub.id); return; }
    }
    if ($('pvGuide')) $('pvGuide').hidden = true;
    requestDraw();
  }

  function bindPreview() {
    const canvas = $('preview');
    const wrap = $('previewWrap');
    const pointers = new Map();
    let pinch = null;

    canvas.addEventListener('pointerdown', (e) => {
      if (app.exporting) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2) {
        const [a, b] = Array.from(pointers.values());
        pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y), zoom: (selectedClip() || {}).crop ? selectedClip().crop.zoom : 1 };
        return;
      }
      if (pointers.size > 2) return;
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
      const clip = clipAt(app.player.currentTime());
      if (!clip) return;
      if (app.selection.kind !== 'clip' || app.selection.id !== clip.id) select('clip', clip.id);
      SE.history.begin('화면 이동');
      startGesture(e, { kind: 'pan', clip, origPanX: clip.crop.panX, origPanY: clip.crop.panY });
    });

    canvas.addEventListener('pointerup', (e) => {
      pointers.delete(e.pointerId);
      if (pointers.size < 2) pinch = null;
    });
    canvas.addEventListener('pointercancel', (e) => { pointers.delete(e.pointerId); pinch = null; });

    canvas.addEventListener('pointermove', (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2 && pinch) {
        const [a, b] = Array.from(pointers.values());
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        const clip = selectedClip();
        if (clip && pinch.dist > 4) {
          clip.crop.zoom = S.clamp(pinch.zoom * (dist / pinch.dist), 1, 4);
          touch();
        }
      }
    });

    canvas.addEventListener('wheel', (e) => {
      const clip = selectedClip();
      if (!clip) return;
      e.preventDefault();
      SE.history.begin('확대');
      const factor = Math.exp(-e.deltaY * 0.0015);
      clip.crop.zoom = S.clamp((clip.crop.zoom || 1) * factor, 1, 4);
      touch();
      SE.history.end();
    }, { passive: false });

    wrap.addEventListener('dragover', (e) => { e.preventDefault(); $('dropHint').classList.add('drag'); });
    wrap.addEventListener('dragleave', () => $('dropHint').classList.remove('drag'));
    wrap.addEventListener('drop', (e) => {
      e.preventDefault();
      $('dropHint').classList.remove('drag');
      if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files);
    });
    $('dropHint').addEventListener('click', () => $('fileMedia').click());
  }

  /* ---------------------------------------------------------------- 내보내기 실행 */
  function openModal(title, status) {
    $('renderModal').hidden = false;
    $('renderModalTitle').textContent = title;
    $('renderModalStatus').textContent = status;
    setProgress(0);
    $('btnCancelExport').disabled = false;
  }
  function closeModal() { $('renderModal').hidden = true; setProgress(0); }
  function setBusy(busy) {
    app.exporting = busy;
    ['btnExport', 'btnAddClip'].forEach(id => { if ($(id)) $(id).disabled = busy; });
    if (busy) {
      if ($('btnUndo')) $('btnUndo').disabled = true;
      if ($('btnRedo')) $('btnRedo').disabled = true;
    }
    document.querySelectorAll('.ctx-btn').forEach(b => { b.disabled = busy || b.disabled; });
    if (!busy) { refreshToolbar(); refreshUndo(); }
  }

  async function runExport(kind) {
    if (app.exporting) return;
    if (!(app.project.clips || []).length) { toast('먼저 미디어를 추가하세요.', 'err'); return; }
    const files = app.project.clips.map(c => ({ mediaId: c.mediaId, file: (SE.library.get(c.mediaId) || {}).file, name: c.name }));
    const bgmItem = app.project.bgm.mediaId ? SE.library.get(app.project.bgm.mediaId) : null;

    if (kind === 'local') {
      if (files.some(f => !f.file)) { toast('원본 파일이 없는 클립이 있습니다. 미디어를 다시 추가해 주세요.', 'err', 4800); return; }
      if (!app.engine.ok) {
        const eng = await refreshEngine(true);
        if (!eng.ok) { toast('FFmpeg 엔진에 연결할 수 없습니다. 엔진 배지에서 주소를 확인하세요.', 'err', 5000); return; }
      }
      if (files.some(f => !f.file)) { toast('업로드할 파일이 없습니다.', 'err'); return; }
    }

    app.abortCtrl = new AbortController();
    setBusy(true);
    closeSheet();
    openModal(kind === 'local' ? 'FFmpeg 고화질 렌더' : '브라우저 내보내기',
      kind === 'local' ? '미디어 캐시 확인 · 병렬 업로드 준비 중…' : '실시간 녹화로 진행됩니다 (길이만큼 걸립니다)');

    try {
      const onProgress = (p, info) => {
        setProgress(p);
        const pct = Math.round((p || 0) * 100);
        if (info && info.phase === 'upload') {
          const mb = ((info.bytes || 0) / 1048576).toFixed(1);
          const totalMb = ((info.total || 0) / 1048576).toFixed(1);
          $('renderModalStatus').textContent =
            `업로드 ${pct}% · ${mb}/${totalMb}MB${info.speed ? ' · ' + info.speed : ''}${info.cached ? ` · 캐시 재사용 ${info.cached}개` : ''}`;
        } else if (info && info.cached) {
          $('renderModalStatus').textContent = `캐시 재사용 ${info.cached}개 · 렌더링 중… ${pct}%`;
        } else {
          $('renderModalStatus').textContent = (kind === 'local' ? '렌더링 중… ' : '녹화 중… ') + pct + '%';
        }
      };

      let result;
      if (kind === 'local') {
        result = await X.renderLocal({
          files, project: app.project, onProgress, signal: app.abortCtrl.signal,
          bgmFile: bgmItem ? bgmItem.file : null,
        });
      } else {
        app.player.pause();
        result = await X.exportBrowser({ project: app.project, player: app.player, onProgress, signal: app.abortCtrl.signal });
        app.player.seek(0);
      }
      setProgress(1);
      X.downloadBlob(result.blob, result.filename);
      const up = X.lastUpload ? X.lastUpload() : null;
      const cacheNote = up && up.cached ? ` (캐시 재사용 ${up.cached}개)` : '';
      $('renderModalStatus').textContent = `완료 · ${result.filename} (${(result.blob.size / 1048576).toFixed(2)}MB)${cacheNote}`;
      toast(`내보내기 완료: ${result.filename}${cacheNote}`, 'ok', 4200);
      refreshExportCacheInfo();
      setTimeout(closeModal, 1100);
    } catch (err) {
      const aborted = err && err.name === 'AbortError';
      toast(aborted ? '내보내기를 취소했습니다.' : '오류: ' + err.message, aborted ? '' : 'err', 5200);
      closeModal();
      if (!aborted && kind === 'local') refreshEngine(false);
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
  function engineSummary(res, url) {
    if (res && res.ok) {
      const info = res.info || {};
      const raw = info.ffmpegVersion || '';
      const m = raw.match(/(\d+\.\d+(?:\.\d+)?)/);
      const ver = m ? 'ffmpeg ' + m[1] : (raw ? raw.slice(0, 24) : 'ffmpeg');
      const up = info.upload ? ' · 청크 캐시' : '';
      return { text: `연결됨 · ${url} · ${ver}${up}`, kind: 'ok' };
    }
    const why = (res && res.error) || '응답 없음';
    let hint = '';
    if (/loopback|address space|Failed to fetch|NetworkError/i.test(why) && /^https:/i.test(global.location.protocol)) {
      hint = ' — 공개 페이지에서 127.0.0.1 접근이 차단되었습니다. 서버가 함께 여는 http://127.0.0.1:4789/app/ 로 열거나, 엔진 설정에 원격 엔진 주소를 넣으세요.';
    }
    return { text: `연결 안 됨 · ${url} · ${why}${hint}`, kind: 'err' };
  }

  function setEngineStatus(text, kind) {
    const el = $('engineStatus');
    el.textContent = text;
    el.className = 'popover-status' + (kind ? ' ' + kind : '');
  }

  async function refreshEngine(showToast) {
    const badge = $('engineBadge');
    const base = X.engineBase();
    if (!badge) return { ok: false };
    badge.className = 'engine-badge';
    $('engineText').textContent = '엔진 확인 중…';
    const res = await X.checkEngine(undefined, base);
    app.engine = res;
    if (res.ok) {
      badge.className = 'engine-badge ok';
      $('engineText').textContent = 'FFmpeg';
      badge.title = `${base}\n${(res.info && res.info.ffmpegVersion) || 'ffmpeg'}\n폰트: ${res.info && res.info.font ? res.info.font.family : '?'}`;
      app.bgm.apply(app.project);
    } else {
      badge.className = 'engine-badge off';
      $('engineText').textContent = 'FFmpeg';
      badge.title = `${base}\n연결되지 않았습니다 (${res.error || '응답 없음'}).\n눌러서 주소를 바꿀 수 있습니다.`;
    }
    if (!$('enginePopover').hidden) {
      const s = engineSummary(res, base);
      setEngineStatus(s.text, s.kind);
    }
    if (showToast && res.ok) toast('FFmpeg 렌더 엔진에 연결되었습니다.', 'ok');
    if (showToast && !res.ok) toast('FFmpeg 엔진에 연결하지 못했습니다. 엔진 설정에서 주소를 확인하세요.', 'err', 4200);
    if (app.sheet && app.sheet.kind === 'export') renderExportSheet();
    return res;
  }

  function openEngineSettings() {
    $('engineUrl').value = X.engineBase();
    const s = engineSummary(app.engine, X.engineBase());
    setEngineStatus(app.engine && app.engine.info ? s.text : `현재 주소 · ${X.engineBase()}`, app.engine && app.engine.ok ? 'ok' : '');
    $('enginePopover').hidden = false;
    setTimeout(() => { try { $('engineUrl').focus(); $('engineUrl').select(); } catch (e) { /* ignore */ } }, 30);
  }
  function closeEngineSettings() { $('enginePopover').hidden = true; }

  async function probeEngineInput() {
    const url = X.normalizeEngineUrl($('engineUrl').value);
    $('engineUrl').value = url;
    setEngineStatus('확인 중… ' + url);
    const res = await X.checkEngine(2500, url);
    const s = engineSummary(res, url);
    setEngineStatus(s.text, s.kind);
    return res;
  }
  async function saveEngineInput() {
    const url = X.setEngineBase($('engineUrl').value);
    $('engineUrl').value = url;
    closeEngineSettings();
    toast('렌더 엔진 주소를 저장했습니다: ' + url, 'ok', 3600);
    return refreshEngine(false);
  }
  async function resetEngineInput() {
    const url = X.resetEngineBase();
    $('engineUrl').value = url;
    closeEngineSettings();
    toast('기본 주소로 되돌렸습니다: ' + url, 'ok', 3400);
    return refreshEngine(false);
  }

  /* ---------------------------------------------------------------- 프로젝트 열기/복원 */
  function applyProject(project) {
    app.project = project;
    if (app.selection.kind === 'clip' && !project.clips.some(c => c.id === app.selection.id)) app.selection = { kind: null, id: null };
    if (app.selection.kind === 'sub' && !project.subtitles.some(s => s.id === app.selection.id)) app.selection = { kind: null, id: null };
    if (app.selection.kind === 'bgm' && !project.bgm.mediaId) app.selection = { kind: null, id: null };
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
      SE.history.before('프로젝트 열기');
      applyProject(project);
      const missing = (project.clips || []).filter(c => !SE.library.get(c.mediaId)).length;
      toast(missing
        ? `프로젝트를 열었습니다. 미디어가 없는 클립 ${missing}개는 영상을 선택하면 연결됩니다.`
        : '프로젝트를 열었습니다.', missing ? '' : 'ok', 4800);
      if (missing) $('fileMedia').click();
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
        await SE.storage.clearWorkspace();
        return out;
      }
      try {
        const eng = await SE.storage.loadEngineUrl();
        if (eng && eng.restored && eng.url) out.engine = true;
      } catch (e) { /* ignore */ }

      let saved = null;
      try { saved = await SE.storage.loadProject(); } catch (e) { saved = null; }
      if (saved && saved.project) {
        app.project = saved.project;
        out.project = true;
      }

      /* 미디어 복원 */
      const ids = new Set();
      for (const c of app.project.clips || []) if (c.mediaId) ids.add(c.mediaId);
      if (app.project.bgm.mediaId && app.project.bgm.mediaId !== 'bgm') ids.add(app.project.bgm.mediaId);
      for (const id of ids) {
        try { const it = await SE.library.restore(id); if (it) out.media += 1; } catch (e) { /* ignore */ }
      }
      /* BGM: 예전 키(current-bgm) 호환 */
      if (app.project.bgm.mediaId) {
        let bitem = SE.library.get(app.project.bgm.mediaId);
        if (!bitem) {
          const legacy = await SE.storage.loadMedia(SE.storage.LEGACY_BGM_ID);
          if (legacy) bitem = await SE.library.add(legacy.file, { id: app.project.bgm.mediaId, persist: true });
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
          const item = await SE.library.add(legacy.file, { id: 'legacy-video', persist: true });
          if (bindMediaToUnbound(item)) out.media += 1;
        }
      }
      app.bgm.apply(app.project);
    } finally {
      app.restoring = false;
    }
    return out;
  }

  async function clearSavedState() {
    saveSuspended = true;
    try {
      if (SE.storage) await SE.storage.clearWorkspace();
      app.project = S.createProject();
      app.selection = { kind: null, id: null };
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
  function init() {
    $('btnUndo').addEventListener('click', () => { if (SE.history.undo()) toast('실행취소', '', 1400); });
    $('btnRedo').addEventListener('click', () => { if (SE.history.redo()) toast('다시실행', '', 1400); });

    document.querySelectorAll('[data-aspect]').forEach(btn => {
      btn.addEventListener('click', () => setAspect(btn.dataset.aspect));
    });

    app.bgm = new SE.audio.BgmController();
    app.player = new SE.Player(() => app.project, getSource, () => {
      updateTransport();
      requestDraw();
    });
    app.player.setBgm(app.bgm);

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
        refreshSheet();
      },
      touch: () => { markDirty(); requestDraw(); updateTransport(); },
      commit: () => { markDirty(); requestDraw(); updateTransport(); refreshToolbar(); refreshUndo(); refreshSheet(); },
      getTime: () => app.player.currentTime(),
      isPlaying: () => app.player.playing,
      seek: (t) => { app.player.seek(t); requestDraw(); updateTransport(); },
      openTransition: (i) => openTransitionSheet(i),
      openClip: (id) => openClipSheet(id),
      openSub: (id) => openSubSheet(id),
      openAudio: () => openAudioSheet(),
      toast,
    });

    bindPreview();

    /* 썸네일·필름스트립·파형이 준비되면 타임라인과 프리뷰를 갱신한다 */
    SE.library.onChange(() => {
      requestDraw();
      if (app.timeline) app.timeline._schedule();
    });

    $('btnPlay').addEventListener('click', () => {
      app.player.toggle();
      if (app.player.playing) app.player.sync(false);
    });
    $('btnToStart').addEventListener('click', () => { app.player.seek(0); requestDraw(); });
    $('safeZone').addEventListener('change', requestDraw);
    $('btnFullscreen').addEventListener('click', () => {
      const stage = $('stage');
      const on = stage.classList.toggle('fullscreen');
      $('btnFullscreen').innerHTML = SE.icons.icon(on ? 'collapse' : 'expand', '', 14);
      requestDraw();
    });
    $('btnAddClip').addEventListener('click', () => $('fileMedia').click());
    $('btnExport').addEventListener('click', openExportSheet);

    document.querySelectorAll('.ctx-btn').forEach(btn => {
      btn.addEventListener('click', () => runCommand(btn.dataset.cmd));
    });

    $('fileMedia').addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (files.length) addFiles(files);
    });
    $('fileBgm').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f) setBgmFile(f);
    });
    $('fileProject').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f) openProjectFile(f);
    });

    $('sheetClose').addEventListener('click', closeSheet);
    $('sheetBackdrop').addEventListener('click', closeSheet);
    $('tlZoom').addEventListener('input', (e) => {
      app.timeline.setZoom(S.num(e.target.value, 1));
    });

    $('engineBadge').addEventListener('click', openEngineSettings);
    $('btnEngineSettings').addEventListener('click', openEngineSettings);
    $('btnEngineClose').addEventListener('click', closeEngineSettings);
    $('btnEngineCheck').addEventListener('click', () => probeEngineInput());
    $('btnEngineSave').addEventListener('click', () => saveEngineInput());
    $('btnEngineReset').addEventListener('click', () => resetEngineInput());
    $('engineUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveEngineInput(); } });
    $('enginePopover').addEventListener('click', (e) => { if (e.target === $('enginePopover')) closeEngineSettings(); });

    $('btnCancelExport').addEventListener('click', () => {
      if (app.abortCtrl) app.abortCtrl.abort();
      closeModal();
      setBusy(false);
    });

    document.addEventListener('keydown', (e) => {
      const tag = (e.target.tagName || '').toLowerCase();
      const typing = ['input', 'textarea', 'select'].includes(tag);
      if (e.key === 'Escape') {
        if (!$('enginePopover').hidden) { closeEngineSettings(); return; }
        if (app.sheet) { closeSheet(); return; }
        if ($('stage').classList.contains('fullscreen')) {
          $('stage').classList.remove('fullscreen');
          $('btnFullscreen').innerHTML = SE.icons.icon('expand', '', 14);
          requestDraw();
          return;
        }
      }
      if (typing) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) SE.history.redo(); else SE.history.undo();
        toast(e.shiftKey ? '다시실행' : '실행취소', '', 1200);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault(); SE.history.redo(); return;
      }
      if (e.code === 'Space') { e.preventDefault(); app.player.toggle(); }
      else if (e.code === 'ArrowLeft') { e.preventDefault(); app.player.seek(app.player.currentTime() - (e.shiftKey ? 5 : 1)); }
      else if (e.code === 'ArrowRight') { e.preventDefault(); app.player.seek(app.player.currentTime() + (e.shiftKey ? 5 : 1)); }
      else if (e.key === 'n' || e.key === 'N') { addSubtitleAtPlayhead(); }
      else if (e.key === 'Delete' || e.key === 'Backspace') { deleteSelection(); }
      else if (e.key === 's' || e.key === 'S') { splitAtPlayhead(); }
    });

    if (global.ResizeObserver) {
      new ResizeObserver(() => { drawPreview(); }).observe($('previewWrap'));
    }
    global.addEventListener('resize', () => { drawPreview(); updateTransport(); });
    global.addEventListener('pagehide', flushSave);
    global.addEventListener('beforeunload', flushSave);
    document.addEventListener('visibilitychange', () => { if (document.hidden) flushSave(); });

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
      markDirty();
      if (res.engine) toast('저장된 렌더 엔진 주소를 복원했습니다.', '', 3000);
      if (qEngine.changed) toast('?engine= 주소를 저장했습니다: ' + qEngine.url, 'ok', 4000);
      if (fresh) toast('새 편집을 시작합니다.', '', 2400);
      if (res.project) toast('이전 작업을 복원했습니다 · 클립·자막·BGM 이 그대로 이어집니다.', 'ok', 3600);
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
    addFiles, splitAtPlayhead, deleteSelection, moveClip, duplicateClip, addSubtitleAtPlayhead,
    setBgmFile, clearBgm, setAspect, openClipSheet, openSubSheet, openAudioSheet, openAspectSheet,
    openExportSheet, openTransitionSheet, closeSheet, runExport, runExtractAudio,
    refreshEngine, openEngineSettings, closeEngineSettings, probeEngineInput, saveEngineInput,
    resetEngineInput, restoreSession, clearSavedState, applyProject, markDirty, flushSave,
    select, selectedClip, activeClip, updateTransport,
  };
})(window);
