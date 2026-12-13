---
layout: post
title: "브라우저에선 열리는데 서버에서 부르면 인증서 오류가 난다 — TLS 인증서 체인과 만료 감시"
date: 2026-12-14
tags: [devops, security, nodejs, aws, typescript]
excerpt: "브라우저는 통과시키고 Node.js·curl은 거절하는 '중간 인증서 누락'이 왜 생기는지, openssl로 서버가 실제로 보내는 체인을 확인하는 법, 서버·클라이언트 각각에서 고치는 법, 그리고 엄격한 클라이언트로 체인과 만료일을 함께 감시하는 스크립트까지."
---

주소창에 넣으면 자물쇠가 잘 뜨는 사이트인데, 서버 코드에서 같은 주소를 부르면 `unable to verify the first certificate` 가 납니다.
상대에게 물어보면 "브라우저에서 확인해보니 정상"이라는 답이 돌아옵니다. 둘 다 거짓말은 아닙니다.

브라우저는 서버의 설정 실수를 조용히 메워주고, 서버 쪽 클라이언트는 그러지 않습니다.
같은 이유로 "브라우저로 확인했으니 인증서는 괜찮다"는 감시 방법도 믿을 수 없습니다.

## 인증서는 한 장이 아니라 사슬이다

클라이언트가 믿는 것은 운영체제나 런타임에 미리 들어 있는 **루트 인증서**뿐입니다.
그런데 루트는 웹사이트 인증서에 직접 서명하지 않고, 중간에 **중간 인증서(intermediate)**를 둡니다.

```text
루트 CA          ← 클라이언트의 신뢰 저장소에 이미 있음
 └ 중간 CA       ← 서버가 보내줘야 함
    └ example.com (리프)  ← 서버가 보내줘야 함
```

TLS 핸드셰이크에서 서버는 리프와 중간 인증서를 함께 보내야 합니다. 클라이언트는 그걸 받아 자기 저장소의 루트까지 서명을 따라 올라갑니다.
서버가 리프만 보내면 사슬이 중간에서 끊기고, 클라이언트는 리프의 서명자를 찾을 수 없습니다.

### 브라우저는 왜 통과하는가

브라우저 대부분은 끊긴 사슬을 스스로 잇습니다. 인증서 안의 AIA(Authority Information Access) 항목에 적힌 주소에서 중간 인증서를 내려받거나, 이전에 본 중간 인증서를 기억해두었다가 씁니다.
그래서 서버 설정이 틀려도 사용자 화면에는 아무 문제가 없습니다.

Node.js, curl, 대부분의 언어 런타임은 이 보정을 하지 않습니다. 서버가 보낸 것만으로 사슬을 만들어야 하고, 못 만들면 실패합니다.

| 클라이언트 | 빠진 중간 인증서 | 결과 |
| --- | --- | --- |
| 데스크톱 브라우저 | 대체로 스스로 채움 | 정상처럼 보임 |
| Node.js (`https`, `fetch`) | 채우지 않음 | `UNABLE_TO_VERIFY_LEAF_SIGNATURE` |
| curl / OpenSSL | 채우지 않음 | `unable to get local issuer certificate` 등 |
| 모바일 앱의 HTTP 클라이언트 | 플랫폼마다 다름 | 일부 기기에서만 실패 |

마지막 줄이 가장 곤란합니다. 서버 간 호출뿐 아니라 앱에서도 "특정 기기에서만 연결이 안 된다"로 나타날 수 있습니다.

> 브라우저의 보정 동작은 브라우저와 버전마다 다릅니다. "어느 브라우저는 된다"를 근거로 서버 설정이 맞다고 판단하지 마세요.

## 서버가 실제로 보내는 것을 확인하기

진단은 브라우저가 아니라 보정하지 않는 클라이언트로 합니다. `openssl s_client` 가 가장 직접적입니다.

```bash
openssl s_client -connect api.example.com:443 \
  -servername api.example.com -showcerts </dev/null
```

