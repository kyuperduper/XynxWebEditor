/* ============================================================
   functions/suno/[[path]].js — Cloudflare Pages Function
   공식 Suno MCP(https://api.suno.com/mcp)를 로컬/TX2 엔진 없이 쓰기 위한
   same-origin 백엔드. Cloudflare Workers 런타임에는 파일시스템이 없으므로

     · OAuth 2.0 PKCE(S256) 는 Web Crypto(crypto.subtle)로 계산하고
     · 토큰·PKCE verifier·동적 등록 Client ID 는 AES-GCM 으로 암호화한
       HttpOnly; Secure; SameSite=Lax 쿠키에만 둔다 (서버 저장소 없음)
     · MCP 는 Streamable HTTP(JSON-RPC, text/event-stream) 로 중계한다
     · 완성된 오디오는 저장하지 않고 /suno/audio?url= 로 스트리밍한다

   필요한 환경 변수 (Pages → Settings → Environment variables)
     SUNO_COOKIE_SECRET  32자 이상 임의 문자열 — 쿠키 암호화 키 (필수)
     SUNO_CLIENT_ID      (선택) 고정 OAuth Client ID. 없으면 RFC 7591 동적 등록

   라우트: GET /suno/status · POST /suno/auth/start · GET /suno/auth/callback ·
           POST /suno/auth/logout · GET /suno/tools · POST /suno/generate ·
           GET /suno/generate?ids= · GET /suno/audio?url=
   ============================================================ */

const RESOURCE = 'https://api.suno.com/mcp';
const SCOPE = 'api:v0 credits:spend download library:read library:search library:write offline_access profile:read';
const PROTOCOL_VERSION = '2025-06-18';
const CLIENT_NAME = 'XynxWebEditor Cloudflare Pages';
const CALLBACK_PATH = '/suno/auth/callback';
const COOKIE_PATH = '/suno';
const AUTH_COOKIE = 'xynx_suno_auth';
const PKCE_COOKIE = 'xynx_suno_pkce';
const CLIENT_COOKIE = 'xynx_suno_client';
const AUTH_MAX_AGE = 60 * 60 * 24 * 30;
const PKCE_MAX_AGE = 60 * 10;
const CHUNK = 3400;
const TOKEN_SKEW = 60;

const AUDIO_HOSTS = ['.suno.ai', 'suno.ai', '.suno.com', 'suno.com', '.sunocdn.com', 'sunocdn.com'];

const CREATE_NAMES = ['audiocreate', 'createaudio', 'audiogenerate', 'generateaudio', 'generate',
  'createsong', 'songcreate', 'generatemusic', 'songscreate'];
const WAIT_NAMES = ['audiowait', 'waitaudio', 'waitforaudio', 'audioswait', 'songswait', 'wait'];
const RETRIEVE_NAMES = ['audioretrive', 'audioretrieve', 'getaudio', 'audioget', 'audioinfo',
  'songsretrieve', 'retrieveaudio', 'songget'];
const DOWNLOAD_NAMES = ['audiodownload', 'downloadaudio', 'download'];

/* 모듈(=아이솔레이트) 안에서만 쓰는 캐시 — 사라져도 다시 받으면 된다 */
let discoveryCache = { at: 0, meta: null, as: null };
/* MCP 세션 ID 는 모듈 전역에 두지 않는다 — 한 아이솔레이트가 여러 사용자의 요청을 받으므로
   전역에 두면 다른 사람의 Suno 세션 ID 를 내 토큰으로 이어 쓰게 된다 (M3).
   세션은 요청마다 만드는 Mcp 객체 안에만 둔다. */

/* ------------------------------------------------------------------ 유틸 */
const enc = new TextEncoder();
const dec = new TextDecoder();

function b64url(bytes) {
  let s = '';
  const arr = new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unB64url(text) {
  const s = String(text || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function randomB64(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return b64url(buf);
}
function json(data, status, headers) {
  const h = new Headers(headers || {});
  h.set('Content-Type', 'application/json; charset=utf-8');
  h.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(data), { status: status || 200, headers: h });
}
function fail(message, status, code, extra) {
  return json(Object.assign({ ok: false, error: message, code: code || 'suno_error' }, extra || {}),
    status || 400);
}
function html(body, status) {
  return new Response(body, {
    status: status || 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/* ------------------------------------------------------------- 쿠키 암호화 */
async function cookieKey(env) {
  const secret = String((env && env.SUNO_COOKIE_SECRET) || '');
  if (secret.length < 16) {
    const err = new Error('SUNO_COOKIE_SECRET 이 없습니다 — Cloudflare Pages 환경 변수에 32자 이상 임의 문자열을 넣어 주세요.');
    err.code = 'no_secret';
    err.status = 500;
    throw err;
  }
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(secret));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function seal(env, value) {
  const key = await cookieKey(env);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(value)));
  return 'v1.' + b64url(iv) + '.' + b64url(ct);
}
async function unseal(env, token) {
  if (!token || token.indexOf('v1.') !== 0) return null;
  const parts = token.split('.');
  if (parts.length < 3) return null;
  try {
    const key = await cookieKey(env);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unB64url(parts[1]) }, key,
      unB64url(parts.slice(2).join('.')));
    return JSON.parse(dec.decode(plain));
  } catch (e) {
    return null;
  }
}

function parseCookies(request) {
  const out = {};
  const raw = request.headers.get('Cookie') || '';
  raw.split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i < 0) return;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  });
  return out;
}

