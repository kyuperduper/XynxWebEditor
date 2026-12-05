# 아키텍처 — XynxWebEditor v3 (멀티트랙 · 캡컷 패리티 · 2차 AI 확장)

## 1. 한눈에 보기

```
┌──────────────────────────── 브라우저 (정적 호스팅 / PWA) ────────────────────────────┐
│  index.html  (상단 바 · 프리뷰 · 3트랙 타임라인 · 컨텍스트 툴바 · 시트)               │
│    state.js        프로젝트 v3 모델(tracks) · 클립/자막/BGM/레이어 정규화 · (v1/v2 호환)│
│    history.js       실행취소/다시실행 스냅샷 (60단계, 드래그는 1단계로 묶음)          │
│    storage.js       IndexedDB: 프로젝트 + 여러 미디어(media:{id}) + 엔진 주소         │
│    media.js         미디어 라이브러리: video/img/audio, 메타·썸네일·필름스트립·파형    │
│    progress.js      미디어 임포트 로딩 바(단계·%·파일명/용량 · 항상 정리)              │
│    icons.js         커스텀 벡터 아이콘 세트(24 그리드 · stroke 1.6 · currentColor)     │
│    segment.js       브라우저 AI 누끼(Selfie Segmentation) 마스크 캐시(120ms 스로틀)     │
│    ai.js            엔진 AI 호출(자동 자막·누끼 마스크) + 세그먼트→타임라인 환산        │
│    render-core.js   프레임 그리기(크롭·색감·전환·자막·누끼·안전영역)                   │
│    player.js        마스터 클록 재생, 요소 동기화, 클립 볼륨/크로스페이드, BGM        │
│    timeline.js      눈금·플레이헤드·V/S/A 트랙 레인·헤더(M/S/눈/잠금)·트랙 간 드래그   │
│    ui.js            화면 조립, 프리뷰 직접 조작, 툴바/시트, 복원, 내보내기 흐름       │
│    export.js        청크 업로드 + 캐시 확인 + 렌더 클라이언트 / MediaRecorder          │
│    pwa.js · sw.js   서비스 워커(정적 셸 Network-First, API 는 통과)                    │
│                                                                                      │
│  원본 파일: URL.createObjectURL — 어디로도 업로드되지 않음(로컬 엔진 제외)            │
└───────────────┬──────────────────────────────────────────────┬───────────────────────┘
                │ ① Canvas + MediaRecorder(실시간)             │ ② /upload/check → /upload/chunk ×N
                ▼                                              ▼    → /render(mediaId)
          MP4/WebM 파일                                 ┌──────────────────────────────┐
                                                       │ local/server.py (127.0.0.1)   │
                                                       │  미디어 캐시(.media_cache)     │
                                                       │  job 큐 · 진행률 · CORS       │
                                                       └──────────────┬───────────────┘
                                                                      │ subprocess
                                                                      ▼
                                                       ┌──────────────────────────────┐
                                                       │ ffmpeg (libx264/libass/eq)    │
                                                       └──────────────┬───────────────┘
                                                                      ▼
                                             선택 비율 H.264/AAC MP4 (9:16·4:5·1:1·16:9)
```

같은 렌더 규칙을 두 곳에서 구현하며, 상수를 맞춰 결과가 어긋나지 않게 합니다.

| 규칙 | 웹 | FFmpeg |
|---|---|---|
| 크롭(cover+zoom/pan) | `render-core.computeCrop` | `render.compute_crop` |
| 클립 시간축 | `state.timeline` | `render.timeline_duration` |
| 전환(경계 중심·길이 불변) | `drawTransitionFrame` · `state.sideAt` | `xfade`(offset=누적−td/2) + `acrossfade` / `concat` |
| 색감 | `ctx.filter brightness/contrast/saturate` | `eq=brightness:contrast:saturation` |
| 자막 위치 | `drawSubtitle` (`x*W`, `y*H` 중심) | ASS `\an5\pos(x*W, y*H)` |
| 자막 크기 | `fontSize * min(W,H)/1080` | `Fontsize = fontSize * s * 1.4645` |

## 2. 모듈 지도

| 파일 | 책임 | 의존 |
|---|---|---|
| `state.js` | 스키마·정규화·파생값. UI/DOM 모름 | — |
| `history.js` | 스냅샷 스택. `before()` = 변경 직전 상태 push | state |
| `storage.js` | IndexedDB CRUD + 디바운스 저장 + 엔진 주소 이중 저장 | state |
| `media.js` | Blob URL, `<video>`/`<img>`/`<audio>`, 메타, 필름스트립(6프레임), peaks(1600버킷). `report(stage,pct)` 로 읽기·썸네일·파형·저장 단계를 알린다 | state, storage, audio |
| `progress.js` | `SE.importProgress.begin({total})` → `job.file()`·`handle.stage()`·`job.finish()`. 파일명·용량·단계·%·오류를 그리고, 최소 표시 시간 뒤 스스로 사라진다 | icons |
| `icons.js` | SVG 심볼 스프라이트 + `SE.icons.icon()` — 이모지 없는 단일 아이콘 세트 | — |
| `render-core.js` | 순수 그리기. 프리뷰·내보내기 공용. V1 클립이 아직 준비 전(`seeking`·`readyState<2`)이면 직전 유효 프레임(오프스크린 홀드)을 유지. 위 레이어가 화면을 불투명하게 덮으면 아래를 그리지 않는 **오클루전 컬링**(`layerOpaqueCover`·`opaqueCoverIndex`·`occlusionAt`)과 재생 중 보간 품질(`setSmoothing`) | state, segment |
| `segment.js` | MediaPipe Selfie Segmentation 로더 · 120ms 스로틀 마스크 캐시 · 폴백 상태 | — |
| `ai.js` | `/auto-captions`·`/remove-bg` 클라이언트, 마스크 준비(ensureMasks), 자막 시각 환산 | state, export |
| `player.js` | 재생 클록·요소 동기화·볼륨 계산. 덮인 V1/하위 레이어의 `<video>` 는 소리가 없을 때만 쉬게 하고(`setOcclusionCull`), V1·V2 클립 소리는 `<video>` 요소가 직접 낸다(v52) | state, render, audio |
| `timeline.js` | 타임라인 DOM, 포인터 제스처(트림/이동/스크럽), 줌 | state, history, library |
| `export.js` | 엔진 클라이언트(청크 업로드/캐시), 브라우저 녹화, JSON | state, audio, library |
| `notify.js` | PWA 완료 알림 — `notifyReady()`·`requestNotifyPermission()`·`notifyExportResult()`. 권한·설정·iOS 홈 화면 여부를 판단하고 SW 알림(폴백: 페이지 Notification)을 띄운다 | — (Notification·Service Worker) |
| `ui.js` | 조립·이벤트·시트·복원·진행 모달 | 전부 |
| `suno.js` | Suno MCP 음악 만들기 패널 — 백엔드 해석(엔진/Pages), OAuth 팝업, 생성 폴링, `SE.library.add` → A1/A2 삽입 | state, media, ui, exporters, icons |
| `motion.js` | 모션 그래픽 카드 — `computeLayout`(줄바꿈·크기·블록 좌표)·`animState`(페이드업/슬라이드/줌인/타이핑)·`drawCard`·`exportMarkdown`/`parseMarkdown`/`docToTimeline`(Motion.md). **`local/motion.py` 와 기하 상수·이징 곡선이 같아야 한다** | state |
| `ui-motion.js` | 「모션」 시트와 카드 인스팩터(문구·레이아웃·색·길이·Motion.md 적용) | state, motion, ui |

`SE.library` 는 `media.js` 가 만드는 단일 인스턴스입니다. 타임라인·플레이어·렌더러가 모두 여기서
`clip.mediaId` 로 요소를 찾습니다.

## 3. 데이터 모델 (`project`)

```js
{
  aspect: '9:16',
  output: { width, height, fps, crf, preset },
  clips: [{
    id, kind: 'video'|'image', mediaId, name,
    width, height, sourceDuration,          // 원본 메타(사진은 0)
    start, end, speed,                      // 원본 in/out(초), 0.25~4×
    volume, muted,                          // 클립별 소리
    crop: { zoom 1~4, panX -1~1, panY -1~1 },
    filter: { preset, brightness -0.5~0.5, contrast 0.4~2, saturation 0~3 },
    transition: { type, duration }          // '다음' 클립으로 넘어가는 전환
  }],
  audio: { volume, muted },                 // 전체(마스터)
  bgm: { volume, loop, muted, name, mediaId, duration,
         trackStart, trimStart, trimEnd },   // 타임라인 위치 + 파일 구간
  subtitles: [{ id, start, end, text, x, y, fontSize, color, bold,
                background, bgColor, bgOpacity }]
}
```

