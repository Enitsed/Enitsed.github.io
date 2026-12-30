---
layout: post
title: "1월 31일에 한 달을 더했더니 3월 3일이 나온다 — 월 단위 날짜 계산과 말일"
date: 2026-12-31
tags: [backend, typescript, mysql, database, api]
excerpt: "'한 달 뒤'는 도구마다 답이 다릅니다. JavaScript Date는 넘친 날짜를 다음 달로 밀고, MySQL·PostgreSQL·date-fns는 말일로 맞추지만, 개월 수를 세는 쪽은 또 제각각입니다. 클램프가 결합법칙을 깨뜨려 갱신일이 28일로 내려앉는 과정, 기준일에서 매번 다시 계산하는 방법, 덧셈과 차이 계산을 같은 규칙으로 맞춘 TypeScript 함수, 반열린 구간으로 기간을 저장하는 법을 MySQL 8.0과 PostgreSQL 16에서 확인한 결과로 정리한다."
---

1월 31일에 시작한 월 구독의 다음 결제일은 언제일까요? 2월 28일이라고 답하는 사람이 많습니다.
그럼 그다음은요? 3월 28일이라고 답하는 코드와 3월 31일이라고 답하는 코드가 같은 서비스 안에 섞여 있으면, 결제일이 매달 조금씩 내려앉습니다.

월은 길이가 일정하지 않은 단위라서, "한 달 더하기"는 정의를 정해야만 답이 나옵니다. 문제는 그 정의를 도구마다 따로 정해두었다는 점입니다.
이 글의 SQL 결과는 MySQL 8.0과 PostgreSQL 16 컨테이너에서, JavaScript 결과는 Node.js 22에서 직접 돌려본 것입니다.

## 같은 "한 달 뒤"에 답이 둘이다

JavaScript `Date` 로 한 달을 더하는 가장 흔한 코드부터 보겠습니다.

```javascript
const d = new Date(2025, 0, 31);   // 2025-01-31 (월은 0부터)
d.setMonth(d.getMonth() + 1);
console.log(d.toDateString());     // Mon Mar 03 2025
```

2월 31일을 만들려다 보니 2월에 없는 3일이 **다음 달로 넘쳐서** 3월 3일이 됩니다. 윤년인 2024년이면 3월 2일입니다.
`Date` 는 날짜 필드를 넘치게 두는 것으로 정의돼 있어서, 이건 버그가 아니라 명세대로의 동작입니다.

나머지 도구는 대부분 **말일로 맞춥니다(클램프).**

```sql
-- MySQL 8.0
SELECT DATE_ADD('2025-01-31', INTERVAL 1 MONTH);   -- 2025-02-28
SELECT DATE_ADD('2024-01-31', INTERVAL 1 MONTH);   -- 2024-02-29

-- PostgreSQL 16
SELECT ('2025-01-31'::date + interval '1 month')::date;  -- 2025-02-28
```

```javascript
addMonths(new Date(2025, 0, 31), 1);                  // date-fns: 2025-02-28
DateTime.fromISO('2025-01-31').plus({ months: 1 });   // luxon:    2025-02-28
dayjs('2025-01-31').add(1, 'month');                  // dayjs:    2025-02-28
```

| 도구 | 2025-01-31 + 1개월 |
| --- | --- |
| JavaScript `Date#setMonth` | 2025-03-03 (넘침) |
| MySQL `DATE_ADD` | 2025-02-28 |
| PostgreSQL `+ interval` | 2025-02-28 |
| date-fns `addMonths` | 2025-02-28 |
| luxon `plus` | 2025-02-28 |
| dayjs `add` | 2025-02-28 |

여기까지만 보면 "`Date` 로 직접 더하지 말고 라이브러리나 DB에 맡기면 된다"로 끝날 것 같습니다.
그런데 클램프에도 대가가 있고, 개월 수를 **세는** 쪽으로 가면 클램프를 쓰는 도구들끼리도 답이 갈립니다.

## 클램프의 대가: 더하는 순서에 따라 답이 바뀐다

1월 31일에 1개월을 두 번 더한 것과 2개월을 한 번 더한 것을 비교해보면 이렇습니다.

