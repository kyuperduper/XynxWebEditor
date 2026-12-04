# 🎬 XynxWebEditor — 캡컷 스타일 멀티트랙 편집기

영상과 사진 **여러 개**를 한 타임라인에 올려 자르고, 순서를 바꾸고, 전환을 넣고,
자막을 화면 어디든 끌어다 놓고, BGM 을 깔아 **9:16 · 4:5 · 1:1 · 16:9** 로 내보내는
웹 편집기입니다. 캡컷(CapCut) 처럼 **한 화면(100dvh)** 안에서 상단 바 · 프리뷰 ·
**5트랙 타임라인(영상 · PIP · 자막 · 오디오 · 효과음)** · 컨텍스트 툴바가 모두 움직입니다.

1차 캡컷 패리티 확장(2026-11)으로 **내장 효과음 12종 · 오디오 페이드/음성 프리셋/노이즈 감소 ·
비주얼 이펙트 8종 · 크로마키 · PIP 오버레이 · 자막 애니메이션 5종 · 키프레임 · 자석 스냅 ·
핀치/Ctrl+휠 줌 · 프리즈 프레임 · 역재생 · 속도 커브**가 웹 프리뷰와 FFmpeg 렌더에 **같은 규칙**으로 들어갑니다.

2차 AI 확장(2026-11)으로 **AI 누끼(배경 제거: 원본/단색/블러) · AI 자동 자막(한국어·영어·자동)** 이
클립·PIP 시트에 붙었습니다. 프리뷰는 브라우저 AI(MediaPipe Selfie Segmentation)가 실시간으로 인물을 오리고,
내보내기는 로컬 엔진의 `rembg` · `faster-whisper` 가 처리합니다(선택 설치, 없으면 설치 안내).

5차 AI 확장(2026-12)으로 오디오 시트에 **`Suno로 음악 만들기`** 가 붙었습니다 — 분위기·장르·BPM·가사를 적으면
공식 **Suno MCP**(`https://api.suno.com/mcp`, Streamable HTTP + OAuth 2.0 PKCE)가 곡을 만들고,
완성된 오디오를 **IndexedDB 보관함 + A1(BGM)/A2 오디오 트랙**에 자동으로 넣습니다.
로컬/TX2 엔진이 없어도 **Cloudflare Pages Functions**(`functions/suno/[[path]].js`)로 같은 기능이 동작합니다.

6차 확장(v31, 2026-12)은 **작업이 끊겨도 이어지는 편집**입니다 — 프로젝트마다 저장 세대(`rev`)를 두어
두 탭이 같은 프로젝트를 고쳐도 늦은 쓰기가 최신 편집을 덮지 않고 **사본으로 보존**되며, 저장 상태
(`변경됨 → 저장 중 → 저장됨 / 오류 / 충돌`)가 상단 배지에 그대로 보입니다. 기기 저장이 실패하면
**미저장 파일명**과 **즉시 project.json 백업**을 안내하고, 프로젝트를 열 때 V1·V2·PIP·A2·BGM **모든 트랙**의
누락 원본을 찾아 파일 하나로 **한 번에 다시 연결**합니다. 큰 영상도 이름·크기가 아니라 **내용 SHA-256**으로
구분하고(업로드 캐시), 업로드·렌더 **취소**가 실제 요청을 끊으며(남은 청크 0건) 다시 시작하면 이미 올린 조각부터
이어 올립니다. 마지막 자막이 영상보다 길 때의 **프로젝트 종료 시각을 프리뷰와 FFmpeg 가 같게** 맞추고
(0.4초 오차 허용 → **1프레임** 검증), **자막 목록 교정(SRT)** · **무음 후보 미리 듣기** · **샘플 3클립 시작**을
한국어 쇼츠 흐름에 붙였습니다. 가져오기·내보내기·자막 교정 시트는 `ui-import.js` · `ui-export.js` · `ui-captions.js` 로 분리했습니다.

4차 AI 확장(2026-12)으로 상단바 **`[AI]`** 버튼에 **내장 AI 편집 채팅**이 붙었습니다 —
"맨 앞뒤 0.8초 페이드", "무음 구간 자동 컷", "3초 지점 분할", "4:5로 바꿔줘" 처럼 말하면
LLM 이 돌려준 JSON 액션이 **지금 타임라인에 바로 적용**되고 **Undo 1회**로 통째로 되돌아갑니다.
키는 이 기기에만 저장하고, 키가 없으면 **모의 응답**으로 액션 실행을 그대로 시험할 수 있습니다.

불러오기는 **고르면 바로 타임라인**입니다 — 사진첩·파일 앱에서 여러 개를 고르면(또는 화면에 끌어다 놓으면)
중간 대기열 없이 **고른 순서 그대로** 로딩이 끝나는 즉시 V1 에 붙고 모달이 닫힙니다.
첫 미디어 해상도로 화면 비율도 자동 선택됩니다.
**HEIC/HEIF** 사진도 지원합니다 — 아이폰 Safari 는 그대로 그리고, 못 그리는 브라우저는
엔진 `POST /preview/heic` 로 고화질 JPEG 을 받아 미리보기·썸네일·캔버스를 채웁니다(엔진이 없으면 파일명 카드+안내).

- 웹 앱은 **순수 HTML5/CSS3/Vanilla JS** — 빌드 없음, GitHub Pages 그대로 배포, PWA(오프라인).
- 원본 파일은 **업로드되지 않고** 브라우저 안에서만 처리·자동 저장(IndexedDB).
- 고화질 MP4 는 **로컬/원격 FFmpeg 엔진**이 편집 내역만 받아 렌더링합니다.
  원격 엔진에는 **바뀐 미디어만 4MB 청크로 병렬 업로드**하고, 이미 올린 파일은
  해시로 확인해 **다시 보내지 않습니다**(Cyberduck 식 캐시).
