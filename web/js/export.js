/* ============================================================
   export.js — 내보내기
   1) 브라우저 내보내기 (Canvas + MediaRecorder, 실시간)
   2) FFmpeg 엔진 — Cyberduck 식 병렬 청크 업로드 + 서버 미디어 캐시
      · /upload/check 로 이미 올린 파일인지 먼저 확인 (해시 키)
      · 없으면 4MB 청크를 3개 동시에 올리고 진행률·속도를 표시
      · 다 올린 뒤 /render 에는 파일 대신 mediaId 만 보낸다
   3) project.json 저장 / 불러오기
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  const S = SE.state;

  const ENGINE_KEY = 'xynx_engine_url';
  const REMOTE_KEY = 'xynx_remote_engine_url';
  const MODE_KEY = 'xynx_engine_mode';
  const FALLBACK_KEY = 'xynx_engine_fallback';
  const TOKEN_KEY = 'xynx_engine_token';   /* 터널 엔진 액세스 토큰 (--auth-token) */
  const TOKEN_ORIGIN_KEY = 'xynx_engine_token_origin';  /* 토큰을 보내도 되는 엔진 오리진 목록 */
  const LOCAL_BASE = 'http://127.0.0.1:4789';
  const ENGINE_MODES = ['auto', 'local', 'remote'];      /* 엔진 모드 */
  const LOCAL_PROBE_MS = 1200;                           /* 데스크톱: 로컬은 빠르게 포기한다 */
  const REMOTE_PROBE_MS = 1800;

  /* 이번 세션에서 실제로 붙은 엔진 (모드·설정에서 계산되므로 저장 키와 다를 수 있다) */
  let activeBase = '';
  let activeSource = '';   /* 'local' | 'remote' | 'embedded' | 'none' */

  /* 테스트에서 청크 크기를 줄여 병렬 업로드를 검증할 수 있게 객체로 둔다 */
  const uploadConfig = {
    chunkSize: 4 * 1024 * 1024,     /* 4MB */
    concurrency: 3,                 /* 동시 3청크 */
    hashLimit: 64 * 1024 * 1024,    /* 이 크기까지는 SHA-256 키 사용(메모리 보호) */
  };
  let lastUpload = { files: 0, cached: 0, bytes: 0, parts: 0, ms: 0 };

  function normalizeEngineUrl(raw) {
    let v = String(raw == null ? '' : raw).trim();
    if (!v) return LOCAL_BASE;
    v = v.replace(/\/+$/, '');
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = 'https://' + v;
    return v;
  }

  /* ---------- 저장 키 (localStorage · 사생활 모드에서도 편집이 멈추지 않게) ---------- */
  function lsGet(key) { try { return global.localStorage.getItem(key); } catch (e) { return null; } }
  function lsSet(key, value) { try { global.localStorage.setItem(key, value); return true; } catch (e) { return false; } }
  function lsDel(key) { try { global.localStorage.removeItem(key); } catch (e) { /* ignore */ } }

  /* 외부 서버 주소는 비어 있을 수 있다 → normalizeEngineUrl 과 달리 빈 값은 '' 로 둔다 */
  function normalizeRemoteUrl(raw) {
    const v = String(raw == null ? '' : raw).trim();
    return v ? normalizeEngineUrl(v) : '';
  }

  /* 루프백(이 컴퓨터) 주소인지 — 4789 가 아니어도 로컬 엔진으로 본다 */
  function isLocalUrl(url) {
    const v = normalizeRemoteUrl(url);
    if (!v) return false;
    return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(v);
  }

  /* 모바일(아이패드 포함) — 이 기기에는 FFmpeg 가 없으니 외부 서버가 기본이다 */
  function isMobileDevice() {
    try {
      const nav = global.navigator || {};
      const ua = String(nav.userAgent || '');
      if (/Android|iPhone|iPod|iPad|Windows Phone|Mobile/i.test(ua)) return true;
      /* iPadOS 13+ 는 Macintosh 로 보고한다 — 터치가 여러 점이면 아이패드로 본다 */
      if (/Macintosh/i.test(ua) && Number(nav.maxTouchPoints || 0) > 1) return true;
      return false;
    } catch (e) { return false; }
  }

  function remoteEngineUrl() {
    const stored = normalizeRemoteUrl(lsGet(REMOTE_KEY));
    if (stored) return stored;
    /* 예전 버전: xynx_engine_url 에 외부 주소만 저장돼 있었다 → 외부 서버 주소로 이어받는다 */
    const saved = normalizeRemoteUrl(lsGet(ENGINE_KEY));
    return (saved && !isLocalUrl(saved)) ? saved : '';
  }

  function setRemoteEngineUrl(url) {
    const v = normalizeRemoteUrl(url);
    if (v) lsSet(REMOTE_KEY, v); else lsDel(REMOTE_KEY);
    persistEngineConfig();
    return v;
  }

  function engineMode() {
    const m = String(lsGet(MODE_KEY) || '').trim();
    return ENGINE_MODES.indexOf(m) >= 0 ? m : 'auto';
  }

  function setEngineMode(mode) {
    const m = ENGINE_MODES.indexOf(mode) >= 0 ? mode : 'auto';
    lsSet(MODE_KEY, m);
    activeBase = '';            /* 모드가 바뀌면 다음 확인에서 다시 계산한다 */
    activeSource = '';
    persistEngineConfig();
    return m;
  }

  /* ---------- 엔진 액세스 토큰 (터널 · --auth-token) ----------
     서버를 `--auth-token <토큰>` 으로 열면 /health 를 뺀 모든 요청에 X-Xynx-Token 헤더가
     필요하다. 토큰이 없으면 헤더를 붙이지 않아 지금까지와 똑같이 동작한다(100% 호환). */
  function engineToken() {
    return String(lsGet(TOKEN_KEY) || '').trim();
  }

  function originOf(url) {
    try {
      const parsed = new URL(String(url || '').trim());
      return parsed.origin && parsed.origin !== 'null' ? parsed.origin : '';
    } catch (e) { return ''; }
  }

  /* 토큰을 받아도 되는 엔진 오리진 — `?engine=` 링크로 엉뚱한 주소가 끼어들어도
     저장한 토큰이 그쪽으로 새지 않게 한다. */
  function tokenOrigins() {
    return String(lsGet(TOKEN_ORIGIN_KEY) || '').split(',').map(s => s.trim()).filter(Boolean);
  }

  function rememberTokenOrigin(origin) {
    const list = tokenOrigins();
    if (!origin || list.indexOf(origin) >= 0) return list;
    list.push(origin);
    lsSet(TOKEN_ORIGIN_KEY, list.slice(-6).join(','));
    return list;
  }

  /* 토큰 저장 — 지금 쓰는 엔진·외부 서버 주소의 오리진을 함께 기억한다 */
  function setEngineToken(token, extraOrigins) {
    const v = String(token == null ? '' : token).trim();
    if (!v) {
      lsDel(TOKEN_KEY);
      lsDel(TOKEN_ORIGIN_KEY);
      return '';
    }
    lsSet(TOKEN_KEY, v);
    const hints = [].concat(extraOrigins || [], [engineBase(), remoteEngineUrl()]);
    for (const hint of hints) {
      const origin = originOf(hint);
      if (origin) rememberTokenOrigin(origin);
    }
    return v;
  }

  function hasEngineToken() {
    return !!engineToken();
  }

  /* 엔진 요청 헤더 — 토큰이 있고 그 주소가 허용된 엔진 오리진일 때만 X-Xynx-Token 을 더한다 */
  function engineHeaders(extra, target) {
    const headers = Object.assign({}, extra || {});
    const token = engineToken();
    if (!token) return headers;
    const origin = originOf(target == null ? engineBase() : target);
    const allowed = tokenOrigins();
    if (allowed.length && origin && allowed.indexOf(origin) < 0) return headers;
    headers['X-Xynx-Token'] = token;
    return headers;
  }

  /* 401 을 받았을 때 화면에 보여 줄 안내 — 토큰 때문인지 주소 때문인지 구분 */
  function authHint(status) {
    if (Number(status) !== 401) return '';
    return '엔진이 액세스 토큰을 요구합니다 — 렌더 엔진 설정의 「액세스 토큰」에 --auth-token 값을 넣고 저장하세요.';
  }

  function fallbackRemote() {
    const v = lsGet(FALLBACK_KEY);
    return (v === null || v === '') ? true : v === '1';   /* 기본값 켜짐 */
  }

  function setFallbackRemote(on) {
    const v = !!on;
    lsSet(FALLBACK_KEY, v ? '1' : '0');
    persistEngineConfig();
    return v;
  }

  /* localStorage 가 진실이고, IndexedDB 는 백업(mirror)이다 */
  function engineConfig() {
    return { url: normalizeRemoteUrl(lsGet(ENGINE_KEY)), remoteUrl: normalizeRemoteUrl(lsGet(REMOTE_KEY)),
      mode: engineMode(), fallback: fallbackRemote() };
  }

  function persistEngineConfig() {
    try {
      if (SE.storage && SE.storage.saveEngineConfig) SE.storage.saveEngineConfig(engineConfig());
    } catch (e) { /* ignore */ }
  }

  function engineBase() {
    if (activeBase) return activeBase;
    try {
      const plan = resolveEngineBase();
      const first = plan.candidates[0];
      if (first && first.url) return first.url;
    } catch (e) { /* 아래 기본값 */ }
    return normalizeEngineUrl(lsGet(ENGINE_KEY));
  }

  function setEngineBase(url) {
    const v = normalizeEngineUrl(url);
    lsSet(ENGINE_KEY, v);
    activeBase = v;
    activeSource = isLocalUrl(v) ? 'local' : 'remote';
    try { if (SE.storage) SE.storage.saveEngineUrl(v); } catch (e) { /* ignore */ }
    persistEngineConfig();
    return v;
  }

  function resetEngineBase() {
    lsDel(ENGINE_KEY);
    activeBase = '';
    activeSource = '';
    try { if (SE.storage) SE.storage.clearEngineUrl(); } catch (e) { /* ignore */ }
    persistEngineConfig();
    return LOCAL_BASE;
  }

  /* ?engine=https://…ts.net → 저장하고 주소창에서 파라미터를 지운다.
     외부 주소는 「외부 서버 주소」에도 함께 저장하고 모드를 그 주소로 고정한다. */
  function applyEngineQueryParam() {
    try {
      const params = new URLSearchParams(global.location.search || '');
      const value = params.get('engine');
      if (!value) return { changed: false, url: engineBase() };
      const url = setEngineBase(value);
      if (isLocalUrl(url)) {
        setEngineMode('local');
      } else {
        lsSet(REMOTE_KEY, url);
        setEngineMode('remote');
        persistEngineConfig();
      }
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
    const c = (project.clips || [])[0];
    const n = (c && c.name) || 'shorts';
    return String(n).replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '_') || 'shorts';
  }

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
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    /* v61 — 예전에는 4초 뒤 URL 을 회수했다. 큰 MP4 는 다운로드가 '시작'되기까지 그보다 오래 걸릴 수
       있어, 내려받기가 취소되고 폴더에 파일이 남지 않는 일이 있었다. 넉넉히 유지한다. */
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } a.remove(); }, 120000);
    return { ok: true, method: 'download', path: filename };
  }

  /* ---------- 내보내기 진행 모델 (v61) ----------
     업로드(해시·전송)와 렌더링을 하나의 바에 섞으면 해시→전송→렌더로 넘어갈 때마다 값이 0%로
     돌아가 바가 앞뒤로 꿀렁였다. 단계(prep/render/save)를 나누어 각 단계 바를 따로 움직이고,
     전체 바는 절대 뒤로 가지 않게(단조 증가) 만든다. */
  const PROGRESS_WEIGHT = { prep: 0.45, render: 0.52, save: 0.03 };

  function createExportProgress() {
    let prep = 0;
    let render = 0;
    let save = 0;
    let last = 0;
    let stage = 'prep';
    const c01 = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
    };

    /* 단계 안 비율 — 해시는 준비 단계의 앞 15%, 전송은 나머지 85% */
    function stageValue(phase, pct) {
      const p = c01(pct);
      if (phase === 'hash') return stage === 'prep' ? Math.max(prep, p * 0.15) : prep;
      if (phase === 'upload') return Math.max(prep, 0.15 + p * 0.85);
      if (phase === 'ai' || phase === 'prepare') return Math.max(prep, 1);
      return prep;
    }

    function overall() {
      return Math.min(0.995, prep * PROGRESS_WEIGHT.prep
        + render * PROGRESS_WEIGHT.render
        + save * PROGRESS_WEIGHT.save);
    }

    return {
      /* phase: 'hash' | 'upload' | 'ai' | 'render' | 'record' | 'save' */
      update(phase, pct) {
        if (phase === 'render' || phase === 'record') {
          stage = 'render';
          render = Math.max(render, c01(pct));
        } else if (phase === 'save') {
          stage = 'save';
          save = Math.max(save, c01(pct));
        } else {
          stage = 'prep';
          prep = stageValue(phase, pct);
        }
        last = Math.max(last, overall());
        return last;
      },
      stage() { return stage; },
      stagePct() { return stage === 'render' ? render : (stage === 'save' ? save : prep); },
      overall() { return last; },
      finish() { prep = 1; render = 1; save = 1; last = 1; stage = 'save'; return 1; },
    };
  }

  /* ---------- 저장 위치 (출력 폴더 · 다른 이름으로 저장) (v61) ----------
     File System Access API 로 고른 폴더 핸들은 IndexedDB 에 보관해 다음 실행에도 쓴다.
     미지원 브라우저(Firefox·Safari·폰)는 지금처럼 다운로드 폴더로 떨어뜨린다. */
  const OUT_MODE_KEY = 'xynx_out_mode';      /* 'download' | 'folder' */
  const OUT_ASK_KEY = 'xynx_out_ask';        /* '1' = 내보낼 때마다 파일 이름을 묻는다 */
  const OUT_DB = 'xynx_export_db';
  const OUT_STORE = 'handles';
  const OUT_HANDLE_KEY = 'outputDir';
  let dirHandle = null;
  let lastSave = null;

  function outSupported() {
    return !!(global.showDirectoryPicker && global.FileSystemDirectoryHandle);
  }

  function outMode() { return lsGet(OUT_MODE_KEY) === 'folder' ? 'folder' : 'download'; }
  function outAsk() { return lsGet(OUT_ASK_KEY) === '1' && !!global.showSaveFilePicker; }
  function setOutMode(mode) { lsSet(OUT_MODE_KEY, mode === 'folder' ? 'folder' : 'download'); }
  function setOutAsk(on) { lsSet(OUT_ASK_KEY, on ? '1' : '0'); }

  function outDb() {
    return new Promise((resolve, reject) => {
      try {
        const req = global.indexedDB.open(OUT_DB, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(OUT_STORE)) db.createObjectStore(OUT_STORE);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      } catch (e) { reject(e); }
    });
  }

  async function outStore(mode, fn) {
    const db = await outDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(OUT_STORE, mode);
      const st = tx.objectStore(OUT_STORE);
      let out;
      try { out = fn(st); } catch (e) { reject(e); return; }
      tx.oncomplete = () => resolve(out && 'result' in out ? out.result : undefined);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function loadDirHandle() {
    if (dirHandle) return dirHandle;
    try {
      const h = await outStore('readonly', (st) => st.get(OUT_HANDLE_KEY));
      if (h && typeof h.getFileHandle === 'function') dirHandle = h;
    } catch (e) { /* ignore */ }
    return dirHandle;
  }

  async function rememberDirHandle(h) {
    dirHandle = h || null;
    try {
      if (h) await outStore('readwrite', (st) => st.put(h, OUT_HANDLE_KEY));
      else await outStore('readwrite', (st) => st.delete(OUT_HANDLE_KEY));
    } catch (e) { /* 저장 실패해도 이번 세션에는 쓴다 */ }
  }

  async function dirPermission(h, interactive) {
    if (!h || typeof h.queryPermission !== 'function') return 'denied';
    try {
      const q = await h.queryPermission({ mode: 'readwrite' });
      if (q === 'granted') return 'granted';
      if (!interactive || typeof h.requestPermission !== 'function') return q || 'prompt';
      return await h.requestPermission({ mode: 'readwrite' });
    } catch (e) { return 'denied'; }
  }

  /* 사용자가 '출력 폴더 선택'을 누른 순간(제스처)에만 부를 수 있다 */
  async function pickOutDir() {
    if (!global.showDirectoryPicker) throw new Error('이 브라우저는 출력 폴더 지정을 지원하지 않습니다.');
    let h;
    try { h = await global.showDirectoryPicker({ id: 'xynx-export', mode: 'readwrite', startIn: 'videos' }); }
    catch (e) {
      if (e && e.name === 'AbortError') throw e;
      h = await global.showDirectoryPicker({ mode: 'readwrite' });
    }
    await rememberDirHandle(h);
    setOutMode('folder');
    return h;
  }

  async function resetOutTarget() {
    dirHandle = null;
    try { await outStore('readwrite', (st) => st.delete(OUT_HANDLE_KEY)); } catch (e) { /* ignore */ }
    setOutMode('download');
    setOutAsk(false);
  }

  /* 지금 설정의 사람이 읽는 상태 — 내보내기 시트가 그대로 보여 준다 */
  async function outTargetInfo() {
    const supported = outSupported();
    const mode = outMode();
    const ask = outAsk();
    const h = mode === 'folder' ? await loadDirHandle() : null;
    let perm = 'none';
    if (h) perm = await dirPermission(h, false);
    return {
      supported, mode: supported ? mode : 'download', ask,
      dirName: h ? String(h.name || '출력 폴더') : '',
      permission: perm,
      label: !supported
        ? '브라우저 기본 다운로드 폴더 (이 브라우저는 폴더 지정 미지원)'
        : (mode === 'folder'
            ? (h ? `출력 폴더 · ${h.name}` : '출력 폴더가 아직 선택되지 않았습니다')
            : '브라우저 기본 다운로드 폴더'),
    };
  }

  function safeName(name) {
    return String(name || 'shorts').replace(/[\\/:*?"<>|]+/g, '_') || 'shorts';
  }

  /* 같은 이름이 있으면 '이름 (2).mp4' 로 비켜 간다 — 기존 파일을 말없이 덮지 않는다 */
  async function uniqueFileName(dir, filename) {
    const m = /^(.*?)(\.[^.]*)?$/.exec(filename) || [];
    const stem = m[1] || filename;
    const ext = m[2] || '';
    for (let i = 1; i <= 50; i++) {
      const name = i === 1 ? filename : `${stem} (${i})${ext}`;
      try { await dir.getFileHandle(name); } catch (e) { return name; }   // 없는 이름 = NotFoundError
    }
    return `${stem} (${Date.now()})${ext}`;
  }

  async function writeIntoDir(dir, blob, filename) {
    const name = await uniqueFileName(dir, safeName(filename));
    const fh = await dir.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    try {
      await w.write(blob);
      await w.close();
    } catch (e) {
      try { await w.abort(); } catch (e2) { /* ignore */ }
      throw e;
    }
    return { ok: true, method: 'folder', path: (dir.name ? dir.name + '/' : '') + name, filename: name };
  }

  /* 내보내기 시작 직전(제스처 안)에 목적지를 확정한다.
     'ask' 모드면 여기서 파일 이름을 묻고, 폴더 모드면 권한을 지금 받아 둔다. */
  async function prepareSaveTarget(filename) {
    const name = safeName(filename);
    if (outAsk()) {
      try {
        const fh = await global.showSaveFilePicker({
          suggestedName: name,
          types: [{ description: '동영상', accept: { 'video/mp4': ['.mp4'], 'video/webm': ['.webm'] } }],
        });
        return { mode: 'file', fileHandle: fh };
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        /* 대화상자를 못 열면 폴더/다운로드로 물러난다 */
      }
    }
    if (outMode() === 'folder') {
      const dir = await loadDirHandle();
      if (dir) {
        const perm = await dirPermission(dir, true);
        if (perm === 'granted') return { mode: 'folder', dir };
      }
    }
    return { mode: 'download' };
  }

  /* 완료된 blob 을 목적지에 쓴다. 실패하면 다운로드로 물러나고 그 사실을 돌려준다. */
  async function saveResult(target, blob, filename) {
    const name = safeName(filename);
    try {
      if (target && target.fileHandle) {
        const w = await target.fileHandle.createWritable();
        await w.write(blob);
        await w.close();
        lastSave = { ok: true, method: 'file', path: target.fileHandle.name || name, filename: target.fileHandle.name || name };
        return lastSave;
      }
      if (target && target.dir) {
        lastSave = await writeIntoDir(target.dir, blob, name);
        return lastSave;
      }
    } catch (e) {
      const dl = downloadBlob(blob, name);
      lastSave = { ...dl, fallback: true, error: (e && e.message) || String(e) };
      return lastSave;
    }
    lastSave = downloadBlob(blob, name);
    return lastSave;
  }

  /* ---------- project.json ---------- */
  function saveProject(project) {
    const json = JSON.stringify(S.toJSON(project), null, 2);
    downloadBlob(new Blob([json], { type: 'application/json' }), `${baseName(project)}-project.json`);
  }

  function readProjectFile(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => {
        try { resolve(S.fromJSON(JSON.parse(String(fr.result)))); }
        catch (e) { reject(new Error('project.json 형식이 아닙니다: ' + e.message)); }
      };
      fr.onerror = () => reject(new Error('파일을 읽지 못했습니다.'));
      fr.readAsText(file);
    });
  }

  /* ---------- 엔진 확인 ---------- */
  async function probeHealth(target, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || 1800);
    try {
      const res = await fetch(`${target}/health`, { signal: ctrl.signal, cache: 'no-store', mode: 'cors',
        headers: engineHeaders(null, target) });
      if (!res.ok) {
        const hint = authHint(res.status);
        return { ok: false, url: target, error: hint ? `HTTP ${res.status} — ${hint}` : `HTTP ${res.status}` };
      }
      const info = await res.json();
      /* 토큰이 켜진 엔진은 토큰 없는 /health 에 최소 정보만 준다 → 연결됨으로 오해하지 않는다 */
      if (info && info.auth && info.auth.required === true && !info.ffmpeg) {
        return { ok: false, url: target, info, needsToken: true,
          error: '액세스 토큰이 필요합니다 — 렌더 엔진 설정의 「액세스 토큰」에 --auth-token 값을 넣고 저장하세요.' };
      }
      return { ok: info.status === 'ok', info, url: target };
    } catch (e) {
      return { ok: false, url: target, error: e.name === 'AbortError' ? '응답 없음' : e.message };
    } finally {
      clearTimeout(timer);
    }
  }

  async function checkEngine(timeoutMs, base) {
    if (typeof timeoutMs === 'object' && timeoutMs) timeoutMs = timeoutMs.timeoutMs;
    /* 주소를 직접 지정한 경우(설정 창의 「연결 확인」·내부 호출)는 그 주소만 본다 — 기존 동작 그대로 */
    if (base !== undefined) {
      const target = normalizeEngineUrl(base);
      const res = await probeHealth(target, timeoutMs || REMOTE_PROBE_MS);
      activeBase = target;
      activeSource = res.ok ? (isLocalUrl(target) ? 'local' : 'remote') : 'none';
      return Object.assign(res, { activeSource: activeSource, explicit: true });
    }
    return checkBestEngine(timeoutMs);
  }

  /* ---------- 모드 해석 (로컬 우선 · 외부 서버 자동 폴백) ---------- */
  /* 후보 목록을 만든다. 앞에서부터 프로브하고 처음 연결되는 엔진을 쓴다. */
  function resolveEngineBase() {
    const mode = engineMode();
    const remote = remoteEngineUrl();
    const fallback = fallbackRemote();
    const saved = normalizeRemoteUrl(lsGet(ENGINE_KEY));
    const origin = global.location && global.location.origin;
    const sameOriginUrl = (origin && /^https?:\/\//i.test(origin)) ? normalizeEngineUrl(origin) : '';
    const embedded = !!sameOriginUrl && global.XYNX_EMBEDDED_ENGINE === true;
    const mobile = isMobileDevice();
    const savedExternal = !!saved && !isLocalUrl(saved);
    const savedLocal = (!!saved && isLocalUrl(saved) && saved !== LOCAL_BASE) ? saved : '';

    const candidates = [];
    const push = (url, source) => {
      if (!url) return;
      if (candidates.some(c => c.url === url)) return;
      candidates.push({ url, source });
    };

    if (mode === 'local') {
      /* 로컬만 — 다른 후보는 보지 않는다 */
      push(LOCAL_BASE, 'local');
      push(savedLocal, 'local');
    } else if (mode === 'remote') {
      /* 외부 서버만 — 주소가 없으면 연결할 곳이 없다 */
      push(remote, 'remote');
      push(savedExternal ? saved : '', 'remote');
    } else if (mobile) {
      /* 모바일 — 이 기기에는 FFmpeg 가 없다. 외부 서버가 기본이고 로컬은 마지막에 본다 */
      if (!savedExternal && embedded) push(sameOriginUrl, 'embedded');
      push(savedExternal ? saved : '', 'remote');
      push(remote, 'remote');
      push(savedLocal, 'local');
      push(LOCAL_BASE, 'local');
      if (embedded && !savedExternal) push(sameOriginUrl, 'embedded');
    } else {
      /* 데스크톱 auto — 예전에 외부 주소를 저장한 사용자도 **항상 로컬이 1순위**다.
         (v59: savedExternal 이 있으면 외부 서버를 먼저 프로브해, 켜 둔 로컬 엔진이 있는데도
          네트워크 너머 느린 서버로 렌더가 가던 문제를 없앤다)
         로컬(127.0.0.1:4789 → 저장한 로컬 주소)이 응답하지 않을 때만, 폴백이 켜져 있으면 외부로 간다. */
      if (!saved && embedded) push(sameOriginUrl, 'embedded');
      push(LOCAL_BASE, 'local');
      push(savedLocal, 'local');
      if (fallback) {
        push(savedExternal ? saved : '', 'remote');
        push(remote, 'remote');
      }
      if (embedded) push(sameOriginUrl, 'embedded');
    }

    return {
      mode, remote, fallback, saved, savedExternal, savedLocal,
      embedded, sameOriginUrl, mobile, localBase: LOCAL_BASE, candidates,
    };
  }

  /* 후보를 차례로 프로브하고 처음 연결되는 엔진으로 확정한다 */
  async function checkBestEngine(timeoutMs) {
    const plan = resolveEngineBase();
    const list = plan.candidates;
    const t = Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
    if (!list.length) {
      activeBase = '';
      activeSource = 'none';
      const error = plan.mode === 'remote' ? '외부 서버 주소가 비어 있습니다' : '엔진 주소가 없습니다';
      return { ok: false, url: '', error, activeSource: 'none', plan, tried: [] };
    }
    const primary = list[0];
    const tried = [];
    let last = null;
    for (const cand of list) {
      const ms = t || (cand.source === 'local' ? LOCAL_PROBE_MS : REMOTE_PROBE_MS);
      const res = await probeHealth(cand.url, ms);
      tried.push({ url: cand.url, source: cand.source, ok: !!res.ok, error: res.error || '' });
      if (res.ok) {
        /* 같은 오리진 동봉 엔진이면 다음에도 바로 찾도록 저장한다 (기존 동작) */
        if (cand.source === 'embedded' && !plan.saved) setEngineBase(cand.url);
        activeBase = cand.url;
        activeSource = cand.source;
        return Object.assign(res, {
          activeSource: cand.source, url: cand.url, plan, tried,
          switched: cand.url !== primary.url,
        });
      }
      if (!last) last = res;
    }
    activeBase = primary.url;
    activeSource = 'none';
    return Object.assign(last || { ok: false, url: primary.url, error: '응답 없음' }, {
      activeSource: 'none', url: primary.url, plan, tried,
      fallbackTried: tried.length > 1,
    });
  }

  /* ---------- 업로드 키 ---------- */
  function bytesToHex(buf) {
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  /* 업로드 캐시 키 — 파일 '내용'의 SHA-256.
     이름·크기·수정 시각이 같아도 내용이 다르면 다른 키가 된다 (큰 파일 포함).
     hash.js 가 없거나 해시가 실패하면 예전처럼 메타 키로 물러난다. */
  async function fileKey(file, opts) {
    opts = opts || {};
    const meta = `meta:${file.name || 'clip'}:${file.size || 0}:${file.lastModified || 0}`;
    if (!file.size) return meta;
    if (SE.hash && typeof SE.hash.sha256File === 'function') {
      try {
        const hex = await SE.hash.sha256File(file, { signal: opts.signal, onProgress: opts.onProgress });
        return 'sha256:' + hex;
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;   /* 취소는 키 계산 단계에서도 그대로 알린다 */
        /* 해시 계산 실패 → 메타 키 */
      }
    }
    const subtle = global.crypto && global.crypto.subtle;
    if (!subtle || file.size > uploadConfig.hashLimit) return meta;
    try {
      const buf = await file.arrayBuffer();
      const digest = await subtle.digest('SHA-256', buf);
      return 'sha256:' + bytesToHex(digest);
    } catch (e) {
      return meta;
    }
  }

  /* ---------- 병렬 청크 업로드 ---------- */
  function abortError() {
    try { return new DOMException('canceled', 'AbortError'); }
    catch (e) { const err = new Error('canceled'); err.name = 'AbortError'; return err; }
  }

  /* 파일 하나를 서버 캐시에 올린다(이미 있으면 건너뛰고 mediaId 만 받는다).
     · signal: 취소되면 진행 중인 요청을 끊고, 이후 새 청크는 한 개도 보내지 않는다.
     · /upload/check 의 haveParts 로 이미 받아 둔 조각은 다시 보내지 않는다(이어올리기). */
  async function uploadFile(base, file, ctx, signal) {
    if (signal && signal.aborted) throw abortError();
    const chunkSize = Math.max(64 * 1024, uploadConfig.chunkSize);
    const key = await fileKey(file, {
      signal,
      onProgress: (p) => { if (ctx && ctx.onHash) ctx.onHash(p, file); },
    });
    const name = file.name || 'clip.bin';
    const total = Math.max(1, Math.ceil((file.size || 1) / chunkSize));
    const checkUrl = `${base}/upload/check?key=${encodeURIComponent(key)}&name=${encodeURIComponent(name)}`
      + `&size=${file.size || 0}&chunk=${chunkSize}`;
    let info = null;
    try {
      const res = await fetch(checkUrl, { cache: 'no-store', mode: 'cors', signal, headers: engineHeaders() });
      if (res.status === 404) throw Object.assign(new Error('no-upload-api'), { code: 404 });
      if (res.ok) info = await res.json();
    } catch (e) {
      if (e && e.code === 404) throw e;
      if (e && e.name === 'AbortError') throw e;
      /* 네트워크 오류는 업로드로 진행 */
    }
    if (info && info.cached && info.mediaId) {
      ctx.cached += 1;
      ctx.cachedBytes += file.size || 0;
      return info.mediaId;
    }

    const concurrency = Math.max(1, Math.min(uploadConfig.concurrency, total));
    const have = new Set((info && Array.isArray(info.haveParts)) ? info.haveParts : []);
    let next = 0;
    let mediaId = '';
    if (info && info.mediaId) mediaId = info.mediaId;
    ctx.parts += total;
    ctx.reused = (ctx.reused || 0) + have.size;
    if (have.size) {
      /* 이미 올라간 조각의 바이트는 '전송한 양'에 넣지 않고 재사용으로 센다 */
      if (ctx.onReuse) ctx.onReuse(have.size, total, file.size || 0);
    }

    const send = async (index) => {
      if (signal && signal.aborted) throw abortError();
      const from = index * chunkSize;
      const to = Math.min(file.size || 0, from + chunkSize);
      if (to <= from) return null;
      const blob = file.slice(from, to);
      /* v61 — 청크 하나가 일시적 502/연결 끊김으로 실패해도 업로드 전체를 버리지 않는다.
         서버는 조각을 인덱스로 보관하므로 같은 조각을 다시 보내도 안전하다. */
      const res = await fetchRetry(`${base}/upload/chunk`, {
        method: 'POST',
        cache: 'no-store',
        mode: 'cors',
        signal,
        headers: engineHeaders({
          'Content-Type': 'application/octet-stream',
          'X-Upload-Key': key,
          'X-Upload-Name': encodeURIComponent(name),
          'X-Upload-Index': String(index),
          'X-Upload-Total': String(total),
          'X-Upload-Size': String(file.size || 0),
        }),
        body: blob,
      }, { tries: 3, stage: 'upload', label: `업로드 · ${name} 조각 ${index + 1}/${total}` });
      if (!res.ok) {
        let msg = `청크 업로드 실패 (HTTP ${res.status})`;
        try { const j = await res.json(); if (j.error) msg = j.error; } catch (e) { /* ignore */ }
        const hint = authHint(res.status);
        throw stageError('upload', hint ? `${msg} — ${hint}` : msg, { httpStatus: res.status });
      }
      const data = await res.json().catch(() => ({}));
      if (data && data.mediaId) mediaId = data.mediaId;
      ctx.bytes += blob.size;
      if (ctx.onBytes) ctx.onBytes(ctx);
      return data;
    };

    const worker = async () => {
      for (;;) {
        /* 취소된 뒤에는 다음 조각을 집지 않는다 — 새 요청 0건 */
        if (signal && signal.aborted) return;
        let i = next++;
        while (have.has(i)) { i = next++; }
        if (i >= total) return;
        try {
          const data = await send(i);
          if (data && data.done && data.mediaId) mediaId = data.mediaId;
        } catch (e) {
          if (e && e.name === 'AbortError') return;
          throw e;
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    if (signal && signal.aborted) throw abortError();
    if (!mediaId) {
      /* 서버에 조각이 이미 다 있는데 조립 응답을 받지 못한 경우 — 마지막 조각을 다시 보내 조립을 깨운다 */
      const data = await send(total - 1);
      if (data && data.mediaId) mediaId = data.mediaId;
    }
    if (!mediaId) throw new Error('업로드를 마치지 못했습니다. 엔진 상태를 확인해 주세요.');
    return mediaId;
  }

  function fmtSpeed(bps) {
    if (!bps || bps < 1) return '';
    if (bps > 1024 * 1024) return (bps / 1024 / 1024).toFixed(1) + 'MB/s';
    return Math.max(1, Math.round(bps / 1024)) + 'KB/s';
  }

  /* ---------- 내보내기 단계 오류 · 짧은 재시도 (v61) ----------
     원격 엔진(TX2) 렌더가 업로드가 끝나는 60% 지점에서 '아무 말 없이' 꺼지는 제보.
     일시적인 네트워크 끊김·502/504 에도 긴 렌더가 통째로 날아가지 않게 몇 번 다시 물어보고,
     끝내 실패하면 '어느 단계에서 무엇이 났는지'를 그대로 담은 오류를 올린다(화면이 그대로 보여 준다). */
  const RETRY_STATUS = [408, 425, 429, 500, 502, 503, 504];

  function stageError(stage, message, extra) {
    const err = new Error(message);
    err.stage = stage;
    if (extra) Object.assign(err, extra);
    return err;
  }

  function sleepMs(ms, signal) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      if (signal && signal.addEventListener) {
        signal.addEventListener('abort', () => { clearTimeout(t); reject(abortError()); }, { once: true });
      }
    });
  }

  function netError(e, stage, label) {
    const why = (e && (e.message || e.type)) || '연결 실패';
    return stageError(stage, `${label} — 서버에 연결하지 못했습니다 (${why})`,
      { detail: why, network: true });
  }

  /* transient(네트워크 오류·408·5xx)만 tries 회까지 재시도한다. 4xx 는 그대로 돌려준다. */
  async function fetchRetry(url, opts, cfg) {
    const o = opts || {};
    const tries = Math.max(1, (cfg && cfg.tries) || 4);
    const stage = (cfg && cfg.stage) || 'render';
    const label = (cfg && cfg.label) || '요청';
    let last = null;
    for (let i = 0; i < tries; i++) {
      if (o.signal && o.signal.aborted) throw abortError();
      try {
        const res = await fetch(url, o);
        if (res.ok || !RETRY_STATUS.includes(res.status)) return res;
        last = stageError(stage, `${label} — HTTP ${res.status}${i + 1 < tries ? ' · 다시 시도 중' : ''}`,
          { httpStatus: res.status, transient: true, tries: i + 1 });
        try { await res.text(); } catch (e) { /* 본문을 비워 연결을 돌려준다 */ }
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        last = netError(e, stage, label);
        last.transient = true;
        last.tries = i + 1;
      }
      if (i + 1 < tries) {
        if (cfg && cfg.onRetry) { try { cfg.onRetry(i + 1, tries, last); } catch (e) { /* ignore */ } }
        await sleepMs(500 * Math.pow(2, i), o.signal);
      }
    }
    if (last) {
      last.message = `${(cfg && cfg.label) || '요청'} — ${tries}회 시도했지만 응답이 없습니다`
        + (last.httpStatus ? ` (마지막 HTTP ${last.httpStatus})` : (last.detail ? ` (${last.detail})` : ''));
    }
    throw last || stageError(stage, `${label} 실패`);
  }

  /* ---------- FFmpeg 렌더 (멀티 클립) ---------- */
  /* files: [{file, name}] (클립 순서) · bgmFile · onProgress(p, info) */
  async function renderLocal({ files, project, onProgress, signal, bgmFile, pipFiles, trackFiles }) {
    /* v63 — 모션 카드는 원본 파일이 없다 (배경·글자를 엔진이 직접 그린다). 업로드·검사에서 뺀다 */
    const all = (files || []).filter(Boolean);
    const motionCount = all.filter(f => f.kind === 'motion').length;
    const list = all.filter(f => f.kind !== 'motion');
    const tracks = (trackFiles || []).filter(f => f && f.file);
    const pips = (pipFiles || []).filter(p => p && p.file);
    /* V1 클립이 없어도 모션 카드·V2·V3 레이어나 PIP 가 있으면 검정 베이스 위에 합쳐 렌더한다 */
    if (!list.length && !motionCount && !tracks.length && !pips.length) throw new Error('내보낼 클립의 미디어가 없습니다.');
    if (list.some(f => !f.file)) throw new Error('일부 클립의 원본 파일이 없습니다. 미디어를 다시 추가해 주세요.');

    const base = engineBase();
    const started = (global.performance ? performance.now() : Date.now());
    lastUpload = { files: 0, cached: 0, bytes: 0, parts: 0, ms: 0 };
    const totalBytes = list.reduce((n, f) => n + (f.file.size || 0), 0)
      + tracks.reduce((n, f) => n + (f.file.size || 0), 0)
      + pips.reduce((n, p) => n + (p.file.size || 0), 0)
      + (bgmFile ? bgmFile.size || 0 : 0);
    /* v61 — 단계별 진행 모델. info.stage('prep'|'render'|'save')와 info.stagePct 로
       화면이 단계 바를 따로 그리고, p 는 뒤로 가지 않는 전체 값이다. */
    const prog = createExportProgress();
    const emit = (phase, extra) => {
      if (!onProgress) return;
      onProgress(prog.overall(), Object.assign({
        phase, stage: prog.stage(), stagePct: prog.stagePct(), overall: prog.overall(),
      }, extra || {}));
    };
    const ctx = {
      bytes: 0, cached: 0, cachedBytes: 0, parts: 0, reused: 0, totalBytes,
      onHash(pct, file) {
        /* 해시는 파일마다 0→100% 로 다시 시작한다 — 전체 바는 max 로만 올린다 */
        prog.update('hash', pct);
        emit('hash', { name: (file && file.name) || '', pct: pct || 0 });
      },
      onBytes(c) {
        const done = (c.bytes || 0) + (c.cachedBytes || 0);
        const pct = totalBytes ? done / totalBytes : 0;
        const secs = Math.max(0.001, ((global.performance ? performance.now() : Date.now()) - started) / 1000);
        prog.update('upload', pct);
        emit('upload', {
          bytes: c.bytes, cachedBytes: c.cachedBytes || 0, total: totalBytes,
          speed: fmtSpeed((c.bytes || 0) / secs), cached: c.cached, parts: c.parts,
        });
      },
    };

    /* 1) 서버 캐시 확인 + 없는 파일만 병렬 청크 업로드 */
    const media = {};
    let bgmId = '';
    try {
      for (const f of list) {
        const id = await uploadFile(base, f.file, ctx, signal);
        if (f.mediaId) media[f.mediaId] = id;
      }
      for (const p of pips) {
        const id = await uploadFile(base, p.file, ctx, signal);
        if (p.mediaId) media[p.mediaId] = id;
      }
      for (const tr of tracks) {
        const id = await uploadFile(base, tr.file, ctx, signal);
        if (tr.mediaId) media[tr.mediaId] = id;
      }
      if (bgmFile) bgmId = await uploadFile(base, bgmFile, ctx, signal);
    } catch (err) {
      if (err && (err.code === 404 || err.message === 'no-upload-api')) {
        return renderLocalMultipart({ files, project, onProgress, signal, bgmFile, base, pipFiles: pips, trackFiles: tracks });
      }
      if (err && (err.name === 'AbortError' || err.stage)) throw err;
      throw stageError('upload', (err && err.message) || '업로드에 실패했습니다.');
    }

    lastUpload = {
      files: list.length + pips.length + tracks.length + (bgmFile ? 1 : 0),
      cached: ctx.cached,
      bytes: ctx.bytes,
      parts: ctx.parts,
      reusedChunks: ctx.reused || 0,
      ms: Math.round(((global.performance ? performance.now() : Date.now()) - started)),
    };
    prog.update('upload', 1);
    emit('render', { cached: ctx.cached, bytes: ctx.bytes, pct: 0 });

    /* 1b) AI 누끼 — 마스크가 없는 클립/PIP 만 엔진에서 만든다 (rembg 없으면 안내만) */
    let aiWarnings = [];
    if (SE.ai && SE.ai.ensureMasks) {
      try {
        aiWarnings = await SE.ai.ensureMasks(project, media, (msg) => {
          prog.update('ai', 1);
          emit('ai', { message: msg });
        });
      } catch (e) {
        aiWarnings = ['AI 누끼 준비 실패: ' + (e && e.message ? e.message : e)];
      }
    }

    /* 2) 업로드된 mediaId 로 렌더 요청.
       v61 — 일시적 연결 끊김/5xx 는 한 번 더 시도한다. 그래도 안 되면 단계·HTTP 상태를 담아 던진다. */
    const payload = {
      project: S.toJSON(project),
      name: baseName(project),
      media,
      bgm: bgmId,
    };
    const res = await fetchRetry(`${base}/render?async=1`, {
      method: 'POST',
      headers: engineHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
      signal,
    }, { tries: 2, stage: 'render-start', label: '렌더 요청', onRetry: (n) => emit('render', { pct: 0, retry: n }) });
    const ctype = res.headers.get('Content-Type') || '';
    if (!res.ok) {
      let msg = `렌더 요청 실패 (HTTP ${res.status})`;
      try { const j = await res.json(); if (j.error) msg = j.error; } catch (e) { /* ignore */ }
      const hint = authHint(res.status);
      throw stageError('render-start', hint ? `${msg} — ${hint}` : msg, { httpStatus: res.status });
    }
    if (ctype.includes('video/')) {
      prog.update('render', 1);
      emit('render', { pct: 1 });
      return { blob: await res.blob(), filename: `${baseName(project)}_${aspectTag(project)}.mp4`, warnings: aiWarnings };
    }
    return finishRender(res, { base, project, signal, prog, emit, aiWarnings });
  }

  async function finishRender(res, { base, project, signal, prog, emit, aiWarnings = [] }) {
    const first = await res.json().catch(() => ({}));
    const jobId = encodeURIComponent(first.job || '');
    if (!jobId) throw stageError('render-start', '렌더 작업을 시작하지 못했습니다 — 서버가 작업 번호를 주지 않았습니다.');

    // 취소 명령 자체는 아직 유효한 별도 요청으로 보낸다.
    const cancelJob = async () => {
      try {
        const response = await fetch(base + '/render?job=' + jobId + '&cancel=1', {
          method: 'POST', headers: engineHeaders({}, base), keepalive: true,
        });
        const status = await response.json();
        if (!response.ok || !['cancelled', 'done', 'error'].includes(status.state)) throw new Error();
      } catch (err) {
        if (SE.ui && SE.ui.toast) SE.ui.toast('서버에서 렌더링이 중단됐는지 확인하지 못했습니다.', 'err', 4500);
      }
    };
    if (signal && signal.aborted) { cancelJob(); throw abortError(); }
    if (signal) signal.addEventListener('abort', cancelJob, { once: true });
    try {
      for (;;) {
        if (signal && signal.aborted) throw abortError();
        await new Promise(r => setTimeout(r, 700));
        const st = await fetchRetry(`${base}/render?job=${jobId}`, { cache: 'no-store', signal, headers: engineHeaders() },
          { tries: 5, stage: 'render', label: '렌더 상태 확인', onRetry: (n) => emit('render', { pct: Number(prog.stagePct()) || 0, retry: n }) });
        if (st.status === 404) {
          throw stageError('render', '렌더 작업을 찾을 수 없습니다 — 엔진이 재시작되었거나 작업이 만료되었습니다. 다시 내보내 주세요.', { httpStatus: 404 });
        }
        let data;
        try { data = await st.json(); } catch (e) {
          throw stageError('render', `렌더 상태 응답을 읽지 못했습니다 (HTTP ${st.status})`, { httpStatus: st.status });
        }
        if (data.state === 'cancelled') throw abortError();
        if (data.state === 'error') {
          throw stageError('render', data.message || data.error || '렌더링 실패', { detail: data.detail || '' });
        }
        const p = Math.max(0.02, Math.min(0.99, data.progress || 0));
        prog.update('render', p);
        emit('render', { pct: p });
        if (data.state === 'done') break;
      }
    } finally {
      if (signal) signal.removeEventListener('abort', cancelJob);
    }
    prog.update('render', 1);
    emit('render', { pct: 1 });
    const dl = await fetchRetry(`${base}/render?job=${jobId}&download=1`, { signal, headers: engineHeaders() },
      { tries: 4, stage: 'download', label: '결과 다운로드', onRetry: (n) => emit('render', { pct: 1, retry: n }) });
    if (!dl.ok) throw stageError('download', `결과 다운로드 실패 (HTTP ${dl.status})`, { httpStatus: dl.status });
    return { blob: await dl.blob(), filename: `${baseName(project)}_${aspectTag(project)}.mp4`, warnings: aiWarnings };
  }

  /* 업로드 API 가 없는 예전 엔진: 파일을 통째로 multipart 로 보낸다 */
  async function renderLocalMultipart({ files, project, onProgress, signal, bgmFile, base, pipFiles, trackFiles }) {
    const form = new FormData();
    form.append('project', JSON.stringify(S.toJSON(project)));
    form.append('name', baseName(project));
    form.append('clipCount', String(files.length));
    /* v63 — 모션 카드는 보낼 파일이 없다. 자리(index)만 알려 주고 파일은 건너뛴다 */
    const motionIdx = [];
    files.forEach((f, i) => {
      if (f.kind === 'motion' || !f.file) { motionIdx.push(i); return; }
      form.append(`clip_${i}`, f.file, f.file.name || `clip_${i}.mp4`);
    });
    form.append('motionIndices', motionIdx.join(','));
    (pipFiles || []).forEach((p, i) => form.append(`pip_${i}`, p.file, p.file.name || `pip_${i}.png`));
    (trackFiles || []).forEach((t, i) => form.append(`track_${i}`, t.file, t.file.name || `track_${i}.bin`));
    form.append('trackIds', (trackFiles || []).map(t => t.mediaId || '').join(','));
    if (bgmFile) form.append('bgm', bgmFile, bgmFile.name || 'bgm.mp3');

    /* 업로드 API 가 없는 예전 엔진 — 한 요청으로 통째로 보내므로 전송 %를 알 수 없다.
       v61: 준비 단계는 '진행 중(불확정)'으로 두고, 렌더 단계부터 실제 %를 보여 준다. */
    const prog = createExportProgress();
    const emit = (phase, extra) => {
      if (!onProgress) return;
      onProgress(prog.overall(), Object.assign({
        phase, stage: prog.stage(), stagePct: prog.stagePct(), overall: prog.overall(),
      }, extra || {}));
    };
    prog.update('upload', 0.4);
    emit('upload', { indeterminate: true, cached: 0 });
    const res = await fetchRetry(`${base}/render?async=1`, { method: 'POST', body: form, signal, headers: engineHeaders() },
      { tries: 2, stage: 'render-start', label: '렌더 요청' });
    const ctype = res.headers.get('Content-Type') || '';
    if (!res.ok) {
      let msg = `렌더 요청 실패 (HTTP ${res.status})`;
      try { const j = await res.json(); if (j.error) msg = j.error; } catch (e) { /* ignore */ }
      const hint = authHint(res.status);
      throw stageError('render-start', hint ? `${msg} — ${hint}` : msg, { httpStatus: res.status });
    }
    if (ctype.includes('video/')) {
      prog.update('render', 1);
      emit('render', { pct: 1 });
      return { blob: await res.blob(), filename: `${baseName(project)}_${aspectTag(project)}.mp4`, warnings: [] };
    }
    prog.update('upload', 1);
    emit('render', { pct: 0 });
    return finishRender(res, { base, project, signal, prog, emit });
  }

  /* ---------- 오디오 추출 (FFmpeg) ---------- */
  async function extractAudioLocal({ file, start, end, format, signal, name }) {
    if (!file) throw new Error('오디오를 추출할 원본이 필요합니다.');
    const fmt = (format === 'mp3') ? 'mp3' : (format === 'wav' ? 'wav' : 'm4a');
    const form = new FormData();
    form.append('video', file, file.name || 'source.mp4');
    if (Number.isFinite(start)) form.append('start', String(start));
    if (Number.isFinite(end)) form.append('end', String(end));
    form.append('format', fmt);
    const base = engineBase();
    const res = await fetch(`${base}/extract-audio`, { method: 'POST', body: form, signal, headers: engineHeaders() });
    if (!res.ok) {
      let msg = `오디오 추출 실패 (HTTP ${res.status})`;
      try { const j = await res.json(); if (j.error) msg = j.error; } catch (e) { /* ignore */ }
      const hint = authHint(res.status);
      throw new Error(hint ? `${msg} — ${hint}` : msg);
    }
    const blob = await res.blob();
    if (!blob || !blob.size) throw new Error('추출된 오디오가 비어 있습니다.');
    const stem = String(name || 'audio').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '_');
    return { blob, filename: `${stem}_audio.${fmt}` };
  }

  /* ---------- 브라우저 내보내기 ---------- */
  function pickMime() {
    const list = [
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ];
    for (const m of list) {
      if (global.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m;
    }
    return '';
  }

  /* v69 — 한 시각 t 의 믹스 볼륨들. 실시간 녹화(exportBrowser)와 WebCodecs 오프라인 믹스
     (export-webcodecs.js)가 같은 값을 쓰도록 한곳에 모았다.
     반환: { clips: Map(clipKey→gain), audios: Map(itemId→gain), bgm: gain } */
  function mixGainsAt(project, player, t, keyOf) {
    const clips = new Map();
    const audios = new Map();
    const master = project.audio.muted ? 0 : (project.audio.volume === undefined ? 1 : project.audio.volume);
    const gains = player.gains(player.map(t));
    for (const clip of project.clips || []) clips.set(keyOf(clip), gains.get(keyOf(clip)) || 0);
    /* 자유 비디오 트랙의 소리 */
    for (const track of S.tracksOf ? S.tracksOf(project, 'video') : []) {
      if (track.legacy === 'clips') continue;
      const tg = S.videoTrackGain ? S.videoTrackGain(project, track) : 1;
      for (const item of S.trackItems(project, track)) {
        const start = S.num(item.tlStart, 0);
        const dur = S.clipDuration(item);
        const on = t >= start && t <= start + dur;
        const fade = on ? Math.min(1, Math.max(0, (t - start) / Math.max(0.01, item.fadeIn || 0.01)))
          * Math.min(1, Math.max(0, (start + dur - t) / Math.max(0.01, item.fadeOut || 0.01))) : 0;
        clips.set(keyOf(item), on ? master * tg * (item.muted ? 0 : 1) * fade * (item.volume === undefined ? 1 : item.volume) : 0);
      }
    }
    /* 자유 오디오 트랙 — v66 오디오 간 디졸브도 프리뷰와 같은 cos/sin 곡선으로 섞는다 */
    for (const track of S.tracksOf ? S.tracksOf(project, 'audio') : []) {
      if (track.legacy) continue;
      const audible = S.trackAudible ? S.trackAudible(project, track) : true;
      const list = (S.sortedAudioItems ? S.sortedAudioItems(project, track)
        : S.trackItems(project, track)).slice();
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        const start = S.num(item.start, 0);
        const dur = S.audioItemDuration(item);
        const next = (i + 1 < list.length && S.audioDissolvePair) ? S.audioDissolvePair(item, list[i + 1]) : null;
        const prev = (i > 0 && S.audioDissolvePair) ? S.audioDissolvePair(list[i - 1], item) : null;
        const extL = prev ? S.num(prev.left, 0) : 0;
        const extR = next ? S.num(next.right, 0) : 0;
        const local = t - start;
        const on = local >= -extL - 1e-6 && local <= dur + extR + 1e-6;
        const localForFade = Math.min(dur, Math.max(0, local));
        const fade = on ? Math.min(1, Math.max(0, localForFade / Math.max(0.01, item.fadeIn || 0.01)))
          * Math.min(1, Math.max(0, (dur - localForFade) / Math.max(0.01, item.fadeOut || 0.01))) : 0;
        let dg = 1;
        if (prev && S.audioDissolveGain) dg *= S.audioDissolveGain(prev, 'in', t);
        if (next && S.audioDissolveGain) dg *= S.audioDissolveGain(next, 'out', t);
        /* v69 — 배경음 자동 줄이기 대상 블록 */
        const duckG = (item.duck && SE.ducking) ? SE.ducking.gainAt(project.ducking, t) : 1;
        const g = on && audible && !item.muted
          ? master * (item.volume === undefined ? 0.8 : item.volume) * fade * dg * duckG : 0;
        audios.set(item.id, g);
      }
    }
    const bgm = project.bgm || {};
    /* v61 — BGM 페이드 인/아웃 (프리뷰와 같은 곡선: 블록 안 흐른 시간 기준) */
    const bStart = Math.max(0, S.num(bgm.trackStart, 0));
    const bLen = S.bgmLength ? S.bgmLength(bgm) : 0;
    const bFade = S.fadeFactor ? S.fadeFactor(bgm.fadeIn, bgm.fadeOut, t - bStart, bLen) : 1;
    const bDuck = SE.ducking ? SE.ducking.gainAt(project.ducking, t) : 1;
    return { clips, audios, bgm: (bgm.muted ? 0 : (bgm.volume || 0)) * bFade * bDuck };
  }

  /* player 로 실시간 재생하면서 캔버스 프레임을 녹화한다 (클립·전환·자막·색감·BGM 그대로) */
  async function exportBrowser({ project, player, onProgress, signal }) {
    const mime = pickMime();
    if (!mime) throw new Error('이 브라우저는 MediaRecorder 녹화를 지원하지 않습니다. FFmpeg 렌더를 사용하세요.');
    const total = S.duration(project);
    if (total <= 0) throw new Error('내보낼 클립이 없습니다.');
    S.syncTracks(project);
    /* v69 — 배경음 자동 줄이기 구간을 최신으로 (녹화 중에는 다시 계산하지 않는다) */
    if (SE.ducking) { try { SE.ducking.ensure(project); } catch (e) { /* 파형 없음 */ } }

    const canvas = document.createElement('canvas');
    canvas.width = project.output.width || 1080;
    canvas.height = project.output.height || 1920;
    const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    const stream = canvas.captureStream(30);

    const videos = [];
    const seen = new Set();
    const videoItems = (project.clips || []).slice();
    for (const track of S.tracksOf ? S.tracksOf(project, 'video') : []) {
      if (track.legacy === 'clips') continue;
      for (const item of S.trackItems(project, track)) videoItems.push(item);
    }
    /* 같은 원본을 쓰는 클립도 슬롯별 <video> 를 각각 탭한다 (한 요소를 공유하면 seek 가 겹친다) */
    const keyOf = (clip) => (SE.clipKey ? SE.clipKey(clip) : (clip.id || clip.mediaId));
    for (const clip of videoItems) {
      if (clip.kind !== 'video') continue;
      const el = SE.media && SE.media.sourceFor
        ? SE.media.sourceFor(clip, 'clip')
        : (SE.library.get(clip.mediaId) || {}).video;
      if (!el || seen.has(el)) continue;
      videos.push({ id: keyOf(clip), el });
      seen.add(el);
    }
    const audios = [];
    /* 자유 오디오 트랙(영상에서 분리한 소리 포함) — 시작이 늦은 블록도 믹스에 들어가도록 요소를 미리 만든다.
       내보내기는 요소의 소리를 그대로 탭해 섞으므로, 버퍼 재생(클립·분리 오디오·BGM)은 잠시 끄고
       오클루전으로 가려진 V1 <video> 도 멈추지 않게 한다(멈추면 탭할 소리가 사라진다). */
    if (player.setBufferPath) { try { player.setBufferPath(false); } catch (e) { /* ignore */ } }
    /* v61 — BGM 볼륨·페이드는 아래 믹서 GainNode 가 맡는다(요소 volume 은 1 로 고정) */
    if (player.bgm && player.bgm.setMixControlled) { try { player.bgm.setMixControlled(true); } catch (e) { /* ignore */ } }
    /* v66 — 자유 오디오 트랙의 볼륨·페이드·디졸브도 아래 믹서 GainNode 가 맡는다(요소 volume 은 1 로 고정).
       두 번 곱해지면 크로스페이드 곡선이 cos² 이 되어 가운데가 더 꺼진다. */
    if (player.mixer && player.mixer.setMixControlled) { try { player.mixer.setMixControlled(true); } catch (e) { /* ignore */ } }
    if (player.setOcclusionCull) { try { player.setOcclusionCull(false); } catch (e) { /* ignore */ } }
    if (player.mixer && player.mixer.prepare) { try { player.mixer.prepare(project); } catch (e) { /* ignore */ } }
    for (const track of (S.tracksOf ? S.tracksOf(project, 'audio') : [])) {
      if (track.legacy) continue;
      for (const item of S.trackItems(project, track)) {
        const el = player.mixer && player.mixer.element ? player.mixer.element(item.mediaId) : null;
        if (el && item.mediaId) audios.push({ id: item.id, el });
      }
    }
    const bgmEl = player.bgm && player.bgm.el ? player.bgm.el : null;
    let mix = null;
    try { mix = await SE.audio.createExportMix({ videos, bgmEl, audios }); } catch (e) { mix = null; }
    if (mix && mix.hasAudio) {
      for (const t of mix.stream.getAudioTracks()) stream.addTrack(t);
    }

    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 9_000_000, audioBitsPerSecond: 192_000 });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    let raf = 0;
    let stopped = false;
    const finish = new Promise((resolve, reject) => {
      rec.onerror = (e) => reject(new Error('녹화 오류: ' + ((e.error && e.error.message) || 'unknown')));
      rec.onstop = () => resolve(new Blob(chunks, { type: mime.split(';')[0] }));
    });

    const getSource = (clip) => (SE.media && SE.media.sourceFor
      ? SE.media.sourceFor(clip, 'clip')
      : ((SE.library.get(clip && clip.mediaId) || {})[clip && clip.kind === 'image' ? 'image' : 'video'] || null));
    const getPipSource = (pip) => (SE.media && SE.media.sourceFor
      ? SE.media.sourceFor(pip, 'pip')
      : ((SE.library.get(pip && pip.mediaId) || {})[pip && pip.kind === 'video' ? 'video' : 'image'] || null));
    let sfxHandle = null;
    /* v61 — 녹화 %는 'render'(녹화) 단계 바에만 적고, 전체 바는 단조 증가로 따로 쓴다 */
    const prog = createExportProgress();
    const emit = (phase, extra) => {
      if (!onProgress) return;
      onProgress(prog.overall(), Object.assign({
        phase, stage: prog.stage(), stagePct: prog.stagePct(), overall: prog.overall(),
      }, extra || {}));
    };
    prog.update('render', 0);
    emit('record', { pct: 0 });

    const draw = () => {
      if (stopped) return;
      const t = player.currentTime();
      SE.render.drawFrame(ctx, project, t, { getSource, getPipSource });
      if (mix) {
        const mg = mixGainsAt(project, player, t, keyOf);
        for (const [k, g] of mg.clips) mix.setClipGain(k, g);
        for (const [k, g] of mg.audios) mix.setAudioGain(k, g);
        mix.setBgmGain(mg.bgm);
      }
      prog.update('record', t / Math.max(0.01, total));
      emit('record', { pct: t / Math.max(0.01, total) });
      raf = requestAnimationFrame(draw);
    };

    const stopAll = () => {
      if (stopped) return;
      stopped = true;
      cancelAnimationFrame(raf);
      player.pause();
      if (rec.state !== 'inactive') rec.stop();
    };

    const onAbort = () => stopAll();
    if (signal) signal.addEventListener('abort', onAbort);

    player.pause();
    player.seek(0);
    SE.render.drawFrame(ctx, project, 0, { getSource, getPipSource });
    rec.start(250);
    if (mix && project.sfx && project.sfx.length) sfxHandle = mix.scheduleSfx(project);
    player.play();
    draw();

    const guard = setTimeout(stopAll, (total + 20) * 1000);
    const tick = setInterval(() => { if (player.currentTime() >= total - 0.02) stopAll(); }, 200);

    let blob;
    try {
      blob = await finish;
    } finally {
      clearTimeout(guard);
      clearInterval(tick);
      stopped = true;
      cancelAnimationFrame(raf);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (player.setBufferPath) { try { player.setBufferPath(true); } catch (e) { /* ignore */ } }
      if (player.bgm && player.bgm.setMixControlled) { try { player.bgm.setMixControlled(false); } catch (e) { /* ignore */ } }
      if (player.mixer && player.mixer.setMixControlled) { try { player.mixer.setMixControlled(false); } catch (e) { /* ignore */ } }
      if (player.bgm && player.bgm.apply) { try { player.bgm.apply(project); } catch (e) { /* ignore */ } }
      if (player.setOcclusionCull) { try { player.setOcclusionCull(true); } catch (e) { /* ignore */ } }
      if (sfxHandle) { try { sfxHandle.stop(); } catch (e) { /* ignore */ } }
      stream.getTracks().forEach(t => t.stop());
      if (mix) { try { mix.stop(); } catch (e) { /* ignore */ } }
    }
    if (signal && signal.aborted) throw new DOMException('canceled', 'AbortError');
    if (!blob || !blob.size) throw new Error('녹화된 데이터가 없습니다. 다시 시도해 주세요.');
    const ext = mime.includes('mp4') ? 'mp4' : 'webm';
    return { blob, filename: `${baseName(project)}_${aspectTag(project)}.${ext}`, mime };
  }

  /* ---------- 처리 위치 안내 ---------- */
  /* 내보내기 화면이 '어디서 처리되고 어디로 보내지는지'를 실제 동작과 같게 보여 주려고 쓴다.
     opts.engineOk / opts.source 를 주면 화면이 확인한 연결 상태를 그대로 반영한다. */
  function processingPlan(opts) {
    opts = opts || {};
    const source = String(opts.source || activeSource || 'none');
    const base = String(opts.base || engineBase() || '');
    const ok = opts.engineOk !== undefined ? !!opts.engineOk : (source !== 'none' && source !== '');
    const localish = source === 'local' || (!source || source === 'none' ? isLocalUrl(base) : false);
    const browserMime = pickMime();
    const browser = {
      id: 'browser', label: '브라우저에서 내보내기',
      available: !!browserMime, mime: browserMime,
      where: '이 기기 브라우저', processor: 'Canvas + MediaRecorder (실시간 녹화)',
      destination: '기기 밖으로 보내지 않음',
      transfer: '원본 영상·BGM 은 이 기기 안에서만 쓰고, 완성 파일만 다운로드합니다.',
    };
    let engine;
    if (source === 'local' || (ok && localish)) {
      engine = {
        id: 'engine', label: 'FFmpeg 고화질 MP4', available: ok,
        where: '로컬 엔진 (이 컴퓨터)', processor: '이 컴퓨터의 FFmpeg',
        destination: base || LOCAL_BASE,
        transfer: '이 컴퓨터 안에서만 처리합니다 — 원본을 인터넷으로 보내지 않습니다.',
      };
    } else if (source === 'remote' || source === 'embedded' || (ok && base && !localish)) {
      engine = {
        id: 'engine', label: 'FFmpeg 고화질 MP4', available: ok,
        where: source === 'embedded' ? '같은 사이트에 동봉된 엔진' : '원격 FFmpeg 서버',
        processor: '원격 서버의 FFmpeg', destination: base,
        transfer: '원본 영상·BGM 을 이 주소로 업로드합니다 (내용 해시로 이미 올린 파일은 건너뜀).',
      };
    } else {
      const plan = resolveEngineBase();
      const next = (plan.candidates[0] || {});
      engine = {
        id: 'engine', label: 'FFmpeg 고화질 MP4', available: false,
        where: '렌더 엔진 연결 안 됨', processor: '연결되면 원격 FFmpeg',
        destination: next.url || base || '',
        transfer: next.url
          ? '엔진을 연결하면 원본이 이 주소로 업로드됩니다 (처리 위치: ' + (next.source === 'local' ? '이 컴퓨터' : '원격 서버') + ').'
          : '렌더 엔진 주소를 설정하면 원본을 그 서버로 보내 처리합니다.',
      };
    }
    return { browser, engine, active: (ok ? 'engine' : 'browser'), source: source || 'none', base };
  }

  SE.exporters = {
    ENGINE_KEY, REMOTE_KEY, MODE_KEY, FALLBACK_KEY, TOKEN_KEY, LOCAL_BASE, LOCAL_PROBE_MS, REMOTE_PROBE_MS,
    baseName, aspectTag, downloadBlob, saveProject, readProjectFile,
    normalizeEngineUrl, normalizeRemoteUrl, isLocalUrl, isMobileDevice,
    engineBase, setEngineBase, resetEngineBase, applyEngineQueryParam,
    remoteEngineUrl, setRemoteEngineUrl, engineMode, setEngineMode, fallbackRemote, setFallbackRemote,
    engineToken, setEngineToken, hasEngineToken, engineHeaders, authHint, tokenOrigins, originOf,
    engineConfig, resolveEngineBase, checkEngine, checkBestEngine, processingPlan,
    activeEngine: () => ({ url: engineBase(), source: activeSource || 'none' }),
    renderLocal, renderLocalMultipart, extractAudioLocal, exportBrowser, pickMime, mixGainsAt,
    uploadConfig, uploadFile, fileKey, fetchRetry, stageError, RETRY_STATUS,
    lastUpload: () => lastUpload,
    /* v61 — 단계별 진행 · 저장 위치(출력 폴더·다른 이름으로 저장) */
    createExportProgress, PROGRESS_WEIGHT,
    outSupported, outMode, setOutMode, outAsk, setOutAsk, outTargetInfo,
    pickOutDir, resetOutTarget, prepareSaveTarget, saveResult, uniqueFileName,
    lastSave: () => lastSave,
  };
})(window);
