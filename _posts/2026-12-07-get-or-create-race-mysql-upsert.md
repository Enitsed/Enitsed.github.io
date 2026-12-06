---
layout: post
title: "없으면 만들라고 했는데 중복 키 에러가 난다 — get-or-create 경쟁과 MySQL upsert의 의미"
date: 2026-12-07
tags: [mysql, database, backend, typescript, sql]
excerpt: "조회 후 삽입이 동시 요청에서 깨지는 이유, 중복 키를 잡은 뒤 다시 읽었는데 행이 안 보이는 REPEATABLE READ의 함정, INSERT IGNORE·ON DUPLICATE KEY UPDATE·REPLACE가 실제로 하는 일과 affectedRows·insertId를 읽는 법, 유니크 키가 둘일 때 생기는 문제까지."
---

"태그가 있으면 그걸 쓰고, 없으면 만든다." 코드로는 `SELECT` 한 번, 없으면 `INSERT` 한 번입니다.
혼자 테스트하면 언제나 통과하는데, 운영에서는 가끔 `ER_DUP_ENTRY` 가 찍힙니다.

유니크 키를 걸어둔 덕에 데이터는 멀쩡합니다. 문제는 **요청이 실패한다**는 점입니다.
그리고 그걸 고치려고 붙인 `catch` 에서 한 번 더 넘어지는 경우가 흔합니다.

## 조회 후 삽입은 원자적이지 않다

가장 흔한 형태부터 봅니다.

```typescript
async function getOrCreateTag(conn: Connection, tenantId: number, name: string) {
  const [rows] = await conn.query<RowDataPacket[]>(
    'SELECT id FROM tags WHERE tenant_id = ? AND name = ?',
    [tenantId, name],
  );
  if (rows.length > 0) return rows[0].id as number;

  const [res] = await conn.query<ResultSetHeader>(
    'INSERT INTO tags (tenant_id, name) VALUES (?, ?)',
    [tenantId, name],
  );
  return res.insertId;
}
```

두 요청이 거의 동시에 들어오면 이렇게 됩니다.

```text
A: SELECT → 없음
B: SELECT → 없음
A: INSERT → 성공
B: INSERT → ER_DUP_ENTRY
```

`SELECT` 와 `INSERT` 사이에는 아무 잠금도 없습니다. 둘 다 "없다"를 본 뒤 각자 만들러 갑니다.
화면에서 저장 버튼을 두 번 누르거나, 모바일 앱이 재시도하거나, 같은 반 교사 둘이 같은 이름을 동시에 입력하면 실제로 일어납니다.

여기서 유니크 키가 없었다면 실패 대신 **조용한 중복**이 생겼을 겁니다. 그러니 첫 번째 원칙은 단순합니다.
"하나만 있어야 한다"는 규칙은 애플리케이션이 아니라 유니크 인덱스가 지킵니다.

```sql
CREATE TABLE tags (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  tenant_id  BIGINT UNSIGNED NOT NULL,
  name       VARCHAR(50)     NOT NULL,
  created_at DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_tenant_name (tenant_id, name)
);
```

> 무엇이 "같은 이름"인지는 컬럼 콜레이션이 정합니다. 대소문자나 끝 공백을 같다고 볼지에 따라 중복 판정이 달라지니
> [콜레이션이 정하는 '같은 문자열'](/blog/mysql-collation-case-accent-trailing-space/)을 함께 확인하세요.

남은 질문은 유니크 키에 걸렸을 때 **요청을 어떻게 성공으로 끝내느냐**입니다. 방법은 크게 넷입니다.

## 방법 1 — 일단 넣고, 충돌하면 읽는다

조회를 먼저 하지 않고 삽입부터 시도합니다. 충돌하면 이미 누가 만든 것이니 그걸 읽어옵니다.

