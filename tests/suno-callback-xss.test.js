'use strict';
/* Suno 로그인 콜백 페이지의 스크립트 삽입(H1) 회귀 — Cloudflare Pages Function
   error_description 처럼 URL 에서 온 문구가 <script> 를 닫고 새 스크립트를 넣지 못해야 한다.
   Workers 런타임 대신 Node 22 의 fetch API(Request/Response/Headers)와 Web Crypto 로 실행한다. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const SRC = path.join(__dirname, '..', 'functions', 'suno', '[[path]].js');

async function loadFunction() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xynx-cf-'));
  const file = path.join(dir, 'suno.mjs');
  fs.copyFileSync(SRC, file);
  return import(pathToFileURL(file).href);
}

async function callback(mod, query) {
  const request = new Request('https://editor.example/suno/auth/callback?' + query);
  const res = await mod.onRequest({ request, env: { SUNO_COOKIE_SECRET: 'x'.repeat(40) },
    params: { path: ['auth', 'callback'] } });
  return { res, html: await res.text() };
}

test('error_description 의 </script> 가 스크립트 밖으로 나가지 못한다', async () => {
  const mod = await loadFunction();
  const attack = '</script><script>alert(document.domain)</script>';
  const { res, html } = await callback(mod, 'error=x&error_description=' + encodeURIComponent(attack));
  assert.equal(res.status, 200);
  assert.equal((html.match(/<script/g) || []).length, 1, '스크립트 태그는 페이지 자신의 것 하나뿐');
  assert.ok(!html.includes('<script>alert'), '삽입된 스크립트 없음');
  assert.ok(html.includes('\\u003c/script\\u003e'), 'JSON 안의 < > 는 유니코드 이스케이프');
  assert.ok(html.includes('&lt;/script&gt;'), '본문은 HTML 이스케이프');
});

test('콜백 응답에 nonce CSP 가 붙고 스크립트 nonce 와 같다', async () => {
  const mod = await loadFunction();
  const { res, html } = await callback(mod, 'error=access_denied');
  const csp = res.headers.get('Content-Security-Policy') || '';
  const m = csp.match(/'nonce-([A-Za-z0-9]+)'/);
  assert.ok(m, csp);
  assert.ok(csp.includes("default-src 'none'"));
  assert.ok(html.includes(`<script nonce="${m[1]}">`));
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
});

test('긴 오류 문구는 잘린다', async () => {
  const mod = await loadFunction();
  const { html } = await callback(mod, 'error=x&error_description=' + 'A'.repeat(5000));
  assert.ok(!html.includes('A'.repeat(400)));
  assert.ok(html.includes('A'.repeat(300) + '…'));
});
