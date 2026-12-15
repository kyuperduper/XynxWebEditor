/* ============================================================
   media.js — 미디어 라이브러리
   영상·사진·BGM 파일을 Blob URL 로 열고, 재생용 <video> 요소·썸네일·
   필름스트립·오디오 파형(peaks)을 준비한다. 파일은 이 브라우저 안에서만
   다뤄지고 IndexedDB(storage)에 자동 보존된다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  const S = SE.state;

  const FILM_FRAMES = 6;
  const FILM_H = 72;
  const HEIC_NAME = /\.(heic|heif)$/i;
  const HEIC_TYPE = /^image\/hei[cf](-sequence)?$/i;
  const HEIC_NOTICE = '이 브라우저는 HEIC 미리보기를 직접 열지 못해 렌더 엔진 연결이 필요합니다';

  function kindOf(file) {
    const name = String(file && file.name || '').toLowerCase();
    const type = String(file && file.type || '').toLowerCase();
    if (type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif)$/.test(name)) return 'image';
    if (type.startsWith('audio/') || /\.(mp3|wav|m4a|aac|ogg|flac|opus|weba)$/.test(name)) return 'audio';
    return 'video';
  }

  /* HEIC/HEIF 사진인가 — 이름과 MIME 둘 다 본다 (아이폰은 이름을 대문자로도 준다) */
  function isHeic(file) {
    if (!file) return false;
    return HEIC_NAME.test(String(file.name || '')) || HEIC_TYPE.test(String(file.type || '').trim());
  }

  /* 연결된 렌더 엔진 주소 — 없으면 '' (오프라인 브라우저) */
  function engineBase() {
    try {
      if (SE.exporters && typeof SE.exporters.engineBase === 'function') return String(SE.exporters.engineBase() || '');
    } catch (e) { /* 아래 기본값 */ }
    return '';
  }

  /* HEIC 한 장을 렌더 엔진(POST /preview/heic)으로 보내 고화질 JPEG Blob 을 받는다.
     opus 1) pillow-heif → 2) macOS sips → 3) ffmpeg 순서로 서버가 변환한다. */
  async function heicToJpeg(file, opts) {
    opts = opts || {};
    if (!file) throw new Error('HEIC 파일이 없습니다.');
    const base = String(opts.base != null ? opts.base : engineBase()).replace(/\/+$/, '');
    if (!base) throw new Error('렌더 엔진 주소가 없습니다.');
    const fetchImpl = opts.fetch || (typeof global.fetch === 'function' ? global.fetch.bind(global) : null);
    if (!fetchImpl) throw new Error('이 브라우저에서는 파일을 보낼 수 없습니다.');
    const form = new global.FormData();
    form.append('file', file, String(file.name || 'image.heic'));
    const headers = (SE.exporters && typeof SE.exporters.engineHeaders === 'function')
      ? SE.exporters.engineHeaders() : {};
    const init = { method: 'POST', body: form, headers };
    const timeout = Number(opts.timeout) > 0 ? Number(opts.timeout) : 45000;
    let timer = 0;
    if (global.AbortController) {
      const ctrl = new global.AbortController();
      init.signal = ctrl.signal;
      timer = global.setTimeout(() => { try { ctrl.abort(); } catch (e) { /* ignore */ } }, timeout);
    }
    try {
      const res = await fetchImpl(base + '/preview/heic', init);
      if (!res || !res.ok) {
        let detail = '';
        try { detail = String((await res.json()).error || ''); } catch (e) { /* 본문 없음 */ }
        throw new Error(detail || ('HEIC 변환 실패 (HTTP ' + ((res && res.status) || 0) + ')'));
      }
      const type = String((res.headers && res.headers.get && res.headers.get('content-type')) || '');
      const blob = await res.blob();
      if (!blob || !blob.size) throw new Error('HEIC 변환 결과가 비었습니다.');
      if (type && !/^image\//i.test(type)) throw new Error('HEIC 변환 결과가 이미지가 아닙니다: ' + type);
      return blob;
    } finally {
      if (timer) global.clearTimeout(timer);
    }
  }

  /* 이미지 한 장을 <img> 로 연다 (HEIC 네이티브 디코딩 시도 · 실패는 예외로) */
  function loadImage(url, timeout) {
    const img = new global.Image();
    img.decoding = 'async';
    img.src = url;
    return waitEvent(img, 'load', timeout || 15000).then(() => img);
  }

  /* 엔진도 없고 브라우저도 HEIC 을 못 여는 경우 — 빈 화면 대신 파일명 카드 */
  function placeholderThumb(name) {
    const d = global.document;
    if (!d) return '';
    const canvas = d.createElement('canvas');
    canvas.width = 320; canvas.height = 180;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    ctx.fillStyle = '#0e1420';
    ctx.fillRect(0, 0, 320, 180);
    ctx.strokeStyle = 'rgba(120,160,230,.35)';
    ctx.lineWidth = 2;
    ctx.strokeRect(10, 10, 300, 160);
    ctx.fillStyle = '#8fb6ff';
    ctx.font = 'bold 30px system-ui,-apple-system,sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('HEIC', 160, 78);
    ctx.fillStyle = '#93a3bd';
    ctx.font = '15px system-ui,-apple-system,sans-serif';
    const label = String(name || 'image.heic');
    ctx.fillText(label.length > 24 ? label.slice(0, 23) + '…' : label, 160, 112);
    try { return canvas.toDataURL('image/jpeg', 0.7); } catch (e) { return ''; }
  }

  function noticeHeic(name) {
    try {
      if (SE.ui && typeof SE.ui.toast === 'function') {
        SE.ui.toast(HEIC_NOTICE + (name ? ': ' + name : ''), 'err', 6500);
      }
    } catch (e) { /* 안내 실패는 가져오기를 막지 않는다 */ }
  }

  function waitEvent(el, ok, timeout, setup) {
    return new Promise((resolve, reject) => {
      let done = false;
      const clean = () => {
        done = true;
        global.clearTimeout(timer);
        el.removeEventListener(ok, onOk);
        el.removeEventListener('error', onErr);
      };
      const onOk = () => { if (!done) { clean(); resolve(el); } };
      const onErr = () => { if (!done) { clean(); reject(new Error('미디어를 읽지 못했습니다.')); } };
      const timer = global.setTimeout(() => {
        if (!done) { clean(); reject(new Error('미디어 응답이 없습니다.')); }
      }, timeout || 12000);
      el.addEventListener(ok, onOk, { once: true });
      el.addEventListener('error', onErr, { once: true });
      try { if (setup) setup(); } catch (e) { /* ignore */ }
    });
  }

  class MediaLibrary {
    constructor() {
      this.items = new Map();     /* mediaId -> item */
      this.listeners = new Set();
    }

    onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
    _emit() { this.listeners.forEach(fn => { try { fn(); } catch (e) { /* ignore */ } }); }

    get(id) { return (id && this.items.get(id)) || null; }
    has(id) { return !!(id && this.items.has(id)); }
    list() { return Array.from(this.items.values()); }
    /* 기기에 저장하지 못한 파일들 — 화면에서 이름을 보여 주고 JSON 백업을 권한다 */
    unsaved() { return this.list().filter(it => it.saved === false); }

    /* 같은 원본(mediaId)을 여러 클립·레이어가 동시에 다른 시점으로 쓸 수 있도록
       슬롯(클립/레이어/ PIP 아이디)마다 독립된 <video> 를 돌려준다.
       하나의 요소를 공유하면 서로의 seek·재생 상태를 덮어써 프레임이 겹친다.
       slot 이 없으면 원본 요소(item.video)를 그대로 쓴다(썸네일·필름스트립용). */
    elementFor(id, slot) {
      const item = this.get(id);
      if (!item || !item.video) return null;
      const key = String(slot || '');
      if (!key || key === 'main') return item.video;
      if (!item.surfaces) item.surfaces = new Map();
      const live = item.surfaces.get(key);
      if (live) return live;
      const d = global.document;
      if (!d) return item.video;
      const el = d.createElement('video');
      el.playsInline = true;
      el.preload = 'auto';
      el.crossOrigin = 'anonymous';
      el.muted = true;
      el.dataset.xynxSlot = key;
      this.touch(el);
      elsHost(el);
      el.src = item.url;
      try { el.load(); } catch (e) { /* ignore */ }
      item.surfaces.set(key, el);
      return el;
    }

    /* 지금 쓰고 있는 슬롯을 표시한다 — 정리(retain)가 방금 만든·재생 중인 1080p 슬롯을
       걷어내면 같은 원본을 다시 열고 시크하는 비용(경계 버벅임)이 생긴다. */
    touch(el) {
      if (el && el.dataset) el.dataset.xynxHot = String(Date.now());
    }

    /* 지금 필요 없는 슬롯 <video> 를 걷어낸다 — 긴 프로젝트에서 클립마다 디코더가 쌓여
       메모리·CPU 를 잡아먹던 것을 막는다(재생 창 주변 몇 개만 남긴다).
       keep: 남길 슬롯 키 Set('clip:<id>' / 'pip:<id>') · protect: 절대 건드리면 안 되는 요소 Set
       opts: { playing } — 재생 중에는 방금 만든(또는 방금 쓴) 슬롯을 걷어내지 않는다.
         프리롤로 세운 1080p 슬롯이 지워지면 경계에서 처음부터 다시 읽어야 해 버벅인다. */
    retain(keep, protect, opts) {
      if (!keep) return 0;
      const playing = !!(opts && opts.playing);
      const now = Date.now();
      const hotMs = 8000;
      let freed = 0;
      for (const item of this.items.values()) {
        if (!item.surfaces || !item.surfaces.size) continue;
        const keepSet = new Set();
        for (const key of item.surfaces.keys()) if (keep.has(key)) keepSet.add(key);
        if (keepSet.size === item.surfaces.size) continue;
        for (const [key, el] of Array.from(item.surfaces.entries())) {
          if (keepSet.has(key)) continue;
          if (protect && protect.has(el)) { keepSet.add(key); continue; }
          if (playing && el.dataset && now - Number(el.dataset.xynxHot || 0) < hotMs) {
            keepSet.add(key);
            continue;
          }
          try { el.pause(); } catch (e) { /* ignore */ }
          try { el.removeAttribute('src'); el.load(); } catch (e) { /* ignore */ }
          try { el.remove(); } catch (e) { /* ignore */ }
          item.surfaces.delete(key);
          freed += 1;
        }
      }
      return freed;
    }

    /* 슬롯 요소 정리 (미디어를 닫거나 클립이 사라졌을 때) */
    releaseSurfaces(id, keep) {
      const item = this.get(id);
      if (!item || !item.surfaces) return;
      const keepSet = keep ? new Set(Array.from(keep)) : null;
      for (const [key, el] of Array.from(item.surfaces.entries())) {
        if (keepSet && keepSet.has(key)) continue;
        try { el.pause(); } catch (e) { /* ignore */ }
        try { el.removeAttribute('src'); el.load(); } catch (e) { /* ignore */ }
        try { el.remove(); } catch (e) { /* ignore */ }
        item.surfaces.delete(key);
      }
    }

    /* 파일을 라이브러리에 연다. persist=true 면 IndexedDB 에도 저장한다.
       opts.report(stage, pct, detail) 로 읽기·썸네일·파형·저장 단계를 알린다.
       opts.meta(저장된 메타데이터)가 있으면 썸네일·필름스트립·파형을 다시 만들지 않는다. */
    async add(file, opts) {
      opts = opts || {};
      if (!file) throw new Error('파일이 없습니다.');
      const emit = (stage, pct, detail) => {
        if (typeof opts.report !== 'function') return;
        try { opts.report(stage, pct, detail); } catch (e) { /* 진행 표시 실패는 가져오기를 막지 않는다 */ }
      };
      const id = opts.id || ('m_' + Math.random().toString(36).slice(2, 10));
      const existing = this.items.get(id);
      if (existing) this.dispose(id);

      const kind = opts.kind || kindOf(file);
      const url = URL.createObjectURL(file);
      const cached = (opts.meta && typeof opts.meta === 'object') ? opts.meta : null;
      const item = {
        id, kind, file, url,
        name: file.name || (kind === 'image' ? 'image' : kind === 'audio' ? 'bgm' : 'clip'),
        size: file.size || 0,
        width: 0, height: 0, duration: 0, hasAudio: kind !== 'image',
        video: null, image: null, thumb: '', strip: '', peaks: null,
        ready: false, error: '',
      };
      this.items.set(id, item);

      try {
        if (kind === 'video') await this._prepareVideo(item, emit, cached);
        else if (kind === 'image') await this._prepareImage(item, emit, cached);
        else await this._prepareAudio(item, emit, cached);
      } catch (err) {
        item.error = err.message || String(err);
      }

      if (opts.persist !== false) {
        emit('save', 88);
        /* 저장 실패(용량 초과 등)를 숨기지 않는다 — UI 가 미저장 파일명과 JSON 백업을 안내한다 */
        await this.persistItem(item);
        emit('save', 100);
        if (!item.saved) {
          try {
            if (SE.ui && typeof SE.ui.mediaSaveFailed === 'function') SE.ui.mediaSaveFailed(item);
          } catch (e) { /* 안내 실패는 가져오기를 막지 않는다 */ }
        }
      } else {
        /* restore 처럼 이미 저장소에 있는 파일은 저장된 것으로 본다 */
        item.saved = !!(opts.persist === false && opts.restored !== false);
        item.saveError = '';
        emit('done', 100);
      }
      this._emit();
      return item;
    }

    async persistItem(item) {
      try {
        item.saved = await SE.storage.saveMedia(item.id, item.file, metaOf(item)) === true;
      } catch (e) { item.saved = false; }
      item.saveError = item.saved ? '' : String(SE.storage.lastError() || '저장 공간 부족');
      return item.saved;
    }

    async _prepareVideo(item, emit, cached) {
      const say = emit || function () {};
      const el = global.document.createElement('video');
      el.playsInline = true;
      el.preload = 'auto';
      el.crossOrigin = 'anonymous';
      el.muted = true;
      elsHost(el);
      el.src = item.url;
      say('read', 3);
      await waitEvent(el, 'loadedmetadata', 15000, () => el.load());
      item.video = el;
      item.width = el.videoWidth || 0;
      item.height = el.videoHeight || 0;
      item.duration = Number.isFinite(el.duration) ? el.duration : 0;
      item.hasAudio = true;   /* 브라우저는 오디오 유무를 바로 알려주지 않는다: FFmpeg 쪽에서 판단 */
      item.ready = item.width > 0;
      say('read', 16);
      if (cached && cached.thumb) {
        /* 저장된 썸네일·필름스트립 재사용 — 프레임 캑처(가장 느린 단계)를 건너뛴다 */
        if (!item.width && cached.width) item.width = cached.width;
        if (!item.height && cached.height) item.height = cached.height;
        if (!item.duration && cached.duration) item.duration = cached.duration;
        item.thumb = cached.thumb;
        item.strip = cached.strip || cached.thumb;
        item.ready = item.width > 0;
        say('thumb', 84);
        return;
      }
      /* 첫 프레임 썸네일 */
      try { item.thumb = await this._grabFrame(el, Math.min(0.1, item.duration * 0.05)); } catch (e) { /* ignore */ }
      say('thumb', 20);
      await this._filmstrip(item, say);
    }

    async _prepareImage(item, emit, cached) {
      const say = emit || function () {};
      let img = null;
      say('read', 4);
      try {
        /* 아이폰 Safari(17+) 는 HEIC 을 <img> 로 바로 그린다 */
        img = await loadImage(item.url, 15000);
      } catch (err) {
        if (!isHeic(item.file)) throw err;
        /* 크롬·윈도우·안드로이드는 HEIC 을 못 그린다 → 렌더 엔진이 JPEG 으로 바꿔 준다 */
        say('read', 10);
        const converted = await this._convertHeic(item, say);
        if (!converted) { this._imagePlaceholder(item); say('thumb', 84); return; }
        img = await loadImage(item.url, 15000);
      }
      item.image = img;
      item.width = img.naturalWidth || 0;
      item.height = img.naturalHeight || 0;
      item.duration = 0;
      item.hasAudio = false;
      say('read', 32);
      say('thumb', 40);
      if (cached && cached.thumb) {
        if (!item.width && cached.width) item.width = cached.width;
        if (!item.height && cached.height) item.height = cached.height;
        item.thumb = cached.thumb;
        item.strip = cached.strip || cached.thumb;
        item.ready = item.width > 0;
        say('thumb', 84);
        return;
      }
      item.thumb = this._imageThumb(img);
      item.strip = item.thumb;
      item.ready = item.width > 0;
      say('thumb', 84);
    }

    /* HEIC → 고화질 JPEG (미리보기·썸네일·캔버스 공용). 원본 파일은 item.file 에 그대로 둔다 */
    async _convertHeic(item, emit) {
      const say = emit || function () {};
      try {
        const blob = await heicToJpeg(item.file);
        item.sourceUrl = item.sourceUrl || item.url;   /* 원본 Blob URL 은 업로드·복원용으로 남긴다 */
        try { item.url = URL.createObjectURL(blob); } catch (e) { throw new Error('변환된 이미지를 열지 못했습니다.'); }
        item.previewBlob = blob;
        item.previewConverted = true;
        say('read', 24);
        return blob;
      } catch (err) {
        item.previewError = (err && err.message) || String(err);
        return null;
      }
    }

    /* 엔진 없이 HEIC 을 못 열 때 — 깨진 빈 화면 대신 파일명 플레이스홀더 + 안내 */
    _imagePlaceholder(item) {
      item.placeholder = true;
      item.ready = false;
      item.error = '';
      item.width = item.width || 0;
      item.height = item.height || 0;
      item.duration = 0;
      item.hasAudio = false;
      item.thumb = placeholderThumb(item.name);
      item.strip = item.thumb;
      noticeHeic(item.name);
    }

    async _prepareAudio(item, emit, cached) {
      const say = emit || function () {};
      const el = global.document.createElement('audio');
      el.preload = 'auto';
      elsHost(el, true);
      el.src = item.url;
      say('read', 4);
      try {
        await waitEvent(el, 'loadedmetadata', 12000, () => el.load());
        item.audioEl = el;
        item.duration = Number.isFinite(el.duration) ? el.duration : 0;
      } catch (e) { /* 디코딩으로 다시 시도 */ }
      item.ready = true;
      say('read', 26);
      say('wave', 30);
      if (cached && cached.peaks) {
        /* 저장된 파형 재사용 — 오디오 전체 디코딩(가끔 느린 단계)을 건너뛴다 */
        item.peaks = cached.peaks;
        if (cached.duration) item.duration = cached.duration;
        say('wave', 84);
        this._emit();
        return;
      }
      await this._peaks(item, say);
    }

    /* 오디오 파형(peaks) — 계산이 끝나면 duration·파형을 확정한다 */
    async _peaks(item, emit) {
      const say = emit || function () {};
      try {
        const buf = await SE.audio.decodeFile(item.file);
        item.audioBuffer = buf;
        item.duration = buf.duration || item.duration;
        say('wave', 70);
        item.peaks = SE.audio.computePeaks(buf, 1600);
        say('wave', 84);
      } catch (e) { /* 파형 없이 진행 */ }
      this._emit();
    }

    async _filmstrip(item, emit) {
      const say = emit || function () {};
      const el = item.video;
      if (!el || !item.ready) { say('thumb', 84); return; }
      const count = FILM_FRAMES;
      const dur = item.duration || 0;
      const cellW = Math.max(24, Math.round(FILM_H * (item.width / Math.max(1, item.height))));
      const canvas = global.document.createElement('canvas');
      canvas.width = cellW * count;
      canvas.height = FILM_H;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#0d111a';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const temp = global.document.createElement('video');
      temp.playsInline = true; temp.muted = true; temp.preload = 'auto';
      elsHost(temp);
      temp.src = item.url;
      try {
        await waitEvent(temp, 'loadedmetadata', 12000, () => temp.load());
        for (let i = 0; i < count; i++) {
          const at = dur > 0 ? (dur * (i + 0.5) / count) : 0;
          try {
            await seekTo(temp, at);
            ctx.drawImage(temp, i * cellW, 0, cellW, FILM_H);
          } catch (e) { /* 프레임 하나 실패는 넘어간다 */ }
          say('thumb', 20 + Math.round(64 * (i + 1) / count), { i: i + 1, n: count });
        }
        item.strip = canvas.toDataURL('image/jpeg', 0.62);
      } catch (e) { /* 필름스트립 없이 썸네일만 */ }
      finally {
        temp.removeAttribute('src');
        try { temp.load(); } catch (e) { /* ignore */ }
        temp.remove();
      }
      this._emit();
    }

    async _grabFrame(el, at) {
      await seekTo(el, at);
      const canvas = global.document.createElement('canvas');
      const w = 160, h = Math.max(1, Math.round(160 * (el.videoHeight / Math.max(1, el.videoWidth))));
      canvas.width = w; canvas.height = h;
      canvas.getContext('2d').drawImage(el, 0, 0, w, h);
      return canvas.toDataURL('image/jpeg', 0.7);
    }

    _imageThumb(img) {
      const canvas = global.document.createElement('canvas');
      const w = 160, h = Math.max(1, Math.round(160 * (img.naturalHeight / Math.max(1, img.naturalWidth))));
      canvas.width = w; canvas.height = h;
      canvas.getContext('2d').drawImage(img, 0, 0, w, h);
      return canvas.toDataURL('image/jpeg', 0.7);
    }

    /* 저장된 미디어를 라이브러리에 올린다 (새로고침 복원)
       · 저장된 메타데이터(meta)가 있으면 썸네일·필름스트립·파형을 다시 만들지 않는다
       · 예전 저장본(meta 없음)은 한 번 만들고 나서 meta 를 채워 둔다 — 다음 복원부터 빠르다 */
    async restore(id, opts) {
      if (!id) return null;
      if (this.items.has(id)) return this.items.get(id);
      const rec = await SE.storage.loadMedia(id);
      if (!rec || !rec.file) return null;
      const cached = rec.meta || null;
      const item = await this.add(rec.file, { id, persist: false, report: opts && opts.report, meta: cached });
      if (!cached && item && !item.error && SE.storage.saveMediaMeta) {
        try { await SE.storage.saveMediaMeta(id, metaOf(item)); } catch (e) { /* ignore */ }
      }
      return item;
    }

    dispose(id) {
      const item = this.items.get(id);
      if (!item) return;
      this.items.delete(id);
      try { if (item.url) URL.revokeObjectURL(item.url); } catch (e) { /* ignore */ }
      try { if (item.sourceUrl && item.sourceUrl !== item.url) URL.revokeObjectURL(item.sourceUrl); } catch (e) { /* ignore */ }
      /* v69 — 프리뷰 사본(프록시)을 쓰던 항목은 원본 URL 과 사본 URL 을 둘 다 놓아 준다 */
      for (const u of [item.originalUrl, item.proxyUrl]) {
        try { if (u && u !== item.url && u !== item.sourceUrl) URL.revokeObjectURL(u); } catch (e) { /* ignore */ }
      }
      if (item.video) {
        try { item.video.pause(); } catch (e) { /* ignore */ }
        item.video.removeAttribute('src');
        try { item.video.load(); } catch (e) { /* ignore */ }
        item.video.remove();
      }
      if (item.surfaces) {
        for (const [key, el] of Array.from(item.surfaces.entries())) {
          try { el.pause(); } catch (e) { /* ignore */ }
          try { el.removeAttribute('src'); el.load(); } catch (e) { /* ignore */ }
          try { el.remove(); } catch (e) { /* ignore */ }
          item.surfaces.delete(key);
        }
      }
      if (item.audioEl) { try { item.audioEl.pause(); } catch (e) { /* ignore */ } item.audioEl.remove(); }
      this._emit();
    }

    disposeAll() {
      Array.from(this.items.keys()).forEach(id => this.dispose(id));
    }
  }

  /* 라이브러리 항목의 저장용 메타데이터 — IndexedDB 미디어 레코드에 함께 넣는다 */
  function metaOf(item) {
    if (!item) return null;
    return {
      duration: Number(item.duration) || 0,
      width: Number(item.width) || 0,
      height: Number(item.height) || 0,
      hasAudio: !!item.hasAudio,
      thumb: String(item.thumb || ''),
      strip: String(item.strip || ''),
      peaks: (item.peaks && item.peaks.length) ? item.peaks : null,
    };
  }

  /* 오프스크린 재생 요소: display:none 이면 일부 브라우저가 프레임을 그리지 않는다 */
  function elsHost(el, audio) {
    const d = global.document;
    if (!d || !d.body) return;
    el.style.cssText = audio
      ? 'position:fixed;left:-4px;top:-4px;width:1px;height:1px;opacity:0;pointer-events:none;z-index:-1'
      : 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.001;pointer-events:none;z-index:-1';
    d.body.appendChild(el);
  }

  function seekTo(el, at) {
    return new Promise((resolve, reject) => {
      if (Math.abs((el.currentTime || 0) - at) < 0.01 && el.readyState >= 2) { resolve(); return; }
      const timer = global.setTimeout(() => { cleanup(); resolve(); }, 4000);
      const onSeeked = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error('seek 실패')); };
      function cleanup() {
        global.clearTimeout(timer);
        el.removeEventListener('seeked', onSeeked);
        el.removeEventListener('error', onError);
      }
      el.addEventListener('seeked', onSeeked, { once: true });
      el.addEventListener('error', onError, { once: true });
      try { el.currentTime = Math.max(0, at); } catch (e) { cleanup(); resolve(); }
    });
  }

  /* 클립·레이어·PIP → 재생 요소. kind==='image' 는 공유 <img>, 영상은 슬롯별 <video>.
     slotId 를 주면 그 클립의 슬롯을 함께 쓴다 — 연속 컷 체인이 첫 클립의 <video> 하나를
     이어 쓰도록(Seamless Handover) ui.js 가 seamlessHeadId(project, clip) 를 넘긴다. */
  function sourceFor(clip, prefix, slotId) {
    if (!clip || !clip.mediaId) return null;
    const item = SE.library.get(clip.mediaId);
    if (!item) return null;
    const kind = clip.kind || (item.kind === 'image' ? 'image' : 'video');
    if (kind === 'image') return item.image;
    const slot = (prefix || 'item') + ':' + (slotId || clip.id || clip.mediaId);
    return SE.library.elementFor(clip.mediaId, slot);
  }

  SE.media = { MediaLibrary, kindOf, isHeic, heicToJpeg, seekTo, sourceFor, metaOf };

  /* 미디어 라이브러리 단일 인스턴스 */
  SE.library = new MediaLibrary();
})(window);
