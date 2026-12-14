---
layout: post
title: "9시로 예약한 알림이 늦게 나가고, 가끔은 두 번 나간다 — 예약 작업을 저장하고 꺼내는 방법"
date: 2026-12-15
tags: [backend, mysql, redis, aws, typescript]
excerpt: "'내일 아침 9시에 보내기' 같은 예약 작업을 setTimeout이나 서버 cron으로 처리하면 재시작에 사라지고 대수만큼 중복됩니다. DB 테이블과 FOR UPDATE SKIP LOCKED로 꺼내는 기본형, 리스 만료와 취소 경쟁, 너무 늦은 작업을 버리는 기준, 그리고 Redis ZSET·SQS 지연·EventBridge Scheduler와의 트레이드오프까지."
---

"내일 오전 9시에 보내기" 버튼은 화면에서는 체크박스 하나지만, 서버에는 **미래의 어느 시점에 정확히 한 번 일어나야 하는 일**이 생깁니다.
그 사이에 배포가 있고, 서버가 두 대로 늘고, 사용자는 마음을 바꿔 취소합니다.

처음 만든 구현이 대개 이 중 하나에서 깨집니다. 늦게 나가거나, 안 나가거나, 두 번 나갑니다.

## 메모리에 걸어둔 타이머는 왜 안 되는가

가장 먼저 떠오르는 방법은 예약 시점까지 남은 시간을 재서 타이머를 거는 것입니다.

```typescript
// 하지 말 것
app.post('/notices/:id/schedule', async (req, res) => {
  const delay = new Date(req.body.sendAt).getTime() - Date.now();
  setTimeout(() => sendNotice(req.params.id), delay);
  res.status(202).end();
});
```

문제는 타이머가 **프로세스 메모리에만** 있다는 점입니다. 배포로 컨테이너가 바뀌면 걸어둔 예약이 전부 사라지고, 아무 에러도 남지 않습니다.
덤으로 Node.js의 `setTimeout` 은 약 24.8일(2^31-1 밀리초)을 넘는 지연을 받으면 경고를 내고 1ms로 바꿔 **즉시 실행**합니다.

서버 안에서 1분마다 도는 cron으로 "지금 보낼 것"을 찾는 방식은 재시작 문제는 피하지만, 서버가 두 대가 되는 순간 **같은 예약을 두 대가 동시에 찾아서** 보냅니다.

결국 예약은 프로세스 밖, 공유된 저장소에 있어야 하고, 여러 워커가 그걸 **겹치지 않게 나눠 가져가는** 장치가 필요합니다.

## 기본형: 테이블에 저장하고 SKIP LOCKED로 꺼내기

이미 MySQL을 쓰고 있다면 가장 단순한 출발점은 테이블 하나입니다.

```sql
CREATE TABLE scheduled_jobs (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  kind          VARCHAR(50)  NOT NULL,          -- 'notice.send' 등
  payload       JSON         NOT NULL,
  run_at        DATETIME(3)  NOT NULL,          -- UTC
  expires_at    DATETIME(3)  NULL,              -- 이 시각이 지나면 보내지 않는다
  status        ENUM('pending','running','done','failed','canceled','expired')
                NOT NULL DEFAULT 'pending',
  locked_by     VARCHAR(64)  NULL,
  locked_until  DATETIME(3)  NULL,
  attempts      INT          NOT NULL DEFAULT 0,
  last_error    TEXT         NULL,
  created_at    DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_due (status, run_at),
  KEY idx_lease (status, locked_until)
);
```

`run_at` 은 UTC로 저장합니다. "매일 오전 9시"처럼 현지 시각 기준의 반복 규칙은 다음 실행 시각을 계산할 때만 타임존을 쓰고, 테이블에는 계산된 절대 시각을 넣습니다.
이 경계에서 생기는 사고는 [타임존 글](/blog/timezone-datetime-day-boundary/)과 [반복 일정 글](/blog/recurring-schedule-rrule-exceptions/)에 따로 정리해 두었습니다.

### 꺼내기: 잠긴 행은 건너뛴다

