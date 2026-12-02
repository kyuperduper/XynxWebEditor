'use strict';

/* 내장 AI 편집 채팅 회귀 테스트
   A. 응답 파싱 (코드블록 JSON · 순수 JSON · 설명 섞인 JSON · 액션 배열만 · 사람 말만)
   B. 액션 정규화 (별칭 · snake/camel 표기 · 잘못된 값)
   C. 타임라인 액션 실행기 — split · delete · fade · volume · transform · ratio · subtitle ·
      keyframe · speed · transition · auto_cut_silence(엔진 대기) · 인덱스 안정성
   D. 한 배치 = Undo 1회 복구 (히스토리 스냅샷)
   E. 프로젝트 컨텍스트 · 시스템 프롬프트
   F. 모의 응답 · 설정 저장(localStorage 없이)
   G. 조립 — index.html · ui.js · sw.js · local/server.py 배선

   API 키 없이 100% 돈다 (DOM·네트워크·엔진 불필요).
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { loadSW } = require('./sw-harness');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'web');
const FILES = ['state.js', 'history.js', 'autocut.js', 'ai-editor.js'];

function load({ localStorage, fetch } = {}) {
  const win = { localStorage };
  const sandbox = {
    window: win, console, setTimeout, clearTimeout, Date, Math, JSON, Number, String,
    Array, Object, Set, Map, Boolean, Promise, Error, isFinite, parseFloat, parseInt, URL, fetch,
  };
  vm.createContext(sandbox);
  for (const name of FILES) {
    const code = fs.readFileSync(path.join(WEB, 'js', name), 'utf8');
    vm.runInContext(code, sandbox, { filename: name });
  }
  return { SE: win.SE, S: win.SE.state, AI: win.SE.aiEditor };
}

const { SE, S, AI } = load();

/* ---------------------------------------------------------------- 픽스처 */
function twoClips(opts) {
  opts = opts || {};
  const p = S.createProject();
  p.clips.push(S.createClip({
    kind: 'video', mediaId: 'm1', name: 'first.mp4', width: 1080, height: 1920,
    sourceDuration: 6, start: 0, end: 6,
  }));
  p.clips.push(S.createClip({
    kind: 'video', mediaId: 'm2', name: 'second.mp4', width: 1080, height: 1920,
    sourceDuration: 4, start: 0, end: 4,
  }));
  if (opts.subtitle) {
    p.subtitles.push(S.normalizeSubtitle({ text: '기존 자막', start: 0, end: 1 }, p));
  }
  return p;
}

function run(project, actions, opts) {
  return AI.applyActions(project, actions, opts || { playhead: 0, selection: { kind: null, id: null } });
}

/* ================================================================ A. 파싱 */
test('parseReply — ```json 코드블록 안의 JSON', () => {
  const text = [
    '편집했어요.',
    '```json',
    '{"reply": "0.8초 페이드를 넣었어요.", "actions": [',
    '  {"action": "set_clip_fade", "clipIndex": 0, "fadeIn": 0.8, "fadeOut": 0},',
    '  {"action": "set_clip_fade", "clipIndex": 1, "fadeIn": 0, "fadeOut": 0.8}',
    ']}',
    '```',
  ].join('\n');
  const out = AI.parseReply(text);
  assert.equal(out.reply, '0.8초 페이드를 넣었어요.');
  assert.equal(out.actions.length, 2);
  assert.equal(out.actions[0].kind, 'set_clip_fade');
  assert.equal(out.actions[0].fadeIn, 0.8);
  assert.equal(out.actions[1].fadeOut, 0.8);
});

test('parseReply — 순수 JSON 문자열', () => {
  const out = AI.parseReply('{"reply":"비율을 바꿨어요","actions":[{"action":"set_ratio","ratio":"4:5"}]}');
  assert.equal(out.reply, '비율을 바꿨어요');
  assert.equal(out.actions.length, 1);
  assert.equal(out.actions[0].kind, 'set_ratio');
  assert.equal(out.actions[0].ratio, '4:5');
});

