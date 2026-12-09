---
layout: post
title: "퇴소한 아이를 빼달라고 했는데 아무도 안 나온다 — SQL의 NULL과 3값 논리"
date: 2026-12-10
tags: [backend, mysql, sql, database, typescript]
excerpt: "NOT IN 서브쿼리에 NULL 하나가 섞이면 결과가 통째로 비는 이유, <> 조건이 NULL 행을 조용히 빼는 문제, 애플리케이션에서 null을 바인딩할 때의 함정, 집계·정렬·제약이 NULL을 다루는 방식을 MySQL 예제와 mysql2 코드로 정리."
---

`WHERE id NOT IN (SELECT child_id FROM withdrawals)` — 퇴소 처리된 아이를 빼고 목록을 뽑는 평범한 쿼리입니다.
어제까지 잘 나오던 목록이 오늘 갑자기 0건이 됩니다. 에러도 없고, 쿼리도 그대로입니다.

바뀐 건 `withdrawals` 테이블에 `child_id` 가 비어 있는 행 하나가 들어왔다는 것뿐입니다.
SQL에서 NULL은 "값이 없음"이 아니라 "모름"이고, 비교의 결과도 참·거짓 말고 하나가 더 있습니다.

## 세 번째 값, UNKNOWN

SQL의 비교는 TRUE, FALSE, 그리고 **UNKNOWN**(MySQL에서는 결과가 `NULL` 로 보입니다) 중 하나를 돌려줍니다.
NULL이 끼는 비교는 거의 전부 UNKNOWN입니다. `NULL = NULL` 도 TRUE가 아닙니다.

```sql
SELECT NULL = NULL, NULL <> 1, 1 = 1 AND NULL, 1 = 1 OR NULL, NOT NULL;
-- NULL, NULL, NULL, 1, NULL
```

AND와 OR는 결과가 확정되는 경우에만 UNKNOWN을 벗어납니다.

| A | B | A AND B | A OR B |
| --- | --- | --- | --- |
| TRUE | UNKNOWN | UNKNOWN | TRUE |
| FALSE | UNKNOWN | FALSE | UNKNOWN |
| UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN |

그리고 이 글 전체를 관통하는 규칙 하나가 있습니다.

> `WHERE` 와 `ON`, `HAVING` 은 조건이 **TRUE인 행만** 남깁니다. FALSE와 UNKNOWN은 똑같이 버려집니다.

UNKNOWN이 FALSE처럼 취급되는 건 행을 거를 때뿐입니다. 그 위에 `NOT` 을 씌우면 FALSE는 TRUE가 되지만 UNKNOWN은 여전히 UNKNOWN입니다.
"조건을 뒤집으면 나머지가 나온다"는 직관이 NULL 앞에서 깨지는 이유가 이것입니다.

## NOT IN 하나에 NULL 하나

처음 예제를 그대로 재현해 봅니다.

```sql
CREATE TABLE children (
  id       INT PRIMARY KEY,
  name     VARCHAR(20),
  class_id INT NULL,
  allergy  VARCHAR(20) NULL
);
INSERT INTO children VALUES
  (1, '가', 10, '우유'), (2, '나', 10, NULL), (3, '다', 20, '땅콩'), (4, '라', NULL, NULL);

CREATE TABLE withdrawals (child_id INT NULL);
INSERT INTO withdrawals VALUES (3), (NULL);

SELECT id FROM children
WHERE id NOT IN (SELECT child_id FROM withdrawals);
-- Empty set
```

1, 2, 4가 나와야 할 것 같지만 결과는 비어 있습니다.

`NOT IN` 은 목록의 모든 값과 "같지 않다"를 AND로 묶은 것입니다. id가 1인 행을 풀어 쓰면 이렇습니다.

```sql
1 NOT IN (3, NULL)
-- = 1 <> 3 AND 1 <> NULL
-- = TRUE AND UNKNOWN
-- = UNKNOWN   → 버려짐
```

