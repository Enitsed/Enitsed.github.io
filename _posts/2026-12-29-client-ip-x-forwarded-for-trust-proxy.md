---
layout: post
title: "접속 IP가 전부 10.0.x.x로 찍힌다 — 프록시 뒤에서 클라이언트 IP를 읽는 방법"
date: 2026-12-29
tags: [backend, security, nodejs, aws, typescript]
excerpt: "로드밸런서와 CDN 뒤에 있는 서버가 X-Forwarded-For에서 클라이언트 IP를 꺼낼 때, 맨 앞 값을 믿으면 위조되고 홉 수를 잘못 세면 모든 사용자가 한 IP가 되는 문제를, Express trust proxy의 동작, ALB·CloudFront가 헤더를 붙이는 방식, 신뢰 대역으로 직접 파싱하는 함수와 검증 방법까지 코드로 정리한다."
---

로드밸런서 뒤에 서버를 두면 로그의 접속 IP가 전부 로드밸런서의 사설 IP로 찍힙니다. 레이트 리밋은 모든 사용자를 한 사람으로 보고, 감사 로그의 IP 칸은 쓸모가 없어집니다.
그래서 `X-Forwarded-For` 를 읽게 되는데, 여기서 방향을 하나 잘못 잡으면 반대쪽 문제가 생깁니다. **아무나 자기 IP를 마음대로 적어 보낼 수 있게** 됩니다.

정답은 "헤더의 몇 번째 값을 쓰느냐"가 아니라 "누구를 믿느냐"를 정하는 데 있습니다.

## 왜 이게 문제인가

서버가 직접 아는 IP는 **TCP 연결의 상대편** 하나뿐입니다. Node.js에서는 `req.socket.remoteAddress` 입니다.
프록시가 사이에 끼면 이 값은 프록시의 주소가 되고, 원래 클라이언트의 주소는 프록시가 헤더에 적어준 내용으로만 알 수 있습니다.

그 헤더가 `X-Forwarded-For` 입니다. 각 프록시가 자기가 받은 연결의 상대편 주소를 **목록 끝에 덧붙이는** 관례로 씁니다.

```text
X-Forwarded-For: <클라이언트>, <프록시1>, <프록시2>
```

문제는 이 헤더가 클라이언트가 보낸 요청에도 처음부터 들어 있을 수 있다는 점입니다. 프록시는 이미 있는 값을 지우지 않고 그 뒤에 덧붙입니다.

```bash
curl -H 'X-Forwarded-For: 203.0.113.7' https://api.example.com/login
```

ALB가 기본 설정이라면 서버에 도착하는 헤더는 이렇게 됩니다.

```text
X-Forwarded-For: 203.0.113.7, 198.51.100.24
```

`198.51.100.24` 가 ALB가 실제로 본 클라이언트 주소이고, `203.0.113.7` 은 클라이언트가 적어 넣은 거짓말입니다.
**맨 앞 값은 클라이언트가 정하는 값입니다.** 맨 앞을 클라이언트 IP로 쓰면, 레이트 리밋은 요청마다 헤더를 바꾸는 것만으로 무력화되고, 감사 로그에는 공격자가 고른 IP가 남습니다.

그렇다고 맨 뒤 값을 쓰면 되는 것도 아닙니다. CloudFront → ALB → 서버 구조라면 맨 뒤 값은 CloudFront 엣지의 IP입니다.
**믿을 수 있는 값은 "내가 믿는 프록시가 적어준 값" 중 가장 왼쪽**이고, 그 위치는 인프라 구성이 정합니다.

## 오른쪽에서부터 세기

규칙을 말로 쓰면 이렇습니다.

1. 소켓 주소에서 출발한다.
2. 그 주소가 내가 믿는 프록시라면, 그 프록시가 적어준 값(헤더의 맨 오른쪽)으로 한 칸 왼쪽으로 간다.
3. 믿지 않는 주소를 처음 만나면 그것이 클라이언트 IP다.

ALB 하나만 있는 구성에서 위의 위조 요청을 따라가 보면 이렇습니다.

| 위치 | 값 | 판단 |
| --- | --- | --- |
| 소켓 | 10.0.12.34 | ALB의 사설 IP — 신뢰, 왼쪽으로 |
| XFF 맨 오른쪽 | 198.51.100.24 | 신뢰 목록에 없음 — **이것이 클라이언트** |
| XFF 그 왼쪽 | 203.0.113.7 | 보지 않는다 |