function cookieHeader(name, value, maxAge, secure) {
  return name + '=' + value + '; Path=' + COOKIE_PATH + '; HttpOnly; SameSite=Lax; Max-Age=' + maxAge
    + (secure ? '; Secure' : '');
}

function isSecureRequest(request) {
  try { return new URL(request.url).protocol === 'https:'; } catch (e) { return true; }
}

function readChunks(cookies, name) {
  const first = cookies[name];
  if (!first) return '';
  let value = first;
  for (let i = 1; i < 8; i++) {
    const next = cookies[name + '_' + i];
    if (!next) break;
    value += next;
  }
  return value;
}

function setCookieChunks(headers, request, name, value, maxAge) {
  const secure = isSecureRequest(request);
  let i = 0;
  for (let at = 0; at < value.length; at += CHUNK) {
    const part = value.slice(at, at + CHUNK);
    headers.append('Set-Cookie', cookieHeader(i === 0 ? name : name + '_' + i, part, maxAge, secure));
    i += 1;
  }
  for (let j = i; j < 8; j++) headers.append('Set-Cookie', cookieHeader(name + '_' + j, '', 0, secure));
}

function clearCookie(headers, request, name) {
  const secure = isSecureRequest(request);
  headers.append('Set-Cookie', cookieHeader(name, '', 0, secure));
  for (let j = 1; j < 8; j++) headers.append('Set-Cookie', cookieHeader(name + '_' + j, '', 0, secure));
}

/* ------------------------------------------------------------------ OAuth */
function originOf(url) {
  const u = new URL(url);
  return u.origin;
}

async function fetchJson(url, init, allowError) {
  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    const err = new Error('Suno 에 연결하지 못했습니다: ' + e.message);
    err.code = 'network';
    throw err;
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
  if (!res.ok && !allowError) {
    const detail = (data && (data.error_description || data.error || data.message)) || text.slice(0, 200);
    const err = new Error('Suno 오류(' + res.status + '): ' + detail);
    err.code = 'http_' + res.status;
    err.status = res.status;
    throw err;
  }
  return { status: res.status, headers: res.headers, data, text };
}

async function discover() {
  if (discoveryCache.meta && Date.now() - discoveryCache.at < 10 * 60 * 1000) return discoveryCache;
  const base = new URL(RESOURCE);
  const rm = await fetchJson(base.origin + '/.well-known/oauth-protected-resource' + base.pathname,
    { headers: { Accept: 'application/json' } }, true);
  const servers = (rm.data && rm.data.authorization_servers) || [];
  if (!servers.length) throw new Error('Suno OAuth 인가 서버를 찾지 못했습니다.');
  const issuer = String(servers[0]).replace(/\/+$/, '');
  const as = await fetchJson(issuer + '/.well-known/oauth-authorization-server',
    { headers: { Accept: 'application/json' } }, true);
  if (!as.data || !as.data.authorization_endpoint || !as.data.token_endpoint) {
    throw new Error('Suno 인가 서버 메타데이터를 읽지 못했습니다.');
  }
  discoveryCache = { at: Date.now(), meta: rm.data, as: as.data, issuer };
  return discoveryCache;
}

async function registerClient(meta, redirectUri) {
  const endpoint = meta.registration_endpoint;
  if (!endpoint) throw new Error('Suno 가 동적 클라이언트 등록을 제공하지 않습니다 — SUNO_CLIENT_ID 를 설정하세요.');
  const uris = [redirectUri];
  if (redirectUri.indexOf('127.0.0.1') >= 0) uris.push(redirectUri.replace('127.0.0.1', 'localhost'));
  const res = await fetchJson(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: CLIENT_NAME,
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SCOPE,
    }),
  }, true);
  if (!res.data || !res.data.client_id) throw new Error('Suno 클라이언트 등록에 실패했습니다.');
  return String(res.data.client_id);
}

async function loadTokens(env, request, cookies) {
  const raw = readChunks(cookies, AUTH_COOKIE);
  if (!raw) return null;
  const bundle = await unseal(env, raw);
  if (!bundle || !bundle.at) return null;
  return bundle;
}

