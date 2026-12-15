/* ============================================================
   sw.js — XynxWebEditor 서비스 워커
   전략
     · 정적 셸(HTML·CSS·JS·아이콘·매니페스트): Network-First
       → 새 배포가 있으면 항상 최신 파일을 쓰고(즉시 반영), 네트워크가 없으면 캐시로 폴백
     · 외부 API(/health · /render 등 렌더 엔진) 및 다른 오리진: 가로채지 않고 그대로 통과
       → 영상 업로드·진행률 폴링·다운로드가 캐시에 끼어들지 않는다
     · GET 이외(POST 등), Range 요청(영상 시킹), chrome-extension 등: 통과
   ============================================================ */
'use strict';

/* v66 (2026-12-05): ① 분리 전 비디오 클립의 페이드 인/아웃이 iOS 프리뷰에서 안 먹던 문제
     ② 오디오 트랙 안에서 블록끼리 디졸브(크로스페이드)로 이어 붙이는 기능.
     · js/player.js — _wantClipVoice 에 fadeIn/fadeOut > 0 조건 추가. iOS Safari 의 <video>.volume 은
       읽기 전용(1.0)이라 요소 경로에서는 페이드가 아예 안 먹었다 → WebAudio 버퍼 목소리
       (AudioBufferSourceNode → GainNode)로 낸다. 이미지·프리즈·역재생·내보내기는 요소 경로 그대로.
     · js/audio.js ClipVoiceMixer.syncAll — gain 0 인 페이드 인 시작에도 의도(intent)가 있으면 보이스를
       0 에서 걸어 두고 setTargetAtTime 으로 올린다(그 프레임에 <video> 가 풀볼륨으로 새지 않게).
       드리프트 재시크 임계치 0.25 → 0.65초.
     · js/audio.js TrackMixer — 디졸브가 걸린 오디오 블록(앞·뒤 모두)은 AudioBuffer+GainNode 경로.
       블록 앞·뒤 원본 여유(head/tail)를 읽어 cos/sin 등출력으로 섞고, 꼬리 판정(_inTail)도 예외.
       내보내기는 setMixControlled 로 요소 volume 1 (곡선은 믹서 GainNode 한 곳에서만).
     · js/state.js — normalizeAudioItem.transition({type:'none'|'dissolve', duration:0.1~3.0}),
       audioDissolveBoundary/Pair/Gain, audioDissolveNeighbors, activeAudioItems 가 크로스페이드 창에서
       두 블록을 함께 돌려주고 dissolve.gain·sourceOpts 를 붙인다. audioItemJSON 에 저장(복제·undo 포함).
     · js/timeline.js · js/ui.js · js/context-menu.js · css/style.css — 오디오 블록 경계에 ⋈ 버튼과
       크로스페이드 시각 표시(X자 밴드). ⋈ 를 누르면 오디오 디졸브 시트(꺼짐/켜짐·길이 0.2~3.0초),
       블록 인스펙터와 우클릭 메뉴에서도 같은 설정. 블록 드래그·트림과 충돌하지 않게 버튼은 경계 중앙의 작은 원.
     · local/render.py — 같은 규칙으로 atrim 을 여유만큼 늘리고 adelay 를 앞당긴 뒤
       volume eval=frame 으로 cos/sin 곡선(프리뷰와 동일) 을 곱한다. 여유가 없으면 경계 앞/뒤 페이드.
     · tests: audio-dissolve.test.js 9 · clip-fade-voice.test.js 5 · v66_audio_dissolve_render_check.py 10
   v65 (2026-12-05): 사용자 제보 — 비디오에서 오디오를 분리한 뒤 왼쪽 핸들을 앞으로 늘리면 소리가 튐.
     · js/timeline.js — 오디오 블록 앞 핸들의 왼쪽 하한을 '원본에 남은 앞부분'(start − trimStart)으로.
       예전에는 하한이 0 이라 trimStart 가 0 에 묶인 채 start·duration 만 커져 duration > trimEnd−trimStart 가
       됐고, 블록 뒷부분이 원본 구간을 넘어 소리가 밀리고 꼬리에서 튀었다. 이제 원본 선두까지만 늘어난다
       (앞을 자른 블록은 잘린 만큼만 J 컷으로 늘어남). 다 늘리면 안내 문구에 '· 원본 앞머리까지'.
     · js/audio.js — 원본 구간이 끝난 꼬리에서는 요소·버퍼 보이스를 계속 trimEnd 로 되감지 않고 조용히 멈춘다.
       요소 경로 재생 중 재시크 임계치 0.28 → 0.65초 + 원본별 1.2초 쿨다운(일시정지·진짜 시크는 즉시).
       새 버퍼 보이스는 0 → gain 8ms 마이크로 페이드로 시작해 '툭' 소리를 없었다.
     · tests: audio-trim-left-limit.test.js · audio-tail-drift.test.js
   v64 (2026-12-05): V1 자유 배치(빈 공간) · 마우스 우클릭 컨텍스트 메뉴 · 레이어 순 트랙 배치 · 자석 붙이기.
     · js/state.js — V1 클립마다 타임라인 자리(tlStart). 길이 조절·제자리 삭제 뒤에도 뒤 클립·자막·오디오는
       제자리(빈 공간). 예전 저장본은 읽을 때 순차 누적으로 마이그레이션. v1Gaps/normalizeClipLayout/
       rippleDeleteClip/closeAllGaps/setMagnet, mapOutputTime 은 갭 구간을 gap:true(클립 없음)로 준다.
       전환은 두 클립이 맞붙어 있을 때(gap < 0.01s)만 — 갭이 끼면 표시·적용하지 않는다.
     · js/render-core.js · js/player.js — 갭은 검정 화면 + 무음(활성 <video> 정지, 다음 클립은 프리롤).
     · local/render.py — 클립 묶음 사이에 color=black + anullsrc 세그먼트를 끼워 concat. timeline_duration 은
       마지막 클립 끝. 전환 그룹은 갭에서 끊긴다.
     · js/timeline.js — V1 클립을 좌우로 끌어 자유 배치(겹치면 뒤 클립을 밀어냄) · 앞 핸들은 끝 고정/뒤 핸들은
       시작 고정 · 빈 공간(.tl-gap) 표시 · 타임라인 트랙 순서를 화면 위계대로(자막 → PIP → V2 → V1 → 오디오 → SFX).
     · js/context-menu.js + js/ui.js — 타임라인 마우스 우클릭 메뉴(분할·복제·복사/붙여넣기·음소거·오디오 분리·
       앞 빈 공간 붙이기·빈 공간 모두 당기기·삭제(빈 공간 유지)·리플 삭제·디졸브 0.5초·편집 시트). 모두 Undo.
     · index.html — 타임라인 툴바 「자동 붙임」(자석 붙이기) 토글, 기본 OFF(자유 배치). 켜면 모든 편집 경로에서
       commit 이 빈틈을 닫는다(project.magnet 으로 저장).
     · tests: v64-layout.test.js 19 · v64_gap_render_check.py 13(실제 FFmpeg) · editor_v64_check.py 46(실제 Chromium).
   v63 (2026-12-05): 모션 그래픽 카드(오프닝 타이틀·핵심 문구·CTA·하단 카드·단색 카드)와
     Motion.md 내보내기/적용. 카드 텍스트가 프리뷰·FFmpeg 에서 같게 나오도록 Pretendard 를
     앱이 직접 싣는다(web/fonts). 카드 프레임은 FFmpeg 렌더가 local/motion.py 로 만든다.
   v62 (2026-12-05): 사용자 제보 2건 — ①커팅한 경계에 디졸브를 넣으면 화면이 튀고 길이가 줄어들던 문제
     ②볼륨을 100% 넘게 올려도 프리뷰에서 소리가 커지지 않던 문제.
     · js/state.js — 타임라인이 전환 길이 td 만큼 다음 클립을 앞으로 당기지 않는다(길이 = Σ 클립 길이 고정).
       전환은 경계(boundary = 앞 클립 outEnd) 양쪽 td/2 에 걸쳐 놓이고, mapOutputTime 이 나가는/들어오는
       클립의 소스 시각을 따로 준다(여유 핸들 확장 재생, 소스 끝/선두에서는 첫·끝 프레임 홀드).
       커팅한 경계(같은 원본·같은 구도)는 양쪽이 같은 소스 시각을 가리키므로 한 <video> 를 이어 써
       전환이 화면·소리를 건드리지 않는다(identityBoundary).
     · js/render-core.js · js/player.js — 전환은 from/to 두 클립을 각자의 소스 시각으로 그려 progress 만큼 섞고,
       오디오는 같은 원본 경계면 경계에서 정확히 바톤 터치(에코 없음), 다른 클립이면 등출력(cos/sin) 크로스페이드.
       클립 끝의 10ms 마이크로 페이드가 크로스페이드 한가운데를 뚝 끊던 것도 전환 중에는 끕니다.
     · local/render.py — timeline_duration = Σ 클립 길이. 전환이 있는 경계는 앞 클립을 td/2 뒤로, 뒤 클립을
       td/2 앞으로 트림 확장(소스 밖은 tpad=clone)하고 xfade offset = 누적길이 − td/2 → 출력 길이가 프리뷰와
       정확히 같다. 오디오는 acrossfade tri(같은 원본)·qsin(다른 클립). 같은 그림 경계는 concat.
       키프레임·페이드 식은 확장된 시간축(pad_in)만큼 옮겨서 건다.
     · js/audio.js · js/player.js — 비디오 클립 볼륨 100% 초과(최대 300%)·음성 보정(speech)은 <video>.volume
       (상한 1.0)으로 낼 수 없어 프리뷰에서 아무 변화가 없었다. 그런 클립만 원본 오디오를 디코딩해
       AudioBufferSourceNode → GainNode 로 내고(+speech 는 highpass 90Hz·컴프레서) <video> 는 무음으로 둔다
       (ClipVoiceMixer). createMediaElementSource 는 쓰지 않는다(iOS Safari 버벅임·무음). 모든 클립을 디코딩하지
       않는다 — 볼륨 100% 초과·음성 보정 클립만, 180초 이하만. 내보내기(요소 탭)는 종전대로 요소 경로.
     · tests: v62_transition_render_check.py(10초 원본 5초 커팅 + 0.6초 디졸브 → 10.00초 유지·4.7~5.3초
       원본과 동일, 3+3초 디졸브 → 6.00초, 사진 2+2 → 4.00초 50% 블렌딩, 전환 유무와 무관한 자막 위치) ·
       clip-volume.test.js(100% vs 300% GainNode 1.0 vs 3.0·페이드·speech 필터·역재생 제외·내보내기 제외) ·
       render_check.py(전환 길이 기대값을 v62 규칙으로) · seamless-cut·duration-parity·folder-open 테스트 갱신.
   */
