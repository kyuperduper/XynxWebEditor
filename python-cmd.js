'use strict';

/* python-cmd.js — 이 기기에서 실제로 실행되는 Python 커맨드를 찾는다.

   왜 필요한가
     Windows 에는 보통 `python.exe`(Microsoft Store) 나 `py -3` 런처만 있고 `python3` 는 없다.
     server.js 가 'python3' 를 고정으로 부르면 웹 서버는 뜨지만 동봉 FFmpeg 엔진이 조용히
     시작되지 않고, 테스트도 통째로 skip 됐다.

   찾는 순서
     1) process.env.PYTHON  (예: 'C:\\Python312\\python.exe' · 'py -3' · 'python3.12')
     2) OS 별 후보
        · win32 : python → py -3 → python3
        · 그 외 : python3 → python
     각 후보는 `-c "import sys; sys.exit(0)"` 를 실제로 실행해 종료 코드 0 일 때만 채택한다.
*/

const { spawn } = require('child_process');

const PROBE_ARGS = ['-c', 'import sys; sys.exit(0)'];
const PROBE_TIMEOUT_MS = 5000;

/* 'py -3' · '"/opt/My Python/bin/python3" -u' 같은 문자열을 command + args 로 나눈다 */
function splitCommand(spec) {
  const parts = [];
  let cur = '';
  let quote = '';
  for (const ch of String(spec == null ? '' : spec)) {
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { parts.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) parts.push(cur);
  const command = parts.shift() || '';
  return { command, args: parts };
}

/* 후보 목록 — PYTHON 환경변수가 항상 첫 번째 */
function candidateCommands(opts) {
  opts = opts || {};
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const out = [];
  const fromEnv = String((env && env.PYTHON) || '').trim();
  if (fromEnv) {
    const parsed = splitCommand(fromEnv);
    if (parsed.command) out.push({ command: parsed.command, args: parsed.args, source: 'PYTHON' });
  }
  const base = platform === 'win32'
    ? [['python'], ['py', '-3'], ['python3']]
    : [['python3'], ['python']];
  for (const parts of base) {
    out.push({ command: parts[0], args: parts.slice(1), source: 'candidate' });
  }
  return out;
}

/* 한 커맨드가 실제로 실행되는지 확인 (프로세스를 띄우므로 테스트에서는 opts.spawn 으로 대체) */
function probeCommand(command, args, opts) {
  opts = opts || {};
  const spawnFn = opts.spawn || spawn;
  const timeout = Number(opts.timeout) > 0 ? Number(opts.timeout) : PROBE_TIMEOUT_MS;
  const env = opts.env || process.env;
  return new Promise((resolve) => {
    let child = null;
    let done = false;
    const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
    try {
      child = spawnFn(command, [...(args || []), ...PROBE_ARGS], { stdio: 'ignore', env, windowsHide: true });
    } catch (err) {
      finish(false);
      return;
    }
    const timer = setTimeout(() => {
      try { if (child && child.kill) child.kill(); } catch (e) { /* ignore */ }
      finish(false);
    }, timeout);
    if (child && typeof child.on === 'function') {
      child.on('error', () => { clearTimeout(timer); finish(false); });
      child.on('exit', (code) => { clearTimeout(timer); finish(code === 0); });
    } else {
      clearTimeout(timer);
      finish(false);
    }
  });
}

/* 후보를 순서대로 확인해 처음 실행되는 것을 돌려준다. 없으면 null. */
async function resolvePython(opts) {
  opts = opts || {};
  const list = opts.candidates || candidateCommands(opts);
  const probe = opts.probe || probeCommand;
  for (const cand of list) {
    const ok = await probe(cand.command, cand.args, opts);
    if (ok) return { command: cand.command, args: cand.args.slice(), source: cand.source };
  }
  return null;
}

module.exports = {
  splitCommand, candidateCommands, probeCommand, resolvePython,
  PROBE_ARGS, PROBE_TIMEOUT_MS,
};