여러 워커가 동시에 "지금 보낼 것"을 조회하면 같은 행을 집습니다. `FOR UPDATE` 만 쓰면 한 워커가 잡은 행을 다른 워커가 기다리느라 줄을 섭니다.
MySQL 8.0부터 쓸 수 있는 `SKIP LOCKED` 는 **이미 다른 트랜잭션이 잠근 행을 기다리지 않고 건너뜁니다.** 워커마다 서로 다른 행을 가져가게 됩니다.

```typescript
import type { Pool, RowDataPacket } from 'mysql2/promise';

const LEASE_SECONDS = 300;

export async function claimDueJobs(pool: Pool, workerId: string, limit = 50) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [rows] = await conn.query<RowDataPacket[]>(
      `SELECT id FROM scheduled_jobs
        WHERE status = 'pending' AND run_at <= UTC_TIMESTAMP(3)
        ORDER BY run_at
        LIMIT ?
        FOR UPDATE SKIP LOCKED`,
      [limit],
    );
    if (rows.length === 0) {
      await conn.commit();
      return [];
    }

    const ids = rows.map((r) => r.id as number);
    await conn.query(
      `UPDATE scheduled_jobs
          SET status = 'running',
              locked_by = ?,
              locked_until = UTC_TIMESTAMP(3) + INTERVAL ? SECOND,
              attempts = attempts + 1
        WHERE id IN (?)`,
      [workerId, LEASE_SECONDS, ids],
    );
    await conn.commit();
    return ids;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}
```

핵심은 **잠금을 쥐고 있는 시간이 짧다**는 것입니다. 트랜잭션 안에서는 상태를 `running` 으로 바꾸기만 하고 바로 커밋합니다.
실제 발송(외부 API 호출)은 트랜잭션 밖에서 합니다. 발송까지 트랜잭션 안에 넣으면 [외부 호출을 기다리는 긴 트랜잭션](/blog/long-transaction-external-call/)이 되어 DB 전체가 무거워집니다.

> `NOW()` 는 세션 타임존을 따릅니다. `run_at` 을 UTC로 저장했다면 비교도 `UTC_TIMESTAMP()` 로 하거나, 커넥션의 `time_zone` 을 `+00:00` 으로 고정하세요. 둘이 어긋나면 모든 예약이 9시간씩 밀립니다.

### 리스가 만료된 작업을 되살리기

`running` 으로 바꾼 직후 워커가 죽으면 그 행은 영원히 `running` 에 머뭅니다. 그래서 상태와 함께 `locked_until` 이라는 **리스(lease)**를 둡니다.
리스가 지난 행은 주기적으로 `pending` 으로 돌려놓습니다.

```sql
UPDATE scheduled_jobs
   SET status = 'pending', locked_by = NULL, locked_until = NULL
 WHERE status = 'running'
   AND locked_until < UTC_TIMESTAMP(3)
   AND attempts < 5;

UPDATE scheduled_jobs
   SET status = 'failed', last_error = 'lease expired too many times'
 WHERE status = 'running'
   AND locked_until < UTC_TIMESTAMP(3)
   AND attempts >= 5;
```

여기서 **중복 발송의 문이 열립니다.** 워커가 죽은 게 아니라 단지 느렸다면, 리스가 만료된 뒤 다른 워커가 같은 작업을 집고 둘 다 보냅니다.
[분산 락 글](/blog/distributed-lock-fencing/)에서 다룬 것과 같은 구조라, 리스만으로는 "정확히 한 번"을 보장할 수 없습니다.

그래서 완료 처리는 **내가 아직 주인일 때만** 성공하게 하고, 발송 자체는 멱등하게 만듭니다.

