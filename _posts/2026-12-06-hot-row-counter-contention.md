---
layout: post
title: "좋아요 하나 누르는데 2초가 걸린다 — 한 행에 몰리는 카운터 갱신"
date: 2026-12-06
tags: [backend, mysql, database, redis, typescript]
excerpt: "원자적 UPDATE로 갱신 분실은 막았지만, 같은 행을 고치는 요청은 그 행의 잠금 앞에서 한 줄로 섭니다. 핫 로우가 생기는 구조와 확인하는 법, 잠금 시간 줄이기, 슬롯 분할 카운터, Redis 버퍼와 멱등한 반영, 원본에서 다시 세는 보정까지."
---

`UPDATE posts SET like_count = like_count + 1 WHERE id = ?` 는 갱신 분실이 없는 올바른 쿼리입니다.
그런데 전체 공지 하나에 사람이 몰리는 순간, 이 쿼리 하나가 요청 전체를 붙잡습니다.

쿼리는 1밀리초면 끝나는데 응답은 몇 초가 걸리고, 느린 쿼리 로그에는 아무것도 없습니다.
**정확성을 위해 고른 방법이 그대로 병목이 되는** 경우입니다.

## 원자적 UPDATE는 줄을 세운다

InnoDB에서 `UPDATE`는 고치는 행에 배타 잠금을 잡고, 그 잠금은 **트랜잭션이 끝날 때까지** 풀리지 않습니다.
같은 행을 고치려는 다른 트랜잭션은 앞의 것이 커밋할 때까지 기다립니다.

```text
T1: UPDATE posts ... id = 7   잠금 획득 ── (나머지 작업) ── COMMIT
T2: UPDATE posts ... id = 7        대기 ─────────────────────▶ 획득 ── COMMIT
T3: UPDATE posts ... id = 7        대기 ───────────────────────────────────▶ ...
```

행이 서로 다르면 이 줄은 생기지 않습니다. 문제는 **쓰기가 한 행으로 수렴할 때**입니다.
전체 공지의 읽음 수, 이벤트 페이지의 참여자 수, 특정 반의 오늘 출석 집계처럼 "모두가 같은 숫자 하나를 올리는" 구조가 전형적입니다.

이 대기는 쿼리 실행 시간에 잡히지 않는 경우가 많습니다. 실행은 빠르고, 시간은 잠금을 얻기 전에 흘러가기 때문입니다.
대기가 길어지면 `innodb_lock_wait_timeout` 에 걸려 오류가 나고, 그 전에 커넥션 풀이 먼저 마릅니다.

## 정말 이 행에서 기다리는지 확인하기

추측으로 구조를 바꾸기 전에 대기가 실제로 있는지부터 봅니다.

```sql
-- 누적 행 잠금 대기 횟수와 평균 대기 시간(ms)
SHOW GLOBAL STATUS LIKE 'Innodb_row_lock%';

-- 지금 이 순간 누가 누구를 기다리는지
SELECT wait_age, locked_table, locked_index,
       waiting_query, blocking_query
  FROM sys.innodb_lock_waits;
```

`Innodb_row_lock_waits` 가 몰리는 시간대에 가파르게 오르고, `sys.innodb_lock_waits` 의 `locked_table` 이 같은 테이블·같은 인덱스로 반복된다면 핫 로우입니다.
`blocking_query` 가 비어 있다면 막고 있는 쪽은 쿼리를 이미 끝냈고 **커밋을 안 한 채 다른 일을 하는 중**이라는 뜻입니다. 다음 절이 바로 그 경우입니다.

> `sys` 스키마와 `performance_schema` 의 잠금 관련 뷰는 MySQL 버전과 설정에 따라 이름과 컬럼이 다릅니다.
> 사용하는 버전의 공식 문서에서 확인하세요.

## 첫 번째 처방 — 잠금을 쥐는 시간 줄이기

대기 시간은 "앞 트랜잭션이 잠금을 쥐고 있는 시간"의 합입니다. 구조를 바꾸기 전에 이걸 먼저 줄일 수 있습니다.

흔한 형태는 카운터를 트랜잭션 **앞쪽**에서 올리는 코드입니다.

