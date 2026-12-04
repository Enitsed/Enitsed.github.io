---
layout: post
title: "포인트는 차감됐는데 주문은 실패했다 — 여러 단계 작업의 보상과 사가"
date: 2026-12-05
tags: [backend, architecture, mysql, typescript, api]
excerpt: "재고 예약, 포인트 차감, 결제 승인처럼 서로 다른 시스템을 차례로 건드리는 작업이 중간에 실패할 때 무엇을 어떻게 되돌릴 것인가. try/catch 역순 취소가 새는 자리, 보상이 롤백과 다른 점, 단계 순서를 정하는 기준(보상 가능·피벗·재시도), 사가 상태를 DB에 남기고 복구하는 코드, 결과를 모르는 실패를 다루는 법까지."
---

주문 하나를 처리하는 데 재고 예약, 포인트 차감, 결제 승인이 차례로 필요합니다. 세 곳은 각자 다른 DB이거나, 아예 다른 회사입니다.
결제 승인에서 실패하면 앞의 두 단계를 되돌려야 하는데, 이걸 묶어줄 트랜잭션은 없습니다.

그래서 대개 `catch`에서 역순으로 취소를 부르는 코드를 씁니다.
평소에는 잘 돌고, 프로세스가 죽거나 취소 호출이 실패한 날에만 "포인트는 빠졌는데 주문은 없는" 데이터가 남습니다.

## catch에서 역순으로 취소하면 새는 곳

처음 모양은 대개 이렇습니다.

```typescript
async function placeOrder(order: Order) {
  await inventory.reserve(order.id, order.items);
  try {
    await points.deduct(order.userId, order.pointAmount);
    try {
      await paymentGateway.approve(order.id, order.payAmount);
    } catch (err) {
      await points.refund(order.userId, order.pointAmount);
      throw err;
    }
  } catch (err) {
    await inventory.release(order.id);
    throw err;
  }
  await orders.markPaid(order.id);
}
```

의도는 분명하지만, 실패를 되돌리는 경로가 **이 프로세스의 메모리에만** 있습니다. 새는 곳은 세 군데입니다.

- **프로세스가 중간에 죽으면 `catch`가 돌지 않습니다.** 배포, OOMKill, 노드 교체 중 어디서든 생깁니다. 어디까지 했는지 아는 사람이 아무도 없습니다.
- **취소 호출도 실패할 수 있습니다.** `points.refund`가 타임아웃 나면 원래 에러는 덮이고, 포인트는 빠진 채로 남습니다.
- **타임아웃은 실패가 아닙니다.** 결제 승인이 타임아웃 났다면 승인됐는지 안 됐는지 모릅니다. 그런데 이 코드는 실패로 보고 포인트를 돌려줍니다. 승인이 실제로 됐다면 돈은 받고 포인트도 돌려준 셈입니다.

이 문제는 [트랜잭션 안에서 외부 API를 기다릴 때](/blog/long-transaction-external-call/)에서 외부 호출 하나를 상태 전이로 쪼갠 것의 연장입니다.
호출이 여러 개가 되면 "어디까지 했고, 무엇을 되돌려야 하는가"를 체계적으로 기록해야 합니다. 이걸 사가(saga)라고 부릅니다.

> 여러 DB에 걸친 분산 트랜잭션(XA, 2PC)으로 묶는 방법도 있지만, 결제사 같은 외부 API는 참여할 수 없고 코디네이터 장애 시 락이 오래 남는 문제가 있어 웹 서비스에서는 잘 고르지 않습니다.

## 보상은 롤백이 아니다

사가는 각 단계를 **독립된 로컬 트랜잭션으로 커밋**하고, 뒤에서 실패하면 앞 단계마다 정의해둔 **보상(compensation)** 을 실행합니다.

여기서 보상은 DB 롤백과 성격이 다릅니다. 롤백은 "없던 일"로 만들지만, 보상은 **"반대 방향의 새 일"** 을 하나 더 하는 것입니다.

