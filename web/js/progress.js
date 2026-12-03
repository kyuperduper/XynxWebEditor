/* ============================================================
   progress.js — 미디어 임포트 진행 바 (프로 NLE 스타일)
   파일 선택·드래그&드롭·클립/PIP/BGM 추가·IndexedDB 복원처럼 브라우저가
   파일을 읽고 썸네일·필름스트립·파형을 만드는 동안 단계와 %를 보여준다.

   · SE.importProgress.begin({ total, label })          → job
     · SE.importProgress.begin({ total, label, delayMs }) → delayMs 안에 끝나면 바를 아예 띄우지 않는다
       (새로 열 때의 미디어 복원처럼 "빨리 끝나는 일"이 깜박이는 400ms 바를 만들지 않게)
   · job.file({ name, size, kind })                     → handle
   · handle.stage('read'|'thumb'|'wave'|'save', pct, detail)
   · job.finish()  ← 호출부의 try/finally 에서 반드시 부른다.
     (오류가 나도 100%·오류 표시 후 스스로 사라진다)
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  const MIN_SHOW = 400;      /* 너무 빨리 끝나도 최소 이만큼은 보여 깜빡임을 막는다 */
  const HOLD_DONE = 460;     /* 100%(또는 오류)를 잠깐 보여 준 뒤 사라진다 */
  const MAX_LOG = 80;        /* 최근 단계 기록(검증·디버그용) */

  const KIND_ICON = { video: 'film', image: 'image', audio: 'music' };
  const KIND_WORD = { video: '영상', image: '사진', audio: '오디오' };

  const history = [];
  let active = null;

  const $ = (id) => (global.document ? global.document.getElementById(id) : null);
  const now = () => (global.performance && global.performance.now ? global.performance.now() : Date.now());

  function fmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }

  function clampPct(v) {
    const n = Number(v);
    if (!isFinite(n)) return 0;
    return Math.max(0, Math.min(100, n));
  }

  function stageLabel(key, detail, kind) {
    if (key === 'thumb') {
      if (detail && detail.i) return '썸네일 추출 중 (' + detail.i + '/' + (detail.n || 6) + ')';
      return kind === 'image' ? '썸네일 만드는 중' : '썸네일 추출 중';
    }
    if (key === 'wave') return '오디오 파형 분석 중';
    if (key === 'save') return '작업 저장 중';
    if (key === 'done') return '완료';
    if (key === 'error') return '가져오지 못했습니다';
    return kind === 'audio' ? '오디오 읽는 중' : '미디어 읽는 중';
  }

  function icon(name, size) {
    return (SE.icons && SE.icons.icon) ? SE.icons.icon(name, '', size) : '';
  }

  function setText(id, text) { const el = $(id); if (el) el.textContent = text; }
  function setHTML(id, html) { const el = $(id); if (el) el.innerHTML = html; }

  function push(entry) {
    history.push(entry);
    if (history.length > MAX_LOG) history.shift();
  }

  /* 한 파일의 진행 상황을 job 에 흘려보내는 손잡이 */
  class FileHandle {
    constructor(job, info) {
      this.job = job;
      this.info = info || {};
      this.name = this.info.name || '';
      this.kind = this.info.kind || '';
    }

    stage(key, pct, detail) {
      const job = this.job;
      if (!job || job.finished || job.handle !== this) return;
      const v = clampPct(pct);
      push({
        t: Date.now(), stage: key, pct: Math.round(v), name: this.name,
        index: job.index, kind: this.kind,
        detail: detail ? { i: detail.i, n: detail.n } : null,
      });
      job._paint({ pct: v, stage: stageLabel(key, detail, this.kind) });
    }

    fail(message) {
      const job = this.job;
      if (!job || job.finished) return;
      const msg = String(message || '');
      job.error = msg;
      push({
        t: Date.now(), stage: 'error', pct: 100, name: this.name,
        index: job.index, kind: this.kind, detail: msg ? { message: msg } : null,
      });
      const bar = $('importBar');
      if (bar && !bar.hidden) {
        bar.dataset.state = 'error';
        setHTML('importBarState', icon('close', 12));
        setText('importBarStage', '가져오지 못했습니다' + (msg ? ' · ' + msg : ''));
        job._paint({ pct: 100 });
      }
    }
  }

  class Job {
    constructor(opts) {
      opts = opts || {};
      if (active) active._drop();
      this.label = opts.label || '미디어 가져오는 중';
      this.total = Math.max(1, Number(opts.total) || 1);
      this.index = 0;
      this.kind = '';
      this.error = '';
      this.finished = false;
      this.timer = null;
      this.handle = null;
      this.startedAt = now();
      /* delayMs — 이 시간 안에 끝나는 작업이면 진행 바를 아예 띄우지 않는다 */
      this.delayMs = Math.max(0, Number(opts.delayMs) || 0);
      this.showTimer = null;
      this.shown = false;
      this.shownAt = 0;
      active = this;

      if (this.delayMs > 0) {
        this.showTimer = global.setTimeout(() => { this.showTimer = null; this._show(); }, this.delayMs);
      } else {
        this._show();
      }
    }

    _show() {
      if (this.finished) return;
      this.shown = true;
      this.shownAt = now();
      const bar = $('importBar');
      if (bar) {
        bar.hidden = false;
        bar.dataset.state = 'active';
        bar.setAttribute('aria-busy', 'true');
        bar.title = this.label;
      }
      setHTML('importBarState', icon('spinner', 12));
      this._paint({ name: '', size: 0, kind: '', pct: 0, stage: this.label, count: '' });
    }

    /* 파일 순서를 넘겨받아 진행 손잡이를 만든다 */
    file(info) {
      info = info || {};
      this.index = Math.min(this.total, this.index + 1);
      this.kind = info.kind || '';
      const handle = new FileHandle(this, info);
      this.handle = handle;
      /* 지연 표시 중(아직 숨김)이면 바를 띄우지 않고 글자만 갱신해 둔다 */
      if (this.shown) {
        const bar = $('importBar');
        if (bar) {
          bar.hidden = false;
          bar.dataset.state = 'active';
          bar.setAttribute('aria-busy', 'true');
          setHTML('importBarState', icon('spinner', 12));
        }
      }
      this._paint({
        name: info.name || '', size: info.size, kind: this.kind, pct: 0,
        stage: stageLabel('read', null, this.kind),
        count: this.total > 1 ? this.index + ' / ' + this.total : (KIND_WORD[this.kind] || ''),
      });
      push({
        t: Date.now(), stage: 'file', pct: 0, name: info.name || '',
        index: this.index, kind: this.kind, detail: null,
      });
      return handle;
    }

    _paint(p) {
      const bar = $('importBar');
      if (!bar) return;
      if (p.name !== undefined) {
        setText('importBarName', p.name || this.label);
        bar.title = p.name || this.label;
      }
      if (p.size !== undefined) setText('importBarSize', p.size ? fmtSize(p.size) : '');
      if (p.kind !== undefined) setHTML('importBarKind', icon(KIND_ICON[p.kind] || 'film', 15));
      if (p.stage !== undefined) setText('importBarStage', p.stage);
      if (p.pct !== undefined) {
        const v = clampPct(p.pct);
        setText('importBarPct', Math.round(v) + '%');
        const fill = $('importBarFill');
        if (fill) fill.style.width = v.toFixed(1) + '%';
        const track = $('importBarTrack');
        if (track) track.setAttribute('aria-valuenow', String(Math.round(v)));
      }
      if (p.count !== undefined) setText('importBarCount', p.count);
    }

    /* 호출부의 finally 에서 항상 부른다 — 오류여도 바가 남지 않는다 */
    finish() {
      if (this.finished) return;
      this.finished = true;
      if (this.showTimer) { global.clearTimeout(this.showTimer); this.showTimer = null; }
      /* delayMs 안에 끝났다 — 바를 한 번도 띄우지 않는다(깜박임 없음) */
      if (!this.shown) {
        if (active === this) active = null;
        return;
      }
      const wait = Math.max(0, MIN_SHOW - (now() - this.shownAt));
      const bar = $('importBar');
      if (bar && !bar.hidden) {
        bar.setAttribute('aria-busy', 'false');
        if (this.error) {
          bar.dataset.state = 'error';
          setHTML('importBarState', icon('close', 12));
          this._paint({ pct: 100, stage: '가져오지 못했습니다 · ' + this.error });
        } else {
          bar.dataset.state = 'done';
          setHTML('importBarState', icon('check', 12));
          this._paint({ pct: 100, stage: '완료' });
        }
      }
      this.timer = global.setTimeout(() => this._hide(), wait + HOLD_DONE);
    }

    _hide() {
      const bar = $('importBar');
      if (bar) {
        bar.hidden = true;
        bar.dataset.state = '';
        bar.removeAttribute('aria-busy');
        bar.removeAttribute('title');
      }
      if (this.timer) { global.clearTimeout(this.timer); this.timer = null; }
      if (this.showTimer) { global.clearTimeout(this.showTimer); this.showTimer = null; }
      if (active === this) active = null;
    }

    /* 새 작업이 시작되면 이전 작업의 대기 타이머만 끊는다(바는 새 작업이 다시 그린다) */
    _drop() {
      if (this.timer) { global.clearTimeout(this.timer); this.timer = null; }
      if (this.showTimer) { global.clearTimeout(this.showTimer); this.showTimer = null; }
      this.finished = true;
      this.handle = null;
    }
  }

  SE.importProgress = {
    begin: (opts) => new Job(opts),
    active: () => !!active,
    stageLabel,
    fmtSize,
    log: () => history.slice(),
    MIN_SHOW,
    HOLD_DONE,
  };
})(window);
