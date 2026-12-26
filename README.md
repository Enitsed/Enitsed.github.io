# enitsed.github.io

정슬기(SeulGi Jeong) — Backend · DevOps · Smart Contract Developer 포트폴리오 & 블로그.

## 개발

```bash
export PATH="/c/tools/ruby34/bin:$PATH"   # Windows Git Bash 기준
bundle install
bundle exec jekyll serve                   # http://localhost:4000
```

## 콘텐츠 관리

- 회사 프로젝트는 `_data/projects.yml`, 개인 프로젝트는 `_data/side_projects.yml`에 기록한다. `featured`는 홈 노출 여부, `highlights`는 카드에 표시할 성과다. 상세 사례는 `work/` 아래에 만들고 `case_study`로 연결한다.
- 기술 스택과 경력은 `_data/skills.yml`과 `_data/timeline.yml`에서 관리한다. 타임라인의 `projects`는 해당 기간의 상세 사례로 연결된다.
- 추천 글, 주제별 태그와 시리즈 순서는 `_data/journal.yml`에서 편집한다. 프로젝트 상세의 `related_posts`에 글 주소를 추가하면 해당 글에도 프로젝트 링크가 생긴다.
- 글은 `_posts/YYYY-MM-DD-slug.md`로 작성한다. 글 주소와 댓글은 날짜를 제외한 슬러그를 공유한다. 한 번 발행한 슬러그는 유지하고 `tags`와 `page2` 같은 페이지 번호는 피한다.
- 글의 제목, 요약과 태그는 빌드 시 `/blog/search.json`에 들어간다. 본문 소제목은 Markdown `##`, `###`로 작성한다.
- Stars 목록은 `assets/data/starred.json`에서 갱신한다. `total`은 `repos` 길이, 각 저장소의 마지막 값은 `nodes`에 있는 분류 번호다. 새 데이터 반영 후 분류와 검색 결과를 함께 확인한다.
- 스타일은 `assets/css/main.scss`가 불러오는 SCSS 파일에서 관리한다.

## 이력서와 공유 이미지

경력이나 기술을 수정한 뒤에는 이력서를 다시 생성한다. 홈의 데이터 흐름도나 공유 문구를 수정했다면 공유 이미지도 갱신한다. 생성한 두 파일은 저장소에 포함하며, 일반 Jekyll 빌드에는 Node.js가 필요하지 않다.

별도 도구 폴더에 `playwright-core`를 설치하고 `NODE_PATH`를 그 폴더의 `node_modules`로 지정한다. 기본 브라우저는 Microsoft Edge다. Chrome을 사용할 때는 `BROWSER_CHANNEL=chrome`으로 설정한다. Ruby, Node.js와 한글 글꼴이 있는 환경에서 저장소 루트에서 실행한다.

```bash
node script/print-resume.cjs    # assets/resume.pdf
node script/render-share.cjs   # assets/img/og-default.png
```

이력서는 A4 한 장에 맞춰져 있다. 상단 소개와 대표 프로젝트 링크는 생성 스크립트에 있으므로 경력 내용과 함께 확인한다. 브라우저에서 PDF의 한글과 링크, 공유 이미지의 1200×630 비율도 확인한다.

## 댓글과 글 발행

글 열람과 검색은 정적 파일만 사용한다. 댓글은 Supabase Auth와 Postgres를 사용하며 테이블과 정책은 `supabase/schema.sql`에 있다. `_config.yml`의 공개 프로젝트 URL, publishable key, 관리자 ID, 로그인 공급자 목록을 해당 프로젝트와 맞춘다.

`/admin/`에서 발행하면 `supabase/functions/publish-post/`가 관리자 계정을 확인하고 GitHub에 새 글을 커밋한다. 함수의 `GITHUB_TOKEN`, `ADMIN_USER_ID`, `GITHUB_REPO`, `GITHUB_BRANCH`는 Supabase에서 관리한다. GitHub 토큰은 사이트 설정에 넣지 않는다. 로컬 화면에서도 발행하면 연결된 저장소에 실제 커밋이 만들어질 수 있다.

