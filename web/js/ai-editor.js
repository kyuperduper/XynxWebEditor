/* ============================================================
   ai-editor.js — 내장 AI 편집 채팅 (AI 편집 에이전트)

   타임라인을 보고 말로 편집한다.
     · 상단바 [AI] → 채팅 패널
     · LLM 연결(OpenAI · Anthropic Claude · OpenCodex · 커스텀/로컬)은
       접이식 설정에서 고르고, API 키는 이 기기 localStorage 에만 저장한다.
     · 보낼 때 현재 프로젝트 요약(비율·길이·플레이헤드·선택 클립·V1 클립·자막·BGM·엔진 상태)을
       시스템 프롬프트로 함께 보내고, 모델이 돌려준 JSON 액션을 지금 타임라인에 바로 적용한다.
     · 적용 직전 SE.history.before('AI 편집') 를 한 번만 쌓으므로 실수는 Undo 1회로 복구된다.

   세 층으로 나눠 두었다.
     1) 순수 층 — parseReply · normalizeAction · projectContext · buildSystemPrompt ·
        applyActions · splitClipAt : DOM·네트워크 없이 그대로 검증한다(tests/ai-editor.test.js).
     2) 연결 층 — 엔진 POST /ai/chat 프록시 우선, 없으면 제공자 직접 호출(CORS 되면).
     3) 화면 층 — 패널 열기/닫기·메시지·설정·모의 모드. init(ctx) 로 ui.js 가 붙인다.

   API 키는 프로젝트 JSON·엔진 로그·디스크에 남기지 않는다(요청 본문으로만 전달).
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  const S = SE.state;

  const SETTINGS_KEY = 'xynx_ai_settings';
  const HISTORY_LIMIT = 10;        /* 모델에 함께 보내는 최근 대화 수 */
  const REQUEST_TIMEOUT = 60000;   /* LLM 응답 대기(ms) */

  /* ---------------------------------------------------------------- 제공자 */
  const PROVIDERS = {
    openai: {
      id: 'openai', label: 'OpenAI', keyHint: 'sk-…',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-4o-mini', needsKey: true, proxyOnly: false,
      note: 'api.openai.com — 브라우저에서 직접 호출됩니다(CORS 허용).',
    },
    anthropic: {
      id: 'anthropic', label: 'Anthropic Claude', keyHint: 'sk-ant-…',
      endpoint: 'https://api.anthropic.com/v1/messages',
      model: 'claude-sonnet-4-5', needsKey: true, proxyOnly: true,
      note: '브라우저 CORS 를 피하려고 엔진의 /ai/chat 프록시를 먼저 씁니다.',
    },
    opencodex: {
      id: 'opencodex', label: 'OpenCodex', keyHint: '터널에서 요구할 때만 입력',
      baseUrl: 'http://127.0.0.1:10100/v1',
      model: '', needsKey: false, proxyOnly: false,
      note: '로컬, Tailscale 또는 터널의 OpenCodex 주소를 사용할 수 있습니다.',
    },
    custom: {
      id: 'custom', label: '커스텀 / 로컬 (OpenAI 호환)', keyHint: '(없어도 됨)',
      endpoint: '', baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'llama3.1', needsKey: false, proxyOnly: false,
      note: 'Ollama · vLLM · LM Studio 같은 OpenAI 호환 서버 주소를 넣으세요.',
    },
  };
  const PROVIDER_IDS = Object.keys(PROVIDERS);

  /* ---------------------------------------------------------------- 액션 목록
     모델이 돌려주는 actions[] 의 종류. clipIndex 는 0부터(V1 순서)이고 -1 은 마지막 클립이다. */
  const ACTION_SPEC = [
    { id: 'set_ratio', params: 'ratio: "9:16"|"4:5"|"1:1"|"16:9"' },
    { id: 'seek', params: 't: 초' },
    { id: 'split_clip', params: 'clipIndex(또는 -1) · t(결과 타임라인 초, 선택)' },
    { id: 'delete_clip', params: 'clipIndex' },
    { id: 'set_clip_speed', params: 'clipIndex · speed: 0.25~4' },
    { id: 'set_clip_fade', params: 'clipIndex · fadeIn: 0~5초 · fadeOut: 0~5초' },
    { id: 'set_clip_volume', params: 'clipIndex · volume: 0~1 · muted: true|false' },
    { id: 'set_clip_transform', params: 'clipIndex · zoom: 0.2~4 · panX: -1~1 · panY: -1~1' },
    { id: 'set_transition', params: 'clipIndex · type: none|fade|dissolve|wipeleft · duration: 0.1~1' },
    { id: 'add_subtitle', params: 'start · duration · text · anim: none|fade|pop|slideUp|typewriter' },
    { id: 'add_keyframe', params: 'clipIndex · t(클립 안 로컬 초) · scale · x · y · opacity' },
    { id: 'auto_cut_silence', params: 'clipIndex(선택) · noiseDb · minSilenceSec · padSec — 엔진 필요' },
    { id: 'auto_captions', params: 'clipIndex(선택) · language: auto|ko|en — 엔진 필요' },
  ];
  const ACTION_IDS = ACTION_SPEC.map(a => a.id);

  const ACTION_ALIASES = {
    ratio: 'set_ratio', aspect: 'set_ratio', set_aspect: 'set_ratio',
    seek_to: 'seek', playhead: 'seek',
    split: 'split_clip', cut: 'split_clip', split_at: 'split_clip',
    delete: 'delete_clip', remove_clip: 'delete_clip', deleteClip: 'delete_clip',
    speed: 'set_clip_speed', set_speed: 'set_clip_speed',
    fade: 'set_clip_fade', set_fade: 'set_clip_fade',
    volume: 'set_clip_volume', mute: 'set_clip_volume', set_volume: 'set_clip_volume',
    transform: 'set_clip_transform', zoom: 'set_clip_transform', pan: 'set_clip_transform',
    transition: 'set_transition',
    subtitle: 'add_subtitle', caption: 'add_subtitle', add_caption: 'add_subtitle', text: 'add_subtitle',
    keyframe: 'add_keyframe',
    auto_cut: 'auto_cut_silence', autocut: 'auto_cut_silence', cut_silence: 'auto_cut_silence',
    silence: 'auto_cut_silence', silence_cut: 'auto_cut_silence',
    captions: 'auto_captions', auto_caption: 'auto_captions', transcribe: 'auto_captions',
  };

  /* 빠른 예시 칩 — 한 번 탭하면 입력창에 문장이 들어간다 */
  const CHIPS = [
    { label: '맨 앞/뒤 0.8초 페이드', prompt: '맨 앞 클립에는 0.8초 페이드 인, 맨 뒤 클립에는 0.8초 페이드 아웃을 넣어줘' },
    { label: '무음 구간 자동 컷', prompt: '무음 구간을 찾아 자동으로 잘라줘' },
    { label: '3초 지점 분할', prompt: '3초 지점에서 클립을 나눠줘' },
    { label: '자막 추가', prompt: '아래쪽에 자막 "오늘의 한 컷"을 2.5초 동안 넣어줘' },
    { label: '4:5로 바꾸기', prompt: '화면 비율을 4:5로 바꿔줘' },
  ];

  /* ================================================================ 공용 유틸 */
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
  function num(v, def) {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return Number.isFinite(n) ? n : def;
  }
  function round(v, d) {
    const p = Math.pow(10, d === undefined ? 3 : d);
    return Math.round(v * p) / p;
  }
  function str(v, max) {
    return String(v === undefined || v === null ? '' : v).slice(0, max || 400);
  }
  function pick(o, keys) {
    for (const k of keys) {
      if (o && o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k];
    }
    return undefined;
  }

  /* ---------------------------------------------------------------- 설정 */
  const DEFAULTS = {
    provider: 'openai', model: PROVIDERS.openai.model, apiKey: '', baseUrl: '', mock: false,
  };

  function readSettings() {
    try {
      const raw = global.localStorage ? global.localStorage.getItem(SETTINGS_KEY) : '';
      const saved = raw ? JSON.parse(raw) : null;
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) return saved;
    } catch (e) { /* 저장값이 깨졌으면 기본값 */ }
    return {};
  }

  /* OpenCodex의 주소와 키는 다른 제공자의 저장값과 공유하지 않는다. */
  function providerSettings(saved, provider) {
    const config = provider === 'opencodex' ? (saved.openCodex || {}) : saved;
    return {
      model: str(config.model, 120) || PROVIDERS[provider].model,
      apiKey: str(config.apiKey, 400),
      baseUrl: str(config.baseUrl, 400),
    };
  }

  function getSettings() {
    const saved = readSettings();
    const provider = PROVIDER_IDS.includes(saved.provider) ? saved.provider : DEFAULTS.provider;
    return { provider, ...providerSettings(saved, provider), mock: !!saved.mock };
  }

  function saveSettings(patch = {}) {
    const saved = readSettings();
    const requested = patch.provider ?? saved.provider;
    const provider = PROVIDER_IDS.includes(requested) ? requested : DEFAULTS.provider;
    const previous = providerSettings(saved, provider);
    const config = {
      model: str(patch.model ?? previous.model, 120),
      apiKey: str(patch.apiKey ?? previous.apiKey, 400),
      baseUrl: str(patch.baseUrl ?? previous.baseUrl, 400),
    };
    const mock = !!(patch.mock ?? saved.mock);
    const next = provider === 'opencodex' ? { ...saved, openCodex: config } : { ...saved, ...config };
    try {
      if (global.localStorage) global.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...next, provider, mock }));
    } catch (e) { /* 용량·차단 — 이번 세션만 쓴다 */ }
    return { provider, ...config, mock };
  }

  function clearSettings() {
    try {
      if (global.localStorage) global.localStorage.removeItem(SETTINGS_KEY);
    } catch (e) { /* ignore */ }
    return getSettings();
  }

  /* 설정이 실제로 호출 가능한 상태인지 — 화면 배지·안내 문구의 근거 */
  function settingsState(s) {
    const set = s || getSettings();
    const provider = PROVIDERS[set.provider] || PROVIDERS.openai;
    if (set.mock) return { ready: true, mock: true, label: '모의 모드', reason: 'API 키 없이 액션 파싱·실행을 시험합니다.' };
    if (provider.needsKey && !set.apiKey) {
      return { ready: false, mock: false, label: '키 필요', reason: `${provider.label} API 키를 넣어 주세요.` };
    }
    if (set.provider === 'custom' && !set.baseUrl) {
      return { ready: false, mock: false, label: '주소 필요', reason: '커스텀 제공자는 서버 주소(Base URL)가 필요합니다.' };
    }
    if (set.provider === 'opencodex') {
      if (!openCodexBase(set.baseUrl)) {
        return { ready: false, mock: false, label: '주소 확인', reason: 'OpenCodex의 HTTP 또는 HTTPS 주소를 입력하세요.' };
      }
      if (!set.model) return { ready: false, mock: false, label: '모델 선택', reason: 'OpenCodex 모델 목록을 불러와 모델을 선택하세요.' };
    }
    return { ready: true, mock: false, label: '준비됨', reason: provider.note };
  }

  /* ================================================================ 1) 순수 층 */

  /* ---------- 액션 정규화 ----------
     "action"/"kind"/"type"/"op" 중 무엇을 쓰든, snake/camel 어느 표기든 받아
     실행기가 다루는 표준 모양 {kind, ...} 으로 맞춘다. */
  function normalizeAction(raw) {
    let it = raw;
    if (typeof it === 'string') {
      try { it = JSON.parse(it); } catch (e) { return null; }
    }
    if (!it || typeof it !== 'object' || Array.isArray(it)) return null;
    const idRaw = str(pick(it, ['action', 'kind', 'type', 'op', 'name']), 60).trim();
    if (!idRaw) return null;
    const kind = ACTION_IDS.includes(idRaw) ? idRaw : (ACTION_ALIASES[idRaw] || ACTION_ALIASES[idRaw.toLowerCase()] || '');
    if (!kind) return null;

    const clipIndexRaw = pick(it, ['clipIndex', 'clip_index', 'index', 'clip', 'i']);
    const clipIndex = clipIndexRaw === undefined ? undefined : Math.round(num(clipIndexRaw, NaN));
    const base = { kind };
    if (clipIndex !== undefined && Number.isFinite(clipIndex)) base.clipIndex = clipIndex;
    const clipId = pick(it, ['clipId', 'clip_id', 'id_of_clip']);
    if (clipId) base.clipId = str(clipId, 60);

    switch (kind) {
      case 'set_ratio':
        base.ratio = str(pick(it, ['ratio', 'aspect', 'value', 'id']), 12).trim();
        break;
      case 'seek':
        base.t = num(pick(it, ['t', 'time', 'seconds', 'at']), NaN);
        break;
      case 'split_clip':
        base.t = num(pick(it, ['t', 'time', 'at', 'seconds']), NaN);
        if (!Number.isFinite(base.t)) delete base.t;
        break;
      case 'set_clip_speed':
        base.speed = num(pick(it, ['speed', 'value', 'rate']), NaN);
        break;
      case 'set_clip_fade': {
        const fin = num(pick(it, ['fadeIn', 'fade_in', 'in', 'inSec']), NaN);
        const fout = num(pick(it, ['fadeOut', 'fade_out', 'out', 'outSec']), NaN);
        if (Number.isFinite(fin)) base.fadeIn = fin;
        if (Number.isFinite(fout)) base.fadeOut = fout;
        const which = str(pick(it, ['which', 'side']), 8).toLowerCase();
        if (which === 'in') { if (!Number.isFinite(base.fadeIn)) base.fadeIn = num(pick(it, ['duration', 'sec']), 0.8); }
        if (which === 'out') { if (!Number.isFinite(base.fadeOut)) base.fadeOut = num(pick(it, ['duration', 'sec']), 0.8); }
        break;
      }
      case 'set_clip_volume':
        base.volume = num(pick(it, ['volume', 'vol', 'value']), NaN);
        if (it.muted !== undefined) base.muted = !!it.muted;
        else if (it.mute !== undefined) base.muted = !!it.mute;
        break;
      case 'set_clip_transform': {
        const zoom = num(pick(it, ['zoom', 'scale', 's']), NaN);
        const panX = num(pick(it, ['panX', 'pan_x', 'x']), NaN);
        const panY = num(pick(it, ['panY', 'pan_y', 'y']), NaN);
        if (Number.isFinite(zoom)) base.zoom = zoom;
        if (Number.isFinite(panX)) base.panX = panX;
        if (Number.isFinite(panY)) base.panY = panY;
        break;
      }
      case 'set_transition':
        base.type = str(pick(it, ['type', 'transition', 'value']), 16).trim().toLowerCase();
        base.duration = num(pick(it, ['duration', 'sec']), NaN);
        if (!base.type) base.type = 'fade';
        break;
      case 'add_subtitle':
        base.start = num(pick(it, ['start', 'from', 't']), NaN);
        base.duration = num(pick(it, ['duration', 'len', 'length']), NaN);
        base.end = num(pick(it, ['end', 'to']), NaN);
        base.text = str(pick(it, ['text', 'caption', 'content', 'message']), 240);
        base.anim = str(pick(it, ['anim', 'animation']), 16).trim();
        base.position = str(pick(it, ['position', 'pos']), 10).trim();
        if (!base.text) return null;
        break;
      case 'add_keyframe': {
        base.t = num(pick(it, ['t', 'time', 'at']), NaN);
        const scale = num(pick(it, ['scale', 'zoom']), NaN);
        const x = num(pick(it, ['x', 'panX', 'pan_x']), NaN);
        const y = num(pick(it, ['y', 'panY', 'pan_y']), NaN);
        const opacity = num(pick(it, ['opacity', 'alpha']), NaN);
        if (Number.isFinite(scale)) base.scale = scale;
        if (Number.isFinite(x)) base.x = x;
        if (Number.isFinite(y)) base.y = y;
        if (Number.isFinite(opacity)) base.opacity = opacity;
        break;
      }
      case 'auto_cut_silence':
        base.noiseDb = num(pick(it, ['noiseDb', 'noise_db', 'noise']), NaN);
        base.minSilenceSec = num(pick(it, ['minSilenceSec', 'min_silence', 'minSilence']), NaN);
        base.padSec = num(pick(it, ['padSec', 'pad']), NaN);
        break;
      case 'auto_captions':
        base.language = str(pick(it, ['language', 'lang']), 8).trim();
        break;
      default: break;
    }
    return base;
  }

  /* ---------- 응답 파싱 ----------
     코드블록 ```json …``` · 순수 JSON · 설명 문장에 섞인 JSON 모두 받는다. */
  function tryParseJson(text) {
    const s = String(text === undefined || text === null ? '' : text).trim();
    if (!s) return null;
    try { return JSON.parse(s); } catch (e) { /* 아래에서 부분 추출 */ }
    const a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a >= 0 && b > a) {
      try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { /* 배열 시도 */ }
    }
    const c = s.indexOf('['), d = s.lastIndexOf(']');
    if (c >= 0 && d > c) {
      try { return JSON.parse(s.slice(c, d + 1)); } catch (e) { /* 포기 */ }
    }
    return null;
  }

  function fencedBlocks(text) {
    const out = [];
    const re = /```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)```/g;
    let m;
    while ((m = re.exec(text))) out.push(m[1]);
    return out;
  }

  /* 응답 문자열 → { reply, actions, warnings, raw } */
  function parseReply(text) {
    const raw = String(text === undefined || text === null ? '' : text);
    const out = { reply: '', actions: [], warnings: [], raw: null };
    if (!raw.trim()) return out;

    let obj = tryParseJson(raw);
    const isPayload = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
      && ('actions' in v || 'reply' in v || 'message' in v);
    if (!isPayload(obj)) {
      for (const block of fencedBlocks(raw)) {
        const cand = tryParseJson(block);
        if (isPayload(cand)) { obj = cand; break; }
        if (Array.isArray(cand) && !obj) obj = cand;
      }
    }

    /* 액션 배열만 온 경우 */
    if (Array.isArray(obj)) {
      for (const it of obj) {
        const a = normalizeAction(it);
        if (a) out.actions.push(a);
        else out.warnings.push('지원하지 않는 액션을 건너뛰었습니다.');
      }
      out.reply = '요청하신 편집을 적용했습니다.';
      if (!out.actions.length) out.reply = '';
      return out;
    }

    if (!isPayload(obj)) {
      /* 사람 말만 한 응답 — 코드블록은 걷어내고 그대로 보여 준다 */
      out.reply = raw.replace(/```[\s\S]*?```/g, '').trim() || raw.trim();
      return out;
    }

    out.raw = obj;
    out.reply = str(obj.reply !== undefined ? obj.reply : obj.message, 1200).trim();
    let list = obj.actions;
    if (typeof list === 'string') list = tryParseJson(list);
    if (!Array.isArray(list)) list = [];
    for (const it of list) {
      const a = normalizeAction(it);
      if (a) out.actions.push(a);
      else out.warnings.push(`지원하지 않는 액션: ${str(JSON.stringify(it), 90)}`);
    }
    return out;
  }

  /* ---------- 프로젝트 요약 (시스템 프롬프트용) ---------- */
  function projectContext(project, opts) {
    const o = opts || {};
    const clips = (project && project.clips) || [];
    const total = project ? S.duration(project) : 0;
    const playhead = round(clamp(num(o.playhead, 0), 0, Math.max(0, total)), 2);
    const map = project && clips.length ? S.mapOutputTime(project, playhead) : null;
    const aspect = project ? (S.aspectById(project.aspect) || S.aspectById(S.DEFAULT_ASPECT)) : null;
    const sel = o.selection || { kind: null, id: null };
    let selClipIndex = -1;
    if (sel.id) {
      const i = clips.findIndex(c => c && c.id === sel.id);
      if (i >= 0) selClipIndex = i;
    }

    const clipList = clips.map((c, i) => {
      const out = {
        index: i,
        id: c.id,
        kind: c.kind,
        name: str(c.name || '', 40),
        duration: round(S.clipDuration(c), 2),
        speed: c.speed,
        fadeIn: c.fadeIn || 0,
        fadeOut: c.fadeOut || 0,
        volume: c.volume,
        muted: !!c.muted,
        zoom: c.crop ? c.crop.zoom : 1,
        transition: (c.transition || {}).type || 'none',
      };
      if (c.kind === 'video') { out.srcStart = c.start; out.srcEnd = c.end; }
      if ((c.keyframes || []).length) out.keyframes = c.keyframes.length;
      return out;
    });

    const subs = (project && project.subtitles) || [];
    const subList = subs.slice(0, 14).map(s => ({
      start: s.start, end: s.end, text: str(s.text, 32),
    }));
    const bgm = (project && project.bgm) || {};
    const engine = o.engine || {};

    return {
      aspect: aspect ? { id: aspect.id, width: aspect.width, height: aspect.height } : null,
      duration: round(total, 2),
      clipCount: clips.length,
      playhead,
      playheadClipIndex: map && map.clip ? map.index : -1,
      selection: { kind: sel.kind || null, id: sel.id || null, clipIndex: selClipIndex },
      clips: clipList,
      subtitles: subList,
      subtitleCount: subs.length,
      bgm: {
        name: str(bgm.name || '', 40), volume: bgm.volume, muted: !!bgm.muted,
        trackStart: round(num(bgm.trackStart, 0), 2), hasBgm: !!(bgm.mediaId || bgm.name),
      },
      pips: ((project && project.pips) || []).length,
      sfx: ((project && project.sfx) || []).length,
      tracks: ((project && project.tracks) || []).length,
      engine: {
        connected: !!engine.connected,
        url: str(engine.url || '', 80),
        autoCut: !!engine.autoCut,
        autoCaptions: !!engine.autoCaptions,
        proxy: !!engine.proxy,
      },
    };
  }

  /* ---------- 시스템 프롬프트 ---------- */
  function buildSystemPrompt(ctx) {
    const spec = ACTION_SPEC.map(a => `  · ${a.id} — ${a.params}`).join('\n');
    return [
      '너는 "XynxWebEditor" 라는 웹 영상 편집기의 편집 도우미다.',
      '사용자의 말을 듣고 지금 타임라인에 적용할 편집 액션을 JSON 으로만 돌려준다.',
      '',
      '규칙:',
      '1) 답은 반드시 아래 모양의 JSON 객체 하나다. 설명 문장·코드블록 밖 텍스트는 쓰지 않는다.',
      '   {"reply": "한국어 1~2문장", "actions": [ {"action": "...", ...} ]}',
      '2) reply 는 무엇을 했는지 짧고 친근하게 한국어로 쓴다.',
      '3) actions 가 필요 없는 질문(설명·조언)이면 {"reply": "...", "actions": []} 로 답한다.',
      '4) clipIndex 는 아래 clips 의 index(0부터)이고, -1 은 마지막 클립이다.',
      '5) 시간 단위는 모두 초(sec)다. 클립 자르기(split_clip)의 t 는 결과 타임라인 시간이고,',
      '   add_keyframe 의 t 는 그 클립 안에서의 로컬 시간이다.',
      '6) 자막 텍스트는 사용자가 말한 그대로 쓴다(없으면 짧게 제안한다).',
      '7) 엔진이 연결되지 않았으면 auto_cut_silence · auto_captions 는 쓰지 않는다.',
      '8) 하지 말라는 말은 하지 않는다. 없는 클립·범위 밖 값을 지어내지 않는다.',
      '',
      '사용할 수 있는 action:',
      spec,
      '',
      '현재 프로젝트(JSON):',
      JSON.stringify(ctx || {}),
    ].join('\n');
  }

  /* ---------- 클립 분할 (ui.js splitAtTime 과 같은 규칙) ----------
     localOut: 그 클립 안에서의 결과 타임라인 초. 성공하면 새(뒤쪽) 클립을 돌려준다. */
  function splitClipAt(project, clipIndex, localOut) {
    const clips = (project && project.clips) || [];
    const clip = clips[clipIndex];
    if (!clip) return null;
    const dur = S.clipDuration(clip);
    const local = round(clamp(num(localOut, 0), 0, dur), 3);
    if (local < S.CLIP_MIN || dur - local < S.CLIP_MIN) return null;
    /* v64 — 분할 뒤 두 조각은 맞붙은 채로 제자리를 지킨다 (뒤 클립은 그대로) */
    const startOut = S.clipStart(project, clip.id);
    clip.tlStart = round(startOut, 3);
    const raw = Object.assign(S.clipJSON(clip), { id: null, tlStart: round(startOut + local, 3) });
    let second;
    if (S.isStill(clip)) {
      second = S.normalizeClip(Object.assign(raw, { start: 0, end: round(dur - local, 3) }));
      clip.start = 0;
      clip.end = round(local, 3);
    } else {
      const cut = round(clip.start + local * (clip.speed || 1), 3);
      second = S.normalizeClip(Object.assign(raw, { start: cut, end: clip.end }));
      clip.end = cut;
    }
    second.transition = { ...(clip.transition || S.DEFAULT_TRANSITION) };
    clip.transition = { type: 'none', duration: (S.DEFAULT_TRANSITION || {}).duration || 0.4 };
    /* 키프레임도 자른 자리에서 이어지게 둘로 나눈다 (ui.js splitAtTime 과 같은 규칙) */
    const kf = S.splitClipKeyframes(clip.keyframes, local, local, round(dur - local, 3));
    if (kf) {
      clip.keyframes = kf.first;
      second.keyframes = kf.second;
    }
    clips.splice(clipIndex + 1, 0, second);
    return second;
  }

  /* ---------- 액션 실행 ----------
     project 를 직접 고치고 { applied, warnings, seek, deferred } 를 돌려준다.
     히스토리·화면은 건드리지 않는다(부르는 쪽에서 before/commit). */
  function applyActions(project, actions, opts) {
    const ctx = opts || {};
    const res = { applied: [], warnings: [], seek: null, deferred: [], changed: false };
    if (!project || !Array.isArray(actions) || !actions.length) return res;
    const clips = project.clips || (project.clips = []);
    const idsAtStart = clips.map(c => c.id);
    const total = () => S.duration(project);
    const playhead = () => clamp(num(ctx.playhead, 0), 0, Math.max(0, total()));

    /* 시작 시점 인덱스를 id 로 붙잡아 둔다 — 분할·삭제로 인덱스가 밀려도 같은 클립을 가리킨다 */
    const indexOf = (a) => {
      if (a.clipId) {
        const i = clips.findIndex(c => c && c.id === a.clipId);
        if (i >= 0) return i;
      }
      if (a.clipIndex !== undefined) {
        const n = a.clipIndex === -1 ? idsAtStart.length - 1 : a.clipIndex;
        const id = idsAtStart[n];
        const i = clips.findIndex(c => c && c.id === id);
        if (i >= 0) return i;
        return -1;
      }
      return -1;
    };
    const needIndex = (a) => {
      const i = indexOf(a);
      if (i < 0) return { error: `클립 ${a.clipIndex === undefined ? '(지정 없음)' : a.clipIndex} 을(를) 찾지 못했습니다.` };
      const clip = clips[i];
      if (!clip) return { error: '클립을 찾지 못했습니다.' };
      return { index: i, clip };
    };

    for (const a of actions) {
      if (!a || !a.kind) continue;
      const push = (label, extra) => res.applied.push(Object.assign({ kind: a.kind, label }, extra || {}));

      if (a.kind === 'set_ratio') {
        const aspect = S.aspectById(a.ratio);
        if (!aspect) { res.warnings.push(`비율 '${a.ratio}' 는 지원하지 않습니다 (${S.ASPECTS.map(x => x.id).join(' · ')}).`); continue; }
        S.applyAspect(project, aspect.id);
        push(`화면 비율 ${aspect.id} (${aspect.width}×${aspect.height})`);
        res.changed = true;
        continue;
      }

      if (a.kind === 'seek') {
        if (!Number.isFinite(a.t)) { res.warnings.push('seek 액션에 t(초)가 없습니다.'); continue; }
        const t = round(clamp(a.t, 0, Math.max(0, total())), 2);
        res.seek = t;
        push(`재생 위치 ${t.toFixed(2)}초`);
        res.changed = true;
        continue;
      }

      if (a.kind === 'auto_cut_silence' || a.kind === 'auto_captions') {
        const target = { kind: a.kind };
        if (a.clipIndex !== undefined) target.clipIndex = a.clipIndex;
        if (a.clipId) target.clipId = a.clipId;
        if (a.kind === 'auto_cut_silence') {
          if (Number.isFinite(a.noiseDb)) target.noiseDb = clamp(a.noiseDb, -60, -15);
          if (Number.isFinite(a.minSilenceSec)) target.minSilenceSec = clamp(a.minSilenceSec, 0.2, 2);
          if (Number.isFinite(a.padSec)) target.padSec = clamp(a.padSec, 0, 0.5);
        } else if (a.language) {
          target.language = a.language;
        }
        res.deferred.push(target);
        continue;
      }

      if (a.kind === 'split_clip') {
        let index = -1;
        let local = null;
        if (a.clipIndex !== undefined || a.clipId) {
          const hit = needIndex(a);
          if (hit.error) { res.warnings.push(hit.error); continue; }
          index = hit.index;
          const clip = hit.clip;
          const dur = S.clipDuration(clip);
          const startOut = S.clipStart(project, clip.id);
          const t = Number.isFinite(a.t) ? a.t : playhead();
          local = clamp(t - startOut, 0, dur);
          if (local < S.CLIP_MIN || dur - local < S.CLIP_MIN) {
            res.warnings.push(`${index + 1}번 클립은 ${local.toFixed(2)}초 위치에서 나눌 수 없습니다(너무 짧음).`);
            continue;
          }
        } else if (Number.isFinite(a.t)) {
          const map = S.mapOutputTime(project, a.t);
          if (!map.clip) { res.warnings.push(`${a.t}초 위치에 클립이 없습니다.`); continue; }
          index = project.clips.indexOf(map.clip);
          local = map.local;
        } else {
          res.warnings.push('split_clip 액션에는 clipIndex 또는 t 가 필요합니다.');
          continue;
        }
        const made = splitClipAt(project, index, local);
        if (!made) { res.warnings.push(`${index + 1}번 클립을 나누지 못했습니다(너무 짧음).`); continue; }
        push(`${index + 1}번 클립을 ${local.toFixed(2)}초에서 분할 → ${index + 2}번 클립`, { index });
        res.changed = true;
        continue;
      }

      if (a.kind === 'delete_clip') {
        const hit = needIndex(a);
        if (hit.error) { res.warnings.push(hit.error); continue; }
        const index = hit.index;
        const name = hit.clip.name || `${index + 1}번 클립`;
        project.clips.splice(index, 1);
        const last = project.clips[project.clips.length - 1];
        if (last) last.transition = { type: 'none', duration: (S.DEFAULT_TRANSITION || {}).duration || 0.4 };
        S.prepareSubtitles(project);
        push(`${name} 삭제 (${index + 1}번)`, { index });
        res.changed = true;
        continue;
      }

      if (a.kind === 'set_clip_speed') {
        const hit = needIndex(a);
        if (hit.error) { res.warnings.push(hit.error); continue; }
        if (!Number.isFinite(a.speed)) { res.warnings.push('set_clip_speed 에 speed 가 없습니다.'); continue; }
        const speed = round(clamp(a.speed, 0.25, 4), 3);
        hit.clip.speed = speed;
        push(`${hit.index + 1}번 클립 속도 ${speed}×`, { index: hit.index });
        res.changed = true;
        continue;
      }

      if (a.kind === 'set_clip_fade') {
        const hit = needIndex(a);
        if (hit.error) { res.warnings.push(hit.error); continue; }
        const hasIn = Number.isFinite(a.fadeIn);
        const hasOut = Number.isFinite(a.fadeOut);
        if (!hasIn && !hasOut) { res.warnings.push('set_clip_fade 에 fadeIn 또는 fadeOut 이 필요합니다.'); continue; }
        const parts = [];
        if (hasIn) {
          hit.clip.fadeIn = round(clamp(a.fadeIn, 0, S.CLIP_FADE_MAX), 2);
          if (hit.clip.fadeIn > 0) parts.push(`인 ${hit.clip.fadeIn}초`);
        }
        if (hasOut) {
          hit.clip.fadeOut = round(clamp(a.fadeOut, 0, S.CLIP_FADE_MAX), 2);
          if (hit.clip.fadeOut > 0) parts.push(`아웃 ${hit.clip.fadeOut}초`);
        }
        push(`${hit.index + 1}번 클립 페이드 ${parts.join(' · ') || '해제'}`, { index: hit.index });
        res.changed = true;
        continue;
      }

      if (a.kind === 'set_clip_volume') {
        const hit = needIndex(a);
        if (hit.error) { res.warnings.push(hit.error); continue; }
        const parts = [];
        if (Number.isFinite(a.volume)) {
          hit.clip.volume = round(clamp(a.volume, 0, 1), 3);
          parts.push(`볼륨 ${Math.round(hit.clip.volume * 100)}%`);
        }
        if (a.muted !== undefined) {
          hit.clip.muted = !!a.muted;
          parts.push(hit.clip.muted ? '음소거' : '소리 켜짐');
        }
        if (!parts.length) { res.warnings.push('set_clip_volume 에 volume 또는 muted 가 필요합니다.'); continue; }
        push(`${hit.index + 1}번 클립 ${parts.join(' · ')}`, { index: hit.index });
        res.changed = true;
        continue;
      }

      if (a.kind === 'set_clip_transform') {
        const hit = needIndex(a);
        if (hit.error) { res.warnings.push(hit.error); continue; }
        const crop = hit.clip.crop || (hit.clip.crop = { zoom: 1, panX: 0, panY: 0 });
        const parts = [];
        if (Number.isFinite(a.zoom)) {
          crop.zoom = round(clamp(a.zoom, S.CROP_ZOOM_MIN, S.CROP_ZOOM_MAX), 3);
          parts.push(`줌 ${crop.zoom}×`);
        }
        if (Number.isFinite(a.panX)) {
          crop.panX = round(clamp(a.panX, -1, 1), 3);
          parts.push(`가로 ${crop.panX}`);
        }
        if (Number.isFinite(a.panY)) {
          crop.panY = round(clamp(a.panY, -1, 1), 3);
          parts.push(`세로 ${crop.panY}`);
        }
        if (!parts.length) { res.warnings.push('set_clip_transform 에 zoom/panX/panY 가 필요합니다.'); continue; }
        push(`${hit.index + 1}번 클립 화면 맞춤 ${parts.join(' · ')}`, { index: hit.index });
        res.changed = true;
        continue;
      }

      if (a.kind === 'set_transition') {
        const hit = needIndex(a);
        if (hit.error) { res.warnings.push(hit.error); continue; }
        if (hit.index >= project.clips.length - 1) {
          res.warnings.push(`${hit.index + 1}번 클립은 마지막이라 다음 클립으로 가는 전환을 넣을 수 없습니다.`);
          continue;
        }
        const type = S.TRANSITION_TYPES.includes(a.type) ? a.type : '';
        if (!type) {
          res.warnings.push(`전환 '${a.type}' 은 지원하지 않습니다 (${S.TRANSITION_TYPES.join(' · ')}).`);
          continue;
        }
        const duration = Number.isFinite(a.duration) ? a.duration : (S.DEFAULT_TRANSITION || {}).duration || 0.4;
        hit.clip.transition = S.normalizeTransition({ type, duration });
        push(`${hit.index + 1}→${hit.index + 2}번 클립 ${S.transitionLabel(type)} 전환 ${hit.clip.transition.duration}초`, { index: hit.index });
        res.changed = true;
        continue;
      }

      if (a.kind === 'add_subtitle') {
        const totalSec = total();
        if (totalSec <= 0.05) { res.warnings.push('자막을 넣으려면 먼저 미디어를 추가하세요.'); continue; }
        const text = str(a.text, 240).trim();
        if (!text) { res.warnings.push('자막 문구가 비었습니다.'); continue; }
        const start = round(clamp(Number.isFinite(a.start) ? a.start : playhead(), 0, Math.max(0, totalSec - 0.3)), 2);
        let end = Number.isFinite(a.end) ? a.end : null;
        if (end === null) end = start + (Number.isFinite(a.duration) ? Math.max(0.3, a.duration) : 2.5);
        end = round(clamp(end, start + 0.3, totalSec), 2);
        const pos = ['top', 'middle', 'bottom'].includes(a.position) ? a.position : 'bottom';
        const anim = S.SUB_ANIM_IDS.includes(a.anim) ? a.anim : 'pop';
        const sub = S.normalizeSubtitle({
          ...S.DEFAULT_SUBTITLE,
          text, start, end, position: pos, y: S.POSITION_Y[pos], x: 0.5, anim,
        }, project);
        (project.subtitles || (project.subtitles = [])).push(sub);
        push(`자막 "${str(text, 24)}" ${sub.start.toFixed(1)}~${sub.end.toFixed(1)}초`);
        res.changed = true;
        continue;
      }

      if (a.kind === 'add_keyframe') {
        let hit = null;
        if (a.clipIndex !== undefined || a.clipId) hit = needIndex(a);
        else {
          const map = S.mapOutputTime(project, playhead());
          const i = map.clip ? project.clips.indexOf(map.clip) : -1;
          hit = i >= 0 ? { index: i, clip: project.clips[i] } : { error: '키프레임을 넣을 클립이 없습니다.' };
        }
        if (hit.error) { res.warnings.push(hit.error); continue; }
        const clip = hit.clip;
        const dur = S.clipDuration(clip);
        let local;
        if (Number.isFinite(a.t)) local = clamp(a.t, 0, dur);
        else {
          const map = S.mapOutputTime(project, playhead());
          local = (map.clip && map.clip.id === clip.id) ? clamp(map.local, 0, dur) : 0;
        }
        local = round(local, 3);
        const cur = S.keyframeAt(clip.keyframes, local) || {
          x: clip.crop ? clip.crop.panX : 0,
          y: clip.crop ? clip.crop.panY : 0,
          scale: clip.crop ? clip.crop.zoom : 1,
          opacity: clip.opacity === undefined ? 1 : clip.opacity,
        };
        const kf = {
          t: local,
          x: Number.isFinite(a.x) ? clamp(a.x, -1, 1) : cur.x,
          y: Number.isFinite(a.y) ? clamp(a.y, -1, 1) : cur.y,
          scale: Number.isFinite(a.scale) ? clamp(a.scale, S.CROP_ZOOM_MIN, S.CROP_ZOOM_MAX) : cur.scale,
          opacity: Number.isFinite(a.opacity) ? clamp(a.opacity, 0, 1) : cur.opacity,
        };
        const list = (clip.keyframes || []).filter(k => Math.abs(k.t - local) > 0.08);
        list.push(kf);
        clip.keyframes = S.normalizeKeyframes(list, dur);
        push(`${hit.index + 1}번 클립 ${local.toFixed(2)}초 키프레임 (줌 ${round(kf.scale, 2)}×)`, { index: hit.index });
        res.changed = true;
        continue;
      }

      res.warnings.push(`지원하지 않는 액션: ${a.kind}`);
    }

    if (res.changed) {
      if (S.syncTracks) S.syncTracks(project);
      if (total() > 0.1 && S.fitSubtitles) S.fitSubtitles(project);
    }
    return res;
  }

  /* ---------- 모의 응답 (API 키 없이 파싱·실행 검증) ----------
     같은 문장이면 늘 같은 액션이 나온다 — 브라우저 테스트가 이걸 쓴다. */
  function mockReply(prompt) {
    const p = String(prompt || '');
    const secMatch = p.match(/(\d+(?:\.\d+)?)\s*초/);
    const sec = secMatch ? Number(secMatch[1]) : null;
    const quote = (p.match(/["'“”‘’]([^"'“”‘’]{1,60})["'“”‘’]/) || [])[1] || '';
    const last = (p.match(/맨\s*뒤|마지막|끝/) ? true : false);

    if (/(무음|자동\s*컷|silence)/i.test(p)) {
      return {
        reply: '무음 구간을 찾아 자르는 모의 액션이에요. 실제 판단은 엔진의 FFmpeg silencedetect 가 합니다.',
        actions: [{ kind: 'auto_cut_silence' }],
      };
    }
    if (/(자동\s*자막|받아쓰|캡션|transcrib)/i.test(p)) {
      return {
        reply: '자동 자막(받아쓰기)을 모의로 요청했어요. 엔진에 faster-whisper 가 있으면 실제 자막이 붙습니다.',
        actions: [{ kind: 'auto_captions', language: 'auto' }],
      };
    }
    if (/(페이드|fade)/i.test(p)) {
      const dur = sec && sec > 0 ? Math.min(sec, 5) : 0.8;
      return {
        reply: `맨 앞 클립은 ${dur}초 페이드 인, 맨 뒤 클립은 ${dur}초 페이드 아웃으로 맞췄어요.`,
        actions: [
          { kind: 'set_clip_fade', clipIndex: 0, fadeIn: dur, fadeOut: 0 },
          { kind: 'set_clip_fade', clipIndex: -1, fadeIn: 0, fadeOut: dur },
        ],
      };
    }
    if (/(분할|나눠|자르|split)/i.test(p)) {
      const t = sec && sec > 0 ? sec : 3;
      return { reply: `${t}초 지점에서 클립을 나눴어요.`, actions: [{ kind: 'split_clip', t }] };
    }
    if (/(자막|텍스트|문구|caption)/i.test(p)) {
      const text = quote || '오늘의 한 컷';
      const dur = sec && sec > 0 ? sec : 2.5;
      return {
        reply: `아래쪽에 자막 "${text}" 을(를) ${dur}초 동안 넣었어요.`,
        actions: [{ kind: 'add_subtitle', text, duration: dur, anim: 'pop' }],
      };
    }
    if (/(9:16|4:5|1:1|16:9|비율|세로|가로|정사각)/.test(p)) {
      const hit = p.match(/(9:16|4:5|1:1|16:9)/);
      const ratio = hit ? hit[1] : (/세로/.test(p) ? '9:16' : (/가로/.test(p) ? '16:9' : '1:1'));
      return { reply: `화면 비율을 ${ratio} 로 바꿨어요.`, actions: [{ kind: 'set_ratio', ratio }] };
    }
    if (/(키프레임|줌|확대|zoom)/i.test(p)) {
      return {
        reply: '클립 가운데에 1.3배 줌 키프레임을 넣었어요.',
        actions: [{ kind: 'add_keyframe', clipIndex: last ? -1 : 0, scale: 1.3 }],
      };
    }
    if (/(속도|배속|speed)/i.test(p)) {
      const speed = /느리|0\.5/.test(p) ? 0.5 : (/2배|두 배|빠르/.test(p) ? 2 : 1.5);
      return { reply: `${last ? '마지막' : '첫'} 클립 속도를 ${speed}× 로 바꿨어요.`, actions: [{ kind: 'set_clip_speed', clipIndex: last ? -1 : 0, speed }] };
    }
    if (/(전환|디졸브|transition)/i.test(p)) {
      return { reply: '첫 클립에서 다음 클립으로 디졸브 0.5초 전환을 넣었어요.', actions: [{ kind: 'set_transition', clipIndex: 0, type: 'dissolve', duration: 0.5 }] };
    }
    return {
      reply: '모의 모드예요. "3초 지점 분할", "맨 앞뒤 0.8초 페이드", "무음 구간 자동 컷", "아래쪽에 자막 추가" 처럼 말해 보세요.',
      actions: [],
    };
  }

  /* ================================================================ 2) 연결 층 */
  function engineBase() {
    try {
      return (SE.exporters && SE.exporters.engineBase) ? SE.exporters.engineBase() : '';
    } catch (e) { return ''; }
  }

  function trimBase(url) {
    return str(url, 400).trim().replace(/\/+$/, '');
  }

  /* 엔진 프록시 호출용 헤더 — 터널 엔진(--auth-token)이면 X-Xynx-Token 을 더한다 */
  function engineHeaders(extra) {
    if (SE.exporters && typeof SE.exporters.engineHeaders === 'function') return SE.exporters.engineHeaders(extra);
    return Object.assign({}, extra || {});
  }

  /* 커스텀 서버 주소 → 채팅 완성 엔드포인트 */
  function customEndpoint(baseUrl) {
    const base = trimBase(baseUrl);
    if (!base) return '';
    if (/\/chat\/completions$/.test(base)) return base;
    if (/\/v\d+$/.test(base)) return base + '/chat/completions';
    return base + '/v1/chat/completions';
  }

  function openCodexBase(value) {
    const base = trimBase(value) || PROVIDERS.opencodex.baseUrl;
    try {
      const url = new URL(base);
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname ||
          url.username || url.password || /[?#]/.test(base)) return '';
      const path = url.pathname.replace(/\/+$/, '');
      return url.origin + (path.endsWith('/v1') ? path : path + '/v1');
    } catch (e) { return ''; }
  }

  function fetchJson(url, init, timeoutMs) {
    const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    const timer = ctrl ? global.setTimeout(() => { try { ctrl.abort(); } catch (e) { /* ignore */ } }, timeoutMs || REQUEST_TIMEOUT) : 0;
    const opts = Object.assign({}, init, ctrl ? { signal: ctrl.signal } : {});
    return fetch(url, opts).then(async (res) => {
      let body = null;
      const text = await res.text();
      try { body = JSON.parse(text); } catch (e) { body = { raw: text }; }
      return { res, body };
    }).finally(() => { if (timer) global.clearTimeout(timer); });
  }

  function openAiReply(body) {
    const choice = body && body.choices && body.choices[0];
    if (!choice) return '';
    if (choice.message && typeof choice.message.content === 'string') return choice.message.content;
    if (typeof choice.text === 'string') return choice.text;
    return '';
  }

  function anthropicReply(body) {
    const parts = (body && Array.isArray(body.content)) ? body.content : [];
    const text = parts.filter(p => p && p.type === 'text').map(p => p.text).join('\n').trim();
    if (text) return text;
    return (body && body.completion) ? String(body.completion) : '';
  }

  /* 제공자별 직접 호출 (브라우저) — 엔진이 없거나 프록시가 막혔을 때 */
  async function callDirect(settings, messages, system) {
    const provider = PROVIDERS[settings.provider] || PROVIDERS.openai;
    const model = settings.model || provider.model;
    if (settings.provider === 'openai') {
      const { res, body } = await fetchJson(provider.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.apiKey}` },
        body: JSON.stringify({
          model,
          messages: [{ role: 'system', content: system }, ...messages],
          temperature: 0.2,
        }),
      });
      if (!res.ok) throw providerError('OpenAI', res.status, body);
      return { reply: openAiReply(body), provider: 'openai', model, usage: body && body.usage };
    }
    if (settings.provider === 'anthropic') {
      const { res, body } = await fetchJson(provider.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': settings.apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        body: JSON.stringify({
          model, max_tokens: 1600, system, messages,
        }),
      });
      if (!res.ok) throw providerError('Anthropic', res.status, body);
      return { reply: anthropicReply(body), provider: 'anthropic', model, usage: body && body.usage };
    }
    const isOpenCodex = settings.provider === 'opencodex';
    const base = isOpenCodex ? openCodexBase(settings.baseUrl) : '';
    const url = isOpenCodex ? (base && base + '/chat/completions') : customEndpoint(settings.baseUrl || provider.baseUrl);
    if (!url) throw new Error('커스텀 서버 주소(Base URL)를 넣어 주세요.');
    const headers = { 'Content-Type': 'application/json' };
    if (settings.apiKey) headers.Authorization = `Bearer ${settings.apiKey}`;
    const { res, body } = await fetchJson(url, {
      method: 'POST',
      headers,
      ...(isOpenCodex ? { redirect: 'error' } : {}),
      body: JSON.stringify({
        model, messages: [{ role: 'system', content: system }, ...messages],
        ...(isOpenCodex ? {} : { temperature: 0.2 }),
      }),
    });
    if (!res.ok) throw providerError(provider.label, res.status, body);
    return { reply: openAiReply(body) || anthropicReply(body), provider: settings.provider, model, usage: body && body.usage };
  }

  function providerError(name, status, body) {
    const detail = body && (body.error && (body.error.message || body.error.type) || body.message || body.raw);
    const msg = `${name} 응답 ${status}${detail ? ' — ' + str(typeof detail === 'string' ? detail : JSON.stringify(detail), 200) : ''}`;
    const err = new Error(msg);
    err.status = status;
    return err;
  }

  /* 엔진 /ai/chat 프록시 — 키가 브라우저 CORS 에 막히지 않고, 커스텀 주소도 서버가 중계한다 */
  async function callProxy(base, settings, messages, system) {
    const { res, body } = await fetchJson(`${trimBase(base)}/ai/chat`, {
      method: 'POST',
      headers: engineHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        provider: settings.provider,
        baseUrl: settings.provider === 'custom' ? trimBase(settings.baseUrl || PROVIDERS.custom.baseUrl) : '',
        apiKey: settings.apiKey || '',
        model: settings.model || (PROVIDERS[settings.provider] || {}).model || '',
        system,
        messages,
      }),
    }, REQUEST_TIMEOUT + 5000);
    if (!res.ok || !body || body.ok === false) {
      const why = (body && (body.error || body.hint)) || `엔진 /ai/chat 응답 ${res.status}`;
      const err = new Error(str(why, 300));
      err.status = res.status;
      throw err;
    }
    return { reply: String(body.reply || ''), provider: body.provider || settings.provider, model: body.model || settings.model, usage: body.usage, via: 'engine' };
  }

  /* 엔진 상태(헬스) — /ai/chat 프록시 지원 여부까지 */
  async function engineStatus() {
    const base = engineBase();
    const out = { connected: false, url: base, proxy: false, autoCut: false, autoCaptions: false };
    if (!base || !SE.ai || !SE.ai.features) return out;
    try {
      const feats = await SE.ai.features();
      out.connected = true;
      out.url = feats.url || base;
      const f = (feats && feats.info && feats.info.features) || {};
      out.proxy = !!(f.aiEditor && f.aiEditor.proxy);
      out.autoCut = !!(feats.autoCut && feats.autoCut.installed);
      out.autoCaptions = !!(feats.autoCaptions && feats.autoCaptions.installed);
    } catch (e) { /* 엔진 없음 */ }
    return out;
  }

  async function fetchOpenCodexModels(settings) {
    const baseUrl = openCodexBase(settings.baseUrl);
    if (!baseUrl) throw new Error('OpenCodex의 HTTP 또는 HTTPS 주소를 입력하세요.');
    const headers = settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {};
    let response;
    try {
      response = await fetchJson(baseUrl + '/models', { headers, redirect: 'error' }, 15000);
    } catch (e) {
      throw openCodexConnectionError(e);
    }
    const { res, body } = response;
    if (!res.ok) throw new Error(`OpenCodex 응답 ${res.status}`);
    if (!body || !Array.isArray(body.data)) throw new Error('OpenCodex 모델 목록 형식을 확인할 수 없습니다.');
    return modelIds(body.data);
  }

  function openCodexConnectionError(cause) {
    return new Error('OpenCodex에 연결하지 못했습니다. OpenCodex 주소와 터널의 브라우저 접근 허용(CORS)을 확인하세요.', { cause });
  }

  function modelIds(models) {
    return [...new Set(models.map(m => m && m.id).filter(id => typeof id === 'string' && id.trim() && id.length <= 120))];
  }

  /* 설정에 맞춰 가장 잘 되는 길로 호출한다: 엔진 프록시 → 직접 */
  async function ask(settings, messages, system, engine) {
    if (settings.provider === 'opencodex') {
      try {
        return await callDirect(settings, messages, system);
      } catch (e) {
        if (e instanceof TypeError || e.name === 'AbortError') throw openCodexConnectionError(e);
        throw e;
      }
    }
    const eng = engine || await engineStatus();
    const provider = PROVIDERS[settings.provider] || PROVIDERS.openai;
    const notes = [];
    if (eng.connected && eng.proxy) {
      try {
        return await callProxy(eng.url || engineBase(), settings, messages, system);
      } catch (e) {
        notes.push(`엔진 프록시 실패: ${e.message}`);
        if (provider.proxyOnly && !eng.proxy) throw e;
      }
    }
    try {
      const direct = await callDirect(settings, messages, system);
      direct.notes = notes;
      return direct;
    } catch (e) {
      const cors = /Failed to fetch|NetworkError|Load failed|CORS/i.test(String(e.message || e));
      if (cors) {
        const hint = eng.connected
          ? '엔진은 연결됐지만 /ai/chat 프록시가 이 요청을 거절했습니다. 엔진 로그와 XYNX_ALLOWED_ORIGINS 설정을 확인하세요.'
          : '브라우저가 제공자에 직접 붙지 못했습니다(CORS). 렌더 엔진을 켜면 /ai/chat 프록시로 같은 요청을 보냅니다.';
        const err = new Error(`${hint}${notes.length ? ' · ' + notes.join(' · ') : ''}`);
        err.cause = e;
        throw err;
      }
      if (notes.length) e.message = `${e.message} (${notes.join(' · ')})`;
      throw e;
    }
  }

  /* ================================================================ 3) 화면 층 */
  const ui = {
    ctx: null,          /* ui.js 가 붙여 주는 편집기 연결 */
    open: false,
    busy: false,
    messages: [],
    seq: 0,
    engine: null,       /* 마지막으로 확인한 엔진 상태 */
    catalog: { items: [], request: 0, loading: false, status: '', error: false },
    ready: false,
  };

  function $(id) { return (typeof document !== 'undefined') ? document.getElementById(id) : null; }

  function esc(s) {
    return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function getProject() {
    return ui.ctx && ui.ctx.getProject ? ui.ctx.getProject() : (SE.ui && SE.ui.app ? SE.ui.app.project : null);
  }
  function getPlayhead() {
    return ui.ctx && ui.ctx.getPlayhead ? ui.ctx.getPlayhead() : 0;
  }
  function getSelection() {
    return ui.ctx && ui.ctx.getSelection ? ui.ctx.getSelection() : { kind: null, id: null };
  }
  function toast(msg, kind, ms) {
    if (ui.ctx && ui.ctx.toast) ui.ctx.toast(msg, kind, ms);
    else if (SE.ui && SE.ui.toast) SE.ui.toast(msg, kind, ms);
  }
  function commit() {
    if (ui.ctx && ui.ctx.commit) ui.ctx.commit();
  }

  /* ---------- 설정 UI ----------
     값 채우기(fillSettings)와 상태 표시만 갱신(refreshSettingsStatus)를 나눈다 —
     모델 입력 → 키 입력처럼 순서대로 적을 때 change/blur 가 다른 칸을 되돌리지 않게. */
  function fillSettings() {
    const s = getSettings();
    const provider = providerOf(s.provider);
    const sel = $('aiProvider');
    if (sel) {
      if (!sel.options.length) {
        sel.innerHTML = PROVIDER_IDS.map(id => `<option value="${esc(id)}">${esc(PROVIDERS[id].label)}</option>`).join('');
      }
      sel.value = s.provider;
    }
    if ($('aiModel')) {
      $('aiModel').value = s.model;
      $('aiModel').placeholder = provider.model;
    }
    if ($('aiKey')) {
      $('aiKey').value = s.apiKey;
      $('aiKey').placeholder = provider.keyHint;
    }
    if ($('aiBaseUrl')) {
      $('aiBaseUrl').value = s.baseUrl;
      $('aiBaseUrl').placeholder = provider.baseUrl || '';
    }
    if ($('aiMock')) $('aiMock').checked = !!s.mock;
    renderOpenCodexCatalog(s);
    refreshSettingsStatus();
  }

  function refreshSettingsStatus() {
    const s = getSettings();
    const provider = providerOf(s.provider);
    const state = settingsState(s);
    const isOpenCodex = s.provider === 'opencodex';
    if ($('aiBaseRow')) $('aiBaseRow').hidden = s.provider !== 'custom' && !isOpenCodex;
    if ($('aiBaseLabel')) $('aiBaseLabel').textContent = isOpenCodex ? 'OpenCodex 주소' : 'Base URL';
    if ($('aiModelRow')) $('aiModelRow').hidden = isOpenCodex;
    if ($('aiOpenCodexModels')) $('aiOpenCodexModels').hidden = !isOpenCodex;
    if ($('aiEngine')) $('aiEngine').hidden = isOpenCodex;
    const summary = $('aiSetupSummary');
    if (summary) {
      const keyLabel = s.mock ? '모의 모드' : (s.apiKey ? '키 저장됨' : '키 없음');
      const detail = isOpenCodex ? (s.model || '모델 선택')
        : (s.provider === 'custom' ? (trimBase(s.baseUrl) || provider.baseUrl) : keyLabel);
      summary.textContent = `${provider.label} · ${detail}`;
    }
    if ($('aiSetupHint')) $('aiSetupHint').textContent = state.reason || provider.note;
    const badge = $('aiState');
    if (badge) {
      badge.textContent = state.label;
      badge.dataset.state = state.mock ? 'mock' : (state.ready ? 'ready' : 'setup');
      badge.title = state.reason;
    }
  }

  function renderSettings() { return fillSettings(); }

  function providerOf(id) { return PROVIDERS[id] || PROVIDERS.openai; }

  function clearOpenCodexCatalog() {
    const request = ui.catalog.request + 1;
    ui.catalog = { items: [], request, loading: false, status: '', error: false };
  }

  function renderOpenCodexCatalog(settings) {
    const catalog = ui.catalog;
    const select = $('aiOpenCodexModel');
    if (!select) return;
    const selected = settings.provider === 'opencodex' ? settings.model : '';
    const items = selected && !catalog.items.includes(selected) ? [selected, ...catalog.items] : catalog.items;
    select.replaceChildren(new Option('모델 선택', ''), ...items.map(id => new Option(id, id)));
    select.value = selected;
    select.disabled = catalog.loading || !items.length;
    $('aiLoadOpenCodexModels').disabled = catalog.loading;
    const status = $('aiOpenCodexStatus');
    status.textContent = catalog.status;
    status.dataset.error = String(catalog.error);
  }

  async function loadOpenCodexCatalog() {
    const settings = getSettings();
    if (settings.provider !== 'opencodex') return;
    const catalog = ui.catalog;
    const request = ++catalog.request;
    Object.assign(catalog, { loading: true, status: '모델 목록을 불러오는 중…', error: false });
    renderOpenCodexCatalog(settings);
    try {
      const items = await fetchOpenCodexModels(settings);
      if (request !== ui.catalog.request) return;
      catalog.items = items;
      catalog.status = items.length ? `모델 ${items.length}개` : '이 서버에서 제공하는 모델이 없습니다.';
      if (settings.model && !items.includes(settings.model)) saveSettings({ model: '' });
    } catch (e) {
      if (request !== ui.catalog.request) return;
      catalog.status = str(e.message, 260);
      catalog.error = true;
    } finally {
      if (request === ui.catalog.request) {
        catalog.loading = false;
        const latest = getSettings();
        renderOpenCodexCatalog(latest);
        refreshSettingsStatus();
      }
    }
  }

  function bindSettings() {
    const sel = $('aiProvider');
    if (sel) {
      sel.addEventListener('change', () => {
        const next = providerOf(sel.value);
        const patch = { provider: next.id };
        /* 모델을 손대지 않았으면 제공자 기본 모델로 바꿔 준다 */
        const cur = getSettings();
        if (next.id !== 'opencodex' && cur.provider !== 'opencodex') {
          if (!cur.model || Object.values(PROVIDERS).some(p => p.model === cur.model)) patch.model = next.model;
          if (next.id === 'custom' && !cur.baseUrl) patch.baseUrl = next.baseUrl;
        }
        clearOpenCodexCatalog();
        saveSettings(patch);
        fillSettings();
        refreshEngineLine();
      });
    }
    const bindInput = (id, key) => {
      const el = $(id);
      if (!el) return;
      /* 입력을 즉시 저장해 제공자 전환 뒤 이전 입력의 저장 타이머가 실행되는 것을 피한다. */
      const flush = () => {
        const current = getSettings();
        const patch = { [key]: el.value };
        const openCodexChanged = current.provider === 'opencodex' &&
          (key === 'baseUrl' || key === 'apiKey') && current[key] !== el.value;
        if (openCodexChanged) {
          clearOpenCodexCatalog();
          if (key === 'baseUrl' && openCodexBase(current.baseUrl) !== openCodexBase(el.value)) patch.model = '';
        }
        const next = saveSettings(patch);
        if (openCodexChanged) renderOpenCodexCatalog(next);
        refreshSettingsStatus();
      };
      el.addEventListener('input', flush);
      el.addEventListener('change', flush);
      el.addEventListener('blur', flush);
    };
    bindInput('aiModel', 'model');
    bindInput('aiKey', 'apiKey');
    bindInput('aiBaseUrl', 'baseUrl');
    if ($('aiLoadOpenCodexModels')) $('aiLoadOpenCodexModels').addEventListener('click', loadOpenCodexCatalog);
    if ($('aiOpenCodexModel')) {
      $('aiOpenCodexModel').addEventListener('change', (event) => {
        saveSettings({ model: event.target.value });
        refreshSettingsStatus();
      });
    }
    if ($('aiKeyToggle')) {
      $('aiKeyToggle').addEventListener('click', () => {
        const input = $('aiKey');
        if (!input) return;
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        $('aiKeyToggle').textContent = show ? '숨기기' : '보기';
        $('aiKeyToggle').setAttribute('aria-pressed', show ? 'true' : 'false');
      });
    }
    if ($('aiMock')) {
      $('aiMock').addEventListener('change', () => { saveSettings({ mock: !!$('aiMock').checked }); renderSettings(); });
    }
    if ($('aiSaveSettings')) {
      $('aiSaveSettings').addEventListener('click', () => {
        const provider = $('aiProvider').value;
        saveSettings({
          provider,
          model: (provider === 'opencodex' ? $('aiOpenCodexModel') : $('aiModel'))?.value,
          apiKey: $('aiKey') ? $('aiKey').value : undefined,
          baseUrl: $('aiBaseUrl') ? $('aiBaseUrl').value : undefined,
          mock: $('aiMock') ? !!$('aiMock').checked : undefined,
        });
        renderSettings();
        const st = settingsState();
        toast(st.ready ? `AI 설정을 저장했습니다 · ${st.label}` : st.reason, st.ready ? 'ok' : 'err', 2600);
        if (st.ready && $('aiSetup')) $('aiSetup').open = false;
      });
    }
    if ($('aiResetSettings')) {
      $('aiResetSettings').addEventListener('click', () => {
        clearOpenCodexCatalog();
        clearSettings();
        renderSettings();
        toast('AI 설정을 지웠습니다 (이 기기에 저장된 키도 함께 지움).', '', 2600);
      });
    }
  }

  /* ---------- 메시지 ---------- */
  function addMessage(msg) {
    ui.seq += 1;
    const item = Object.assign({ id: 'm' + ui.seq, at: Date.now() }, msg);
    ui.messages.push(item);
    renderChat();
    return item;
  }

  function contextLine(ctx) {
    if (!ctx || !ctx.clipCount) return '지금 타임라인이 비어 있어요. 미디어를 먼저 넣으면 클립을 말로 다룰 수 있습니다.';
    const parts = [];
    if (ctx.aspect) parts.push(ctx.aspect.id);
    parts.push(`클립 ${ctx.clipCount}개`);
    parts.push(`총 ${ctx.duration.toFixed(1)}초`);
    if (ctx.subtitleCount) parts.push(`자막 ${ctx.subtitleCount}개`);
    if (ctx.bgm.hasBgm) parts.push('BGM');
    return `지금 ${parts.join(' · ')}. 무엇을 바꿀까요?`;
  }

  function renderChat() {
    const box = $('aiChat');
    if (!box) return;
    if (!ui.messages.length) {
      box.innerHTML = `<p class="ai-empty">타임라인을 보고 편집을 도와드려요.<br>아래 예시를 눌러 시작해 보세요.</p>`;
      return;
    }
    box.innerHTML = ui.messages.map(m => {
      if (m.pending) {
        return `<div class="ai-msg assistant pending" data-id="${esc(m.id)}">
          <span class="ai-dots" aria-label="생각 중"><i></i><i></i><i></i></span>
          <span class="ai-pending-text">${esc(m.text || '생각 중…')}</span>
        </div>`;
      }
      const who = m.role === 'user' ? 'user' : 'assistant';
      const acts = (m.actions || []).length
        ? `<ul class="ai-acts">${m.actions.map(a => `<li><svg class="ico" width="11" height="11" aria-hidden="true" focusable="false"><use href="#i-check"/></svg><span>${esc(a)}</span></li>`).join('')}</ul>`
        : '';
      const warn = (m.warnings || []).length
        ? `<ul class="ai-warns">${m.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul>`
        : '';
      const undo = m.undoable
        ? `<div class="ai-msg-foot"><button class="ai-undo" type="button" data-undo="${esc(m.id)}">↩ 되돌리기 (Undo 1회)</button></div>`
        : '';
      const badge = m.via ? `<span class="ai-via">${esc(m.via)}</span>` : '';
      return `<div class="ai-msg ${who}" data-id="${esc(m.id)}">
        <div class="ai-bubble"><div class="ai-text">${esc(m.text).replace(/\n/g, '<br>')}</div>${acts}${warn}</div>
        ${badge}${undo}
      </div>`;
    }).join('');
    box.querySelectorAll('[data-undo]').forEach(btn => {
      btn.addEventListener('click', () => undoMessage(btn.dataset.undo));
    });
    box.scrollTop = box.scrollHeight;
  }

  function undoMessage(id) {
    const msg = ui.messages.find(m => m.id === id);
    if (!msg) return;
    if (!SE.history || !SE.history.undo || !SE.history.undo()) {
      toast('되돌릴 편집이 없습니다.', '', 1600);
      return;
    }
    /* 방금 되돌린 단계의 라벨 — 그 사이 다른 편집이 있었으면 그것부터 되돌아간다 */
    const undone = (SE.history.future && SE.history.future[SE.history.future.length - 1]) || {};
    const label = undone.label || '';
    if (label === 'AI 편집') {
      msg.undoable = false;
      msg.actions = [];
      msg.text = `${msg.text}\n(되돌렸습니다 — 편집 전 상태로 복구)`;
      toast('AI 편집을 되돌렸습니다.', '', 1800);
    } else {
      toast(`AI 편집 뒤에 한 「${label || '편집'}」을(를) 되돌렸습니다 — 한 번 더 누르면 AI 편집도 되돌아갑니다.`, '', 3600);
    }
    renderChat();
  }

  /* ---------- 엔진 액션 (무음 컷 · 자동 자막) ---------- */
  function targetClips(deferred) {
    const project = getProject();
    const clips = (project && project.clips) || [];
    if (deferred.clipIndex !== undefined) {
      const n = deferred.clipIndex === -1 ? clips.length - 1 : deferred.clipIndex;
      const c = clips[n];
      return c ? [c] : [];
    }
    return clips.filter(c => c && c.kind === 'video');
  }

  async function runAutoCut(deferred) {
    const project = getProject();
    const clips = targetClips(deferred);
    if (!clips.length) return { ok: false, warnings: ['무음 컷을 적용할 영상 클립이 없습니다.'] };
    let feats = null;
    try { feats = await SE.ai.features(); } catch (e) {
      return { ok: false, warnings: ['렌더 엔진에 연결하지 못했습니다 — 상단 엔진 배지에서 주소를 확인하세요.'] };
    }
    const st = (feats && feats.autoCut) || {};
    if (!st.installed) {
      return { ok: false, warnings: [st.warning || '엔진의 ffmpeg 에 silencedetect 필터가 없어 무음 컷을 쓸 수 없습니다.'] };
    }
    let cutClips = 0, removed = 0, pieces = 0;
    const warnings = [];
    for (const clip of clips) {
      const item = SE.library && SE.library.get ? SE.library.get(clip.mediaId) : null;
      if (!item || !item.file) { warnings.push(`${clip.name || '클립'}: 원본 파일이 없어 건너뛰었습니다.`); continue; }
      let res = null;
      try {
        res = await SE.ai.autoCut({
          file: item.file,
          noiseDb: deferred.noiseDb, minSilenceSec: deferred.minSilenceSec, padSec: deferred.padSec,
        });
      } catch (e) { warnings.push(`${clip.name || '클립'}: ${e.message || e}`); continue; }
      if (!res || !res.ok) { warnings.push((res && (res.error || res.hint)) || '무음 구간을 찾지 못했습니다.'); continue; }
      const out = SE.autocut.cutClip(project, clip.id, res.keepSegments || []);
      if (!out.ok) {
        if (out.reason === 'all-silence') warnings.push(`${clip.name || '클립'}: 전부 무음이라 건너뛰었습니다.`);
        continue;
      }
      if (out.changed) { cutClips += 1; removed += out.removedSec || 0; pieces += out.count || 0; }
    }
    if (cutClips) {
      return {
        ok: true,
        labels: [`무음 ${cutClips}클립 자동 컷 · ${removed.toFixed(1)}초 제거 · ${pieces}개 조각`],
        warnings,
      };
    }
    return { ok: false, warnings: warnings.length ? warnings : ['자를 만한 무음 구간이 없었습니다 — 소음 기준을 -30dB 쪽으로 올려 다시 시도해 보세요.'] };
  }

  async function runAutoCaptions(deferred) {
    const project = getProject();
    const clips = targetClips(deferred).filter(c => c && c.kind === 'video');
    if (!clips.length) return { ok: false, warnings: ['자막을 만들 영상 클립이 없습니다.'] };
    let feats = null;
    try { feats = await SE.ai.features(); } catch (e) {
      return { ok: false, warnings: ['렌더 엔진에 연결하지 못했습니다 — 상단 엔진 배지에서 주소를 확인하세요.'] };
    }
    const st = (feats && feats.autoCaptions) || {};
    if (!st.installed && !st.mocked) {
      return { ok: false, warnings: [st.hint || '엔진에 faster-whisper 가 필요합니다.'] };
    }
    const language = ['auto', 'ko', 'en'].includes(deferred.language) ? deferred.language : 'auto';
    let made = 0;
    const warnings = [];
    for (const clip of clips) {
      const item = SE.library && SE.library.get ? SE.library.get(clip.mediaId) : null;
      if (!item || !item.file) { warnings.push(`${clip.name || '클립'}: 원본 파일이 없습니다.`); continue; }
      try {
        const res = await SE.ai.autoCaptions({ file: item.file, language });
        if (!res || !res.ok) { warnings.push((res && (res.error || res.hint)) || '자막을 만들지 못했습니다.'); continue; }
        const subs = SE.ai.segmentsToSubtitles(project, clip, res.segments || []);
        if (subs.length) { project.subtitles.push(...subs); made += subs.length; }
        else warnings.push(`${clip.name || '클립'} 에서 인식된 음성이 없습니다.`);
      } catch (e) { warnings.push(`${clip.name || '클립'}: ${e.message || e}`); }
    }
    if (made) return { ok: true, labels: [`자동 자막 ${made}개 추가`], warnings };
    return { ok: false, warnings: warnings.length ? warnings : ['자막을 만들지 못했습니다.'] };
  }

  async function runDeferred(deferred) {
    const labels = [];
    const warnings = [];
    for (const d of deferred || []) {
      const out = d.kind === 'auto_cut_silence' ? await runAutoCut(d) : await runAutoCaptions(d);
      if (out.ok) labels.push(...(out.labels || []));
      if (out.warnings) warnings.push(...out.warnings);
    }
    return { labels, warnings };
  }

  /* ---------- 응답 적용 ----------
     applyReplyText: 모델 응답 문자열 → 파싱 → 타임라인 적용 → 영수증.
     (모의 모드·테스트도 이 함수를 그대로 쓴다) */
  function applyReplyText(text, opts) {
    const o = opts || {};
    const parsed = parseReply(text);
    const project = getProject();
    const result = { reply: parsed.reply, actions: [], warnings: parsed.warnings.slice(), deferred: [], applied: 0 };
    if (!project || !parsed.actions.length) return result;

    const args = { playhead: getPlayhead(), selection: getSelection() };
    /* 먼저 복사본에 적용해 본다 — 하나도 바뀌지 않으면 히스토리를 쌓지 않는다 */
    let dry = { applied: [], deferred: [], warnings: [] };
    try {
      dry = applyActions(S.fromJSON(S.toJSON(project)), parsed.actions, args);
    } catch (e) { dry = { applied: [{ label: '' }], deferred: [], warnings: [] }; }
    if (!dry.applied.length && !dry.deferred.length) {
      result.warnings.push(...(dry.warnings || []));
      return result;
    }

    /* 한 배치 = Undo 1단계 — 적용 직전 상태를 한 번만 쌓는다 */
    if (SE.history && SE.history.before) SE.history.before(o.label || 'AI 편집');
    const out = applyActions(project, parsed.actions, args);
    result.warnings.push(...out.warnings);
    result.actions = out.applied.map(a => a.label);
    result.applied = out.applied.length;
    result.deferred = out.deferred;

    if (out.seek !== null && Number.isFinite(out.seek) && ui.ctx && ui.ctx.seek) ui.ctx.seek(out.seek);
    if (out.changed || out.seek !== null) commit();
    return result;
  }

  /* ---------- 보내기 ---------- */
  async function send(text) {
    const prompt = str(text, 2000).trim();
    if (!prompt || ui.busy) return null;
    const settings = getSettings();
    const state = settingsState(settings);
    addMessage({ role: 'user', text: prompt });
    if ($('aiInput')) { $('aiInput').value = ''; autoGrow(); }

    if (!state.ready) {
      addMessage({
        role: 'assistant',
        text: `${state.reason}\n위 "LLM 연결"을 펼쳐 제공자와 키를 넣거나, "모의 응답"을 켜면 키 없이도 액션 적용을 시험할 수 있어요.`,
      });
      if ($('aiSetup')) $('aiSetup').open = true;
      return null;
    }

    ui.busy = true;
    setBusy(true);
    const pending = addMessage({ role: 'assistant', pending: true, text: settings.mock ? '모의 응답 만드는 중…' : '생각 중…' });
    try {
      let replyText = '';
      let via = '';
      if (settings.mock) {
        await new Promise(r => global.setTimeout(r, 180));
        const mock = mockReply(prompt);
        replyText = JSON.stringify(mock);
        via = '모의 응답';
      } else {
        const project = getProject();
        const engine = settings.provider === 'opencodex' ? {} : await engineStatus();
        ui.engine = engine;
        const ctx = projectContext(project, {
          playhead: getPlayhead(),
          selection: getSelection(),
          engine,
        });
        const system = buildSystemPrompt(ctx);
        const history = ui.messages
          .filter(m => !m.pending && (m.role === 'user' || m.role === 'assistant') && m.text)
          .slice(-HISTORY_LIMIT - 1, -1)
          .map(m => ({ role: m.role, content: m.text }));
        const messages = [...history, { role: 'user', content: prompt }];
        const res = await ask(settings, messages, system, engine);
        replyText = res.reply || '';
        via = res.via === 'engine' ? '엔진 프록시' : (providerOf(settings.provider).label + (res.model ? ' · ' + res.model : ''));
      }

      const applied = applyReplyText(replyText, { label: 'AI 편집' });
      const deferredOut = await runDeferred(applied.deferred || []);
      const actions = [...applied.actions, ...deferredOut.labels];
      const warnings = [...applied.warnings, ...deferredOut.warnings];

      ui.messages = ui.messages.filter(m => m.id !== pending.id);
      addMessage({
        role: 'assistant',
        text: applied.reply || (actions.length ? '편집을 적용했습니다.' : '이번 요청에서는 바꿀 것이 없었어요.'),
        actions,
        warnings,
        via,
        undoable: actions.length > 0,
      });
      if (actions.length) {
        toast(`AI 편집 ${actions.length}건 적용 — ↩ 또는 Ctrl+Z 로 되돌립니다.`, 'ok', 3200);
      }
    } catch (e) {
      ui.messages = ui.messages.filter(m => m.id !== pending.id);
      addMessage({
        role: 'assistant',
        text: `요청을 처리하지 못했습니다.\n${str(e && e.message ? e.message : e, 400)}`,
        warnings: [],
      });
    } finally {
      ui.busy = false;
      setBusy(false);
    }
    return ui.messages[ui.messages.length - 1];
  }

  function setBusy(busy) {
    const btn = $('aiSend');
    if (btn) {
      btn.disabled = !!busy;
      btn.textContent = busy ? '…' : '보내기';
    }
    if ($('aiInput')) $('aiInput').disabled = !!busy;
  }

  function autoGrow() {
    const ta = $('aiInput');
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(112, Math.max(38, ta.scrollHeight)) + 'px';
  }

  /* ---------- 열기/닫기 ---------- */
  function open() {
    const layer = $('aiLayer');
    if (!layer) return false;
    layer.hidden = false;
    ui.open = true;
    if ($('btnAi')) $('btnAi').setAttribute('aria-expanded', 'true');
    renderSettings();
    if (!ui.messages.length) {
      const project = getProject();
      const ctx = projectContext(project, { playhead: getPlayhead(), selection: getSelection(), engine: ui.engine || {} });
      addMessage({ role: 'assistant', text: contextLine(ctx), greeting: true });
      const st = settingsState();
      if (!st.ready) {
        addMessage({ role: 'assistant', text: `${st.reason}\nLLM 연결에서 설정을 확인하거나 모의 응답을 켜 주세요.` });
        if ($('aiSetup')) $('aiSetup').open = true;
      }
    } else {
      renderChat();
    }
    refreshEngineLine();
    if ($('aiState')) { /* 배지는 renderSettings 가 채운다 */ }
    const input = $('aiInput');
    if (input && window.innerWidth > 820) global.setTimeout(() => input.focus(), 60);
    return true;
  }

  function close() {
    const layer = $('aiLayer');
    if (layer) layer.hidden = true;
    ui.open = false;
    if ($('btnAi')) $('btnAi').setAttribute('aria-expanded', 'false');
    return true;
  }

  function toggle() { return ui.open ? close() : open(); }
  function isOpen() { return !!ui.open; }

  async function refreshEngineLine() {
    const el = $('aiEngine');
    if (!el || getSettings().provider === 'opencodex') return;
    el.textContent = '엔진 확인 중…';
    el.dataset.state = 'checking';
    const engine = await engineStatus();
    ui.engine = engine;
    if (engine.connected) {
      el.textContent = engine.proxy ? '엔진 연결됨 · /ai/chat 프록시' : '엔진 연결됨 · 프록시 없음(직접 호출)';
      el.dataset.state = 'ok';
    } else {
      el.textContent = '엔진 미연결 · 제공자 직접 호출';
      el.dataset.state = 'off';
    }
    /* 아직 아무것도 묻지 않았으면 첫 인사말의 엔진 상태를 실제 값으로 고쳐 준다 */
    const first = ui.messages[0];
    if (first && first.greeting && ui.messages.length <= 2 && !ui.messages.some(m => m.role === 'user')) {
      const ctx = projectContext(getProject(), { playhead: getPlayhead(), selection: getSelection(), engine });
      first.text = contextLine(ctx);
      renderChat();
    }
  }

  /* ---------- 채팅 초기화(프로젝트가 바뀌면 대화도 새로) ---------- */
  function reset() {
    ui.messages = [];
    ui.seq = 0;
    ui.engine = null;
    if (ui.open) renderChat();
  }

  function init(ctx) {
    ui.ctx = ctx || null;
    if (typeof document === 'undefined' || ui.ready) return false;
    ui.ready = true;
    renderSettings();
    bindSettings();
    renderChat();

    if ($('btnAi')) $('btnAi').addEventListener('click', () => toggle());
    if ($('aiClose')) $('aiClose').addEventListener('click', () => close());
    if ($('aiBackdrop')) $('aiBackdrop').addEventListener('click', () => close());

    const chips = $('aiChips');
    if (chips) {
      chips.innerHTML = CHIPS.map((c, i) => `<button class="ai-chip" type="button" data-chip="${i}">${esc(c.label)}</button>`).join('');
      chips.addEventListener('click', (e) => {
        const b = e.target.closest('[data-chip]');
        if (!b) return;
        const chip = CHIPS[Number(b.dataset.chip)];
        if (!chip || ui.busy) return;
        /* 예시는 한 번 탭하면 바로 보낸다 — 결과까지 한 번에 보이게 */
        const input = $('aiInput');
        if (input) { input.value = chip.prompt; autoGrow(); }
        send(chip.prompt);
      });
    }

    const form = $('aiCompose');
    if (form) {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const input = $('aiInput');
        send(input ? input.value : '');
      });
    }
    const input = $('aiInput');
    if (input) {
      input.addEventListener('input', autoGrow);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          send(input.value);
        }
      });
    }
    return true;
  }

  SE.aiEditor = {
    /* 순수 층 (테스트·재사용) */
    PROVIDERS, PROVIDER_IDS, ACTION_SPEC, ACTION_IDS, CHIPS, DEFAULTS,
    getSettings, saveSettings, clearSettings, settingsState,
    normalizeAction, parseReply, tryParseJson, projectContext, buildSystemPrompt,
    applyActions, splitClipAt, mockReply,
    customEndpoint, openCodexBase, fetchOpenCodexModels, engineStatus, ask,
    /* 화면 층 */
    init, open, close, toggle, isOpen, send, applyReplyText, reset, renderChat,
    renderSettings, refreshEngineLine, undoMessage,
    state: () => ({ open: ui.open, busy: ui.busy, messages: ui.messages.length, ready: ui.ready }),
    messages: () => ui.messages.map(m => ({ role: m.role, text: m.text, actions: m.actions || [], warnings: m.warnings || [], undoable: !!m.undoable })),
  };
})(window);
