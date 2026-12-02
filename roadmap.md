# 로드맵 작성

> D:\codes\502_Toy-Projects\XynxWebEditor 프로젝트를 평가하고 최고가 되기위한 상세 로드맵작성

<details><summary>5 previous messages</summary>

> 저장소의 코드와 문서, 테스트를 확인해 현재 완성도를 평가하고, 가장 먼저 개선할 부분부터 검증 기준이 있는 로드맵으로 정리하겠습니다.
>
> <details><summary>Ran 15 commands, searched the web</summary>
>
> - Ran `Get-ChildItem -Force -Name`
>
> - Ran `git status --short --branch`
>
> - Ran `rg --files -g '!*.lock' -g '!package-lock.json' | Select-Object -First 180`
>
> - Ran `Get-Content -Encoding utf8 README.md -TotalCount 115`
>
> - Ran `Get-Content -Encoding utf8 docs/PRD.md -TotalCount 100; Get-Content -Encoding utf8 tests/render_check.py -TotalCount 70`
>
> - Ran `rg -n 'MediaRecorder|captureStream|mimeType|fallback|FFmpeg|requestAnimationFrame|TODO' web/js/export.js web/js/player.js web/js/render-core.js`
>
> - Ran `Get-Content package.json; git rev-parse --short HEAD; Get-Command bun,node,python,ffmpeg,ffprobe -ErrorAction SilentlyContinue | Select Name,Source`
>
> - Ran `Get-Content -Encoding utf8 web/js/storage.js -TotalCount 220; Get-Content -Encoding utf8 web/js/history.js -TotalCount 100`
>
> - Ran `Get-Content tests/projects.test.js -TotalCount 14; Get-Content server.test.js -TotalCount 12; Get-Content web/js/history.js -Tail 45; rg -n 'history\.(bind|reset|before|begin|end)' web/js/main.js | Select-Object -First 35`
>
> - Ran `Get-Content web/js/engine-config.js -TotalCount 60; rg -n 'DEFAULT_REMOTE|function remoteEngineUrl|uploadMissing|uploadMedia' web/js/export.js; rg -n '^(import|from) |if __name__' tests/test_*.py; git ls-files 'web/js/*.js' | % { [pscustomobject]@{file=$_;lines=(Get-Content $_).Count}} | Sort-Object lines -Descending | Select-Object -First 6`
>
> - Ran `node -v; python -V; Get-Content tests/e2e_web.py -TotalCount 44; Get-Content tests/test_cloudflare_functions.py -TotalCount 28; rg -n 'bun:test|node:test' -g '*.test.js' | Select-Object -First 30`
>
> Searched the web for `site:clipchamp.com browser video editor local processing automatic captions Microsoft Clipchamp personal local media support ...`
>
> - Ran `rg -n 'history\.bind|H\.bind|history\.before|H\.before' web/js | Select-Object -First 24; Get-Content web/js/export.js -Encoding utf8 | Select-Object -Skip 60 -First 52; node -e "global.window=global;global.SE={state:{toJSON:x=>x,fromJSON:x=>x}};require('./web/js/history');let p={x:1};let h=SE.history;h.bind(()=>p,x=>p=x);h.before('edit');p.x=2;console.log({undo:h.undo(),x:p.x})"`
>
> - Ran `$files = @(Get-ChildItem tests/*.test.js | Select-Object -Expand FullName) + 'shortcuts.test.js'; $result = node --test --test-reporter=spec @files 2>&1; $result | Select-Object -Last 24`
>
> - Ran `$files = @(Get-ChildItem tests/*.test.js | Select-Object -Expand FullName) + 'shortcuts.test.js','server.test.js'; node --test --test-reporter=tap @files 2>&1 | Select-String '^not ok|^# (tests |pass |fail |Error: Cannot find module)' ; rg -n 'history.bind' web/js/ui.js; rg -n 'xynx-studio-shell-v28' tests; git status --short`
>
> - Ran `node --test --test-reporter=tap tests/autocut.test.js 2>&1 | Select-String 'error:|spawn|ENOENT|ECONN|timed out|python3|expected:|actual:' | Select-Object -Last 20; rg -n 'spawn|python3|skip' tests/autocut.test.js; rg -n 'CACHE_NAME|caches.delete' web/sw.js`
>
> </details>
>
> 첫 편집이 Undo 기록에서 빠지는 현상을 재현했습니다. 테스트 실패 중에는 오래된 서비스 워커 버전 단언과 Windows의 Python 실행 경로 문제도 있어, 실행 환경을 맞춘 뒤 결과를 다시 확인하겠습니다.
>
> <details><summary>Ran 2 commands</summary>
>
> - Ran `New-Item -ItemType Directory -Force work,outputs | Out-Null
> git -C 'D:/codes/502_Toy-Projects/XynxWebEditor' archive --format=zip -o (Join-Path (Resolve-Path work) 'audit.zip') HEAD
> Expand-Archive work/audit.zip work/audit -Force
> Set-Location work/audit
> npm.cmd install --no-package-lock --ignore-scripts --no-audit --no-fund --fetch-retries=0
> $env:PYTHON=(Get-Command python).Source
> $files = @(Get-ChildItem tests/*.test.js | Select-Object -Expand FullName) + 'shortcuts.test.js','server.test.js'
> node --test --test-reporter=tap @files 2>&1 | Out-File ../audit.log -Encoding utf8
> Select-String -Path ../audit.log -Pattern '^not ok|^# (tests |pass |fail |skipped |Error: Cannot find module)|^  error:' | % {$_.Line.Substring(0,[Math]::Min(150,$_.Line.Length))}`
> - Ran `rg -n -F '/suno/*' server.js; node -p "require('express/package.json').version"; rg -n 'express@|path-to-regexp@' bun.lock | Select-Object -First 4; git -C 'D:/codes/502_Toy-Projects/XynxWebEditor' status --short`
>
> </details>
>
> System error
>
> Selected model is at capacity. Please try a different model.
</details>