클라이언트가 헤더에 무엇을 적든, 그 값은 신뢰 경계 바깥에 있으므로 판단에 들어오지 않습니다.
이 방식에서 중요한 건 **멈추는 지점**입니다. 신뢰하지 않는 주소를 만난 뒤로는 더 왼쪽을 보지 않습니다.

## Express의 trust proxy

Express는 이 규칙을 `trust proxy` 설정으로 구현합니다. 꺼져 있으면 `req.ip` 는 소켓 주소와 같고, 켜면 위의 방식으로 `X-Forwarded-For` 를 거슬러 올라갑니다.
값의 종류에 따라 "누구를 믿느냐"를 다르게 표현합니다.

```typescript
import express from "express";

const app = express();

// 1) 홉 수: 소켓에서부터 N개의 프록시를 믿는다
app.set("trust proxy", 1);

// 2) 주소·대역: 이 대역에서 온 연결만 프록시로 믿는다
app.set("trust proxy", ["loopback", "10.0.0.0/16"]);

// 3) true: 전부 믿는다 — XFF 맨 왼쪽이 req.ip 가 된다. 쓰지 말 것
// app.set("trust proxy", true);
```

`true` 는 "모든 주소가 프록시"라는 뜻이라 결국 맨 왼쪽 값, 즉 클라이언트가 적어 보낸 값이 `req.ip` 가 됩니다. 앞에서 본 위조가 그대로 통합니다.
쿠키의 `Secure` 판단 때문에 `trust proxy` 를 켜면서 별생각 없이 `true` 를 넣는 경우가 많은데, 그 순간 `req.ip` 를 쓰는 모든 코드가 위조 가능한 값을 받게 됩니다.

> `trust proxy` 는 `req.ip` 뿐 아니라 `req.protocol`, `req.secure`, `req.hostname` 판단에도 영향을 줍니다. 각각이 어떤 `X-Forwarded-*` 헤더를 읽는지는 사용하는 Express 버전의 공식 문서에서 확인하세요.

### 홉 수와 대역, 무엇을 고를까

홉 수는 설정이 짧지만, **인프라 구성과 숫자가 어긋나는 순간 조용히 틀립니다.** 틀리는 방향이 두 가지이고, 둘 다 에러가 나지 않습니다.

| 어긋남 | 결과 | 드러나는 방식 |
| --- | --- | --- |
| 설정이 실제 홉보다 적다 | `req.ip` 가 프록시 IP | 모든 사용자가 같은 레이트 리밋 버킷 — 한꺼번에 429 |
| 설정이 실제 홉보다 많다 | `req.ip` 가 클라이언트가 적은 값 | 아무 증상 없음 — 위조가 가능해질 뿐 |

예를 들어 ALB만 있던 서비스 앞에 CloudFront를 붙이면 홉이 하나 늘어납니다. `trust proxy` 를 1로 둔 채라면 모든 사용자의 IP가 CloudFront 엣지 IP가 됩니다.
반대로 CloudFront를 걷어내면서 2를 그대로 두면, 겉보기엔 멀쩡한데 위조가 열립니다. **두 번째가 더 위험합니다.** 아무도 눈치채지 못하기 때문입니다.

대역 지정은 프록시 주소가 예측 가능할 때 더 단단합니다. VPC 안의 ALB는 VPC CIDR 안의 사설 IP로 연결해오니, VPC 대역을 신뢰 목록에 넣으면 홉 수를 셀 필요가 없습니다.
다만 CloudFront처럼 공인 IP 대역이 넓고 바뀌는 프록시는 목록으로 관리하기 어렵습니다. 이 경우는 뒤에서 다른 방법을 봅니다.

## 직접 파싱해야 할 때

프레임워크 설정에 맡기기 어려운 경우가 있습니다. 여러 프레임워크가 섞여 있거나, 웹소켓 업그레이드처럼 Express의 `req` 를 거치지 않는 경로가 있거나, 판단 근거를 로그에 남기고 싶을 때입니다.
Node.js의 `net.BlockList` 로 신뢰 대역을 표현하면 짧게 쓸 수 있습니다.

