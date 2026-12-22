---
layout: post
title: "로그인하고 원래 보던 화면으로 보내줬을 뿐인데 — 오픈 리다이렉트와 돌아갈 주소 검증"
date: 2026-12-23
tags: [backend, security, auth, typescript, web]
excerpt: "로그인·로그아웃·소셜 로그인 뒤에 돌려보낼 주소를 쿼리 파라미터로 받을 때 생기는 오픈 리다이렉트를, startsWith 검사가 뚫리는 입력들과 URL 파서로 출처를 비교하는 검증 함수, 소셜 로그인 state에 돌아갈 주소를 묶는 방법, 프론트엔드에서 같은 값을 다룰 때의 XSS까지 코드로 정리한다."
---

로그인이 필요한 화면에 들어가면 로그인 페이지로 보냈다가, 로그인이 끝나면 원래 화면으로 돌려보냅니다. 흔하고 친절한 기능입니다.
그런데 그 "원래 화면"을 `?next=` 같은 쿼리 파라미터로 받는 순간, 우리 도메인이 남의 사이트로 가는 징검다리가 됩니다.

검사를 안 한 경우보다, `startsWith("/")` 정도로 검사해두고 안심한 경우가 더 흔합니다.
어떤 입력이 그 검사를 통과하는지부터 보고, 검증을 어디서 어떻게 할지 정리합니다.

## 왜 이게 문제인가

공격자는 이런 링크를 만듭니다.

```text
https://app.example.com/login?next=//evil.example/login
```

링크의 도메인은 진짜입니다. 메일이나 메신저로 받은 사람이 주소를 확인해도 의심할 이유가 없습니다.
진짜 로그인 화면에서 진짜로 로그인하고 나면, 서버가 공격자의 사이트로 보내줍니다. 거기에는 "세션이 만료됐습니다, 다시 로그인하세요"라는 똑같이 생긴 화면이 기다립니다.

피싱만이 아닙니다. 리다이렉트할 때 뭔가를 붙여서 보내는 흐름이라면 피해가 직접적입니다.

- 서브도메인 간 SSO에서 돌아갈 주소 뒤에 일회용 코드나 토큰을 붙여 넘기는 경우
- 이메일 로그인 링크를 처리한 뒤 토큰을 프래그먼트에 담아 돌려보내는 경우
- OAuth 제공자 쪽 `redirect_uri` 를 느슨하게 맞추는 경우

이때 돌아갈 주소가 공격자 것이면, 인증 정보가 공격자 서버로 그대로 배달됩니다.

## startsWith 검사가 뚫리는 입력들

가장 흔한 첫 시도는 "슬래시로 시작하면 내부 경로"라는 판단입니다.

```typescript
// 하지 말 것
if (typeof next === "string" && next.startsWith("/")) {
  return res.redirect(next);
}
```

브라우저는 `Location` 헤더 값을 **현재 주소를 기준으로 URL 파서가 해석**합니다. 이 파서는 사람이 기대하는 것보다 관대합니다.
Node.js의 `URL` 은 브라우저와 같은 WHATWG URL 표준을 따르니, 같은 해석을 직접 확인할 수 있습니다.

```typescript
const base = "https://app.example.com/login";
const resolve = (s: string) => new URL(s, base).href;

resolve("/classes/3");                          // https://app.example.com/classes/3
resolve("//evil.com");                          // https://evil.com/
resolve("/\\evil.com");                         // https://evil.com/
resolve("/\t/evil.com");                        // https://evil.com/
resolve("/..//evil.com");                       // https://app.example.com//evil.com
resolve("https://app.example.com.evil.com/");   // https://app.example.com.evil.com/
resolve("https://app.example.com@evil.com/");   // https://evil.com/
```

하나씩 보면 이렇습니다.

- `//evil.com` 은 **스킴 상대 URL**입니다. 현재 스킴만 빌려오고 호스트는 바뀝니다. 슬래시로 시작하니 위 검사를 통과합니다.
- `/\evil.com` 은 `http`·`https` 같은 특수 스킴에서 **역슬래시를 슬래시로 취급**하기 때문에 `//evil.com` 과 같아집니다. "두 번째 글자가 슬래시가 아니면 통과" 같은 보강도 여기서 뚫립니다.
- `/\t/evil.com` 은 파서가 **탭과 줄바꿈을 지우고** 해석하기 때문에 역시 `//evil.com` 이 됩니다.
- `/..//evil.com` 은 같은 출처로 해석되지만, 경로가 `//evil.com` 으로 정리됩니다. 이 경로만 떼어 다시 `Location` 에 넣으면 그때 스킴 상대 URL이 됩니다. 뒤에서 이 경우를 다시 봅니다.

