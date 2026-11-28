# 로컬 FFmpeg 렌더러

브라우저에서 만든 편집 내역(`project.json`)과 원본 영상을 받아
**선택한 비율(9:16·4:5·1:1·16:9)의 H.264/AAC MP4** 를 만드는 로컬 도구입니다.
외부 패키지 없이 **Python 3.8+ 표준 라이브러리 + ffmpeg 실행 파일**만 사용합니다.

## 🚀 TX2(Jetson) + Tailscale — 한 줄 세팅

집에 두는 렌더 서버(NVIDIA Jetson TX2, Ubuntu ARM64)에서 아래 **한 줄**이면
서비스 등록부터 Tailscale HTTPS 주소 발급까지 끝납니다.

```bash
curl -fsSL https://raw.githubusercontent.com/kyuperduper/XynxWebEditor/main/local/setup-tx2.sh | bash
```

이 스크립트가 하는 일
1. `python3`(3.7+) · `ffmpeg` · 한글 폰트(`fonts-nanum`) 확인, 없으면 `apt-get install`
2. `/etc/systemd/system/xynx-render.service` 생성 → `Restart=always`, `127.0.0.1:4789` 바인딩, `enable --now`
3. `tailscale serve --bg 4789` → `https://<기기>.<tailnet>.ts.net` 주소 추출
4. `http://127.0.0.1:4789/health` 와 원격 HTTPS `/health` 확인 후, 웹앱에 넣을 주소를 출력

저장소를 이미 받아 두었다면:
```bash
bash local/setup-tx2.sh
```

| 옵션 | 설명 |
|---|---|
| `--port 4789` | 엔진 포트 |
| `--python /usr/bin/python3.10` | 사용할 파이썬 지정 |
| `--dir /경로/local` | `server.py` 폴더 직접 지정 |
| `--no-tailscale` | Tailscale serve 설정 건너뛰기 |
| `--no-apt` | apt 설치 건너뛰기 |
| `--print-url` | 세팅 후 URL만 출력 |

세팅이 끝나면 웹앱 상단 **FFmpeg 연결됨 / 미연결 배지를 클릭**해 주소를 넣고 `[연결 확인]` → `[저장]` 하면 됩니다.
스크립트가 출력하는 아래 형태의 링크를 열면 주소가 자동 저장됩니다.

```
https://kyuperduper.github.io/XynxWebEditor/web/?engine=https://<기기>.<tailnet>.ts.net
```

> 엔진은 `127.0.0.1` 에만 열리고 Tailscale serve 가 HTTPS(`https://…ts.net`)로 감싸므로, tailnet 에 들어오지 않은 기기에서는 접근할 수 없습니다.
> 계정·도메인 이름은 저장소 코드에 하드코딩하지 않습니다. 주소는 각 기기의 브라우저 `localStorage`(`xynx_engine_url`)에만 저장됩니다.

## 1. 준비

### ffmpeg 설치
- **macOS**
  ```bash
  brew install ffmpeg
  ffmpeg -version
  ```
- **Windows**
  1. <https://www.ffmpeg.org/download.html> 에서 *Windows builds* (gyan.dev 또는 BtbN) 를 받습니다.
  2. 압축을 풀고 `bin` 폴더(예: `C:\ffmpeg\bin`)를 **시스템 환경 변수 PATH** 에 추가합니다.
  3. 새 명령 프롬프트에서 `ffmpeg -version` 이 나오면 성공입니다.
- **Linux**: `sudo apt install ffmpeg` (또는 배포판 패키지)

> PATH에 넣기 싫다면 `--ffmpeg` 옵션으로 경로를 지정해도 됩니다.

