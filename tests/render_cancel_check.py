"""비동기 렌더를 실제 HTTP로 취소하고 FFmpeg 종료 및 임시 파일 정리를 확인한다."""
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "local"))
import server


def wait_until(check):
    limit = time.monotonic() + 15
    while time.monotonic() < limit:
        if check():
            return
        time.sleep(0.02)
    raise AssertionError("렌더 상태 변경 시간 초과")


def run(base, queued):
    def request(path, data=None):
        req = Request(base + "/render?" + path, data=data, headers={"Content-Type": "application/json"})
        with urlopen(req, timeout=10) as res:
            return json.load(res)

    payload = {"videoPath": str(ROOT / "web/samples/sample-1.mp4"),
               "project": {"version": 3, "clips": [{"kind": "video", "start": 0, "end": 4}],
                           "output": {"width": 1080, "height": 1920, "fps": 30}}}
    if queued:
        for _ in range(2):
            server.RENDER_SLOTS.acquire()
    try:
        job_id = request("async=1", json.dumps(payload).encode())["job"]
        job = server.JOBS[job_id]
        output = Path(job["workdir"])
        if queued:
            assert job["state"] == "queued"
        else:
            wait_until(lambda: "process" in job)
            proc = job["process"]
            assert proc.poll() is None
        query = "job=" + job_id
        assert request(query + "&cancel=1", b"")["state"] == "cancelled"
    finally:
        if queued:
            for _ in range(2):
                server.RENDER_SLOTS.release()
    wait_until(lambda: not output.exists())
    assert request(query)["state"] == "cancelled"
    if not queued:
        assert proc.poll() is not None
    print("대기 중 취소 통과" if queued else "실행 중 취소 및 FFmpeg 종료 통과")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as cache, server.build_server(port=0, cache_dir=cache, auth_token="") as httpd:
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        for queued in (True, False):
            run(f"http://127.0.0.1:{httpd.server_port}", queued)
        httpd.shutdown()