async function refreshTokens(env, tokens) {
  const meta = tokens.tokenEndpoint
    ? { token_endpoint: tokens.tokenEndpoint }
    : (await discover()).as;
  if (!tokens.rt) return null;
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: tokens.rt,
    client_id: tokens.cid || '',
  });
  if (tokens.resource) body.set('resource', tokens.resource);
  const res = await fetchJson(meta.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
  }, true);
  if (res.status !== 200 || !res.data || !res.data.access_token) return null;
  return {
    at: String(res.data.access_token),
    rt: String(res.data.refresh_token || tokens.rt || ''),
    exp: Math.floor(Date.now() / 1000) + Number(res.data.expires_in || 3600),
    scope: String(res.data.scope || tokens.scope || ''),
    resource: tokens.resource || RESOURCE,
    cid: tokens.cid || '',
    redirectUri: tokens.redirectUri || '',
    issuer: tokens.issuer || '',
    tokenEndpoint: meta.token_endpoint || tokens.tokenEndpoint || '',
  };
}

/* ------------------------------------------------------------------ MCP */
async function mcpFetch(token, payload, session) {
  const state = session || { id: '', protocol: PROTOCOL_VERSION };
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: 'Bearer ' + token,
    'MCP-Protocol-Version': state.protocol || PROTOCOL_VERSION,
  };
  if (state.id) headers['Mcp-Session-Id'] = state.id;
  const res = await fetch(RESOURCE, { method: 'POST', headers, body: JSON.stringify(payload) });
  const sid = res.headers.get('Mcp-Session-Id') || res.headers.get('mcp-session-id');
  if (sid) state.id = sid;
  if (res.status === 202) return { status: 202, message: null, session: sid };
  const ctype = (res.headers.get('Content-Type') || '').toLowerCase();
  const text = await res.text();
  let message = null;
  if (ctype.indexOf('text/event-stream') >= 0) {
    message = parseSse(text, payload.id);
  } else if (text) {
    try { message = JSON.parse(text); } catch (e) { message = null; }
  }
  if (!res.ok) {
    const detail = message && message.error ? message.error : text.slice(0, 200);
    const err = new Error('Suno MCP 오류(' + res.status + '): ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)));
    err.status = res.status;
    err.code = 'mcp_' + res.status;
    throw err;
  }
  return { status: res.status, message, session: sid };
}

function parseSse(text, wantId) {
  const events = [];
  let data = [];
  String(text).split(/\r?\n/).forEach((line) => {
    if (line === '') {
      if (data.length) {
        try { events.push(JSON.parse(data.join('\n'))); } catch (e) { /* skip */ }
        data = [];
      }
      return;
    }
    if (line.indexOf('data:') === 0) data.push(line.slice(5).replace(/^\s/, ''));
  });
  if (data.length) {
    try { events.push(JSON.parse(data.join('\n'))); } catch (e) { /* skip */ }
  }
  const hit = events.find((m) => m && m.id === wantId && ('result' in m || 'error' in m));
  if (hit) return hit;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i] && ('result' in events[i] || 'error' in events[i])) return events[i];
  }
  return null;
}

class Mcp {
  constructor(token) {
    this.token = token;
    this.seq = 0;
    this.ready = false;
    this.session = { id: '', protocol: PROTOCOL_VERSION };   /* 이 요청(이 사용자)만의 세션 */
  }

  async rpc(method, params, notify) {
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    if (!notify) { this.seq += 1; payload.id = this.seq; }
    let res;
    try {
      res = await mcpFetch(this.token, payload, this.session);
    } catch (e) {
      if (e.status === 404 && this.session.id && method !== 'initialize') {
        /* 세션이 만료됨 — 새로 초기화한 뒤 한 번만 다시 보낸다 */
        this.session.id = '';
        this.ready = false;
        await this.init();
        res = await mcpFetch(this.token, payload, this.session);
      } else {
        throw e;
      }
    }
    if (notify) return null;
    const msg = res.message;
    if (!msg) throw new Error('Suno MCP 응답이 비었습니다 (' + method + ').');
    if (msg.error) throw new Error('Suno MCP 오류: ' + (msg.error.message || JSON.stringify(msg.error)));
    return msg.result;
  }

  async init() {
    if (this.ready) return;
    await this.rpc('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: CLIENT_NAME, version: '1.0.0' },
    });
    try { await this.rpc('notifications/initialized', {}, true); } catch (e) { /* 알림 실패는 무시 */ }
    this.ready = true;
  }

  async tools() {
    await this.init();
    const result = (await this.rpc('tools/list', {})) || {};
    return result.tools || [];
  }

  async call(name, args) {
    await this.init();
    const result = (await this.rpc('tools/call', { name, arguments: args || {} })) || {};
    if (result.isError) throw new Error('Suno 도구 오류: ' + textOf(result).slice(0, 300));
    return result;
  }
}

function textOf(result) {
  return ((result && result.content) || []).filter((c) => c && c.type !== 'image' && c.text)
    .map((c) => String(c.text)).join('\n').trim();
}