- 포인트 차감의 보상은 차감 기록을 지우는 게 아니라 **복원 기록을 추가**하는 것입니다. 이력에는 둘 다 남습니다.
- 결제 승인의 보상은 승인 취소인데, 결제 수단이나 시점에 따라 취소가 안 되고 환불로만 처리되거나 수수료가 생길 수 있습니다.
- 알림 발송에는 보상이 없습니다. 보낸 메시지를 거둘 방법은 없고, "앞의 안내는 취소되었습니다"를 또 보내는 것뿐입니다.

그리고 **격리가 없습니다.** 각 단계가 이미 커밋됐으니, 보상이 돌기 전까지 다른 요청이 중간 상태를 봅니다.
재고가 예약된 몇 초 사이 다른 사용자는 품절을 봤을 수 있고, 그 사람은 이미 떠났습니다. 보상은 데이터를 맞출 뿐 그 사이 일어난 일까지 되돌리지 않습니다.

## 단계 순서를 정하는 기준

보상의 성격이 단계마다 다르니, **순서가 설계의 절반**입니다. 단계를 세 종류로 나눕니다.

| 종류 | 뜻 | 예 |
| --- | --- | --- |
| 보상 가능 | 실패하면 보상으로 되돌린다 | 재고 예약, 포인트 보류 |
| 피벗 | 성공하면 더는 되돌리지 않는 분기점 | 결제 승인 |
| 재시도 가능 | 되돌리지 않고, 될 때까지 앞으로 간다 | 주문 확정, 영수증 발송 |

배치는 **보상 가능 → 피벗 → 재시도 가능** 입니다.

피벗 전에서 실패하면 뒤로 돌아가 보상합니다. 피벗을 지난 뒤에 실패하면 뒤로 가지 않고 같은 단계를 다시 시도합니다.
결제까지 받아놓고 영수증 발송 실패 때문에 결제를 취소하는 일은 없어야 합니다.

이 기준을 적용하면 바뀌는 것들이 있습니다.

- 되돌리기 어려운 일(결제)은 되돌리기 쉬운 일(예약) **뒤에** 둡니다.
- 보상이 없는 일(알림)은 피벗 뒤로 보냅니다. 피벗 앞에 있으면 "결제가 완료되었습니다" 다음에 "취소되었습니다"가 갑니다.
- 재시도 가능 단계는 반드시 성공하도록 만들어야 합니다. 비즈니스 규칙으로 거절될 수 있는 검증은 전부 피벗 앞에 둡니다.

### 차감 대신 보류

보상 가능 단계는 가능하면 **"확정"이 아니라 "보류"** 로 만듭니다. 포인트를 바로 빼지 않고 `HELD`로 잡아두었다가, 피벗 뒤 확정 단계에서 `CAPTURED`로 바꿉니다.

이렇게 하면 화면에서 중간 상태를 정직하게 보여줄 수 있습니다. "사용 예정 포인트", "결제 확인 중인 주문"처럼요.
다른 요청은 이 상태를 보고 판단을 미룹니다. 격리가 없는 사가에서 이런 표시가 사실상의 잠금 역할을 합니다.

## 상태를 DB에 남긴다

프로세스가 죽어도 이어갈 수 있으려면, 사가의 진행 상황이 메모리가 아니라 DB에 있어야 합니다.

```sql
CREATE TABLE sagas (
  id           CHAR(26)     NOT NULL PRIMARY KEY,
  type         VARCHAR(50)  NOT NULL,
  state        ENUM('RUNNING','COMPENSATING','NEEDS_RECONCILE',
                    'COMPLETED','COMPENSATED','NEEDS_ATTENTION') NOT NULL,
  payload      JSON         NOT NULL,
  attempts     INT          NOT NULL DEFAULT 0,
  lease_until  DATETIME(3)  NULL,
  updated_at   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
                            ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_state_updated (state, updated_at)
);

CREATE TABLE saga_steps (
  saga_id     CHAR(26)    NOT NULL,
  step        VARCHAR(50) NOT NULL,
  status      ENUM('STARTED','DONE','COMPENSATED') NOT NULL,
  last_error  TEXT        NULL,
  updated_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
                          ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (saga_id, step)
);
```

`saga_steps`에 `STARTED`가 있다는 게 중요합니다. 호출 직전에 기록해두면, 죽고 난 뒤에도 "이 단계는 시작은 했는데 결과를 모른다"를 알 수 있습니다.

