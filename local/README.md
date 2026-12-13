# 로컬 FFmpeg 렌더러 (v1.9)

편집 내역(`project.json`)과 미디어(영상·사진)를 받아 **선택한 비율(9:16·4:5·1:1·16:9)의
H.264/AAC MP4** 를 만드는 로컬 도구입니다. 외부 패키지 없이
**Python 3.8+ 표준 라이브러리 + ffmpeg 실행 파일**만 사용합니다.

v2 부터는 **여러 클립(영상+사진)·클립별 전환·자유 좌표 자막·색감(eq)·BGM 트랙**을 렌더하고,
원격 엔진을 위해 **4MB 병렬 청크 업로드 + 해시 미디어 캐시**를 제공합니다.

v1.5(1차 캡컷 패리티)는 **비주얼 이펙트 8종 · 크로마키 · PIP 오버레이(키프레임) · 자막 애니메이션 ·
내장 효과음 12종(`sfx.py`)·오디오 페이드·음성 프리셋·노이즈 감소·역재생·프리즈 프레임**을 추가했습니다.
효과음은 `local/sfx.py` 가 웹(`web/js/sfx.js`)과 **같은 수식**으로 WAV 를 만들어 amix 합니다.

v1.6(2차 AI 확장)은 **AI 누끼(`POST /remove-bg`) · AI 자동 자막(`POST /auto-captions`)** 을 추가했습니다.
두 기능은 `local/ai.py` 가 담당하고, 무거운 패키지(`rembg`·`faster-whisper`)는 **선택 설치**입니다.
없으면 서버는 200 + `ok:false, installed:false, hint, installCommand` 로 안내만 하고 나머지는 그대로 동작합니다.

v1.7(2026-12)은 **HEIC/HEIF 미리보기(`POST /preview/heic`)** 를 추가했습니다.
크롬·윈도우·안드로이드는 HEIC 사진을 `<img>` 로 못 그리므로, 편집기가 한 장을 이 엔드포인트로 보내
고화질 JPEG 을 받아 썸네일·캔버스에 썹니다(변환기: pillow-heif → macOS sips → ffmpeg, 모두 선택).

v1.8(2026-12)은 **무음 구간 자동 컷(`POST /auto-cut`, 별칭 `/detect-silence`)** 을 추가했습니다.
FFmpeg `silencedetect` 필터만 쓰므로 **추가 파이썬 패키지가 필요 없습니다** — `render.py` 의
`detect_silence()` 가 무음 구간과 남길 구간(keepSegments), 제거한 초를 돌려주고,
편집기가 그대로 V1 클립을 나누고 빈틈을 당깁니다. `/health` 의 `features.autoCut` 에
설치 여부·기본 감도(-35dB · 0.45초 · 0.08초)가 들어 있습니다.

