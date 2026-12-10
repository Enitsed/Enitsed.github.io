---
layout: post
title: "항목 하나를 끌어 옮겼는데 UPDATE가 수십 건 나간다 — 사용자가 정한 순서를 저장하는 방법"
date: 2026-12-11
tags: [backend, mysql, database, typescript, api]
excerpt: "드래그로 바꾼 순서를 DB에 저장하는 네 가지 방법을 비교합니다. 정수 위치를 밀어낼 때 유니크 키가 문장 중간에 터지는 이유와 UPDATE ... ORDER BY, 목록 전체 다시 쓰기, 간격을 둔 정수와 재번호, 문자열 키로 무한히 쪼개는 분수 인덱싱, 그리고 동시 이동과 API 설계까지."
---

목록의 순서를 사람이 정하는 화면은 흔합니다. 일과표 항목, 체크리스트, 메뉴, 즐겨찾기.
화면에서는 항목 하나를 끌어다 놓을 뿐인데, 서버에서는 그 아래 항목 전부의 번호가 바뀝니다.

처음엔 문제가 안 됩니다. 목록이 길어지고, 두 사람이 같은 목록을 동시에 고치기 시작하면 중복 키 에러와 뒤섞인 순서가 나옵니다.
순서를 무엇으로 표현하느냐에 따라 쓰기 비용과 동시성 문제가 다르게 생깁니다.

## 정수 위치를 밀어내는 방식

가장 먼저 떠올리는 스키마는 1부터 시작하는 연속된 위치 번호입니다.

```sql
CREATE TABLE activities (
  id        BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  board_id  BIGINT UNSIGNED NOT NULL,
  title     VARCHAR(200)    NOT NULL,
  position  INT UNSIGNED    NOT NULL,
  UNIQUE KEY uq_board_position (board_id, position)
);
```

7번째 항목을 2번째로 옮기면 2~6번이 한 칸씩 뒤로 밀립니다. 옮긴 거리만큼 행이 바뀝니다.
맨 아래 항목을 맨 위로 올리면 목록 전체가 갱신됩니다.

### 유니크 키가 문장 중간에 터진다

밀어내는 쿼리를 그대로 쓰면 이렇게 됩니다.

```sql
UPDATE activities
   SET position = position + 1
 WHERE board_id = 10 AND position >= 2 AND position < 7;
```

논리적으로는 문장이 끝난 뒤 중복이 없습니다. 그런데 MySQL은 유니크 제약을 **행 하나를 바꿀 때마다** 검사합니다.
2번을 3번으로 바꾸는 순간 기존 3번이 아직 남아 있으면 `ER_DUP_ENTRY` 가 납니다. 어떤 순서로 행을 읽느냐에 따라 되기도 하고 안 되기도 합니다.

MySQL의 단일 테이블 `UPDATE` 는 `ORDER BY` 를 받습니다. 바뀌는 방향의 끝에서부터 처리하게 하면 충돌이 생기지 않습니다.

```sql
-- 뒤로 밀 때(+1)는 큰 번호부터
UPDATE activities
   SET position = position + 1
 WHERE board_id = 10 AND position >= 2 AND position < 7
 ORDER BY position DESC;

-- 앞으로 당길 때(-1)는 작은 번호부터
UPDATE activities
   SET position = position - 1
 WHERE board_id = 10 AND position > 2 AND position <= 7
 ORDER BY position ASC;
```

> 이건 MySQL의 동작입니다. PostgreSQL은 `UPDATE` 에 `ORDER BY` 가 없고, 대신 제약을 `DEFERRABLE` 로 선언해 커밋 시점에 검사하게 하는 방법을 씁니다.
> 같은 쿼리를 다른 DB로 옮길 때 그대로 통하지 않습니다.

### 옮기는 행은 먼저 비켜둔다

옮기는 항목 자신도 문제입니다. 7번이 2번으로 가야 하는데, 밀어내기가 끝나기 전에는 2번 자리가 비어 있지 않고, 밀어내기 중에는 7번 자리가 필요합니다.
그래서 옮길 행을 아무도 쓰지 않는 번호(여기서는 0)로 먼저 빼둡니다.