```typescript
export async function runJob(pool: Pool, workerId: string, id: number) {
  const job = await loadJob(pool, id);

  // 너무 늦었으면 보내지 않는다 (아래 '늦은 작업' 참고)
  if (job.expires_at && job.expires_at < new Date()) {
    await finish(pool, workerId, id, 'expired');
    return;
  }

  try {
    // 작업 ID를 멱등키로 넘겨, 같은 작업이 두 번 실행돼도 한 번만 나가게 한다
    await sendNotice(job.payload, { idempotencyKey: `scheduled-job:${id}` });
    await finish(pool, workerId, id, 'done');
  } catch (err) {
    await release(pool, workerId, id, err); // pending으로 돌리고 run_at을 뒤로 민다
  }
}

async function finish(pool: Pool, workerId: string, id: number, status: string) {
  const [res] = await pool.query(
    `UPDATE scheduled_jobs
        SET status = ?, locked_by = NULL, locked_until = NULL
      WHERE id = ? AND status = 'running' AND locked_by = ?`,
    [status, id, workerId],
  );
  // affectedRows가 0이면 리스를 잃은 것. 다른 워커가 처리 중이다
  return (res as { affectedRows: number }).affectedRows === 1;
}
```

발송 대상이 멱등키를 받지 않는 외부 서비스라면, 우리 쪽에 "이 작업으로 보낸 기록" 테이블을 두고 유니크 키로 막는 수밖에 없습니다. 방식은 [멱등키 글](/blog/idempotency-key-payment-api/)과 같습니다.

### 취소와 실행이 부딪힐 때

사용자가 8시 59분 59초에 취소를 누르는 경우입니다. 이미 워커가 집어간 뒤라면 취소는 늦었습니다.
취소도 조건부 갱신으로 만들면, 그 사실을 사용자에게 정직하게 돌려줄 수 있습니다.

```typescript
export async function cancelJob(pool: Pool, id: number): Promise<'canceled' | 'too_late'> {
  const [res] = await pool.query(
    `UPDATE scheduled_jobs SET status = 'canceled'
      WHERE id = ? AND status = 'pending'`,
    [id],
  );
  return (res as { affectedRows: number }).affectedRows === 1 ? 'canceled' : 'too_late';
}
```

`too_late` 를 받으면 화면에는 "이미 발송이 시작되어 취소할 수 없습니다"를 띄웁니다. 취소 버튼이 항상 성공한다고 말하는 것보다 이쪽이 낫습니다.
예약 내용 수정도 같은 원리입니다. `status = 'pending'` 조건을 걸고 고치거나, 기존 작업을 취소하고 새 작업을 만듭니다.

## 늦은 작업은 보낼 것인가

장애나 배포 지연으로 워커가 한 시간 멈췄다가 돌아오면, 그동안 밀린 작업이 한꺼번에 `run_at <= now` 에 걸립니다.
"오전 9시 등원 안내"가 오후 2시에 나가는 게 맞을까요? 대부분은 안 보내는 편이 낫고, "월말 정산 리포트"라면 늦게라도 보내야 합니다.

이건 기술이 아니라 **작업 종류마다 정해야 하는 정책**입니다. 그래서 테이블에 `expires_at` 을 두고, 예약을 만드는 쪽이 정하게 합니다.

| 작업 성격 | 늦었을 때 | `expires_at` 예시 |
| --- | --- | --- |
| 특정 시각에 의미가 있는 안내 | 버린다 | `run_at + 30분` |
| 언젠가 반드시 전달돼야 하는 것 | 늦게라도 보낸다 | `NULL` |
| 다음 회차가 곧 오는 반복 작업 | 이번 회차는 건너뛴다 | 다음 회차 `run_at` |

버린 작업은 `expired` 로 남겨서, 나중에 "왜 안 왔냐"는 문의가 오면 이유를 보여줄 수 있게 합니다.

## 9시 정각에 몰리는 문제

사람이 고르는 예약 시각은 고르게 퍼지지 않습니다. 정각, 30분, 그리고 특히 아침 시간대에 몰립니다.
워커가 한 번에 50건씩 꺼내 순서대로 보낸다면, 9시에 걸린 수천 건 중 마지막 건은 몇 분 뒤에 나갑니다.

선택지는 몇 가지입니다.

