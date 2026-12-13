'use strict';
/* Suno MCP 세션이 사용자끼리 섞이지 않는지(M3) 회귀 — Cloudflare Pages Function
   한 아이솔레이트가 여러 사용자의 요청을 처리하므로, 앞 사용자가 받은 Mcp-Session-Id 를
   다음 사용자의 요청이 이어 쓰면 안 된다. Suno 서버는 fetch 를 바꿔 흉내 낸다. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const SRC = path.join(__dirname, '..', 'functions', 'suno', '[[path]].js');

async function loadInternals() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xynx-cf-'));
  const file = path.join(dir, 'suno.mjs');
  /* 내부 Mcp 클래스를 시험하려고 임시 사본에서만 내보낸다 (배포 코드는 그대로) */
  fs.writeFileSync(file, fs.readFileSync(SRC, 'utf8') + '\nexport { Mcp };\n');
  return import(pathToFileURL(file).href);
}

/* 토큰마다 다른 세션을 주고, 남의 세션 ID 를 쓰면 기록해 두는 가짜 Suno MCP */
function fakeSuno() {
  const calls = [];
  let n = 0;
  const owner = new Map();   /* sessionId → token */
  const expired = new Set();
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const token = init.headers.Authorization;
    const sid = init.headers['Mcp-Session-Id'] || '';
    calls.push({ method: body.method, token, sid });
    if (sid && expired.has(sid)) return new Response('{}', { status: 404 });
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (body.method === 'initialize') {
      n += 1;
      const id = 'sid-' + n;
      owner.set(id, token);
      headers.set('Mcp-Session-Id', id);
    }
    if (!('id' in body)) return new Response(null, { status: 202, headers });
    const result = body.method === 'tools/list' ? { tools: [{ name: 'whoami', owner: owner.get(sid) || '' }] } : {};
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { status: 200, headers });
  };
  return { fetch, calls, owner, expired };
}

test('다른 사용자의 요청은 앞 사용자의 MCP 세션 ID 를 쓰지 않는다', async (t) => {
  const { Mcp } = await loadInternals();
  const suno = fakeSuno();
  const real = global.fetch;
  global.fetch = suno.fetch;
  t.after(() => { global.fetch = real; });

  const a = await new Mcp('token-A').tools();
  const b = await new Mcp('token-B').tools();
  assert.equal(a[0].owner, 'Bearer token-A');
  assert.equal(b[0].owner, 'Bearer token-B', '사용자 B 는 자기 세션으로 응답받는다');
  for (const c of suno.calls) {
    if (c.sid) assert.equal(suno.owner.get(c.sid), c.token, `${c.method} 가 남의 세션(${c.sid})을 썼다`);
  }
  const bFirst = suno.calls.find((c) => c.token === 'Bearer token-B');
  assert.equal(bFirst.sid, '', '사용자 B 의 첫 요청에는 세션 ID 가 없다');
});

test('만료된 세션(404)은 새로 초기화한 뒤 한 번만 다시 보낸다', async (t) => {
  const { Mcp } = await loadInternals();
  const suno = fakeSuno();
  const real = global.fetch;
  global.fetch = suno.fetch;
  t.after(() => { global.fetch = real; });

  const mcp = new Mcp('token-A');
  await mcp.tools();
  suno.expired.add(mcp.session.id);
  const tools = await mcp.tools();
  assert.equal(tools[0].owner, 'Bearer token-A');
  const methods = suno.calls.map((c) => c.method);
  assert.deepEqual(methods.slice(-4), ['tools/list', 'initialize', 'notifications/initialized', 'tools/list'],
    '404 뒤에는 initialize 부터 다시 한다');
});