```typescript
async function getOrCreateTag(conn: Connection, tenantId: number, name: string) {
  try {
    const [res] = await conn.query<ResultSetHeader>(
      'INSERT INTO tags (tenant_id, name) VALUES (?, ?)',
      [tenantId, name],
    );
    return { id: res.insertId, created: true };
  } catch (err: any) {
    if (err.code !== 'ER_DUP_ENTRY') throw err;
  }

  const [rows] = await conn.query<RowDataPacket[]>(
    'SELECT id FROM tags WHERE tenant_id = ? AND name = ?',
    [tenantId, name],
  );
  return { id: rows[0].id as number, created: false };
}
```

`created` 를 정확히 돌려줄 수 있다는 게 이 방법의 장점입니다. "새로 만들었을 때만 알림을 보낸다" 같은 분기가 있다면 중요합니다.
대부분이 이미 존재하는 경우라면 매번 예외를 거치는 게 아깝습니다. 그때는 앞에 `SELECT` 를 한 번 더 두고, 없을 때만 이 함수로 들어가면 됩니다.

`ER_DUP_ENTRY` 가 **어느 유니크 키**에서 났는지는 확인해야 합니다.
테이블에 유니크 키가 여럿이면 다른 키의 충돌을 "이미 있음"으로 오해할 수 있습니다. mysql2는 서버 메시지를 `err.sqlMessage` 에 담아주고, 거기에 인덱스 이름이 들어 있습니다.

```typescript
if (err.code === 'ER_DUP_ENTRY' && !String(err.sqlMessage).includes('uk_tenant_name')) {
  throw err;   // 우리가 기대한 충돌이 아니다
}
```

> 메시지 문자열에 기대는 건 깔끔하지 않지만, MySQL은 충돌한 인덱스 이름을 별도 필드로 주지 않습니다.
> 메시지 형식은 버전에 따라 조금씩 다르니(테이블 이름 포함 여부 등) 인덱스 이름만 부분 일치로 확인하는 편이 안전합니다.

### 다시 읽었는데 행이 없다

이 코드를 **이미 열린 트랜잭션 안에서** 부르면 이상한 일이 생깁니다. 충돌 후 `SELECT` 가 빈 결과를 돌려줍니다.
`rows[0].id` 에서 `TypeError` 가 납니다.

InnoDB 기본 격리 수준인 REPEATABLE READ에서 일반 `SELECT` 는 **트랜잭션의 첫 일관된 읽기 시점**의 스냅샷을 봅니다.
같은 트랜잭션에서 앞서 아무 `SELECT` 라도 했다면 스냅샷은 그때 정해졌고, 그 뒤에 다른 트랜잭션이 커밋한 행은 보이지 않습니다.

```text
B: BEGIN
B: SELECT ... FROM students ...     ← 여기서 스냅샷 시점 확정
A: INSERT tags ('수학') → COMMIT
B: INSERT tags ('수학') → ER_DUP_ENTRY   (중복 검사는 최신 데이터를 본다)
B: SELECT tags WHERE name='수학'   → 0건  (일반 읽기는 스냅샷을 본다)
```

중복 검사와 일반 읽기가 서로 다른 시점을 보는 겁니다. 해결은 두 가지입니다.

첫째, 다시 읽을 때 **잠금 읽기**를 씁니다. 잠금 읽기는 스냅샷이 아니라 최신 커밋된 데이터를 읽습니다.

```sql
SELECT id FROM tags WHERE tenant_id = ? AND name = ? FOR SHARE;
-- MySQL 8.0 이전 문법: LOCK IN SHARE MODE
```

둘째, get-or-create를 큰 트랜잭션 밖으로 빼서 **자기만의 짧은 트랜잭션**(또는 autocommit)으로 실행합니다.
태그 생성은 바깥 작업이 롤백돼도 남아 있어도 대개 괜찮습니다. 남으면 안 되는 성격이라면 첫째 방법을 씁니다.

> READ COMMITTED에서는 일반 `SELECT` 도 문장마다 새 스냅샷을 보므로 이 증상이 나타나지 않습니다.
> 격리 수준을 바꾸는 건 다른 쿼리 전체에 영향을 주니, 이 문제 하나 때문에 바꿀 일은 아닙니다.