```typescript
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';

export async function moveTo(
  conn: PoolConnection,
  boardId: number,
  itemId: number,
  to: number, // 1부터, 호출 전에 1..항목 수 범위인지 검증
) {
  await conn.beginTransaction();
  try {
    // 같은 목록의 재정렬을 한 줄로 세운다
    await conn.query('SELECT id FROM boards WHERE id = ? FOR UPDATE', [boardId]);

    const [rows] = await conn.query<RowDataPacket[]>(
      'SELECT position FROM activities WHERE id = ? AND board_id = ?',
      [itemId, boardId],
    );
    if (rows.length === 0) throw new Error('not found');
    const from = rows[0].position as number;
    if (from === to) {
      await conn.commit();
      return;
    }

    await conn.query('UPDATE activities SET position = 0 WHERE id = ?', [itemId]);

    if (from < to) {
      await conn.query(
        `UPDATE activities SET position = position - 1
          WHERE board_id = ? AND position > ? AND position <= ?
          ORDER BY position ASC`,
        [boardId, from, to],
      );
    } else {
      await conn.query(
        `UPDATE activities SET position = position + 1
          WHERE board_id = ? AND position >= ? AND position < ?
          ORDER BY position DESC`,
        [boardId, to, from],
      );
    }

    await conn.query('UPDATE activities SET position = ? WHERE id = ?', [to, itemId]);
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  }
}
```

`boards` 행에 `FOR UPDATE` 를 거는 건 같은 목록에 대한 재정렬을 직렬화하기 위해서입니다.
이게 없으면 두 이동이 서로 다른 범위를 동시에 밀어내다 데드락이나 중복 키로 끝납니다. 목록 단위의 "부모 행"이 있으면 그걸 잠그는 게 가장 단순합니다.

이 방식의 장점은 위치가 곧 화면의 순번이라는 점입니다. 단점은 비용이 옮긴 거리에 비례하고, **삭제할 때도** 뒤를 당겨야 한다는 점입니다.
삭제 때 당기지 않으면 구멍이 생기고, 그 순간부터 "position = 화면 순번"이라는 전제가 깨집니다.

## 목록이 작으면 통째로 다시 쓴다

반 목록이나 메뉴처럼 항목이 수십 개를 넘지 않는 목록이라면 더 단순한 길이 있습니다.
클라이언트가 바뀐 순서 전체를 id 배열로 보내고, 서버가 번호를 처음부터 다시 매깁니다.

```typescript
class ConflictError extends Error {} // 409로 변환되는 에러라고 가정

export async function replaceOrder(
  conn: PoolConnection,
  boardId: number,
  orderedIds: number[],
) {
  await conn.beginTransaction();
  try {
    await conn.query('SELECT id FROM boards WHERE id = ? FOR UPDATE', [boardId]);

    const [rows] = await conn.query<RowDataPacket[]>(
      'SELECT id FROM activities WHERE board_id = ?',
      [boardId],
    );
    const current = new Set(rows.map((r) => r.id as number));
    const sameSet =
      current.size === orderedIds.length &&
      new Set(orderedIds).size === orderedIds.length &&
      orderedIds.every((id) => current.has(id));
    if (!sameSet) throw new ConflictError('목록이 그 사이에 바뀌었습니다');

    if (orderedIds.length > 0) {
      const cases = orderedIds.map(() => 'WHEN ? THEN ?').join(' ');
      const params = orderedIds.flatMap((id, i) => [id, i + 1]);
      await conn.query(
        `UPDATE activities SET position = CASE id ${cases} END
          WHERE board_id = ? AND id IN (?)`,
        [...params, boardId, orderedIds],
      );
    }
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  }
}
```

`CASE` 한 문장이라 왕복은 한 번입니다. `IN (?)` 에 배열을 넘겨 목록으로 펼치는 건 `query()` 의 클라이언트 측 치환 동작이라, `execute()` 로 바꾸면 그대로 통하지 않습니다. 다만 이 문장도 행 단위로 유니크 검사를 받으므로, 이 방식을 쓸 거라면 `position` 의 유니크 키를 빼고 `(board_id, position)` 일반 인덱스로 두는 편이 편합니다.

집합 비교가 이 방식의 핵심입니다. 누군가 그 사이에 항목을 추가했는데 예전 배열로 덮어쓰면, 새 항목은 번호를 못 받고 남습니다.
보낸 id 집합이 현재와 다르면 409로 돌려보내고 클라이언트가 다시 불러오게 합니다.

