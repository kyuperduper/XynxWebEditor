/* ============================================================
   ui-import.js — 미디어 가져오기 · 순서 지정 대기열 · 누락 파일 다시 연결 · 샘플 시작

   ui.js 에서 옮겨 온 '변경이 잦은' 가져오기 화면이다.
     · 파일을 고르면 대기열에 쌓고, 탭한 순서(1→2→3)대로 타임라인에 넣는다
     · 프로젝트를 열었는데 원본이 없으면, V1·V2·PIP·A2·BGM 의 누락 목록을 보여 주고
       파일 하나를 고르면 같은 mediaId 로 라이브러리에 올려 모든 참조가 한 번에 연결된다
     · 샘플 3클립으로 바로 시작한다 (첫 화면에서 한 번에 편집 흐름으로 들어가기)
   DOM 요소 id 와 문구는 ui.js 시절 그대로라 기존 E2E 가 계속 돈다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  const SAMPLE_FILES = [
    { url: 'samples/sample-1.mp4', name: '샘플 1.mp4' },
    { url: 'samples/sample-2.mp4', name: '샘플 2.mp4' },
    { url: 'samples/sample-3.mp4', name: '샘플 3.mp4' },
  ];

  function create(ctx) {
    const { $, esc, toast, app, S } = ctx;

    /* ---------------------------------------------------------------- 미디어 불러오기 */
    function openMediaImport(opts) {
      const layer = $('mediaImport');
      if (!layer) { $('fileMedia').click(); return; }
      /* relink: 프로젝트를 열었는데 미디어가 없어서 '골라서 연결' 하려고 열린 경우 —
         순서를 정할 게 아니라 빈 클립에 바로 연결해야 하므로 고르는 즉시 넣는다. */
      staging.relink = !!(opts && opts.relink);
      layer.hidden = false;
      renderStaging();
      const go = layer.querySelector('.mi-card');
      if (go && !isTouchUi() && !staging.entries.length) { try { go.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }
    }
    function closeMediaImport(opts) {
      const layer = $('mediaImport');
      if (layer) layer.hidden = true;
      if (!(opts && opts.keepStaging)) clearStaging({ keep: (opts && opts.keep) || [] });
    }
    function mediaImportOpen() {
      const layer = $('mediaImport');
      return !!(layer && !layer.hidden);
    }
    function isTouchUi() {
      try { return !!(global.matchMedia && global.matchMedia('(hover: none)').matches); } catch (e) { return false; }
    }

    /* ---------------------------------------------------------------- 순서 지정 대기열 */
    const staging = { entries: [], order: [], seq: 0, loading: 0, relink: false };

    function stagingKeys() { return staging.entries.map(e => e.key); }
    function stagingEntry(key) { return staging.entries.find(e => e.key === key) || null; }
    function stagingPicked() {
      const keys = SE.importOrder
        ? SE.importOrder.orderedKeys(staging.order, stagingKeys())
        : staging.order.filter(k => stagingEntry(k));
      return keys.map(stagingEntry).filter(Boolean);
    }

    function stagingDur(sec) {
      const d = Number(sec) || 0;
      if (d <= 0) return '';
      const m = Math.floor(d / 60);
      const s = Math.round(d - m * 60);
      if (s === 60) return (m + 1) + ':00';
      return m + ':' + String(s).padStart(2, '0');
    }

    function stagingCardHtml(e, n) {
      const item = e.item;
      const sel = n > 0;
      const total = staging.entries.length;
      let thumb;
      if (e.state === 'loading') {
        thumb = '<span class="mi-thumb loading"></span>';
      } else if (e.state === 'failed') {
        thumb = '<span class="mi-thumb audio"><svg class="ico" width="22" height="22" aria-hidden="true" focusable="false"><use href="#i-image"/></svg></span>';
      } else if (e.kind === 'audio') {
        thumb = '<span class="mi-thumb audio"><svg class="ico" width="22" height="22" aria-hidden="true" focusable="false"><use href="#i-music"/></svg></span>';
      } else if (item && item.thumb) {
        thumb = '<span class="mi-thumb"><img src="' + esc(item.thumb) + '" alt=""></span>';
      } else {
        thumb = '<span class="mi-thumb audio"><svg class="ico" width="22" height="22" aria-hidden="true" focusable="false"><use href="#i-image"/></svg></span>';
      }
      const dur = (item && e.kind !== 'image') ? stagingDur(item.duration) : '';
      const flag = e.state === 'failed' ? '<span class="mi-flag">!</span>' : '';
      const badge = sel
        ? '<span class="mi-num">' + n + '</span>'
        : '<span class="mi-num off"></span>';
      const move = sel
        ? '<span class="mi-move">'
          + '<button class="mi-mv" type="button" data-move="-1" data-key="' + esc(e.key) + '" aria-label="' + esc(e.name) + ' 앞으로"'
          + (n <= 1 ? ' disabled' : '') + '>◀</button>'
          + '<button class="mi-mv" type="button" data-move="1" data-key="' + esc(e.key) + '" aria-label="' + esc(e.name) + ' 뒤로"'
          + (n >= total ? ' disabled' : '') + '>▶</button>'
          + '</span>'
        : '';
      const label = esc(e.name) + ' — ' + (sel ? '선택 ' + n + '번째' : '선택 안 됨');
      return '<div class="mi-item' + (sel ? ' sel' : '') + '" data-key="' + esc(e.key) + '">'
        + '<button class="mi-pick" type="button" data-pick="' + esc(e.key) + '" aria-pressed="' + (sel ? 'true' : 'false') + '" aria-label="' + label + '">'
        + thumb + badge + (dur ? '<span class="mi-dur">' + dur + '</span>' : '') + flag
        + '</button>'
        + '<span class="mi-name" title="' + esc(e.name) + '">' + esc(e.name) + '</span>'
        + move
        + '</div>';
    }

    function renderStaging() {
      const stage = $('miStage');
      const grid = $('miGrid');
      if (!stage || !grid) return;
      const card = stage.closest('.media-card');
      const has = staging.entries.length > 0;
      if (card) card.classList.toggle('has-stage', has);
      stage.hidden = !has;
      const picked = stagingPicked();
      const btn = $('miInsert');
      if (btn) {
        btn.hidden = !has;
        btn.disabled = picked.length === 0 || staging.loading > 0;
        const relink = picked.length === 1 && picked[0].item && picked[0].item.kind !== 'audio'
          && ctx.unboundClips().length > 0;
        btn.textContent = staging.loading > 0
          ? '미디어 불러오는 중…'
          : (relink ? '빈 클립에 연결하기' : SE.importOrder.insertLabel(picked.length));
      }
      const count = $('miStageCount');
      if (count) count.textContent = picked.length + '/' + staging.entries.length + '개';
      const all = $('miSelectAll');
      if (all) {
        const every = has && picked.length === staging.entries.length;
        all.textContent = every ? '전체 해제' : '전체 선택';
      }
      if ($('miResetOrder')) $('miResetOrder').disabled = !has;
      if (!has) { grid.innerHTML = ''; return; }
      const nums = SE.importOrder.numbers(staging.order);
      grid.innerHTML = staging.entries.map(e => stagingCardHtml(e, nums.get(e.key) || 0)).join('');
    }

    /* 파일 피커·드래그앤드롭 → 대기열에 쌓기 (모달은 닫히지 않는다) */
    function stageFiles(files) {
      const list = Array.from(files || []).filter(Boolean);
      if (!list.length) return Promise.resolve(0);
      openMediaImport();
      const fresh = list.map((file) => {
        const key = 'q' + (++staging.seq);
        return {
          key, file, kind: SE.media.kindOf(file), name: file.name || 'media',
          item: null, state: 'loading', error: '',
        };
      });
      staging.entries.push(...fresh);
      staging.order = SE.importOrder.selectAll(staging.order, stagingKeys());
      renderStaging();
      return loadStaged(fresh);
    }

    async function loadStaged(entries) {
      if (!entries.length) return 0;
      staging.loading += entries.length;
      renderStaging();
      const job = SE.importProgress.begin({ total: entries.length, label: '미디어 가져오는 중' });
      try {
        for (const e of entries) {
          try {
            const item = await ctx.openMedia(e.file, job, { kind: e.kind });
            if (!item) { e.state = 'failed'; e.error = '열지 못했습니다.'; }
            else if (item.error) { e.item = item; e.state = 'failed'; e.error = item.error; }
            else { e.item = item; e.state = 'ready'; }
          } catch (err) {
            e.state = 'failed';
            e.error = (err && err.message) || String(err);
          } finally {
            staging.loading = Math.max(0, staging.loading - 1);
            renderStaging();
          }
        }
      } finally {
        job.finish();
        renderStaging();
      }
      const ok = entries.filter(e => e.state === 'ready').length;
      const bad = entries.filter(e => e.state === 'failed');
      for (const e of bad) toast(`'${e.name}' 을(를) 열지 못했습니다: ${e.error}`, 'err', 4500);
      return ok;
    }

    /* 대기열 비우기 — 타임라인에 들어가지 않은 미디어는 라이브러리·IndexedDB 에서도 지운다. */
    function clearStaging(opts) {
      const keep = new Set((opts && opts.keep) || []);
      for (const e of staging.entries) {
        if (keep.has(e.key) || !e.item || !e.item.id) continue;
        const id = e.item.id;
        try { SE.library.dispose(id); } catch (err) { /* ignore */ }
        try {
          const p = SE.storage && SE.storage.deleteMedia ? SE.storage.deleteMedia(id) : null;
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch (err) { /* ignore */ }
      }
      staging.entries = [];
      staging.order = [];
      renderStaging();
    }

    /* [N개 순서대로 넣기] — 선택한 번호 순서 그대로 타임라인에 넣고 모달을 닫는다 */
    async function insertStaged() {
      const picked = stagingPicked();
      if (!picked.length) { toast('넣을 미디어를 먼저 탭해 선택하세요.', 'err'); return 0; }
      if (picked.some(e => e.state === 'loading')) {
        toast('아직 미디어를 불러오는 중입니다. 잠시만 기다려 주세요.', '');
        return 0;
      }
      const good = picked.filter(e => e.state === 'ready' && e.item);
      if (!good.length) { toast('선택한 미디어를 열지 못했습니다.', 'err', 4500); return 0; }

      const keep = good.map(e => e.key);
      const audio = good.filter(e => e.item.kind === 'audio');
      const visual = good.filter(e => e.item.kind !== 'audio');

      for (const e of audio) ctx.applyBgmItem(e.item, {});
      if (visual.length) {
        if (visual.length === 1 && ctx.unboundClips().length) ctx.bindToUnbound(visual[0].item);
        else ctx.insertMediaItems(visual.map(e => e.item));
      }
      closeMediaImport({ keep });
      return good.length;
    }

    /* ---------------------------------------------------------------- 샘플 3클립으로 바로 시작 */
    async function startSample() {
      const layer = $('mediaImport');
      if (layer) layer.hidden = true;
      if (S.hasVisualMedia && S.hasVisualMedia(app.project) && app.project.clips.length) {
        const ok = global.confirm ? global.confirm('지금 타임라인에 샘플 3클립을 이어 붙일까요?') : true;
        if (!ok) return 0;
      }
      const job = SE.importProgress.begin({ total: SAMPLE_FILES.length, label: '샘플 클립 준비 중' });
      const items = [];
      try {
        for (const sample of SAMPLE_FILES) {
          let res;
          try {
            res = await fetch(new URL(sample.url, global.location.href).toString(), { cache: 'force-cache' });
          } catch (e) { res = null; }
          if (!res || !res.ok) {
            toast('샘플 클립을 불러오지 못했습니다 — 인터넷 연결을 확인하거나 내 영상을 골라 주세요.', 'err', 5200);
            return 0;
          }
          const blob = await res.blob();
          const file = new File([blob], sample.name, { type: blob.type || 'video/mp4', lastModified: Date.now() });
          const item = await ctx.openMedia(file, job, { kind: 'video' });
          if (item && !item.error) items.push(item);
        }
      } finally {
        job.finish();
      }
      if (!items.length) { toast('샘플 클립을 열지 못했습니다.', 'err'); return 0; }
      ctx.insertMediaItems(items);
      toast(`샘플 ${items.length}클립으로 시작했습니다 — 자막·무음 컷·내보내기를 이어서 해 보세요.`, 'ok', 5200);
      return items.length;
    }

    /* ---------------------------------------------------------------- 누락 파일 다시 연결 */
    const relink = { refs: [], pending: '', busy: false };

    function missingRefs() {
      if (!SE.storage || !SE.storage.missingMediaRefs) return [];
      let json = null;
      try { json = S.toJSON(app.project); } catch (e) { return []; }
      return SE.storage.missingMediaRefs(json, (id) => SE.library.has(id));
    }

    function openRelink(refs) {
      relink.refs = (refs || missingRefs()).slice();
      relink.pending = '';
      if (!relink.refs.length) { toast('원본이 모두 연결되어 있습니다.', 'ok', 2200); return 0; }
      ctx.openSheet('relink');
      return relink.refs.length;
    }

    function renderRelink() {
      const refs = relink.refs.slice();
      $('sheetTitle').textContent = '누락된 원본 연결';
      if (!refs.length) {
        $('sheetBody').innerHTML = `<div class="sheet-note ok">원본이 모두 연결되었습니다.</div>
          <div class="section"><button class="btn primary block" id="relinkClose" type="button">편집으로 돌아가기</button></div>`;
        if ($('relinkClose')) $('relinkClose').addEventListener('click', () => ctx.closeSheet());
        return;
      }
      const rows = refs.map((r) => `<div class="relink-row" data-relink-id="${esc(r.id)}">
        <div class="relink-info">
          <b>${esc(r.name || '이름 없는 원본')}</b>
          <em>${esc((r.where || []).join(' · '))}${r.kind ? ' · ' + esc(r.kind === 'audio' ? '오디오' : r.kind === 'image' ? '사진' : '영상') : ''}</em>
        </div>
        <button class="btn small" type="button" data-relink="${esc(r.id)}" ${relink.busy ? 'disabled' : ''}>파일 선택</button>
      </div>`).join('');
      $('sheetBody').innerHTML = `
        <div class="sheet-note">이 프로젝트가 쓰는 원본 <b>${refs.length}개</b>가 이 기기에 없습니다.
          파일을 고르면 <b>V1·V2·PIP·A2·BGM 의 같은 원본 참조가 한 번에</b> 연결됩니다.</div>
        <div class="relink-list">${rows}</div>
        <p class="hint">원본을 찾지 못해도 편집·자막·내보내기 설정은 그대로 남아 있습니다. 나중에 다시 연결할 수 있습니다.</p>`;
      $('sheetBody').querySelectorAll('[data-relink]').forEach((btn) => {
        btn.addEventListener('click', () => {
          relink.pending = btn.dataset.relink;
          const input = $('fileRelink');
          if (input) { input.value = ''; input.click(); }
        });
      });
    }

    async function attachRelink(file) {
      const id = relink.pending;
      if (!id || !file) return 0;
      relink.busy = true;
      renderRelink();
      const job = SE.importProgress.begin({ total: 1, label: '원본 다시 연결' });
      try {
        const item = await ctx.openMedia(file, job, { id });
        if (!item || item.error) {
          toast('파일을 열지 못했습니다: ' + ((item && item.error) || '형식을 확인해 주세요.'), 'err', 4600);
          return 0;
        }
        relink.refs = relink.refs.filter(r => r.id !== id);
        relink.pending = '';
        if (ctx.afterRelink) ctx.afterRelink();
        toast('원본을 연결했습니다 — 이 원본을 쓰는 클립·레이어·PIP·오디오가 함께 살아났습니다.', 'ok', 4200);
        return 1;
      } catch (err) {
        toast('파일을 열지 못했습니다: ' + (err && err.message ? err.message : err), 'err', 4600);
        return 0;
      } finally {
        job.finish();
        relink.busy = false;
        renderRelink();
      }
    }

    /* 정적 요소 바인딩 — ui.init() 에서 한 번 */
    function bindStatic() {
      const sample = $('miSample');
      if (sample) sample.addEventListener('click', () => { startSample(); });
      const fileRelink = $('fileRelink');
      if (fileRelink) {
        fileRelink.addEventListener('change', () => {
          const file = fileRelink.files && fileRelink.files[0];
          if (file) attachRelink(file);
        });
      }
      if ($('miSelectAll')) $('miSelectAll').addEventListener('click', () => {
        const all = staging.entries.length > 0 && stagingPicked().length === staging.entries.length;
        staging.order = all
          ? SE.importOrder.deselectAll()
          : SE.importOrder.selectAll(staging.order, stagingKeys());
        renderStaging();
      });
      if ($('miResetOrder')) $('miResetOrder').addEventListener('click', () => {
        staging.order = SE.importOrder.reset(stagingKeys());
        renderStaging();
      });
      if ($('miInsert')) $('miInsert').addEventListener('click', () => { insertStaged(); });
      const grid = $('miGrid');
      if (grid) {
        grid.addEventListener('click', (e) => {
          const pick = e.target.closest('[data-pick]');
          if (pick) {
            staging.order = SE.importOrder.toggle(staging.order, pick.dataset.pick);
            renderStaging();
            return;
          }
          const mv = e.target.closest('[data-move]');
          if (mv) {
            staging.order = SE.importOrder.move(staging.order, mv.dataset.key, Number(mv.dataset.move) || 0);
            renderStaging();
          }
        });
      }
    }

    return {
      open: openMediaImport, close: closeMediaImport, isOpen: mediaImportOpen,
      stageFiles, insertStaged, renderStaging, clearStaging, bindStatic,
      stagingState: () => ({ entries: staging.entries, order: staging.order }),
      relinkMode: () => !!staging.relink,
      startSample, openRelink, renderRelink, attachRelink, missingRefs,
      relinkState: () => ({ refs: relink.refs.slice(), busy: relink.busy }),
      samples: SAMPLE_FILES,
    };
  }

  SE.uiImport = { create, SAMPLE_FILES };
})(window);
