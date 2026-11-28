/* ============================================================
   ui.js — 화면 조립과 편집 동작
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
    video: null,
    file: null,
    objectUrl: null,
    player: null,
    selectedSub: null,
    engine: { ok: false, info: null },
    exporting: false,
    abortCtrl: null,
    duration: 0,
  };

  let drawPending = false;

  /* ---------------------------------------------------------------- 공통 */
  function toast(message, kind, ms) {
    const wrap = $('toastWrap');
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

  function setStatus(text, kind) {
    const el = $('statusText');
    el.textContent = text;
    el.className = 'status' + (kind ? ' ' + kind : '');
  }

  function setProgress(pct) {
    const p = Math.max(0, Math.min(1, pct || 0));
    $('progressBar').style.width = (p * 100).toFixed(1) + '%';
    $('modalBar').style.width = (p * 100).toFixed(1) + '%';
  }

  function sourceTime() {
    if (!app.player || !app.video) return 0;
    return app.video.currentTime || 0;
  }

  /* ---------------------------------------------------------------- 그리기 */
  /* 캔버스를 선택한 비율의 해상도로 맞추고, 화면에서는 비율을 유지해 축소한다 */
  function fitCanvas() {
    const shell = $('canvasShell');
    const canvas = $('preview');
    if (!shell || !canvas) return;
    const pad = 14;
    const bw = shell.clientWidth - pad * 2;
    const bh = shell.clientHeight - pad * 2;
    if (bw <= 40 || bh <= 40) return;
    const scale = Math.min(bw / canvas.width, bh / canvas.height);
    canvas.style.width = Math.round(canvas.width * scale) + 'px';
    canvas.style.height = Math.round(canvas.height * scale) + 'px';
  }

  /* 비율 선택 → 캔버스 해상도 · 라벨 · 칩 상태를 함께 갱신 */
  function applyAspectToPreview() {
    const canvas = $('preview');
    const w = app.project.output.width;
    const h = app.project.output.height;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    const id = app.project.aspect || S.aspectByRatio(w, h);
    $('canvasTag').textContent = `${w} × ${h} · ${id || '사용자 지정'}`;
    canvas.setAttribute('aria-label', `${id || '사용자 지정'} 프리뷰`);
    renderAspectPicker();
  }

  function renderAspectPicker() {
    const current = app.project.aspect || S.aspectByRatio(app.project.output.width, app.project.output.height);
    document.querySelectorAll('[data-aspect]').forEach(btn => {
      const on = btn.dataset.aspect === current;
      btn.classList.toggle('sel', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const label = $('aspectVal');
    if (label) label.textContent = current || '사용자 지정';
  }

  function setAspect(id) {
    const a = S.applyAspect(app.project, id);
    applyAspectToPreview();
    syncMediaInfo();
    fitCanvas();
    requestDraw();
    return a;
  }

  function requestDraw() {
    if (drawPending) return;
    drawPending = true;
    requestAnimationFrame(() => {
      drawPending = false;
      drawPreview();
    });
  }

  function drawPreview() {
    const canvas = $('preview');
    const ctx = canvas.getContext('2d', { alpha: false });
    const t = app.player ? app.player.currentTime() : 0;
    R.drawFrame(ctx, app.video, app.project, t, { guides: $('safeZone').checked });
  }

  /* ---------------------------------------------------------------- 영상 */
  function loadVideoFile(file) {
    if (!file) return;
    if (!file.type.startsWith('video/') && !/\.(mp4|mov|webm|mkv|m4v)$/i.test(file.name)) {
      toast('영상 파일이 아닙니다: ' + file.name, 'err');
      return;
    }
    if (app.objectUrl) URL.revokeObjectURL(app.objectUrl);
    app.file = file;
    app.objectUrl = URL.createObjectURL(file);
    app.video.src = app.objectUrl;
    app.video.load();

    app.video.onloadedmetadata = () => {
      const dur = Number.isFinite(app.video.duration) ? app.video.duration : 0;
      const keepEdits = app.pendingImported && app.project.segments.length > 0;
      app.project.source = {
        name: file.name,
        width: app.video.videoWidth,
        height: app.video.videoHeight,
        duration: S.round(dur, 3),
        fps: 30,
      };
      if (keepEdits) {
        /* project.json 을 먼저 열고 나중에 영상을 고른 경우: 편집 내용은 유지하고 길이만 맞춘다 */
        app.project.segments = app.project.segments.map(s => S.normalizeSegment(s, dur));
        clampSubtitles();
        app.pendingImported = false;
      } else {
        app.project.segments = [S.normalizeSegment({ start: 0, end: dur, speed: 1 }, dur)];
        app.project.subtitles = [];
        app.selectedSub = null;
      }
      app.player.segIndex = 0;
      app.player.seek(0);
      app.player.pause();
      $('dropzone').classList.add('hidden');
      $('fileChip').textContent = `${file.name} · ${app.video.videoWidth}×${app.video.videoHeight} · ${S.fmtTime(dur)}`;
      syncAll();
      fitCanvas();
      setStatus('영상을 불러왔습니다. 자막과 구간을 편집한 뒤 내보내세요.', 'ok');
      requestDraw();
    };
    app.video.onerror = () => {
      toast('이 브라우저에서 재생할 수 없는 형식입니다. MP4(H.264)/WebM으로 변환해 보세요.', 'err', 5000);
    };
  }

  function syncMediaInfo() {
    const info = $('mediaInfo');
    const src = app.project.source;
    if (!src.name) {
      info.textContent = '아직 영상이 없습니다.';
      return;
    }
    const fit = (src.height > src.width) ? '세로 원본' : (src.width === src.height ? '정사각 원본' : '가로 원본');
    info.innerHTML =
      `<b>${escapeHtml(src.name)}</b><br>` +
      `원본 ${src.width}×${src.height} (${fit}) · ${S.fmtTime(src.duration)}<br>` +
      `결과 <b>${app.project.output.width}×${app.project.output.height}</b>` +
      (app.project.aspect ? ` (${app.project.aspect})` : '') + ` · ` +
      `<span class="ok">${S.fmtTime(S.duration(app.project))}</span> (${app.project.segments.length}개 구간)`;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* ---------------------------------------------------------------- 구간 */
  function renderSegments() {
    const list = $('segmentList');
    list.innerHTML = '';
    app.project.segments.forEach((seg, i) => {
      const item = document.createElement('div');
      item.className = 'cut-item';
      item.innerHTML =
        `<div class="cut-head">
           <span class="cut-index">구간 ${i + 1}</span>
           <span class="cut-len">${S.segmentDuration(seg).toFixed(2)}초</span>
         </div>
         <div class="cut-fields">
           <label>시작<input type="number" min="0" step="0.1" value="${seg.start}" data-k="start" data-i="${i}"></label>
           <label>끝<input type="number" min="0" step="0.1" value="${seg.end}" data-k="end" data-i="${i}"></label>
           <label>배속<select data-k="speed" data-i="${i}">
             ${[0.5, 0.75, 1, 1.25, 1.5, 2].map(v =>
               `<option value="${v}"${Math.abs(seg.speed - v) < 0.001 ? ' selected' : ''}>${v}×</option>`).join('')}
           </select></label>
         </div>
         <div class="cut-actions">
           <button class="btn ghost tiny" data-act="here-start" data-i="${i}">현재 위치를 시작으로</button>
           <button class="btn ghost tiny" data-act="here-end" data-i="${i}">끝으로</button>
           ${app.project.segments.length > 1 ? `<button class="btn danger tiny" data-act="del" data-i="${i}">삭제</button>` : ''}
         </div>`;
      list.appendChild(item);
    });

    const first = app.project.segments[0];
    const last = app.project.segments[app.project.segments.length - 1];
    if (first) $('trimStart').value = first.start.toFixed(1);
    if (last) $('trimEnd').value = last.end.toFixed(1);
    syncMediaInfo();
    renderTimeline();
  }

  function updateSegment(i, key, value) {
    const seg = app.project.segments[i];
    if (!seg) return;
    const dur = app.project.source.duration || 0;
    let v = S.num(value, 0);
    if (key === 'start') seg.start = S.clamp(v, 0, dur);
    if (key === 'end') seg.end = S.clamp(v, 0, dur);
    if (key === 'speed') seg.speed = S.clamp(v, 0.5, 2);
    if (seg.end - seg.start < 0.1) {
      if (key === 'start') seg.start = Math.max(0, seg.end - 0.1);
      else seg.end = Math.min(dur, seg.start + 0.1);
    }
    app.project.segments[i] = S.normalizeSegment(seg, dur);
    clampSubtitles(true);
    syncAll();
  }

  function addCut() {
    const dur = app.project.source.duration;
    if (!dur) { toast('먼저 영상을 불러오세요.', 'err'); return; }
    const segs = app.project.segments;
    const last = segs[segs.length - 1];

    /* 1) 아직 안 쓴 원본이 남아 있으면 그 구간을 이어 붙인다 */
    if (last && last.end < dur - 0.3) {
      const start = last.end;
      segs.push(S.normalizeSegment({ start, end: Math.min(dur, start + 5), speed: 1 }, dur));
      syncAll();
      toast(`구간을 추가했습니다. (${start.toFixed(1)}초부터 · 전체 ${segs.length}개)`);
      return;
    }

    /* 2) 원본을 다 쓴 경우엔 현재 위치에서 구간을 둘로 나눈다 */
    const src = sourceTime();
    const idx = segs.findIndex(s => src > s.start + 0.5 && src < s.end - 0.5);
    if (idx >= 0) {
      const seg = segs[idx];
      const cut = S.round(src, 3);
      const second = S.normalizeSegment({ start: cut, end: seg.end, speed: seg.speed }, dur);
      segs[idx] = S.normalizeSegment({ start: seg.start, end: cut, speed: seg.speed }, dur);
      segs.splice(idx + 1, 0, second);
      clampSubtitles(true);
      syncAll();
      toast(`구간을 ${cut.toFixed(1)}초에서 둘로 나누었습니다. (전체 ${segs.length}개)`);
      return;
    }
    toast('나눌 수 있는 위치가 아닙니다. 재생 위치를 구간 안쪽으로 옮겨 보세요.', 'err');
  }

  function resetCuts() {
    const dur = app.project.source.duration;
    if (!dur) return;
    app.project.segments = [S.normalizeSegment({ start: 0, end: dur, speed: 1 }, dur)];
    syncAll();
    toast('구간을 초기화했습니다.');
  }

  /* 결과 길이가 바뀌면 자막을 결과 범위 안으로 맞춘다.
     시작이 범위를 완전히 벗어난 자막은 보이지 않으므로 정리한다(notify=true면 알림). */
  function clampSubtitles(notify) {
    const total = Math.max(0, S.duration(app.project));
    const kept = [];
    let dropped = 0;
    app.project.subtitles.forEach(s => {
      if (total <= 0.05 || s.start >= total - 0.05) { dropped += 1; return; }
      s.start = S.clamp(s.start, 0, Math.max(0, total - 0.2));
      s.end = S.clamp(Math.max(s.end, s.start + 0.2), 0, total);
      kept.push(s);
    });
    app.project.subtitles = kept;
    if (app.selectedSub && !kept.some(s => s.id === app.selectedSub)) app.selectedSub = null;
    if (notify && dropped) toast(`길이가 줄어 화면에 나오지 않는 자막 ${dropped}개를 정리했습니다.`);
  }

  /* ---------------------------------------------------------------- 자막 */
  function renderSubtitles() {
    const list = $('subList');
    list.querySelectorAll('.sub-item').forEach(n => n.remove());
    const empty = $('subEmpty');
    if (!app.project.subtitles.length) {
      empty.hidden = false;
      $('subEditor').hidden = true;
      return;
    }
    empty.hidden = true;
    app.project.subtitles
      .slice()
      .sort((a, b) => a.start - b.start)
      .forEach(sub => {
        const item = document.createElement('div');
        item.className = 'sub-item' + (app.selectedSub === sub.id ? ' sel' : '');
        item.dataset.id = sub.id;
        item.innerHTML =
          `<span class="t">${sub.start.toFixed(1)}–${sub.end.toFixed(1)}s</span>
           <span class="txt">${escapeHtml(sub.text || '(빈 자막)')}</span>
           <button class="x" data-act="del" title="삭제">✕</button>`;
        list.appendChild(item);
      });
    renderSubEditor();
    renderTimeline();
  }

  function renderSubEditor() {
    const sub = app.project.subtitles.find(s => s.id === app.selectedSub);
    const editor = $('subEditor');
    if (!sub) { editor.hidden = true; return; }
    editor.hidden = false;
    $('subText').value = sub.text;
    $('subStart').value = sub.start.toFixed(1);
    $('subEnd').value = sub.end.toFixed(1);
    $('subPos').value = sub.position;
    $('subSize').value = sub.fontSize;
    $('subSizeVal').textContent = sub.fontSize + 'px';
    $('subColor').value = sub.color.toLowerCase();
    $('subBg').value = sub.background;
    $('subBgColor').value = sub.bgColor.toLowerCase();
    $('subBgOpacity').value = sub.bgOpacity;
    $('subBold').checked = sub.bold;
    $('subBgRow').style.display = sub.background === 'box' ? '' : 'none';
  }

  function currentSub(create) {
    let sub = app.project.subtitles.find(s => s.id === app.selectedSub);
    if (!sub && create) {
      sub = addSubtitle();
    }
    return sub;
  }

  function addSubtitle() {
    const total = S.duration(app.project);
    if (!total) { toast('먼저 영상을 불러오세요.', 'err'); return null; }
    const t = app.player ? app.player.currentTime() : 0;
    const start = S.clamp(t, 0, Math.max(0, total - 0.5));
    const sub = S.normalizeSubtitle({
      ...S.DEFAULT_SUBTITLE,
      text: '새 자막',
      start: S.round(start, 2),
      end: S.round(Math.min(total, start + 2.5), 2),
    }, app.project);
    app.project.subtitles.push(sub);
    app.selectedSub = sub.id;
    renderSubtitles();
    requestDraw();
    $('subText').focus();
    $('subText').select();
    return sub;
  }

  function updateSub(key, value) {
    const sub = currentSub(false);
    if (!sub) return;
    const total = S.duration(app.project);
    if (key === 'fontSize') sub.fontSize = S.clamp(Math.round(S.num(value, 64)), 24, 140);
    else if (key === 'start' || key === 'end') {
      sub[key] = S.clamp(S.num(value, 0), 0, total);
      if (sub.end - sub.start < 0.2) {
        if (key === 'start') sub.start = Math.max(0, sub.end - 0.2);
        else sub.end = Math.min(total, sub.start + 0.2);
      }
    } else if (key === 'bgOpacity') sub.bgOpacity = S.clamp(S.num(value, 0.5), 0, 1);
    else sub[key] = value;

    $('subSizeVal').textContent = sub.fontSize + 'px';
    $('subBgRow').style.display = sub.background === 'box' ? '' : 'none';
    renderSubtitles();
    requestDraw();
  }

  function deleteSubtitle(id) {
    const i = app.project.subtitles.findIndex(s => s.id === id);
    if (i < 0) return;
    app.project.subtitles.splice(i, 1);
    if (app.selectedSub === id) app.selectedSub = null;
    renderSubtitles();
    requestDraw();
  }

  /* ---------------------------------------------------------------- 타임라인 */
  function renderTimeline() {
    const total = Math.max(0.1, S.duration(app.project));
    const ruler = $('tlRuler');
    const segLane = $('tlSegments');
    const subLane = $('tlSubs');
    ruler.innerHTML = '';
    segLane.innerHTML = '';
    subLane.innerHTML = '';

    /* 눈금 */
    const stepCandidates = [0.5, 1, 2, 5, 10, 15, 30, 60, 120];
    let step = stepCandidates.find(s => total / s <= 8) || 300;
    for (let t = 0; t <= total + 0.001; t += step) {
      if (t > total - step * 0.15) break;   /* 마지막 눈금이 오른쪽 끝을 넘지 않게 */
      const tick = document.createElement('div');
      tick.className = 'tl-tick';
      tick.style.left = (t / total * 100) + '%';
      tick.textContent = S.fmtTime(t);
      ruler.appendChild(tick);
    }

    /* 구간 블록 */
    let acc = 0;
    app.project.segments.forEach((seg, i) => {
      const d = S.segmentDuration(seg);
      const block = document.createElement('div');
      block.className = 'tl-block' + (i % 2 ? ' alt' : '');
      block.style.left = (acc / total * 100) + '%';
      block.style.width = Math.max(0.6, d / total * 100) + '%';
      block.textContent = d >= 0.6 ? `${i + 1} · ${d.toFixed(1)}s${seg.speed !== 1 ? ' · ' + seg.speed + '×' : ''}` : '';
      block.title = `구간 ${i + 1}: ${seg.start.toFixed(2)}s → ${seg.end.toFixed(2)}s (${seg.speed}×)`;
      segLane.appendChild(block);
      acc += d;
    });

    /* 자막 블록 */
    app.project.subtitles.forEach(sub => {
      const bar = document.createElement('div');
      bar.className = 'tl-sub' + (app.selectedSub === sub.id ? ' sel' : '');
      bar.style.left = (sub.start / total * 100) + '%';
      bar.style.width = Math.max(0.4, (sub.end - sub.start) / total * 100) + '%';
      bar.title = `${sub.start.toFixed(1)}–${sub.end.toFixed(1)}s · ${sub.text}`;
      subLane.appendChild(bar);
    });

    updateTransport();
  }

  function updateTransport() {
    if (!app.player) return;
    const t = app.player.currentTime();
    const total = S.duration(app.project);
    $('timeCur').textContent = S.fmtTime(t, true);
    $('timeTotal').textContent = S.fmtTime(total, true);
    const label = app.player.currentSegmentLabel();
    $('segChip').textContent = `구간 ${label.index}/${Math.max(1, label.total)}`;
    const segs = app.project.segments;
    const seg = segs[Math.min(app.player.segIndex, segs.length - 1)];
    $('speedChip').textContent = (seg ? seg.speed : 1).toFixed(2).replace(/0$/, '') + '×';
    const tl = $('timeline');
    const w = Math.max(0, tl.clientWidth - 20);
    $('playhead').style.left = (10 + (total ? S.clamp(t / total, 0, 1) : 0) * w) + 'px';
  }

  function seekFromEvent(e) {
    const tl = $('timeline');
    const rect = tl.getBoundingClientRect();
    const inner = rect.width - 20;
    const x = S.clamp(e.clientX - rect.left - 10, 0, inner);
    const total = S.duration(app.project);
    if (!total) return;
    app.player.seek((x / inner) * total);
    requestDraw();
  }

  /* ---------------------------------------------------------------- 동기화 */
  function syncAll() {
    syncMediaInfo();
    renderSegments();
    renderSubtitles();
    updateTransport();
    requestDraw();
  }

  function syncCropControls() {
    $('zoom').value = app.project.crop.zoom;
    $('panX').value = app.project.crop.panX;
    $('panY').value = app.project.crop.panY;
    $('zoomVal').textContent = Number(app.project.crop.zoom).toFixed(2) + '×';
    $('panXVal').textContent = Number(app.project.crop.panX).toFixed(2);
    $('panYVal').textContent = Number(app.project.crop.panY).toFixed(2);
    $('volume').value = Math.round(app.project.audio.volume * 100);
    $('volVal').textContent = Math.round(app.project.audio.volume * 100) + '%';
    $('mute').checked = app.project.audio.muted;
  }

  /* ---------------------------------------------------------------- 엔진 상태 */
  let engineTimer = null;

  function engineSummary(res, url) {
    if (res && res.ok) {
      const info = res.info || {};
      const raw = info.ffmpegVersion || '';
      const vm = raw.match(/(\d+\.\d+(?:\.\d+)?)/);
      const ver = vm ? 'ffmpeg ' + vm[1] : (raw ? raw.slice(0, 24) : 'ffmpeg');
      return { text: `연결됨 · ${url} · ${ver}`, kind: 'ok' };
    }
    const why = (res && res.error) || '응답 없음';
    return { text: `연결 안 됨 · ${url} · ${why}`, kind: 'err' };
  }

  function setEngineStatus(text, kind) {
    const el = $('engineStatus');
    if (!el) return;
    el.textContent = text;
    el.className = 'popover-status' + (kind ? ' ' + kind : '');
  }

  async function refreshEngine(showToast) {
    const badge = $('engineBadge');
    const base = X.engineBase();
    badge.className = 'engine-badge';
    $('engineText').textContent = '엔진 확인 중…';
    const res = await X.checkEngine(undefined, base);
    app.engine = res;
    if (res.ok) {
      badge.className = 'engine-badge ok';
      $('engineText').textContent = 'FFmpeg 연결됨';
      badge.title = `${base}\n${res.info.ffmpegVersion || 'ffmpeg'}\n폰트: ${res.info.font && res.info.font.family}\n출력: ${res.info.output.width}×${res.info.output.height}`;
      $('btnExportLocal').disabled = false;
      if (showToast) toast('FFmpeg 렌더 엔진에 연결되었습니다.', 'ok');
    } else {
      badge.className = 'engine-badge off';
      $('engineText').textContent = 'FFmpeg 미연결';
      badge.title = `${base}\n엔진에 연결되지 않았습니다 (${res.error || '응답 없음'}).\n배지를 눌러 주소를 바꿀 수 있습니다.`;
      $('btnExportLocal').disabled = false;
      if (showToast) toast('FFmpeg 엔진에 연결하지 못했습니다. 배지를 눌러 주소를 확인하세요.', 'err', 4200);
    }
    if (!$('enginePopover').hidden) {
      const s = engineSummary(res, base);
      setEngineStatus(s.text, s.kind);
    }
    return res;
  }

  /* ---------- 엔진 주소 설정 팝오버 ---------- */
  function openEngineSettings() {
    const base = X.engineBase();
    $('engineUrl').value = base;
    const s = engineSummary(app.engine, base);
    setEngineStatus(app.engine && app.engine.info ? s.text : `현재 주소 · ${base}`, app.engine && app.engine.ok ? 'ok' : '');
    $('enginePopover').hidden = false;
    setTimeout(() => { try { $('engineUrl').focus(); $('engineUrl').select(); } catch (e) { /* ignore */ } }, 30);
  }

  function closeEngineSettings() {
    $('enginePopover').hidden = true;
  }

  /* 입력한 주소로 바로 /health 확인 (저장은 하지 않음) */
  async function probeEngineInput() {
    const url = X.normalizeEngineUrl($('engineUrl').value);
    $('engineUrl').value = url;
    setEngineStatus(`확인 중… ${url}`);
    const res = await X.checkEngine(2500, url);
    const s = engineSummary(res, url);
    setEngineStatus(s.text, s.kind);
    return res;
  }

  async function saveEngineInput() {
    const url = X.setEngineBase($('engineUrl').value);
    $('engineUrl').value = url;
    closeEngineSettings();
    toast(`렌더 엔진 주소를 저장했습니다: ${url}`, 'ok', 3600);
    return refreshEngine(false);
  }

  async function resetEngineInput() {
    const url = X.resetEngineBase();
    $('engineUrl').value = url;
    closeEngineSettings();
    toast(`기본 주소로 되돌렸습니다: ${url}`, 'ok', 3600);
    return refreshEngine(false);
  }

  /* ---------------------------------------------------------------- 내보내기 */
  function openModal(title, status) {
    $('renderModal').hidden = false;
    $('renderModalTitle').textContent = title;
    $('renderModalStatus').textContent = status;
    setProgress(0);
    $('btnCancelExport').disabled = false;
  }

  function closeModal() {
    $('renderModal').hidden = true;
    setProgress(0);
  }

  function setBusy(busy) {
    app.exporting = busy;
    ['btnExportBrowser', 'btnExportLocal', 'btnSaveProject', 'btnImportProject', 'btnPickVideo']
      .forEach(id => { $(id).disabled = busy; });
  }

  async function runExport(kind) {
    if (app.exporting) return;
    if (!app.file) { toast('먼저 영상을 불러오세요.', 'err'); return; }
    if (!app.project.segments.length) { toast('내보낼 구간이 없습니다.', 'err'); return; }

    app.abortCtrl = new AbortController();
    setBusy(true);
    const isLocal = kind === 'local';
    openModal(isLocal ? 'FFmpeg 고화질 렌더' : '브라우저 내보내기',
      isLocal ? '원본과 편집 내역을 로컬 엔진으로 보냅니다…' : '실시간 녹화로 진행됩니다 (길이만큼 걸립니다)');
    setStatus(isLocal ? 'FFmpeg 렌더 준비 중…' : '녹화 준비 중…');

    try {
      const onProgress = (p) => {
        setProgress(p);
        const pct = Math.round(p * 100);
        $('renderModalStatus').textContent = isLocal ? `렌더링 중… ${pct}%` : `녹화 중… ${pct}%`;
        setStatus((isLocal ? 'FFmpeg 렌더 ' : '브라우저 녹화 ') + pct + '%');
      };

      let result;
      if (isLocal) {
        const eng = app.engine.ok ? app.engine : await refreshEngine(true);
        if (!eng.ok) throw new Error('FFmpeg 렌더 엔진에 연결할 수 없습니다. 상단 배지를 눌러 주소를 확인하세요.');
        result = await X.renderLocal({ file: app.file, project: app.project, onProgress, signal: app.abortCtrl.signal });
      } else {
        app.player.pause();
        result = await X.exportBrowser({ video: app.video, project: app.project, player: app.player, onProgress, signal: app.abortCtrl.signal });
        app.player.seek(0);
      }

      setProgress(1);
      X.downloadBlob(result.blob, result.filename);
      setStatus(`완료 · ${result.filename} (${(result.blob.size / 1048576).toFixed(2)}MB)`, 'ok');
      toast(`내보내기 완료: ${result.filename}`, 'ok', 4000);
      $('renderModalStatus').textContent = '다운로드 폴더를 확인하세요.';
      setTimeout(closeModal, 900);
    } catch (err) {
      const aborted = err && (err.name === 'AbortError');
      setStatus(aborted ? '내보내기를 취소했습니다.' : '내보내기 실패: ' + err.message, aborted ? '' : 'err');
      toast(aborted ? '내보내기를 취소했습니다.' : '오류: ' + err.message, aborted ? '' : 'err', 5000);
      closeModal();
      if (!aborted && kind === 'local') refreshEngine(false);
    } finally {
      setBusy(false);
      app.abortCtrl = null;
    }
  }

  /* ---------------------------------------------------------------- 프로젝트 */
  function applyProject(project, opts) {
    app.project = project;
    app.selectedSub = project.subtitles[0] ? project.subtitles[0].id : null;
    app.pendingImported = !!(opts && opts.needVideo);
    applyAspectToPreview();
    syncCropControls();
    syncAll();
    if (opts && opts.needVideo && !app.file) {
      toast('프로젝트를 불러왔습니다. 원본 영상을 선택하면 편집 화면에 반영됩니다.', '', 5000);
    } else {
      toast('프로젝트를 불러왔습니다.', 'ok');
    }
    if (app.file && app.project.source.name && app.file.name !== app.project.source.name) {
      toast('불러온 프로젝트의 원본 이름(' + app.project.source.name + ')과 현재 영상이 다릅니다.', '', 5000);
    }
  }

  /* ---------------------------------------------------------------- 초기화 */
  function init() {
    /* ?engine=https://...ts.net → 주소를 저장하고 파라미터는 주소창에서 지운다 */
    const qEngine = X.applyEngineQueryParam();

    app.video = document.createElement('video');
    app.video.playsInline = true;
    app.video.preload = 'auto';
    /* display:none 이면 일부 브라우저가 프레임을 디코딩하지 않아 캔버스가 비어 보인다 */
    app.video.style.cssText = 'position:fixed;left:-4px;top:-4px;width:1px;height:1px;opacity:0;pointer-events:none;z-index:-1';
    document.body.appendChild(app.video);

    app.player = new SE.Player(app.video, () => app.project, () => {
      updateTransport();
      drawPreview();
      $('btnPlay').textContent = app.player.playing ? '⏸' : '▶';
    });

    /* seek/디코딩 완료 시 프리뷰를 다시 그린다 */
    ['seeked', 'loadeddata', 'loadedmetadata', 'timeupdate', 'canplay'].forEach(ev =>
      app.video.addEventListener(ev, requestDraw));

    /* 파일 선택 */
    $('btnPickVideo').addEventListener('click', () => $('fileVideo').click());
    $('dropzone').addEventListener('click', () => $('fileVideo').click());
    $('fileVideo').addEventListener('change', e => {
      const f = e.target.files && e.target.files[0];
      if (f) loadVideoFile(f);
      e.target.value = '';
    });

    /* 드래그 앤 드롭 */
    const shell = $('canvasShell');
    ['dragenter', 'dragover'].forEach(ev =>
      shell.addEventListener(ev, e => { e.preventDefault(); $('dropzone').classList.add('drag'); }));
    ['dragleave', 'drop'].forEach(ev =>
      shell.addEventListener(ev, e => { e.preventDefault(); $('dropzone').classList.remove('drag'); }));
    shell.addEventListener('drop', e => {
      const f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) loadVideoFile(f);
    });

    /* 비율 */
    document.querySelectorAll('[data-aspect]').forEach(btn => {
      btn.addEventListener('click', () => setAspect(btn.dataset.aspect));
    });

    /* 크롭 */
    $('zoom').addEventListener('input', e => {
      app.project.crop.zoom = S.num(e.target.value, 1);
      $('zoomVal').textContent = app.project.crop.zoom.toFixed(2) + '×';
      requestDraw();
    });
    $('panX').addEventListener('input', e => {
      app.project.crop.panX = S.num(e.target.value, 0);
      $('panXVal').textContent = app.project.crop.panX.toFixed(2);
      requestDraw();
    });
    $('panY').addEventListener('input', e => {
      app.project.crop.panY = S.num(e.target.value, 0);
      $('panYVal').textContent = app.project.crop.panY.toFixed(2);
      requestDraw();
    });
    $('safeZone').addEventListener('change', requestDraw);
    $('btnResetCrop').addEventListener('click', () => {
      app.project.crop = { zoom: 1, panX: 0, panY: 0 };
      syncCropControls();
      requestDraw();
    });

    /* 오디오 */
    $('volume').addEventListener('input', e => {
      app.project.audio.volume = S.clamp(S.num(e.target.value, 100) / 100, 0, 1);
      $('volVal').textContent = Math.round(app.project.audio.volume * 100) + '%';
      app.player._applyAudio();
    });
    $('mute').addEventListener('change', e => {
      app.project.audio.muted = e.target.checked;
      app.player._applyAudio();
    });

    /* 구간 */
    $('trimStart').addEventListener('change', e => {
      if (!app.project.segments.length) return;
      updateSegment(0, 'start', e.target.value);
    });
    $('trimEnd').addEventListener('change', e => {
      const i = app.project.segments.length - 1;
      if (i < 0) return;
      updateSegment(i, 'end', e.target.value);
    });
    $('btnAddCut').addEventListener('click', addCut);
    $('btnResetCuts').addEventListener('click', resetCuts);

    $('segmentList').addEventListener('input', e => {
      const t = e.target;
      if (!t.dataset || t.dataset.i === undefined) return;
      const i = Number(t.dataset.i);
      if (t.dataset.k === 'speed' || t.dataset.k === 'start' || t.dataset.k === 'end') {
        updateSegment(i, t.dataset.k, t.value);
      }
    });
    $('segmentList').addEventListener('change', e => {
      const t = e.target;
      if (t.tagName !== 'SELECT') return;
      if (!t.dataset || t.dataset.i === undefined) return;
      updateSegment(Number(t.dataset.i), t.dataset.k, t.value);
    });
    $('segmentList').addEventListener('click', e => {
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      const i = Number(btn.dataset.i);
      const seg = app.project.segments[i];
      if (!seg) return;
      if (btn.dataset.act === 'del') {
        app.project.segments.splice(i, 1);
        clampSubtitles(true);
        syncAll();
      } else if (btn.dataset.act === 'here-start') {
        updateSegment(i, 'start', Math.min(sourceTime(), seg.end - 0.2));
      } else if (btn.dataset.act === 'here-end') {
        updateSegment(i, 'end', Math.max(sourceTime(), seg.start + 0.2));
      }
    });

    /* 자막 */
    $('btnAddSub').addEventListener('click', addSubtitle);
    $('subList').addEventListener('click', e => {
      const item = e.target.closest('.sub-item');
      if (!item) return;
      const id = item.dataset.id;
      if (e.target.dataset.act === 'del') { deleteSubtitle(id); return; }
      app.selectedSub = id;
      const sub = app.project.subtitles.find(s => s.id === id);
      if (sub) { app.player.seek(sub.start); }
      renderSubtitles();
      requestDraw();
    });

    $('subText').addEventListener('input', e => updateSub('text', e.target.value));
    $('subStart').addEventListener('change', e => updateSub('start', e.target.value));
    $('subEnd').addEventListener('change', e => updateSub('end', e.target.value));
    $('subPos').addEventListener('change', e => updateSub('position', e.target.value));
    $('subSize').addEventListener('input', e => updateSub('fontSize', e.target.value));
    $('subColor').addEventListener('input', e => updateSub('color', e.target.value));
    $('subBg').addEventListener('change', e => updateSub('background', e.target.value));
    $('subBgColor').addEventListener('input', e => updateSub('bgColor', e.target.value));
    $('subBgOpacity').addEventListener('input', e => updateSub('bgOpacity', e.target.value));
    $('subBold').addEventListener('change', e => updateSub('bold', e.target.checked));
    $('subStartHere').addEventListener('click', () => updateSub('start', app.player.currentTime()));
    $('subEndHere').addEventListener('click', () => updateSub('end', app.player.currentTime()));
    $('btnSubDelete').addEventListener('click', () => deleteSubtitle(app.selectedSub));
    $('btnSubDuplicate').addEventListener('click', () => {
      const sub = currentSub(false);
      if (!sub) return;
      const copy = S.normalizeSubtitle({ ...sub, id: null, start: sub.end + 0.1, end: sub.end + 1.5 }, app.project);
      app.project.subtitles.push(copy);
      app.selectedSub = copy.id;
      renderSubtitles();
    });

    /* 재생 */
    $('btnPlay').addEventListener('click', () => app.player.toggle());
    $('btnToStart').addEventListener('click', () => { app.player.seek(0); requestDraw(); });
    $('loopPlay').addEventListener('change', e => { app.player.loop = e.target.checked; });

    /* 타임라인 */
    const tl = $('timeline');
    let dragging = false;
    tl.addEventListener('pointerdown', e => {
      if (!app.project.segments.length) return;
      dragging = true;
      tl.setPointerCapture(e.pointerId);
      seekFromEvent(e);
    });
    tl.addEventListener('pointermove', e => { if (dragging) seekFromEvent(e); });
    tl.addEventListener('pointerup', () => { dragging = false; });
    tl.addEventListener('pointercancel', () => { dragging = false; });

    /* 내보내기 */
    $('btnExportBrowser').addEventListener('click', () => runExport('browser'));
    $('btnExportLocal').addEventListener('click', () => runExport('local'));
    $('btnCancelExport').addEventListener('click', () => {
      if (app.abortCtrl) app.abortCtrl.abort();
      closeModal();
      setStatus('내보내기를 취소했습니다.');
      setBusy(false);
    });
    $('btnSaveProject').addEventListener('click', () => {
      if (!app.project.segments.length) { toast('먼저 영상을 불러오세요.', 'err'); return; }
      X.saveProject(app.project);
      toast('project.json 을 저장했습니다. FFmpeg 렌더에 그대로 사용할 수 있습니다.', 'ok');
    });
    $('btnImportProject').addEventListener('click', () => $('fileProject').click());
    $('fileProject').addEventListener('change', async e => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!f) return;
      try {
        const project = await X.readProjectFile(f);
        applyProject(project, { needVideo: !app.file });
        if (app.file) app.player.seek(0);
      } catch (err) {
        toast(err.message, 'err', 5000);
      }
    });

    /* 엔진 배지 · 설정 아이콘 → 주소 설정 팝오버 */
    $('engineBadge').addEventListener('click', openEngineSettings);
    $('btnEngineSettings').addEventListener('click', openEngineSettings);
    $('btnEngineClose').addEventListener('click', closeEngineSettings);
    $('btnEngineCheck').addEventListener('click', () => { probeEngineInput(); });
    $('btnEngineSave').addEventListener('click', () => { saveEngineInput(); });
    $('btnEngineReset').addEventListener('click', () => { resetEngineInput(); });
    $('engineUrl').addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); saveEngineInput(); }
    });
    $('enginePopover').addEventListener('click', e => {
      if (e.target === $('enginePopover')) closeEngineSettings();
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !$('enginePopover').hidden) closeEngineSettings();
    });

    /* 키보드 */
    document.addEventListener('keydown', e => {
      const tag = (e.target.tagName || '').toLowerCase();
      if (['input', 'textarea', 'select'].includes(tag)) return;
      if (e.code === 'Space') { e.preventDefault(); app.player.toggle(); }
      else if (e.code === 'ArrowLeft') { e.preventDefault(); app.player.seek(app.player.currentTime() - (e.shiftKey ? 5 : 1)); requestDraw(); }
      else if (e.code === 'ArrowRight') { e.preventDefault(); app.player.seek(app.player.currentTime() + (e.shiftKey ? 5 : 1)); requestDraw(); }
      else if (e.key === 'n') addSubtitle();
    });

    window.addEventListener('resize', () => { fitCanvas(); updateTransport(); requestDraw(); });
    if (window.ResizeObserver) {
      new ResizeObserver(() => { fitCanvas(); updateTransport(); requestDraw(); })
        .observe($('canvasShell'));
    }
    fitCanvas();

    applyAspectToPreview();
    syncCropControls();
    syncAll();
    setStatus('영상을 불러오거나 프로젝트를 열어 시작하세요.');
    refreshEngine(false);
    if (qEngine.changed) {
      toast(`?engine= 주소를 저장했습니다: ${qEngine.url}`, 'ok', 4200);
    }
    engineTimer = setInterval(() => { if (!document.hidden && !app.exporting) refreshEngine(false); }, 20000);

    /* 테스트/디버그용 */
    window.__shorts = app;
  }

  SE.ui = {
    app, init, toast, syncAll, loadVideoFile, addSubtitle, updateSegment, applyProject, addCut, setAspect,
    openEngineSettings, closeEngineSettings, probeEngineInput, saveEngineInput, resetEngineInput, refreshEngine,
  };
})(window);