- **MCP 서버**(`local/mcp_server.py`) — Claude Desktop · Claude Code · Cursor 가 영상 편집 툴 22종을
  직접 호출합니다(로컬 stdio · 원격 `POST /mcp`). [→ §8](#8-mcp-서버-claude-desktop--claude-code--cursor)
- **Suno MCP BGM**(2026-12) — 오디오 시트 · 트랙 메뉴의 **`Suno로 음악 만들기`**. 공식 Suno MCP 로 곡을 만들어
  **A1·A2 트랙에 자동 삽입**(생성은 Suno 크레딧 사용). 엔진 `/suno/*` 또는 Cloudflare Pages `/suno/*` 사용.
  [→ §11](#11-suno-mcp-연동--ai-음악-만들기)
- **내장 AI 편집 채팅**(2026-12) — 상단바 `[AI]` 에 말로 편집을 부탁하면(**OpenAI · Anthropic · 로컬 LLM**)
  돌아온 JSON 액션이 타임라인에 바로 적용되고 **Undo 1회**로 되돌아갑니다. 키는 이 기기에만,
  키가 없으면 **모의 응답**으로 그대로 시험합니다. (엔진 `POST /ai/chat` 프록시가 CORS 를 대신 푼다)
- **v3 자유 멀티트랙**(2026-12) — 비디오 `V1·V2·V3…`, 자막 `S1·S2…`, 오디오 `A1·A2…` 를 직접 추가·삭제하고
  같은 타입의 위아래 트랙으로 블록을 끌어 옮깁니다. 트랙마다 **음소거 · 솔로 · 눈(숨김) · 잠금**,
  잠긴 트랙은 이동·트림·자르기가 막힙니다. 프리뷰는 `V1 → V2 → V3…` 아래→위로 합성하고,
  FFmpeg 렌더는 `overlay(enable=between(t,s,e))` + `adelay`/`amix` 로 같은 결과를 냅니다.

![멀티트랙 편집기](screenshots/02-멀티클립-타임라인.png)

<sub>더 보기: `screenshots/` — 자막 드래그 스냅(03) · 색감 시트(04) · BGM 파형(05) · 전환(06) ·
16:9(07) · 내보내기(08) · 렌더 진행(09) · 모바일(11·12) · 렌더 결과 프레임(13) ·
GitHub Pages 라이브(14·15) · 엔진 동봉 앱(16) · **비주얼 이펙트(17) · 효과음(18) · PIP(19) ·
자막 애니메이션(20) · 모바일 확장 타임라인(21) · AI 자동 자막(22) · AI 누끼 시트(23·24) ·
임포트 로딩 바(25) · 멀티트랙(27·28) · **클립 축소 바운딩박스·키프레임·페이드(28b) · 모바일 중앙 플레이헤드(29) ·
오클루전 커버(52) · v51 재생(53)**</sub>

---

## 1. 기능

### 화면 구성 (100dvh · 세로 스크롤 없음)
| 영역 | 내용 |
|---|---|
| 상단 슬림 바 | `XynxWebEditor` · 비율 `9:16 / 4:5 / 1:1 / 16:9` · **`AI`** · `↩ 실행취소` `↪ 다시실행` · FFmpeg 엔진 배지/설정(⚙, `?engine=`) · `내보내기` |
| 미디어 불러오기 | `＋ 미디어` → **보관함 · 파일 앱 · 프로젝트** 카드 모달 → 고르면 **바로 타임라인**(고른 순서 그대로, 모달 자동 닫힘 · 로딩 바) · 드래그&드롭도 바로 타임라인 |
| 중앙 프리뷰 | 캔버스 직접 조작: **자막·PIP 드래그 이동(중앙 스냅 가이드)** · **클립 드래그 팬 / 휠·핀치 줌** · 재생/일시정지 · 현재시간/총길이 · 안전영역 토글 · 전체화면 |
| 하단 타임라인 | 눈금자 + 스크럽 플레이헤드 + 줌 슬라이더 · **자석 스냅 토글** · **V1·V2… 비디오 · PIP · S1·S2… 자막 · A1·A2… 오디오(BGM 파형) · 효과음** 트랙 — 헤더에서 `＋ 트랙`, 각 트랙에 **M / Solo / 눈 / 잠금** |
| 맨 아래 툴바 | `미디어` `분할` `속도` `색감` `자막` `앞으로` `뒤로` `복제` `오디오` `비율` `삭제` |

### 모바일(iPhone 세로 · 캡컷 톤)
- **하단 툴바는 화면 바닥까지 이어지는 풀블리드** — 홈 인디케이터(안전영역)까지 배경이 채워
  아래에 빈 띠가 남지 않습니다. 아이콘 24px · 라벨 11.5px · 버튼 60px 로 키우고,
  **한 화면에 5~6개만 크게 보이고 나머지는 좌우 스와이프**(스크롤 막대 없음, 오른쪽 페이드가 스와이프 힌트).
- **프리뷰는 카드 테두리·안쪽 여백 없이 화면 폭을 꽉 채우고**, 재생 버튼 44px · 전체화면/처음으로 42px.
- **타임라인 트랙 헤더**: 좌측 열 106px · 트랙 토글(음소거/솔로/숨김/잠금) 22px · 행 높이 44px(비디오·자막·오디오) / 30px(PIP·효과음).
- **앱 셸 높이는 JS 가 실제 보이는 높이(`--app-h` ←`window.innerHeight`)** 로 맞춥니다 —
  iOS PWA 에서 `100dvh` 가 짧게 잡혀 하단이 비는 경우에도 툴바가 바닥에 붙습니다.
- **중앙 고정 플레이헤드(캡컷식)** — 820px 이하에서는 플레이헤드 세로선이 레인 가로 가운데에 붙어 있고,
  타임라인 트랙을 좌우로 밀면 그 자리의 시간이 재생 위치가 됩니다(좌우 패딩으로 0.00초·마지막 초도 중앙,
  재생·외부 seek 는 스크롤이 부드럽게 따라오고, 미는 동안에는 되먹임이 없습니다). 데스크톱은 종전처럼
  플레이헤드를 끌어 스크럽합니다.
  세로선은 스크롤 컨테이너 바깥(`.dock-body`)의 **고정 오버레이**로 옮겨 `calc(50% + --tl-head-w/2)` 로
  자리를 잡습니다 — 스크롤 중에 JS 가 `left` 를 다시 쓰지 않으므로 **iOS 관성 스크롤에서도 0px 떨림**이고,
  스크롤→seek 되먹임(`_fromCenterScroll`)·관성 스크롤 중 프로그램 스크롤 차단으로 스크롤 진동도 없습니다.
- 재생 바 오른쪽 **◆+** = 선택한 클립·PIP 의 플레이헤드 위치에 **키프레임 추가/삭제 토글**(있으면 강조).

### 아이콘 · UI 톤
- 이모지 대신 **커스텀 벡터 SVG 아이콘**(`web/js/icons.js`) — 24 그리드 · `stroke="currentColor"`
  1.6px · round cap/join. 한 곳(심볼 스프라이트)에서 정의해 상단 바·프리뷰·타임라인·시트가 같이 씁니다.
- 표면 위계: 캔버스 `#090B10` · 패널/툴바 `#11141B` · 서피스 `#181C26` · `1px rgba(255,255,255,.08)` 헤어라인.
- 타임코드·배율·길이는 `tabular-nums` 로 고정폭 정렬, 트랙 헤더는 필름·자막·오디오 미니 아이콘.
- 클립 선택 테두리 + 좌우 트림 핸들(둥근 화이트 그립) · 상단 역삼각형 플레이헤드(1.5px 라인).
- 선택한 **클립·PIP·자유 레이어 위에 하늘색 바운딩 박스 + 모서리 핸들** (DOM 오버레이 — 프리뷰 전용,
  내보내기에는 그려지지 않습니다. 축소하면 박스도 그만큼 작아집니다).

### 편집
- **멀티 클립**: 영상 + 사진을 순서대로 배치, 클립별 트림(핸들)·배속·볼륨·음소거·크롭(줌/팬).
- **화면보다 작게 축소**: 클립 줌·키프레임 scale 을 `0.2~4` 로 넓혀 두 손가락 핀치(또는 휠)로 줄이고
  한 손가락으로 자유롭게 배치합니다. 프리뷰(Canvas)와 FFmpeg(`scale` → 투명 `pad` → `crop`)가 같은 자리에 그립니다.
- **화면 페이드 인/아웃**: 클립 페이드가 소리(`afade`)뿐 아니라 **화면 알파**에도 걸립니다
  (프리뷰 `globalAlpha` · FFmpeg `fade=t=in/out`). 타임라인 맨 앞 `◐` / 맨 뒤 `◑` 를 탭하면 0.8초 토글.
- **클립 순서 이동**(◀/▶, 타임라인에서 몸통 드래그) · **복제** · **분할(플레이헤드)** · 삭제.
- **경계 프레임 홀드(v39)**: 다음 클립의 `<video>` 가 아직 준비되지 않았을 때(`seeking` 또는 `readyState < 2`)
  미완성 프레임·검정·플레이스홀더 대신 **직전에 정상으로 그린 프레임**을 유지합니다(오프스크린 홀드 캔버스).
  전환(페이드/디졸브/와이프) 구간에서도 준비되지 않은 쪽은 그리지 않습니다.
- **분할 키프레임 재정렬(v39)**: 키프레임(확대·위치·불투명도)이 있는 클립을 나누면 자른 자리의 보간값을
  앞 클립 끝과 뒤 클립 시작에 같이 넣어 **경계에서 100%로 풀리지 않고** 그대로 이어집니다.
  UI 분할·레이저·AI `split_clip` 이 같은 규칙을 씁니다.
- **전환**: 클립 사이 `⚡` → `없음 / 페이드 / 디졸브 / 와이프`, 길이 0.1~1.0초(클립 길이의 절반으로 자동 제한).
- **자막**: 프리뷰에서 탭하면 편집 시트, 끌면 자유 좌표(x·y) 이동(중앙 스냅), 시간축 블록 이동/트림, 크기·색·박스/외곽선·굵게.
- **색감/필터**: `기본 / 선명 / 시네마 / 흑백 / 소프트 / 강렬` 프리셋 + 밝기·대비·채도 미세 조절.
  프리뷰는 Canvas `ctx.filter`, 렌더는 FFmpeg `eq` 로 **같은 값**을 적용합니다.
- **오디오**: 전체 볼륨/음소거, 클립별 볼륨, BGM(볼륨·반복·이동·트림), 오디오만 추출(WAV 웹 / M4A FFmpeg).
- **자유 멀티트랙(v3)**: `＋ 트랙` 으로 비디오(V2·V3…)·오디오(A2·A3…)·자막(S2·S3…) 트랙을 추가하고,
  V1 클립을 V2 로 끌어 올리면 **레이어**가 됩니다(위치·크기·투명도·색감·이펙트·크로마키·AI 누끼 동일 적용).
  오디오 블록은 A1 ↔ A2 로, 자막은 S1 ↔ S2 로 끌어 옮깁니다. 잠근 트랙은 편집이 막히고,
  숨긴 트랙은 프리뷰·렌더에서 빠지며, 솔로를 켜면 그 오디오 트랙만 들립니다.
- **실행 취소/다시 실행**: 60단계 스냅샷(`Ctrl+Z` / `Ctrl+Shift+Z`).
- **미디어 임포트 로딩 바**: 파일 선택·드래그&드롭·클립/PIP/BGM 추가·IndexedDB 복원에서
  파일명·용량과 단계(`미디어 읽는 중` → `썸네일 추출 중 (n/6)` → `오디오 파형 분석 중` → `작업 저장 중`),
  진행률 %·바 너비를 프로 NLE 톤으로 보여 줍니다. 오류가 나도 `try/finally` 로 로딩 바가 반드시 정리됩니다.
- **자동 저장/복원**: 클립·미디어·자막·BGM·색감·비율까지 IndexedDB 에 저장, 새로고침해도 그대로.

### 1차 캡컷 패리티 (웹 = FFmpeg)
| 기능 | 웹 (Canvas / WebAudio) | FFmpeg 엔진 |
|---|---|---|
| **효과음 12종** (슈웅·팝·찰칵·딩동·뿅·두둥·글리치·반짝·띠링·쿵·스위시·알림) | `web/js/sfx.js` 가 같은 수식으로 PCM 합성 → WebAudio 재생 | `local/sfx.py` 가 같은 수식으로 WAV 생성 → `amix` |
| **오디오 페이드 인/아웃** | 요소 볼륨 엔벨로프(매 프레임) | `afade=t=in/out` |
| **음성 프리셋** (기본/높은톤/저음/로봇) | WebAudio `biquad` + 45Hz 진폭 변조 | `equalizer`·`lowshelf`·`tremolo` |
| **노이즈 감소** | highpass 120Hz + lowpass 7.6kHz | `highpass=120` + `afftdn` |
| **비주얼 이펙트 8종** (없음/비네트/블러/글리치 RGB시프트/그레인/흔들림/레트로/거울) | 캔버스 필터·그라디언트·스크래치 합성 | `vignette`·`gblur`·`rgbashift`·`noise`·`crop` 지터·`colorchannelmixer`·`split+hflip+hstack` |
| **크로마키** (키 색 + 유사도·블렌드) | 픽셀 키잉(`getImageData`) + spill 억제 | `chromakey` + 검정 합성 |
| **PIP 오버레이** (사진/영상 · 위치·크기·투명도·키프레임) | 캔버스 `drawImage` | `scale` + `overlay(enable)` |
| **자막 애니메이션** (페이드/팝/슬라이드/타이핑) | 캔버스 알파·스케일·타이핑 커서 | ASS `\fad`·`\t`·`\move`·문자 단위 Dialogue |
| **키프레임** (x·y·scale·opacity) | 선형 보간 후 캔버스에 적용 | `scale eval=frame` + `crop` 식 + `blend` |
| **자석 스냅** | 플레이헤드·인접 경계 9px 스냅 | (편집 UX — 결과 동일) |
| **프리즈 프레임 · 역재생 · 속도 커브** | 정지 클립 / `reverse` / 조각별 배속 클립 | `tpad=clone` / `reverse` / (조각 클립이므로 그대로) |

- **속도 커브**는 원본 구간을 여러 조각(클립)으로 나눠 각기 다른 배속을 주는 방식이라
  프리뷰·브라우저 내보내기·FFmpeg 결과가 **정확히** 같습니다 (가속 0.55·1·1.75 / 감속 역순 / 점프 2.6·0.55).
- **효과음**은 외부 파일을 쓰지 않습니다 — 브라우저와 엔진이 각자 합성하므로 오프라인·PWA 에서도 그대로.

### 2차 AI 확장 (누끼 · 자동 자막)
| 기능 | 웹 (Canvas · 브라우저 AI) | FFmpeg 엔진 |
|---|---|---|
| **AI 누끼(배경 제거)** — 클립 · PIP | MediaPipe **Selfie Segmentation**(CDN 250KB)로 프레임마다 전경 마스크 → 배경을 단색/블러로 교체 | `rembg`(u2netp)로 영상 마스크 MP4 생성 → `alphamerge` + `overlay` |
| **배경 모드** — 원본 / 단색 / 블러 | 토글 + 3칩 + 색상·경계 강도 | `bgRemove{mode,color,feather}` → 단색 소스/`gblur` |
| **AI 자동 자막** — 자동/한국어/영어 | 자막 시트에서 언어 선택 → 엔진 `POST /auto-captions` → 타임코드 자막을 팝 애니메이션으로 삽입 | `faster-whisper`(또는 `whisper`) → 세그먼트 → 결과 타임라인 시각으로 환산 |
| **마스크 캐시** | 프로젝트 `bgRemove.maskPath` 에 엔진 경로 저장 | 미디어 옆 `<이름>.matte.mp4` 자동 재사용 (없으면 경고 후 원본 배경) |

- AI 패키지는 **선택 설치**입니다: `bash local/setup-tx2.sh --with-ai` (`faster-whisper` + `rembg onnxruntime`).
  설치돼 있지 않으면 서버는 200 + `ok:false, installed:false, hint, installCommand` 로 **명확한 안내**만 돌려주고,
  편집·렌더는 그대로 동작합니다(브라우저 프리뷰 누끼는 계속 사용 가능).
- 브라우저 AI 는 CDN 을 못 쓰는 오프라인/차단 환경에서 **자동 폴백**되고 시트에 안내가 표시됩니다.
  내보낼 때는 엔진 `rembg` 가 처리하므로 결과는 같습니다.

### 프로젝트 보관함 (멀티 프로젝트)
| 항목 | 내용 |
|---|---|
| **여는 곳** | 상단 왼쪽 **브랜드 버튼**(로고 + ▾) → 프로젝트 보관함 모달 · `Esc` 로 닫기 |
| **카드** | 첫 프레임 썸네일 · 이름 · 수정 시각 · 길이 · 비율 · 클립 수 · `사용 중` 표시 |
| **하는 일** | `+ 새 프로젝트` · 열기(전환) · 이름 바꾸기(Enter 저장) · 복제 · 삭제(확인 한 번) |
| **저장** | IndexedDB `xynx_studio_db` **v2** — `projects` 스토어 + `state.activeProjectId`. 자동 저장은 **지금 연 프로젝트**에만 쓰고, 한 프로젝트를 열면 그 클립·자막·BGM 이 그대로 돌아온다 |
| **옛 저장본** | 예전 단일 `state.project`(또는 localStorage 미러)는 첫 실행 때 `내 프로젝트 1` 로 자동 이전 (하위 호환 키도 계속 기록) |
| **미디어 공유** | 미디어는 보관함 전체가 함께 쓴다 — `pruneUnusedMedia` 는 **모든 프로젝트가 참조하는 미디어를 빼고** 미사용만 지운다 (다른 프로젝트의 미디어가 날아가지 않음) |

### 저장 복구 · 대용량 · 프리뷰 일치 · 자막 교정 (v31)
- **저장 세대(rev)와 충돌**: 프로젝트마다 `rev` 를 두고, 저장할 때 읽었던 세대보다 저장소가 앞서 있고
  **내용이 실제로 달라졌을 때만** 충돌로 봅니다. 충돌하면 이 탭의 편집을 `… 사본` 으로 보관하고 이후 저장도
  그 사본으로 이어져, 두 탭이 서로의 최신 편집을 덮지 않습니다. 배지는 `변경됨 → 저장 중 → 저장됨 / 오류 / 충돌`.
- **저장 실패 표시**: `saveMedia()` 의 실패를 UI 로 전달해 미저장 파일명을 보여 주고 **project.json 즉시 백업**
  버튼을 제공합니다(`저장 상태` 시트 · 상단 저장 배지).
- **전 트랙 누락 복구**: V1 클립·V2 레이어·PIP·A2 오디오·BGM 의 미디어 참조를 모두 모아 없는 파일만
  위치 이름과 함께 목록으로 보여 주고, 파일을 고르면 같은 `mediaId` 로 라이브러리에 올려 **모든 참조가 한 번에** 연결됩니다.
- **내용 SHA-256 · 이어올리기 · 취소**: 큰 파일도 조각씩 읽어 내용 해시를 만들고(`js/hash.js`),
  `/upload/check` 의 `haveParts` 로 이미 올린 조각을 건너뜁니다. 업로드·렌더 요청에 `AbortSignal` 을 넘겨
  취소하면 진행 중 요청이 끊기고 **남은 청크는 0건**입니다.
- **처리 위치 안내**: 내보내기 시트가 지금 경로(브라우저 단독 / 로컬 엔진 / 원격·동봉 서버)의
  **처리 위치와 전송 목적지**를 실제 연결 상태에 맞춰 보여 줍니다.
- **프리뷰 ↔ FFmpeg 종료 시각**: 마지막 자막·오디오가 영상보다 길면 프로젝트 끝도 그 시각입니다
  (`tests/fixtures/duration-parity.json` — 영상 5.8초 + 자막 6.0초 → 양쪽 180프레임). 렌더 검증은
  0.4초 느슨한 오차 대신 **프레임 단위(±1)** 로 확인합니다.
- **한국어 쇼츠 흐름**: `샘플 3클립으로 바로 시작` · **무음 후보 미리 듣기**(구간만 재생 후 고른 것만 컷) ·
  **자막 목록 교정**(한 줄 수정 · 이전/다음 이동 · SRT 내보내기).

### 3차 AI 확장 — 무음 구간 자동 컷 (자동 편집)
| 단계 | 내용 |
|---|---|
| **여는 곳** | 클립을 선택 → 클립 시트의 **AI 자동 편집 · 무음 컷** → `무음 구간 자동 컷`(또는 `V1 전체`) |
| **감도** | 소음 기준 `-35dB` · 최소 무음 길이 `0.45초` · 앞뒤 여유 `0.08초` (슬라이더, localStorage 에 기억) |
| **엔진** | `POST /auto-cut`(별칭 `/detect-silence`) — FFmpeg `silencedetect` 만 사용(추가 패키지 없음) → `{ok, durationSec, silences[], keepSegments[], removedSec}` · `/health features.autoCut` |
| **타임라인** | `keepSegments` 대로 V1 클립을 **분할 → 무음 삭제 → 빈틈 당김(ripple)**. 뒤따르는 자막·PIP·효과음·V2 레이어·오디오 트랙·BGM 시작점도 잘린 만큼 당겨지고, 겹친 자막/PIP/오디오는 짧아진다 |
| **되돌리기** | 전체가 **Undo 1회**(`Ctrl+Z`) — `SE.history.before('무음 구간 자동 컷')` |
| **이어서** | `무음 컷 후 자동 자막까지 만들기` 체크 → 자른 결과에 `POST /auto-captions` 로 타임코드 자막 |
| **안전장치** | 전부 무음인 클립·사진 클립은 건드리지 않고 건너뜀 · 엔진 미연결/필터 없음이면 실행 전에 안내 토스트 |
| **계산 위치** | `js/autocut.js` — 순수 함수(`planPieces`·`planRemovals`·`shiftTime`·`applyRipple`·`cutClip`)로 DOM 없이 단위 테스트 |

### 4차 AI 확장 — 내장 AI 편집 채팅 (`[AI]`)
| 단계 | 내용 |
|---|---|
| **여는 곳** | 상단바 **`AI`** 버튼(내보내기 왼쪽) → 대화 패널. 휴대폰은 아래에서 올라오는 시트(82dvh), 데스크톱은 오른쪽 408px · `Esc` 로 닫기 |
| **LLM 연결** | **LLM 연결**에서 `OpenAI`, `Anthropic Claude`, `OpenCodex`, `커스텀/로컬` 선택 |
| **키 보관** | API 키는 이 브라우저의 localStorage에 저장하며, OpenCodex 키는 다른 제공자의 키와 별도로 관리 |
| **모의 응답** | 키가 없어도 `모의 응답` 토글 하나로 액션 파싱·실행을 그대로 시험 (같은 문장 → 같은 액션) |
| **컨텍스트** | 보낼 때마다 현재 프로젝트 요약(비율·총 길이·플레이헤드·선택 클립·V1 클립 목록·자막·BGM·엔진 상태)을 시스템 프롬프트로 함께 보낸다 |
| **액션** | `set_ratio` `seek` `split_clip` `delete_clip` `set_clip_speed` `set_clip_fade` `set_clip_volume` `set_clip_transform` `set_transition` `add_subtitle` `add_keyframe` `auto_cut_silence` `auto_captions` |
| **적용** | 돌아온 JSON 액션을 **지금 타임라인에 바로 적용**하고 영수증(무엇을 바꿨는지)을 대화에 남긴다. 한 배치 = **Undo 1회** (`↩ 되돌리기` 버튼 또는 `Ctrl+Z`) |
| **빠른 예시** | `맨 앞/뒤 0.8초 페이드` · `무음 구간 자동 컷` · `3초 지점 분할` · `자막 추가` · `4:5로 바꾸기` — 한 번 탭하면 바로 실행 |
| **연결 경로** | 엔진이 켜져 있으면 **`POST /ai/chat` 프록시**(Anthropic 등 CORS 우회·커스텀 주소 중계), 없으면 제공자 **직접 호출**(OpenAI·Anthropic 브라우저 모드) |
| **안전** | 엔진 미연결·키 없음이면 실행 전에 친절한 안내 · 클립 인덱스는 배치 시작 시점 기준(분할로 밀리지 않음) · 범위 밖 값은 잘라 넣고 경고 |
| **코드** | `js/ai-editor.js` — 파서·실행기(`parseReply`·`applyActions`)는 DOM 없이 단위 테스트, 화면은 `init(ctx)` |

**OpenCodex 연결**은 **AI → LLM 연결 → OpenCodex**에서 설정합니다. 같은 Mac에서는 기본 주소 `http://127.0.0.1:10100/v1`을 사용합니다. 원격으로 연결할 때는 `https://machine.tailnet.ts.net`이나 `https://tunnel.example.com/ocx`처럼 OpenCodex나 ocx-bridge 릴레이로 연결되는 주소를 입력합니다. 주소 끝의 `/v1`은 생략할 수 있습니다.

**모델 불러오기**를 누른 뒤 편집 채팅에 사용할 모델을 선택합니다. 편집기는 모델 조회와 채팅을 입력한 주소에 직접 보냅니다. 원격 브라우저에서 연결하려면 OpenCodex나 해당 HTTPS 터널이 편집기 오리진의 CORS 요청을 허용해야 합니다. 모의 응답은 AI 패널 상단에서 켜고 끕니다.

#### Tailscale에서 OpenCodex 연결

OpenCodex가 `127.0.0.1:10100`에서 실행 중인 기기에서 다음 명령으로 릴레이를 실행합니다. `XYNX_EDITOR_ORIGIN`은 편집기 주소의 오리진이며 경로는 제외합니다. `XYNX_TAILSCALE_LOGIN`에는 허용할 Tailscale 계정의 로그인 이름을 넣습니다.

```sh
XYNX_EDITOR_ORIGIN=https://example.github.io XYNX_TAILSCALE_LOGIN=you@example.com node local/opencodex-relay.cjs
```

다른 터미널에서 비어 있는 HTTPS 포트를 Tailscale Serve에 연결합니다.

```sh
tailscale serve --bg --https=9443 http://127.0.0.1:19443
```

휴대폰에서 같은 Tailscale 계정으로 연결하고, Serve가 표시한 HTTPS 주소를 편집기의 **OpenCodex 주소**에 입력합니다. Node 릴레이는 실행 상태를 유지해야 합니다. 릴레이는 Tailscale Serve가 붙인 사용자 정보를 사용하므로 루프백에만 바인딩하고 Serve 뒤에서 사용합니다.

### 5차 AI 확장 — Suno MCP 로 BGM 만들기
| 단계 | 내용 |
|---|---|
| **여는 곳** | 하단 **오디오** 시트의 **AI 음악 (Suno)** 섹션, 트랙 추가 메뉴의 **Suno로 음악 만들기** |
| **연결** | 공식 Suno MCP(`https://api.suno.com/mcp`) · **OAuth 2.0 PKCE(S256)** · 동적 클라이언트 등록(RFC 7591) · `refresh_token` 자동 갱신 |
| **입력** | 분위기·레퍼런스, 장르 칩 + 직접 입력, BPM, 길이(30초/1분/2분/자동), **인스트루멘탈** 토글, 가사, 곡 제목 |
| **생성** | `audio-create` 계열 툴 호출 → `audio-wait`/`audio-retrieve` 로 완료 확인(보통 1~3분) → 오디오 내려받기 |
| **삽입** | 완성된 오디오를 **IndexedDB 보관함**(파형 포함)에 저장하고 **A1(BGM)** 또는 **A2(자유 오디오 트랙)** 에 자동 배치 |
| **백엔드** | ① 로컬/TX2 엔진의 `/suno/*` ② Cloudflare Pages Functions(`functions/suno/[[path]].js`) — 엔진이 없으면 같은 오리진 |
| **정적 호스팅** | GitHub Pages 처럼 백엔드가 없는 곳에서는 **"로컬/TX2 엔진 연결 시 Suno MCP 사용 가능"** 안내만 보여 준다(콘솔 오류 없음) |
| **안전** | 생성은 사용자가 누를 때만 · **Suno 크레딧 사용** 고지 · 토큰은 엔진 `~/.xynx/suno-auth.json`(0600) 또는 Pages 암호화 쿠키에만 · 비밀번호는 편집기가 보지 않음 |
| **코드** | `web/js/suno.js` · `local/suno_mcp.py` · `local/server.py` `/suno/*` · `server.js` 프록시 · `functions/suno/[[path]].js` |

### 재생 성능 · 소리 · 폴더 열기 · 드래그 정렬 (v42)
| 항목 | 내용 |
|---|---|
| **프리뷰 렌더** | 캔버스를 출력 해상도(1080×1920)가 아니라 **화면에 보이는 크기×(DPR, 최대 540px)** 로 그립니다. 영상 한 장 `drawImage` 비용이 10ms+ → 1ms 안쪽(화면 크기는 그대로, 내보내기·렌더는 출력 해상도 유지) |
| **2분+ 프로젝트** | 매 프레임 프로젝트의 모든 클립 `<video>` 를 훑어 pause 하던 루프를 없애고, 플레이어가 붙잡은 요소(활성·전환·프리롤·레이어·PIP)만 다룹니다. 재생 창 밖 슬롯은 `library.retain()` 이 걷어 **디코더 수를 묶습니다** (150초·25클립에서 `<video>` 2개) |
| **타임라인 계산** | `timeline()` 결과를 클립 서명으로 재사용 — 프레임마다 배열·객체를 새로 만들지 않습니다 |
| **재생 표시** | 재생 중 매 프레임 재생 아이콘 SVG·시간·클립 칩을 다시 쓰지 않고 **바뀐 것만** DOM 에 씁니다 |
| **소리** | 음소거 플래그는 **의도**(클립/전체/트랙 음소거·볼륨 0)만 따르고 페이드는 volume 으로만 합니다 — 프리롤로 `muted` 가 켜진 요소가 경계에서 확실히 켜집니다. 첫 손가락·키 입력에서 WebAudio 컨텍스트를 깨우고, `play()` 가 자동재생 정책에 막히면 기록해 두었다가 다음 제스처에서 다시 시작합니다. 진단용 `player.audioState()` |
| **폴더 열기** | 미디어 불러오기의 **폴더 통째로 열기**(`showDirectoryPicker`) · **project.json + 영상 함께 열기** · 폴더/JSON **드래그&드롭**. 같은 폴더 원본을 파일 이름(대소문자·유니코드 정규화)으로 찾아 `mediaId` 그대로 연결 → V1·V2·PIP·A2·BGM 참조가 한 번에 살아납니다 |
| **누락 원본 시트** | **폴더에서 자동 연결** 버튼 + 같은 시트로 폴더를 끌어다 놓기 |
| **클립 삭제 후 헤드** | 지운 클립이 첫 클립이면 **0초**, 아니면 **바로 앞 클립의 끝**(`S.clipEnd`)으로 — 같은 자리에서 이어서 컷하기 좋습니다 |
| **길게 눌러 정렬** | 클립을 **380ms 길게 누르면**(터치)·바로 끌면(마우스) 순서 바꾸기. 끌고 있는 클립은 길이와 무관하게 **짧은 썸네일 카드**(썸네일+이름+길이+번호)로 손가락을 따르고, 클립 사이에는 **세로 삽입 바 + "n번째로" 안내**가 실시간으로 뜹니다. 정렬 중에는 타임라인을 다시 그리지 않습니다 |

### 컷 경계 버벅임 · 무음 뒤 소리 · 재생 중 드래그 · 오디오 분리 (v44)
| 항목 | 내용 |
|---|---|
| **중간 컷 삭제 뒤 버벅임** | 같은 원본을 `[0..3s] → [7..10s]` 처럼 비연속으로 이어도 **구간마다 별도 `<video>` 슬롯**을 쓰고, 다음 클립을 **3초 전에 슬롯 준비 → 1.6초 전에 시작 시점으로 시크 → 0.18초 전에 무음 워밍**으로 미리 디코딩합니다(1080p 키프레임 디코딩이 컷 순간에 터지지 않음). 경계 첫 프레임은 0.05초까지 맞추고 그 보정은 클립당 한 번만 — 반복 시크로 디코더를 다시 세우지 않습니다. `player.prerollState()` 로 준비 상태를 확인할 수 있습니다 |
| **슬롯 정리** | `library.retain()` 이 **재생·프리롤 중인 슬롯**과 방금 쓴 1080p 슬롯(8초)을 걷어내지 않습니다 — 프리롤해 둔 요소가 지워지면 경계에서 처음부터 다시 읽어야 합니다 |
| **무음 → 소리 경계** | 클립·전체 음소거 구간에서는 WebAudio `GainNode`(음성 변조·노이즈 감소 클립)와 volume 으로 조용히 하고, 경계에서 새 요소는 **항상 `muted` 로 재생을 시작한 뒤 재생이 시작된 다음 언뮤트**합니다. 언뮤트가 늦게 먹는 기기를 위해 0.6초 동안 다시 걸고, 그래도 멈춰 있으면 현재 위치를 다시 써서 오디오 파이프라인을 깨웁니다 — 멈췄다 다시 틀지 않아도 소리가 이어집니다 |
| **재생 중 드래그** | 재생 중 플레이헤드·눈금자를 끌면 **먼저 일시정지**하고(재생 루프와 드래그가 시각을 서로 밀지 않음) 손을 띄우면 다시 재생합니다. 빈 레인 톡은 종전처럼 이동만 합니다 |
| **짧은 간격 2연속 조작** | 같은 포인터가 `pointerup` 없이 다시 눌리면 남은 스크럽을 정리하고 새로 시작하고, `play()` 의 `AbortError`(seek·pause 가 끊은 것)는 **자동재생 차단으로 기록하지 않습니다** — 재생/이동을 빠르게 반복해도 상태·아이콘·루프가 깨지지 않습니다 |
| **오디오 분리 (J·L 컷)** | 클립 시트·오디오 시트의 **오디오 분리** 버튼: 클립의 소리만 A1·A2 블록으로 떼어 내고 원본 영상은 음소거합니다(Undo 1회). 블록은 원본 영상 전체 길이(`sourceDuration`)까지 양끝을 늘일 수 있고, 이후 영상을 더 자르거나 지워도 남아 재생·내보내기 됩니다. 비디오에서 떼어 낸 소리는 `<video>` 요소로 재생하고, FFmpeg 렌더도 `mediaId`=영상 경로로 그대로 믹싱합니다(원본 클립 음소거도 렌더에 반영) |
| **코드** | `web/js/player.js` · `web/js/media.js` · `web/js/timeline.js` · `web/js/audio.js` · `web/js/state.js`(`detachClipAudio`) · `web/js/ui.js` · `local/render.py` |

### V2·분리 오디오 작업 손맛 — 여러 파일 배치 · 선택 우선 분할 · 양끝 스냅 (v57)
| 항목 | 내용 |
|---|---|
| **증상** | V2 트랙에서 직접 쓰다가 보고된 5건 — ① V2 에 여러 파일을 넣으면 **같은 자리에 겹쳐** 쌓임 ② V2 블록을 고르고 **자르기**를 눌렀는데 **V1 이 잘림** ③ **분리한 오디오**는 선택해도 자를 수 없음 ④ 분리 오디오가 **비디오 클립 사이에 스냅되지 않음** ⑤ **고르지 않은 클립**이 끼어들 때가 있음 |
| **원인 ①** | `addTrackMediaFiles()` 가 시작 위치(`at = player.currentTime()`)를 **파일 루프 밖에서 한 번만** 잡아, 고른 파일 전부가 같은 `tlStart`(`start`)로 들어갔습니다 |
| **수정 ①** | 파일마다 방금 놓은 블록의 길이(`clipDuration` / `audioItemDuration`)만큼 **커서를 뒤로 밀어** 플레이헤드부터 고른 순서대로 **겹치지 않게** 이어 붙입니다 (영상·오디오 트랙 공통) |
| **원인 ②③** | 하단 `분할` 버튼(`splitAtPlayhead`)이 `app.selection` 을 보지 않고 늘 V1(`mapOutputTime`)만 잘랐고, `splitItemAtTime('aitem')` 은 id 대신 `selectedAudioItem()` 만 써서 razor 경로와 어긋났습니다 |
| **수정 ②③** | 선택이 **V2 레이어 · 분리 오디오 · 자막**이면 그 블록을 먼저 자르고, 플레이헤드가 그 블록 밖이면 **V1 을 대신 자르지 않고** `"선택한 블록(0.00~4.00초)에 플레이헤드가 없습니다 — 선택을 풀면 V1 을 자릅니다"` 로 안내합니다. 아이템은 **id 로 찾고**, 분할 뒤 맥락 `삭제` 노출·즉시 저장(`flushSave`)까지 세 종류 모두 갖췄습니다. V1 클립·자막을 골랐을 때의 기존 분할은 그대로 |
| **원인 ④** | `timeline.js` 분리 오디오 분기에서 `move` 는 **시작점만** `snapTime`, `trim-l`/`trim-r` 은 **스냅 호출이 아예 없었습니다** |
| **수정 ④** | 이동은 **시작점·오른쪽 끝 중 가까운 경계**(`snapSpan`), 앞/뒤 다듬기는 **그 손잡이 끝**이 V1·V2 클립 경계·플레이헤드·자막·PIP·SFX 에 붙습니다. 스냅 선은 실제로 붙은 지점에 그려지고, **손가락 터치는 반경을 9px→13px** 로 넓혔습니다(`snapPx()`) |
| **원인 ⑤** | 한 번의 선택이 두 번 처리될 수 있는 길(중복 `change`·더블탭), **누락 원본 시트 안의 드롭이 document 드롭 핸들러에도 걸려 V1 클립으로 또 들어가던 길**, 샘플 버튼 더블탭 |
| **수정 ⑤** | 같은 `File` 객체는 한 번만 넣고(`freshFiles` WeakSet), 드롭 이벤트는 한 곳에서만 처리하며(`__xynxDropHandled` + `defaultPrevented` + 시트·가져오기 화면 내부 드롭 제외), 샘플 시작은 `sampleBusy` 로 한 번만 — 실제 브라우저에서 **중복 선택 1개 · 시트 드롭 0개 · 미리보기 드롭 1개 · 샘플 3클립** 으로 확인했습니다 |
| **확인** | `node --test`(378 통과) · `tests/editor_v57_check.py`(37 — 실제 Chromium: V2 순차 배치·겹침 0, V2 선택 분할에 V1 불변, 선택 밖 플레이헤드 안내, A2 분할·razor id 분할, 양끝·좌우 다듬기 스냅과 스냅 선, 모바일 390×844 터치 스냅 13px, V1·자막 분할 회귀, 중복 선택·시트 드롭·미리보기 드롭·샘플 더블탭) · `tests/e2e_web.py`(224) · `ui_flow_check.py`(59) · `mobile_ui_check.py`(130) · `editor_v56_check.py`(22) · `editor_v55_check.py`(24) · `mobile_ui_v38_check.py`(53) · `hold_split_browser.py`(19) · `phase2_browser.py`(48) |
| **캐시** | 서비스 워커 셸 `xynx-studio-shell-v57` — 앱을 새로고침(또는 다시 열기)하면 적용됩니다 |
| **코드** | `web/js/ui.js`(`addTrackMediaFiles`·`splitAtPlayhead`·`splitItemAtTime`·`selectionSplitTarget`·`freshFiles`·`handleDropped`) · `web/js/timeline.js`(`snapSpan`·`snapPx`·aitem 이동/다듬기) · `web/js/ui-import.js`(`sampleBusy`·중복 선택 방지) · `web/sw.js` · `tests/editor_v57_check.py` |

### 오디오 디코딩 폭주 → v50 경량 복구 (v56)
| 항목 | 내용 |
|---|---|
| **증상** | v55 로 플레이헤드·터치 버벅임은 잡혔지만 **"v50 만큼 가볍지 않다 — 열자마자·스크럽할 때 여전히 버벅인다"** 는 iPhone 실기 제보 |
| **원인** | v51~v55 는 iOS `<audio>.volume` 읽기 전용 제약을 피하려고 **볼륨이 1 미만인 오디오를 모두 `decodeAudioData` → `AudioBuffer` 보이스로 재생**했습니다. 그런데 **BGM 기본 볼륨이 0.35, 가져온 오디오의 기본 볼륨이 0.8** 이라, 프로젝트를 열 때마다 **BGM 곡 전체(수 분)와 모든 오디오 아이템을 32bit float 로 풀어 들었습니다**(48kHz 스테레오 1분 ≈ 23MB + 디코딩 CPU). 재생·스크럽·터치 반응이 무거워진 직접 원인 |
| **수정 ①** | `BgmController` 를 **v50 처럼 `<audio>` 요소 하나로만 재생**하도록 되돌렸습니다 — `decodeAudioData`·`AudioBuffer`·GainNode 보이스 경로 제거. 볼륨은 `el.volume` 으로 줍니다(iOS 는 1.0 으로 고정될 수 있지만 디코딩 없는 가벼운 재생을 택함). `bufferState()` 는 호출부 호환용 `{enabled:false, hasBuffer:false, failed:false, voices:0}` 만 남김 |
| **수정 ②** | `TrackMixer._needsBuffer` 에서 **`볼륨 < 100%` 조건을 제거** — **`fadeIn > 0 \|\| fadeOut > 0` 인 순수 오디오만** `AudioBuffer + GainNode` 로 재생하고, 나머지(페이드 없는 오디오·낮은 볼륨)는 `<audio>`/`<video>` 요소로 재생하며 볼륨은 요소 값으로 근사합니다 |
| **유지** | v55 의 장점은 그대로 — 플레이헤드 중앙 고정(`timeline.js`), `kickAudio` 0회 sync(`ui.js`), `DRIFT_PLAY` **0.45초**·**800ms 쿨다운**(`player.js`), V2 덮임 시 프리롤 중단, 계곡 루프 방지. 페이드 아이템은 v50 이후처럼 버퍼+GainNode 로 재생합니다 |
| **확인** | `node --test`(378 통과) · `tests/audio-v56-light.test.js`(6 — BGM 디코딩 0회·페이드 없는 오디오 4개 디코딩 0회·페이드 아이템만 1회·볼륨 요소 근사·내보내기 왕복) · `tests/editor_v56_check.py`(22 — 실제 Chromium: BGM 볼륨 0.35 재생 시 `decodeAudioData` 0회, 페이드 없는 오디오 4개 0회, 페이드 아이템만 버퍼, 볼륨 요소 근사, 내보내기 왕복, v55 플레이헤드·kickAudio 회귀) · `editor_v55_check.py`(24) · `mobile_ui_check.py`(130) · `editor_v54/v53/v52/v50_check.py` |
| **캐시** | 서비스 워커 셸 `xynx-studio-shell-v56` — 앱을 새로고침(또는 다시 열기)하면 적용됩니다 |
| **코드** | `web/js/audio.js`(`BgmController`·`TrackMixer._needsBuffer`) · `tests/audio-*.test.js` · `tests/audio-v56-light.test.js` · `web/sw.js` |

### 터치마다 sync 버벅임 · 플레이헤드 사라짐 (v55)
| 항목 | 내용 |
|---|---|
| **증상** | v54 를 올린 iPhone 실기에서 **"두 트랙일 때는 좋아졌는데 다른 부분에서는 v50 이 낫다, 지금 엄청 버벅거린다, 그리고 플레이헤드가 사라졌다"** 는 제보 |
| **원인 ① 버벅임** | v54 의 `kickAudio` 는 `document` 의 `pointerdown`·`keydown`(캡처)마다 불리면서, **`AudioContext` 가 이미 `running` 이어도** `player.sync(false)` 와 `requestDraw()` 를 돌렸습니다. 타임라인을 만지거나 스크롤할 때마다 무거운 동기화(모든 레인·클립·믹서 상태 재계산)와 프리뷰 다시 그리기가 끼어들어 **v50 보다 뚝뚝 끊겼습니다**. 재생 버튼·스크럽도 `resume()` 이 끝나면 무조건 sync 를 한 번 더 걸었습니다 |
| **수정 ①** | `kickAudio` 는 **실제로 깨워야 할 때만** 일합니다 — `suspended`(iOS 는 `interrupted` 포함) → `running` 으로 깨어났을 때, 또는 자동재생 차단 `playBlocked` 일 때 한 번. 이미 `running` 이면 `null` 을 돌려주고 **아무것도 그리지 않습니다**. 재생 버튼·`resumeAfterScrub`·키보드 재생도 **`wasSuspended` 일 때만** resume 뒤 sync 를 한 번 더 겁니다 |
| **원인 ② 플레이헤드 사라짐** | 모바일 중앙 고정 플레이헤드는 `.dock-body` 로 옮겨져 `left:calc(50% + var(--tl-head-w)/2)`(CSS)로 중앙에 섭니다. 그런데 데스크톱 모드에서는 `updatePlayhead` 가 **인라인 `style.left = 시간×pps`** 를 적습니다. 폭이 데스크톱 → 모바일로 바뀌어(DOM 이동) 중앙 모드가 되면 **인라인 left 가 CSS 중앙 정렬을 덮어써** 선이 x=720px 처럼 화면 밖에 서고, 사용자에게는 플레이헤드가 **사라진 것**으로 보였습니다(회전·PWA 첫 레이아웃·데스크톱 웹사이트 요청에서 재현) |
| **수정 ②** | 모드 전환(`_mountCenterHead`)에서 **양방향 모두 인라인 `left` 를 지우고**, 중앙 모드로 들어올 때 **헤더 폭 `--tl-head-w` 를 즉시 다시 잽니다**(`offsetWidth` 폴백 — rect 가 0 인 첫 배치 대비). `updatePlayhead` 는 중앙 모드에서 남아 있는 인라인 left 를 한 번 지우고, 요소가 DOM 에서 떨어졌으면 다시 붙입니다 |
| **수정 ③ 싱크 균형** | `DRIFT_PLAY` **0.85 → 0.45초**, `RESYNC_COOLDOWN_MS` **1500 → 800ms**. 요소별 쿨다운이 계곡 루프를 계속 막으면서, 클립 경계 직후 싱크 응답은 v50(0.22초)에 가깝게 회복합니다 |
| **확인** | `node --test tests/player-resync-v54.test.js`(6 — 0.45초 임계·0.8초 쿨다운 기대값 갱신) · `python3 tests/editor_v55_check.py`(24 — running 상태 클릭 7회에 kickAudio sync 0회, suspend→제스처 1회, 모바일 중앙 플레이헤드 rect·visibility·z-index·`--tl-head-w`·실제 픽셀, **1280×800 → 390×844 전환 뒤에도 가운데**) · `tests/mobile_ui_check.py`(130) · `editor_v54_check.py`(26) |
| **캐시** | 서비스 워커 셸 `xynx-studio-shell-v55` — 앱을 새로고침(또는 다시 열기)하면 적용됩니다 |
| **코드** | `web/js/ui.js`(`audioAsleep`·`kickAudio`·재생 버튼·`resumeAfterScrub`·`togglePlay`) · `web/js/player.js`(`DRIFT_PLAY`·`RESYNC_COOLDOWN_MS`) · `web/js/timeline.js`(`updatePlayhead`·`_mountCenterHead`·`_syncHeadW`) · `web/sw.js` |

### 소리 계곡 루프 · V1+V2 겹침 버벅임 · 페이드 트랙 무음 보완 (v54)
| 항목 | 내용 |
|---|---|
| **증상** | iPhone 실기 화면 녹화에서 ① 소리가 **계곡처럼 되감기며 같은 구간이 반복**되고 ② **V1·V2 두 비디오 트랙을 겹치면 화면과 소리가 버벅**이며 ③ 페이드가 걸린 트랙이 v53 에서도 **여전히 무음**인 구간이 있었습니다 |
| **원인 ①** | 재생 중 드리프트 재시크 임계치가 **0.22초**였고, `_checkUnmute` 는 소리를 깨우려고 `el.currentTime = el.currentTime`(같은 위치)을 **다시 썼습니다**. iOS 는 `currentTime` 을 다시 쓰면 그 요소의 디코더·오디오 파이프라인을 새로 세우므로, 잦은 시크가 소리를 되감아 **에코 루프**를 만들었습니다 |
| **수정 ①** | 재생 중(스크럽·역재생·역방향 셔틀 아님) 임계치를 **0.85초**로 넓히고, **요소별(`WeakMap`) 재시크 쿨다운 1.5초**를 두어 연달아 시크하지 않습니다. 2초 이상 벌어진 것은 쿨다운과 상관없이 즉시 맞춥니다. `_checkUnmute` 는 **`play()` 재시도만** 합니다. 분리 오디오·BGM 보이스 재시작 임계치도 **0.6 → 1.0초**로 넓혔습니다 |
| **원인 ②** | V2 레이어가 화면 전체를 불투명하게 덮어 V1 이 보이지 않는데도, 경계 3초 전부터 다음 V1 클립의 `<video>` 를 하나 더 만들어 시크·워밍까지 돌렸습니다 — **디코더 3개(V1·V2·프리롤) 동시 가동**으로 iPhone 하드웨어 디코더가 과부하됐습니다 |
| **수정 ②** | 덮인 동안(`v1Covered`)에는 V1 소리가 살아 있어도 **프리롤을 중단**합니다. V1·V2 동시 디코딩 중에는 `_apply` 가 **`playbackRate`(0.02 미만 차이)·첫 프레임 촘촘 보정 시크**를 다시 걸지 않아 두 디코더를 함께 흔들지 않습니다 |
| **원인 ③** | 프로젝트를 IndexedDB 에서 다시 열면 라이브러리 항목에 **`url` 만 남습니다**(파일 객체는 새로고침 뒤 사라짐). `TrackMixer._decodeBuffer` 가 `lib.file` 이 없으면 곧바로 포기해 페이드 트랙이 요소 경로로 떨어졌고, 그래서 iOS 에서 무음이 됐습니다. 요소 폴백은 페이드 인 시작에 `volume = 0` 을 **먼저 썼습니다** |
| **수정 ③** | `lib.file` 이 없으면 **`fetch(lib.url)` → `arrayBuffer()` → `decodeAudioData`** 로 버퍼를 들입니다(BGM 도 같은 폴백). 요소 폴백은 intent 가 있으면 **처음부터 unmuted 로 페이드 곡선 값 그대로** 재생을 걸어 GainNode 경로로 갈아탈 때까지 소리를 유지합니다. `ui.js` 는 재생 시작·스크럽·키 입력에서 `ensureRunning()` 이 끝나는 즉시 **`player.sync(false)` 를 한 번 더** 걸어 버퍼+GainNode 로 지체 없이 갈아타게 합니다 |
| **확인** | `node --test tests/player-resync-v54.test.js`(6) · `tests/player-preroll-cover.test.js`(4) · `tests/audio-url-decode.test.js`(7) · `python3 tests/editor_v54_check.py`(26 — 실제 Chromium 에서 0.4초 드리프트는 그대로, 1.4초는 보정, 이어진 시크는 쿨다운, 덮인 동안 프리롤 0·커버 제거 후 재개) |
| **캐시** | 서비스 워커 셸 `xynx-studio-shell-v54` — 앱을 새로고침(또는 다시 열기)하면 적용됩니다 |
| **코드** | `web/js/player.js`(`_apply`·`_checkUnmute`·`sync`·`_prerollClear`) · `web/js/audio.js`(`TrackMixer`·`BgmController`) · `web/js/ui.js`(`kickAudio`) · `web/sw.js` |

### 페이드 걸린 오디오 트랙 무음 — 일반 오디오도 AudioBuffer (v53)
| 항목 | 내용 |
|---|---|
| **증상** | v52 이후에도 iPhone 실기에서 **페이드가 걸린 오디오 트랙(A2~)은 소리가 여전히 안 났습니다** (버벅임은 줄었습니다) |
| **원인 ①** | `TrackMixer._needsBuffer` 가 **영상에서 분리한 소리(`sourceKind='video'`)** 에 페이드가 걸린 경우만 AudioBuffer 로 재생했습니다. 일반 오디오 파일(MP3·WAV·M4A)을 오디오 트랙에 올려 페이드를 걸면 요소 경로로 빠지면서 `<audio>` 에 `createMediaElementSource` 를 걸었고, **iOS Safari 는 `<audio src="blob:">` 를 WebAudio 에 라우팅하면 소리가 통째로 무음**이 됩니다 |
| **원인 ②** | 요소 폴백에서 페이드 인 시작(`gain 0`)에 `el.muted = true` 로 재생을 시작한 뒤 풀었습니다. iOS 는 **재생 중 unmute 를 늦게 먹거나 무시**해 페이드 구간이 통째로 무음이 됐습니다 |
| **수정 ①** | `sourceKind` 제한을 없앴습니다 — **페이드 인/아웃이 있거나 볼륨이 100% 미만인 순수 오디오·분리 오디오 아이템**은 모두 `AudioBufferSourceNode → GainNode` 로 재생합니다(아이템 기본 볼륨이 0.8 이라 오디오 트랙은 사실상 모두 이 경로). V1·V2 비디오 클립 본체는 v52 처럼 `<video>` 요소가 직접 냅니다 |
| **수정 ②** | 요소 경로의 `ensureSimpleGain`(`createMediaElementSource`) 호출을 **없앴습니다**. `muted` 는 **소리 낼 의도**(아이템·트랙·마스터 음소거, 볼륨 0)로만 정하고 **페이드는 `volume` 으로만** 만듭니다 — 페이드 인 시작에도 unmuted 로 재생하고 볼륨만 0 에서 올립니다(자동재생 정책이 막으면 무음 재생으로 깨운 뒤 다음 프레임에 언뮤트) |
| **긴 원본 · RAM** | 4분(240초)을 넘는 원본은 디코딩하지 않고 요소 경로로 둡니다. 디코딩해 둔 오디오의 **총 길이도 6분(360초)으로 제한**해(스테레오 기준 약 130MB), 넘치면 **재생 중이 아닌 오래된 버퍼부터 버립니다** — 여러 곡을 올린 아이폰에서 RAM 이 터지지 않습니다. 페이드는 요소 볼륨으로 근사하며 소리가 비지는 않습니다 |
| **확인** | `node --test tests/audio-track-fade.test.js`(10) · `python3 tests/editor_v53_check.py`(29 — 실제 Chromium 에서 A2 페이드가 버퍼 보이스로 울리고 `createMediaElementSource` 0회, 페이드 인 시작에 `muted` 아님) |
| **캐시** | 서비스 워커 셸 `xynx-studio-shell-v53` (지금은 v54) — 앱을 새로고침(또는 다시 열기)하면 적용됩니다 |
| **코드** | `web/js/audio.js`(`TrackMixer._needsBuffer`·`sync`·`_decodeBuffer`) · `web/sw.js` |

### 오디오 무음·버벅임 수정 — 클립 소리는 <video> 요소로 (v52)
| 항목 | 내용 |
|---|---|
| **증상** | v51 이후 iPhone Safari 에서 ① 페이드인이 걸린 오디오가 아예 안 나오거나 ② 일반 비디오 트랙 소리가 버벅이고 ③ 영상까지 버벅였습니다 |
| **원인** | v51 의 `ClipAudioRouter` 가 볼륨 < 100% 이거나 페이드가 있는 **비디오 파일 전체를 `decodeAudioData()` 로 RAM 에 풀었습니다**. 1080p 영상은 오디오만 뽑아도 수십 MB 라 iPhone 메모리·CPU 가 폭주했고, 재생 위치 오차 0.25초마다 `stop()/start()` 를 반복해 소리가 끊겼습니다 |
| **클립 소리** | V1·V2 비디오 클립은 **원래의 `<video>` 요소 재생 경로**로 돌아갔습니다(`_bufferWanted`·`clipAudio.sync` 제거). 디코딩 0회 — 재생·시크·속도는 요소가 직접 맞추고, 페이드·볼륨은 요소 볼륨으로 겁니다(iOS 는 `volume` 이 읽기 전용이라 페이드가 안 먹을 수 있는 대신, 소리가 나지 않거나 끊기는 일은 없습니다) |
| **오클루전은 유지** | 위 레이어가 화면 전체를 덮으면 아래 V1·하위 레이어의 `drawImage` 는 그대로 건너뛰고 재생 중 `imageSmoothingQuality='low'` 도 그대로입니다. 다만 **가려진 클립도 소리가 나야 하면(`hear`) `<video>` 를 멈추지 않고 계속 재생**합니다 — 화면에 안 보인다고 요소를 세우면 그 클립 소리까지 끊깁니다. 소리가 꺼진(음소거·볼륨 0) 가려진 레이어만 쉬게 합니다 |
| **분리 오디오·BGM 페이드인 무음** | `TrackMixer`·`BgmController` 는 **디코딩이 진행 중일 때 요소를 세우지 않고 `<audio>`/`<video>` 로 먼저 재생**합니다. 디코딩이 끝나 버퍼 재생이 성공한 뒤에만 요소를 세웁니다(예전에는 디코딩하는 동안 요소를 세워 두어 페이드인 곡이 통째로 무음이었습니다) |
| **재시작 버벅임** | 재생 중 `gain` 이 0(페이드인 시작)이어도 보이스를 끊지 않고 `GainNode` 값만 0 으로 두어 자연스럽게 올라옵니다. 재생 위치 드리프트 재시작 임계치를 **0.25 → 0.6초**로 완화해 잦은 `stop/start` 끊김을 막았습니다 |
| **캐시** | 서비스 워커 셸 `xynx-studio-shell-v52` — 앱을 새로고침(또는 다시 열기)하면 적용됩니다 |
| **코드** | `web/js/player.js`(클립 요소 경로·오클루전 소리 유지) · `web/js/audio.js`(`TrackMixer`·`BgmController` 디코딩 중 요소 유지·임계치) · `web/sw.js` |

### 오클루전 컬링 · AudioBuffer 페이드 (v51 — 클립 소리 경로는 v52에서 되돌림)
| 항목 | 내용 |
|---|---|
| **오클루전 컬링** | V2 레이어가 **화면 전체를 불투명하게 덮고 있으면**, 그 아래 V1 클립과 하위 레이어는 **그리지도(`drawImage` 생략), `<video>` 를 돌리지도** 않습니다. 덮는 조건은 숨김 아님 · 최종 알파(불투명도×페이드×키프레임) ≥ 0.999 · 기본 블렌드 · 크로마키/누끼/원형·모서리 마스크 없음 · 흔들림/회전 없음 · 크롭 줌 ≥ 1 · 레이어 사각형이 화면을 0.5px 도 남기지 않고 덮음입니다. 가려진 V1 의 **낡은 홀드 프레임은 버려서** 다시 드러날 때 옛 화면이 새지 않습니다 — 길게 겹쳐 놓은 프로젝트에서 **디코더 수와 GPU 그리기 비용이 줄어** 발열·버벅임이 내려갑니다 |
| **검은 화면 방지** | 덮는 레이어의 원본이 없거나 아직 준비 전(`readyState<2`)이면 **덮는 것으로 치지 않습니다**. 판정은 순수 함수 `render.layerOpaqueCover()`·`render.occlusionAt()` 이 하고, 프리뷰·내보내기·재생 엔진이 같은 판정을 씁니다 |
| **재생 중 보간 품질** | 재생 중에는 `imageSmoothingQuality='low'`(화면 크기로 줄이는 이중선형), **일시정지·스크럽·내보내기는 `'high'`** — 보는 동안은 부드럽게, 결과물 화질은 그대로 |
| **전 트랙 오디오 페이드** | iOS Safari 는 `<video>.volume`·`<audio>.volume` 이 **읽기 전용(1.0)** 이라 요소 볼륨으로 페이드를 만들 수 없습니다. v51 은 **V1·V2 비디오 클립, BGM(A1)** 까지 원본을 한 번 디코딩해 `AudioBufferSourceNode → GainNode` 로 소리를 내고 `<video>`/`<audio>` 는 **화면용으로만(muted)** 두었습니다. **v52 에서 V1·V2 비디오 클립은 무거운 디코딩 때문에 요소 경로로 되돌렸고**(위 v52 절), **v53 부터 페이드·볼륨<1 이 걸린 일반 오디오(A2~)까지 버퍼 경로**를 씁니다(분리 오디오·BGM 은 v50 부터). **v56 에서 BGM 은 요소 재생으로 복귀**하고, 일반 오디오도 페이드가 걸린 것만 버퍼를 씁니다 |
| **가려져도 소리는 산다 (v52에서 방식 변경)** | v51 은 가려진 클립의 소리를 AudioBuffer 가 냈습니다. v52 는 디코딩 없이 **가려진 `<video>` 자체를 계속 재생**해 소리를 살립니다 — 음소거된 가려진 레이어만 쉽니다 |
| **공용 요소 보호** | 같은 원본(`mediaId`)을 쓰는 분리 오디오 블록이 겹칠 때 한 블록만 페이드여도, 요소가 필요한 다른 블록이 있으면 **공용 `<video>` 를 세우지 않습니다**(한쪽 소리가 함께 죽던 문제). 그 원본은 모든 블록이 요소로 통일됩니다 |
| **내보내기** | 브라우저 내보내기는 요소의 소리를 그대로 탭해 섞으므로 `player.setBufferPath(false)` + `setOcclusionCull(false)` 로 **버퍼 재생과 요소 쉬기를 잠시 끕니다** — 결과물 오디오가 빠지지 않습니다 |
| **캐시** | 서비스 워커 셸 `xynx-studio-shell-v52` — 앱을 새로고침(또는 다시 열기)하면 적용됩니다 |
| **코드** | `web/js/render-core.js`(`layerOpaqueCover`·`opaqueCoverIndex`·`occlusionAt`·`setSmoothing`) · `web/js/player.js`(`setOcclusionCull`) · `web/js/audio.js`(`BgmController`·`TrackMixer` 버퍼 경로) · `web/js/export.js` · `web/js/ui.js` · `web/sw.js` |

### 내보내기
| 경로 | 방식 | 결과 |
|---|---|---|
| 브라우저 | Canvas + MediaRecorder 실시간 녹화 | MP4/WebM (길이만큼 소요) |
| FFmpeg 엔진 | 멀티 클립 + 필터 + 자막(\pos) + BGM → libx264/AAC | 고화질 MP4, 진행률 표시 |
| project.json | 편집 내역 저장/불러오기 | 다른 기기·엔진에서 재현 |

- **완료 알림(PWA)** — 내보내기 시트의 `완료 알림` 토글을 켜고 권한을 허용하면, 렌더가 끝났을 때·
  실패했을 때 화면을 내려도 OS 알림으로 알려 줍니다(`js/notify.js` + `sw.js` 의 `push`·`notificationclick`).
  알림을 누르면 열려 있는 편집기 창으로 돌아갑니다. 아이폰은 **홈 화면에 추가한 PWA** 에서만 동작하고,
  일반 탭에서는 토글이 잠기며 안내가 뜨고, 권한이 없거나 미지원 브라우저에서는 기존 토스트만 남습니다.

---

## 2. 바로 쓰기

### 웹 앱만
1. `web/index.html` 을 Chrome·Edge·Safari 최신 버전으로 엽니다(로컬 서버 권장).
2. **＋ 미디어** 또는 프리뷰에 파일을 끌어다 놓습니다(여러 개 선택 가능, 사진 포함).
3. 자르고 · 순서 바꾸고 · 전환/자막/색감/BGM 을 넣은 뒤 **내보내기**.

```bash
cd shorts-editor
python3 -m http.server 8000 --directory web
# → http://127.0.0.1:8000
```

> GitHub Pages 주소로 열어도 됩니다. 로컬 엔진을 쓰려면 아래 3번을 참고하세요.

### 고화질 MP4 (로컬 FFmpeg 엔진)
```bash
ffmpeg -version            # 없으면 설치 (macOS: brew install ffmpeg)
cd shorts-editor/local
python3 server.py          # → http://127.0.0.1:4789
```
> Windows 에서는 `python3` 가 없는 경우가 많습니다. Node 서버(`npm start` → `server.js`)는
> `PYTHON` 환경변수 → `python` → `py -3` → `python3` 순으로 **실제 실행되는 Python 을 찾아** 동봉 엔진을 띄웁니다.
가장 간단한 길은 서버가 함께 열어 주는 **http://127.0.0.1:4789/app/** 입니다.
편집기와 엔진이 같은 오리진이라 브라우저의 로컬 네트워크 차단이 없습니다.
(서버 첫 화면의 **▶ 편집기 열기** 링크)

GitHub Pages 편집기를 그대로 쓰고 싶다면 배지가 **FFmpeg ●** 로 바뀌는지 확인하고
**내보내기 → ⚡ FFmpeg 고화질 MP4**. 첫 렌더에서 미디어를 청크로 올리고(진행률 %·속도 표시),
두 번째부터는 캐시를 재사용합니다.

> ⚠️ 최신 Chrome 은 **공개 HTTPS 페이지 → 127.0.0.1** 요청을 '로컬 네트워크 접근' 권한으로 막습니다.
> 이때는 ① 주소 표시줄의 사이트 설정에서 *로컬 네트워크 접근*을 허용하고 ⚙ 에서 [연결 확인]을 다시 누르거나,
> ② `/app/` 경로로 열거나, ③ Tailscale 같은 **원격 엔진 주소**(`?engine=https://…ts.net`)를 쓰세요.

### AI 기능 (누끼 · 자동 자막) — 선택
```bash
# 엔진이 있는 기기에서 한 번 (용량 큼: 수백 MB)
bash local/setup-tx2.sh --with-ai          # faster-whisper + rembg + onnxruntime
bash local/setup-tx2.sh --with-ai-stt      # 자동 자막만
bash local/setup-tx2.sh --with-ai-bg       # 누끼만
bash local/setup-tx2.sh --with-ai --ai-dry-run   # 설치 목록만 확인
python3 local/ai.py --status               # 상태(설치 여부·엔진·힌트)
```
설치 후 엔진을 다시 시작하면 `/health` 의 `features.autoCaptions · backgroundRemoval` 이
`installed:true` 로 바뀝니다. (기본 파이프 실행은 가볍게 유지하려고 AI 를 설치하지 않습니다.)

### 원격 엔진 (Jetson TX2 + Tailscale)
```bash
curl -fsSL https://raw.githubusercontent.com/kyuperduper/XynxWebEditor/main/local/setup-tx2.sh | bash
```
웹 앱 주소 뒤에 `?engine=https://<기기>.tailnet.ts.net` 를 붙이면 그 주소가 저장되고
주소창에서는 파라미터가 정리됩니다. 상단 ⚙ 에서 언제든 바꿀 수 있습니다.

### 터널로 열기 (Cloudflare Tunnel · Tailscale Funnel) — 토큰 인증 + 로컬 미디어 폴더
집 밖에서 폰·노트북으로 **집 컴퓨터의 FFmpeg 엔진**을 쓰려면 터널로 엔진을 열고 **토큰을 켭니다.**
토큰이 없으면 그 주소를 아는 사람 누구나 렌더·업로드·MCP 를 쓸 수 있습니다.

```bash
cd shorts-editor/local

# ① 토큰을 정해 엔진을 켠다 (+ 편집할 미디어 폴더 하나)
export XYNX_AUTH_TOKEN="$(python3 -c 'import secrets;print(secrets.token_urlsafe(24))')"
python3 server.py --auth-token "$XYNX_AUTH_TOKEN" --media-dir ~/Videos/xynx
#   같은 뜻: XYNX_AUTH_TOKEN=… XYNX_MEDIA_DIR=~/Videos/xynx python3 server.py

# ② 터널을 연다 (엔진은 127.0.0.1 이면 충분하다)
cloudflared tunnel --url http://127.0.0.1:4789          # → https://<무작위>.trycloudflare.com
#   또는 Tailscale:  tailscale funnel 4789                # → https://<기기>.<tailnet>.ts.net
```

- **토큰이 켜지면** `/health` 는 최소 정보만 돌려주고(연결 확인용), 나머지 모든 엔드포인트
  (`/mcp` · `/render` · `/upload/*` · `/media-dir/*` · `/suno/*` · `/ai/*`)는
  `Authorization: Bearer <토큰>` 또는 `X-Xynx-Token: <토큰>` 을 요구합니다. 없거나 틀리면 **401**.
  토큰 비교는 `hmac.compare_digest` 입니다. **토큰을 주지 않으면 지금까지와 100% 똑같이** 동작합니다.
- 브라우저가 헤더를 붙일 수 없는 것만 토큰 없이 열립니다 — `/health` · `/app/` 정적 편집기 ·
  `Suno OAuth 콜백`(일회용 state 로만 통과) · CORS preflight(OPTIONS).
- **편집기 연결**: 터널 주소를 엔진 설정의 **외부 서버 주소**에 넣고, 같은 화면의
  **액세스 토큰** 칸에 `--auth-token` 값을 붙여 저장하세요. 이후 렌더·업로드·Suno·AI 채팅 요청에
  `X-Xynx-Token` 이 함께 갑니다(저장 키 `xynx_engine_token`, 이 기기 브라우저에만).
  토큰이 없으면 상단 배지가 **연결 안 됨 · 액세스 토큰이 필요합니다** 로 알려 줍니다.
- 토큰은 **저장할 때의 엔진 주소(오리진)에 묶입니다** — 나중에 `?engine=` 링크처럼 다른 주소로
  바뀌면 그 주소로는 토큰을 보내지 않습니다(새 엔진이면 토큰을 다시 넣으세요).
- **미디어 폴더**(`--media-dir`): 엔진이 그 폴더의 영상·사진·오디오만 상대 경로로 열어 줍니다.
  `GET /media-dir/list?path=&q=&kind=&limit=&recursive=` → `{items:[{path,kind,size,mtime}], counts, …}`.
  `../` · 절대 경로 · 폴더 밖을 가리키는 심볼릭 링크 · 허용 밖 확장자는 **403/400** 입니다.
- 토큰을 바꾸려면 엔진을 다시 켜면 됩니다(토큰은 프로세스 인자·환경변수에만 있고 디스크에 저장하지 않음).

```bash
# 토큰이 켜진 엔진 확인
curl -s http://127.0.0.1:4789/health                       # 최소 응답 (auth.required=true)
curl -s -H "X-Xynx-Token: $XYNX_AUTH_TOKEN" \
  http://127.0.0.1:4789/media-dir/list | head -c 400
curl -s -X POST https://<터널주소>/mcp -H "X-Xynx-Token: $XYNX_AUTH_TOKEN" \
  -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

### 엔진 설정 — 로컬 우선 · 외부 서버 원클릭 전환 · 자동 폴백
상단 ⚙(또는 엔진 배지)을 누르면 나오는 엔진 설정에서 **모드 칩 한 번**으로 갈아탑니다.

| 모드 | 동작 |
|---|---|
| **자동 (로컬 우선)** — 기본값 | 데스크톱: `127.0.0.1:4789` 를 1.2초만 확인해 붙고, 꺼져 있으면 저장한 **외부 서버로 자동 전환** (로컬이 돌아오면 자동 복귀). 모바일: 외부 서버 우선 |
| **로컬만** | `127.0.0.1:4789` 만 확인 (외부 서버로 가지 않음) |
| **외부 서버** | 저장한 외부 서버 주소만 확인 |

- **외부 서버 주소**를 따로 저장합니다 — 모바일에서도 쓰고, 데스크톱에서는 로컬이 꺼졌을 때 보조로 씁니다.
- **「로컬이 꺼져 있으면 외부 서버 자동 사용」** 토글로 자동 폴백을 끌 수 있습니다.
- 지금 어느 엔진에 붙었는지(로컬/외부 · 주소 · ffmpeg 판)를 상태 줄과 상단 배지에 표시합니다.
- 저장 키: `xynx_engine_url`(지금 쓸 주소) · `xynx_remote_engine_url`(외부 서버) ·
  `xynx_engine_mode`(`auto`/`local`/`remote`) · `xynx_engine_fallback`(`1`/`0`) ·
  `xynx_engine_token`(터널 엔진 액세스 토큰, 비어 있으면 안 보냄). `?engine=` 동작은 그대로입니다.

### 첫 미디어 비율 자동 · 안전영역 가이드
- 빈 프로젝트에 **첫 영상/사진**을 넣으면 실제 해상도로 비율을 맞춥니다 —
  가로는 `16:9` · 세로는 `9:16` · 정사각은 `1:1` (토스트로 알려 줍니다).
  이미 클립이 있거나 비율 칩을 직접 골랐으면 그 선택을 그대로 지킵니다.
- 미디어가 하나도 없을 때는 **안전영역 점선 프레임을 그리지 않아** 빈 캔버스가 깔끔합니다
  (첫 미디어가 들어오면 안전영역 스위치에 따라 다시 표시).

---

## 3. 미디어 캐시 · 병렬 청크 업로드

원격 엔진에 매번 영상을 통째로 보내면 느립니다. 그래서 **Cyberduck 식**으로:

1. 클립마다 파일 **SHA-256 해시**(또는 `이름:크기:수정시각`)를 키로 `GET /upload/check`.
2. 이미 있으면 → **업로드 생략**, `mediaId` 만 받아 렌더 요청에 사용.
3. 없으면 → `POST /upload/chunk` 로 **4MB 청크를 동시 3개** 병렬 업로드
   (진행률 %·전송 속도·남은 용량 표시). 서버는 조각을 오프셋별로 저장 후 마지막 조각에서 조립.
4. `POST /render` 에는 파일 대신 `mediaId` 매핑만 보냅니다.

```
GET  /upload/check?key=sha256:…&name=…&size=…
POST /upload/chunk        (X-Upload-Key/Index/Total/Size + octet-stream)
     → {done:true, mediaId:"up_…"}  (마지막 조각)
POST /render  {project, media:{<clip.mediaId>: <uploadMediaId>}, bgm:<uploadMediaId>}
GET  /upload/stats        업로드/캐시 히트 통계
```
- 캐시 위치: `local/.media_cache` (또는 `--cache-dir`, `XYNX_CACHE_DIR`).
- 같은 파일을 다시 렌더하면 서버 업로드 바이트가 **0**, `hits` 만 증가합니다(E2E 로 검증).

---

## 4. 단축키

| 키 | 동작 |
|---|---|
| `Space` | 재생/일시정지 |
| `←` `→` | 1초 이동 (`Shift` 5초) |
| `Ctrl/⌘ + Z` | 실행취소 |
| `Ctrl/⌘ + Shift + Z`, `Ctrl/⌘ + Y` | 다시실행 |
| `S` | 플레이헤드에서 분할 |
| `N` | 자막 추가 |
| `F` | 현재 프레임을 프리즈 클립으로 삽입 |
| `Delete` / `Backspace` | 선택 항목 삭제 |
| `Esc` | 시트/팝오버/전체화면 닫기 |

---

## 5. project.json (v3 — v2/v1 읽기 호환)

| 필드 | 설명 |
|---|---|
| `aspect` | `9:16`(기본) / `4:5` / `1:1` / `16:9` |
| `output` | `width`·`height`·`fps`·`crf`·`preset` |
| `clips[]` | `kind`(**video/image/freeze**) `mediaId` `name` `width` `height` `sourceDuration` `start` `end` `speed` `volume` `muted` `crop{zoom,panX,panY}` `filter{preset,brightness,contrast,saturation}` `transition{type,duration}` (→ 다음 클립) · **`visual{effect,intensity}` `chroma{enabled,color,similarity,blend}` `bgRemove{enabled,mode,color,feather,maskPath}` `fadeIn` `fadeOut` `voice` `denoise` `reverse` `freezeAt` `opacity` `keyframes[{t,x,y,scale,opacity}]` `speedCurve`** |
| `pips[]` | `mediaId` `name` `kind`(image/video) `start` `duration` `x` `y` `scale` `opacity` `chroma` `bgRemove` `keyframes` — 영상 위 오버레이 |
| `sfx[]` | `kind`(12종) `name` `start` `duration` `volume` — 효과음 블록 |
| `audio` | 전체 `volume`(0~1) `muted` |
| `bgm` | `volume` `loop` `muted` `name` `mediaId` `duration` `trackStart` `trimStart` `trimEnd` |
| `subtitles[]` | `start` `end` `text` `x` `y`(0~1 정규화, 블록 중심) `fontSize` `color` `bold` `background`(box/outline/none) `bgColor` `bgOpacity` `anim`(none/fade/pop/slideUp/typewriter) |

- `start`/`end` 는 **원본 시간(초)**, `subtitles.start/end` 는 **결과 타임라인 시간**입니다.
- 사진 클립은 `start=0`, `end` 가 곧 표시 길이입니다.
- **v1 호환**: `segments[]` + `transitions[]` 만 있는 예전 프로젝트는 같은 원본을 쓰는
  클립 배열로 자동 변환됩니다. `position`(top/middle/bottom)만 있는 자막은 y 좌표로 변환됩니다.

### 전환 시간 모델 (웹 = FFmpeg)
```
clipDur[i] = (end − start) / speed
td[i]      = type==none ? 0 : min(duration, 1.0, clipDur[i]/2, clipDur[i+1]/2)   # 0.1 미만이면 0
outStart[0] = 0 ;  outStart[i] = outEnd[i-1] − td[i-1]
total = Σ clipDur − Σ td
```
전환 구간에서는 두 클립이 겹쳐 보이고(프리뷰: 캔버스 블렌딩 / FFmpeg: `xfade`),
효과가 없는 경계는 `concat` 으로 이어 붙입니다.

---

## 6. 폴더 구조

```
shorts-editor/
├── web/                      웹 편집기 (정적 · 빌드 없음 · PWA)
│   ├── index.html            한 화면(100dvh) 레이아웃
│   ├── css/style.css         프로 NLE 톤 다크 UI (표면 위계 · 헤어라인 · tabular-nums)
│   ├── js/icons.js           커스텀 벡터 아이콘 세트 (24 그리드 · stroke 1.6 · currentColor)
│   ├── js/sfx.js             내장 효과음 12종 PCM 합성 + 미리보기/예약 재생
│   ├── js/state.js           프로젝트 모델 v2 · 타임라인 · 정규화(v1 호환) · 프로젝트 종료 시각
│   ├── js/history.js         실행취소/다시실행 (60단계)
│   ├── js/storage.js         IndexedDB: 프로젝트(rev·충돌 감지) + 여러 미디어 + 엔진 주소
│   ├── js/hash.js            조각씩 읽는 SHA-256 — 업로드 캐시 키(내용 해시)
│   ├── js/captions.js        자막 목록 모델 · SRT (순수 함수)
│   ├── js/media.js           미디어 라이브러리 (video/img/audio, 썸네일·필름스트립·파형)
│   ├── js/progress.js        미디어 임포트 로딩 바 (단계·%·파일명/용량·오류 정리)
│   ├── js/segment.js         브라우저 AI 누끼(Selfie Segmentation) 마스크 캐시
│   ├── js/ai.js              엔진 AI 호출 (자동 자막 · 누끼 마스크 · 자막 시각 환산)
│   ├── js/render-core.js     프리뷰/내보내기 공통 프레임(크롭·색감·전환·자막·누끼)
│   ├── js/player.js          멀티 클립 재생 (마스터 클록·크로스페이드)
│   ├── js/timeline.js        멀티트랙 타임라인 UI (블록·핸들·전환·파형·줌)
│   ├── js/ui.js              화면 조립 · 직접 조작 · 시트 · 내보내기 흐름
│   ├── js/ui-import.js       가져오기 화면 · 고르면 바로 타임라인 · 누락 원본 재연결 · 샘플 시작
│   ├── js/ui-export.js       내보내기 시트 · 처리 위치/전송 목적지 안내
│   ├── js/ui-captions.js     자막 목록 교정 시트 (한 줄 수정 · 이전/다음 · SRT)
│   ├── js/export.js          FFmpeg 클라이언트(청크 업로드·캐시) / MediaRecorder
│   ├── js/notify.js          PWA 완료 알림 (권한·토글·SW 알림) — 아이폰은 홈 화면 PWA 전용
│   ├── js/suno.js            Suno MCP 음악 만들기 (연결 상태·생성 폴링·보관함 저장·A1/A2 삽입)
│   ├── sw.js · pwa.js        서비스 워커(Network-First) · 등록
│   ├── samples/              샘플 3클립 (편집 흐름 바로 시작)
│   └── icons/ · manifest.webmanifest
├── local/                    로컬·원격 FFmpeg 렌더러 (+ /app/ 로 편집기 동봉 서빙)
│   ├── server.py             /health /upload/check /upload/chunk /render /extract-audio
│   │                          /auto-captions /remove-bg /mcp /app/
│   ├── mcp_server.py         MCP 서버 — stdio + HTTP /mcp 공용 JSON-RPC 핸들러 (툴 16종)
│   ├── suno_mcp.py           공식 Suno MCP 클라이언트 — OAuth PKCE · Streamable HTTP · 곡 생성/오디오 캐시
│   ├── ai.py                 선택 AI — rembg 누끼(PNG·마스크 MP4) · faster-whisper 자동 자막
│   ├── render.py             멀티 클립·전환·자유 자막(\pos)·색감·BGM·누끼 → MP4
│   └── setup-tx2.sh          Jetson TX2 + Tailscale 원클릭 세팅 (suno_mcp.py 포함)
├── functions/suno/[[path]].js  Cloudflare Pages Function — 엔진 없이 /suno/* (OAuth PKCE · 암호화 쿠키)
├── docs/                     PRD · ARCHITECTURE · TECH_STACK
├── tests/                    e2e_web.py · phase2_browser.py (Playwright) · test_mcp.py · 미디어 생성
└── screenshots/              실제 동작 화면
```

---

## 7. 검증

```bash
cd shorts-editor

# 한 번에 — Node 단위·회귀 테스트(378 체크) / Python 스위트(브라우저·엔진 포함)
npm test                            # node --test (모든 *.test.js · 서버 기동·Undo·SW 캐시 포함)
npm run test:py                     # Cloudflare Function → SW 리다이렉트 → Suno MCP → 렌더 → MCP → iOS PWA → E2E → 2차 브라우저

python3 tests/e2e_web.py            # Chromium + FFmpeg 엔진 전체 검증 (224 체크, ~4분)
python3 tests/ios_pwa_check.py --shot   # 아이폰 PWA 전체화면(안전 영역 인셋) 빠른 검증 (13 체크)
python3 tests/mobile_ui_check.py --shot # 모바일 캡컷 UI + 타임라인 손가락 스와이프·드래그 스크럽·빈 레인 고정 (130 체크)
python3 tests/test_mcp.py           # MCP stdio + /mcp + AI 엔드포인트 (107 체크, 실제 MP4/M4A)
python3 tests/test_suno_mcp.py      # Suno MCP — OAuth PKCE · SSE · /suno/* 라우트 (62 체크, 모의 Suno)
python3 tests/test_cloudflare_functions.py  # Pages Function — Mock Request/Env + V8 실행 (40 체크)
node --test tests/occlusion-culling.test.js  # 오클루전 컬링 — 덮는 조건·최상위 선택·V1 drawImage 스킵·홀드 프레임·보간 품질 (8 체크)
node --test tests/clip-element-audio.test.js  # v52 클립 소리 = <video> 요소 — 디코딩 0회·가려져도 소리면 계속 재생·음소거면 쉼·내보내기 (8 체크)
node --test tests/audio-buffer-fade.test.js   # 분리 오디오 AudioBuffer — 디코딩 중 요소 유지·페이드인 gain 0 유지·임계치 0.6초 (15 체크)
node --test tests/audio-track-fade.test.js    # v53 일반 오디오 페이드도 AudioBuffer — createMediaElementSource 0회·페이드 인 시작 muted 아님·긴 파일 요소 경로·버퍼 총량 상한 (10 체크)
node --test tests/player-resync-v54.test.js   # v55 재시크 임계치 0.45초·요소별 쿨다운 0.8초·_checkUnmute 되감기 없음·V1+V2 겹침 시 속도·시크 줄임 (6 체크)
node --test tests/player-preroll-cover.test.js # v54 V2 가 화면을 덮으면 다음 V1 클립 프리롤 중단·커버 제거 후 재개 (4 체크)
node --test tests/audio-url-decode.test.js    # v54 lib.url 만 있어도 fetch→decode·재생 중 드리프트 1.0초·요소 폴백 시작 볼륨 (7 체크)
node --test tests/audio-v56-light.test.js     # v56 오디오 경량화 — BGM 디코딩 0회·페이드 없는 오디오 디코딩 0회·페이드 아이템만 버퍼·볼륨 요소 근사 (6 체크)
python3 tests/editor_v56_check.py --shot  # v56 — 실제 Chromium: BGM 0.35 디코딩 0회·페이드 없는 오디오 4개 0회·페이드 아이템만 버퍼·v55 회귀 (22 체크)
python3 tests/editor_v55_check.py --shot  # v55 — running 상태 클릭 7회에 kickAudio sync 0회·suspend→1회·모바일 중앙 플레이헤드(rect·z·헤더폭·픽셀)·데스크톱→모바일 전환 (24 체크)
python3 tests/editor_v54_check.py --shot  # v54 — 재시크 0.45초·쿨다운·unmute 되쓰기 0회·덮인 동안 프리롤 0·url 복원 페이드 버퍼·시작 볼륨 (26 체크)
python3 tests/editor_v53_check.py --shot  # v53 — A2 일반 오디오 페이드가 버퍼 보이스·요소 라우팅 0회·페이드 인 시작 muted 아님 (29 체크)
python3 tests/editor_v52_check.py --shot  # v52 — 오클루전(픽셀·drawImage)·가려진 V1 소리 유지·클립 요소 경로·BGM 버퍼·내보내기 (34 체크)
python3 tests/editor_v50_check.py --shot  # v50 — 페이드 분리 오디오 AudioBuffer·'이 프로젝트 캐시 비우기 (편집본 유지)' (27 체크)
python3 tests/sw_redirect_check.py  # /index.html → / 308 리다이렉트 · SW 프리캐시·오프라인 폴백 (14 체크)
python3 tests/render_check.py       # CLI 렌더 + 종료 시각·프레임 일치·전환·한글 자막·키프레임·V2·음소거/솔로 (64 체크)
python3 tests/phase2_browser.py     # 샘플 시작·자막 교정/SRT·미저장 백업·두 탭 충돌·같은 순간 동시 저장·전 트랙 재연결·종류 불일치/짧은 원본·무음 미리듣기 (48 체크)
python3 tests/test_setup_pipe.py    # curl … | bash 설치 → 모듈 4개 + /health (파이프 실행)
python3 tests/review_check.py       # 리뷰 수정 회귀 — 숨긴 V1·자막 트랙·V1 이후 트랙·libass·V1 없는 PIP·HEIC 변환 (56 체크)
python3 tests/review_browser.py     # 리뷰 수정 회귀(Chromium) — 줌 토스트·V1 빈 저장본·삭제한 <video>·libass 경고 (26 체크)
python3 tests/engine_ui_check.py    # 엔진 설정 — 로컬 우선·모드 칩·자동 폴백·팝오버 레이아웃 (45 체크)
python3 tests/ui_flow_check.py      # 상단바 선명도·빈 화면 안전영역·첫 미디어 비율 자동·미디어 모달 (66 체크)
python3 tests/autocut_projects_browser.py --shot  # 프로젝트 보관함(멀티 프로젝트) + 무음 자동 컷 브라우저 검증 (50 체크 · 1280×800 · 390×844 스크린샷)
python3 tests/ai_editor_browser.py --shot  # 내장 AI 편집 채팅 — 상단바·패널·설정·모의 응답·Undo·/ai/chat 프록시 (52 체크)
python3 tests/hold_split_browser.py # 클립 경계 프레임 홀드·분할 키프레임 재정렬 — 캔버스 픽셀·실제 UI 분할 (18 체크)
node --test tests/clip-hold.test.js      # 경계 홀드 — seeking/readyState<2 동안 직전 유효 프레임·빈 프로젝트/해상도 초기화·전환 (8 체크)
node --test tests/split-keyframes.test.js # 분할 키프레임 — 경계값 동일·곡선 재현·UI/AI 배선 (9 체크)
node --test tests/projects.test.js  # 멀티 프로젝트 저장·전환·이름·복제·삭제·마이그레이션·미디어 보존 (12 체크)
node --test tests/ai-editor.test.js # AI 편집 — 응답 파싱·액션 실행·Undo 1회·컨텍스트·프롬프트·배선 (41 체크)
node --test tests/autocut.test.js   # 무음 자동 컷 타임라인(ripple) + POST /auto-cut 실제 ffmpeg 감지 (9 체크)
node --test tests/engine-modes.test.js   # 엔진 모드 해석(auto/local/remote)·자동 폴백·?engine= 호환 (21 체크)
node --test tests/engine-token.test.js   # 터널 토큰 — 헤더 전송·오리진 고정(?engine= 누출 차단)·토큰 필요 판정 (8 체크)
node --test tests/aspect-auto.test.js    # 첫 미디어 비율 자동 선택·빈 캔버스 판단 (12 체크)
python3 tests/mcp_security_check.py # MCP 토큰·Host/Origin · 프로젝트/미디어 경로 제한 (27 체크)
python3 tests/test_tunnel_auth.py   # 터널 토큰(401/200·최소 /health·하위 호환) · --media-dir 목록·경로 탈출 차단 · MCP 로컬 편집→렌더 (72 체크)
python3 tests/tunnel_token_browser.py  # 편집기 → 터널 엔진 — 토큰 입력·저장·X-Xynx-Token 전송·새로고침 (17 체크)
node --test tests/state-fixes.test.js tests/mcp-security.test.js   # 상태 모델 · MCP/렌더 보호 (17 체크)
node --test tests/timeline-scrub.test.js   # 스크럽 감각 — 스크럽 중 핀치 차단·플레이헤드 1:1·seek rAF 스로틀·자석 (8 체크)
node --test tests/preview-pinch.test.js    # 프리뷰 핀치 떨림 — PIP 위치 고정·다른 손가락 무시·Undo 1단계·캔버스 밖 pointerup·블러 정리 (8 체크)
node --test tests/pwa-notify.test.js      # PWA 완료 알림 — 권한 허용/거부/미지원·아이폰 탭 잠금·SW push/click (18 체크)
node --test server.test.js          # 서버 기동 · 정적 자산 · /suno 하위 경로 프록시 · /health (3 체크)
node --test tests/python-cmd.test.js     # Python 탐색 — PYTHON 우선·Windows(python·py -3)·OS 별 후보 순서 (9 체크)
node --test tests/storage-save.test.js   # 저장 상태·용량 초과·두 탭 충돌·동시 저장 원자성 (8 체크)
node --test tests/folder-open.test.js   # 폴더에서 프로젝트 열기 — 파일명 매칭·자동 연결·clipEnd·timeline 캐시 (8 체크)
python3 tests/editor_v42_check.py --shot  # v42 — 프리뷰 해상도·150초/60초 재생 60fps·소리 상태·폴더 열기·길게 눌러 정렬 (57 체크)
python3 tests/editor_v44_check.py --shot  # v44 — 중간 컷 삭제 뒤 경계 버벅임(1080p)·음소거→유음 소리·재생 중 드래그·오디오 분리(J·L 컷) (53 체크)
node --test tests/detach-audio.test.js  # 오디오 분리 — 트랙 배치·원본 길이·중복 방지·JSON 왕복·클립 삭제 뒤 재생 (7 체크)
node --test tests/ui-import-relink.test.js  # 누락 원본 다시 연결 — 종류 불일치 차단·짧은 원본 경고·accept (8 체크)
node --test tests/history.test.js   # 편집 기록 — 첫 편집·첫 드래그·AI 배치 Undo 1회, Undo 뒤 Redo 무효 (10 체크)
node --test tests/sw.test.js        # 서비스 워커 — 캐시 정리 범위(xynx- 만)·프리캐시 목록·API 예외 (6 체크)
python3 local/render.py --check     # ffmpeg/폰트/기능 확인
python3 tests/make_screenshots.py   # screenshots/ 01~13 · 17~25 재생성 (AI 누끼는 인물 사진으로)
                                    # 26(아이폰 PWA 전체화면)은 tests/ios_pwa_check.py --shot
python3 tests/make_live_screenshots.py  # 배포 후 라이브 Pages·/app 화면 (14~16)
python3 local/ai.py --status        # AI 설치 상태(누끼·자막 엔진) 확인
```

E2E 가 확인하는 것(224개 체크):
- 100dvh 한 화면(데스크톱 1440×900 · 모바일 390×844) 가로/세로 넘침 없음
- 멀티 클립(영상2+사진1) · 필름스트립 · 전환 버튼 · 분할 · 핸들 트림 · 실행취소/다시실행
- **미디어 임포트 로딩 바**: 파일명·용량·단계(`읽기→썸네일 n/6→파형→저장`)·%·파일 순서 ·
  완료 후 정리 · 손상 파일에서도 오류 표시 후 로딩 바 정리(try/finally)
- 프리뷰 자막 직접 드래그(중앙 스냅) · 클립 팬 · 휠 줌
- 순서 이동(◀/▶) · 복제 · 색감 프리셋(캔버스 픽셀로 무채색 확인)
- BGM 파형 Canvas · BGM 이동/트림
- project.json 저장 → 재불러오기 · v1 프로젝트 호환
- **병렬 청크 업로드 → 캐시 히트 시 업로드 0바이트** · 렌더 MP4 해상도/길이/오디오
- 영상→영상 전환에서 두 클립이 동시에 재생되는지
- 새로고침 IndexedDB 복원 · PWA · `/app/` 서빙 · `?engine=` · 콘솔 오류 0
- **iOS PWA 전체화면**: 아이폰 390×844 + safe-area 인셋(상단 59 · 하단 34)에서 상단바가 상태바를
  비켜나고 화면이 위아래 빈 여백 없이 꽉 참 · 가로 모드 노치 좌우 47px · 인셋 0에서 기본값 복귀
- **1차 확장**: 효과음 12종 시트·블록 배치/드래그/실제 재생 · 비네트 픽셀 · 크로마키 초록→검정 ·
  PIP 추가·프리뷰 드래그·투명도 · 키프레임 2개 보간 · 자막 팝 곡선 · 속도 커브 3조각/해제 ·
  프리즈 프레임 1.5초 · 역재생 · 오디오 페이드 · 자석 스냅 · Ctrl+휠 줌 · 확장 기능 FFmpeg 렌더
- **2차 AI 확장**: 클립/PIP 누끼 토글·배경 3모드·색상 저장 · MediaPipe 마스크 생성 · 누끼 프리뷰 픽셀 ·
  AI 자동 자막(언어 선택 → 팝 자막) · 엔진 미연결 안내 · 누끼 마스크 자동 생성 후 FFmpeg 렌더 픽셀
- **내장 AI 편집**(`tests/ai_editor_browser.py`): `[AI]` 버튼 레이아웃(1280×800 · 390×844 가로 넘침 0) ·
  설정 저장(키는 localStorage, project.json 에 없음) · 엔진 `/ai/chat` 프록시로 액션 적용 · 모의 응답 ·
  **Undo 1회** 복구 · 키가 엔진 로그·디스크에 남지 않음 · 교차 사이트 Origin 403

### CLI 렌더 (엔진 없이)
```bash
python3 local/render.py \
  --clip a.mp4 --clip b.mp4 --clip photo.png \
  --project project.json --bgm bgm.mp3 --out result.mp4

# v3 자유 트랙 미디어는 mediaId=경로 로 넘깁니다 (V2 레이어 · A2 오디오)
python3 local/render.py --clip a.mp4 --project project.json \
  --track m_overlay=overlay.mp4 --track m_voice=voice.m4a --out result.mp4
```

---

## 8. MCP 서버 (Claude Desktop · Claude Code · Cursor)

`local/mcp_server.py` 가 같은 엔진을 **MCP(Model Context Protocol) 서버**로 노출합니다.
외부 패키지 없이 Python 3 표준 라이브러리만 쓰고, **stdio**(로컬 프로세스)와
**HTTP `POST /mcp`**(원격 · Streamable HTTP)를 같은 JSON-RPC 핸들러로 처리합니다.

> 편집기 **안에서** 말로 고치는 기능은 **내장 AI 편집**(상단바 `[AI]`, `web/js/ai-editor.js` + 엔진 `POST /ai/chat`)입니다.
> MCP 는 Claude Desktop·Cursor 처럼 **편집기 밖의 AI** 가 같은 엔진과 project.json 을 쓰게 하는 통로입니다.

### 툴 22종 (project.json v3 와 100% 호환 · 로컬 미디어 폴더 포함)
| 툴 | 하는 일 |
|---|---|
| `inspect_media(path)` | 영상·사진·오디오 메타데이터(해상도 · 길이 · fps · 오디오 유무) |
| `create_project(project_path, aspect="9:16", fps=30)` | 빈 v3 프로젝트 생성 (기존 파일은 덮어쓰지 않음) |
| `get_project(project_path)` | 클립·전환·자막·BGM·PIP·효과음·총 길이 요약 (읽기 전용) |
| `add_clip(project_path, media_path, src_start=0, src_end=None, speed=1.0, color_preset="none", zoom=1.0, pan_x=0.0, pan_y=0.0)` | 영상/사진 클립 추가 (사진은 `src_end`=표시 초) |
| `set_transition(project_path, clip_index, type="dissolve", duration=0.5)` | 인접 클립 전환 (none/fade/dissolve/wipeleft, 0.1~1.0초) |
| `add_subtitle(project_path, text, start, end, x=0.5, y=0.78, font_size=64, color="#FFFFFF")` | 자유 좌표 자막 (결과 타임라인 초) |
| `set_bgm(project_path, audio_path, volume=0.35, loop=True, track_start=0)` | BGM 트랙 |
| `render_video(project_path, output_mp4)` | `render.py` 로 실제 MP4 렌더 → 해상도·길이 재검증 |
| `extract_audio(media_path, output_path, format="m4a", start=None, end=None)` | 오디오 추출 (m4a/mp3/wav) |
| `add_sfx(project_path, sfx_id, track_start, volume=0.8)` | 내장 효과음 12종 배치 (`sfx_id`: whoosh·pop·click·dingdong·boing·dun·glitch·sparkle·ring·thud·swish·notify) |
| `set_effect(project_path, clip_index, effect, intensity=0.7)` | 비주얼 이펙트 8종 (none/vignette/blur/glitch/grain/shake/retro/mirror) |
| `add_pip(project_path, media_path, track_start=0, duration=3.0, x=0.5, y=0.5, scale=0.35, opacity=1.0)` | PIP 오버레이 (화면 중심 비율 좌표 · 폭 비율) |
| `set_subtitle_animation(project_path, sub_index, animation="pop")` | 자막 애니메이션 (none/fade/pop/slideUp/typewriter) |
| `set_chromakey(project_path, clip_index, color="#00FF00", similarity=0.3, blend=0.1)` | 크로마키 (키 색 · 유사도 · 경계) |
| `auto_captions(project_path, language="ko")` | **AI 자동 자막** — faster-whisper 로 받아쓰고 클립 구간을 타임라인 시각으로 환산 (auto/ko/en) |
| `remove_background(project_path, clip_index, bg_mode="blur")` | **AI 누끼** — rembg 마스크 생성 + 배경 모드(original/solid/blur) · 색·경계 |
| `list_tracks(project_path)` | v3 트랙 목록(V1·V2…, S1·S2…, A1·A2…, SFX) + 상태·아이템 수 (읽기 전용) |
| `add_track(project_path, type, name=None)` | 트랙 추가 (`video` → V2·V3…, `audio` → A2·A3…, `subtitle` → S2·S3…) |
| `set_track(project_path, track, muted/solo/hidden/locked/name)` | 트랙 상태 변경 (`track` 은 id 또는 `V2`·`A2` 같은 이름) |
| `add_track_item(project_path, track, media_path, track_start, …)` | 비디오 트랙엔 레이어 클립(scale·x·y·opacity), 오디오 트랙엔 오디오 클립(trim·volume·loop), 자막 트랙엔 text |
| `list_media_dir(dir="", q="", kind="", limit=200, recursive=True)` | `--media-dir`/`XYNX_MEDIA_DIR` 로 연 **로컬 미디어 폴더** 목록 — 상대 경로·종류(video/audio/image)·크기·수정 시각 (읽기 전용) |
| `add_local_media_clip(project_path, media_path, track="V1", …)` | 미디어 폴더의 영상·사진·오디오를 **V1(본선)·V2(레이어)·A1(BGM)·A2(오디오)** 에 바로 넣는다 — 이어서 `render_video` 한 번이면 MP4 |

- 클립 파일 경로는 `clips[].path` 에 함께 저장됩니다 (웹의 `mediaId` 와 나란히). 그래서 업로드 없이
  로컬 파일을 그대로 렌더합니다. 같은 project.json 을 웹 편집기에서 열어 이어서 편집할 수도 있습니다.
- `add_clip` 의 `color_preset` 은 웹과 같은 6종(`none/vivid/cinema/mono/soft/punch`), `zoom`·`pan` 은 크롭입니다.
- `add_pip` 은 PIP 파일 경로도 저장해 `render_video` 가 업로드 없이 합성합니다.
- `list_media_dir` · `add_local_media_clip` 은 **파일을 올리지 않고** 엔진이 연 폴더의 경로로 바로
  렌더합니다. `media_path` 는 `list_media_dir` 가 준 **미디어 폴더 기준 상대 경로**이고,
  `../` · 절대 경로 · 폴더 밖 심볼릭 링크 · 허용 밖 확장자는 isError 로 거부됩니다.
  (MCP 프로세스에 폴더를 알리려면 `XYNX_MEDIA_DIR=/path` 를 설정하세요 — `--media-dir` 로 켠
  서버는 같은 값을 프로세스 환경에 넣어 둡니다.)
- `auto_captions` · `remove_background` 는 AI 패키지가 없으면 **설치 명령이 담긴 isError**(자막) 또는
  **설정 저장 + warnings**(누끼)를 돌려줍니다. 테스트는 `XYNX_AI_MOCK=1`(결정론적 결과) /
  `XYNX_AI_DISABLE=1`(미설치 경로) 로 검증합니다.

### 연결하기
```bash
python3 local/mcp_server.py --check    # 툴 22종 · ffmpeg 확인
python3 tests/test_mcp.py              # stdio + /mcp 전체 시나리오 (실제 MP4/M4A)
```

**Claude Desktop** — `claude_desktop_config.json` (macOS `~/Library/Application Support/Claude/`, Windows `%APPDATA%\Claude\`)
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
저장한 뒤 앱을 완전히 종료했다 다시 열면 `xynx-editor` 가 **툴 22개**로 보입니다.
**Claude Code**
```bash
claude mcp add xynx-editor -- python3 /ABSOLUTE/PATH/XynxWebEditor/local/mcp_server.py
claude mcp add --transport http xynx-editor https://<기기>.<tailnet>.ts.net/mcp   # 원격
claude mcp list                                                                  # 연결 확인
```

**Cursor** — `~/.cursor/mcp.json` (또는 프로젝트 `.cursor/mcp.json`)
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

**사용 예시 프롬프트**
> `~/Movies/my.mp4` 앞 2초랑 `~/Pictures/photo.png` 2초로 9:16 쇼츠 만들어서 디졸브 전환,
> 아래쪽 자막 "오늘의 한 컷", BGM 은 `bgm_loop.m4a` 30%로 넣고 `out/shorts.mp4` 로 렌더해줘.

> `out/myshorts.json` 열어서 자동 자막(한국어) 넣고, V2 에 `logo.png` 를 오른쪽 위 0.25 크기로
> 0~5초 띄운 다음 다시 렌더해줘.

→ 모델이 `inspect_media` → `create_project` → `add_clip`×2 → `set_transition` → `add_subtitle`
→ `set_bgm` → `auto_captions` → `add_track("video")` → `add_track_item(V2, …)` → `render_video`
순서로 스스로 호출합니다.

**원격 `/mcp`** — `server.py` 가 `127.0.0.1:4789` 에서 열리고 Tailscale serve 가 HTTPS 로 감쌉니다.
(터널로 열 때는 `--auth-token <토큰>` 을 함께 주고 `X-Xynx-Token: <토큰>` 헤더를 붙입니다 — 위 §2 「터널로 열기」)
```bash
python3 local/server.py                 # 또는 setup-tx2.sh 의 systemd 서비스
tailscale serve --bg 4789               # → https://<기기>.<tailnet>.ts.net
curl -s -X POST https://<기기>.<tailnet>.ts.net/mcp \
  -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```
stateless 라서 세션 id 가 필요 없고, 알림은 `202`, 파싱 오류는 `400`, `GET /mcp`(SSE)는 `405` 입니다.

**MCP 접근 보호 (기본값은 로컬만)**
- `local/server.py` 는 `127.0.0.1` 에만 바인드하고, `/mcp` 는 **루프백 요청만** 통과시킵니다.
  원격에 열려면 `XYNX_MCP_TOKEN=<토큰>` 을 설정하고 요청에 `Authorization: Bearer <토큰>` 을 붙이세요.
- `--auth-token`/`XYNX_AUTH_TOKEN` 을 켜면 `/mcp` 도 그 토큰 하나로 통과합니다(Host·Origin 검사보다 우선 —
  Cloudflare Tunnel 처럼 호스트 이름이 매번 바뀌어도 됩니다). 토큰이 없을 때만 Host·Origin 검사가 적용됩니다.
- `Host`·`Origin` 이 허용 목록 밖이면 `403` 입니다(DNS 리바인딩·교차 사이트 호출 차단).
  Tailscale 처럼 다른 호스트 이름으로 들어오는 경우 `XYNX_ALLOWED_HOSTS=<기기>.<tailnet>.ts.net`
  (여러 개는 쉼표) · 브라우저 오리진은 `XYNX_ALLOWED_ORIGINS=https://...` 로 허용합니다.
- `server.js`(Express) 기본 바인드도 `127.0.0.1` 이고, 외부에 열려면 `XYNX_BIND_HOST=0.0.0.0` 처럼
  직접 지정해야 합니다. 그때도 `/mcp`·`/api/mcp` 는 토큰이 없으면 원격에서 열리지 않습니다.
- MCP 프로젝트 도구(`create_project`·`add_clip`·`render_video` …)는 **허용 폴더 아래 `.json`** 만
  다룹니다. 기본 허용 폴더는 현재 작업 폴더 · 저장소 · 홈 · 임시 폴더이고,
  `XYNX_PROJECT_ROOT=/path/to/projects` 로 바꿀 수 있습니다. `..`·심볼릭 링크로 빠져나가는 경로와
  `.ssh`·`.aws`·`.config` 같은 자격 증명 폴더는 거부합니다.

**렌더 API 접근 보호 (`/render` · `/extract-audio` · `/auto-captions` · `/remove-bg`)**
- `server.js` 는 이 경로들을 **같은 오리진(동봉 편집기)** 에서만 통과시킵니다. 요청의 `Host` 가 실제로
  접속한 주소(소켓)와 같고 `Origin` 이 그 오리진(또는 `XYNX_ALLOWED_ORIGINS`)일 때만 허용하고,
  다른 사이트에서 `127.0.0.1` 로 부르는 교차 사이트 요청은 `403` 입니다.
  원격 자동화는 `XYNX_RENDER_TOKEN=<토큰>` + `Authorization: Bearer <토큰>` 으로 통과합니다(틀리면 `401`).
- `local/server.py` 는 `videoPath`·`bgmPath`·AI `path` 로 **미디어 파일만** 받습니다.
  허용 폴더(업로드 캐시 · 작업 폴더 · 저장소 · 홈 · 임시 폴더) 밖이거나 미디어 확장자가 아니면 `400`,
  `XYNX_MEDIA_ROOT=/path1:/path2` 로 허용 폴더를 직접 지정할 수 있습니다. 웹 편집기는 경로 대신
  `mediaId`(업로드 캐시)를 쓰므로 영향이 없습니다.

---

## 9. v3 자유 멀티트랙 구조

```json
{
  "version": 3,
  "clips": ["V1 코어 트랙 아이템 (기존 clips 그대로)"],
  "subtitles": ["S1 코어 트랙 아이템"],
  "bgm": {"...": "A1 코어 트랙 아이템"},
  "sfx": ["SFX 레인 아이템"],
  "tracks": [
    {"id": "trk_v1", "type": "video", "name": "V1", "order": 1, "legacy": "clips",
     "muted": false, "solo": false, "hidden": false, "locked": false, "items": []},
    {"id": "trk_v2", "type": "video", "name": "V2", "order": 2, "items": [
      {"id": "clip_x", "kind": "video", "mediaId": "m_x", "start": 0, "end": 2, "speed": 1,
       "tlStart": 1.2, "x": 0.5, "y": 0.5, "scale": 0.45, "opacity": 0.9,
       "crop": {}, "filter": {}, "visual": {}, "chroma": {}, "bgRemove": {}, "keyframes": []}
    ]},
    {"id": "trk_s1", "type": "subtitle", "name": "S1", "order": 1, "legacy": "subtitles", "items": []},
    {"id": "trk_a1", "type": "audio", "name": "A1", "order": 1, "legacy": "bgm", "items": []},
    {"id": "trk_a2", "type": "audio", "name": "A2", "order": 2, "items": [
      {"id": "aitem_x", "kind": "audio", "mediaId": "m_a", "start": 0.5, "duration": 2,
       "trimStart": 0, "trimEnd": 3, "volume": 0.6, "loop": false, "fadeIn": 0.2, "fadeOut": 0.2}
    ]},
    {"id": "trk_sfx", "type": "audio", "name": "SFX", "order": 3, "legacy": "sfx", "items": []}
  ]
}
```

- **코어 트랙**(`legacy`: `clips`·`subtitles`·`bgm`·`sfx`)은 기존 v1/v2 프로젝트를 그대로 이어받습니다.
  v1(`segments`)·v2(`clips`·`pips`·`bgm`·`sfx`·`subs`) 저장본을 열면 `state.js` 가 자동으로 v3 트랙으로 옮겨 읽고,
  `tracks` 가 없는 예전 JSON 도 그대로 동작합니다.
- **비디오 레이어**는 클립과 같은 필드 + `tlStart`(타임라인 위치) · `x`·`y`(중심 0~1) · `scale`(화면 가로 대비)을 씁니다.
  `scale=1`·가운데면 전체 프레임, 아니면 프레임을 그 크기로 줄여 얹습니다.
- **트랙 상태**: `muted`(소리 끔) · `solo`(이 오디오 트랙만) · `hidden`(프리뷰·렌더에서 제외) · `locked`(편집 차단).
- **합성 순서**: `V1`(클립 시퀀스 + 전환) → `V2` → `V3` … → `PIP` → 자막.
- **FFmpeg**: 각 레이어를 전체 프레임으로 만든 뒤 `scale`/`colorchannelmixer=aa` 로 크기·투명도를 주고
  `overlay=…:enable='between(t,s,e)'` 로 구간에만 얹습니다. 자유 오디오 트랙은 `atrim` → `afade` → `adelay` → `apad`
  로 배치한 뒤 `amix` 로 V1 소리·BGM·SFX 와 섞습니다.

---

## 10. 한계 / 참고

- 브라우저가 디코딩할 수 있는 형식만 미리보기·브라우저 내보내기가 됩니다(MP4 H.264 / WebM 권장).
- 브라우저 내보내기는 실시간 녹화라 **영상 길이만큼** 걸리고, 탭이 백그라운드면 프레임이 줄 수 있습니다.
- 원격 엔진의 미디어 캐시는 파일 내용 해시 기준입니다. 같은 파일을 고쳐 크기·수정시각이 바뀌면 새로 올립니다.
- 자막 폰트는 엔진이 자동 탐색한 한글 폰트를 씁니다(없으면 `--font-file`).
- AI 기능은 선택 패키지입니다. 누끼는 `rembg`, 자동 자막은 `faster-whisper` 가 없으면 안내만 하고,
  브라우저 프리뷰 누끼(MediaPipe CDN)는 네트워크가 막히면 자동 폴백합니다.
- 누끼 마스크 첫 생성은 영상 길이만큼 걸립니다(10fps · 짧은 변 480px). 이후에는 `maskPath` 캐시를 재사용합니다.
- **내장 AI 편집**은 모델이 돌려준 액션 목록 **안에서만** 움직입니다(임의 코드 실행 없음). 범위 밖 인덱스·값은
  경고를 남기고 건너뛰거나 잘라 넣으므로, 잘못 적용해도 `Ctrl+Z` 한 번이면 편집 전으로 돌아갑니다.
  자유 서술은 모델 품질에 달려 있고, Anthropic 처럼 CORS 를 막는 제공자는 **엔진 `/ai/chat` 프록시**가 필요합니다.
- API 키는 브라우저 `localStorage` 에 저장됩니다 — 공용 컴퓨터에서는 `설정 지우기` 로 지우세요.

---

## 11. Suno MCP 연동 — AI 음악 만들기

오디오 시트의 **AI 음악 (Suno)** 또는 트랙 추가 메뉴의 **Suno로 음악 만들기**를 누르면,
분위기·장르·BPM·가사를 적어 **공식 Suno MCP**(`https://api.suno.com/mcp`)로 곡을 만들고
완성된 오디오를 **IndexedDB 보관함 + 타임라인 `A1`(BGM)/`A2`(오디오 트랙)** 에 자동으로 넣습니다.
Suno 계정으로 로그인(OAuth 2.0 PKCE)만 하면 되고 API 키는 필요 없습니다.
**생성할 때마다 연결된 Suno 계정의 크레딧이 사용됩니다.**

### 구조

```
web/js/suno.js ── 같은 오리진? ─┬─ 예: functions/suno/[[path]].js   (Cloudflare Pages · 엔진 불필요)
   (패널·폴링·삽입)               └─ 아니오: 연결된 엔진 /suno/*      (local/server.py · TX2 · 서버는 server.js 프록시)
                                        │
                                        ├─ OAuth 2.0 PKCE(S256) : discover → 동적 등록 → authorize → token → refresh
                                        └─ Streamable HTTP MCP   : initialize → tools/list → tools/call(audio-create → audio-wait)
```

| 파일 | 역할 |
|---|---|
| `web/js/suno.js` | 연결 상태, OAuth 팝업, 생성 폼, 4초 폴링, 오디오 다운로드 → `SE.library.add` → `insertSunoAudio(A1/A2)` |
| `local/suno_mcp.py` | Python 표준 라이브러리만으로 OAuth PKCE + Streamable HTTP(JSON·SSE) 클라이언트, 토큰 저장, 오디오 캐시 |
| `local/server.py` | `/suno/*` 라우트 (로그인·상태·도구·생성·폴링·오디오) |
| `server.js` | `/suno`, `/suno/*` 를 엔진으로 프록시(렌더 가드 적용) |
| `functions/suno/[[path]].js` | Cloudflare Pages Function — 같은 라우트를 Web Crypto + 암호화 쿠키로 구현 |
| `local/setup-tx2.sh` | TX2 설치 시 `suno_mcp.py` 도 함께 내려받음 |

### 로컬/TX2 엔진에서 쓰기

```bash
cd shorts-editor
python3 local/server.py            # 127.0.0.1:4789 — /suno/* 포함
# 편집기: http://127.0.0.1:4789/app/  (또는 GitHub Pages 에서 ?engine=http://127.0.0.1:4789)
```

- 로그인 토큰은 **`~/.xynx/suno-auth.json`**(0600)에만 저장합니다(브라우저로 내보내지 않음).
  다른 곳에 두려면 `XYNX_SUNO_HOME=/path` 를 지정합니다.
- GitHub Pages 의 편집기에서 127.0.0.1 엔진을 부르려면 엔진을
  `XYNX_ALLOWED_ORIGINS=https://<아이디>.github.io python3 local/server.py` 처럼 켭니다.
- 콜백 주소는 **요청이 도착한 엔진 오리진**(`http://127.0.0.1:4789/suno/auth/callback`,
  TX2 는 `https://<호스트>/suno/auth/callback`)으로 자동 등록되고, 콜백 페이지가
  편집기 오리진으로 결과를 `postMessage` 한 뒤 스스로 닫힙니다.
- 툴 이름은 Suno 가 공개하지 않으므로 `tools/list` 결과에서 **`audio-create` / `audio-wait`
  / `audio-retrieve` / `audio-download`** 후보(하이픈·밑줄 무관)를 골라 쓰고, 입력 스키마의
  속성 이름(`prompt`·`tags`·`lyrics`·`title`·`make_instrumental` 등)에 맞춰 인자를 만듭니다.

### Cloudflare Pages 로 배포 (엔진 없이)

Cloudflare Pages 는 **출력 디렉터리 `web`** + 저장소 루트의 **`functions/`** 를 그대로 배포합니다.
빌드 명령은 필요 없습니다(정적 파일).

1. Cloudflare Dashboard → **Workers & Pages → Create → Pages → Connect to Git** → 이 저장소 선택
2. **Build command**: (비움) · **Build output directory**: `web`
3. **Settings → Environment variables** 에 `SUNO_COOKIE_SECRET` 추가
   — 32자 이상 임의 문자열(쿠키 AES-GCM 키). 없으면 `/suno/status` 가 안내만 돌려줍니다.
   (선택) `SUNO_CLIENT_ID` — 이미 등록한 OAuth 클라이언트가 있으면 고정. 없으면 RFC 7591 동적 등록을 씁니다.
4. 배포 후 `https://<프로젝트>.pages.dev/` 에서 **오디오 → Suno** 로 로그인·생성

- 게시되는 편집기 URL 은 `https://<프로젝트>.pages.dev/` 이고, `/suno/*` 는 같은 오리진의 Pages Function 이 처리합니다.
  `web/js/suno.js` 는 **엔진이 없고 호스트가 `*.pages.dev`/`*.workers.dev`/커스텀 도메인**이면
  same-origin `/suno/*` 를 쓰고, **GitHub Pages**(`*.github.io`) 에서는 404 를 만들지 않도록 시도하지 않고 안내만 보여 줍니다.
  커스텀 도메인에서 Pages Functions 를 끄고 싶으면 `?suno=off`, 정적 호스트에서 프록시를 강제하려면 `?suno=proxy`.
- 토큰·PKCE verifier·클라이언트 ID 는 **AES-GCM 암호화 + `HttpOnly; Secure; SameSite=Lax` 쿠키**
  (`Path=/suno`)에만 있고 서버 저장소(KV/D1)는 쓰지 않습니다. 4KB 를 넘으면 `_1`, `_2` 로 나눠 저장합니다.
- 오디오는 저장하지 않고 `GET /suno/audio?url=…` 로 **Suno CDN 에서 그대로 스트리밍**합니다(허용 호스트 제한).
- **`/index.html → /` 308 리다이렉트**: Pages 는 `/index.html` 을 `/` 로 308 합니다.
  `web/sw.js` 는 프리캐시·폴백에서 `res.redirected` 응답을 본문 복사본으로 저장하고
  `./`·`./index.html` 키를 함께 확인하며, `manifest.webmanifest` 의 `start_url` 은 `./` 입니다.
- **주의**: Suno MCP 는 **계정 OAuth 만** 지원합니다(서비스 계정·API 키 없음). 상시 무인 파이프라인이 아니라
  사람이 한 번 로그인해 두는 방식이고, 만료되면 `refresh_token` 으로 자동 갱신합니다.
  곡의 상업적 이용 범위는 Suno 요금제 약관을 따릅니다.
- **노출 범위**: 엔진은 기본이 `127.0.0.1` 바인딩이고, `server.js` 는 `/suno/*` 에 렌더 가드(같은 오리진·허용 Host)를
  겁니다. `server.py --host 0.0.0.0` 처럼 직접 열 때는 `/render`·`/ai/chat` 과 같은 노출이 되므로
  `XYNX_ALLOWED_ORIGINS`/`XYNX_ALLOWED_HOSTS` 로 좁히세요. Pages Function 은 `SameSite=Lax` 쿠키라
  교차 사이트 POST 에 토큰이 실리지 않습니다.

### 엔드포인트 (`/suno/*` — 엔진과 Pages Function 동일)

| 메서드 · 경로 | 설명 |
|---|---|
| `GET /suno/status?deep=1` | 연결 상태(connected·만료·스코프·clientId 마스킹). `deep=1` 이면 `tools/list` 까지 확인 |
| `POST /suno/auth/start` | `{origin}`(편집기) → `{authUrl, state, redirectUri, clientId}` + PKCE 쿠키 |
| `GET /suno/auth/callback` | `code`·`state` → 토큰 교환 → 결과를 `postMessage` 하는 HTML |
| `POST /suno/auth/logout` | 토큰 폐기(가능하면) + 로컬/쿠키 삭제 |
| `GET /suno/tools` | `tools/list` 결과와 생성/대기 툴 이름 |
| `POST /suno/generate` | `{prompt, style, lyrics, title, instrumental, bpm, duration}` → `{ids, clips}` |
| `GET /suno/generate?ids=a,b` | 클립 상태·`audioUrl`·`done` |
| `POST /suno/fetch` | (엔진) 완성 오디오를 로컬 캐시로 내려받기 → `/suno/audio/<id>` |
| `GET /suno/audio/<id>` · `?url=` | 오디오 스트리밍(엔진 캐시 / CDN 프록시) |

### 검증

```bash
python3 tests/test_suno_mcp.py             # 모의 Suno 로 OAuth PKCE · SSE · /suno/* 전 구간 (62 체크)
python3 tests/test_cloudflare_functions.py # Pages Function — Mock Request/Env + 실제 V8 실행 (40 체크)
python3 tests/e2e_web.py                   # Suno 패널 · A1/A2 자동 삽입 · 엔진 미연결 안내 · 390px
```

---

## 12. 용어 해설 — 자주 나오는 말 (XynxWebEditor 판)

처음엔 낯선 말도 **비유 하나**로 잡아 두면 편집기에서 무슨 일이 일어나는지 바로 보입니다.
아래는 이 앱에서 실제로 쓰는 뜻으로만 적었습니다.

| 용어 | 한 줄 뜻 | 비유로 기억하기 |
|---|---|---|
| **오클루전 컬링**<br>Occlusion Culling | 화면에 **안 보이는 것**은 그리지도, 디코딩하지도 않고 건너뛰는 최적화. 여기서는 위 V2 레이어가 화면을 **완전히 불투명하게 덮으면** 그 아래 V1·하위 레이어를 쉬게 한다 | 벽 뒤에 있는 물건은 카메라에 안 잡히니 **조명도 안 켜는** 것. "가려진 건 일 안 시키기" |
| **덮는 레이어 · 알파(불투명도)** | 레이어가 아래를 가리는 정도. `opacity 1` + 페이드 없음 + 화면 꽉 참 = 알파 1(완전 불투명). 반투명·페이드 중·모서리 둥글기·크로마키·누끼는 **가장자리가 비쳐** 덮는 것으로 치지 않는다 | 유리 vs 벽. **벽**만 뒤를 완전히 가린다 |
| **디코더 (decoder)** | `<video>` 가 압축된 영상(H.264 등)을 **그릴 수 있는 그림**으로 풀어 주는 부품. 한 번에 여러 개를 돌리면 발열·메모리가 급증한다 | 요리사. 주문(클립)마다 요리사를 새로 부르면 주방이 터진다 — **필요한 요리사만** 부른다 |
| **readyState** | 그 `<video>` 가 지금 그릴 준비가 얼마나 됐는지(0 없음 ~ 4 충분). `>=2` 면 한 프레임을 그릴 수 있다 | 택배 상태. **배송 준비 완료(2)** 여야 꺼내 쓸 수 있다 |
| **프리롤 (Preroll)** | 다음 클립이 시작되기 **전에** 미리 슬롯을 잡고 시작 시점으로 시크해 디코딩을 데워 두는 것(3초 → 1.6초 → 0.18초 3단계) | 릴레이 경주에서 **달리면서 바통 받기**. 서 있는 채로 받으면 끊긴다 |
| **홀드 프레임 (Hold Frame)** | 다음 `<video>` 가 아직 준비 안 됐을 때 검정·깨진 화면 대신 **직전에 정상으로 그린 한 장**을 붙잡아 보여 주는 것 | 말하다 숨이 찰 때 **직전 단어를 살짝 늘여** 끊김 없이 잇기 |
| **마이크로 페이드 (Micro-fade)** | 볼륨을 0↔1로 **딱 끊지 않고 10ms 동안** 부드럽게 오르내려 '틱/팝' 소리를 없애는 것 | 문을 **천천히 닫으면** 소리가 안 난다. 쾅 닫으면 '탁' |
| **크로스페이드 (Crossfade)** | 두 소리를 겹쳐 **하나는 줄이고 하나는 키우며** 넘기는 전환. 영상 쪽은 dissolve/fade 와 같은 곡선 | 두 사람이 겹쳐 말하다 **한 명씩 목소리를 바꾸는** 것 |
| **AudioBuffer** | 오디오 파일 전체를 메모리에 **숫자 배열로 풀어 둔 것**. 요소(`<video>`/`<audio>`)를 거치지 않고 직접 재생·볼륨 조절할 수 있다 | 악보를 **미리 다 펼쳐 놓은 것**. 페이지를 넘기며 찾을 필요가 없다 |
| **GainNode** | WebAudio 에서 소리 크기를 곱하는 **볼륨 손잡이**. 페이드 인/아웃은 이 손잡이를 매 프레임 돌려 만든다 | 수도꼭지. **틀어 두는 양**을 조절하면 소리가 서서히 커진다 |
| **AudioContext** | WebAudio 의 작업 공간. **suspended** 면 소리가 안 나므로 사용자 제스처(터치·클릭) 안에서 `resume()` 해야 한다(iOS 정책) | 악기 전원. **손으로 스위치를 눌러야** 켜진다. 자동으로는 안 켜 준다 |
| **muted vs volume** | `muted` 는 **소리 낼 의도**(켜다/끄다), `volume` 은 **크기**. iOS 는 `volume` 이 읽기 전용(항상 1.0)이라 페이드를 요소 볼륨으로 못 만든다 → 페이드·볼륨<1 이 걸린 오디오 트랙과 BGM 은 GainNode 로 만든다(v53 — v52 부터 V1·V2 클립은 요소 경로, 소리가 끊기지 않는 쪽을 택함) | 스위치(`muted`)와 다이얼(`volume`). 아이폰은 **다이얼이 고장 나 있어서** 따로 볼륨 장치(GainNode)를 단다 |
| **마스터 클록 (Master Clock)** | 모든 클립·자막·BGM 이 같은 시계(`requestAnimationFrame` + `performance.now()`)를 보며 재생되는 기준 시간 | 지휘자. **한 사람 박자**에 모두 맞춰야 합주가 안 어긋난다 |
| **스크럽 (Scrub)** | 재생 바를 좌우로 끌며 **원하는 지점을 훑어보는** 것 | LP 판을 손으로 **앞뒤로 돌려** 소리를 찾는 것 |
| **드리프트 (Drift)** | 시계는 흐르는데 요소가 그만큼 못 따라가 **시간이 벌어지는** 정도. 0.22초 넘으면 `currentTime` 을 다시 맞춘다 | 줄넘기에서 **발이 줄에 점점 뒤처지는** 것 — 한 번 맞춰 준다 |
| **프레임 드롭 / jank** | 한 프레임을 16.7ms(60fps) 안에 못 그려 **덜컥거리는** 현상 | 만화를 **한 장씩 빠뜨리고** 넘기는 느낌 |
| **키프레임 (Keyframe)** | 시간 위 두 점(예: 0초 확대 1배, 2초 확대 2배)을 찍고 **그 사이를 자동 보간**하는 것 | 지도에 **두 지점만 찍으면** 그 사이 길을 그려 주는 것 |
| **MediaRecorder vs FFmpeg 렌더** | **브라우저 내보내기**는 화면을 실시간 녹화(빠르지만 길이만큼 걸림), **FFmpeg 렌더**는 편집 내역만 엔진에 보내 고화질로 다시 그림 | **화면 녹화** vs **원본으로 다시 인화**. 후자가 화질이 좋다 |
| **PWA · 서비스 워커 셸 (SW)** | 홈 화면에 설치되는 웹앱과, 그 앱의 파일을 기기에 캐시해 두는 일꾼. 캐시 이름 `xynx-studio-shell-v56` 이 바뀌면 새 버전이 적용된다 | **비상식량 창고**. 한 번 채워 두면 인터넷 없이도 연다 |

### 이 앱에서는 어디에 있나

| 용어 | 파일 · 함수 |
|---|---|
| 오클루전 컬링 | `web/js/render-core.js` — `layerOpaqueCover()` · `opaqueCoverIndex()` · `occlusionAt()` / `web/js/player.js` `sync()` 의 `v1Covered`·`coveredItems` |
| 덮는 조건(알파·크롭·마스크) | `render-core.js` `layerOpaqueCover()` + `clipMotion()`·`fadeAlpha()`·`layerRectOf()` |
| 홀드 프레임 | `render-core.js` `captureHold()` · `drawHold()` · `resetHold()` |
| 프리롤 | `player.js` `_prerollNext()` · `prerollState()` · 상수 `PREROLL_WINDOW`·`PREROLL_SEEK`·`PREROLL_WARM` |
| 마이크로 페이드 | `player.js` `fadeFactor()` · `MICRO_FADE` |
| 크로스페이드 | `render-core.js` `drawTransitionFrame()` · `player.js` `gains()` |
| AudioBuffer · GainNode | `web/js/audio.js` `TrackMixer`(A2~, 페이드가 걸린 아이템만) · `ensureRunning()` — BGM(A1)은 v56 부터 `<audio>` 요소, V1·V2 클립은 `<video>` 요소가 직접 낸다 |
| muted vs volume | `player.js` `_setGain()` · `_audible()` / `audio.js` `setElementGain()` · `TrackMixer._needsBuffer()` |
| 마스터 클록 | `player.js` `_loop()` · `play()` · `seek()` |
| 드리프트 보정 | `player.js` `_apply()` (0.22초 / 0.05초) · `audio.js` `_syncBuffer()` (0.25초) |
| 보간 품질 | `render-core.js` `setSmoothing()` · `smoothingQuality()` — 재생 `low`, 일시정지·내보내기 `high` |
| 키프레임 | `state.js` `keyframeAt()` · `render-core.js` `clipMotion()` |
| 내보내기 경로 | `web/js/export.js` `exportBrowser()` — `player.setBufferPath(false)` · `setOcclusionCull(false)` |
| SW 셸 캐시 | `web/sw.js` `CACHE_NAME` · `SHELL` |
