---
layout: post
title: "월 한도를 걸어뒀는데 한도보다 더 나갔다 — LLM 사용량을 예약하고 정산하기"
date: 2026-12-18
tags: [llm, backend, mysql, typescript, architecture]
excerpt: "사용자별 LLM 사용량 한도를 '세어보고 호출'로 구현하면 동시 요청, 스트리밍 중단, 프로세스 종료에서 새는 이유. 호출 전에 최대치를 조건부 UPDATE로 예약하고 응답의 usage로 정산하는 구조, 남은 한도에 맞춰 max_tokens를 줄이는 방법, 고아 예약 회수와 정책 선택, 토큰을 비용 단위로 환산할 때 단가를 코드에 박지 않는 이유까지."
---

LLM 기능에 사용자별 월 한도를 붙이는 첫 구현은 대개 이렇습니다. 이번 달 사용량을 합산하고, 한도 아래면 호출하고, 끝나면 사용량을 더합니다.
이 구조는 호출 비용을 **호출이 끝나야 안다**는 점과, 같은 사용자의 요청이 **동시에 들어온다**는 점을 둘 다 놓칩니다.

한도는 비용 통제 장치라서, 새는 만큼이 그대로 청구서에 찍힙니다.

## 세어보고 호출하면 새는 세 자리

```typescript
// 흔한 첫 구현
const used = await sumUsageThisMonth(userId);
if (used >= LIMIT) throw new QuotaExceededError();

const res = await llm.create({ ...params });
await addUsage(userId, res.usage);
```

### 동시 요청

사용자가 탭 세 개에서 동시에 보내면 세 요청이 모두 같은 `used` 를 읽고 모두 통과합니다.
[쓰기 왜곡 글](/blog/write-skew-capacity-check/)에서 본 "세어보고 넣는" 경쟁과 같은 모양인데, 여기서는 확인과 반영 사이에 **수 초에서 수십 초짜리 외부 호출**이 끼어 있어 창이 훨씬 넓습니다.

### 비용을 미리 모른다

입력 토큰은 보내기 전에 어느 정도 셀 수 있지만, 출력 토큰은 모델이 언제 멈추느냐에 달려 있습니다.
한도가 1000 남은 상태에서 통과시킨 요청이 3000을 쓰고 돌아올 수 있습니다. 검사는 통과했는데 결과적으로 한도를 넘깁니다.

### 끝까지 가지 못하는 호출

스트리밍 중에 사용자가 창을 닫거나, 배포로 프로세스가 내려가거나, 타임아웃으로 끊기면 `addUsage` 가 실행되지 않습니다.
제공자 쪽에서는 이미 생성한 토큰이 있을 수 있는데, 우리 장부에는 0으로 남습니다.

세 가지 모두 "호출 후에 기록한다"는 순서에서 나옵니다. 그래서 순서를 바꿉니다.

## 예약하고, 호출하고, 정산한다

카드 결제의 가승인과 같은 구조입니다.

1. **예약** — 이번 호출이 쓸 수 있는 최대치를 한도에서 먼저 떼어둔다. 원자적으로.
2. **호출** — 예약이 성공한 경우에만.
3. **정산** — 응답의 실제 사용량으로 예약을 확정하고 남는 만큼 돌려준다.
4. **회수** — 정산되지 않은 예약은 만료 시각이 지나면 별도 작업이 처리한다.

예약 단계에서 최대치를 잡기 때문에, 동시에 들어온 요청들이 같은 잔액을 나눠 쓸 수 없습니다.

## 테이블

한도 잔액과 호출 단위 장부를 나눕니다.

```sql
CREATE TABLE llm_quota (
  user_id        BIGINT UNSIGNED NOT NULL,
  period         CHAR(7)         NOT NULL,          -- '2026-12', KST 기준 월
  limit_units    BIGINT          NOT NULL,
  used_units     BIGINT          NOT NULL DEFAULT 0,
  reserved_units BIGINT          NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, period)
);

CREATE TABLE llm_usage (
  request_id      CHAR(26)        NOT NULL,         -- 호출마다 새로 발급
  user_id         BIGINT UNSIGNED NOT NULL,
  period          CHAR(7)         NOT NULL,
  status          ENUM('reserved', 'settled', 'released') NOT NULL,
  reserved_units  BIGINT          NOT NULL,
  actual_units    BIGINT          NULL,
  model           VARCHAR(64)     NOT NULL,
  input_tokens    INT             NULL,
  output_tokens   INT             NULL,
  expires_at      DATETIME(3)     NOT NULL,
  created_at      DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  settled_at      DATETIME(3)     NULL,
  PRIMARY KEY (request_id),
  KEY idx_status_expires (status, expires_at),
  KEY idx_user_period (user_id, period)
);
```

