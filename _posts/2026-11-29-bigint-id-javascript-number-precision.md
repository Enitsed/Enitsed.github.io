---
layout: post
title: "조회한 글 번호와 돌아온 글 번호가 다르다 — BIGINT 식별자와 JavaScript의 Number"
date: 2026-11-29
tags: [backend, typescript, nodejs, mysql, api]
excerpt: "64비트 정수 ID가 JavaScript의 Number를 지나면서 조용히 반올림되는 자리들. 2^53 경계, 드라이버별 BIGINT 반환 형태, BigInt를 JSON으로 내보낼 때의 오류, 브라우저의 JSON.parse, 그리고 ID를 API에서 문자열로 내보내는 결정과 그 트레이드오프."
---

서버 로그에는 `9007199254740993`번 글을 조회했다고 찍혀 있는데, 화면은 `9007199254740992`번 글을 열어달라고 다시 요청합니다.
DB도 맞고 쿼리도 맞습니다. 숫자가 JavaScript의 `Number`를 한 번 지나가면서 1이 사라졌을 뿐이고, 그 과정에서 오류는 한 줄도 나지 않습니다.

## 2^53이라는 경계

JavaScript의 `Number`는 64비트 부동소수점입니다. 정수를 **빈틈없이** 표현할 수 있는 건 가수부 53비트까지입니다.

```typescript
Number.MAX_SAFE_INTEGER;                  // 9007199254740991 (2^53 - 1)
9007199254740993 === 9007199254740992;    // true
Number.isSafeInteger(9007199254740992);   // false
```

이 경계를 넘으면 표현할 수 있는 정수 사이에 구멍이 생깁니다. 처음엔 홀수가 사라지고, 더 커지면 간격이 4, 8로 벌어집니다.
가장 가까운 표현 가능한 값으로 반올림될 뿐 예외는 없으니, 틀린 ID가 정상 값처럼 흘러갑니다.

MySQL의 `BIGINT`는 부호 있는 64비트, `BIGINT UNSIGNED`는 그 두 배까지 담습니다. 컬럼 타입은 안전한데 그 값을 받는 런타임이 절반도 못 담는 셈입니다.

## AUTO_INCREMENT는 거기까지 안 간다?

1부터 하나씩 올라가는 ID가 2^53에 닿을 일은 사실상 없습니다. 그래서 이 문제는 "우리와는 상관없는 얘기"로 넘어가기 쉽습니다.
하지만 64비트 정수가 들어오는 경로는 AUTO_INCREMENT만이 아닙니다.

- **시간 기반 분산 ID** — 상위 비트에 밀리초 타임스탬프를 넣고 아래에 머신 번호와 시퀀스를 넣는 방식은 값이 처음부터 큽니다. 타임스탬프를 22비트만 밀어도 기준 시점에서 한 달이 채 안 돼 2^53을 넘습니다.
- **외부 시스템의 ID** — 결제사 거래 번호, 메신저 메시지 ID, 소셜 플랫폼 사용자 ID처럼 상대가 64비트로 발급한 값입니다.
- **온체인 값** — ERC721의 `tokenId`는 `uint256`입니다. 해시에서 파생한 토큰 ID라면 64비트로도 모자랍니다.
- **AUTO_INCREMENT 시작값을 바꾼 경우** — 샤드별로 ID 대역을 나눈다며 상위 비트에 샤드 번호를 넣으면 순번이 작아도 값은 큽니다.

[UUID 기본 키 글](/blog/uuid-primary-key-innodb-clustered-index/)에서 정렬 가능한 ID를 고민했다면, 그걸 64비트 정수로 만드는 순간 이 문제가 같이 따라옵니다.

## 드라이버가 BIGINT를 무엇으로 돌려주는가

첫 번째 손실 지점은 DB 드라이버입니다. 같은 `BIGINT` 컬럼이라도 라이브러리마다 돌려주는 타입이 다르고, 기본값을 모르면 이미 반올림된 값을 받고 있을 수 있습니다.

| 라이브러리 | BIGINT 기본 반환 | 바꾸는 방법 |
| --- | --- | --- |
| mysql2 | `number` (경계를 넘으면 손실) | `supportBigNumbers`, `bigNumberStrings` |
| pg (node-postgres) | `string` | `types.setTypeParser`로 파서 지정 |
| Prisma (`BigInt` 필드) | `bigint` | 스키마 타입 선택 |

mysql2에서 두 옵션을 함께 켜면 BIGINT와 DECIMAL을 항상 문자열로 받습니다. `supportBigNumbers`만 켜면 안전 범위를 넘는 값만 문자열로 오기 때문에, **같은 컬럼이 행마다 다른 타입**으로 올 수 있습니다.

```typescript
import mysql from "mysql2/promise";

const pool = mysql.createPool({
  uri: process.env.DATABASE_URL,
  supportBigNumbers: true,
  bigNumberStrings: true,   // 값 크기와 상관없이 항상 string
});
```