/* v61 (2026-12-05): 맥 실사용 제보 4건 + 내보내기 진행/결과 표시.
     · js/ui.js · css/style.css — 데스크톱에서 편집 시트(클립·자막·PIP·효과음·오디오 클립·전환·비율·자막 목록)를
       열면 백드롭의 blur 가 프리뷰를 통째로 흐리게 가리고 클릭까지 막았다. 프리뷰를 보며 조절하는 시트는
       모두 인스펙터(.sheet-layer.inspector, 백드롭 transparent·pointer-events:none)로 두고, 선택이 바뀌면
       그 대상의 시트로 따라간다(클립→클립, 자막→자막…). 내보내기·저장소·원본 연결·Suno·무음 자동 컷만 모달.
     · js/export.js · js/ui-export.js — 내보내기 '저장 위치': File System Access(showDirectoryPicker)로 출력 폴더를
       골라 핸들을 IndexedDB 에 기억하고 완료 시 그 폴더에 직접 쓴다(같은 이름은 '이름 (2)'). '내보낼 때마다
       파일 이름 묻기(showSaveFilePicker)'도 지원. 미지원 브라우저는 다운로드 폴더로, URL 회수 시간을 4초→120초로 늘려
       큰 파일이 시작 전에 끊기는 일을 막는다.
     · js/state.js · js/audio.js · js/sfx.js · js/render-core.js · js/export.js · js/timeline.js · local/render.py —
       오디오 페이드 누락/불일치: BGM 시트에 페이드 인/아웃이 없었고(프리뷰·FFmpeg 에는 반영되지 않았다),
       효과음·자막에는 페이드 필드 자체가 없었다. BGM·효과음·자막에 fadeIn/fadeOut(초)을 추가해 프리뷰(요소 volume·
       GainNode·캔버스 알파)·브라우저 내보내기(믹서 GainNode·SFX 예약)·FFmpeg(afade·ASS \fad)가 같은 곡선을 쓰고,
       타임라인 블록(BGM·효과음 포함)에 페이드 슬로프를 그린다. 저장·복원·분할·복사·복제에 값이 유지된다.
     · js/export.js · js/ui.js · index.html · css — 내보내기 진행을 1) 미디어 준비/전송 2) 렌더링(녹화) 3) 파일 저장
       단계로 나눠 단계마다 자기 바를 쓰고 전체 바는 단조 증가(해시가 파일마다 0%로 돌아가던 꿀렁임 제거).
       원격 엔진 폴링·결과 다운로드·청크 업로드에 짧은 재시도(네트워크/408/5xx, 최대 5회)와 단계·HTTP 상태를 담은 오류.
       완료·실패해도 모달을 자동으로 닫지 않고(예전: 1.1초 뒤 자동 종료) 결과 배지에 저장 경로/오류 원인을 보여 주며
       [다시 저장][다른 폴더에 저장][닫기]를 제공한다. 원격 TX2 가 60%대에서 말없이 꺼지던 문제의 원인 표시.
     · js/state.js · js/player.js · js/audio.js · index.html·js/ui.js · local/render.py — 영상 트랙 음소거·솔로가
       최종 출력에도 그대로: `_track_flags` 의 audible 하나로 V1·V2 레이어·오디오 블록을 모두 판단하고(비디오 트랙
       솔로도 다른 영상 트랙을 끈다 — 프리뷰 videoTrackGain 과 같은 규칙), 클립/레이어 단위 음소거(clip.muted)도 유지.
     · js/render-core.js — 디졸브가 실제로 겹쳐 보이게: drawClipFrame 이 호출자의 globalAlpha(전환 진행률)를 덮어쓰던
       버그를 '곱하기'로 고쳤다(프리뷰·브라우저 내보내기·FFmpeg 공통). local/render.py 는 xfade 의 dissolve 대신
       'fade'(선형 크로스페이드)로 걸고 입력 timebase 를 AVTB 로 맞춰 전환 구간 블렌딩이 프레임마다 튀지 않게 했다.
       결과 길이는 프리뷰·타임라인·FFmpeg 모두 (겹침 모델) 정확히 같다.
     · local/render.py — HDR→SDR: 아이폰 HLG/PQ·bt2020·10bit 클립을 클립별로 zscale+tonemap(없으면 colorspace,
       그다음 format)으로 bt709 yuv420p 로 맞추고 결과에 bt709 태그를 붙인다(섞인 프로젝트에서 특정 클립만 붉어지던 문제).
     · 볼륨 300% · 음성 보정: 클립·오디오 클립 볼륨 상한을 300%(+9.5dB)로 올리고(프리뷰 GainNode·브라우저 믹서·
       FFmpeg volume 모두 3.0), 음성 프리셋에 '음성 보정'(highpass+afftdn+dynaudnorm+acompressor)을 추가했다.
     · tests: state-fade.test.js · export-progress.test.js · editor_v61_check.py(실제 브라우저: 인스펙터 비블러·
       선택 따라가기, 출력 폴더 선택 UI·저장, BGM/효과음/자막 페이드 UI·프리뷰 픽셀, 단계 진행 단조성,
       성공/실패 모달 유지·다시 저장, 디졸브 50% 블렌딩·길이, 볼륨 300%·음성 보정) · render_check.py(v61 페이드·
       영상 트랙 음소거/솔로 RMS·디졸브 실측·HDR 색·볼륨/음성) · v61_fade_render_check.py · v61_export_live_check.py.
   */
