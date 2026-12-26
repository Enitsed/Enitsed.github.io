---
layout: post
title: "같은 번호로 가입한 회원이 둘이다 — 전화번호 정규화와 번호 재활용"
date: 2026-12-27
tags: [backend, typescript, mysql, auth, security]
excerpt: "010-1234-5678과 01012345678이 서로 다른 값으로 저장돼 유니크 제약을 통과하는 문제. 저장 형식을 E.164 하나로 고정하는 정규화 함수, 직접 만들 때와 libphonenumber-js를 쓸 때의 경계, 이미 섞인 데이터를 같은 함수로 정리하는 순서, 그리고 번호가 다른 사람에게 넘어가는 재활용 때문에 전화번호를 계정의 신원으로 쓰면 안 되는 이유까지."
---

`users.phone`에 유니크 인덱스를 걸어뒀는데, 같은 사람이 두 번 가입돼 있습니다.
한 행에는 `010-1234-5678`, 다른 행에는 `01012345678`이 들어 있습니다. 데이터베이스 입장에서 둘은 그냥 다른 문자열입니다.

형식만 맞추면 끝날 것 같지만, 전화번호에는 한 가지 문제가 더 있습니다. **번호의 주인은 바뀝니다.**

## 같은 번호가 여러 모양으로 들어온다

사용자가 입력하는 모양은 생각보다 다양합니다.

```text
010-1234-5678
01012345678
010 1234 5678
+82 10-1234-5678
+82 010-1234-5678
+82 (0)10 1234 5678
０１０－１２３４－５６７８
```

마지막 줄은 전각 숫자입니다. 일부 입력기나 문서에서 복사해 붙인 값이 이렇게 들어옵니다.
엑셀을 거친 값이라면 [앞자리 0이 떨어진](/blog/excel-csv-import-partial-failure/) `1012345678`도 섞입니다.

증상은 대체로 이렇습니다.

- 유니크 제약을 통과해 같은 번호의 계정이 여러 개 생긴다
- "이미 가입된 번호입니다" 검사가 하이픈 유무에 따라 통과하거나 막힌다
- 번호로 회원을 찾는 운영 화면에서 검색이 안 된다
- 암호화된 번호의 [블라인드 인덱스](/blog/pii-column-encryption-blind-index/)가 같은 번호에 대해 서로 다른 해시를 만든다

마지막이 특히 고약합니다. HMAC은 입력 바이트가 한 글자만 달라도 완전히 다른 값을 냅니다.
정규화를 해시 **앞에서** 하지 않으면 블라인드 인덱스는 처음부터 찾을 수 없는 인덱스가 됩니다.

## 저장 형식은 하나, 표시 형식은 따로

해법은 유니코드 정규화와 같은 구조입니다. 경계에서 한 형식으로 맞추고, 안쪽에서는 그 형식만 다룹니다.
전화번호의 표준 형식은 **E.164**입니다. `+`, 국가 번호, 그리고 국내 접두 `0`을 뺀 번호를 공백 없이 붙인 모양입니다.

| 입력 | E.164 |
| --- | --- |
| `010-1234-5678` | `+821012345678` |
| `+82 010-1234-5678` | `+821012345678` |
| `02-123-4567` | `+8221234567` |

국내 번호만 받는 서비스라도 `01012345678`이 아니라 E.164로 저장하는 편이 낫습니다.
나중에 해외 번호를 받게 되어도 저장 형식을 바꿀 필요가 없고, 해외 SMS 발송 API는 대개 이 형식을 요구합니다.

화면에 보여줄 `010-1234-5678`은 **저장하지 않고 매번 만듭니다.** 표시 형식을 저장하는 순간 두 형식이 다시 섞이기 시작합니다.

## 직접 만드는 정규화 함수

받는 번호가 SMS 인증용 국내 휴대폰 번호뿐이라면, 규칙이 좁아서 직접 만들 수 있습니다.
핵심은 **애매한 입력을 추측해서 고치지 않는 것**입니다. 실패 이유를 돌려주고 사용자에게 다시 받습니다.