목록에 NULL이 하나라도 있으면 `<> NULL` 항이 UNKNOWN이 되고, AND 전체가 TRUE가 될 수 없습니다.
그래서 **어떤 행도 통과하지 못합니다.** 반대로 `IN` 은 OR로 묶이므로 일치하는 값이 있으면 TRUE가 되어 이 문제가 드러나지 않습니다.

```sql
SELECT 1 IN (1, NULL), 2 IN (1, NULL), 2 NOT IN (1, NULL);
-- 1, NULL, NULL
```

이 버그가 고약한 건 **데이터에 따라 나타난다**는 점입니다. 개발 DB에는 NULL이 없어서 테스트가 통과하고, 운영에 NULL 한 줄이 들어오는 날 목록이 사라집니다.
`child_id` 가 왜 NULL일 수 있었는지는 별개의 질문이지만, 쿼리가 그걸 이유로 전부를 숨기는 건 막아야 합니다.

### NOT EXISTS로 바꾼다

`NOT EXISTS` 는 "조건을 만족하는 행이 하나라도 있는가"만 봅니다. 서브쿼리의 `w.child_id = c.id` 가 UNKNOWN인 행은 그냥 매칭되지 않은 행으로 취급됩니다.

```sql
SELECT id FROM children c
WHERE NOT EXISTS (
  SELECT 1 FROM withdrawals w WHERE w.child_id = c.id
);
-- 1, 2, 4
```

의도한 결과이고, 서브쿼리 쪽 컬럼이 NULL을 허용하든 말든 같은 결과가 나옵니다.
**서브쿼리로 "제외"를 표현할 때는 `NOT EXISTS` 를 기본으로** 쓰는 편이 안전합니다.

### LEFT JOIN 안티 조인

같은 의미를 조인으로 쓸 수도 있습니다. 매칭되는 행이 없으면 오른쪽 컬럼이 NULL로 채워지는 성질을 이용합니다.

```sql
SELECT c.id
FROM children c
LEFT JOIN withdrawals w ON w.child_id = c.id
WHERE w.child_id IS NULL;
-- 1, 2, 4
```

여기서 `WHERE` 에 검사하는 컬럼은 **조인 조건에 쓰인 컬럼**이어야 합니다.
오른쪽 테이블에서 원래 NULL일 수 있는 다른 컬럼(예: `w.reason`)으로 검사하면, 매칭은 됐지만 그 값이 비어 있는 행까지 "없음"으로 섞여 들어옵니다.

### 그래도 NOT IN을 써야 한다면

서브쿼리에 NULL을 걸러내는 조건을 명시합니다.

```sql
SELECT id FROM children
WHERE id NOT IN (SELECT child_id FROM withdrawals WHERE child_id IS NOT NULL);
```

동작은 맞지만, 쿼리를 고치는 사람이 이 조건의 이유를 모르면 "불필요해 보인다"며 지우기 쉽습니다.
컬럼이 정말 NULL이면 안 되는 값이라면 쿼리가 아니라 스키마에서 `NOT NULL` 로 막는 게 근본적인 해결입니다.

> 세 가지 형태의 실행 계획은 MySQL 버전과 옵티마이저 설정에 따라 다릅니다. 최근 MySQL 8은 `NOT EXISTS` 와 `NOT IN` 을 안티 조인으로 바꿔 실행하기도 합니다.
> 성능을 근거로 형태를 고르기 전에 `EXPLAIN` 으로 실제 계획을 확인하세요. 의미가 맞는 쪽을 먼저 고르고, 성능은 그다음입니다.

## `<>` 는 NULL인 행을 조용히 뺀다

NOT IN만의 문제가 아닙니다. 더 자주 만나는 건 단순한 부정 조건입니다.

"우유 알레르기가 아닌 아이"를 뽑는다고 해봅시다.

```sql
SELECT id FROM children WHERE allergy <> '우유';
-- 3
```

2번과 4번은 알레르기 정보가 비어 있습니다. `NULL <> '우유'` 는 UNKNOWN이라 이 둘은 결과에서 빠집니다.
간식 메뉴를 고르는 화면이라면 "우유를 먹어도 되는 아이"에서 정보가 없는 아이가 빠지는 게 오히려 안전할 수 있습니다. 반대로 "알레르기 안내문을 받을 대상"을 거르는 쿼리라면 사람이 빠집니다.