<details><summary>1 previous message</summary>

> <details><summary>Ran a command</summary>
>
> - Ran `@'
> <!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>XynxWebEditor 제품 평가와 12주 로드맵</title><style>body{max-width:830px;margin:auto;padding:4vw;font:17px/1.8 system-ui,sans-serif;color:#182737}h1,h2{line-height:1.35}h2{margin-top:2em;border-top:2px solid #236758;padding-top:.65em}small{color:#49635e}li{margin:.55em 0}code{overflow-wrap:anywhere}b{color:#164e44}a{color:#145f73}@media print{body{font-size:11pt}h2,h3{break-after:avoid}}</style><main>
> <small>기술·제품 평가 · 2026년 12월 2일 · main / deb482b</small>
> <h1>XynxWebEditor 제품 평가와 12주 로드맵</h1>
> <p><b>현 단계는 기능이 풍부한 베타다.</b> 모바일에서 여러 장면을 다듬고 한국어 자막을 붙여 세로 영상을 만드는 흐름이 이미 있다. 다음 릴리스의 가치는 사용자가 첫 편집을 되돌릴 수 있고, 작업을 다시 열어 원하는 장치에서 완성본을 받을 수 있다는 데 있다. 이번 평가에서 동봉 Node 서버 기동과 첫 Undo에서 각각 결함을 확인했다.</p>
> <h2>어떤 사용자에게 최고가 될 것인가</h2>
> <p>첫 고객을 주 1회 이상 말하는 영상을 올리는 한국어 1인 제작자로 가정한다. 대표 과제는 휴대폰 소스 3개로 30초 세로 영상을 만들고 무음을 자르고 한글 자막을 교정한 뒤 재생 가능한 MP4를 받는 것이다. 로컬 처리와 모바일 직접 조작을 우선하며, 고화질 렌더에 엔진이 필요한 경우 연결에 걸리는 시간도 제품 성능에 포함한다.</p>
> <p>CapCut의 웹 편집기도 타임라인에서 자동 자막을 만들고 수정한다. Clipchamp도 브라우저 편집을 제공하며 공식 제품 페이지에 태블릿 터치 최적화 제약을 안내한다. Xynx가 검증할 경쟁 가설은 한국어 자막 교정, 손가락 편집, 사용자가 선택한 엔진을 한 흐름으로 연결할 때의 완주율과 소요 시간이다. 경쟁 제품과의 속도 우위는 아직 측정 전이다. <a href="https://www.capcut.com/tools/add-subtitles-to-video">CapCut 자막 작업 흐름</a> · <a href="https://clipchamp.com/en/products/">Clipchamp 지원 환경</a></p>
> <h2>코드와 실행 결과에서 확인한 우선순위</h2>
> <ol><li><b>P0 · Node 동봉 서버가 시작 단계에서 실패한다.</b> <code>server.js:260</code>에서 Express 5.3.0에 등록하는 <code>/suno/*</code> 패턴이 예외를 낸다. 서버를 생성하는 테스트 3개가 요청을 처리하기 전에 중단됐다. 정적 웹과 Python 단독 서버는 별도 경로다. 기본 실행을 복구한 뒤 기본 경로와 하위 경로 전달, 정적 자산 응답을 함께 확인한다.</li>
> <li><b>P0 · 첫 작업을 되돌릴 기록이 누락된다.</b> <code>web/js/history.js</code>의 bind가 초기 JSON을 마지막 값으로 저장하고, 직후 before가 같은 JSON을 중복으로 판단한다. 실제 History 모듈로 초기값 1 → 2 편집 후 undo()가 false이고 값 2가 남는 것을 확인했다. UI가 이 모듈을 바인딩하며 AI 배치도 before를 쓴다. 새 문서, 기존 문서 재개, 첫 드래그, AI 배치, Undo 뒤 새 편집의 Redo 무효화를 회귀 사례로 둔다.</li>
> <li><b>P1 · 오프라인 캐시 정리 범위가 넓다.</b> <code>web/sw.js:174</code>는 현재 이름을 제외한 같은 오리진 캐시 전체를, 186행의 초기화는 전체 캐시를 지운다. 같은 도메인의 다른 앱 캐시도 대상이 될 수 있다. 제품 소유 접두어로 제한하고 이웃 앱의 캐시를 넣은 상태로 업데이트와 초기화를 검증한다.</li>
> <li><b>P1 · 기존 검증 자산을 출시 판단에 연결해야 한다.</b> Node 테스트 중 2개는 현재 v29인 셸에 v28 문자열을 요구한다. 필요한 모듈의 오프라인 로드와 API 우회 동작을 검사하면 버전 변경 때 생기는 오경보를 줄일 수 있다. <code>package.json</code>의 build와 lint는 모두 서버 파일의 문법만 확인하며 test 명령은 없다. 반면 <code>tests/render_check.py</code>에는 실제 렌더 픽셀을 검사하는 사례가 있고 <code>tests/e2e_web.py</code>에는 복원과 출력 시나리오가 있다. 기존 자산을 실행 경로에 포함하는 비용 대비 효과가 크다.</li>
> <li><b>P1 · 저장 상태와 처리 위치를 사용자가 판단할 수 있어야 한다.</b> IndexedDB에 원본을 보관하고 프로젝트 JSON도 미러링하는 설계는 강점이다. 저장 공간 부족 시 미디어 보존이 실패할 수 있다. README는 원본 미업로드와 원격 청크 업로드를 함께 설명하며 <code>web/js/export.js:104</code>의 자동 폴백 기본값은 켜져 있다. 설정된 원격 주소가 있을 때의 동작을 대상으로, 파일별 보존 여부와 전송 목적지를 실제 작업 시점에 보여준다.</li>
> <li><b>P2 · 기능 수에 비해 체감 품질의 근거가 적다.</b> 멀티트랙, 키프레임, 컷 편집, 한국어 자동 자막, AI 명령과 MCP가 연결돼 있다. Canvas와 FFmpeg의 합성 구현은 분리돼 있어 같은 프로젝트에서 경계 프레임과 오디오를 비교할 가치가 크다. UI 코드 한 파일이 약 4,900줄이다. 변경 빈도가 높은 가져오기·내보내기 시트부터 동작 테스트를 확보하고 작업 단위로 나눈다.</li></ol>
> <h2>12주 실행 계획</h2>
> <p>전담 개발자 1명과 주 1회 테스트에 참여하는 제작자 그룹을 가정한 일정이다. 아래 숫자는 출시 목표이며 실측 기준값은 1주차에 기록한다.</p>
> <h3>1주 · 누구나 실행할 수 있는 기준 버전</h3>
> <p>첫날 서버 라우트와 기동 검사를 복구한다. 둘째 날 첫 Undo와 드래그 기록을 고친다. 셋째 날 캐시 정리와 버전 고정 검사를 교체한다. 남은 이틀에 단일 테스트 명령과 Windows·Linux CI를 구성하고 대표 소스와 기준 장치를 선정한다. 완료 조건은 깨끗한 체크아웃에서 기본 서버가 뜨고 기존 Node 사례 및 신규 회귀 사례가 양쪽 환경에서 모두 통과하는 것이다.</p>
> <h3>2~3주 · 중단해도 이어지는 편집</h3>
> <p>편집 메타데이터와 원본 미디어의 저장 상태를 구분한다. 용량 부족 시 누락 파일명, 다시 연결할 파일, 즉시 백업할 수 있는 작업 내역을 보여준다. 프로젝트 전환 중 저장, 새로고침, 강제 종료, 다른 탭 동시 편집, 구버전 프로젝트 복원을 조합해 검사한다. 브라우저·로컬 엔진·원격 엔진별 처리 위치를 내보내기 화면과 문서에 일치시킨다. 완료 조건은 성공으로 표시된 저장본 30회 재개에서 누락 0건, 공간 부족 사례 전부에서 누락 식별 및 재연결 성공이다.</p>
> <h3>4~6주 · 눈과 귀로 확인할 수 있는 내보내기 품질</h3>
> <p>기존 렌더 검증에 기준 프로젝트 6개를 연결한다. 전환 경계, 한글 자막 안전영역, 키프레임 확대, V2 단독 구간, 음소거·솔로, 가변 프레임레이트 휴대폰 소스를 포함한다. 같은 시각의 프리뷰와 결과 프레임을 나란히 저장하고 타임코드·오디오 피크로 동기를 비교한다. iPhone Safari, Android Chrome, 데스크톱 Chrome에서 각 10회 실행해 출력 형식, 재생 성공, 실패 지점, 재시도 결과를 남긴다. 목표는 지원한다고 표시한 경로에서 30회 모두 재생 성공, 컷 오차 1프레임 이내, 오디오 기준 피크 오차 50ms 이내다. AI 누끼는 양쪽 모델이 다르므로 경계 품질을 별도로 사람이 평가한다.</p>
> <h3>7~9주 · 한국어 쇼츠 한 편을 완성하는 시간</h3>
> <p>첫 화면에서 샘플로 시작하거나 자신의 영상 3개를 고르게 한다. 무음 컷 후보 듣기, 자막 한 줄 수정, 이전·다음 자막 이동, 9:16 출력까지 한 프로젝트에서 이어지게 한다. 조용한 독백·배경음·고유명사가 들어간 10개 클립에서 원문 대비 글자 오류율과 분당 교정 시간을 기록한다. 6명의 제작자가 기존 흐름과 개선 흐름을 번갈아 사용한다. 목표는 교정 시간 중앙값 30% 단축, 도움 없이 5명 이상 완주다. 편집 중 가장 오래 멈춘 두 단계부터 개선한다.</p>
> <h3>10~12주 · 경쟁 제품과 같은 과제로 검증</h3>
> <p>목표 사용자 12명이 Xynx와 평소 쓰는 편집기로 동급 소스 두 세트를 편집한다. 제품 사용 순서와 소스 세트를 교차 배정하고 기존 숙련도를 기록한다. 첫 실행부터 재생 가능한 MP4까지의 시간, 엔진 설치 시간, 실패한 작업, 자막 수정량을 기록한다. 1주 뒤에는 각자의 실제 콘텐츠로 다시 쓰는지 확인한다. 베타 확대 조건은 Xynx에서 10명 이상 독립 완주, 두 도구 모두 성공한 사람의 짝지은 완성 시간 중앙값 20% 단축, 6명 이상 실제 작업 재사용이다. 소표본 결과이므로 전체 시장 우위로 일반화하지 않는다.</p>
> <h2>출시 결정과 다음 투자</h2>
> <p>서버 기동·작업 복원·결과 파일 재생 중 하나라도 반복 실패하면 해당 경로를 고친 뒤 베타를 확대한다. 성능 목표는 PRD의 프리뷰 30fps와 13초 1080×1920 렌더 60초를 출발점으로 삼고, 기기·코덱·레이어 수를 함께 기록한다. 긴 타임라인에서 스크럽 지연이 집중되면 프록시 미디어나 타임라인 가상화를 작은 실험으로 비교한다. 엔진 설치에서 이탈하면 설치·연결 진단을, 자막 교정이 시간을 차지하면 자막 탐색과 수정 UX를 다음 분기 첫 투자로 정한다.</p>
> <h2>검증 범위와 재현 방법</h2>
> <p>저장소 HEAD를 별도 작업 폴더에 풀어 Node 22.16.0, Python 3.10.8, Express 5.3.0에서 검사했다. npm으로 의존성을 설치하고 PYTHON을 실제 python.exe로 지정한 뒤 루트와 tests 폴더의 14개 *.test.js를 node --test로 실행했다. 182건 중 177건 통과, 5건 실패, 건너뜀 0건이다. 첫 Undo 재현은 별도 모듈 검사이며 이 집계에 포함되지 않는다. 원본 저장소는 변경하지 않았다. 실기기 편집, 전체 브라우저 E2E, 픽셀 렌더 스위트, 유료 AI 연동, 경쟁 제품 작업 시간은 이번에 실측하지 않았다.</p></main>
> '@ | Set-Content outputs/XynxWebEditor-roadmap.html -Encoding utf8
> Get-Item outputs/XynxWebEditor-roadmap.html | Select-Object Name,Length`
>
> </details>
</details>

