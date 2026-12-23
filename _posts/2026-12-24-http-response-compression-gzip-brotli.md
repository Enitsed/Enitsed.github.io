---
layout: post
title: "목록 API 응답이 600KB인데 압축이 안 걸려 있다 — 응답 압축을 어디서 할 것인가"
date: 2026-12-24
tags: [backend, nodejs, devops, performance, aws]
excerpt: "애플리케이션·리버스 프록시·CDN 중 어디서 응답을 압축할지에서 출발해, 압축이 조용히 꺼지는 조건(Via 헤더, Content-Length 누락, 이미 붙은 Content-Encoding), brotli 기본 품질 11의 CPU 비용, Vary와 ETag, 스트리밍 응답과 BREACH까지 정리한다."
---

JSON은 압축이 아주 잘 되는 데이터입니다. 같은 키 이름이 행마다 반복되니까요.
그래서 "당연히 어딘가에서 압축하고 있겠지" 하고 넘어가기 쉬운데, 실제로 재보면 아무도 압축하지 않고 있거나 두 군데서 서로 미루고 있는 경우가 흔합니다.

압축을 켜는 건 한 줄이지만, 어느 계층에서 켤지와 왜 꺼져 있는지를 알려면 계층마다 조건을 알아야 합니다.

## 먼저 재본다

설정 파일을 읽기 전에, 클라이언트가 실제로 받는 바이트를 확인합니다.

```bash
URL="https://api.example.com/v1/classes/12/notes?limit=500"

# 압축을 요청하지 않았을 때
curl -s -o /dev/null -w 'identity: %{size_download} bytes\n' "$URL"

# gzip, br을 받겠다고 했을 때 (--compressed 없이 받아야 전송 크기가 보인다)
curl -s -o /dev/null -w 'gzip:     %{size_download} bytes\n' \
  -H 'Accept-Encoding: gzip' "$URL"
curl -s -o /dev/null -w 'br:       %{size_download} bytes\n' \
  -H 'Accept-Encoding: br' "$URL"

# 응답 헤더에서 누가 무엇을 했는지
curl -s -D - -o /dev/null -H 'Accept-Encoding: gzip, br' "$URL" \
  | grep -iE '^(content-encoding|content-length|vary|transfer-encoding|via|x-cache|etag)'
```

세 숫자가 같다면 경로 어디에서도 압축하지 않고 있다는 뜻입니다.
`Content-Encoding` 헤더가 보이면 누군가 압축한 것이고, 그게 누구인지는 앞단을 하나씩 건너뛰어(오리진 직접, 프록시 직접) 같은 요청을 보내보면 알 수 있습니다.

## 세 군데 후보

응답이 브라우저에 닿기까지 압축을 할 수 있는 자리는 보통 셋입니다.

```text
애플리케이션 ──▶ 리버스 프록시(nginx 등) ──▶ 로드밸런서 ──▶ CDN ──▶ 클라이언트
   (1)                 (2)                                (3)
```

| 자리 | 장점 | 단점 |
| --- | --- | --- |
| 애플리케이션 | 라우트별로 세밀하게 제어, 설정이 코드와 같이 배포됨 | 압축 CPU를 애플리케이션 프로세스가 냄 |
| 리버스 프록시 | 애플리케이션 CPU와 분리, 언어와 무관 | 기본값이 보수적이라 조용히 꺼져 있기 쉬움 |
| CDN | 오리진 CPU를 전혀 쓰지 않음, 캐시된 결과 재사용 | 조건이 까다롭고, CDN을 거치지 않는 경로에는 적용 안 됨 |

로드밸런서는 빠져 있습니다. AWS ALB처럼 L7 로드밸런서라도 응답 압축 기능이 없는 경우가 많아서, ALB 뒤에 애플리케이션만 있는 구성이면 애플리케이션이 하지 않는 한 압축은 일어나지 않습니다.

어느 한 곳을 정답이라고 말하기는 어렵습니다. 다만 원칙은 하나입니다. **압축은 한 곳에서만 한다.**
여러 계층이 모두 켜져 있으면 다행히 이중 압축은 잘 일어나지 않지만(뒤 계층이 `Content-Encoding`을 보고 넘어갑니다), 어디서 압축됐는지 추적하기 어려워지고 설정을 바꿨는데 결과가 안 바뀌는 일이 생깁니다.

## 애플리케이션에서: Express `compression`

Express라면 `compression` 미들웨어가 표준적인 선택입니다.

```typescript
import express from "express";
import compression from "compression";

const app = express();

app.use(
  compression({
    threshold: 1024, // 이보다 작은 응답은 압축하지 않는다 (기본값과 같음)
    filter: (req, res) => {
      // SSE는 압축하지 않는다. 압축 블록을 채우느라 이벤트가 묶여서 나간다.
      if (req.headers.accept === "text/event-stream") return false;
      return compression.filter(req, res);
    },
  }),
);
```