초안은 **초안 파일 저장**으로 JSON 파일을 내려받아 보관한다. 페이지를 닫거나 직접 로그아웃하기 전에 저장한다. 세션이 만료되면 같은 계정으로 돌아올 때 작성하던 내용을 복구할 수 있다. 이 탭에서 다시 로그인할 때 동의하면 로그인 화면을 거치는 동안 초안을 탭의 세션 저장소에 임시 보관한다. 미리보기는 기본 Markdown 서식만 지원한다. 기존 글 수정 링크는 GitHub의 `master` 브랜치 편집기를 연다.

발행 함수는 브랜치의 파일명을 기준으로 중복을 확인한다. 직접 Git으로 추가한 글에 별도의 `slug`나 `permalink`를 설정하면 파일명만으로는 충돌을 알 수 없다. 날짜가 바뀌는 시점의 동시 발행이나 직접 푸시 역시 사전 검사와 커밋 사이에 끼어들 수 있다. 이때는 아래 빌드 검사를 통해 실제 출력 경로를 확인한다.

## 매일 발행 확인

Claude의 글 작성 예약과 별도로 [Check daily blog publication](https://github.com/Enitsed/Enitsed.github.io/actions/workflows/check-daily-post.yml)이 매일 한국 시간 오전 9시 37분에 실행된다. GitHub Actions 사정에 따라 늦어질 수 있다. 점검 코드 변경을 `master`에 푸시하거나 Actions에서 `master`를 선택해 수동 실행해도 같은 검사를 한다.

- 한국 시간 기준 최근 7일을 확인한다. 오전 8시 전에는 어제까지, 그 이후에는 오늘까지 검사한다. 날짜별로 `_posts/YYYY-MM-DD-slug.md` 형식의 글이 하나 이상 있어야 한다. 슬러그는 영문 소문자와 숫자를 하이픈으로 연결한다.
- 날짜별 글이 `master`에 있는지 확인하고, 각 글의 날짜와 주소를 공개 검색 목록과 대조한다. 실제 페이지의 HTTP 응답, 글 본문 영역과 대표 주소도 검사한다. 사이트 응답이 늦으면 30초, 60초 뒤에 다시 확인한다.
- 누락 시 실행 요약에 날짜와 실패 원인이 표시된다. 이메일과 웹 알림은 [GitHub Actions 알림 설정](https://github.com/settings/notifications)을 따른다. 자동 재발행이나 브랜치 병합은 하지 않는다.

글이 누락되면 먼저 해당 날짜의 작성 기록과 작업 브랜치를 확인한다. 동일한 글이 이미 공개됐는지 확인한 뒤 필요한 원문만 복원한다. 저장소에 글이 있다면 Pages 배포 결과와 검색 목록을 먼저 확인한다. 수정 후 위 워크플로에서 `Run workflow`로 다시 검사할 수 있다.

로컬 검사는 현재 체크아웃의 커밋과 **공개 사이트**를 대조한다. 아직 커밋하지 않은 파일은 검사 대상에 포함되지 않는다. Python 3, Git, curl을 이용한다.

```bash
python -B -m unittest discover -s script -p test_check_daily_post.py
python -B script/check_daily_post.py
```

## 검증과 배포

```bash
JEKYLL_ENV=production bundle exec ruby script/check-site.rb
```

PowerShell에서는 `$env:JEKYLL_ENV = 'production'`을 설정한 다음 `bundle exec ruby script/check-site.rb`를 실행한다.

검사 스크립트는 임시 폴더에 빌드하고 중복 슬러그, 예약 주소, 출력 경로 충돌, 내부 링크와 앵커를 검사한다. `master` 대상 PR과 푸시에 같은 검사가 실행된다. 푸시 후 검사는 이미 시작한 Pages 배포를 차단하지 않는다.

Deno로 실제 발행 없이 함수 동작을 테스트할 수 있다.

```bash
deno test --no-lock --deny-net supabase/functions/publish-post/index_test.ts
```

GitHub Pages가 `master` 브랜치를 자동 빌드·배포한다. Supabase Edge Function은 사이트와 별도로 배포한다.
