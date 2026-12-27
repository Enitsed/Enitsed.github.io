---
layout: post
title: "메일 링크를 눌렀더니 이미 사용된 링크라고 한다 — 일회용 토큰과 먼저 열어보는 손님들"
date: 2026-12-28
tags: [backend, auth, security, typescript, mysql]
excerpt: "이메일 인증·비밀번호 재설정·매직 링크처럼 메일로 보내는 일회용 토큰이 사용자보다 먼저 링크를 여는 메일 보안 검사기에 소모되는 문제. 해시만 저장하는 토큰 테이블, 한 문장으로 끝나는 원자적 소모, GET은 확인만 하고 POST에서 쓰는 구조, 이전 토큰과 세션의 무효화, 가입 여부를 흘리지 않는 요청 엔드포인트까지 코드로 정리합니다."
---

인증 메일의 링크를 눌렀는데 "이미 사용된 링크입니다"가 뜹니다. 사용자는 메일을 방금 처음 열었습니다.
개인 메일에서는 잘 되고, 회사·기관 메일 주소로 가입한 사람들에게서만 문의가 옵니다.

링크를 먼저 연 쪽은 사람이 아니라 메일 보안 서비스입니다.
`GET` 한 번에 상태를 바꾸는 링크는 이렇게 주인이 아닌 쪽이 먼저 소모할 수 있습니다.

## 링크를 여는 건 사람만이 아니다

기업용 메일 보안 게이트웨이나 일부 메일 클라이언트는 받은 메일의 링크를 **사용자보다 먼저** 따라가 봅니다.
악성 페이지인지 검사하거나, 미리보기를 만들기 위해서입니다. 메신저에 링크를 붙여넣었을 때 생기는 미리보기도 같은 종류의 요청입니다.

서버 입장에서는 평범한 `GET` 요청입니다. 그런데 링크가 이렇게 생겼다면 어떨까요.

```typescript
// 흔히 보는, 하지만 위험한 형태
app.get("/verify-email", async (req, res) => {
  const ok = await markTokenUsed(String(req.query.token));
  if (!ok) return res.status(400).send("이미 사용되었거나 만료된 링크입니다.");
  res.redirect("/welcome");
});
```

검사기가 먼저 열면 토큰은 그 순간 소모됩니다. 사용자가 누를 때는 이미 늦었습니다.
이메일 인증이라면 불편으로 끝나지만, **매직 링크 로그인**이라면 로그인 세션이 검사기 쪽에 발급된 셈입니다.

HTTP 명세에서 `GET`은 안전한(safe) 메서드, 즉 서버 상태를 바꾸지 않는다고 기대되는 요청입니다.
검사기도 그 약속을 믿고 마음 놓고 링크를 엽니다. 약속을 깬 쪽은 링크를 만든 서버입니다.

> 메일의 원클릭 수신 거부를 정의한 RFC 8058이 `List-Unsubscribe-Post` 헤더로 **POST를 요구하는** 이유가 정확히 이것입니다.
> 스팸 필터가 `GET`으로 링크를 열어본 것만으로 수신 거부가 처리되지 않게 하려는 설계입니다. 발신 쪽 이야기는 [메일 발신 인증과 반송 처리](/blog/email-deliverability-spf-dkim-dmarc-bounce/)에 정리해 두었습니다.

## 토큰은 해시만 저장한다

구조를 바꾸기 전에 토큰 자체부터 정리합니다.
메일로 나가는 토큰은 사실상 **비밀번호와 같은 무게**입니다. 그 문자열을 가진 사람이 계정에 대해 무언가를 할 수 있으니까요.

그래서 DB에는 원문을 두지 않고 해시만 저장합니다. DB가 통째로 새도 거기 있는 값으로는 링크를 만들 수 없습니다.

```sql
CREATE TABLE email_tokens (
  id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  token_hash  BINARY(32)      NOT NULL,
  purpose     VARCHAR(32)     NOT NULL,
  user_id     BIGINT UNSIGNED NOT NULL,
  email       VARCHAR(255)    NOT NULL,
  expires_at  DATETIME(3)     NOT NULL,
  used_at     DATETIME(3)     NULL,
  created_at  DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_token_hash (token_hash),
  KEY ix_user_purpose (user_id, purpose)
);
```