`mcp_server.py` 는 같은 엔진을 **MCP(Model Context Protocol) 서버**로 노출합니다 —
Claude Desktop·Claude Code·Cursor 가 영상 편집 툴 16종을 직접 호출할 수 있습니다(로컬 stdio / 원격 `/mcp`).
→ [§8 MCP 서버](#8-mcp-서버-claude--cursor)

## 🚀 TX2(Jetson) + Tailscale — 한 줄 세팅

```bash
curl -fsSL https://raw.githubusercontent.com/kyuperduper/XynxWebEditor/main/local/setup-tx2.sh | bash
```

이 스크립트가 하는 일
1. **엔진 모듈 전부**(`server.py` `render.py` `mcp_server.py` `sfx.py` `ai.py`)를 내려받고 **임포트 검사**까지 수행
   (예전에는 `server.py`·`render.py` 만 받아 `ModuleNotFoundError: No module named 'mcp_server'` 가 났습니다)
2. `python3`(3.7+) · `ffmpeg`(또는 `FFMPEG_BIN`) · 한글 폰트(`fonts-nanum`) 확인, 없으면 `apt-get install`
3. `/etc/systemd/system/xynx-render.service` 생성 → `Restart=always`, `127.0.0.1:4789` 바인딩
   (systemd 가 없는 Docker·WSL·CI 에서는 `nohup` 백그라운드 실행 + `xynx-render.pid` 로 대체)
4. `tailscale serve --bg 4789` → `https://<기기>.<tailnet>.ts.net` 주소 추출
5. (선택) `--with-ai` → `faster-whisper` · `rembg` · `onnxruntime` 설치 (기본은 설치 안 함 — 가볍게 유지)
5. 로컬/원격 `/health` 확인 후 웹앱에 넣을 주소 출력

`curl … | bash` 파이프 실행 검증: `python3 tests/test_setup_pipe.py`

저장소를 이미 받았다면 `bash local/setup-tx2.sh`.

| 옵션 | 설명 |
|---|---|
| `--port 4789` | 엔진 포트 |
| `--python /usr/bin/python3.10` | 사용할 파이썬 |
| `--dir /경로/local` | `server.py` 폴더 |
| `--no-tailscale`, `--no-apt` | 해당 단계 건너뛰기 |
| `--print-url` | URL 만 출력 |

세팅 후 웹앱 상단 배지(또는 ⚙)를 눌러 주소를 넣고 `[연결 확인]` → `[저장]`.
아래 링크를 열면 자동 저장됩니다.

```
https://kyuperduper.github.io/XynxWebEditor/web/?engine=https://<기기>.<tailnet>.ts.net
```

> 엔진은 `127.0.0.1` 에만 열리고 Tailscale serve 가 HTTPS 로 감쌉니다.
> 주소는 브라우저 `localStorage`(`xynx_engine_url`)에만 저장됩니다.

## 🍏 macOS — 로그인할 때 로컬 엔진 자동 시작 (launchd)
맥에서 `python3 server.py` 를 매번 켜지 않도록 **로그인 시 자동 시작 + 종료 시 자동 재시작**으로 등록합니다.
`sudo` 는 필요 없고(사용자 LaunchAgent), 여러 번 실행해도 안전합니다.

```bash
cd shorts-editor
git pull

bash local/install-mac-service.sh          # 설치 · 시작 · /health(200) 확인
bash local/uninstall-mac-service.sh        # 해제 (--purge-logs 로 로그도 삭제)
bash local/install-mac-service.sh --dry-run      # plist·launchctl 명령만 미리 보기
```

Finder 더블클릭: `local/install-mac-service.command` · `local/uninstall-mac-service.command`

| 항목 | 값 |
|---|---|
| Label | `com.xynx.webeditor.local` (다른 값: `XYNX_LAUNCHD_LABEL`) |
| plist | `~/Library/LaunchAgents/com.xynx.webeditor.local.plist` |
| 로그 | `~/Library/Logs/xynx-local-engine.log` (`StandardOutPath` = `StandardErrorPath`) |
| 실행 | `<python3 절대경로> <저장소>/local/server.py --host 127.0.0.1 --port 4789 --ffmpeg <절대경로>` |
| `PATH` | `/opt/homebrew/bin`(Apple Silicon) + `/usr/local/bin`(Intel) + `/usr/bin:/bin:/usr/sbin:/sbin` + 설치 시 PATH |
| `RunAtLoad` | `true` — 로그인하면 바로 켜짐 |
| `KeepAlive` | `true` — 죽으면 launchd 가 다시 켬(`ThrottleInterval` 10초) |

| 옵션 | 설명 |
|---|---|
| `--port 4789` | 엔진 포트 (기본 4789) |
| `--python /경로/python3` | Homebrew·pyenv 등 특정 파이썬 |
| `--ffmpeg /경로/ffmpeg` | ffmpeg 직접 지정 (기본: PATH → Homebrew → /usr/bin) |
| `--no-start` | plist 만 만들고 등록은 다음 로그인까지 미룸 |
| `--dry-run` | 아무것도 쓰지 않고 plist 원문과 `launchctl` 명령만 출력 |
| `-y`, `--yes` | ffmpeg 가 없어도 묻지 않고 설치 |

- **ffmpeg 가 없으면** `brew install ffmpeg` 를 명확히 안내하고, 계속 설치할지 묻습니다(터미널이 아니면 경고만 하고 진행).
  엔진은 ffmpeg 없이도 뜨므로 편집기·`/health` 는 정상이고 MP4 렌더만 실패합니다 — 나중에 ffmpeg 를 설치하면 다음 로그인부터 자동으로 잡힙니다.
- **재설치**는 `launchctl bootout gui/<uid>/<Label>` → `bootstrap gui/<uid> <plist>` 순서로 합니다(구버전 macOS 는 `bootstrap` 실패 시 `launchctl load -w` 로 폴백).
- 설치 직후 **`http://127.0.0.1:4789/health` 를 최대 20초 확인**하고 결과를 출력합니다. 응답이 없으면 plist 는 그대로 두고 로그 확인 방법과 **종료 코드 3** 을 돌려줍니다(KeepAlive 가 계속 재시도).

```bash
curl -s http://127.0.0.1:4789/health
launchctl print gui/$(id -u)/com.xynx.webeditor.local
tail -n 40 ~/Library/Logs/xynx-local-engine.log
```

| 증상 | 해결 |
|---|---|
| `/health` 가 200 이 아니다 | `tail -n 40 ~/Library/Logs/xynx-local-engine.log` — 대개 ffmpeg 경로·포트 충돌 |
| 4789 를 다른 앱이 쓴다 | `bash local/install-mac-service.sh --port 4790` 후 편집기 ⚙ 주소 변경 |
| 저장소 폴더를 옮겼다 | 경로가 박혀 있으므로 다시 설치 (`uninstall` 후 `install`) |
| `bootstrap` 실패 | `launchctl print gui/$(id -u)/com.xynx.webeditor.local` · `plutil -lint` 로 plist 확인 |
| 자동 시작을 잠시 끄고 싶다 | `launchctl bootout gui/$(id -u)/com.xynx.webeditor.local` (plist 유지 — 다음 로그인에 다시 켜짐) |

검증: `python3 tests/test_mac_service.py` — 리눅스에서도 **가짜 `launchctl` + 임시 HOME** 으로 실제 `launchctl` 호출 직전까지,
그리고 진짜 `server.py` 로 `/health` 200 경로까지 확인합니다.

## 1. 준비

- **macOS**: `brew install ffmpeg`
- **Windows**: <https://www.ffmpeg.org/download.html> 의 빌드를 풀어 `bin` 을 PATH 에 추가
- **Linux**: `sudo apt install ffmpeg`
- Python 3.8+ (Windows 설치 시 *Add python.exe to PATH*)

`--ffmpeg` 옵션으로 실행 파일 경로를 직접 줄 수도 있습니다.

## 2. 서버 실행

```bash
cd shorts-editor/local
python3 server.py                 # 기본 127.0.0.1:4789
python3 server.py --cache-dir ~/.cache/xynx-media
```

```
XynxWebEditor 로컬 렌더러 v1.4.0
  주소: http://127.0.0.1:4789/   (health: /health)
  ffmpeg: /usr/bin/ffmpeg
  자막 폰트: Noto Sans CJK KR
  미디어 캐시: /…/local/.media_cache (0개)
```

<http://127.0.0.1:4789/health> 에서 `"status": "ok"` 확인.

**편집기까지 같은 오리진에서 열기** — 브라우저의 로컬 네트워크 차단을 피하는 가장 확실한 길:

```
http://127.0.0.1:4789/app/
```

공개(GitHub Pages) 편집기에서 127.0.0.1 엔진을 부르면 최신 Chrome 은 '로컬 네트워크 접근'
권한을 요구합니다. 사이트 설정에서 허용하거나, 위 `/app/` 경로 또는 원격(Tailscale) 엔진을 쓰세요.

| 옵션 | 설명 |
|---|---|
| `--port 4789` | 포트 |
| `--host 127.0.0.1` | 바인드 주소 |
| `--ffmpeg /경로/ffmpeg` | ffmpeg 직접 지정 |
| `--font-family`, `--font-file`, `--font-dir` | 자막 폰트 지정 |
| `--cache-dir /경로` | 업로드 미디어 캐시 폴더 (기본 `local/.media_cache`, 환경변수 `XYNX_CACHE_DIR`) |
| `XYNX_CACHE_MAX_BYTES` | 업로드 미디어 캐시 전체 상한 (기본 20GB). 넘으면 오래 안 쓴 것부터 지움 (15분 안에 쓴 것은 남김) |
| `XYNX_FONT_ROOT` | 렌더 요청의 `fontDir`·`fontFile` 로 쓸 수 있는 폰트 폴더 추가 (기본: 동봉 폰트·시스템 폰트 폴더만) |
| `XYNX_PART_MAX_AGE_SEC` | 조립되지 않은 업로드 조각을 남겨 두는 시간 (기본 86400초 = 하루) |

## 3. CLI 렌더 (브라우저 없이)

```bash
# 멀티 클립: 클립 순서대로 --clip 을 반복 (사진 포함)
python3 render.py \
  --clip a.mp4 --clip b.mp4 --clip photo.png \
  --project project.json --bgm bgm.mp3 --out out.mp4

# v1 프로젝트(segments)는 원본 하나만 주면 됩니다
python3 render.py --video legacy.mp4 --project v1.json --out out.mp4
```

```
렌더링 중 [############################] 100.0%
완료: /Users/me/Videos/out.mp4
  해상도 1080x1920 · 12.3초 · 7.5MB · 24.1초 소요
  클립 3개(사진 1개) · 자막 2개 · 폰트 Noto Sans CJK KR · 전환 2개 · BGM 믹싱
```

| 옵션 | 설명 |
|---|---|
| `--clip` (반복) | 클립 미디어 경로 — project.clips 순서와 같아야 합니다 |
| `--video` | v1 단일 원본 (`segments` 호환) |
| `--project`, `--out` | 편집 내역 / 출력 파일 |
| `--crf 16`, `--preset slow` | 화질·속도 |
| `--bgm bgm.mp3` | BGM 파일 |
| `--check` | ffmpeg·폰트·기능 감지 |
| `--json` | 결과를 JSON 으로 |
| `--extract-audio`, `--audio-format m4a\|mp3\|wav`, `--start`, `--end` | 오디오만 추출 |

### 오디오만 추출
```bash
python3 render.py --clip clip.mp4 --extract-audio --out voice.m4a
python3 render.py --clip clip.mp4 --extract-audio --audio-format mp3 --start 2.5 --end 7.0 --out voice.mp3
```

## 4. HTTP API

| 메서드 | 경로 | 설명 |
|---|---|---|
| `GET` | `/health` | 상태·ffmpeg·폰트·기능·업로드 캐시 통계 |
| `GET` | `/upload/check?key=&name=&size=` | 해시 키로 이미 올린 파일인지 확인 (`cached`, `mediaId`, `haveParts`) |
| `POST` | `/upload/chunk` | 4MB 청크 업로드. 헤더 `X-Upload-Key/Name/Index/Total/Size`, 본문 raw bytes. 마지막 조각 응답에 `done:true, mediaId` |
| `POST` | `/render` | JSON `{project, media:{<clip.mediaId>:<uploadMediaId>}, bgm, name}` 또는 multipart(`project`, `clip_0…`, `bgm`) |
| `POST` | `/render?async=1` | 즉시 `{job}` 반환 → 폴링 |
| `GET` | `/render?job=<id>` | `{state, progress, result}` |
| `GET` | `/render?job=<id>&download=1` | 완성 MP4 |
| `POST` | `/extract-audio` | multipart `video` + `start`/`end`(선택) + `format` |
| `POST` | `/auto-captions` | **AI 자동 자막** — JSON `{mediaId\|path, language:"auto\|ko\|en", model}` 또는 multipart `file` → `{segments[{start,end,text}], srt}` |
| `POST` | `/remove-bg` | **AI 누끼** — 이미지는 누끼 PNG(`Content-Type: image/png`), 영상은 마스크 MP4 경로(`maskPath`) |
| `POST` | `/preview/heic` | **HEIC/HEIF → 고화질 JPEG** — JSON `{mediaId\|path}` 또는 multipart `file` → `Content-Type: image/jpeg` (`?format=json` 이면 `{engine,bytes,width,height}`) |
| `POST` | `/auto-cut` · `/detect-silence` | **무음 구간 자동 컷** — JSON `{mediaId\|path, noiseDb:-35, minSilenceSec:0.45, padSec:0.08}` 또는 multipart `file` → `{ok, durationSec, silences[{start,end}], keepSegments[{start,end}], removedSec, hasAudio}` |
| `POST` | `/ai/chat` | **내장 AI 편집 채팅용 LLM 프록시** — `{provider, baseUrl, apiKey, model, messages, system}` → `{ok, reply, model, usage}` (Anthropic 등 CORS 차단 우회, 키는 저장하지 않음) |
| `POST` | `/mcp` | MCP(JSON-RPC 2.0) — 원격 AI 클라이언트. `initialize`·`tools/list`·`tools/call` |
| `GET` | `/upload/stats` | 업로드 횟수·바이트·캐시 히트 |
| `GET` | `/app/` | 웹 편집기 정적 파일 (엔진과 같은 오리진) |
| `GET` | `/suno/status?deep=1` | **Suno MCP 연결 상태** — `{connected, expiresAt, scope, clientId, resource}` (`deep=1` 이면 `tools/list` 까지) |
| `POST` | `/suno/auth/start` | `{origin, redirect}` → `{authUrl, state, redirectUri, clientId}` — OAuth 2.0 PKCE(S256) 로그인 URL |
| `GET` | `/suno/auth/callback` | `code`·`state` → 토큰 교환 후 **팝업을 닫는 HTML**(결과를 편집기 오리진으로 `postMessage`) |
| `POST` | `/suno/auth/logout` | 토큰 폐기(가능하면) + `~/.xynx/suno-auth.json` 삭제 |
| `GET` | `/suno/tools` | `tools/list` — 생성/대기/조회/다운로드 툴 이름과 스키마 |
| `POST` | `/suno/generate` | `{prompt, style, lyrics, title, instrumental, bpm, duration}` → `{ids, clips}` (완료 대기 없음) |
| `GET` | `/suno/generate?ids=a,b&timeout=20` | `{clips:[{id,status,audioUrl,duration}], done}` — 4초 간격 폴링용 |
| `POST` | `/suno/fetch` | `{url}` → 완성 오디오를 `~/.xynx/suno-cache` 로 내려받고 `{id, url:'/suno/audio/<id>', size}` |
| `GET` | `/suno/audio/<id>` · `/suno/audio?url=` | 캐시된 오디오 스트리밍(`audio/mpeg`) · CDN URL 프록시(허용 호스트만) |

`Access-Control-Allow-Origin` 을 요청한 페이지로 돌려주고, `X-Upload-*` 헤더와
Private Network Access 프리플라이트를 허용합니다.

### curl 예시
```bash
# 상태
curl http://127.0.0.1:4789/health

# 캐시 확인
KEY="sha256:$(sha256sum clip.mp4 | cut -d' ' -f1)"
curl "http://127.0.0.1:4789/upload/check?key=$KEY&name=clip.mp4&size=$(stat -f%z clip.mp4)"

# 청크 업로드 (0번 조각, 4MB)
dd if=clip.mp4 of=part0.bin bs=4m count=1
curl -X POST --data-binary @part0.bin \
  -H "X-Upload-Key: $KEY" -H "X-Upload-Name: clip.mp4" \
  -H "X-Upload-Index: 0" -H "X-Upload-Total: 3" -H "X-Upload-Size: 12582912" \
  http://127.0.0.1:4789/upload/chunk
# → 마지막 조각이 오면 {"done":true,"mediaId":"up_..."}

# 업로드된 mediaId 로 렌더
curl -X POST -H 'Content-Type: application/json' \
  -d "{\"project\":$(cat project.json),\"media\":{\"m1\":\"up_xxxx\"},\"name\":\"demo\"}" \
  "http://127.0.0.1:4789/render?async=1"

# AI 자동 자막 (엔진이 faster-whisper 를 알고 있을 때)
curl -X POST -H 'Content-Type: application/json' \
  -d '{"path":"/abs/clip.mp4","language":"ko"}' \
  http://127.0.0.1:4789/auto-captions

# AI 누끼 — 이미지 → PNG
curl -X POST -H 'Content-Type: application/json' \
  -d '{"path":"/abs/photo.png"}' -o photo-nukgi.png \
  http://127.0.0.1:4789/remove-bg

# AI 누끼 — 영상 → 마스크 MP4 (미디어 옆 <이름>.matte.mp4)
curl -X POST -H 'Content-Type: application/json' \
  -d '{"path":"/abs/clip.mp4","fps":10}' \
  http://127.0.0.1:4789/remove-bg
```

AI 패키지가 없으면 두 엔드포인트 모두 `200 {ok:false, installed:false, hint, installCommand}` 를 돌려줍니다.

### 무음 구간 자동 컷 (`POST /auto-cut`)

말이 없는 구간을 찾아 잘라내는 데 필요한 정보만 돌려줍니다 (편집은 편집기가 합니다).
`padSec` 는 **말소리 앞뒤로 남겨 둘 여유(초)** — 무음 양 끝에서 그만큼은 지우지 않습니다.

```bash
# mediaId(청크 업로드) 또는 path(허용 폴더 안 미디어) 로 호출
curl -X POST -H 'Content-Type: application/json' \
  -d '{"path":"/abs/talk.mp4","noiseDb":-35,"minSilenceSec":0.45,"padSec":0.08}' \
  http://127.0.0.1:4789/auto-cut
# → {"ok":true,"durationSec":42.1,"silences":[{"start":1.5,"end":3.0},…],
#    "keepSegments":[{"start":0,"end":1.58},…],"removedSec":11.8,"hasAudio":true}
```

- 오디오 트랙이 없으면 `hasAudio:false` + 무음 0개 · `keepSegments:[{0, length}]` 로 답합니다.
- `padSec:0` 이면 무음을 그대로 지우고, 키우면 말소리 옆 숨 쉴 틈을 더 남깁니다.
- 0.12초보다 짧은 남길 조각은 버려 1~2프레임짜리 클립이 양산되지 않습니다.
- `mediaId` 는 `/upload/chunk` 로 올린 것만, `path` 는 허용 미디어 폴더 안만 (`/auto-captions`·`/remove-bg` 와 같은 검증).

multipart 로 한 번에 보내는 예전 방식도 그대로 지원합니다(클라이언트 폴백용).

### HEIC / HEIF 미리보기 (`POST /preview/heic`)

아이폰 Safari(17+)는 HEIC 사진을 `<img>` 로 바로 그리지만 **크롬·엣지·윈도우·안드로이드**는
못 그립니다. 그때 편집기가 이 엔드포인트로 한 장을 보내 **JPEG 미리보기**를 받아
썸네일·캔버스·필름스트립에 씁니다. 원본 HEIC 파일은 그대로 프로젝트에 남습니다.

```bash
curl -X POST --data-binary @IMG_0001.heic \
  -H 'Content-Type: image/heic' \
  "http://127.0.0.1:4789/preview/heic?format=json"
# { "ok": true, "engine": "pillow-heif", "bytes": 184320, "width": 4032, "height": 3024 }
```

변환기는 **① `pillow-heif`(선택 설치) → ② macOS `sips` → ③ `ffmpeg`** 순서로 시도하고,
실제로 쓴 것을 `X-Preview-Engine` 헤더로 알려줍니다. 셋 다 없으면 `422` + 설치 안내입니다.
가장 화질이 좋은 것은 pillow-heif 이므로, 가능하면 `pip install pillow-heif` 를 권합니다.

### 내장 AI 편집 프록시 (`POST /ai/chat`)

편집기 상단바 **[AI]** 채팅이 쓰는 통로입니다. 브라우저는 Anthropic 처럼 CORS 를 막는 API 를
직접 부를 수 없고, 커스텀/로컬 서버 주소도 그대로 열려 있지 않습니다. 엔진이 대신 호출합니다.

```bash
curl -X POST -H 'Content-Type: application/json' \
  -d '{
    "provider": "anthropic",
    "apiKey": "sk-ant-...",
    "model": "claude-sonnet-4-5",
    "system": "너는 영상 편집 도우미다. JSON 으로만 답한다.",
    "messages": [{"role": "user", "content": "맨 앞 0.8초 페이드 넣어줘"}]
  }' \
  http://127.0.0.1:4789/ai/chat
# → {"ok":true,"proxy":true,"provider":"anthropic","model":"claude-sonnet-4-5","reply":"{...}","usage":{...}}
```

| 제공자 | 주소 | 준비물 |
|---|---|---|
| `openai` | `https://api.openai.com/v1/chat/completions` | `apiKey`, `model` |
| `anthropic` | `https://api.anthropic.com/v1/messages` (`x-api-key`·`anthropic-version` 자동) | `apiKey`, `model` |
| `custom` | `baseUrl` (예: `http://127.0.0.1:11434/v1` → `/chat/completions` 자동) | `baseUrl`, `model` (키는 선택) |

OpenCodex 모델 조회와 채팅은 편집기가 OpenCodex 주소 또는 해당 터널에 직접 요청합니다.

- **키는 요청 본문에서만** 쓰고 로그·디스크·응답에 남기지 않습니다(`/health`·캐시·stderr 어디에도 없음).
- **보호**는 `/mcp` 와 같은 가드입니다 — `Host`·`Origin` 이 허용 목록 밖이면 `403`, 원격(비루프백)은 `XYNX_MCP_TOKEN` 필요.
  GitHub Pages 의 편집기에서 부르려면 `XYNX_ALLOWED_ORIGINS=https://<아이디>.github.io` 를 설정하세요.
  (같은 오리진 `/app/` 으로 열면 설정 없이 됩니다. 키가 없어도 OpenAI 는 브라우저가 직접 부를 수 있습니다.)
- **주소 제한**: `http`/`https` 만, URL 안의 사용자·비밀번호 금지, `169.254.x`·클라우드 메타데이터 주소 거부, 리다이렉트 미추적.
- 요청은 `messages` 최대 24개·본문 512KB, 응답 대기 60초. 업스트림 오류는 `502 {ok:false, error}` 로 그대로 전달합니다.
임시 파일은 요청마다 지우고, 업로드 상한은 64MB 입니다.

### Suno MCP — AI 음악 만들기 (`/suno/*`)

편집기 **오디오 → AI 음악 (Suno)** 은 공식 Suno MCP(`https://api.suno.com/mcp`)를 이 엔진이 대신 호출합니다.
Python 표준 라이브러리만 쓰며(`local/suno_mcp.py`), **API 키가 아니라 Suno 계정 OAuth** 입니다.

```bash
python3 server.py                       # 127.0.0.1:4789 — /suno/* 포함
curl -s localhost:4789/suno/status      # {"connected": false, ...} — 아직 로그인 전

# 편집기에서 [Suno 로그인] 을 누르거나, 직접 URL 을 받아 브라우저에서 연다
curl -s -X POST localhost:4789/suno/auth/start \
  -H 'Content-Type: application/json' \
  -d '{"origin":"http://127.0.0.1:4789","redirect":"http://127.0.0.1:4789"}'
# → {"authUrl":"https://studio-api-prod.suno.com/api/v2/external/oauth/authorize/?..."}
```

| 항목 | 내용 |
|---|---|
| 인증 | OAuth 2.0 **PKCE(S256)** · `/.well-known/oauth-protected-resource/mcp` → 인가 서버 → 동적 클라이언트 등록(RFC 7591) · `refresh_token` 자동 갱신(만료 60초 전) |
| 전송 | **Streamable HTTP** — `initialize` → `notifications/initialized` → `tools/list` → `tools/call`, `Mcp-Session-Id` 유지, `application/json` 과 `text/event-stream`(SSE) 모두 파싱 |
| 툴 | 이름이 공개되어 있지 않아 `audio-create`·`audio-wait`·`audio-retrieve`·`audio-download` 후보를 정규화 매칭하고, 입력 스키마 속성에 맞춰 인자를 만듭니다 |
| 토큰 | `~/.xynx/suno-auth.json` (0600, 임시파일→`os.replace`) · 다른 곳은 `XYNX_SUNO_HOME` |
| 오디오 | `~/.xynx/suno-cache/<sha1>.mp3` — 같은 URL 은 다시 받지 않습니다 |
| 크레딧 | 생성은 **연결된 Suno 계정 크레딧**을 씁니다. 엔진은 사용자가 요청할 때만 호출합니다 |

환경 변수

| 변수 | 설명 |
|---|---|
| `XYNX_SUNO_HOME` | 토큰·오디오 캐시 폴더 (기본 `~/.xynx`) |
| `SUNO_CLIENT_ID` | 고정 OAuth 클라이언트 ID (없으면 시작할 때 동적 등록) |
| `XYNX_SUNO_RESOURCE` | MCP 주소 (기본 `https://api.suno.com/mcp`, 테스트용) |
| `XYNX_SUNO_AUDIO_HOSTS` | 추가로 내려받을 오디오 호스트 (테스트·사내 미러) |
| `XYNX_ALLOWED_ORIGINS` | GitHub Pages 편집기에서 부를 때 그 오리진 (`https://<아이디>.github.io`) |

- 콜백 주소(`/suno/auth/callback`)는 **요청이 도착한 오리진**으로 자동 등록됩니다.
  프록시(`server.js`) 뒤에 있어도 `redirect` 필드로 실제 엔진 오리진을 지정할 수 있습니다.
- `GET /suno/audio?url=` 은 **Suno CDN 호스트만** 허용하고 https 만 받습니다.

### Cloudflare Pages Functions (엔진 없이 같은 기능)

엔진이 없어도 저장소 루트의 `functions/suno/[[path]].js` 가 같은 `/suno/*` 를 제공합니다.
Cloudflare Dashboard 에서 **Build output directory `web`**, 환경 변수 **`SUNO_COOKIE_SECRET`**(32자 이상)만 넣으면 됩니다.
Workers 런타임에는 파일시스템이 없으므로 토큰은 **AES-GCM 암호화 + `HttpOnly; Secure; SameSite=Lax` 쿠키**에만 두고,
오디오는 저장하지 않고 CDN 에서 그대로 스트리밍합니다. 자세한 배포 절차는 상위 `README.md` §11 을 보세요.

## 5. 렌더 규격

| 항목 | 값 |
|---|---|
| 해상도 | `aspect` — 9:16 `1080×1920`(기본) / 4:5 `1080×1350` / 1:1 `1080×1080` / 16:9 `1920×1080` |
| 영상 | H.264 High@4.1, yuv420p, CRF 18, 30fps, `+faststart` |
| 오디오 | AAC 192kbps, 48kHz, stereo |
| 클립 | `trim` → `setpts`(배속) → `scale/crop`(cover+zoom/pan) → `eq`(색감) → `fps` |
| 전환 | `none`(concat) · `fade`(`fadeblack`) · `dissolve` · `wipeleft`, 0.1~1.0초(클립 절반 자동 제한) |
| BGM | `atrim(trimStart~trimEnd)` → `volume` → `adelay(trackStart)` → `apad` → `amix(normalize=0)` → `alimiter` |
| 자막 | ASS `\an5\pos(x·W, y·H)` (자유 좌표), 박스/외곽선, 짧은 변 1080 기준 크기 |
| 사진 | `-loop 1` 입력 + `trim=duration` (HEIC/HEIF 는 입력 직전에 JPEG 로 변환해 `-loop 1` 으로 끄는 문제를 피함) |
| 누끼 | 마스크 MP4(또는 PNG) `trim/setpts→fps→scale/crop→format=gray` → `alphamerge` → 배경(단색/`gblur`) `overlay` |
| 자동 자막 | faster-whisper 세그먼트 → 클립 원본 구간을 결과 타임라인 시각으로 환산 (`(t − clip.start)/speed + clipStart`) |

## 6. 미디어 캐시

```
<cache>/
├── index.json                 # key → {mediaId, path, name, size, created}
├── parts/<hash(key)>/00000.part  # 업로드 중 조각 (조립 후 삭제)
└── media/up_<id>_<name>       # 조립된 파일
```
- `mediaId = up_<sha1(key)[:12]>` — 같은 파일은 항상 같은 id.
- 조립 크기가 `X-Upload-Size` 와 다르면 오류로 처리하고 조각을 남깁니다.
- 서버를 재시작해도 `index.json` 으로 캐시가 유지됩니다.

## 7. 문제 해결

| 증상 | 해결 |
|---|---|
| `ffmpeg를 찾을 수 없습니다` | 설치 후 PATH, 또는 `--ffmpeg` |
| `포트 4789 가 이미 사용 중` | `--port 4790` |
| 한글이 네모(□) | `--font-file /경로/NotoSansKR-Regular.ttf` |
| 웹에서 "엔진 미연결" | 서버 실행/포트/방화벽, ⚙ 의 엔진 주소 확인 |
| 청크 업로드 실패 | 서버가 v1.3 인지 `/health` 의 `features.chunkedUpload` 확인 (없으면 multipart 로 자동 폴백) |
| 렌더가 느림 | `--preset veryfast`, 짧은 클립, 낮은 `--crf` 숫자(고화질) 주의 |
| 디스크가 참 | `--cache-dir` 를 바꾸거나 `media/`·`parts/` 정리 |

## 8. MCP 서버 (Claude Desktop · Claude Code · Cursor)

`local/mcp_server.py` 하나가 **stdio**(로컬 프로세스)와 **HTTP `/mcp`**(원격 · Streamable HTTP)를
같은 JSON-RPC 핸들러로 처리합니다. 외부 패키지 없이 Python 3.8+ 표준 라이브러리만 씁니다.
외부 AI 가 **project.json 파일**을 직접 만들고 고치고 렌더합니다.

> 편집기 안에서 말로 고치는 기능은 **내장 AI 편집**(상단바 `[AI]`, 위 `POST /ai/chat`)입니다.
> MCP 는 Claude Desktop·Cursor 처럼 **편집기 밖의 AI** 가 같은 엔진을 쓰게 하는 통로입니다.

### 툴 20종 (project.json v3 와 100% 호환)

| 툴 | 파라미터 | 하는 일 |
|---|---|---|
| `inspect_media` | `path` | 영상·사진·오디오 메타데이터(해상도·길이·fps·오디오 유무) |
| `create_project` | `project_path`, `aspect="9:16"`, `fps=30` | 빈 v3 프로젝트 생성 (덮어쓰지 않음) |
| `get_project` | `project_path` | 클립·전환·자막·BGM·PIP·효과음·트랙·총 길이 요약 (읽기 전용) |
| `add_clip` | `project_path`, `media_path`, `src_start=0`, `src_end`, `speed=1.0`, `color_preset="none"`, `zoom=1.0`, `pan_x=0.0`, `pan_y=0.0` | 영상/사진 클립 추가 (사진은 `src_end`=표시 초) |
| `set_transition` | `project_path`, `clip_index`, `type="dissolve"`, `duration=0.5` | clip_index → 다음 클립 전환 (none/fade/dissolve/wipeleft) |
| `add_subtitle` | `project_path`, `text`, `start`, `end`, `x=0.5`, `y=0.78`, `font_size=64`, `color="#FFFFFF"` | 자유 좌표 자막 |
| `set_subtitle_animation` | `project_path`, `sub_index`, `animation="pop"` | 자막 애니메이션 (none/fade/pop/slideUp/typewriter) |
| `set_bgm` | `project_path`, `audio_path`, `volume=0.35`, `loop=True`, `track_start=0` | BGM 설정 |
| `add_sfx` | `project_path`, `sfx_id`, `track_start`, `volume=0.8` | 내장 효과음 12종 배치 |
| `set_effect` | `project_path`, `clip_index`, `effect`, `intensity=0.7` | 비주얼 이펙트 8종 |
| `add_pip` | `project_path`, `media_path`, `track_start=0`, `duration=3.0`, `x=0.5`, `y=0.5`, `scale=0.35`, `opacity=1.0` | PIP 오버레이 |
| `set_chromakey` | `project_path`, `clip_index`, `color="#00FF00"`, `similarity=0.3`, `blend=0.1` | 크로마키 |
| `auto_captions` | `project_path`, `language="ko"`, `clip_index`, `model`, `overwrite` | **AI 자동 자막** (미설치 시 isError + 설치 안내) |
| `remove_background` | `project_path`, `clip_index`, `bg_mode="blur"`, `color`, `feather`, `mask_fps` | **AI 누끼** (마스크 생성 + 배경 모드) |
| `list_tracks` | `project_path` | V1·V2…·S1·S2…·A1·A2… 트랙과 상태(음소거·솔로·숨김·잠금)·아이템 수 |
| `add_track` | `project_path`, `type="video"`, `name` | 자유 트랙 추가 (video→V2·V3…, audio→A2·A3…, subtitle→S2·S3…) |
| `set_track` | `project_path`, `track`, `muted`, `solo`, `hidden`, `locked`, `name` | 트랙 상태 변경 (`track` 은 id 또는 이름 `V2`) |
| `add_track_item` | `project_path`, `track`, `media_path`\|`text`, `track_start`, `duration`, `source_start`, `trim_start`, `trim_end`, `volume`, `loop`, `x`, `y`, `scale`, `opacity`, `fade_in`, `fade_out` | 트랙에 레이어 클립·오디오·자막 배치 |
| `render_video` | `project_path`, `output_mp4` | 실제 FFmpeg 렌더 → 해상도·길이 재검증 |
| `extract_audio` | `media_path`, `output_path`, `format="m4a"`, `start`, `end` | 오디오 추출 (m4a/mp3/wav) |

- 클립 파일 경로는 project.json 의 `clips[].path` 에 저장됩니다(웹의 `mediaId` 옆에 추가되는 필드).
  그래서 `render_video` / `render.py` 가 업로드 없이 로컬 파일을 그대로 읽습니다.
- `start`/`end`(자막)는 **결과 타임라인 초**, `src_start`/`src_end`(클립)는 **원본 초**입니다.
- `add_track_item` 의 `track_start`·`duration` 은 **결과 타임라인 초**, `source_start`·`trim_start`/`trim_end` 는 **원본 초**입니다.
- AI 툴은 `XYNX_AI_MOCK=1`(모델 없이 결정론적 결과) / `XYNX_AI_DISABLE=1`(미설치 안내 경로)로 테스트합니다.
- 렌더 진행률은 stdio 에서는 `notifications/progress`(요청에 `_meta.progressToken` 이 있을 때),
  HTTP 에서는 서버 로그로만 나가며 stdout 은 프로토콜 전용입니다.

### 준비

```bash
python3 local/mcp_server.py --check     # 툴 20종 · ffmpeg · 프로토콜 버전 확인
python3 tests/test_mcp.py               # stdio + /mcp 전체 시나리오 (실제 MP4/M4A 생성)
```

`--check` 가 `tools: 20` 과 ffmpeg 경로를 보여 주면 준비 끝입니다. ffmpeg 가 PATH 에 없으면
`env` 의 `FFMPEG_BIN` 으로 절대 경로를 넣어 주세요(아래 설정 예시의 `env`).

### Claude Desktop (`claude_desktop_config.json`)

설정 파일 위치 — macOS `~/Library/Application Support/Claude/claude_desktop_config.json`,
Windows `%APPDATA%\Claude\claude_desktop_config.json`.

```json
{
  "mcpServers": {
    "xynx-editor": {
      "command": "python3",
      "args": ["/ABSOLUTE/PATH/XynxWebEditor/local/mcp_server.py"],
      "env": {
        "FFMPEG_BIN": "/usr/local/bin/ffmpeg",
        "XYNX_PROJECT_ROOT": "/Users/me/Movies/xynx"
      }
    }
  }
}
```

- `args` 는 **절대 경로**여야 합니다(`~` 는 앱이 펼치지 않는 경우가 있습니다).
- `env` 는 둘 다 선택입니다. `XYNX_PROJECT_ROOT` 를 주면 그 폴더 밖의 project.json 은 거부합니다.
- 저장한 뒤 앱을 **완전히 종료했다 다시 열면** 도구 목록에 `xynx-editor` 가 20개 툴로 보입니다.
- 처음 대화에서 "xynx-editor 툴로 …" 처럼 이름을 한 번 불러 주면 잘 붙습니다.

### Claude Code

```bash
# 로컬 stdio — 프로젝트 폴더에서
claude mcp add xynx-editor -- python3 "$PWD/local/mcp_server.py"
claude mcp add xynx-editor --env FFMPEG_BIN=/usr/local/bin/ffmpeg -- python3 "$PWD/local/mcp_server.py"

# 원격 (Tailscale HTTPS 로 감싼 엔진)
claude mcp add --transport http xynx-editor https://<기기>.<tailnet>.ts.net/mcp

claude mcp list          # 연결 확인
```

### Cursor (`~/.cursor/mcp.json` 또는 프로젝트 `.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "xynx-editor": {
      "command": "python3",
      "args": ["/ABSOLUTE/PATH/XynxWebEditor/local/mcp_server.py"]
    },
    "xynx-editor-remote": {
      "url": "https://<기기>.<tailnet>.ts.net/mcp",
      "headers": { "Authorization": "Bearer <XYNX_MCP_TOKEN>" }
    }
  }
}
```

### 원격 `/mcp` (Tailscale · 토큰)

```bash
python3 local/server.py                    # 127.0.0.1:4789
tailscale serve --bg 4789                   # → https://<기기>.<tailnet>.ts.net/mcp
export XYNX_MCP_TOKEN=$(python3 -c 'import secrets;print(secrets.token_urlsafe(24))')
XYNX_ALLOWED_HOSTS=<기기>.<tailnet>.ts.net XYNX_MCP_TOKEN=$XYNX_MCP_TOKEN python3 local/server.py
```

```bash
curl -s -X POST https://<기기>.<tailnet>.ts.net/mcp \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $XYNX_MCP_TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

