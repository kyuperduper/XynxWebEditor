# 로컬 FFmpeg 렌더러 (v1.3)

편집 내역(`project.json`)과 미디어(영상·사진)를 받아 **선택한 비율(9:16·4:5·1:1·16:9)의
H.264/AAC MP4** 를 만드는 로컬 도구입니다. 외부 패키지 없이
**Python 3.8+ 표준 라이브러리 + ffmpeg 실행 파일**만 사용합니다.

v2 부터는 **여러 클립(영상+사진)·클립별 전환·자유 좌표 자막·색감(eq)·BGM 트랙**을 렌더하고,
원격 엔진을 위해 **4MB 병렬 청크 업로드 + 해시 미디어 캐시**를 제공합니다.

## 🚀 TX2(Jetson) + Tailscale — 한 줄 세팅

```bash
curl -fsSL https://raw.githubusercontent.com/kyuperduper/XynxWebEditor/main/local/setup-tx2.sh | bash
```

이 스크립트가 하는 일
1. `python3`(3.7+) · `ffmpeg` · 한글 폰트(`fonts-nanum`) 확인, 없으면 `apt-get install`
2. `/etc/systemd/system/xynx-render.service` 생성 → `Restart=always`, `127.0.0.1:4789` 바인딩
3. `tailscale serve --bg 4789` → `https://<기기>.<tailnet>.ts.net` 주소 추출
4. 로컬/원격 `/health` 확인 후 웹앱에 넣을 주소 출력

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
XynxWebEditor 로컬 렌더러 v1.3.0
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
| `GET` | `/upload/stats` | 업로드 횟수·바이트·캐시 히트 |
| `GET` | `/app/` | 웹 편집기 정적 파일 (엔진과 같은 오리진) |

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
```

multipart 로 한 번에 보내는 예전 방식도 그대로 지원합니다(클라이언트 폴백용).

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
| 사진 | `-loop 1` 입력 + `trim=duration` |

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
