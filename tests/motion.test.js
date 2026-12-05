'use strict';

/* v63 — 모션 그래픽 카드 · Motion.md 회귀 테스트 (DOM·브라우저·엔진 없이 100% 돈다)

  A. 카드 명세 정규화 (state.normalizeMotion) · 클립 kind:'motion' 규칙(정지 클립·길이·JSON 왕복)
  B. 기하 상수가 local/motion.py 와 같은가 (프리뷰·FFmpeg 가 같은 그림을 그리는 근거)
  C. 레이아웃 (줄바꿈·크기 축소·화면 안 배치·블록이 겹치지 않음)
  D. 애니메이션 곡선 (fadeUp·slideLeft·zoomIn·typewriter)
  E. drawCard 캔버스 호출 (배경·글자 색·알파·타임라인 위치)
  F. 전환과의 관계 (모션 카드 + 디졸브 = 길이 불변)
  G. Motion.md 왕복 (내보내기 → 파싱 → 타임라인 재구성)
  H. 파싱 관용 (시계 표기·다른 구분자·알 수 없는 행 경고)
*/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadModules() {
  const sandbox = {
    window: {}, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, Boolean,
    parseFloat, parseInt, isFinite, setTimeout, clearTimeout,
  };
  sandbox.globalThis = sandbox;
  const stateCode = fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'state.js'), 'utf8');
  vm.runInNewContext(stateCode, sandbox, { filename: 'state.js' });
  const motionCode = fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'motion.js'), 'utf8');
  vm.runInNewContext(motionCode, sandbox, { filename: 'motion.js' });
  return { S: sandbox.window.SE.state, M: sandbox.window.SE.motion, SE: sandbox.window.SE };
}

const { S, M, SE } = loadModules();

/* 캔버스 대역 — 그린 것을 그대로 기록한다 (measureText 는 글자당 폭 근사) */
function fakeCtx(width, height) {
  const calls = [];
  const state = { font: '10px sans-serif', globalAlpha: 1, textAlign: 'start', textBaseline: 'alphabetic', fillStyle: '#000' };
  const rec = (name) => (...args) => { calls.push({ name, args, font: state.font, alpha: state.globalAlpha, fill: state.fillStyle, align: state.textAlign }); };
  const ctx = {
    canvas: { width, height },
    calls,
    _state: state,
    measureText: (t) => ({ width: String(t).length * (parseFloat((String(state.font).match(/(\d+(?:\.\d+)?)px/) || [0, 10])[1]) || 10) * 0.62 }),
    createLinearGradient: (...a) => { calls.push({ name: 'createLinearGradient', args: a }); return { addColorStop: () => {} }; },
    setTransform: rec('setTransform'), save: rec('save'), restore: rec('restore'),
    translate: rec('translate'), scale: rec('scale'), rotate: rec('rotate'),
    fillRect: rec('fillRect'), clearRect: rec('clearRect'), beginPath: rec('beginPath'),
    moveTo: rec('moveTo'), lineTo: rec('lineTo'), arcTo: rec('arcTo'), closePath: rec('closePath'),
    stroke: rec('stroke'), fill: rec('fill'), rect: rec('rect'), clip: rec('clip'),
    fillText: rec('fillText'), strokeText: rec('strokeText'), drawImage: rec('drawImage'),
  };
  for (const key of ['font', 'globalAlpha', 'textAlign', 'textBaseline', 'fillStyle', 'strokeStyle',
    'lineWidth', 'filter', 'globalCompositeOperation', 'imageSmoothingEnabled', 'imageSmoothingQuality']) {
    Object.defineProperty(ctx, key, {
      get() { return state[key]; },
      set(v) { state[key] = v; },
    });
  }
  return ctx;
}

function cardOf(over) {
  return S.normalizeMotion(Object.assign({ title: '여름의 끝', subtitle: '3일간의 기록', eyebrow: 'XYNX STUDIO' }, over || {}));
}