여기서 해시는 SHA-256 한 번이면 충분합니다. [비밀번호 해시](/blog/password-hashing-length-limit-rehash/)에 느린 함수를 쓰는 건 사람이 고른 값의 경우의 수가 작기 때문인데, 32바이트 난수는 애초에 대입해볼 수 있는 공간이 아닙니다.
해시로 조회하므로 문자열 비교의 타이밍 차이를 신경 쓸 자리도 생기지 않습니다.

컬럼 두 개는 설계 의도가 있습니다.

- `purpose`: 이메일 인증용으로 발급한 토큰을 비밀번호 재설정에 들이밀 수 없게 막습니다. 테이블을 하나로 쓰더라도 용도는 반드시 조건에 들어가야 합니다.
- `email`: **발급 시점의 대상 주소**를 묶어둡니다. 사용자가 그사이 주소를 바꿨다면 옛 메일의 링크로 새 주소가 인증되면 안 됩니다.

```typescript
import { randomBytes, createHash } from "node:crypto";
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";

export type Purpose = "verify_email" | "reset_password" | "magic_login";

// 예시 값. 용도의 위험도와 사용자가 메일을 확인하는 속도를 보고 정한다
const TTL_MINUTES: Record<Purpose, number> = {
  verify_email: 24 * 60,
  reset_password: 30,
  magic_login: 15,
};

export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export async function issueToken(
  pool: Pool,
  userId: number,
  email: string,
  purpose: Purpose,
): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // 같은 용도로 아직 살아 있는 이전 토큰은 즉시 만료시킨다
    await conn.query(
      `UPDATE email_tokens
          SET expires_at = LEAST(expires_at, NOW(3))
        WHERE user_id = ? AND purpose = ? AND used_at IS NULL`,
      [userId, purpose],
    );
    await conn.query(
      `INSERT INTO email_tokens (token_hash, purpose, user_id, email, expires_at)
       VALUES (?, ?, ?, ?, NOW(3) + INTERVAL ? MINUTE)`,
      [hashToken(token), purpose, userId, email, TTL_MINUTES[purpose]],
    );
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  return token; // 원문은 메일 본문에만 실리고 어디에도 저장되지 않는다
}
```

만료 시각은 애플리케이션 시계가 아니라 `NOW(3)`로 DB에서 계산합니다. 발급과 검사가 같은 시계를 보게 하려는 것입니다.
서버마다 시각이 조금씩 다른 문제는 [벽시계와 단조 시계](/blog/wall-clock-monotonic-clock-skew/)에서 다뤘습니다.

### 이전 토큰을 죽일 것인가

재발급할 때 이전 토큰을 만료시키는 데는 트레이드오프가 있습니다.

메일이 늦게 와서 사용자가 "다시 보내기"를 두 번 누르면 메일이 세 통 쌓입니다. 이전 토큰을 죽이면 **가장 마지막 메일만** 동작하고, 사용자는 맨 위가 아닌 메일을 눌러 실패를 봅니다.
반대로 모두 살려두면 유효한 링크가 여러 개 돌아다니는 시간이 길어집니다.

비밀번호 재설정과 매직 링크는 죽이는 쪽, 이메일 인증처럼 피해가 작은 용도는 살려두는 쪽이 무난합니다.
어느 쪽이든 실패 화면에 "가장 최근에 받은 메일의 링크를 사용해 주세요"를 적어두면 문의가 줄어듭니다.

## 소모는 한 문장으로

일회용이라는 성질은 "조회해서 안 썼으면 쓴 걸로 표시"를 두 문장으로 나누는 순간 깨집니다.
사용자가 링크를 두 번 빠르게 누르거나, 검사기와 사용자가 거의 동시에 열면 둘 다 조회 단계를 통과합니다.

조건을 `UPDATE`의 `WHERE`에 넣어 판정과 표시를 한 문장으로 끝냅니다. [낙관적 잠금](/blog/optimistic-locking-lost-update/)과 같은 모양입니다.