절대 URL을 받으면서 문자열로 비교하는 방식도 같은 운명입니다.
`startsWith("https://app.example.com")` 은 `app.example.com.evil.com` 을 통과시키고, `@` 앞부분은 호스트가 아니라 사용자 정보로 해석되므로 `app.example.com@evil.com` 도 통과시킵니다. `includes("example.com")` 은 말할 것도 없습니다.

결론은 하나입니다. **문자열로 판단하지 말고, 브라우저와 같은 파서로 해석한 결과로 판단한다.**

## 출처를 비교하는 검증 함수

해석은 `URL` 에 맡기고, 해석된 결과의 `origin` 이 우리 것인지만 봅니다.

```typescript
const APP_ORIGIN = "https://app.example.com";

export function safeReturnPath(input: unknown, fallback = "/"): string {
  if (typeof input !== "string" || input.length === 0 || input.length > 2048) {
    return fallback;
  }

  let url: URL;
  try {
    url = new URL(input, APP_ORIGIN);
  } catch {
    return fallback;
  }

  if (url.origin !== APP_ORIGIN) return fallback;

  const path = url.pathname + url.search + url.hash;
  if (path.startsWith("//")) return fallback;

  return path;
}
```

몇 군데가 의도된 것입니다.

**`typeof` 검사.** Express의 기본 쿼리 파서는 `?next=/a&next=/b` 를 배열로 만듭니다. 쿼리 값이 늘 문자열이라고 가정하면 엉뚱한 곳에서 터집니다.

**출처 비교.** `origin` 은 스킴·호스트·포트를 정규화한 값이라 대소문자나 기본 포트 표기 차이에 흔들리지 않습니다. `javascript:alert(1)` 처럼 계층이 없는 스킴은 `origin` 이 `"null"` 이 되어 여기서 걸립니다.

**경로만 돌려주기.** 통과한 URL을 그대로 쓰지 않고 경로·쿼리·프래그먼트만 꺼내 씁니다. 응답에 나가는 값이 늘 같은 출처의 상대 경로가 됩니다.

**`//` 로 시작하는 경로 거부.** 앞에서 본 `/..//evil.com` 이 여기서 걸립니다. 같은 출처로 해석됐더라도 경로가 `//` 로 시작하면, 그 경로를 `Location` 에 넣는 순간 브라우저는 다시 스킴 상대 URL로 읽습니다.
**검증한 값과 내보내는 값이 다르면, 내보내는 값을 한 번 더 의심해야 합니다.**

테스트는 공격 입력을 표로 들고 있는 게 편합니다.

```typescript
import { describe, expect, it } from "vitest";
import { safeReturnPath } from "./safe-return";

describe("safeReturnPath", () => {
  it.each([
    ["/classes/3?tab=notice#top", "/classes/3?tab=notice#top"],
    ["https://app.example.com/settings", "/settings"],
    ["//evil.com", "/"],
    ["/\\evil.com", "/"],
    ["/\t/evil.com", "/"],
    ["/..//evil.com", "/"],
    ["https://app.example.com.evil.com/", "/"],
    ["https://app.example.com@evil.com/", "/"],
    ["javascript:alert(1)", "/"],
  ])("%j → %s", (input, expected) => {
    expect(safeReturnPath(input)).toBe(expected);
  });

  it("문자열이 아니면 기본값", () => {
    expect(safeReturnPath(["/a", "/b"])).toBe("/");
    expect(safeReturnPath(undefined)).toBe("/");
  });
});
```

새로운 우회 기법을 보게 되면 이 표에 한 줄 추가하면 됩니다. 검증 로직보다 이 표가 더 오래 가치를 가집니다.

### 라우트에서 쓰기

검증은 **값을 받을 때가 아니라 리다이렉트하기 직전**에 합니다. 중간에 세션에 저장했다가 꺼내 쓰더라도, 꺼낸 뒤에 다시 거칩니다.

```typescript
app.post("/login", async (req, res) => {
  const user = await authenticate(req.body.email, req.body.password);
  if (!user) {
    return res.status(401).json({ error: "invalid_credentials" });
  }

  await startSession(req, res, user);

  const next = safeReturnPath(req.query.next);
  res.redirect(303, next);
});
```

POST 뒤의 리다이렉트는 303으로 보내면 브라우저가 다음 요청을 GET으로 바꿔 보냅니다.
SPA가 로그인 API를 `fetch` 로 부르는 구조라면 리다이렉트 대신 `{ next }` 를 JSON으로 돌려주게 되는데, 이때도 서버가 검증한 값을 내려주는 쪽이 안전합니다. 프론트엔드 쪽 사정은 뒤에서 다룹니다.