`llm_quota` 는 빠른 판정을 위한 요약이고, `llm_usage` 가 진실입니다.
요약이 틀어졌을 때 장부에서 다시 계산할 수 있어야 하므로, 장부에는 토큰 수와 모델을 원본 그대로 남깁니다.

`period` 를 어느 시간대로 자르는지는 처음에 정해두세요. "이번 달"이 UTC로 잘리면 한국 사용자에게는 매월 1일 오전 9시에 한도가 풀립니다. [타임존 글](/blog/timezone-datetime-day-boundary/)의 하루 경계 문제가 월 경계에서 그대로 생깁니다.

## 예약: 조건부 UPDATE 한 문장

핵심은 "잔액 확인"과 "차감"을 한 문장으로 만드는 것입니다.

```typescript
import type { Pool, ResultSetHeader } from 'mysql2/promise';

export async function reserve(
  pool: Pool,
  args: { requestId: string; userId: number; period: string; units: number; model: string; ttlSec: number },
): Promise<boolean> {
  if (args.units <= 0) throw new Error('units must be positive');

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // 이번 달 행이 없으면 기본 한도로 만든다
    await conn.query(
      `INSERT IGNORE INTO llm_quota (user_id, period, limit_units)
       VALUES (?, ?, ?)`,
      [args.userId, args.period, await defaultLimitFor(args.userId)],
    );

    const [res] = await conn.query<ResultSetHeader>(
      `UPDATE llm_quota
          SET reserved_units = reserved_units + ?
        WHERE user_id = ? AND period = ?
          AND used_units + reserved_units + ? <= limit_units`,
      [args.units, args.userId, args.period, args.units],
    );

    if (res.affectedRows === 0) {
      await conn.rollback();
      return false; // 한도 부족
    }

    await conn.query(
      `INSERT INTO llm_usage
         (request_id, user_id, period, status, reserved_units, model, expires_at)
       VALUES (?, ?, ?, 'reserved', ?, ?, NOW(3) + INTERVAL ? SECOND)`,
      [args.requestId, args.userId, args.period, args.units, args.model, args.ttlSec],
    );

    await conn.commit();
    return true;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}
```

`WHERE` 절의 조건이 참일 때만 행이 갱신되므로, 동시에 들어온 두 요청 중 잔액을 넘기는 쪽은 `affectedRows` 가 0이 됩니다.
InnoDB가 이 행에 배타 락을 잡고 조건을 다시 평가하기 때문에, 두 요청이 같은 옛 값을 보고 둘 다 통과하는 일은 생기지 않습니다.

> `units` 가 0이면 값이 바뀌지 않아, 드라이버 설정에 따라 `affectedRows` 가 매칭 행 수가 아니라 변경 행 수로 나올 수 있습니다. 예약량은 항상 양수로 강제해 두는 편이 해석이 단순합니다.

**이 트랜잭션은 LLM 호출 전에 끝나야 합니다.** 예약과 호출을 한 트랜잭션에 묶으면 응답을 기다리는 동안 그 사용자의 한도 행이 잠겨 있고, 커넥션도 그만큼 붙잡힙니다. [트랜잭션 안의 외부 호출 글](/blog/long-transaction-external-call/)에서 다룬 문제 그대로입니다.

## 최대치를 얼마로 잡을 것인가

예약량은 "이 호출이 쓸 수 있는 가장 큰 값"이어야 합니다. 입력은 추정하고, 출력은 `max_tokens` 로 상한이 정해져 있습니다.

```typescript
type Weights = { input: number; output: number }; // 토큰 1개당 내부 단위

function maxUnits(estInputTokens: number, maxTokens: number, w: Weights): number {
  // 입력 추정에는 여유를 둔다. 토크나이저가 달라 정확히 맞지 않는다.
  const input = Math.ceil(estInputTokens * 1.2) * w.input;
  const output = maxTokens * w.output;
  return Math.ceil(input + output);
}
```