test('A1. 카드 명세 정규화 — 기본값·허용값·색 형식', () => {
  const m = S.normalizeMotion({});
  assert.equal(m.layout, 'title');
  assert.equal(m.anim, 'fadeUp');
  assert.equal(m.bg, 'gradient');
  assert.equal(m.bgColor, '#0B0F18');
  assert.equal(m.angle, 160);
  const weird = S.normalizeMotion({
    layout: '없는것', anim: 'spin', bg: 'photo', align: 'right',
    bgColor: '#abc', angle: 400, intro: 9, title: 'x'.repeat(400),
  });
  assert.equal(weird.layout, 'title');
  assert.equal(weird.anim, 'fadeUp');
  assert.equal(weird.bg, 'gradient');
  assert.equal(weird.align, 'center');
  assert.equal(weird.bgColor, '#AABBCC');
  assert.equal(weird.angle, 40);
  assert.equal(weird.intro, 3);
  assert.equal(weird.title.length, S.MOTION_TEXT_MAX);
});

test('A2. kind:motion 클립 — 정지 클립 규칙·speed 1·길이', () => {
  const c = S.normalizeClip({ kind: 'motion', end: 4.2, speed: 3, motion: { title: 'A' } });
  assert.equal(c.kind, 'motion');
  assert.equal(c.start, 0);
  assert.equal(c.end, 4.2);
  assert.equal(S.clipDuration(c), 4.2, 'speed 를 줘도 카드 길이는 그대로(정지 클립)');
  assert.equal(S.isStill(c), true);
  assert.equal(S.isMotion(c), true);
  assert.equal(S.motionOf(c).title, 'A');
  assert.equal(S.clipKindLabel(c), '모션');
  const video = S.normalizeClip({ kind: 'video', start: 1, end: 3 });
  assert.equal(video.motion, undefined, '영상 클립에는 카드 명세를 남기지 않는다');
});

test('A3. 프로젝트 JSON 왕복 — 카드 명세가 그대로 돌아온다', () => {
  const p = S.createProject();
  const card = S.normalizeClip({
    kind: 'motion', end: 3, name: '오프닝',
    motion: { layout: 'cta', eyebrow: '지금', title: '구독', subtitle: '매주', bg: 'solid',
      bgColor: '#112233', accent: '#FF0000', anim: 'typewriter', intro: 1.1, pattern: 'none' },
  });
  p.clips.push(card);
  const video = S.normalizeClip({ kind: 'video', mediaId: 'm1', start: 0, end: 5, sourceDuration: 5 });
  p.clips.push(video);
  const json = S.toJSON(p);
  assert.equal(json.clips[0].kind, 'motion');
  assert.equal(json.clips[0].motion.layout, 'cta');
  assert.equal(json.clips[0].motion.bgColor, '#112233');
  assert.equal(json.clips[0].motion.anim, 'typewriter');
  assert.equal(json.clips[0].motion.pattern, 'none');
  const back = S.fromJSON(JSON.parse(JSON.stringify(json)));
  assert.equal(back.clips[0].kind, 'motion');
  assert.deepEqual({ ...back.clips[0].motion }, { ...card.motion });
  assert.equal(back.clips[0].end, 3);
  assert.equal(back.clips[1].motion, undefined);
});

test('A4. 모션 카드만 있는 프로젝트도 내용이 있는 프로젝트다', () => {
  const p = S.createProject();
  assert.equal(S.hasContent(p), false);
  p.clips.push(S.normalizeClip({ kind: 'motion', end: 2, motion: { title: 'hi' } }));
  assert.equal(S.hasContent(p), true);
  assert.equal(S.hasVisualMedia(p), true);
});

test('B. 기하 상수가 local/motion.py 와 같다 (프리뷰 = FFmpeg)', () => {
  const py = fs.readFileSync(path.join(__dirname, '..', 'local', 'motion.py'), 'utf8');
  const block = py.split('CARD_GEO = {')[1].split('}')[0];
  const pyGeo = {};
  for (const line of block.split('\n')) {
    const m = line.match(/"([a-zA-Z]+)":\s*(\[[^\]]*\]|[0-9.]+)/);
    if (!m) continue;
    pyGeo[m[1]] = m[2].startsWith('[') ? JSON.parse(m[2].replace(/,\s*\]/, ']')) : parseFloat(m[2]);
  }
  const jsGeo = M.CARD_GEO;
  for (const key of Object.keys(jsGeo)) {
    assert.ok(key in pyGeo, `local/motion.py CARD_GEO 에 ${key} 가 없다`);
    assert.equal(JSON.stringify(pyGeo[key]), JSON.stringify(jsGeo[key]), `${key} 값이 다르다 (js=${JSON.stringify(jsGeo[key])} py=${JSON.stringify(pyGeo[key])})`);
  }
});