어느 쪽이 맞는지는 도메인이 정합니다. 문제는 **쿼리를 쓴 사람이 그 결정을 의식하지 않았다는 것**입니다.
NULL을 포함하고 싶다면 그렇게 적어야 합니다.

```sql
-- 방법 1: 명시적으로 OR
SELECT id FROM children WHERE allergy <> '우유' OR allergy IS NULL;

-- 방법 2: NULL-safe 비교 연산자를 뒤집기
SELECT id FROM children WHERE NOT (allergy <=> '우유');
-- 둘 다 2, 3, 4
```

MySQL의 `<=>` 는 NULL을 일반 값처럼 비교합니다. `NULL <=> NULL` 은 1, `1 <=> NULL` 은 0이고, UNKNOWN을 돌려주지 않습니다.
표준 SQL의 `IS NOT DISTINCT FROM` 과 같은 의미인데, MySQL에서는 `<=>` 로 씁니다.

> `<=>` 는 MySQL·MariaDB 전용 문법입니다. PostgreSQL에서는 `IS NOT DISTINCT FROM` 을 씁니다.
> 여러 DB를 대상으로 하는 코드라면 `OR ... IS NULL` 형태가 가장 이식성이 좋습니다.

`NOT (조건)` 으로 감싼 부정 조건도 같습니다. `NOT (class_id = 10)` 은 3번만 돌려주고, 반이 배정되지 않은 4번은 빠집니다.
쿼리 빌더에서 "이 조건의 반대"를 만들 때 단순히 `NOT` 을 씌우는 구현이라면 이 함정을 그대로 물려받습니다.

## 애플리케이션에서 null을 바인딩할 때

SQL을 직접 쓸 때는 `IS NULL` 을 의식하게 되지만, 파라미터로 값을 넘길 때는 잊기 쉽습니다.
"반 필터" 같은 API에서 `classId` 가 null이면 "반 미배정 아이"를 보여주고 싶다고 합시다.

```typescript
const [rows] = await pool.execute(
  'SELECT id FROM children WHERE class_id = ?',
  [classId],   // classId === null
);
// rows = []
```

null은 SQL의 `NULL` 로 바인딩되고, 쿼리는 사실상 `class_id = NULL` 이 됩니다. 항상 UNKNOWN이라 결과는 늘 비어 있습니다.
에러가 나지 않으니 "미배정 아이가 없나 보다"로 넘어가기 쉽습니다.

`undefined` 는 또 다르게 동작합니다. mysql2 기준으로 확인해 보면 이렇습니다.

```typescript
// execute(): 서버 측 준비된 구문
await conn.execute('SELECT id FROM children WHERE class_id = ?', [undefined]);
// Error: Bind parameters must not contain undefined. To pass SQL NULL specify JS null

// query(): 클라이언트에서 SQL 문자열을 조립
conn.format('class_id = ?', [undefined]);
// 'class_id = NULL'  → 에러 없이 빈 결과
```

`execute()` 는 적어도 크게 실패하지만, `query()` 는 `undefined` 를 `NULL` 로 바꿔 넣고 조용히 빈 결과를 냅니다.
선택적 필터를 `req.query.classId` 에서 그대로 꺼내 넘기는 코드라면, 필터를 안 보낸 요청이 "전체"가 아니라 "0건"이 됩니다.

### 의도를 코드에 드러내기

"없음"을 세 가지로 나눠서 다루는 편이 명확합니다. 필터를 안 걸기, NULL인 것만, 특정 값만.