```typescript
import { BlockList, isIP } from "node:net";

const trustedProxies = new BlockList();
trustedProxies.addSubnet("10.0.0.0", 16, "ipv4"); // VPC 대역 (ALB)
trustedProxies.addAddress("127.0.0.1", "ipv4");   // 같은 호스트의 사이드카 프록시

function normalize(addr: string): string {
  const a = addr.trim();
  // 듀얼 스택 소켓에서는 IPv4 연결이 ::ffff:10.0.12.34 형태로 들어온다
  if (a.toLowerCase().startsWith("::ffff:") && isIP(a.slice(7)) === 4) {
    return a.slice(7);
  }
  return a;
}

function isTrusted(addr: string): boolean {
  const family = isIP(addr);
  if (family === 0) return false;
  return trustedProxies.check(addr, family === 4 ? "ipv4" : "ipv6");
}

/**
 * 신뢰하지 않는 첫 주소를 클라이언트 IP로 돌려준다.
 * 판단할 수 없으면 undefined.
 */
export function resolveClientIp(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
): string | undefined {
  if (!remoteAddress) return undefined;

  const raw = Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor ?? "";
  const chain = raw
    .split(",")
    .map(normalize)
    .filter((s) => s.length > 0);
  chain.push(normalize(remoteAddress));

  for (let i = chain.length - 1; i >= 0; i--) {
    const addr = chain[i];
    if (isIP(addr) === 0) return undefined; // 신뢰 구간 안에 IP가 아닌 값
    if (!isTrusted(addr)) return addr;
  }

  // 전부 신뢰 대역 — 내부 호출. 가장 왼쪽을 쓴다
  return chain[0];
}
```

몇 군데가 의도된 것입니다.

**소켓 주소에서 출발합니다.** 소켓 주소가 신뢰 대역이 아니라면 헤더는 아예 보지 않습니다. 누군가 로드밸런서를 거치지 않고 서버에 직접 붙었다면, 그 사람이 보낸 헤더는 전부 무시됩니다.

**IP가 아닌 값을 만나면 판단을 포기합니다.** 신뢰하는 프록시가 적은 자리에 IP가 아닌 문자열이 있다는 건 구성이 예상과 다르다는 신호입니다.
이때 아무 값이나 고르지 않고 `undefined` 를 돌려 호출하는 쪽이 결정하게 합니다. 레이트 리밋이라면 보수적인 공용 버킷에 넣는 식입니다.

**IPv4 매핑 주소를 정리합니다.** 서버가 `::` 에 바인딩돼 있으면 IPv4 연결의 소켓 주소가 `::ffff:` 접두어를 달고 옵니다. 정리하지 않으면 같은 사람이 로그에 두 가지 표기로 찍히고, 신뢰 대역 검사도 빗나갑니다.

포트가 붙은 값(`198.51.100.24:51234`)은 여기서 IP가 아닌 값으로 취급됩니다. ALB의 클라이언트 포트 보존 옵션을 켰다면 포트를 떼는 처리를 추가해야 하는데, IPv6 주소의 콜론과 헷갈리지 않게 형식을 확인한 뒤에 하세요.

테스트는 위조 시나리오를 표로 들고 있는 편이 좋습니다.

```typescript
import { describe, expect, it } from "vitest";
import { resolveClientIp } from "./client-ip";

describe("resolveClientIp", () => {
  it.each([
    // [소켓, XFF, 기대값]
    ["10.0.12.34", "198.51.100.24", "198.51.100.24"],
    ["10.0.12.34", "203.0.113.7, 198.51.100.24", "198.51.100.24"],   // 앞에 끼운 위조
    ["198.51.100.24", "203.0.113.7", "198.51.100.24"],               // ALB를 우회한 직접 접속
    ["::ffff:10.0.12.34", "198.51.100.24", "198.51.100.24"],         // 매핑 주소
    ["10.0.12.34", "garbage", undefined],                            // 신뢰 구간에 이상한 값
    ["10.0.12.34", undefined, "10.0.12.34"],                         // 헤더 없는 내부 호출
  ])("socket=%s xff=%s → %s", (socket, xff, expected) => {
    expect(resolveClientIp(socket, xff)).toBe(expected);
  });
});
```

세 번째 줄이 핵심입니다. 헤더 내용과 상관없이 **신뢰하지 않는 연결의 헤더는 버려진다**는 것을 고정해둡니다.

## 앞단 프록시가 하는 일

애플리케이션의 판단은 앞단이 헤더를 어떻게 다루는지에 기대고 있습니다. 그쪽 동작도 확인해야 합니다.

### ALB

ALB는 기본적으로 받은 연결의 상대편 주소를 `X-Forwarded-For` 끝에 덧붙입니다. 이 동작은 로드밸런서 속성 `routing.http.xff_header_processing.mode` 로 바꿀 수 있고, 기본값은 `append` 입니다.