```typescript
type ConsumeResult =
  | { ok: true; userId: number; email: string }
  | { ok: false; reason: "invalid" | "expired" | "used" };

// 반드시 호출자가 연 트랜잭션 안에서 부른다
export async function consumeToken(
  conn: PoolConnection,
  token: string,
  purpose: Purpose,
): Promise<ConsumeResult> {
  const hash = hashToken(token);

  const [res] = await conn.query<ResultSetHeader>(
    `UPDATE email_tokens
        SET used_at = NOW(3)
      WHERE token_hash = ? AND purpose = ?
        AND used_at IS NULL
        AND expires_at > NOW(3)`,
    [hash, purpose],
  );

  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT user_id, email, used_at
       FROM email_tokens
      WHERE token_hash = ? AND purpose = ?`,
    [hash, purpose],
  );

  if (rows.length === 0) return { ok: false, reason: "invalid" };
  if (res.affectedRows === 1) {
    return { ok: true, userId: Number(rows[0].user_id), email: rows[0].email };
  }
  return { ok: false, reason: rows[0].used_at ? "used" : "expired" };
}
```

뒤따르는 `SELECT`는 판정이 아니라 **결과를 설명하기 위한** 조회입니다. 누가 이겼는지는 이미 `affectedRows`가 정했습니다.

`used`와 `expired`를 구분해 보여주는 건 정보 노출이 아닙니다. 이 응답을 받는 사람은 이미 토큰을 가진 사람입니다.
오히려 "이미 처리되었습니다. 로그인해 주세요"와 "만료되었습니다. 다시 요청해 주세요"는 사용자가 다음에 할 일이 다르므로 나누는 편이 낫습니다.

### 소모와 효과는 같은 트랜잭션에

토큰을 쓴 것으로 표시하고, 실제 효과(인증 완료 표시, 비밀번호 변경)를 내는 건 **한 트랜잭션**이어야 합니다.
효과 쪽이 실패했는데 토큰만 소모되면, 사용자는 아무것도 안 됐는데 링크는 죽어 있는 상태가 됩니다.

```typescript
export async function verifyEmail(pool: Pool, token: string): Promise<ConsumeResult> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const r = await consumeToken(conn, token, "verify_email");
    if (!r.ok) {
      await conn.rollback();
      return r;
    }

    // 발급 이후 주소가 바뀌었다면 이 토큰은 더 이상 그 계정의 주소를 증명하지 않는다
    const [upd] = await conn.query<ResultSetHeader>(
      `UPDATE users
          SET email_verified_at = NOW(3)
        WHERE id = ? AND email = ?`,
      [r.userId, r.email],
    );
    if (upd.affectedRows === 0) {
      await conn.rollback();
      return { ok: false, reason: "invalid" };
    }

    await conn.commit();
    return r;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}
```

`WHERE id = ? AND email = ?`가 앞에서 `email` 컬럼을 둔 이유입니다. 주소가 바뀐 뒤의 옛 링크는 여기서 걸립니다.

## GET은 보여주기만, POST에서 쓴다

이제 처음 문제로 돌아갑니다. 링크는 확인 화면만 띄우고, 실제 소모는 사용자가 버튼을 눌렀을 때 `POST`로 합니다.

```typescript
import express from "express";

app.get("/verify-email", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "no-referrer");
  // 토큰은 읽기만 한다. 여기서 DB 상태를 바꾸지 않는다
  res.render("verify-email-confirm", { token: String(req.query.token ?? "") });
});