```typescript
export type PhoneResult =
  | { ok: true; e164: string }
  | { ok: false; reason: "empty" | "invalid_chars" | "unsupported_country" | "invalid_format" };

const ALLOWED = /^[+\d\s\-().]+$/;
const KR_MOBILE_NSN = /^10\d{8}$/; // 010-XXXX-XXXX 에서 앞의 0을 뺀 10자리

export function normalizeKrMobile(input: string): PhoneResult {
  // 전각 숫자·기호를 반각으로. 이 필드에서만 NFKC를 쓴다.
  const raw = input.normalize("NFKC").trim();
  if (raw === "") return { ok: false, reason: "empty" };
  if (!ALLOWED.test(raw)) return { ok: false, reason: "invalid_chars" };

  const digits = raw.replace(/\D/g, "");
  let nsn: string; // 국가 번호와 국내 접두 0을 뺀 번호

  if (raw.startsWith("+")) {
    if (!digits.startsWith("82")) return { ok: false, reason: "unsupported_country" };
    nsn = digits.slice(2);
    // "+82 010-..." 이나 "+82 (0)10-..." 처럼 0을 남긴 입력
    if (nsn.startsWith("0")) nsn = nsn.slice(1);
  } else {
    // 국내 형식은 반드시 0으로 시작한다. "1012345678"을 0을 붙여 살리지 않는다.
    if (!digits.startsWith("0")) return { ok: false, reason: "invalid_format" };
    nsn = digits.slice(1);
  }

  if (!KR_MOBILE_NSN.test(nsn)) return { ok: false, reason: "invalid_format" };
  return { ok: true, e164: `+82${nsn}` };
}

export function formatKrMobile(e164: string): string {
  const nsn = e164.slice(3); // "+82" 제거
  return `0${nsn.slice(0, 2)}-${nsn.slice(2, 6)}-${nsn.slice(6)}`;
}

export function maskKrMobile(e164: string): string {
  const nsn = e164.slice(3);
  return `0${nsn.slice(0, 2)}-****-${nsn.slice(6)}`;
}
```

`NFKC`는 [유니코드 정규화 글](/blog/unicode-normalization-korean-nfc-nfd/)에서 함부로 쓰지 말라고 했던 형식입니다.
여기서는 예외입니다. 허용 문자가 숫자와 몇 가지 기호뿐인 필드라서, 전각 숫자를 반각으로 바꾸는 부작용이 오히려 원하는 동작입니다.

`+` 없이 `82`로 시작하는 입력을 국가 번호로 해석하지 않는 것도 의도입니다.
`8210...`이 국가 번호를 빼먹은 것인지 다른 무엇인지 서버가 알 방법이 없습니다. 이런 입력은 거절하는 쪽이 싸게 먹힙니다.

> `011`, `016`, `017`, `018`, `019` 같은 예전 식별번호를 받을지는 정책 문제입니다.
> 받기로 했다면 자릿수 규칙이 `010`과 다르므로 정규식을 따로 두고, 그 번호로 실제 SMS가 도달하는지는 발송 서비스 쪽 결과로 확인하세요.

이런 함수는 입력과 기대값을 표로 두고 테스트하기 좋습니다.

```typescript
import { describe, it, expect } from "vitest";
import { normalizeKrMobile } from "./phone";

describe("normalizeKrMobile", () => {
  it.each([
    ["010-1234-5678", "+821012345678"],
    ["01012345678", "+821012345678"],
    ["+82 10-1234-5678", "+821012345678"],
    ["+82 010-1234-5678", "+821012345678"],
    ["+82 (0)10 1234 5678", "+821012345678"],
    ["０１０－１２３４－５６７８", "+821012345678"],
  ])("%s → %s", (input, expected) => {
    expect(normalizeKrMobile(input)).toEqual({ ok: true, e164: expected });
  });

  it.each([
    ["1012345678", "invalid_format"],       // 앞자리 0 유실
    ["821012345678", "invalid_format"],     // + 없는 국가 번호
    ["+1 415 555 0100", "unsupported_country"],
    ["010-1234-567", "invalid_format"],
    ["010-1234-5678 (집)", "invalid_chars"],
  ])("%s 는 거절", (input, reason) => {
    expect(normalizeKrMobile(input)).toEqual({ ok: false, reason });
  });
});
```

## 라이브러리로 넘어가는 시점

해외 번호를 하나라도 받기 시작하면 직접 만든 함수는 금방 한계에 닿습니다.
국가마다 국내 접두, 자릿수, 휴대폰 번호 대역이 다르고, 이 규칙은 각국의 번호 정책에 따라 바뀝니다.

이때는 구글 libphonenumber의 메타데이터를 쓰는 라이브러리로 넘어갑니다. 자바스크립트에서는 `libphonenumber-js`가 흔히 쓰입니다.

```typescript
import { parsePhoneNumberFromString } from "libphonenumber-js";

const phone = parsePhoneNumberFromString("010-1234-5678", "KR"); // 두 번째 인자는 기본 국가

if (phone && phone.isValid()) {
  phone.number;            // "+821012345678"  (E.164)
  phone.country;           // "KR"
  phone.formatNational();  // "010-1234-5678"
}
```

두 번째 인자로 준 국가는 `+`가 없는 입력을 해석할 때만 쓰입니다. `+44...`처럼 국가 번호가 붙은 입력은 그 국가로 해석됩니다.

