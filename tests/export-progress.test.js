'use strict';

/* 내보내기 진행 단계 · 일시 오류 재시도 (v61) 회귀 테스트

   왜: 사용자가 "렌더링이랑 업로드가 하나에 같이나오니까 진행바가 꿀렁꿀렁" 이라고 했고, 원격 TX2 렌더가
   60%대에서 아무 안내 없이 꺼졌다고 했다. 예전 진행은 해시(0~5%) → 업로드(0~60%) → 렌더(60~99%)를
   한 바에 섞어 파일마다 0%로 되돌아갔고(result: 앞뒤로 출렁), 폴링·다운로드의 일시 오류는 곧바로
   실패로 끝났다.

   확인 항목
   1) 해시가 파일마다 0%로 돌아가도 전체 값은 줄지 않는다 (단조 증가)
   2) 단계(prep/render/save)가 나뉘고 단계 바 값은 그 단계 안에서만 움직인다
   3) 업로드 완료 → 렌더 0% → 렌더 100% → 저장 → finish 의 전체 값이 0→1 로만 간다
   4) 이상한 입력(NaN·음수·1 초과)은 0~1로 잘린다
   5) fetchRetry — 502/네트워크 오류는 다시 시도하고, 끝내 실패하면 단계·HTTP 상태를 담아 던진다
   6) fetchRetry — 404 같은 비일시 오류는 재시도하지 않고 그대로 돌려준다
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web', 'js');
const STATE_JS = fs.readFileSync(path.join(WEB, 'state.js'), 'utf8');
const EXPORT_JS = fs.readFileSync(path.join(WEB, 'export.js'), 'utf8');

function load(extra) {
  const win = {};
  const sandbox = Object.assign({
    window: win, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean,
    parseFloat, parseInt, isFinite, Promise, Error, DOMException,
    setTimeout: (fn) => { try { fn(); } catch (e) { /* ignore */ } return 0; },
    clearTimeout: () => {},
    AbortController,
  }, extra || {});
  vm.runInNewContext(STATE_JS, sandbox, { filename: 'state.js' });
  vm.runInNewContext(EXPORT_JS, sandbox, { filename: 'export.js' });
  return win.SE;
}

/* 진행 이벤트를 사람이 내보내는 순서대로 흘려 본다 */
function feed(prog, events) {
  const out = [];
  for (const [phase, pct] of events) out.push(prog.update(phase, pct));
  return out;
}

test('전체 진행값은 항상 단조 증가 — 해시가 파일마다 0%로 돌아가도 뒤로 가지 않는다', () => {
  const SE = load();
  const prog = SE.exporters.createExportProgress();
  const vals = feed(prog, [
    ['hash', 0], ['hash', 0.5], ['hash', 1],      // 파일 1 해시 끝
    ['hash', 0], ['hash', 0.4], ['hash', 1],      // 파일 2 해시 — 0%로 되돌아가도
    ['upload', 0.1], ['upload', 0.5], ['upload', 1],
  ]);
  for (let i = 1; i < vals.length; i++) {
    assert.ok(vals[i] >= vals[i - 1] - 1e-9, `뒤로 갔다: ${vals[i - 1]} → ${vals[i]} (${i})`);
  }
  assert.ok(vals[vals.length - 1] <= 0.46, `업로드 끝은 준비 단계의 끝(≈45%)이다: ${vals[vals.length - 1]}`);
});

test('단계가 나뉜다 — 업로드 / 렌더 / 저장의 바 값은 그 단계 안에서만 움직인다', () => {
  const SE = load();
  const prog = SE.exporters.createExportProgress();

  prog.update('upload', 0.5);
  assert.equal(prog.stage(), 'prep');
  assert.ok(Math.abs(prog.stagePct() - (0.15 + 0.5 * 0.85)) < 1e-9, '업로드는 준비 단계의 15~100% 구간');

  prog.update('upload', 1);
  assert.equal(prog.stagePct(), 1);

  prog.update('render', 0);
  assert.equal(prog.stage(), 'render');
  assert.equal(prog.stagePct(), 0, '렌더 단계 바는 0%부터 — 준비 단계 값이 섞이지 않는다');

  prog.update('render', 0.62);
  assert.ok(Math.abs(prog.stagePct() - 0.62) < 1e-9);

  prog.update('save', 0.5);
  assert.equal(prog.stage(), 'save');
  assert.equal(prog.stagePct(), 0.5);
});