test('C1. 레이아웃 — 블록이 화면 안에 있고 서로 겹치지 않는다', () => {
  const ctx = fakeCtx(1080, 1920);
  const card = cardOf({});
  const L = M.computeLayout(card, 1080, 1920, (t, size, w) => ctx.measureText.call(Object.assign({}, ctx, { font: `${w} ${size}px x` }), t).width);
  const boxes = L.blocks.filter((b) => typeof b.y === 'number').map((b) => ({ y: b.y, h: b.h }));
  if (L.accent) boxes.push({ y: L.accent.y, h: L.accent.h });
  boxes.sort((a, b) => a.y - b.y);
  for (let i = 1; i < boxes.length; i++) {
    assert.ok(boxes[i].y >= boxes[i - 1].y + boxes[i - 1].h - 1, `블록이 겹친다: ${JSON.stringify(boxes)}`);
  }
  for (const b of boxes) {
    assert.ok(b.y >= 0 && b.y + b.h <= 1920, `화면 밖으로 나갔다: ${JSON.stringify(b)}`);
  }
  const titleBlock = L.blocks.find((b) => b.kind === 'title');
  assert.ok(titleBlock.lines.length <= 3);
  assert.equal(L.align, 'center');
  assert.equal(L.x, 540);
});

test('C2. 긴 제목은 글자 크기를 줄여 3줄 안에 넣는다', () => {
  const measure = (t, size) => String(t).length * size * 0.62;
  const short = M.computeLayout(cardOf({ title: '짧은 제목' }), 1080, 1920, measure);
  const long = M.computeLayout(cardOf({ title: '아주 긴 제목을 넣으면 글자가 작아져야 한다 정말로 그래야만 하고 또 그래야 한다는 것을 보여 주는 긴 문장입니다' }), 1080, 1920, measure);
  assert.ok(long.titleSize < short.titleSize, `long=${long.titleSize} short=${short.titleSize}`);
  const titleLong = long.blocks.find((b) => b.kind === 'title');
  assert.ok(titleLong.lines.length <= 3);
});

test('C3. 레이아웃별 차이 — cta 는 버튼, lower 는 왼쪽 정렬·아래쪽', () => {
  const measure = (t, size) => String(t).length * size * 0.62;
  const cta = M.computeLayout(cardOf({ layout: 'cta', title: '구독', subtitle: '매주 새 영상' }), 1080, 1920, measure);
  assert.ok(cta.pillBox && cta.pillBox.h > 40, 'CTA 버튼 상자가 있어야 한다');
  const pill = cta.blocks.find((b) => b.kind === 'pill');
  assert.ok(pill && pill.box.w > 0);
  const lower = M.computeLayout(cardOf({ layout: 'lower', title: '문장' }), 1080, 1920, measure);
  assert.equal(lower.align, 'left');
  assert.ok(lower.top > 1920 * 0.5, '하단 카드는 아래쪽에 놓인다');
  const color = M.computeLayout(cardOf({ layout: 'color' }), 1080, 1920, measure);
  assert.equal(color.blocks.length, 0, '단색 카드는 글자가 없다');
});

test('D1. 등장 애니메이션 곡선', () => {
  const card = cardOf({ anim: 'fadeUp', intro: 1 });
  assert.ok(M.animState(card, 0, 3).alpha < 0.01, '시작 알파 0');
  assert.ok(Math.abs(M.animState(card, 1.5, 3).alpha - 1) < 1e-6, 'intro 뒤 알파 1');
  const mid = M.animState(card, 0.5, 3);
  assert.ok(mid.alpha > 0.3 && mid.alpha < 1, '중간은 사이값');
  assert.ok(mid.dy > 0, '아래에서 올라온다');
  const slide = M.animState(cardOf({ anim: 'slideLeft', intro: 1 }), 0.5, 3);
  assert.ok(slide.dx > 0, '오른쪽에서 들어온다');
  const zoom = M.animState(cardOf({ anim: 'zoomIn', intro: 1 }), 0.5, 3);
  assert.ok(zoom.scale > 0.86 && zoom.scale < 1, '작게 시작해 커진다');
  const tw = M.animState(cardOf({ anim: 'typewriter', intro: 1, title: '가나다라마' }), 0.5, 3);
  assert.ok(tw.reveal > 0 && tw.reveal < 5, `타이핑 중간: ${tw.reveal}`);
  assert.equal(tw.caret, true);
  const done = M.animState(cardOf({ anim: 'typewriter', intro: 1, title: '가나다라마' }), 2, 3);
  assert.equal(done.reveal, 5);
  assert.equal(done.caret, false);
});

