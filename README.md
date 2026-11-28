# 🎬 XynxWebEditor — 쇼츠·릴스 편집기

가로·세로 영상을 **9:16(쇼츠·릴스) · 4:5(인스타 피드) · 1:1(정사각) · 16:9(가로)** 중 원하는 비율로 잘라 편집하고 내보내는 웹 편집기입니다.
웹 앱은 **순수 HTML5/CSS3/Vanilla JS** 라서 GitHub Pages 같은 정적 호스팅에 그대로 올릴 수 있고,
고화질 MP4가 필요할 때는 **내 컴퓨터에서 도는 로컬 FFmpeg 엔진**(Python 표준 라이브러리 + ffmpeg)이
편집 내역(`project.json`)만 받아 렌더링합니다.

```
shorts-editor/
├── web/                 웹 편집기 (정적 파일, 빌드 없음 · PWA)
│   ├── index.html
│   ├── manifest.webmanifest  PWA 매니페스트 (standalone · 다크 테마)
│   ├── sw.js                 서비스 워커 (정적 셸 Network-First)
│   ├── icons/                아이콘 192·512·maskable·apple-touch·SVG
│   ├── css/style.css
│   └── js/ state · storage · audio · render-core · player · export · ui · main · pwa
├── local/               로컬·원격 FFmpeg 렌더러
│   ├── server.py        127.0.0.1:4789 HTTP 서버 (/health, /render, /extract-audio)
│   ├── render.py        CLI 렌더러 (python3 render.py --video … )
│   ├── setup-tx2.sh     Jetson TX2 + Tailscale 원클릭 세팅 스크립트
│   └── README.md        Mac / Windows / TX2 실행법
├── docs/                PRD · ARCHITECTURE · TECH_STACK
├── tests/               테스트 영상 생성 · CLI/서버/브라우저 검증 스크립트
└── screenshots/         실제 동작 화면 캡처
```

---

## 1. 바로 쓰기

### 웹 앱만 (가장 빠른 길)
1. `web/index.html` 을 Chrome·Edge·Safari 최신 버전으로 엽니다.
   (로컬 서버로 열어도 되고, GitHub Pages 주소로 열어도 됩니다.)
2. **영상 선택** → 원본 영상은 브라우저 안에서만 디코딩되고 어디로도 업로드되지 않습니다.
3. 크롭·구간·자막을 편집하고 **내보내기**를 누릅니다.

> `file://` 로 열어도 대부분 동작하지만, 브라우저 정책상 로컬 서버(`python3 -m http.server`)로
> 여는 편이 안전합니다.

### 고화질 MP4까지 (로컬 FFmpeg 엔진)
```bash
# 1) ffmpeg 설치 확인 (macOS: brew install ffmpeg / Windows: ffmpeg.org 배포본을 PATH에)
ffmpeg -version

# 2) 로컬 엔진 실행
cd shorts-editor/local
python3 server.py            # → http://127.0.0.1:4789
```
웹 앱 상단의 배지가 **● FFmpeg 연결됨** 으로 바뀌면, **⚡ FFmpeg 고화질 렌더** 버튼으로
원본 영상 + 편집 내역을 보내 선택한 비율(기본 1080×1920)의 H.264/AAC MP4를 받습니다. (진행률 표시)

### 원격 렌더 서버 (Jetson TX2 + Tailscale)

집에 둔 TX2에서 엔진을 돌리려면 한 줄로 세팅합니다.

```bash
curl -fsSL https://raw.githubusercontent.com/kyuperduper/XynxWebEditor/main/local/setup-tx2.sh | bash
```

systemd 서비스 등록 + `tailscale serve --bg 4789` + `/health` 확인까지 자동으로 하고, 마지막에
`https://<기기>.<tailnet>.ts.net` 주소를 출력합니다. 웹 앱 상단 **배지/⚙** 를 눌러 그 주소를 넣고
`[연결 확인]` → `[저장]` 하거나, `web/?engine=https://<기기>.<tailnet>.ts.net` 링크를 열면 자동 저장됩니다.
자세한 사용법은 [`local/README.md`](local/README.md) 참고.

### 앱으로 설치 (PWA) · 오프라인
- Chrome·Edge 주소창의 **설치** 아이콘, 또는 iOS Safari **공유 → 홈 화면에 추가**로 앱처럼 설치됩니다.
  (`manifest.webmanifest` · 192/512/maskable 아이콘 · `display: standalone`)