/* v60 (2026-12-05): 사용자 맥(데스크톱) 제보 2건 + 타임라인 스크롤 따라가기 2건.
     · js/timeline.js — 오디오·자막·효과음·BGM·PIP 블록을 마우스로 클릭하면 app.selection 만 바뀌고
       타임라인을 다시 그리지 않아 이전 블록의 .sel 이 그대로 남았다(오디오 B 를 눌러도 A 가 선택된
       것처럼 보이고, .sel 이 없으니 두 번째 클릭도 시트를 열지 못했다). 클릭만 한 모든 종류를 다시 그린다.
     · js/ui.js · css/style.css — 데스크톱에서 오디오 클립 시트는 오른쪽 사이드 패널인데 백드롭이 화면
       전체를 덮어 클릭을 삼켰다 → 시트를 연 채 타임라인의 다른 클립을 누르면 '시트만 닫히고' 선택은
       그대로였다. 데스크톱은 인스펙터 시트(.sheet-layer.inspector)로 뒤쪽 타임라인·툴바를 가리지 않고,
       선택이 바뀌면 시트 내용도 그 클립을 따라간다(다른 종류를 고르면 닫힌다). 폰은 종전 모달 그대로.
     · js/shortcuts.js · js/ui.js — Ctrl/Cmd+S 가 매핑에 없어 preventDefault 가 걸리지 않아 브라우저의
       '웹페이지 저장(HTML)' 창이 떴다. 이제 프로젝트 저장(기기 IndexedDB 즉시 저장 + 토스트)이고,
       입력칸에 포커스가 있어도 브라우저 저장 창은 어디서든 막는다. 단축키 도움말에 Ctrl+S 표기.
     · js/timeline.js · js/ui.js — 플레이헤드가 화면 밖이면 타임라인 가로 스크롤이 따라간다
       (ensurePlayheadVisible). ↑/↓ 편집점 이동·Home/End·프레임 이동, 그리고 삭제 뒤(플레이헤드가
       옮겨 갔거나 보이는 구간이 비었을 때)에만 움직여 사용자가 맞춘 스크롤은 건드리지 않는다.
     · js/state.js · render-core.js · export(캔버스) · local/render.py — 화면 회전(rotation, -180~+180도).
       클립(V1)·레이어(V2)·PIP 를 프레임/상자 중심으로 돌려 프리뷰·브라우저 내보내기·FFmpeg 가 같은 각도로
       나간다(FFmpeg 는 rotate=...:ow=iw:oh=ih, 레이어·PIP 는 투명 모서리). 저장·복원·분할·복사·복제 유지.
     · js/ui.js · css/style.css · index.html — 클립·레이어 시트와 PIP 시트에 ↺/↻ 90°·기울임 슬라이더·
       숫자 입력·0° 초기화, 프리뷰 선택 박스 위에 회전 손잡이(마우스·터치 드래그, 0/±90/180° 스냅,
       각도 토스트). 손잡이가 화면 밖으로 나가면 박스 안쪽으로 들인다.
     · tests: shortcuts.test.js(1) · rotation.test.js(7 — 정규화·JSON 왕복·분할·복사·clipMotion) ·
       rotation_check.py(FFmpeg 실제 픽셀: 방향·정규화·레이어·PIP) · editor_v60_check.py(실제 브라우저 —
       오디오 선택·시트 내용 전환, Cmd+S 기본 동작 차단·저장소 기록·새로고침 복원, ↑/↓·End 편집점 스크롤,
       삭제 후 따라가기, 시트 90°·기울임·프리뷰 손잡이와 캔버스 픽셀, 폰 모달·폰 손가락 회전).
   */
   /* v59 (2026-12-05): 사용자 맥(데스크톱) 사용 중 제보 4건 — 프리뷰 해상도 · 로컬 엔진 · 하단 툴바 · 단축키.
     · js/ui.js — 프리뷰 백업 버퍼 최대 폭: 폰은 540 그대로, 데스크톱은 1280 까지(출력 해상도를 넘지 않음).
       큰 화면에서 540px 로 묶여 흐리게 보이던 프리뷰가 1080p급으로 선명해진다(isMobileDevice 로 판별).
     · js/export.js — 데스크톱 auto 엔진은 예전에 외부 주소를 저장한 사용자도 항상 로컬(127.0.0.1:4789 →
       저장한 로컬 주소)을 1순위로 프로브하고, 로컬이 안 될 때만(폴백 켜짐) 외부 서버로 간다.
     · css/style.css · js/pwa.js — 타임라인 독이 기본 5레인 높이로 고정돼 있어 V2 를 더하면 레인이 잘리고,
       맥 「독에 추가」 웹앱(standalone)에서 screen.height 로 앱 높이를 부풀리면 페이지가 창보다 커져
       하단 컨텍스트 툴바가 화면 밖으로 밀리던 문제. 독은 내용만큼 자라고(상한 min(46vh,360px)) 넘치면
       타임라인이 세로 스크롤하며, 데스크톱은 창 높이를 넘지 않는다 → 툴바가 항상 보인다.
     · js/shortcuts.js · js/ui.js — 체크박스(안전영역)·슬라이더(타임라인 줌)에 포커스가 남으면 모든 단축키가
       막히고 스페이스가 그 토글을 켜고 끄던 버그. <input> 은 글자 입력 타입일 때만 타이핑으로 보고,
       keyup 스페이스 가드와 포커스 정리로 버튼 재활성화도 막는다.
     · tests: shortcuts.test.js(2) · engine-modes.test.js(3) · editor_v59_check.py(실제 브라우저 레이아웃·해상도·
       키보드 실측).
   v58 (2026-12-05): 사용자 제보 "페이드 들어간 오디오가 소리가 안 나" 수정 — 무음 경로 제거.
     · js/audio.js — TrackMixer._syncBuffer 의 반환값을 '보이스가 실제로 소리를 내고 있을 때만 true'
       로 좁혔다. v57 까지는 보이스를 걸지 못했거나(start 예외) 원본 버퍼가 짧거나 이미 끝난 보이스도
       true 로 돌려주었고, sync() 가 그 true 를 믿고 요소(_silenceElement)를 음소거해 **페이드 아이템만
       통째로 무음**이 됐다. 이제 버퍼가 못 내는 프레임은 요소 경로가 소리를 낸다(페이드가 둔해질지언정
       무음이 되지는 않는다).
     · js/audio.js — 버퍼가 아이템 구간을 덮지 못하면(짧은 오디오 트랙·잘린 원본·메타데이터가 더 긴
       영상) 그 원본은 처음부터 요소 경로로 통일한다(공용 요소를 세워 다른 블록 소리까지 죽이지 않게).
       보이스의 onended·버퍼 끝을 확인해 '끝난 보이스를 재생 중으로 믿는' 일도 없앴다. 일시정지 중에는
       보이스를 들고 있지 않아 다음 재생이 요소 경로를 막지 않는다.
     · js/audio.js — 디코딩 일시 실패(모바일 AudioContext 개수 한도·탭 전환)는 8초 뒤 한 번 더 시도하고,
       디코딩 전용 AudioContext 는 하나를 돌려 쓴다(페이드 트랙이 여러 개여도 컨텍스트는 두 개).
     · js/audio.js — TrackMixer.state() 진단(아이템별 버퍼/보이스/요소 상태) 추가.
     · tests: audio-fade-silence.test.js(8) · editor_v58_check.py(단계별 실제 브라우저 RMS 실측).
   v57 (2026-12-04): 사용자가 직접 보고한 5가지 수정 — V2·분리 오디오 작업 손맛.
     · js/ui.js — addTrackMediaFiles: 여러 파일을 고르면 시작 위치가 루프 밖에서 한 번만 잡혀
       모든 파일이 같은 자리에 겹쳐 들어갔다 → 고른 순서대로 앞 블록 끝에서 이어 붙인다.
     · js/ui.js — splitAtPlayhead: 선택(app.selection)을 보지 않고 늘 V1 을 잘랐다 → 선택한
       V2 블록·분리 오디오·자막을 먼저 자르고, 플레이백이 그 블록 밖이면 V1 을 대신 자르지 않고 안내한다.
     · js/ui.js — splitItemAtTime: aitem 을 selectedAudioItem() 으로만 찾아 razor·버튼 경로에서
       엉뚱한 블록을 자르거나 못 찾던 것을 id 로 찾게 고치고, 분할 뒤 맥락 '삭제' 노출·즉시 저장 추가.
     · js/timeline.js — 분리 오디오 이동은 시작점만, trim-l/trim-r 은 전혀 스냅이 없었다 →
       이동은 양끝(시작·끝) 중 가까운 경계, 다듬기는 그 손잡이 끝이 V1·V2 경계·플레이백에 붙는다.
       손가락 터치는 스냅 반경을 13px 로 넓히고 스냅 선을 그대로 보여 준다.
     · js/ui.js · js/ui-import.js — 고르지 않은 클립이 끼어들던 길을 막았다: 같은 선택이 중복
       change·더블탭으로 두 번 들어오면 한 번만, 누락 원본 시트·가져오기 화면 안의 드롭은 그 화면이
       맡고 V1 클립으로 또 들어가지 않게, 샘플 버튼 더블탭은 한 번만, 빈 클립이 여럿일 때는 고른
       영상을 전부 덮지 않고 새 클립으로 넣는다.
   v56 (2026-12-04): iPhone 실기에서 'v55 도 v50 만큼 가볍지 않다(열자마자·스크럽이 버벅)' 수정 — 오디오 경량화.
     · js/audio.js — BgmController 에서 decodeAudioData·AudioBuffer 보이스 경로를 걷어내고 v50 처럼 <audio>
       요소 하나로만 재생한다. BGM 기본 볼륨이 0.35 라 v51~v55 는 프로젝트를 열 때마다 곡 전체(수 분)를
       32bit float 로 디코딩했고 그 CPU·메모리 폭주가 버벅임의 주범이었다. bufferState() 는 호출부 호환
       형태({enabled:false,…})로만 남긴다.
     · js/audio.js — TrackMixer._needsBuffer 에서 '볼륨 < 100%' 조건을 제거. 가져온 오디오의 기본 볼륨이
       0.8 이라 모든 오디오 아이템이 디코딩으로 빠졌다. 이제 **페이드 인/아웃이 걸린 순수 오디오만**
       AudioBuffer + GainNode 로 재생하고, 나머지는 요소로 재생하며 볼륨은 요소 값으로 근사한다.
     · 유지: 플레이헤드 중앙 고정·kickAudio 0회 sync(v55), 계곡 루프 방지(DRIFT_PLAY 0.45s·800ms 쿨다운),
       V2 덮임 시 프리롤 중단, 페이드 아이템의 버퍼 재생(무음 회피).
   v55 (2026-12-04): iPhone 실기에서 'v54 가 v50 보다 훨씬 버벅이고 플레이헤드가 사라졌다' 수정.
     · js/ui.js — kickAudio 가 AudioContext 를 실제로 깨워야 할 때(suspended·interrupted → running,
       또는 자동재생 차단 playBlocked)만 player.sync·requestDraw 를 한 번 돌린다. v54 는 컨텍스트가
       이미 running 인데도 터치·키 입력마다 sync(false)+requestDraw() 를 걸어 타임라인을 만질 때마다
       무거운 동기화가 끼어들었다(버벅임의 직접 원인). 재생 버튼·스크럽·키보드 재생도 wasSuspended
       일 때만 resume 뒤 sync 를 한 번 더 건다.
     · js/player.js — DRIFT_PLAY 0.85 → 0.45초, RESYNC_COOLDOWN_MS 1500 → 800ms. 계곡 루프는
       쿨다운으로 계속 막고, 클립 경계 직후 싱크 응답은 v50(0.22초)에 가깝게 회복.
     · js/timeline.js — 데스크톱→모바일(DOM 이동) 전환 때 남아 있던 인라인 style.left 가 CSS 중앙
       정렬(left:calc(50% …))을 덮어써 플레이헤드가 화면 밖으로 밀려나던 버그 수정. 모드 전환에서
       인라인 left 를 지우고 헤더 폭(--tl-head-w)을 즉시 다시 잰다(offsetWidth 폴백). 중앙 모드에서
       인라인 left 가 남아 있으면 updatePlayhead 가 한 번 지우고, 요소가 DOM 에서 떨어졌으면 다시
       붙인다.
   v54 (2026-12-04): iPhone 실기에서 '소리가 계곡처럼 되감기며 반복' · 'V1+V2 겹치면 버벅임' ·
     '페이드 트랙 무음' 보완.
     · js/player.js — 재생 중 드리프트 재시크 임계치 0.22 → 0.85초, 요소별(WeakMap) 재시크
       쿨다운 1.5초. iOS 는 <video>.currentTime 을 다시 쓰면 디코더·오디오 파이프라인을 새로
       세우므로 잦은 시크가 소리를 되감아 에코 루프를 만들었다. _checkUnmute 가 currentTime 을
       같은 값으로 되쓰던 동작도 없앴다(play() 재시도만).
     · js/player.js — V2 가 화면 전체를 불투명하게 덮은 동안 다음 V1 클립 프리롤을 중단한다.
       V1 소리가 살아 있어도 프리롤 세 번째 <video> 디코더를 돌리지 않는다(하드웨어 디코더
       과부하로 화면·소리가 함께 버벅이던 원인). V1·V2 동시 디코딩 중에는 _apply 가
       playbackRate·currentTime 을 덜 다시 쓴다.
     · js/audio.js — 재생 중 보이스 재시작 임계치 0.6 → 1.0초 (TrackMixer·BgmController).
     · js/audio.js — TrackMixer._decodeBuffer 가 lib.file 이 없어도(lib.url 만 있는 복원 프로젝트)
       fetch(url) → decodeAudioData 로 버퍼를 들인다. 요소 폴백에서는 페이드 인 시작에 volume 0 을
       먼저 쓰지 않고 intent 가 있으면 처음부터 unmuted 로 페이드 곡선 값으로 재생한다.
     · js/ui.js — 재생 시작 시 ensureRunning() 이 끝나면 player.sync(false) 를 한 번 더 걸어
       TrackMixer·BgmController 가 지체 없이 AudioBuffer + GainNode 경로로 갈아타게 한다.
   v53 (2026-12-04): iPhone 실기에서 '페이드가 걸린 트랙은 소리가 여전히 안 난다' 수정.
     · js/audio.js — TrackMixer._needsBuffer 에서 sourceKind='video' 제한 제거. 일반 오디오 파일(오디오
       트랙 A2~)에 페이드나 볼륨<100% 가 걸려도 AudioBuffer + GainNode 로 재생한다 — iOS Safari 는
       <audio>.volume 이 읽기 전용이라 요소 볼륨으로 페이드를 만들 수 없다.
     · js/audio.js — 요소 경로의 ensureSimpleGain(<audio> 에 createMediaElementSource) 호출을 없앴다.
       iOS Safari 에서 <audio src="blob:"> 를 WebAudio 에 라우팅하면 소리가 통째로 무음이 되던 원인.
       muted 는 '소리 낼 의도'로만 정하고 페이드는 volume 으로 만든다 — 페이드 인 시작(gain 0)에
       muted 로 띄운 뒤 풀던 순서가 iOS 에서 늦게/안 먹혀 페이드 구간이 무음이 되던 문제도 함께 고침.
     · 아주 긴 원본(240초 초과)은 RAM 을 지키려고 요소 경로로 두고 페이드는 요소 볼륨으로 근사한다.
       디코딩해 둔 오디오의 총 길이는 360초로 제한하고, 넘치면 재생 중이 아닌 오래된 버퍼부터 버린다.
     · V1·V2 비디오 클립 본체는 v52 처럼 <video> 요소가 직접 낸다.
   v52 (2026-12-04): iPhone 실기에서 페이드 오디오 무음 · 영상/소리 버벅임 수정.
     · js/player.js — V1·V2 비디오 클립의 ClipAudioRouter(AudioBuffer) 경로 제거. 비디오 파일을
       통째로 decodeAudioData 하면 iPhone 메모리·CPU 가 폭주하고 0.25초 오차마다 stop/start 하며
       소리가 끊겼다 → 원래의 <video> 요소 재생 경로로 복귀(볼륨·페이드는 요소 볼륨으로).
       오클루전 컬링은 유지하되, 가려진 V1·하위 V2 도 소리가 나야 하면(hear) <video> 를 멈추지 않는다.
     · js/audio.js — TrackMixer·BgmController: 재생 중 gain 이 0(페이드인 시작)이어도 보이스를
       끊지 않고 GainNode 값만 0 으로 둔다. 분리 오디오·BGM 디코딩 중에는 <audio>/<video> 요소를
       세우지 않고 먼저 재생하며, 디코딩이 끝나 버퍼 재생이 성공한 뒤에만 요소를 세운다.
       재생 위치 드리프트 재시작 임계치 0.25 → 0.6초 (잦은 stop/start 끊김 방지).
   v50: 페이드가 걸린 분리 오디오 미리보기 + '이 프로젝트 캐시 비우기 (편집본 유지)'.
     · js/audio.js — 영상에서 떼어 낸 오디오(sourceKind='video')에 페이드 인/아웃이 걸려 있으면
       원본 파일의 오디오를 decodeFile 로 1회 디코딩해 AudioBuffer 로 캐시하고
       AudioBufferSourceNode → GainNode → destination 으로 직접 재생한다(페이드·볼륨 실시간).
       iOS Safari 의 <video>.volume 읽기 전용·createMediaElementSource 버벅임, <audio src="blob:">
       WAV 호환 문제를 피한다. 디코딩 전/실패 시에만 기존 <video> 로 폴백하고, 내보내기(요소 탭
       믹싱) 중에는 setBufferPath(false) 로 끈다. clearAudioBufferCache/dropMedia 로 캐시·요소 정리.
     · js/storage.js · js/ui.js — 저장 상태 시트에 이 프로젝트 미디어 캐시 개수·용량과
       '이 프로젝트 캐시 비우기 (편집본 유지)' 버튼을 추가. 타임라인·자막·효과는 그대로 두고
       이 프로젝트만 쓰는 STORE_MEDIA 레코드(파일·썸네일·파형)만 지운다(다른 프로젝트가 쓰는
       원본은 남김). 지운 원본은 '원본 다시 연결'로 다시 붙일 수 있다.
   v45: 타임라인 드래그·다듬기 실시간 안내 — 조작 중인 항목과 값이 제자리 토스트로 갱신된다.
     · js/timeline.js — 클립·레이어·자막·오디오·BGM·PIP·효과음을 끌거나 양끝을 다듬는 동안
       같은 키('tl-gesture')의 단일 슬롯 토스트로 "순서 이동 · 이름 → n번째", "앞/뒤 다듬기 · 값 (길이)",
       "{트랙} 이동/다듬기 · 시작s~끝s (길이)" 를 보여 준다. 값은 매 이동마다 프로젝트에서 새로 읽어
       숫자만 제자리에서 바뀐다(여러 토스트가 위아래로 쌓이지 않는다). 놓으면 같은 자리에서 확인 문구로 교체.
     · js/ui.js — 트랙 사이 이동 확인(trackToast)도 같은 슬롯을 써서 제스처 안내와 겹치지 않는다.
     · js/timeline.js — 드래그·다듬기 중 포인터가 타임라인 좌/우 가장자리(44px)에 머무르면 rAF 로
       #tlScroll 이 자동 스크롤되고(프레임당 최대 16px), 흐른 픽셀을 델타에 누적해 손가락이 멈춰 있어도
       블록이 계속 늘어나거나 뒤쪽 삽입 위치로 이동한다. 손을 떼면 즉시 멈춘다(스크럽과 무관).
   v44: 컷 경계 버벅임·무음 뒤 소리·재생 중 드래그 + 오디오 분리(J·L 컷).
     · js/player.js — 프리롤을 3단계로(3초 슬롯 준비 · 1.6초 시크 · 0.18초 무음 워밍).
       같은 원본의 비연속 구간(중간 컷 삭제 뒤 [0..4s] → [9..15s])도 별도 슬롯 <video> 로 미리
       디코딩해 두어 1080p 경계 스톨이 사라진다. 경계 재생은 항상 '무음 → 재생 → 언뮤트' 순서로
       걸어 모바일 자동재생 정책에 막히던 소리를 확실히 켜고, 늦게 켜지는 기기는 0.6초 동안 다시 건다.
       첫 프레임 오차는 클립당 한 번만 보정(반복 시크로 인한 끊김 방지). play() 의 AbortError 는
       정책 차단으로 기록하지 않는다(짧은 간격 연속 조작에도 상태가 깨지지 않는다).
     · js/media.js — retain() 이 재생/프리롤 중인 슬롯과 방금 쓴 1080p 슬롯을 걷어내지 않는다.
     · js/timeline.js — 재생 중 플레이헤드·눈금자 드래그는 먼저 일시정지하고, 손을 띄우면 다시 재생.
       같은 포인터가 pointerup 없이 다시 눌리면 남은 스크럽을 정리하고 새로 시작(짧은 2연속 조작).
     · js/audio.js · js/state.js · js/ui.js — 오디오 분리(J·L 컷): 비디오 클립 소리만 A1·A2 블록으로
       떼어 내고(원본 클립은 음소거), 블록을 원본 길이(sourceDuration)까지 늘일 수 있다. 영상을 더
       자르거나 지워도 오디오는 남는다. 비디오에서 분리한 소리는 <video> 요소로 재생하고
       GainNode 로 볼륨을 쥔다. 내보내기 믹스는 시작이 늦은 블록의 요소도 미리 만들어 섞는다.
   v43: 하단 오디오 시트에 선택한 클립 볼륨·음소거 바로 조절 추가.
   v42: 재생 성능·소리·폴더 열기·드래그 정렬.
     · js/ui.js — 프리뷰 캔버스를 출력 해상도(1080×1920)가 아니라 화면에 보이는 크기(×DPR, 최대 540)로 그린다
       (영상 소스 drawImage 한 장 10ms+ → 1/10 이하). 화면 크기는 style 로 따로 잡아 프리뷰가 작아지지 않는다.
       재생 중 매 프레임 play 아이콘 innerHTML·시간·클립 칩을 다시 쓰지 않는다(바뀐 것만).
       클립 삭제 뒤 플레이헤드는 앞 클립의 끝(첫 클립이면 0초).
     · js/player.js — 프로젝트의 모든 클립 <video> 를 매 프레임 훑어 pause 하던 것을 플레이어가 붙잡은
       요소(_live)만으로 줄였다(클립 수만큼 디코더가 쌓이던 원인). 음소거 플래그는 '의도'만 따르고
       페이드는 volume 으로만 — 프리롤로 muted 가 켜진 요소가 경계에서 확실히 풀린다. play() 거부를
       기록해 두고 다음 제스처에서 다시 시도한다.
     · js/media.js — retain(keep, protect): 재생 창 밖 슬롯 <video> 를 걷어 디코더 수를 묶는다.
     · js/state.js — timeline() 결과를 클립 서명으로 재사용(프레임당 여러 번 만들던 배열·객체 제거),
       clipEnd(project, clip) 추가(삭제 후 헤드 이동 규칙).
     · js/timeline.js · css/style.css — 길게 눌러(380ms) 드래그 정렬: 끌고 있는 클립은 길이와 무관한
       짧은 썸네일 카드, 클립 사이에는 실시간 세로 삽입 바 + "n번째로" 안내(터치·마우스 공통).
       정렬 중에는 타임라인을 다시 그리지 않는다. V1 클립 블록에 data-track 추가(다른 트랙 드래그 판정).
     · js/ui-import.js · index.html — 폴더 통째로 열기(showDirectoryPicker)·project.json + 영상 함께 열기·
       폴더 드래그&드롭: 같은 폴더 원본을 파일 이름으로 자동 매칭해 누락 미디어를 즉시 연결.
   v41: 클립 삭제 후 플레이헤드 제자리 유지(새 총 길이 이하로만 클램프).
   v40: iOS PWA 상태바 불투명 검정 — apple-mobile-web-app-status-bar-style 을 black-translucent 에서 black 으로.
     · index.html — 상태바 뒤로 본문이 비쳐 반투명 흐림이 보이던 것을 없애고, 상태바는 불투명 검정(흰 글씨),
       웹 콘텐츠는 상태바 아래에서 시작한다. 안전영역 padding(env(safe-area-inset-*), --sat/--sab/--sal/--sar)과
       .topbar 레이아웃은 그대로라 데스크톱·모바일 브라우저·가로 모드 배치는 이전과 같다.
     · docs/TECH_STACK.md — 레이아웃 설명을 black 에 맞게 갱신.
   v39: 클립 경계 프레임 홀드 · 분할 키프레임 재정렬.
     · js/render-core.js — 다음 클립의 <video> 가 seeking 이거나 readyState<2 인 동안 미완성 프레임/플레이스홀더
       대신 직전에 정상(readyState>=2 && !seeking) 그린 프레임을 오프스크린 홀드 캔버스에서 유지해 그린다.
       프로젝트가 비었거나(!map.clip) 해상도/비율이 바뀌면 홀드를 버린다. 전환(fade/dissolve/wipe) 구간에서도
       준비되지 않은 쪽은 그리지 않고 나가는 클립 프레임을 지킨다.
     · js/state.js — splitClipKeyframes(): 자른 자리의 보간값을 앞 클립 끝(t=local)·뒤 클립 시작(t=0)에 같이 넣어
       확대·위치·불투명도가 경계에서 100%로 풀리지 않게 한다.
     · js/ui.js splitAtTime · js/ai-editor.js split_clip — 분할 시 키프레임을 위 규칙으로 나눈다.
   v38: 모바일 UI 5종 개선 — 타임라인 헤더 Undo/Redo · 분할 직후 맥락 삭제 · 삭제 후 헤드 이동 ·
     확정 편집 즉시 저장 · 토스트 제자리 교체. + 상단 그라데이션·흐림 제거(순수 단색 배경).
     · index.html — .dock-head 에 모바일 전용 #btnTlUndo/#btnTlRedo, 분할 오른쪽에 #btnSplitDelete(hidden),
       맨 끝 삭제에 #btnCtxDelete.
     · css/style.css — html·body·.topbar 배경을 --bg 단색으로 통일(radial-gradient 제거),
       ≤820px 에서 .tl-tools 숨고 .tl-hist 표시, manifest theme_color/background_color 도 --bg 와 같은 #090b10.
     · js/ui.js — refreshUndo()/setBusy() 가 모바일 Undo/Redo 도 동기화, doUndo()/doRedo() 로 토스트·즉시 저장 통합,
       splitAtTime() 성공 시 #btnSplitDelete 노출, deleteSelection()·다른 명령·선택 해제 시 숨김,
       클립 삭제 후 헤드를 당겨진 다음 클립 시작점(마지막이면 끝)으로, deleteSelection()/splitAtTime()/undo/redo
       뒤 flushSave() 즉시 저장, toast() 는 키 없는 안내도 단일 슬롯에서 제자리 교체.
   v37: 미디어를 고르면 타임라인에 바로 들어간다 — 중간 순서 지정 대기열 제거.
     · js/ui-import.js — 사진첩·파일 앱·드래그&드롭으로 고른 파일은 로딩이 끝나는 즉시
       고른 순서 그대로 V1 에 붙고 모달이 닫힌다(오디오는 BGM, 빈 클립이 1개면 그 클립에 연결,
       열지 못한 파일은 토스트 후 나머지만 삽입). import-order.js 는 삭제.
     · index.html·css/style.css — 대기열 패널(miStage·miGrid·miInsert)과 스타일 제거.
   v36: 클립 경계 튕(화면·소리) 제거 — 커팅으로 나뉜 연속 컷을 한 <video> 로 이어 쓴다.
     · js/state.js — seamlessJoin·seamlessChains·seamlessHeadId·seamlessEdge 추가.
       같은 원본·이어진 시점(|A.end - B.start| <= 0.03)·전환 없음·일반 비디오인 인접 클립을
       하나의 연속 컷 체인으로 보고, 체인 첫 클립의 슬롯(같은 <video>)을 함께 쓴다.
     · js/media.js — sourceFor(clip, prefix, slotId): 체인 첫 클립의 슬롯을 받아 요소를 공유.
     · js/ui.js — getSource() 가 seamlessHeadId(project, clip) 를 넘겨 체인 슬롯을 쓴다.
     · js/player.js — ① 경계 1초 전부터 다음 클립의 playbackRate·시작 시점을 미리 맞추고
       (프리롤), 0.12초 전부터 muted play() 로 디코딩·오디오 스타트를 데운다(일괄 pause 제외).
       ② 클립 시작·끝 10ms 마이크로 페이드로 volume 0↔1 직각 점프의 틱/팝을 막고,
       연속 컷 체인 내부 경계에서는 그 감쇠를 생략해 소리를 끊김 없이 잇는다.
   v35: 아이폰 더블 탭 확대·탭 지연 방지 + 프리뷰 바인딩 1회 가드.
     · css/style.css — html·body 와 버튼/입력 등 대화형 요소에 `touch-action: manipulation`.
       두 번 빠르게 탭해도 화면이 확대되지 않고 첫 탭이 지연 없이 먹는다.
       제스처를 직접 다루는 #preview·.preview-wrap(none)·클립 블록·눈금자(none/pan-x)는 종전 그대로.
     · index.html — 뷰포트에 interactive-widget=resizes-content 추가(키보드가 화면을 밀어내지 않게).
     · js/ui.js — bindPreview() 에 1회 바인딩 가드(_bound)와 bindPreview.reset() 추가.
       한 캔버스에 포인터·휠 리스너가 두 번 붙어 제스처가 겹치는 것을 막는다.
   v34: 프리뷰 PIP·클립 핀치 떨림 수정 — 한 손가락 제스처와 핀치가 겹치지 않는다.
     · js/ui.js — 두 번째 손가락이 닿으면 진행 중이던 한 손가락 제스처(자막·PIP 이동·화면 팬)를
       먼저 접고 핀치 히스토리를 연다. onGestureMove 는 그 pointerId 만 따르고, pointerup/pointercancel 은
       document·window 에서 받아 캔버스 밖에서 떼도 유령 포인터가 남지 않는다 (창 블러·가려짐도 정리).
     · js/history.js — abort() 가 아무것도 바꾸지 않은 항목을 되돌릴 때 기준(lastJson)을 비운다.
       바로 이어지는 begin() 이 '같은 상태' 로 걸러져 크기 조절이 Undo 불가가 되던 문제.
     · tests/preview-pinch.test.js 추가 — PIP 위치 고정·Undo 1단계·캔버스 밖 pointerup 회귀.
   v33: 프리즈 프레임 원본 영상 다시 연결.
   v32 (2026-12-02): 저장 레이스·릴링크 검증·Windows Python 탐색.
     · js/storage.js — 저장을 단일 readwrite 트랜잭션으로(읽기·충돌 판정·원본/사본 쓰기 원자화).
       두 탭이 동시에 저장해도 한쪽은 사본으로 보존된다.
     · js/ui-import.js — 누락 원본 다시 연결 때 슬롯 종류(kind) 검사로 다른 종류 덮어쓰기 차단,
       짧은 원본은 영향받는 클립·트랙과 함께 경고, 파일 선택 accept 를 대상 종류에 맞춤.
     · python-cmd.js(PYTHON → OS 별 후보 python·py -3·python3) — Windows 에서도 동봉 엔진이 뜬다.
   v31 (2026-12-02): 저장 복구·대용량 해시·프리뷰↔렌더 일치·한국어 자막 교정.
     · js/hash.js(스트리밍 SHA-256) · js/captions.js(자막 목록·SRT) 추가
     · js/ui-import.js · js/ui-export.js · js/ui-captions.js (ui.js 에서 분리) 프리캐시
     · web/samples/sample-1~3.mp4 는 '샘플 3클립으로 바로 시작' 이 쓴다 (없으면 네트워크에서 받는다)
   v30 (2026-12-02): 오프라인 캐시 정리 범위를 이 제품 접두사(xynx-)로 제한.
     · activate 는 같은 오리진의 모든 캐시가 아니라 xynx-* 만, 그중 현재 이름은 남긴다
     · CLEAR_CACHE 도 같다 — 같은 도메인의 다른 앱 캐시(unrelated-app-cache 등)는 보존
   v29 (2026-12-02): Suno MCP — 오디오 시트의 「Suno로 음악 만들기」와 /suno/* API.
     · js/suno.js 추가(프리캐시), /suno/* 는 API 로 제외해 캐시가 끼어들지 않는다
     · Cloudflare Pages 의 /index.html → / 308 리다이렉트 호환: 프리캐시·폴백에서
       res.redirected 응답을 본문 복사본으로 저장하고 './' 키도 함께 확인한다
   v28 (2026-12-02): OpenCodex 직접 연결과 AI 상단 모의 응답 토글.
   v27 (2026-12-02): AI 편집에서 OpenCodex 주소 입력, 모델 목록 조회 및 채팅 지원.
   v26 (2026-12-02): 빈 레인 안내 문구 떨림 수정 — 글자를 스크롤 컨테이너(.tl-scroll) 밖
     .dock-body 오버레이(.tl-empty-layer)로 옮겨 X 를 순수 CSS(좌우 0)로 고정. 스크롤 이벤트마다
     --tl-empty-x 를 다시 쓰던 _syncEmptyX() 를 없애 iOS 관성 스크롤에서도 0.00px 떨림
     (mobile_ui_check rAF 샘플러로 검증). 톡·스와이프는 글자 뒤 레인(.tl-lane[data-add] ·
     모바일 0초 앞 여백은 .tl-pad-hit)이 받아 손가락 가로 스크롤·추가 동작은 그대로.
   v25 (2026-12-02): 모바일 중앙 고정 플레이헤드 떨림 수정 — 플레이헤드를 스크롤 컨테이너(.tl-content) 밖
     .dock-body 로 옮기고 순수 CSS(calc(50% + --tl-head-w/2))로 레인 가운데 고정. 스크롤 이벤트마다
     style.left 를 다시 쓰지 않아 iOS 관성 스크롤에서도 0px 떨림. 스크롤→seek 되먹임(_fromCenterScroll)과
     관성 스크롤 중 프로그램 스크롤 차단(_userScrollUntil 연장)으로 스크롤 진동 제거.
   v24 (2026-12-01): 내장 AI 편집 채팅 — 상단바 [AI] → 채팅 패널에서 말로 타임라인 편집.
     · LLM 연결(OpenAI · Anthropic Claude · 커스텀/로컬 OpenAI 호환) 설정은 접이식,
       API 키는 이 기기 localStorage 에만 저장(프로젝트 JSON·엔진 로그에 남기지 않음)
     · 현재 프로젝트 요약을 시스템 프롬프트로 보내고 돌아온 JSON 액션(비율·분할·삭제·속도·페이드·
       볼륨·화면맞춤·전환·자막·키프레임·무음 자동 컷·자동 자막)을 지금 타임라인에 즉시 적용,
       한 배치 = Undo 1회
     · js/ai-editor.js 추가 · 엔진 POST /ai/chat 프록시(Anthropic 등 CORS 우회)는 서비스 워커가 가로채지 않는다
   v23 (2026-12-01): 모바일 중앙 고정 플레이헤드 + 프리뷰 선택 바운딩 박스 + ◆+ 키프레임 + 화면 페이드.
     · (<=820px) 플레이헤드가 레인 가로 가운데에 고정되고 타임라인을 밀면 재생 시간이 따라온다
       (좌우 패딩으로 0초·끝까지 중앙 · scroll↔seek 되먹임 차단 · rAF 스로틀 · 데스크톱은 그대로)
     · 선택한 클립·PIP·자유 레이어 위에 하늘색 바운딩 박스 + 모서리 핸들 (DOM 오버레이 — 내보내기 제외)
     · 재생 바 오른쪽 ◆+ 키프레임 추가/삭제 토글 (클립·PIP 선택 시 강조)
     · V1 클립 crop.zoom·키프레임 scale 을 0.2~4 로 확장 — 두 손가락 핀치로 화면보다 작게 줄이고
       한 손가락으로 배치 (FFmpeg 렌더는 scale→aperture pad→crop 으로 같은 자리)
     · clip.fadeIn/fadeOut 이 소리(afade)뿐 아니라 화면에도 적용 (프리뷰 알파 · FFmpeg fade=t=in/out)
       타임라인 맨 앞 ◐·맨 뒤 ◑ 페이드 핸들(탭 = 0.8초 토글)
     · FFmpeg 키프레임 시간축 버그 수정 — 1.0초로 잘려 1초 뒤 키프레임이 모두 1초에 뭉개지던 것
   v22 (2026-12-01): 프로젝트 보관함(멀티 프로젝트 — 프로젝트마다 저장·전환·이름·복제·삭제,
     상단 브랜드 버튼 → 모달) + AI 자동 편집(무음 구간 자동 컷 — 엔진 FFmpeg silencedetect
     POST /auto-cut, 자른 만큼 자막·레이어·효과음까지 당기는 ripple, 선택 시 자동 자막까지).
     js/autocut.js 추가 · /auto-cut 은 서비스 워커가 가로채지 않는다.
   v21 (2026-12-01): 빈 레인 안내 문구(+ PIP 오버레이 · 자막 추가 · BGM 추가 · + 효과음)가
     타임라인을 가로로 스크롤해도 화면 가운데에 머문다 — 종전에는 트랙 전체 길이의 가운데에
     고정되어 줌·클립 길이에 따라 오른쪽으로 밀려 있었다(.lane-empty 를 화면 폭으로 놓고
     스크롤 위치마다 --tl-empty-x 로 맞춘다 · mobile_ui_check 회귀 테스트 추가).
   v20 (2026-12-01): 캡컷식 순서 지정 불러오기 — 파일을 고르면 대기열에 썸네일로 쌓이고
     탭한 순서대로 1·2·3 번호를 매긴 뒤 [N개 순서대로 넣기] 로 그 순서대로 타임라인에 넣는다
     (js/import-order.js 추가 · 전체 선택/해제 · 순서 초기화 · ◀/▶ 이동 · +더 추가).
     HEIC/HEIF 지원 — accept 확장자·종류 판별, 네이티브 디코딩 실패 시 엔진 POST /preview/heic 로
     고화질 JPEG 변환(pillow-heif → sips → ffmpeg), 엔진 없이 못 열면 파일명 플레이스홀더 + 안내.
   v19 (2026-12-01): 렌더 엔진 — 로컬 우선 + 외부 서버 원클릭 전환·자동 폴백.
     엔진 설정을 네 키(xynx_engine_url · xynx_remote_engine_url · xynx_engine_mode · xynx_engine_fallback)로
     나누고, 설정 창에 모드 칩(자동/로컬만/외부 서버)·외부 서버 주소·자동 폴백 토글·현재 엔진 상태를 넣었다.
   v18 (2026-12-01): PWA 앱 푸시 — push·notificationclick 핸들러 추가(내보내기 완료/실패 알림).
     js/notify.js 를 셸에 추가하고, 알림 아이콘은 v17 에서 넣은 시안 B 아이콘을 그대로 쓴다.
   v17 (2026-12-01): PWA 아이콘을 시안 B(메탈릭 X + 시안 블루 플레이헤드)로 교체 — web/icons/*.png 5종과
     icon.svg 를 새 원본에서 다시 뽑고, iOS 홈 화면·안드로이드 런처 캐시를 피하려고 index.html·manifest 아이콘
     경로에 ?v=17 을 붙였다(프리캐시 목록도 같은 URL 로 맞춰 오프라인에서도 새 아이콘이 뜨게).
   v16 (2026-12-01): 실사용 피드백 — "드래그는 되는데 느낌이 이상하다"(아이폰 실기 녹화).
     스크럽 중 두 번째 손가락 핀치가 줌·scrollLeft 를 튀게 하던 간섭 차단(_pointers·_pinch 초기화),
     플레이헤드 1:1 즉시 이동 + <video> 탐색(seek) requestAnimationFrame 프레임당 1회 스로틀,
     스크럽 중 setPointerCapture 로 드래그 유지, 손가락 드래그는 자석 스냅 없이 연속 시간(떼는 순간
     가까운 경계에만 얇게 스냅), 모바일 눈금자 높이·줌 슬라이더 사이 여백 확보.
   v15 (2026-12-01): 실사용 피드백 2건 — 눈금자·플레이헤드 ▼ 손가락 드래그 스크럽(눈금자 touch-action:none,
     플레이헤드 36px 투명 히트 영역), 드래그 시 UI 글씨(눈금자 숫자·타임코드·버튼 라벨) 선택·긁힘 차단
     (user-select:none · 입력 요소만 text).
   v14 (2026-12-01): 코드 리뷰 6건 + 실사용 피드백 — 렌더 API 접근 제어(renderGuard)·미디어 경로 제한,
     V1 없이 V2·PIP만 FFmpeg/MCP 내보내기, 삭제한 레이어 <video> 즉시 회수, V1 뒤 PIP 시작 시각·총길이 보존,
     375px 재생 바 전체화면 버튼 잘림, libass 자막 미지원 경고, 모바일 타임라인 가로 스와이프 스크롤.
   v13 (2026-12-01): 모바일(아이폰 세로) 캡컷식 UI — 하단 툴바 풀블리드 + 좌우 스와이프(아이콘 24px),
     프리뷰 풀블리드, 재생 44px·트랙 토글 22px, 앱 셸 높이(--app-h) 동기화로 하단 빈 여백 제거.
   v12 (2026-12-01): 코드 리뷰 8건 일괄 수정 — 줌 토스트 · v3 저장/복원 · 숨김 트랙 자막 · V1 이후 길이 · MCP 보호
   v40 (2026-12-03): iOS PWA 상태바 불투명 검정(black-translucent → black) — 상태바 흐림 제거.
   v39 (2026-12-03): 클립 경계 프레임 홀드(seeking·readyState<2 동안 직전 유효 프레임 유지) ·
     분할 시 키프레임 재정렬(경계에서 확대·위치·불투명도 유지).
   v38 (2026-12-03): 모바일 타임라인 Undo/Redo·분할 직후 삭제·삭제 후 헤드 이동·확정 편집 즉시 저장·
     토스트 제자리 교체, 상단 그라데이션/흐림 제거(솔리드 단색 배경).
   v37 (2026-12-03): 미디어 선택 → 타임라인 바로 넣기. 중간 순서 지정 대기열(miStage·miInsert)을
     없애고, 사진첩·파일 앱·드래그&드롭으로 고른 파일이 로딩 즉시 고른 순서대로 들어간다.
   v36 (2026-12-03): 터널 엔진 액세스 토큰(렌더 엔진 설정 · X-Xynx-Token) 전송.
   v10 (2026-12-01): 모바일 390px 가로 넘침 수정 · 정적 호스팅 /health 404 제거
   (js/engine-config.js 추가) — 설치된 사용자도 바로 받도록 캐시 이름을 올린다.
   v9 (2026-11-30): iOS 홈 화면 PWA 전체화면 — 상단바 safe-area·100dvh 셸. */