입력 토큰 추정은 글자 수 기반 근사로 시작해도 되고, 제공자가 토큰 수 계산 API를 제공한다면 그걸 써도 됩니다. 다만 그 호출도 지연이 붙으니, 대화 길이가 긴 경우에만 쓰는 식으로 나누기도 합니다.
{% comment %} TODO: 실제로 쓰는 입력 토큰 추정 방식과 여유 비율을 적어주세요 {% endcomment %}

여기에 트레이드오프가 하나 있습니다. `max_tokens` 를 넉넉히 잡을수록 예약이 커져서, **한도가 조금 남은 사용자는 실제로는 충분한데도 거절됩니다.**

### 남은 만큼만 쓰게 한다

거절 대신 `max_tokens` 를 잔액에 맞춰 줄이는 방법이 있습니다.

```typescript
async function planCall(userId: number, period: string, estInput: number, w: Weights) {
  const q = await getQuota(userId, period);
  const remaining = q.limit_units - q.used_units - q.reserved_units;

  const inputUnits = Math.ceil(estInput * 1.2) * w.input;
  const affordableOutput = Math.floor((remaining - inputUnits) / w.output);

  const maxTokens = Math.min(DEFAULT_MAX_TOKENS, affordableOutput);
  if (maxTokens < MIN_USEFUL_TOKENS) return null; // 의미 있는 답을 못 할 만큼 남았다

  return { maxTokens, units: maxUnits(estInput, maxTokens, w) };
}
```

이 계산은 잠금 없이 읽은 값이라 그 사이에 잔액이 바뀔 수 있습니다. 그래도 괜찮은 이유는 **최종 판정은 여전히 `reserve` 의 조건부 UPDATE가 하기 때문**입니다. 계산이 틀리면 예약이 실패할 뿐 한도를 넘지는 않습니다.

대신 응답이 중간에 잘릴 수 있습니다. 종료 이유가 `max_tokens` 로 돌아오면 "한도가 얼마 남지 않아 답변이 짧아졌다"는 사실을 화면에 알려야 합니다. 조용히 잘린 답은 모델이 엉터리로 답한 것처럼 보입니다.

## 정산: 한 번만, 예약 상태일 때만

응답에는 실제 사용량이 들어 있습니다. Anthropic Messages API라면 `usage.input_tokens`, `usage.output_tokens` 이고, 프롬프트 캐시를 쓰면 캐시 생성·읽기 토큰이 별도 필드로 옵니다.
캐시 토큰은 단가가 다르게 매겨지므로, 합쳐서 하나로 저장하지 말고 필드별로 남기세요.

```typescript
export async function settle(
  pool: Pool,
  requestId: string,
  usage: { inputTokens: number; outputTokens: number },
  w: Weights,
): Promise<void> {
  const actual = Math.ceil(usage.inputTokens * w.input + usage.outputTokens * w.output);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [rows] = await conn.query<any[]>(
      `SELECT user_id, period, reserved_units
         FROM llm_usage
        WHERE request_id = ? AND status = 'reserved'
        FOR UPDATE`,
      [requestId],
    );
    if (rows.length === 0) {
      await conn.rollback();
      return; // 이미 정산됐거나 회수 작업이 먼저 처리했다
    }
    const { user_id, period, reserved_units } = rows[0];

    await conn.query(
      `UPDATE llm_usage
          SET status = 'settled', actual_units = ?,
              input_tokens = ?, output_tokens = ?, settled_at = NOW(3)
        WHERE request_id = ?`,
      [actual, usage.inputTokens, usage.outputTokens, requestId],
    );

    await conn.query(
      `UPDATE llm_quota
          SET reserved_units = reserved_units - ?,
              used_units     = used_units + ?
        WHERE user_id = ? AND period = ?`,
      [reserved_units, actual, user_id, period],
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

`status = 'reserved'` 조건이 이중 정산을 막습니다. 재시도로 `settle` 이 두 번 불려도, 회수 작업과 경합해도 한쪽만 반영됩니다.

실제 사용량이 예약보다 클 수도 있습니다. 입력 추정이 빗나간 경우입니다. 이때 `used_units` 가 한도를 조금 넘게 되는데, **그대로 기록하는 게 맞습니다.** 이미 쓴 비용이고, 장부가 현실과 달라지는 쪽이 더 나쁩니다. 넘친 양은 다음 요청의 예약에서 자연스럽게 막힙니다.

## 끝나지 못한 호출을 어떻게 셀 것인가

### 스트리밍이 중간에 끊길 때

스트리밍 응답에서 사용량은 보통 이벤트 흐름 중간과 끝에 나뉘어 옵니다. 입력 토큰은 시작 이벤트에, 출력 토큰은 진행 중 갱신되다가 마지막에 확정되는 식입니다.
클라이언트가 떠나서 [업스트림을 끊으면](/blog/llm-streaming-sse-proxy-cancellation/) 확정값을 못 받을 수 있습니다.

```typescript
let lastUsage = { inputTokens: 0, outputTokens: 0 };
let sawUsage = false;

