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

  /* 프로젝트가 참조하는 mediaId 만 남기고 지운다 (저장 공간 회수).
     보관함에 저장된 모든 프로젝트가 쓰는 미디어는 절대 지우지 않는다. */
  function collectMediaIds(json, out) {
    if (!json || typeof json !== 'object') return out;
    const push = (v) => { if (v && typeof v === 'string') out.add(v); };
    for (const c of json.clips || []) push(c && c.mediaId);
    for (const p of json.pips || []) push(p && p.mediaId);
    for (const t of json.tracks || []) for (const it of (t && t.items) || []) push(it && it.mediaId);
    if (json.bgm) push(json.bgm.mediaId);
    return out;
  }

  async function referencedMediaIds() {
    const out = new Set();
    try {
      const records = await listProjectRecords();
      for (const rec of records) collectMediaIds(rec && rec.project, out);
    } catch (e) { /* ignore */ }
    try {
      const legacy = await idbGet(STORE_STATE, PROJECT_ID);
      if (legacy && legacy.project) collectMediaIds(legacy.project, out);
    } catch (e) { /* ignore */ }
    return out;
  }

  async function pruneMedia(keepIds) {
    const keep = new Set(keepIds || []);
    keep.add(BGM_ID);
    try {
      /* 다른 프로젝트가 쓰는 미디어는 남긴다 — 프로젝트를 오갈 때 미디어가 사라지면 안 된다 */
      const referenced = await referencedMediaIds();
      for (const id of referenced) keep.add(id);
      const keys = await idbKeys(STORE_MEDIA);
      for (const key of keys) {
        if (!keep.has(key) && key !== LEGACY_VIDEO_ID && key !== LEGACY_BGM_ID) {
          await idbDelete(STORE_MEDIA, key);
        }
      }
    } catch (e) { /* ignore */ }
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
    };
  }

  async function listProjectRecords() {
    try {
      const keys = await idbKeys(STORE_PROJECTS);
      const out = [];
      for (const key of keys) {
        const rec = await idbGet(STORE_PROJECTS, key);
        if (rec && rec.id) out.push(rec);
      }
      return out;
    } catch (e) { return []; }
  }

  async function setActiveProject(id) {
    activeId = String(id || '');
    if (!activeId) return '';
    try { await idbPut(STORE_STATE, ACTIVE_PROJECT_KEY, { id: activeId, savedAt: Date.now() }); } catch (e) { /* ignore */ }
    return activeId;
  }

  function getActiveProjectId() { return activeId; }

  /* 예전 단일 저장본(state.project 또는 localStorage 미러) */
  async function legacySavedProject() {
    let raw = null;
    let savedAt = 0;
    try {
      const rec = await idbGet(STORE_STATE, PROJECT_ID);
      if (rec && rec.project) { raw = rec.project; savedAt = num(rec.savedAt, 0); }
    } catch (e) { /* ignore */ }
    if (!raw) {
      const mirror = lsGet(PROJECT_MIRROR_KEY);
      if (mirror) { try { raw = JSON.parse(mirror); } catch (e) { raw = null; } }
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
    const rec = buildRecord(pid, json, project, merged);
    try {
      await idbPut(STORE_PROJECTS, pid, rec);
    } catch (err) {
      reportError(err, '프로젝트 저장');
      return { ok: false, error: lastError };
    }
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

  function saveProjectNow(project) {
    const json = serializeProject(project);
    if (!json) return Promise.resolve(false);
    lsSet(PROJECT_MIRROR_KEY, JSON.stringify(json));
    lastSaveAt = Date.now();
    const hasContent = jsonHasContent(json);
    return ensureActiveProject().then((id) => {
      const pid = id || (hasContent ? newProjectId() : '');
      if (!pid) return false;             /* 빈 새 편집 — 보관함에 유령 프로젝트를 만들지 않는다 */
      return idbGet(STORE_PROJECTS, pid).catch(() => null).then((prev) => {
        if (!prev && !hasContent) return false;
        const rec = buildRecord(pid, json, project, {
          name: (prev && prev.name) || nextProjectName(prev ? [prev] : []),
          createdAt: (prev && prev.createdAt) || Date.now(),
          updatedAt: Date.now(),
        });
        return Promise.all([
          idbPut(STORE_PROJECTS, pid, rec),
          /* 예전 버전 호환 — 마지막으로 저장한 프로젝트를 단일 키에도 남긴다 */
          idbPut(STORE_STATE, PROJECT_ID, { project: json, savedAt: rec.savedAt }),
        ]).then(() => setActiveProject(pid)).then(() => true);
      });
    }).catch((err) => { reportError(err, '편집 내용 저장'); return false; });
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
    if (!json) return false;
    lsSet(PROJECT_MIRROR_KEY, JSON.stringify(json));
    saveProjectNow(project);
    lastSaveAt = Date.now();
    return true;
  }

  async function loadProject() {
    const id = await ensureActiveProject();
    let raw = null;
    let source = '';
    let savedAt = 0;
    if (id) {
      try {
        const rec = await idbGet(STORE_PROJECTS, id);
        if (rec && rec.project) { raw = rec.project; source = 'project'; savedAt = num(rec.updatedAt, 0); }
      } catch (e) { /* ignore */ }
    }
    if (!raw) {
      try {
        const rec = await idbGet(STORE_STATE, PROJECT_ID);
        if (rec && rec.project) { raw = rec.project; source = 'indexedDB'; savedAt = num(rec.savedAt, 0); }
      } catch (e) { /* IDB 없음 → 미러 */ }
    }
    if (!raw) {
      const mirror = lsGet(PROJECT_MIRROR_KEY);
      if (mirror) {
        try { raw = JSON.parse(mirror); source = 'localStorage'; } catch (e) { raw = null; }
      }
    }
    if (!raw) return null;
    /* 저장된 JSON 기준으로 판단한다 (fromJSON 은 옛 BGM 자리를 'bgm' 으로 채워 빈 프로젝트도 내용 있음으로 본다) */
    if (!jsonHasContent(raw)) return null;
    const project = SE.state.fromJSON(raw);
    if (!SE.state.hasContent(project) && !jsonHasContent(raw)) return null;
    return { project, source, savedAt, id };
  }

  function clearProject() {
    if (saveTimer) { global.clearTimeout(saveTimer); saveTimer = null; }
    pendingGetter = null;
    lsDel(PROJECT_MIRROR_KEY);
    return idbDelete(STORE_STATE, PROJECT_ID).catch((err) => reportError(err, '편집 내용 삭제'));
  }

  /* 예전(v1) 저장 키와의 호환 */
  async function loadLegacyVideo() { return loadMedia(LEGACY_VIDEO_ID); }

  /* 작업 공간 비우기 — 모든 프로젝트·미디어·저장본을 지운다 (?new=1 · 처음부터) */
  async function clearWorkspace() {
    await clearProject();
    try { await idbClear(STORE_PROJECTS); } catch (e) { /* ignore */ }
    activeId = '';
    ensurePromise = null;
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
    PROJECT_MIRROR_KEY, PROJECT_ID, ACTIVE_PROJECT_KEY, DEFAULT_PROJECT_NAME,
    BGM_ID, LEGACY_VIDEO_ID, LEGACY_BGM_ID, SAVE_DELAY,
    ready, isAvailable: () => !dbFailed,
    saveEngineUrl, loadEngineUrl, clearEngineUrl,
    saveEngineConfig, loadEngineConfig, clearEngineConfig, readEngineConfig,
    saveMedia, loadMedia, deleteMedia, listMedia, pruneMedia, pruneUnusedMedia: pruneMedia,
    referencedMediaIds, loadLegacyVideo,
    /* 멀티 프로젝트 보관함 */
    listProjects, getActiveProjectId, ensureActiveProject, saveProjectAs,
    createProject, switchProject, renameProject, duplicateProject, deleteProject,
    saveProjectNow, saveProjectSoon, flushProject, loadProject, clearProject,
    clearWorkspace, clearAll,
    lastError: () => lastError,
    lastSavedAt: () => lastSaveAt,
  };
})(window);