test('parseReply — 설명 문장에 섞인 JSON', () => {
  const text = '네, 이렇게 하면 됩니다 → {"reply":"3초에서 나눴어요","actions":[{"action":"split_clip","t":3}]} 필요하면 더 말해 주세요.';
  const out = AI.parseReply(text);
  assert.equal(out.reply, '3초에서 나눴어요');
  assert.equal(out.actions.length, 1);
  assert.equal(out.actions[0].kind, 'split_clip');
  assert.equal(out.actions[0].t, 3);
});

test('parseReply — 액션 배열만 온 응답', () => {
  const out = AI.parseReply('[{"action":"seek","t":2.5},{"action":"delete_clip","clipIndex":1}]');
  assert.equal(out.actions.length, 2);
  assert.equal(out.actions[0].kind, 'seek');
  assert.equal(out.actions[1].kind, 'delete_clip');
  assert.ok(out.reply.length > 0, '액션만 와도 안내 문구를 채운다');
});

test('parseReply — JSON 이 없는 사람 말은 그대로 보여 준다', () => {
  const out = AI.parseReply('지금 타임라인이 비어 있어서 편집할 게 없어요. 미디어를 먼저 넣어 주세요.');
  assert.equal(out.actions.length, 0);
  assert.match(out.reply, /미디어를 먼저/);
});

test('parseReply — 깨진 JSON 은 액션 없이 문장만', () => {
  const out = AI.parseReply('{"reply": "실패", "actions": [ {action: }');
  assert.equal(out.actions.length, 0);
  assert.ok(out.reply.length > 0);
});

test('parseReply — 빈 응답', () => {
  const out = AI.parseReply('');
  assert.equal(out.actions.length, 0);
  assert.equal(out.reply, '');
});

/* ================================================================ B. 정규화 */
test('normalizeAction — 별칭과 snake_case 필드', () => {
  const a = AI.normalizeAction({ type: 'aspect', ratio: '9:16' });
  assert.equal(a.kind, 'set_ratio');
  const b = AI.normalizeAction({ action: 'fade', clip_index: 2, fade_in: 0.6, fade_out: 0.4 });
  assert.equal(b.kind, 'set_clip_fade');
  assert.equal(b.clipIndex, 2);
  assert.equal(b.fadeIn, 0.6);
  assert.equal(b.fadeOut, 0.4);
  const c = AI.normalizeAction({ kind: 'subtitle', text: '안녕', start: 1, duration: 2, animation: 'fade' });
  assert.equal(c.kind, 'add_subtitle');
  assert.equal(c.anim, 'fade');
  assert.equal(AI.normalizeAction({ action: 'unknown_thing' }), null);
  assert.equal(AI.normalizeAction(null), null);
  assert.equal(AI.normalizeAction({ action: 'add_subtitle', text: '' }), null, '빈 자막은 버린다');
});

test('normalizeAction — 문자열로 온 액션도 받는다', () => {
  const a = AI.normalizeAction('{"action":"seek","t":1.5}');
  assert.equal(a.kind, 'seek');
  assert.equal(a.t, 1.5);
});

/* ================================================================ C. 실행기 */
test('applyActions — set_ratio', () => {
  const p = twoClips();
  const out = run(p, [{ kind: 'set_ratio', ratio: '4:5' }]);
  assert.equal(out.applied.length, 1);
  assert.equal(p.aspect, '4:5');
  assert.equal(p.output.width, 1080);
  assert.equal(p.output.height, 1350);
  assert.match(out.applied[0].label, /4:5/);
});

test('applyActions — split_clip (t, 결과 타임라인 초)', () => {
  const p = twoClips();
  const out = run(p, [{ kind: 'split_clip', t: 3 }], { playhead: 3 });
  assert.equal(out.applied.length, 1, JSON.stringify(out.warnings));
  assert.equal(p.clips.length, 3);
  assert.equal(p.clips[0].end, 3);
  assert.equal(p.clips[1].start, 3);
  assert.equal(p.clips[1].end, 6, '뒤쪽 조각은 원래 끝까지');
  assert.equal(p.clips[2].mediaId, 'm2', '두 번째 클립은 그대로 뒤에');
});

