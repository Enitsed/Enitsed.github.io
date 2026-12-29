---
layout: post
title: "반 아이 목록이 중간에서 끊긴다 — GROUP_CONCAT의 길이 제한과 경고로만 남는 잘림"
date: 2026-12-30
tags: [mysql, database, backend, sql, typescript]
excerpt: "MySQL GROUP_CONCAT은 결과가 group_concat_max_len(기본 1024바이트)을 넘으면 오류 없이 잘라서 돌려주고 경고 하나만 남깁니다. 숫자 ID가 중간에서 잘려 다른 ID처럼 보이는 경우, SELECT와 INSERT…SELECT에서 동작이 갈리는 지점, 드라이버가 경고를 보여주지 않는 이유, 길이를 늘리는 세 가지 방법과 그 부작용, 잘림을 잡아내는 검사, JSON_ARRAYAGG와 애플리케이션 집계로 옮기는 선택지를 MySQL 8.0에서 확인한 결과로 정리한다."
---

반별로 아이 ID를 한 줄씩 묶어 내려주는 쿼리가 있습니다. 개발 DB에서는 멀쩡했는데, 아이가 많은 기관에서는 목록 뒤쪽이 사라집니다.
에러 로그에는 아무것도 없습니다. MySQL이 결과를 **조용히 잘라서** 정상 응답으로 돌려줬기 때문입니다.

`GROUP_CONCAT` 은 편해서 자주 쓰이지만, 결과 길이에 상한이 있고 그 상한을 넘었을 때 오류 대신 경고 하나만 남깁니다.
이 글의 SQL 결과는 모두 MySQL 8.0 컨테이너에서 직접 돌려본 것입니다.

## 무엇이 잘리는가

`GROUP_CONCAT` 결과의 최대 길이는 시스템 변수 `group_concat_max_len` 이 정합니다. 기본값은 **1024**이고, 단위는 글자가 아니라 **바이트**입니다.

```sql
SELECT @@group_concat_max_len;  -- 1024
```

ID 10000부터 10400까지 401개를 묶어보면 이렇게 됩니다.

```sql
SELECT RIGHT(GROUP_CONCAT(id ORDER BY id), 20) AS tail
FROM big;
```

```text
tail
167,10168,10169,1017
```

마지막 값이 `10170` 이 아니라 `1017` 입니다. 1024바이트째에서 숫자 하나가 반으로 잘렸습니다.
이게 이 문제에서 가장 나쁜 부분입니다. 잘린 결과가 **형식상 멀쩡한 ID 목록**이라서, 애플리케이션이 `split(',')` 해서 그대로 쓰면 존재하지 않거나, 더 나쁘게는 **엉뚱한 다른 행을 가리키는 ID**가 섞여 들어갑니다.

ID가 1부터 시작하는 테이블에서는 경계가 쉼표에 걸려 `…,282,283,` 처럼 끝에 쉼표가 남기도 했습니다. 어디서 잘리느냐는 데이터에 따라 달라집니다.

### 바이트 단위라서 한글은 더 빨리 잘린다

utf8mb4에서 한글 한 글자는 3바이트입니다. 같은 1024바이트에 들어가는 글자 수가 영문의 3분의 1 정도로 줄어듭니다.

```sql
SELECT CHAR_LENGTH(GROUP_CONCAT(name)) AS chars,
       LENGTH(GROUP_CONCAT(name))      AS bytes
FROM child;
```

```text
chars  bytes
592    1024
```

`아이1000` 같은 짧은 이름도 592자에서 끊겼습니다. 이름만 묶는 쿼리라면 "100명쯤이면 괜찮겠지"라는 감이 바로 틀립니다.

## 오류인가 경고인가 — 문장에 따라 다르다

잘림이 일어나면 서버는 경고 1260을 남깁니다.

```text
Warning  1260  Row 206 was cut by GROUP_CONCAT()
```

그런데 같은 잘림이 문장 종류와 `sql_mode` 에 따라 오류가 되기도 합니다. 기본 `sql_mode`(`STRICT_TRANS_TABLES` 포함)에서 확인한 결과입니다.