| | 직접 만든 함수 | libphonenumber-js |
| --- | --- | --- |
| 범위 | 국내 휴대폰 등 좁은 규칙 | 국가별 번호 체계 전반 |
| 규칙 변경 대응 | 직접 고친다 | 패키지 업데이트로 메타데이터 갱신 |
| 동작 예측 | 코드가 곧 규칙 | 메타데이터 버전에 따라 판정이 달라질 수 있다 |
| 번호 종류 판별 | 정규식으로 직접 | 지원하지만 메타데이터 구성에 따라 다르다 |

세 번째 줄은 장점이자 단점입니다. 패키지를 올렸더니 어제까지 유효하던 번호가 무효로 판정되거나 그 반대가 될 수 있습니다.
그래서 **저장된 E.164 값을 다시 검증해서 지우는 배치는 만들지 않는** 편이 안전합니다. 검증은 입력 시점에만 합니다.

> 번호 종류(휴대폰·유선 등) 판별과 메타데이터 크기 선택은 라이브러리 버전마다 안내가 다릅니다. 쓰기 전에 공식 README를 확인하세요.

어느 쪽이든 원칙은 같습니다. 정규화 함수는 **하나만 두고**, API 입력·CSV 임포트·관리자 화면·마이그레이션 스크립트가 모두 그 함수를 부르게 합니다.

## 이미 섞여 들어간 데이터

새 입력을 막았다면 기존 데이터를 정리합니다. 정규화한 값을 담을 컬럼을 새로 만들고, 원본은 당분간 남겨둡니다.

```sql
ALTER TABLE users
  ADD COLUMN phone_e164 VARCHAR(16) NULL,
  ADD COLUMN phone_verified_at DATETIME NULL;
```

E.164는 최대 15자리에 `+` 하나라서 `VARCHAR(16)`이면 충분합니다.
유니크 인덱스는 **아직 걸지 않습니다.** 중복을 먼저 확인해야 하기 때문입니다.

백필은 SQL의 `REGEXP_REPLACE`로도 흉내 낼 수 있지만, 그러면 정규화 규칙이 SQL과 애플리케이션 두 곳에 생깁니다.
`+82 010`처럼 애매한 입력에서 둘의 판정이 갈리는 순간, 기존 데이터와 새 데이터가 다시 다른 형식이 됩니다. 같은 함수를 스크립트에서 돌립니다.

```typescript
import type { Pool, RowDataPacket } from "mysql2/promise";
import { normalizeKrMobile } from "./phone";

const CHUNK = 1_000;

export async function backfillPhoneE164(pool: Pool) {
  let lastId = 0;
  const rejected: Array<{ id: number; reason: string }> = [];

  for (;;) {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, phone FROM users
        WHERE id > ? AND phone IS NOT NULL AND phone_e164 IS NULL
        ORDER BY id LIMIT ?`,
      [lastId, CHUNK],
    );
    if (rows.length === 0) break;

    for (const row of rows) {
      const result = normalizeKrMobile(row.phone);
      if (result.ok) {
        await pool.query("UPDATE users SET phone_e164 = ? WHERE id = ?", [result.e164, row.id]);
      } else {
        rejected.push({ id: row.id, reason: result.reason }); // 추측해서 고치지 않는다
      }
    }
    lastId = rows[rows.length - 1].id;
  }
  return rejected;
}
```

[커서로 끊어서](/blog/cursor-pagination-keyset/) 돌리므로 중간에 멈춰도 다시 실행하면 이어집니다.
정규화에 실패한 행은 원본을 남긴 채 목록으로 받아 사람이 봅니다.

그다음 중복을 셉니다.

```sql
SELECT phone_e164, COUNT(*) AS cnt, GROUP_CONCAT(id ORDER BY id) AS user_ids
FROM users
WHERE phone_e164 IS NOT NULL
GROUP BY phone_e164
HAVING cnt > 1
ORDER BY cnt DESC;
```

여기서 나온 목록은 기계적으로 합치면 안 됩니다. 같은 사람이 두 번 가입한 경우도 있지만, **번호를 넘겨받은 다른 사람**인 경우도 있습니다.
최근 로그인 시각, 인증 시각, 가입 시각을 같이 보고 판단해야 하고, 그 이유가 다음 절입니다.

{% comment %} TODO: 실제로 번호 형식이 섞여 중복 계정이 생긴 사례가 있었다면, 어떤 경로로 들어왔고 어떻게 정리했는지 적어주세요 {% endcomment %}

## 번호는 신원이 아니다

이동통신사는 해지된 번호를 일정 기간이 지나면 다른 가입자에게 다시 배정합니다.
즉 SMS 인증이 증명하는 것은 "**지금** 이 번호를 받을 수 있다"이지, "이 계정의 주인이다"가 아닙니다.

이 차이를 무시하면 두 가지 문제가 생깁니다.

첫째, 새 주인이 가입하려는데 "이미 가입된 번호입니다"로 막힙니다. 이전 주인은 몇 년째 접속하지 않은 계정입니다.
둘째, 더 위험한 쪽입니다. SMS 인증만으로 로그인되는 구조라면 **새 주인이 이전 주인의 계정에 들어갑니다.**
[소셜 로그인 계정 연결](/blog/social-login-account-linking-merge/)에서 이메일이 같다는 이유로 자동 병합하면 안 되는 것과 같은 구조입니다.

그래서 번호를 다룰 때 지킬 것은 이렇습니다.

- 계정의 기본 키는 번호가 아니라 내부 ID다. 번호는 바꿀 수 있는 속성이다.
- 이미 다른 계정에 붙은 번호를 누군가 새로 인증하면, **이전 계정에서 번호를 떼어낸다.** 이전 계정으로 로그인시키지 않는다.
- 번호만으로 로그인되는 경로가 있다면, 오래 접속하지 않은 계정에는 추가 확인을 요구한다.
- 인증 시각(`phone_verified_at`)을 남겨 "언제 기준으로 확인된 번호인가"를 알 수 있게 한다.

번호를 떼어내는 처리는 유니크 인덱스와 같이 움직여야 하므로 한 트랜잭션에서 합니다.

```sql
CREATE UNIQUE INDEX uq_users_phone_e164 ON users (phone_e164);
```

```typescript
import type { Pool, RowDataPacket } from "mysql2/promise";