> 옵션 이름과 기본값은 드라이버 버전마다 바뀔 수 있습니다. 설정을 외우기보다, 안전 범위를 넘는 값을 하나 넣고 `typeof`를 찍어보는 테스트를 남겨두는 편이 확실합니다.

[금액 타입 글](/blog/money-decimal-rounding-allocation/)에서 DECIMAL을 `Number()`로 감싸지 말라고 한 것과 같은 이야기입니다. 드라이버가 문자열로 정확히 넘겨줘도, 그다음 줄에서 `Number(row.id)`를 하면 손실은 그 자리에서 다시 일어납니다.

## bigint로 받으면 이번엔 JSON이 터진다

정확하게 받겠다고 `bigint`를 쓰면 다른 벽이 나옵니다. `JSON.stringify`는 `bigint`를 직렬화하지 못합니다.

```typescript
JSON.stringify({ id: 9007199254740993n });
// TypeError: Do not know how to serialize a BigInt
```

Prisma에서 `BigInt` 필드를 쓰는 엔티티를 그대로 `res.json()`에 넘기면 이 오류로 500이 납니다. 흔히 보이는 해결은 전역 패치입니다.

```typescript
// 권하지 않는 방식
(BigInt.prototype as any).toJSON = function () {
  return this.toString();
};
```

당장은 동작하지만 전역 프로토타입을 바꾸는 일이라, 어느 모듈이 먼저 로드되느냐에 따라 동작이 달라지고 테스트 환경과 운영 환경이 어긋나기 쉽습니다.
그보다는 **응답을 만드는 경계에서** 명시적으로 바꾸는 편이 낫습니다.

```typescript
type PostRow = { id: bigint; authorId: bigint; title: string };

type PostDto = { id: string; authorId: string; title: string };

function toPostDto(row: PostRow): PostDto {
  return {
    id: row.id.toString(),
    authorId: row.authorId.toString(),
    title: row.title,
  };
}
```

DTO 변환이 번거로워 보이지만, 어떤 필드가 어떤 타입으로 나가는지가 코드에 드러납니다. 내부 컬럼이 응답에 실수로 섞여 나가는 것도 같이 막힙니다.

`bigint`는 `number`와 섞어 계산하면 `TypeError`를 냅니다. 이건 오히려 장점입니다. 조용한 반올림 대신 시끄러운 오류가 나니까요.

```typescript
const next = row.id + 1;   // TypeError: Cannot mix BigInt and other types
const ok = row.id + 1n;
```

## 서버가 맞아도 클라이언트가 틀린다

서버가 `bigint`를 정확히 다뤄도, 응답에 숫자로 실어 보내면 받는 쪽이 문제입니다.

```json
{ "id": 9007199254740993, "title": "알림장" }
```

브라우저의 `JSON.parse`는 이 `id`를 `Number`로 읽고, 그 순간 `...992`가 됩니다. `fetch().then(r => r.json())`도 내부적으로 같은 일을 합니다.
프런트엔드 코드는 그 값을 다시 URL에 넣어 상세 조회를 요청하고, 서버는 존재하지 않거나 **다른** 글을 돌려줍니다. 처음에 본 장면이 이것입니다.

모바일 네이티브 클라이언트는 64비트 정수 타입으로 받으면 문제가 없습니다. 그래서 앱에서는 멀쩡한데 웹에서만 엉뚱한 글이 열리는, 재현 조건이 헷갈리는 형태로 드러납니다.

> 최근 엔진에는 `JSON.parse`의 reviver에서 원본 숫자 텍스트에 접근하는 기능이 들어오고 있습니다. 다만 지원 범위가 런타임마다 다르니, 쓰기 전에 대상 브라우저·런타임의 호환성 표를 확인하세요. 모든 클라이언트를 통제할 수 없다면 응답 형태를 바꾸는 쪽이 확실합니다.

## ID는 문자열로 내보낸다

가장 단순하고 널리 쓰이는 결정은 **64비트 ID를 API에서 문자열로 내보내는 것**입니다. 한 소셜 플랫폼 API가 같은 ID를 `id`와 `id_str` 두 필드로 내려줬던 것도 이 문제 때문이었습니다.

```json
{ "id": "9007199254740993", "title": "알림장" }
```

식별자는 원래 계산할 대상이 아닙니다. 더하거나 평균을 낼 일이 없으니 숫자일 필요가 없고, 문자열이면 어느 언어의 어느 JSON 파서를 지나도 바이트 그대로 남습니다.
OpenAPI 스펙에도 그 결정을 적어둡니다.

```yaml
components:
  schemas:
    Post:
      type: object
      properties:
        id:
          type: string
          pattern: "^[0-9]+$"
          description: 64비트 정수 ID. 정밀도 손실을 막기 위해 문자열로 전달한다.
```

