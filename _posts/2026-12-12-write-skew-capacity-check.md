---
layout: post
title: "정원 20명인 반에 21명이 들어갔다 — 세어보고 넣는 검사와 쓰기 왜곡"
date: 2026-12-12
tags: [backend, mysql, database, typescript, sql]
excerpt: "COUNT로 확인하고 INSERT하는 정원 검사가 트랜잭션 안에서도 깨지는 이유, 서로 다른 행을 쓰는 경쟁이라 낙관적 잠금과 유니크 키로 막히지 않는 쓰기 왜곡의 구조, 범위 잠금·부모 행 잠금·카운터 조건부 갱신 세 가지 해법과 각각의 데드락·핫로우 비용, 재시도와 동시성 테스트까지."
---

등록 API는 먼저 현재 인원을 세고, 정원보다 적을 때만 행을 넣습니다. 트랜잭션으로도 감쌌습니다.
그런데 정원 20명인 반의 명단에 21명이 있습니다.

로그를 보면 두 요청이 같은 순간에 "현재 19명"을 읽었습니다. 둘 다 맞게 판단했고, 둘 다 자기 행 하나만 넣었습니다.
어느 쪽도 상대가 쓴 행을 건드리지 않았기 때문에 DB는 아무것도 막지 않았습니다.

## 트랜잭션으로 감쌌는데 왜 깨지는가

문제의 코드는 대개 이런 모양입니다.