## 방법 2 — INSERT IGNORE

충돌을 예외 대신 경고로 바꿔서 삼키는 방법입니다.

```sql
INSERT IGNORE INTO tags (tenant_id, name) VALUES (?, ?);
```

삽입되면 `affectedRows` 가 1, 무시되면 0입니다. 새로 만들었는지 여부는 이걸로 알 수 있습니다.
무시된 경우 id는 돌려주지 않으니 다시 읽어야 하고, 트랜잭션 안이라면 위의 스냅샷 함정이 그대로 적용됩니다.

조심할 점은 `IGNORE` 가 **중복 키만 무시하지 않는다**는 것입니다.
strict 모드라면 오류가 났을 데이터 문제, 예를 들어 컬럼 길이를 넘는 문자열이나 `NOT NULL` 컬럼에 들어온 `NULL` 도 경고로 낮춰서 잘라 넣거나 기본값으로 바꿔 넣습니다.

```sql
-- name이 VARCHAR(50)인데 60자를 넣으면
INSERT INTO tags (tenant_id, name) VALUES (1, REPEAT('가', 60));         -- 오류 (strict 모드)
INSERT IGNORE INTO tags (tenant_id, name) VALUES (1, REPEAT('가', 60));  -- 50자로 잘려 들어가고 경고만 남음
```

입력 검증을 앞단에서 확실히 하고 있다면 쓸 만하지만, "중복만 무시해 줘"라는 의도와 실제 동작의 범위가 다르다는 건 알고 써야 합니다.
어떤 오류가 `IGNORE` 의 영향을 받는지는 MySQL 공식 문서의 "The Effect of IGNORE on Statement Execution" 항목에 정리돼 있습니다.

## 방법 3 — ON DUPLICATE KEY UPDATE

충돌하면 그 행을 갱신하는 구문입니다. 진짜 upsert가 필요할 때, 즉 "없으면 만들고 있으면 값을 덮어쓴다"일 때 가장 자연스럽습니다.

```sql
INSERT INTO user_settings (user_id, theme, updated_at)
VALUES (?, ?, NOW()) AS new
ON DUPLICATE KEY UPDATE theme = new.theme, updated_at = new.updated_at;
```

> 새 값을 참조하는 `AS new` 행 별칭 문법은 MySQL 8.0.19부터 쓸 수 있고, 예전 방식인 `VALUES(theme)` 는 8.0.20부터 폐기 예정(deprecated)입니다.
> 5.7이나 MariaDB를 쓴다면 `VALUES()` 문법을 써야 하니 사용하는 버전의 문서를 확인하세요.

### affectedRows가 말해주는 것

이 구문의 `affectedRows` 는 숫자의 의미가 일반 `INSERT` 와 다릅니다.

| 결과 | affectedRows |
| --- | --- |
| 새 행 삽입 | 1 |
| 기존 행이 다른 값으로 갱신됨 | 2 |
| 기존 행이 있었지만 값이 그대로 | 0 |

마지막 줄에는 단서가 붙습니다. 접속 시 `CLIENT_FOUND_ROWS` 플래그가 켜져 있으면 "바뀐 행"이 아니라 "찾은 행"을 세므로 0 대신 1이 옵니다.
그러면 **삽입과 변경 없음이 구분되지 않습니다.** 드라이버마다 이 플래그의 기본값이 다르니, `created` 판단을 `affectedRows` 에 맡기려면 실제 값을 먼저 찍어보세요.

### 갱신됐을 때 id를 받으려면

get-or-create 용도로 쓰려면 기존 행의 id가 필요합니다. 갱신 경로에서는 `insertId` 를 믿을 수 없는데, 공식 문서에 나오는 관용구가 있습니다.

```sql
INSERT INTO tags (tenant_id, name) VALUES (?, ?)
ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id);
```

`LAST_INSERT_ID(expr)` 는 인자로 받은 값을 다음 `LAST_INSERT_ID()` 의 반환값으로 기억시킵니다. 그래서 충돌한 기존 행의 id가 그대로 `insertId` 로 돌아옵니다.