```typescript
// 카운터 잠금을 잡은 채로 나머지 작업을 한다
await conn.beginTransaction();
await conn.query('UPDATE notices SET read_count = read_count + 1 WHERE id = ?', [noticeId]);
await conn.query('INSERT INTO notice_reads (notice_id, user_id) VALUES (?, ?)', [noticeId, userId]);
await writeActivityLog(conn, userId, noticeId);   // 이 동안에도 공지 행은 잠겨 있다
await conn.commit();
```

순서만 바꿔도 핫 로우의 잠금 구간이 짧아집니다. 경쟁이 적은 작업을 먼저 하고, 경쟁이 심한 행은 커밋 직전에 건드립니다.

```typescript
await conn.beginTransaction();
await conn.query('INSERT INTO notice_reads (notice_id, user_id) VALUES (?, ?)', [noticeId, userId]);
await writeActivityLog(conn, userId, noticeId);
await conn.query('UPDATE notices SET read_count = read_count + 1 WHERE id = ?', [noticeId]);
await conn.commit();   // 공지 행 잠금은 마지막 한순간만 잡힌다
```

트랜잭션 안에서 외부 API를 부르는 코드라면 효과가 훨씬 큽니다. 그 경우는 [트랜잭션 안에서 외부 API를 기다릴 때](/blog/long-transaction-external-call/)에 따로 정리했습니다.

이걸로 충분한 경우가 많습니다. 하지만 잠금 구간이 1밀리초가 돼도 **초당 쓰기가 그보다 많으면** 줄은 결국 생깁니다.
그때부터는 한 행에 몰리는 구조 자체를 바꿔야 합니다.

## 두 번째 처방 — 한 숫자를 여러 행으로 쪼개기

한 행이 문제라면 행을 여러 개로 나눕니다. 숫자 하나를 N개의 슬롯에 나눠 담고, 쓸 때는 아무 슬롯이나 고르고, 읽을 때는 합칩니다.

```sql
CREATE TABLE notice_read_counter (
  notice_id BIGINT UNSIGNED NOT NULL,
  slot      TINYINT UNSIGNED NOT NULL,
  cnt       BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (notice_id, slot)
);
```

```typescript
const SLOTS = 16;

export async function incrementRead(conn: PoolConnection, noticeId: number, delta = 1) {
  const slot = Math.floor(Math.random() * SLOTS);
  await conn.query(
    `INSERT INTO notice_read_counter (notice_id, slot, cnt)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE cnt = cnt + ?`,
    [noticeId, slot, delta, delta],
  );
}

export async function getReadCount(pool: Pool, noticeId: number): Promise<number> {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT COALESCE(SUM(cnt), 0) AS total FROM notice_read_counter WHERE notice_id = ?',
    [noticeId],
  );
  return Number(rows[0].total);
}
```

동시 쓰기가 16갈래로 흩어지니 한 슬롯에서 기다릴 확률이 크게 줄어듭니다. 정확성도 그대로입니다. 각 슬롯은 여전히 원자적으로 증가하고, 합은 언제나 맞습니다.

대가는 이렇습니다.

- **읽기가 비싸집니다.** 한 행 조회가 N행 합산이 됩니다. PK 범위 조회라 빠르긴 하지만, 목록 화면에서 글 50개의 숫자를 한꺼번에 띄우면 `GROUP BY` 가 붙습니다.
- **정렬이 어려워집니다.** "읽음 많은 순" 정렬에 쓸 단일 컬럼이 없습니다. 정렬이 필요하면 합계를 주기적으로 다른 컬럼에 옮겨두는 작업이 따로 필요합니다.
- **슬롯이 처음 만들어지는 순간**에는 새 키 삽입끼리 잠금이 얽혀 데드락이 날 수 있습니다. 재시도 처리를 두거나, 대상이 생길 때 슬롯을 미리 만들어 둡니다.

N은 "동시에 이 숫자를 올리는 요청 수"를 보고 정합니다. 평소엔 조용하다가 특정 대상에만 몰리는 구조라면, 그 대상에만 슬롯을 늘리는 방식도 가능합니다.

## 세 번째 처방 — 모아서 한 번에 쓰기

