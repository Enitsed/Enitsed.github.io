---
layout: post
title: "쿼리는 전부 빠른데 DB가 점점 무거워진다 — 트랜잭션 안에서 외부 API를 기다릴 때"
date: 2026-12-03
tags: [backend, mysql, database, typescript, architecture]
excerpt: "트랜잭션을 연 채로 외부 API나 파일 처리를 기다리면 슬로 쿼리 로그에는 아무것도 남지 않지만 락·커넥션·undo가 그 시간만큼 붙잡힙니다. InnoDB에서 열린 트랜잭션이 막는 것, innodb_trx로 '쿼리 없이 열려 있는' 트랜잭션을 찾는 법, Prisma와 mysql2에서 트랜잭션이 의도보다 길어지는 자리, 그리고 한 트랜잭션을 상태 전이로 쪼갤 때 내주는 것까지."
---

슬로 쿼리 로그는 비어 있습니다. 개별 쿼리는 전부 수 밀리초 안에 끝납니다.
그런데 특정 시간대만 되면 같은 행을 건드리는 요청이 수십 초씩 멈추고, 커넥션 풀이 마르고, 리플리카도 아닌 프라이머리에서 단순 조회가 느려집니다.

이럴 때 범인은 느린 쿼리가 아니라 **쿼리와 쿼리 사이의 시간**인 경우가 많습니다.
트랜잭션을 연 채로 외부 API 응답을 기다리는 몇 초는 어느 로그에도 "느린 쿼리"로 찍히지 않습니다.

## 어떤 코드에서 생기는가

모양은 대개 이렇습니다. 한 번에 원자적으로 처리하고 싶어서 전부를 트랜잭션 안에 넣습니다.

```typescript
await prisma.$transaction(async (tx) => {
  const order = await tx.order.update({
    where: { id: orderId },
    data: { status: "PROCESSING" },
  });

  // 외부 결제 승인 — 보통 수백 ms, 상대가 느리면 수 초에서 수십 초
  const approval = await paymentGateway.approve(order.paymentKey, order.amount);

  await tx.order.update({
    where: { id: orderId },
    data: { status: "PAID", approvalId: approval.id },
  });
});
```

의도는 이해가 됩니다. 결제가 실패하면 상태 변경도 되돌리고 싶은 겁니다.
하지만 외부 호출은 DB 트랜잭션에 참여하지 않습니다. 결제사 쪽에서 승인이 끝난 뒤 우리 쪽에서 롤백이 나면, **돈은 빠져나갔는데 주문은 원래 상태**로 돌아갑니다.

원자성을 얻지 못하면서 비용만 치르는 구조입니다. 그 비용이 무엇인지부터 봅니다.

## 열린 트랜잭션이 붙잡는 것

### 행 락

첫 번째 `UPDATE`에서 잡은 배타 락은 **커밋이나 롤백 때까지** 풀리지 않습니다.
외부 호출이 3초 걸리면, 같은 주문 행을 고치려는 다른 요청은 3초를 기다립니다. 상태 조회 화면에서 `SELECT ... FOR UPDATE`를 쓰고 있었다면 그것도 기다립니다.

기다리다 못하면 `innodb_lock_wait_timeout`에 걸려 에러가 납니다. 그 사이 대기 중인 요청들은 각자 커넥션을 하나씩 쥐고 있습니다.
[커넥션 풀 고갈](/blog/db-connection-pool-exhaustion/)은 여기서 이어집니다.

인덱스를 타지 못하는 `UPDATE`였다면 락 범위는 한 행이 아닙니다. [넥스트 키 락](/blog/innodb-deadlock-gap-lock/)으로 범위가 잠기고, 기다리는 요청도 그만큼 늘어납니다.

### 커넥션

트랜잭션은 커넥션 하나에 묶입니다. 외부 호출을 기다리는 동안 그 커넥션은 아무 일도 하지 않으면서 풀에서 빠져 있습니다.
풀 크기가 20이고 외부 호출이 평소 200ms에서 5초로 느려지면, 같은 처리량을 유지하는 데 필요한 커넥션 수가 25배가 됩니다.