- stateless 라서 세션 id 가 필요 없고, `POST /mcp` 는 `application/json` 으로 답합니다.
- 알림(id 없는 메시지)은 `202 Accepted`, 파싱 오류는 `400` + JSON-RPC `-32700`.
- `GET /mcp`(SSE 스트림)는 쓰지 않습니다 → `405`. `OPTIONS` 는 CORS 프리플라이트.

**접근 보호 (기본값은 이 컴퓨터만)**

| 조건 | 결과 |
|---|---|
| `Host` 가 루프백·로컬 이름·허용 목록 밖 | `403` (DNS 리바인딩 차단) |
| `Origin` 이 루프백·허용 목록 밖 | `403` (교차 사이트 호출 차단) |
| `XYNX_MCP_TOKEN` 설정 + `Authorization: Bearer` 없음/불일치 | `401` |
| 토큰 없음 + 비루프백 클라이언트 | `403` (원격은 토큰 필수) |
| 통과 | 정상 JSON-RPC 응답 |

- 다른 이름으로 노출한다면 `XYNX_ALLOWED_HOSTS=<기기>.<tailnet>.ts.net`,
  브라우저에서 부른다면 `XYNX_ALLOWED_ORIGINS=https://...`(쉼표 구분)를 함께 주세요.
- MCP 프로젝트 도구는 허용 폴더(기본: 작업 폴더 · 저장소 · 홈 · 임시 폴더) 아래 `.json` 만 다룹니다.
  `XYNX_PROJECT_ROOT=/path` 로 바꿀 수 있고, `..`·심볼릭 링크 탈출과 `.ssh`·`.aws`·`.config` 는 거부합니다.