숫자가 **조금 늦게 맞아도 되는** 경우라면 DB 앞에서 증분을 모았다가 주기적으로 한 번에 반영할 수 있습니다.
초당 천 번의 `+1` 이 몇 초에 한 번의 `+N` 으로 바뀝니다.

Redis 해시에 증분을 쌓습니다. `HINCRBY` 는 원자적이고 행 잠금 같은 대기가 없습니다.

```typescript
import Redis from 'ioredis';
const redis = new Redis(process.env.REDIS_URL!);

const PENDING = 'read_count:pending';

export async function recordRead(noticeId: number, delta = 1) {
  await redis.hincrby(PENDING, String(noticeId), delta);
}
```

반영하는 쪽이 이 설계의 핵심입니다. 쌓이고 있는 키를 그대로 읽고 지우면, 읽은 뒤 지우기 전에 들어온 증분이 사라집니다.
그래서 먼저 키 이름을 바꿔 떼어냅니다. `RENAME` 은 원자적이라, 그 뒤에 들어오는 증분은 새 `PENDING` 키에 쌓입니다.

```typescript
import { randomUUID } from 'node:crypto';

export async function flush(pool: Pool) {
  const batchKey = `read_count:flushing:${randomUUID()}`;
  try {
    await redis.rename(PENDING, batchKey);
  } catch (err) {
    if (err instanceof Error && /no such key/i.test(err.message)) return; // 쌓인 게 없다
    throw err;
  }
  await applyBatch(pool, batchKey);
}
```

### 두 번 반영되지 않게

떼어낸 배치를 DB에 반영하고 Redis 키를 지우는 사이에 프로세스가 죽으면 어떻게 될까요.
DB에는 이미 더했는데 키는 남아 있어서, 복구할 때 **같은 증분을 한 번 더 더하게 됩니다.**

배치 ID를 DB의 같은 트랜잭션 안에 기록하면 이 문제가 사라집니다. 이미 반영한 배치는 PK 충돌로 알아챌 수 있습니다.

```sql
CREATE TABLE applied_counter_batches (
  batch_key  VARCHAR(100) NOT NULL PRIMARY KEY,
  applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);
```

```typescript
async function applyBatch(pool: Pool, batchKey: string) {
  const deltas = await redis.hgetall(batchKey);
  const entries = Object.entries(deltas)
    .map(([id, d]) => [Number(id), Number(d)] as const)
    .filter(([, d]) => d !== 0)
    .sort(([a], [b]) => a - b);          // 항상 같은 순서로 잠근다

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    try {
      await conn.query('INSERT INTO applied_counter_batches (batch_key) VALUES (?)', [batchKey]);
    } catch (err: any) {
      if (err.code !== 'ER_DUP_ENTRY') throw err;
      await conn.rollback();             // 이미 반영된 배치. 키만 치우면 된다
      await redis.del(batchKey);
      return;
    }
    for (const [id, d] of entries) {
      await conn.query('UPDATE notices SET read_count = read_count + ? WHERE id = ?', [d, id]);
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;                           // 키가 남아 있으니 다음 복구 때 다시 시도된다
  } finally {
    conn.release();
  }
  await redis.del(batchKey);
}

// 시작할 때와 주기적으로: 반영하다 멈춘 배치를 마저 처리한다
export async function recoverStaleBatches(pool: Pool) {
  const stream = redis.scanStream({ match: 'read_count:flushing:*', count: 100 });
  for await (const keys of stream) {
    for (const key of keys as string[]) await applyBatch(pool, key);
  }
}
```

반영기는 한 번에 하나만 돌게 합니다. 여러 인스턴스가 동시에 같은 배치를 집으면 PK 충돌로 정확성은 지켜지지만, 쓸데없는 경합이 생깁니다.

### 이 방식이 포기하는 것

- **Redis가 데이터를 잃으면 그만큼 숫자도 잃습니다.** 아직 반영되지 않은 증분은 Redis 안에만 있습니다. 영속성 설정과 장애 조치 방식에 따라 잃는 폭이 달라집니다.
- **방금 누른 사람에게 숫자가 안 바뀌어 보입니다.** 화면에 DB 값과 대기 중인 증분을 더해 보여주거나, 클라이언트에서 낙관적으로 올려 보여주는 처리가 필요합니다.
- **움직이는 부품이 늘어납니다.** 반영 주기, 복구 작업, 배치 기록 테이블 정리까지 관리 대상입니다.