외부 서비스 하나의 지연이 **우리 DB 커넥션 고갈**로 번역되는 셈입니다. 상대가 느려졌을 뿐인데 그 API와 상관없는 화면까지 같이 멈춥니다.

### undo와 purge

눈에 덜 띄지만 오래가는 비용입니다.

InnoDB는 MVCC를 위해 행의 이전 버전을 undo 로그에 남깁니다. 다른 트랜잭션이 커밋한 뒤에도, **그 이전 버전을 볼 수 있는 읽기 뷰가 하나라도 열려 있으면** purge 스레드는 그 버전을 치우지 못합니다.
쌓인 양은 `SHOW ENGINE INNODB STATUS`의 `History list length`로 드러납니다.

```sql
SHOW ENGINE INNODB STATUS\G
-- TRANSACTIONS 절:
-- History list length 1234567   <- 계속 오르기만 하면 purge가 막혀 있는 것
```

치우지 못한 버전이 늘면 자주 갱신되는 행을 읽을 때마다 버전 체인을 더 길게 거슬러 올라가야 합니다.
**쿼리 자체는 그대로인데 조회가 조금씩 느려지는** 현상이 여기서 나옵니다. 문제의 트랜잭션이 끝난 뒤에도 purge가 밀린 양을 소화할 때까지 한동안 이어집니다.

> 읽기 뷰가 언제 생기는지는 격리 수준에 따라 다릅니다. 기본값인 REPEATABLE READ에서는 트랜잭션 안의 **첫 일관 읽기(일반 SELECT)** 시점에 생겨 트랜잭션 끝까지 유지됩니다. READ COMMITTED에서는 문장마다 새로 만들기 때문에, 쿼리 사이에 멈춰 있는 트랜잭션이 purge를 막는 정도는 훨씬 덜합니다. 대신 행 락은 격리 수준과 상관없이 커밋까지 유지됩니다.

배치에서 "읽기만 하니까 괜찮다"며 REPEATABLE READ 트랜잭션 안에서 몇 분짜리 집계를 돌리는 것도 같은 효과를 냅니다. 락은 안 잡아도 purge의 하한선을 붙잡습니다.

### 메타데이터 락

트랜잭션이 한 번이라도 건드린 테이블에는 메타데이터 락이 트랜잭션 끝까지 남습니다.
이 상태에서 `ALTER TABLE`이 들어오면 DDL이 기다리고, **그 뒤에 오는 모든 쿼리가 DDL 뒤에 줄을 섭니다.** 이 경로는 [온라인 스키마 변경 글](/blog/mysql-online-schema-change/)에서 자세히 다뤘습니다.

## 쿼리 없이 열려 있는 트랜잭션 찾기

`SHOW PROCESSLIST`만 보면 이런 세션은 `Sleep`으로 보입니다. 일하지 않는 커넥션처럼 보여서 지나치기 쉽습니다.
트랜잭션 쪽에서 봐야 합니다.

```sql
SELECT
  t.trx_mysql_thread_id                        AS conn_id,
  TIMESTAMPDIFF(SECOND, t.trx_started, NOW())  AS age_s,
  t.trx_state,
  t.trx_rows_locked,
  t.trx_rows_modified,
  t.trx_query                                  -- NULL 이면 지금 실행 중인 문장이 없다
FROM information_schema.innodb_trx t
ORDER BY t.trx_started
LIMIT 10;
```

`age_s`는 큰데 `trx_query`가 `NULL`인 행이 핵심입니다. **트랜잭션은 열려 있는데 아무 쿼리도 돌고 있지 않다**는 뜻이고, 애플리케이션이 쿼리 사이에서 뭔가를 기다리고 있다는 신호입니다.

어떤 코드인지 추적하려면 그 커넥션이 마지막으로 실행한 문장을 봅니다. `performance_schema`가 켜져 있다면 스레드별 현재(또는 직전) 문장을 확인할 수 있습니다.

