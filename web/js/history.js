/* ============================================================
   history.js — 실행 취소 / 다시 실행 (스냅샷 스택)
   편집을 바꾸기 '직전' 상태를 쌓아 두고, Ctrl+Z / 상단 ↩ 로 되돌린다.
   드래그처럼 연속 입력은 begin()~end() 로 묶어 한 단계만 쌓는다.
   ============================================================ */
(function (global) {
  'use strict';

  const SE = (global.SE = global.SE || {});

  const LIMIT = 60;      /* 20단계 이상 요구 — 넉넉히 60 */

  class History {
    constructor() {
      this.past = [];
      this.future = [];
      this.gesture = false;
      this.getProject = null;
      this.apply = null;
      this.onChange = null;
      this.lastJson = '';
      this.labels = [];
    }

    bind(getProject, apply, onChange) {
      this.getProject = getProject;
      this.apply = apply;
      this.onChange = onChange || function () {};
      this.past = [];
      this.future = [];
      this.labels = [];
      try { this.lastJson = JSON.stringify(SE.state.toJSON(getProject())); } catch (e) { this.lastJson = ''; }
      this._emit();
    }

    snapshot() {
      try { return JSON.parse(JSON.stringify(SE.state.toJSON(this.getProject()))); } catch (e) { return null; }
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
      if (json === this.lastJson) return false;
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
      const snap = this.snapshot();
      if (snap) this.lastJson = JSON.stringify(snap);
      this._emit();
    }

    /* 드래그했지만 실제 변경이 없을 때: 방금 쌓은 항목을 되돌린다 */
    abort() {
      if (!this.gesture) return;
      this.gesture = false;
      const snap = this.snapshot();
      const json = snap ? JSON.stringify(snap) : '';
      const top = this.past[this.past.length - 1];
      if (top && top.json === json && !this.future.length) this.past.pop();
      this.lastJson = json;
      this._emit();
    }

    /* 편집이 끝난 뒤 현재 상태를 기준값으로 맞춘다 (새 문서 열기 등) */
    reset() {
      this.past = [];
      this.future = [];
      this.gesture = false;
      const snap = this.snapshot();
      this.lastJson = snap ? JSON.stringify(snap) : '';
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
      this.lastJson = entry.json;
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
      this.lastJson = entry.json;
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
