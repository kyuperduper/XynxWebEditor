# 아키텍처

## 1. 한눈에 보기

```
┌────────────────────────── 브라우저 (정적 호스팅 / PWA) ─────────────────────┐
│  web/index.html  (manifest.webmanifest · theme-color · apple-touch-icon)    │
│    ├─ state.js         프로젝트 상태(project.json)와 파생 계산 · 비율 프리셋 · 타임라인(트랜지션) │
│    ├─ storage.js       IndexedDB(xynx_studio_db): 엔진 주소·편집 상태·원본 영상·BGM│
│    ├─ audio.js         WAV 인코딩/구간 추출 · BGM 재생 · 내보내기용 WebAudio 믹싱 │
│    ├─ render-core.js   비율별 크롭 계산 · 캔버스 그리기 · 자막 · 안전영역 · 전환 합성 │
│    ├─ player.js        컷 구간 + 배속 + 전환 재생 엔진(원본 ↔ 결과 시간 변환) │
│    ├─ export.js        MediaRecorder 내보내기 / FFmpeg 엔진 클라이언트       │
│    ├─ ui.js            패널 · 타임라인 · 자막 편집 · 내보내기 흐름 · 자동 저장│
│    ├─ pwa.js           서비스 워커 등록                                    │
│    └─ main.js          부트스트랩                                          │
│  sw.js                 정적 셸 Network-First 캐시 (API 는 통과)              │
│                                                                            │
│  원본 영상: File → URL.createObjectURL  (서버 업로드 없음)                  │
└───────────────┬────────────────────────────────────────────┬──────────────┘
                │ ① Canvas + MediaRecorder                    │ ② fetch(multipart)
                │    (실시간 녹화 → Blob → 다운로드)          │    video + project.json
                ▼                                             ▼
        MP4/WebM 파일                              ┌─────────────────────────┐
                                                    │ local/server.py         │
                                                    │ 127.0.0.1:4789          │
                                                    │ (또는 원격 ts.net)      │
                                                    │  /health  /render       │
│  /extract-audio         │
                                                    └───────────┬─────────────┘
                                                                │ subprocess
                                                                ▼
                                                    ┌─────────────────────────┐
                                                    │ ffmpeg (libx264/libass) │
                                                    └───────────┬─────────────┘
                                                                ▼
                                        선택 비율 H.264/AAC MP4 (9:16·4:5·1:1·16:9)
```

같은 렌더 규칙을 두 곳에서 구현합니다.
- **브라우저**: `render-core.js` 의 캔버스 그리기
- **로컬**: `render.py` 의 ffmpeg 필터 그래프

두 구현이 어긋나지 않도록 크롭 수식(`computeCrop` ↔ `compute_crop`), 자막 여백(`상단 220 / 하단 260 / 중앙`),
글자 크기 기준(짧은 변 1080px)을 같은 상수로 맞춥니다.

## 1-1. 출력 비율 (aspect)

| id | 해상도 | 용도 | 안전영역(1080px 짧은 변 기준) |
|---|---|---|---|
| `9:16` (기본) | 1080×1920 | 쇼츠·릴스 | 상 150 · 하 420 · 좌 48 · 우 180 (쇼츠 UI) |
| `4:5` | 1080×1350 | 인스타 피드 | 상 110 · 하 210 · 좌/우 48 |
| `1:1` | 1080×1080 | 정사각 | 상 100 · 하 170 · 좌/우 48 |
| `16:9` | 1920×1080 | 유튜브·가로 | 상 80 · 하 150 · 좌/우 60 |

- `project.aspect` 가 정본입니다. `outputWidth/outputHeight`(없으면 `output.width/height`)도 같은 값으로 맞춥니다.
  `aspect` 가 없으면 해상도 비율로 프리셋을 찾고, 그것도 없으면 9:16으로 폴백합니다.