```typescript
async function enroll(pool: Pool, classId: number, childId: number) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [[cls]] = await conn.query<RowDataPacket[]>(
      'SELECT capacity FROM classes WHERE id = ?', [classId],
    );
    const [[{ cnt }]] = await conn.query<RowDataPacket[]>(
      "SELECT COUNT(*) AS cnt FROM enrollments WHERE class_id = ? AND status = 'active'",
      [classId],
    );
    if (cnt >= cls.capacity) throw new ClassFullError(classId);

    await conn.query(
      "INSERT INTO enrollments (class_id, child_id, status) VALUES (?, ?, 'active')",
      [classId, childId],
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

InnoDB의 기본 격리 수준은 REPEATABLE READ입니다. 여기서 일반 `SELECT` 는 **잠금 없이 스냅샷을 읽는** 일관된 읽기입니다.
두 트랜잭션이 동시에 들어오면 둘 다 같은 스냅샷에서 19를 세고, 어느 쪽도 상대를 기다리지 않습니다.

```text
A: BEGIN
B: BEGIN
A: SELECT COUNT(*) → 19         (잠금 없음)
B: SELECT COUNT(*) → 19         (잠금 없음)
A: INSERT (child 101) → 성공
B: INSERT (child 102) → 성공     (A의 행과 키가 다르다)
A: COMMIT
B: COMMIT                        → 21명
```

트랜잭션이 보장하는 건 "내 작업이 전부 되거나 전부 안 되거나"입니다. **내가 읽은 값이 커밋 시점까지 참이라는 것**은 기본 격리 수준에서 보장하지 않습니다.

## 갱신 분실과 무엇이 다른가

[갱신 분실과 낙관적 잠금](/blog/optimistic-locking-lost-update/)에서 다룬 문제는 두 사람이 **같은 행**을 고쳐서 한쪽이 사라지는 것이었습니다.
같은 행이니 버전 컬럼 하나로 충돌을 잡을 수 있었습니다.

여기서는 두 트랜잭션이 **서로 다른 행**을 씁니다. 각자 새 등록 행을 하나씩 넣을 뿐입니다.
깨진 것은 어느 한 행이 아니라 "이 반의 활성 등록은 정원 이하"라는 **여러 행에 걸친 조건**입니다.

이런 형태를 쓰기 왜곡(write skew)이라고 부릅니다. 구조는 항상 같습니다.

1. 여러 행을 읽어서 조건을 판단한다
2. 조건이 맞으면 **다른 행**을 쓴다
3. 그 쓰기가 1번의 판단을 뒤집는다

정원 검사 말고도 흔히 보입니다.

- 반마다 담당 교사가 최소 한 명 있어야 하는데, 두 교사가 동시에 "나 말고 한 명 더 있네" 하고 빠진다
- 상담실 예약이 시간대가 겹치면 안 되는데, 두 요청이 같은 빈 시간대를 보고 각자 예약을 넣는다
- 하루 신청 한도가 3건인데 동시에 들어온 요청이 각각 2건을 세고 넣는다

> 조건이 "최대 1개"라면 유니크 키로 표현할 수 있습니다. 하루에 하나, 사람당 하나 같은 규칙은 `UNIQUE (child_id, date)` 로 끝납니다.
> 쓰기 왜곡이 까다로운 건 "최대 N개", "최소 1개", "겹치지 않음"처럼 **유니크 인덱스로 적을 수 없는 조건**이기 때문입니다.

## 격리 수준을 올리면 되는가

InnoDB의 SERIALIZABLE은 autocommit이 꺼진 트랜잭션의 일반 `SELECT` 를 `SELECT ... FOR SHARE` 로 바꿔 실행합니다.
그러면 위 시나리오는 이렇게 됩니다.

```text
A: SELECT COUNT(*)  → 범위에 공유 넥스트 키 락
B: SELECT COUNT(*)  → 범위에 공유 넥스트 키 락 (공유끼리는 호환)
A: INSERT → B의 갭 락과 충돌, 대기
B: INSERT → A의 갭 락과 충돌, 대기 → 데드락, 한쪽 롤백
```

21명은 막힙니다. 대신 막는 방법이 **데드락**입니다. 동시에 들어온 등록 중 하나는 거의 항상 롤백되고, 재시도해야 합니다.

그리고 격리 수준은 세션 단위 설정이라 이 함수 하나만 올리기가 번거롭습니다.
커넥션 풀에서 세션 설정이 새는 문제는 [InnoDB 락 읽는 법](/blog/innodb-deadlock-gap-lock/)에 적었습니다.

전체를 SERIALIZABLE로 바꾸는 것은 조회 위주의 다른 쿼리에까지 공유 락을 걸게 되니 권하기 어렵습니다.
필요한 건 **이 검사에만** 직렬화를 거는 방법입니다.

## 해법 1 — 세는 범위를 잠근다

일반 읽기를 잠금 읽기로 바꿉니다. MySQL은 집계에도 잠금 절을 붙일 수 있습니다.

```sql
SELECT COUNT(*) AS cnt
  FROM enrollments
 WHERE class_id = ? AND status = 'active'
   FOR UPDATE;
```

`class_id` 인덱스로 범위를 훑으면서 만난 레코드에 배타 락을, 그 사이 간격에 갭 락을 겁니다.
이미 등록된 행이 있으면 두 번째 트랜잭션은 첫 레코드의 배타 락에서 기다리고, 첫 트랜잭션이 커밋한 뒤 최신 값인 20을 셉니다.

잘 돌아가는 것처럼 보이지만 함정이 둘 있습니다.

첫째, **범위가 비어 있을 때**입니다. 첫 등록이 동시에 두 건 들어오면 잠글 레코드가 없고 갭 락만 남습니다.
갭 락은 서로 충돌하지 않으니 둘 다 통과하고, 이어지는 INSERT에서 서로의 갭 락에 막혀 데드락이 납니다. 결과는 맞지만 재시도가 필요합니다.

둘째, **인덱스가 없을 때**입니다. `class_id` 로 시작하는 인덱스가 없으면 테이블 전체를 훑으면서 전부 잠급니다. 다른 반 등록까지 줄을 섭니다.

```sql
ALTER TABLE enrollments ADD INDEX idx_class_status (class_id, status);
```

> PostgreSQL은 집계 함수와 `FOR UPDATE` 를 함께 쓰는 것을 허용하지 않습니다. 같은 발상을 쓰려면 대상 행의 id를 잠금 조회한 뒤 애플리케이션에서 세야 합니다.
> 어느 DB든 "범위를 잠근다"는 방식은 엔진의 락 구현에 많이 기대기 때문에, 엔진을 바꾸면 다시 검증해야 합니다.

## 해법 2 — 조건의 주인을 잠근다

정원이라는 규칙은 `classes` 의 한 행이 가지고 있습니다. 그 행을 먼저 잠그면 같은 반에 대한 등록이 한 줄로 섭니다.

```typescript
await conn.beginTransaction();