test('E1. drawCard — 배경 전체·제목 글자·포인트 바를 그린다', () => {
  const ctx = fakeCtx(1080, 1920);
  const card = cardOf({ anim: 'none' });
  const ok = M.drawCard(ctx, card, 1080, 1920, 1.5, { alpha: 1 });
  assert.equal(ok, true);
  const names = ctx.calls.map((c) => c.name);
  assert.ok(names.includes('createLinearGradient'), '그라데이션 배경');
  const bg = ctx.calls.find((c) => c.name === 'fillRect' && c.args[2] === 1080 && c.args[3] === 1920);
  assert.ok(bg, '화면 전체 배경 채우기');
  const texts = ctx.calls.filter((c) => c.name === 'fillText').map((c) => c.args[0]);
  assert.ok(texts.join('|').includes('여름의 끝'), `제목이 그려진다: ${texts}`);
  assert.ok(texts.join('|').includes('3일간의'), `부제가 그려진다: ${texts}`);
  assert.ok(texts.join('|').includes('XYNX STUDIO') || texts.join('').includes('X'), '키커가 그려진다');
});

test('E2. 알파·페이드 — 타이밍에 따라 달라진다', () => {
  const card = cardOf({ anim: 'fadeUp', intro: 1 });
  const a = fakeCtx(1080, 1920);
  M.drawCard(a, card, 1080, 1920, 0.05, { alpha: 1 });
  const b = fakeCtx(1080, 1920);
  M.drawCard(b, card, 1080, 1920, 1.2, { alpha: 1 });
  const textAlpha = (ctx) => {
    const call = ctx.calls.find((c) => c.name === 'fillText' && c.args[0] === '여름의 끝');
    return call ? call.alpha : null;
  };
  assert.ok(textAlpha(a) !== null && textAlpha(b) !== null);
  assert.ok(textAlpha(a) < textAlpha(b), `시작 ${textAlpha(a)} < 끝 ${textAlpha(b)}`);
  const faded = fakeCtx(1080, 1920);
  M.drawCard(faded, card, 1080, 1920, 1.2, { alpha: 0 });
  assert.equal(faded.calls.length, 0, '알파 0 이면 아무것도 그리지 않는다');
});

test('E3. 타이핑 — 시간에 따라 글자가 늘어난다', () => {
  const card = cardOf({ anim: 'typewriter', intro: 1, title: '가나다라마바사' });
  const seen = [];
  for (const t of [0.15, 0.5, 0.95]) {
    const ctx = fakeCtx(1080, 1920);
    M.drawCard(ctx, card, 1080, 1920, t, { alpha: 1 });
    const title = ctx.calls.filter((c) => c.name === 'fillText').map((c) => c.args[0]).join('');
    seen.push(Array.from(title.replace(/[▌]/g, '')).length);
  }
  assert.ok(seen[0] < seen[1] && seen[1] < seen[2], `글자가 늘어난다: ${seen}`);
  assert.ok(seen[2] > 5, `끝나면 거의 다 보인다: ${seen}`);
});

test('F. 모션 카드 + 디졸브 — 길이 불변·경계 유지', () => {
  const p = S.createProject();
  const card = S.normalizeClip({ kind: 'motion', end: 3, motion: { title: '오프닝' },
    transition: { type: 'dissolve', duration: 0.4 } });
  const clip = S.normalizeClip({ kind: 'video', mediaId: 'm1', start: 0, end: 4, sourceDuration: 10 });
  p.clips.push(card, clip);
  const tl = S.timeline(p);
  assert.equal(tl.total.toFixed(3), '7.000');
  assert.equal(tl.items[1].outStart.toFixed(3), '3.000');
  assert.equal(tl.items[1].tdIn.toFixed(2), '0.40');
  const mid = S.mapOutputTime(p, 3.0);
  assert.ok(mid.transition, '경계에 전환 정보가 있다');
  assert.equal(mid.transition.type, 'dissolve');
  assert.equal(mid.transition.fromClip.kind, 'motion');
  assert.equal(mid.transition.toClip.id, clip.id);
  const inside = S.mapOutputTime(p, 1.2);
  assert.equal(inside.clip.kind, 'motion');
  assert.ok(Math.abs(inside.local - 1.2) < 1e-6);
});