```typescript
const [res] = await conn.query<ResultSetHeader>(
  `INSERT INTO tags (tenant_id, name) VALUES (?, ?)
   ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
  [tenantId, name],
);
const tagId = res.insertId;   // 새로 만들었든 원래 있었든 해당 행의 id
```

한 문장으로 끝나고, 다시 읽을 필요가 없으니 스냅샷 함정도 없습니다. get-or-create만 필요하다면 이게 가장 간단합니다.
다만 이 경우 `affectedRows` 는 `id` 를 같은 값으로 갱신한 셈이라 "변경 없음"으로 세어지고, 위의 플래그 문제 때문에 `created` 를 신뢰하기 어렵습니다. 새로 만들었는지가 중요하면 방법 1이 낫습니다.

### 충돌만 나도 번호가 소모된다

`ON DUPLICATE KEY UPDATE` 와 `INSERT IGNORE` 는 결국 기존 행을 쓰게 되더라도 AUTO_INCREMENT 값을 소비할 수 있습니다.
대부분 이미 존재하는 키에 이 문장을 반복해서 던지면 id가 빠르게 건너뜁니다. 자세한 이유는 [AUTO_INCREMENT의 빈 번호](/blog/gapless-sequence-auto-increment/)에 적어뒀습니다.

`INT` 로 만든 id라면 생각보다 일찍 상한에 닿을 수 있습니다. 호출 빈도가 높은 경로라면 앞에 `SELECT` 를 두어 이미 있는 경우는 문장 자체를 보내지 않는 편이 낫습니다.

## 방법 4 — REPLACE는 upsert가 아니다

이름 때문에 upsert처럼 보이지만 `REPLACE` 는 충돌하면 **기존 행을 지우고 새로 넣습니다.**

```sql
REPLACE INTO user_settings (user_id, theme) VALUES (?, ?);
```

그래서 다음 일이 같이 일어납니다.

- AUTO_INCREMENT 기본키라면 **id가 바뀝니다.** 이 id를 참조하던 다른 테이블은 사라진 행을 가리킵니다.
- 이 행을 참조하는 외래 키가 `ON DELETE CASCADE` 라면 **자식 행이 같이 지워집니다.**
- `DELETE` 트리거가 있다면 실행됩니다.
- 문장에 적지 않은 컬럼은 기존 값이 아니라 **기본값**으로 돌아갑니다.

마지막이 특히 잘 놓칩니다. 컬럼을 하나 추가한 뒤 그 컬럼을 `REPLACE` 문에 넣지 않았다면, 실행될 때마다 그 값이 초기화됩니다.
행 전체를 통째로 갈아끼우는 게 정확히 원하는 의미일 때만 씁니다. 그런 경우는 생각보다 드뭅니다.

## 유니크 키가 둘 이상일 때

`ON DUPLICATE KEY UPDATE` 는 **어떤** 유니크 키에 걸려도 발동합니다. 기본키와 유니크 키가 둘 이상이면 의도하지 않은 행이 갱신될 수 있습니다.

```sql
-- UNIQUE(email), UNIQUE(phone)
-- 행1: email=a@x, phone=010-1
-- 행2: email=b@x, phone=010-2
INSERT INTO members (email, phone, name) VALUES ('a@x', '010-2', '새이름') AS new
ON DUPLICATE KEY UPDATE name = new.name;
```

이 문장은 두 행 모두와 충돌하지만 **한 행만 갱신합니다.** 어느 행이 갱신될지 의존해서는 안 되고, 공식 문서도 유니크 인덱스가 여럿인 테이블에서는 이 구문을 피하라고 권합니다.
같은 이유로 문장 기반 복제(statement-based)에서는 안전하지 않은 문장으로 분류됩니다.

`REPLACE` 는 더 과격해서, 충돌한 행을 **모두** 지우고 하나를 넣습니다. 위 예라면 두 행이 사라지고 한 행이 남습니다.

이런 테이블에서는 upsert 구문 대신 방법 1처럼 넣어보고, 어느 키에서 충돌했는지 확인한 뒤 분기하는 쪽이 의도를 지키기 쉽습니다.

## 동시 삽입과 데드락

같은 키를 여러 트랜잭션이 동시에 넣으려 하면 중복 검사 과정에서 잡히는 공유 잠금 때문에 데드락이 날 수 있습니다.
`ON DUPLICATE KEY UPDATE` 는 충돌 시 갱신을 위해 배타 잠금까지 잡으므로 이런 보고가 잦은 문장입니다. 잠금 모양을 읽는 법은 [InnoDB 락 읽는 법](/blog/innodb-deadlock-gap-lock/)에 정리했습니다.

데드락은 InnoDB가 한쪽을 롤백시키는 정상적인 결과입니다. get-or-create는 다시 실행해도 같은 결과가 나오는 작업이니 재시도로 처리합니다.

```typescript
async function withDeadlockRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err: any) {
      if (err.code !== 'ER_LOCK_DEADLOCK' || i >= attempts) throw err;
      await new Promise((r) => setTimeout(r, 20 * i + Math.random() * 30));
    }
  }
}
```

> 데드락으로 롤백되는 건 **그 문장이 아니라 트랜잭션 전체**입니다.
> 재시도 단위도 트랜잭션 전체여야 합니다. 큰 트랜잭션 안의 get-or-create 한 줄만 다시 실행하면 앞의 작업은 이미 사라진 상태입니다.

## PostgreSQL이라면

참고로 PostgreSQL의 `INSERT ... ON CONFLICT` 는 충돌을 판단할 대상(컬럼이나 제약 조건)을 문장에 명시합니다. 그래서 유니크 키가 여럿일 때의 모호함이 MySQL보다 적습니다.

```sql
INSERT INTO tags (tenant_id, name) VALUES ($1, $2)
ON CONFLICT (tenant_id, name) DO NOTHING
RETURNING id;
```

다만 `DO NOTHING` 으로 넘어간 행은 `RETURNING` 에 나오지 않으니, 기존 id가 필요하면 여기서도 다시 읽어야 합니다.
결국 "충돌했을 때 무엇을 돌려받는가"는 DB가 달라도 따로 챙겨야 하는 질문입니다.

## 어떤 걸 고를까

| | 넣고 충돌 시 읽기 | INSERT IGNORE | ON DUPLICATE KEY UPDATE | REPLACE |
| --- | --- | --- | --- | --- |
| 기존 id 얻기 | 다시 읽기 | 다시 읽기 | `LAST_INSERT_ID(id)` 로 한 번에 | 새 id가 생김 |
| 새로 만들었는지 | 정확 | `affectedRows` 로 정확 | 접속 플래그에 따라 모호 | 알 수 있으나 의미 없음 |
| 숨는 위험 | 트랜잭션 안 스냅샷 | 데이터 오류도 삼킴 | 유니크 키 여럿일 때 오갱신 | 삭제·연쇄 삭제·기본값 복귀 |
| 어울리는 용도 | 생성 시 분기가 있는 경우 | 중복이면 버려도 되는 적재 | 값 덮어쓰기, 단순 get-or-create | 행 전체 교체가 정확히 의도일 때 |

출발점은 어느 쪽이든 같습니다. 유니크 인덱스로 규칙을 DB에 맡기고, 애플리케이션은 충돌을 **예상된 결과**로 다룹니다.
그다음 "충돌했을 때 무엇을 알아야 하는가" — 기존 id인지, 새로 만들었는지 여부인지 — 에 따라 문장을 고르면 됩니다.

ORM의 `findOrCreate` 나 `upsert` 를 쓰고 있다면, 그게 위 넷 중 무엇으로 번역되는지 쿼리 로그로 한 번 확인해 보세요.
조회 후 삽입으로 나가고 있다면 이 글의 첫 번째 그림이 그대로 재현됩니다.