const [[cls]] = await conn.query<RowDataPacket[]>(
  'SELECT capacity FROM classes WHERE id = ? FOR UPDATE', [classId],
);
if (!cls) throw new NotFoundError('class', classId);

const [[{ cnt }]] = await conn.query<RowDataPacket[]>(
  "SELECT COUNT(*) AS cnt FROM enrollments WHERE class_id = ? AND status = 'active'",
  [classId],
);
if (cnt >= cls.capacity) throw new ClassFullError(classId);

await conn.query(
  "INSERT INTO enrollments (class_id, child_id, status) VALUES (?, ?, 'active')",
  [classId, childId],
);
await conn.commit();
```

부모 행은 항상 존재하니 해법 1의 "빈 범위" 문제가 없습니다. 락 대상이 기본키 한 행이라 인덱스 걱정도 없습니다.

여기서 `COUNT(*)` 는 잠금 없는 일반 읽기인데도 안전하다는 점이 헷갈릴 수 있습니다.
REPEATABLE READ의 스냅샷은 **첫 일관된 읽기 시점**에 정해집니다. 이 트랜잭션의 첫 문장이 잠금 읽기라서 그 시점에는 아직 스냅샷이 없고,
`COUNT(*)` 가 스냅샷을 만드는 순간은 앞선 트랜잭션이 커밋한 뒤입니다.

> 이 안전함은 **잠금 문장이 트랜잭션의 맨 앞에 있을 때만** 성립합니다. 앞에 다른 일반 `SELECT` 가 하나라도 있으면 스냅샷이 이미 옛 시점에 고정되고, 부모 행을 기다린 뒤에도 19를 셉니다.
> 순서에 기대고 싶지 않다면 세는 쿼리에도 `FOR SHARE` 를 붙여 최신 데이터를 읽게 하세요.

이 규칙은 **모든 쓰기 경로가 지켜야** 의미가 있습니다. 관리자 화면의 일괄 등록, 반 이동, 대기자 승격처럼 등록 행을 만드는 곳이 하나라도 부모 행을 잠그지 않으면 그 경로로 다시 새어 나갑니다.
그래서 이 잠금은 등록을 만드는 단일 함수 안에 두고, 다른 경로가 직접 INSERT하지 않게 하는 편이 낫습니다.

정원 변경도 같은 행을 쓰므로 자연스럽게 직렬화됩니다. 등록 중에 누가 정원을 18로 줄이면, 그 변경은 등록 트랜잭션이 끝날 때까지 기다립니다.

## 해법 3 — 세지 말고 남은 자리를 들고 있는다

인원을 매번 세는 대신 `classes` 에 현재 인원을 컬럼으로 두고, 조건부로 올립니다.

```sql
ALTER TABLE classes ADD COLUMN enrolled_count INT NOT NULL DEFAULT 0;
```

```typescript
await conn.beginTransaction();

const [res] = await conn.query<ResultSetHeader>(
  `UPDATE classes
      SET enrolled_count = enrolled_count + 1
    WHERE id = ? AND enrolled_count < capacity`,
  [classId],
);
if (res.affectedRows === 0) throw new ClassFullError(classId);