출력에서 봐야 할 곳은 두 군데입니다.

```text
Certificate chain
 0 s:CN = api.example.com
   i:C = US, O = Example CA, CN = Example Intermediate CA
---
...
Verify return code: 21 (unable to verify the first certificate)
```

`Certificate chain` 아래 번호가 서버가 보낸 인증서들입니다. 정상이라면 `0`(리프) 다음에 `1`(중간)이 있고, `0` 의 `i:`(발급자)가 `1` 의 `s:`(주체)와 같아야 합니다.
위처럼 `0` 하나뿐이고 검증 코드가 21이면 중간 인증서가 빠진 것입니다. 정상이면 `Verify return code: 0 (ok)` 가 나옵니다.

`-servername` 을 빼먹지 마세요. 한 IP에 여러 도메인이 올라간 로드밸런서나 CDN은 SNI로 어떤 인증서를 줄지 고르기 때문에, 빼면 엉뚱한 인증서를 보고 판단하게 됩니다.

만료일만 빠르게 보려면 리프를 바로 파싱합니다.

```bash
openssl s_client -connect api.example.com:443 \
  -servername api.example.com </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -issuer -enddate
```

## 서버 쪽에서 고치기

### 직접 TLS를 종료하는 경우

nginx라면 `ssl_certificate` 에 리프만 든 파일이 아니라 **리프 + 중간을 이어 붙인 파일**을 지정합니다.

```nginx
server {
    listen 443 ssl;
    server_name api.example.com;

    # cert.pem(리프만)이 아니라 fullchain.pem(리프 + 중간)
    ssl_certificate     /etc/ssl/example/fullchain.pem;
    ssl_certificate_key /etc/ssl/example/privkey.pem;
}
```

ACME 클라이언트(certbot 등)는 보통 `cert.pem` 과 `fullchain.pem` 을 따로 만들어 줍니다. 이름이 비슷해서 잘못 고르기 쉽습니다.
CA에서 파일을 따로 받았다면 직접 이어 붙이면 됩니다. **리프가 맨 앞**이고, 그 뒤에 리프를 서명한 중간 인증서가 옵니다.

```bash
cat leaf.crt intermediate.crt > fullchain.pem

# 순서 확인: 각 인증서의 주체와 발급자를 위에서부터 출력
openssl crl2pkcs7 -nocrl -certfile fullchain.pem \
  | openssl pkcs7 -print_certs -noout

# 배포 전에 사슬이 이어지는지 로컬에서 검증
openssl verify -untrusted intermediate.crt leaf.crt
```

루트 인증서는 넣지 않아도 됩니다. 클라이언트가 이미 갖고 있어야 의미가 있는 인증서라, 보내봐야 핸드셰이크 크기만 커집니다.

Node.js로 직접 HTTPS 서버를 띄우는 경우도 같습니다. `cert` 에 이어 붙인 PEM을 그대로 넘기면 됩니다.

```typescript
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';

createServer(
  {
    cert: readFileSync('/etc/ssl/example/fullchain.pem'), // 리프 + 중간
    key: readFileSync('/etc/ssl/example/privkey.pem'),
  },
  app,
).listen(443);
```

### 관리형 로드밸런서를 쓰는 경우

AWS에서 ALB나 CloudFront에 ACM이 **발급한** 인증서를 붙이면 체인은 ACM이 알아서 구성합니다. 이 경로에서는 체인 누락이 생기기 어렵습니다.
문제는 외부에서 산 인증서를 ACM에 **가져오는(import)** 경우입니다. 가져오기 화면에는 인증서 본문, 개인 키, 인증서 체인을 따로 넣는 칸이 있고, 체인 칸을 비워도 가져오기 자체는 될 수 있습니다.