- `clip.transition` 은 **그 클립의 꼬리**에 붙습니다(마지막 클립은 항상 none).
- `subtitles.x/y` 는 0~1 정규화 좌표이며 **블록 중심**입니다. `position(top/middle/bottom)` 은
  v1 호환용으로만 읽고 y(0.16/0.5/0.82)로 변환합니다.
- 사진 클립은 `start=0`, `end` 가 표시 길이(0.2~60초)입니다.
- **모션 카드(v63)**: `kind:'motion'` + `motion:{layout,eyebrow,title,subtitle,bg,bgColor,bgColor2,angle,accent,textColor,subColor,align,anim,intro,pattern}`.
  미디어가 없고(`mediaId:''`), 사진처럼 정지 클립 규칙(`start=0`, `speed` 무시)을 따르며 V1 시퀀스·전환 규칙에 그대로 참여합니다.
  프리뷰·브라우저 내보내기는 `render-core.drawFrame → SE.motion.drawCard`, FFmpeg 는 `local/motion.py` 가
  같은 식으로 PNG 프레임을 만들어 `image2` 입력으로 씁니다.
- **오디오 분리(J·L 컷)**: `state.detachClipAudio(project, clipId)` 가 클립의 `start/end` 를
  `trimStart/trimEnd` 로 옮긴 자유 오디오 아이템(`aitem`)을 빈 A 레인(A1·A2…)에 만들고
  원본 클립을 `muted=true` 로 둡니다. `sourceDuration` 은 원본 영상 전체 길이라 블록을 영상보다
  길게 늘일 수 있고, 영상을 잘라도 블록은 남습니다(`sourceKind:'video'` → `<video>` 요소로 재생).

### v1 → v2 마이그레이션
`fromJSON()` 은 `clips` 가 없고 `segments` 가 있으면 **같은 원본을 쓰는 클립 배열**로 바꿉니다.
`crop` 은 모든 클립에, `transitions[i]` 는 `clips[i].transition` 에 매핑합니다.
BGM `mediaId` 가 없으면 관례 키 `bgm` 으로 연결하고, 저장소의 옛 키(`current-video`, `current-bgm`)도
복원 시 확인합니다.

## 4. 타임라인 시간 모델 (웹 = FFmpeg)

```
clipDur[i] = (end − start) / speed
td[i]      = type==none ? 0 : min(duration, 1.0, clipDur[i]/2, clipDur[i+1]/2)   # 0.1 미만 → 0
outStart[0] = 0
outStart[i] = outEnd[i−1] − td[i−1]
outEnd[i]   = outStart[i] + clipDur[i]
total       = outEnd[last]
```

`mapOutputTime(project, t)` 는 `{index, clip, local, srcTime, transition, pastEnd}` 을 돌려줍니다.
`transition` 은 `{type, duration, progress, nextIndex, nextClip, nextSrcTime}` 으로,
`local ≥ dur − td` 인 구간에서만 채워집니다. 프리뷰는 이 값으로 두 프레임을 합성합니다.

**v59 — `pastEnd`**: `tOut > total + 1e-4`(V1 클립이 모두 끝나고 오디오·BGM·V2·자막만 남은 구간)이면 `true`.
`total` 은 V1 클립 시퀀스의 끝일 뿐이고 프로젝트 길이는 `duration(project)`(오디오·BGM·V2·자막 포함)이므로,
그 사이 구간에서 예전에는 `clamp` 때문에 마지막 클립이 활성으로 남아 마지막 프레임이 붙잡혔다.
이제 `render-core.drawFrame` 은 그 구간에 클립을 그리지 않고(순수 검정 `#000`, V2·자막은 그대로) `player.js` 는
그 V1 `<video>` 를 `used` 에 넣지 않아 `_stopStale` 이 멈춘다. `clip`·`index` 는 기존 호출부(split/trim/자막·ai-editor)
호환을 위해 그대로 두고, 끝점 정각(`t === total`)도 종전처럼 last 클립을 돌려준다. FFmpeg 엔진은 같은 경계를
`tpad=stop_mode=add:color=black` 으로 처리한다(`tests/v59_tail_render_check.py` 가 실제 렌더 픽셀로 확인).

## 5. 재생 엔진 (`player.js`)

- **마스터 클록**: `requestAnimationFrame` + `performance.now()` 델타. 사진 클립·전환·BGM 이
  모두 같은 시계를 쓰므로 클립 종류와 무관하게 결과 타임라인이 일정합니다.
- **요소 동기화**: 활성 클립(과 전환 중 반대편 클립)의 `<video>` 에 `playbackRate=clip.speed`,
  기대 시각과 0.22초(재생)/0.04초(정지) 이상 벌어지면 `currentTime` 보정.
  클립이 막 바뀐 첫 프레임만 0.05초까지 맞추고, 그 보정은 클립당 한 번입니다(반복 시크 금지).
  화면에 없는 클립은 `pause()` 하고 `volume=0`.
- **프리롤 (v44)**: 전환 없는 다음 V1 클립은 남은 3초에 슬롯 `<video>` 를 잡고(`elementFor`),
  1.6초에 시작 시점으로 시크하며(`readyState>=2`), 0.18초에 `muted` 로 굴려 데웁니다.
  같은 원본을 쓰는 비연속 구간(중간 컷 삭제)도 클립마다 별도 슬롯이라 동시에 준비됩니다.
  준비 상태는 `player.prerollState()`, 보호 목록은 `player.prerollElements()`.
- **소리**: `gains(map)` 이 `masterVolume × clip.volume` 을 계산하고, 전환 중에는
  같은 원본이 이어지는 경계면 `progress 0.5` 에서 바통만 터치(합=1, 에코 없음), 다른 클립이면
  등출력 `cos`/`sin` 으로 크로스페이드합니다. 내보내기(WebAudio)도 같은 함수를 씁니다.
  **v62 — 볼륨 100% 초과(최대 300%)·음성 보정(speech) 클립**은 `<video>.volume`(상한 1.0)으로 낼 수
  없어 `audio.js ClipVoiceMixer` 가 원본 오디오를 디코딩해 `AudioBufferSourceNode → GainNode`(speech 는
  highpass 90Hz → 컴프레서)로 내고 요소는 무음으로 둡니다(`createMediaElementSource` 금지).
  재생 시작은 항상 `muted` 로 걸고(자동재생 정책) 재생이 시작된 뒤 폴니다 — 언뮤트가 늦는
  기기는 0.6초 동안 다시 걸고, 그래도 멈춰 있으면 `currentTime` 을 다시 써서 오디오를 깨웁니다.
  음성 변조·노이즈 감소로 WebAudio 그래프를 타는 요소는 `clipGain` GainNode 가 출력을 쥡니다.
- **오클루전 컬링 (v51·v52)**: `render.occlusionAt(project, t, W, H)` 가 가장 위쪽의 **불투명 덮음 레이어**를
  찾으면 그 아래 V1·레이어는 `drawImage` 를 건너뜁니다. **소리가 나야 하는 클립(`hear`)은
  가려져 있어도 `<video>` 를 `used` 에 넣어 계속 재생**하고, 음소거·볼륨 0 인 가려진 레이어만
  `_stopStale` 이 `pause` 합니다 — 화면에 안 보인다고 요소를 세우면 그 클립 소리까지 끊깁니다(v52).
  내보내기는 요소 오디오를 탭해야 하므로 `setOcclusionCull(false)` 로 요소 쉬기를 끕니다.
- **V1·V2 클립 소리 (v52)**: 클립 소리는 **`<video>` 요소가 직접** 냅니다. v51 은 페이드·볼륨<1·가려짐
  클립을 `ClipAudioRouter` 로 AudioBuffer 재생했지만, **비디오 파일 전체 `decodeAudioData`** 가
  iPhone 메모리·CPU 를 폭주시켜 영상·소리가 버벅이고 0.25초 오차마다 `stop/start` 로 끊겼습니다.
  페이드·볼륨은 요소 `volume` 으로 걸고, `speed` 는 `playbackRate` 로 맞춥니다.
