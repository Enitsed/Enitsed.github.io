---
layout: post
title: "쿼리는 그대로인데 'max_prepared_stmt_count' 에러가 난다 — mysql2 execute와 준비된 구문 한도"
date: 2026-12-04
tags: [backend, mysql, nodejs, typescript, database]
excerpt: "mysql2의 execute()는 SQL 문자열마다 서버에 준비된 구문을 만들고 커넥션별로 캐시합니다. 이 캐시는 커넥션 단위인데 서버 한도는 전역이라, 커넥션 수와 쿼리 모양의 가짓수가 곱해지면 같은 DB를 쓰는 모든 서비스가 에러 1461을 받습니다. 어디서 가짓수가 늘어나는지, Prepared_stmt_count와 Com_stmt_*로 진단하는 법, maxPreparedStatements 예산 계산, IN 목록 버킷팅, query()로 돌아갈 때 내주는 것까지."
---

배포도 없었는데 어느 순간부터 쿼리가 `Can't create more than max_prepared_stmt_count statements`로 실패합니다.
느린 쿼리도, 락 대기도 없습니다. 재시작하면 한동안 멀쩡하다가 다시 같은 에러가 납니다.

더 곤란한 건 에러를 받는 쪽이 원인을 만든 쪽과 다를 수 있다는 점입니다.
이 한도는 **서버 전역**이라, 한 서비스가 준비된 구문을 쌓아두면 같은 DB를 쓰는 배치나 관리 도구가 대신 실패합니다.

## execute()가 실제로 하는 일

mysql2에는 쿼리를 보내는 메서드가 둘 있습니다. 겉보기엔 거의 같습니다.

```typescript
const [a] = await pool.query("SELECT * FROM users WHERE id = ?", [id]);
const [b] = await pool.execute("SELECT * FROM users WHERE id = ?", [id]);
```

`query()`는 클라이언트에서 값을 이스케이프해 SQL 문자열 하나로 만든 뒤 텍스트 프로토콜로 보냅니다.
`execute()`는 서버에 **준비된 구문(prepared statement)** 을 만들고(`COM_STMT_PREPARE`), 값은 따로 바이너리 프로토콜로 보냅니다(`COM_STMT_EXECUTE`).

그리고 `execute()`는 만든 구문을 **커넥션마다 SQL 문자열을 키로 캐시**합니다.
같은 커넥션에서 같은 SQL이 다시 오면 준비 단계를 건너뜁니다. 이게 `execute()`를 쓰는 이유입니다.

문제는 이 캐시의 크기와 서버 한도의 단위가 다르다는 데서 생깁니다.

| | 단위 | 기본값 |
| --- | --- | --- |
| mysql2 `maxPreparedStatements` | 커넥션 하나 | 16000 |
| MySQL `max_prepared_stmt_count` | 서버 전체 세션 합계 | 16382 |

