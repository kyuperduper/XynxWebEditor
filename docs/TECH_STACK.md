# 기술 스택

## 요약

| 계층 | 선택 | 이유 |
|---|---|---|
| 웹 UI | **HTML5 + CSS3 + Vanilla JS (ES2019)** | 빌드·번들러·CDN 의존 없이 GitHub Pages 에 그대로 배포. 오프라인/로컬 파일로도 동작 |
| 레이아웃 | **flex + `100dvh` + safe-area** | 모바일 브라우저 주소창 변화에도 한 화면 유지, 페이지 스크롤 없음. 홈 화면 PWA(iOS `black` — 상태바 불투명 검정, v40 에서 `black-translucent` 에서 변경)에서는 내용이 상태바 아래에서 시작하고, 노치·홈 인디케이터는 `env(safe-area-inset-*)` 로 비켜나며, `dvh` 를 모르는 Safari 는 `-webkit-fill-available` 로 폴백 |
| 프리뷰 | **Canvas 2D API + `ctx.filter`** | 1080×1920 프레임을 결정론적으로 그리기, 색감 필터까지 캔버스에서 |
| 재생 | **HTMLMediaElement + requestAnimationFrame 마스터 클록** | 사진 클립·전환·BGM 을 같은 시계로. 클립별 `playbackRate` |
| 타임라인 | **DOM 절대배치 + Pointer Events** | 블록·핸들·파형 Canvas 를 직접 조작, 프레임워크 없이 |
| 편집 기록 | **JSON 스냅샷 스택(60)** | `state.toJSON()` 재사용, 미디어 Blob 은 제외 |
| 저장 | **IndexedDB (프로젝트 + media:{id}) + localStorage 미러** | 새로고침 복원, 용량 큰 파일도 Blob 으로 보관 |
| 브라우저 내보내기 | **MediaRecorder + canvas.captureStream(30) + WebAudio 믹싱** | 서버 없이 즉시 파일. MP4 미지원 시 WebM 폴백 |
| 로컬 엔진 | **Python 3.8+ 표준 라이브러리** (`ThreadingHTTPServer`, 자체 multipart 파서) | pip 설치 없이 실행, 동시 요청 처리 |
| 전송 | **4MB 청크 × 동시 3 + SHA-256 캐시 키** | Cyberduck 식 병렬 업로드, 재렌더 시 0바이트 |
| 인코딩 | **ffmpeg** (`libx264`, `aac`, `libass`, `xfade`, `eq`) | CRF 기반 고화질·호환성(H.264/yuv420p) |
| 검증 | **Playwright(Chromium) + ffmpeg** | 실제 브라우저 조작·업로드·렌더 결과 규격 확인 |
| AI 누끼 (프리뷰) | **MediaPipe Selfie Segmentation** (CDN, 선택) | 브라우저에서 사람 마스크를 실시간으로. CDN 불가 시 자동 폴백 |
| AI 누끼 (엔진) | **rembg + onnxruntime** (선택 설치) | 영상 프레임 → 마스크 MP4 캐시 → `alphamerge` |
| AI 자막 (엔진) | **faster-whisper** (대안 openai-whisper) | CPU int8 로 로컬 받아쓰기, 타임코드 세그먼트 |
| 음악 생성 | **공식 Suno MCP** (`https://api.suno.com/mcp`, Streamable HTTP + OAuth 2.0 PKCE) | Suno 계정 OAuth 만 지원(API 키 없음). 곡 생성은 Suno 크레딧 사용 |
| Suno 클라이언트 (엔진) | **Python 표준 라이브러리** (`urllib` · `hashlib` · `secrets`) | OAuth PKCE·SSE 파싱·`Mcp-Session-Id` 유지. 토큰은 `~/.xynx/suno-auth.json`(0600) |
| Suno 백엔드 (정적 배포) | **Cloudflare Pages Functions** (`functions/suno/[[path]].js`) | Web Crypto AES-GCM + `HttpOnly; Secure; SameSite=Lax` 쿠키. 서버 저장소(KV/D1) 없음 |

## 브라우저 API 사용 목록

| API | 쓰는 곳 | 비고 |
|---|---|---|
| `URL.createObjectURL` | 미디어 라이브러리 | 파일을 서버로 보내지 않음 |
| `<video>/<img>/<audio>` + `loadedmetadata` | 메타·재생 | `duration` 이 `Infinity` 면 0 처리 |
| `CanvasRenderingContext2D.drawImage` | 프리뷰·내보내기 | 클립별 cover 크롭 |
| `ctx.filter` (`brightness/contrast/saturate`) | 색감 | FFmpeg `eq` 와 같은 값 |
| `measureText` / `fillText` / `strokeText` | 자막 | 문자 단위 줄바꿈, 자유 좌표 |
| `OffscreenCanvas` 대신 일반 canvas | 썸네일·필름스트립·파형 | `toDataURL` 로 블록 배경 |
| `AudioContext.decodeAudioData` | 파형 peaks · WAV 추출 | 1600 버킷 최대 진폭 |
| `requestAnimationFrame` | 재생 루프 | `performance.now()` 델타 |
| `MediaRecorder` / `captureStream` | 브라우저 내보내기 | 9Mbps, 오디오는 WebAudio 믹스 |
| `fetch` + `AbortController` + 커스텀 헤더 | 청크 업로드 · 렌더 폴링 | CORS + preflight |
| `crypto.subtle.digest('SHA-256')` | 업로드 캐시 키 | 64MB 초과·비보안 컨텍스트는 메타 키 |
| `indexedDB` | 프로젝트·미디어·엔진 주소 | `localStorage` 는 미러/설정 |
| `ResizeObserver` | 프리뷰 오버레이 정렬 | 선택 박스 좌표 갱신 |