| 문장 | 엄격 모드 | 엄격 모드 아님 |
| --- | --- | --- |
| `SELECT … GROUP_CONCAT(…)` | 경고, 잘린 결과 반환 | 경고, 잘린 결과 반환 |
| `INSERT INTO … SELECT GROUP_CONCAT(…)` | **ERROR 1260** | 경고, 잘린 값 저장 |
| `CREATE TABLE … AS SELECT GROUP_CONCAT(…)` | **ERROR 1260** | 경고, 잘린 값 저장 |

엄격 모드는 **데이터를 바꾸는 문장**에만 적용됩니다. 그래서 잘린 값이 테이블에 들어가는 것은 막아주지만, 애플리케이션으로 내려가는 `SELECT` 결과는 막아주지 않습니다.
실무에서 `GROUP_CONCAT` 은 대부분 조회 API에 쓰이니, 엄격 모드를 켜뒀다고 안심할 수 없습니다.

> 엄격 모드와 컬럼 길이 초과 자체는 [요청 크기 제한 글](/blog/request-body-size-limit-413/)에서 다뤘습니다. 여기서는 집계 함수 결과에 한정합니다.

## 애플리케이션은 왜 경고를 못 보는가

mysql2로 `SELECT` 를 실행하면 돌아오는 것은 `[rows, fields]` 입니다. `INSERT` 같은 문장은 `ResultSetHeader` 에 `warningStatus` 가 실려 오지만, `SELECT` 결과에는 경고 개수가 들어 있지 않습니다.
이 글을 쓰면서 mysql2 3.x로 확인했을 때도, 잘린 `GROUP_CONCAT` 결과는 1024자짜리 문자열로 아무 표시 없이 돌아왔습니다.

경고를 보려면 같은 커넥션에서 바로 다음에 `SHOW WARNINGS` 를 실행해야 합니다. 여기에 함정이 둘 있습니다.

첫째, **같은 커넥션**이어야 합니다. 풀에서 `pool.query()` 를 두 번 부르면 서로 다른 커넥션으로 갈 수 있고, 그러면 빈 결과가 나옵니다.

둘째, 순서입니다. `SELECT @@warning_count` 로 개수를 먼저 확인한 다음 `SHOW WARNINGS` 를 실행했더니, 개수는 1인데 `SHOW WARNINGS` 는 빈 배열이었습니다. 진단 영역이 앞의 문장으로 비워진 것입니다. 내용을 보려면 `SHOW WARNINGS` 를 바로 부릅니다.

```typescript
import type { Pool, RowDataPacket } from "mysql2/promise";

type Warning = { Level: string; Code: number; Message: string };

export async function queryWithWarnings<T extends RowDataPacket[]>(
  pool: Pool,
  sql: string,
  params: unknown[] = [],
): Promise<{ rows: T; warnings: Warning[] }> {
  const conn = await pool.getConnection();
  try {
    const [rows] = await conn.query<T>(sql, params);
    // 같은 커넥션에서, 다른 문장을 끼우지 않고 바로 조회한다
    const [warnings] = await conn.query<(Warning & RowDataPacket)[]>("SHOW WARNINGS");
    return { rows, warnings };
  } finally {
    conn.release();
  }
}
```

모든 쿼리에 이걸 붙이면 왕복이 두 배가 됩니다. `GROUP_CONCAT` 을 쓰는 몇몇 쿼리에만 쓰거나, 아래의 결과 검사로 대신하는 편이 현실적입니다.

## 길이를 늘리는 세 가지 방법

가장 먼저 떠오르는 해결은 상한을 올리는 것입니다. 어디서 올리느냐에 따라 영향 범위가 다릅니다.

### 서버 전역

```sql
SET GLOBAL group_concat_max_len = 1048576;
```

`SET GLOBAL` 은 재시작하면 사라지므로 설정 파일이나 RDS라면 파라미터 그룹에서 바꿔야 유지됩니다. 또 **이미 열려 있는 커넥션의 세션 값은 바뀌지 않습니다.** 커넥션 풀이 오래 붙잡고 있는 커넥션은 옛 값으로 계속 돕니다.

모든 쿼리의 상한이 같이 올라가니, 의도하지 않은 곳에서 큰 결과를 만들 여지도 같이 커집니다.

### 커넥션을 만들 때 세션 값으로

애플리케이션 쪽에서 통제하고 싶다면 풀이 새 커넥션을 만들 때 세션 변수를 설정합니다.