> 가져온 인증서는 ACM이 자동 갱신하지 않습니다. 만료 전에 사람이 새 인증서를 다시 가져와야 합니다. ACM이 발급한 인증서의 자동 갱신 조건(DNS 검증 레코드 유지 등)은 [ACM 관리형 갱신 문서](https://docs.aws.amazon.com/acm/latest/userguide/managed-renewal.html)를 확인하세요.

DNS 검증으로 발급한 ACM 인증서는 검증용 CNAME 레코드가 남아 있어야 갱신이 이어집니다. DNS를 정리하다 "이건 뭐지" 하고 지우기 쉬운 레코드라, 레코드에 용도를 적어두거나 IaC로 묶어두는 편이 안전합니다.

## 클라이언트 쪽에서 버티기

상대 서버가 우리 것이 아니면 고칠 수 없습니다. 상대가 고칠 때까지 호출은 돌아가야 합니다.

### 하지 말아야 할 것

가장 먼저 검색되는 답은 검증을 끄는 것입니다.

```typescript
// 하지 말 것: 이 에이전트를 쓰는 모든 요청에서 인증서 검증이 사라진다
new https.Agent({ rejectUnauthorized: false });

// 더 나쁨: 프로세스 전체의 모든 TLS 연결에서 검증이 사라진다
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
```

이건 사슬 문제만 넘기는 게 아니라 **상대가 진짜 그 서버인지** 확인하는 단계를 통째로 버립니다. 중간에서 누가 가로채도 모릅니다.
환경 변수 쪽은 한 번 들어가면 범위가 프로세스 전체라 다른 외부 호출까지 같이 무방비가 됩니다.

### 빠진 중간 인증서만 신뢰 목록에 더하기

빠진 것은 중간 인증서 하나입니다. 그 하나만 추가로 알려주면 사슬이 이어집니다.
중간 인증서는 CA가 공개하므로 CA 저장소나 리프의 AIA 주소에서 받아 지문을 확인한 뒤 저장합니다.

프로세스 전체에 더하려면 `NODE_EXTRA_CA_CERTS` 를 씁니다. 기본 신뢰 목록을 **대체하지 않고 확장**합니다.

```bash
# 프로세스 시작 시점에만 읽힌다. 실행 중에 바꿔도 반영되지 않는다
NODE_EXTRA_CA_CERTS=/app/certs/partner-intermediate.pem node dist/server.js
```

특정 호출에만 적용하려면 에이전트의 `ca` 옵션을 쓰는데, 여기에 함정이 있습니다.
**`ca` 를 지정하면 기본 루트 목록이 대체됩니다.** 중간 인증서만 넣으면 이번엔 루트를 못 찾아 실패합니다.

```typescript
import { Agent } from 'node:https';
import { readFileSync } from 'node:fs';
import { rootCertificates } from 'node:tls';

const partnerIntermediate = readFileSync('/app/certs/partner-intermediate.pem', 'utf8');

// 기본 루트 목록 + 빠진 중간 인증서
export const partnerAgent = new Agent({
  keepAlive: true,
  ca: [...rootCertificates, partnerIntermediate],
});
```

이 우회는 상대가 인증서를 갱신하면서 중간 CA가 바뀌면 다시 깨집니다. 우회를 넣었다면 상대에게 체인 수정을 요청하는 일도 같이 남겨둬야 합니다.

### 컨테이너 이미지의 신뢰 저장소

증상이 비슷한데 원인이 반대인 경우도 있습니다. 서버는 멀쩡한데 **우리 쪽에 루트가 없는** 경우입니다.

슬림 계열 베이스 이미지에는 `ca-certificates` 패키지가 빠져 있는 경우가 있고, 그러면 curl이나 시스템 OpenSSL을 쓰는 도구는 모든 HTTPS 호출에 실패합니다.
Node.js는 기본적으로 바이너리에 내장된 루트 목록을 쓰기 때문에 같은 이미지에서 Node만 멀쩡하고 헬스체크 스크립트의 curl만 실패하는 식으로 엇갈려 보일 수 있습니다.

```dockerfile
FROM node:22-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*
```

> 시스템 신뢰 저장소를 쓰게 하는 옵션 등 Node.js의 인증서 관련 동작은 버전마다 추가·변경되고 있습니다. 사용하는 버전의 [TLS 문서](https://nodejs.org/api/tls.html)와 CLI 옵션 문서를 확인하세요.

에러 코드로 방향을 먼저 가르면 헤매는 시간이 줄어듭니다.

| Node.js 에러 코드 | 의미 | 먼저 볼 곳 |
| --- | --- | --- |
| `UNABLE_TO_VERIFY_LEAF_SIGNATURE` | 리프의 발급자를 못 찾음 | 서버가 중간 인증서를 보내는지 |
| `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` | 사슬 끝의 루트가 저장소에 없음 | 클라이언트 신뢰 저장소, 사내 프록시 |
| `SELF_SIGNED_CERT_IN_CHAIN` | 사슬에 모르는 자체 서명 인증서 | 사내 CA, TLS 가로채는 프록시 |
| `CERT_HAS_EXPIRED` | 사슬의 어느 인증서가 만료됨 | 리프뿐 아니라 중간도 |
| `ERR_TLS_CERT_ALTNAME_INVALID` | 이름이 인증서와 안 맞음 | SNI, 와일드카드 범위 |

## 만료와 체인을 같이 감시하기

인증서 문제는 대부분 갱신 순간에 생깁니다. 만료를 놓치거나, 갱신하면서 파일을 잘못 고르거나, 한 곳만 바꾸고 다른 곳을 잊습니다.
그래서 감시는 "만료일이 며칠 남았나"와 "엄격한 클라이언트가 통과시키나"를 함께 봐야 합니다.

브라우저와 달리 Node.js는 사슬을 보정하지 않으니, 그 자체가 좋은 검사기입니다.

```typescript
import { connect } from 'node:tls';

type CertCheck = {
  target: string;
  authorized: boolean;
  error: string | null;
  subject: string;
  issuer: string;
  validTo: Date;
  daysLeft: number;
};

export function checkCertificate(
  hostname: string,
  opts: { address?: string; port?: number; timeoutMs?: number } = {},
): Promise<CertCheck> {
  const { address = hostname, port = 443, timeoutMs = 5000 } = opts;

  return new Promise((resolve, reject) => {
    const socket = connect(
      {
        host: address, // 특정 IP·엔드포인트를 직접 찌를 때 사용
        port,
        servername: hostname, // SNI는 항상 실제 도메인으로
        rejectUnauthorized: false, // 실패해도 연결을 유지해 사유를 읽는다
      },
      () => {
        const cert = socket.getPeerCertificate();
        const validTo = new Date(cert.valid_to);
        resolve({
          target: `${hostname} @ ${address}:${port}`,
          authorized: socket.authorized,
          error: socket.authorized ? null : String(socket.authorizationError),
          subject: cert.subject?.CN ?? '',
          issuer: cert.issuer?.CN ?? '',
          validTo,
          daysLeft: Math.floor((validTo.getTime() - Date.now()) / 86_400_000),
        });
        socket.end();
      },
    );

    socket.setTimeout(timeoutMs, () => socket.destroy(new Error(`timeout: ${hostname}`)));
    socket.on('error', reject);
  });
}
```

`rejectUnauthorized: false` 는 여기서만 의미가 있습니다. 실제 요청을 보내지 않고 **검증 결과를 읽기 위해** 연결을 유지하는 것이고, `socket.authorized` 와 `authorizationError` 로 검증 결과는 그대로 확인합니다.

이걸 주기적으로 돌려 기준에 걸리면 알립니다.

```typescript
const TARGETS = [
  { hostname: 'api.example.com' },
  { hostname: 'admin.example.com' },
  // 외부 의존: 우리가 부르는 상대도 감시 대상이다
  { hostname: 'partner-api.example.net' },
];

const WARN_DAYS = 21;

export async function runCertificateCheck(notify: (msg: string) => Promise<void>) {
  const results = await Promise.allSettled(
    TARGETS.map((t) => checkCertificate(t.hostname)),
  );

  for (const [i, r] of results.entries()) {
    const name = TARGETS[i].hostname;
    if (r.status === 'rejected') {
      await notify(`[cert] ${name}: 접속 실패 (${r.reason})`);
      continue;
    }
    const c = r.value;
    if (!c.authorized) {
      await notify(`[cert] ${c.target}: 검증 실패 ${c.error} (issuer=${c.issuer})`);
    } else if (c.daysLeft <= WARN_DAYS) {
      await notify(`[cert] ${c.target}: ${c.daysLeft}일 남음 (${c.validTo.toISOString()})`);
    }
  }
}
```

### 어디서, 무엇을 찌를 것인가

**밖에서 찌릅니다.** 서버 안에서 인증서 파일의 만료일을 읽으면, 파일은 갱신됐는데 프로세스가 아직 옛 인증서를 물고 있는 상황을 못 잡습니다. nginx는 설정을 다시 읽어야 새 파일을 쓰고, Node.js 서버도 다시 읽게 만들어야 합니다.

**엔드포인트마다 찌릅니다.** 같은 도메인이라도 리전별 로드밸런서, CDN, 스테이징이 각자 인증서를 들고 있을 수 있습니다. 위 함수의 `address` 에 각 엔드포인트를 넣고 `servername` 은 실제 도메인으로 두면 하나씩 확인할 수 있습니다.

**우리가 부르는 상대도 찌릅니다.** 결제사, 메시지 발송 서비스처럼 서버가 호출하는 외부 API의 인증서가 깨지면 장애는 우리 쪽에서 납니다. 미리 알면 상대에게 먼저 연락할 수 있습니다.

알림 기준은 갱신 주기에 맞춥니다. 자동 갱신이 정상이라면 경고 구간에 들어가는 일 자체가 없어야 하므로, **경고가 울렸다는 것은 자동 갱신이 실패했다는 신호**입니다.
그 의미로 보면 이 알람은 [증상 기반 알람](/blog/alerting-slo-error-budget-burn-rate/)보다 앞단의 원인 알람이고, 울리면 갱신 로그부터 보면 됩니다.

> 공인 인증서의 최대 유효 기간은 업계 규칙에 따라 단계적으로 줄어드는 중입니다. 정확한 일정은 CA/Browser Forum과 사용하는 CA의 공지를 확인하세요. 기간이 짧아질수록 사람이 하는 갱신은 버티기 어렵고, 자동 갱신과 그 감시가 더 중요해집니다.

## 정리

- 브라우저는 빠진 중간 인증서를 메워주고, 서버 쪽 클라이언트는 메워주지 않는다. 브라우저로 확인한 "정상"은 체인 검증이 아니다.
- 서버가 보내는 체인은 `openssl s_client -servername ... -showcerts` 로 본다. 검증 코드 21이면 중간 인증서 누락을 먼저 의심한다.
- 서버 쪽은 리프 + 중간을 이어 붙인 파일을 쓴다. 리프가 맨 앞, 루트는 넣지 않는다. ACM에 가져온 인증서는 체인 칸과 수동 갱신을 챙긴다.
- 상대 서버가 틀렸을 때 검증을 끄지 말고, 빠진 중간 인증서만 신뢰 목록에 더한다. Node.js의 `ca` 는 기본 목록을 대체하므로 `rootCertificates` 와 합친다.
- 감시는 밖에서, 엔드포인트마다, 보정하지 않는 클라이언트로 한다. 만료 경고는 자동 갱신 실패의 신호로 다룬다.

외부 API를 부르는 쪽의 다른 함정은 [HTTP 클라이언트 커넥션 재사용 글](/blog/http-client-keepalive-socket-exhaustion/)에, 고객이 준 주소로 요청을 보낼 때의 문제는 [웹훅 발신 글](/blog/outbound-webhook-ssrf-delivery/)에 정리해 두었습니다.