### 오케스트레이터

단계는 실행과 보상을 한 쌍으로 정의합니다. 각 호출에는 `사가ID:단계명`을 멱등키로 넘깁니다.

```typescript
type StepKind = "compensatable" | "pivot" | "retriable";

interface Step<C> {
  name: string;
  kind: StepKind;
  run(ctx: C, idempotencyKey: string): Promise<void>;
  compensate?(ctx: C, idempotencyKey: string): Promise<void>;
}

// 타임아웃, 연결 끊김처럼 상대가 처리했는지 알 수 없는 실패
class UnknownOutcomeError extends Error {}

interface SagaStore {
  stepsIn(sagaId: string, statuses: string[]): Promise<Set<string>>;
  markStep(sagaId: string, step: string, status: string, error?: unknown): Promise<void>;
  setState(sagaId: string, state: string): Promise<void>;
}

const keyOf = (sagaId: string, step: string) => `${sagaId}:${step}`;

export async function advance<C>(
  sagaId: string, steps: Step<C>[], ctx: C, store: SagaStore,
): Promise<void> {
  const done = await store.stepsIn(sagaId, ["DONE"]);
  let pivotPassed = false;

  for (const step of steps) {
    if (!done.has(step.name)) {
      await store.markStep(sagaId, step.name, "STARTED");
      try {
        await step.run(ctx, keyOf(sagaId, step.name));
        await store.markStep(sagaId, step.name, "DONE");
      } catch (err) {
        await store.markStep(sagaId, step.name, "STARTED", err);

        if (pivotPassed || step.kind === "retriable") {
          throw err; // 앞으로만 간다. 상태는 RUNNING 그대로, 복구 워커가 다시 시도
        }
        if (step.kind === "pivot" && err instanceof UnknownOutcomeError) {
          await store.setState(sagaId, "NEEDS_RECONCILE");
          throw err; // 결제됐는지 모르는 채로 되돌리지 않는다
        }
        await compensate(sagaId, steps, ctx, store);
        throw err;
      }
    }
    if (step.kind === "pivot") pivotPassed = true;
  }
  await store.setState(sagaId, "COMPLETED");
}

export async function compensate<C>(
  sagaId: string, steps: Step<C>[], ctx: C, store: SagaStore,
): Promise<void> {
  await store.setState(sagaId, "COMPENSATING");
  const touched = await store.stepsIn(sagaId, ["STARTED", "DONE"]);

  for (const step of [...steps].reverse()) {
    if (!touched.has(step.name) || !step.compensate) continue;
    await step.compensate(ctx, keyOf(sagaId, step.name));
    await store.markStep(sagaId, step.name, "COMPENSATED");
  }
  await store.setState(sagaId, "COMPENSATED");
}
```

보상 대상에 `DONE`뿐 아니라 **`STARTED`도 포함**한 점을 봐주세요. 실패한 그 단계도 실제로는 반영됐을 수 있기 때문입니다.
대신 보상 쪽은 "실행된 적 없는 것을 보상하라"는 요청도 견뎌야 합니다. 이건 아래에서 다룹니다.

보상 도중 예외가 나면 상태는 `COMPENSATING`으로 남습니다. 복구 워커가 다시 `compensate`를 부르고, 이미 `COMPENSATED`로 표시된 단계는 멱등이라 다시 불러도 결과가 같습니다.

### 복구 워커

멈춘 사가는 주기적으로 주워서 이어갑니다. 요청을 처리하던 프로세스와 워커가 같은 사가를 동시에 잡지 않도록 임대(lease)를 겁니다.

```sql
UPDATE sagas
   SET lease_until = NOW(3) + INTERVAL 60 SECOND,
       attempts    = attempts + 1
 WHERE id = ?
   AND state IN ('RUNNING', 'COMPENSATING', 'NEEDS_RECONCILE')
   AND (lease_until IS NULL OR lease_until < NOW(3));
```

영향받은 행이 1이면 내가 잡은 것이고, 0이면 다른 누군가가 처리 중입니다.
임대 시간보다 오래 걸린 처리는 다른 워커와 겹칠 수 있다는 한계는 [분산 락](/blog/distributed-lock-fencing/)과 같습니다. 결국 각 단계의 멱등성이 최종 방어선입니다.