### Python
- macOS: 기본 `python3` 사용 (없으면 <https://www.python.org/downloads/>)
- Windows: <https://www.python.org/downloads/> 에서 설치 시 **Add python.exe to PATH** 체크

## 2. 서버 실행

```bash
cd shorts-editor/local
python3 server.py            # macOS / Linux
py server.py                 # Windows (또는 python server.py)
```

```
쇼츠·릴스 로컬 렌더러 v1.2.0
  주소: http://127.0.0.1:4789/   (health: /health)
  ffmpeg: /opt/homebrew/bin/ffmpeg
  자막 폰트: Apple SD Gothic Neo
  중지: Ctrl+C
```

브라우저에서 <http://127.0.0.1:4789/health> 를 열어 `"status": "ok"` 가 보이면 정상입니다.
웹 편집기 상단 배지가 **FFmpeg 연결됨** 으로 바뀝니다.

### 엔진 주소 바꾸기 (원격 TX2 등)

웹 편집기는 기본적으로 `http://127.0.0.1:4789` 를 호출합니다. 원격 서버를 쓰려면 상단의
`FFmpeg 연결됨 / 미연결` 배지나 옆의 ⚙ 버튼을 눌러 주소(예: `https://tx2.tailnet.ts.net`)를 넣고
`[연결 확인]` → `[저장]` 하세요. 주소는 브라우저 `localStorage` 에만 저장되며,
앞뒤 공백과 끝의 `/` 는 자동으로 정리됩니다. `[기본값(127.0.0.1) 복원]` 으로 되돌릴 수 있습니다.

공유 링크로도 설정할 수 있습니다 — 열면 주소가 저장되고 쿼리 파라미터는 주소창에서 사라집니다.

```
https://kyuperduper.github.io/XynxWebEditor/web/?engine=https://tx2.tailnet.ts.net
```

### 옵션
| 옵션 | 설명 |
|---|---|
| `--port 4789` | 포트 변경 |
| `--host 127.0.0.1` | 바인드 주소 (기본은 이 컴퓨터에서만 접근) |
| `--ffmpeg /경로/ffmpeg` | ffmpeg 실행 파일 직접 지정 |
| `--font-family "Malgun Gothic"` | 자막 폰트 패밀리 지정 |
| `--font-file /경로/NotoSansKR-Bold.ttf` | 폰트 파일 직접 지정(가장 확실) |
| `--font-dir /경로/폰트폴더` | libass fontsdir 지정 |

## 3. CLI로 렌더하기 (브라우저 없이)

```bash
python3 render.py --video ~/Videos/clip.mp4 --project ~/Downloads/clip-project.json --out out.mp4
```

```
렌더링 중 [############################] 100.0%
완료: /Users/me/Videos/out.mp4
  해상도 1080x1920 · 5.5초 · 0.67MB · 4.2초 소요
  구간 2개 · 자막 2개 · 폰트 Noto Sans CJK KR
```

| 옵션 | 설명 |
|---|---|
| `--video`, `--project`, `--out` | 입력 영상 / 편집 내역 / 출력 파일 (필수) |
| `--crf 16` | 화질 (낮을수록 고화질·큰 파일, 기본 18) |
| `--preset slow` | x264 프리셋 (기본 medium) |
| `--bgm bgm.mp3` | BGM(배경음) 파일 — `project.json` 의 `bgm` 볼륨·반복으로 원본과 믹싱 |
| `--check` | ffmpeg·폰트 감지 결과만 출력 |
| `--json` | 결과를 JSON으로 출력 (스크립트용) |

### 오디오만 추출 (음성 분리)
```bash
# 영상 전체의 소리를 M4A(AAC 192k)로
python3 render.py --video ~/Videos/clip.mp4 --extract-audio --out voice.m4a

# 2.5~7.0초 구간만 MP3 로
python3 render.py --video ~/Videos/clip.mp4 --extract-audio \
                  --audio-format mp3 --start 2.5 --end 7.0 --out voice.mp3
```
| 옵션 | 설명 |
|---|---|
| `--extract-audio` | 렌더 대신 오디오만 추출 |
| `--audio-format m4a\|mp3\|wav` | 출력 포맷 (기본 m4a) |
| `--start 0` / `--end 6` | 원본 시간(초) 기준 구간 (기본: 처음~끝) |

## 4. HTTP API

| 메서드 | 경로 | 설명 |
|---|---|---|
| `GET` | `/health` | 상태, ffmpeg 버전, 폰트, 출력 규격 |
| `POST` | `/render` | `multipart/form-data`: `video`(파일) + `project`(JSON 문자열) → MP4 응답 |
| `POST` | `/render` | `application/json`: `{"videoPath": "/경로/clip.mp4", "project": {...}}` (업로드 없이 로컬 파일 직접 렌더) |
| `POST` | `/render?async=1` | 즉시 `{"job": "..."}` 반환 → 아래로 진행률 조회 |
| `GET` | `/render?job=<id>` | `{"state":"running","progress":0.42}` |
| `GET` | `/render?job=<id>&download=1` | 완성된 MP4 다운로드 |
| `POST` | `/extract-audio` | `multipart/form-data`: `video` + `project`(선택) + `format`(`m4a`/`mp3`) → 오디오 파일 응답 |
| `POST` | `/render` + `bgm` 파일 | multipart 에 `bgm`(오디오 파일)을 함께 보내면 원본과 믹싱 |

`Access-Control-Allow-Origin` 을 요청한 페이지로 돌려주므로 GitHub Pages(HTTPS)에서도 호출됩니다.
(공개 페이지 → `127.0.0.1` 요청을 위한 `Access-Control-Allow-Private-Network` 도 함께 응답)

### curl 예시
```bash
# 1) 상태
curl http://127.0.0.1:4789/health

# 2) 업로드 렌더 (동기)
curl -X POST \
  -F "video=@clip.mp4" \
  -F "project=$(cat project.json)" \
  http://127.0.0.1:4789/render -o out.mp4

# 3) 오디오만 추출 (M4A)
curl -X POST \
  -F "video=@clip.mp4" \
  -F "project=$(cat project.json)" \
  -F "format=m4a" \
  http://127.0.0.1:4789/extract-audio -o voice.m4a

# 4) 로컬 경로 직접 렌더 (대용량 원본을 복사하지 않음)
curl -X POST -H 'Content-Type: application/json' \
  -d "{\"videoPath\":\"/Users/me/clip.mp4\",\"project\":$(cat project.json)}" \
  http://127.0.0.1:4789/render -o out.mp4
```

## 5. 렌더 규격

| 항목 | 값 |
|---|---|
| 해상도 | `project.json` 의 `aspect` — 9:16 `1080×1920`(기본) / 4:5 `1080×1350` / 1:1 `1080×1080` / 16:9 `1920×1080` |
| 영상 | H.264 High@4.1, yuv420p, CRF 18, 30fps, `+faststart` |
| 오디오 | AAC 192kbps, 48kHz, stereo |
| 크롭 | 원본을 출력 비율로 채운 뒤(cover) `zoom`·`panX/panY` 적용 |
| 컷 | 구간별 `trim` → `setpts`(배속) → `concat` (전환이 있으면 `xfade`+`acrossfade`) |
| 전환 | `none`(concat) · `fade`(xfade `fadeblack`) · `dissolve` · `wipeleft`, 길이 0.1~1.0초(짧은 구간 자동 클램프). 두 구간이 그만큼 겹치므로 결과 길이가 줄어듭니다 |
| BGM | 추가 입력(`-stream_loop -1`) → `volume` → `amix(normalize=0)` → `alimiter` |
| 배속 | `atempo` (0.5~2.0×), 영상은 `setpts` |
| 자막 | ASS 생성 후 libass로 합성 (위치·크기·색·박스/외곽선). 크기·여백은 짧은 변 1080px 기준으로 비율에 맞춰 축소 |

## 6. 문제 해결

| 증상 | 해결 |
|---|---|
| `ffmpeg를 찾을 수 없습니다` | ffmpeg 설치 후 PATH 등록, 또는 `--ffmpeg` 로 경로 지정 |
| `포트 4789 가 이미 사용 중` | 이미 실행 중이거나 다른 프로그램이 사용 중 → `--port 4790` |
| 한글이 네모(□)로 나옴 | 한글 폰트 지정: `--font-file /경로/NotoSansKR-Regular.ttf` |
| 웹에서 "엔진 미연결" | 서버 실행 여부, 포트(4789), 방화벽 확인. 배지를 눌러 **엔진 주소**가 맞는지 확인 |
| `ffmpeg 렌더링 실패` | 메시지에 ffmpeg 오류가 그대로 표시됩니다. 원본 형식/코덱을 확인하세요 |
| 렌더가 너무 느림 | `--preset veryfast` (CLI) 또는 웹에서 영상 길이를 줄이기 |