/* ---------- Motion.md ---------- */
function sampleProject() {
  const p = S.createProject();
  p.aspect = '9:16';
  const card1 = S.normalizeClip({
    kind: 'motion', end: 3,
    motion: { layout: 'title', eyebrow: 'XYNX STUDIO', title: '여름의 끝', subtitle: '3일간의 기록', anim: 'fadeUp', intro: 0.7 },
    transition: { type: 'fade', duration: 0.3 },
  });
  const clip = S.normalizeClip({
    kind: 'video', mediaId: 'media_1', name: 'beach.mp4', width: 1280, height: 720,
    start: 1.5, end: 6.5, sourceDuration: 12,
    transition: { type: 'dissolve', duration: 0.4 },
  });
  const card2 = S.normalizeClip({
    kind: 'motion', end: 2.5,
    motion: { layout: 'cta', eyebrow: '지금 확인', title: '구독과 좋아요', subtitle: '매주 새 영상',
      accent: '#00E0A4', anim: 'zoomIn', intro: 0.6, bg: 'solid' },
  });
  p.clips.push(card1, clip, card2);
  p.subtitles.push(S.normalizeSubtitle({ start: 0.2, end: 2.8, text: '첫 번째 자막' }, p));
  S.syncTracks(p);
  return p;
}

const LIBRARY = [
  { id: 'lib_beach', name: 'beach.mp4', kind: 'video', duration: 12, width: 1280, height: 720 },
  { id: 'lib_photo', name: 'photo.png', kind: 'image', duration: 0, width: 1080, height: 1350 },
];