- **오디오 트랙 AudioBuffer (v50·v51·v53)**: A2~ 오디오 아이템 중 **페이드 인/아웃이 있거나 볼륨<1**인 것
  (v53: `sourceKind` 제한 없음 — 일반 오디오 파일 포함)과 BGM(A1, 볼륨<1)은 원본을 한 번 디코딩해
  `AudioBufferSourceNode → GainNode` 로 소리를 냅니다.
  **디코딩이 끝나기 전에는 요소를 세우지 않고 `<audio>`/`<video>` 로 먼저 재생**하고, `_syncBuffer` 가
  성공한 뒤에만 요소를 세웁니다(v52). 재생 중 `gain` 0(페이드인 시작)에도 보이스를 유지하고,
  위치 드리프트 재시작은 **0.6초**를 넘을 때만 합니다. 내보내기·디코딩 실패·긴 원본(>240초)은
  요소 경로로 돌아갑니다(`player.setBufferPath(false)`). 요소 경로에는 `createMediaElementSource` 를
  **걸지 않습니다**(v53) — iOS Safari 에서 `<audio src="blob:">` 라우팅이 소리를 통째로 무음으로 만들고,
  `muted` 는 의도로만 정하며 페이드는 `volume` 으로만 겁니다.
- **보간 품질 (v51)**: `drawFrame({playing:true})` 이면 `imageSmoothingQuality='low'`,
  일시정지·스크럽·내보내기(기본)는 `'high'`.
- **BGM**: `trackStart` 이전은 정지, `trimStart~trimEnd` 구간을 `loop` 여부에 따라 반복/종료.
  볼륨<1 이면 버퍼 경로가 `loopStart/loopEnd` 로 같은 구간을 반복합니다.
- 끝에 도달하면 `loop` 가 아니면 정지합니다.

## 6. 프리뷰 직접 조작 (`ui.js`)

- **자막**: 캔버스 좌표로 `layoutSubtitle()` 의 박스를 히트테스트 → 선택 후 드래그.
  이동량은 캔버스 픽셀 → 정규화 좌표로 변환하고, `|x − 0.5| < 0.025` 면 x=0.5 로 스냅하며
  세로 가이드(`#pvGuide`)를 표시합니다.
- **클립 팬**: 선택된 클립을 드래그하면 `computeCrop` 의 여유분(overX/overY)에 비례해
  `panX/panY` 를 바꿉니다(여유가 없으면 그 축은 고정).
- **줌**: 휠(`exp(−deltaY·0.0015)`) 또는 두 손가락 핀치 비율. 1~4×.
- **선택 박스**는 캔버스가 CSS 로 축소된 배율을 곱해 DOM(`#pvSel`)에 그립니다.

## 7. 타임라인 UI (`timeline.js`)

- 눈금 간격은 `step·pps ≥ 54px` 인 후보(0.25…300초) 중 첫 값. `pps = 60 × zoom` (0.4~8×).
- 블록은 절대 위치(`left = outStart·pps`)이고, 전환 버튼(`⚡`)은 트랙 위 여백에 놓습니다.
- 포인터 제스처는 **document 레벨** 리스너로 처리해, 드래그 중 `render()` 로 DOM 을 다시 그려도
  이어집니다. 이동/트림 값은 항상 원본 스냅샷(`orig`) + 델타로 계산해 누적 오차가 없습니다.
- 트림 규칙
  - 영상 왼쪽: `start += Δt·speed` (0 ~ end − 0.2·speed)
  - 영상 오른쪽: `end += Δt·speed` (start + 0.2·speed ~ sourceDuration)
  - 사진: 좌우 모두 길이(`end`)를 늘리고 줄임(0.2~60초)
  - BGM 왼쪽: `trimStart` 와 `trackStart` 를 함께 밀어 오른쪽 끝을 고정
- 클립 몸통 드래그 → 손을 뗄 때 대상 인덱스로 이동(순서 변경).
- 끌기·다듬기 중에는 **제자리 교체 토스트**(`toast(..., { key: 'tl-gesture' })`)로 지금 조작을 보여 줍니다.
  V1 클립 순서는 `순서 이동 · 이름 → n번째`, V1 클립 트림은 `앞/뒤 다듬기 · 값 (길이)`, 그 밖의 트랙은
  `{트랙/이름} 이동·다듬기 · 시작s~끝s (길이)`. 값은 매 프레임 프로젝트에서 새로 읽어 같은 슬롯의 숫자만
  바뀌고(토스트가 쌓이지 않음), 놓는 순간 같은 자리에서 확인 문구로 교체됩니다.
- **가장자리 자동 스크롤**: 제스처(`this._drag`) 중 포인터가 `#tlScroll` 뷰포트 좌/우 44px 안쪽에 있으면
  `requestAnimationFrame` 루프가 `scrollLeft` 를 프레임당 최대 16px 흘립니다. 흘린 픽셀은 `drag.autoScroll`
  에 누적돼 델타 계산에 더해지므로 손가락이 멈춰 있어도 블록이 계속 늘어나고 이동하며, 순서 삽입 위치도
  `_reorderTarget` 이 스크롤된 내용 좌표로 다시 계산합니다. 손을 떼면(`pointerup`·`pointercancel`·`blur`) rAF 는
  즉시 취소되고, 플레이헤드 스크럽과는 무관합니다.
- v3 자유 트랙: 레인은 `#tlLanes` 안에서 **흐름 배치**(행 높이 = `ROW_H[type]`)라 헤더 열과 1:1로
  정렬되고, 트랙이 늘면 `#tlScroll` 이 세로로 스크롤합니다. V1 클립을 V2 레인에 놓으면
  `tlStart`·`x`·`y`·`scale` 을 가진 **레이어 아이템**으로 바뀌고, 반대로 V2 → V1 은 클립 시퀀스의
  드롭 위치에 삽입됩니다. 같은 타입 트랙끼리만 이동하고, `locked` 트랙은 `_onDown` 에서 차단합니다.
- 트랙 상태: `muted`(소리) · `solo`(오디오 격리) · `hidden`(프리뷰/렌더 제외) · `locked`(편집 차단).
- 오디오 트랙은 peaks 배열을 블록 폭에 맞춰 Canvas 에 그립니다(2× DPR).
- **모바일 중앙 고정 플레이헤드(`≤820px`)**: `render()` 가 `#playhead` 를 스크롤 컨테이너 밖
  `.dock-body` 로 옮기고(`_mountCenterHead`), 위치는 순수 CSS `.dock-body > .tl-playhead{left:calc(50% + var(--tl-head-w)/2)}`
  가 잡습니다. `--tl-head-w` 는 `_syncHeadW()` 가 **실제 트랙 헤더 폭**(`offsetWidth` 폴백)으로 적고
  render·리사이즈·모드 전환에서만 갱신합니다 — 스크롤·재생 중에는 `style.left` 를 다시 쓰지 않아 떨림이 0px 입니다.
  **모드 전환에서 인라인 `left` 는 반드시 지웁니다(v55)** — 데스크톱이 적어 둔 `left = 시간×pps` 가 남으면
  인라인 스타일이 CSS 중앙 정렬을 이겨 선이 화면 밖에 서고, 사용자에게는 플레이헤드가 사라진 것으로 보입니다.
  타임라인 좌우 패딩은 `_centerPad() = (스크롤창 − 헤더폭)/2` 로 0초·끝도 중앙에 오고, 스크롤(`scrollLeft`)이 곧 시간입니다.
- **세로 스크롤에서도 눈금자는 상단 고정(v59)**: `.tl-ruler` 와 `.head.ruler-head` 가 `position:sticky; top:0`
  이고, sticky 가 흐름에 남겨 놓는 높이는 `margin-bottom:calc(-1 * var(--ruler-h))` 로 상쇄해 레인 절대좌표
  (`lane-video{top: ruler+gap}` 등)와 `#tlContent` 높이 계산은 그대로입니다. 눈금자는 `z-index:6`,
  플레이헤드 선은 `8` 이라 스크롤 중에도 선이 눈금자 위를 지나고, 눈금자 안의 **`.tl-ph-mark`(▼)** 가
  `updatePlayhead()` 의 시간 좌표를 따라가 스크롤 중에도 잡고 긁을 수 있습니다(모바일 중앙 헤드 모드에서는 숨김).

## 8. 실행 취소 / 다시 실행 (`history.js`)

