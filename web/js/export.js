/* ============================================================
   export.js — 내보내기 3가지
   1) 브라우저 내보내기 (Canvas + MediaRecorder)
   2) FFmpeg 엔진 (기본 127.0.0.1:4789, 주소는 설정에서 변경 가능)
   3) project.json 저장 / 불러오기
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  /* 엔진 주소: localStorage 에 저장, ?engine=... 쿼리로도 지정할 수 있다 */
  const ENGINE_KEY = 'xynx_engine_url';
  const LOCAL_BASE = 'http://127.0.0.1:4789';
  const S = SE.state;

  /* 앞뒤 공백과 끝의 '/' 를 제거하고, 스킴이 없으면 https:// 를 붙인다 */
  function normalizeEngineUrl(raw) {
    let v = String(raw == null ? '' : raw).trim();
    if (!v) return LOCAL_BASE;
    v = v.replace(/\/+$/, '');
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = 'https://' + v;
    return v;
  }

  function engineBase() {
    try {
      return normalizeEngineUrl(global.localStorage.getItem(ENGINE_KEY));
    } catch (e) {
      return LOCAL_BASE;
    }
  }

  /* 저장은 localStorage + IndexedDB 두 곳에 한다(한쪽만 남아도 복원되도록).
     IndexedDB 쓰기는 실패해도 편집을 막지 않는다. */
  function setEngineBase(url) {
    const v = normalizeEngineUrl(url);
    try { global.localStorage.setItem(ENGINE_KEY, v); } catch (e) { /* 저장 불가(사생활 모드 등) */ }
    try { if (SE.storage) SE.storage.saveEngineUrl(v); } catch (e) { /* ignore */ }
    return v;
  }

  function resetEngineBase() {
    try { global.localStorage.removeItem(ENGINE_KEY); } catch (e) { /* ignore */ }
    try { if (SE.storage) SE.storage.clearEngineUrl(); } catch (e) { /* ignore */ }
    return LOCAL_BASE;
  }

  /* ?engine=https://...ts.net → 저장하고 주소창에서 파라미터를 지운다(공유 링크용) */
  function applyEngineQueryParam() {
    let value = null;
    try {
      const params = new URLSearchParams(global.location.search || '');
      value = params.get('engine');
      if (!value) return { changed: false, url: engineBase() };
      const url = setEngineBase(value);
      params.delete('engine');
      const qs = params.toString();
      const clean = global.location.pathname + (qs ? '?' + qs : '') + global.location.hash;
      if (global.history && global.history.replaceState) global.history.replaceState(null, '', clean);
      return { changed: true, url };
    } catch (e) {
      return { changed: false, url: engineBase() };
    }
  }

  function baseName(project) {
    const n = (project.source && project.source.name) || 'shorts';
    return n.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '_') || 'shorts';
  }

  /* 파일 이름에 비율을 넣어 같은 원본의 다른 비율 결과를 구분한다 (예: clip_16x9.mp4) */
  function aspectTag(project) {
    const out = project.output || {};
    const id = project.aspect || (S.aspectByRatio ? S.aspectByRatio(out.width, out.height) : '');
    return (id || `${out.width || 1080}x${out.height || 1920}`).replace(':', 'x');
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 4000);
  }

  /* ---------- 3) project.json ---------- */
  function saveProject(project) {
    const json = JSON.stringify(S.toJSON(project), null, 2);
    downloadBlob(new Blob([json], { type: 'application/json' }), `${baseName(project)}-project.json`);
  }

  function readProjectFile(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => {
        try {
          resolve(S.fromJSON(JSON.parse(String(fr.result))));
        } catch (e) {
          reject(new Error('project.json 형식이 아닙니다: ' + e.message));
        }
      };
      fr.onerror = () => reject(new Error('파일을 읽지 못했습니다.'));
      fr.readAsText(file);
    });
  }

  /* ---------- 2) FFmpeg 엔진 ---------- */
  async function checkEngine(timeoutMs, base) {
    /* 예전 호출 형태 checkEngine(true) 도 허용 */
    if (typeof timeoutMs === 'object' && timeoutMs) timeoutMs = timeoutMs.timeoutMs;
    const target = normalizeEngineUrl(base === undefined ? engineBase() : base);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || 1800);
    try {
      const res = await fetch(`${target}/health`, {
        signal: ctrl.signal, cache: 'no-store', mode: 'cors',
      });
      if (!res.ok) return { ok: false, url: target, error: `HTTP ${res.status}` };
      const info = await res.json();
      return { ok: info.status === 'ok', info, url: target };
    } catch (e) {
      return { ok: false, url: target, error: e.name === 'AbortError' ? '응답 없음' : e.message };
    } finally {
      clearTimeout(timer);
    }
  }

  async function renderLocal({ file, project, onProgress, signal, bgmFile }) {
    if (!file) throw new Error('원본 영상 파일이 필요합니다. 영상을 다시 선택해 주세요.');
    const form = new FormData();
    form.append('video', file, file.name || 'source.mp4');
    form.append('project', JSON.stringify(S.toJSON(project)));
    form.append('name', baseName(project));
    /* BGM 은 파일 자체를 함께 보낸다 (볼륨·반복은 project.bgm 에 들어 있음) */
    if (bgmFile) form.append('bgm', bgmFile, bgmFile.name || 'bgm.mp3');

    const base = engineBase();
    let jobId = null;
    const res = await fetch(`${base}/render?async=1`, {
      method: 'POST', body: form, signal,
    });
    const ctype = res.headers.get('Content-Type') || '';
    if (!res.ok) {
      let msg = `렌더 요청 실패 (HTTP ${res.status})`;
      try { const j = await res.json(); if (j.error) msg = j.error; } catch (e) { /* ignore */ }
      throw new Error(msg);
    }
    /* 구버전(동기 응답) 호환: 바로 MP4가 오면 그대로 저장 */
    if (ctype.includes('video/')) {
      onProgress && onProgress(1);
      return { blob: await res.blob(), filename: `${baseName(project)}_${aspectTag(project)}.mp4` };
    }
    const first = await res.json();
    jobId = first.job;
    if (!jobId) throw new Error('렌더 작업을 시작하지 못했습니다.');

    onProgress && onProgress(0.02);
    while (true) {
      if (signal && signal.aborted) throw new DOMException('canceled', 'AbortError');
      await new Promise(r => setTimeout(r, 700));
      const st = await fetch(`${base}/render?job=${jobId}`, { cache: 'no-store', signal });
      const data = await st.json();
      if (data.state === 'error') throw new Error(data.message || data.error || '렌더링 실패');
      onProgress && onProgress(Math.max(0.02, Math.min(0.99, data.progress || 0)));
      if (data.state === 'done') break;
    }
    onProgress && onProgress(0.99);
    const dl = await fetch(`${base}/render?job=${jobId}&download=1`, { signal });
    if (!dl.ok) throw new Error(`결과 다운로드 실패 (HTTP ${dl.status})`);
    return { blob: await dl.blob(), filename: `${baseName(project)}_${aspectTag(project)}.mp4` };
  }

  /* ---------- 오디오 추출 (로컬 FFmpeg) ---------- */
  async function extractAudioLocal({ file, project, format, signal }) {
    if (!file) throw new Error('원본 영상 파일이 필요합니다.');
    const fmt = (format === 'mp3') ? 'mp3' : 'm4a';
    const form = new FormData();
    form.append('video', file, file.name || 'source.mp4');
    form.append('project', JSON.stringify(S.toJSON(project)));
    form.append('format', fmt);

    const base = engineBase();
    const res = await fetch(`${base}/extract-audio`, { method: 'POST', body: form, signal });
    if (!res.ok) {
      let msg = `오디오 추출 실패 (HTTP ${res.status})`;
      try { const j = await res.json(); if (j.error) msg = j.error; } catch (e) { /* ignore */ }
      throw new Error(msg);
    }
    const blob = await res.blob();
    if (!blob || !blob.size) throw new Error('추출된 오디오가 비어 있습니다.');
    return { blob, filename: `${baseName(project)}_audio.${fmt}` };
  }

  /* ---------- 1) 브라우저 내보내기 ---------- */
  function pickMime() {
    const list = [
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ];
    for (const m of list) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m;
    }
    return '';
  }

  /* 원본 오디오 트랙: 요소 captureStream 우선, 실패하면 WebAudio */
  function audioTracks(video) {
    try {
      if (video.captureStream) {
        const s = video.captureStream();
        if (s && s.getAudioTracks().length) return s.getAudioTracks();
      }
      if (video.mozCaptureStream) {
        const s = video.mozCaptureStream();
        if (s && s.getAudioTracks().length) return s.getAudioTracks();
      }
    } catch (e) { /* fall through */ }
    return [];
  }

  async function exportBrowser({ video, project, player, onProgress, signal }) {
    const mime = pickMime();
    if (!mime) throw new Error('이 브라우저는 MediaRecorder 녹화를 지원하지 않습니다. FFmpeg 렌더를 사용하세요.');

    const total = S.duration(project);
    if (total <= 0) throw new Error('내보낼 구간이 없습니다.');

    const canvas = document.createElement('canvas');
    canvas.width = project.output.width || 1080;
    canvas.height = project.output.height || 1920;
    const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });

    const stream = canvas.captureStream(30);

    /* 오디오: 원본 + BGM 을 WebAudio 로 섞어 단일 트랙으로 넣는다 */
    let mix = null;
    const bgmCfg = project.bgm || S.DEFAULT_BGM;
    const bgmEl = player && player.bgm ? player.bgm.el : null;
    const bgmActive = !!(bgmEl && bgmEl.src && !bgmCfg.muted && bgmCfg.volume > 0);
    try {
      mix = await SE.audio.createExportMix({
        video,
        bgmEl,
        originalVolume: project.audio.muted ? 0 : project.audio.volume,
        bgmVolume: bgmCfg.volume,
        bgmActive,
      });
    } catch (e) {
      mix = null;
    }
    if (mix && mix.hasAudio) {
      for (const t of mix.stream.getAudioTracks()) stream.addTrack(t);
    } else {
      for (const t of audioTracks(video)) stream.addTrack(t);
    }

    const rec = new MediaRecorder(stream, {
      mimeType: mime,
      videoBitsPerSecond: 9_000_000,
      audioBitsPerSecond: 192_000,
    });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };

    let raf = 0;
    let stopped = false;
    const finish = new Promise((resolve, reject) => {
      rec.onerror = (e) => reject(new Error('녹화 오류: ' + (e.error && e.error.message || 'unknown')));
      rec.onstop = () => resolve(new Blob(chunks, { type: mime.split(';')[0] }));
    });

    const drawLoop = () => {
      if (stopped) return;
      const t = player.currentTime();
      SE.render.drawFrame(ctx, video, project, t, { guides: false, overlayVideo: player.overlay });
      onProgress && onProgress(Math.min(0.98, t / total));
      if (t >= total - 0.03) { stopAll(); return; }
      raf = requestAnimationFrame(drawLoop);
    };

    const stopAll = () => {
      if (stopped) return;
      stopped = true;
      cancelAnimationFrame(raf);
      player.pause();
      if (rec.state !== 'inactive') rec.stop();
    };

    const onAbort = () => { stopAll(); };
    if (signal) signal.addEventListener('abort', onAbort);

    /* 녹화 시작 → 처음부터 실시간 재생 */
    player.pause();
    player.seek(0);
    SE.render.drawFrame(ctx, video, project, 0, { guides: false, overlayVideo: player.overlay });
    rec.start(250);
    player.play();
    raf = requestAnimationFrame(drawLoop);

    /* 안전장치: 길이 + 15초 넘게 끝나지 않으면 중단 */
    const guard = setTimeout(() => stopAll(), (total + 15) * 1000);

    let blob;
    try {
      blob = await finish;
    } finally {
      clearTimeout(guard);
      stopped = true;
      cancelAnimationFrame(raf);
      if (signal) signal.removeEventListener('abort', onAbort);
      stream.getTracks().forEach(t => t.stop());
      if (mix) { try { mix.stop(); } catch (e) { /* ignore */ } }
    }
    if (signal && signal.aborted) throw new DOMException('canceled', 'AbortError');
    if (!blob || !blob.size) throw new Error('녹화된 데이터가 없습니다. 다시 시도해 주세요.');

    const ext = mime.includes('mp4') ? 'mp4' : 'webm';
    return { blob, filename: `${baseName(project)}_${aspectTag(project)}.${ext}`, mime };
  }

  SE.exporters = {
    ENGINE_KEY, LOCAL_BASE, baseName, aspectTag, downloadBlob, saveProject, readProjectFile,
    normalizeEngineUrl, engineBase, setEngineBase, resetEngineBase, applyEngineQueryParam,
    checkEngine, renderLocal, extractAudioLocal, exportBrowser, pickMime, audioTracks,
  };
})(window);