### 서비스가 여러 출처일 때

앱과 관리자 화면이 서로 다른 서브도메인이라 다른 출처로 돌려보내야 한다면, 허용 목록을 둡니다. 와일드카드 서브도메인 매칭은 피합니다. 누군가 만든 테스트용 서브도메인 하나가 그대로 우회로가 됩니다.

```typescript
const ALLOWED_ORIGINS = new Set([
  "https://app.example.com",
  "https://admin.example.com",
]);

export function safeReturnUrl(
  input: unknown,
  fallback = "https://app.example.com/",
): string {
  if (typeof input !== "string" || input.length === 0 || input.length > 2048) {
    return fallback;
  }

  let url: URL;
  try {
    url = new URL(input); // 기준 주소 없이: 절대 URL만 받는다
  } catch {
    return fallback;
  }

  if (!ALLOWED_ORIGINS.has(url.origin)) return fallback;
  return url.href;
}
```

여기서는 기준 주소를 주지 않아 상대 경로를 아예 받지 않습니다. 어느 출처 기준의 경로인지 모호한 입력을 처음부터 없애는 편이 단순합니다.
`http://` 로 내려가는 주소도 출처가 다르니 자연히 걸러집니다.

## 소셜 로그인에서는 state에 묶는다

소셜 로그인은 우리 서버 → 제공자 → 우리 콜백 순서로 브라우저가 여러 번 오갑니다. 돌아갈 주소를 이 왕복 내내 쿼리로 들고 다니면, 중간 어디서든 바뀔 수 있습니다.

정석은 OAuth의 `state` 값을 키로 서버 쪽에 돌아갈 주소를 저장해두는 것입니다. `state` 는 원래 CSRF를 막으려고 쓰는 값이라 이미 만들고 있을 가능성이 큽니다.

```typescript
import { randomBytes } from "node:crypto";

interface OAuthStateStore {
  put(state: string, value: { returnTo: string }, ttlSeconds: number): Promise<void>;
  take(state: string): Promise<{ returnTo: string } | null>; // 읽고 지운다
}

app.get("/auth/google", async (req, res) => {
  const state = randomBytes(32).toString("base64url");
  await stateStore.put(state, { returnTo: safeReturnPath(req.query.next) }, 600);

  res.redirect(buildAuthorizeUrl({ state }));
});

app.get("/auth/google/callback", async (req, res) => {
  const saved =
    typeof req.query.state === "string" ? await stateStore.take(req.query.state) : null;
  if (!saved) {
    return res.status(400).send("invalid state");
  }

  const user = await completeLogin(req.query.code);
  await startSession(req, res, user);

  res.redirect(303, safeReturnPath(saved.returnTo));
});
```

저장할 때 한 번, 꺼낼 때 한 번 검증합니다. 저장소에 들어간 값은 우리가 넣은 것이니 두 번째는 군더더기 같지만, 검증 함수가 바뀌었거나 저장 경로가 하나 더 생겼을 때 이 한 줄이 안전망이 됩니다.
`take` 가 읽고 지우는 연산이어야 같은 `state` 를 다시 쓰는 재생을 막을 수 있습니다.

제공자 쪽에 등록하는 `redirect_uri` 는 별개의 문제입니다. 여기는 **정확히 일치하는 문자열**로 등록하는 것이 원칙이고, OAuth 2.0 보안 모범 사례 문서(RFC 9700)도 같은 입장입니다. 경로 접두사나 와일드카드 매칭을 허용하면, 위에서 본 우회 기법들이 제공자 쪽에서 그대로 재현됩니다.

> 제공자마다 `redirect_uri` 매칭 규칙과 로컬 개발용 예외(루프백 주소, 포트)가 다릅니다. 쓰는 제공자의 현행 문서를 확인하세요.

{% comment %} TODO: 운영 중인 서비스에서 로그인·소셜 로그인 후 돌아갈 주소를 어떻게 넘기고 있는지, 이 검증을 붙이면서 바뀐 부분이 있다면 적어주세요 {% endcomment %}

## 프론트엔드에서 쓰면 XSS가 된다

SPA라면 로그인 화면이 `?next=` 를 직접 읽어 이동하는 경우가 많습니다.

```typescript
// 하지 말 것
const next = new URLSearchParams(location.search).get("next") ?? "/";
location.assign(next);
```