- **워커 수를 늘린다.** `SKIP LOCKED` 덕분에 워커는 서로 부딪히지 않고 늘어납니다. 대신 발송 대상 서비스의 속도 제한에 먼저 닿을 수 있습니다.
- **조금 일찍 집는다.** `run_at <= UTC_TIMESTAMP(3) + INTERVAL 30 SECOND` 처럼 앞당겨 꺼내고, 워커 안에서 정확한 시각까지 기다렸다 보냅니다. 폴링 간격만큼의 지연을 줄이는 데 효과가 있습니다.
- **"9시"의 의미를 정의한다.** 9시 정각에 모두가 받아야 하는지, 9시대 안에만 나가면 되는지. 후자라면 일부러 퍼뜨리는 편이 발송 서비스에도 덜 무리입니다.

한 기관이 대량 예약을 걸어 다른 기관의 예약이 밀리는 문제는 [워커 큐 공정 분배 글](/blog/worker-queue-fairness-tenant-isolation/)과 같은 이야기입니다.

### 폴링 간격과 테이블 관리

폴링 간격은 지연과 DB 부하 사이의 선택입니다. `(status, run_at)` 인덱스가 있으면 꺼낼 게 없는 빈 조회는 가볍기 때문에, 몇 초 간격도 대개 부담이 크지 않습니다.
다만 `done` 행이 끝없이 쌓이면 테이블과 인덱스가 같이 커집니다. 완료된 작업은 보존 기간을 정해 지우거나 옮깁니다. 방법은 [대량 삭제와 보관 글](/blog/mysql-bulk-delete-partition-retention/)에 있습니다.

{% comment %} TODO: 실제 서비스에서 예약 기능을 어떻게 구현했는지(또는 구현할 계획인지), 폴링 간격과 워커 구성을 적어주세요 {% endcomment %}

## 다른 저장소와 비교하기

테이블 방식이 유일한 답은 아닙니다. 각각이 무엇을 잘하고 무엇을 떠넘기는지 보면 고르기가 쉬워집니다.

### Redis Sorted Set

점수(score)에 실행 시각을 넣은 Sorted Set은 "시각이 지난 것부터 꺼내기"에 잘 맞습니다. 꺼내는 동작은 여러 워커가 겹치지 않도록 Lua 스크립트로 원자적으로 묶습니다.

```typescript
import Redis from 'ioredis';

const redis = new Redis(process.env.REDIS_URL!);

// 시각이 지난 작업을 꺼내면서 처리 중 집합으로 옮긴다 (리스 만료 시각을 점수로)
const CLAIM = `
local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, ARGV[2])
for _, id in ipairs(due) do
  redis.call('ZREM', KEYS[1], id)
  redis.call('ZADD', KEYS[2], ARGV[3], id)
end
return due
`;

export async function schedule(id: string, runAt: Date) {
  await redis.zadd('jobs:scheduled', runAt.getTime(), id);
}

export async function claim(limit = 50, leaseMs = 300_000): Promise<string[]> {
  const now = Date.now();
  return (await redis.eval(
    CLAIM, 2, 'jobs:scheduled', 'jobs:running',
    now, limit, now + leaseMs,
  )) as string[];
}

export async function cancel(id: string) {
  // 1이면 취소 성공, 0이면 이미 꺼내졌다
  return (await redis.zrem('jobs:scheduled', id)) === 1;
}
```

꺼내기는 빠르고 DB를 건드리지 않습니다. 대신 Redis를 **유실되면 안 되는 데이터의 저장소**로 쓰게 됩니다.
영속성 설정과 축출 정책을 그에 맞게 잡아야 하고, 캐시와 같은 인스턴스를 쓰면 [메모리가 찰 때 예약이 축출될 수 있습니다](/blog/redis-maxmemory-eviction-policy/).
작업 내용(payload)은 보통 DB에 두고 Redis에는 ID만 넣는데, 그러면 두 저장소를 맞추는 문제가 새로 생깁니다.