```bash
aws elbv2 describe-load-balancer-attributes \
  --load-balancer-arn "$ALB_ARN" \
  --query "Attributes[?starts_with(Key, 'routing.http.xff')]"
```

`preserve` 는 헤더를 건드리지 않고, `remove` 는 지워서 보냅니다. 앞의 함수처럼 "신뢰하는 프록시가 오른쪽 끝에 적는다"를 전제로 하는 코드라면 **`append` 가 아니면 전제가 깨집니다.**
누군가 다른 목적으로 이 값을 바꿨는지 한 번은 확인해둘 만합니다. 각 모드의 정확한 동작은 [ALB의 HTTP 헤더 문서](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/x-forwarded-headers.html)에 표로 정리돼 있습니다.

### CloudFront 앞에 ALB가 있을 때

CloudFront도 뷰어의 IP를 `X-Forwarded-For` 끝에 덧붙여 오리진으로 보내고, ALB가 그 뒤에 CloudFront 엣지의 IP를 또 붙입니다.

```text
X-Forwarded-For: <뷰어가 적은 값...>, <뷰어 IP>, <CloudFront 엣지 IP>
```

엣지 IP는 공인 대역이고 범위가 넓어서 신뢰 목록으로 관리하기 번거롭습니다. 그래서 이 구성에서는 보통 둘 중 하나를 씁니다.

- **홉 수 2** — ALB와 CloudFront를 믿는다. 단, 아래의 진입 제한이 전제다.
- **`CloudFront-Viewer-Address` 헤더** — CloudFront가 뷰어의 IP와 포트를 담아 보내는 헤더. 기본으로는 전달되지 않고, 오리진 요청 정책에 추가해야 한다.

어느 쪽이든 **ALB가 CloudFront를 거친 요청만 받는다는 보장**이 먼저입니다. ALB에 직접 요청할 수 있다면, 공격자는 `X-Forwarded-For: 1.2.3.4` 를 붙여 보내 홉 수 2의 판단을 그대로 속일 수 있고, `CloudFront-Viewer-Address` 도 직접 적어 보낼 수 있습니다.

보안 그룹에서 CloudFront 오리진용 관리형 접두사 목록만 허용하는 것이 흔한 방법입니다.

```bash
aws ec2 describe-managed-prefix-lists \
  --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing \
  --query "PrefixLists[].{Id:PrefixListId,Name:PrefixListName}"
```

여기서 나온 ID를 ALB 보안 그룹의 인바운드 규칙 소스로 지정합니다. 접두사 목록은 다른 계정의 CloudFront 배포에서 오는 요청도 통과시키므로, CloudFront가 붙이는 비밀 헤더를 ALB 리스너 규칙에서 검사하는 방식을 함께 쓰기도 합니다.

> 관리형 접두사 목록을 참조하면 보안 그룹 규칙 한도를 생각보다 많이 차지할 수 있습니다. 계산 방식과 현재 한도는 VPC 공식 문서에서 확인하세요.

### nginx가 중간에 있을 때

ALB 뒤에 nginx를 두는 구성이라면, nginx가 같은 판단을 대신 하게 할 수 있습니다. `ngx_http_realip_module` 이 그 역할입니다.

```nginx
set_real_ip_from 10.0.0.0/16;
real_ip_header   X-Forwarded-For;
real_ip_recursive on;

location / {
    proxy_set_header X-Real-IP       $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_pass http://app;
}
```

`real_ip_recursive on` 이 앞에서 본 "오른쪽에서부터 신뢰 대역을 건너뛰기"입니다. 이게 꺼져 있으면 헤더의 맨 오른쪽 값을 그대로 씁니다.
이렇게 하면 `$remote_addr` 가 클라이언트 IP로 바뀌고, 애플리케이션은 `X-Real-IP` 하나만 읽으면 됩니다. 대신 **애플리케이션이 nginx 외의 경로로 노출되지 않아야** 그 헤더를 믿을 수 있습니다. 판단을 한 곳으로 옮겼을 뿐, 신뢰 경계라는 질문은 그대로 남습니다.

## 실제 값을 찍어보고 정하기

홉 수든 대역이든, 문서를 읽고 정하기보다 **실제로 도착하는 헤더를 보고** 정하는 게 정확합니다. 스테이징에 이런 엔드포인트를 잠깐 열어둡니다.