여기서는 오픈 리다이렉트보다 더 나쁜 일이 생깁니다. `next=javascript:...` 를 넘기면, 페이지 이동이 아니라 **우리 출처에서 스크립트 실행**이 됩니다. 로그인 직후라 세션도 살아 있습니다.

같은 검증을 브라우저에서도 그대로 쓸 수 있습니다. 기준 주소만 `location.origin` 으로 바꿉니다.

```typescript
export function safeReturnPathInBrowser(input: string | null, fallback = "/"): string {
  if (!input || input.length > 2048) return fallback;

  let url: URL;
  try {
    url = new URL(input, location.origin);
  } catch {
    return fallback;
  }

  if (url.origin !== location.origin) return fallback;

  const path = url.pathname + url.search + url.hash;
  return path.startsWith("//") ? fallback : path;
}

const next = safeReturnPathInBrowser(new URLSearchParams(location.search).get("next"));
location.assign(next);
```

서버와 프론트엔드가 같은 저장소라면 이 함수를 공유 패키지로 빼서, 테스트 표도 한 벌로 유지하는 편이 낫습니다. 한쪽만 고쳐지는 일이 생기지 않습니다.

라우터의 `navigate` 같은 함수에 넘기는 경우도 마찬가지입니다. 라우터마다 `//` 나 외부 URL을 어떻게 처리하는지가 다르니, 라우터의 동작에 기대지 말고 넘기기 전에 거릅니다.

## 아예 URL을 받지 않는 선택지

검증을 잘 짜는 것보다 확실한 방법은 URL을 입력으로 받지 않는 것입니다. 선택지마다 대가가 다릅니다.

| 방식 | 예 | 장점 | 대가 |
| --- | --- | --- | --- |
| 출처 비교 검증 | `?next=/classes/3` | 어떤 화면이든 돌아갈 수 있음 | 검증 함수를 모든 사용처가 지켜야 함 |
| 경로 접두사 허용 목록 | `/classes/`, `/notices/` 만 허용 | 공격 표면이 더 좁음 | 새 화면마다 목록 갱신 |
| 이름 붙은 목적지 | `?next=class&id=3` → 서버가 경로 조립 | URL 파싱 자체가 없음 | 쿼리 조합이 많은 화면은 표현이 어려움 |
| 서버 쪽 저장 | 세션·`state` 에 경로 저장, 쿼리엔 없음 | 링크로 조작할 수 없음 | 세션이 없는 흐름(이메일 링크 등)엔 못 씀 |

대부분의 서비스는 첫 번째로 충분합니다. 다만 돌아갈 주소 뒤에 토큰이나 코드를 붙여 보내는 흐름이라면, 그 흐름만큼은 이름 붙은 목적지나 서버 쪽 저장으로 좁히는 편이 낫습니다.
실수했을 때 잃는 것이 화면 하나가 아니라 계정이기 때문입니다.

## 찾아서 막을 곳들

검증 함수를 만들었으면, 그 함수를 거치지 않는 리다이렉트를 찾는 게 다음 일입니다. 생각보다 여러 군데에 흩어져 있습니다.

- 로그인 성공 후, 로그아웃 후
- 소셜 로그인 콜백, 이메일 인증 링크, 비밀번호 재설정 완료
- 결제 완료·취소 후 돌아오는 주소
- 단축 링크, 공지 링크 추적용 `/r?url=` 같은 클릭 집계 엔드포인트
- 모바일 앱 딥링크로 넘겨주는 주소(커스텀 스킴은 허용 목록에 명시적으로 넣어야 통과시키는 구조로)

코드에서는 `res.redirect(`, `Location` 헤더를 직접 쓰는 곳, 프론트엔드의 `location.assign`·`location.href =`·`window.open(` 을 검색하면 대부분 나옵니다.
CI에서 린트 규칙으로 "검증 함수 결과가 아닌 값을 리다이렉트에 넘기지 말 것"을 강제할 수도 있지만, 정적 분석으로 완벽히 잡기는 어렵습니다. 코드 리뷰 체크리스트에 한 줄 넣어두는 것이 현실적입니다.

마지막으로, 검증에서 걸러진 입력은 기본값으로 조용히 보내되 **로그는 남깁니다.** 대부분은 깨진 링크나 버그지만, 같은 패턴이 반복된다면 누군가 우리 도메인을 징검다리로 써보는 중이라는 신호입니다.

{% comment %} TODO: 서비스에서 실제로 돌아갈 주소를 받는 엔드포인트가 몇 군데였는지, 점검하면서 발견한 것이 있다면 덧붙여주세요 {% endcomment %}