기본 `filter`는 응답의 `Content-Type`이 압축할 만한 형식인지(JSON, HTML, 텍스트 등)를 봅니다. 이미지나 zip처럼 이미 압축된 형식은 다시 압축해봐야 CPU만 쓰고 크기는 그대로입니다.

미들웨어 코드를 읽어보면 압축을 건너뛰는 조건이 순서대로 나옵니다.

- `filter`가 거절함
- 응답에 `Cache-Control: no-transform`이 있음
- 크기가 `threshold`보다 작음
- 이미 `Content-Encoding`이 붙어 있음
- `HEAD` 요청
- 클라이언트가 지원하는 인코딩과 협상이 안 됨

압축을 하든 안 하든 `Vary: Accept-Encoding`은 붙입니다. 이게 왜 중요한지는 뒤에서 다룹니다.

> `compression` 패키지는 1.8 계열부터 brotli를 지원하고, brotli 품질 기본값을 4로 낮춰 둡니다. 버전에 따라 지원 인코딩과 옵션 이름이 다르니 쓰는 버전의 README를 확인하세요. Fastify라면 `@fastify/compress`가 같은 역할입니다.

수백 바이트짜리 응답은 압축해도 거의 줄지 않고 어차피 패킷 하나에 들어가니, `threshold`는 1KB 근처가 무난합니다.

## brotli 기본 품질 11의 함정

brotli는 같은 데이터를 gzip보다 작게 만듭니다. 그런데 Node.js `zlib`으로 직접 brotli 스트림을 만들면 품질 기본값이 **11, 즉 최대**입니다.

```typescript
import zlib from "node:zlib";

console.log(zlib.constants.BROTLI_DEFAULT_QUALITY); // 11
```

품질 11은 정적 파일을 빌드 때 한 번 압축해두는 용도입니다. 요청마다 동적으로 압축하는 데 쓰면 CPU 시간이 자릿수가 다르게 늘어납니다.
직접 비교해보면 감이 옵니다.

```typescript
import zlib from "node:zlib";

const rows = Array.from({ length: 3000 }, (_, i) => ({
  id: i,
  childName: `아이${i}`,
  className: "햇살반",
  note: "오늘은 블록 놀이를 하며 친구와 탑을 쌓았습니다. 점심을 잘 먹었습니다.",
  createdAt: new Date(1_766_000_000_000 + i * 60_000).toISOString(),
}));
const input = Buffer.from(JSON.stringify(rows));

function measure(name: string, fn: () => Buffer) {
  const start = process.hrtime.bigint();
  const out = fn();
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  console.log(`${name.padEnd(8)} ${String(out.length).padStart(8)} bytes ${ms.toFixed(1)} ms`);
}

console.log(`raw      ${input.length} bytes`);
measure("gzip-1", () => zlib.gzipSync(input, { level: 1 }));
measure("gzip-6", () => zlib.gzipSync(input, { level: 6 }));
for (const q of [4, 5, 11]) {
  measure(`br-${q}`, () =>
    zlib.brotliCompressSync(input, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: q,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: input.length,
      },
    }),
  );
}
```

이 예제처럼 반복이 많은 JSON에서는 품질 4~5의 brotli가 이미 gzip보다 훨씬 작고, 품질 11은 크기를 조금 더 줄이는 대가로 시간이 수백 배 듭니다.
실제 비율은 데이터 모양에 따라 다르니, 자기 서비스의 큰 응답 하나를 떠서 돌려보는 게 가장 정확합니다.

{% comment %} TODO: 실제 서비스의 대표 응답으로 측정한 크기·시간 비교가 있다면 표로 추가 {% endcomment %}

gzip도 마찬가지로 레벨 9는 동적 응답에 거의 이득이 없습니다. 기본값(6) 근처가 무난합니다.

### 이벤트 루프는 막지 않지만, 공짜는 아니다

스트림 기반 `zlib`은 압축 작업을 libuv 스레드 풀에서 돌립니다. 그래서 위 예제의 `*Sync` 함수처럼 이벤트 루프를 직접 막지는 않습니다.
대신 스레드 풀은 기본 4개이고, 파일 시스템 접근, `dns.lookup`, `crypto.pbkdf2`·`scrypt` 같은 작업과 **같은 풀을 나눠 씁니다.**

무거운 압축이 몰리면 이 풀에 줄이 서고, 전혀 관계없어 보이는 비밀번호 검증이나 DNS 조회가 느려집니다. 프로세스의 CPU 사용률은 높지 않은데 특정 작업만 느리다면 이쪽도 의심해볼 만합니다.