app.post(
  "/verify-email",
  express.urlencoded({ extended: false }),
  async (req, res) => {
    const result = await verifyEmail(pool, String(req.body.token ?? ""));
    if (result.ok) return res.redirect(303, "/welcome");
    res.status(400).render("verify-email-failed", { reason: result.reason });
  },
);
```

확인 화면의 폼은 토큰을 hidden 필드로 실어 같은 경로에 `POST`합니다.
검사기는 `GET`으로 화면을 받아 가고 끝납니다. 토큰은 그대로 살아 있습니다.

비용은 클릭 한 번이 늘어난다는 것입니다. 그래서 이 화면에 **자바스크립트로 폼을 자동 제출하는 코드를 넣고 싶어지는데**, 그러면 페이지에서 스크립트를 실행하는 검사기 앞에서는 원래 문제로 돌아갑니다.
사람이 누르는 버튼 하나를 남겨두는 것이 이 구조의 핵심입니다.

> `GET`에서 토큰이 유효한지 **조회만** 해서 "만료된 링크입니다"를 미리 보여주는 건 괜찮습니다. 상태를 바꾸지 않으니까요.
> 다만 그 조회도 해시로 하고, 유효하지 않은 이유를 화면에 보여주는 정도에서 멈춥니다.

### 비밀번호 재설정은 원래 이 모양이다

비밀번호 재설정은 대개 처음부터 안전합니다. 링크를 열면 새 비밀번호 입력 폼이 나오고, 소모는 그 폼의 제출에서 일어나니까요.
위험한 건 **원클릭으로 끝나는** 링크들입니다. 이메일 인증, 매직 링크 로그인, 초대 수락, 수신 거부가 여기에 속합니다.

재설정에서 챙길 건 효과 쪽입니다. 비밀번호를 바꾸는 트랜잭션에서 다음을 같이 합니다.

```typescript
// resetPassword 트랜잭션 안, consumeToken(conn, token, "reset_password") 성공 이후
await conn.query(
  "UPDATE users SET password_hash = ?, password_changed_at = NOW(3) WHERE id = ?",
  [newHash, r.userId],
);
// 남아 있는 다른 재설정 링크도 함께 죽인다
await conn.query(
  `UPDATE email_tokens
      SET expires_at = LEAST(expires_at, NOW(3))
    WHERE user_id = ? AND purpose = 'reset_password' AND used_at IS NULL`,
  [r.userId],
);
// 기존 세션과 리프레시 토큰을 끊는다
await conn.query("DELETE FROM refresh_tokens WHERE user_id = ?", [r.userId]);
```

비밀번호를 재설정하는 이유 중 하나는 "누군가 내 계정에 들어와 있는 것 같다"입니다.
그런데 재설정 후에도 기존 세션이 살아 있다면 그 사람은 계속 들어와 있습니다. 세션을 끊는 방식은 [리프레시 토큰 회전과 무효화](/blog/refresh-token-rotation-revocation/)를 참고하세요.

### 매직 링크는 한 가지가 더 있다

매직 링크의 `POST`는 로그인 세션을 발급합니다. 공격자가 **자기 계정의** 매직 링크 토큰을 피해자 브라우저에서 제출시키면, 피해자는 모르는 채 공격자 계정으로 로그인됩니다.
로그인 CSRF라고 부르는 형태입니다. 이 `POST`는 `Origin` 헤더 확인이나 CSRF 토큰으로 같은 사이트에서 온 제출인지 확인합니다.

더 엄격하게는 링크를 **요청한 브라우저에서만** 쓸 수 있게 묶는 방법도 있습니다. 요청 시점에 쿠키에 난수를 심고 토큰 행에 그 해시를 같이 저장하는 식입니다.
대신 PC에서 요청하고 휴대폰 메일 앱으로 링크를 여는 흔한 흐름이 막힙니다. 서비스 사용자들이 메일을 어디서 확인하는지 보고 정할 문제입니다.

## URL에 실린 토큰은 어디로 새는가

토큰이 쿼리스트링에 있는 한, 해시 저장과 별개로 새는 경로가 남습니다.

- **Referer 헤더**: 확인 화면에서 외부 리소스(폰트, 분석 스크립트)를 불러오면 그 요청에 전체 URL이 실릴 수 있습니다. 위 코드에서 `Referrer-Policy: no-referrer`를 건 이유입니다.
- **접근 로그**: 로드밸런서, 프록시, 애플리케이션의 요청 로그에 쿼리스트링이 그대로 남습니다. [구조화 로그의 마스킹 규칙](/blog/structured-logging-correlation-id/)에 `token` 파라미터를 넣어두세요.
- **브라우저 기록과 공유**: 사용자가 주소창의 URL을 복사해 남에게 보낼 수 있습니다.

확인 화면에는 제3자 스크립트를 넣지 않는 것이 가장 간단한 대응입니다.
토큰을 쿼리 대신 프래그먼트(`#token=...`)에 담는 방법도 있습니다. 프래그먼트는 서버로 전송되지 않고 Referer에도 실리지 않지만, 페이지의 스크립트가 읽어 `POST`해야 하므로 자바스크립트가 필요해집니다.

결국 새는 경로를 전부 막기는 어렵습니다. 그래서 **일회용과 짧은 만료**가 마지막 방어선입니다. 샌 토큰도 이미 쓰였거나 곧 죽습니다.

## 요청 엔드포인트가 흘리는 것

토큰을 받는 쪽만큼 요청하는 쪽도 신경 써야 합니다. "비밀번호 재설정 메일 보내기"는 **가입 여부를 묻는 질의**가 되기 쉽습니다.