function payloadOf(result) {
  if (!result) return null;
  if (result.structuredContent && Object.keys(result.structuredContent).length) return result.structuredContent;
  const text = textOf(result);
  if (!text) return result;
  try { return JSON.parse(text); } catch (e) { return { text }; }
}

const norm = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');

function pickTool(tools, names, contains) {
  const map = new Map();
  tools.forEach((t) => { if (t && t.name) map.set(norm(t.name), t); });
  for (const n of names) if (map.has(n)) return map.get(n);
  for (const [key, tool] of map.entries()) if (names.some((n) => key.includes(n))) return tool;
  for (const [key, tool] of map.entries()) if ((contains || []).every((h) => key.includes(h))) return tool;
  return null;
}

const AUDIO_KEYS = ['audio_url', 'audioUrl', 'streamAudioUrl', 'stream_audio_url', 'url', 'mp3_url'];
const ID_KEYS = ['id', 'clip_id', 'clipId', 'audio_id', 'audioId', 'song_id'];

function firstOf(obj, keys) {
  for (const k of keys) {
    const v = obj && obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function walkClips(value, out, depth) {
  if (!out || depth > 6) return;
  if (Array.isArray(value)) { value.forEach((v) => walkClips(v, out, depth + 1)); return; }
  if (!value || typeof value !== 'object') return;
  if (firstOf(value, AUDIO_KEYS) && firstOf(value, ID_KEYS)) { out.push(value); return; }
  ['clips', 'data', 'items', 'songs', 'results', 'audio', 'clip', 'result', 'output']
    .forEach((k) => { if (value[k]) walkClips(value[k], out, depth + 1); });
}

function clipOf(raw) {
  const audio = firstOf(raw, AUDIO_KEYS);
  let status = String(raw.status || raw.state || (audio ? 'complete' : 'processing')).toLowerCase();
  if (audio && /processing|queued|pending|submitted|running/.test(status)) status = 'complete';
  return {
    id: firstOf(raw, ID_KEYS),
    title: String(raw.title || raw.name || ''),
    status,
    audioUrl: audio,
    imageUrl: firstOf(raw, ['image_url', 'imageUrl', 'cover_url', 'coverUrl']),
    duration: Number(raw.duration || raw.audio_duration || 0) || 0,
  };
}

function clipsFrom(payload) {
  const found = [];
  walkClips(payload, found, 0);
  const out = [];
  const seen = new Set();
  found.forEach((raw) => {
    const clip = clipOf(raw);
    if (clip.id && !seen.has(clip.id)) { seen.add(clip.id); out.push(clip); }
  });
  return out;
}

function idsFrom(payload) {
  const out = [];
  const walk = (v, depth) => {
    if (!out || depth > 6) return;
    if (typeof v === 'string') {
      const text = v.trim();
      if (text && text.length <= 128 && /^[A-Za-z0-9_.:-]+$/.test(text) && out.indexOf(text) < 0) out.push(text);
      return;
    }
    if (Array.isArray(v)) { v.forEach((x) => walk(x, depth + 1)); return; }
    if (v && typeof v === 'object') {
      ['id', 'clip_id', 'clipId', 'audio_id', 'song_id', 'ids', 'clip_ids', 'clipIds',
        'audio_ids', 'song_ids'].forEach((k) => { if (v[k] !== undefined) walk(v[k], depth + 1); });
      ['clips', 'data', 'items', 'result', 'output']
        .forEach((k) => { if (v[k] !== undefined) walk(v[k], depth + 1); });
    }
  };
  walk(payload, 0);
  return out;
}

function mapArgs(props, desired, aliases) {
  const out = {};
  if (!props || !Object.keys(props).length) return Object.assign({}, desired);
  const lower = {};
  Object.keys(props).forEach((k) => { lower[k.toLowerCase()] = k; });
  Object.keys(desired).forEach((key) => {
    const value = desired[key];
    if (value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length)) return;
    const names = [key].concat(aliases[key] || []);
    for (const name of names) {
      const real = lower[name.toLowerCase()];
      if (real) { out[real] = value; return; }
    }
  });
  return out;
}

const GEN_ALIASES = {
  prompt: ['idea', 'description', 'input', 'text', 'concept'],
  style: ['tags', 'genre', 'styles', 'caption', 'music_style'],
  lyrics: ['custom_lyrics', 'song_lyrics', 'words'],
  title: ['name', 'song_title'],
  instrumental: ['make_instrumental', 'is_instrumental', 'instrumental_only'],
  bpm: ['tempo'],
  duration: ['length', 'duration_seconds', 'seconds'],
  model: ['model_id', 'model_name'],
};

/* ---------------------------------------------------------------- 인증 래퍼 */
async function withToken(env, request, handler) {
  const cookies = parseCookies(request);
  const headers = new Headers();
  let tokens = await loadTokens(env, request, cookies);
  if (!tokens) return fail('Suno 로그인이 필요합니다.', 401, 'auth_required', { loginRequired: true });

  const now = Math.floor(Date.now() / 1000);
  if (Number(tokens.exp || 0) - TOKEN_SKEW < now) {
    const refreshed = tokens.rt ? await refreshTokens(env, tokens) : null;
    if (!refreshed) {
      clearCookie(headers, request, AUTH_COOKIE);
      return fail('Suno 로그인이 만료되었습니다. 다시 로그인해 주세요.', 401, 'auth_required',
        { loginRequired: true });
    }
    tokens = refreshed;
    setCookieChunks(headers, request, AUTH_COOKIE, await seal(env, tokens), AUTH_MAX_AGE);
  }

  let result;
  try {
    result = await handler(tokens, headers);
  } catch (e) {
    if (e.status === 401 && tokens.rt) {
      const refreshed = await refreshTokens(env, tokens);
      if (refreshed) {
        setCookieChunks(headers, request, AUTH_COOKIE, await seal(env, refreshed), AUTH_MAX_AGE);
        result = await handler(refreshed, headers);
      } else {
        clearCookie(headers, request, AUTH_COOKIE);
        return fail('Suno 로그인이 만료되었습니다. 다시 로그인해 주세요.', 401, 'auth_required',
          { loginRequired: true });
      }
    } else {
      const status = e.status && [400, 403, 404, 405, 409, 413, 429].indexOf(e.status) >= 0 ? e.status : 502;
      return fail(e.message || 'Suno 연동 오류', status, e.code || 'suno_error');
    }
  }
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(result), { status: 200, headers });
}