test('applyActions — split_clip (clipIndex + 플레이헤드)', () => {
  const p = twoClips();
  const out = run(p, [{ kind: 'split_clip', clipIndex: 1 }], { playhead: 7 });
  assert.equal(out.applied.length, 1, JSON.stringify(out.warnings));
  assert.equal(p.clips.length, 3);
  assert.equal(p.clips[1].end, 1, '두 번째 클립의 1초 지점');
  assert.equal(S.round(S.clipStart(p, p.clips[2].id), 3), 7);
});

test('applyActions — 너무 짧은 위치에서는 분할하지 않고 경고', () => {
  const p = twoClips();
  const out = run(p, [{ kind: 'split_clip', t: 0.05 }], { playhead: 0.05 });
  assert.equal(out.applied.length, 0);
  assert.equal(p.clips.length, 2);
  assert.ok(out.warnings.length >= 1);
});

test('applyActions — delete_clip + 마지막 전환 정리', () => {
  const p = twoClips();
  p.clips[0].transition = { type: 'dissolve', duration: 0.5 };
  const out = run(p, [{ kind: 'delete_clip', clipIndex: 0 }]);
  assert.equal(out.applied.length, 1);
  assert.equal(p.clips.length, 1);
  assert.equal(p.clips[0].mediaId, 'm2');
  assert.equal(p.clips[0].transition.type, 'none');
});

test('applyActions — set_clip_fade (앞·뒤, 그리고 해제)', () => {
  const p = twoClips();
  const out = run(p, [
    { kind: 'set_clip_fade', clipIndex: 0, fadeIn: 0.8 },
    { kind: 'set_clip_fade', clipIndex: -1, fadeOut: 1.2 },
  ]);
  assert.equal(out.applied.length, 2);
  assert.equal(p.clips[0].fadeIn, 0.8);
  assert.equal(p.clips[1].fadeOut, 1.2);
  const off = run(p, [{ kind: 'set_clip_fade', clipIndex: 0, fadeIn: 0 }]);
  assert.equal(p.clips[0].fadeIn, 0);
  assert.match(off.applied[0].label, /해제/);
});

test('applyActions — set_clip_speed · set_clip_volume', () => {
  const p = twoClips();
  run(p, [
    { kind: 'set_clip_speed', clipIndex: 0, speed: 2 },
    { kind: 'set_clip_volume', clipIndex: 1, volume: 0.3, muted: true },
  ]);
  assert.equal(p.clips[0].speed, 2);
  assert.equal(S.clipDuration(p.clips[0]), 3, '6초 ÷ 2배 = 3초');
  assert.equal(p.clips[1].volume, 0.3);
  assert.equal(p.clips[1].muted, true);
});

test('applyActions — set_clip_transform (줌·팬)', () => {
  const p = twoClips();
  run(p, [{ kind: 'set_clip_transform', clipIndex: 0, zoom: 0.6, panX: -0.4, panY: 0.2 }]);
  assert.equal(p.clips[0].crop.zoom, 0.6);
  assert.equal(p.clips[0].crop.panX, -0.4);
  assert.equal(p.clips[0].crop.panY, 0.2);
  /* 범위 밖은 잘라 넣는다 */
  run(p, [{ kind: 'set_clip_transform', clipIndex: 0, zoom: 99 }]);
  assert.equal(p.clips[0].crop.zoom, S.CROP_ZOOM_MAX);
});