`attempts`가 정한 횟수를 넘으면 `NEEDS_ATTENTION`으로 바꾸고 사람에게 알립니다. 자동으로 끝까지 맞출 수 없는 경우는 반드시 남고, 그걸 조용히 재시도만 하게 두면 안 됩니다.

## 결과를 모르는 실패

가장 까다로운 건 타임아웃입니다. 보상 요청이 원래 요청보다 **먼저 도착**할 수 있기 때문입니다.

포인트 보류 요청이 네트워크에서 지연되는 사이 타임아웃으로 보상이 실행됐다고 해봅시다.
보상은 "보류된 게 없음"을 보고 아무것도 안 하고 끝납니다. 그 직후 늦은 보류 요청이 도착해 포인트를 잡습니다. 아무도 풀어주지 않는 보류가 생깁니다.

우리가 만든 서비스라면 **보상이 묘비를 남기게** 해서 막을 수 있습니다. 멱등키 행을 먼저 선점하는 쪽이 이깁니다.

```typescript
import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";

export async function holdPoints(pool: Pool, key: string, userId: number, amount: number) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query<RowDataPacket[]>(
      "SELECT status FROM point_holds WHERE idempotency_key = ? FOR UPDATE", [key],
    );
    if (rows.length > 0) {
      const status = rows[0].status;
      await conn.rollback(); // 바꾼 것이 없으니 락만 푼다
      if (status === "RELEASED") throw new Error("이미 보상된 요청");
      return; // 같은 요청의 재시도
    }
    const [res] = await conn.query<ResultSetHeader>(
      "UPDATE point_balances SET balance = balance - ? WHERE user_id = ? AND balance >= ?",
      [amount, userId, amount],
    );
    if (res.affectedRows === 0) throw new Error("포인트 부족");
    await conn.query(
      "INSERT INTO point_holds (idempotency_key, user_id, amount, status) VALUES (?, ?, ?, 'HELD')",
      [key, userId, amount],
    );
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

export async function releasePoints(pool: Pool, key: string, userId: number, amount: number) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query<RowDataPacket[]>(
      "SELECT status FROM point_holds WHERE idempotency_key = ? FOR UPDATE", [key],
    );
    if (rows.length === 0) {
      // 아직 도착하지 않은 보류 요청을 막는 묘비
      await conn.query(
        "INSERT INTO point_holds (idempotency_key, user_id, amount, status) VALUES (?, ?, ?, 'RELEASED')",
        [key, userId, amount],
      );
    } else if (rows[0].status === "HELD") {
      await conn.query(
        "UPDATE point_balances SET balance = balance + ? WHERE user_id = ?", [amount, userId],
      );
      await conn.query(
        "UPDATE point_holds SET status = 'RELEASED' WHERE idempotency_key = ?", [key],
      );
    } // RELEASED면 이미 보상됨. 아무것도 하지 않는다
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}
```

> 행이 없을 때의 `SELECT ... FOR UPDATE`는 InnoDB에서 갭 락을 잡고, 두 요청이 동시에 들어오면 한쪽이 데드락으로 롤백될 수 있습니다. 결과는 여전히 하나로 수렴하지만, 데드락 에러를 재시도 가능한 실패로 다루도록 호출부를 맞춰두세요. 자세한 동작은 [InnoDB 락 읽는 법](/blog/innodb-deadlock-gap-lock/)을 참고하세요.

`point_holds.idempotency_key`는 기본키나 유니크 키여야 합니다. 동시에 들어온 두 요청 중 하나는 반드시 중복 키나 락 대기로 걸러집니다.

### 남의 시스템이면 조회로 맞춘다

결제사처럼 묘비를 남길 수 없는 상대라면, 피벗에서 결과를 모를 때 **되돌리지 말고 물어봐야** 합니다. 위 오케스트레이터가 `NEEDS_RECONCILE`로 멈춘 이유입니다.

복구 워커는 결제사의 거래 조회 API로 같은 주문번호(또는 멱등키)의 상태를 확인한 뒤, 승인됐으면 단계를 `DONE`으로 바꾸고 앞으로 진행합니다. 승인이 없다고 확인되면 그때 보상합니다.
조회 API가 어떤 키로 조회를 지원하는지, 승인 요청에 멱등키를 받는지는 결제사마다 다르니 연동 문서에서 먼저 확인해야 합니다.