> 이 방식은 마지막 저장이 이깁니다. 두 교사가 동시에 순서를 바꾸면 한쪽 변경이 통째로 사라집니다.
> 그게 문제라면 목록에 버전 컬럼을 두고 낙관적 잠금으로 거르는 방법을 같이 씁니다. [갱신 분실과 낙관적 잠금](/blog/optimistic-locking-lost-update/)에서 다룬 방식과 같습니다.

## 간격을 두고 사이에 끼운다

쓰기를 행 하나로 줄이고 싶다면 번호를 촘촘하게 매기지 않습니다. 1024, 2048, 3072처럼 간격을 두고, 사이에 넣을 때는 양옆의 중간값을 씁니다.

```text
A 1024   B 2048   C 3072
C를 A와 B 사이로 → (1024 + 2048) / 2 = 1536
A 1024   C 1536   B 2048
```

이동이 행 하나의 `UPDATE` 로 끝납니다. 대신 같은 자리에 계속 끼우면 간격이 반씩 줄어듭니다.
간격 1024는 같은 자리에 열 번 정도 끼우면 바닥나고, 그때는 목록 전체를 다시 번호 매겨야 합니다.

"그럼 실수(DOUBLE)를 쓰면 되지 않나" 싶지만 정밀도가 같은 문제를 늦출 뿐입니다. 1과 2 사이를 계속 반으로 나누면 52번쯤에서 중간값이 한쪽 끝과 같아집니다.

```typescript
let lo = 1, hi = 2, n = 0;
while (true) {
  const mid = (lo + hi) / 2;
  if (mid === lo || mid === hi) break;
  hi = mid;
  n++;
}
console.log(n); // 52
```

그러니 간격 방식은 **재번호를 언제 할지**까지가 설계입니다. 중간값이 한쪽과 같아지면 그 요청 안에서, 같은 잠금 아래 전체를 다시 매기면 됩니다.
재번호는 앞 절의 `CASE` 문장을 그대로 쓰되 `i + 1` 대신 `(i + 1) * 1024` 를 넣으면 됩니다.

이 방식에서는 `position` 에 유니크 키를 걸지 않는 게 보통입니다. 재번호 중의 행 단위 충돌을 피하고, 혹시 생긴 동점은 `ORDER BY position, id` 로 순서를 고정합니다.

## 문자열 키로 끝없이 쪼갠다

간격이 바닥나는 문제를 원천적으로 없애는 방법이 분수 인덱싱(fractional indexing)입니다.
위치를 숫자 대신 문자열로 두고, 그 문자열을 0과 1 사이의 소수점 아래 자릿수로 읽습니다. 자릿수는 필요하면 늘어나니 두 키 사이에는 항상 새 키가 존재합니다.

아래는 0~9, a~z 36개 문자를 쓰는 최소 구현입니다. `a` 는 앞쪽 키(맨 앞이면 빈 문자열), `b` 는 뒤쪽 키(맨 끝이면 `null`)입니다.

```typescript
const DIGITS = '0123456789abcdefghijklmnopqrstuvwxyz';

// a < b. 생성되는 키는 '0'으로 끝나지 않는다(그래야 사이가 항상 존재한다).
export function keyBetween(a: string, b: string | null): string {
  if (b !== null && !(a < b)) throw new Error(`invalid range: ${a} ${b}`);

  if (b !== null) {
    // 공통 접두사는 그대로 두고 나머지에서 중간을 찾는다
    let n = 0;
    while ((a[n] ?? '0') === b[n]) n++;
    if (n > 0) return b.slice(0, n) + keyBetween(a.slice(n), b.slice(n));
  }

  const da = a ? DIGITS.indexOf(a[0]) : 0;
  const db = b !== null ? DIGITS.indexOf(b[0]) : DIGITS.length;

  if (db - da > 1) return DIGITS[Math.round((da + db) / 2)];
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[da] + keyBetween(a.slice(1), null);
}

keyBetween('', null);  // 'i'  — 빈 목록의 첫 항목
keyBetween('i', null); // 'r'  — 맨 뒤에 추가
keyBetween('', 'i');   // '9'  — 맨 앞에 추가
keyBetween('a', 'b');  // 'ai' — 자리가 없으면 한 자리 늘린다
```