### MediaRecorder 코덱 선택 순서
```
video/mp4;codecs=avc1.42E01E,mp4a.40.2
video/mp4
video/webm;codecs=vp9,opus
video/webm;codecs=vp8,opus
video/webm
```

## ffmpeg 요구 사항

- 버전: 5.x 이상 권장 (검증: 9.0.2 정적 빌드)
- 필요한 구성: `libx264`, `aac`, `libass`, `libfreetype`
- 필터: `trim`, `atrim`, `setpts`, `atempo`, `xfade`, `acrossfade`, `concat`, `scale`, `crop`,
  `eq`, `fps`, `ass`, `volume`, `adelay`, `apad`, `amix`, `alimiter`, `anullsrc`
- 확인:
  ```bash
  ffmpeg -hide_banner -filters | grep -E " (xfade|acrossfade|ass|eq) "
  ffmpeg -hide_banner -encoders | grep -E "libx264|aac"
  python3 local/render.py --check
  ```

## 파일 크기 / 성능 (검증 환경)

| 항목 | 값 |
|---|---|
| 웹 앱 총 용량 | 약 190KB (JS/CSS, 이미지·폰트 없음) |
| 프리뷰 캔버스 | 선택 비율 해상도 (CSS 로 축소, 비율 유지) |
| 13초 · 1080×1920 렌더 | veryfast 약 25초, medium 약 60초 (4코어) |
| 청크 업로드 | 4MB × 3 동시, 로컬 4MB ≈ 0.5초 |
| 재렌더 | 미디어 업로드 0바이트(캐시), 렌더만 수행 |
| 브라우저 내보내기 | 실시간(결과 5.5초 → 파일 5.6초) |

## 의존성 정책

- **웹**: 런타임 의존성 0. 폰트는 시스템 폰트(`Pretendard → Apple SD Gothic Neo → Malgun Gothic → Noto Sans KR`).
- **로컬**: Python 표준 라이브러리만. `imageio-ffmpeg` 는 **있으면** 정적 ffmpeg 바이너리를 재사용하는 폴백.
- **AI(선택)**: `rembg`·`onnxruntime`·`faster-whisper` 는 `setup-tx2.sh --with-ai` 로만 설치합니다.
  기본 파이프 실행은 설치하지 않고, 없을 때는 상태(`/health features`)와 설치 명령을 돌려줍니다.
- **테스트**: Playwright(선택), ffmpeg(필수), numpy(선택: 오디오 톤 분석).

## 폴더별 역할

| 경로 | 역할 |
|---|---|
| `web/js/state.js` | 프로젝트 v3 모델·정규화·타임라인 계산 |
| `web/js/history.js` | 실행취소/다시실행 |
| `web/js/storage.js` | IndexedDB 프로젝트·미디어·엔진 주소 |
| `web/js/media.js` | 미디어 라이브러리(요소·필름스트립·파형) |
| `web/js/progress.js` | 미디어 임포트 로딩 바(단계·%·파일명/용량·오류 정리) |
| `web/js/render-core.js` | 크롭·색감·전환·자막·누끼 그리기 (공용) |
| `web/js/segment.js` | 브라우저 AI 누끼 마스크(MediaPipe) · 폴백 상태 |
| `web/js/ai.js` | 엔진 AI 호출(자동 자막·누끼 마스크) · 자막 시각 환산 |
| `local/ai.py` | rembg 누끼 · faster-whisper 자동 자막 · 설치 상태/안내 |
| `web/js/player.js` | 멀티 클립 재생·볼륨 |
| `web/js/timeline.js` | 멀티트랙 타임라인 UI·제스처 |
| `web/js/export.js` | 청크 업로드·캐시·렌더 클라이언트·MediaRecorder |
| `web/js/ui.js` | 화면 조립·시트·직접 조작·흐름 |
| `web/js/icons.js` | 커스텀 SVG 아이콘 스프라이트(24 그리드·stroke 1.6) |
| `local/render.py` | project.json + 미디어 → ffmpeg 명령 생성·실행 |
| `local/server.py` | HTTP 서버·업로드 캐시·job 관리·CORS·AI 엔드포인트 |
| `tests/e2e_web.py` | 브라우저 E2E + 렌더 규격 검증 |