/* ------------------------------------------------------------------ 핸들러 */
export async function onRequest(context) {
  const { request, env, params } = context;
  const url = new URL(request.url);
  const parts = (params && params.path) || [];
  const route = parts.join('/');
  const method = request.method.toUpperCase();

  try {
    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { Allow: 'GET, POST, OPTIONS' } });
    }
    if (route === '') {
      return json({
        ok: true, service: 'xynx-suno-pages', version: '1.0.0', backend: 'pages',
        resource: RESOURCE, auth: 'oauth2-pkce (S256, 암호화 쿠키)',
        endpoints: ['GET /suno/status', 'POST /suno/auth/start', 'GET /suno/auth/callback',
          'POST /suno/auth/logout', 'GET /suno/tools', 'POST /suno/generate',
          'GET /suno/generate?ids=', 'GET /suno/audio?url='],
        note: '곡 생성은 연결된 Suno 계정의 크레딧을 씁니다.',
      });
    }
    if (route === 'status') return await handleStatus(env, request, url);
    if (route === 'auth/start' && method === 'POST') return await handleAuthStart(env, request, url);
    if (route === 'auth/callback' && method === 'GET') return await handleCallback(env, request, url);
    if (route === 'auth/logout' && method === 'POST') return await handleLogout(env, request);
    if (route === 'tools') return await handleTools(env, request);
    if (route === 'generate' && method === 'POST') return await handleGenerate(env, request);
    if (route === 'generate' && method === 'GET') return await handlePoll(env, request, url);
    if (route === 'audio' && method === 'GET') return await handleAudio(url);
    return fail('없는 경로입니다: /suno/' + route, 404, 'not_found');
  } catch (e) {
    const status = e.status || (e.code === 'no_secret' ? 500 : 502);
    return fail(e.message || String(e), status, e.code || 'suno_error');
  }
}

async function handleStatus(env, request, url) {
  try {
    await cookieKey(env);           /* SUNO_COOKIE_SECRET 확인 — 없으면 안내를 돌려준다 */
  } catch (e) {
    return json({ ok: true, backend: 'pages', connected: false, error: e.message, code: e.code || 'no_secret' });
  }
  let clientId = '';
  try {
    const clientCookie = await unseal(env, parseCookies(request)[CLIENT_COOKIE] || '');
    clientId = (clientCookie && clientCookie.clientId) || '';
  } catch (e) { clientId = ''; }
  let tokens = null;
  try {
    tokens = await loadTokens(env, request, parseCookies(request));
  } catch (e) {
    return json({ ok: true, backend: 'pages', connected: false, error: e.message, code: e.code || 'no_secret' });
  }
  const now = Math.floor(Date.now() / 1000);
  const out = {
    ok: true, backend: 'pages', resource: RESOURCE,
    connected: !!(tokens && (tokens.at || tokens.rt)),
    expiresAt: tokens && tokens.exp ? new Date(tokens.exp * 1000).toISOString() : '',
    expiresIn: tokens && tokens.exp ? Math.max(0, tokens.exp - now) : 0,
    scope: (tokens && tokens.scope) || '',
    clientId: clientId ? clientId.slice(0, 8) + '…' + clientId.slice(-4) : '',
    hasRefreshToken: !!(tokens && tokens.rt),
    callbackUri: originOf(request.url) + CALLBACK_PATH,
    redirectUri: (tokens && tokens.redirectUri) || '',
  };
  if (url.searchParams.get('deep') === '1' && out.connected) {
    try {
      const tools = await new Mcp(tokens.at).tools();
      out.tools = tools.length;
      out.generateTool = (pickTool(tools, CREATE_NAMES, ['create', 'audio']) || {}).name || '';
    } catch (e) {
      out.error = e.message;
    }
  }
  return json(out);
}

