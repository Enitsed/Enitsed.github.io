---
layout: post
title: "긴 글을 붙여넣었더니 저장이 안 된다 — 요청 크기 제한이 걸리는 자리들"
date: 2026-12-22
tags: [backend, nodejs, typescript, devops, api]
excerpt: "요청 본문 크기 제한이 프록시·프레임워크·검증·DB 컬럼에 각각 다른 단위로 걸려 있다는 점에서 출발해, 100kb가 한글 몇 글자인지, 앞단 413이 CORS 에러로 보이는 이유, 라우트별로 한도를 나누는 방법, 크기와 별개로 모양을 제한해야 하는 이유, 헤더 크기 제한과 431까지 정리한다."
---

짧은 글은 저장되는데 긴 글만 실패합니다. 서버 로그에는 아무것도 없고, 브라우저는 CORS 에러라고 말합니다.
요청이 애플리케이션에 닿기도 전에 어딘가에서 잘렸기 때문입니다.

요청 크기 제한은 한 군데가 아니라 여러 겹에 걸려 있고, 겹마다 세는 단위와 실패하는 모양이 다릅니다.
그 겹을 하나씩 짚고, 한도를 어떻게 정하고 어디에 둘지 정리합니다.

## 제한은 한 군데가 아니다

브라우저에서 출발한 요청이 DB 행이 되기까지 거치는 관문을 나열하면 이렇습니다.

| 관문 | 예 | 세는 단위 | 넘으면 |
| --- | --- | --- | --- |
| CDN·WAF·게이트웨이 | CloudFront, AWS WAF, API Gateway | 바이트 | 서비스마다 다름 |
| 리버스 프록시 | nginx `client_max_body_size` | 바이트 | 413, nginx 기본 HTML |
| 프레임워크 본문 파서 | `express.json()`, Fastify `bodyLimit` | 바이트 | 413, 프레임워크 에러 |
| 입력 검증 | zod, JSON Schema | 글자 수·항목 수 | 400 (직접 정한 형식) |
| DB 컬럼 | `VARCHAR(n)`, `TEXT` | 글자 수 또는 바이트 | 오류 또는 잘림 |

문제는 이 값들이 **서로 모르는 채로** 정해진다는 점입니다. 프록시는 인프라 담당이, 파서 한도는 프레임워크 기본값이, 검증은 기획서의 "최대 5000자"가, 컬럼은 마이그레이션을 쓴 사람이 정합니다.

그래서 가장 작은 값이 실제 한도가 되고, 그게 어느 겹인지는 실패했을 때 비로소 알게 됩니다.

> 관리형 서비스(CDN, WAF, API Gateway, Lambda 등)의 요청 크기 한도와 본문 검사 범위는 서비스·설정·시기에 따라 다릅니다. 여기서 숫자를 적지 않으니 쓰는 서비스의 현행 할당량 문서를 확인하세요.

## 100kb는 한글 몇 글자인가

Express의 `express.json()` 은 기본 한도가 `100kb`, 즉 102,400바이트입니다. Fastify의 기본 `bodyLimit` 은 1MiB입니다.
"100kb면 넉넉하지"라는 감각은 영문 기준입니다.

UTF-8에서 한글 음절 하나는 3바이트입니다. 순수 한글만 담은 JSON이라도 100kb에는 3만 4천 자 정도가 들어갑니다.

여기에 두 가지가 더 붙습니다.

**이스케이프.** JavaScript의 `JSON.stringify` 는 한글을 그대로 둡니다. 반면 Python의 `json.dumps` 는 기본값(`ensure_ascii=True`)에서 비ASCII 문자를 `\uD55C` 형태로 바꿉니다. 그러면 한 글자가 6바이트가 되어, 같은 내용이 두 배로 불어납니다.
다른 서버나 배치가 이 API를 호출한다면 클라이언트 언어에 따라 한도가 절반이 되는 셈입니다.

**인라인 이미지.** 리치 텍스트 에디터 중에는 붙여넣은 이미지를 `data:image/png;base64,...` 로 본문 HTML에 그대로 넣는 것들이 있습니다. base64는 원본보다 약 4/3배 커집니다.
사진 한 장을 붙여넣는 순간 글자 수와 무관하게 수 MB짜리 본문이 됩니다.

직접 재보는 게 가장 정확합니다.