test('applyActions — set_transition (마지막 클립은 거부)', () => {
  const p = twoClips();
  const out = run(p, [{ kind: 'set_transition', clipIndex: 0, type: 'dissolve', duration: 0.5 }]);
  assert.equal(out.applied.length, 1);
  assert.equal(p.clips[0].transition.type, 'dissolve');
  assert.equal(p.clips[0].transition.duration, 0.5);
  const last = run(p, [{ kind: 'set_transition', clipIndex: 1, type: 'fade', duration: 0.4 }]);
  assert.equal(last.applied.length, 0);
  assert.match(last.warnings.join(' '), /마지막/);
  const bad = run(p, [{ kind: 'set_transition', clipIndex: 0, type: 'zoomblur' }]);
  assert.equal(bad.applied.length, 0);
  assert.match(bad.warnings.join(' '), /지원하지/);
});

test('applyActions — add_subtitle (애니메이션·위치)', () => {
  const p = twoClips();
  const out = run(p, [{ kind: 'add_subtitle', text: '오늘의 한 컷', start: 1, duration: 2.5, anim: 'pop', position: 'top' }], { playhead: 0 });
  assert.equal(out.applied.length, 1, JSON.stringify(out.warnings));
  assert.equal(p.subtitles.length, 1);
  const sub = p.subtitles[0];
  assert.equal(sub.text, '오늘의 한 컷');
  assert.equal(sub.start, 1);
  assert.equal(sub.end, 3.5);
  assert.equal(sub.anim, 'pop');
  assert.ok(sub.y < 0.5, 'top 위치는 위쪽 y');
});

test('applyActions — add_subtitle 은 빈 타임라인에서 거부', () => {
  const p = S.createProject();
  const out = run(p, [{ kind: 'add_subtitle', text: '안녕', duration: 2 }]);
  assert.equal(out.applied.length, 0);
  assert.match(out.warnings.join(' '), /미디어/);
});

test('applyActions — add_keyframe (클립 로컬 시간)', () => {
  const p = twoClips();
  const out = run(p, [{ kind: 'add_keyframe', clipIndex: 1, t: 1.5, scale: 1.4, x: 0.2, y: -0.1, opacity: 0.9 }], { playhead: 0 });
  assert.equal(out.applied.length, 1, JSON.stringify(out.warnings));
  const kf = p.clips[1].keyframes;
  assert.equal(kf.length, 1);
  assert.equal(kf[0].t, 1.5);
  assert.equal(kf[0].scale, 1.4);
  assert.equal(kf[0].x, 0.2);
  /* 같은 위치에 또 넣으면 늘지 않고 값만 바뀐다 */
  run(p, [{ kind: 'add_keyframe', clipIndex: 1, t: 1.5, scale: 2 }], { playhead: 0 });
  assert.equal(p.clips[1].keyframes.length, 1);
  assert.equal(p.clips[1].keyframes[0].scale, 2);
});

test('applyActions — auto_cut_silence · auto_captions 는 엔진 몫으로 넘긴다', () => {
  const p = twoClips();
  const out = run(p, [
    { kind: 'auto_cut_silence', noiseDb: -30 },
    { kind: 'auto_captions', language: 'ko' },
  ]);
  assert.equal(out.deferred.length, 2);
  assert.equal(out.deferred[0].kind, 'auto_cut_silence');
  assert.equal(out.deferred[0].noiseDb, -30);
  assert.equal(out.deferred[1].language, 'ko');
  assert.equal(out.applied.length, 0, '엔진 액션은 즉시 적용 목록에 넣지 않는다');
});

test('applyActions — 앞에서 분할해도 뒤 액션의 클립 인덱스가 밀리지 않는다', () => {
  const p = twoClips();
  const lastId = p.clips[1].id;
  const out = run(p, [
    { kind: 'split_clip', t: 2 },
    { kind: 'set_clip_speed', clipIndex: 1, speed: 2 },
  ], { playhead: 2 });
  assert.equal(out.applied.length, 2, JSON.stringify(out.warnings));
  const moved = p.clips.find(c => c.id === lastId);
  assert.equal(moved.speed, 2, 'clipIndex 는 배치 시작 시점 기준 — 원래 2번 클립이 속도를 받는다');
  assert.equal(moved.start, 0);
  assert.equal(p.clips[1].speed, 1, '분할로 생긴 앞 조각은 그대로');
  assert.equal(p.clips.length, 3);
});