```js
history.before(label)   // 변경 직전 스냅샷을 push (드래그 중에는 무시)
history.begin(label)    // 제스처 시작: 한 번만 push
history.end()           // 제스처 끝: 현재 상태를 기준값으로
history.abort()         // 움직임이 없었으면 방금 항목 제거
history.undo()/redo()   // apply → state.fromJSON(snapshot)
```
`lastJson` 비교로 같은 상태의 중복 항목을 막고, 최대 60단계를 유지합니다.
모든 스냅샷은 `state.toJSON()` 결과이므로 미디어 Blob 은 포함되지 않습니다(mediaId 만).

## 9. 저장소 (`storage.js`)

| 스토어 | 키 | 값 |
|---|---|---|
| `state` | `project` | `state.toJSON()` + savedAt (localStorage 미러 동반) |
| `state` | `engineUrl` | `{url, savedAt}` (localStorage `xynx_engine_url` 과 이중) |
| `state` | `engineConfig` | `{url, remoteUrl, mode, fallback, savedAt}` — 엔진 모드·외부 서버 주소·자동 폴백 (localStorage 4키와 이중) |
| `media` | `m_<id>` | `{id, name, type, size, blob, savedAt}` — 클립 원본·사진 |
| `media` | `bgm` | BGM 파일 (관례 키) |

- 300ms 디바운스 자동 저장, `pagehide`/`beforeunload`/`visibilitychange` 에서 flush.
- 복원: 프로젝트 → 참조된 mediaId 들을 병렬 복원 → BGM → 옛 키 폴백 → 빈 클립에 원본 연결.
- `pruneMedia(keepIds)` 로 참조되지 않는 파일을 정리할 수 있습니다(초기화 시 전체 삭제).
- 용량 초과(`QuotaExceededError`)는 토스트만 띄우고 편집을 계속합니다.

## 10. 내보내기

### 10-1. 브라우저 (MediaRecorder)
오프스크린 캔버스에 `render.drawFrame()` 으로 프레임을 그리고 `captureStream(30)` → `MediaRecorder`.
오디오는 **모든 클립·레이어의 `<video>` + BGM + 자유 오디오 트랙(`TrackMixer`)** 을 WebAudio `MediaStreamDestination` 으로 섞고,
매 프레임 `player.gains()` 로 클립별 GainNode 를 갱신해 전환 크로스페이드를 반영합니다.

### 10-2. FFmpeg 엔진 — 병렬 청크 업로드 + 캐시

```
1) 파일마다 key = sha256(내용)  (64MB 초과·crypto.subtle 없으면 name:size:lastModified)
2) GET /upload/check?key=…&name=…&size=…
   ├ cached → mediaId 재사용 (업로드 0바이트)
   └ miss   → 3) 4MB 청크를 동시 3개 업로드 (진행률·속도 콜백)
3) POST /upload/chunk  헤더: X-Upload-Key/Name/Index/Total/Size, 본문: octet-stream
   서버: parts/<hash(key)>/<index>.part 로 저장 → 마지막 조각에서 순서대로 조립
         → media/<mediaId>_<name> → index.json 등록
4) POST /render {project, media:{<clip.mediaId>: <uploadMediaId>}, bgm}
   → job 폴링 → GET /render?job=…&download=1
```
- `mediaId = up_<sha1(key)[:12]>` 로 결정적입니다.
- 서버가 업로드 API 를 모르면(404) 클라이언트는 **multipart 폴백**으로 한 번에 보냅니다.
- 캐시는 `local/.media_cache` (`--cache-dir`), `/health`·`/upload/stats` 로 통계를 봅니다.

## 11. FFmpeg 필터 그래프

클립 N개(입력 N개, 소리 없는 클립마다 `anullsrc` 1개, BGM 1개):

```
[i:v]trim=start=S:end=E,setpts=(PTS-STARTPTS)/SPEED,
     scale=dw:dh:flags=lanczos,setsar=1,crop=W:H:cx:cy,
     eq=brightness:B:contrast:C:saturation:S,
     fps=FPS,trim=duration=D,setpts=PTS-STARTPTS,format=yuv420p [vi]
[i:a]atrim=start=S:end=E,asetpts=PTS-STARTPTS,atempo…,aresample=48000,
     aformat=fltp:stereo,volume=V,atrim=duration=D [ai]
# 전환이 이어진 그룹: xfade + acrossfade
#  v62 — 클립마다 앞뒤 여유 핸들을 TD/2 씩 트림으로 늘리고(소스 밖은 tpad=clone),
#  offset = 누적길이 − TD/2 → 출력 길이는 Σ 클립 길이 그대로.
#  오디오는 같은 원본 경계 tri(합=1) · 다른 클립 qsin(등출력) · 같은 그림 경계 concat
[v0][v1]xfade=transition=fade:duration=TD:offset=ACC-TD/2 [vx]
[a0][a1]acrossfade=d=TD:c1=qsin:c2=qsin [ax]
# 효과 없는 경계: concat
[vxA][axA][v2][a2]concat=n=2:v=1:a=1 [vcat][acat]
[vcat]ass=subs.ass:fontsdir=fonts,format=yuv420p [vout]
[acat]volume=1.0 [amain]
[bgm]atrim=trimStart:trimEnd,volume=B,asetpts=PTS+trackStart/TB,aresample=async=1:first_pts=0,
     apad,atrim=duration=total [bgm]   # v67 — adelay 쓰지 않음 (11-1 참고)
[amain][bgm]amix=inputs=2:duration=first:normalize=0 → alimiter → aout
```
- `atempo` 는 0.5~2.0 만 받으므로 0.25/4× 는 두 번 이어 붙입니다.
- 자막은 `build_ass()` 가 `\an5\pos(x·W, y·H)` 로 배치하고, 박스는 `BorderStyle=3`+`Outline`,
  외곽선은 `BorderStyle=1`+`Shadow` 로 그립니다. `FONT_SCALE=1.4645` 로 Canvas px 와 크기를 맞춥니다.
- 진행률은 `-progress pipe:1` 의 `out_time` 파싱.

### 11-1. 오디오를 타임라인 뒤로 미는 법 — `adelay` 금지 (v67)

**증상.** 프리뷰는 정상인데 FFmpeg 내보내기에서만, V1 에서 음소거한 클립들 소리가 A2 소리와 섞여
들렸다(예: `IMG_2923-project.json`, 0~50초). 실제로는 V1 소리가 아니었다 — **A2 의 두 번째 블록부터
(50.3초 IMG_2905, 65초 IMG_2892, 84.5초 IMG_2908 …)와 182.7초 BGM 이 전부 타임라인 0초로 당겨져**
첫 블록 위에 겹쳐 재생됐다. 그 블록들이 V1 클립과 같은 원본이라 "음소거한 클립 소리"로 들렸다.

**원인.** 블록을 제 자리로 밀 때 쓰던 체인
`…,adelay=delays=MS:all=1,apad,atrim=duration=TOTAL`.
iPhone MOV 의 AAC 오디오는 첫 패킷 pts 가 음수(-0.044초, 인코더 프라이밍)라 디코딩 뒤 첫 프레임이
짧다(1024 가 아니라 832 샘플). 이런 입력에서 `adelay` 가 **pts 없는(NOPTS) 프레임**을 내보내고,
뒤의 `atrim=duration` 이 그 지연 구간을 통째로 버린다 → 블록 소리가 0초부터 나온다.
- `asetpts=PTS-STARTPTS`, `asetpts=N/SR/TB`, `asetnsamples` 로 앞을 다듬어도 고쳐지지 않는다.
- `apad=whole_dur` 로 바꾸면 그 자리에서는 맞지만, 뒤에 `atrim` 이 하나라도 붙으면 다시 깨진다.
- `lavfi sine` 같은 합성 소스로는 재현되지 않는다 — **테스트 미디어는 반드시 실제 iPhone MOV 로**.
- ffmpeg 8.1·9.1 모두 같다.
- 프리뷰(WebAudio·`<video>`)는 이 경로를 쓰지 않으므로 정상이다.

**고친 법.** `local/render.py` 의 `_audio_delay(seconds)` 하나로 통일했다.