try {
  for await (const ev of stream) {
    const u = extractUsage(ev); // 이벤트에 사용량이 실려 있으면 꺼낸다
    if (u) { lastUsage = mergeUsage(lastUsage, u); sawUsage = true; }
    forwardToClient(ev);
  }
  await settle(pool, requestId, lastUsage, w);
} catch (err) {
  if (sawUsage) {
    // 받은 데까지의 값으로 정산. 실제보다 작을 수 있다.
    await settle(pool, requestId, lastUsage, w);
  }
  // 아무것도 못 받았으면 예약 상태로 남겨두고 회수 작업에 맡긴다
  throw err;
}
```

중단된 요청이 제공자 쪽에서 어떻게 과금되는지는 제공자마다 다를 수 있습니다. 공식 문서와 실제 청구 내역으로 확인하고 정책을 정하세요.

### 프로세스가 죽을 때

예약 직후 프로세스가 내려가면 정산도, 위의 `catch` 도 실행되지 않습니다. 이 예약은 `expires_at` 이 지나면 회수 작업이 처리합니다.

```sql
-- 회수 대상 고르기. 행마다 settle과 같은 방식으로 상태를 바꾸고 quota를 조정한다.
SELECT request_id, user_id, period, reserved_units
  FROM llm_usage
 WHERE status = 'reserved' AND expires_at < NOW(3)
 ORDER BY expires_at
 LIMIT 100
 FOR UPDATE SKIP LOCKED;