임의 위치에 2만 번 끼워 넣으면서 매번 `a < 새 키 < b` 를 확인하는 테스트로 검증한 코드입니다.
그래도 실서비스라면 테스트가 쌓인 라이브러리를 쓰는 편이 낫습니다. npm의 `fractional-indexing` 같은 패키지가 같은 아이디어를 더 다듬어 구현하고 있으니, 정확한 API는 해당 문서를 확인하세요.

### 비교 규칙이 전부다

이 방식은 **문자열을 바이트 순으로 비교한다**는 전제 위에 서 있습니다. 그래서 DB 컬럼의 콜레이션이 결과를 좌우합니다.

```sql
ALTER TABLE activities
  ADD COLUMN sort_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  ADD KEY idx_board_sort (board_id, sort_key, id);
```

테이블 기본값인 대소문자 무시 콜레이션을 그대로 쓰면, 대문자를 섞는 키 체계에서 `'a'` 와 `'A'` 가 같은 값이 됩니다.
위 구현은 소문자만 쓰지만, 라이브러리 중에는 대소문자를 섞어 62진수를 쓰는 것도 있습니다. 컬럼은 처음부터 바이너리 콜레이션으로 둡니다.

애플리케이션에서도 마찬가지입니다. 키를 정렬할 때 `localeCompare` 나 `Intl.Collator` 를 쓰면 안 되고, `<` 비교나 기본 `sort()` 를 써야 합니다.
로케일 비교는 사람에게 자연스러운 순서를 주려고 만든 것이라 바이트 순서와 다릅니다.

### 키는 조금씩 길어진다

같은 자리에 반복해서 끼우면 키가 길어집니다. 위 구현으로 맨 끝에 100번 연속 추가하면 키가 20자, 맨 앞에 100번 넣으면 17자가 됩니다.
보통의 편집 패턴에서는 짧게 유지되지만, 상한을 정하고 넘으면 다시 발급하는 경로는 있어야 합니다.

```typescript
// n개의 키를 균등한 간격으로 새로 발급한다
export function evenKeys(n: number): string[] {
  const base = DIGITS.length;
  let width = 1;
  while (base ** width < 2 * (n + 1)) width++;
  const space = base ** width;

  return Array.from({ length: n }, (_, i) => {
    const v = Math.floor(((i + 1) * space) / (n + 1));
    return v.toString(base).padStart(width, '0').replace(/0+$/, '');
  });
}
```

`toString(36)` 은 0~9, a~z 소문자를 쓰므로 위 `DIGITS` 와 순서가 같습니다. 끝의 `0` 을 떼는 건 "0으로 끝나지 않는다"는 전제를 지키기 위해서입니다.

## 동시에 같은 자리로 옮기면

간격 방식과 문자열 키 방식은 이동 하나가 행 하나만 건드리니 잠금이 필요 없어 보입니다. 그렇지 않습니다.

두 사람이 같은 두 항목 사이에 각자 다른 항목을 끼우면, 둘 다 같은 이웃을 읽고 **같은 키**를 계산합니다.
둘 다 저장에 성공하고, 두 항목의 순서는 키가 아니라 그다음 정렬 기준이 정합니다. 그래서 `ORDER BY sort_key, id` 처럼 동점 처리 기준이 반드시 있어야 합니다.

동점을 아예 막고 싶으면 이웃을 읽는 순간부터 같은 목록의 이동을 직렬화합니다. 위에서 쓴 부모 행 잠금이 그대로 통합니다.