async function handleAuthStart(env, request, url) {
  const secretCheck = await cookieKey(env);   /* 시크릿 없으면 여기서 500 */
  void secretCheck;
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const origin = originOf(request.url);
  const redirectUri = origin + CALLBACK_PATH;
  const appOrigin = String(body.origin || origin);
  const disc = await discover();
  const meta = disc.as;

  const headers = new Headers();
  let clientId = String((env && env.SUNO_CLIENT_ID) || '').trim();
  if (!clientId) {
    const prev = await unseal(env, parseCookies(request)[CLIENT_COOKIE] || '');
    if (prev && prev.clientId && prev.redirectUri === redirectUri) clientId = prev.clientId;
  }
  if (!clientId) {
    clientId = await registerClient(meta, redirectUri);
  }
  headers.append('Set-Cookie', await (async () => {
    const sealed = await seal(env, { clientId, redirectUri, at: Date.now() });
    return cookieHeader(CLIENT_COOKIE, sealed, AUTH_MAX_AGE, isSecureRequest(request));
  })());

  const verifier = randomB64(48);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', enc.encode(verifier)));
  const state = randomB64(24);
  headers.append('Set-Cookie', await (async () => {
    const sealed = await seal(env, {
      state, verifier, redirectUri, clientId, appOrigin, issuer: disc.issuer,
      resource: RESOURCE, scope: SCOPE, at: Date.now(),
    });
    return cookieHeader(PKCE_COOKIE, sealed, PKCE_MAX_AGE, isSecureRequest(request));
  })());

  const q = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: RESOURCE,
  });
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify({
    ok: true, authUrl: meta.authorization_endpoint + (meta.authorization_endpoint.indexOf('?') >= 0 ? '&' : '?') + q.toString(),
    state, redirectUri, clientId, scope: SCOPE, expiresIn: PKCE_MAX_AGE,
  }), { status: 200, headers });
}

const CALLBACK_MESSAGE_MAX = 300;

/* <script> 안에 넣어도 안전한 JSON — '</script>'·'<!--'·U+2028/2029 로 빠져나가지 못하게 한다 */
function scriptJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/* 콜백 페이지 CSP — 이 페이지의 인라인 스크립트(nonce) 하나만 실행된다 */
function callbackCsp(nonce) {
  return "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'unsafe-inline'; "
    + "img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
}