```
asetpts=PTS+SECONDS/TB,aresample=async=1:first_pts=0
```
pts 를 밀고, `aresample` 의 async 보정이 0초~SECONDS 공백을 무음 샘플로 채운다. 뒤의
`apad,atrim=duration=TOTAL` 과 함께 써도 자리가 유지된다. 쓰는 곳: A2·A3 자유 오디오 블록, BGM,
효과음(`_sfx_filter`), V2 레이어 소리, V1 클립 앞 정지(hold_in) 구간.
**새 코드에서 `adelay` 를 쓰지 말 것.**

**같이 고친 것 — A2 페이드 시각.** 자유 오디오 블록의 `afade` 는 `adelay` 앞(블록 체인 안 시간)에
걸리는데, 시작 시각을 타임라인 절대 시각(`offset`)으로 넣고 있었다. 154초 블록의 페이드 인이
체인 안 154초에 걸려 블록 전체가 무음이 되거나, 페이드 아웃이 아예 안 걸렸다. 지금은 체인 안 시각
(`item.start - offset` = 디졸브 앞 여유 `ext_l`)을 쓴다.

**검증 방법(재발 확인).** 실제 원본으로 렌더한 뒤, 각 A2 블록·BGM 자리의 소리를 그 블록 원본 구간과
상관(±0.15초 지연 탐색)으로 비교한다. 수정 전 0.00(빠짐)·0.27(겹침) → 수정 후 0.95~1.00.
"V1 만 렌더(A2·BGM 끔)"와 "A2+BGM 만 렌더(V1 전부 음소거)"를 나눠 만들어 내보낸 파일과 빼 보면
어느 트랙에서 온 소리인지 바로 갈린다.

## 12. 크롭 수식 (공통)

```
base  = max(W/vw, H/vh)                 # cover
scale = base × zoom
dw,dh = even(vw·scale), even(vh·scale)  # yuv420 짝수
cx    = even((dw−W)/2 − panX·(dw−W)/2)
cy    = even((dh−H)/2 − panY·(dh−H)/2)
```
웹: `drawImage(v, sx, sy, sw, sh, 0, 0, W, H)` / FFmpeg: `scale=dw:dh,crop=W:H:cx:cy`.

## 13. 서버 (`local/server.py`)

| 엔드포인트 | 설명 |
|---|---|
| `GET /health` | ffmpeg/폰트/기능/업로드 캐시 통계 (토큰이 켜지면 토큰 없는 요청엔 최소 응답) |
| `GET /media-dir/list` | `--media-dir` 로 연 로컬 미디어 폴더 목록(상대 경로·종류·크기·수정 시각) — `../`·절대 경로·심볼릭 링크 탈출 `403` |
| `GET /upload/check` | 해시 키로 캐시 확인(+이어올리기 조각 목록) |
| `POST /upload/chunk` | 청크 저장, 마지막 조각에서 조립·등록 |
| `POST /render` | JSON(mediaId 매핑) 또는 multipart(`clip_0…`), `?async=1` |
| `GET /render?job=` | 진행률/결과, `&download=1` |
| `POST /extract-audio` | `video` + `start`/`end` + `format` → 오디오 |
| `GET /upload/stats` | 업로드 횟수·바이트·캐시 히트 |
| `POST /auto-captions` | AI 자동 자막 (`mediaId\|path`/multipart + `language`) → `segments`·`srt` |
| `POST /remove-bg` | AI 누끼 — 이미지 PNG / 영상 마스크 MP4(`maskPath`) |
| `POST /mcp` | MCP JSON-RPC (툴 22종 — 미디어 폴더 `list_media_dir`·`add_local_media_clip` 포함) |
| `GET /suno/status` · `POST /suno/auth/start` | Suno MCP 연결 상태 · OAuth PKCE 로그인 URL(동적 등록 포함) |
| `GET /suno/auth/callback` · `POST /suno/auth/logout` | 코드→토큰 교환(팝업 postMessage) · 연결 해제 |
| `GET /suno/tools` · `POST /suno/generate` · `GET /suno/generate?ids=` | tools/list · 곡 생성 · 완료 폴링(audio_url) |
| `POST /suno/fetch` · `GET /suno/audio/<id>` (`?url=`) | 완성 오디오 로컬 캐시 · 스트리밍 |
| `GET /js/engine-config.js` (`/app/js/…` 도 같음) | `window.XYNX_EMBEDDED_ENGINE = true` — 편집기가 같은 오리진 `/health` 를 확인해도 된다는 표시(정적 파일은 `false` 라 정적 호스팅에서 404 콘솔 오류가 없다) |

- `ThreadingHTTPServer` + 렌더 세마포어(2). 작업은 1시간 뒤 파일까지 정리.
- multipart 는 디스크로 스풀한 뒤 boundary 를 스캔(메모리에 영상 전체를 올리지 않음).
- CORS: Origin 반사 + `X-Upload-*`·`X-Xynx-Token` 헤더 허용 + Private Network Access 프리플라이트 허용.
- 터널 인증(`--auth-token` · `XYNX_AUTH_TOKEN`): 공개 경로(`/health`·`/app/*`·`/js/engine-config.js`·
  Suno 콜백·OPTIONS)를 뺀 모든 요청에 `Authorization: Bearer` 또는 `X-Xynx-Token` 을 요구하고
  `hmac.compare_digest` 로 비교한다. 토큰 미설정이면 기존 동작 그대로다.
- 미디어 폴더(`local/media_dir.py`): `realpath` 기준으로 루트 안쪽만 열고, 허용 확장자
  (`video`·`audio`·`image`)만 다룬다. 숨김·자격 증명 폴더는 목록에서도 뺀다.

## 14. 1차 캡컷 패리티 레이어

| 레이어 | 웹 | FFmpeg |
|---|---|---|
| 효과음 | `sfx.js` PCM 합성 → `AudioBufferSourceNode`(미리보기) / `createExportMix` 예약 재생 | `sfx.py` WAV → 각 블록 `adelay+apad` → `amix inputs=N` |
| 오디오 페이드 | `player.fadeFactor` → 요소 볼륨 엔벨로프(내보내기 gain 도 동일) | `afade=t=in/out` |
| 음성/노이즈 | `audio.voiceApply` — MediaElementSource → biquad 체인(+45Hz AM) | `equalizer`·`lowshelf`·`tremolo`·`highpass`·`afftdn` |
| 비주얼 이펙트 | `render-core.postEffects` + 스크래치 캔버스(글리치·거울·크로마) | `_visual_filters` (`vignette`·`gblur`·`rgbashift`·`noise`·crop 지터·`split/hflip/hstack`) |
| 크로마키 | `applyChromaKey` — 제곱거리 임계 + blend 구간 + spill 억제 | `chromakey` + 검정 오버레이 |
| PIP | `drawPips` — `pipMotion`(키프레임) → `drawImage` | `_pip_stage` — `scale` + `overlay(enable=between)` |
| 자막 애니메이션 | `subtitleAnim` — alpha/scale/dy/reveal | ASS `\fad`·`\t`·`\move`·문자 단위 Dialogue |
| 키프레임 | `keyframeAt` 선형 보간 → 크롭/투명도 | `scale eval=frame` + `crop` x/y 식 + `blend all_expr` |
| 클립 분할 | `state.splitClipKeyframes` — 자른 자리 보간값을 앞 끝(t=local)·뒤 시작(t=0)에 넣어 둘로 나눔 | (같은 keyframe 배열을 project.json 으로 받음) |
| 프리즈/역재생 | `kind='freeze'`(요소를 freezeAt 에 멈춤) / `reverse` | `tpad=stop_mode=clone` / `reverse`·`areverse` |

**일관성 규칙**: 웹과 FFmpeg 는 같은 상수(`state.js` ↔ `render.py`)를 쓰고,
`tests/render_check.py` 가 실제 MP4 픽셀(비네트·크로마키·PIP·키프레임·누끼)로 확인합니다.

## 14-1. 2차 AI 확장 레이어

```
[브라우저]  클립/PIP 시트 ──▶ bgRemove{enabled,mode,color,feather}
              │
              ├─ 프리뷰: segment.js (MediaPipe Selfie Segmentation, CDN)
              │            └ maskFor(mediaId, src, local) → 0.25초 버킷 캐시(최대 12장)
              │            └ render-core.drawRemovedBackground: 배경(단색/블러) + destination-in 마스크
              │
              └─ 내보내기: ai.js.ensureMasks → POST /remove-bg {mediaId} → maskPath 저장
                            └ 실패(미설치) → 경고만, 렌더는 원본 배경

[엔진]  local/ai.py
   ├ stt_status()/bg_status()  → /health features, 미설치 hint·installCommand
   ├ transcribe(path, language) → faster-whisper(우선) / whisper → segments
   ├ make_matte(video)          → 10fps·짧은 변 480 프레임 → rembg → alphaextract → gray MP4 캐시
   └ remove_background(image)   → rembg → RGBA PNG

[FFmpeg] render.py
   clip: ...visual → [split] 배경(gblur|color) + 전경(alphamerge mask) → overlay → chroma/opacity
   mask: trim/setpts/(reverse)/speed → fps → scale(clip W×H) → 같은 크롭·줌·팬 → format=gray
```

