"""프로젝트 메뉴의 생성, 저장, 전환, 백업 복원과 실패 시 작업 보호를 확인한다."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread

from playwright.sync_api import sync_playwright, expect


class Static(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def check_menu(page, url, folder):
    page.goto(url)
    page.wait_for_function("window.__shorts && __shorts.ready")
    page.click("#btnQuickNew")
    expect(page.locator("#projectNewName")).to_be_focused()
    page.fill("#projectNewName", "첫 번째 작업")
    page.press("#projectNewName", "Enter")
    title = page.locator("#currentProjectName")
    expect(title).to_have_text("첫 번째 작업")
    page.click('#aspectChips [data-aspect="4:5"]')
    page.keyboard.press("Control+s")
    page.wait_for_function("SE.storage.saveStatus().status === 'saved'")
    page.click("#btnProjects")
    with page.expect_download() as dl:
        page.click("#btnProjectBackup")
    backup = Path(folder) / "백업.json"
    dl.value.save_as(backup)
    page.fill("#projectNewName", "두 번째 작업")
    page.click("#btnProjectNew")
    expect(title).to_have_text("두 번째 작업")
    page.click("#btnProjectSave")
    page.click("#btnProjects")
    expect(page.locator(".proj-card")).to_have_count(2)
    page.locator(".proj-open").filter(has_text="첫 번째 작업").click()
    expect(title).to_have_text("첫 번째 작업")
    assert page.evaluate("__shorts.project.aspect") == "4:5"
    page.reload()
    expect(title).to_have_text("첫 번째 작업")
    page.click("#btnProjects")
    with page.expect_file_chooser() as picker:
        page.click("#btnProjectFile")
    picker.value.set_files(str(backup))
    expect(title).to_have_text("백업")
    assert page.evaluate("__shorts.project.aspect") == "4:5"
    page.click("#btnProjects")
    expect(page.locator(".proj-card")).to_have_count(3)
    page.evaluate("SE.storage.flushProject = async () => false")
    page.click("#btnProjectNew")
    expect(page.locator("#projectLibrary")).to_be_visible()
    expect(title).to_have_text("백업")
    page.goto(url + "?new=1")
    page.wait_for_function("__shorts.ready")
    page.click("#btnProjects")
    expect(page.locator(".proj-card")).to_have_count(4)
    for width, height in [(1280, 800), (844, 390), (390, 844), (320, 568)]:
        page.set_viewport_size({"width": width, "height": height})
        assert page.evaluate("""() => ['.topbar', '.projects-card', '.project-files', '.projects-actions']
          .every(s => { const el = document.querySelector(s);
            return el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1;
          })"""), width
    page.keyboard.press("Escape")
    expect(page.locator("#btnProjects")).to_be_focused()
    print("프로젝트 메뉴 검증 통과")


if __name__ == "__main__":
    web = Path(__file__).resolve().parents[1] / "web"
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(Static, directory=str(web))) as httpd:
        Thread(target=httpd.serve_forever, daemon=True).start()
        with TemporaryDirectory() as tmp, sync_playwright() as pw:
            browser = pw.chromium.launch()
            check_menu(browser.new_page(service_workers="block"), f"http://127.0.0.1:{httpd.server_port}/", tmp)
            browser.close()
        httpd.shutdown()