test('applyActions — 없는 클립 인덱스는 경고만 하고 계속', () => {
  const p = twoClips();
  const out = run(p, [
    { kind: 'delete_clip', clipIndex: 9 },
    { kind: 'set_ratio', ratio: '1:1' },
  ]);
  assert.equal(out.applied.length, 1);
  assert.match(out.warnings.join(' '), /찾지 못했습니다/);
  assert.equal(p.aspect, '1:1');
});

test('applyActions — seek 은 타임라인을 건드리지 않고 위치만 돌려준다', () => {
  const p = twoClips();
  const before = S.toJSON(p).clips.length;
  const out = run(p, [{ kind: 'seek', t: 4.25 }], { playhead: 0 });
  assert.equal(out.seek, 4.25);
  assert.equal(S.toJSON(p).clips.length, before);
});

/* ================================================================ D. Undo 1회 */
test('applyReplyText — 한 배치가 Undo 1회로 통째로 되돌아간다', () => {
  const holder = { project: twoClips({ subtitle: true }) };
  SE.history.bind(() => holder.project, (next) => { holder.project = next; }, () => {});
  SE.ui = {
    app: holder,
    toast() {},
    commit() {},
  };
  const before = JSON.stringify(S.toJSON(holder.project).clips);
  const subsBefore = JSON.stringify(S.toJSON(holder.project).subtitles);
  const pastBefore = SE.history.past.length;

  const reply = JSON.stringify({
    reply: '클립을 나누고 자막을 넣었어요.',
    actions: [
      { action: 'split_clip', t: 2 },
      { action: 'add_subtitle', text: '새 자막', start: 0, duration: 2 },
      { action: 'set_ratio', ratio: '16:9' },
    ],
  });
  const res = AI.applyReplyText(reply, { label: 'AI 편집' });
  assert.equal(res.applied, 3, JSON.stringify(res.warnings));
  assert.equal(holder.project.clips.length, 3);
  assert.equal(holder.project.subtitles.length, 2);
  assert.equal(holder.project.aspect, '16:9');
  assert.equal(SE.history.past.length, pastBefore + 1, '한 배치 = 히스토리 1단계');

  assert.equal(SE.history.undo(), true);
  assert.equal(JSON.stringify(S.toJSON(holder.project).clips), before);
  assert.equal(JSON.stringify(S.toJSON(holder.project).subtitles), subsBefore);
  assert.equal(holder.project.aspect, '9:16');

  /* 되돌린 뒤 다시 실행도 된다 */
  assert.equal(SE.history.redo(), true);
  assert.equal(holder.project.clips.length, 3);
});

test('applyReplyText — 바뀌는 게 없으면 히스토리를 쌓지 않는다', () => {
  const holder = { project: twoClips() };
  SE.history.bind(() => holder.project, (next) => { holder.project = next; }, () => {});
  SE.ui = { app: holder, toast() {}, commit() {} };
  const pastBefore = SE.history.past.length;
  const res = AI.applyReplyText(JSON.stringify({ reply: '못 하겠어요', actions: [{ action: 'delete_clip', clipIndex: 42 }] }));
  assert.equal(res.applied, 0);
  assert.equal(SE.history.past.length, pastBefore);
  assert.ok(res.warnings.length >= 1);
});

test('applyReplyText — 액션이 없는 답변은 타임라인을 그대로 둔다', () => {
  const holder = { project: twoClips() };
  SE.ui = { app: holder, toast() {}, commit() {} };
  const before = JSON.stringify(S.toJSON(holder.project).clips);
  const res = AI.applyReplyText(JSON.stringify({ reply: '지금은 그대로 두는 게 좋아요', actions: [] }));
  assert.equal(res.applied, 0);
  assert.match(res.reply, /그대로/);
  assert.equal(JSON.stringify(S.toJSON(holder.project).clips), before);
});