```sql
SELECT DATE_ADD(DATE_ADD('2025-01-31', INTERVAL 1 MONTH), INTERVAL 1 MONTH) AS twice,  -- 2025-03-28
       DATE_ADD('2025-01-31', INTERVAL 2 MONTH)                               AS once;   -- 2025-03-31
```

첫 덧셈에서 2월 28일로 맞춰지는 순간 **원래 날짜가 31일이었다는 정보가 사라집니다.** 그다음부터는 28일에서 출발하니 계속 28일입니다.
PostgreSQL도 `+ interval '1 month' + interval '1 month'` 는 3월 28일이었습니다.

되돌리기도 성립하지 않습니다.

```sql
SELECT DATE_SUB('2025-02-28', INTERVAL 1 MONTH);  -- 2025-01-28, 31일이 아니다
```

이 성질이 실제로 문제가 되는 곳은 "다음 날짜"를 컬럼 하나에 저장해두고, 매 회차마다 그 값에 한 달을 더해 덮어쓰는 코드입니다.

```sql
-- 매달 갱신이 끝날 때마다
UPDATE subscription
SET next_renewal = DATE_ADD(next_renewal, INTERVAL 1 MONTH)
WHERE id = ?;
```

1월 31일 시작 구독에 이걸 세 번 돌리면 2월 28일 → 3월 28일 → **4월 28일**이 됩니다. 4월은 30일까지 있는데도요.
한 번 내려앉은 날짜는 다시 올라오지 않습니다. 29일, 30일, 31일에 시작한 계약은 2월을 한 번 지나는 순간 전부 28일 계약이 됩니다.

## 개월 수를 세는 쪽은 또 다르다

덧셈의 반대 방향, "두 날짜 사이가 몇 개월인가"는 도구마다 답이 더 크게 다릅니다.
1월 31일부터 2월 28일까지를 세어본 결과입니다.

```sql
-- MySQL 8.0
SELECT TIMESTAMPDIFF(MONTH, '2025-01-31', '2025-02-28');   -- 0

-- PostgreSQL 16
SELECT age('2025-02-28'::date, '2025-01-31'::date);         -- 28 days
```

```javascript
differenceInMonths(new Date(2025, 1, 28), new Date(2025, 0, 31));    // date-fns: 1
DateTime.fromISO('2025-02-28').diff(DateTime.fromISO('2025-01-31'), 'months').months; // luxon: 1
dayjs('2025-02-28').diff(dayjs('2025-01-31'), 'month');               // dayjs:    1
```

MySQL은 `DATE_ADD('2025-01-31', INTERVAL 1 MONTH)` 가 2월 28일이라고 답하면서, 같은 두 날짜 사이가 **0개월**이라고 합니다. 시작일의 일(31)보다 끝 날짜의 일(28)이 작으니 한 달이 안 찼다고 보는 겁니다.
PostgreSQL `age()` 도 0개월 28일입니다.

반면 date-fns는 2월 28일이 그 달의 말일이라는 점을 따로 처리해서 1을 돌려줍니다. 같은 date-fns로 2월 27일까지 세면 0입니다.
luxon은 한 단위만 요청하면 소수 개월을 돌려줍니다. 2월 27일까지는 `0.964…` 같은 값이 나와서, 내림을 할지 반올림을 할지가 다시 호출하는 쪽 몫이 됩니다.

> 위 결과는 date-fns 4.x, luxon 3.x, dayjs 1.11 에서 확인한 것입니다. 월 차이 계산의 경계 처리는 라이브러리마다 다르고 버전에 따라 바뀔 수도 있으니, 쓰는 버전에서 위 경계값을 직접 테스트에 넣어두는 편이 안전합니다.

이게 왜 문제인가 하면, **더하는 쪽과 세는 쪽이 서로 다른 계층에 있는 경우가 흔하기 때문**입니다.
갱신일은 애플리케이션이 date-fns로 계산해 저장하고, "가입 후 1개월 지난 회원" 통계는 SQL에서 `TIMESTAMPDIFF` 로 뽑는 식입니다. 그러면 1월 31일 가입자는 2월 28일에 결제는 됐는데 통계에서는 아직 1개월 미만으로 잡힙니다.