**렌더 API 경로 제한**

- `POST /render` 의 `videoPath`·`bgmPath`, AI 엔드포인트의 `path` 는 **미디어 파일만** 받습니다.
  허용 폴더(업로드 캐시 · 작업 폴더 · 저장소 · 홈 · 임시 폴더) 밖의 경로나 미디어 확장자가 아니면 `400`
  (`videoPath 는 미디어 파일이어야 합니다 …`) 으로 거부합니다. `XYNX_MEDIA_ROOT=/path1:/path2` 로 허용 폴더를 지정할 수 있습니다.
- 웹 편집기는 경로 대신 `mediaId`(업로드 캐시)만 보내므로 영향이 없습니다.

### 예시 프롬프트

**1) 한 번에 쇼츠 만들기**
> `~/Movies/my.mp4` 앞 2초랑 `~/Pictures/photo.png` 2초로 9:16 쇼츠 만들어서 디졸브 전환,
> 아래쪽 자막 "오늘의 한 컷", BGM 은 `bgm_loop.m4a` 30%로 넣고 `out/shorts.mp4` 로 렌더해줘.

→ `inspect_media` → `create_project(aspect="9:16")` → `add_clip`×2 → `set_transition(0,"dissolve",0.5)`
→ `add_subtitle(y=0.8)` → `set_bgm(volume=0.3)` → `render_video` (1080×1920 · 3.5초).