- `sw.js` 서비스 워커가 정적 셸을 **Network-First** 로 캐시합니다.
  새 배포가 있으면 항상 최신 파일을 먼저 받고, 네트워크가 없으면 캐시로 실행됩니다.
  `/health` · `/render` 같은 렌더 엔진 API 와 영상 업로드(POST)·Range 요청은 캐시하지 않고 그대로 통과합니다.

### 편집 상태 자동 보존
- **원본 영상 · 비율 · 크롭 · 트림/배속 · 오디오 · 자막 · 엔진 주소** 가 이 기기의
  IndexedDB(`xynx_studio_db`) 에 자동 저장됩니다(변경 후 300ms 디바운스).
- 새로고침·앱 재실행 시 **프리뷰까지 그대로 복원**됩니다. 프롬프트도, 재업로드도 없습니다.
- 엔진 주소는 `localStorage` 와 IndexedDB 양쪽에 저장해 **한쪽만 남아 있어도** 복원됩니다.
- 다른 영상을 고르면 저장본이 교체되고, **미디어 → 저장된 작업 초기화**(두 번 클릭) 또는
  `?new=1` 로 지울 수 있습니다.
- 저장 공간이 부족하면(`QuotaExceededError`) 편집을 멈추지 않고 토스트로만 알립니다.

### GitHub Pages 배포
- 저장소 → Settings → Pages → **Deploy from a branch** → 브랜치 `main`, 폴더 **`/ (root)`**
- 배포 주소 `https://<계정>.github.io/<저장소>/` 는 자동으로 `web/` 으로 이동합니다.
- 로컬 엔진은 `127.0.0.1` 에서 돌기 때문에 **HTTPS 페이지에서도 호출 가능**합니다(CORS 허용).
  각 사용자의 컴퓨터에서 `local/server.py` 를 직접 실행해야 합니다.

---

## 2. 기능

| 영역 | 내용 |
|---|---|
| 불러오기 | 파일 선택 · 드래그&드롭. 로컬 처리(서버 업로드 없음) |
| 출력 비율 | 9:16(1080×1920, 기본) · 4:5(1080×1350) · 1:1(1080×1080) · 16:9(1920×1080) — 프리뷰·내보내기 해상도가 함께 바뀜 |
| 프리뷰 | 선택 비율 캔버스(1080×1920 / 1080×1350 / 1080×1080 / 1920×1080), 커버 크롭, 줌 1.0~3.0×, X/Y 위치 |
| 안전영역 | 비율별 여백 가이드 토글 (9:16은 쇼츠 UI: 상단 150 · 하단 420 · 우측 180 · 좌측 48px, 4:5·1:1·16:9는 그 비율에 맞는 여백) |
| 구간 | 트림 시작/끝, 멀티 컷 구간 추가·삭제, 구간별 배속 0.5~2.0× |
| 트랜지션 | 구간 사이 전환 효과 — 없음 / 페이드(검정 경유) / 디졸브 / 와이프←, 길이 0.2~1.0초. 짧은 구간은 자동 클램프. 결과 타임라인에서 두 구간이 그 길이만큼 **겹쳐** 재생 |
| 오디오 | 원본 볼륨 0~100%, 음소거 |
| 음성 분리 | **오디오만 추출** — 선택 구간(첫 구간 시작~마지막 구간 끝)을 웹에서 WAV, FFmpeg 엔진에서 M4A(192k) 로 저장 |
| BGM | MP3/WAV/M4A 선택 → 원본과 **믹싱**, 볼륨 0~100%, 반복 토글, 이 기기에 자동 저장(IndexedDB) |
| 자막 | 시작/끝 시간, 텍스트(여러 줄), 위치(상/중/하), 크기 24~140px, 글자색, 굵게, 배경(반투명 박스 / 외곽선 / 없음), 실시간 프리뷰 |
| 타임라인 | 결과 타임라인 기준 눈금·구간 블록·자막 블록·**전환 구간 표시**·재생헤드, 클릭/드래그 이동 |
| 내보내기 ① | **브라우저 내보내기** — Canvas + MediaRecorder (MP4 지원 시 MP4, 아니면 WebM), 진행률 표시 후 다운로드. 원본+BGM 은 WebAudio 로 믹싱 |
| 내보내기 ② | **FFmpeg 엔진** — 엔진 자동 감지 배지, 주소 설정(로컬/원격 Tailscale), 진행률 폴링, 선택 비율 H.264/AAC MP4 |
| 내보내기 ③ | **project.json 저장/불러오기** — 편집 내역을 파일로 보관, CLI 렌더에 그대로 사용 |
| 상태 보존 | IndexedDB 자동 저장 — 원본 영상(Blob) · BGM 파일(Blob) · 비율 · 크롭 · 트림/배속 · 트랜지션 · 오디오 · 자막 · 엔진 주소 → 새로고침/재실행 시 프리뷰까지 복원, 초기화 버튼 |
| PWA | 설치 가능(standalone) · 다크 테마 매니페스트 · 192/512/maskable 아이콘 · 서비스 워커 오프라인 셸 캐시 |
| UI | 다크 테마, 한국어, 3단(편집/프리뷰/자막) 레이아웃 → 760px 이하 모바일 단일 컬럼 |