/* ================================================================ E. 컨텍스트 */
test('projectContext — 비율·길이·클립·자막·BGM·선택·엔진', () => {
  const p = twoClips({ subtitle: true });
  p.bgm = S.normalizeBgm({ name: 'bgm.mp3', mediaId: 'bgm1', volume: 0.3, duration: 8, trimStart: 0, trimEnd: 8 });
  const ctx = AI.projectContext(p, {
    playhead: 7,
    selection: { kind: 'clip', id: p.clips[1].id },
    engine: { connected: true, url: 'http://127.0.0.1:4789', autoCut: true, proxy: true },
  });
  assert.equal(ctx.aspect.id, '9:16');
  assert.equal(ctx.clipCount, 2);
  assert.equal(ctx.duration, 10);
  assert.equal(ctx.playhead, 7);
  assert.equal(ctx.playheadClipIndex, 1);
  assert.equal(ctx.selection.clipIndex, 1);
  assert.equal(ctx.clips[1].id, p.clips[1].id);
  assert.equal(ctx.subtitleCount, 1);
  assert.equal(ctx.subtitles[0].text, '기존 자막');
  assert.equal(ctx.bgm.hasBgm, true);
  assert.equal(ctx.engine.connected, true);
  assert.equal(ctx.engine.proxy, true);
});

test('projectContext — 빈 프로젝트도 안전하다', () => {
  const ctx = AI.projectContext(S.createProject(), {});
  assert.equal(ctx.clipCount, 0);
  assert.equal(ctx.duration, 0);
  assert.equal(ctx.clips.length, 0);
  assert.equal(ctx.playheadClipIndex, -1);
});

test('buildSystemPrompt — 액션 목록과 컨텍스트 JSON 을 담는다', () => {
  const p = twoClips();
  const ctx = AI.projectContext(p, { playhead: 0 });
  const prompt = AI.buildSystemPrompt(ctx);
  for (const id of AI.ACTION_IDS) {
    assert.ok(prompt.includes(id), `프롬프트에 ${id} 설명이 없다`);
  }
  assert.match(prompt, /"reply"/);
  assert.match(prompt, /"actions"/);
  assert.ok(prompt.includes(p.clips[0].id), '클립 id 가 컨텍스트에 들어간다');
  assert.ok(prompt.length < 8000, '프롬프트가 지나치게 길지 않다: ' + prompt.length);
});

/* ================================================================ F. 모의 응답 · 설정 */
test('mockReply — 같은 문장은 늘 같은 액션', () => {
  const a = AI.mockReply('맨 앞뒤 0.8초 페이드 넣어줘');
  const b = AI.mockReply('맨 앞뒤 0.8초 페이드 넣어줘');
  assert.deepEqual(a, b);
  assert.equal(a.actions.length, 2);
  assert.equal(a.actions[0].fadeIn, 0.8);

  const split = AI.mockReply('3초 지점에서 분할해줘');
  assert.equal(split.actions[0].kind, 'split_clip');
  assert.equal(split.actions[0].t, 3);

  const sub = AI.mockReply('아래쪽에 자막 "오늘의 한 컷" 넣어줘');
  assert.equal(sub.actions[0].kind, 'add_subtitle');
  assert.equal(sub.actions[0].text, '오늘의 한 컷');

  const cut = AI.mockReply('무음 구간 자동 컷 해줘');
  assert.equal(cut.actions[0].kind, 'auto_cut_silence');

  const ratio = AI.mockReply('4:5로 바꿔줘');
  assert.equal(ratio.actions[0].kind, 'set_ratio');
  assert.equal(ratio.actions[0].ratio, '4:5');

  const none = AI.mockReply('안녕');
  assert.equal(none.actions.length, 0);
});

