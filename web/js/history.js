/* ============================================================
   history.js — 실행 취소 / 다시 실행 (스냅샷 스택)
   편집을 바꾸기 '직전' 상태를 쌓아 두고, Ctrl+Z / 상단 ↩ 로 되돌린다.
   드래그처럼 연속 입력은 begin()~end() 로 묶어 한 단계만 쌓는다.

   중복 판정은 '내용'으로 한다 — toJSON 의 exportedAt 처럼 저장할 때마다 바뀌는
   값이 섞이면 같은 상태도 매번 다르게 보여 중복이 걸러지지 않는다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  const LIMIT = 60;      /* 20단계 이상 요구 — 넉넉히 60 */

  /* 상태 비교에서 빼는 휘발성 필드 — 저장 시각이 달라도 같은 편집 상태다 */
  const VOLATILE = ['exportedAt', 'savedAt', 'updatedAt'];

  class History {
    constructor() {
      this.past = [];
      this.future = [];
      this.gesture = false;
      this.getProject = null;
      this.apply = null;
      this.onChange = null;
      this.lastJson = null;
      this.labels = [];
    }

    bind(getProject, apply, onChange) {
      this.getProject = getProject;
      this.apply = apply;
      this.onChange = onChange || function () {};
      this.past = [];
      this.future = [];
      this.labels = [];
      /* null = '아직 기록한 기준 상태 없음' → 초기화 직후 첫 편집도 반드시 쌓인다.
         (종전에는 초기 JSON 을 기준으로 넣어 두어 첫 before() 가 중복으로 판정됐다) */
      this.lastJson = null;
      this._emit();
    }

    snapshot() {
      try {
        const snap = JSON.parse(JSON.stringify(SE.state.toJSON(this.getProject())));
        if (snap && typeof snap === 'object') VOLATILE.forEach((key) => { delete snap[key]; });
        return snap;
      } catch (e) { return null; }
    }

    /* 현재 상태의 비교용 문자열 (휘발성 필드 제외) */
    _json() {
      const snap = this.snapshot();
      return snap ? JSON.stringify(snap) : '';
    }

    /* 편집 직전에 호출한다. 같은 상태가 연속으로 쌓이지 않게 중복을 걸러낸다. */
    before(label) {
      if (this.gesture) return false;
      return this._push(label);
    }

    force(label) { this.gesture = false; return this._push(label); }

    _push(label) {
      const snap = this.snapshot();
      if (!snap) return false;
      const json = JSON.stringify(snap);
      if (this.lastJson !== null && json === this.lastJson) return false;
      this.past.push({ json, label: label || '', at: Date.now() });
      if (this.past.length > LIMIT) this.past.shift();
      this.lastJson = json;      /* 지금(변경 직전) 상태를 기억 */
      this.future = [];
      this._emit();
      return true;
    }

    begin(label) {
      if (this.gesture) return;
      this.gesture = true;
      this._push(label);
    }

    end() {
      if (!this.gesture) return;
      this.gesture = false;
      this.lastJson = this._json();
      this._emit();
    }

    /* 드래그했지만 실제 변경이 없을 때: 방금 쌓은 항목을 되돌린다 */
    abort() {
      if (!this.gesture) return;
      this.gesture = false;
      const json = this._json();
      const top = this.past[this.past.length - 1];
      if (top && top.json === json && !this.future.length) {
        this.past.pop();
        /* 되돌렸으니 '기록된 지점' 이 없다 — undo/redo 와 같은 규칙으로 기준을 비운다.
           여기서 lastJson 을 지금 상태로 맞추면 바로 이어지는 begin() 이
           '같은 상태' 로 걸러지며 되돌릴 기준을 잃는다 (예: PIP 탭→핀치, 크기 조절이 Undo 불가) */
        this.lastJson = null;
      } else {
        this.lastJson = json;
      }
      this._emit();
    }

    /* 편집이 끝난 뒤 현재 상태를 기준값으로 맞춘다 (새 문서 열기 등) */
    reset() {
      this.past = [];
      this.future = [];
      this.gesture = false;
      /* 새 문서의 첫 편집도 되돌릴 수 있어야 한다 — 기준 상태는 비워 둔다 */
      this.lastJson = null;
      this._emit();
    }

    canUndo() { return this.past.length > 0; }
    canRedo() { return this.future.length > 0; }

    undo() {
      if (!this.past.length || !this.apply) return false;
      const current = this.snapshot();
      const entry = this.past.pop();
      if (current) this.future.push({ json: JSON.stringify(current), label: entry.label, at: Date.now() });
      const state = JSON.parse(entry.json || 'null');
      if (!state) return false;
      this.apply(SE.state.fromJSON(state));
      /* 되돌린 뒤의 편집은 새 기록이다 — 다음 before() 가 반드시 쌓이고,
         그때 future(다시 실행)가 지워져 이전 Redo 가 무효화된다. */
      this.lastJson = null;
      if (this.future.length > LIMIT) this.future.shift();
      this._emit();
      return true;
    }

    redo() {
      if (!this.future.length || !this.apply) return false;
      const current = this.snapshot();
      const entry = this.future.pop();
      if (current) this.past.push({ json: JSON.stringify(current), label: entry.label, at: Date.now() });
      const state = JSON.parse(entry.json || 'null');
      if (!state) return false;
      this.apply(SE.state.fromJSON(state));
      this.lastJson = null;
      this._emit();
      return true;
    }

    _emit() {
      try { this.onChange(this); } catch (e) { /* ignore */ }
    }
  }

  SE.History = History;
  SE.history = new History();
})(window);