- 프리뷰 캔버스 크기 = 출력 해상도, CSS 크기는 `fitCanvas()` 가 컨테이너에 맞춰 축소합니다(비율 유지).
- 자막 크기·여백의 기준은 **짧은 변 1080px**: `s = min(W,H)/1080`. 네 비율 모두 짧은 변이 1080이라
  같은 `fontSize` 가 같은 비율로 보입니다. 자막 상단 여백 `220·s`, 하단 여백 `260·s`.
- 안전영역은 비율별 표를 쓰고, 표에 없는 임의 해상도는 9:16 값을 비례 축소해 씁니다.
- 크롭은 cover 방식이라 비율이 바뀌면 같은 `zoom/pan` 값이 새 프레임 기준으로 다시 계산됩니다.

## 2. 데이터 흐름

1. **불러오기** — `File` 객체를 `URL.createObjectURL` 로 `<video>` 에 연결.
   `loadedmetadata` 에서 `source{width,height,duration}` 을 project 에 기록하고
   구간을 `[0, duration]` 한 개로 초기화.
2. **편집** — 모든 조작은 `project` 객체를 직접 수정하고 `syncAll()` 로
   (미디어 정보 · 구간 목록 · 자막 목록 · 타임라인 · 프리뷰)를 다시 그립니다.
   별도 프레임워크/상태 라이브러리 없음.
3. **재생** — `Player` 가 `video.currentTime` 을 구간 경계와 비교하며 다음 구간으로 넘깁니다.
   결과 시각 `tOut` ↔ 원본 시각 `srcTime` 변환은 `mapOutputTime()` 하나로 처리.
4. **내보내기**
   - ① 브라우저: 선택 비율 해상도의 오프스크린 캔버스에 매 프레임 그리고 `captureStream(30)` → `MediaRecorder`.
     오디오는 `<video>.captureStream()` 의 오디오 트랙을 그대로 합칩니다.
   - ② 로컬: `FormData(video, project)` → `POST /render?async=1` → `job` 폴링 → `GET …&download=1`.
   - ③ 파일: `state.toJSON()` 결과를 `.json` 으로 저장/불러오기.

## 2-1. 상태 보존 (storage.js) · PWA (sw.js)

앱을 닫았다 다시 열어도 작업이 이어지도록 IndexedDB `xynx_studio_db` 에 세 가지를 둡니다.

| 저장소 | 키 | 내용 | 복원 시점 |
|---|---|---|---|
| IDB `state` | `engineUrl` | 렌더 엔진 주소 (`localStorage['xynx_engine_url']` 와 이중 저장) | 부팅 직후 |
| IDB `state` | `project` | `state.toJSON()` 결과 (비율·크롭·트림·배속·오디오·자막) | 부팅 직후 |
| IDB `media` | `current-video` | `{ name, type, size, blob }` — 원본 영상 파일 | 부팅 직후 (프리뷰까지) |

- **자동 저장**: `ui.js` 의 `markDirty()` 가 편집 변경마다 불리고, 300ms 디바운스 뒤 한 번만 씁니다.
  `pagehide`/`beforeunload`/`visibilitychange(hidden)` 에서 `flushProject()` 로 밀린 저장을 밀어 넣습니다.
- **복원 순서**: 엔진 URL → 프로젝트(비율·자막 등) → 영상(편집 유지한 채 연결).
  프로젝트가 먼저 놓이므로 영상 메타데이터가 도착할 때 구간·자막이 유지됩니다(`keepEdits`).
- **덮어쓰기 방지**: 저장본을 다 읽기 전(`sessionReady`)과 복원 중(`app.restoring`)에는 쓰지 않습니다.
  빈 프로젝트(구간 0개)는 "저장된 작업 없음"으로 보고 저장본을 삭제합니다.