```typescript
type NullableFilter<T> =
  | { kind: 'any' }            // 조건 없음
  | { kind: 'null' }           // IS NULL
  | { kind: 'eq'; value: T };  // = ?

function whereNullable<T>(column: string, f: NullableFilter<T>) {
  switch (f.kind) {
    case 'any':  return { sql: '', params: [] as T[] };
    case 'null': return { sql: `${column} IS NULL`, params: [] as T[] };
    case 'eq':   return { sql: `${column} = ?`, params: [f.value] };
  }
}

// 쿼리 문자열에서 이 타입으로 바꾸는 경계는 한 곳에 둔다
function parseClassFilter(raw: string | undefined): NullableFilter<number> {
  if (raw === undefined || raw === '') return { kind: 'any' };
  if (raw === 'none') return { kind: 'null' };
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error(`invalid classId: ${raw}`);
  return { kind: 'eq', value: n };
}
```

`column` 은 코드 안의 상수만 받는다는 전제입니다. 사용자 입력을 컬럼 이름으로 넘기면 SQL 인젝션이 됩니다.

값과 NULL을 한 쿼리로 처리하고 싶다면 `<=>` 에 바인딩하는 방법도 있습니다.

```typescript
await pool.execute('SELECT id FROM children WHERE class_id <=> ?', [classId]);
// classId === null → 4번,  classId === 10 → 1, 2번
```

짧고 편하지만, "필터를 걸지 않음"은 여전히 표현하지 못합니다. 그리고 `null` 이 "미배정만"이라는 의미를 갖게 되므로 API 계약에 그렇게 적혀 있어야 합니다.
인덱스를 타는지는 `EXPLAIN` 으로 확인하세요.

## 집계 함수는 NULL을 건너뛴다

`COUNT(*)` 는 행을 세고, `COUNT(컬럼)` 은 그 컬럼이 NULL이 아닌 행을 셉니다.

```sql
SELECT COUNT(*), COUNT(allergy), COUNT(DISTINCT class_id) FROM children;
-- 4, 2, 2
```

`COUNT(DISTINCT class_id)` 가 3이 아니라 2인 것도 같은 이유입니다. NULL은 하나의 구별되는 값으로 세지 않습니다.

평균도 영향을 받습니다. `AVG` 는 NULL을 분모에서도 뺍니다.

```sql
SELECT AVG(class_id), SUM(class_id) / COUNT(*) FROM children;
-- 13.3333, 10.0000
```

어느 쪽이 맞는지는 NULL이 "모름"인지 "0"인지에 달려 있습니다. 출석 점수에서 NULL이 "아직 입력 안 함"이라면 `AVG` 가 맞고, "결석이라 0점"이라면 저장할 때부터 0이어야 합니다.
NULL에 두 의미를 섞어두면 어떤 집계도 맞출 수 없습니다.

### 빈 집합의 SUM은 0이 아니다

조건에 맞는 행이 하나도 없으면 `SUM` 은 0이 아니라 NULL을 돌려줍니다. `COUNT` 만 0입니다.

```sql
SELECT SUM(id), COALESCE(SUM(id), 0), COUNT(*) FROM children WHERE id > 100;
-- NULL, 0, 0
```

애플리케이션에서는 이게 `null` 로 도착합니다. 화면에 "합계: null"이 찍히거나, 다른 수와 더하다가 문제를 만듭니다.

```typescript
const [[row]] = await pool.query<RowDataPacket[]>(
  'SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE child_id = ?',
  [childId],
);
// mysql2는 DECIMAL을 기본적으로 문자열로 돌려준다: row.total === '0'
```

정수 컬럼의 `SUM` 도 결과 타입이 DECIMAL이라 mysql2에서는 기본적으로 문자열로 옵니다. 숫자로 받을지는 `decimalNumbers` 옵션과 정밀도 요구를 보고 정하세요.
금액을 JavaScript 숫자로 바꿀 때의 문제는 [금액 타입과 반올림](/blog/money-decimal-rounding-allocation/)에 정리했습니다.

## 함수 하나에 NULL이 섞이면 결과 전체가 NULL

대부분의 스칼라 함수는 인자 중 하나라도 NULL이면 NULL을 돌려줍니다.

```sql
SELECT CONCAT('반: ', class_id), GREATEST(1, class_id) FROM children WHERE id = 4;
-- NULL, NULL
```