```sql
SELECT
  t.trx_mysql_thread_id                        AS conn_id,
  TIMESTAMPDIFF(SECOND, t.trx_started, NOW())  AS age_s,
  th.PROCESSLIST_USER,
  th.PROCESSLIST_HOST,
  s.SQL_TEXT                                   AS last_statement
FROM information_schema.innodb_trx t
JOIN performance_schema.threads th
  ON th.PROCESSLIST_ID = t.trx_mysql_thread_id
LEFT JOIN performance_schema.events_statements_current s
  ON s.THREAD_ID = th.THREAD_ID
WHERE t.trx_query IS NULL
ORDER BY t.trx_started;
```

마지막 문장이 `UPDATE orders SET status = 'PROCESSING' ...`라면 바로 위 예시 코드를 찾아가면 됩니다.
[구조화 로그에 상관관계 ID](/blog/structured-logging-correlation-id/)를 남기고 있다면 SQL 주석에 그 ID를 붙여두는 것도 추적을 쉽게 합니다.

{% comment %} TODO: 실제로 이런 트랜잭션을 찾았던 사례가 있다면, 어떤 지표에서 먼저 이상을 봤는지 적어주세요 {% endcomment %}

### 상시 감시

장애 때만 찾지 말고, **가장 오래된 트랜잭션의 나이**를 주기적으로 수집해 두면 좋습니다.

```sql
SELECT COALESCE(MAX(TIMESTAMPDIFF(SECOND, trx_started, NOW())), 0) AS oldest_trx_age_s
FROM information_schema.innodb_trx;
```

이 값과 History list length 두 가지면 충분합니다. 평소 분포를 보고 임계값을 정하되, 웹 요청 경로라면 수 초를 넘는 트랜잭션은 그 자체로 조사 대상입니다.

> PostgreSQL에는 `idle_in_transaction_session_timeout`처럼 쿼리 없이 열려 있는 트랜잭션을 서버가 끊는 설정이 있습니다. MySQL 커뮤니티 버전에는 같은 역할의 설정이 기본으로 있지 않으므로 애플리케이션과 감시 쪽에서 막아야 합니다. 사용하는 배포판(MariaDB, Percona Server 등)이나 관리형 서비스에는 유사한 옵션이 있을 수 있으니 해당 문서를 확인하세요.

## 트랜잭션이 의도보다 길어지는 자리

외부 API 호출처럼 눈에 띄는 경우 말고도, 코드상으로는 짧아 보이는데 실제로는 길어지는 자리가 있습니다.

### 콜백 안의 모든 await

`$transaction(async (tx) => { ... })` 콜백 안에 있는 `await`는 전부 트랜잭션 시간입니다.
S3 업로드, 이미지 리사이즈, LLM 호출, 이메일 발송, 다른 마이크로서비스 호출이 섞여 들어가기 쉽습니다. 처음엔 없다가 기능이 붙으면서 들어옵니다.

Prisma의 대화형 트랜잭션은 `maxWait`(커넥션을 얻기까지 기다리는 시간)와 `timeout`(트랜잭션 전체 허용 시간) 옵션을 받고, 기본값이 짧게 잡혀 있습니다.
그래서 외부 호출이 느려지면 트랜잭션 타임아웃 에러로 드러나는데, 이때 **타임아웃을 늘리는 건 증상만 덮는 대응**입니다.

```typescript
// 이렇게 고치고 싶어지지만, 락과 커넥션을 붙잡는 시간을 늘릴 뿐이다
await prisma.$transaction(async (tx) => { /* ... */ }, { timeout: 30_000 });
```

> Prisma 트랜잭션 옵션의 기본값과 동작은 버전에 따라 바뀔 수 있습니다. 사용하는 버전의 공식 문서에서 `maxWait`, `timeout`, `isolationLevel`을 확인하세요.

### 트랜잭션 밖 클라이언트를 섞어 쓸 때

콜백 안에서 `tx` 대신 실수로 바깥 `prisma`를 쓰면, 그 쿼리는 **다른 커넥션에서 트랜잭션 밖으로** 나갑니다.

