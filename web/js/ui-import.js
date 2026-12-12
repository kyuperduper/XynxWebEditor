/* ============================================================
   ui-import.js — 미디어 가져오기 · 누락 파일 다시 연결 · 샘플 시작

   ui.js 에서 옮겨 온 '변경이 잦은' 가져오기 화면이다.
     · 파일을 고르면(사진첩·파일 앱·드래그&드롭) 로딩이 끝나는 즉시 고른 순서 그대로
       타임라인에 들어가고 모달이 닫힌다 — 중간 순서 지정 대기열이 없다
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
      layer.hidden = false;
      /* 폴더 선택은 PC Chrome·Edge·Safari 15.4+ — 없는 브라우저는 webkitdirectory 폴백으로 연다 */
      const folderBtn = $('miFolder');
      if (folderBtn) {
        let canFolder = typeof global.showDirectoryPicker === 'function';
        if (!canFolder) {
          try { canFolder = 'webkitdirectory' in document.createElement('input'); } catch (e) { canFolder = false; }
        }
        folderBtn.hidden = !canFolder;
      }
      const go = layer.querySelector('.mi-card');
      if (go && !isTouchUi()) { try { go.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }
    }
    function closeMediaImport() {
      const layer = $('mediaImport');
      if (layer) layer.hidden = true;
    }
    function mediaImportOpen() {
      const layer = $('mediaImport');
      return !!(layer && !layer.hidden);
    }
    function isTouchUi() {
      try { return !!(global.matchMedia && global.matchMedia('(hover: none)').matches); } catch (e) { return false; }
    }

    /* ---------------------------------------------------------------- 고르면 바로 타임라인
       사진첩·파일 앱·드래그&드롭으로 고른 파일은 순서를 다시 물을 것 없이, 로딩이 끝나는 즉시
       고른 순서 그대로 타임라인에 들어가고 모달은 닫힌다.
         · 오디오  → BGM 으로 붙인다 (ctx.applyBgmItem)
         · 영상·사진 → 빈 클립이 1개뿐이면 그 클립에 연결(ctx.bindToUnbound),
                       그 외에는 고른 순서대로 V1 끝에 추가(ctx.insertMediaItems)
         · 열지 못한 파일은 토스트로 알리고, 나머지 성공한 파일은 그대로 들어간다 */
    async function importFiles(files) {
      /* 같은 File 객체가 중복 이벤트로 두 번 들어오면 한 번만 — 고르지 않은 클립이 끼어들지 않게 */
      const list = typeof ctx.freshFiles === 'function' ? ctx.freshFiles(files) : Array.from(files || []).filter(Boolean);
      if (!list.length) return 0;
      closeMediaImport();
      const job = SE.importProgress.begin({ total: list.length, label: '미디어 가져오는 중' });
      const opened = [];
      const failed = [];
      try {
        for (const file of list) {
          const name = file.name || 'media';
          try {
            const item = await ctx.openMedia(file, job, { kind: SE.media.kindOf(file) });
            if (!item || item.error) {
              failed.push({ name, error: (item && item.error) || '열지 못했습니다.' });
              if (item && item.id) disposeUnused(item.id);
              continue;
            }
            opened.push(item);
          } catch (err) {
            failed.push({ name, error: (err && err.message) || String(err) });
          }
        }
      } finally {
        job.finish();
      }
      for (const f of failed) toast(`'${f.name}' 을(를) 열지 못했습니다: ${f.error}`, 'err', 4500);
      return insertOpened(opened);
    }

    /* 열지 못한 파일은 라이브러리·IndexedDB 에 남기지 않는다 */
    function disposeUnused(id) {
      if (!id) return;
      try { SE.library.dispose(id); } catch (err) { /* ignore */ }
      try {
        const p = SE.storage && SE.storage.deleteMedia ? SE.storage.deleteMedia(id) : null;
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (err) { /* ignore */ }
    }

    /* 이미 열린 미디어를 고른 순서 그대로 타임라인에 넣는다 */
    function insertOpened(items) {
      const good = (items || []).filter(Boolean);
      if (!good.length) return 0;
      const audio = good.filter(i => i.kind === 'audio');
      const visual = good.filter(i => i.kind !== 'audio');
      for (const item of audio) ctx.applyBgmItem(item, {});
      if (visual.length) {
        /* 프로젝트를 먼저 열고 미디어를 나중에 고른 경우 — 비어 있는 클립에 그대로 연결한다.
           (project.json 만 남기고 원본이 없는 상태에서 파일 하나를 고르면 그 원본으로 모든 빈 클립이 산다 —
           오래된 저장본 복구 흐름이라 동작을 바꾸지 않는다) */
        if (visual.length === 1 && ctx.unboundClips().length) {
          const bound = ctx.bindToUnbound(visual[0]);
          if (!bound) ctx.insertMediaItems(visual);   /* 연결할 빈 클립이 없었으면 새 클립으로 */
        } else {
          ctx.insertMediaItems(visual);
        }
      }
      return good.length;
    }

    /* ---------------------------------------------------------------- 샘플 3클립으로 바로 시작 */
    let sampleBusy = false;   /* 더블탭으로 두 번 돌면 샘플이 6개 들어간다 (v57) */
    async function startSample() {
      if (sampleBusy) return 0;
      sampleBusy = true;
      const layer = $('mediaImport');
      if (layer) layer.hidden = true;
      if (S.hasVisualMedia && S.hasVisualMedia(app.project) && app.project.clips.length) {
        const ok = global.confirm ? global.confirm('지금 타임라인에 샘플 3클립을 이어 붙일까요?') : true;
        if (!ok) { sampleBusy = false; return 0; }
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
            sampleBusy = false;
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
      sampleBusy = false;
      if (!items.length) { toast('샘플 클립을 열지 못했습니다.', 'err'); return 0; }
      ctx.insertMediaItems(items);
      toast(`샘플 ${items.length}클립으로 시작했습니다 — 자막·무음 컷·내보내기를 이어서 해 보세요.`, 'ok', 5200);
      return items.length;
    }

    /* ---------------------------------------------------------------- 누락 파일 다시 연결 */
    const relink = { refs: [], pending: '', busy: false, acceptWas: undefined };

    const RELINK_KIND_LABEL = { video: '영상', image: '사진', audio: '오디오' };
    const RELINK_ACCEPT = { video: 'video/*', image: 'image/*', audio: 'audio/*' };

    function relinkKindLabel(kind) {
      return RELINK_KIND_LABEL[kind] || String(kind || '파일');
    }

    function relinkTarget(id) {
      for (const r of relink.refs) if (r && r.id === id) return r;
      return null;
    }

    /* 파일 선택 창이 처음부터 같은 종류만 보여 주도록 accept 를 맞춘다 (원래 값은 나중에 되돌린다) */
    function setRelinkAccept(kind) {
      const input = $('fileRelink');
      if (!input) return;
      if (relink.acceptWas === undefined) relink.acceptWas = input.accept || '';
      input.accept = RELINK_ACCEPT[kind] || '';
    }

    function restoreRelinkAccept() {
      const input = $('fileRelink');
      if (!input || relink.acceptWas === undefined) return;
      input.accept = relink.acceptWas;
      relink.acceptWas = undefined;
    }

    /* 이 원본(id)을 참조하는 클립·레이어·PIP·오디오가 요구하는 원본 시간의 최대 끝 지점.
       짧은 파일로 바꿔 끼우면 뒤쪽이 검게·무음으로 나오므로 미리 알려 준다. */
    function requiredSourceUse(id) {
      const uses = [];
      let json = null;
      try { json = S.toJSON(app.project); } catch (e) { return { end: 0, where: [] }; }
      if (!json || typeof json !== 'object') return { end: 0, where: [] };
      const push = (seconds, where) => {
        const t = Number(seconds);
        if (Number.isFinite(t) && t > 0.05) uses.push({ end: t, where: String(where || '') });
      };
      const clipUse = (c, where) => {
        if (!c || c.mediaId !== id) return;
        const kind = String(c.kind || 'video');
        if (kind === 'image') return;
        if (kind === 'freeze') {
          push(c.freezeAt, where);
          return;
        }
        /* 실제로 쓰는 구간의 끝(end = 소스 아웃 지점). sourceDuration 은 원본 전체 길이라
           트림한 클립에 쓰면 필요보다 긴 파일을 요구하는 오경고가 된다. */
        push(Number(c.end) || Number(c.sourceDuration) || 0, where);
      };
      (json.clips || []).forEach((c, i) => clipUse(c, 'V1 클립 ' + (i + 1)));
      (json.pips || []).forEach((p, i) => {
        if (!p || p.mediaId !== id || String(p.kind || '') === 'image') return;
        push(Number(p.duration) || 0, 'PIP ' + (i + 1));
      });
      for (const t of json.tracks || []) {
        if (!t || typeof t !== 'object' || t.legacy) continue;
        const label = String(t.name || (t.type === 'video' ? 'V' : t.type === 'subtitle' ? 'S' : 'A'));
        (Array.isArray(t.items) ? t.items : []).forEach((it, i) => {
          if (!it || it.mediaId !== id) return;
          if (t.type === 'audio') push(Number(it.trimEnd) || Number(it.duration) || 0, label + ' ' + (i + 1));
          else clipUse(it, label + ' ' + (i + 1));
        });
      }
      const bgm = json.bgm || {};
      if (bgm && bgm.mediaId === id) push(Number(bgm.trimEnd) || Number(bgm.duration) || 0, 'BGM');
      let end = 0;
      for (const u of uses) end = Math.max(end, u.end);
      return { end, where: uses.map((u) => u.where).filter(Boolean) };
    }

    function relinkTime(sec) {
      const t = Math.max(0, Number(sec) || 0);
      if (t < 60) return (Math.round(t * 10) / 10) + '초';
      const m = Math.floor(t / 60);
      const s = Math.round(t - m * 60);
      return m + ':' + String(s).padStart(2, '0');
    }

    function missingRefs() {
      if (!SE.storage || !SE.storage.missingMediaRefs) return [];
      let json = null;
      try { json = S.toJSON(app.project); } catch (e) { return []; }
      return SE.storage.missingMediaRefs(json, (id) => SE.library.has(id));
    }

    function openRelink(refs) {
      relink.refs = (refs || missingRefs()).slice();
      relink.pending = '';
      restoreRelinkAccept();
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
        <div class="section relink-folder">
          <button class="btn block" id="relinkFolder" type="button" ${relink.busy ? 'disabled' : ''}>
            <b>폴더에서 자동 연결</b>
          </button>
          <p class="hint">project.json 과 영상이 <b>같은 폴더</b>에 있으면, 폴더를 고르거나 폴더를 이 화면으로
            끌어다 놓는 것만으로 파일 이름을 찾아 전부 연결합니다.</p>
        </div>
        <div class="relink-list">${rows}</div>
        <p class="hint">원본을 찾지 못해도 편집·자막·내보내기 설정은 그대로 남아 있습니다. 나중에 다시 연결할 수 있습니다.</p>`;
      if ($('relinkFolder')) $('relinkFolder').addEventListener('click', () => { openFolder(); });
      bindRelinkDrop();
      $('sheetBody').querySelectorAll('[data-relink]').forEach((btn) => {
        btn.addEventListener('click', () => { pickRelinkTarget(btn.dataset.relink); });
      });
    }

    /* 시트에서 '파일 선택' — 대상을 기억하고 대상 종류에 맞춰 파일 선택 창을 좁힌다 */
    function pickRelinkTarget(id) {
      relink.pending = String(id || '');
      const target = relinkTarget(relink.pending);
      /* 같은 종류의 파일만 고르도록 accept 를 맞춘다 (원래 값은 연결 후에 되돌린다) */
      setRelinkAccept(target && target.kind ? String(target.kind) : '');
      const input = $('fileRelink');
      if (input) { input.value = ''; input.click(); }
      return relink.pending;
    }

    async function attachRelink(file) {
      const id = relink.pending;
      if (!id || !file) return 0;
      const target = relinkTarget(id);
      const wantKind = target && target.kind ? String(target.kind) : '';
      /* 새 파일의 종류 — openMedia 전에 본다. 종류가 다르면 이 슬롯을 덮어쓰지 않는다. */
      const fileKind = SE.media && SE.media.kindOf ? SE.media.kindOf(file) : '';
      if (wantKind && fileKind && wantKind !== fileKind) {
        toast(`'${(target && target.name) || '원본'}' 자리는 ${relinkKindLabel(wantKind)}인데 고른 파일은 ${relinkKindLabel(fileKind)}입니다 — 같은 종류의 파일을 골라 주세요.`, 'err', 5600);
        /* 이 슬롯은 그대로 두고 다시 고를 수 있게 pending 을 유지한다 */
        restoreRelinkAccept();
        renderRelink();
        return 0;
      }
      relink.busy = true;
      renderRelink();
      const job = SE.importProgress.begin({ total: 1, label: '원본 다시 연결' });
      try {
        const item = await ctx.openMedia(file, job, { id });
        if (!item || item.error) {
          toast('파일을 열지 못했습니다: ' + ((item && item.error) || '형식을 확인해 주세요.'), 'err', 4600);
          return 0;
        }
        const itemKind = String(item.kind || fileKind || '');
        if (wantKind && itemKind && wantKind !== itemKind) {
          /* 열린 결과가 다른 종류면 이 슬롯을 그대로 비워 둔다 — 누락 목록에 남긴다.
             openMedia 가 이 id 로 이미 올려 둔 항목도 되돌린다. */
          try { SE.library.dispose(id); } catch (e) { /* ignore */ }
          try {
            const p = SE.storage && SE.storage.deleteMedia ? SE.storage.deleteMedia(id) : null;
            if (p && typeof p.catch === 'function') p.catch(() => {});
          } catch (e) { /* ignore */ }
          toast(`'${(target && target.name) || '원본'}' 자리는 ${relinkKindLabel(wantKind)}인데 고른 파일은 ${relinkKindLabel(itemKind)}입니다 — 같은 종류의 파일을 골라 주세요.`, 'err', 5600);
          return 0;
        }
        relink.refs = relink.refs.filter(r => r.id !== id);
        relink.pending = '';
        if (ctx.afterRelink) ctx.afterRelink();
        toast('원본을 연결했습니다 — 이 원본을 쓰는 클립·레이어·PIP·오디오가 함께 살아났습니다.', 'ok', 4200);
        /* 같은 종류라도 너무 짧으면 알려 준다 — 뒤쪽이 검게·무음으로 나오는 것을 미리 막는다 */
        const need = requiredSourceUse(id);
        const have = Number(item.duration) || 0;
        if (need.end > 0 && have > 0 && have + 0.05 < need.end) {
          const where = need.where.slice(0, 3).join(' · ');
          const more = need.where.length > 3 ? ' 외 ' + (need.where.length - 3) + '곳' : '';
          toast(`연결은 했지만 새 원본이 짧습니다 — ${where}${more} 이(가) ${relinkTime(need.end)} 지점까지 쓰는데 고른 파일은 ${relinkTime(have)}입니다. 그 뒤는 화면이 멈추거나 소리가 끊길 수 있어요.`, 'err', 6800);
        }
        return 1;
      } catch (err) {
        toast('파일을 열지 못했습니다: ' + (err && err.message ? err.message : err), 'err', 4600);
        return 0;
      } finally {
        job.finish();
        relink.busy = false;
        restoreRelinkAccept();
        renderRelink();
      }
    }

    /* ---------------------------------------------------------------- 폴더에서 프로젝트 + 원본 자동 연결
       모바일에서 저장한 project.json 을 PC 로 가지고 와 열 때, 같은 폴더의 영상·사진·오디오를
       파일명으로 자동 매칭해 즉시 연결한다. 길은 세 가지:
         ① 폴더 선택(showDirectoryPicker) — project.json 을 찾아 열고 같은 폴더 원본을 연결
         ② 폴더를 화면으로 끌어다 놓기
         ③ project.json + 영상들을 한꺼번에 고르거나 끌어다 놓기
       매칭은 파일명(대소문자·유니코드 정규화)이 우선이고, 같은 이름이 여럿이면 종류(확장자)가 맞는 것. */
    const VIDEO_EXT = ['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi'];
    const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'heic', 'heif'];
    const AUDIO_EXT = ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus', 'weba'];

    function fileName(file) { return String((file && file.name) || '').split(/[\\/]/).pop(); }
    function isJsonFile(file) {
      const n = String((file && file.name) || '').toLowerCase();
      return n.endsWith('.json') || (file && file.type === 'application/json');
    }
    function normName(name) { return String(name || '').normalize('NFC').trim().toLowerCase(); }
    function extKind(name) {
      const m = /\.([a-z0-9]+)$/i.exec(String(name || ''));
      const e = m ? m[1].toLowerCase() : '';
      if (VIDEO_EXT.includes(e)) return 'video';
      if (IMAGE_EXT.includes(e)) return 'image';
      if (AUDIO_EXT.includes(e)) return 'audio';
      return '';
    }

    /* 폴더/선택 목록 속 프로젝트 JSON — 최상위 폴더의 것이 우선, 그다음 이름이 project…json 인 것 */
    function pickProjectJson(files) {
      const jsons = (files || []).filter(isJsonFile);
      if (!jsons.length) return null;
      /* webkitdirectory 로 고른 파일은 webkitRelativePath = '폴더/파일' 이다 — 최상위 폴더의 project.json */
      const top = jsons.filter((f) => {
        const rel = String(f.webkitRelativePath || '');
        return !rel || rel.split('/').length <= 2;
      });
      const pool = top.length ? top : jsons;
      return pool.find(f => /project.*\.json$/i.test(fileName(f))) || pool[0];
    }

    /* 누락 원본 ↔ 후보 파일 매칭. 이미 쓴 파일은 다시 쓰지 않는다. */
    function matchRefs(refs, files) {
      const pool = (files || []).filter(f => f && !isJsonFile(f));
      const used = new Set();
      const pairs = [];
      const unmatched = [];
      for (const ref of refs || []) {
        const want = normName(ref.name);
        if (!want) { unmatched.push(ref); continue; }
        let hit = pool.find(f => !used.has(f) && normName(fileName(f)) === want
          && (!ref.kind || extKind(fileName(f)) === ref.kind));
        if (!hit) hit = pool.find(f => !used.has(f) && normName(fileName(f)) === want);
        if (!hit) { unmatched.push(ref); continue; }
        used.add(hit);
        pairs.push({ ref, file: hit });
      }
      return { pairs, unmatched };
    }

    /* 여러 원본을 한 번에 연결 — 프로젝트의 mediaId 그대로 등록하므로 모든 참조가 함께 산다 */
    async function attachMany(refs, files, label) {
      const { pairs, unmatched } = matchRefs(refs, files);
      if (!pairs.length) return { ok: 0, total: 0, unmatched: unmatched };
      const job = SE.importProgress.begin({ total: pairs.length, label: label || '같은 폴더의 원본 연결' });
      let ok = 0;
      try {
        for (const { ref, file } of pairs) {
          try {
            const item = await ctx.openMedia(file, job, { id: ref.id });
            if (item && !item.error) ok += 1;
          } catch (e) { /* 다음 파일 */ }
        }
      } finally {
        job.finish();
      }
      if (ok) {
        relink.refs = relink.refs.filter(r => !pairs.some(p => p.ref.id === r.id));
        if (ctx.afterRelink) ctx.afterRelink();
      }
      return { ok, total: pairs.length, unmatched };
    }

    function closeOpenLayers() {
      const layer = $('mediaImport');
      if (layer) layer.hidden = true;
      if (ctx.closeSheet) ctx.closeSheet();
    }

    /* 파일 묶음 → 프로젝트 열기(+ 원본 자동 연결). project.json 이 없으면 지금 프로젝트의 누락 원본만 찾는다. */
    async function openFilesAsProject(files) {
      const all = Array.from(files || []).filter(Boolean);
      if (!all.length) { toast('폴더에서 파일을 찾지 못했습니다.', 'err', 4200); return { opened: 0, attached: 0, missing: 0 }; }
      const json = pickProjectJson(all);
      const media = all.filter(f => !isJsonFile(f));
      if (!json) {
        const refs = missingRefs();
        if (!refs.length) {
          toast('이 폴더에 project.json 이 없습니다 — project.json 과 영상을 같은 폴더에 두고 다시 시도해 주세요.', 'err', 6000);
          return { opened: 0, attached: 0, missing: 0 };
        }
        const r = await attachMany(refs, media, '폴더에서 원본 찾기');
        if (r.ok) {
          closeOpenLayers();
          toast(`같은 폴더에서 원본 ${r.ok}개를 자동으로 연결했습니다.`
            + (r.unmatched.length ? ` 남은 ${r.unmatched.length}개는 파일을 직접 골라 주세요.` : ''), 'ok', 5600);
          if (r.unmatched.length) openRelink(r.unmatched);
        } else {
          toast('이 폴더에서 프로젝트가 쓰는 파일 이름을 찾지 못했습니다 — project.json 과 같은 이름의 원본이 같은 폴더에 있는지 확인해 주세요.', 'err', 6500);
        }
        return { opened: 0, attached: r.ok, missing: r.unmatched.length };
      }
      let project = null;
      try {
        project = await (ctx.readProject ? ctx.readProject(json) : SE.exporters.readProjectFile(json));
      } catch (err) {
        toast('project.json 을 열지 못했습니다: ' + ((err && err.message) || err), 'err', 5600);
        return { opened: 0, attached: 0, missing: 0 };
      }
      closeOpenLayers();
      if (ctx.importProject) {
        if (!await ctx.importProject(project, json)) return { opened: 0, attached: 0, missing: 0 };
      } else if (ctx.applyProject) ctx.applyProject(project);
      const refs = missingRefs();
      let attached = 0;
      let unmatched = refs;
      if (refs.length && media.length) {
        const r = await attachMany(refs, media, '같은 폴더의 원본 연결');
        attached = r.ok;
        unmatched = r.unmatched;
      }
      if (!refs.length) {
        toast(`「${fileName(json)}」 프로젝트를 열었습니다 — 같은 폴더의 원본도 모두 연결되어 있습니다.`, 'ok', 5200);
      } else if (!unmatched.length) {
        toast(`프로젝트를 열고 같은 폴더에서 원본 ${attached}개를 자동으로 연결했습니다.`, 'ok', 5400);
      } else {
        toast(`프로젝트를 열었습니다. 원본 ${attached}개 자동 연결 · ${unmatched.length}개는 이 폴더에서 찾지 못했습니다.`, '', 6200);
        if (ctx.openSheet) reportMissing(unmatched);
      }
      return { opened: 1, attached, missing: unmatched.length };
    }

    function reportMissing(refs) {
      if (!refs || !refs.length) return;
      openRelink(refs);
    }

    /* 디렉터리 핸들 → 파일 목록 (중첩 폴더 4단계까지) */
    async function collectDir(dir, out, depth) {
      if (!dir || depth > 4) return;
      try {
        for await (const entry of dir.entries()) {
          const handle = Array.isArray(entry) ? entry[1] : entry;
          if (!handle) continue;
          if (handle.kind === 'file') {
            try { out.push(await handle.getFile()); } catch (e) { /* 건너뛰기 */ }
          } else if (handle.kind === 'directory') {
            await collectDir(handle, out, depth + 1);
          }
        }
      } catch (e) { /* 읽지 못한 폴더는 건너뛴다 */ }
    }

    /* ①-b 숨은 <input webkitdirectory> — showDirectoryPicker 가 없는 브라우저(사파리 일부)용 폴더 선택.
       고른 파일은 webkitRelativePath('폴더/이름')를 그대로 달고 온다 → 같은 폴더 원본 매칭에 쓴다. */
    function pickFolderWithInput() {
      return new Promise((resolve) => {
        let el = document.getElementById('fileFolderDir');
        if (el) { try { el.remove(); } catch (e) { /* ignore */ } }
        el = document.createElement('input');
        el.type = 'file';
        el.id = 'fileFolderDir';
        el.multiple = true;
        el.hidden = true;
        try { el.webkitdirectory = true; } catch (e) { /* ignore */ }
        el.setAttribute('webkitdirectory', '');
        el.setAttribute('directory', '');
        document.body.appendChild(el);
        const done = (files) => {
          try { el.remove(); } catch (e) { /* ignore */ }
          resolve(Array.from(files || []));
        };
        el.addEventListener('change', () => done(el.files), { once: true });
        el.addEventListener('cancel', () => done([]), { once: true });
        el.click();
      });
    }

    /* ① 폴더 선택 — PC Chrome·Edge·Safari 15.4+ (그 밖에는 webkitdirectory 폴백) */
    async function openFolder() {
      const picker = global.showDirectoryPicker;
      if (typeof picker !== 'function') {
        const picked = await pickFolderWithInput();
        if (!picked.length) return { opened: 0 };
        return openFilesAsProject(picked);
      }
      let dir = null;
      try {
        dir = await picker({ id: 'xynx-project', mode: 'read' });
      } catch (err) {
        if (err && err.name === 'AbortError') return { opened: 0 };
        toast('폴더를 열지 못했습니다: ' + ((err && err.message) || err), 'err', 5200);
        return { opened: 0 };
      }
      const files = [];
      await collectDir(dir, files, 0);
      return openFilesAsProject(files);
    }

    /* ②③ 끌어다 놓기 — 폴더 항목(webkitGetAsEntry)을 재귀로 펼친다 */
    function dropEntries(dataTransfer) {
      const items = dataTransfer && dataTransfer.items ? Array.from(dataTransfer.items) : [];
      const out = [];
      for (const it of items) {
        const entry = it.webkitGetAsEntry ? it.webkitGetAsEntry() : null;
        if (entry) out.push(entry);
      }
      return out;
    }

    function readEntry(entry, out, depth) {
      return new Promise((resolve) => {
        if (!entry || depth > 4) return resolve();
        if (entry.isFile) {
          entry.file(f => { out.push(f); resolve(); }, () => resolve());
          return;
        }
        if (!entry.isDirectory || !entry.createReader) return resolve();
        const reader = entry.createReader();
        const readBatch = () => {
          reader.readEntries(async (batch) => {
            if (!batch || !batch.length) return resolve();
            for (const e of batch) await readEntry(e, out, depth + 1);
            readBatch();
          }, () => resolve());
        };
        readBatch();
      });
    }

    async function openDroppedEntries(entries) {
      const files = [];
      for (const entry of entries || []) await readEntry(entry, files, 0);
      return openFilesAsProject(files);
    }

    /* 정적 요소 바인딩 — ui.init() 에서 한 번 */
    function bindStatic() {
      const sample = $('miSample');
      if (sample) sample.addEventListener('click', (ev) => {
        /* 샘플 버튼 탭이 뒤 카드(라벨)로 새지 않게 — 고르지 않은 샘플 클립이 끼어들지 않도록 */
        if (ev && ev.stopPropagation) ev.stopPropagation();
        startSample();
      });
      const folderBtn = $('miFolder');
      if (folderBtn) folderBtn.addEventListener('click', () => { openFolder(); });
      const fileRelink = $('fileRelink');
      if (fileRelink) {
        fileRelink.addEventListener('change', () => {
          const file = fileRelink.files && fileRelink.files[0];
          if (file) attachRelink(file);
        });
      }
    }

    /* 누락 원본 시트로 폴더를 끌어다 놓아도 자동 연결한다 */
    function bindRelinkDrop() {
      const body = $('sheetBody');
      if (!body || !body.addEventListener) return;
      if (!body.dataset) body.dataset = {};
      if (body.dataset.relinkDrop === '1') return;
      body.dataset.relinkDrop = '1';
      body.addEventListener('dragover', (ev) => {
        if (!ev.dataTransfer) return;
        ev.preventDefault();
        body.classList.add('drop-hot');
      });
      body.addEventListener('dragleave', () => body.classList.remove('drop-hot'));
      body.addEventListener('drop', (ev) => {
        if (!ev.dataTransfer) return;
        ev.preventDefault();
        body.classList.remove('drop-hot');
        const entries = dropEntries(ev.dataTransfer);
        if (entries.some(en => en && en.isDirectory)) { openDroppedEntries(entries); return; }
        const files = Array.from(ev.dataTransfer.files || []);
        if (files.length) openFilesAsProject(files);
      });
    }

    return {
      open: openMediaImport, close: closeMediaImport, isOpen: mediaImportOpen,
      importFiles, insertOpened, bindStatic,
      startSample, openRelink, renderRelink, attachRelink, missingRefs, pickRelinkTarget,
      requiredSourceUse,
      /* 폴더/JSON+영상 자동 연결 */
      openFolder, openFilesAsProject, openDroppedEntries, dropEntries, matchRefs,
      isJsonFile, pickProjectJson,
      relinkState: () => ({ refs: relink.refs.slice(), busy: relink.busy }),
      samples: SAMPLE_FILES,
    };
  }

  SE.uiImport = { create, SAMPLE_FILES };
})(window);