test('mockReply — 응답이 그대로 실행된다 (모의 모드 전 구간)', () => {
  const holder = { project: twoClips() };
  SE.history.bind(() => holder.project, (next) => { holder.project = next; }, () => {});
  SE.ui = { app: holder, toast() {}, commit() {} };
  const mock = AI.mockReply('2초 지점에서 분할해줘');
  const res = AI.applyReplyText(JSON.stringify(mock), { label: 'AI 편집' });
  assert.equal(res.applied, 1, JSON.stringify(res.warnings));
  assert.equal(holder.project.clips.length, 3);
});

test('설정 — localStorage 가 없어도 기본값으로 동작하고 모의 모드는 준비됨', () => {
  const s = AI.getSettings();
  assert.equal(s.provider, 'openai');
  assert.equal(s.apiKey, '');
  assert.equal(AI.settingsState(s).ready, false, '키가 없으면 준비 안 됨');
  const saved = AI.saveSettings({ mock: true });
  assert.equal(saved.mock, true);
  assert.equal(AI.settingsState(saved).ready, true);
  assert.equal(AI.settingsState(saved).mock, true);
  const cleared = AI.clearSettings();
  assert.equal(cleared.mock, false);
});

test('customEndpoint — 커스텀/로컬 주소를 채팅 완성 엔드포인트로', () => {
  assert.equal(AI.customEndpoint('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(AI.customEndpoint('http://127.0.0.1:8000'), 'http://127.0.0.1:8000/v1/chat/completions');
  assert.equal(AI.customEndpoint('https://x.dev/v1/chat/completions'), 'https://x.dev/v1/chat/completions');
  assert.equal(AI.customEndpoint(''), '');
});

test('OpenCodex 설정이 다른 제공자의 API 키와 모델을 가져오지 않는다', () => {
  const values = new Map();
  const { AI: editor } = load({
    localStorage: { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) },
  });
  editor.saveSettings({ provider: 'openai', model: 'openai-model', apiKey: 'openai-key' });
  editor.saveSettings({ provider: 'opencodex' });
  assert.equal(editor.getSettings().apiKey, '');
  assert.equal(editor.settingsState().ready, false);
  editor.saveSettings({ model: 'routed-model', apiKey: 'tunnel-token', baseUrl: 'https://tunnel.example.com/ocx' });
  editor.saveSettings({ provider: 'openai' });
  assert.equal(editor.getSettings().apiKey, 'openai-key');
  assert.equal(editor.getSettings().model, 'openai-model');
  editor.saveSettings({ provider: 'opencodex' });
  assert.equal(editor.getSettings().model, 'routed-model');
  assert.equal(editor.getSettings().apiKey, 'tunnel-token');
});

test('OpenCodex 모델 조회와 채팅이 같은 터널 주소와 모델 ID를 사용한다', async () => {
  const requests = [];
  const { AI: editor } = load({ fetch: async (url, options) => {
    requests.push({ url, options });
    const body = url.endsWith('/models')
      ? { data: [{ id: 'routed-model' }, { id: 'routed-model' }] }
      : { choices: [{ message: { content: '완료' } }] };
    return { ok: true, text: async () => JSON.stringify(body) };
  } });
  assert.equal(editor.openCodexBase('https://machine.tailnet.ts.net'), 'https://machine.tailnet.ts.net/v1');
  assert.equal(editor.openCodexBase('http://100.64.1.2:10100'), 'http://100.64.1.2:10100/v1');
  assert.equal(editor.openCodexBase('https://secret@tunnel.example.com'), '');
  const settings = { provider: 'opencodex', baseUrl: 'https://tunnel.example.com/ocx/v1/', model: 'routed-model', apiKey: '' };
  assert.deepEqual(Array.from(await editor.fetchOpenCodexModels(settings)), ['routed-model']);
  await editor.ask(settings, [{ role: 'user', content: '편집해줘' }], 'system', {
    connected: true, proxy: true, url: 'https://render.example.com',
  });
  assert.equal(requests[0].url, 'https://tunnel.example.com/ocx/v1/models');
  assert.equal(requests[1].url, 'https://tunnel.example.com/ocx/v1/chat/completions');
  assert.equal(JSON.parse(requests[1].options.body).model, 'routed-model');
});

/* ================================================================ G. 조립 */
test('index.html — AI 버튼·패널·설정 요소와 스크립트 순서', () => {
  const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
  for (const id of ['btnAi', 'aiLayer', 'aiCard', 'aiChat', 'aiInput', 'aiCompose', 'aiSend',
    'aiProvider', 'aiModel', 'aiKey', 'aiBaseUrl', 'aiMock', 'aiChips', 'aiSetup', 'aiEngine',
    'aiOpenCodexModel', 'aiLoadOpenCodexModels']) {
    assert.ok(html.includes(`id="${id}"`), `index.html 에 #${id} 가 없다`);
  }
  const aiAt = html.indexOf('js/ai-editor.js');
  const uiAt = html.indexOf('js/ui.js');
  assert.ok(aiAt > 0 && uiAt > aiAt, 'ai-editor.js 가 ui.js 보다 먼저 로드돼야 한다');
  const stateAt = html.indexOf('js/state.js');
  assert.ok(aiAt > stateAt, 'ai-editor.js 는 state.js 뒤에 온다');
});

test('ui.js — AI 편집 초기화·ESC 닫기·프로젝트 전환 시 대화 초기화', () => {
  const ui = fs.readFileSync(path.join(WEB, 'js', 'ui.js'), 'utf8');
  assert.match(ui, /SE\.aiEditor\.init\(/, 'ui.js 가 aiEditor.init 을 부르지 않는다');
  assert.match(ui, /SE\.aiEditor\.isOpen\(\)/, 'ESC 로 AI 패널을 닫지 않는다');
  assert.match(ui, /SE\.aiEditor\.reset\(\)/, '프로젝트 전환 때 대화를 초기화하지 않는다');
  /* 초기화 인자로 편집기 상태를 넘긴다 */
  for (const key of ['getProject', 'getSelection', 'getPlayhead', 'seek', 'commit', 'toast']) {
    assert.ok(ui.includes(key + ':'), `init 인자에 ${key} 가 없다`);
  }
});

test('local/server.py — POST /ai/chat 라우트 · 가드 · 키 비노출', () => {
  const src = fs.readFileSync(path.join(ROOT, 'local', 'server.py'), 'utf8');
  assert.ok(src.includes('"/ai/chat"'), '/ai/chat 라우트가 없다');
  assert.match(src, /def _ai_chat\(self\)/, '_ai_chat 핸들러가 없다');
  const body = src.slice(src.indexOf('def _ai_request(self)'));
  assert.ok(body.includes('mcp_auth_error('), '/ai/chat 에 Host/Origin/토큰 가드가 없다');
  assert.ok(body.includes('ai_chat_target_error(url)'), 'AI 서버 주소 검사가 없다');
  assert.ok(body.includes('MAX_AI_CHAT_BYTES'), '요청 크기 상한이 없다');
  assert.ok(!/print\([^)]*api_key/.test(src), '키를 출력하는 코드가 있다');
  assert.ok(!/traceback\.print_exc\(\)[\s\S]{0,80}api_key/.test(body), '키가 예외 로그로 새지 않게');
  assert.ok(src.includes('"aiEditor": {"installed": True, "proxy": True'), '/health features.aiEditor 가 없다');
});

test('sw.js — 셸에 ai-editor.js 와 AI API 예외', () => {
  const sw = loadSW();
  assert.match(sw.cacheName(), /^xynx-studio-shell-v\d+$/, '버전 문자열 대신 실제 CACHE_NAME 을 본다');
  assert.ok(sw.shell().includes('./js/ai-editor.js'), '셸 목록에 ai-editor.js 가 없다');
  assert.equal(sw.isApi('https://editor.test/XynxWebEditor/ai/chat'), true, '/ai/chat 이 API 예외에 없다');
});