{% comment %} TODO: 연동해본 결제사(PG)의 거래 조회·멱등 지원 방식에서 실제로 주의했던 점이 있다면 덧붙여주세요 {% endcomment %}

## 오케스트레이션과 코레오그래피

여기까지는 한 곳(오케스트레이터)이 순서를 쥐고 각 단계를 부르는 방식이었습니다.
다른 방식은 각 서비스가 이벤트를 발행하고, 다음 서비스가 그 이벤트를 구독해 자기 일을 하는 **코레오그래피** 입니다.

| | 오케스트레이션 | 코레오그래피 |
| --- | --- | --- |
| 흐름이 보이는 곳 | 한 파일의 단계 목록 | 여러 서비스의 구독 관계에 흩어짐 |
| 현재 상태 조회 | `sagas` 테이블 한 행 | 이벤트를 모아서 재구성 |
| 결합 | 오케스트레이터가 모든 서비스를 앎 | 서비스끼리는 이벤트만 앎 |
| 맞는 경우 | 단계가 많고 보상 규칙이 복잡할 때 | 단계가 둘셋이고 팀 경계가 뚜렷할 때 |

코레오그래피에서도 이벤트 발행은 [트랜잭셔널 아웃박스](/blog/transactional-outbox-pattern/)로 해야 합니다. "포인트는 차감했는데 이벤트는 못 냈다"가 그대로 다시 생기기 때문입니다.

한 서비스 안에서 여러 외부 시스템을 순서대로 부르는 경우라면 대개 오케스트레이션이 다루기 쉽습니다. "이 주문은 지금 어디서 멈췄나"에 SQL 한 줄로 답할 수 있다는 것만으로 운영 부담이 크게 다릅니다.

## 직접 만들 것인가

위 코드는 핵심만 보인 것이고, 실제로는 재시도 간격, 단계별 타임아웃, 사가 정의가 바뀌었을 때 진행 중인 사가의 처리, 운영 화면까지 필요합니다.

Temporal 같은 워크플로 엔진이나 AWS Step Functions는 이 "상태 저장과 재개"를 대신 해줍니다. 대신 새 인프라와 실행 모델을 팀이 익혀야 하고, 결정적 실행 같은 제약을 따라야 합니다.
사가가 한두 종류이고 단계가 다섯 개 안팎이면 테이블 두 개로 시작해도 충분합니다. 종류가 늘고 보상 규칙이 복잡해지는 시점에 엔진을 검토하는 순서가 자연스럽습니다.

> 엔진마다 실행 이력 보관 기간, 페이로드 크기, 상태 전이 단위 과금 등 제약이 다르고 자주 바뀝니다. 도입 전에 각 공식 문서의 한도 항목을 확인하세요.

어느 쪽이든 바뀌지 않는 건 하나입니다. **각 단계가 멱등이고, 각 보상이 "실행된 적 없는 것"을 견디는가.** 엔진은 재시도를 대신 해줄 뿐, 재시도해도 안전한 단계를 만들어주지는 않습니다.

## 점검 목록

- 여러 시스템을 차례로 건드리는 흐름에서 진행 상황이 메모리가 아니라 DB에 남는가
- 단계를 보상 가능 → 피벗 → 재시도 가능 순서로 배치했는가
- 보상이 없는 단계(알림, 외부 발송)가 피벗 뒤에 있는가
- 거절될 수 있는 검증이 전부 피벗 앞에 있는가
- 모든 호출에 사가 ID와 단계 이름으로 만든 멱등키를 넘기는가
- 보상이 "아직 실행되지 않은 요청"에 대해 묘비를 남기거나, 상대 상태를 조회해서 결정하는가
- 피벗의 타임아웃을 실패로 보고 바로 보상하지 않는가
- 재시도 한도를 넘은 사가가 사람에게 알려지는가

{% comment %} TODO: 실제로 사가 형태로 정리한 흐름이 있다면 어떤 단계로 나눴고 피벗을 어디에 두었는지 적어주세요 {% endcomment %}
