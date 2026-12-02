'use strict';

/* python-cmd.js — 동봉 엔진을 띄울 Python 실행기 탐색 회귀 테스트
   · 후보 순서: PYTHON 환경변수 먼저, 그다음 OS 별 후보
     (win32: python → py -3 → python3 / 그 외: python3 → python)
   · 실제로 실행되지 않는 후보는 건너뛴다
   · 'py -3' 처럼 인자가 붙은 지정, 따옴표가 있는 경로도 나눠 읽는다
   · 이 기기에 Python 이 있으면 실제 프로세스로도 확인한다 (없으면 skip)
*/

const test = require('node:test');
const assert = require('node:assert/strict');

const { splitCommand, candidateCommands, probeCommand, resolvePython } = require('../python-cmd');

/* 가짜 spawn — 승인 목록에 있는 커맨드만 'import sys; sys.exit(0)' 이 성공한 것처럼 군다 */
function fakeSpawn(approved) {
  return (command, args) => {
    const handlers = {};
    const ok = approved.some((c) => (Array.isArray(c)
      ? c[0] === command && (c[1] || '') === ((args && args[0]) || '')
      : c === command));
    setImmediate(() => { if (typeof handlers.exit === 'function') handlers.exit(ok ? 0 : 1); });
    return { on: (name, fn) => { handlers[name] = fn; }, kill: () => {} };
  };
}

test('candidateCommands — Windows 는 python → py -3 → python3 순서', () => {
  const list = candidateCommands({ platform: 'win32', env: {} });
  assert.deepEqual(list.map((c) => [c.command].concat(c.args).join(' ')), ['python', 'py -3', 'python3']);
});

test('candidateCommands — 그 외 OS 는 python3 → python 순서', () => {
  const list = candidateCommands({ platform: 'linux', env: {} });
  assert.deepEqual(list.map((c) => [c.command].concat(c.args).join(' ')), ['python3', 'python']);
  const mac = candidateCommands({ platform: 'darwin', env: {} });
  assert.deepEqual(mac.map((c) => c.command), ['python3', 'python']);
});

test('candidateCommands — PYTHON 환경변수가 OS 후보보다 항상 앞선다', () => {
  const win = candidateCommands({ platform: 'win32', env: { PYTHON: 'C:\\Python312\\python.exe' } });
  assert.equal(win[0].command, 'C:\\Python312\\python.exe');
  assert.equal(win[0].source, 'PYTHON');
  assert.deepEqual(win.map((c) => c.command), ['C:\\Python312\\python.exe', 'python', 'py', 'python3']);

  const lin = candidateCommands({ platform: 'linux', env: { PYTHON: 'python3.12' } });
  assert.equal(lin[0].command, 'python3.12');
  assert.equal(lin[0].source, 'PYTHON');
  assert.deepEqual(lin.map((c) => c.command), ['python3.12', 'python3', 'python']);

  /* 빈 PYTHON 은 후보로 쓰지 않는다 */
  const empty = candidateCommands({ platform: 'linux', env: { PYTHON: '   ' } });
  assert.deepEqual(empty.map((c) => c.command), ['python3', 'python']);
});

test('splitCommand — 인자·따옴표가 붙은 경로를 나눈다', () => {
  assert.deepEqual(splitCommand('py -3'), { command: 'py', args: ['-3'] });
  assert.deepEqual(splitCommand('"/opt/My Python/bin/python3" -u'), { command: '/opt/My Python/bin/python3', args: ['-u'] });
  assert.deepEqual(splitCommand('  python3  '), { command: 'python3', args: [] });
  assert.deepEqual(splitCommand(''), { command: '', args: [] });
});

test('resolvePython — Windows 에서 python3 가 없으면 py -3 을 고른다', async () => {
  const got = await resolvePython({
    platform: 'win32', env: {},
    probe: (command, args) => Promise.resolve(command === 'py' && args[0] === '-3'),
  });
  assert.deepEqual(got, { command: 'py', args: ['-3'], source: 'candidate' });
});

test('resolvePython — PYTHON 이 실행되면 OS 후보를 보지 않는다', async () => {
  const seen = [];
  const got = await resolvePython({
    platform: 'win32', env: { PYTHON: 'C:\\Py\\python.exe' },
    probe: (command) => { seen.push(command); return Promise.resolve(command === 'C:\\Py\\python.exe'); },
  });
  assert.deepEqual(seen, ['C:\\Py\\python.exe'], '첫 후보에서 끝난다: ' + seen.join(','));
  assert.equal(got.command, 'C:\\Py\\python.exe');
  assert.equal(got.source, 'PYTHON');
});

test('resolvePython — 실행되는 후보가 하나도 없으면 null', async () => {
  const got = await resolvePython({ platform: 'win32', env: {}, probe: () => Promise.resolve(false) });
  assert.equal(got, null);
});

test('probeCommand — 종료 코드 0 만 성공, spawn 오류·비정상 종료는 실패', async () => {
  assert.equal(await probeCommand('python3', [], { spawn: fakeSpawn(['python3']) }), true);
  assert.equal(await probeCommand('python3', [], { spawn: fakeSpawn(['python']) }), false);
  assert.equal(await probeCommand('nope', [], { spawn: () => { throw new Error('spawn ENOENT'); } }), false);
  const erroring = () => {
    const handlers = {};
    setImmediate(() => { if (handlers.error) handlers.error(new Error('ENOENT')); });
    return { on: (n, f) => { handlers[n] = f; }, kill: () => {} };
  };
  assert.equal(await probeCommand('missing', [], { spawn: erroring }), false);
});

test('이 기기의 실제 Python 을 찾는다 (없으면 skip)', async (t) => {
  const got = await resolvePython();
  if (!got) { t.skip('실행 가능한 Python 이 없음'); return; }
  assert.ok(got.command, 'command 가 있다');
  assert.equal(Array.isArray(got.args), true);
  /* 찾은 커맨드로 실제 한 줄을 실행해 본다 */
  const { execFileSync } = require('child_process');
  const out = execFileSync(got.command, [...got.args, '-c', 'print(6*7)'], { encoding: 'utf8' });
  assert.equal(out.trim(), '42');
});
