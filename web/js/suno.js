/* ============================================================
   suno.js — 공식 Suno MCP 연동 (BGM 만들기)
   · 백엔드: 연결된 로컬/TX2 엔진의 /suno/*  또는  같은 오리진 Pages Functions(/suno/*)
   · OAuth 2.0 PKCE 로그인은 팝업 → 콜백 페이지가 postMessage 로 결과를 알려준다
   · 곡 생성은 Suno 크레딧을 쓰므로 사용자가 [생성]을 누를 때만 호출한다
   · 완성된 오디오는 내려받아 IndexedDB(보관함)에 넣고 A1(BGM)·A2(오디오 트랙)에 자동 삽입
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  const S = SE.state;

  const POLL_MS = 4000;
  const POLL_TIMEOUT = 8 * 60 * 1000;
  const GENRES = ['신스팝', '로파이', '시네마틱', 'K-pop', '하이퍼팝', '어쿠스틱', '트랩', '재즈', '앰비언트'];
  const LENGTHS = [
    { id: '', label: '자동' },
    { id: '30', label: '30초' },
    { id: '60', label: '1분' },
    { id: '120', label: '2분' },
  ];

  const state = {
    backend: null,          /* { kind: 'engine'|'proxy'|'none', base, label } */
    status: null,
    tools: null,
    loading: false,
    busy: false,
    phase: '',
    message: '',
    progress: 0,
    clips: [],
    error: '',
    target: 'A1',
    popup: null,
    timer: 0,
    startedAt: 0,
    form: {
      prompt: '', genre: '', style: '', bpm: '', length: '',
      instrumental: true, lyrics: '', title: '',
    },
  };

  function $(id) { return document.getElementById(id); }
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function toast(msg, kind, ms) { if (SE.ui && SE.ui.toast) SE.ui.toast(msg, kind || '', ms || 3200); }

  /* ---------------------------------------------------------------- 백엔드 */
  function engineBase() {
    try {
      if (SE.exporters && typeof SE.exporters.engineBase === 'function') {
        return String(SE.exporters.engineBase() || '').replace(/\/+$/, '');
      }
    } catch (e) { /* ignore */ }
    return '';
  }

  function timeoutFetch(url, opts, ms) {
    const init = Object.assign({ cache: 'no-store' }, opts || {});
    if (!global.AbortController) return global.fetch(url, init);
    const ctrl = new global.AbortController();
    init.signal = ctrl.signal;
    const timer = global.setTimeout(() => { try { ctrl.abort(); } catch (e) { /* ignore */ } }, ms || 4000);
    return global.fetch(url, init).finally(() => global.clearTimeout(timer));
  }

  async function probeBackend(base) {
    const url = base + '/suno/status?origin=' + encodeURIComponent(global.location.origin || '');
    try {
      const res = await timeoutFetch(url, { headers: authHeaders({ Accept: 'application/json' }) }, 2600);
      if (!res.ok) return false;
      const info = await res.json();
      return !!(info && info.ok !== false);
    } catch (e) {
      return false;
    }
  }

  /* 같은 오리진에 Pages Functions 가 있는지 — GitHub Pages(정적)에서는 시도하지 않는다 */
  function sameOriginCandidate(host) {
    const forced = new URLSearchParams(global.location.search || '').get('suno');
    if (forced === 'off') return false;
    const gh = /(^|\.)github\.io$/i.test(host) || /githubusercontent\.com$/i.test(host) || /github\.com$/i.test(host);
    if (gh) return false;
    if (forced === 'proxy') return true;
    if (/\.pages\.dev$/i.test(host) || /\.workers\.dev$/i.test(host) || /\.netlify\.app$/i.test(host)) return true;
    if (!/^https?:$/.test(global.location.protocol)) return false;
    /* localhost 도 확인한다 — `wrangler pages dev` 는 http://localhost:8788 에서 /suno/* 를 서빙한다.
       (엔진 확인이 먼저라, 엔진이 살아 있으면 이 경로로 오지 않는다) */
    return true;   /* same-origin 에 백엔드 프록시가 있는지 한 번 확인해 본다 */
  }

  async function resolveBackend(force) {
    if (state.backend && !force) return state.backend;
    state.backend = { kind: 'none', base: '', label: '' };
    try {
      const res = await SE.exporters.checkEngine(1700);
      if (res && res.ok) {
        state.backend = { kind: 'engine', base: String(res.url || engineBase()).replace(/\/+$/, ''), label: '로컬·TX2 엔진' };
        return state.backend;
      }
    } catch (e) { /* 아래 same-origin 시도 */ }
    const host = String(global.location.hostname || '').toLowerCase();
    if (sameOriginCandidate(host) && await probeBackend('')) {
      state.backend = { kind: 'proxy', base: '', label: 'Cloudflare Pages Functions' };
    }
    return state.backend;
  }

  function apiUrl(path) {
    const base = state.backend && state.backend.base ? state.backend.base : '';
    return base + path;
  }

  /* 터널 엔진(--auth-token)이면 X-Xynx-Token 을 더한다 (같은 오리진 프록시에는 붙이지 않는다) */
  function authHeaders(extra) {
    const headers = Object.assign({}, extra || {});
    const isEngine = !!(state.backend && state.backend.kind === 'engine');
    if (isEngine && SE.exporters && typeof SE.exporters.engineHeaders === 'function') {
      const withToken = SE.exporters.engineHeaders(headers);
      return withToken;
    }
    return headers;
  }

  async function api(path, opts, ms) {
    const init = Object.assign({ headers: {} }, opts || {});
    init.headers = authHeaders(init.headers);
    if (init.body && typeof init.body !== 'string') {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(init.body);
    }
    init.headers.Accept = 'application/json';
    const res = await timeoutFetch(apiUrl(path), init, ms || 30000);
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok || (data && data.ok === false)) {
      const err = new Error((data && (data.error || data.message)) || ('Suno 요청 실패 (HTTP ' + res.status + ')'));
      err.status = res.status;
      err.code = (data && data.code) || '';
      err.data = data;
      throw err;
    }
    return data || {};
  }

  /* ---------------------------------------------------------------- 상태 */
  async function refreshStatus(deep) {
    const backend = await resolveBackend();
    if (backend.kind === 'none') {
      state.status = { ok: false, backend: 'none', connected: false };
      return null;
    }
    state.loading = true;
    try {
      const info = await api('/suno/status?deep=' + (deep ? '1' : '0')
        + '&origin=' + encodeURIComponent(global.location.origin || ''), {}, 12000);
      state.status = info;
      return info;
    } catch (e) {
      state.status = { ok: false, connected: false, error: e.message };
      return null;
    } finally {
      state.loading = false;
    }
  }

  function statusLine() {
    if (state.loading) return { kind: 'warn', text: 'Suno 연결 상태 확인 중…' };
    if (!state.backend || state.backend.kind === 'none') return { kind: 'off', text: '엔진 없음' };
    if (state.status && state.status.connected) {
      const left = Number(state.status.expiresIn || 0);
      return { kind: 'ok', text: '연결됨' + (left > 0 ? ' · 토큰 ' + Math.max(1, Math.round(left / 60)) + '분 남음' : '') };
    }
    if (state.status && state.status.loginRequired) return { kind: 'warn', text: '로그인 만료 — 다시 로그인' };
    return { kind: 'warn', text: '로그인 필요' };
  }

  /* ---------------------------------------------------------------- 시트 */
  function openSheet(target) {
    if (target) state.target = target === 'A2' ? 'A2' : 'A1';
    state.bootstrapped = false;
    if (SE.ui && SE.ui.app) {
      SE.ui.app.sheet = { kind: 'suno', id: null, focus: '' };
      const layer = $('sheetLayer');
      if (layer) layer.hidden = false;
      renderSheet();
      refreshStatus(false).then(() => { if (SE.ui.app.sheet && SE.ui.app.sheet.kind === 'suno') updateStatusBar(); });
    }
  }

  function setTarget(target) {
    state.target = target === 'A2' ? 'A2' : 'A1';
  }

  /* 시트를 다시 열 때는 백엔드를 새로 확인한다(엔진을 그사이 켰을 수 있다) */
  function resetBackend() {
    state.backend = null;
    state.status = null;
    state.bootstrapped = false;
  }

  function statusChip() {
    const line = statusLine();
    const cls = line.kind === 'ok' ? 'on' : (line.kind === 'off' ? 'off' : 'wait');
    return '<span class="suno-status ' + cls + '"><i></i>' + esc(line.text) + '</span>';
  }

  function renderSheet() {
    const body = $('sheetBody');
    if (!body) return;
    /* 처음 열 때 한 번만 상태를 확인하고 다시 그린다 (백엔드가 없으면 재시도하지 않는다 —
       그렇지 않으면 status 가 계속 null 이라 renderSheet↔refreshStatus 가 끝없이 돈다) */
    if (!state.bootstrapped) {
      state.bootstrapped = true;
      refreshStatus(false).then(() => {
        const app = SE.ui && SE.ui.app;
        if (app && app.sheet && app.sheet.kind === 'suno') renderSheet();
      }).catch(() => { /* 상태 확인 실패는 안내 문구로 충분하다 */ });
    }
    const title = $('sheetTitle');
    if (title) title.textContent = 'Suno 로 음악 만들기';
    const backend = state.backend || { kind: 'none' };
    const f = state.form;
    const connected = !!(state.status && state.status.connected);
    const ready = backend.kind !== 'none';

    let html = '';

    /* 1) 연결 상태 */
    html += '<div class="section suno-head">'
      + '<div class="suno-head-row"><div class="suno-brand">' + SE.icons.icon('suno', 'suno-ico', 20)
      + '<div><b>Suno</b><em>공식 MCP · 곡 생성은 Suno 크레딧 사용</em></div></div>'
      + '<div class="suno-head-actions">' + statusChip() + '</div></div>';

    if (!ready) {
      html += '<div class="sheet-note warn" id="sunoNoBackend">'
        + '<b>로컬/TX2 엔진 연결 시 Suno MCP 사용 가능</b><br>'
        + '이 페이지는 정적 호스팅(GitHub Pages)이라 Suno 를 부를 백엔드가 없습니다. '
        + '① 이 컴퓨터에서 <code>python3 local/server.py</code> 를 켜고 엔진을 연결하거나 '
        + '② Cloudflare Pages(<code>functions/suno</code>)로 배포하면 여기서 바로 로그인·생성이 됩니다.'
        + '</div>'
        + '<div class="row wrap"><button class="btn small" id="sunoEngineBtn" type="button">'
        + SE.icons.icon('settings', '', 13) + '<span>엔진 연결 설정</span></button>'
        + '<button class="btn ghost small" id="sunoRetryBtn" type="button">다시 확인</button></div>'
        + '</div>';
      body.innerHTML = html;
      bindBase();
      return;
    }

    if (!connected) {
      html += '<div class="row wrap suno-login-row">'
        + '<button class="btn small suno-login" id="sunoLoginBtn" type="button">'
        + SE.icons.icon('suno', '', 14) + '<span>Suno 로그인</span></button>'
        + '<button class="btn ghost small" id="sunoRetryBtn" type="button">상태 새로고침</button>'
        + '</div>'
        + '<p class="hint">로그인은 Suno 공식 OAuth(PKCE)로 진행되고, 토큰은 이 기기의 '
        + (backend.kind === 'engine' ? '엔진(<code>~/.xynx</code>)' : '암호화된 쿠키')
        + '에만 저장됩니다. 비밀번호는 편집기가 보지 않습니다.</p>';
    } else {
      html += '<div class="row wrap suno-login-row">'
        + '<button class="btn ghost small" id="sunoToolsBtn" type="button">도구 확인</button>'
        + '<button class="btn ghost small" id="sunoLogoutBtn" type="button">로그아웃</button>'
        + '</div>';
    }
    html += '</div>';

    /* 2) 입력 */
    html += '<div class="section' + (connected ? '' : ' suno-dim') + '">'
      + '<p class="section-title">어떤 음악이 필요한가요</p>'
      + '<label class="field"><span>분위기 · 레퍼런스</span>'
      + '<textarea id="sunoPrompt" rows="2" maxlength="600" placeholder="예: 새벽 도시를 걷는 듯한 몽환적인 신스팝, 낮은 베이스">' + esc(f.prompt) + '</textarea></label>'
      + '<div class="suno-chips" id="sunoGenres">'
      + GENRES.map((g) => '<button class="chip-btn' + (f.genre === g ? ' sel' : '') + '" type="button" data-genre="' + esc(g) + '">' + esc(g) + '</button>').join('')
      + '</div>'
      + '<label class="field"><span>장르 · 스타일 (직접 입력)</span>'
      + '<input type="text" id="sunoStyle" maxlength="200" placeholder="예: warm analog synth, 80s pop, dreamy" value="' + esc(f.style) + '"></label>'
      + '<div class="grid2">'
      + '<label class="field"><span>BPM (선택)</span><input type="number" id="sunoBpm" min="40" max="200" step="1" placeholder="자동" value="' + esc(f.bpm) + '"></label>'
      + '<label class="field"><span>길이</span><select id="sunoLength">'
      + LENGTHS.map((l) => '<option value="' + l.id + '"' + (f.length === l.id ? ' selected' : '') + '>' + l.label + '</option>').join('')
      + '</select></label>'
      + '</div>'
      + '<label class="switch suno-switch"><input type="checkbox" id="sunoInstrumental"' + (f.instrumental ? ' checked' : '') + '><span>인스트루멘탈 (가사 없이 · BGM 용)</span></label>'
      + '<label class="field suno-lyrics"' + (f.instrumental ? ' hidden' : '') + '><span>가사 (선택)</span>'
      + '<textarea id="sunoLyrics" rows="4" maxlength="4000" placeholder="[Verse]&#10;...">' + esc(f.lyrics) + '</textarea></label>'
      + '<label class="field"><span>곡 제목 (선택)</span><input type="text" id="sunoTitle" maxlength="120" placeholder="예: Midnight Walk" value="' + esc(f.title) + '"></label>'
      + '<div class="suno-target">'
      + '<span>넣을 트랙</span>'
      + '<div class="suno-seg" role="group" aria-label="넣을 트랙">'
      + '<button type="button" data-target="A1" class="' + (state.target === 'A1' ? 'sel' : '') + '">A1 · BGM</button>'
      + '<button type="button" data-target="A2" class="' + (state.target === 'A2' ? 'sel' : '') + '">A2 · 오디오</button>'
      + '</div></div>'
      + '<div class="row wrap suno-actions">'
      + '<button class="btn small suno-generate" id="sunoGenerateBtn" type="button"' + (connected && !state.busy ? '' : ' disabled') + '>'
      + SE.icons.icon('suno', '', 14) + '<span>' + (state.busy ? '만드는 중…' : '음악 생성') + '</span></button>'
      + '<span class="hint suno-credit">생성 1회에 Suno 크레딧이 사용됩니다.</span>'
      + '</div>'
      + '</div>';

    /* 3) 진행/결과 */
    html += '<div class="section suno-progress-wrap" id="sunoProgressWrap"' + (state.busy || state.clips.length || state.error ? '' : ' hidden') + '>'
      + '<div class="suno-progress"><div class="suno-bar" id="sunoBar" style="width:' + Math.max(4, state.progress) + '%"></div></div>'
      + '<div class="suno-phase" id="sunoPhase">' + esc(state.phase || '') + '</div>'
      + '<div class="suno-msg" id="sunoMsg">' + esc(state.message || '') + '</div>'
      + '<div id="sunoClips">' + clipsHtml() + '</div>'
      + '</div>';

    /* 4) 고급 */
    html += '<details class="suno-advanced"><summary>연결 정보</summary><div id="sunoAdvanced">' + advancedHtml(backend) + '</div></details>';

    body.innerHTML = html;
    bindBase();
    bindForm();
  }

  function clipsHtml() {
    if (!state.clips.length) return '';
    return state.clips.map((clip, i) => {
      const status = clip.audioUrl ? '완성' : (clip.status === 'error' || clip.status === 'failed' ? '실패' : '만드는 중');
      return '<div class="suno-clip">'
        + '<div class="suno-clip-main"><b>' + esc(clip.title || ('Suno 트랙 ' + (i + 1))) + '</b>'
        + '<em>' + esc(status) + (clip.duration ? ' · ' + Math.round(clip.duration) + '초' : '') + '</em></div>'
        + (clip.audioUrl ? '<button class="btn tiny ghost" type="button" data-clip-insert="' + i + '">다시 넣기</button>' : '')
        + '</div>';
    }).join('');
  }

  function advancedHtml(backend) {
    const s = state.status || {};
    const rows = [
      ['백엔드', backend.kind === 'engine' ? '엔진 · ' + esc(backend.base) : (backend.kind === 'proxy' ? 'Cloudflare Pages Functions (same-origin)' : '없음')],
      ['MCP', esc(s.resource || 'https://api.suno.com/mcp')],
      ['OAuth', 'PKCE S256 · ' + esc(s.clientId || '—')],
      ['스코프', esc(s.scope || '—')],
      ['토큰 만료', esc(s.expiresAt || '—')],
    ];
    let html = '<dl class="suno-meta">' + rows.map(([k, v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('') + '</dl>';
    if (state.tools) {
      html += '<p class="hint">도구 ' + state.tools.count + '개 · 생성 <code>' + esc(state.tools.generate || '—')
        + '</code> · 대기 <code>' + esc(state.tools.wait || '—') + '</code></p>';
    }
    return html;
  }

  function updateStatusBar() {
    const host = document.querySelector('.suno-head-actions');
    if (host) host.innerHTML = statusChip();
    const btn = $('sunoGenerateBtn');
    const connected = !!(state.status && state.status.connected);
    if (btn) btn.disabled = !(connected && !state.busy);
    const wrap = document.querySelector('.suno-login-row');
    if (wrap && connected && !$('sunoLogoutBtn')) {
      wrap.innerHTML = '<button class="btn ghost small" id="sunoToolsBtn" type="button">도구 확인</button>'
        + '<button class="btn ghost small" id="sunoLogoutBtn" type="button">로그아웃</button>';
      bindAuth();
    }
  }

  function updateProgress() {
    const wrap = $('sunoProgressWrap');
    if (wrap) wrap.hidden = false;
    if ($('sunoBar')) $('sunoBar').style.width = Math.max(4, Math.min(100, state.progress)) + '%';
    if ($('sunoPhase')) $('sunoPhase').textContent = state.phase || '';
    if ($('sunoMsg')) $('sunoMsg').textContent = state.message || '';
    const clips = $('sunoClips');
    if (clips) clips.innerHTML = clipsHtml();
    const btn = $('sunoGenerateBtn');
    if (btn) {
      btn.disabled = state.busy || !(state.status && state.status.connected);
      const label = btn.querySelector('span');
      if (label) label.textContent = state.busy ? '만드는 중…' : '음악 생성';
    }
  }

  /* ---------------------------------------------------------------- 바인딩 */
  function bindBase() {
    const engineBtn = $('sunoEngineBtn');
    if (engineBtn) engineBtn.addEventListener('click', () => {
      if (SE.ui && SE.ui.openEngineSettings) { SE.ui.closeSheet(); SE.ui.openEngineSettings(); }
    });
    const retry = $('sunoRetryBtn');
    if (retry) retry.addEventListener('click', async () => {
      retry.disabled = true;
      state.bootstrapped = true;
      await resolveBackend(true);
      state.tools = null;
      await refreshStatus(true);
      renderSheet();
      retry.disabled = false;
    });
    bindAuth();
    const clips = $('sunoClips');
    if (clips) clips.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-clip-insert]');
      if (!btn) return;
      const clip = state.clips[Number(btn.dataset.clipInsert)];
      if (clip) insertClip(clip);
    });
  }

  function bindAuth() {
    const login = $('sunoLoginBtn');
    if (login) login.addEventListener('click', () => startAuth(login));
    const logout = $('sunoLogoutBtn');
    if (logout) logout.addEventListener('click', async () => {
      logout.disabled = true;
      try {
        await api('/suno/auth/logout', { method: 'POST', body: {} });
        state.status = null;
        await refreshStatus(false);
        toast('Suno 연결을 해제했습니다.', 'ok');
        renderSheet();
      } catch (e) {
        toast(e.message, 'err');
        logout.disabled = false;
      }
    });
    const toolsBtn = $('sunoToolsBtn');
    if (toolsBtn) toolsBtn.addEventListener('click', async () => {
      toolsBtn.disabled = true;
      try {
        state.tools = await api('/suno/tools', {}, 20000);
        toast('Suno 도구 ' + state.tools.count + '개를 확인했습니다.', 'ok');
      } catch (e) {
        toast(e.message, 'err', 4200);
      } finally {
        toolsBtn.disabled = false;
        const adv = $('sunoAdvanced');
        if (adv) adv.innerHTML = advancedHtml(state.backend || { kind: 'none' });
      }
    });
  }

  function bindForm() {
    const prompt = $('sunoPrompt');
    if (prompt) prompt.addEventListener('input', () => { state.form.prompt = prompt.value; });
    const style = $('sunoStyle');
    if (style) style.addEventListener('input', () => { state.form.style = style.value; });
    const bpm = $('sunoBpm');
    if (bpm) bpm.addEventListener('input', () => { state.form.bpm = bpm.value; });
    const length = $('sunoLength');
    if (length) length.addEventListener('change', () => { state.form.length = length.value; });
    const title = $('sunoTitle');
    if (title) title.addEventListener('input', () => { state.form.title = title.value; });
    const lyrics = $('sunoLyrics');
    if (lyrics) lyrics.addEventListener('input', () => { state.form.lyrics = lyrics.value; });
    const inst = $('sunoInstrumental');
    if (inst) inst.addEventListener('change', () => {
      state.form.instrumental = inst.checked;
      const field = document.querySelector('.suno-lyrics');
      if (field) field.hidden = inst.checked;
    });
    const genres = $('sunoGenres');
    if (genres) genres.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-genre]');
      if (!btn) return;
      const g = btn.dataset.genre;
      state.form.genre = state.form.genre === g ? '' : g;
      genres.querySelectorAll('[data-genre]').forEach((b) => b.classList.toggle('sel', b.dataset.genre === state.form.genre));
    });
    const seg = document.querySelector('.suno-seg');
    if (seg) seg.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-target]');
      if (!btn) return;
      state.target = btn.dataset.target;
      seg.querySelectorAll('[data-target]').forEach((b) => b.classList.toggle('sel', b.dataset.target === state.target));
    });
    const gen = $('sunoGenerateBtn');
    if (gen) gen.addEventListener('click', () => startGenerate());
  }

  /* ---------------------------------------------------------------- 로그인 */
  async function startAuth(btn) {
    if (!state.backend || state.backend.kind === 'none') { toast('엔진 또는 Pages Functions 가 필요합니다.', 'err'); return; }
    let popup = null;
    try {
      popup = global.open('about:blank', 'xynx-suno-auth', 'width=520,height=720,menubar=no,toolbar=no');
    } catch (e) { popup = null; }
    if (btn) btn.disabled = true;
    try {
      const origin = global.location.origin;
      const redirect = state.backend.kind === 'engine' ? state.backend.base : origin;
      const info = await api('/suno/auth/start', { method: 'POST', body: { origin, redirect } }, 30000);
      if (!info.authUrl) throw new Error('Suno 로그인 주소를 받지 못했습니다.');
      if (popup) {
        try { popup.location.href = info.authUrl; } catch (e) { popup = null; }
      }
      if (!popup) { global.location.href = info.authUrl; }
      state.message = 'Suno 로그인 창에서 계정을 연결해 주세요.';
      toast('Suno 로그인 창을 열었습니다.', '', 3000);
    } catch (e) {
      if (popup) { try { popup.close(); } catch (err) { /* ignore */ } }
      toast(e.message, 'err', 4600);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /* 콜백 페이지가 보내는 결과 */
  function onMessage(ev) {
    const data = ev && ev.data;
    if (!data || data.type !== 'xynx-suno-auth') return;
    if (data.ok) {
      toast('Suno 계정을 연결했습니다.', 'ok', 3600);
      refreshStatus(true).then(() => { if (SE.ui && SE.ui.app && SE.ui.app.sheet && SE.ui.app.sheet.kind === 'suno') renderSheet(); });
    } else {
      toast('Suno 연결 실패: ' + (data.message || ''), 'err', 5000);
    }
    state.message = data.message || '';
  }

  /* ---------------------------------------------------------------- 생성 */
  function currentForm() {
    const f = state.form;
    const styleParts = [];
    if (f.genre) styleParts.push(f.genre);
    if (f.style) styleParts.push(f.style);
    if (Number(f.bpm) > 0) styleParts.push(Number(f.bpm) + ' BPM');
    return {
      prompt: String(f.prompt || '').trim(),
      style: styleParts.join(', '),
      lyrics: f.instrumental ? '' : String(f.lyrics || '').trim(),
      title: String(f.title || '').trim(),
      instrumental: !!f.instrumental,
      bpm: Number(f.bpm) > 0 ? Number(f.bpm) : 0,
      duration: f.length ? Number(f.length) : 0,
    };
  }

  async function startGenerate() {
    if (state.busy) return;
    const form = currentForm();
    if (!form.prompt && !form.style && !form.lyrics) {
      toast('분위기나 장르를 하나 이상 적어 주세요.', 'err');
      return;
    }
    if (!(state.status && state.status.connected)) { toast('먼저 Suno 에 로그인해 주세요.', 'err'); return; }
    state.busy = true;
    state.error = '';
    state.clips = [];
    state.progress = 8;
    state.phase = 'Suno 에 곡을 요청하는 중…';
    state.message = '보통 1~3분 걸립니다. 창을 닫아도 Suno 보관함에는 남습니다.';
    state.startedAt = Date.now();
    updateProgress();
    try {
      const res = await api('/suno/generate', { method: 'POST', body: form }, 90000);
      const ids = res.ids || [];
      if (!ids.length) throw new Error('Suno 가 곡 id 를 주지 않았습니다. (도구 응답 형식 확인 필요)');
      state.progress = 22;
      state.phase = 'Suno 가 작곡 중… (' + ids.length + '개 후보)';
      state.message = res.message || '';
      if (res.clips && res.clips.length) state.clips = res.clips.slice();
      updateProgress();
      const clips = await pollClips(ids);
      state.clips = clips;
      const ready = clips.filter((c) => c.audioUrl);
      if (!ready.length) throw new Error(pollError(clips) || '곡이 완성되지 않았습니다.');
      state.progress = 78;
      state.phase = '오디오를 내려받는 중…';
      updateProgress();
      await insertClip(ready[0]);
      state.progress = 100;
      state.phase = '완성 — ' + (state.target === 'A2' ? 'A2 오디오 트랙' : 'A1 BGM') + '에 넣었습니다.';
      state.message = ready[0].title || '';
    } catch (e) {
      state.error = e.message || String(e);
      state.phase = '실패';
      state.message = state.error + (e.code === 'auth_required' ? ' — 다시 로그인해 주세요.' : '');
      if (e.code === 'auth_required' || e.status === 401) refreshStatus(false);
      toast('Suno 생성 실패: ' + state.error, 'err', 5200);
    } finally {
      state.busy = false;
      updateProgress();
    }
  }

  function pollError(clips) {
    const bad = (clips || []).find((c) => /error|failed/.test(String(c.status || '')));
    return bad ? ('Suno 가 곡을 만들지 못했습니다 (' + bad.status + ')') : '';
  }

  async function pollClips(ids) {
    const started = Date.now();
    let clips = state.clips.length ? state.clips.slice() : ids.map((id) => ({ id, status: 'processing', audioUrl: '' }));
    while (Date.now() - started < POLL_TIMEOUT) {
      await new Promise((r) => global.setTimeout(r, POLL_MS));
      let res;
      try {
        res = await api('/suno/generate?ids=' + encodeURIComponent(ids.join(',')) + '&timeout=20', {}, 45000);
      } catch (e) {
        if (e.status === 401) throw e;
        continue;   /* 일시 오류는 다음 폴링에서 */
      }
      if (res.clips && res.clips.length) clips = res.clips;
      const ready = clips.filter((c) => c.audioUrl);
      const elapsed = Math.round((Date.now() - started) / 1000);
      state.progress = Math.min(74, 22 + Math.round((elapsed / 90) * 50));
      state.phase = ready.length ? '곡이 완성됐습니다 — 내려받는 중…'
        : 'Suno 가 작곡 중… ' + elapsed + '초';
      state.clips = clips;
      updateProgress();
      if (ready.length) return clips;
      if (clips.length && clips.every((c) => /error|failed/.test(String(c.status || '')))) return clips;
    }
    throw new Error('곡이 시간 안에 완성되지 않았습니다. Suno 보관함에서 확인해 보세요.');
  }

  function safeName(clip) {
    const base = String(clip.title || 'suno').replace(/[\\/:*?"<>|\n\r\t]+/g, ' ').trim().slice(0, 60) || 'suno';
    return base + '.mp3';
  }

  async function insertClip(clip) {
    if (!clip || !clip.audioUrl) return null;
    state.phase = '오디오를 내려받아 보관함에 넣는 중…';
    updateProgress();
    const res = await timeoutFetch(apiUrl('/suno/audio?url=' + encodeURIComponent(clip.audioUrl)),
      { headers: authHeaders({ Accept: 'audio/*' }) }, 120000);
    if (!res.ok) throw new Error('오디오를 내려받지 못했습니다 (HTTP ' + res.status + ').');
    const blob = await res.blob();
    if (!blob || !blob.size) throw new Error('내려받은 오디오가 비었습니다.');
    const name = safeName(clip);
    let file;
    try { file = new File([blob], name, { type: 'audio/mpeg', lastModified: Date.now() }); }
    catch (e) { file = blob; try { Object.defineProperty(file, 'name', { value: name }); } catch (e2) { /* ignore */ } }
    const item = await SE.library.add(file, { persist: true });
    if (item && item.error) throw new Error(item.error);
    if (!item.duration && clip.duration) item.duration = clip.duration;
    const target = state.target;
    if (SE.ui && SE.ui.insertSunoAudio) {
      SE.ui.insertSunoAudio(item, target);
    }
    toast('Suno 곡을 ' + (target === 'A2' ? 'A2 오디오 트랙' : 'A1 BGM') + '에 넣었습니다.', 'ok', 4200);
    return item;
  }

  /* 시트를 닫거나 다른 시트로 갈 때 타이머 정리 */
  function stop() {
    if (state.timer) { global.clearTimeout(state.timer); state.timer = 0; }
  }

  global.addEventListener('message', onMessage);
  global.addEventListener('pagehide', stop);

  SE.suno = {
    state, resolveBackend, refreshStatus, openSheet, setTarget, renderSheet, resetBackend,
    startGenerate, startAuth, insertClip, statusLine,
  };
})(window);