test('전체 값 — 준비 45% · 렌더 52% · 저장 3% 로 이어지고 finish 에서 100%', () => {
  const SE = load();
  const prog = SE.exporters.createExportProgress();
  prog.update('upload', 1);
  const afterUpload = prog.overall();
  assert.ok(Math.abs(afterUpload - 0.45) < 1e-9, `업로드 끝=${afterUpload}`);

  prog.update('render', 0);
  assert.ok(Math.abs(prog.overall() - afterUpload) < 1e-9, '렌더 0%는 업로드 끝과 같다(뒤로 가지 않음)');

  prog.update('render', 0.5);
  const half = prog.overall();
  assert.ok(half > afterUpload && half < 0.75, `렌더 50%=${half}`);

  prog.update('render', 1);
  prog.update('save', 1);
  const end = prog.overall();
  assert.ok(end <= 1 && end > 0.99, `끝=${end}`);
  assert.equal(prog.finish(), 1);
  assert.equal(prog.overall(), 1);
});

test('이상한 값은 0~1 로 잘린다', () => {
  const SE = load();
  const prog = SE.exporters.createExportProgress();
  prog.update('upload', NaN);
  assert.ok(Number.isFinite(prog.overall()));
  prog.update('upload', -5);
  const a = prog.overall();
  prog.update('upload', 99);
  assert.ok(prog.overall() >= a);
  assert.ok(prog.overall() <= 0.46);
  prog.update('render', 'x');
  assert.ok(Number.isFinite(prog.overall()));
});

/* -------- fetchRetry — 실제 fetch 대신 정해진 응답을 돌려주는 가짜 -------- */
function fakeFetch(script) {
  let i = 0;
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    const step = script[Math.min(i, script.length - 1)];
    i += 1;
    if (step && step.throw) throw new TypeError(step.throw);
    return {
      ok: step.status >= 200 && step.status < 300,
      status: step.status,
      text: async () => 'body',
      json: async () => ({}),
      headers: { get: () => 'application/json' },
    };
  };
  fn.calls = calls;
  return fn;
}

test('fetchRetry — 502 는 다시 시도하고 성공하면 그 응답을 돌려준다', async () => {
  const fetch = fakeFetch([{ status: 502 }, { status: 502 }, { status: 200 }]);
  const SE = load({ fetch });
  const res = await SE.exporters.fetchRetry('http://x/render?job=1', {},
    { tries: 4, stage: 'render', label: '렌더 상태 확인' });
  assert.equal(res.status, 200);
  assert.equal(fetch.calls.length, 3, '실패 2회 + 성공 1회');
});

test('fetchRetry — 네트워크 오류도 다시 시도하고, 끝까지 실패하면 단계를 담아 던진다', async () => {
  const fetch = fakeFetch([{ throw: 'Failed to fetch' }, { throw: 'Failed to fetch' },
    { throw: 'Failed to fetch' }, { throw: 'Failed to fetch' }]);
  const SE = load({ fetch });
  await assert.rejects(
    () => SE.exporters.fetchRetry('http://x/render?job=1', {}, { tries: 4, stage: 'download', label: '결과 다운로드' }),
    (err) => {
      assert.equal(err.stage, 'download');
      assert.match(err.message, /결과 다운로드/);
      assert.match(err.message, /4회/);
      return true;
    },
  );
  assert.equal(fetch.calls.length, 4);
});

test('fetchRetry — 502 로 끝나면 마지막 HTTP 상태를 메시지에 남긴다', async () => {
  const fetch = fakeFetch([{ status: 502 }]);
  const SE = load({ fetch });
  await assert.rejects(
    () => SE.exporters.fetchRetry('http://x/render?job=1', {}, { tries: 3, stage: 'render', label: '렌더 상태 확인' }),
    (err) => {
      assert.equal(err.stage, 'render');
      assert.equal(err.httpStatus, 502);
      assert.match(err.message, /HTTP 502/);
      assert.match(err.message, /3회/);
      return true;
    },
  );
  assert.equal(fetch.calls.length, 3);
});

test('fetchRetry — 404 는 재시도하지 않고 그대로 돌려준다 (작업이 사라진 경우)', async () => {
  const fetch = fakeFetch([{ status: 404 }, { status: 200 }]);
  const SE = load({ fetch });
  const res = await SE.exporters.fetchRetry('http://x/render?job=gone', {}, { tries: 5, stage: 'render', label: '렌더 상태 확인' });
  assert.equal(res.status, 404);
  assert.equal(fetch.calls.length, 1);
});