**2) 이미 만든 프로젝트 손보기**
> `out/myshorts.json` 열어서 2번 클립을 1.5배로 빠르게 하고, 3번 클립은 흑백으로,
> 자막 폰트를 72로 키운 다음 다시 렌더해줘.

→ `get_project` → `add_clip`/`set_effect` 대신 기존 값을 확인하고 `render_video`.
(클립 속도·색감은 v3 JSON 필드라 `get_project` 로 구조를 본 뒤 `render_video` 로 반영합니다.)

**3) 자막·트랙 자동화**
> `talk.mp4` 로 프로젝트 만들고 자동 자막(한국어) 넣은 다음, V2 에 로고 PNG 를 오른쪽 위에
> 0.25 크기로 0~5초 띄워서 렌더해줘.

→ `create_project` → `add_clip` → `auto_captions(language="ko")` → `add_track(type="video")`
→ `add_track_item(track="V2", media_path="logo.png", track_start=0, duration=5, x=0.82, y=0.16, scale=0.25)`
→ `render_video`.

### 문제 해결

| 증상 | 확인 |
|---|---|
| 툴이 안 보인다 | 설정 JSON 경로·`args` 절대 경로 · 앱 완전 재시작 · `python3 local/mcp_server.py --check` |
| `spawn python3 ENOENT` | Claude Desktop 은 PATH 가 짧습니다 — `command` 에 파이썬 절대 경로(`/opt/homebrew/bin/python3`) |
| `ffmpeg 를 찾지 못했습니다` | `env.FFMPEG_BIN` 에 ffmpeg 절대 경로 |
| `허용 폴더 밖` | 프로젝트를 `XYNX_PROJECT_ROOT` 안으로 옮기거나 환경변수를 그 폴더로 |
| 원격에서 `401`/`403` | `XYNX_MCP_TOKEN` + `Authorization: Bearer`, `XYNX_ALLOWED_HOSTS`/`ORIGINS` |
| 렌더가 오래 걸린다 | `render_video` 는 완료까지 기다립니다(진행률은 notification/로그) — 긴 영상은 미리 잘라 두세요 |