### 트랜지션 · BGM · 오디오 추출

**전환 효과** — 구간 카드 사이의 `↕ 전환 효과` 에서 고릅니다(없음/페이드/디졸브/와이프←).
길이는 0.2~1.0초이고, 두 구간 중 짧은 쪽의 절반을 넘으면 자동으로 줄어듭니다.
전환 길이만큼 두 구간이 겹치므로 **결과 길이가 그만큼 짧아집니다**(예: 3초+3초, 디졸브 0.5초 → 5.5초).

- 프리뷰: 두 번째 `<video>` 가 들어오는 컷을 동시에 재생하고 Canvas 가 두 프레임을 섞습니다.
- FFmpeg: `xfade`(디졸브/와이프left/페이드=fadeblack) + `acrossfade` 로 같은 결과를 렌더합니다.

**BGM** — `오디오 → BGM → 🎵 BGM 선택` 으로 MP3/WAV/M4A 를 고르면 바로 원본 소리와 섞입니다.
볼륨 슬라이더·반복 토글로 조절하고, 파일은 이 기기(IndexedDB)에 자동 저장됩니다.
브라우저 내보내기는 WebAudio 로 원본+BGM 을 믹싱하고, FFmpeg 렌더는 `amix` 로 섞습니다.

**오디오만 추출(음성 분리)** — `🎵 오디오만 추출` 에서
`WAV (웹)` 은 브라우저에서 바로(WebAudio), `M4A (FFmpeg)` 는 엔진에서 192k AAC 로 뽑습니다.
범위는 첫 구간 시작 ~ 마지막 구간 끝입니다(원본 그대로, 배속·컷 미적용).

```bash
# 엔진이 없어도 CLI 로 오디오만 추출할 수 있습니다
python3 local/render.py --video clip.mp4 --extract-audio --audio-format m4a --out voice.m4a
```

### 내보내기 방식 비교

| | 브라우저 내보내기 | 로컬 FFmpeg 엔진 |
|---|---|---|
| 준비물 | 최신 브라우저 | ffmpeg + Python 3 |
| 속도 | 실시간(9초 영상 ≈ 9초) | 대개 실시간보다 빠름(테스트: 9초 영상 ≈ 8초) |
| 화질 | MediaRecorder 실시간 인코딩(≈9Mbps) | libx264 CRF 18 (원본에 가깝게) |
| 형식 | MP4(브라우저가 지원하면) 또는 WebM | 항상 MP4 (H.264 + AAC) |
| 원본 전송 | 없음 (브라우저 내부) | 엔진 주소(기본 `127.0.0.1`)로만 전송 |

---

## 3. project.json

편집 내역은 아래 구조의 JSON 하나로 저장됩니다(웹 저장 파일 = CLI/엔진 입력).

```json
{
  "app": "shorts-editor",
  "version": 1,
  "aspect": "9:16",
  "source":  { "name": "clip.mp4", "width": 1920, "height": 1080, "duration": 12.5, "fps": 30 },
  "outputWidth": 1080,
  "outputHeight": 1920,
  "output":  { "width": 1080, "height": 1920, "fps": 30, "crf": 18, "preset": "medium" },
  "crop":    { "zoom": 1.2, "panX": 0.15, "panY": 0 },
  "segments": [
    { "start": 0.5, "end": 3.0, "speed": 1 },
    { "start": 4.0, "end": 5.5, "speed": 0.5 }
  ],
  "transitions": [ { "type": "dissolve", "duration": 0.5 } ],
  "audio":   { "volume": 0.8, "muted": false },
  "bgm":     { "volume": 0.35, "loop": true, "muted": false, "name": "bgm.mp3" },
  "subtitles": [
    { "start": 0.3, "end": 2.2, "text": "첫 번째 자막", "position": "bottom",
      "fontSize": 72, "color": "#FFFFFF", "bold": true,
      "background": "box", "bgColor": "#000000", "bgOpacity": 0.55 }
  ]
}
```