await conn.query(
  "INSERT INTO enrollments (class_id, child_id, status) VALUES (?, ?, 'active')",
  [classId, childId],
);
await conn.commit();
```

`UPDATE` 는 항상 최신 커밋 값을 잠그고 읽어서 `WHERE` 를 평가합니다. 두 요청이 동시에 와도 두 번째는 첫 번째의 커밋을 기다린 뒤 20을 보고 0행을 돌려줍니다.
여러 행에 걸친 조건을 **한 행의 조건부 갱신**으로 바꾼 셈입니다.

조건에 맞으면 값이 항상 바뀌니 `affectedRows` 는 드라이버 설정(일치 행 수를 세는지, 변경 행 수를 세는지)과 상관없이 0 아니면 1입니다.

INSERT가 유니크 키 충돌 등으로 실패하면 트랜잭션 전체를 롤백하니 카운터도 같이 되돌아갑니다. 두 쓰기를 반드시 한 트랜잭션에 두는 이유입니다.

비용은 둘입니다.

**카운터가 실제와 어긋날 수 있습니다.** 취소, 반 이동, 관리자의 직접 수정, 데이터 보정 스크립트가 전부 카운터를 같이 고쳐야 합니다.
하나만 빠져도 어긋나고, 어긋난 카운터는 "자리가 있는데 마감" 또는 그 반대로 나타납니다. 주기적으로 실제 개수와 대조하는 쿼리를 두는 편이 안전합니다.

```sql
SELECT c.id, c.enrolled_count, COUNT(e.id) AS actual
  FROM classes c
  LEFT JOIN enrollments e
         ON e.class_id = c.id AND e.status = 'active'
 GROUP BY c.id, c.enrolled_count
HAVING c.enrolled_count <> COUNT(e.id);
```

**한 행에 쓰기가 몰립니다.** 선착순 신청이 열리는 순간처럼 같은 반에 요청이 쏟아지면 모든 등록이 그 행 하나에서 줄을 섭니다.
다만 이건 해법 2도 마찬가지입니다. 정원이라는 조건 자체가 직렬화를 요구하기 때문입니다. 줄을 짧게 만드는 방법은 [한 행에 몰리는 카운터 갱신](/blog/hot-row-counter-contention/)에서 다뤘습니다.

## 데드락과 락 대기는 재시도로 받는다

해법 1이든 SERIALIZABLE이든, 잠금으로 직렬화하는 이상 데드락은 정상 경로의 일부입니다. 해법 2와 3도 다른 테이블 락과 얽히면 생길 수 있습니다.
InnoDB는 데드락을 감지하면 한쪽 **트랜잭션 전체**를 롤백하므로, 재시도 단위도 트랜잭션 전체여야 합니다.

```typescript
const RETRYABLE = new Set(['ER_LOCK_DEADLOCK']);

