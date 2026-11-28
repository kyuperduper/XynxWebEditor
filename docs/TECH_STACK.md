# 기술 스택

## 요약

| 계층 | 선택 | 이유 |
|---|---|---|
| 웹 UI | **HTML5 + CSS3 + Vanilla JS (ES2019)** | 빌드·번들러·CDN 의존 없이 GitHub Pages에 그대로 배포. 오프라인/로컬 파일로도 동작 |
| 프리뷰 | **Canvas 2D API** | 1080×1920 프레임을 결정론적으로 그릴 수 있고, `drawImage` 로 원본 프레임을 바로 크롭. 내보내기와 같은 렌더 코드 재사용 |
| 재생 | **HTMLMediaElement + requestAnimationFrame** | 별도 라이브러리 없이 구간·배속·볼륨 제어. `playbackRate` 로 0.5~2.0× |
| 브라우저 내보내기 | **MediaRecorder + canvas.captureStream(30)** | 서버 없이 즉시 파일 생성. MP4 미지원 브라우저는 WebM으로 자동 폴백 |
| 로컬 엔진 | **Python 3.8+ 표준 라이브러리** (`http.server`, `subprocess`, `email` 대신 자체 multipart 파서) | pip 설치 없이 실행. `ThreadingHTTPServer` 로 동시 요청 처리 |
| 인코딩 | **ffmpeg** (`libx264`, `aac`, `libass`, `libass`+ASS) | 사실상 표준. CRF 기반 고화질·호환성(H.264/yuv420p) |
| 검증 | **Playwright(Chromium) + ffmpeg** | 실제 브라우저에서 로드·편집·내보내기까지 자동 확인, 산출물 해상도/길이를 ffmpeg로 확인 |

## 브라우저 API 사용 목록

| API | 쓰는 곳 | 비고 |
|---|---|---|
| `URL.createObjectURL` | 영상 로드 | 파일을 서버로 보내지 않음 |
| `<video>` + `loadedmetadata` | 원본 길이/해상도 | `duration` 이 `Infinity` 인 파일은 0으로 처리 |
| `CanvasRenderingContext2D.drawImage` | 프리뷰·내보내기 | 원본 → 9:16 크롭 |
| `measureText` / `fillText` / `strokeText` | 자막 | 줄바꿈은 문자 단위 측정으로 직접 구현 |
| `requestAnimationFrame` | 재생 루프 | 60fps 루프에서 구간 경계 검사 |
| `MediaRecorder` / `captureStream` | 브라우저 내보내기 | `videoBitsPerSecond` 9Mbps |
| `fetch` + `FormData` + `AbortController` | 로컬 엔진 | CORS, 진행률 폴링, 취소 |
| `ResizeObserver` | 캔버스 맞춤 | 9:16 비율 유지 |
| `localStorage` | 사용하지 않음 | 프로젝트는 `project.json` 파일로 보관(사용자 선택) |

### MediaRecorder 코덱 선택 순서
```
video/mp4;codecs=avc1.42E01E,mp4a.40.2   (Chrome/Edge 최신, Safari)
video/mp4
video/webm;codecs=vp9,opus
video/webm;codecs=vp8,opus
video/webm
```
`MediaRecorder.isTypeSupported()` 로 확인해 첫 지원 형식을 사용합니다.

## ffmpeg 요구 사항

- 버전: 4.x 이상 권장 (검증: 9.0.2 정적 빌드)
- 필요한 구성: `libx264`, `aac`, `libass`(자막), `libfreetype`
- 필터: `trim`, `atrim`, `setpts`, `atempo`, `concat`, `scale`, `crop`, `subtitles`, `volume`, `aresample`, `alimiter`, `anullsrc`
- 확인:
  ```bash
  ffmpeg -hide_banner -filters | grep -E " (subtitles|atempo|concat) "
  ffmpeg -hide_banner -encoders | grep -E "libx264|aac"
  ```

## 파일 크기 / 성능

| 항목 | 값 (검증 환경) |
|---|---|
| 웹 앱 총 용량 | 약 120KB (gzip 이전, 이미지·폰트 없음) |
| 프리뷰 캔버스 | 1080×1920 (CSS 로 축소 표시, 9:16 유지) |
| 로컬 렌더 속도 | 6초 원본 → 9초 결과(1080×1920) 약 8초 (preset medium, 4코어) |
| 브라우저 내보내기 | 실시간(결과 길이 ≈ 소요 시간) |
| CLI 렌더 결과 | 5.5초 = 704KB (CRF 18, 테스트 패턴 기준) |

## 의존성 정책

- **웹**: 런타임 의존성 0. 폰트는 시스템 폰트(`Pretendard → Apple SD Gothic Neo → Malgun Gothic → Noto Sans KR`).
- **로컬**: Python 표준 라이브러리만. `imageio-ffmpeg` 는 **있으면** 정적 ffmpeg 바이너리를 재사용하는 폴백일 뿐, 필수는 아님.
- **테스트**: Playwright(선택), ffmpeg(필수).

## 폴더별 역할

| 경로 | 역할 |
|---|---|
| `web/js/state.js` | 상태 모델·정규화·시간 변환 |
| `web/js/render-core.js` | 크롭·자막·가이드 그리기 (프리뷰/내보내기 공용) |
| `web/js/player.js` | 구간 재생 엔진 |
| `web/js/export.js` | 내보내기 3종 |
| `web/js/ui.js` | DOM 조립, 이벤트, 내보내기 UI 흐름 |
| `local/render.py` | project.json → ffmpeg 명령 생성·실행 (CLI 겸 라이브러리) |
| `local/server.py` | HTTP 서버, multipart 파서, job 관리, CORS |
| `tests/*` | 테스트 영상 생성, 브라우저 E2E |