```typescript
const text = "관찰 기록 ".repeat(1000);

const asJs = JSON.stringify({ body: text });
const asEscaped = asJs.replace(/[^\x00-\x7f]/g, (c) =>
  "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
);

const bytes = (s: string) => new TextEncoder().encode(s).byteLength;

console.log(text.length);      // 6000 (UTF-16 코드 유닛)
console.log(bytes(asJs));      // 14011
console.log(bytes(asEscaped)); // 26011
```

같은 6000자가 이스케이프 여부만으로 14KB와 26KB로 갈립니다. 한도를 글자 수로 안내하려면 이 변환을 감안해야 합니다.

## 앞단에서 막히면 에러 모양이 달라진다

nginx의 `client_max_body_size` 기본값은 `1m` 입니다. 이를 넘으면 nginx가 요청을 앱으로 넘기지 않고 직접 413을 돌려줍니다.

이때 응답 본문은 nginx 기본 HTML 페이지이고, **CORS 헤더가 없습니다.** 앱에서 CORS를 처리하고 있었다면 앞단이 만든 응답에는 그 헤더가 붙을 길이 없습니다.
브라우저는 응답을 스크립트에 넘겨주지 않고 CORS 에러만 남깁니다. 프론트엔드에서는 상태 코드조차 볼 수 없습니다. [CORS 글](/blog/cors-preflight-credentials/)에서 말한 "원인을 가리는 CORS 에러"의 전형적인 경우입니다.

nginx의 `add_header` 는 기본적으로 2xx·3xx 응답에만 붙습니다. 에러 응답에도 붙이려면 `always` 가 필요합니다.
413을 JSON으로 바꾸고 허용된 오리진에만 CORS 헤더를 다는 설정은 이런 모양입니다.

```nginx
map $http_origin $cors_origin {
    default                     "";
    "https://app.example.com"   $http_origin;
    "https://admin.example.com" $http_origin;
}

server {
    client_max_body_size 1m;

    location /v1/journals {
        client_max_body_size 4m;
        proxy_pass http://app;
    }

    location / {
        proxy_pass http://app;
    }

    error_page 413 = @body_too_large;

    location @body_too_large {
        default_type application/json;
        add_header Access-Control-Allow-Origin      $cors_origin always;
        add_header Access-Control-Allow-Credentials "true"       always;
        add_header Vary                             Origin       always;
        return 413 '{"error":"body_too_large"}';
    }
}
```

`map` 에서 허용 목록에 없는 오리진은 빈 문자열이 되고, nginx는 값이 빈 헤더를 보내지 않습니다. `$http_origin` 을 그대로 되돌려주면 모든 오리진을 허용하는 셈이니 피해야 합니다.

설정을 바꾼 뒤에는 브라우저 말고 `curl` 로 상태 코드와 헤더를 직접 확인합니다.

```bash
head -c 2000000 /dev/zero | tr '\0' 'a' \
  | jq -Rs '{body: .}' \
  | curl -s -o /dev/null -w '%{http_code}\n' \
      -H 'Content-Type: application/json' \
      -H 'Origin: https://app.example.com' \
      --data-binary @- https://api.example.com/v1/comments
```

> 프록시의 한도는 앱의 한도보다 **같거나 커야** 합니다. 앱이 더 넉넉하면 앱이 정성껏 만든 413 응답은 한 번도 나가지 않고, 늘 프록시의 HTML이 나갑니다.

## 앱에서는 라우트마다 한도를 나눈다

전역 한도를 하나만 두면 선택지가 둘뿐입니다. 긴 글을 위해 전체를 키우거나, 긴 글을 포기하거나.
전체를 키우면 인증·검색처럼 본문이 작아야 정상인 엔드포인트까지 큰 요청을 받아 메모리에 올립니다.

경로에 따라 파서를 고르면 됩니다.

```typescript
import express, { type ErrorRequestHandler } from "express";

const app = express();

const smallJson = express.json({ limit: "100kb" });
const largeJson = express.json({ limit: "2mb" });

const LARGE_BODY_ROUTES = [/^\/v1\/journals(\/|$)/, /^\/v1\/notices(\/|$)/];

app.use((req, res, next) => {
  const parser = LARGE_BODY_ROUTES.some((re) => re.test(req.path))
    ? largeJson
    : smallJson;
  parser(req, res, next);
});
```