**XynxWebEditor는 기능이 풍부한 베타 단계입니다.** 모바일 멀티트랙 편집, 한국어 자동 자막, 무음 컷, 로컬 FFmpeg 출력까지 한 프로젝트 안에 갖췄습니다. 지금 가장 가치가 큰 투자는 **첫 편집을 되돌리고, 작업을 다시 열고, 미리 본 대로 MP4를 받을 수 있게 만드는 것**입니다.

[프로젝트 평가 및 12주 상세 로드맵 열기](</C:/Users/Kyu/Documents/Codex/2026-12-02/d-codes-502-toy-projects-xynxwebeditor/outputs/XynxWebEditor-roadmap.html>)

### 먼저 고칠 문제

`main`의 `deb482b`를 별도 폴더에서 검증했습니다. Node 테스트 **182건 중 177건 통과, 5건 실패**였고, 별도 검사에서 첫 Undo 문제도 재현했습니다.

| 우선순위 | 확인한 내용 | 사용자에게 미치는 영향 |
|---|---|---|
| **P0** | Express 5.3.0이 `/suno/*` 경로 등록 중 예외를 냅니다. 테스트 3건이 같은 원인으로 실패했습니다. | 기본 Node 서버가 시작되지 않아 이 경로로는 편집기를 열 수 없습니다. |
| **P0** | 편집 기록 초기화 직후 첫 변경을 중복으로 판단합니다. 실제 History 모듈에서 값을 바꾼 뒤 `undo()`가 `false`를 반환했습니다. | 새 작업에서 첫 실수를 바로 되돌릴 수 없습니다. AI 일괄 편집도 같은 기록 함수를 사용합니다. |
| **P1** | 서비스 워커가 업데이트할 때 현재 버전을 제외한 같은 도메인의 캐시를 모두 정리합니다. 테스트 2건은 이미 바뀐 v28 문자열을 요구합니다. | 같은 도메인의 다른 앱 캐시까지 지울 수 있습니다. 현재 테스트는 이 동작보다 버전 이름의 변경을 먼저 잡습니다. |