```typescript
export async function moveAfter(
  conn: PoolConnection,
  boardId: number,
  itemId: number,
  afterId: number | null, // null이면 맨 앞
) {
  if (afterId === itemId) throw new Error('invalid move');

  await conn.beginTransaction();
  try {
    await conn.query('SELECT id FROM boards WHERE id = ? FOR UPDATE', [boardId]);

    let lower = '';
    if (afterId !== null) {
      const [rows] = await conn.query<RowDataPacket[]>(
        'SELECT sort_key FROM activities WHERE id = ? AND board_id = ?',
        [afterId, boardId],
      );
      if (rows.length === 0) throw new ConflictError('기준 항목이 사라졌습니다');
      lower = rows[0].sort_key as string;
    }

    // 바로 뒤 이웃은 서버가 직접 찾는다(옮기는 자신은 제외)
    const [next] = await conn.query<RowDataPacket[]>(
      `SELECT sort_key FROM activities
        WHERE board_id = ? AND sort_key > ? AND id <> ?
        ORDER BY sort_key, id
        LIMIT 1`,
      [boardId, lower, itemId],
    );
    const upper = next.length > 0 ? (next[0].sort_key as string) : null;

    const key = keyBetween(lower, upper);
    await conn.query(
      'UPDATE activities SET sort_key = ? WHERE id = ? AND board_id = ?',
      [key, itemId, boardId],
    );
    await conn.commit();
    return key;
  } catch (e) {
    await conn.rollback();
    throw e;
  }
}
```

잠금 구간은 짧은 조회 두 번과 갱신 한 번이라, 정수 밀어내기처럼 범위 전체를 쥐고 있지 않습니다.
여러 사람이 실시간으로 같은 목록을 편집하는 협업 도구라면 서버 잠금 없이 동점을 허용하고 무작위 접미사로 충돌 확률을 낮추는 설계도 있지만, 보통의 업무 화면에는 과합니다.

## API는 인덱스가 아니라 이웃을 받는다

`moveAfter` 가 `{ to: 3 }` 이 아니라 `{ afterId }` 를 받는 데에는 이유가 있습니다.

클라이언트의 "3번째"는 그 화면을 불러온 시점의 3번째입니다. 그 사이에 다른 사람이 앞쪽 항목을 지우거나 추가했다면 서버의 3번째는 다른 자리입니다.
"이 항목 뒤에"는 그런 변화에 덜 흔들립니다. 기준 항목이 사라졌을 때만 409로 돌려보내면 됩니다.

양쪽 이웃(`afterId`, `beforeId`)을 다 받는 설계도 있습니다. 그러면 서버가 "두 항목이 지금도 붙어 있는가"를 확인해 클라이언트 화면이 낡았는지 감지할 수 있습니다.
대신 그 사이에 항목이 하나만 추가돼도 이동이 거절되니, 얼마나 엄격하게 굴지는 화면의 성격에 맞춰 고릅니다.

응답에는 새 키나 위치를 돌려주고, 클라이언트는 목록 전체를 다시 불러오기보다 그 값으로 자기 상태를 고칩니다.
낙관적으로 먼저 화면을 바꿨다가 409를 받으면 서버 목록으로 되돌리는 흐름이 사용자에게 가장 덜 거슬립니다.

## 어떤 걸 고를까

| | 정수 밀어내기 | 통째로 다시 쓰기 | 간격 + 재번호 | 문자열 키 |
| --- | --- | --- | --- | --- |
| 이동 1회 쓰기 | 옮긴 거리만큼 | 목록 전체(한 문장) | 대개 1행, 가끔 전체 | 1행, 드물게 재발급 |
| 위치 = 화면 순번 | 예 | 예 | 아니오 | 아니오 |
| 유니크 키 | 가능(`ORDER BY` 필요) | 빼는 편이 편함 | 보통 없음 | 보통 없음 |
| 숨은 비용 | 삭제 때도 당기기 | 마지막 저장이 이김 | 재번호 시점 설계 | 콜레이션·키 길이 관리 |
| 어울리는 곳 | 짧은 목록, 순번 표시 필요 | 수십 개 이하 설정 목록 | 대부분의 업무 목록 | 긴 목록, 잦은 편집 |

항목이 수십 개를 넘지 않는 목록이라면 통째로 다시 쓰는 방식이 가장 단순하고 버그가 적습니다. 행 수십 개 갱신은 DB에 부담이 되지 않습니다.
목록이 길어지거나 이동이 잦으면 간격 방식이나 문자열 키로 넘어가되, 어느 쪽이든 **같은 목록의 이동을 무엇으로 직렬화할지**와 **동점을 무엇으로 깰지**는 따로 정해야 합니다.

순서도 데이터입니다. 화면에서는 끌어다 놓는 한 번의 동작이지만, 서버에서는 동시성과 정렬 규칙을 같이 설계해야 하는 쓰기입니다.