const CACHE_NAME = 'xynx-studio-shell-v69';
/* 이 제품이 소유한 캐시 접두사 — 같은 오리진의 다른 앱 캐시는 건드리지 않는다 */
const CACHE_PREFIX = 'xynx-';

function ownedCacheKeys(keys) {
  return keys.filter((k) => k.startsWith(CACHE_PREFIX));
}
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/style.css',
  './js/engine-config.js',
  './js/icons.js',
  './js/progress.js',
  './js/hash.js',
  './js/state.js',
  './js/captions.js',
  './js/sub-style.js',
  './js/sfx.js',
  './js/storage.js',
  './js/history.js',
  './js/audio.js',
  './js/ducking.js',
  './js/voiceover.js',
  './js/beats.js',
  './js/media.js',
  './js/proxy.js',
  './js/segment.js',
  './js/ai.js',
  './js/autocut.js',
  './js/reframe.js',
  './js/transcript.js',
  './js/translate.js',
  './js/ai-editor.js',
  './js/suno.js',
  './js/render-core.js',
  './js/player.js',
  './js/export.js',
  './js/mp4mux.js',
  './js/export-webcodecs.js',
  './js/shortcuts.js',
  './js/timeline.js',
  './js/context-menu.js',
  './js/ui-import.js',
  './js/ui-export.js',
  './js/ui-captions.js',
  './js/ui-transcript.js',
  './js/ui-voiceover.js',
  './js/ui-translate.js',
  './js/motion.js',
  './js/templates.js',
  './js/ui-motion.js',
  './js/ui.js',
  './js/main.js',
  './js/pwa.js',
  './js/notify.js',
  './icons/icon.svg?v=17',
  './icons/icon-192.png?v=17',
  './icons/icon-512.png?v=17',
  './icons/icon-maskable-512.png?v=17',
  './icons/apple-touch-icon.png?v=17',
  './icons/favicon-32.png?v=17',
  './fonts/Pretendard-Regular.otf',
  './fonts/Pretendard-Bold.otf',
];