```typescript
import mysql from "mysql2/promise";

const pool = mysql.createPool({ /* host, user, ... */ });

// 'connection' 이벤트는 풀이 물리 커넥션을 새로 만들 때 한 번 발생한다
pool.on("connection", (conn) => {
  conn.query("SET SESSION group_concat_max_len = 1048576");
});
```

풀 크기만큼 동시에 쿼리를 날려 각 커넥션의 `@@group_concat_max_len` 을 확인해보면 모두 바뀐 값이 나옵니다.
이벤트로 넘어오는 커넥션은 콜백 방식 객체라서 `await` 없이 호출합니다. 같은 커넥션의 문장은 순서대로 실행되므로 첫 쿼리보다 먼저 적용됩니다.

반대로 하지 말아야 할 것은 **빌려온 커넥션에서 `SET SESSION` 을 하고 돌려주는 것**입니다. 세션 값은 커넥션에 남아서, 그 커넥션을 다음에 빌려간 전혀 다른 코드에 그대로 적용됩니다.

### 문장 하나에만 — SET_VAR 힌트

MySQL 8.0에는 문장 하나에만 시스템 변수를 바꿔 적용하는 옵티마이저 힌트가 있습니다.

```sql
SELECT /*+ SET_VAR(group_concat_max_len = 1048576) */
       class_id, GROUP_CONCAT(id ORDER BY id) AS ids
FROM child
GROUP BY class_id;
```

실행한 뒤 `@@group_concat_max_len` 은 다시 1024 그대로입니다. 영향 범위가 그 쿼리 하나로 끝나서 세 방법 중 가장 국소적입니다.

> 힌트는 `SELECT` 키워드 바로 뒤에 둬야 하고, 어떤 변수를 `SET_VAR` 로 바꿀 수 있는지는 버전별 MySQL 문서의 옵티마이저 힌트 항목에서 확인하세요. 쿼리 빌더나 ORM이 주석을 지우거나 옮기는지도 실제 나가는 SQL로 확인해야 합니다.

### 늘려도 상한은 남는다

어느 방법이든 상한을 **올리는** 것이지 없애는 것이 아닙니다. 데이터가 계속 늘면 언젠가 다시 닿습니다.
그래서 상한을 올리는 것과 별개로, 잘렸을 때 알아차리는 장치가 있어야 합니다.

## 잘림을 잡아내는 검사

경고를 따로 조회하지 않고도 결과만으로 잘림을 알 수 있습니다. 같은 그룹의 행 수를 함께 받아서, 묶인 원소 수와 비교하면 됩니다.

```sql
SELECT class_id,
       COUNT(*)                     AS cnt,
       GROUP_CONCAT(id ORDER BY id) AS ids
FROM child
GROUP BY class_id;
```

```typescript
type Row = { class_id: number; cnt: number; ids: string | null };

function parseIds(row: Row): number[] {
  const parts = row.ids ? row.ids.split(",") : [];
  if (parts.length !== row.cnt) {
    // 숫자가 중간에서 잘려도 원소 수가 줄어드므로 여기서 걸린다
    throw new Error(
      `GROUP_CONCAT truncated: class_id=${row.class_id} expected=${row.cnt} got=${parts.length}`,
    );
  }
  return parts.map(Number);
}
```

`1017` 처럼 잘린 마지막 원소도 원소 하나로 세어지지만, 그 뒤의 원소들이 통째로 빠지기 때문에 개수가 맞지 않습니다.
`GROUP_CONCAT(DISTINCT id)` 를 쓴다면 비교 대상도 `COUNT(DISTINCT id)` 로 맞춰야 합니다. `NULL` 값은 `GROUP_CONCAT` 에서 빠지므로 `COUNT(컬럼)` 과 비교하는 것이 맞습니다.

### 구분자가 값 안에 있을 때

숫자 ID가 아니라 이름이나 메모를 묶는다면 문제가 하나 더 있습니다. 값 안에 쉼표가 있으면 `split` 결과가 틀어집니다.
`SEPARATOR` 로 구분자를 바꿀 수는 있지만, 어떤 문자를 골라도 사용자 입력 안에 그 문자가 들어갈 가능성은 남습니다. 이스케이프 규칙이 없는 문자열 직렬화이기 때문입니다.

## 다른 선택지

### JSON_ARRAYAGG