애플리케이션 메모리에 모았다가 반영하는 더 간단한 변형도 있습니다. 대신 배포나 크래시 때마다 모아둔 것을 잃으니, 그 손실을 감수할 수 있는 숫자에만 씁니다.

## 숫자를 원본에서 다시 셀 수 있는가

앞의 세 처방은 모두 카운터를 **원본과 따로 관리하는 파생 데이터**로 다룹니다.
그렇다면 원본이 있는지가 중요합니다.

"누가 읽었는지"를 `notice_reads` 에 `(notice_id, user_id)` 유일 제약으로 남기고 있다면, 카운터가 어떻게 어긋나든 원본에서 다시 셀 수 있습니다.
같은 사람이 두 번 눌러 두 번 올라가는 문제도 이 제약이 막습니다. 삽입이 성공했을 때만 카운터를 올리면 됩니다.

```typescript
try {
  await conn.query('INSERT INTO notice_reads (notice_id, user_id) VALUES (?, ?)', [noticeId, userId]);
} catch (err: any) {
  if (err.code === 'ER_DUP_ENTRY') return;   // 이미 읽음 처리됨. 카운터도 건드리지 않는다
  throw err;
}
await recordRead(noticeId, 1);
```

주기적인 보정 작업은 원본을 다시 세서 카운터를 덮어씁니다.

```sql
UPDATE notices n
  JOIN (SELECT notice_id, COUNT(*) AS c
          FROM notice_reads
         WHERE notice_id IN (?)
         GROUP BY notice_id) r ON r.notice_id = n.id
   SET n.read_count = r.c;
```

> 버퍼 방식과 보정을 같이 쓸 때는 순서를 조심해야 합니다.
> 보정이 센 숫자에는 이미 원본에 들어갔지만 아직 반영 대기 중인 증분이 포함돼 있어서, 그 뒤에 버퍼가 반영되면 **이중으로 더해집니다.**
> 보정 대상은 대기 중인 증분이 없는 대상으로 한정하거나, 보정 직전에 해당 대상의 버퍼를 먼저 비우는 순서를 정해두세요.

원본이 없는 숫자, 예컨대 로그인하지 않은 사용자의 조회수 같은 건 다시 셀 방법이 없습니다.
그런 숫자는 처음부터 근사치로 받아들이고 버퍼 방식의 손실을 감수하는 편이 현실적입니다.

## 어떤 걸 고를까

| | 잠금 구간 줄이기 | 슬롯 분할 | 버퍼 후 일괄 반영 |
| --- | --- | --- | --- |
| 구조 변경 | 코드 순서만 | 테이블 추가, 읽기 쿼리 변경 | Redis, 반영기, 복구 작업 |
| 정확성 | 즉시 정확 | 즉시 정확 | 반영 주기만큼 늦음, 유실 가능 |
| 읽기 비용 | 그대로 | N행 합산 | 그대로 (화면 보정 시 Redis 조회 추가) |
| 정렬 | 그대로 | 별도 컬럼 필요 | 그대로 |
| 버티는 쓰기량 | 잠금 구간에 반비례 | 대략 N배 | DB 쓰기가 반영 주기로 묶임 |

순서는 대개 왼쪽에서 오른쪽입니다. 먼저 `sys.innodb_lock_waits` 로 대기가 실제로 그 행에 있는지 확인하고, 잠금 구간부터 줄여봅니다.
그래도 남는다면 숫자가 **즉시 정확해야 하는지**가 다음 갈림길입니다. 정확해야 하면 슬롯 분할, 늦어도 되면 버퍼입니다.

어느 쪽이든 카운터를 원본에서 다시 셀 수 있게 만들어 두는 것이 가장 든든한 안전장치입니다. 숫자가 틀렸을 때 고칠 수단이 있으면, 빠르게 세는 방법은 마음 편하게 고를 수 있습니다.