| 규칙 | 웹 | FFmpeg |
|---|---|---|
| 누끼 마스크 | MediaPipe 세그멘테이션(프레임) → 알파 | `rembg` 마스크 MP4 → `alphamerge` |
| 배경 단색 | `fillRect(color)` | `color=c=#RRGGBB` 소스 + `overlay(shortest=1)` |
| 배경 블러 | `ctx.filter blur(8+46·feather) brightness(0.94)` | `gblur=sigma=6+26·feather,eq=brightness=-0.05` |
| 누끼 폴백 | 상태 문구 + 원본 프레임 | `warnings[]` + 원본 배경 |
| 자동 자막 시각 | `(t−clip.start)/speed + clipStart` | 같은 식 (MCP `auto_captions`) |

`XYNX_AI_MOCK=1` 은 모델 없이 결정론적 자막/마스크를, `XYNX_AI_DISABLE=1` 은 미설치 경로를 만듭니다.
누끼 마스크가 실제로 전경만 남기는지는 `tests/render_check.py` 가 모서리/가운데 픽셀과
`#223344` 단색 대체로 확인합니다.

## 14-2. Suno MCP 레이어 (AI 음악 만들기)

공식 Suno MCP(`https://api.suno.com/mcp`)는 **Streamable HTTP + OAuth 2.0 PKCE** 만 지원한다.
편집기는 정적 페이지이므로, 같은 두 가지를 **두 백엔드에 같은 계약으로** 구현했다.

```
web/js/suno.js
  ├─ resolveBackend(): ① SE.exporters.checkEngine() 성공 → 엔진 base '/suno/*'
  │                    ② 엔진 없음 + 호스트가 pages.dev/workers.dev/커스텀(≠github.io) → same-origin '/suno/*'
  │                    ③ 그 외(GitHub Pages) → none (안내만, 404 요청 없음)
  ├─ 로그인: POST /suno/auth/start → 팝업(authUrl) → 콜백 페이지가 postMessage → /suno/status 재확인
  ├─ 생성: POST /suno/generate(ids) → 4초마다 GET /suno/generate?ids= → audioUrl 준비
  └─ 삽입: GET /suno/audio?url= → Blob → SE.library.add(IndexedDB·파형) → insertSunoAudio(A1|A2)
```

| | 로컬/TX2 엔진 (`local/suno_mcp.py`) | Cloudflare Pages (`functions/suno/[[path]].js`) |
|---|---|---|
| OAuth PKCE | `hashlib.sha256` + `secrets` | `crypto.subtle.digest` + `crypto.getRandomValues` |
| 클라이언트 | RFC 7591 동적 등록 또는 `SUNO_CLIENT_ID` | 동일 (DCR 결과를 암호화 쿠키에 보관) |
| 토큰 보관 | `~/.xynx/suno-auth.json` (0600, 임시파일→replace) | AES-GCM 암호화 쿠키 `HttpOnly; Secure; SameSite=Lax; Path=/suno`(4KB 넘으면 청크) |
| MCP | `urllib` POST + `application/json`/`text/event-stream` 파서, `Mcp-Session-Id` 유지, 401→refresh 재시도 | `fetch` + 같은 SSE 파서, 세션은 아이솔레이트 메모리(404면 재초기화) |
| 오디오 | CDN → `~/.xynx/suno-cache/<sha1>.mp3` 캐시 후 `/suno/audio/<id>` | 저장 없이 `?url=` 프록시(허용 호스트만) |
| 만료 | `access_token()` 이 60초 전 선제 갱신 | 요청마다 `exp` 확인 후 갱신, 401 이면 1회 재시도 |

**툴 이름 비공개 대응**: Suno 는 `tools/list` 를 공개하지 않으므로 `audio-create`·`audio-wait`·
`audio-retrieve`·`audio-download` 후보를 **정규화(소문자·하이픈/밑줄 제거) 매칭**으로 고르고,
`inputSchema.properties` 의 실제 속성 이름에 맞춰 인자를 옮긴다(`prompt`→`prompt|idea`,
`style`→`tags|genre`, `instrumental`→`make_instrumental` …). 스키마가 비어 있으면 최소 인자만 보낸다.

**안전 경계**
- 토큰은 브라우저로 나가지 않는다(엔진 파일 0600 / Pages 암호화 쿠키). 비밀번호는 어느 쪽도 보지 않는다.
- 오디오 프록시는 **Suno CDN 호스트만** 허용(SSRF 차단), https 만.
- 생성은 사용자가 버튼을 누를 때만 호출하고 **크레딧 사용**을 화면에 고지한다.
- Pages Function 은 쿠키 `SameSite=Lax` 라 교차 사이트 POST 에 토큰이 실리지 않는다.
- `server.js` 는 `/suno`, `/suno/*` 를 렌더 가드(같은 오리진·허용 Host)로 프록시한다.

## 14-3. v51·v52 레이어 — 오클루전 컬링 · 클립 요소 재생 · 분리 오디오/BGM AudioBuffer

### 오클루전 컬링 (`render-core.js`)

V2 이상 레이어가 **화면 전체를 불투명하게 덮고 있으면** 그 아래(V1 클립 · 하위 레이어)는
`drawImage` 도, `<video>` 디코딩도 하지 않는다. 판정은 DOM 을 모르는 순수 함수다.

```
layerOpaqueCover(layer, W, H, size) =
    track.hidden == false
 && item.mediaId
 && !(chroma.enabled) && !(bgRemove.enabled && bgRemove.mode != 'original')
 && blendMode ∈ {'', 'normal', 'source-over'}
 && cornerRadius == 0 && roundMask == 0 && !(mask.enabled)
 && visual.effect != 'shake' && rotation == 0
 && clipMotion(item, local).opacity × fadeAlpha(item, local, dur) >= 0.999
 && clipMotion.zoom >= 1                     # 크롭 줌·키프레임 scale < 1 이면 여백
 && rect: x <= 0.5 && y <= 0.5 && x+w >= W-0.5 && y+h >= H-0.5
    (size 는 원본 픽셀 크기 — 모르면 layerRectOf 가 출력 비율로 대신하고,
     item.width/height 마저 없으면 '덮지 않음'으로 보수적으로 판단)
```

| 쓰는 곳 | 동작 |
|---|---|
| `drawFrame` | `opaqueCoverIndex(layers, W, H, sizeOf)` 로 가장 위쪽 덮음 인덱스를 찾아 V1 을 건너뛰고 `resetHold()`, 레이어는 그 인덱스부터만 그린다. `sizeOf` 가 `false`(원본 없음·`readyState<2`)면 덮지 않는 것으로 본다 → 검은 화면 방지 |
| `player.sync` | `occlusionAt(project, t, W, H)` 의 `skipV1` · `hidden` 집합으로 그리기를 건너뛴다. **가려졌어도 `hear`(음소거 아님·볼륨>0·트랙 들림)인 클립은 `used` 에 넣어 계속 재생**하고, 음소거·볼륨 0 인 가려진 요소만 `pause` 한다(v52). **v54: 덮인 동안(`v1Covered`)에는 소리가 나는 V1 이라도 다음 클립 프리롤(`_prerollNext`)을 중단**한다 — V1·V2·프리롤 세 `<video>` 가 동시에 디코딩하면 iPhone 하드웨어 디코더가 감당하지 못해 화면·소리가 함께 버벅인다 |
| 내보내기 | `player.setOcclusionCull(false)` — 요소 오디오를 탭해야 하므로 V1 `<video>` 는 계속 재생한다. 그리기는 그대로 컬링해 결과는 같다 |

### 전 트랙 AudioBuffer 오디오 (`audio.js`)