## 원칙 1: 기준일에서 매번 다시 계산한다

내려앉는 문제의 해법은 단순합니다. **직전 결과에 더하지 말고, 처음 날짜(기준일)에 회차 수를 곱해 더합니다.**

```sql
SELECT DATE_ADD('2025-01-31', INTERVAL n MONTH) AS renewal
FROM (SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 13) AS t;
-- 2025-02-28, 2025-03-31, 2025-04-30, 2026-02-28
```

2월에는 28일로 맞춰지지만, 3월과 4월에는 다시 그 달의 말일로 돌아옵니다. 원래 31일이었다는 정보가 기준일에 계속 남아 있기 때문입니다.
그러려면 테이블에 기준일과 회차를 남겨둬야 합니다.

```sql
CREATE TABLE subscription (
  id           BIGINT PRIMARY KEY,
  anchor_date  DATE NOT NULL,             -- 바뀌지 않는다
  cycle        INT  NOT NULL DEFAULT 0,   -- 지금까지 갱신된 횟수
  next_renewal DATE NOT NULL              -- 조회용. 항상 anchor_date에서 다시 계산한다
);

UPDATE subscription
SET next_renewal = DATE_ADD(anchor_date, INTERVAL cycle + 1 MONTH),
    cycle        = cycle + 1
WHERE id = ?;
```

같은 데이터로 세 번 돌리면 2월 28일 → 3월 31일 → 4월 30일이 나왔습니다.
`next_renewal` 은 "다음 갱신 대상 찾기" 쿼리에 인덱스를 태우기 위한 파생 값이고, 진실의 원천은 `anchor_date` 와 `cycle` 입니다.

> MySQL의 단일 테이블 `UPDATE` 는 `SET` 의 대입을 **왼쪽부터 차례로** 평가하고, 뒤쪽 대입은 앞에서 바뀐 값을 봅니다. 위 문장에서 `cycle = cycle + 1` 을 앞에 쓰면 `next_renewal` 이 한 달 더 밀립니다. 표준 SQL이나 PostgreSQL은 모든 대입이 원래 값을 보므로 동작이 다릅니다. 순서에 기대는 코드가 불편하다면 애플리케이션에서 계산한 값을 넣는 편이 읽기 쉽습니다.

## 원칙 2: 더하기와 세기를 같은 규칙으로 맞춘다

기준일 방식을 쓰면 "오늘은 몇 회차인가"를 세야 할 때가 옵니다. 이때 `TIMESTAMPDIFF` 처럼 덧셈과 다른 규칙으로 세면 경계가 어긋납니다.
그래서 **세는 함수를 더하는 함수로 정의**하는 것이 가장 안전합니다. "`addMonths(from, n)` 이 `to` 를 넘지 않는 가장 큰 n"이 개월 수입니다.

날짜만 다루는 값에 시각과 타임존을 끌고 오지 않도록 `Date` 대신 연·월·일 세 숫자로 다룹니다.
(왜 날짜를 순간으로 다루면 안 되는지는 [타임존 글](/blog/timezone-datetime-day-boundary/)에 정리했습니다.)

```typescript
export type PlainDate = { year: number; month: number; day: number }; // month: 1~12

export function parseDate(s: string): PlainDate {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw new Error(`invalid date: ${s}`);
  const d = { year: +m[1], month: +m[2], day: +m[3] };
  if (d.month < 1 || d.month > 12 || d.day < 1 || d.day > daysInMonth(d.year, d.month)) {
    throw new Error(`invalid date: ${s}`);
  }
  return d;
}

export function formatDate(d: PlainDate): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(d.year, 4)}-${p(d.month)}-${p(d.day)}`;
}