요청 쪽도 같습니다. 경로 파라미터와 바디로 들어오는 ID를 숫자로 파싱하지 말고, 형식만 검증한 뒤 문자열이나 `bigint`로 넘깁니다.

```typescript
import { z } from "zod";

const PostIdParam = z.object({
  id: z.string().regex(/^[0-9]{1,20}$/).transform((s) => BigInt(s)),
});
```

### 트레이드오프

문자열 ID가 공짜는 아닙니다.

- **이미 숫자로 내보내고 있었다면** 타입 변경은 하위 호환을 깨는 변경입니다. 클라이언트가 `typeof id === 'number'`로 분기하거나 숫자로 정렬하고 있을 수 있습니다. [API 하위 호환 글](/blog/api-backward-compatibility-versioning/)처럼 새 필드를 추가하고 옛 필드를 단계적으로 내리는 경로가 안전합니다.
- **정렬** — 문자열 `"10"`은 `"9"`보다 앞에 옵니다. 클라이언트에서 ID로 정렬한다면 길이를 먼저 비교하거나 서버가 정렬해서 내려줘야 합니다.
- **두 가지 ID 규칙** — 작은 ID는 숫자, 큰 ID는 문자열로 섞으면 최악입니다. 한 API 안에서는 규칙을 하나로 정합니다.

지금 ID가 전부 안전 범위 안이고 앞으로도 AUTO_INCREMENT만 쓸 거라면 숫자로 두는 것도 합리적인 선택입니다. 다만 그 가정을 **코드에서 확인**하는 편이 좋습니다.

```typescript
function assertSafeId(value: number, field: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${field} exceeds Number.MAX_SAFE_INTEGER: ${value}`);
  }
  return value;
}
```

이미 반올림된 뒤에 검사하면 늦지 않냐고 할 수 있는데, 반올림된 큰 값도 안전 범위 밖이라 이 검사에는 걸립니다. 조용한 오답 대신 오류가 남는다는 게 핵심입니다.

## 경계 밖에서 숫자가 다시 바뀌는 곳

API를 정리해도 64비트 값이 지나가는 길은 더 있습니다.

- **엑셀** — 숫자를 유효숫자 15자리까지만 보관합니다. 19자리 ID를 숫자 셀로 내보내면 뒷자리가 0으로 바뀌고, 그 파일을 다시 임포트하면 존재하지 않는 ID가 됩니다. [대용량 내보내기](/blog/large-export-streaming-memory/)에서 ID 열은 텍스트 형식으로 내보내야 합니다.
- **로그와 분석 도구** — JSON 로그를 수집하는 쪽이 숫자 필드를 부동소수점으로 색인하면 검색이 맞지 않습니다. [구조화 로깅](/blog/structured-logging-correlation-id/)에서도 ID 필드는 문자열로 찍는 편이 안전합니다.
- **캐시 키** — 한쪽은 `bigint`에서, 다른 쪽은 이미 `Number`를 거친 값에서 키를 만들면 같은 글이 `post:9007199254740993`과 `post:9007199254740992` 두 키로 갈립니다. 키를 만드는 함수를 하나로 모읍니다.

{% comment %} TODO: 운영 중인 서비스에서 64비트 ID나 외부 시스템 ID 때문에 정밀도 문제를 겪은 사례가 있다면 어떤 필드·경로였는지 적어주세요 {% endcomment %}

## 미리 터뜨려보기

이 버그는 값이 작을 때는 절대 드러나지 않습니다. 그러니 테스트·스테이징 환경에서 일부러 큰 값부터 시작하게 만듭니다.

```sql
-- 스테이징 테이블의 ID를 안전 범위 바로 위에서 시작시킨다
ALTER TABLE posts AUTO_INCREMENT = 9007199254740993;
```

이 상태로 화면을 한 바퀴 돌면 숫자로 파싱하는 곳, `Number()`로 감싸는 곳, 엑셀로 내보내는 곳이 한꺼번에 드러납니다.
홀수 ID에서만 틀리고 짝수 ID는 우연히 맞는 경우가 있으니 **연속된 여러 행**으로 확인하세요.

> `AUTO_INCREMENT` 값을 낮출 수는 없습니다(이미 있는 최댓값보다 작게 설정해도 그 위에서 이어집니다). 운영 DB에서는 하지 말고, 버리는 환경에서만 쓰세요. 순번 동작은 [AUTO_INCREMENT 글](/blog/gapless-sequence-auto-increment/)에 정리했습니다.

정리하면, 64비트 정수는 **DB 안에서만 정수**이고 경계를 넘을 때마다 누군가 다시 해석합니다.
드라이버는 문자열이나 `bigint`로 받고, 응답에서는 문자열로 내보내고, 그 규칙을 큰 ID로 시작하는 테스트로 묶어두면 조용한 반올림은 오류로 바뀝니다.