> `ZRANGEBYSCORE` 는 Redis 6.2부터 `ZRANGE ... BYSCORE` 형태로 대체가 권장됩니다. 쓰는 버전에서 어느 쪽이 맞는지 [Redis 명령 문서](https://redis.io/docs/latest/commands/zrange/)를 확인하세요.

### SQS 지연 메시지

SQS는 메시지를 보낼 때 지연(`DelaySeconds`)을 걸 수 있지만 **상한이 15분**입니다. 내일 아침 예약을 직접 담을 수 없습니다.
게다가 한번 보낸 메시지를 꺼내기 전에 취소하는 API가 없어서, 취소는 소비하는 쪽에서 "이 작업이 아직 유효한가"를 DB로 확인하는 식으로 처리해야 합니다.

그래서 SQS는 단독보다 **테이블 방식과 섞을 때** 쓸모가 있습니다.
진실은 테이블에 두고, 폴러가 "15분 안에 실행될 작업"을 찾아 남은 시간만큼 지연을 걸어 큐에 넣습니다. 폴링은 몇 분 간격으로 느슨하게 돌려도 실행 시각은 초 단위로 맞출 수 있습니다.
소비 쪽에서 받는 중복과 가시성 타임아웃 문제는 [SQS 소비자 글](/blog/sqs-consumer-visibility-timeout-dlq/)에 정리해 두었습니다.

> SQS의 지연 상한과 FIFO 큐에서의 메시지별 지연 지원 여부는 [SQS 지연 큐 문서](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-delay-queues.html)에서 확인하세요.

### EventBridge Scheduler

AWS EventBridge Scheduler는 특정 시각에 한 번 실행되는 일회성 일정을 만들 수 있고, 대상으로 SQS나 Lambda 등을 지정합니다.
예약 하나가 일정 하나가 되는 구조라, 시각 관리와 재시도를 AWS에 맡길 수 있습니다. 취소는 일정을 지우면 됩니다.

대신 일정 수, 생성 속도 같은 계정 단위 할당량이 있고, 예약 목록 조회나 "이 기관의 예약 전부 취소" 같은 질의는 결국 우리 DB에 따로 기록해야 합니다.
실행이 끝난 일정을 자동으로 지울지 등 세부 동작은 [EventBridge Scheduler 문서](https://docs.aws.amazon.com/scheduler/latest/UserGuide/schedule-types.html)에서 확인하세요.

### 정리하면

| | DB 테이블 + SKIP LOCKED | Redis ZSET | SQS 지연 | EventBridge Scheduler |
| --- | --- | --- | --- | --- |
| 먼 미래 예약 | 가능 | 가능 | 15분까지 | 가능 |
| 취소·수정 | 조건부 UPDATE | ZREM | 소비 시 확인 | 일정 삭제 |
| 내구성 | DB와 같음 | 설정에 달림 | 높음 | 높음 |
| 실행 시각 정밀도 | 폴링 간격 | 폴링 간격 | 초 단위 | 문서 확인 |
| 목록·통계 조회 | SQL 그대로 | 별도 저장 필요 | 불가 | 별도 저장 필요 |
| 추가 인프라 | 없음 | Redis | SQS | Scheduler + 권한 |

예약 건수가 아주 많지 않고 이미 RDB가 있다면 테이블 방식에서 시작하는 편이 무난합니다. 취소·수정·조회가 전부 SQL로 되고, 장애 때 무슨 일이 있었는지 행을 보면 알 수 있습니다.
폴링 부하나 정밀도가 문제가 되면 그때 SQS 지연을 앞에 붙이는 식으로 넓혀가면 됩니다.

## 정리

- 예약은 프로세스 메모리가 아니라 공유 저장소에 둔다. `setTimeout` 은 재시작에 사라지고, 서버 안 cron은 대수만큼 중복된다.
- MySQL 8.0 이상이면 `FOR UPDATE SKIP LOCKED` 로 워커끼리 겹치지 않게 꺼낸다. 트랜잭션은 상태 변경까지만, 발송은 밖에서.
- 리스로 죽은 워커의 작업을 되살리되, 리스만으로는 중복을 막지 못한다. 완료는 주인일 때만, 발송은 작업 ID를 멱등키로.
- 취소는 `status = 'pending'` 조건부 갱신으로 하고, 늦었으면 늦었다고 돌려준다.
- 너무 늦은 작업을 보낼지는 작업마다 다르다. `expires_at` 으로 정책을 데이터에 남긴다.
- 9시 정각 쏠림은 워커 수, 조기 수령, "정각"의 정의 중에서 고른다.