### 최고가 될 목표와 순서

첫 목표 고객으로 **한국어 쇼츠를 매주 만드는 1인 제작자**를 제안합니다. CapCut도 웹 자동 자막을 제공하므로, 경쟁력을 판단할 과제는 **“휴대폰 영상 3개로 30초 쇼츠를 만들고, 한글 자막을 교정해, 재생 가능한 MP4를 받기까지 얼마나 걸리는가”**입니다. 로컬 엔진 설치가 필요하다면 그 시간도 포함해야 합니다. [CapCut 공식 자막 작업 흐름](https://www.capcut.com/tools/add-subtitles-to-video)

| 기간 | 핵심 작업 | 제안하는 완료 기준 |
|---|---|---|
| **1주** | 서버 기동, 첫 Undo, 캐시 삭제 범위를 수정하고 기본 테스트 명령과 CI 구성 | 깨끗한 Windows·Linux 환경에서 기동 및 회귀 테스트 통과 |
| **2~3주** | 원본 미디어의 저장 여부 표시, 누락 파일 재연결, 프로젝트 전환·강제 종료 후 복원 | 저장 성공으로 표시한 프로젝트 30회 재개에서 누락 0건 |
| **4~6주** | 같은 프로젝트의 프리뷰와 출력물을 비교하고 iPhone·Android·데스크톱에서 재생 검증 | 지원 경로 30회 출력·재생 성공, 컷 오차 1프레임 이내, 오디오 동기 오차 50ms 이내 |
| **7~9주** | 무음 컷 검토부터 한글 자막 교정과 세로 출력까지의 흐름 개선 | 제작자 6명 중 5명 이상 도움 없이 완주, 자막 교정 시간 중앙값 30% 단축 |
| **10~12주** | 제작자 12명이 평소 쓰는 편집기와 Xynx에서 같은 난도의 과제를 수행 | 10명 이상 독립 완주, 완성 시간 중앙값 20% 단축, 1주 뒤 6명 이상 실제 작업에 재사용 |

**이번 주 첫 작업은 서버 기동 복구와 첫 Undo 회귀 테스트입니다.** 두 문제가 해결되면 같은 버전에서 쇼츠 한 편의 최초 완성 시간을 측정해 이후 개선의 기준으로 삼을 수 있습니다.

일정은 전담 개발자 1명 기준이며 표의 수치는 제안 목표입니다. 실기기 성능, 전체 브라우저 E2E, 렌더 픽셀 비교, 유료 AI 연동과 경쟁 제품 대비 속도는 이번 평가에서 실측하지 않았습니다. 원본 저장소는 변경하지 않았습니다.

> 그전체가 되게 구현이 되어있는지 검토하고 더 완벽하게구현되려면 뭐가 필요한지 말해주고 기술 로드맵을 잡아

<details><summary>4 previous messages</summary>

> 앞선 로드맵의 각 항목을 실제 코드와 대조하고, 편집·저장·렌더가 이어지는 경로를 검증하겠습니다. 이미 구현된 부분과 추가 개발이 필요한 부분을 구분해 기술 로드맵에 반영하겠습니다.
>
> <details><summary>Ran 17 commands</summary>
>
> - Ran `rg -n 'saveProject|saveMedia|flush|prune|beforeunload|visibilitychange|persist\(|estimate\(|broadcastChannel|BroadcastChannel|relink|다시 연결|원본 연결' web/js/{storage,ui,main}.js`
> - Ran `rg -n 'function |async ' web/js/export.js | Select-Object -Last 75; rg -n '^def |^class ' local/render.py | Select-Object -Last 72`
> - Ran `Get-Content tests/sample-project.json -Encoding utf8 -TotalCount 60; rg -n 'def test|def main|^def run' tests/render_check.py; Get-Command ffmpeg; python -c "import importlib.util as u;print({x:bool(u.find_spec(x)) for x in ['playwright','PIL','numpy']})"`
> - Ran `git rev-parse --short HEAD; git status --short; rg -n 'def main|argparse|subprocess|PASS|FAIL|chromium|python3|executable_path' tests/render_check.py tests/e2e_web.py | Select-Object -Last 60`
> - Ran `$env:PYTHONUTF8='1'; python -u tests/render_check.py --keep *> ../render-audit.log; Get-Content -Encoding utf8 ../render-audit.log -Tail 18`
> - Ran `Get-Content -Encoding utf8 tests/e2e_web.py | Select-Object -Skip 240 -First 68; rg -n 'saveMedia|flush|beforeunload|visibilitychange|BroadcastChannel|relink|다시 연결|원본 연결' web/js | Select-Object -First 65; Get-Content -Encoding utf8 web/js/export.js | Select-Object -Skip 344 -First 86; Get-Content -Encoding utf8 web/js/export.js | Select-Object -Skip 630 -First 105`
> - Ran `Get-Content work/render-audit.log -Encoding utf8 -Tail 9; Test-Path 'C:/Program Files/Google/Chrome/Application/chrome.exe'; Get-Content -Encoding utf8 work/audit/web/js/storage.js | Select-Object -Skip 235 -First 26; Get-Content -Encoding utf8 work/audit/web/js/ui.js | Select-Object -Skip 4430 -First 37; rg -n 'hashLimit|uploadFile\(|signal.aborted' work/audit/web/js/export.js; rg -n 'STATIC_PORT|RENDER_PORT|SHOT_DIR' work/audit/tests/e2e_web.py | Select-Object -First 8`
> - Ran `$env:PYTHONUTF8='1'; $env:XYNX_CHROME='C:/Program Files/Google/Chrome/Application/chrome.exe'; python -u tests/e2e_web.py --keep *> ../browser-audit.log; Get-Content ../browser-audit.log -Encoding utf8 -Tail 15`
> - Ran `py -0p; Get-Command uv -ErrorAction SilentlyContinue; Get-Content work/render-audit.log -Encoding utf8 -Tail 8; rg -n 'fromJSON|collect.*Media|referencedMedia|mediaIds' work/audit/web/js/storage.js work/audit/web/js/state.js | Select-Object -Last 25`
> - Ran `Get-Content -Encoding utf8 work/audit/tests/e2e_web.py | Select-Object -Skip 1435 -First 20; Get-Content -Encoding utf8 work/audit/web/js/storage.js | Select-Object -Skip 295 -First 15; rg -n 'Python 3|3\.10|3\.12' work/audit/local/README.md work/audit/README.md; rg -n '결과|건너|스킵' work/render-audit.log`
> - Ran `$f='tests/e2e_web.py'; $s=[IO.File]::ReadAllText((Resolve-Path $f)); $s=[regex]::Replace($s,'\{(\w+)\[''id''\]\}','{$1["id"]}'); [IO.File]::WriteAllText((Resolve-Path $f),$s)
> $env:PYTHONUTF8='1'; $env:XYNX_CHROME='C:/Program Files/Google/Chrome/Application/chrome.exe'; python -u tests/e2e_web.py --keep *> ../browser-retry.log; Get-Content ../browser-retry.log -Encoding utf8 -Tail 14`
> - Ran `$f='tests/e2e_web.py'; $s=[IO.File]::ReadAllText((Resolve-Path $f)); $s=[regex]::Replace($s,'(?m)^(.*?f".*)\{(\w+)\["id"\]\}(.*)$', '$1{$2[''id'']}$3'); [IO.File]::WriteAllText((Resolve-Path $f),$s); $env:PYTHONUTF8='1'; $env:XYNX_CHROME='C:/Program Files/Google/Chrome/Application/chrome.exe'; python -u tests/e2e_web.py --keep *> ../browser-retry.log; Get-Content ../browser-retry.log -Encoding utf8 -Tail 12`
> - Ran `Get-Content -Encoding utf8 work/browser-retry.log -Tail 18; Get-Content -Encoding utf8 work/render-audit.log -TotalCount 26; rg -n '취소|cancel|AbortController' work/audit/web/js/ui.js | Select-Object -Last 30; rg -n '캡션|교정|자막 목록|SRT|\.srt|자막 편집|무음.*미리' work/audit/web/js/ui.js work/audit/web/js/autocut.js | Select-Object -First 15`
> - Ran `Get-Content -Encoding utf8 work/audit/web/js/export.js | Select-Object -Skip 493 -First 57; Get-Content work/browser-retry.log -Encoding utf8 -Tail 6; rg -n '^  ❌|오류|Traceback' work/browser-retry.log | Select-Object -Last 10; rg -n 'def probe|길이.*일치|확장 렌더 길이' work/audit/tests/render_check.py`
> - Ran `Get-Content -Encoding utf8 work/browser-retry.log -Tail 16; rg -n '전환 구간에서|영상→영상 전환|aPlaying|bPlaying' work/audit/tests/e2e_web.py; rg -n 'revision|transaction|async function saveProjectNow|async function saveProjectRecord' work/audit/web/js/storage.js; rg -n 'remote|upload' work/audit/web/js/ui.js | Select-Object -Last 15; rg -n 'unittest|def main|mock' work/audit/tests/test_suno_mcp.py | Select-Object -Last 10`
> - Ran `Get-Content -Encoding utf8 work/audit/tests/e2e_web.py | Select-Object -Skip 560 -First 45; rg -n 'sourceFor|library.get' work/audit/web/js/player.js | Select-Object -First 20; Get-Content work/browser-retry.log -Encoding utf8 -Tail 12; rg -n 'port|PORT' work/audit/tests/test_suno_mcp.py | Select-Object -Last 12`
> - Ran `$env:PYTHONUTF8='1'; python -u tests/test_suno_mcp.py *> ../suno-audit.log; Get-Content -Encoding utf8 ../suno-audit.log -Tail 5; Get-Content -Encoding utf8 ../browser-retry.log -Tail 5`
>
> </details>
>
> FFmpeg 렌더 검사는 50개 모두 통과했고, 브라우저에서도 12.3초짜리 세로 MP4와 오디오 출력을 확인했습니다. 반면 확장 렌더 사례는 예상보다 0.20초 길어도 현재 테스트를 통과합니다. 이번 로드맵에는 이런 차이를 잡는 프레임 단위 검사와, 누락된 원본을 모든 트랙에서 복구하는 작업을 넣겠습니다.
>
> <details><summary>Ran 4 commands</summary>
>
> - Ran `Get-Content -Encoding utf8 work/browser-retry.log -Tail 10; rg -n '❌' work/browser-retry.log | Select-Object -Last 12; rg -n 'surface|sourceFor|videoFor' work/audit/web/js/player.js work/audit/web/js/media.js | Select-Object -First 22; rg -n 'async function .*Project|function flushProject|function saveProjectNow' work/audit/web/js/storage.js | Select-Object -Last 25`
> - Ran `Get-Content work/browser-retry.log -Encoding utf8 -Tail 7; rg -n 'cached.*0|재전송|새로고침.*복원' work/browser-retry.log | Select-Object -First 9; Get-Content -Encoding utf8 work/audit/web/js/storage.js | Select-Object -Skip 675 -First 42; rg -n 'ffprobe|0.4|5.8' work/audit/tests/render_check.py | Select-Object -Last 8`
> - Ran `ffprobe -v error -show_entries stream=codec_type,duration,nb_frames,avg_frame_rate:format=duration -of json work/audit/tests/out/render-check-extension.mp4; Get-Content work/browser-retry.log -Encoding utf8 -Tail 7; rg -n 'total2|expected =' work/audit/tests/render_check.py`
> - Ran `Get-Content work/browser-retry.log -Encoding utf8 -Tail 12; rg -n '❌' work/browser-retry.log | Select-Object -Last 12; Get-Content -Encoding utf8 work/audit/tests/render_check.py | Select-Object -Skip 217 -First 53; Get-Content -Encoding utf8 work/audit/web/js/media.js | Select-Object -Skip 464 -First 14`
>
> </details>
</details>

**대표 작업은 끝까지 구현돼 있습니다.** `deb482b` 기준으로 Chrome에서 영상·사진 가져오기 → 타임라인 편집 → 자막·BGM 추가 → 프로젝트 다시 열기 → Python 엔진으로 **1080×1920, 12.3초, 오디오 포함 MP4 출력**까지 확인했습니다. 같은 프로젝트를 다시 렌더했을 때는 원본 4개가 모두 캐시에 적중해 재전송량이 **0바이트**였습니다.

**출시를 막는 지점은 기본 Node 서버의 기동 실패와 첫 편집의 Undo 누락입니다.** 그다음 우선순위는 원본이 일부 사라진 프로젝트의 복구, 프리뷰와 출력의 시간 일치, 모바일 실기기 검증입니다. 현재 코드에는 이 작업들의 기반이 있어 전면 재작성할 이유는 없습니다.

## 어디까지 구현됐는가

| 영역 | 확인한 구현 | 남은 문제 |
|---|---|---|
| **실행·배포** | 정적 웹과 Python 엔진 조합으로 실제 편집·출력 성공 | 기본 `npm start` 경로는 `server.js:260`의 `/suno/*` 라우트를 Express 5.3.0이 거부해 서버 생성 단계에서 실패 |
| **타임라인·Undo** | 분할, 트림, 순서 변경, 복제, 자막 드래그, 멀티트랙 조작이 브라우저에서 동작 | `history.js`가 초기 상태를 중복으로 판단해 첫 변경 직전 기록을 건너뜀. 초기값을 바꾼 뒤 `undo()`가 `false`인 사례 재현 |
| **저장·복원** | IndexedDB 원본 보관, 프로젝트 JSON 저장·열기, 새로고침 복원, 빈 클립에 원본 다시 연결까지 구현 | `media.js:226`은 `saveMedia()`의 실패 반환값을 사용하지 않음. `ui.js:4458` 부근의 JSON 열기 경로는 누락 개수를 `project.clips`에서만 계산해 **V2·PIP·BGM·A2만 누락된 프로젝트**를 안내에서 놓칠 수 있음 |
| **프리뷰·렌더** | FFmpeg 검사 **50/50 통과**. 크로마키, PIP, 키프레임, 페이드, 역재생, V2 합성을 실제 출력 픽셀로 확인 | 확장 사례의 영상 클립 합은 **5.80초**, 마지막 자막 끝은 **6.00초**, 실제 출력은 **180프레임·6.00초**. 테스트는 5.80초를 기대하면서 0.40초 오차를 허용함. 프로젝트 종료 시각의 명세와 테스트가 일치해야 함 |
| **업로드·내보내기** | 병렬 청크 업로드와 캐시 재사용이 브라우저에서 동작 | `export.js:346`은 64MiB 초과 파일에 이름·크기·수정 시각을 캐시 키로 사용함. 같은 메타데이터를 가진 다른 파일을 구분할 수 없음. 청크 요청에도 취소 신호가 전달되지 않음 |
| **AI·음악** | 모의 엔진으로 한국어 자막의 타임라인 삽입, 누끼 마스크 합성, Suno 연결·생성 UI 흐름 확인 | 실제 한국어 음성인식 정확도, 실제 누끼 경계 품질, 유료 Suno 생성은 미측정. Suno 모의 연동 검사는 **61건 통과**, Windows에서 POSIX 파일 권한 `0600`을 기대하는 검사 **1건 실패**. Windows 권한은 ACL로 별도 확인 필요 |
| **모바일·PWA** | 모바일 크기의 타임라인, 트랙 조작, PWA 셸과 아이콘 검증 | Chrome의 iOS 세로 모의 환경에서 하단 안전영역 검사 실패. 실기기 Safari에서 버튼을 누를 수 있는지 확인해야 함. `sw.js:174,186`의 캐시 삭제 범위도 같은 도메인의 다른 앱까지 포함 |

브라우저 E2E 결과는 **215건 통과, 3건 실패**입니다. 실패 3건은 전환 재생 2건과 iOS 안전영역 1건입니다. 전환 테스트는 보관함의 `video` 요소를 읽지만 실제 재생 코드는 클립별 요소를 따로 만듭니다. 따라서 전환 재생 결함 여부는 **클립별 재생 요소와 실제 합성 프레임**을 관찰해 판정해야 합니다. E2E 원본은 Python 3.10에서 문자열 문법 오류로 시작되지 않아 별도 검사본의 따옴표를 조정해 실행했습니다. 제품 코드와 원본 저장소는 변경하지 않았습니다.

## 기술 로드맵

전담 개발자 1명을 가정한 **12주 계획**입니다. 아래 수치는 출시를 판단할 목표입니다.

| 기간 | 구현할 작업 | 완료를 판단할 기준 |
|---|---|---|
| **1주 · 실행과 편집 기록** | Express 라우트를 수정하고 기본 서버의 실제 기동 검사를 CI에 추가. `history.js`에서 첫 편집·드래그·AI 일괄 편집의 기록 규칙을 정리. 서비스 워커 삭제 대상을 제품 캐시로 한정. Python 테스트 지원 버전 명시 | Windows·Linux의 깨끗한 체크아웃에서 서버 기동. 새 문서 첫 편집과 AI 일괄 편집을 각각 Undo 한 번으로 복원. Undo 후 새 편집 시 이전 Redo 제거. PWA 업데이트 후 이웃 앱의 캐시 보존 |
| **2~3주 · 프로젝트 복구** | `storage.js`에 이미 있는 전체 트랙의 미디어 참조 수집 로직을 재사용해 누락 목록 생성. 원본별 저장 성공 여부를 UI로 전달. 프로젝트 ID와 저장 버전을 저장 요청 시점에 고정하고 오래된 쓰기가 최신 편집을 덮지 않게 처리 | V1·V2·PIP·A2·BGM 원본을 각각 누락시킨 프로젝트에서 정확한 파일을 식별·재연결. 용량 초과 상태에서 미저장 파일명 표시. 강제 종료·프로젝트 전환·두 탭 동시 편집을 포함한 30회 복원에서 저장 완료로 표시된 작업의 유실 0건 |
| **4~5주 · 프리뷰와 출력의 일치** | JS `state.js`와 Python `render.py`가 함께 읽는 기준 프로젝트를 도입. 마지막 자막·오디오가 영상보다 길 때의 종료 규칙을 정의. 전환 직전·중간·직후의 프레임, 자막 위치, 오디오 피크를 비교. 전환 E2E의 관찰 대상 수정 | 동일 입력에서 프로젝트 종료 프레임이 일치. 컷 경계 오차 1프레임 이내, 오디오 기준 피크 오차 50ms 이내. 실패 시 해당 시각의 프리뷰·출력 이미지를 나란히 확인 가능 |
| **6~7주 · 대용량 파일과 취소** | 대용량 파일을 청크 단위로 읽으며 내용 해시 계산. 업로드 검사·청크 전송·렌더 요청에 취소 신호 전달. 재시도 시 이미 받은 청크를 재사용하고, 서버 작업의 취소 상태를 확인할 수 있게 구현 | 이름·크기·수정 시각이 같은 서로 다른 영상이 정확히 구별됨. 업로드 취소 뒤 새 청크 전송 0건. 연결 중단 후 빠진 청크만 전송해 완성된 파일의 해시가 원본과 일치 |
| **8~9주 · 모바일과 한국어 편집** | iPhone Safari·홈 화면 PWA, Android Chrome에서 세로 타임라인·키보드·하단 툴바·출력 검증. 실제 한국어 음성에 자동 자막을 적용하고 고유명사, 숫자, 배경음 사례의 오류와 교정 시간 측정. 가장 오래 걸리는 교정 동작부터 개선 | 지정 기기에서 자막 입력 중에도 재생·확정 버튼 조작 가능. 한국어 클립 10개의 글자 오류율과 분당 교정 시간 기록. 제작자 6명 중 5명 이상이 도움 없이 한 편 출력 |
| **10~12주 · 출시 판정** | 브라우저 단독·로컬 Python·Node 동봉·원격 엔진별 지원 기능과 실제 처리 위치를 정리. 지원 기기에서 반복 출력하고 실제 제작자가 자기 원본으로 편집·재개·재출력 | 지원 대상으로 표시한 경로에서 30회 출력·재생 성공. 제작자 12명 중 10명 이상 독립 완주. 일주일 뒤 6명 이상이 자신의 다음 영상에 재사용 |

**첫 스프린트는 세 개의 작은 PR로 시작하는 것이 좋습니다.** ① Node 기동과 라우트 회귀 검사, ② 첫 Undo와 AI 배치 복원, ③ 전환 테스트가 실제 재생 요소를 검사하도록 수정하는 작업입니다. 이 세 가지가 끝나면 개발자는 정상 기동하는 버전에서 편집 결과를 되돌릴 수 있고, 이후 렌더 변경이 사용자 화면을 깨뜨렸는지도 판단할 수 있습니다.
