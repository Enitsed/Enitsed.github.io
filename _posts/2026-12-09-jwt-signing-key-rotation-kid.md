---
layout: post
title: "JWT_SECRET 하나를 바꿨더니 전원이 로그아웃됐다 — 서명 키 회전과 kid"
date: 2026-12-09
tags: [backend, auth, security, typescript, api]
excerpt: "서명 키가 하나뿐인 JWT가 회전 때 무엇을 깨뜨리는지, kid와 키 묶음으로 서명 키와 검증 키를 분리하는 법, 롤링 배포 중에도 401이 나지 않는 3단계 회전 순서, 비대칭 키와 JWKS 공개, 알고리즘 고정, 키 유출 시 긴급 회전까지 jose 코드로 정리."
---

`JWT_SECRET` 은 대개 서비스를 처음 만들 때 한 번 정해지고, 그 뒤로 아무도 건드리지 않습니다.
바꾸는 순간 발급된 토큰이 전부 무효가 된다는 걸 다들 알기 때문입니다.

그래서 키 회전은 "언젠가 해야 할 일"로 남아 있다가, 키가 유출됐거나 보안 점검에서 지적받은 날 급하게 하게 됩니다.
그날 바꿀 수 있는 구조인지는 평소에 정해집니다.

## 키가 하나면 회전이 곧 장애다

가장 흔한 구성은 환경변수 하나로 서명하고 같은 값으로 검증하는 것입니다.

```typescript
import jwt from 'jsonwebtoken';

const token = jwt.sign({ sub: userId }, process.env.JWT_SECRET!, { expiresIn: '15m' });
const payload = jwt.verify(token, process.env.JWT_SECRET!);
```

이 값을 바꾸면 세 가지가 동시에 일어납니다.

- 이미 발급된 액세스 토큰이 **만료 전에** 전부 검증에 실패합니다.
- 리프레시 토큰도 같은 키로 서명한 JWT라면 갱신도 실패합니다. 사용자 입장에서는 **전원 강제 로그아웃**입니다.
- 롤링 배포 중에는 새 인스턴스와 옛 인스턴스가 서로 다른 키를 씁니다. 한쪽에서 받은 토큰을 다른 쪽에 보내면 401이 나고, 이게 **간헐적으로** 나타납니다.

세 번째가 가장 고약합니다. 로드밸런서가 요청을 어디로 보내느냐에 따라 같은 토큰이 통하기도 하고 안 통하기도 합니다.
배포가 끝나면 사라지니 원인을 놓치기 쉽습니다.

문제의 뿌리는 **"지금 서명에 쓰는 키"와 "검증할 때 받아주는 키"가 같은 값 하나로 묶여 있다**는 점입니다.
회전이 가능하려면 이 둘을 떼어놓아야 합니다.

## kid — 어느 키로 서명했는지 토큰에 적는다

JWT 헤더에는 `kid`(Key ID)라는 필드를 넣을 수 있습니다. 이 토큰을 어떤 키로 서명했는지를 적는 자리입니다.

```json
{ "alg": "ES256", "kid": "2026-12-a", "typ": "JWT" }
```

검증하는 쪽은 키를 하나가 아니라 **묶음(key set)**으로 들고 있다가, 헤더의 `kid` 로 맞는 키를 골라 검증합니다.
서명하는 쪽은 묶음 중 **하나만** 씁니다.

이렇게 나누면 회전은 "값을 바꾸는 일"이 아니라 "묶음에 키를 넣고 빼는 일"이 됩니다.
옛 키로 서명된 토큰은 옛 키가 묶음에 남아 있는 동안 계속 통합니다.

## 키 묶음을 코드로