파서가 던지는 에러는 그대로 두면 Express 기본 에러 페이지(HTML)로 나갑니다. body-parser는 크기 초과 시 `status: 413`, `type: "entity.too.large"` 를 담은 에러를 넘기므로, 이를 API의 에러 형식으로 바꿔줍니다.

```typescript
const bodyErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (err?.type === "entity.too.large") {
    return res.status(413).json({
      error: "body_too_large",
      limitBytes: err.limit,
    });
  }
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ error: "invalid_json" });
  }
  next(err);
};

app.use(bodyErrorHandler);
```

한도를 응답에 실어주면 클라이언트가 "몇 자까지 가능합니다"를 서버 값에 맞춰 안내할 수 있습니다.

Fastify는 라우트 옵션으로 같은 일을 합니다.

```typescript
fastify.post("/v1/journals", { bodyLimit: 2 * 1024 * 1024 }, async (req) => {
  // ...
});
```

{% comment %} TODO: 실제로 본문 크기 제한 때문에 저장이 실패했던 경험이 있다면, 어느 겹에서 걸렸고 어떻게 찾았는지 적어주세요 {% endcomment %}

## 크기 말고 모양도 제한한다

2MB 한도를 통과한 요청이라도 안전하다는 뜻은 아닙니다. 본문 파싱은 동기 작업이라 `JSON.parse` 가 도는 동안 [이벤트 루프](/blog/nodejs-event-loop-blocking/)가 멈춥니다.
큰 본문을 허용하는 라우트가 생기면, 그 라우트에 동시에 들어오는 요청 수만큼 다른 요청이 기다립니다.

크기보다 더 자주 문제가 되는 건 **모양**입니다. 2MB 안에도 원소 10만 개짜리 배열은 들어갑니다. 그 배열을 받아 한 건씩 쿼리를 돌리면 본문 크기는 작은데 처리 비용은 거대합니다.

그래서 바이트 한도는 바깥 울타리로 두고, 안쪽에서 항목 수와 글자 수를 검증합니다.

```typescript
import { z } from "zod";

const JournalInput = z.object({
  title: z.string().trim().min(1).max(100),
  body: z.string().max(20_000),
  childIds: z.array(z.string().uuid()).max(50),
  tags: z.array(z.string().max(20)).max(10),
});
```

여기서 `max(20_000)` 은 바이트가 아니라 JavaScript 문자열 길이, 즉 UTF-16 코드 유닛 수입니다. 이모지 하나는 2로 셉니다.
한글 2만 자는 UTF-8로 약 60KB이니 2MB 파서 한도와는 여유가 큽니다. 차이가 큰 만큼 인라인 이미지 같은 예외 입력이 끼어들 틈도 커진다는 점은 기억해둡니다.

글자 수를 어떤 단위로 셀지는 [유니코드 정규화 글](/blog/unicode-normalization-korean-nfc-nfd/)에서 따로 다뤘습니다.

## 파일은 JSON 본문으로 받지 않는다

이미지를 base64로 JSON에 담아 받으면 크기는 4/3배가 되고, 전부 문자열로 메모리에 올라온 뒤에야 디코딩됩니다. 한도를 늘려야 하는 이유의 상당수가 여기서 나옵니다.

파일은 별도 경로로 분리하는 게 맞습니다. 가장 좋은 건 서버를 거치지 않는 [프리사인 업로드](/blog/s3-presigned-upload-validation/)이고, 서버가 직접 받아야 한다면 multipart로 받되 파일 크기·개수·필드 수를 각각 제한합니다.

```typescript
import multer from "multer";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 파일 하나
    files: 5,                  // 파일 개수
    fields: 20,                // 텍스트 필드 개수
    fieldSize: 100 * 1024,     // 텍스트 필드 하나의 크기
  },
});

app.post("/v1/attachments", upload.array("files"), handler);

app.use(((err, req, res, next) => {
  if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({ error: "file_too_large" });
  }
  next(err);
}) as ErrorRequestHandler);
```

`memoryStorage` 는 파일을 통째로 메모리에 둡니다. 동시 업로드 수 × `fileSize` 가 그대로 메모리 상한이 되니, 큰 파일을 받는다면 디스크나 스트림 저장소를 씁니다.