- **용량 초과**: `QuotaExceededError` 는 토스트만 띄우고 편집을 계속합니다(영상 저장만 건너뜀).
- **초기화**: `저장된 작업 초기화`(두 번 클릭) · 매니페스트 단축아이콘 `?new=1`.
- **PWA**: `manifest.webmanifest`(standalone·다크 테마·192/512/maskable 아이콘) + `sw.js`.
  서비스 워커는 정적 셸만 Network-First 로 캐시하고(새 배포 즉시 반영 + 오프라인 폴백),
  `/health` · `/render` · 다른 오리진 · POST · Range 요청은 가로채지 않고 통과시킵니다.

## 3. project.json 스키마

| 필드 | 타입 | 설명 |
|---|---|---|
| `aspect` | string | `9:16`(기본) / `4:5` / `1:1` / `16:9` |
| `outputWidth` / `outputHeight` | number | `aspect` 의 해상도 (외부 도구 편의용, 정본은 `output.*`) |
| `source` | object | 원본 이름·해상도·길이·fps (참고용, 렌더에는 파일이 필요) |
| `output` | object | `width`·`height`(비율 해상도) `fps` `crf` `preset` |
| `crop` | object | `zoom` 1~3, `panX`/`panY` −1~1 |
| `segments[]` | array | `start`,`end`(원본 초), `speed`(0.5~2.0) |
| `transitions[]` | array | `type`(none/fade/dissolve/wipeleft), `duration`(0.1~1.0초). 길이 = `segments` − 1 |
| `audio` | object | `volume` 0~1, `muted` |
| `bgm` | object | `volume` 0~1, `loop`, `muted`, `name` (파일 자체는 포함하지 않음) |
| `subtitles[]` | array | `start`,`end`(결과 초), `text`, `position`(top/middle/bottom), `fontSize`(24~140), `color`, `bold`, `background`(box/outline/none), `bgColor`, `bgOpacity` |

검증은 양쪽 모두 "느슨하게 받아 안전하게 정규화"합니다.
- 웹: `state.fromJSON()` — 범위 밖 값은 clamp, 구간이 비면 전체 구간 1개로 복구,
  `aspect` → `outputWidth/outputHeight` → `output.width/height` 순으로 읽고 없으면 9:16
- 로컬: `render.normalize_project()` / `resolve_output()` — 같은 규칙으로 clamp, 0.05초 미만 구간/빈 자막 제거

## 3-1. 트랜지션 시간 모델 (웹 = FFmpeg)

전환은 **두 구간이 겹치는** 방식입니다(크로스페이드).

```
segDur[i]  = (end − start) / speed
td[i]      = type==none ? 0 : min(duration, 1.0, segDur[i]/2, segDur[i+1]/2)   # 0.1 미만이면 0
outStart[0] = 0
outStart[i] = outEnd[i-1] − td[i-1]
outEnd[i]   = outStart[i] + segDur[i]
total      = outEnd[last]                                                    # = Σ segDur − Σ td
```

- 결과 시각 `t` 가 `outEnd[i] − td[i] … outEnd[i]` 안에 있으면 **나가는 컷 i** 와 **들어오는 컷 i+1** 이 동시에 보입니다.
  `mapOutputTime()` 이 `transition = { type, duration, progress, nextIndex, nextSrcTime }` 를 돌려줍니다.
- 웹 프리뷰: `<video>` 하나로는 두 프레임을 동시에 못 그리므로, `player.js` 가 두 번째 `<video>`(overlay)를
  같은 시각에 맞춰 재생하고 `render-core.drawTransitionFrame()` 이 합성합니다.
  `fade` = 검정 경유(앞 절반 나가는 컷 ↓, 뒤 절반 들어오는 컷 ↑), `dissolve` = 알파 블렌드,
  `wipeleft` = 오른쪽에서 왼쪽으로 드러남.
- FFmpeg: 효과가 이어진 구간을 그룹으로 묶어 그룹 안은 `xfade`+`acrossfade`,
  효과가 없는 경계는 `concat` 으로 이어 붙입니다(`fade` → xfade `fadeblack`).

## 3-2. 오디오 추출 · BGM 믹싱

