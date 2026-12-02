'use strict';

/* hash.js — 스트리밍 SHA-256 회귀 테스트
   · 표준 벡터(빈 문자열·abc)와 Node crypto 결과가 같다
   · 조각 크기를 바꿔도 같은 해시 (증분 계산)
   · 파일 크기를 속여 만든 큰 파일도 이름·크기·수정 시각이 아니라 내용으로 구분
   · AbortSignal 이 취소되면 AbortError 로 멈춘다
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const HASH_JS = fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'hash.js'), 'utf8');

function loadHash() {
  const win = { setTimeout, clearTimeout, console, DOMException };
  win.window = win;
  vm.runInNewContext(HASH_JS, win, { filename: 'hash.js' });
  return win.SE.hash;
}

const H = loadHash();

test('sha256Bytes — 표준 벡터', () => {
  assert.equal(H.sha256Bytes(new Uint8Array(0)),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(H.sha256Bytes(new Uint8Array(Buffer.from('abc'))),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const korean = Buffer.from('한국어 자막 테스트', 'utf8');
  assert.equal(H.sha256Bytes(new Uint8Array(korean)),
    crypto.createHash('sha256').update(korean).digest('hex'));
});

test('Sha256 — 조각으로 나눠 넣어도 한 번에 넣은 것과 같다 (64바이트 경계 포함)', () => {
  const data = crypto.randomBytes(1000);
  const whole = H.sha256Bytes(new Uint8Array(data));
  for (const cut of [1, 7, 63, 64, 65, 127, 128, 333]) {
    const h = new H.Sha256();
    for (let i = 0; i < data.length; i += cut) h.update(new Uint8Array(data.subarray(i, i + cut)));
    assert.equal(h.digestHex(), whole, 'cut ' + cut);
  }
});

test('sha256File — Blob 을 조각씩 읽어 실제 SHA-256 을 만든다', async () => {
  const data = crypto.randomBytes(300 * 1024 + 17);
  const blob = new Blob([data]);
  const want = crypto.createHash('sha256').update(data).digest('hex');
  const got = await H.sha256File(blob, { chunkSize: 64 * 1024 });
  assert.equal(got, want);
  const progress = [];
  await H.sha256File(blob, { chunkSize: 64 * 1024, onProgress: (p) => progress.push(p) });
  assert.ok(progress.length >= 4, '조각마다 진행률: ' + progress.length);
  assert.equal(progress[progress.length - 1], 1);
});

test('sha256File — 이름·크기·수정 시각이 같아도 내용이 다르면 다른 해시', async () => {
  const a = new Blob([Buffer.from('AAAA')]);
  const b = new Blob([Buffer.from('BBBB')]);
  const ha = await H.sha256File(a);
  const hb = await H.sha256File(b);
  assert.notEqual(ha, hb);
  /* 같은 내용이면 메타데이터가 달라도 같은 해시 */
  a.name = 'one.mp4'; a.lastModified = 1;
  b.name = 'two.mp4'; b.lastModified = 2;
  assert.equal(await H.sha256File(a), ha);
});

test('sha256File — 취소하면 AbortError', async () => {
  const data = crypto.randomBytes(512 * 1024);
  const blob = new Blob([data]);
  const ctrl = new AbortController();
  const p = H.sha256File(blob, { chunkSize: 64 * 1024, signal: ctrl.signal, yield: true });
  ctrl.abort();
  await assert.rejects(p, (err) => err && err.name === 'AbortError');
});