```typescript
app.get("/_debug/ip", (req, res) => {
  res.json({
    remoteAddress: req.socket.remoteAddress,
    xForwardedFor: req.headers["x-forwarded-for"] ?? null,
    viewerAddress: req.headers["cloudfront-viewer-address"] ?? null,
    expressIp: req.ip,
    resolved: resolveClientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"]),
  });
});
```

그리고 위조 헤더를 붙여 요청합니다.

```bash
# 정상 경로
curl -s https://staging.example.com/_debug/ip | jq

# 위조 헤더 — expressIp 와 resolved 가 바뀌면 안 된다
curl -s -H 'X-Forwarded-For: 203.0.113.7' https://staging.example.com/_debug/ip | jq

# CloudFront를 우회해 ALB에 직접 — 보안 그룹에 막혀 연결되지 않아야 한다(타임아웃)
curl -s --max-time 5 -H 'Host: staging.example.com' "https://$ALB_DNS/_debug/ip" -k
```

두 번째 요청에서 IP가 `203.0.113.7` 로 나오면 신뢰 범위가 넓은 것이고, 내 PC의 공인 IP 대신 사설 IP가 나오면 좁은 것입니다.
**인프라 구성을 바꿀 때마다 이 세 줄을 다시 돌리는 것**이 홉 수 설정이 조용히 어긋나는 걸 막는 가장 싼 방법입니다. 확인이 끝나면 엔드포인트는 닫거나 인증 뒤로 옮깁니다.

## 어디에 쓰는 IP인가

클라이언트 IP는 용도에 따라 요구되는 정확도가 다릅니다. 같은 함수의 결과를 쓰더라도 기대 수준을 나눠두는 게 좋습니다.

| 용도 | 위조됐을 때 | 판단 |
| --- | --- | --- |
| 레이트 리밋, 로그인 시도 제한 | 제한이 무력화된다 | 반드시 신뢰 경계로 판단 |
| 감사 로그 | 기록이 거짓이 된다 | 판단한 값과 **원본 헤더를 같이** 저장 |
| 지역별 통계, 언어 추정 | 통계가 조금 틀린다 | 정확도보다 편의 |
| IP 허용 목록 기반 접근 제어 | 우회된다 | 애플리케이션보다 네트워크 계층에서 |

감사 로그에 원본 `X-Forwarded-For` 와 소켓 주소를 함께 남기는 이유는, 나중에 신뢰 설정이 틀렸다는 걸 알게 됐을 때 **과거 기록을 다시 판단할 수 있게** 하기 위해서입니다. 판단 결과만 저장하면 그때의 오류를 되돌릴 방법이 없습니다.
IP 기반 접근 제어는 애플리케이션의 IP 판단에 기대기보다 보안 그룹이나 WAF처럼 연결 단계에서 거는 편이 안전합니다.

IPv6 클라이언트는 한 사용자가 여러 주소를 쓰기 쉬워서, 레이트 리밋 키를 주소 하나가 아니라 앞부분 대역으로 묶는 방법도 있습니다. 묶는 폭이 넓을수록 같은 망의 다른 사용자까지 함께 제한된다는 트레이드오프가 있습니다.

{% comment %} TODO: 실제 서비스의 앞단 구성(CloudFront 유무, ALB/nginx 배치)과 trust proxy를 어떻게 설정했는지 적어주세요 {% endcomment %}

## 정리

- `X-Forwarded-For` 의 **맨 왼쪽은 클라이언트가 정하는 값**입니다. 보안 판단에 쓰지 않습니다.
- 소켓 주소에서 출발해 **신뢰하는 프록시만 건너뛰고**, 처음 만나는 신뢰하지 않는 주소를 클라이언트로 봅니다.
- Express의 `trust proxy` 에 `true` 를 넣지 않습니다. 홉 수는 구성이 바뀌면 조용히 틀리니, 가능하면 대역으로 지정합니다.
- 홉 수가 실제보다 **많으면 위조**, **적으면 모두가 한 IP**입니다. 앞의 것이 더 늦게 발견됩니다.
- 어떤 헤더를 믿든, **앞단을 우회한 직접 접속이 막혀 있다**는 것이 전제입니다.
- 구성을 바꿀 때마다 위조 헤더를 붙인 요청으로 실제 결과를 확인합니다.

신뢰 경계를 코드로 표현하면 몇 줄이지만, 그 몇 줄이 맞는지는 인프라가 정합니다. 그래서 이 설정은 애플리케이션 코드와 인프라 변경 중 어느 쪽에서든 다시 들여다봐야 하는 자리입니다.