| 경로 | 오디오 추출 | BGM 믹싱 |
|---|---|---|
| 웹 단독 | `SE.audio.extractRangeToWav()` — `decodeAudioData` → 16bit PCM WAV | 프리뷰는 `<audio>` 재생, 내보내기는 `createExportMix()` 가 원본·BGM 을 `MediaStreamDestination` 으로 합쳐 MediaRecorder 에 한 트랙으로 넣음 |
| FFmpeg 엔진 | `POST /extract-audio`(multipart) → `render.extract_audio()` → M4A(AAC 192k)/MP3 | `render.py` 가 bgm 을 추가 입력(`-stream_loop -1`)으로 받아 `volume` → `amix(normalize=0)` → `alimiter` |

추출 범위는 **첫 구간 시작 ~ 마지막 구간 끝**의 원본 소리입니다(배속·컷 미적용).
BGM 설정(볼륨·반복)은 `project.bgm` 에 있고 파일은 IndexedDB(`media.current-bgm`)에 따로 저장합니다.

## 4. 크롭 수식 (공통)

```
base  = max(출력W/원본W, 출력H/원본H)     # cover
scale = base × zoom
dw,dh = even(원본W × scale), even(원본H × scale)   # 짝수 픽셀(yuv420)
cx    = even((dw − 출력W)/2 − panX × (dw − 출력W)/2)
cy    = even((dh − 출력H)/2 − panY × (dh − 출력H)/2)
```
- 브라우저: `drawImage(video, sx, sy, sw, sh, 0, 0, W, H)` (W·H = 선택 비율 해상도)
  (`sx = cx·원본W/dw` 등으로 원본 좌표 변환)
- ffmpeg: `scale=dw:dh:flags=lanczos,setsar=1,crop=W:H:cx:cy`

## 5. ffmpeg 필터 그래프 (로컬 렌더)

구간 N개일 때:

```
[0:v]trim=start=A:end=B,setpts=(PTS-STARTPTS)/SPEED,fps=30,settb=AVTB[v0]
[0:a]atrim=start=A:end=B,asetpts=PTS-STARTPTS,aresample=48000,
     aformat=sample_fmts=fltp:channel_layouts=stereo,atempo=SPEED[a0]
… (구간 수만큼 반복)
# 전환이 있으면: 그룹 안에서 xfade/acrossfade
[v0][v1]xfade=transition=dissolve:duration=0.5:offset=2.5[vx0_1]
[a0][a1]acrossfade=d=0.5:c1=tri:c2=tri[ax0_1]
# 효과 없는 경계는 concat 으로 그룹을 이어 붙인다
[vx0_1][ax0_1][v2][a2]concat=n=2:v=1:a=1[vcat][acat]
[vcat]scale=dw:dh:flags=lanczos,setsar=1,crop=W:H:cx:cy,
      subtitles=subs.ass:fontsdir=fonts,format=yuv420p[vout]
[acat]volume=V[amain]
[1:a]atrim=0:TOTAL,asetpts=PTS-STARTPTS,aresample=48000,
     aformat=sample_fmts=fltp:channel_layouts=stereo,volume=B[bgm]
[amain][bgm]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[amixed]
[amixed]alimiter=limit=0.98,aresample=48000[aout]
```

- 원본에 **오디오 스트림이 없으면** `anullsrc` 를 두 번째 입력으로 만들어 무음 트랙을 붙입니다
  (구간 길이에 맞춰 `atrim`).
- 자막은 `render.build_ass()` 가 만든 ASS 파일을 libass로 합성합니다.
  `BorderStyle=3` + `Outline` = 반투명 박스, `BorderStyle=1` + `Shadow` = 외곽선.
  `PlayResX/Y` 를 출력 해상도와 같게 두어 픽셀 값이 그대로 쓰입니다.
