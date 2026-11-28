/* ============================================================
   storage.js — IndexedDB 기반 상태·영상 자동 보존 (xynx_studio_db)

   저장하는 것
     1) 원격 엔진 URL   : localStorage['xynx_engine_url'] + IndexedDB(state.engineUrl)
                          (한쪽만 남아 있어도 복원되고, 빠진 쪽은 자동으로 다시 채운다)
     2) 편집 프로젝트    : 비율·크롭·트림·배속·오디오·트랜지션·BGM 설정·자막 (state.project)
                          → 디바운스 300ms 자동 저장, 새로고침/재실행 시 복원
     3) 불러온 영상 원본 : File/Blob { name, type, blob } (media.current-video)
                          → 새로고침 시 프리뷰까지 즉시 복원, 다른 영상을 올리면 교체
     4) BGM 파일        : File/Blob (media.current-bgm)
                          → 설정(볼륨·반복)은 프로젝트에, 파일은 여기에 보관

   설계 원칙
     · 저장 실패(QuotaExceededError, 사파리 사생활 모드 등)로 편집이 멈추면 안 된다.
       → 모든 실패는 토스트 안내만 하고 편집은 계속 진행한다.
     · IndexedDB 를 못 쓰는 환경이면 localStorage 미러로 최대한 버틴다.
     · 프로젝트 JSON 은 localStorage 에도 미러링해 두어, 탭이 갑자기 닫혀도
       동기적으로 남은 마지막 상태를 되살릴 수 있게 한다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  const DB_NAME = 'xynx_studio_db';
  const DB_VERSION = 1;
  const STORE_STATE = 'state';     /* key -> value                       */
  const STORE_MEDIA = 'media';     /* key -> { name, type, blob, size }   */

  const ENGINE_KEY = 'xynx_engine_url';          /* localStorage 키 (기존 규약 유지) */
  const PROJECT_MIRROR_KEY = 'xynx_studio_project';
  const ENGINE_MIRROR_KEY = 'xynx_studio_engine_url';
  const MEDIA_ID = 'current-video';
  const BGM_ID = 'current-bgm';
  const PROJECT_ID = 'project';

  const SAVE_DELAY = 300;      /* 디바운스 (ms) */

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
    return err.name === 'QuotaExceededError'
      || err.name === 'NS_ERROR_DOM_QUOTA_REACHED'
      || err.code === 22 || err.code === 1014
      || /quota/i.test(String(err.message || ''));
  }

  function reportError(err, what) {
    lastError = `${what}: ${err && (err.name || err.message) || err}`;
    if (isQuotaError(err)) {
      if (!notifiedQuota) {
        notifiedQuota = true;
        notify('브라우저 저장 공간이 부족해 자동 저장을 건너뛰었습니다. 큰 영상은 저장되지 않을 수 있어요.', 'err');
      }
    } else if (global.console) {
      console.warn('[storage]', lastError);
    }
  }

  function lsGet(key) {
    try { return global.localStorage.getItem(key); } catch (e) { return null; }
  }
  function lsSet(key, value) {
    try { global.localStorage.setItem(key, value); return true; } catch (e) { reportError(e, 'localStorage 저장'); return false; }
  }
  function lsDel(key) {
    try { global.localStorage.removeItem(key); } catch (e) { /* ignore */ }
  }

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
      req.onblocked = () => { /* 다른 탭이 업그레이드를 막고 있음: 기다린다 */ };
    }).catch((err) => {
      dbFailed = true;
      reportError(err, 'IndexedDB 열기');
      throw err;
    });
    return dbPromise;
  }

  /* 트랜잭션 하나로 실행하고 완료(readwrite 는 commit)까지 기다린다 */
  function withStore(store, mode, fn) {
    return openDb().then((db) => new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(store, mode); } catch (e) { reject(e); return; }
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new Error('IndexedDB 트랜잭션 실패'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB 트랜잭션이 취소되었습니다.'));
      try {
        result = fn(tx.objectStore(store));
      } catch (e) {
        try { tx.abort(); } catch (e2) { /* ignore */ }
        reject(e);
      }
    }));
  }

  function idbGet(store, key) {
    return withStore(store, 'readonly', (os) => {
      const req = os.get(key);
      req.onsuccess = () => { /* 값은 tx.oncomplete 에서 회수 */ };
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

  /* 접속 가능 여부 (한 번만 확인) */
  let readyPromise = null;
  function ready() {
    if (!readyPromise) {
      readyPromise = openDb().then(() => true).catch(() => false);
    }
    return readyPromise;
  }

  /* ---------------------------------------------------------------- 1) 엔진 URL */
  /* localStorage 와 IndexedDB 양쪽에 저장한다. 하나만 있어도 복원된다. */
  function saveEngineUrl(url) {
    const v = String(url == null ? '' : url).trim();
    if (!v) return Promise.resolve('');
    lsSet(ENGINE_KEY, v);
    lsSet(ENGINE_MIRROR_KEY, v);
    return idbPut(STORE_STATE, 'engineUrl', { url: v, savedAt: Date.now() })
      .catch((err) => { reportError(err, '엔진 주소 저장'); });
  }

  /* localStorage → IndexedDB 순으로 읽고, 빠진 쪽을 다시 채운다. */
  async function loadEngineUrl() {
    const fromLs = lsGet(ENGINE_KEY);
    let url = fromLs || '';
    let source = fromLs ? 'localStorage' : '';
    if (!url) {
      try {
        const rec = await idbGet(STORE_STATE, 'engineUrl');
        if (rec && rec.url) {
          url = String(rec.url);
          source = 'indexedDB';
          lsSet(ENGINE_KEY, url);         /* 다음 실행부터는 동기적으로 읽히게 복구 */
          lsSet(ENGINE_MIRROR_KEY, url);
        }
      } catch (e) { /* IDB 없음: 그대로 진행 */ }
      if (!url) {
        const mirror = lsGet(ENGINE_MIRROR_KEY);
        if (mirror) { url = String(mirror); source = 'mirror'; lsSet(ENGINE_KEY, url); }
      }
    }
    return { url, source, restored: source === 'indexedDB' || source === 'mirror' };
  }

  function clearEngineUrl() {
    lsDel(ENGINE_KEY);
    lsDel(ENGINE_MIRROR_KEY);
    return idbDelete(STORE_STATE, 'engineUrl').catch((err) => reportError(err, '엔진 주소 삭제'));
  }

  /* ---------------------------------------------------------------- 2) 프로젝트 */
  function serializeProject(project) {
    if (!project || !SE.state) return null;
    try { return SE.state.toJSON(project); } catch (e) { return null; }
  }

  /* 지금 저장 (디바운스 없이). 저장할 구간이 없으면 저장본을 지운다. */
  function saveProjectNow(project) {
    const json = serializeProject(project);
    if (!json || !(json.segments || []).length) {
      /* 빈 편집기는 '저장된 작업 없음'과 같다: 남아 있던 저장본을 지운다 */
      clearProject();
      return Promise.resolve(false);
    }
    /* 동기 미러 먼저: 탭이 갑자기 닫혀도 남는다 */
    lsSet(PROJECT_MIRROR_KEY, JSON.stringify(json));
    lastSaveAt = Date.now();
    return flushToDb(PROJECT_ID, json);
  }

  function flushToDb(key, json) {
    return idbPut(STORE_STATE, key, { project: json, savedAt: Date.now() })
      .then(() => true)
      .catch((err) => { reportError(err, '편집 내용 저장'); return false; });
  }

  /* 디바운스 자동 저장: 마지막 변경 300ms 뒤 한 번만 쓴다 */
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

  /* 페이지를 떠날 때(새로고침·탭 닫기) 밀린 저장을 즉시 반영 */
  function flushProject(getProject) {
    if (saveTimer) { global.clearTimeout(saveTimer); saveTimer = null; }
    let project = null;
    try { project = (getProject || pendingGetter) ? (getProject || pendingGetter)() : null; } catch (e) { project = null; }
    pendingGetter = null;
    if (!project) return false;
    const json = serializeProject(project);
    if (!json || !(json.segments || []).length) { clearProject(); return false; }
    lsSet(PROJECT_MIRROR_KEY, JSON.stringify(json));
    /* unload 중에는 완료를 기다릴 수 없으니 던져만 둔다 */
    flushToDb(PROJECT_ID, json);
    lastSaveAt = Date.now();
    return true;
  }

  /* 저장된 프로젝트 → SE.state 프로젝트 객체 (정규화 포함) */
  async function loadProject() {
    let raw = null;
    let source = '';
    try {
      const rec = await idbGet(STORE_STATE, PROJECT_ID);
      if (rec && rec.project) { raw = rec.project; source = 'indexedDB'; }
    } catch (e) { /* IDB 없음 → 미러로 */ }
    if (!raw) {
      const mirror = lsGet(PROJECT_MIRROR_KEY);
      if (mirror) {
        try { raw = JSON.parse(mirror); source = 'localStorage'; } catch (e) { raw = null; }
      }
    }
    if (!raw) return null;
    /* 모델이 바뀌어도 안전하게 읽히도록 항상 정규화한다 */
    const project = SE.state.fromJSON(raw);
    if (!project.segments.length) return null;         /* 빈 프로젝트는 복원하지 않는다 */
    return { project, source, savedAt: (raw && raw.exportedAt) || '' };
  }

  function clearProject() {
    if (saveTimer) { global.clearTimeout(saveTimer); saveTimer = null; }
    pendingGetter = null;
    lsDel(PROJECT_MIRROR_KEY);
    return idbDelete(STORE_STATE, PROJECT_ID).catch((err) => reportError(err, '편집 내용 삭제'));
  }
  /* ---------------------------------------------------------------- 3) 영상 파일 */
  async function saveMedia(file) {
    if (!file) return false;
    try {
      await idbPut(STORE_MEDIA, MEDIA_ID, {
        name: file.name || 'source.mp4',
        type: file.type || 'video/mp4',
        size: file.size || 0,
        blob: file,                 /* File 은 그대로 Blob 으로 저장된다 */
        savedAt: Date.now(),
      });
      notifiedQuota = false;
      return true;
    } catch (err) {
      /* 용량 초과: 편집은 계속하고 토스트만 */
      reportError(err, '영상 저장');
      try { await idbDelete(STORE_MEDIA, MEDIA_ID); } catch (e) { /* ignore */ }
      return false;
    }
  }

  async function loadMedia() {
    try {
      const rec = await idbGet(STORE_MEDIA, MEDIA_ID);
      if (!rec || !rec.blob) return null;
      const blob = rec.blob;
      let file = null;
      try {
        file = new File([blob], rec.name || 'source.mp4', {
          type: rec.type || blob.type || 'video/mp4',
          lastModified: (rec.savedAt || Date.now()),
        });
      } catch (e) {
        /* File 생성자가 없는 구형 브라우저: Blob 에 이름을 붙여 쓴다 */
        file = blob;
        try { Object.defineProperty(file, 'name', { value: rec.name || 'source.mp4' }); } catch (e2) { /* ignore */ }
      }
      return { file, name: rec.name || 'source.mp4', size: rec.size || (blob.size || 0), savedAt: rec.savedAt || 0 };
    } catch (err) {
      reportError(err, '영상 복원');
      return null;
    }
  }

  function clearMedia() {
    return idbDelete(STORE_MEDIA, MEDIA_ID).catch((err) => reportError(err, '영상 삭제'));
  }

  /* ---------------------------------------------------------------- 4) BGM 파일 */
  async function saveBgm(file) {
    if (!file) return false;
    try {
      await idbPut(STORE_MEDIA, BGM_ID, {
        name: file.name || 'bgm.mp3',
        type: file.type || 'audio/mpeg',
        size: file.size || 0,
        blob: file,
        savedAt: Date.now(),
      });
      return true;
    } catch (err) {
      reportError(err, 'BGM 저장');
      try { await idbDelete(STORE_MEDIA, BGM_ID); } catch (e) { /* ignore */ }
      return false;
    }
  }

  async function loadBgm() {
    try {
      const rec = await idbGet(STORE_MEDIA, BGM_ID);
      if (!rec || !rec.blob) return null;
      const blob = rec.blob;
      let file = null;
      try {
        file = new File([blob], rec.name || 'bgm.mp3', {
          type: rec.type || blob.type || 'audio/mpeg',
          lastModified: rec.savedAt || Date.now(),
        });
      } catch (e) {
        file = blob;
        try { Object.defineProperty(file, 'name', { value: rec.name || 'bgm.mp3' }); } catch (e2) { /* ignore */ }
      }
      return { file, name: rec.name || 'bgm.mp3', size: rec.size || (blob.size || 0), savedAt: rec.savedAt || 0 };
    } catch (err) {
      reportError(err, 'BGM 복원');
      return null;
    }
  }

  function clearBgm() {
    return idbDelete(STORE_MEDIA, BGM_ID).catch((err) => reportError(err, 'BGM 삭제'));
  }

  /* ---------------------------------------------------------------- 초기화 */
  /* 저장된 작업(프로젝트 + 영상)을 지운다. 엔진 주소 같은 설정은 남긴다. */
  async function clearWorkspace() {
    await clearProject();
    await clearMedia();
    await clearBgm();
    return true;
  }

  /* 저장된 모든 것(프로젝트·영상·BGM·엔진 주소)을 지운다. */
  async function clearAll() {
    await clearProject();
    await clearMedia();
    await clearBgm();
    await clearEngineUrl();
    try { await idbClear(STORE_STATE); } catch (e) { /* ignore */ }
    try { await idbClear(STORE_MEDIA); } catch (e) { /* ignore */ }
    return true;
  }

  SE.storage = {
    DB_NAME, DB_VERSION, STORE_STATE, STORE_MEDIA,
    ENGINE_KEY, PROJECT_MIRROR_KEY, MEDIA_ID, BGM_ID, SAVE_DELAY,
    ready, isAvailable: () => !dbFailed,
    saveEngineUrl, loadEngineUrl, clearEngineUrl,
    saveProjectNow, saveProjectSoon, flushProject, loadProject, clearProject,
    saveMedia, loadMedia, clearMedia,
    saveBgm, loadBgm, clearBgm,
    clearWorkspace, clearAll,
    lastError: () => lastError,
    lastSavedAt: () => lastSaveAt,
  };
})(window);