/* 이 경로들은 API 이므로 절대 캐시하지 않는다 */
const API_PATHS = [/\/health(\/|$|\?)/, /\/render(\/|$|\?)/, /\/extract-audio(\/|$|\?)/, /\/jobs?(\/|$|\?)/,
  /\/auto-captions(\/|$|\?)/, /\/auto-cut(\/|$|\?)/, /\/detect-silence(\/|$|\?)/,
  /\/remove-bg(\/|$|\?)/, /\/preview\/heic(\/|$|\?)/, /\/ai\/chat(\/|$|\?)/,
  /\/suno(\/|$|\?)/];

/* 리다이렉트된 응답(follow 된 308 등)은 redirected 플래그가 남아 Cache.put 이 거부될 수 있다.
   본문을 한 번 복사해 플래그 없는 응답으로 저장한다 (Cloudflare Pages /index.html → /). */
async function cachePut(cache, key, res) {
  if (!res || !(res.ok || res.type === 'opaque')) return;
  try {
    if (res.redirected) {
      let body = null;
      try { body = await res.clone().blob(); } catch (e) { body = null; }
      if (body !== null) {
        await cache.put(key, new Response(body, {
          status: res.status === 0 ? 200 : res.status,
          statusText: res.statusText || 'OK',
          headers: res.headers,
        }));
        return;
      }
    }
    await cache.put(key, res.clone());
  } catch (e) {
    /* 캐시 저장 실패는 설치를 막지 않는다 */
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    /* 하나가 실패해도 설치 자체는 진행한다(404 아이콘 등으로 전체가 막히지 않게) */
    await Promise.all(SHELL.map(async (url) => {
      try {
        const res = await fetch(new Request(url, { cache: 'reload', redirect: 'follow' }));
        if (res && res.status >= 300 && res.status < 400) {
          /* follow 되지 않은 리다이렉트: 대상('./')으로 한 번 더 받아 둔다 */
          const alt = await fetch(new Request('./', { cache: 'reload' }));
          await cachePut(cache, url, alt);
          return;
        }
        await cachePut(cache, url, res);
      } catch (e) {
        /* 오프라인 설치 등: 다음 요청 때 채워진다 */
      }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    /* 같은 오리진의 모든 캐시가 아니라 이 앱이 만든 캐시만 정리한다 */
    await Promise.all(ownedCacheKeys(keys)
      .filter((k) => k !== CACHE_NAME)
      .map((k) => caches.delete(k)));
    if (self.registration.navigationPreload) {
      try { await self.registration.navigationPreload.disable(); } catch (e) { /* ignore */ }
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') self.skipWaiting();
  if (data.type === 'CLEAR_CACHE') {
    event.waitUntil(caches.keys().then((keys) => Promise.all(ownedCacheKeys(keys).map((k) => caches.delete(k)))));
  }
});

/* ---------------------------------------------------------------- 푸시 알림 */
/* 내보내기 완료/실패는 페이지가 reg.showNotification() 으로 직접 띄우고,
   서버 푸시(VAPID/웹푸시)가 붙어도 같은 모양으로 뜨도록 여기서도 받는다. */
function pushPayload(event) {
  if (!event.data) return {};
  try { return event.data.json() || {}; } catch (e) {
    try { return { body: event.data.text() }; } catch (e2) { return {}; }
  }
}

self.addEventListener('push', (event) => {
  const data = pushPayload(event);
  const title = data.title || 'XynxWebEditor';
  const options = {
    body: data.body || '새 알림이 있습니다.',
    icon: data.icon || 'icons/icon-192.png?v=17',
    badge: data.badge || 'icons/favicon-32.png?v=17',
    tag: data.tag || 'xynx-push',
    renotify: true,
    data: { url: data.url || './' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || './';
  event.waitUntil((async () => {
    let windows = [];
    try { windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true }); } catch (e) { windows = []; }
    for (const client of windows) {
      /* 이미 열려 있는 편집기 창이 있으면 그 창을 앞으로 */
      if (client && client.url && client.url.indexOf(self.location.origin) === 0 && typeof client.focus === 'function') {
        try { await client.focus(); return; } catch (e) { /* 다음 창 */ }
      }
    }
    if (self.clients.openWindow) {
      try { await self.clients.openWindow(target); } catch (e) { /* ignore */ }
    }
  })());
});

function isApiRequest(url) {
  return API_PATHS.some((re) => re.test(url.pathname + url.search));
}

async function networkFirst(request, cacheKey) {
  const cache = await caches.open(CACHE_NAME);
  try {
    /* 같은 오리진 셸은 HTTP 캐시를 쓰지 않고 조건부 재검증(no-cache)한다:
       GitHub Pages 가 에셋을 10분간 캐시해도 새 배포가 바로 반영되게(변경 없으면 304). */
    const res = await fetch(request, { cache: 'no-cache' });
    /* 성공한 정적 응답만 캐시에 갱신한다 (리다이렉트 응답은 본문 복사본으로) */
    await cachePut(cache, cacheKey || request, res);
    return res;
  } catch (err) {
    const cached = (await cache.match(cacheKey || request, { ignoreSearch: true }))
      || (await cache.match(request, { ignoreSearch: true }))
      || (await cache.match('./index.html'))
      || (await cache.match('./'))
      || (await cache.match(new URL('./', self.registration.scope).href));
    if (cached) return cached;
    if (request.mode === 'navigate') {
      return new Response(
        '<!doctype html><meta charset="utf-8"><title>오프라인</title>' +
        '<body style="background:#0a0c12;color:#e9edf7;font-family:system-ui;padding:40px">' +
        '<h1>오프라인 상태입니다</h1><p>한 번 이상 접속한 뒤에는 편집기가 캐시에서 열립니다. ' +
        '네트워크에 연결한 뒤 다시 시도해 주세요.</p></body>',
        { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    return new Response('', { status: 504, statusText: 'offline' });
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;                 /* 업로드(POST /render) */
  if (request.headers.get('range')) return;             /* 영상 시킹 */
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;      /* 렌더 엔진 등 다른 오리진 */
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (isApiRequest(url)) return;                        /* API 는 항상 그대로 통과 */

  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request, './index.html'));
    return;
  }
  event.respondWith(networkFirst(request));
});
