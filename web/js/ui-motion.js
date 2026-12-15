/* ============================================================
   ui-motion.js — 「모션」 시트 (v63)
     · 모션 그래픽 카드 추가 (오프닝 타이틀 · 핵심 문구 · CTA · 하단 카드 · 단색 카드)
     · 선택한 카드의 인스팩터 (문구 · 레이아웃 · 등장 애니메이션 · 브랜드 색)
     · Motion.md 내보내기(현재 타임라인) · 붙여넣은 Motion.md 로 타임라인 만들기

   카드 그리기·파싱은 SE.motion(web/js/motion.js) 이 맡고, 이 파일은 화면과 적용만 한다.
   ui.js 가 시트 라우팅에서 SE.motionUi 를 부른다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});
  const S = SE.state;

  let mdDraft = '';
  let stickerColor = '#FFD34E';  /* v69 — 스티커 색·글자 (시트를 다시 그려도 유지) */
  let stickerText = '';
  let stickerBusy = false;       /* 시트를 다시 그려도 붙여넣은 문서가 사라지지 않게 */

  function $(id) { return global.document ? global.document.getElementById(id) : null; }
  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function ui() { return SE.ui || {}; }
  function app() { return (SE.ui && SE.ui.app) || {}; }
  function project() { return app().project || null; }
  function toast(msg, kind, ms) { if (ui().toast) ui().toast(msg, kind, ms || 2200); else if (global.console) global.console.log(msg); }
  function commit() { if (ui().commit) ui().commit(); }
  function redraw() { if (ui().drawPreview) ui().drawPreview(); }

  function num(v, def) {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return Number.isFinite(n) ? n : def;
  }

  /* ---------------------------------------------------------------- 카드 추가 */
  function insertIndexAt(t) {
    const p = project();
    const tl = S.timeline(p);
    for (const it of tl.items) if (t < it.outEnd - 1e-4) return it.index;
    return tl.items.length;
  }

  /* presetId: title · hook · cta · quote · color
     opts: { duration, motion(부분 덮어쓰기), transition, at } */
  function insert(presetId, opts) {
    opts = opts || {};
    const p = project();
    if (!p) return null;
    const card = SE.motion.cardFromPreset(presetId, opts.motion || {});
    const dur = Math.max(1, Math.min(20, num(opts.duration, presetId === 'cta' ? 3 : 3)));
    const atRaw = opts.at === undefined ? app().player.currentTime() : num(opts.at, 0);
    const idx = insertIndexAt(atRaw);
    /* v64 — 카드는 '그 장면이 시작하는 경계'에 끼워 넣고, 뒤 클립을 카드 길이만큼 민다 */
    const tl0 = S.timeline(p).items;
    const at = idx < tl0.length ? tl0[idx].outStart : S.v1Tail(p);
    const name = (card.title || SE.motion.LAYOUT_LABEL[card.layout] || '모션 카드').replace(/\n/g, ' ').slice(0, 40);
    if (SE.history) SE.history.before('모션 카드 추가');
    const clip = S.normalizeClip({
      kind: 'motion', name, start: 0, end: dur, speed: 1, volume: 0, muted: true,
      motion: card,
      transition: { type: 'none', duration: S.DEFAULT_TRANSITION.duration },
    });
    clip.tlStart = S.round(at, 3);
    const clipsArr = p.clips;
    for (let k = idx; k < clipsArr.length; k++) {
      if (clipsArr[k]) clipsArr[k].tlStart = S.round(S.num(clipsArr[k].tlStart, at) + dur, 3);
    }
    clipsArr.splice(idx, 0, clip);
    /* 카드 → 다음 장면은 기본으로 페이드 (경계 중심·길이 불변 규칙 그대로) */
    const next = p.clips[idx + 1];
    if (next && opts.transition !== null) {
      const tr = next.transition || { type: 'none', duration: S.DEFAULT_TRANSITION.duration };
      if (tr.type === 'none' && opts.transition !== 'none') {
        clip.transition = S.normalizeTransition({ type: opts.transition || 'fade', duration: 0.3 });
      }
    }
    app().selection = { kind: 'clip', id: clip.id };
    const t0 = S.clipStart(p, clip.id);
    if (app().player) app().player.seek(t0 + Math.min(0.2, dur / 3));
    commit();
    if (ui().refreshToolbar) ui().refreshToolbar();
    toast('모션 카드를 넣었습니다 — ' + (idx + 1) + '번째 장면', 'ok', 2200);
    return clip;
  }

  /* ---------------------------------------------------------------- 인스팩터 (선택한 카드) */
  function renderClipSheet(c, isLayer, idx) {
    const body = $('sheetBody');
    if (!body) return;
    const m = S.motionOf(c) || S.normalizeMotion(null);
    const title = $('sheetTitle');
    if (title) title.textContent = `모션 카드 · ${SE.motion.LAYOUT_LABEL[m.layout] || m.layout}`;
    const colorRow = (id, label, val) => `
      <label class="field"><span>${esc(label)}</span>
        <input type="color" id="${id}" value="${esc(val).toLowerCase()}"></label>`;

    body.innerHTML = `
      <div class="sheet-note">${esc(c.name || '모션 카드')} · 타임라인 <b>${S.clipDuration(c).toFixed(2)}초</b>
        ${isLayer ? '' : `<br>V1 ${idx + 1}번째 장면`} · 미디어 없이 배경·글자로 그리는 장면입니다</div>

      <div class="section" id="sec-motion-text">
        <p class="section-title">문구</p>
        <label class="field"><span>키커 (작은 윗줄)</span>
          <input type="text" id="mvEyebrow" value="${esc(m.eyebrow)}" maxlength="60" placeholder="XYNX STUDIO"></label>
        <label class="field"><span>제목</span>
          <textarea id="mvTitle" rows="2" maxlength="240" placeholder="여름의 끝">${esc(m.title)}</textarea></label>
        <label class="field"><span>부제 · 버튼 문구</span>
          <input type="text" id="mvSub" value="${esc(m.subtitle)}" maxlength="240" placeholder="3일간의 기록"></label>
        <p class="hint">줄바꿈은 그대로 나옵니다. 화면 폭의 82%를 넘으면 자동으로 줄바꿈됩니다(프리뷰·FFmpeg 동일).</p>
      </div>

      ${SE.templates ? `<div class="section" id="sec-motion-tpl">
        <p class="section-title">템플릿 적용 — 문구는 그대로</p>
        <div class="chip-row">
          ${SE.templates.TEXT_TEMPLATES.map(t => `<button class="chip-btn" data-mvtpl="${t.id}" type="button">${esc(t.label)}</button>`).join('')}
        </div>
      </div>` : ''}

      <div class="section" id="sec-motion-style">
        <p class="section-title">레이아웃</p>
        <div class="chip-row">
          ${S.MOTION_LAYOUTS.map(l => `<button class="chip-btn${m.layout === l.id ? ' sel' : ''}" data-mvlayout="${l.id}" type="button" title="${esc(l.note)}">${esc(l.label)}</button>`).join('')}
        </div>
        <p class="section-title" style="margin-top:12px">등장 애니메이션</p>
        <div class="chip-row">
          ${S.MOTION_ANIMS.map(a => `<button class="chip-btn${m.anim === a.id ? ' sel' : ''}" data-mvanim="${a.id}" type="button">${esc(a.label)}</button>`).join('')}
        </div>
        <div class="grid2" style="margin-top:10px">
          <label class="field"><span>길이 <b id="mvDurVal">${S.clipDuration(c).toFixed(1)}</b>초</span>
            <input type="range" id="mvDur" min="1" max="15" step="0.1" value="${S.clipDuration(c).toFixed(1)}"></label>
          <label class="field"><span>등장 <b id="mvIntroVal">${m.intro.toFixed(1)}</b>초</span>
            <input type="range" id="mvIntro" min="0.1" max="2" step="0.1" value="${m.intro}"></label>
        </div>
        <div class="row wrap" style="margin-top:8px">
          <button class="btn ghost small" id="btnMvAlign" type="button">정렬: ${m.align === 'left' ? '왼쪽' : '가운데'}</button>
          <button class="btn ghost small" id="btnMvPattern" type="button">격자: ${m.pattern === 'grid' ? '켬' : '끔'}</button>
        </div>
      </div>

      <div class="section" id="sec-motion-color">
        <p class="section-title">배경 · 브랜드 색</p>
        <div class="chip-row">
          <button class="chip-btn${m.bg === 'gradient' ? ' sel' : ''}" data-mvbg="gradient" type="button">그라데이션</button>
          <button class="chip-btn${m.bg === 'solid' ? ' sel' : ''}" data-mvbg="solid" type="button">단색</button>
        </div>
        <div class="grid2" style="margin-top:10px">
          ${colorRow('mvBg', '배경', m.bgColor)}
          ${colorRow('mvBg2', '배경 2', m.bgColor2)}
          ${colorRow('mvAccent', '포인트', m.accent)}
          ${colorRow('mvText', '제목 색', m.textColor)}
          ${colorRow('mvSubColor', '부제 색', m.subColor)}
        </div>
        <div class="field">
          <div class="field-head"><label for="mvAngle">그라데이션 각도</label><output id="mvAngleVal">${m.angle}°</output></div>
          <input type="range" id="mvAngle" min="0" max="359" step="1" value="${m.angle}">
        </div>
        <div class="row wrap">
          <button class="btn ghost tiny" id="btnMvBrand" type="button">이 색을 프로젝트 브랜드로</button>
          <span class="spacer"></span>
          <button class="btn ghost tiny" id="btnMvToMd" type="button">Motion.md 로 내보내기</button>
        </div>
      </div>

      <div class="section">
        <p class="section-title">장면</p>
        <div class="row wrap">
          <button class="btn small" id="btnMvTransition" type="button">다음 장면 전환 편집</button>
          <button class="btn ghost small" id="btnMvDup" type="button">복제</button>
          <span class="spacer"></span>
          <button class="btn ghost small" id="btnMvDel" type="button">삭제</button>
        </div>
      </div>
    `;

    const apply = (label, fn, rerender) => {
      if (SE.history) SE.history.before(label);
      fn();
      commit();
      if (rerender) renderClipSheet(c, isLayer, (project().clips || []).indexOf(c));
    };
    /* 슬라이더: 끄는 동안 한 단계로 묶는다 (ui.js liveRange 와 같은 규칙) */
    const liveSlider = (el, label, applyValue, onInput) => {
      if (!el) return;
      const begin = () => { if (SE.history) SE.history.begin(label); };
      el.addEventListener('focus', begin, { once: true });
      el.addEventListener('pointerdown', begin);
      el.addEventListener('input', () => { applyValue(num(el.value, 0)); if (onInput) onInput(); redraw(); });
      el.addEventListener('change', () => {
        if (SE.history) SE.history.end();
        applyValue(num(el.value, 0));
        commit();
      });
    };

    const bindText = (id, key) => {
      const el = $(id);
      if (!el) return;
      /* 입력을 시작할 때 한 번만 기록한다 — 입력 중 프리뷰는 바로 따라오고 Undo 는 한 단계 */
      el.addEventListener('focus', () => { if (SE.history) SE.history.begin('카드 문구'); }, { once: true });
      el.addEventListener('input', () => {
        const mo = S.motionOf(c);
        mo[key] = el.value;
        redraw();
      });
      el.addEventListener('change', () => {
        const mo = S.motionOf(c);
        mo[key] = el.value;
        if (key === 'title') {
          const auto = /^(모션 카드|[A-Za-z ]*card)$/i.test(String(c.name || '')) || !c.name;
          if (auto) c.name = el.value.replace(/\n/g, ' ').slice(0, 40) || c.name;
        }
        if (SE.history) { SE.history.end(); }
        commit();
        renderClipSheet(c, isLayer, (project().clips || []).indexOf(c));
      });
    };
    bindText('mvEyebrow', 'eyebrow');
    bindText('mvTitle', 'title');
    bindText('mvSub', 'subtitle');

    body.querySelectorAll('[data-mvlayout]').forEach(btn => btn.addEventListener('click', () => {
      apply('카드 레이아웃', () => {
        const mo = S.motionOf(c);
        const was = mo.layout;
        mo.layout = btn.dataset.mvlayout;
        /* 하단 카드로 바꾸면 왼쪽 정렬이 자연스럽고, 벗어나면 다시 가운데로 */
        if (mo.layout === 'lower') mo.align = 'left';
        else if (was === 'lower' && mo.align === 'left') mo.align = 'center';
      }, true);
    }));
    body.querySelectorAll('[data-mvtpl]').forEach(btn => btn.addEventListener('click', () => {
      apply('텍스트 템플릿', () => {
        const mo = S.motionOf(c);
        Object.assign(mo, SE.templates.applyTemplate(mo, btn.dataset.mvtpl, { keepText: true }));
      }, true);
    }));
    body.querySelectorAll('[data-mvanim]').forEach(btn => btn.addEventListener('click', () => {
      apply('카드 애니메이션', () => { const mo = S.motionOf(c); mo.anim = btn.dataset.mvanim; }, true);
    }));
    body.querySelectorAll('[data-mvbg]').forEach(btn => btn.addEventListener('click', () => {
      apply('카드 배경', () => { const mo = S.motionOf(c); mo.bg = btn.dataset.mvbg; }, true);
    }));

    const liveColor = (id, key) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('focus', () => { if (SE.history) SE.history.begin('카드 색'); }, { once: true });
      el.addEventListener('input', () => { const mo = S.motionOf(c); mo[key] = el.value.toUpperCase(); redraw(); });
      el.addEventListener('change', () => {
        const mo = S.motionOf(c);
        mo[key] = el.value.toUpperCase();
        if (SE.history) SE.history.end();
        commit();
      });
    };
    liveColor('mvBg', 'bgColor');
    liveColor('mvBg2', 'bgColor2');
    liveColor('mvAccent', 'accent');
    liveColor('mvText', 'textColor');
    liveColor('mvSubColor', 'subColor');

    liveSlider($('mvAngle'), '그라데이션 각도', (v) => { S.motionOf(c).angle = v; },
      () => { if ($('mvAngleVal')) $('mvAngleVal').textContent = Math.round(S.motionOf(c).angle) + '°'; });
    liveSlider($('mvDur'), '카드 길이', (v) => {
      c.start = 0;
      c.end = Math.max(S.CLIP_MIN, v || 3);
    }, () => { if ($('mvDurVal')) $('mvDurVal').textContent = S.clipDuration(c).toFixed(1); });
    liveSlider($('mvIntro'), '등장 시간', (v) => { S.motionOf(c).intro = Math.max(0.1, v || 0.7); },
      () => { if ($('mvIntroVal')) $('mvIntroVal').textContent = S.motionOf(c).intro.toFixed(1); });
    if ($('btnMvAlign')) $('btnMvAlign').addEventListener('click', () => {
      apply('카드 정렬', () => { const mo = S.motionOf(c); mo.align = mo.align === 'left' ? 'center' : 'left'; }, true);
    });
    if ($('btnMvPattern')) $('btnMvPattern').addEventListener('click', () => {
      apply('카드 격자', () => { const mo = S.motionOf(c); mo.pattern = mo.pattern === 'grid' ? 'none' : 'grid'; }, true);
    });
    if ($('btnMvBrand')) $('btnMvBrand').addEventListener('click', () => {
      apply('브랜드 색', () => {
        const mo = S.motionOf(c);
        setBrand({ accent: mo.accent, bgColor: mo.bgColor, bgColor2: mo.bgColor2, subColor: mo.subColor });
      }, false);
      toast('이 카드의 색을 프로젝트 브랜드로 저장했습니다', 'ok', 2000);
    });
    if ($('btnMvToMd')) $('btnMvToMd').addEventListener('click', () => openSheet('motion'));
    if ($('btnMvTransition')) $('btnMvTransition').addEventListener('click', () => {
      const i = (project().clips || []).indexOf(c);
      if (ui().openTransitionSheet) ui().openTransitionSheet(i);
    });
    if ($('btnMvDup') && ui().duplicateClip) $('btnMvDup').addEventListener('click', () => {
      ui().duplicateClip();
      if (ui().closeSheet) ui().closeSheet();
    });
    if ($('btnMvDel') && ui().deleteSelection) $('btnMvDel').addEventListener('click', () => {
      ui().deleteSelection();
      if (ui().closeSheet) ui().closeSheet();
    });
  }

  /* ---------------------------------------------------------------- 프로젝트 브랜드 색 */
  function setBrand(brand) {
    const p = project();
    if (!p || !brand) return;
    p.brand = {
      accent: brand.accent, bgColor: brand.bgColor, bgColor2: brand.bgColor2, subColor: brand.subColor,
    };
  }
  function brandColors() {
    const p = project();
    const b = (p && p.brand) || {};
    const first = ((p && p.clips) || []).find(c => c && c.kind === 'motion');
    const base = first ? S.normalizeMotion(first.motion) : S.DEFAULT_MOTION;
    return {
      accent: b.accent || base.accent,
      bgColor: b.bgColor || base.bgColor,
      bgColor2: b.bgColor2 || base.bgColor2,
      subColor: b.subColor || base.subColor,
      textColor: base.textColor,
    };
  }

  /* ---------------------------------------------------------------- Motion.md */
  function markdown() {
    const p = project();
    if (!p) return '';
    return SE.motion.exportMarkdown(p, { title: projectTitle(p) });
  }
  function projectTitle(p) {
    if (p && p.title) return p.title;
    const first = ((p && p.clips) || []).find(c => c && c.name);
    return (first && first.name) || 'Untitled';
  }

  function download(text) {
    const d = global.document;
    if (!d) return;
    const name = (projectTitle(project()).replace(/[\\/:*?"<>|]/g, '_') || 'motion') + '.motion.md';
    const blob = new global.Blob([text], { type: 'text/markdown;charset=utf-8' });
    const a = d.createElement('a');
    a.href = global.URL.createObjectURL(blob);
    a.download = name;
    a.rel = 'noopener';
    d.body.appendChild(a);
    a.click();
    global.setTimeout(() => {
      try { global.URL.revokeObjectURL(a.href); } catch (e) { /* ignore */ }
      a.remove();
    }, 1500);
  }

  async function copy(text) {
    if (global.navigator && global.navigator.clipboard && global.navigator.clipboard.writeText) {
      try { await global.navigator.clipboard.writeText(text); return true; } catch (e) { /* 아래 폴백 */ }
    }
    const d = global.document;
    if (!d) return false;
    const ta = d.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0';
    d.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = d.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
  }

  /* 붙여넣은 Motion.md → 타임라인 (V1 샷 + S1 자막). 성공하면 요약을 돌려준다. */
  function apply(text) {
    const p = project();
    if (!p) return { ok: false, error: '프로젝트가 없습니다.' };
    const doc = SE.motion.parseMarkdown(text);
    if (!doc.shots.length) {
      return { ok: false, error: (doc.warnings && doc.warnings[0]) || '샷 표를 찾지 못했습니다.', warnings: doc.warnings };
    }
    const library = (SE.library && SE.library.list ? SE.library.list() : []).map(it => ({
      id: it.id, name: it.name, kind: it.kind, duration: it.duration, width: it.width, height: it.height,
    }));
    const built = SE.motion.docToTimeline(doc, { library });
    if (!built.clips.length) {
      return { ok: false, error: '만들 수 있는 장면이 없습니다 (미디어 이름을 확인하세요).', warnings: built.warnings };
    }
    if (SE.history) SE.history.before('Motion.md 적용');
    p.clips = built.clips;
    if (built.brand) setBrand(built.brand);
    const total = S.duration(p);
    p.subtitles = built.subtitles.map((s) => S.normalizeSubtitle(s, p));
    S.fitSubtitles(p);
    if (app().player) app().player.seek(0);
    commit();
    if (ui().refreshToolbar) ui().refreshToolbar();
    return {
      ok: true, clips: built.clips.length, cards: built.clips.filter(c => c.kind === 'motion').length,
      captions: built.subtitles.length, warnings: built.warnings, duration: total, title: built.title,
    };
  }

  /* ---------------------------------------------------------------- 시트 */
  const OPEN = { sheet: false };

  function openSheet(kind) {
    if (ui().openSheet) ui().openSheet(kind || 'motion');
  }

  function renderSheet() {
    const body = $('sheetBody');
    if (!body) return;
    const title = $('sheetTitle');
    if (title) title.textContent = '모션 카드 · Motion.md';
    const p = project();
    const cards = ((p && p.clips) || []).filter(c => c && c.kind === 'motion');
    const sel = app().selection || {};
    const selClip = sel.kind === 'clip' ? (p && (p.clips || []).find(c => c.id === sel.id)) : null;
    const brand = brandColors();

    body.innerHTML = `
      <div class="sheet-note">배경과 글자만으로 만드는 장면(오프닝 타이틀·핵심 문구·CTA)과,
        <b>Motion.md</b> 샷 명세로 타임라인을 내보내고 다시 만드는 도구입니다.</div>

      <div class="section" id="sec-mv-add">
        <p class="section-title">카드 추가 — 지금 플레이헤드 자리</p>
        <div class="row wrap">
          <button class="btn small" data-mvpreset="title" type="button">오프닝 타이틀</button>
          <button class="btn ghost small" data-mvpreset="hook" type="button">핵심 문구</button>
          <button class="btn ghost small" data-mvpreset="cta" type="button">CTA 엔드카드</button>
          <button class="btn ghost small" data-mvpreset="quote" type="button">하단 카드</button>
          <button class="btn ghost small" data-mvpreset="color" type="button">단색 카드</button>
        </div>
        <p class="hint">플레이헤드가 걸친 장면 <b>앞</b>에 들어가고, 그 장면으로는 페이드(0.3초)가 걸립니다.
          넣은 뒤 카드를 고르면 문구·색·애니메이션을 바로 고칠 수 있습니다.</p>
        <div class="row wrap" style="margin-top:8px">
          <span class="hint">브랜드 색</span>
          <span class="chip subtle">${esc(brand.accent)}</span>
          <span class="chip subtle">${esc(brand.bgColor)}</span>
          <span class="chip subtle">${esc(brand.bgColor2)}</span>
          <span class="spacer"></span>
          <span class="hint">카드 ${cards.length}개</span>
        </div>
        ${selClip && selClip.kind === 'motion' ? `<div class="row wrap" style="margin-top:8px">
          <button class="btn ghost tiny" id="btnMvEditSel" type="button">선택한 카드 편집</button></div>` : ''}
      </div>

      ${SE.templates ? `<div class="section" id="sec-mv-tpl">
        <p class="section-title">텍스트 템플릿 — 지금 플레이헤드 자리</p>
        <div class="tpl-grid">
          ${SE.templates.TEXT_TEMPLATES.map(t => {
            const m = t.motion;
            const bg = m.bg === 'gradient' ? `linear-gradient(${m.angle || 160}deg, ${m.bgColor}, ${m.bgColor2})` : m.bgColor;
            return `<button class="tpl-card" data-mvtplnew="${t.id}" type="button" style="background:${esc(bg)};color:${esc(m.textColor)}">
              <i style="background:${esc(m.accent)}"></i><b>${esc(String(m.title).split('\n')[0])}</b><span>${esc(t.label)}</span></button>`;
          }).join('')}
        </div>
        <p class="hint">색·글꼴 배치·등장 애니메이션이 짜인 카드입니다. 넣은 뒤 문구를 고치고, 다른 템플릿의 모양만 바꿔 입힐 수도 있습니다.</p>
      </div>

      <div class="section" id="sec-mv-sticker">
        <p class="section-title">스티커 — 영상 위에 얹기</p>
        <div class="row wrap">
          ${SE.templates.STICKER_COLORS.map(col => `<button class="swatch${col === stickerColor ? ' sel' : ''}" data-stkcolor="${col}" type="button" aria-label="색 ${col}" style="background:${col}"></button>`).join('')}
          <input type="text" id="stkText" value="${esc(stickerText)}" maxlength="8" placeholder="글자 (말풍선·배지·라벨)" style="flex:1;min-width:120px">
        </div>
        <div class="stk-grid">
          ${SE.templates.STICKERS.map(st => `<button class="stk-btn" data-sticker="${st.id}" type="button" title="${esc(st.label)}"><img alt="${esc(st.label)}" src="${SE.templates.previewUrl(st.id, { color: stickerColor, text: stickerText })}"></button>`).join('')}
        </div>
        <p class="hint">투명 배경 PNG 로 보관함에 넣고 플레이헤드에서 3초짜리 오버레이로 얹습니다. 위치·크기·키프레임은 오버레이 시트에서 바꿉니다.</p>
      </div>` : ''}

      <div class="section" id="sec-mv-md">
        <p class="section-title">Motion.md</p>
        <div class="row wrap">
          <button class="btn small" id="btnMvExport" type="button">타임라인 → Motion.md</button>
          <button class="btn ghost small" id="btnMvCopy" type="button">복사</button>
          <button class="btn ghost small" id="btnMvSave" type="button">파일로 저장</button>
        </div>
        <label class="field" style="margin-top:10px"><span>문서 (붙여넣기 · 내보낸 문서를 그대로 다시 넣을 수 있습니다)</span>
          <textarea id="mvMd" rows="10" spellcheck="false" placeholder="# Motion.md — 제목

## Story & timing

| Time | Purpose | Picture & copy | Transition |
| --- | --- | --- | --- |
| 0–3s | 오프닝 | [card] 「여름의 끝」 『3일간의 기록』 · layout=title · anim=fadeUp | fade 0.3s |
| 3–8s | 클립 | [clip] 내영상.mp4 · 0–5s · 1× | none |">${esc(mdDraft)}</textarea></label>
        <div class="row wrap" style="margin-top:8px">
          <button class="btn primary small" id="btnMvApply" type="button">이 문서로 타임라인 만들기</button>
          <span class="spacer"></span>
          <button class="btn ghost tiny" id="btnMvClear" type="button">지우기</button>
        </div>
        <p class="hint">적용하면 <b>V1 장면과 S1 자막이 이 문서의 샷으로 바뀝니다</b>(BGM·다른 트랙은 그대로).
          [clip] 의 파일 이름이 보관함의 미디어와 같아야 하며, 없으면 그 샷은 건너뛰고 알려 줍니다. 실수는 Ctrl+Z 한 번으로 되돌립니다.</p>
      </div>
    `;

    const mdEl = $('mvMd');
    if (mdEl) mdEl.addEventListener('input', () => { mdDraft = mdEl.value; });

    body.querySelectorAll('[data-mvtplnew]').forEach(btn => btn.addEventListener('click', () => {
      const t = SE.templates.textTemplate(btn.dataset.mvtplnew);
      if (!t) return;
      const presetFor = { title: 'title', center: 'hook', cta: 'cta', lower: 'quote', color: 'color' };
      const clip = insert(presetFor[t.motion.layout] || 'title', { motion: SE.templates.templateMotion(t.id) });
      if (clip && ui().openClipSheet) ui().openClipSheet(clip.id);
    }));
    body.querySelectorAll('[data-stkcolor]').forEach(btn => btn.addEventListener('click', () => {
      stickerColor = btn.dataset.stkcolor;
      renderSheet();
    }));
    const stkText = $('stkText');
    if (stkText) stkText.addEventListener('change', () => { stickerText = stkText.value.slice(0, 8); renderSheet(); });
    body.querySelectorAll('[data-sticker]').forEach(btn => btn.addEventListener('click', async () => {
      if (stickerBusy || !ui().addPipFiles) return;
      if (stkText) stickerText = stkText.value.slice(0, 8);
      stickerBusy = true;
      try {
        const file = await SE.templates.rasterize(btn.dataset.sticker, { color: stickerColor, text: stickerText }, 512);
        const n = await ui().addPipFiles([file]);
        if (n && ui().openPipSheet) ui().openPipSheet(app().selection.id);
      } catch (err) {
        toast('스티커를 얹지 못했습니다: ' + ((err && err.message) || err), 'err', 4200);
      } finally {
        stickerBusy = false;
      }
    }));
    body.querySelectorAll('[data-mvpreset]').forEach(btn => btn.addEventListener('click', () => {
      const clip = insert(btn.dataset.mvpreset, { motion: brandPatch(brand) });
      if (clip && ui().openClipSheet) ui().openClipSheet(clip.id);
    }));
    if ($('btnMvEditSel')) $('btnMvEditSel').addEventListener('click', () => {
      if (ui().openClipSheet) ui().openClipSheet(selClip.id);
    });
    if ($('btnMvExport')) $('btnMvExport').addEventListener('click', () => {
      mdDraft = markdown();
      if (mdEl) mdEl.value = mdDraft;
      toast('현재 타임라인을 Motion.md 로 만들었습니다', 'ok', 2000);
    });
    if ($('btnMvCopy')) $('btnMvCopy').addEventListener('click', async () => {
      if (!mdDraft) { mdDraft = markdown(); if (mdEl) mdEl.value = mdDraft; }
      const ok = await copy(mdDraft);
      toast(ok ? 'Motion.md 를 복사했습니다' : '복사하지 못했습니다 — 문서를 직접 선택해 복사하세요', ok ? 'ok' : 'err', 2400);
    });
    if ($('btnMvSave')) $('btnMvSave').addEventListener('click', () => {
      if (!mdDraft) { mdDraft = markdown(); if (mdEl) mdEl.value = mdDraft; }
      download(mdDraft);
    });
    if ($('btnMvClear')) $('btnMvClear').addEventListener('click', () => {
      mdDraft = '';
      if (mdEl) mdEl.value = '';
    });
    if ($('btnMvApply')) $('btnMvApply').addEventListener('click', () => {
      const text = (mdEl && mdEl.value) || mdDraft;
      mdDraft = text;
      const res = apply(text);
      if (!res.ok) { toast(res.error || '적용하지 못했습니다', 'err', 4200); return; }
      const warn = (res.warnings || []).length ? ` · 건너뜀 ${res.warnings.length}` : '';
      toast(`Motion.md 적용 — 장면 ${res.clips}개(카드 ${res.cards}) · 자막 ${res.captions}개 · ${res.duration.toFixed(1)}초${warn}`, 'ok', 4200);
      renderSheet();
    });
  }

  /* 브랜드 색을 새 카드에 입힌다 (브랜드가 있을 때만) */
  function brandPatch(brand) {
    const p = project();
    if (!p || !p.brand) return {};
    return {
      accent: brand.accent, bgColor: brand.bgColor, bgColor2: brand.bgColor2, subColor: brand.subColor,
    };
  }

  SE.motionUi = {
    insert, apply, markdown, renderSheet, renderClipSheet, openSheet, setBrand, brandColors,
    get draft() { return mdDraft; },
    set draft(v) { mdDraft = String(v || ''); },
    state: OPEN,
  };
})(typeof window !== 'undefined' ? window : globalThis);