iOS Safari 는 `<video>.volume`·`<audio>.volume` 이 읽기 전용(1.0)이고, `<video>` 에
`createMediaElementSource` 를 걸면 버벅이거나 무음이 된다(`<audio src="blob:">` 는 아예 무음 — v53).
그래서 **페이드·볼륨<1 이 걸린 오디오 아이템과 BGM** 은 소리를 `AudioBufferSourceNode → GainNode →
destination` 이 내고 요소는 화면/탭용으로만 둔다.
**V1·V2 비디오 클립은 v52 요소 경로로 되돌렸고**(비디오 전체 디코딩이 iPhone 을 버벅이게 했다),
**일반 오디오 트랙은 v53 에서 버퍼 경로로 넓혔다**(`sourceKind` 제한 제거).
**v56 은 반대로 디코딩을 걷어냈다** — BGM 은 v50 처럼 요소만 쓰고, 오디오 아이템은 페이드가 걸린 것만 버퍼다.

| 소리 | 버퍼 경로 조건 | 클래스 |
|---|---|---|
| V1·V2 비디오 클립 | **버퍼 경로 없음 (v52)** — `<video>` 요소가 직접 낸다 | `Player._apply` |
| BGM(A1) | **없음 (v56)** — 볼륨(기본 0.35)도 `<audio>` 요소로만. 디코딩하지 않는다 | `BgmController` |
| A2~ 오디오 아이템 | **페이드 인/아웃이 걸린 경우만** (v56 — 볼륨 < 100% 조건은 걷어냄) | `TrackMixer._needsBuffer` |

- 공통: `AudioContext` 가 `running` 일 때만 버퍼 경로를 맡고, 아니면 요소 경로로 폴백한다.
  사용자 제스처(재생·스크럽·키 입력)에서 `SE.audio.ensureRunning()` 이 `resume()` 한다.
  **v55: `ui.js` 의 `kickAudio`(document `pointerdown`·`keydown` 캡처) 는 실제로 깨울 때만 일한다** —
  `suspended`(iOS `interrupted` 포함) → `running` 으로 깨어난 그 입력에서 `player.sync(false)`·`requestDraw()` 를 한 번,
  이미 `running` 이면 아무것도 하지 않는다. v54 는 매 터치마다 sync·draw 를 돌려 v50 보다 버벅였다.
- 재생 위치: BGM 은 `trimStart + elapsed`, 분리 오디오는 `audioItemSourceAt`, 속도는 `playbackRate.value`.
  재생 중 **1.0초** 넘게 어긋나면(missed frame·seek) 소스를 새로 건다(v54, v52 는 0.6초, 그 이전 0.25초) —
  0.6초 잔차마다 `stop()/start()` 하면 보이스가 끊겨 소리가 계곡처럼 되감기는 에코가 생겼다.
- 재생 중 `gain` 이 0(페이드인 시작)이어도 보이스를 끊지 않고 `GainNode` 값만 0 으로 둔다.
- 디코딩 중에는 요소를 세우지 않고 `<audio>`/`<video>` 로 먼저 재생한다 — 버퍼가 준비되어
  `_syncBuffer` 가 성공한 뒤에만 `_silenceElement()` 로 요소를 세운다(v52).
- **v58: `_syncBuffer()` 의 `true` 는 "이번 프레임에 버퍼 보이스가 실제로 소리를 내고 있다"는 뜻만 갖는다.**
  v57 까지는 보이스를 걸지 못했거나(`start()` 예외) 원본 버퍼가 아이템 구간을 덮지 못해 `at` 을 버퍼 끝으로
  잘라 건 경우에도 `true` 를 돌려주었고, `sync()` 가 그 `true` 를 믿고 요소를 음소거해 **페이드 아이템만
  통째로 무음**이 됐다(사용자 제보 "페이드 들어간 오디오가 소리가 안 나"). 이제 그런 프레임은 `false` 를
  돌려주고 **요소 경로가 소리를 낸다** — 페이드가 둔해질지언정 무음이 되지 않는다.
  · 지금 프레임의 위치가 버퍼 밖이면(`want > buf.duration`) `elementIds` 로 표시해 그 프레임은 요소가 내고,
    그 원본의 공용 요소를 세우지 않는다 — 같은 원본을 쓰는 다른 블록의 소리까지 죽이지 않게.
  · 보이스는 `onended`·버퍼 끝(`offset + 경과 × rate > duration`)으로 끝났는지 확인하고, 일시정지 중에는
    들고 있지 않는다(요소 경로를 막지 않게).
  · `src.start()` 예외는 그 원본을 `bufferFailed` 로 남겨 매 프레임 재시도하지 않고 요소로 낸다.
  · 디코딩 일시 실패(모바일 AudioContext 개수 한도·탭 전환)는 8초 뒤 한 번 더 시도한다(`DECODE_RETRY_MS`).
  · 디코딩 전용 `AudioContext` 는 **하나를 재사용**한다(`decodeContext()`) — 예전에는 `decodeFile` 마다
    새로 만들어, 페이드 블록이 여러 개면 모바일의 동시 컨텍스트 한도에 걸릴 수 있었다.
  · `TrackMixer.state(items)` 가 아이템별 `buffer/failed/voice/element` 상태를 돌려준다(기기 제보 확인용).
- 요소 경로에는 **`createMediaElementSource` 를 걸지 않는다**(v53) — iOS Safari 에서 `<audio>` 라우팅이
  무음이 되고, 페이드 인 시작을 `muted` 로 띄우던 순서도 unmute 지연으로 무음이 됐다.
  `muted` 는 의도(아이템·트랙·마스터 음소거·볼륨 0)로만 정하고 페이드는 `volume` 으로만 만든다.
  **v54: 재생 시작(`starting`)에 `volume = 0` 을 먼저 쓰지 않고**, intent 가 있으면 처음부터 unmuted 로
  페이드 곡선 값 그대로 `play()` 를 걸어 GainNode 경로로 갈아탈 때까지 소리를 유지한다.
- **저장된 파일이 없는 복원 프로젝트(lib.url 만)** 는 `fetch(url) → arrayBuffer() → decodeAudioData` 로
  버퍼를 들인다(v54 — 이전에는 `lib.file` 이 없으면 곧바로 포기해 페이드 트랙이 요소 경로로 떨어졌다).
- **v56: BGM 은 디코딩하지 않는다.** v51~v55 는 볼륨이 1 미만이면(iOS `<audio>.volume` 읽기 전용 회피)
  곡 원본을 통째로 `decodeAudioData` 했고, BGM 기본 볼륨 0.35 · 가져온 오디오 기본 0.8 이라
  프로젝트를 열 때마다 곡 전체를 32bit float 로 풀어 들여 v50 보다 버벅였다. 이제 BGM 은 `<audio>` 요소
  하나로만 재생하고 볼륨은 `el.volume` 으로 주며(iOS 에서 1.0 으로 고정될 수 있음), 오디오 아이템도
  페이드가 없으면 요소로 재생한다. 되돌리지 말 것 — 디코딩은 페이드 아이템에만 쓴다.
- 원본 전체를 32bit float 로 들고 있으므로 **240초(`MAX_BUFFER_SEC`) 넘는 원본은 요소 경로**로 둔다.
  디코딩해 둔 총 길이는 **360초(`MAX_BUFFER_TOTAL_SEC`)** 까지 — 넘치면 재생 중이 아닌 오래된 버퍼부터
  버린다(LRU, 다음에 다시 디코딩). 일반 오디오 트랙까지 버퍼 경로로 넓힌 v53 에서 iPhone RAM 보호용이다.
- 음성 변조·노이즈 감소가 걸린 클립은 요소 그래프의 필터가 필요하므로 **요소 경로를 유지**한다(그 클립의 페이드는 기존 방식).
- 같은 `mediaId` 를 쓰는 분리 오디오 블록이 겹치면, 요소가 필요한 블록이 하나라도 있을 때
  그 원본은 **모두 요소 경로**로 통일한다(공용 요소를 세워 한쪽 소리가 죽던 문제).
- 내보내기(MediaRecorder)는 `player.setBufferPath(false)` 로 버퍼 경로를 끄고 요소를 탭한다.

### 용어 한눈에