function callbackPage(ok, message, appOrigin, nonce = '') {
  let text = String(message || '');
  if (text.length > CALLBACK_MESSAGE_MAX) text = text.slice(0, CALLBACK_MESSAGE_MAX) + '…';
  message = text;
  const target = /^https?:\/\/[^/\s"'<>]+$/.test(appOrigin || '') ? appOrigin : '*';
  const payload = scriptJson({ type: 'xynx-suno-auth', ok: !!ok, message, targetOrigin: target });
  const color = ok ? '#63e6a8' : '#ff8fa3';
  const title = ok ? 'Suno 연결 완료' : 'Suno 연결 실패';
  const safe = String(message || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return '<!doctype html><html lang="ko"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>' + title + '</title>'
    + '<style>:root{color-scheme:dark}body{margin:0;min-height:100vh;display:grid;place-items:center;'
    + 'background:#0b0d12;color:#e8ebf2;font:15px/1.6 system-ui,-apple-system,"Apple SD Gothic Neo","Malgun Gothic",sans-serif}'
    + '.card{width:min(420px,88vw);padding:28px 26px;border-radius:18px;background:#141823;border:1px solid #232a3a;'
    + 'box-shadow:0 18px 50px rgba(0,0,0,.45);text-align:center}'
    + '.mark{width:46px;height:46px;border-radius:14px;margin:0 auto 14px;display:grid;place-items:center;'
    + 'background:' + color + '1f;color:' + color + ';font-size:26px;font-weight:700}'
    + 'h1{font-size:17px;margin:0 0 8px}p{margin:0;color:#9aa4b8;font-size:13px;word-break:break-word}'
    + 'button{margin-top:18px;padding:9px 18px;border-radius:10px;border:1px solid #2d3750;background:#1b2233;'
    + 'color:#dfe6f5;font-size:13px;cursor:pointer}</style></head><body>'
    + '<div class="card"><div class="mark">' + (ok ? '✓' : '!') + '</div><h1>' + title + '</h1><p>' + safe + '</p>'
    + '<button id="close" type="button">창 닫기</button></div><script nonce="' + String(nonce).replace(/[^A-Za-z0-9]/g, '') + '">(function(){var payload=' + payload + ';'
    + 'try{if(window.opener&&!window.opener.closed)window.opener.postMessage(payload,payload.targetOrigin);'
    + 'else if(window.parent&&window.parent!==window)window.parent.postMessage(payload,payload.targetOrigin);}catch(e){}'
    + 'document.getElementById("close").addEventListener("click",function(){window.close();});'
    + 'if(payload.ok)setTimeout(function(){try{window.close();}catch(e){}},1100);})();</script></body></html>';
}

async function handleCallback(env, request, url) {
  const cookies = parseCookies(request);
  const headers = new Headers();
  const err = url.searchParams.get('error');
  const desc = url.searchParams.get('error_description') || '';
  const state = url.searchParams.get('state') || '';
  const code = url.searchParams.get('code') || '';
  const pending = await unseal(env, cookies[PKCE_COOKIE] || '');
  clearCookie(headers, request, PKCE_COOKIE);
  let ok = false;
  let message = '';
  if (err) {
    message = desc || err;
  } else if (!pending) {
    message = '로그인 상태(state)가 만료되었습니다. 편집기에서 다시 시도해 주세요.';
  } else if (pending.state !== state) {
    message = '로그인 상태(state)가 일치하지 않습니다. 다시 시도해 주세요.';
  } else {
    try {
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: pending.redirectUri,
        client_id: pending.clientId || '',
        code_verifier: pending.verifier,
        resource: pending.resource || RESOURCE,
      });
      const tokenEndpoint = (discoveryCache.as && discoveryCache.as.token_endpoint) || '';
      const meta = tokenEndpoint ? { token_endpoint: tokenEndpoint } : (await discover()).as;
      const res = await fetchJson(meta.token_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: body.toString(),
      }, true);
      if (res.status !== 200 || !res.data || !res.data.access_token) {
        const detail = (res.data && (res.data.error_description || res.data.error)) || res.text.slice(0, 160);
        throw new Error('토큰 교환에 실패했습니다: ' + detail);
      }
      const tokens = {
        at: String(res.data.access_token),
        rt: String(res.data.refresh_token || ''),
        exp: Math.floor(Date.now() / 1000) + Number(res.data.expires_in || 3600),
        scope: String(res.data.scope || pending.scope || ''),
        resource: pending.resource || RESOURCE,
        cid: pending.clientId || '',
        redirectUri: pending.redirectUri,
        issuer: pending.issuer || '',
        tokenEndpoint: meta.token_endpoint || '',
      };
      setCookieChunks(headers, request, AUTH_COOKIE, await seal(env, tokens), AUTH_MAX_AGE);
      ok = true;
      message = 'Suno 계정을 연결했습니다.';
    } catch (e) {
      message = e.message || String(e);
    }
  }
  const nonce = crypto.randomUUID().replace(/-/g, '');
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  headers.set('Content-Security-Policy', callbackCsp(nonce));
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(callbackPage(ok, message, (pending && pending.appOrigin) || '', nonce), { status: 200, headers });
}

async function handleLogout(env, request) {
  const headers = new Headers();
  const tokens = await loadTokens(env, request, parseCookies(request));
  let revoked = false;
  if (tokens && (tokens.rt || tokens.at)) {
    try {
      const meta = tokens.tokenEndpoint ? { revocation_endpoint: tokens.tokenEndpoint.replace(/\/token\/?$/, '/revoke_token/') } : (await discover()).as;
      const endpoint = (await discover()).as.revocation_endpoint || meta.revocation_endpoint;
      if (endpoint) {
        const body = new URLSearchParams({
          token: tokens.rt || tokens.at,
          token_type_hint: tokens.rt ? 'refresh_token' : 'access_token',
          client_id: tokens.cid || '',
        });
        await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
        });
        revoked = true;
      }
    } catch (e) { revoked = false; }
  }
  clearCookie(headers, request, AUTH_COOKIE);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify({ ok: true, revoked }), { status: 200, headers });
}

async function handleTools(env, request) {
  return withToken(env, request, async (tokens) => {
    const tools = await new Mcp(tokens.at).tools();
    return {
      ok: true, count: tools.length,
      generate: (pickTool(tools, CREATE_NAMES, ['create', 'audio']) || {}).name || '',
      wait: (pickTool(tools, WAIT_NAMES, ['wait']) || {}).name || '',
      retrieve: (pickTool(tools, RETRIEVE_NAMES, ['retrieve']) || {}).name || '',
      download: (pickTool(tools, DOWNLOAD_NAMES, ['download']) || {}).name || '',
      tools: tools.map((t) => ({
        name: t.name,
        description: String(t.description || '').slice(0, 300),
        inputSchema: t.inputSchema || {},
      })),
    };
  });
}