export function daysInMonth(year: number, month: number): number {
  // Date.UTC의 월은 0부터 시작한다. "다음 달의 0일" = 이번 달 말일
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function compareDate(a: PlainDate, b: PlainDate): number {
  return a.year - b.year || a.month - b.month || a.day - b.day;
}

// n개월 뒤. 대상 달에 그 날짜가 없으면 그 달 말일로 맞춘다(클램프).
export function addMonths(d: PlainDate, n: number): PlainDate {
  const total = d.year * 12 + (d.month - 1) + n;
  const year = Math.floor(total / 12);
  const month = total - year * 12 + 1;
  return { year, month, day: Math.min(d.day, daysInMonth(year, month)) };
}

// from에서 to까지 꽉 채운 개월 수. addMonths와 같은 규칙으로 센다.
export function fullMonthsBetween(from: PlainDate, to: PlainDate): number {
  if (compareDate(to, from) < 0) return -fullMonthsBetween(to, from);
  let n = (to.year - from.year) * 12 + (to.month - from.month);
  if (compareDate(addMonths(from, n), to) > 0) n -= 1;
  return n;
}
```

`addMonths` 는 연·월을 "총 개월 수" 하나로 펴서 더한 뒤 다시 접습니다. 음수 n도 `Math.floor` 덕분에 해를 넘어 제대로 내려갑니다.
`parseDate` 가 `2025-02-29` 같은 없는 날짜를 거부하는 것도 중요합니다. `new Date('2025-02-29')` 처럼 조용히 3월 1일로 바뀌는 입력을 받아두면 이후의 모든 계산이 의미를 잃습니다.

돌려보면 이렇습니다.

```typescript
const anchor = parseDate('2025-01-31');

[1, 2, 3, 13].map((n) => formatDate(addMonths(anchor, n)));
// ['2025-02-28', '2025-03-31', '2025-04-30', '2026-02-28']

fullMonthsBetween(anchor, parseDate('2025-02-27')); // 0
fullMonthsBetween(anchor, parseDate('2025-02-28')); // 1
fullMonthsBetween(anchor, parseDate('2025-03-30')); // 1
fullMonthsBetween(anchor, parseDate('2025-03-31')); // 2
```

이 두 함수 사이에는 검사할 수 있는 성질이 하나 있습니다. **모든 날짜 a와 정수 n에 대해 `fullMonthsBetween(a, addMonths(a, n)) === n`** 입니다.
2023~2025년의 모든 날짜에 n = -24…24를 넣어 돌려봤고 어긋나는 경우는 없었습니다. 이런 성질 기반 테스트는 예시 몇 개보다 경계 버그를 훨씬 잘 잡습니다.

## 원칙 3: 기간은 반열린 구간으로 다룬다

"이번 결제 주기"를 저장할 때 끝 날짜를 `시작 + 1개월 - 1일` 로 계산해두는 경우가 많습니다. 화면에 "1/31 ~ 2/27"처럼 보여주기에는 좋습니다.
하지만 저장과 조회에서는 **다음 회차의 시작일을 끝으로 쓰는 반열린 구간 `[start, end)`** 가 다루기 쉽습니다.

```typescript
// anchor에서 시작한 월 주기 중 date가 속한 회차와 그 구간 [start, end)
export function periodOf(anchor: PlainDate, date: PlainDate) {
  const index = fullMonthsBetween(anchor, date);
  return {
    index,
    start: addMonths(anchor, index),
    end: addMonths(anchor, index + 1), // 이 날짜는 다음 회차에 속한다
  };
}

periodOf(parseDate('2025-01-31'), parseDate('2025-03-15'));
// { index: 1, start: 2025-02-28, end: 2025-03-31 }
```

구간끼리 빈틈도 겹침도 없이 이어지고, "끝 - 1일"을 계산할 때 생기는 말일 문제를 아예 피합니다.
조회도 `>=` 와 `<` 한 쌍으로 끝납니다.

```sql
SELECT COUNT(*)
FROM usage_log
WHERE subscription_id = ?
  AND used_on >= ?   -- period.start
  AND used_on <  ?;  -- period.end
```

`DATETIME` 컬럼이라도 같은 조건이 그대로 맞습니다. 끝을 `2025-03-30` 으로 닫아두면 `BETWEEN` 이 30일 0시까지만 포함하는 실수가 따라옵니다.

## 코드보다 먼저 정해야 하는 것들

위 함수는 "말일로 맞춘다"는 한 가지 규칙을 일관되게 지키게 해줄 뿐, 그 규칙이 맞는지는 알려주지 않습니다. 몇 가지는 도메인에서 먼저 답을 받아야 합니다.

### 말일에 시작했으면 계속 말일인가

2월 28일에 시작한 월 계약의 다음 날짜는 3월 28일일까요, 3월 31일일까요?
기준일 방식은 3월 28일을 답합니다. "매월 말일"이 의도였다면, 시작일이 그 달의 말일일 때 기준일의 일을 31로 바꿔 저장하면 됩니다. `addMonths` 가 클램프하므로 31은 항상 그 달의 말일이 됩니다.

```typescript
const isMonthEnd = start.day === daysInMonth(start.year, start.month);
const anchor = followMonthEnd && isMonthEnd ? { ...start, day: 31 } : start;
```

이 경우 기준일 자체는 실재하지 않는 날짜(2월 31일)가 되므로, 저장할 때는 `anchor_date` 대신 `anchor_year_month` 와 `anchor_day` 처럼 나눠 두는 편이 낫습니다.

### "1개월간"의 마지막 날은 언제인가

이용 기간, 환불 가능 기간, 약정 기간처럼 **법적·계약상 의미가 있는 기간**은 서비스가 임의로 정하면 안 됩니다.
민법에는 기간 계산에 관한 조항(제157조~제161조)이 있어서 첫날을 넣는지, 해당일이 없는 달에서 언제 끝나는지를 따로 정하고 있고, 약관이나 개별 법령이 다르게 정하기도 합니다.
이런 기간은 구현 전에 정책 담당자와 문구를 맞추고, 그 문구를 테스트 케이스로 옮겨두는 것이 맞습니다.

### 2월 29일

2024년 2월 29일에 1년을 더하면 MySQL은 2025년 2월 28일을 돌려줍니다. 연 단위도 결국 12개월 덧셈이라 같은 클램프가 적용됩니다.
연간 갱신이나 생일 기준 계산이라면 2월 28일로 볼지 3월 1일로 볼지를 정책으로 정하고, 4년에 한 번 오는 이 날짜를 테스트에 반드시 넣어둡니다.

## 테스트에 넣어둘 날짜

월 계산 버그는 대개 특정 달에만 터집니다. 아래 날짜는 기본으로 깔아두는 편이 좋습니다.

| 입력 | 확인할 것 |
| --- | --- |
| 1월 29·30·31일 + 1개월 | 평년·윤년 2월로 맞춰지는가 |
| 1월 31일 + 1, 2, 3개월 | 기준일 방식으로 3월 31일·4월 30일이 나오는가 |
| 3월 31일 − 1개월 | 음수 개월이 2월 말일로 맞춰지는가 |
| 1월 31일 → 2월 27일·28일 | 개월 수가 0과 1로 갈리는가 |
| 12월 31일 + 2개월 | 해를 넘기는가 |
| 2월 29일 + 12개월 | 정책대로 나오는가 |
| 존재하지 않는 날짜 입력 | 거부되는가 |

## 정리

- "한 달 더하기"는 정의가 필요한 연산입니다. JavaScript `Date#setMonth` 는 넘치고, MySQL·PostgreSQL·주요 라이브러리는 말일로 맞춥니다.
- 클램프는 결합법칙을 깨뜨립니다. 직전 결과에 한 달씩 더해 덮어쓰면 29~31일 날짜가 28일로 내려앉고 돌아오지 않습니다. **기준일과 회차를 저장하고 매번 기준일에서 계산합니다.**
- 개월 수를 세는 함수는 도구마다 경계 처리가 다릅니다. MySQL `TIMESTAMPDIFF` 는 1월 31일~2월 28일을 0개월로, date-fns는 1개월로 셉니다. **세는 규칙을 더하는 규칙으로부터 정의**하면 둘이 어긋나지 않습니다.
- 기간은 `[start, end)` 반열린 구간으로 저장하고 조회합니다. "끝 - 1일"은 화면 표시에서만 계산합니다.
- 말일 유지 여부, 법적 기간의 끝, 2월 29일은 코드가 아니라 정책이 정할 문제입니다. 정해진 답을 테스트 케이스로 남겨둡니다.