`CONCAT` 으로 표시용 문자열을 만들면 한 컬럼이 비는 순간 전체가 사라집니다.
NULL을 건너뛰고 이어붙이려면 `CONCAT_WS` 를 쓰고, 기본값이 필요하면 `COALESCE` 로 감쌉니다.

```sql
SELECT CONCAT('반: ', COALESCE(class_id, '미배정')) FROM children;
SELECT CONCAT_WS(' / ', name, allergy) FROM children;   -- allergy가 NULL이면 이름만
```

`GREATEST`·`LEAST` 가 NULL을 돌려주는 것도 자주 놓칩니다. "두 날짜 중 늦은 쪽"을 구할 때 한쪽이 NULL이면 결과가 NULL이 됩니다.
DB마다 이 동작이 다르니(예: PostgreSQL은 NULL을 무시합니다) 쓰는 DB의 문서를 확인하세요.

## 정렬과 그룹에서의 NULL

비교에서는 NULL끼리 같지 않지만, `GROUP BY` 와 `DISTINCT` 는 NULL을 **하나의 그룹**으로 모읍니다.

```sql
SELECT class_id, COUNT(*) FROM children GROUP BY class_id;
-- NULL 1 / 10 2 / 20 1
```

정렬에서 MySQL은 NULL을 가장 작은 값처럼 다룹니다. 오름차순이면 맨 앞, 내림차순이면 맨 뒤입니다.

```sql
SELECT id, class_id FROM children ORDER BY class_id;
-- 4(NULL), 1, 2, 3
```

"반 순서대로, 미배정은 맨 뒤"를 원하면 MySQL에는 `NULLS LAST` 문법이 없으니 정렬 키를 하나 더 둡니다.

```sql
SELECT id, class_id FROM children ORDER BY class_id IS NULL, class_id;
-- 1, 2, 3, 4(NULL)
```

`class_id IS NULL` 은 0 또는 1이라 NULL인 행이 뒤로 갑니다. 다만 이 표현식 정렬은 인덱스 순서를 그대로 쓰지 못할 수 있습니다.

NULL이 섞인 컬럼을 정렬 키로 쓰는 커서 페이지네이션은 더 까다롭습니다. `WHERE class_id > ?` 같은 조건은 NULL 행을 영원히 건너뜁니다.
정렬 키는 NOT NULL 컬럼으로 고르는 편이 낫고, 그 이유는 [커서 기반 페이지네이션](/blog/cursor-pagination-keyset/)에서 다뤘습니다.

## 제약은 UNKNOWN을 통과시킨다

`WHERE` 는 TRUE만 통과시키지만, 제약 조건은 반대로 **FALSE만 거부**합니다. UNKNOWN은 통과합니다.

```sql
CREATE TABLE guardians (email VARCHAR(100) NULL, UNIQUE KEY (email));
INSERT INTO guardians VALUES (NULL), (NULL);   -- 둘 다 들어간다

CREATE TABLE profiles (age INT NULL, CHECK (age >= 0));
INSERT INTO profiles VALUES (NULL);            -- 들어간다
```

UNIQUE 인덱스에서 NULL은 서로 같지 않으니 여러 개가 공존합니다. "이메일은 유일해야 한다"를 UNIQUE로 막았다고 생각했는데, 빈 이메일 계정은 얼마든지 생깁니다.
이 성질을 soft delete와 엮어 활용하는 방법은 [소프트 삭제와 유니크 제약](/blog/soft-delete-unique-constraint/)에서 다뤘습니다.

`CHECK (age >= 0)` 도 NULL 앞에서는 UNKNOWN이라 통과합니다. 값이 반드시 있어야 한다면 CHECK가 아니라 `NOT NULL` 을 함께 걸어야 합니다.

> MySQL은 오래된 버전에서 `CHECK` 구문을 파싱만 하고 실제로 검사하지 않았습니다. 쓰는 버전에서 CHECK가 강제되는지 공식 문서로 확인하세요.

## 애초에 NULL을 허용할 것인가

위의 함정 대부분은 "이 컬럼이 NULL일 수 있다"는 사실에서 나옵니다. 그래서 가장 확실한 대응은 스키마에서 NULL을 줄이는 것입니다.
다만 NULL을 없애면 그 자리를 다른 값이 대신해야 하고, 거기에도 비용이 있습니다.