| 용어 | 뜻 |
|---|---|
| 오클루전 컬링 | 안 보이는 레이어는 그리지도 디코딩하지도 않는다 (가려진 건 일 안 시키기) |
| 덮는 레이어 | 알파 1 · 기본 블렌드 · 마스크 없음 · 화면 꽉 참 인 레이어만 아래를 완전히 가린다 |
| 프리롤 | 다음 클립을 경계 전에 미리 시크·디코딩해 두는 것 |
| 홀드 프레임 | 다음 프레임이 준비 전일 때 직전 유효 프레임을 유지하는 것 |
| 마이크로 페이드 | 볼륨 0↔1 을 10ms 로 이어 틱/팝을 없애는 것 |
| AudioBuffer / GainNode | 오디오를 메모리에 풀어 둔 것 / 그 크기를 곱하는 볼륨 손잡이 |
| muted vs volume | 소리 낼 의도 / 크기 — iOS 는 volume 이 읽기 전용이라 GainNode 로 페이드를 만든다 |

각 용어의 비유와 적용 파일은 `README.md` **§12 용어 해설** 참고.

## 15. 검증

`tests/e2e_web.py` 가 실제 Chromium 으로 웹 + 엔진을 함께 검증합니다(173 체크).
레이아웃(1440×900·390×844), 멀티 클립, 분할/트림/자막 드래그/팬/줌, 순서·복제·색감,
파형, 전환, 비율 4종, JSON 왕복, v1 호환, **청크 업로드·캐시 히트**, 복원, PWA, 콘솔 오류 0.
**미디어 임포트 로딩 바**는 파일명·용량·단계(읽기 → 썸네일 n/6 → 파형 → 저장)·%·파일 순서,
완료 후 정리, 손상 파일에서도 오류 표시 후 정리를 확인합니다.
렌더 결과는 ffmpeg 로 해상도·길이·오디오를 확인합니다.
2차 AI 확장은 누끼 토글/모드/색 저장, MediaPipe 마스크 생성과 프리뷰 픽셀, AI 자동 자막(언어 선택 → 팝 자막),
엔진 미연결 안내, 누끼 마스크 자동 생성 후 FFmpeg 렌더의 배경 단색 대체까지 확인합니다.
**Suno** 는 오디오 시트 진입·연결 상태·생성(모의 응답)→A1/A2 자동 삽입·IndexedDB 저장·파형,
엔진 미연결 안내, 390px 넘침 0 을 확인하고, `tests/test_suno_mcp.py`(모의 Suno 로 OAuth PKCE·SSE·라우트 62 체크),
`tests/test_cloudflare_functions.py`(Mock Request/Env + V8 로 Pages Function 40 체크)가 따로 검증합니다.

**v56 오디오 경량화** 는 `node --test tests/audio-v56-light.test.js`(6) 가 실제로 디코딩이 0회인지
확인합니다 — BGM 은 프로젝트 열기·재생·볼륨 변경·시크를 거쳐도 `decodeAudioData` 0회·`AudioBufferSourceNode` 0개,
페이드 없는 오디오 아이템 4개(기본 볼륨 0.8)도 0회(요소 4개로 재생, `createMediaElementSource` 0회),
페이드가 걸린 아이템 하나만 1회 디코딩, 낮은 볼륨은 요소 값으로 근사, 내보내기 `setBufferPath` 왕복에서
BGM 요소가 음소거되지 않고 남는지를 봅니다. `tests/editor_v56_check.py`(17) 가 실제 Chromium 에서
같은 조건을 오디오 디코딩 계수기로 확인하고 v55 의 kickAudio·플레이헤드 회귀도 다시 봅니다.
**v55 터치 버벅임·플레이헤드 사라짐** 은 `tests/editor_v55_check.py`(24) 가 실제 Chromium 에서
`AudioContext` 가 `running` 인 상태의 클릭 7회에 **kickAudio 가 부른 `player.sync` 0회**, `suspended` → 제스처로 깨어난 그 입력에서만 1회,
재생 버튼의 중복 sync 없음(≤2)을 확인하고, 모바일 390×844 트랙 6개에서 중앙 고정 플레이헤드의
`getBoundingClientRect()`(레인 가운데 ±1.5px)·`visibility`·`z-index`·`--tl-head-w`(헤더 실측 폭)와 **실제 화면 픽셀**을 확인합니다.
**1280×800 → 390×844 전환**(v54 에서 인라인 `style.left` 가 CSS 중앙 정렬을 덮어 선이 화면 밖으로 밀려나던 경로)에서도
인라인 left 가 지워지고 선이 다시 가운데·화면 안에 오는지, 375px(헤더 98px)·세로 스크롤에서도 유지되는지 확인합니다.
`node --test tests/player-resync-v54.test.js`(6) 가 재생 중 재시크 임계치 **0.45초**·요소별 쿨다운 **0.8초**
(재생 5초에 시크 8회 이하)를 확인합니다.
**v54 소리 되감기·겹침 버벅임** 은 `node --test tests/player-resync-v54.test.js`(6),
`tests/player-preroll-cover.test.js`(4), `tests/audio-url-decode.test.js`(7) 가
재생 중 재시크 임계치(0.45초 — v54 는 0.85초)·요소별 쿨다운(0.8초 — v54 는 1.5초), `_checkUnmute` 의 `currentTime` 되쓰기 0회,
V1+V2 동시 디코딩에서 `playbackRate`(0.02 미만)·첫 프레임 보정 시크 생략, 덮인 동안 프리롤 중단·커버 제거 후 재개,
`lib.url` 만 있는 원본의 `fetch` 디코딩과 재생 중 드리프트 1.0초를 확인하고,
`tests/editor_v54_check.py`(26) 가 실제 Chromium 에서 같은 동작(0.4초 드리프트 유지·1.4초 보정·쿨다운·프리롤 0·url 복원 페이드 버퍼·시작 볼륨)을 확인합니다.
**v53 일반 오디오 페이드** 는 `node --test tests/audio-track-fade.test.js`(10) 가
`_needsBuffer` 규칙, 버퍼 보이스·GainNode 페이드 곡선, 요소 경로의 `muted` 해제, `createMediaElementSource` 0회,
긴 원본(>240초) 요소 경로와 버퍼 총량 상한(LRU)을 확인하고,
`tests/editor_v53_check.py`(29) 가 실제 Chromium 에서 A2 일반 오디오 페이드가 버퍼 보이스로 울리고
요소 라우팅이 0회인지, 페이드 인 시작에 `muted` 가 아닌지를 확인합니다.
**v52 클립 소리·버퍼 경로** 는 `node --test tests/clip-element-audio.test.js`(8) · `node --test tests/audio-buffer-fade.test.js`(15) 가
클립이 AudioBuffer 를 만들지 않고 `<video>` 로 재생되는지, 가려져도 소리가 나면 계속 재생 / 음소거면 쉬는지,
BGM·분리 오디오가 디코딩 중 요소로 먼저 재생되고 0.6초 임계치로만 재시작하는지를,
`tests/editor_v52_check.py`(34) 가 실제 Chromium 에서 커버 픽셀·drawImage 횟수·가려진 V1 재생·BGM 보이스·SW 캐시 v52 를 확인합니다.
**v51 오클루전·오디오** 는 `node --test tests/occlusion-culling.test.js`(8) 가
판정 규칙·최상위 선택·V1 drawImage 스킵·홀드 초기화·보간 품질을 확인합니다.

## 16. 확장 지점

| 하고 싶은 것 | 손볼 곳 |
|---|---|
| 비율 추가 | `state.ASPECTS`, `render.ASPECTS`, `render-core.SAFE_ZONES`, `index.html` 칩 |
| 필터 프리셋 추가 | `state.FILTER_PRESETS` (eq 값만 쓰므로 양쪽 자동 반영) |
| 비주얼 이펙트 추가 | `state.VISUAL_EFFECTS` + `render-core.postEffects` + `render._visual_filters` |
| 효과음 추가 | `state.SFX_KINDS` + `sfx.js`/`sfx.py` 의 같은 수식 분기 |
| 다중 오디오 트랙 | `bgm` 을 `audios[]` 로 확장, 타임라인 lane 추가, `amix inputs=N` |
| 자막 프리셋 | `subtitles[]` 를 JSON 으로 저장/적용 |
| WebCodecs 내보내기 | `export.exportBrowser` 대체 (실시간 녹화 → 프레임 단위 인코딩) |
| 누끼 모델 교체 | `local/ai.py` 의 `XYNX_REMBG_MODEL`, `web/js/segment.js` 의 CDN/모델 선택 |
| STT 모델·언어 | `XYNX_WHISPER_MODEL`, `ai.STT_LANGUAGES` + `ai.js.LANGUAGES` |