- `segments[].start/end` 는 **원본 영상 시간(초)**, `speed` 는 배속입니다.
  결과 길이 = Σ `(end − start) / speed` − Σ `transitions[].duration`.
- `transitions[i]` 는 **구간 i 와 i+1 사이**의 전환입니다(길이 = 구간 수 − 1).
  `type` 은 `none · fade · dissolve · wipeleft`, `duration` 은 0.1~1.0초이며
  두 구간 중 짧은 쪽의 절반을 넘지 않게 자동으로 줄어듭니다.
  전환 길이만큼 두 구간이 겹치므로 **결과 길이가 그만큼 짧아집니다**(웹·FFmpeg 동일 규칙).
- `bgm` 은 BGM 파일 자체가 아니라 **설정**입니다. 파일은 웹에서만(IndexedDB/메모리) 다루고,
  FFmpeg 렌더에서는 `bgm` 파일을 따로 업로드해 `project.bgm` 의 볼륨·반복으로 믹싱합니다.
- `subtitles[].start/end` 는 **결과(출력) 시간** 입니다. 컷으로 잘린 구간은 결과에서 빠지므로
  자막은 항상 "완성된 영상에서 보이는 시간" 기준입니다.
- `crop.panX/panY` 는 −1~1 (0 = 중앙, ±1 = 끝까지 이동), `zoom` 은 1 이상.

---

## 4. 검증 결과 (실제 실행)

`tests/e2e_web.py` 로 실제 Chromium을 띄워 확인했고, 터미널에서도 CLI/서버를 직접 실행했습니다.

```
통과 138 / 실패 0
```