```typescript
app.post("/password-reset", express.json(), async (req, res) => {
  const email = String(req.body.email ?? "").trim();

  // 계정 조회와 발송은 워커에서 한다. 여기서는 큐에 넣기만 한다
  await jobs.enqueue("send-password-reset", { email });

  res.status(202).json({
    message: "입력한 주소로 가입된 계정이 있으면 재설정 안내를 보냈습니다.",
  });
});
```

응답 문구를 같게 만드는 것만으로는 부족합니다. 계정이 있을 때만 토큰을 만들고 메일을 **동기로** 보내면, 응답 시간 차이로 가입 여부가 드러납니다.
조회와 발송을 큐 뒤로 보내면 두 경우의 응답 시간이 같아집니다.

이 엔드포인트에는 [레이트 리밋](/blog/rate-limiting-token-bucket-redis/)이 필요합니다. 주소 단위와 IP 단위 두 가지입니다.
주소 단위 제한이 없으면 남의 메일함에 재설정 메일을 수백 통 쏟아붓는 데 쓰이고, 그 반송과 스팸 신고는 발신 도메인 평판으로 돌아옵니다.

> 가입 화면은 "이미 가입된 이메일입니다"를 보여줘야 해서 가입 여부를 완전히 숨기기 어렵습니다.
> 재설정만 막고 가입 화면은 열어두는 건 일관성이 없지만, 가입 쪽까지 숨기려면 "인증 메일을 보냈습니다"로 통일하고 이미 가입된 주소에는 안내 메일을 보내는 흐름이 필요합니다. 비용과 사용성을 보고 어디까지 할지 정합니다.

## 링크 대신 고를 수 있는 것들

링크 하나에도 고를 수 있는 모양이 몇 가지 있습니다.

| 방식 | 검사기 소모 | 사용성 | 서버 상태 | 주의할 점 |
| --- | --- | --- | --- | --- |
| `GET` 원클릭 링크 | 당함 | 가장 간편 | 토큰 행 | 쓰지 않는 편이 낫다 |
| `GET` 확인 화면 + `POST` | 막힘 | 클릭 한 번 추가 | 토큰 행 | 자동 제출 금지 |
| 6자리 코드 입력 | 해당 없음 | 메일과 화면을 오가야 함 | 코드 행 + 시도 횟수 | 경우의 수가 작아 시도 제한 필수 |
| 서명된 무상태 토큰 | 막으려면 결국 상태 필요 | 링크와 같음 | 없음 | 일회용·무효화 불가 |

무상태 토큰(HMAC 서명에 만료 시각을 담은 형태)은 DB 없이 검증된다는 점이 매력적입니다.
하지만 "한 번만 쓰인다"와 "재설정하면 이전 링크는 죽는다"는 둘 다 **어딘가에 상태가 있어야** 성립합니다. 결국 테이블을 만들게 되고, 그렇다면 처음부터 난수 토큰과 행 하나가 더 단순합니다.

코드 입력은 검사기 문제에서 자유롭고, 메일을 다른 기기에서 확인해도 됩니다.
대신 6자리 숫자는 백만 가지뿐이라 토큰별 시도 횟수 제한이 반드시 붙어야 합니다. [TOTP 2단계 인증](/blog/totp-two-factor-auth-recovery/)에서 시도 제한을 다룬 것과 같은 이유입니다.

## 정리

- 메일 링크는 사용자보다 먼저 보안 검사기와 미리보기 봇이 열 수 있다. `GET` 한 번에 상태를 바꾸지 않는다.
- 링크는 확인 화면만 띄우고, 사람이 누르는 버튼의 `POST`에서 토큰을 소모한다. 자동 제출 스크립트는 넣지 않는다.
- 토큰은 32바이트 난수로 만들고 DB에는 SHA-256 해시만 둔다. 용도와 발급 시점의 대상 주소를 같은 행에 묶는다.
- 소모는 조건을 `WHERE`에 넣은 `UPDATE` 한 문장으로 하고, 그 효과와 같은 트랜잭션에서 커밋한다.
- 비밀번호 재설정이 끝나면 남은 재설정 링크와 기존 세션을 함께 끊는다.
- 재설정 요청은 계정 유무와 관계없이 같은 응답을 같은 시간에 돌려주고, 주소·IP 단위로 제한한다.
- URL의 토큰은 로그와 Referer로 샐 수 있다. 일회용과 짧은 만료가 마지막 방어선이다.