> 응답 하나를 만들려고 `zlib.gzipSync`나 `brotliCompressSync`를 핸들러 안에서 직접 부르는 코드는 이벤트 루프를 그대로 막습니다. 동기 함수는 스크립트·빌드 용도로만 씁니다.

## 리버스 프록시에서: nginx가 조용히 압축을 안 하는 이유

nginx는 `gzip on;` 한 줄이면 될 것 같지만, 기본값 몇 개가 압축을 막습니다.

```nginx
http {
    gzip on;
    gzip_comp_level 5;
    gzip_min_length 1024;
    gzip_vary on;

    # 기본값은 text/html 뿐이다. JSON을 압축하려면 명시해야 한다.
    gzip_types application/json text/plain text/css application/javascript image/svg+xml;

    # 기본값은 off. 아래 설명 참고.
    gzip_proxied any;
}
```

가장 자주 걸리는 건 `gzip_proxied`입니다. nginx는 요청에 `Via` 헤더가 있으면 "프록시를 거친 요청"으로 보고, 기본값 `off`에서는 그 요청의 응답을 압축하지 않습니다.
CDN이나 다른 프록시를 거쳐 들어오는 요청에는 `Via`가 붙어 있는 경우가 많습니다. 그래서 로컬에서 nginx에 직접 curl을 보내면 압축되는데, 실제 사용자 요청은 압축되지 않는 일이 생깁니다.

두 번째는 `gzip_types`입니다. 기본값으로는 `text/html`만 압축하니, API 서버 앞의 nginx에서 `gzip on`만 켜면 JSON 응답은 그대로 나갑니다.

> nginx의 brotli 지원은 기본 빌드에 들어 있지 않고 별도 모듈이 필요합니다. 배포판 패키지나 컨테이너 이미지에 포함돼 있는지 먼저 확인하세요.

## CDN에서: 압축 조건이 생각보다 까다롭다

CDN에 자동 압축을 맡기면 오리진 CPU를 전혀 쓰지 않아서 매력적입니다. 대신 CDN이 압축해주는 조건이 정해져 있습니다.

CloudFront를 예로 들면, 공식 문서가 밝히는 조건 중 실무에서 걸리는 것들은 이렇습니다.

- 오리진 응답에 **`Content-Length` 헤더가 있어야 합니다.** 없거나 잘못되면 압축하지 않습니다.
- 오리진 응답에 `Content-Encoding`이 이미 있으면, 값이 무엇이든 건드리지 않습니다.
- 압축 대상 크기 범위와 상태 코드, 콘텐츠 형식 목록이 정해져 있습니다.
- 캐시 정책에서 gzip/brotli 압축 지원을 켜야 `Accept-Encoding`이 캐시 키에 정규화돼 들어갑니다.
- 부하가 높을 때는 최선 노력(best effort)이라 압축을 건너뛸 수 있습니다.

첫 번째 조건이 Node 서버와 잘 부딪칩니다. 응답을 스트리밍으로 쓰면(`res.write`를 여러 번, 혹은 스트림 `pipe`) `Content-Length`가 없이 `Transfer-Encoding: chunked`로 나갑니다.
`res.json()`처럼 한 번에 보내는 응답은 길이가 붙지만, 대용량 내보내기나 스트리밍 JSON 같은 경로는 CDN에서 압축되지 않습니다.

> 크기 범위, 압축 대상 Content-Type 목록, 지원 상태 코드는 바뀔 수 있습니다. 숫자를 기억하기보다 [CloudFront의 압축 파일 제공 문서](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/ServingCompressedFiles.html)를 확인하세요.

그리고 CDN 압축은 **CDN을 거치는 경로에만** 적용됩니다. 모바일 앱이 API 도메인으로 ALB에 직접 붙는다면, CDN 설정은 그 트래픽에 아무 영향이 없습니다.

## Vary: Accept-Encoding을 빼먹으면

압축은 같은 URL에 대해 클라이언트마다 다른 바이트를 돌려주는 일입니다. gzip을 받는 클라이언트와 받지 않는 클라이언트가 있으니까요.
그 사이에 캐시가 있다면, 캐시는 이 응답이 `Accept-Encoding`에 따라 달라진다는 걸 알아야 합니다. 그 신호가 `Vary: Accept-Encoding`입니다.

빠지면 이런 일이 생깁니다. 중간 캐시가 gzip 응답을 저장해두고, 압축을 이해하지 못하는(`Accept-Encoding`을 보내지 않은) 클라이언트에게도 그 바이트를 그대로 줍니다.
클라이언트는 깨진 바이너리를 JSON으로 파싱하려다 실패합니다.

`compression` 미들웨어와 nginx의 `gzip_vary on`은 이 헤더를 붙여줍니다. 직접 압축 로직을 쓴다면 잊지 말아야 할 부분입니다.

### ETag도 같이 달라진다