```

어려운 건 쿼리가 아니라 **회수할 때 얼마로 칠 것인가**입니다.

| 정책 | 방식 | 맞는 경우 |
| --- | --- | --- |
| 예약 전액 차감 | 쓴 것으로 본다 | 비용 통제가 우선, 한도가 넉넉할 때 |
| 전액 반환 | 안 쓴 것으로 본다 | 사용자 경험이 우선, 회수 빈도가 낮을 때 |
| 입력분만 차감 | 입력은 보냈다고 본다 | 절충. 출력은 모른다고 인정 |

정답은 없습니다. 다만 어느 쪽이든 `status = 'released'` 와 함께 **어떤 정책으로 처리했는지를 장부에 남겨야** 나중에 제공자 청구서와 맞춰볼 수 있습니다.
{% comment %} TODO: 회수 정책으로 무엇을 택했는지와 이유를 적어주세요 {% endcomment %}

`expires_at` 은 호출의 최대 소요 시간보다 넉넉하게 잡습니다. 정상적으로 길게 걸린 호출을 회수 작업이 먼저 가져가면, 뒤늦게 온 `settle` 이 `status` 조건에 막혀 사용량이 빠집니다.

## 한 요청이 여러 번 호출할 때

재시도와 도구 호출 루프는 사용자 입장에서 한 번이지만 비용은 여러 번입니다.
**호출마다 따로 예약하고 정산하는 편이 정확합니다.** 첫 호출에서 루프 전체 비용을 한꺼번에 예약하려면 반복 횟수 상한 × 호출당 최대치를 잡아야 해서, 예약이 지나치게 커집니다.

[도구 호출 루프 글](/blog/llm-tool-calling-loop-guardrails/)에서 정한 반복 상한과 별개로, 루프 도중 예약이 실패하면 거기서 멈추고 지금까지의 결과로 답하게 만드는 분기가 필요합니다.

## 토큰을 어떤 단위로 셀 것인가

사용자에게 "토큰"을 보여주는 서비스는 드뭅니다. 보통은 횟수, 크레딧, 금액 중 하나로 보입니다.
어떤 단위로 보여주든 **저장은 토큰 원본으로** 하는 게 안전합니다.

모델마다 입력·출력·캐시 단가가 다르고, 단가는 바뀝니다. 내부 단위로 환산하는 가중치를 코드 상수로 박아두면, 단가가 바뀐 날 과거 기록까지 새 단가로 다시 계산되거나 반대로 아무것도 안 바뀝니다.

```sql
CREATE TABLE llm_unit_weight (
  model          VARCHAR(64) NOT NULL,
  effective_from DATETIME(3) NOT NULL,
  input_weight   DECIMAL(12, 6) NOT NULL,
  output_weight  DECIMAL(12, 6) NOT NULL,
  PRIMARY KEY (model, effective_from)
);
```

가중치를 적용 시점과 함께 두고, 정산할 때 쓴 가중치를 장부에 남기면 나중에 단가가 바뀌어도 과거 기록을 설명할 수 있습니다.
실제 단가는 제공자의 공식 요금 페이지에서 확인하고, 숫자를 글이나 코드 주석에 고정해 두지 마세요.

> 금액으로 보여준다면 [금액 반올림 글](/blog/money-decimal-rounding-allocation/)의 원칙이 그대로 적용됩니다. 호출마다 반올림하면 월 합계가 청구서와 어긋납니다.

## Redis로 하면 안 되나

같은 예약·정산을 Redis Lua 스크립트로도 만들 수 있고, 처리량이 높을 때는 그쪽이 가볍습니다.
대신 축출이나 장애로 키가 사라지면 한도가 초기화됩니다. [Redis 축출 정책 글](/blog/redis-maxmemory-eviction-policy/)에서 본 것처럼, 캐시와 같은 인스턴스에 두면 특히 위험합니다.

사용량은 결국 청구와 맞춰봐야 하는 돈의 기록입니다. 판정은 Redis로 빠르게 하더라도 장부는 DB에 남기는 편이 맞고, 사용자당 호출 빈도가 사람이 누르는 속도 정도라면 DB 하나로 충분한 경우가 많습니다.

## 맞춰보기

마지막으로, 이 모든 장치가 맞게 돌고 있는지는 **제공자 청구와 비교해야** 압니다.

```sql
SELECT DATE(created_at) AS day,
       model,
       SUM(input_tokens)  AS input_tokens,
       SUM(output_tokens) AS output_tokens,
       SUM(status = 'released') AS released_count
  FROM llm_usage
 WHERE created_at >= ? AND created_at < ?
 GROUP BY day, model
 ORDER BY day, model;
```

이 합계를 제공자 콘솔의 사용량과 날짜·모델별로 맞춰봅니다. 차이가 꾸준히 한쪽으로 기울어 있다면, 장부에 안 잡히는 호출 경로(관리자 도구, 배치, 평가 스크립트)가 있거나 회수 정책이 현실과 어긋난 것입니다.
`released_count` 가 갑자기 늘면 배포나 타임아웃 설정이 정산 경로를 끊고 있다는 신호입니다.

## 정리

- "세어보고 호출하고 기록"은 동시 요청, 사후에야 아는 출력 비용, 끝나지 못한 호출에서 셉니다.
- 호출 전에 **최대치를 조건부 UPDATE로 예약**하고, 응답의 실제 사용량으로 정산합니다. 예약 트랜잭션은 호출 전에 끝냅니다.
- 한도가 조금 남은 사용자는 거절보다 `max_tokens` 를 줄여주는 쪽이 나을 수 있고, 그때는 잘렸다는 사실을 알려야 합니다.
- 정산은 `status = 'reserved'` 조건으로 한 번만. 끝나지 못한 예약은 만료 후 회수하되, **얼마로 칠지는 정책으로 정하고 기록합니다.**
- 저장은 토큰 원본으로, 환산 가중치는 적용 시점과 함께. 마지막 검증은 제공자 청구서와의 대조입니다.
