/* ============================================================
   storage.js — IndexedDB 자동 보존 (xynx_studio_db)

   저장하는 것
     1) 엔진 설정       localStorage['xynx_engine_url' · 'xynx_remote_engine_url' ·
                        'xynx_engine_mode' · 'xynx_engine_fallback'] + IndexedDB(state.engineUrl·engineConfig)
     2) 편집 프로젝트   비율·클립·전환·자막·BGM 설정 (state.project)
     3) 미디어 파일     여러 개 (media:{id}) — 영상·사진·BGM 원본 Blob
   설계 원칙
     · 저장 실패(용량 초과 등)로 편집이 멈추지 않는다 → 토스트만.
     · 프로젝트 JSON 은 localStorage 에도 미러링해 탭이 갑자기 닫혀도 되살린다.
     · 지워진 클립의 미디어는 저장 공간을 아끼기 위해 정리한다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  const DB_NAME = 'xynx_studio_db';
  const DB_VERSION = 1;
  const STORE_STATE = 'state';
  const STORE_MEDIA = 'media';

  const ENGINE_KEY = 'xynx_engine_url';
  const REMOTE_ENGINE_KEY = 'xynx_remote_engine_url';
  const ENGINE_MODE_KEY = 'xynx_engine_mode';
  const ENGINE_FALLBACK_KEY = 'xynx_engine_fallback';
  const PROJECT_MIRROR_KEY = 'xynx_studio_project';
  const ENGINE_MIRROR_KEY = 'xynx_studio_engine_url';
  const ENGINE_CONFIG_ID = 'engineConfig';
  const PROJECT_ID = 'project';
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
  /* key 는 mediaId ('m_xxx') 또는 BGM 관례 키 'bgm'. */
  async function saveMedia(id, file) {
    if (!id || !file) return false;
    try {
      await idbPut(STORE_MEDIA, id, {
        id,
        name: file.name || (id === BGM_ID ? 'bgm.mp3' : 'clip.mp4'),
        type: file.type || '',
        size: file.size || 0,
        blob: file,
        savedAt: Date.now(),
      });
      notifiedQuota = false;
      return true;
    } catch (err) {
      reportError(err, '미디어 저장');
      try { await idbDelete(STORE_MEDIA, id); } catch (e) { /* ignore */ }
      return false;
    }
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
      return { id, file, name: rec.name || 'media', type: rec.type || '', size: rec.size || blob.size || 0, savedAt: rec.savedAt || 0 };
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

  /* 프로젝트가 참조하는 mediaId 만 남기고 지운다 (저장 공간 회수) */
  async function pruneMedia(keepIds) {
    const keep = new Set(keepIds || []);
    keep.add(BGM_ID);
    try {
      const keys = await idbKeys(STORE_MEDIA);
      for (const key of keys) {
        if (!keep.has(key) && key !== LEGACY_VIDEO_ID && key !== LEGACY_BGM_ID) {
          await idbDelete(STORE_MEDIA, key);
        }
      }
    } catch (e) { /* ignore */ }
  }

  /* ---------------------------------------------------------------- 프로젝트 */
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

  function saveProjectNow(project) {
    const json = serializeProject(project);
    if (!jsonHasContent(json)) { clearProject(); return Promise.resolve(false); }
    lsSet(PROJECT_MIRROR_KEY, JSON.stringify(json));
    lastSaveAt = Date.now();
    return idbPut(STORE_STATE, PROJECT_ID, { project: json, savedAt: Date.now() })
      .then(() => true)
      .catch((err) => { reportError(err, '편집 내용 저장'); return false; });
  }

  function saveProjectSoon(getProject) {
    pendingGetter = getProject;
    if (saveTimer) global.clearTimeout(saveTimer);
    saveTimer = global.setTimeout(() => {
      saveTimer = null;
      const fn = pendingGetter;
      pendingGetter = null;
      if (!fn) return;
      let project = null;
      try { project = fn(); } catch (e) { project = null; }
      if (project) saveProjectNow(project);
    }, SAVE_DELAY);
  }

  function flushProject(getProject) {
    if (saveTimer) { global.clearTimeout(saveTimer); saveTimer = null; }
    let project = null;
    try { project = (getProject || pendingGetter) ? (getProject || pendingGetter)() : null; } catch (e) { project = null; }
    pendingGetter = null;
    if (!project) return false;
    const json = serializeProject(project);
    if (!jsonHasContent(json)) { clearProject(); return false; }
    lsSet(PROJECT_MIRROR_KEY, JSON.stringify(json));
    saveProjectNow(project);
    lastSaveAt = Date.now();
    return true;
  }

  async function loadProject() {
    let raw = null;
    let source = '';
    try {
      const rec = await idbGet(STORE_STATE, PROJECT_ID);
      if (rec && rec.project) { raw = rec.project; source = 'indexedDB'; }
    } catch (e) { /* IDB 없음 → 미러 */ }
    if (!raw) {
      const mirror = lsGet(PROJECT_MIRROR_KEY);
      if (mirror) {
        try { raw = JSON.parse(mirror); source = 'localStorage'; } catch (e) { raw = null; }
      }
    }
    if (!raw) return null;
    const project = SE.state.fromJSON(raw);
    /* V1 이 비어 있어도 V2 레이어·자막·오디오가 있는 v3 프로젝트는 복원한다 */
    if (!SE.state.hasContent(project)) return null;
    return { project, source, savedAt: (raw && raw.exportedAt) || '' };
  }

  function clearProject() {
    if (saveTimer) { global.clearTimeout(saveTimer); saveTimer = null; }
    pendingGetter = null;
    lsDel(PROJECT_MIRROR_KEY);
    return idbDelete(STORE_STATE, PROJECT_ID).catch((err) => reportError(err, '편집 내용 삭제'));
  }

  /* 예전(v1) 저장 키와의 호환 */
  async function loadLegacyVideo() { return loadMedia(LEGACY_VIDEO_ID); }

  async function clearWorkspace() {
    await clearProject();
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
    DB_NAME, DB_VERSION, STORE_STATE, STORE_MEDIA,
    ENGINE_KEY, REMOTE_ENGINE_KEY, ENGINE_MODE_KEY, ENGINE_FALLBACK_KEY,
    PROJECT_MIRROR_KEY, PROJECT_ID, BGM_ID, LEGACY_VIDEO_ID, LEGACY_BGM_ID, SAVE_DELAY,
    ready, isAvailable: () => !dbFailed,
    saveEngineUrl, loadEngineUrl, clearEngineUrl,
    saveEngineConfig, loadEngineConfig, clearEngineConfig, readEngineConfig,
    saveMedia, loadMedia, deleteMedia, listMedia, pruneMedia, loadLegacyVideo,
    saveProjectNow, saveProjectSoon, flushProject, loadProject, clearProject,
    clearWorkspace, clearAll,
    lastError: () => lastError,
    lastSavedAt: () => lastSaveAt,
  };
})(window);