| 검증 | 결과 |
|---|---|
| CLI 렌더 (`render.py`) — 2구간 + 자막 2개 | `1080x1920` (9:16), `5.50초`, H.264 High + AAC 48kHz stereo |
| CLI 렌더 — 16:9 project.json | `1920x1080` MP4, 자막 크기·여백이 프리뷰와 같은 비율 |
| CLI 렌더 — 1:1 project.json | `1080x1080` MP4 |
| 웹: 영상 로드 | 원본 1280×720 · 6.00초 인식, 프리뷰 캔버스 1080×1920 |
| 웹: 비율 전환 9:16 → 4:5 → 1:1 → 16:9 → 9:16 | 캔버스 1080×1920 / 1080×1350 / 1080×1080 / 1920×1080, 라벨·칩·state 동기화 |
| 서버 동기 렌더 (`POST /render`, multipart) | HTTP 200, 703,808 bytes, ffmpeg -i 로 해상도/길이 확인 |
| 서버 비동기 렌더 (`?async=1` → 진행률 폴링 → 다운로드) | running 1%→44%→78%→done, 다운로드 703,808 bytes |
| 웹: 영상 로드 | 원본 1280×720 · 6.00초 인식, 프리뷰 캔버스 1080×1920 |
| 웹: 자막 2개 추가(하단 박스 / 상단 외곽선) | 프로젝트 상태·캔버스에 즉시 반영 |
| 웹: 자막 2개 추가(하단 박스 / 상단 외곽선) | 프로젝트 상태·캔버스에 즉시 반영 |
| 웹: 트림 + 멀티 컷 + 0.5× | 구간 2개, 결과 길이 9.00초 |
| 웹: project.json 저장 → 구조 검증 → 다시 불러오기 | 구간/자막/길이/비율(`aspect` 9:16) 복원 |
| 웹: FFmpeg 엔진 자동 감지 → 렌더 → 다운로드 | `FFmpeg 연결됨`, 1080×1920 · 9.0초 · 2.74MB |
| 웹: 16:9로 바꿔 FFmpeg 렌더 | `clip_landscape_16x9.mp4` · 1920×1080 |
| 웹: 브라우저 내보내기(MediaRecorder) | MP4 3.8MB, 비디오 트랙 확인 |
| 웹: 전환 효과 (페이드) | 전환 0.5초 → 결과 길이 6.0 → 5.5초, 전환 중간 캔버스 평균 밝기 1 (검정 경유 확인) |
| 웹: 전환 효과 (디졸브·와이프) | 디졸브 중간 프레임이 들어오는 컷과 섞임(픽셀 5.7% 변화), 와이프 좌/우 영역이 다른 컷 |
| 웹: BGM 추가·볼륨·반복 | `bgm_loop.m4a` 표시, 볼륨 70%, 반복 토글, IndexedDB 자동 저장(25KB) |
| 웹: 오디오만 추출 (WAV) | `clip_landscape_audio.wav` 0.50MB · 6.00초 · 1ch · 44100Hz |
| 웹: 오디오만 추출 (FFmpeg M4A) | `clip_landscape_audio.m4a` 94KB · 6.0초 · AAC |
| 웹: FFmpeg 렌더 (와이프 + BGM) | 1080×1920 · 5.5초 · BGM 660Hz 성분이 440Hz 대비 0.70 (설정 0.7) |
| 웹: FFmpeg 렌더 (페이드) | 1080×1920 · 5.5초 · 오디오 트랙 확인 |
| 웹: 브라우저 내보내기 (BGM 믹싱) | 오디오 트랙 + 660Hz 성분 확인 (WebAudio amix) |
| 웹: 새로고침 복원 (전환 · BGM) | 전환 `fade 0.5`, BGM 이름·볼륨 0.7·파일까지 복원, 결과 길이 5.5초 |
| 웹: 모바일 390×844 | 가로 스크롤 없음, 프리뷰 정상 |
| 웹: project.json 먼저 열고 영상을 나중에 선택 | 편집 내용 유지(구간 2개·자막 2개·9초) |
| 웹: PWA 자산 | `manifest.webmanifest` 200 (name/short_name `XynxWebEditor`, standalone, 다크 테마), 아이콘 192·512 PNG 실측, `sw.js` 200, 서비스 워커 등록·활성(scope `/`) |
| 웹: 상태 자동 보존 | 영상 로드 + 4:5 + 크롭 1.42 + 자막 + 엔진 주소 저장 → `page.reload()` → 영상·비율(1080×1350)·자막·줌·엔진 URL 전부 자동 복원 |
| 웹: IndexedDB 단독 복원 | `localStorage` 의 엔진 주소를 지우고 새로고침해도 IDB 에서 복구되고 localStorage 가 다시 채워짐 |
| 웹: 저장 초기화 | 초기화(두 번 클릭) → IDB 프로젝트·영상 삭제, 새로고침해도 빈 편집기 |
| 웹: 오프라인 재실행 | 네트워크 끓고 새로고침 → 서비스 워커 캐시로 에디터 실행 |
| 콘솔 오류 | 0건 |

### 스크린샷 (`screenshots/`)

| 파일 | 내용 |
|---|---|
| `01-에디터-초기화면.png` | 첫 진입(빈 상태) |
| `02-영상-로드.png` | 영상 로드 + 9:16 프리뷰 |
| `03-안전영역-가이드.png` | 쇼츠/릴스 안전영역 가이드 |
| `04-트림-멀티컷.png` | 트림 + 컷 2구간 + 배속, 타임라인 |
| `05-자막-편집.png` | 자막(하단·박스) 실시간 반영 |
| `06-자막-두번째.png` | 자막(상단·외곽선·2줄) |
| `07-엔진-연결됨.png` | FFmpeg 엔진 배지 연결 상태 |
| `08-ffmpeg-렌더-진행.png` | 렌더 진행률 모달 |
| `09-ffmpeg-렌더-완료.png` | 렌더 완료/다운로드 |
| `10-브라우저-녹화-진행.png` | 브라우저 내보내기 진행 |
| `11-브라우저-내보내기-완료.png` | 완료 상태 |
| `12-모바일-레이아웃.png` | 390×844 모바일 레이아웃 |
| `13-모바일-하단.png` | 모바일 하단(내보내기 바) |
| `14-프로젝트-불러오기.png` | project.json 불러온 뒤 영상 선택 |
| `15-비율-1x1-가이드.png` | 1:1 정사각 프리뷰 + 안전영역 가이드 |
| `16-비율-16x9-가이드.png` | 16:9 가로 프리뷰 + 안전영역 가이드 |
| `17-16x9-렌더-완료.png` | 16:9 FFmpeg 렌더 완료 |
| `18-엔진-설정-팝오버.png` | 렌더 엔진 주소 설정 팝오버 |
| `19-모바일-엔진-설정.png` | 모바일 엔진 설정 팝오버 |
| `20-engine-쿼리-적용.png` | `?engine=` 주소 적용 |
| `21-오프라인-실행.png` | 서비스 워커 캐시로 오프라인 실행 |
| `22-전환-설정.png` | 구간 사이 전환 효과(디졸브 0.5초) + 타임라인 전환 표시 |
| `23-디졸브-미리보기.png` | 디졸브 중간 — 두 컷이 겹쳐 그려진 프리뷰 |
| `24-BGM-믹싱설정.png` | BGM 선택·볼륨·반복 + 오디오만 추출 버튼 |

