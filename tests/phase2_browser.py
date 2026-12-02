#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""2차(v31) 브라우저 검증 — 저장 복구 · 다중 탭 충돌 · 자막 교정 · 무음 미리 듣기 · 샘플 시작

e2e_web.py 가 다루지 않는 '이번 릴리스'의 사용자 흐름만 따로 확인한다.
  · 샘플 3클립으로 바로 시작
  · 자막 목록 교정(한 줄 수정·이전/다음·SRT 내보내기)
  · 기기 저장 실패 → 미저장 파일명 + 즉시 project.json 백업
  · 두 탭 동시 편집 → 충돌 감지·사본 보존·저장 상태 배지
  · V1·V2·A2·PIP·BGM 전 트랙 누락 감지 → 다시 연결
  · 무음 후보 미리 듣기 → 고른 구간만 자르기 (모의 엔진)

사용: python3 tests/phase2_browser.py
필요: playwright(python) + chromium
"""
from __future__ import annotations

import functools
import http.server
import os
import threading

from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB_DIR = os.path.join(ROOT, "web")
MEDIA = os.path.join(ROOT, "tests", "media")
CLIP = os.path.join(MEDIA, "clip_landscape.mp4")
CLIP2 = os.path.join(MEDIA, "clip_portrait.mp4")
PHOTO = os.path.join(MEDIA, "photo_portrait.png")
PORT = 8137

PASS, FAIL = [], []


def check(name, cond, detail=""):
    (PASS if cond else FAIL).append(name + ((" — " + detail) if detail else ""))
    print(f"  {'✅' if cond else '❌'} {name}{(' — ' + detail) if detail else ''}")
    return bool(cond)


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def serve():
    handler = functools.partial(Quiet, directory=WEB_DIR)
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def main():
    srv = serve()
    base = f"http://127.0.0.1:{PORT}/index.html"
    errors = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get("XYNX_CHROME") or None)
        ctx = browser.new_context(viewport={"width": 1280, "height": 900}, accept_downloads=True)
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
        page.on("console", lambda m: errors.append("console: " + m.text) if m.type == "error" else None)

        # ---------------------------------------------------------- 1) 샘플 3클립
        print("\n[1] 샘플 3클립으로 바로 시작")
        page.goto(base + "?new=1")
        page.wait_for_function("!!(window.SE && SE.ui && __shorts.ready)", timeout=20000)
        page.evaluate("SE.ui.openMediaImport()")
        check("미디어 화면에 샘플 시작 버튼", page.locator("#miSample").is_visible())
        page.click("#miSample")
        page.wait_for_function("__shorts.project.clips.length >= 3", timeout=45000)
        names = page.evaluate("__shorts.project.clips.map(c => c.name)")
        check("샘플 클립 3개가 타임라인에 들어간다", len(names) == 3, str(names))
        durations = page.evaluate("__shorts.project.clips.map(c => c.sourceDuration)")
        check("샘플 클립 길이(4초)가 읽힌다", all(abs(d - 4) < 0.2 for d in durations), str(durations))

        # ---------------------------------------------------------- 2) 자막 목록 교정
        print("\n[2] 자막 목록 교정 · SRT")
        page.evaluate("SE.ui.addSubtitleAtPlayhead()")
        page.wait_for_timeout(300)
        page.evaluate("SE.ui.addSubtitleAtPlayhead()")
        page.wait_for_timeout(300)
        page.evaluate("SE.ui.openCaptionList(0)")
        page.wait_for_timeout(300)
        check("자막 목록 시트", page.locator("#sheetTitle").text_content() == "자막 목록 교정")
        check("자막 2줄이 한 화면에", page.locator(".cap-row").count() == 2, str(page.locator(".cap-row").count()))
        page.fill("[data-cap-text='0']", "교정한 첫 자막")
        page.wait_for_timeout(250)
        check("한 줄 수정이 프로젝트에 반영", page.evaluate("__shorts.project.subtitles[0].text") == "교정한 첫 자막")
        page.click("#capNext")
        page.wait_for_timeout(250)
        check("다음 자막으로 이동", page.locator(".cap-count").text_content().strip() == "2 / 2",
              page.locator(".cap-count").text_content())
        with page.expect_download() as dl:
            page.click("#capSrt")
        srt_name = dl.value.suggested_filename
        srt_text = open(dl.value.path(), encoding="utf-8").read()
        check("SRT 파일명·내용", srt_name.endswith(".srt") and "-->" in srt_text and "교정한 첫 자막" in srt_text,
              srt_name)
        page.evaluate("SE.ui.closeSheet()")

        # ---------------------------------------------------------- 3) 무음 후보 미리 듣기
        print("\n[3] 무음 후보 미리 듣기 → 고른 구간만 자르기")
        page.evaluate("""() => {
          SE.ai.features = async () => ({ autoCut: { installed: true } });
          SE.ai.autoCut = async () => ({ ok: true, hasAudio: true, silences: [{start: 1, end: 2}] });
        }""")
        before = page.evaluate("SE.state.duration(__shorts.project)")
        page.evaluate("SE.ui.openAutoCutSheet('all')")
        page.wait_for_timeout(250)
        page.click("#btnDetectSilence")
        page.wait_for_timeout(900)
        cands = page.locator(".ac-cand").count()
        check("무음 후보 목록", cands >= 3, str(cands))
        page.click("[data-acprev='0']")
        page.wait_for_timeout(400)
        check("미리 듣기 재생 상태", page.locator(".ac-cand.playing").count() == 1)
        page.evaluate("SE.ui.stopSilencePreview()")
        page.click("#btnApplyCands")
        page.wait_for_timeout(600)
        after = page.evaluate("SE.state.duration(__shorts.project)")
        check("고른 무음(1초×3)만큼 짧아진다", abs((before - after) - 3.0) < 0.05, f"{before} → {after}")
        page.evaluate("SE.ui.closeSheet()")

        # ---------------------------------------------------------- 4) 저장 상태 · 미저장 파일
        print("\n[4] 저장 상태 배지 · 기기 저장 실패 → JSON 백업")
        page.wait_for_function("SE.storage.saveStatus().status === 'saved'", timeout=15000)
        check("저장 상태 배지 saved", page.get_attribute("#saveChip", "data-state") in ("saved", "idle"),
              page.get_attribute("#saveChip", "data-state"))
        page.evaluate("SE.history.before('테스트 변경'); __shorts.project.aspect = '1:1'; SE.ui.markDirty();")
        check("변경 직후 배지 dirty", page.get_attribute("#saveChip", "data-state") == "dirty",
              page.get_attribute("#saveChip", "data-state"))
        page.wait_for_function("SE.storage.saveStatus().status === 'saved'", timeout=15000)
        page.evaluate("SE.storage.saveMedia = async () => false;")
        page.set_input_files("#fileMedia", PHOTO)
        page.wait_for_function("document.getElementById('sheetTitle').textContent === '저장 상태'", timeout=25000)
        listed = page.locator(".storage-list li b").all_text_contents()
        check("미저장 파일명을 보여 준다", any("photo_portrait" in n for n in listed), str(listed))
        with page.expect_download() as dljson:
            page.click("#btnBackupJson")
        check("즉시 project.json 백업", dljson.value.suggested_filename.endswith("-project.json"),
              dljson.value.suggested_filename)
        backup = open(dljson.value.path(), encoding="utf-8").read()
        check("백업에 편집 내용이 들어 있다", '"aspect"' in backup and '"subtitles"' in backup)
        page.evaluate("SE.ui.closeSheet()")
        page.close()   # 다음 절은 '두 탭' 만 남겨 서로 간섭하지 않게 한다

        # ---------------------------------------------------------- 5) 두 탭 충돌
        print("\n[5] 두 탭 동시 편집 — 충돌 감지 · 사본 보존")
        p1 = ctx.new_page()
        p1.on("pageerror", lambda e: errors.append("p1 pageerror: " + str(e)))
        p1.goto(base + "?new=1")
        p1.wait_for_function("!!(window.SE && __shorts.ready)", timeout=20000)
        p1.set_input_files("#fileMedia", CLIP)
        p1.wait_for_function("__shorts.project.clips.length > 0", timeout=30000)
        p1.wait_for_timeout(700)
        p1.evaluate("__shorts.project.clips[0].name = '탭1 원본'; SE.ui.markDirty();")
        p1.wait_for_function("SE.storage.saveStatus().status === 'saved'", timeout=15000)

        p2 = ctx.new_page()
        p2.on("pageerror", lambda e: errors.append("p2 pageerror: " + str(e)))
        p2.goto(base)
        p2.wait_for_function("!!(window.SE && __shorts.ready)", timeout=20000)
        p2.wait_for_timeout(1200)
        p2.evaluate("SE.storage.loadProject()")

        p1.evaluate("__shorts.project.clips[0].name = '탭1 최신'; SE.ui.markDirty();")
        p1.wait_for_function("SE.storage.saveStatus().status === 'saved'", timeout=15000)
        p2.evaluate("__shorts.project.clips[0].name = '탭2 늦은 편집';")
        conflict = p2.evaluate("SE.storage.saveProjectNow(__shorts.project)")
        check("늦은 쓰기가 충돌로 감지된다", bool(conflict) and conflict.get("conflict") is True, str(conflict))
        check("충돌 뒤 저장 상태", p2.evaluate("SE.storage.saveStatus().status") == "conflict",
              p2.evaluate("SE.storage.saveStatus().status"))
        check("배지가 충돌을 보여 준다", p2.get_attribute("#saveChip", "data-state") == "conflict",
              p2.get_attribute("#saveChip", "data-state"))
        projects = p2.evaluate("SE.storage.listProjects().then(x => x.map(p => p.name))")
        check("원본 + 사본이 함께 남는다", len(projects) == 2, str(projects))
        p1.reload()
        p1.wait_for_function("!!(window.SE && __shorts.ready)", timeout=20000)
        p1.wait_for_timeout(600)
        check("원본은 탭1 의 최신 편집 그대로", p1.evaluate("__shorts.project.clips[0].name") == "탭1 최신",
              p1.evaluate("__shorts.project.clips[0].name"))
        copy_id = conflict.get("copyId")
        copy_name = p2.evaluate(
            "() => SE.storage.switchProject(" + repr(copy_id) + ").then(() => SE.storage.loadProject()).then(x => x.project.clips[0].name)")
        check("탭2 편집은 사본으로 보존된다", copy_name == "탭2 늦은 편집", str(copy_name))
        after = p2.evaluate(
            "() => { __shorts.project.clips[0].name = '탭2 후속 편집'; return SE.storage.saveProjectNow(__shorts.project); }")
        check("충돌 뒤 탭2 저장은 사본으로 이어진다", after is True,
              p2.evaluate("SE.storage.saveStatus().status"))
        original_name = p2.evaluate(
            "() => SE.storage.switchProject(" + repr(conflict.get("id")) + ").then(() => SE.storage.loadProject()).then(x => x.project.clips[0].name)")
        check("원본은 여전히 탭1 것", original_name == "탭1 최신", str(original_name))
        p1.close()
        p2.close()

        # ---------------------------------------------------------- 6) 전 트랙 누락 복구
        print("\n[6] V1·V2·A2·PIP·BGM 누락 감지 → 다시 연결")
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)))
        page.on("console", lambda m: errors.append("console: " + m.text) if m.type == "error" else None)
        page.goto(base + "?new=1")
        page.wait_for_function("!!(window.SE && __shorts.ready)", timeout=20000)
        page.set_input_files("#fileMedia", CLIP)
        page.wait_for_function("__shorts.project.clips.length > 0", timeout=30000)
        page.evaluate("""() => {
          const S = SE.state, p = __shorts.project;
          p.pips.push(S.normalizePip({ mediaId: 'm_pip_x', kind: 'image', start: 0.2, duration: 1 }, p));
          const v2 = S.addTrack(p, 'video');
          v2.items.push(S.normalizeLayerItem({ mediaId: 'm_v2_x', kind: 'video', name: 'v2.mp4', start: 0, end: 1, tlStart: 0, trackId: v2.id }));
          const a2 = S.addTrack(p, 'audio');
          a2.items.push(S.normalizeAudioItem({ mediaId: 'm_a2_x', name: 'a2.m4a', start: 0, duration: 1, trackId: a2.id }, p));
          p.bgm.mediaId = 'm_bgm_x'; p.bgm.name = 'bgm.mp3'; p.bgm.duration = 3; p.bgm.trimEnd = 3;
          SE.ui.markDirty();
        }""")
        page.wait_for_timeout(900)
        page.evaluate("""async () => {
          for (const id of ['m_pip_x','m_v2_x','m_a2_x','m_bgm_x']) await SE.storage.deleteMedia(id);
        }""")
        page.reload()
        page.wait_for_function("document.getElementById('sheetTitle').textContent === '누락된 원본 연결'", timeout=20000)
        refs = page.evaluate("SE.storage.missingMediaRefs(SE.state.toJSON(__shorts.project), id => SE.library.has(id)).map(r => ({id: r.id, where: r.where}))")
        ids = sorted([r["id"] for r in refs])
        check("PIP·V2·A2·BGM 누락을 모두 감지", ids == ["m_a2_x", "m_bgm_x", "m_pip_x", "m_v2_x"], str(refs))
        wheres = " ".join(w for r in refs for w in r["where"])
        check("누락 위치를 이름으로 보여 준다", "PIP 1" in wheres and "V2" in wheres and "A2" in wheres and "BGM" in wheres, wheres)
        check("재연결 시트에 4줄", page.locator(".relink-row").count() == 4, str(page.locator(".relink-row").count()))
        page.click("[data-relink='m_v2_x']")
        page.set_input_files("#fileRelink", CLIP2)
        page.wait_for_timeout(2500)
        left = page.evaluate("SE.storage.missingMediaRefs(SE.state.toJSON(__shorts.project), id => SE.library.has(id)).map(r => r.id)")
        check("파일을 고르면 그 원본 참조가 연결된다", "m_v2_x" not in left, str(left))
        check("V2 레이어가 같은 원본을 쓴다", page.evaluate("SE.library.has('m_v2_x')"))

        # ---------------------------------------------------------- 7) 콘솔 오류
        print("\n[7] 콘솔 오류")
        noisy = [e for e in errors if "ERR_CONNECTION_REFUSED" not in e and "Failed to load resource" not in e]
        check("콘솔 오류 0 (엔진 미연결 제외)", len(noisy) == 0, str(noisy[:5]))
        browser.close()

    srv.shutdown()
    print(f"\n결과: {len(PASS)} 통과 · {len(FAIL)} 실패")
    if FAIL:
        print("실패 항목:")
        for f in FAIL:
            print("  -", f)
    return 1 if FAIL else 0


if __name__ == "__main__":
    raise SystemExit(main())
