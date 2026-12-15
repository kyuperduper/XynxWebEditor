/* ============================================================
   storage.js — IndexedDB 자동 보존 (xynx_studio_db)

   저장하는 것
     1) 엔진 설정       localStorage['xynx_engine_url' · 'xynx_remote_engine_url' ·
                        'xynx_engine_mode' · 'xynx_engine_fallback'] + IndexedDB(state.engineUrl·engineConfig)
     2) 편집 프로젝트   projects 스토어 — 여러 프로젝트(멀티 프로젝트 보관함)
                        + 지금 연 프로젝트(state.activeProjectId)
                        + 예전 단일 저장본(state.project) 하위 호환
     3) 미디어 파일     여러 개 (media:{id}) — 영상·사진·BGM 원본 Blob
   설계 원칙
     · 저장 실패(용량 초과 등)로 편집이 멈추지 않는다 → 토스트만.
     · 프로젝트 JSON 은 localStorage 에도 미러링해 탭이 갑자기 닫혀도 되살린다.
     · 지워진 클립의 미디어는 저장 공간을 아끼기 위해 정리한다 — 단, 다른 프로젝트가
       참조하는 미디어는 절대 지우지 않는다 (pruneMedia).
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  const DB_NAME = 'xynx_studio_db';
  const DB_VERSION = 2;              /* v2: projects 스토어(멀티 프로젝트) 추가 */
  const STORE_STATE = 'state';
  const STORE_MEDIA = 'media';
  const STORE_PROJECTS = 'projects';

  const ENGINE_KEY = 'xynx_engine_url';
  const REMOTE_ENGINE_KEY = 'xynx_remote_engine_url';
  const ENGINE_MODE_KEY = 'xynx_engine_mode';
  const ENGINE_FALLBACK_KEY = 'xynx_engine_fallback';
  const PROJECT_MIRROR_KEY = 'xynx_studio_project';
  const ENGINE_MIRROR_KEY = 'xynx_studio_engine_url';
  const ENGINE_CONFIG_ID = 'engineConfig';
  const PROJECT_ID = 'project';
  const ACTIVE_PROJECT_KEY = 'activeProjectId';
  const DEFAULT_PROJECT_NAME = '내 프로젝트';
  const BGM_ID = 'bgm';
  const LEGACY_VIDEO_ID = 'current-video';
  const LEGACY_BGM_ID = 'current-bgm';

  const SAVE_DELAY = 300;

  let dbPromise = null;
  let dbFailed = false;
  let saveTimer = null;
  let pendingGetter = null;
  let notifiedQuota = false;
  let lastSaveAt = 0;
  let lastError = '';

  /* ------------------------------ 저장 상태 · 쓰기 세대(rev) ------------------------------
     저장 상태는 화면 배지에 그대로 보인다: idle → dirty(변경됨) → saving(저장 중)
     → saved(저장됨) / error(오류) / conflict(다른 탭이 먼저 저장).
     rev 는 프로젝트마다 하나씩 늘어나는 저장 세대다. 저장할 때 읽었던 세대(baseRev)보다
     저장소의 세대가 더 크고 그 쓰기가 다른 탭(writer)이면, 이 탭의 편집으로 남의 최신
     편집을 덮지 않고 사본으로 보관한다. */
  const SESSION_WRITER = 'w_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  let saveStatus = 'idle';
  let lastConflict = null;
  const statusListeners = new Set();
  const lastRev = new Map();      /* projectId → 이 탭이 마지막으로 읽거나 쓴 rev */
  const lastSavedFingerprint = new Map();  /* projectId → 이 탭이 마지막으로 본 내용 지문 */
  const diverted = new Map();     /* projectId → 충돌 뒤 이 탭의 편집을 이어서 저장하는 사본 id */
  let lastSaveResult = null;      /* 마지막 saveProjectNow 결과 (성공 시 true 를 돌려주므로 상세는 여기) */

  function setSaveStatus(status, info) {
    saveStatus = status;
    if (status === 'saved') { lastSaveAt = (info && info.at) || Date.now(); lastError = ''; }
    const payload = saveStatusInfo();
    for (const fn of Array.from(statusListeners)) {
      try { fn(payload, info || null); } catch (e) { /* ignore */ }
    }
    return payload;
  }

  function saveStatusInfo() {
    return {
      status: saveStatus, error: lastError, at: lastSaveAt,
      writer: SESSION_WRITER, conflict: lastConflict,
    };
  }

  function onSaveStatus(fn) {
    if (typeof fn !== 'function') return () => {};
    statusListeners.add(fn);
    return () => statusListeners.delete(fn);
  }

  /* 저장소에서 막 읽어 온 상태 — 저장은 하지 않고 배지만 '저장됨'으로 맞춘다.
     (탭을 열기만 해도 새 세대를 쓰면 다른 탭의 편집과 불필요하게 충돌한다) */
  function markClean(at) {
    setSaveStatus('saved', { at });
    return saveStatusInfo();
  }

  function revOf(id) {
    return num(lastRev.get(String(id || '')), 0);
  }

  /* ---------------------------------------------------------------- 유틸 */
  function notify(message, kind) {
    try {
      if (SE.ui && typeof SE.ui.toast === 'function') SE.ui.toast(message, kind || '', 4200);
      else if (global.console) console.warn('[storage]', message);
    } catch (e) { /* ignore */ }
  }
  function isQuotaError(err) {
    if (!err) return false;
    return err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED'
      || err.code === 22 || err.code === 1014 || /quota/i.test(String(err.message || ''));
  }
  function reportError(err, what) {
    lastError = what + ': ' + (err && (err.name || err.message) || err);
    if (isQuotaError(err)) {
      if (!notifiedQuota) {
        notifiedQuota = true;
        notify('브라우저 저장 공간이 부족해 자동 저장을 건너뛰었습니다. 큰 영상은 저장되지 않을 수 있어요.', 'err');
      }
    } else if (global.console) {
      console.warn('[storage]', lastError);
    }
  }
  function lsGet(k) { try { return global.localStorage.getItem(k); } catch (e) { return null; } }
  /* 미러처럼 '있으면 좋은' 사본은 저장 공간이 모자라도 경고하지 않는다 */
  function lsSetQuiet(k, v) { try { global.localStorage.setItem(k, v); return true; } catch (e) { return false; } }
  function lsSet(k, v) { try { global.localStorage.setItem(k, v); return true; } catch (e) { reportError(e, 'localStorage 저장'); return false; } }
  function lsDel(k) { try { global.localStorage.removeItem(k); } catch (e) { /* ignore */ } }

  /* ---------------------------------------------------------------- DB */
  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      let idb = null;
      try { idb = global.indexedDB; } catch (e) { idb = null; }
      if (!idb) { dbFailed = true; reject(new Error('IndexedDB 를 사용할 수 없습니다.')); return; }
      let req;
      try { req = idb.open(DB_NAME, DB_VERSION); } catch (e) { dbFailed = true; reject(e); return; }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_STATE)) db.createObjectStore(STORE_STATE);
        if (!db.objectStoreNames.contains(STORE_MEDIA)) db.createObjectStore(STORE_MEDIA);
        /* v2 — 프로젝트 보관함. 기존 state.project 는 그대로 두고 첫 실행 때 옮긴다. */
        if (!db.objectStoreNames.contains(STORE_PROJECTS)) db.createObjectStore(STORE_PROJECTS);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbFailed = true; reject(req.error || new Error('IndexedDB 열기 실패')); };
    }).catch((err) => { dbFailed = true; reportError(err, 'IndexedDB 열기'); throw err; });
    return dbPromise;
  }

  function withStore(store, mode, fn) {
    return openDb().then((db) => new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(store, mode); } catch (e) { reject(e); return; }
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new Error('IndexedDB 트랜잭션 실패'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB 트랜잭션이 취소되었습니다.'));
      try { result = fn(tx.objectStore(store)); } catch (e) {
        try { tx.abort(); } catch (e2) { /* ignore */ }
        reject(e);
      }
    }));
  }

  function idbGet(store, key) {
    return withStore(store, 'readonly', (os) => {
      const req = os.get(key);
      return { get value() { return req.result; } };
    }).then((box) => (box && box.value !== undefined ? box.value : undefined));
  }
  function idbPut(store, key, value) {
    return withStore(store, 'readwrite', (os) => { os.put(value, key); return true; });
  }
  function idbDelete(store, key) {
    return withStore(store, 'readwrite', (os) => { os.delete(key); return true; });
  }
  function idbClear(store) {
    return withStore(store, 'readwrite', (os) => { os.clear(); return true; });
  }
  function idbKeys(store) {
    return withStore(store, 'readonly', (os) => {
      const req = os.getAllKeys();
      return { get value() { return req.result; } };
    }).then((box) => (box && box.value) || []);
  }

  let readyPromise = null;
  function ready() {
    if (!readyPromise) readyPromise = openDb().then(() => true).catch(() => false);
    return readyPromise;
  }

  /* ---------------------------------------------------------------- 엔진 URL */
  function saveEngineUrl(url) {
    const v = String(url == null ? '' : url).trim();
    if (!v) return Promise.resolve('');
    lsSet(ENGINE_KEY, v);
    lsSet(ENGINE_MIRROR_KEY, v);
    return idbPut(STORE_STATE, 'engineUrl', { url: v, savedAt: Date.now() })
      .catch((err) => { reportError(err, '엔진 주소 저장'); });
  }

  async function loadEngineUrl() {
    const fromLs = lsGet(ENGINE_KEY);
    let url = fromLs || '';
    let source = fromLs ? 'localStorage' : '';
    if (!url) {
      try {
        const rec = await idbGet(STORE_STATE, 'engineUrl');
        if (rec && rec.url) {
          url = String(rec.url); source = 'indexedDB';
          lsSet(ENGINE_KEY, url); lsSet(ENGINE_MIRROR_KEY, url);
        }
      } catch (e) { /* IDB 없음 */ }
      if (!url) {
        const mirror = lsGet(ENGINE_MIRROR_KEY);
        if (mirror) { url = String(mirror); source = 'mirror'; lsSet(ENGINE_KEY, url); }
      }
    }
    return { url, source, restored: source === 'indexedDB' || source === 'mirror' };
  }

  function clearEngineUrl() {
    lsDel(ENGINE_KEY); lsDel(ENGINE_MIRROR_KEY);
    return idbDelete(STORE_STATE, 'engineUrl').catch((err) => reportError(err, '엔진 주소 삭제'));
  }

  /* ---------------------------------------------------------------- 엔진 설정
     localStorage 가 진실(동기 읽기)이고, IndexedDB 는 백업이다.
     · xynx_engine_url          이번에 쓸 엔진 주소(하위 호환)
     · xynx_remote_engine_url   외부(원격) 서버 주소 — 모바일·폴백용
     · xynx_engine_mode         'auto' | 'local' | 'remote'
     · xynx_engine_fallback     '1' | '0' — 로컬 미응답 시 외부 서버 자동 사용
  */
  function saveEngineConfig(cfg) {
    cfg = cfg || {};
    const url = String(cfg.url == null ? '' : cfg.url).trim();
    const remoteUrl = String(cfg.remoteUrl == null ? '' : cfg.remoteUrl).trim();
    const mode = ['auto', 'local', 'remote'].indexOf(cfg.mode) >= 0 ? cfg.mode : 'auto';
    const fallback = cfg.fallback === undefined ? true : !!cfg.fallback;
    if (url) { lsSet(ENGINE_KEY, url); lsSet(ENGINE_MIRROR_KEY, url); } else { lsDel(ENGINE_KEY); }
    if (remoteUrl) lsSet(REMOTE_ENGINE_KEY, remoteUrl); else lsDel(REMOTE_ENGINE_KEY);
    lsSet(ENGINE_MODE_KEY, mode);
    lsSet(ENGINE_FALLBACK_KEY, fallback ? '1' : '0');
    return idbPut(STORE_STATE, ENGINE_CONFIG_ID, { url, remoteUrl, mode, fallback, savedAt: Date.now() })
      .catch((err) => { reportError(err, '엔진 설정 저장'); });
  }

  function readEngineConfig() {
    const mode = lsGet(ENGINE_MODE_KEY) || '';
    const fallback = lsGet(ENGINE_FALLBACK_KEY);
    return {
      url: lsGet(ENGINE_KEY) || '',
      remoteUrl: lsGet(REMOTE_ENGINE_KEY) || '',
      mode: ['auto', 'local', 'remote'].indexOf(mode) >= 0 ? mode : 'auto',
      fallback: (fallback === null || fallback === '') ? true : fallback === '1',
    };
  }

  /* localStorage 가 비어 있을 때(기기 저장이 급히 지워졌거나 사생활 모드)만 IDB 백업에서 되살린다 */
  async function loadEngineConfig() {
    let rec = null;
    try { rec = await idbGet(STORE_STATE, ENGINE_CONFIG_ID); } catch (e) { rec = null; }
    let restored = false;
    if (rec && typeof rec === 'object') {
      if (!lsGet(ENGINE_KEY) && rec.url) { lsSet(ENGINE_KEY, String(rec.url)); lsSet(ENGINE_MIRROR_KEY, String(rec.url)); restored = true; }
      if (!lsGet(REMOTE_ENGINE_KEY) && rec.remoteUrl) { lsSet(REMOTE_ENGINE_KEY, String(rec.remoteUrl)); restored = true; }
      if (!lsGet(ENGINE_MODE_KEY) && rec.mode) { lsSet(ENGINE_MODE_KEY, String(rec.mode)); restored = true; }
      if (lsGet(ENGINE_FALLBACK_KEY) === null && rec.fallback !== undefined) {
        lsSet(ENGINE_FALLBACK_KEY, rec.fallback ? '1' : '0'); restored = true;
      }
    }
    return { restored, config: readEngineConfig() };
  }

  function clearEngineConfig() {
    lsDel(ENGINE_KEY); lsDel(ENGINE_MIRROR_KEY); lsDel(REMOTE_ENGINE_KEY);
    lsDel(ENGINE_MODE_KEY); lsDel(ENGINE_FALLBACK_KEY);
    return Promise.all([
      idbDelete(STORE_STATE, 'engineUrl').catch((err) => reportError(err, '엔진 주소 삭제')),
      idbDelete(STORE_STATE, ENGINE_CONFIG_ID).catch((err) => reportError(err, '엔진 설정 삭제')),
    ]);
  }

  /* ---------------------------------------------------------------- 미디어 */
  /* key 는 mediaId ('m_xxx') 또는 BGM 관례 키 'bgm'.
     meta 를 넘기면 메타데이터(duration·width·height·thumb·strip·peaks)를 같은 레코드에 함께 저장한다 —
     새로고침 복원 때 다시 디코딩·프레임 캑처·파형 분석을 하지 않고 그대로 재사용한다. */
  async function saveMedia(id, file, meta) {
    if (!id || !file) return false;
    try {
      const rec = {
        id,
        name: file.name || (id === BGM_ID ? 'bgm.mp3' : 'clip.mp4'),
        type: file.type || '',
        size: file.size || 0,
        blob: file,
        savedAt: Date.now(),
      };
      const m = sanitizeMediaMeta(meta);
      if (m) rec.meta = m;
      await idbPut(STORE_MEDIA, id, rec);
      notifiedQuota = false;
      return true;
    } catch (err) {
      reportError(err, '미디어 저장');
      try { await idbDelete(STORE_MEDIA, id); } catch (e) { /* ignore */ }
      return false;
    }
  }

  /* 메타데이터만 갱신 — 예전 저장본(meta 없음)을 한 번 복원한 뒤 채워 둔다 */
  async function saveMediaMeta(id, meta) {
    if (!id) return false;
    const m = sanitizeMediaMeta(meta);
    if (!m) return false;
    try {
      const rec = await idbGet(STORE_MEDIA, id);
      if (!rec || !rec.blob) return false;
      rec.meta = m;
      rec.metaSavedAt = Date.now();
      await idbPut(STORE_MEDIA, id, rec);
      return true;
    } catch (e) { return false; }
  }

  /* 저장하는 메타데이터는 값만 — 숫자·문자열·파형(Float32Array)만 */
  function sanitizeMediaMeta(meta) {
    if (!meta || typeof meta !== 'object') return null;
    const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const out = {
      duration: n(meta.duration),
      width: n(meta.width),
      height: n(meta.height),
      hasAudio: !!meta.hasAudio,
      thumb: typeof meta.thumb === 'string' ? meta.thumb : '',
      strip: typeof meta.strip === 'string' ? meta.strip : '',
      peaks: (meta.peaks && typeof meta.peaks.length === 'number' && meta.peaks.length)
        ? meta.peaks : null,
    };
    /* 아무것도 없는 빈 메타는 저장하지 않는다 */
    if (!out.thumb && !out.strip && !out.peaks && !out.duration && !out.width && !out.height) return null;
    return out;
  }

  async function loadMedia(id) {
    if (!id) return null;
    try {
      const rec = await idbGet(STORE_MEDIA, id);
      if (!rec || !rec.blob) return null;
      const blob = rec.blob;
      let file;
      try {
        file = new File([blob], rec.name || 'media', { type: rec.type || blob.type || '', lastModified: rec.savedAt || Date.now() });
      } catch (e) {
        file = blob;
        try { Object.defineProperty(file, 'name', { value: rec.name || 'media' }); } catch (e2) { /* ignore */ }
      }
      return { id, file, name: rec.name || 'media', type: rec.type || '', size: rec.size || blob.size || 0,
               savedAt: rec.savedAt || 0, meta: rec.meta || null };
    } catch (err) {
      reportError(err, '미디어 복원');
      return null;
    }
  }

  function deleteMedia(id) {
    if (!id) return Promise.resolve(false);
    return idbDelete(STORE_MEDIA, id).catch((err) => reportError(err, '미디어 삭제'));
  }

  async function listMedia() {
    try {
      const keys = await idbKeys(STORE_MEDIA);
      const out = [];
      for (const key of keys) {
        const rec = await idbGet(STORE_MEDIA, key);
        if (rec) out.push({ id: key, name: rec.name || '', type: rec.type || '', size: rec.size || 0, savedAt: rec.savedAt || 0 });
      }
      return out;
    } catch (e) { return []; }
  }

  /* 프로젝트 JSON 이 참조하는 미디어를 트랙까지 모두 모은다.
     V1(clips) · V2·V3 레이어 · A2·A3 오디오 · PIP · BGM — 하나라도 빠지면
     그 파일만 사라진 프로젝트를 '누락 없음'으로 잘못 안내한다.
     돌려주는 항목: { id, where, name, kind } (where 는 사람이 읽는 위치 이름) */
  function collectMediaRefs(json, out) {
    out = out || [];
    if (!json || typeof json !== 'object') return out;
    const push = (v, where, name, kind) => {
      if (v && typeof v === 'string' && v !== BGM_ID) {
        const sourceKind = kind === 'freeze' ? 'video' : String(kind || '');
        out.push({ id: v, where: where || '', name: String(name || ''), kind: sourceKind });
      }
    };
    (json.clips || []).forEach((c, i) => push(c && c.mediaId, 'V1 클립 ' + (i + 1), c && c.name, c && c.kind));
    (json.pips || []).forEach((p, i) => push(p && p.mediaId, 'PIP ' + (i + 1), p && p.name, p && p.kind));
    for (const t of json.tracks || []) {
      if (!t || typeof t !== 'object' || t.legacy) continue;   /* legacy 항목은 위 배열과 같은 객체 */
      const label = String(t.name || (t.type === 'video' ? 'V' : t.type === 'subtitle' ? 'S' : 'A'));
      const items = Array.isArray(t.items) ? t.items : [];
      items.forEach((it, i) => {
        const kind = (it && it.kind) || (t.type === 'audio' ? 'audio' : 'video');
        push(it && it.mediaId, label + ' ' + (i + 1), it && it.name, kind);
      });
    }
    const bgm = json.bgm;
    if (bgm && bgm.mediaId && bgm.mediaId !== BGM_ID) push(bgm.mediaId, 'BGM', bgm.name, 'audio');
    return out;
  }

  /* 지금 기기에 없는 미디어만 mediaId 기준으로 묶어 [ { id, name, kind, where: [...] } ] */
  function missingMediaRefs(json, has) {
    const hasFn = typeof has === 'function' ? has : () => false;
    const map = new Map();
    for (const ref of collectMediaRefs(json)) {
      if (hasFn(ref.id)) continue;
      let hit = map.get(ref.id);
      if (!hit) { hit = { id: ref.id, name: ref.name, kind: ref.kind, where: [] }; map.set(ref.id, hit); }
      if (ref.where && hit.where.indexOf(ref.where) < 0) hit.where.push(ref.where);
      if (!hit.name && ref.name) hit.name = ref.name;
    }
    return Array.from(map.values());
  }

  function collectMediaIds(json, out) {
    out = out || new Set();
    for (const ref of collectMediaRefs(json)) out.add(ref.id);
    return out;
  }

  /* 모든 프로젝트(와 예전 단일 저장본)가 참조하는 mediaId.
     프로젝트 목록을 읽지 못하면 던진다 — 빈 목록으로 착각하면 다른 프로젝트의 원본을 지운다 (M4). */
  async function referencedMediaIds() {
    const out = new Set();
    const records = await readProjectRecords();
    for (const rec of records) collectMediaIds(rec && rec.project, out);
    const legacy = await idbGet(STORE_STATE, PROJECT_ID);
    if (legacy && legacy.project) collectMediaIds(legacy.project, out);
    return out;
  }

  /* 어느 프로젝트도 쓰지 않는 미디어를 지운다.
     돌려주는 값: { ok, removed: [mediaId] } — 참조 목록을 못 읽으면 하나도 지우지 않고 ok:false */
  async function pruneMedia(keepIds) {
    const keep = new Set(keepIds || []);
    keep.add(BGM_ID);
    let referenced;
    try {
      /* 다른 프로젝트가 쓰는 미디어는 남긴다 — 프로젝트를 오갈 때 미디어가 사라지면 안 된다 */
      referenced = await referencedMediaIds();
    } catch (e) {
      reportError(e, '미디어 정리 (프로젝트 목록 읽기)');
      return { ok: false, removed: [], error: '프로젝트 목록을 읽지 못해 미디어를 지우지 않았습니다.' };
    }
    for (const id of referenced) keep.add(id);
    const removed = [];
    try {
      const keys = await idbKeys(STORE_MEDIA);
      for (const key of keys) {
        if (!keep.has(key) && key !== LEGACY_VIDEO_ID && key !== LEGACY_BGM_ID) {
          await idbDelete(STORE_MEDIA, key);
          removed.push(key);
        }
      }
    } catch (e) {
      return { ok: false, removed, error: '미디어를 지우는 중 오류가 났습니다.' };
    }
    return { ok: true, removed };
  }

  /* ---------------------------------------------------------------- 프로젝트 미디어 캐시
     '편집본은 남기고 이 프로젝트의 미디어·썸네일·파형 캐시만 비우기'.
     프로젝트 JSON 이 참조하는 mediaId 의 STORE_MEDIA 레코드(파일 blob + meta.thumb/strip/peaks)를 지운다.
     다른 프로젝트가 같은 mediaId 를 쓰면 그 파일은 남긴다 — 프로젝트를 오갈 때 미디어가 사라지면 안 된다. */
  async function projectMediaCache(project) {
    const out = { ids: [], count: 0, bytes: 0, missing: 0, total: 0 };
    const json = serializeProject(project);
    const ids = json ? Array.from(collectMediaIds(json)) : [];
    const want = new Set(ids);
    const list = await listMedia();
    out.total = list.length;
    const present = new Set();
    for (const m of list) {
      if (!want.has(m.id)) continue;
      out.ids.push(m.id);
      present.add(m.id);
      out.count += 1;
      out.bytes += Math.max(0, num(m.size, 0));
    }
    out.missing = ids.filter((id) => !present.has(id)).length;
    return out;
  }

  /* 지금 프로젝트의 미디어 캐시를 비운다 — 편집본(타임라인·자막·효과)은 그대로 둔다.
     돌려주는 값: { ok, cleared: [mediaId], kept: [mediaId], missing: [mediaId], bytes }
       cleared — 지운 mediaId · kept — 다른 프로젝트가 써서/레거시 키라 남긴 mediaId
       missing — 프로젝트가 참조하지만 기기에 저장되어 있지 않은 mediaId */
  async function clearProjectMediaCache(project) {
    const json = serializeProject(project);
    const ids = json ? Array.from(collectMediaIds(json)) : [];
    /* 지금 프로젝트 id (충돌로 사본에 넘어간 경우 그 사본도 지금 프로젝트다) */
    const active = String(activeId || '');
    const current = new Set([active, String(diverted.get(active) || '')].filter(Boolean));
    /* 다른 프로젝트가 참조하는 미디어는 남긴다 */
    const keep = new Set();
    try {
      const records = await readProjectRecords();   /* 실패하면 던진다 — 아래 catch 로 */
      for (const rec of records) {
        if (!rec || current.has(String(rec.id))) continue;
        collectMediaIds(rec.project, keep);
      }
    } catch (e) {
      /* 다른 프로젝트 목록을 못 읽으면 아무것도 지우지 않는다 (남의 원본을 지우는 것보다 안전) */
      return { ok: false, cleared: [], kept: ids, missing: [], bytes: 0, error: '다른 프로젝트 목록을 읽지 못해 캐시를 비우지 않았습니다.' };
    }
    const cleared = [];
    const kept = [];
    const missing = [];
    let bytes = 0;
    for (const id of ids) {
      if (!id || id === BGM_ID || id === LEGACY_VIDEO_ID || id === LEGACY_BGM_ID || keep.has(id)) {
        kept.push(id);
        continue;
      }
      let rec = null;
      try { rec = await idbGet(STORE_MEDIA, id); } catch (e) { rec = null; }
      if (!rec) { missing.push(id); continue; }   /* 기기에 저장되어 있지 않다 */
      const size = Math.max(0, num(rec.size, 0));
      try {
        await idbDelete(STORE_MEDIA, id);
        cleared.push(id);
        bytes += size;
      } catch (e) {
        kept.push(id);
      }
    }
    return { ok: true, cleared, kept, missing, bytes };
  }

  /* ---------------------------------------------------------------- 프로젝트 */
  let activeId = '';            /* 지금 열어 둔 프로젝트 id */
  let ensurePromise = null;     /* 첫 실행 마이그레이션 1회 */

  function num(v, d) {
    const n = Number(v);
    return Number.isFinite(n) ? n : (d === undefined ? 0 : d);
  }

  function serializeProject(project) {
    if (!project || !SE.state) return null;
    try { return SE.state.toJSON(project); } catch (e) { return null; }
  }

  /* 저장본에 내용이 있는지 — V1(clips)이 비어 있어도 V2 레이어·자막·오디오·BGM 이 있으면
     빈 프로젝트가 아니다. clips 길이만 보면 V2 만 있는 v3 프로젝트가 자동 저장에서 지워진다. */
  function jsonHasContent(json) {
    if (!json || typeof json !== 'object') return false;
    if ((json.clips || []).length) return true;
    if ((json.subtitles || []).length) return true;
    if ((json.pips || []).length) return true;
    if ((json.sfx || []).length) return true;
    const bgm = json.bgm || {};
    if (bgm.mediaId || bgm.name) return true;
    for (const track of json.tracks || []) {
      if (!track || typeof track !== 'object' || track.legacy) continue;
      if (Array.isArray(track.items) && track.items.length) return true;
    }
    return false;
  }

  function newProjectId() {
    return 'p_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  /* 첫 클립의 썸네일(data URL)을 프로젝트 카드용으로 빌린다 */
  function projectThumb(json) {
    try {
      let clip = ((json && json.clips) || [])[0];
      if (!clip) {
        for (const t of (json && json.tracks) || []) {
          if (t && t.type === 'video' && !t.legacy && (t.items || []).length) { clip = t.items[0]; break; }
        }
      }
      if (!clip || !clip.mediaId) return '';
      const item = SE.library && SE.library.get ? SE.library.get(clip.mediaId) : null;
      const t = item && item.thumb ? String(item.thumb) : '';
      return t.indexOf('data:') === 0 ? t : '';
    } catch (e) { return ''; }
  }

  function projectMeta(json, project, prev) {
    prev = prev || {};
    let durationSec = num(prev.durationSec, 0);
    let clipCount = num(prev.clipCount, 0);
    let ratio = String((project && project.aspect) || (json && json.aspect) || prev.ratio || '');
    if (project && SE.state) {
      try {
        durationSec = SE.state.duration(project);
        clipCount = SE.state.timeline(project).items.length;
      } catch (e) { /* 이전 값 유지 */ }
    } else if (json && SE.state) {
      try {
        const p = SE.state.fromJSON(json);
        durationSec = SE.state.duration(p);
        clipCount = SE.state.timeline(p).items.length;
        ratio = p.aspect || ratio;
      } catch (e) { /* 이전 값 유지 */ }
    }
    return {
      durationSec: Math.round(durationSec * 10) / 10,
      clipCount,
      ratio,
      thumb: projectThumb(json) || prev.thumb || '',
    };
  }

  function nextProjectName(records) {
    let max = 0;
    for (const rec of records || []) {
      const m = /^내 프로젝트\s*(\d+)$/.exec(String((rec && rec.name) || ''));
      if (m) max = Math.max(max, parseInt(m[1], 10) || 0);
    }
    return DEFAULT_PROJECT_NAME + ' ' + (max + 1);
  }

  function copyName(name, records) {
    const base = String(name || DEFAULT_PROJECT_NAME).replace(/\s*사본(\s*\d+)?$/, '');
    const used = new Set((records || []).map(r => String((r && r.name) || '')));
    let candidate = base + ' 사본';
    let n = 1;
    while (used.has(candidate)) { n += 1; candidate = base + ' 사본 ' + n; }
    return candidate;
  }

  /* 내용 지문 — 저장할 때마다 바뀌는 값(내보낸 시각·트랙 id)을 지우고 비교한다.
     다른 탭이 '내용을 정말 바꿨는지'를 판단해, 탭을 열기만 한 저장과 진짜 충돌을 구분한다. */
  function projectFingerprint(json) {
    if (!json || typeof json !== 'object') return '';
    let copy;
    try { copy = JSON.parse(JSON.stringify(json)); } catch (e) { return ''; }
    delete copy.exportedAt;
    const ids = new Map();
    const tracks = Array.isArray(copy.tracks) ? copy.tracks : [];
    tracks.forEach((t, i) => { if (t && t.id) ids.set(t.id, 'T' + i); });
    tracks.forEach((t, i) => {
      if (!t) return;
      t.id = 'T' + i;
      for (const it of (Array.isArray(t.items) ? t.items : [])) {
        if (it && it.trackId && ids.has(it.trackId)) it.trackId = ids.get(it.trackId);
      }
    });
    if (copy.bgm && copy.bgm.mediaId === BGM_ID && !copy.bgm.name) copy.bgm.mediaId = '';
    copy.tracks = tracks.filter((t) => {
      if (!t || t.legacy !== 'bgm') return true;
      const items = Array.isArray(t.items) ? t.items : [];
      return items.some(it => it && it.name);
    });
    for (const t of copy.tracks) {
      if (t && Array.isArray(t.items)) {
        t.items = t.items.filter(it => !(it && it.mediaId === BGM_ID && !it.name));
      }
    }
    return JSON.stringify(copy);
  }

  function buildRecord(id, json, project, extra) {
    extra = extra || {};
    const now = Date.now();
    const meta = projectMeta(json, project, extra);
    return {
      id,
      name: String(extra.name || DEFAULT_PROJECT_NAME).slice(0, 80),
      createdAt: num(extra.createdAt, now),
      updatedAt: num(extra.updatedAt, now),
      durationSec: meta.durationSec,
      ratio: meta.ratio,
      clipCount: meta.clipCount,
      thumb: meta.thumb,
      project: json,
      savedAt: now,
      /* 저장 세대 — 이 레코드를 덮을 때는 이 값보다 커야 한다 */
      rev: num(extra.rev, 0),
      writer: String(extra.writer || ''),
      fingerprint: extra.fingerprint || projectFingerprint(json),
      conflictOf: extra.conflictOf ? String(extra.conflictOf) : '',
    };
  }

  /* 프로젝트 레코드 전부 — 읽기에 실패하면 던진다 (지우기 전 확인용) */
  async function readProjectRecords() {
    const keys = await idbKeys(STORE_PROJECTS);
    const out = [];
    for (const key of keys) {
      const rec = await idbGet(STORE_PROJECTS, key);
      if (rec && rec.id) out.push(rec);
    }
    return out;
  }

  /* 화면용 — 읽지 못하면 빈 목록 */
  async function listProjectRecords() {
    try { return await readProjectRecords(); } catch (e) { return []; }
  }

  async function setActiveProject(id) {
    activeId = String(id || '');
    if (!activeId) return '';
    try { await idbPut(STORE_STATE, ACTIVE_PROJECT_KEY, { id: activeId, savedAt: Date.now() }); } catch (e) { /* ignore */ }
    return activeId;
  }

  function getActiveProjectId() { return activeId; }

  /* ---------------------------------------------------------------- localStorage 미러 (M5)
     IndexedDB 가 안 될 때를 위한 작은 예비 사본이다.
     · 어느 프로젝트의 사본인지 id 를 함께 적는다 — 다른 프로젝트를 열 때 엉뚱한 편집을 불러오지 않게.
     · IndexedDB 가 되면 MIRROR_MAX_CHARS 이하일 때만 쓴다 (큰 JSON 을 저장할 때마다 동기로 쓰지 않는다).
     · 저장 공간이 모자라면 조용히 건너뛰고, 더 오래된 사본이 남지 않게 지운다. */
  const MIRROR_MAX_CHARS = 256 * 1024;

  function writeMirror(json) {
    if (!json) return false;
    let text = '';
    try { text = JSON.stringify(json); } catch (e) { return false; }
    let idbUsable = !dbFailed;
    if (idbUsable) { try { idbUsable = !!global.indexedDB; } catch (e) { idbUsable = false; } }
    if (idbUsable && text.length > MIRROR_MAX_CHARS) { lsDel(PROJECT_MIRROR_KEY); return false; }
    const id = String((activeId && diverted.get(activeId)) || activeId || '');
    const envelope = '{"v":2,"id":' + JSON.stringify(id) + ',"savedAt":' + Date.now() + ',"project":' + text + '}';
    if (lsSetQuiet(PROJECT_MIRROR_KEY, envelope)) return true;
    lsDel(PROJECT_MIRROR_KEY);
    return false;
  }

  /* 미러를 읽는다. wantId 를 주면 그 프로젝트의 사본일 때만 돌려준다.
     예전 형식(프로젝트 JSON 그대로)은 id 가 없어 wantId 가 없을 때만 쓴다. */
  function readMirror(wantId) {
    const raw = lsGet(PROJECT_MIRROR_KEY);
    if (!raw) return null;
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { return null; }
    if (!data || typeof data !== 'object') return null;
    const enveloped = data.v === 2 && data.project && typeof data.project === 'object';
    const id = enveloped ? String(data.id || '') : '';
    const project = enveloped ? data.project : data;
    const want = String(wantId || '');
    if (want && id !== want) return null;
    return { id, project, savedAt: enveloped ? num(data.savedAt, 0) : 0 };
  }

  /* 예전 단일 저장본(state.project 또는 localStorage 미러) */
  async function legacySavedProject() {
    let raw = null;
    let savedAt = 0;
    try {
      const rec = await idbGet(STORE_STATE, PROJECT_ID);
      if (rec && rec.project) { raw = rec.project; savedAt = num(rec.savedAt, 0); }
    } catch (e) { /* ignore */ }
    if (!raw) {
      const mirror = readMirror('');
      if (mirror) { raw = mirror.project; savedAt = savedAt || mirror.savedAt; }
    }
    if (!raw) return null;
    /* 저장된 JSON 자체로 판단한다 — fromJSON 은 옛 BGM 트랙 때문에 bgm.mediaId 를 'bgm' 으로
       채워 hasContent 가 빈 프로젝트도 내용 있음으로 볼 수 있다. */
    if (!jsonHasContent(raw)) return null;
    let project = null;
    try { project = SE.state.fromJSON(raw); } catch (e) { project = null; }
    return { json: raw, project, savedAt };
  }

  /* 지금 열어 둔 프로젝트 id 보장 + 예전 단일 저장본을 첫 프로젝트로 마이그레이션 */
  function ensureActiveProject() {
    if (activeId) return Promise.resolve(activeId);
    if (ensurePromise) return ensurePromise;
    ensurePromise = (async () => {
      try {
        let records = await listProjectRecords();
        let id = '';
        if (!records.length) {
          const legacy = await legacySavedProject();
          if (legacy) {
            id = newProjectId();
            const rec = buildRecord(id, legacy.json, legacy.project, {
              name: DEFAULT_PROJECT_NAME + ' 1',
              createdAt: legacy.savedAt || Date.now(),
              updatedAt: legacy.savedAt || Date.now(),
            });
            await idbPut(STORE_PROJECTS, id, rec);
            records = [rec];
          }
        } else {
          let stored = '';
          try {
            const rec = await idbGet(STORE_STATE, ACTIVE_PROJECT_KEY);
            stored = rec && rec.id ? String(rec.id) : '';
          } catch (e) { stored = ''; }
          const hit = records.find(r => r.id === stored);
          if (hit) id = hit.id;
          else {
            records.sort((a, b) => num(b.updatedAt, 0) - num(a.updatedAt, 0));
            id = records[0].id;
          }
        }
        if (id) await setActiveProject(id);
        return activeId;
      } catch (err) {
        reportError(err, '프로젝트 보관함 열기');
        return activeId;
      }
    })().then((id) => { ensurePromise = null; return id; });
    return ensurePromise;
  }

  /* 보관함 목록 — 최근에 고친 순 */
  async function listProjects() {
    try {
      const active = await ensureActiveProject();
      const records = await listProjectRecords();
      return records.map(rec => ({
        id: rec.id,
        name: rec.name || DEFAULT_PROJECT_NAME,
        createdAt: num(rec.createdAt, 0),
        updatedAt: num(rec.updatedAt, rec.savedAt),
        durationSec: num(rec.durationSec, 0),
        ratio: rec.ratio || '',
        clipCount: num(rec.clipCount, 0),
        thumb: rec.thumb || '',
        active: rec.id === (active || activeId),
      })).sort((a, b) => (b.updatedAt - a.updatedAt) || String(a.name).localeCompare(String(b.name)));
    } catch (err) {
      reportError(err, '프로젝트 목록');
      return [];
    }
  }

  /* 지정한 id 로 저장한다 (없으면 만든다). 활성 프로젝트는 바꾸지 않는다. */
  async function saveProjectAs(id, project, meta) {
    meta = meta || {};
    const json = serializeProject(project) || ((project && project.app && project.clips) ? project : null);
    if (!json) return { ok: false, error: '저장할 프로젝트가 없습니다.' };
    const pid = String(id || meta.id || '').trim() || newProjectId();
    let prev = null;
    try { prev = await idbGet(STORE_PROJECTS, pid); } catch (e) { prev = null; }
    const merged = Object.assign({}, prev || {}, meta, { id: pid });
    merged.createdAt = (prev && prev.createdAt) || num(meta.createdAt, Date.now());
    merged.updatedAt = num(meta.updatedAt, Date.now());
    if (!merged.name) merged.name = nextProjectName(await listProjectRecords());
    merged.rev = (prev ? num(prev.rev, 0) : 0) + 1;
    merged.writer = SESSION_WRITER;
    const rec = buildRecord(pid, json, project, merged);
    try {
      await idbPut(STORE_PROJECTS, pid, rec);
    } catch (err) {
      reportError(err, '프로젝트 저장');
      return { ok: false, error: lastError };
    }
    lastRev.set(pid, rec.rev);
    return { ok: true, id: pid, name: rec.name, record: rec };
  }

  /* 새 빈 프로젝트를 만들어 바로 연다 */
  async function createProject(name) {
    let records = await listProjectRecords();
    let json = null;
    let project = null;
    try {
      project = SE.state.createProject();
      json = SE.state.toJSON(project);
    } catch (e) { json = null; }
    const id = newProjectId();
    const rec = buildRecord(id, json, project, {
      name: String(name || '').trim() || nextProjectName(records),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    try {
      await idbPut(STORE_PROJECTS, id, rec);
    } catch (err) {
      reportError(err, '새 프로젝트');
      return { ok: false, error: lastError };
    }
    await setActiveProject(id);
    return { ok: true, id, name: rec.name, record: rec };
  }

  async function switchProject(id) {
    const pid = String(id || '').trim();
    if (!pid) return { ok: false, error: '프로젝트를 찾지 못했습니다.' };
    let rec = null;
    try { rec = await idbGet(STORE_PROJECTS, pid); } catch (e) { rec = null; }
    if (!rec) return { ok: false, error: '프로젝트를 찾지 못했습니다.' };
    await setActiveProject(pid);
    diverted.delete(pid);
    return { ok: true, id: pid, name: rec.name || DEFAULT_PROJECT_NAME };
  }

  async function renameProject(id, name) {
    const pid = String(id || '').trim();
    const next = String(name || '').trim().slice(0, 80);
    if (!pid) return { ok: false, error: '프로젝트를 찾지 못했습니다.' };
    if (!next) return { ok: false, error: '이름을 입력하세요.' };
    let rec = null;
    try { rec = await idbGet(STORE_PROJECTS, pid); } catch (e) { rec = null; }
    if (!rec) return { ok: false, error: '프로젝트를 찾지 못했습니다.' };
    rec.name = next;
    try { await idbPut(STORE_PROJECTS, pid, rec); } catch (err) {
      reportError(err, '이름 바꾸기');
      return { ok: false, error: lastError };
    }
    return { ok: true, id: pid, name: next };
  }

  async function duplicateProject(id) {
    const pid = String(id || '').trim();
    let rec = null;
    try { rec = await idbGet(STORE_PROJECTS, pid); } catch (e) { rec = null; }
    if (!rec) return { ok: false, error: '프로젝트를 찾지 못했습니다.' };
    const records = await listProjectRecords();
    const nid = newProjectId();
    const copy = Object.assign({}, rec, {
      id: nid,
      name: copyName(rec.name, records),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      savedAt: Date.now(),
    });
    try { await idbPut(STORE_PROJECTS, nid, copy); } catch (err) {
      reportError(err, '프로젝트 복제');
      return { ok: false, error: lastError };
    }
    return { ok: true, id: nid, name: copy.name };
  }

  /* 프로젝트 삭제 — 지금 연 프로젝트를 지우면 가장 최근 것을 연다. 미디어는 지우지 않는다. */
  async function deleteProject(id) {
    const pid = String(id || '').trim();
    let rec = null;
    try { rec = await idbGet(STORE_PROJECTS, pid); } catch (e) { rec = null; }
    if (!rec) return { ok: false, error: '프로젝트를 찾지 못했습니다.' };
    try { await idbDelete(STORE_PROJECTS, pid); } catch (err) {
      reportError(err, '프로젝트 삭제');
      return { ok: false, error: lastError };
    }
    lastRev.delete(pid);
    lastSavedFingerprint.delete(pid);
    diverted.delete(pid);
    const wasActive = pid === activeId;
    let next = activeId;
    if (wasActive) {
      /* 지금 연 프로젝트의 예전 단일 저장본·미러도 같이 비운다 (지운 프로젝트가 되살아나지 않게) */
      lsDel(PROJECT_MIRROR_KEY);
      try { await idbDelete(STORE_STATE, PROJECT_ID); } catch (e) { /* ignore */ }
      const records = await listProjectRecords();
      records.sort((a, b) => num(b.updatedAt, 0) - num(a.updatedAt, 0));
      next = records.length ? records[0].id : '';
      if (next) await setActiveProject(next);
      else { activeId = ''; try { await idbDelete(STORE_STATE, ACTIVE_PROJECT_KEY); } catch (e) { /* ignore */ } }
    }
    return { ok: true, id: pid, deletedActive: wasActive, activeId: next, name: rec.name || '' };
  }

  /* 저장 한 번을 단일 readwrite 트랜잭션(projects + state) 안에서 끝낸다.
     읽기(현재 레코드·세대) → 충돌 판정 → 원본 갱신 / 사본 생성 → 활성 id 표시를
     한 트랜잭션에 모은다. IndexedDB 는 같은 스토어의 readwrite 트랜잭션을 직렬화하므로
     두 탭이 동시에 저장해도 뒤 트랜잭션은 앞 트랜잭션이 쓴 rev 를 읽는다.
     (예전에는 idbGet 으로 먼저 읽고 별도 idbPut 으로 썼다 — 둘 다 같은 prevRev 를 읽어
     충돌 검사를 통과하고 뒤쪽 저장이 앞쪽 편집을 덮어썼다.)
     돌려주는 값: { kind:'saved', pid, rev, name, record }
                | { kind:'conflict', pid, prevRev, baseRev, copyId, record }
                | { kind:'empty' }  (레코드도 없고 저장할 내용도 없음) */
  function writeProjectRecord(pid, json, project, opts) {
    const hasContent = jsonHasContent(json);
    return openDb().then((db) => new Promise((resolve, reject) => {
      let tx = null;
      try { tx = db.transaction([STORE_PROJECTS, STORE_STATE], 'readwrite'); } catch (e) { reject(e); return; }
      const projects = tx.objectStore(STORE_PROJECTS);
      const states = tx.objectStore(STORE_STATE);
      let out = null;
      let failure = null;
      let settled = false;
      const finish = () => { if (!settled) { settled = true; resolve(out); } };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        failure = err;
        try { tx.abort(); } catch (e) { /* 이미 끝난 트랜잭션 */ }
        reject(err);
      };
      tx.oncomplete = finish;
      tx.onerror = () => fail(failure || tx.error || new Error('IndexedDB 트랜잭션 실패'));
      tx.onabort = () => fail(failure || tx.error || new Error('IndexedDB 트랜잭션이 취소되었습니다.'));

      /* 다른 탭이 먼저 덮었다 → 이 탭의 편집을 '사본'으로 보관한다.
         사본 이름은 같은 트랜잭션 안에서 기존 레코드 이름을 읽어 정한다. */
      const writeCopy = (prev, prevRev, baseRev) => {
        const listReq = projects.getAll();
        listReq.onerror = () => fail(listReq.error);
        listReq.onsuccess = () => {
          try {
            const records = (Array.isArray(listReq.result) ? listReq.result : []).filter((r) => r && r.id);
            const copyId = newProjectId();
            const copyRec = buildRecord(copyId, json, project, {
              name: copyName(prev && prev.name || DEFAULT_PROJECT_NAME, records),
              createdAt: Date.now(), updatedAt: Date.now(), rev: 1, writer: SESSION_WRITER, conflictOf: pid,
            });
            projects.put(copyRec, copyId);
            states.put({ id: copyId, savedAt: copyRec.savedAt }, ACTIVE_PROJECT_KEY);
            out = { kind: 'conflict', pid, prevRev, baseRev, copyId, name: copyRec.name, record: copyRec };
          } catch (err) { fail(err); }
        };
      };

      const getReq = projects.get(pid);
      getReq.onerror = () => fail(getReq.error);
      getReq.onsuccess = () => {
        try {
          const prev = getReq.result;
          if (!prev && !hasContent && !opts.explicit) { out = { kind: 'empty' }; return; }
          const prevRev = prev ? num(prev.rev, 0) : 0;
          const baseRev = opts.baseRev != null ? num(opts.baseRev, 0)
            : (lastRev.has(pid) ? num(lastRev.get(pid), 0) : prevRev);
          const foreign = !!(prev && prev.writer && prev.writer !== SESSION_WRITER);
          /* 이 탭이 마지막으로 본 내용과 저장소의 내용이 다를 때만 '진짜 충돌'이다.
             다른 탭을 열기만 해도 자동 저장이 한 번 돌기 때문에, 세대만 보고 충돌로 보면
             아무것도 안 고친 탭끼리 사본이 생긴다. */
          const prevFingerprint = prev ? (prev.fingerprint || projectFingerprint(prev.project)) : '';
          const seenFingerprint = lastSavedFingerprint.get(pid) || '';
          const changedElsewhere = !seenFingerprint || !prevFingerprint || prevFingerprint !== seenFingerprint;
          if (prev && !opts.force && foreign && prevRev > baseRev && changedElsewhere) {
            writeCopy(prev, prevRev, baseRev);
            return;
          }
          const rec = buildRecord(pid, json, project, {
            name: (prev && prev.name) || nextProjectName(prev ? [prev] : []),
            createdAt: (prev && prev.createdAt) || Date.now(),
            updatedAt: Date.now(),
            rev: prevRev + 1,
            writer: SESSION_WRITER,
          });
          projects.put(rec, pid);
          /* 예전 버전 호환 — 마지막으로 저장한 프로젝트를 단일 키에도 남긴다 */
          states.put({ project: json, savedAt: rec.savedAt }, PROJECT_ID);
          /* 지금 연 프로젝트 표시도 같은 트랜잭션에서 — 저장 직후에 탭이 닫혀도 남는다 */
          states.put({ id: pid, savedAt: rec.savedAt }, ACTIVE_PROJECT_KEY);
          out = { kind: 'saved', pid, rev: rec.rev, name: rec.name, record: rec };
        } catch (err) { fail(err); }
      };
    }));
  }

  /* 성공하면 true, 실패하면 false, 다른 탭과 충돌하면 사본 정보 객체를 반환한다.
     저장 세대·이름 등은 lastSaveResult()로 확인한다.
     opts.baseRev 를 주면 그 세대를 기준으로 쓴다 (없으면 이 탭이 마지막으로 읽은 세대). */
  let saveTail = Promise.resolve();
  function saveProjectNow(project, opts = {}) {
    const json = serializeProject(project);
    // 첫 자동 저장과 즉시 저장이 겹쳐도 한 프로젝트만 생성한다.
    writeMirror(json);
    const run = () => persistProject(project, json, opts);
    saveTail = saveTail.then(run, run);
    return saveTail;
  }

  async function persistProject(project, json, opts) {
    if (!json) {
      lastSaveResult = { ok: false, error: '저장할 프로젝트가 없습니다.' };
      setSaveStatus('error');
      return false;
    }
    const hasContent = jsonHasContent(json);
    setSaveStatus('saving');
    try {
      const id = await ensureActiveProject();
      /* 이 탭이 충돌로 사본에 넘어간 뒤에는 사본 id 로 계속 저장한다 (남의 최신 편집을 덮지 않는다) */
      const pid = (id && diverted.get(id)) || id || (hasContent || opts.explicit ? newProjectId() : '');
      if (!pid) { lastSaveResult = { ok: false, empty: true }; setSaveStatus('saved'); return false; }  /* 빈 새 편집 */
      const out = await writeProjectRecord(pid, json, project, opts);
      if (out.kind === 'empty') { lastSaveResult = { ok: false, empty: true }; setSaveStatus('idle'); return false; }
      if (out.kind === 'conflict') {
        lastRev.set(out.copyId, 1);
        diverted.set(out.pid, out.copyId);
        activeId = out.copyId;
        lastConflict = { projectId: out.pid, copyId: out.copyId, remoteRev: out.prevRev, baseRev: out.baseRev, at: Date.now() };
        lastSaveResult = { ok: false, conflict: true, id: out.pid, copyId: out.copyId, remoteRev: out.prevRev };
        setSaveStatus('conflict', lastConflict);
        return lastSaveResult;
      }
      activeId = out.pid;
      lastRev.set(out.pid, out.rev);
      lastSavedFingerprint.set(out.pid, out.record.fingerprint);
      lastSaveResult = { ok: true, id: out.pid, rev: out.rev, name: out.name, record: out.record };
      setSaveStatus('saved');
      return true;
    } catch (err) {
      reportError(err, '편집 내용 저장');
      lastSaveResult = { ok: false, error: lastError };
      setSaveStatus('error');
      return false;
    }
  }

  function saveProjectSoon(getProject) {
    pendingGetter = getProject;
    setSaveStatus('dirty');
    if (saveTimer) global.clearTimeout(saveTimer);
    saveTimer = global.setTimeout(() => {
      saveTimer = null;
      const fn = pendingGetter;
      pendingGetter = null;
      if (!fn) return;
      let project = null;
      try { project = fn(); } catch (e) { project = null; }
      if (project) { try { saveProjectNow(project); } catch (e) { /* saveProjectNow 는 예외를 삼킨다 */ } }
    }, SAVE_DELAY);
  }

  function flushProject(getProject, opts) {
    if (saveTimer) { global.clearTimeout(saveTimer); saveTimer = null; }
    let project = null;
    try { project = (getProject || pendingGetter) ? (getProject || pendingGetter)() : null; } catch (e) { project = null; }
    pendingGetter = null;
    if (!project) return false;
    return saveProjectNow(project, opts);
  }

  async function loadProject({ includeEmpty = false } = {}) {
    const id = await ensureActiveProject();
    let raw = null;
    let source = '';
    let savedAt = 0;
    let rev = 0;
    let writer = '';
    let seenJson = '';
    if (id) {
      try {
        const rec = await idbGet(STORE_PROJECTS, id);
        if (rec && rec.project) {
          raw = rec.project; source = 'project'; savedAt = num(rec.updatedAt, 0);
          rev = num(rec.rev, 0); writer = String(rec.writer || '');
          seenJson = rec.fingerprint || projectFingerprint(rec.project);
        }
      } catch (e) { /* ignore */ }
    }
    if (!raw) {
      try {
        const rec = await idbGet(STORE_STATE, PROJECT_ID);
        if (rec && rec.project) { raw = rec.project; source = 'indexedDB'; savedAt = num(rec.savedAt, 0); }
      } catch (e) { /* IDB 없음 → 미러 */ }
    }
    if (!raw) {
      /* 지금 프로젝트의 사본만 — 다른 프로젝트의 미러를 이 프로젝트로 불러오지 않는다 */
      const mirror = readMirror(id || '');
      if (mirror) { raw = mirror.project; source = 'localStorage'; savedAt = savedAt || mirror.savedAt; }
    }
    if (!raw) return null;
    /* 저장된 JSON 기준으로 판단한다 (fromJSON 은 옛 BGM 자리를 'bgm' 으로 채워 빈 프로젝트도 내용 있음으로 본다) */
    const empty = !jsonHasContent(raw);
    if (empty && !(includeEmpty && source === 'project')) return null;
    const project = SE.state.fromJSON(raw);
    if (id) {
      lastRev.set(id, rev);
      if (seenJson) lastSavedFingerprint.set(id, seenJson);
    }
    /* 프로젝트를 다시 열면 그 프로젝트의 '사본으로 넘어가기'도 끝난다 —
       사용자가 보관함에서 원본을 골랐으면 앞으로의 저장은 원본으로 간다. */
    if (id) diverted.delete(id);
    return { project, source, savedAt, id, rev, writer, empty };
  }

  function clearProject() {
    if (saveTimer) { global.clearTimeout(saveTimer); saveTimer = null; }
    pendingGetter = null;
    lsDel(PROJECT_MIRROR_KEY);
    return idbDelete(STORE_STATE, PROJECT_ID).catch((err) => reportError(err, '편집 내용 삭제'));
  }

  /* 예전(v1) 저장 키와의 호환 */
  async function loadLegacyVideo() { return loadMedia(LEGACY_VIDEO_ID); }

  /* 작업 공간 비우기 — 모든 프로젝트·미디어·저장본을 지운다 */
  async function clearWorkspace() {
    if (saveTimer) { global.clearTimeout(saveTimer); saveTimer = null; }
    pendingGetter = null;
    await saveTail;
    await clearProject();
    lastSaveResult = null;
    try { await idbClear(STORE_PROJECTS); } catch (e) { /* ignore */ }
    activeId = '';
    ensurePromise = null;
    lastRev.clear();
    lastSavedFingerprint.clear();
    diverted.clear();
    lastConflict = null;
    try { await idbDelete(STORE_STATE, ACTIVE_PROJECT_KEY); } catch (e) { /* ignore */ }
    try { await idbClear(STORE_MEDIA); } catch (e) { /* ignore */ }
    return true;
  }

  async function clearAll() {
    await clearWorkspace();
    await clearEngineConfig();
    try { await idbClear(STORE_STATE); } catch (e) { /* ignore */ }
    return true;
  }

  SE.storage = {
    DB_NAME, DB_VERSION, STORE_STATE, STORE_MEDIA, STORE_PROJECTS,
    ENGINE_KEY, REMOTE_ENGINE_KEY, ENGINE_MODE_KEY, ENGINE_FALLBACK_KEY,
    PROJECT_MIRROR_KEY, MIRROR_MAX_CHARS, PROJECT_ID, ACTIVE_PROJECT_KEY, DEFAULT_PROJECT_NAME,
    BGM_ID, LEGACY_VIDEO_ID, LEGACY_BGM_ID, SAVE_DELAY,
    ready, isAvailable: () => !dbFailed,
    saveEngineUrl, loadEngineUrl, clearEngineUrl,
    saveEngineConfig, loadEngineConfig, clearEngineConfig, readEngineConfig,
    saveMedia, saveMediaMeta, loadMedia, deleteMedia, listMedia, pruneMedia, pruneUnusedMedia: pruneMedia,
    referencedMediaIds, collectMediaRefs, missingMediaRefs, loadLegacyVideo,
    projectMediaCache, clearProjectMediaCache,
    /* 저장 상태 · 쓰기 세대 */
    SESSION_WRITER, saveStatus: saveStatusInfo, onSaveStatus, revOf, markClean,
    lastSaveResult: () => lastSaveResult, lastConflict: () => lastConflict,
    divertedProject: (id) => diverted.get(String(id || '')) || '',
    /* 멀티 프로젝트 보관함 */
    listProjects, getActiveProjectId, ensureActiveProject, saveProjectAs,
    createProject, switchProject, renameProject, duplicateProject, deleteProject,
    saveProjectNow, saveProjectSoon, flushProject, loadProject, clearProject,
    clearWorkspace, clearAll,
    lastError: () => lastError,
    lastSavedAt: () => lastSaveAt,
    collectSaveStatus: saveStatusInfo,
  };
})(window);