아래는 [jose](https://github.com/panva/jose) 라이브러리 기준입니다. 서명 알고리즘은 ES256(ECDSA P-256)으로 잡았습니다.
비대칭 키를 쓰는 이유는 뒤에서 다룹니다.

키 묶음은 시크릿 저장소에 JSON 하나로 둡니다. 묶음에 든 키는 전부 검증에 쓰이고, `activeKid` 하나만 서명에 쓰입니다.

```json
{
  "activeKid": "2026-12-a",
  "keys": [
    { "kid": "2026-09-a", "privateJwk": { "kty": "EC", "crv": "P-256", "x": "...", "y": "...", "d": "..." } },
    { "kid": "2026-12-a", "privateJwk": { "kty": "EC", "crv": "P-256", "x": "...", "y": "...", "d": "..." } }
  ]
}
```

이 문서를 읽어서 서명 키 하나와 검증용 공개 키 묶음을 만듭니다.

```typescript
import { createLocalJWKSet, importJWK, type JWK } from 'jose';

const ALG = 'ES256';

export interface KeyringDoc {
  activeKid: string;
  keys: Array<{ kid: string; privateJwk: JWK }>;
}

// 개인 키 JWK에서 d(비밀 성분)를 뺀 것이 공개 키다
function toPublicJwk(kid: string, { d, ...pub }: JWK): JWK {
  return { ...pub, kid, alg: ALG, use: 'sig' };
}

export async function loadKeyring(doc: KeyringDoc) {
  const active = doc.keys.find((k) => k.kid === doc.activeKid);
  if (!active) throw new Error(`activeKid ${doc.activeKid} is not in keyring`);

  const kids = doc.keys.map((k) => k.kid);
  if (new Set(kids).size !== kids.length) throw new Error('duplicate kid in keyring');

  const publicJwks = { keys: doc.keys.map((k) => toPublicJwk(k.kid, k.privateJwk)) };

  return {
    activeKid: doc.activeKid,
    signingKey: await importJWK(active.privateJwk, ALG),
    publicJwks,
    verifyKeys: createLocalJWKSet(publicJwks),
  };
}

export type Keyring = Awaited<ReturnType<typeof loadKeyring>>;
```

시작할 때 검사를 두 개 넣었습니다. `activeKid` 가 묶음에 없거나 `kid` 가 중복이면 **기동 자체를 실패**시킵니다.
설정 실수가 런타임 401로 번지는 것보다 배포가 멈추는 편이 훨씬 싸게 끝납니다.

서명은 항상 활성 키로 하고, 헤더에 `kid` 를 적습니다.

```typescript
import { SignJWT } from 'jose';

export function issueAccessToken(kr: Keyring, userId: string) {
  return new SignJWT({})
    .setProtectedHeader({ alg: ALG, kid: kr.activeKid, typ: 'JWT' })
    .setSubject(userId)
    .setIssuer('https://api.example.com')
    .setAudience('example-app')
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(kr.signingKey);
}
```

검증은 묶음 전체를 넘깁니다. `createLocalJWKSet` 이 만든 함수가 헤더의 `kid` 와 `alg` 를 보고 맞는 키를 고릅니다.

```typescript
import { jwtVerify } from 'jose';

export async function verifyAccessToken(kr: Keyring, token: string) {
  const { payload } = await jwtVerify(token, kr.verifyKeys, {
    issuer: 'https://api.example.com',
    audience: 'example-app',
    algorithms: [ALG],
    clockTolerance: 30,
  });
  return payload;
}
```

묶음에 없는 `kid` 로 서명된 토큰은 서명 검사 전에 키를 찾지 못해 실패합니다. jose에서는 `ERR_JWKS_NO_MATCHING_KEY` 코드로 드러납니다.
이 코드는 로그에서 따로 세어두면 좋습니다. 평소에는 0이어야 하고, 회전 직후에 튀면 순서가 틀렸다는 뜻입니다.

## 회전은 세 단계로 나눠야 한다

키 묶음이 생겼다고 회전이 저절로 안전해지지는 않습니다. **새 키를 넣는 것과 새 키로 서명하기 시작하는 것을 같은 배포에서 하면** 처음 문제가 그대로 돌아옵니다.

롤링 배포 중에 새 인스턴스가 새 키로 서명한 토큰을, 아직 새 키를 모르는 옛 인스턴스가 받으면 401입니다.
시크릿을 런타임에 캐시해서 읽는 구조라면 인스턴스마다 새 묶음을 알게 되는 시점이 캐시 TTL만큼 어긋납니다.

그래서 회전은 이 순서를 지킵니다.

```text
T0  keys=[k1]      active=k1
T1  keys=[k1, k2]  active=k1   ← 1단계: 검증 묶음에만 추가
    ... 모든 인스턴스와 외부 검증자가 k2를 알 때까지 대기
T2  keys=[k1, k2]  active=k2   ← 2단계: 서명 키 전환
    ... 액세스 토큰 최대 수명 + 시계 허용 오차 + 전파 시간만큼 대기
T3  keys=[k2]      active=k2   ← 3단계: 옛 키 제거
```

각 단계 사이의 대기가 이 절차의 전부입니다.

1단계 뒤의 대기는 **전파 시간**입니다. 배포 한 바퀴, 시크릿 캐시 TTL, 그리고 뒤에서 다룰 외부 서비스의 JWKS 캐시 중 가장 긴 것을 기다립니다.

2단계 뒤의 대기는 **k1로 서명된 마지막 토큰이 자연스럽게 만료되는 시간**입니다.
액세스 토큰 수명이 15분이면 15분에 시계 허용 오차와 전파 시간을 더한 만큼입니다. 넉넉하게 하루를 두어도 손해 볼 건 없습니다.

> 3단계를 서두르면 안 되는 토큰이 하나 더 있습니다. 리프레시 토큰을 JWT로 발급하고 같은 묶음으로 서명한다면,
> 옛 키를 지울 수 있는 시점은 액세스 토큰이 아니라 **리프레시 토큰의 최대 수명** 뒤입니다. 수명이 몇 주라면 그만큼 옛 키를 남겨야 합니다.

이 비대칭이 리프레시 토큰을 JWT가 아니라 DB에 저장하는 불투명 문자열로 두는 이유 중 하나입니다.
그쪽 설계는 [리프레시 토큰 회전과 무효화](/blog/refresh-token-rotation-revocation/)에 정리해뒀습니다.

### 회전 키를 만드는 스크립트

새 키 생성은 사람이 손으로 하기보다 스크립트로 둡니다. `kid` 는 공개 키의 JWK 썸네일(RFC 7638)로 만들면 키 내용에서 결정되어 충돌 걱정이 없습니다.

```typescript
import { calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';

const { privateKey } = await generateKeyPair('ES256', { extractable: true });
const privateJwk = await exportJWK(privateKey);
const kid = await calculateJwkThumbprint(privateJwk);   // 공개 성분(kty, crv, x, y)만으로 계산된다

console.log(JSON.stringify({ kid, privateJwk }));
```

날짜를 붙인 `kid` 가 운영자에게는 더 읽기 좋습니다. 어느 쪽이든 **한 번 쓴 kid를 다른 키에 다시 쓰지 않는 것**만 지키면 됩니다.

> `kid` 는 토큰을 보낸 쪽이 마음대로 적을 수 있는 값입니다. 이 값을 파일 경로나 SQL에 그대로 넣어 키를 찾으면 안 됩니다.
> 위 코드처럼 메모리에 올려둔 묶음 안에서만 찾고, 없으면 실패시킵니다.

## kid가 없던 시절의 토큰

기존 서비스에 이걸 도입하면 첫 배포 시점에 이미 `kid` 없이 발급된 토큰들이 돌아다닙니다.
이 토큰들은 잠깐 동안 옛 방식으로 검증해줘야 합니다.

```typescript
import { decodeProtectedHeader, jwtVerify } from 'jose';

const legacySecret = new TextEncoder().encode(process.env.LEGACY_JWT_SECRET!);
const common = { issuer: 'https://api.example.com', audience: 'example-app', clockTolerance: 30 };

export async function verifyWithLegacy(kr: Keyring, token: string) {
  const header = decodeProtectedHeader(token);

  if (header.kid === undefined) {
    // 이행 기간 전용 경로. 옛 토큰 최대 수명이 지나면 이 분기를 지운다.
    const { payload } = await jwtVerify(token, legacySecret, { ...common, algorithms: ['HS256'] });
    return payload;
  }

  const { payload } = await jwtVerify(token, kr.verifyKeys, { ...common, algorithms: ['ES256'] });
  return payload;
}
```

`decodeProtectedHeader` 는 서명을 검사하지 않고 헤더만 읽습니다. 여기서 읽은 값은 **어느 경로로 갈지 고르는 데만** 쓰고, 신뢰는 그 뒤의 `jwtVerify` 가 결정합니다.

옛 토큰이 `iss`·`aud` 없이 발급됐다면 이 분기에서는 해당 옵션을 빼야 합니다. 그 차이까지 포함해 이 분기는 **기한을 정해두고 지우는 코드**입니다.

## 알고리즘은 반드시 고정한다

위 코드의 두 분기는 각자 `algorithms` 를 하나씩만 허용합니다. 이건 선택이 아니라 필수입니다.

JWT 헤더의 `alg` 도 `kid` 처럼 토큰을 보낸 쪽이 적는 값입니다.
검증 라이브러리가 헤더의 `alg` 를 그대로 믿으면, RS256 공개 키를 HS256의 비밀 키로 써서 검증하게 만드는 공격이 알려져 있습니다. 공개 키는 말 그대로 공개돼 있으니 공격자가 그 값으로 HMAC 서명을 만들 수 있습니다.
`alg: none` 을 받아주는 구현도 같은 계열의 문제입니다.

jose는 키 객체가 특정 알고리즘에 묶이는 구조라 이런 혼동이 일어나기 어렵지만, 그래도 `algorithms` 를 명시해두면 의도가 코드에 남습니다.
다른 라이브러리를 쓴다면 허용 알고리즘을 지정하는 옵션이 있는지, 기본값이 무엇인지 문서에서 반드시 확인하세요.

## 대칭 키와 비대칭 키

HS256 같은 대칭 키는 서명과 검증에 같은 비밀을 씁니다. 키 묶음과 `kid` 는 HS256에서도 똑같이 쓸 수 있으니, 회전 자체를 위해 비대칭으로 갈 필요는 없습니다.

차이는 **검증하는 쪽이 여럿일 때** 드러납니다.

| | 대칭 (HS256) | 비대칭 (ES256, RS256 등) |
| --- | --- | --- |
| 검증자가 가진 것 | 서명할 수 있는 비밀 | 공개 키 |
| 검증자 하나가 털리면 | 토큰 위조 가능 | 위조 불가 |
| 키 배포 | 시크릿을 서비스마다 복사 | JWKS URL 하나 공개 |
| 회전 시 할 일 | 모든 검증자의 시크릿 갱신 | 발급자의 JWKS만 갱신 |
| 토큰 크기·연산 | 작고 빠름 | 서명이 길고 연산이 더 무거움 |

발급과 검증이 한 서비스 안에서 끝난다면 대칭 키로 충분합니다.
API 게이트웨이, 다른 팀 서비스, 워커처럼 검증만 하는 곳이 생기기 시작하면 그곳마다 **서명 능력까지 나눠주는 셈**이라 비대칭이 낫습니다.

## JWKS를 공개하고 외부에서 검증하기

비대칭 키를 쓰면 공개 키 묶음을 HTTP로 내놓을 수 있습니다. 관례적인 경로는 `/.well-known/jwks.json` 입니다.

```typescript
app.get('/.well-known/jwks.json', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  res.json(keyring.publicJwks);   // d가 빠진 공개 키만
});
```

여기에 **개인 키가 섞여 나가지 않는지**는 테스트로 묶어두는 게 좋습니다. 응답의 어떤 키에도 `d` 가 없어야 합니다.

```typescript
it('JWKS에 개인 키 성분이 없다', async () => {
  const res = await request(app).get('/.well-known/jwks.json');
  for (const k of res.body.keys) expect(k).not.toHaveProperty('d');
});
```

검증만 하는 서비스는 이 URL을 가리키기만 하면 됩니다.

```typescript
import { createRemoteJWKSet, jwtVerify } from 'jose';

const jwks = createRemoteJWKSet(new URL('https://api.example.com/.well-known/jwks.json'));

export async function verify(token: string) {
  const { payload } = await jwtVerify(token, jwks, {
    issuer: 'https://api.example.com',
    audience: 'example-app',
    algorithms: ['ES256'],
  });
  return payload;
}
```

`createRemoteJWKSet` 은 받아온 묶음을 캐시하고, 모르는 `kid` 가 오면 다시 받아옵니다. 그래서 1단계를 조금 서둘러도 외부 검증자는 대개 스스로 따라옵니다.
다만 재요청 사이에 쿨다운이 있어서, 모르는 `kid` 토큰이 몰려도 JWKS 엔드포인트를 두드리지 않습니다. 캐시 수명·쿨다운·타임아웃은 `cacheMaxAge`, `cooldownDuration`, `timeoutDuration` 옵션으로 조절하고, 기본값은 쓰는 버전의 jose 문서에서 확인하세요.

> 이 자동 재요청에 기대서 1단계를 건너뛰면 안 됩니다. 쿨다운 동안 들어온 새 키 토큰은 실패하고,
> 다른 라이브러리나 게이트웨이는 모르는 kid에 재요청을 하지 않을 수도 있습니다. 공개 먼저, 서명 전환은 나중입니다.

## 키가 유출됐을 때

계획된 회전은 위 3단계로 천천히 하면 됩니다. 유출은 다릅니다. 기다리는 동안 그 키로 누구든 토큰을 만들 수 있으니 **즉시 묶음에서 빼야 합니다.**

```text
평소   keys=[k1, k2]  active=k2   ← k2 유출
긴급   keys=[k3]      active=k3   ← k1·k2 제거, 새 키로 바로 서명
```

이 순간 k2로 서명된 정상 토큰도 함께 무효가 됩니다. 피할 수 없고, 남는 질문은 **사용자가 그걸 얼마나 느끼느냐**입니다.

- 리프레시 토큰이 DB 기반 불투명 문자열이라면: 클라이언트가 401을 받고 갱신하면 새 키로 서명된 액세스 토큰을 받습니다. 사용자는 거의 모릅니다.
- 리프레시 토큰도 유출된 키로 서명한 JWT라면: 갱신도 실패하니 전원 재로그인입니다.

그리고 이 긴급 절차에서 k3를 처음 보는 인스턴스가 있으면 롤링 배포 동안 401이 섞입니다. 유출 대응에서는 감수할 비용이지만, 시크릿 갱신 후 **전체 재시작을 한 번에 거는 절차**를 미리 적어두면 그 구간이 짧아집니다.
시크릿을 어떻게 주입하고 재시작 없이 다시 읽을지는 [빌드·런타임 주입과 회전](/blog/secret-injection-build-runtime-rotation/)에서 다뤘습니다.

> 개인 키가 애플리케이션 메모리에 아예 올라오지 않게 하려면 KMS 같은 관리형 서명 서비스로 서명을 맡기는 방법도 있습니다.
> 유출 위험은 크게 줄지만 서명마다 네트워크 호출과 비용이 붙고, jose의 `sign()` 대신 서명 부분을 직접 조립해야 합니다. 발급 빈도와 지연 예산을 보고 고를 문제입니다.

## 정리

| 하고 싶은 것 | 필요한 것 |
| --- | --- |
| 회전 중에 401이 안 나게 | 키 묶음 + `kid`, 그리고 추가 → 전환 → 제거의 3단계 |
| 옛 키를 언제 지울지 알기 | 서명에 쓰는 모든 토큰 종류의 최대 수명 |
| 검증자를 여럿 두기 | 비대칭 키 + JWKS 공개 |
| 헤더 조작 막기 | `algorithms` 고정, `kid` 는 메모리 묶음에서만 조회 |
| 유출에 버티기 | DB 기반 리프레시 토큰, 전체 재시작 절차 |

당장 회전할 계획이 없어도 `kid` 와 키 묶음 구조만큼은 먼저 넣어두는 편이 낫습니다. 묶음에 키가 하나뿐이어도 코드는 같습니다.
그래야 회전이 필요한 날 할 일이 "코드를 고쳐 배포"가 아니라 "설정에 키를 하나 넣고 기다리기"가 됩니다.

{% comment %} TODO: 실제로 서명 키를 회전해 본 경험(대칭/비대칭, 회전 주기, 겪은 문제)이 있다면 적어주세요 {% endcomment %}