리치 에디터를 쓴다면 이미지 붙여넣기를 가로채 업로드 API로 보내고, 본문에는 URL만 남기도록 바꾸는 것이 근본 처방입니다.

## 헤더에도 한도가 있다

본문만 크기가 있는 게 아닙니다. Node.js의 HTTP 서버는 요청 헤더 전체 크기에 한도(`maxHeaderSize`, 최근 버전 기본값 16KiB)를 두고, 넘으면 `431 Request Header Fields Too Large` 로 끊습니다.

> `maxHeaderSize` 의 기본값과 초과 시 응답은 Node.js 버전에 따라 달랐던 적이 있습니다. 쓰는 버전의 `http` 문서를 확인하세요.

헤더가 커지는 주범은 쿠키입니다. 같은 상위 도메인에서 여러 서비스가 쿠키를 굽거나, 분석 도구가 쿠키를 계속 늘리면 특정 사용자만 모든 요청이 실패합니다.
JWT를 쿠키에 담으면서 권한 목록 같은 클레임을 계속 추가하는 경우도 같습니다. "어떤 사용자만 안 된다"는 제보가 오면 그 사용자의 쿠키 크기부터 봅니다.

프록시도 헤더 버퍼 크기를 따로 가집니다. nginx라면 `large_client_header_buffers` 입니다. 앱의 한도를 늘려도 앞단에서 먼저 막힐 수 있으니 본문 한도와 같은 원칙으로 맞춥니다.

## DB 컬럼이 마지막 관문이다

검증을 통과한 문자열이 컬럼에 안 들어가는 경우도 있습니다. MySQL의 `TEXT` 는 최대 65,535**바이트**입니다. 글자 수가 아니라서, 한글이면 2만 자를 조금 넘는 수준에서 막힙니다.

```sql
CREATE TABLE journals (
  id    BIGINT UNSIGNED PRIMARY KEY,
  title VARCHAR(100) NOT NULL, -- 글자 수 기준
  body  MEDIUMTEXT NOT NULL    -- 바이트 기준, TEXT보다 상한이 훨씬 크다
);
```

strict 모드라면 넘는 값은 `Data too long for column` 오류가 됩니다. strict 모드가 꺼져 있으면 경고만 남기고 **잘라서 저장합니다.** 사용자는 저장 성공 메시지를 보고, 나중에 글 끝이 사라진 걸 발견합니다.

```sql
SELECT @@SESSION.sql_mode;  -- STRICT_TRANS_TABLES가 포함돼 있는지
```

애플리케이션 검증의 글자 수 상한이 컬럼 타입에 확실히 들어가는지 계산해두면, 이 관문은 오류를 낼 일이 없는 안전망으로 남습니다.

## 한도를 정하는 순서

정답이 되는 숫자는 없습니다. 크게 잡으면 큰 요청 몇 개로 메모리와 이벤트 루프가 흔들리고, 작게 잡으면 사용자가 쓴 글을 잃습니다.
다만 정하는 순서는 있습니다.

1. **실제 분포를 본다.** 엔드포인트별 요청 본문 크기를 히스토그램으로 남기면 p99와 최댓값이 보입니다. 접근 로그에 요청 크기를 남기는 것으로 시작할 수 있습니다.
2. **라우트별로 정한다.** 대부분은 작은 기본값, 긴 글을 받는 몇 개만 예외.
3. **안쪽에서 바깥쪽으로 맞춘다.** DB 컬럼 ≥ 검증 상한(바이트 환산) ≤ 파서 한도 ≤ 프록시 한도 ≤ CDN·게이트웨이 한도.
4. **실패 모양을 통일한다.** 어느 겹에서 막히든 JSON 413과 CORS 헤더가 나가도록.
5. **클라이언트가 먼저 잰다.** 보내기 전에 `TextEncoder` 로 바이트를 재고, 413을 받으면 입력 내용을 지우지 말고 남겨둔다.

마지막 항목이 사용자 입장에서는 가장 중요합니다. 한도를 넘었다는 사실보다, 30분 동안 쓴 글이 저장 실패와 함께 사라지는 경험이 훨씬 오래 남습니다.

{% comment %} TODO: 운영 중인 서비스에서 엔드포인트별로 어떤 한도를 쓰고 있는지, 그 숫자를 어떻게 정했는지 덧붙여주세요 {% endcomment %}
