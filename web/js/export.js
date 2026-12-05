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
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 4000);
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
      const res = await fetch(`${base}/upload/chunk`, {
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
      });
      if (!res.ok) {
        let msg = `청크 업로드 실패 (HTTP ${res.status})`;
        try { const j = await res.json(); if (j.error) msg = j.error; } catch (e) { /* ignore */ }
        const hint = authHint(res.status);
        throw new Error(hint ? `${msg} — ${hint}` : msg);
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

  /* ---------- FFmpeg 렌더 (멀티 클립) ---------- */
  /* files: [{file, name}] (클립 순서) · bgmFile · onProgress(p, info) */
  async function renderLocal({ files, project, onProgress, signal, bgmFile, pipFiles, trackFiles }) {
    const list = (files || []).filter(Boolean);
    const tracks = (trackFiles || []).filter(f => f && f.file);
    const pips = (pipFiles || []).filter(p => p && p.file);
    /* V1 클립이 없어도 V2·V3 레이어나 PIP 가 있으면 검정 베이스 위에 합쳐 렌더한다 */
    if (!list.length && !tracks.length && !pips.length) throw new Error('내보낼 클립의 미디어가 없습니다.');
    if (list.some(f => !f.file)) throw new Error('일부 클립의 원본 파일이 없습니다. 미디어를 다시 추가해 주세요.');

    const base = engineBase();
    const started = (global.performance ? performance.now() : Date.now());
    lastUpload = { files: 0, cached: 0, bytes: 0, parts: 0, ms: 0 };
    const totalBytes = list.reduce((n, f) => n + (f.file.size || 0), 0)
      + tracks.reduce((n, f) => n + (f.file.size || 0), 0)
      + pips.reduce((n, p) => n + (p.file.size || 0), 0)
      + (bgmFile ? bgmFile.size || 0 : 0);
    const ctx = {
      bytes: 0, cached: 0, cachedBytes: 0, parts: 0, reused: 0, totalBytes,
      onHash(pct, file) {
        onProgress && onProgress(Math.min(0.05, (pct || 0) * 0.05), {
          phase: 'hash', name: (file && file.name) || '', pct: pct || 0,
        });
      },
      onBytes(c) {
        const pct = totalBytes ? c.bytes / totalBytes : 0;
        const secs = Math.max(0.001, ((global.performance ? performance.now() : Date.now()) - started) / 1000);
        onProgress && onProgress(Math.min(0.6, pct * 0.6), {
          phase: 'upload', bytes: c.bytes, total: totalBytes,
          speed: fmtSpeed(c.bytes / secs), cached: c.cached, parts: c.parts,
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
      throw err;
    }

    lastUpload = {
      files: list.length + pips.length + tracks.length + (bgmFile ? 1 : 0),
      cached: ctx.cached,
      bytes: ctx.bytes,
      parts: ctx.parts,
      reusedChunks: ctx.reused || 0,
      ms: Math.round(((global.performance ? performance.now() : Date.now()) - started)),
    };
    onProgress && onProgress(0.6, { phase: 'render', cached: ctx.cached, bytes: ctx.bytes });

    /* 1b) AI 누끼 — 마스크가 없는 클립/PIP 만 엔진에서 만든다 (rembg 없으면 안내만) */
    let aiWarnings = [];
    if (SE.ai && SE.ai.ensureMasks) {
      try {
        aiWarnings = await SE.ai.ensureMasks(project, media, (msg) => {
          onProgress && onProgress(0.6, { phase: 'ai', message: msg });
        });
      } catch (e) {
        aiWarnings = ['AI 누끼 준비 실패: ' + (e && e.message ? e.message : e)];
      }
    }

    /* 2) 업로드된 mediaId 로 렌더 요청 */
    const payload = {
      project: S.toJSON(project),
      name: baseName(project),
      media,
      bgm: bgmId,
    };
    const res = await fetch(`${base}/render?async=1`, {
      method: 'POST',
      headers: engineHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
      signal,
    });
    const ctype = res.headers.get('Content-Type') || '';
    if (!res.ok) {
      let msg = `렌더 요청 실패 (HTTP ${res.status})`;
      try { const j = await res.json(); if (j.error) msg = j.error; } catch (e) { /* ignore */ }
      const hint = authHint(res.status);
      throw new Error(hint ? `${msg} — ${hint}` : msg);
    }
    if (ctype.includes('video/')) {
      onProgress && onProgress(1);
      return { blob: await res.blob(), filename: `${baseName(project)}_${aspectTag(project)}.mp4`, warnings: aiWarnings };
    }
    const first = await res.json();
    const jobId = first.job;
    if (!jobId) throw new Error('렌더 작업을 시작하지 못했습니다.');

    for (;;) {
      if (signal && signal.aborted) throw new DOMException('canceled', 'AbortError');
      await new Promise(r => setTimeout(r, 700));
      const st = await fetch(`${base}/render?job=${jobId}`, { cache: 'no-store', signal, headers: engineHeaders() });
      const data = await st.json();
      if (data.state === 'error') throw new Error(data.message || data.error || '렌더링 실패');
      const p = Math.max(0.02, Math.min(0.99, data.progress || 0));
      onProgress && onProgress(0.6 + p * 0.39, { phase: 'render' });
      if (data.state === 'done') break;
    }
    onProgress && onProgress(0.99, { phase: 'render' });
    const dl = await fetch(`${base}/render?job=${jobId}&download=1`, { signal, headers: engineHeaders() });
    if (!dl.ok) throw new Error(`결과 다운로드 실패 (HTTP ${dl.status})`);
    return { blob: await dl.blob(), filename: `${baseName(project)}_${aspectTag(project)}.mp4`, warnings: aiWarnings };
  }

  /* 업로드 API 가 없는 예전 엔진: 파일을 통째로 multipart 로 보낸다 */
  async function renderLocalMultipart({ files, project, onProgress, signal, bgmFile, base, pipFiles, trackFiles }) {
    const form = new FormData();
    form.append('project', JSON.stringify(S.toJSON(project)));
    form.append('name', baseName(project));
    form.append('clipCount', String(files.length));
    files.forEach((f, i) => form.append(`clip_${i}`, f.file, f.file.name || `clip_${i}.mp4`));
    (pipFiles || []).forEach((p, i) => form.append(`pip_${i}`, p.file, p.file.name || `pip_${i}.png`));
    (trackFiles || []).forEach((t, i) => form.append(`track_${i}`, t.file, t.file.name || `track_${i}.bin`));
    form.append('trackIds', (trackFiles || []).map(t => t.mediaId || '').join(','));
    if (bgmFile) form.append('bgm', bgmFile, bgmFile.name || 'bgm.mp3');

    onProgress && onProgress(0.05, { phase: 'upload' });
    const res = await fetch(`${base}/render?async=1`, { method: 'POST', body: form, signal, headers: engineHeaders() });
    const ctype = res.headers.get('Content-Type') || '';
    if (!res.ok) {
      let msg = `렌더 요청 실패 (HTTP ${res.status})`;
      try { const j = await res.json(); if (j.error) msg = j.error; } catch (e) { /* ignore */ }
      const hint = authHint(res.status);
      throw new Error(hint ? `${msg} — ${hint}` : msg);
    }
    if (ctype.includes('video/')) {
      onProgress && onProgress(1);
      return { blob: await res.blob(), filename: `${baseName(project)}_${aspectTag(project)}.mp4`, warnings: [] };
    }
    const first = await res.json();
    const jobId = first.job;
    if (!jobId) throw new Error('렌더 작업을 시작하지 못했습니다.');
    for (;;) {
      if (signal && signal.aborted) throw new DOMException('canceled', 'AbortError');
      await new Promise(r => setTimeout(r, 700));
      const st = await fetch(`${base}/render?job=${jobId}`, { cache: 'no-store', signal, headers: engineHeaders() });
      const data = await st.json();
      if (data.state === 'error') throw new Error(data.message || data.error || '렌더링 실패');
      onProgress && onProgress(Math.max(0.05, Math.min(0.99, data.progress || 0)), { phase: 'render' });
      if (data.state === 'done') break;
    }
    const dl = await fetch(`${base}/render?job=${jobId}&download=1`, { signal, headers: engineHeaders() });
    if (!dl.ok) throw new Error(`결과 다운로드 실패 (HTTP ${dl.status})`);
    return { blob: await dl.blob(), filename: `${baseName(project)}_${aspectTag(project)}.mp4` };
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

  /* player 로 실시간 재생하면서 캔버스 프레임을 녹화한다 (클립·전환·자막·색감·BGM 그대로) */
  async function exportBrowser({ project, player, onProgress, signal }) {
    const mime = pickMime();
    if (!mime) throw new Error('이 브라우저는 MediaRecorder 녹화를 지원하지 않습니다. FFmpeg 렌더를 사용하세요.');
    const total = S.duration(project);
    if (total <= 0) throw new Error('내보낼 클립이 없습니다.');
    S.syncTracks(project);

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

    const draw = () => {
      if (stopped) return;
      const t = player.currentTime();
      SE.render.drawFrame(ctx, project, t, { getSource, getPipSource });
      if (mix) {
        const master = project.audio.muted ? 0 : (project.audio.volume === undefined ? 1 : project.audio.volume);
        const gains = player.gains(player.map(t));
        for (const clip of project.clips || []) mix.setClipGain(keyOf(clip), gains.get(keyOf(clip)) || 0);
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
            mix.setClipGain(keyOf(item), on ? master * tg * (item.muted ? 0 : 1) * fade * (item.volume === undefined ? 1 : item.volume) : 0);
          }
        }
        /* 자유 오디오 트랙 */
        for (const track of S.tracksOf ? S.tracksOf(project, 'audio') : []) {
          if (track.legacy) continue;
          const audible = S.trackAudible ? S.trackAudible(project, track) : true;
          for (const item of S.trackItems(project, track)) {
            const start = S.num(item.start, 0);
            const dur = S.audioItemDuration(item);
            const local = t - start;
            const on = local >= 0 && local <= dur;
            const fade = on ? Math.min(1, Math.max(0, local / Math.max(0.01, item.fadeIn || 0.01)))
              * Math.min(1, Math.max(0, (dur - local) / Math.max(0.01, item.fadeOut || 0.01))) : 0;
            mix.setAudioGain(item.id, on && audible && !item.muted ? master * (item.volume === undefined ? 0.8 : item.volume) * fade : 0);
          }
        }
        const bgm = project.bgm || {};
        mix.setBgmGain(bgm.muted ? 0 : (bgm.volume || 0));
      }
      onProgress && onProgress(Math.min(0.98, t / total));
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
    renderLocal, renderLocalMultipart, extractAudioLocal, exportBrowser, pickMime,
    uploadConfig, uploadFile, fileKey,
    lastUpload: () => lastUpload,
  };
})(window);