---

## 5. 다시 검증하기

```bash
cd shorts-editor

# 테스트 영상 생성 (ffmpeg 필요)
bash tests/make_test_video.sh tests/media

# CLI 렌더
python3 local/render.py --video tests/media/clip_landscape.mp4 \
                        --project tests/sample-project.json \
                        --out tests/out/render_cli.mp4

# CLI 렌더 (전환 + BGM)
python3 local/render.py --video tests/media/clip_landscape.mp4 \
                        --project tests/out/project-trans-bgm.json \
                        --out tests/out/render_trans_bgm.mp4 --bgm tests/media/bgm_loop.m4a

# CLI 오디오만 추출 (음성 분리)
python3 local/render.py --video tests/media/clip_landscape.mp4 \
                        --extract-audio --audio-format m4a --out tests/out/audio.m4a

# 브라우저 E2E (playwright + chromium 설치 필요)
pip install playwright pillow && python3 -m playwright install chromium
python3 tests/e2e_web.py

# PWA 아이콘 재생성 (design 바꿀 때만)
python3 tests/make_icons.py
```

---

## 6. 알려진 제한

- **브라우저 재생 가능한 형식만** 불러올 수 있습니다(H.264 MP4 / WebM 권장). HEVC·ProRes 등은
  로컬 엔진의 `render.py`(영상 경로 직접 입력)로만 렌더할 수 있습니다.
- 브라우저 내보내기는 **실시간 녹화**라 길이만큼 시간이 걸리고, 백그라운드 탭에서는 느려질 수 있습니다.
- 트랜지션 프리뷰는 두 번째 `<video>` 로 들어오는 컷을 동시에 재생해 합성합니다. 그래서 프리뷰는
  실시간 재생이 기준이고, 프레임 단위로 정확한 결과는 **FFmpeg 렌더**(`xfade`/`acrossfade`)를 쓰세요.
- 브라우저 내보내기의 오디오는 원본 + BGM 을 WebAudio 로 섞습니다(전환 중 들어오는 컷의 소리는
  원본 트랙에서 그대로 이어집니다). 정확한 오디오 크로스페이드는 FFmpeg 렌더가 담당합니다.
- BGM 은 파일 자체를 IndexedDB 에 저장하므로 아주 긴 음원은 저장 공간을 많이 씁니다.
- 오디오 추출은 **첫 구간 시작 ~ 마지막 구간 끝** 범위의 원본 소리를 그대로 뽑습니다(배속·컷 편집 미적용).
- 로컬 엔진은 `127.0.0.1` 에만 열립니다. 같은 컴퓨터의 다른 페이지도 호출할 수 있으므로
  공용 PC에서는 쓰지 않을 때 서버를 종료하세요.
- 자막 폰트는 시스템의 한글 폰트를 자동 선택합니다. 원하는 폰트가 없으면
  `python3 local/render.py --font-file /경로/폰트.ttf` 또는 `server.py --font-file …` 로 지정하세요.
- 자동 저장은 **그 브라우저·그 기기**에만 남습니다(동기화 아님). 브라우저 사이트 데이터를 지우면 함께 사라지고,
  백업이 필요하면 `project.json` 으로 내려받아 두세요.
- 저장한 영상은 IndexedDB 용량(브라우저별 수GB)을 씁니다. 매우 큰 영상은 저장이 거부될 수 있고,
  이때는 토스트만 띄우고 편집·내보내기는 정상 동작합니다.
- 서비스 워커는 정적 셸만 캐시합니다. **캐시가 있는 상태에서도 항상 네트워크를 먼저** 시도하므로
  배포 직후 최신 코드가 바로 반영됩니다(오프라인일 때만 캐시 사용).