test('G1. 내보내기 — Motion.md 구조 (브랜드·샷 표·자막)', () => {
  const p = sampleProject();
  const md = M.exportMarkdown(p, { title: '여름 브이로그' });
  assert.ok(md.startsWith('# Motion.md — 여름 브이로그'), md.split('\n')[0]);
  assert.ok(/- Aspect: 9:16 · 1080×1920 · 30fps/.test(md), '비율·해상도·fps');
  assert.ok(/## Brand & assets/.test(md));
  assert.ok(/## Story & timing/.test(md));
  assert.ok(/\| Time \| Purpose \| Picture & copy \| Transition \|/.test(md));
  assert.ok(/\[card\]/.test(md) && /「여름의 끝」/.test(md) && /『3일간의 기록』/.test(md), '카드 문구');
  assert.ok(/\[clip\] beach.mp4 · 1\.5–6\.5s · 1×/.test(md), '클립 소스 구간');
  assert.ok(/fade 0\.3s/.test(md), '페이드 전환');
  assert.ok(/dissolve 0\.4s/.test(md), '디졸브 전환');
  assert.ok(/accent=#00E0A4/.test(md), '브랜드와 다른 카드 색은 행에 적는다');
  assert.ok(/## Captions/.test(md) && /첫 번째 자막/.test(md));
  assert.ok(/## Media & sound/.test(md) && /beach\.mp4/.test(md));
});

test('G2. 왕복 — 내보낸 문서로 같은 타임라인을 다시 만든다', () => {
  const p = sampleProject();
  const md = M.exportMarkdown(p, { title: '여름 브이로그' });
  const doc = M.parseMarkdown(md);
  assert.equal(doc.warnings.length, 0, JSON.stringify(doc.warnings));
  assert.equal(doc.shots.length, 3);
  assert.equal(doc.captions.length, 1);
  const built = M.docToTimeline(doc, { library: LIBRARY });
  assert.equal(built.warnings.length, 0, JSON.stringify(built.warnings));
  assert.equal(built.clips.length, 3);
  const [c1, c2, c3] = built.clips;
  assert.equal(c1.kind, 'motion');
  assert.equal(c1.end, 3);
  assert.equal(c1.motion.title, '여름의 끝');
  assert.equal(c1.motion.subtitle, '3일간의 기록');
  assert.equal(c1.motion.eyebrow, 'XYNX STUDIO');
  assert.equal(c1.motion.anim, 'fadeUp');
  assert.equal(c1.motion.layout, 'title');
  assert.equal(c1.transition.type, 'fade');
  assert.equal(c1.transition.duration, 0.3);
  assert.equal(c2.kind, 'video');
  assert.equal(c2.mediaId, 'lib_beach');
  assert.equal(c2.start, 1.5);
  assert.equal(c2.end, 6.5);
  assert.equal(S.clipDuration(sampleProject().clips[1]), S.clipDuration(S.normalizeClip(c2)));
  assert.equal(c2.transition.type, 'dissolve');
  assert.equal(c3.kind, 'motion');
  assert.equal(c3.motion.layout, 'cta');
  assert.equal(c3.motion.accent, '#00E0A4');
  assert.equal(c3.motion.bg, 'solid');
  assert.equal(c3.motion.anim, 'zoomIn');
  assert.equal(c3.transition.type, 'none', '마지막 클립은 전환 없음');
  assert.equal(built.subtitles.length, 1);
  assert.equal(built.subtitles[0].text, '첫 번째 자막');
  assert.ok(Math.abs(built.subtitles[0].start - 0.2) < 1e-6);
  /* 전체 길이도 같다 */
  const p2 = S.createProject();
  p2.clips = built.clips.map((c) => S.normalizeClip(c));
  const b = S.timeline(p2).total;
  assert.ok(Math.abs(b - S.timeline(p).total) < 1e-6, `길이 ${b} vs ${S.timeline(p).total}`);
});

test('G3. 미디어가 없는 문서 — 건너뛰고 알려 준다', () => {
  const md = [
    '# Motion.md — 테스트',
    '## Story & timing',
    '| Time | Purpose | Picture & copy | Transition |',
    '| --- | --- | --- | --- |',
    '| 0–3s | 클립 | [clip] nowhere.mp4 · 0–3s · 1× | none |',
    '| 3–5s | 카드 | [card] 「남는 카드」 layout=center anim=zoomIn | none |',
  ].join('\n');
  const doc = M.parseMarkdown(md);
  const built = M.docToTimeline(doc, { library: LIBRARY });
  assert.equal(built.clips.length, 1);
  assert.equal(built.clips[0].kind, 'motion');
  assert.equal(built.warnings.length, 1);
  assert.ok(/nowhere\.mp4/.test(built.warnings[0]));
});

test('H1. 파싱 관용 — 시계 표기·다른 구분자·한글 전환', () => {
  const md = [
    '## Story & timing',
    '| Time | Purpose | Picture & copy | Transition |',
    '| --- | --- | --- | --- |',
    '| 00:00.0–00:02.5 | 오프닝 | [card] 「시계 표기」 『부제』 layout=lower anim=slideLeft | 디졸브 0.5s |',
    '| 00:02.5 - 00:06.0s | 본문 | [photo] photo.png · 3s | 와이프 0.6 |',
  ].join('\n');
  const doc = M.parseMarkdown(md);
  assert.equal(doc.shots.length, 2);
  assert.ok(Math.abs(doc.shots[0].end - 2.5) < 1e-6);
  assert.equal(doc.shots[0].card.layout, 'lower');
  assert.equal(doc.shots[0].card.anim, 'slideLeft');
  assert.equal(doc.shots[0].transition.type, 'dissolve');
  assert.equal(doc.shots[1].kind, 'image');
  assert.equal(doc.shots[1].transition.type, 'wipeleft');
  const built = M.docToTimeline(doc, { library: LIBRARY });
  assert.equal(built.clips.length, 2);
  assert.equal(built.clips[1].kind, 'image');
  assert.equal(built.clips[1].mediaId, 'lib_photo');
  assert.ok(Math.abs(built.clips[1].end - 3.5) < 1e-6, '사진은 행의 시간 범위(3.5초)를 쓴다');
});

test('H2. 샷이 없으면 경고를 남긴다', () => {
  const doc = M.parseMarkdown('# Motion.md — 빈 문서\n\n내용 없음');
  assert.equal(doc.shots.length, 0);
  assert.ok(doc.warnings.length >= 1);
});

test('H3. 프리셋 — 카드 추가 버튼이 만드는 명세', () => {
  for (const id of Object.keys(M.PRESETS)) {
    const card = M.cardFromPreset(id, { accent: '#123456' });
    assert.equal(card.accent, '#123456');
    assert.ok(S.MOTION_LAYOUT_IDS.includes(card.layout));
    assert.ok(S.MOTION_ANIM_IDS.includes(card.anim));
  }
  const title = M.cardFromPreset('title');
  assert.equal(title.layout, 'title');
  assert.ok(title.title.length > 0);
  const cta = M.cardFromPreset('cta');
  assert.equal(cta.layout, 'cta');
});