| 방식 | 장점 | 비용 |
| --- | --- | --- |
| `NULL` 허용 | "모름"을 정직하게 표현, 외래키와 잘 맞음 | 모든 부정 조건·집계·함수에서 NULL을 의식해야 함 |
| `NOT NULL DEFAULT ''` / `0` | 비교가 단순해짐 | 빈 문자열과 "모름"이 구분되지 않음, 0이 평균을 끌어내림 |
| 의미 있는 기본값 (`'none'` 등) | 상태를 명시적으로 표현 | 외래키 컬럼에는 쓸 수 없음, 값 목록 관리 필요 |
| 별도 테이블로 분리 | 없으면 행이 없음 — NULL 자체가 사라짐 | 조인이 늘어남 |

외래키 컬럼(`class_id`)은 "아직 배정 안 됨"을 표현할 다른 방법이 마땅치 않아 NULL이 자연스럽습니다.
반대로 문자열 상태 값이나 조인에 쓰이는 키, 정렬 키처럼 NULL의 의미가 애매한 컬럼은 `NOT NULL` 로 시작하는 편이 낫습니다. 나중에 NULL을 허용하는 건 쉽지만, 이미 섞인 NULL을 걷어내는 건 데이터 정리 작업이 됩니다.

어떤 컬럼이 NULL을 허용하고 실제로 얼마나 비어 있는지는 조회해 볼 수 있습니다.

```sql
-- NULL 허용 컬럼 목록
SELECT TABLE_NAME, COLUMN_NAME
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND IS_NULLABLE = 'YES'
ORDER BY TABLE_NAME, ORDINAL_POSITION;

-- 특정 컬럼의 실제 NULL 비율
SELECT COUNT(*) AS total, COUNT(*) - COUNT(class_id) AS nulls FROM children;
```

허용은 돼 있는데 실제로 NULL이 하나도 없는 컬럼은 `NOT NULL` 로 바꿀 후보입니다. 큰 테이블이라면 이 변경도 스키마 변경 작업이니 [온라인 스키마 변경](/blog/mysql-online-schema-change/)의 절차를 따릅니다.

## 정리

| 상황 | 일어나는 일 | 대응 |
| --- | --- | --- |
| `NOT IN (서브쿼리)` 에 NULL | 결과가 통째로 비어버림 | `NOT EXISTS` 또는 LEFT JOIN 안티 조인 |
| `col <> 값`, `NOT (col = 값)` | NULL 행이 빠짐 | 포함할지 정하고 `OR col IS NULL` 또는 `NOT (col <=> 값)` |
| `= ?` 에 null 바인딩 | 항상 0건 | `IS NULL` 분기 또는 `<=> ?`, 필터 없음과 구분 |
| `query()` 에 undefined | NULL로 바뀌어 0건 | 입력 경계에서 필터 타입으로 변환 |
| `COUNT(col)`, `AVG` | NULL 행이 분모·개수에서 빠짐 | NULL의 의미를 하나로 정하기 |
| 빈 집합의 `SUM` | 0이 아니라 NULL | `COALESCE(SUM(...), 0)` |
| `CONCAT`, `GREATEST` | 인자 하나가 NULL이면 전체 NULL | `COALESCE`, `CONCAT_WS` |
| UNIQUE, CHECK | NULL은 통과 | 필요하면 `NOT NULL` 을 함께 |

NULL 버그는 대부분 에러 없이 "결과가 조금 적다"로 나타납니다. 그래서 테스트 데이터에 일부러 NULL을 섞어두는 게 가장 값싼 방어입니다.
`NOT IN`, `<>`, `NOT (...)` 가 들어간 쿼리를 리뷰할 때 "이 컬럼이 NULL이면?"을 한 번 묻는 습관이 나머지를 막아줍니다.

{% comment %} TODO: 실제로 NULL 때문에 결과가 비거나 빠진 경험이 있다면 상황과 찾게 된 경위를 적어주세요 {% endcomment %}
