# 로컬 FFmpeg 렌더러

브라우저에서 만든 편집 내역(`project.json`)과 원본 영상을 받아
**선택한 비율(9:16·4:5·1:1·16:9)의 H.264/AAC MP4** 를 만드는 로컬 도구입니다.
외부 패키지 없이 **Python 3.8+ 표준 라이브러리 + ffmpeg 실행 파일**만 사용합니다.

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
쇼츠·릴스 로컬 렌더러 v1.0.0
  주소: http://127.0.0.1:4789/   (health: /health)
  ffmpeg: /opt/homebrew/bin/ffmpeg
  자막 폰트: Apple SD Gothic Neo
  중지: Ctrl+C
```

브라우저에서 <http://127.0.0.1:4789/health> 를 열어 `"status": "ok"` 가 보이면 정상입니다.
웹 편집기 상단 배지가 **FFmpeg 연결됨** 으로 바뀝니다.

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
| `--check` | ffmpeg·폰트 감지 결과만 출력 |
| `--json` | 결과를 JSON으로 출력 (스크립트용) |

## 4. HTTP API

| 메서드 | 경로 | 설명 |
|---|---|---|
| `GET` | `/health` | 상태, ffmpeg 버전, 폰트, 출력 규격 |
| `POST` | `/render` | `multipart/form-data`: `video`(파일) + `project`(JSON 문자열) → MP4 응답 |
| `POST` | `/render` | `application/json`: `{"videoPath": "/경로/clip.mp4", "project": {...}}` (업로드 없이 로컬 파일 직접 렌더) |
| `POST` | `/render?async=1` | 즉시 `{"job": "..."}` 반환 → 아래로 진행률 조회 |
| `GET` | `/render?job=<id>` | `{"state":"running","progress":0.42}` |
| `GET` | `/render?job=<id>&download=1` | 완성된 MP4 다운로드 |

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

# 3) 로컬 경로 직접 렌더 (대용량 원본을 복사하지 않음)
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
| 컷 | 구간별 `trim` → `setpts`(배속) → `concat` |
| 배속 | `atempo` (0.5~2.0×), 영상은 `setpts` |
| 자막 | ASS 생성 후 libass로 합성 (위치·크기·색·박스/외곽선). 크기·여백은 짧은 변 1080px 기준으로 비율에 맞춰 축소 |

## 6. 문제 해결

| 증상 | 해결 |
|---|---|
| `ffmpeg를 찾을 수 없습니다` | ffmpeg 설치 후 PATH 등록, 또는 `--ffmpeg` 로 경로 지정 |
| `포트 4789 가 이미 사용 중` | 이미 실행 중이거나 다른 프로그램이 사용 중 → `--port 4790` |
| 한글이 네모(□)로 나옴 | 한글 폰트 지정: `--font-file /경로/NotoSansKR-Regular.ttf` |
| 웹에서 "엔진 미연결" | 서버 실행 여부, 포트(4789), 방화벽 확인. 배지를 클릭해 재확인 |
| `ffmpeg 렌더링 실패` | 메시지에 ffmpeg 오류가 그대로 표시됩니다. 원본 형식/코덱을 확인하세요 |
| 렌더가 너무 느림 | `--preset veryfast` (CLI) 또는 웹에서 영상 길이를 줄이기 |