```typescript
await prisma.$transaction(async (tx) => {
  await tx.order.update({ where: { id }, data: { status: "PROCESSING" } });

  // tx가 아니라 prisma — 다른 커넥션이고, 위에서 잠근 행을 기다린다
  const latest = await prisma.order.findUnique({ where: { id } });
  // 일반 SELECT라면 아직 커밋 안 된 PROCESSING을 못 보고, FOR UPDATE였다면 자기 자신을 기다린다
});
```

일반 조회라면 자기 변경이 안 보이는 정도로 끝나지만, 락을 거는 조회나 같은 행 갱신이라면 **자기 트랜잭션이 잡은 락을 자기가 기다리는** 상태가 됩니다.
트랜잭션 타임아웃이나 락 대기 타임아웃 중 먼저 오는 쪽이 끊을 때까지 멈춥니다. 리포지터리 함수가 클라이언트를 인자로 받지 않고 전역 `prisma`를 직접 쓰고 있으면 이 실수가 구조적으로 생깁니다.

### 수동 트랜잭션의 해제 누락

드라이버로 직접 트랜잭션을 다룰 때는 에러 경로에서 커넥션이 트랜잭션을 연 채로 남는 것이 가장 흔한 사고입니다.
한 곳에서만 트랜잭션을 열도록 헬퍼로 묶어둡니다.

```typescript
import mysql from "mysql2/promise";

const pool = mysql.createPool({ uri: process.env.DATABASE_URL, connectionLimit: 20 });

export async function withTransaction<T>(
  label: string,
  fn: (conn: mysql.PoolConnection) => Promise<T>,
): Promise<T> {
  const conn = await pool.getConnection();
  const startedAt = Date.now();
  let broken = false;

  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      broken = true; // 롤백조차 실패한 커넥션은 풀에 돌려보내지 않는다
    }
    throw err;
  } finally {
    const elapsed = Date.now() - startedAt;
    if (elapsed > 1_000) {
      logger.warn({ label, elapsedMs: elapsed }, "long transaction");
    }
    if (broken) conn.destroy();
    else conn.release();
  }
}
```

경고 로그의 임계값은 서비스에 맞게 정하면 됩니다. 중요한 건 **트랜잭션 길이를 애플리케이션이 직접 재서 남긴다**는 점입니다. DB 쪽 감시보다 어느 코드인지 훨씬 빨리 알려줍니다.

`release()`된 커넥션에 트랜잭션이 남아 있으면 다음 사용자가 그 트랜잭션 안에서 쿼리를 이어가게 됩니다. 헬퍼 밖에서 `beginTransaction()`을 직접 부르는 코드가 없도록 리뷰 기준으로 잡아두는 편이 안전합니다.

## 외부 호출을 트랜잭션 밖으로 빼기

처음 예시로 돌아갑니다. 외부 호출을 빼내면 한 트랜잭션이 **짧은 트랜잭션 두 개와 그 사이의 상태**로 바뀝니다.

```typescript
// 1) 의도를 기록한다 — 짧은 트랜잭션, PENDING일 때만 전이
const { count } = await prisma.order.updateMany({
  where: { id: orderId, status: "PENDING" },
  data: { status: "PROCESSING", processingAt: new Date() },
});
if (count === 0) throw new ConflictError("이미 처리 중이거나 처리된 주문");

const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });

// 2) 트랜잭션 밖에서 외부 호출 — 멱등키를 반드시 함께 보낸다.
//    여기서 예외가 나면 상태는 PROCESSING으로 남고, 대사 작업이 결과를 맞춘다.
const approval = await paymentGateway.approve(order.paymentKey, order.amount, {
  idempotencyKey: `order-${orderId}`,
});

// 3) 결과를 반영한다 — 짧은 트랜잭션, 여전히 PROCESSING일 때만
await prisma.order.updateMany({
  where: { id: orderId, status: "PROCESSING" },
  data: { status: "PAID", approvalId: approval.id },
});
```