> 기본값은 mysql2와 MySQL 버전에 따라 바뀔 수 있습니다. 사용하는 버전의 [mysql2 문서](https://sidorares.github.io/node-mysql2/docs/documentation/prepared-statements)와 MySQL 시스템 변수 문서에서 확인하세요.

커넥션 하나가 캐시할 수 있는 양이 서버 전체 한도와 거의 같습니다.
풀이 20개 커넥션을 갖고 그런 인스턴스가 10대라면, 이론상 캐시 상한은 서버 한도의 수백 배입니다.
평소에 안 터지는 이유는 **쿼리 모양의 가짓수가 적어서**일 뿐이고, 그 가정이 깨지는 순간 터집니다.

## 가짓수는 어디서 늘어나는가

캐시 키가 SQL 문자열이므로, 값이 문자열 안으로 들어가는 순간 호출마다 새 구문이 됩니다.

### 값을 문자열에 끼워 넣은 execute

```typescript
// 매 호출이 서로 다른 SQL — 호출마다 서버에 새 구문이 생기고 캐시에 쌓인다
await conn.execute(`SELECT * FROM posts WHERE author_id = ${authorId} LIMIT ${limit}`);
```

인젝션 문제는 별개로 치더라도, 이 코드는 `execute()`의 이점이 전혀 없으면서 서버 자원만 씁니다.
`authorId`가 만 가지면 커넥션 하나에 구문이 만 개까지 쌓일 수 있습니다.

### 길이가 바뀌는 IN 목록

플레이스홀더를 제대로 써도 생깁니다.

```typescript
const placeholders = ids.map(() => "?").join(", ");
await conn.execute(`SELECT * FROM users WHERE id IN (${placeholders})`, ids);
```

`ids`가 1개일 때와 37개일 때 SQL 문자열이 다릅니다. 목록 길이가 1~1000 사이에서 움직이면 이 쿼리 하나로 최대 천 가지 구문이 생깁니다.
여기에 `ORDER BY` 컬럼을 고르는 동적 정렬, 선택적 필터 조합이 곱해지면 가짓수는 금방 늘어납니다.

### 쿼리 빌더와 ORM

쿼리 빌더가 조건 조합마다 다른 SQL을 만들고 그걸 준비된 구문으로 보내면 같은 일이 생깁니다.
ORM이 내부에서 준비된 구문을 쓰는지, 캐시를 어떻게 관리하는지는 라이브러리마다 다르므로 직접 코드를 보지 않았다면 아래 지표로 확인하는 편이 빠릅니다.

## 진단

### 지금 몇 개가 있는가

```sql
SHOW GLOBAL STATUS LIKE 'Prepared_stmt_count';
SHOW GLOBAL VARIABLES LIKE 'max_prepared_stmt_count';
```

`Prepared_stmt_count`가 서버 전체에 현재 존재하는 준비된 구문 수입니다.
배포나 재시작 직후 떨어졌다가 **계단처럼 계속 오르기만 한다면** 위에서 말한 가짓수 문제입니다.

### 캐시가 일을 하고 있는가

```sql
SHOW GLOBAL STATUS
WHERE Variable_name IN ('Com_stmt_prepare', 'Com_stmt_execute', 'Com_stmt_close');
```

누적 카운터라서 두 시점의 차이를 봅니다.
건강한 상태라면 `Com_stmt_execute` 증가량이 `Com_stmt_prepare`보다 훨씬 큽니다. 한 번 준비해서 여러 번 실행하니까요.
**두 증가량이 비슷하다면 거의 매 실행마다 새로 준비하고 있다**는 뜻이고, 캐시는 메모리만 차지하고 있습니다.

### 누가 무엇을 쌓았는가

`performance_schema`가 켜져 있다면 구문별로 볼 수 있습니다.

```sql
SELECT
  p.OWNER_THREAD_ID,
  t.PROCESSLIST_USER,
  t.PROCESSLIST_HOST,
  COUNT(*)                     AS stmts,
  SUM(p.COUNT_EXECUTE)         AS executes
FROM performance_schema.prepared_statements_instances p
JOIN performance_schema.threads t ON t.THREAD_ID = p.OWNER_THREAD_ID
GROUP BY p.OWNER_THREAD_ID, t.PROCESSLIST_USER, t.PROCESSLIST_HOST
ORDER BY stmts DESC
LIMIT 20;
```

`stmts`는 많은데 `executes`가 그와 비슷하다면 한 번 쓰고 버려지는 구문이 쌓인 커넥션입니다.
범인 쿼리는 `SQL_TEXT`를 앞부분으로 묶어보면 대개 바로 드러납니다.

```sql
SELECT LEFT(SQL_TEXT, 80) AS shape, COUNT(*) AS n
FROM performance_schema.prepared_statements_instances
GROUP BY shape
ORDER BY n DESC
LIMIT 20;
```

> DB 계정이 서비스별로 나뉘어 있지 않으면 `PROCESSLIST_USER`로는 어느 서비스인지 구분이 안 됩니다. 이 진단에서도 계정 분리가 도움이 됩니다.

{% comment %} TODO: 실제로 이 에러를 겪은 적이 있다면, 어떤 쿼리가 원인이었고 어떤 지표로 찾았는지 적어주세요 {% endcomment %}

## 대응 1: 한도를 올리기 전에 예산을 나눈다

가장 먼저 떠오르는 대응은 `max_prepared_stmt_count`를 올리는 것입니다. 동적 변수라 재시작 없이 바뀌고, 관리형 DB라면 파라미터 그룹에서 바꿉니다.
하지만 구문마다 서버 메모리를 쓰므로, 가짓수 문제가 그대로면 **터지는 시점을 미룰 뿐**입니다.

그보다 먼저 클라이언트 쪽 상한을 서버 한도에 맞춰 나눕니다.

```typescript
import mysql from "mysql2/promise";

// 서버 한도를 이 DB에 붙는 전체 커넥션 수로 나눈 값보다 작게
// 예: 16382 * 0.8(여유분) / (인스턴스 10대 * 풀 20) ≈ 65
const pool = mysql.createPool({
  uri: process.env.DATABASE_URL,
  connectionLimit: 20,
  maxPreparedStatements: 64,
});
```

캐시에서 밀려난 구문은 mysql2가 닫으므로, 이렇게 하면 서버 쪽 총량이 대략 `커넥션 수 × 64` 안에 묶입니다.

대신 **쿼리 모양이 64가지를 넘으면 캐시가 계속 교체**되고, 그만큼 준비 단계가 다시 일어납니다.
에러는 사라지지만 `Com_stmt_prepare`가 늘어나는 것으로 비용이 옮겨갑니다. 그래서 이건 안전장치이고, 근본 대응은 가짓수를 줄이는 쪽입니다.

> 오토스케일링으로 인스턴스 수가 늘면 전체 커넥션 수도 늘어납니다. 예산은 최대 대수 기준으로 잡아야 합니다.

## 대응 2: 가짓수를 줄인다

### 값은 전부 플레이스홀더로

당연하지만 가장 효과가 큽니다. `LIMIT`, `OFFSET` 같은 숫자도 값이면 플레이스홀더로 보냅니다.

> `LIMIT ?`에 숫자를 바인딩할 때 MySQL·mysql2 버전 조합에 따라 인자 타입 오류가 나는 사례가 보고돼 있습니다. 바꿀 때는 실제 버전에서 테스트하고, 막히면 해당 쿼리만 아래의 `query()`로 보내는 편이 낫습니다.

정렬 컬럼처럼 플레이스홀더로 보낼 수 없는 식별자는 허용 목록으로 가짓수를 고정합니다.
허용 목록이 3개면 구문도 최대 3가지입니다.

### IN 목록은 버킷으로 맞춘다

목록 길이를 몇 가지 크기로 올려 맞추고, 남는 자리는 마지막 값을 반복해 채웁니다.
`IN`은 중복 값이 있어도 결과가 같으므로 의미가 바뀌지 않습니다.

```typescript
const BUCKETS = [1, 4, 16, 64, 256] as const;

function bucketize<T>(values: readonly T[]): T[] {
  if (values.length === 0) throw new Error("empty IN list");
  const size = BUCKETS.find((b) => b >= values.length);
  if (size === undefined) throw new Error(`IN list too long: ${values.length}`);

  const padded = values.slice();
  while (padded.length < size) padded.push(values[values.length - 1]);
  return padded;
}

export async function findUsersByIds(conn: mysql.Pool, ids: number[]) {
  const params = bucketize(ids);
  const placeholders = params.map(() => "?").join(", ");
  const [rows] = await conn.execute(
    `SELECT id, name FROM users WHERE id IN (${placeholders})`,
    params,
  );
  return rows;
}
```

천 가지가 될 수 있던 구문이 다섯 가지로 줄어듭니다.
가장 큰 버킷을 넘는 목록은 여러 번에 나눠 조회하도록 호출부에서 잘라줍니다.

빈 목록은 SQL로 보내지 말고 호출부에서 바로 빈 결과를 돌려주는 편이 낫습니다. `IN ()`은 문법 오류입니다.

### 동적 쿼리는 query()로

필터 조합이 사용자 입력에 따라 수십 가지로 갈리는 검색 화면이나 관리자 리포트는 애초에 재사용될 일이 적습니다.
이런 쿼리는 `query()`로 보내는 게 맞습니다. 플레이스홀더 `?`는 `query()`에서도 똑같이 쓸 수 있고, mysql2가 클라이언트에서 이스케이프합니다.

```typescript
// 조합이 많은 검색: 재사용되지 않으므로 서버에 구문을 남기지 않는다
const [rows] = await pool.query(buildSearchSql(filters), buildSearchParams(filters));
```

## execute와 query, 언제 무엇을

| | `execute()` | `query()` |
| --- | --- | --- |
| 값 전달 | 서버 바인딩 (바이너리 프로토콜) | 클라이언트 이스케이프 후 문자열 |
| 서버 상태 | 커넥션마다 구문이 남음 | 남지 않음 |
| 이득이 큰 곳 | 같은 모양을 자주 반복하는 쿼리 | 모양이 매번 다른 쿼리 |
| 위험 | 가짓수 × 커넥션 수가 전역 한도를 침범 | 이스케이프를 우회하는 문자열 조립 |
| 프록시 | 구문 상태 때문에 커넥션 재사용이 제약될 수 있음 | 상대적으로 단순 |

결과 타입 변환 경로도 프로토콜에 따라 다릅니다. 한쪽에서 다른 쪽으로 옮길 때는 날짜·숫자 컬럼이 같은 JavaScript 타입으로 오는지 테스트로 확인해두세요.

> RDS Proxy, ProxySQL 같은 커넥션 프록시가 준비된 구문을 어떻게 다루는지(세션 고정 여부 등)는 제품과 버전마다 다릅니다. 프록시를 쓴다면 해당 문서에서 준비된 구문 항목을 확인하세요.

정리하면, `execute()`가 기본값으로 나쁜 선택은 아닙니다. 다만 **"같은 문자열이 반복된다"는 전제 위에서만** 이득이 있습니다.
그 전제가 깨지는 쿼리는 모양을 고정하거나 `query()`로 보내고, 전제가 깨져도 서버가 버티도록 `maxPreparedStatements`로 예산을 나눠둡니다.

## 점검 목록

- `Prepared_stmt_count`를 수집하고, 한도 대비 비율로 알람을 걸었는가
- `Com_stmt_prepare`와 `Com_stmt_execute` 증가량이 비슷하지 않은가
- 템플릿 문자열로 값을 끼워 넣은 `execute()` 호출이 없는가
- 길이가 바뀌는 IN 목록을 버킷으로 맞추거나 `query()`로 보내는가
- `maxPreparedStatements`를 (서버 한도 ÷ 최대 커넥션 수)보다 작게 잡았는가
- 같은 DB를 쓰는 다른 서비스와 배치도 같은 기준을 따르는가

{% comment %} TODO: 팀에서 execute/query 사용 기준을 정해둔 것이 있다면 덧붙여주세요 {% endcomment %}