async function withTxRetry<T>(
  pool: Pool,
  fn: (conn: PoolConnection) => Promise<T>,
  maxAttempts = 3,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const result = await fn(conn);
      await conn.commit();
      return result;
    } catch (err: any) {
      await conn.rollback().catch(() => {});
      if (!RETRYABLE.has(err.code) || attempt >= maxAttempts) throw err;
      await new Promise((r) => setTimeout(r, 20 * attempt + Math.random() * 30));
    } finally {
      conn.release();
    }
  }
}
```

> 락 대기 시간 초과(`ER_LOCK_WAIT_TIMEOUT`)는 데드락과 다릅니다. 기본 설정(`innodb_rollback_on_timeout` 꺼짐)에서는 **그 문장만** 롤백되고 트랜잭션은 열린 채 남습니다.
> 위 함수처럼 받자마자 트랜잭션을 롤백하고 재시도 대상에 넣을지는 따로 판단하세요. 오래 기다렸다는 것 자체가 이미 혼잡하다는 신호라, 사용자에게 바로 실패를 돌려주는 편이 나을 때도 많습니다.

재시도가 무한히 증폭되지 않게 횟수와 대기 시간을 제한하는 이유는 [타임아웃 예산과 재시도 증폭](/blog/retry-timeout-budget-circuit-breaker/)과 같습니다.

`fn` 안에서 외부 API를 부르거나 알림을 보내면 재시도마다 그 부작용이 반복됩니다. 트랜잭션 안에는 DB 작업만 두고, 부작용은 커밋 뒤로 빼세요.

## Redis 락으로 감싸면 안 되는가

"반 ID로 분산 락을 잡고 그 안에서 세고 넣는다"도 가능은 합니다.
하지만 조건을 지켜야 하는 데이터가 DB에 있는데 직렬화를 DB 밖에서 하면, 락이 만료되거나 프로세스가 멈춘 사이에 같은 틈이 다시 열립니다.
[분산 락이 보장하지 못하는 것](/blog/distributed-lock-fencing/)에 적은 문제가 그대로 옵니다.

같은 DB 트랜잭션 안에서 끝낼 수 있는 조건이라면 DB의 락으로 거는 편이 실패 방식이 단순합니다. 커밋되거나 롤백되거나 둘 중 하나입니다.

## 고쳤는지 확인하는 테스트

이 버그는 단위 테스트에서 절대 재현되지 않습니다. 동시에 들어오게 만들어야 합니다.

```typescript
it('정원을 넘겨 등록되지 않는다', async () => {
  const classId = await createClass({ capacity: 20 });
  const childIds = await createChildren(40);

  const results = await Promise.allSettled(
    childIds.map((id) => enroll(pool, classId, id)),
  );

  const ok = results.filter((r) => r.status === 'fulfilled').length;
  const [[{ cnt }]] = await pool.query<RowDataPacket[]>(
    "SELECT COUNT(*) AS cnt FROM enrollments WHERE class_id = ? AND status = 'active'",
    [classId],
  );

  expect(cnt).toBe(20);
  expect(ok).toBe(20);
});
```

풀의 커넥션 수가 1이면 요청이 저절로 직렬화돼서 고치기 전 코드도 통과합니다. 테스트용 풀은 커넥션을 넉넉히 주세요.
수정 전 코드로 한 번 돌려서 **실패하는 것을 먼저 확인**해야 이 테스트가 의미가 있습니다. 한 번에 안 깨지면 반복 횟수를 늘립니다.

실제 DB를 쓰는 테스트의 격리는 [실제 DB를 쓰는 테스트의 격리](/blog/db-integration-test-isolation/)를 참고하세요.

## 무엇을 고를 것인가

| | 범위 잠금 (`FOR UPDATE`) | 부모 행 잠금 | 카운터 조건부 갱신 |
| --- | --- | --- | --- |
| 스키마 변경 | 인덱스 필요 | 없음 | 카운터 컬럼 |
| 빈 범위 동시 진입 | 데드락 후 재시도 | 문제 없음 | 문제 없음 |
| 다른 쓰기 경로 | 같은 잠금 필요 | 같은 잠금 필요 | 카운터 갱신 필요 |
| 어긋날 위험 | 없음 | 없음 | 있음 (대조 필요) |
| 엔진 의존성 | 큼 | 작음 | 작음 |

출발점으로는 부모 행 잠금을 권합니다. 조건의 주인이 분명하고, 코드에서 무엇을 직렬화하는지 읽히고, 엔진의 갭 락 동작에 기대지 않습니다.
매번 세는 비용이 문제가 될 만큼 등록 행이 많거나, "남은 자리 N석"을 목록에 계속 보여줘야 한다면 카운터로 넘어갑니다.

어느 쪽을 고르든 먼저 할 일은 같습니다. 코드에서 "읽고 판단한 뒤 다른 행을 쓰는" 자리를 찾고, 그 판단을 지켜주는 락이 무엇인지 한 줄로 말할 수 있는지 확인하는 것입니다.
말할 수 없다면 그 자리는 동시 요청 두 개에 깨집니다.

{% comment %} TODO: 이 패턴을 실제로 마주친 맥락(어떤 기능의 정원·한도 검사였는지)이 있다면 도입부나 마무리에 한두 줄 추가 {% endcomment %}