export async function claimVerifiedPhone(pool: Pool, userId: number, e164: string) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [rows] = await conn.query<RowDataPacket[]>(
      "SELECT id FROM users WHERE phone_e164 = ? FOR UPDATE",
      [e164],
    );
    const previous = rows[0];

    if (previous && previous.id !== userId) {
      await conn.query(
        "UPDATE users SET phone_e164 = NULL, phone_verified_at = NULL WHERE id = ?",
        [previous.id],
      );
      await conn.query(
        "INSERT INTO user_events (user_id, type, created_at) VALUES (?, 'phone_released', NOW())",
        [previous.id],
      );
    }

    await conn.query(
      "UPDATE users SET phone_e164 = ?, phone_verified_at = NOW() WHERE id = ?",
      [e164, userId],
    );
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}
```

`FOR UPDATE`는 번호를 이미 가진 계정이 있을 때 그 행을 잠가, 해제와 이전이 한 순서로 일어나게 합니다.
번호가 아직 아무 계정에도 없으면 잠글 행이 없어 [갭 락](/blog/innodb-deadlock-gap-lock/)만 걸립니다. 이때 두 요청이 동시에 오면 데드락이나 유니크 위반으로 한쪽이 실패할 수 있습니다.

그 실패는 막을 대상이 아니라 처리할 대상입니다. 유니크 인덱스가 최종 판정을 하고, 진 쪽은 트랜잭션 전체를 한 번 재시도하면 이번에는 이전 소유자를 보고 정상 경로로 갑니다.
[get-or-create 경합](/blog/get-or-create-race-mysql-upsert/)과 같은 구조입니다.

`user_events`에 남기는 기록에는 번호 자체를 넣지 않습니다. [변경 이력](/blog/audit-log-change-history/)에는 "번호가 해제됐다"는 사실만 있으면 됩니다.
로그에 번호를 찍어야 한다면 `maskKrMobile`을 거친 값만 씁니다.

> 반대로 가족이 번호 하나를 같이 쓰는 것이 정상인 서비스라면 유니크 인덱스 자체가 틀린 제약입니다.
> 이때는 번호를 로그인 수단으로 쓰지 말고 연락처 속성으로만 두세요. 유니크를 걸지 말지는 "번호로 사람을 찾아야 하는가"에 대한 답입니다.

## 정리

- 전화번호는 E.164 하나로 저장한다. 표시용 하이픈 형식은 저장하지 않고 매번 만든다.
- 정규화는 경계에서 한 번, 하나의 함수로 한다. 블라인드 인덱스 해시도 그 결과로 만든다.
- 앞자리 0이 떨어졌거나 `+` 없는 `82`처럼 애매한 입력은 추측해서 고치지 않고 거절한다.
- 국내 휴대폰만 받으면 직접 만든 함수로 충분하다. 해외 번호가 들어오면 라이브러리로 넘어가되, 메타데이터 버전에 따라 판정이 바뀔 수 있음을 염두에 둔다.
- 기존 데이터는 새 컬럼에 같은 함수로 백필하고, 중복은 사람이 보고 정리한 뒤 유니크 인덱스를 건다.
- 번호의 주인은 바뀐다. 새로 인증한 사람에게 번호를 넘겨주고, 이전 계정으로 로그인시키지 않는다.