async function handleGenerate(env, request) {
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const prompt = String(body.prompt || '').trim();
  const style = String(body.style || '').trim();
  const lyrics = String(body.lyrics || '').trim();
  const instrumental = !!body.instrumental;
  if (!prompt && !style && !lyrics) return fail('분위기나 장르, 가사를 하나 이상 적어 주세요.', 400, 'empty_prompt');

  return withToken(env, request, async (tokens) => {
    const mcp = new Mcp(tokens.at);
    const tools = await mcp.tools();
    const create = pickTool(tools, CREATE_NAMES, ['create', 'audio']);
    if (!create) return { ok: false, error: 'Suno MCP 에서 곡 생성 도구를 찾지 못했습니다.', code: 'no_tool' };
    const props = (create.inputSchema && create.inputSchema.properties) || {};
    const args = mapArgs(props, {
      prompt,
      style,
      lyrics: instrumental ? '' : lyrics,
      title: String(body.title || ''),
      instrumental: instrumental ? true : null,
      bpm: Number(body.bpm) > 0 ? Number(body.bpm) : null,
      duration: Number(body.duration) > 0 ? Number(body.duration) : null,
      model: body.model || null,
    }, GEN_ALIASES);
    if (!args.prompt && !args.lyrics && !args.style) args.prompt = prompt || style || 'instrumental background music';
    const result = await mcp.call(create.name, args);
    const payload = payloadOf(result);
    const clips = clipsFrom(payload);
    const ids = clips.map((c) => c.id).filter(Boolean);
    return {
      ok: true, tool: create.name, arguments: args,
      ids: ids.length ? ids : idsFrom(payload),
      clips,
      message: 'Suno 에서 곡을 만들고 있습니다. 보통 1~3분 걸립니다.',
    };
  });
}

async function handlePoll(env, request, url) {
  const raw = url.searchParams.get('ids') || url.searchParams.get('id') || '';
  const ids = raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  if (!ids.length) return fail('확인할 곡 id 가 없습니다.', 400, 'bad_ids');
  const timeout = Math.min(45, Math.max(5, Number(url.searchParams.get('timeout') || 20) || 20));

  return withToken(env, request, async (tokens) => {
    const mcp = new Mcp(tokens.at);
    const tools = await mcp.tools();
    const waitTool = pickTool(tools, WAIT_NAMES, ['wait']);
    const retrieve = pickTool(tools, RETRIEVE_NAMES, ['retrieve']);
    let payload = null;
    let tool = '';
    if (waitTool) {
      tool = waitTool.name;
      const props = (waitTool.inputSchema && waitTool.inputSchema.properties) || {};
      let args = mapArgs(props, { ids, id: ids[0], timeout, wait_seconds: timeout },
        { ids: ['clip_ids', 'clipIds', 'audio_ids'], timeout: ['timeout_seconds', 'wait', 'max_wait'] });
      if (!Object.keys(props).length) args = { ids };
      payload = payloadOf(await mcp.call(tool, args));
    } else if (retrieve) {
      tool = retrieve.name;
      const props = (retrieve.inputSchema && retrieve.inputSchema.properties) || {};
      const merged = [];
      for (const id of ids.slice(0, 6)) {
        const args = mapArgs(props, { id, ids: [id] }, { id: ['clip_id', 'audio_id', 'song_id'] });
        try { merged.push(payloadOf(await mcp.call(tool, Object.keys(args).length ? args : { id }))); }
        catch (e) { /* 한 곡 실패는 넘어간다 */ }
      }
      payload = { clips: merged };
    } else {
      return { ok: false, error: 'Suno MCP 에서 곡 상태 도구를 찾지 못했습니다.', code: 'no_tool' };
    }
    let clips = clipsFrom(payload);
    if (!clips.length) {
      clips = ids.map((id) => ({ id, status: 'unknown', audioUrl: '', title: '', duration: 0, imageUrl: '' }));
    }
    const done = clips.every((c) => c.audioUrl || /complete|completed|error|failed/.test(c.status));
    return { ok: true, tool, clips, done };
  });
}

function audioHostAllowed(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return AUDIO_HOSTS.some((suffix) => host === suffix.replace(/^\./, '') || host.endsWith(suffix));
  } catch (e) { return false; }
}

async function handleAudio(url) {
  const target = url.searchParams.get('url') || '';
  if (!target) return fail('url 이 필요합니다.', 400, 'bad_request');
  if (!audioHostAllowed(target)) return fail('Suno 오디오 주소가 아닙니다.', 400, 'bad_audio_url');
  const res = await fetch(target, { headers: { Accept: 'audio/*,*/*' } });
  if (!res.ok || !res.body) return fail('오디오를 내려받지 못했습니다 (HTTP ' + res.status + ').', 502, 'download');
  const headers = new Headers();
  headers.set('Content-Type', res.headers.get('Content-Type') || 'audio/mpeg');
  headers.set('Cache-Control', 'private, max-age=3600');
  const len = res.headers.get('Content-Length');
  if (len) headers.set('Content-Length', len);
  return new Response(res.body, { status: 200, headers });
}