락은 1번과 3번의 짧은 순간에만 잡힙니다. 외부 호출이 30초 걸려도 DB는 그 30초를 모릅니다.

### 대신 생기는 것

공짜는 아닙니다. 한 트랜잭션이 보장하는 척하던 것을 이제 직접 다뤄야 합니다.

- **중간 상태가 보입니다.** `PROCESSING`이 화면과 다른 API에 노출됩니다. 이 상태를 보여줄지, 이 상태에서 취소를 허용할지 정해야 합니다.
- **멈춘 `PROCESSING`이 생깁니다.** 2번 도중 프로세스가 죽으면 주문이 그 상태로 남습니다. `processingAt`이 일정 시간 지난 건을 골라 외부 쪽 상태를 조회해 맞추는 대사 작업이 필요합니다.
- **외부 호출은 재시도에 안전해야 합니다.** 대사 작업이 같은 승인을 다시 요청할 수 있으므로 [멱등키](/blog/idempotency-key-payment-api/)가 전제입니다.
- **조건부 전이가 동시성 제어를 대신합니다.** `WHERE status = 'PENDING'`이 없으면 두 요청이 동시에 2번으로 들어갑니다. [낙관적 잠금](/blog/optimistic-locking-lost-update/)과 같은 원리입니다.

외부 호출이 "DB 변경 뒤에 반드시 일어나야 하는 후속 작업"이라면 상태 전이 대신 [트랜잭셔널 아웃박스](/blog/transactional-outbox-pattern/)가 더 맞습니다. 트랜잭션 안에서는 이벤트 행만 쓰고, 호출은 별도 워커가 합니다.

| | 한 트랜잭션에 묶기 | 상태 전이로 쪼개기 | 아웃박스 |
| --- | --- | --- | --- |
| 외부 호출 중 락·커넥션 | 계속 점유 | 점유 안 함 | 점유 안 함 |
| 외부와의 원자성 | 없음 (있는 것처럼 보일 뿐) | 없음, 대사로 맞춤 | 없음, 재시도로 맞춤 |
| 응답 시점에 결과를 아는가 | 예 | 예 | 아니오 (비동기) |
| 추가로 만들 것 | 없음 | 중간 상태, 대사 작업 | 아웃박스 테이블, 워커 |

결과를 요청 안에서 바로 돌려줘야 하는 결제 승인 같은 흐름은 상태 전이가, 알림 발송이나 검색 색인처럼 늦어도 되는 후속 작업은 아웃박스가 자연스럽습니다.

### 그래도 묶어둬도 되는 경우

모든 트랜잭션을 쪼갤 필요는 없습니다. 트랜잭션 안에서 하는 일이 **DB 쿼리와 순수 계산뿐**이라면 그대로 두는 게 맞습니다. 쪼개는 순간 중간 상태와 대사 작업이라는 복잡도가 생기기 때문입니다.

판단 기준은 단순합니다. 트랜잭션 콜백 안에 **네트워크 너머로 나가는 `await`가 있는가.** 있다면 그 호출의 최악 지연이 곧 락 유지 시간이라고 보고 설계해야 합니다.

## 점검 목록

- 트랜잭션 콜백 안에 DB 외 네트워크 호출(HTTP, S3, 메일, LLM, 메시지 발행)이 없는가
- 트랜잭션 타임아웃 에러를 타임아웃 증가로만 대응하고 있지 않은가
- 리포지터리 함수가 트랜잭션 클라이언트를 인자로 받는가, 전역 클라이언트를 직접 쓰는가
- 수동 트랜잭션이 한 헬퍼를 통해서만 열리고, 에러 경로에서 롤백·해제가 보장되는가
- 가장 오래된 트랜잭션 나이와 History list length를 수집하고 있는가
- REPEATABLE READ에서 오래 도는 읽기 전용 배치가 프라이머리에 붙어 있지 않은가

{% comment %} TODO: 팀에서 실제로 트랜잭션 범위를 정리한 사례가 있다면, 어떤 기준으로 쪼갰는지 덧붙여주세요 {% endcomment %}