MySQL 8.0의 `JSON_ARRAYAGG` 는 결과를 JSON 배열로 만듭니다. 구분자 문제가 없고, 객체도 담을 수 있습니다.

```sql
SELECT class_id,
       JSON_ARRAYAGG(JSON_OBJECT('id', id, 'name', name)) AS children
FROM child
GROUP BY class_id;
```

길이 제한도 다르게 걸립니다. `group_concat_max_len` 을 1024로 둔 채 401개를 묶었을 때 결과는 1806바이트로 잘리지 않았습니다.
대신 결과가 `max_allowed_packet` 을 넘으면 **잘린 문자열이 아니라 `NULL`** 이 되고, `Result of json_arrayagg() was larger than max_allowed_packet` 경고가 남았습니다. 상한이 사라진 게 아니라 더 큰 곳으로 옮겨갔고, 넘었을 때의 모양이 다릅니다.

mysql2는 JSON 타입 컬럼을 자동으로 파싱해서 배열로 돌려줍니다. 다만 `JSON_ARRAYAGG(id ORDER BY id)` 는 문법 오류였습니다. **원소 순서를 보장받을 수 없으니** 순서가 필요하면 애플리케이션에서 정렬합니다.

### 집계를 애플리케이션으로 옮기기

가장 단순한 선택은 DB에서 묶지 않는 것입니다. 행을 그대로 받아서 애플리케이션에서 그룹으로 나눕니다.

```typescript
type ChildRow = { class_id: number; id: number; name: string };

const [rows] = await pool.query<(ChildRow & RowDataPacket)[]>(
  "SELECT class_id, id, name FROM child WHERE class_id IN (?) ORDER BY class_id, id",
  [classIds],
);

const byClass = new Map<number, ChildRow[]>();
for (const row of rows) {
  const list = byClass.get(row.class_id) ?? [];
  list.push(row);
  byClass.set(row.class_id, list);
}
```

전송되는 바이트는 반 ID가 행마다 반복되는 만큼 늘지만, 길이 상한도, 구분자 문제도, 잘림 경고도 없습니다. 순서도 `ORDER BY` 로 그대로 보장됩니다.
결과가 정말 커질 수 있는 쿼리라면 이쪽이 [대용량 내보내기](/blog/large-export-streaming-memory/)처럼 스트리밍으로 넘어가기도 쉽습니다.

## 언제 무엇을 쓸 것인가

| 방법 | 잘림 | 구분자 문제 | 순서 | 영향 범위 |
| --- | --- | --- | --- | --- |
| `GROUP_CONCAT` 기본값 | 1024바이트에서 조용히 | 있음 | `ORDER BY` 가능 | — |
| `GROUP_CONCAT` + `SET_VAR` | 올린 상한에서 조용히 | 있음 | `ORDER BY` 가능 | 문장 하나 |
| `GROUP_CONCAT` + 세션·전역 설정 | 올린 상한에서 조용히 | 있음 | `ORDER BY` 가능 | 커넥션·서버 전체 |
| `JSON_ARRAYAGG` | `max_allowed_packet` 초과 시 `NULL` | 없음 | 보장 안 됨 | — |
| 애플리케이션 집계 | 없음 | 없음 | `ORDER BY` 로 보장 | — |

관리자 화면에서 한 번 보는 진단 쿼리라면 `GROUP_CONCAT` 은 여전히 편합니다. 잘려도 사람이 보고 알아차리니까요.
문제는 결과를 **코드가 다시 파싱해서 다음 동작에 쓰는** 경우입니다. 그때는 최소한 개수 비교를 붙이고, 가능하면 애플리케이션 집계나 `JSON_ARRAYAGG` 로 옮기는 편이 낫습니다.

{% comment %} TODO: 실제 서비스 코드에서 GROUP_CONCAT을 쓰는 쿼리를 점검한 결과나 운영 DB의 group_concat_max_len 설정값이 있다면 덧붙여주세요 {% endcomment %}

마지막으로 운영 DB에서 한 번 확인해볼 만한 것입니다. 코드베이스에서 `GROUP_CONCAT` 을 검색하고, 그 결과를 `split` 하는 곳이 있는지 보세요.
그리고 그 쿼리가 다루는 그룹 중 가장 큰 것이 지금 몇 바이트인지 `LENGTH()` 로 재보면, 상한까지 얼마나 남았는지 바로 나옵니다.