압축 전과 후는 다른 바이트이므로, 강한 ETag(`"abc"`)를 그대로 두면 서로 다른 표현에 같은 식별자가 붙습니다.
nginx는 gzip으로 압축할 때 강한 ETag를 약한 ETag(`W/"abc"`)로 바꿉니다. 조건부 요청(`If-None-Match`)으로 304를 쓰고 있다면, 압축 계층이 ETag를 어떻게 다루는지 한 번 확인해두는 게 좋습니다.

## 스트리밍 응답과 압축

압축 알고리즘은 입력을 어느 정도 모아야 효율이 납니다. 그래서 압축 스트림은 쓰는 즉시 내보내지 않고 내부 버퍼에 쌓아둡니다.

SSE처럼 이벤트 하나하나가 바로 도착해야 하는 응답에서는 이게 문제가 됩니다. [LLM 스트리밍이 깨지는 자리들](/blog/llm-streaming-sse-proxy-cancellation/)에서 다룬 것처럼, 이런 경로는 압축에서 빼는 편이 단순합니다.

압축을 유지하고 싶다면 `compression` 미들웨어가 `res.flush()`를 붙여주니, 이벤트를 쓴 뒤마다 호출해 버퍼를 비울 수 있습니다.
다만 매번 플러시하면 압축률이 떨어지고, 앞단 프록시나 CDN이 다시 모아버리면 의미가 없어집니다. 실제로 이득이 있는지 재보고 결정합니다.

## BREACH: 압축이 비밀을 새게 하는 경우

압축은 반복되는 문자열을 짧게 만듭니다. BREACH 계열 공격은 이걸 거꾸로 이용합니다.
HTTPS 응답이 압축되고, 본문에 비밀 값(CSRF 토큰 등)과 공격자가 조절할 수 있는 입력이 함께 들어 있고, 공격자가 응답 길이를 볼 수 있을 때 성립합니다.

공격자는 반사되는 입력을 바꿔가며, 비밀과 겹칠수록 압축이 잘 되어 응답이 짧아지는 걸 관찰해 한 글자씩 추측합니다.
JSON API에서 이 조건이 다 맞는 경우는 드물지만, 검색어를 그대로 보여주는 HTML 페이지에 CSRF 토큰을 같이 넣고 있다면 해당됩니다.

대응은 비밀을 본문에 넣지 않거나, 요청마다 무작위 값으로 마스킹해 내려주거나, 그 경로만 압축을 끄는 것입니다. 압축 전체를 끄는 건 대개 과합니다.

## 어디에 둘 것인가

정답은 구성에 따라 다르지만, 판단 기준은 이렇게 정리됩니다.

- **CDN 뒤에 정적 자산과 캐시 가능한 응답**: CDN 압축, 혹은 빌드 때 품질 11 brotli로 미리 압축해 둔 파일을 올리기.
- **ALB 뒤의 동적 API, 앞에 프록시가 없음**: 애플리케이션에서. brotli라면 품질 4~5, gzip이라면 기본 레벨.
- **nginx가 이미 앞에 있음**: nginx에서 하되 `gzip_types`와 `gzip_proxied`를 반드시 확인하고, 애플리케이션 쪽은 끈다.
- **CDN 경로와 직접 경로가 섞여 있음**: CDN만 믿지 말고 오리진에서도 압축. CDN은 오리진이 붙인 `Content-Encoding`을 존중하니 충돌하지 않는다.

{% comment %} TODO: 실제 서비스 구성에서 어느 계층에 압축을 두었는지, 바꾼 뒤 전송량이나 응답 시간이 어떻게 달라졌는지 있다면 추가 {% endcomment %}

## 정리

- 설정을 읽기 전에 `curl`로 `Accept-Encoding`을 바꿔가며 전송 크기와 `Content-Encoding`을 잰다.
- 압축은 한 계층에서만 한다. ALB 같은 로드밸런서는 대개 압축하지 않는다.
- Node.js `zlib` brotli의 기본 품질은 11이다. 동적 응답에는 4~5로 낮춘다. 압축은 libuv 스레드 풀을 다른 작업과 나눠 쓴다.
- nginx는 `gzip_types` 기본값이 `text/html`뿐이고, `gzip_proxied` 기본값 때문에 `Via`가 붙은 요청은 압축하지 않는다.
- CloudFront는 `Content-Length`가 없는 오리진 응답을 압축하지 않는다. 스트리밍 응답은 CDN 압축 대상에서 빠진다.
- 압축하는 계층은 `Vary: Accept-Encoding`을 붙여야 하고, ETag가 어떻게 바뀌는지 확인한다.
- SSE 경로는 압축에서 제외하고, 비밀 값과 반사 입력이 한 응답에 같이 있으면 BREACH를 고려한다.