- **자막 크기 보정**: libass 의 `Fontsize` 단위는 브라우저 Canvas 의 px 와 같지 않습니다.
  같은 문자열(78px)을 그려 보면 Canvas 583px / ASS 398px 이라, 웹 프리뷰와 같은 크기로 보이도록
  `FONT_SCALE = 1.4645` 를 곱합니다. 여기에 비율 스케일 `s = min(W,H)/1080` 을 함께 곱하고
  `MarginV` 도 `220·s / 260·s` 로 잡아 모든 비율에서 웹 프리뷰와 같은 비율로 보입니다.
- 폰트는 자동 탐색(`fc-list :lang=ko` → 플랫폼별 후보 → 파일명 패턴) 후
  **작업 폴더로 하드링크/복사**해 `fontsdir` 로 넘깁니다. 시스템 fontconfig 설정과 무관하게 동작.
- 진행률은 `-progress pipe:1` 의 `out_time=` 을 파싱해 0~1로 변환합니다.
- `xfade` 는 두 입력의 크기·픽셀 포맷·fps 가 같아야 하므로 구간 체인에 `fps`·`settb=AVTB` 를 고정합니다.
  `offset` 은 "지금까지 이어 붙인 길이 − 전환 길이"입니다(마지막 프레임이 겹치는 지점).
- BGM 은 원본 오디오가 없는 영상에서도 섞이도록 `anullsrc`(무음) 뒤에 입력 인덱스를 잡습니다.

## 6. 서버 구조

- `ThreadingHTTPServer`, `127.0.0.1` 바인드(외부 인터페이스 노출 없음).
- 동시 렌더는 세마포어로 2개까지, 나머지는 `queued` 상태로 대기.
- 업로드는 **디스크로 스풀**(`_body.bin`)한 뒤 boundary 오프셋을 스캔해 파일/필드를 분리합니다.
  메모리에 영상 전체를 올리지 않습니다(최대 4GB).
- 작업(`job`)은 결과 파일 경로와 함께 메모리에 보관, 1시간 뒤 자동 정리(파일 삭제).
- 응답 헤더
  - `Access-Control-Allow-Origin: <요청 Origin>` (+ `Vary: Origin`)
  - `Access-Control-Expose-Headers: Content-Disposition, Content-Length, X-Render-Info`
  - `X-Render-Info`: 완료 결과 요약 JSON(해상도·길이·바이트·소요시간)
  - `X-Audio-Info`: `/extract-audio` 결과 요약 JSON(포맷·구간·길이·바이트)
- `POST /extract-audio` 는 동기 응답입니다(추출은 보통 수 초). `format` 은 `m4a`(기본)/`mp3`/`wav`.

## 7. 시간 축 정리

- **원본 축**: `segments[].start/end`, 플레이어의 `video.currentTime`
- **결과 축**: 타임라인 눈금, 재생헤드, `subtitles[].start/end`, 내보내기 진행률

`segments` 는 원본 축, `subtitles` 는 결과 축입니다.
"자막 시작 ← 현재" 버튼은 `player.currentTime()`(= 결과 축)을 그대로 넣으므로 축이 섞이지 않습니다.

## 8. 확장 지점

| 하고 싶은 것 | 손볼 곳 |
|---|---|
| 출력 비율 추가·변경 | `state.js` 의 `ASPECTS`, `render.py` 의 `ASPECTS`, `render-core.js` 의 `SAFE_ZONES`, `web/index.html` 비율 칩 |
| 새 자막 스타일 | `render-core.drawSubtitle()` + `render.build_ass()` (같은 규칙으로) |
| BGM/오디오 교체 | `render.py` 필터 그래프에 추가 입력·`amix`, `web/js/audio.js` 의 `createExportMix` |
| 전환 효과 추가 | `state.js` 의 `TRANSITION_TYPES`·`render-core.drawTransitionFrame()`, `render.py` 의 `XFADE_NAMES` |
| 템플릿(자주 쓰는 자막 세트) | `project.subtitles` 를 JSON으로 저장/불러오기로 처리 |
