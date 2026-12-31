---
layout: post
title: "주간 통계에 '2027-53주'가 생겼다 — ISO 주차와 주 기준 연도"
date: 2027-01-01
tags: [backend, mysql, typescript, database, sql]
excerpt: "2027년 1월 1일은 ISO 기준으로 2026년 53주차입니다. 달력 연도와 ISO 주차를 섞은 키가 한 주를 둘로 쪼개고 다른 해의 1주차와 합쳐지는 과정, 포맷 문자열 YYYY가 연말에 다음 해를 찍는 이유, MySQL WEEK 모드, 주차 대신 주 시작일로 집계하는 방법과 'N월 M주차' 규칙을 MySQL 8.0·PostgreSQL 16·Node.js 22·Java 21에서 확인한 결과로 정리한다."
---

오늘, 2027년 1월 1일은 몇 주차일까요? "1주차"라고 답하는 코드와 "53주차"라고 답하는 코드가 둘 다 있고, 둘 다 자기 규칙으로는 맞습니다.
문제는 한 서비스 안에서 이 둘이 섞일 때입니다. 주간 통계 화면에 `2027-53` 이라는, 존재하지 않는 주가 나타납니다.

주차 버그는 1년 중 며칠, 연말연시에만 드러납니다. 그래서 테스트에도 잘 안 걸리고, 한 해가 지나야 다시 보입니다.
이 글의 결과는 MySQL 8.0, PostgreSQL 16, Node.js 22(date-fns 4.x, dayjs 1.11, luxon 3.x), Java 21에서 직접 돌려본 것입니다.

## 주차는 규칙을 정해야 답이 나온다

가장 널리 쓰이는 규칙은 ISO 8601 주차입니다.

- 한 주는 **월요일에 시작**한다.
- 그 해의 **첫 목요일이 들어 있는 주**가 1주차다. 같은 말로, 1월 4일이 들어 있는 주가 1주차다.

목요일이 기준인 이유는 한 주(7일)의 과반인 4일이 어느 해에 있는지로 그 주의 소속을 정하기 때문입니다.
그 결과 연초 1~3일이 **전년도 마지막 주**에 들어가기도 하고, 연말 1~3일이 **다음 해 1주차**에 들어가기도 합니다.

| 날짜 | 요일 | ISO 주차 |
| --- | --- | --- |
| 2025-12-29 | 월 | 2026-W01 |
| 2026-12-28 | 월 | 2026-W53 |
| 2027-01-01 | 금 | **2026-W53** |
| 2027-01-03 | 일 | 2026-W53 |
| 2027-01-04 | 월 | 2027-W01 |

여기서 핵심은 **주차에는 그 주차가 속한 연도가 따로 있다**는 점입니다. ISO에서는 이를 주 기준 연도(week-based year)라고 부릅니다.
2027년 1월 1일의 달력 연도는 2027이지만 주 기준 연도는 2026입니다.

또 하나, 1년이 항상 52주인 것도 아닙니다. 2026년은 목요일에 시작하는 해라 53주까지 있고, 2027년은 52주입니다.
"주차는 1~52"라고 가정한 검증 로직이나 배열 크기는 몇 년에 한 번씩 깨집니다.

## 연도는 달력, 주차는 ISO — 섞으면 생기는 일

가장 흔한 실수는 연도를 날짜에서, 주차를 ISO 규칙에서 따로 가져와 붙이는 것입니다. MySQL에서는 이렇게 생깁니다.

```sql
SELECT d,
       DATE_FORMAT(d, '%Y-%v') AS wrong_key,   -- 달력 연도 + ISO 주차
       DATE_FORMAT(d, '%x-%v') AS iso_key      -- ISO 연도 + ISO 주차
FROM (SELECT DATE '2025-12-29' AS d
      UNION ALL SELECT '2026-12-28'
      UNION ALL SELECT '2027-01-01'
      UNION ALL SELECT '2027-01-04') t;
```

| d | wrong_key | iso_key |
| --- | --- | --- |
| 2025-12-29 | **2025-01** | 2026-01 |
| 2026-12-28 | 2026-53 | 2026-53 |
| 2027-01-01 | **2027-53** | 2026-53 |
| 2027-01-04 | 2027-01 | 2027-01 |

틀린 키가 만드는 문제는 두 가지입니다.

첫째, **한 주가 둘로 쪼개집니다.** 2026-12-28(월)부터 2027-01-03(일)까지는 같은 주인데, 12월 날짜는 `2026-53`, 1월 날짜는 `2027-53` 으로 갑니다.
`2027-53` 은 문자열로 정렬하면 2027년 맨 끝, 즉 1년 뒤에 붙습니다.

둘째, 더 나쁜 쪽은 **다른 해의 주와 합쳐지는 것**입니다. 2025-12-29의 틀린 키는 `2025-01` 이라서, 1년 전인 2025년 1월 첫 주의 데이터와 같은 칸에 더해집니다.
쪼개진 주는 눈에 띄기라도 하지만, 합쳐진 주는 숫자가 조금 커 보일 뿐이라 알아채기 어렵습니다.

PostgreSQL도 같은 함정이 있습니다. `to_char` 의 `YYYY` 는 달력 연도, `IYYY` 는 ISO 연도입니다.

```sql
SELECT to_char(DATE '2027-01-01', 'YYYY-"W"IW') AS wrong_key,  -- 2027-W53
       to_char(DATE '2027-01-01', 'IYYY-"W"IW') AS iso_key;    -- 2026-W53
```

> MySQL 공식 문서는 `%v` 를 `%x` 와, `%V` 를 `%X` 와 함께 쓰도록 안내합니다. `%X`·`%V` 는 일요일 시작 규칙이라 ISO와 다릅니다.

## 포맷 문자열의 `YYYY` 는 달력 연도가 아닐 수 있다

반대 방향의 사고도 있습니다. 날짜를 `YYYY-MM-dd` 로 찍었는데 연말 며칠만 연도가 1 커지는 경우입니다.
Unicode 날짜 패턴(CLDR)을 따르는 포맷터에서 `y` 는 달력 연도, 대문자 `Y` 는 **주 기준 연도**이기 때문입니다.

Java의 `DateTimeFormatter` 가 대표적입니다. 게다가 대문자 `Y` 의 주 규칙은 로케일을 따릅니다.

```java
LocalDate d = LocalDate.parse("2026-12-27");   // 일요일
d.format(DateTimeFormatter.ofPattern("YYYY-MM-dd", Locale.US));       // 2027-12-27
d.format(DateTimeFormatter.ofPattern("YYYY-MM-dd", Locale.KOREA));    // 2027-12-27
d.format(DateTimeFormatter.ofPattern("YYYY-MM-dd", Locale.GERMANY));  // 2026-12-27

LocalDate.parse("2027-01-01")
    .format(DateTimeFormatter.ofPattern("YYYY-MM-dd", Locale.GERMANY)); // 2026-01-01
```

미국·한국 로케일은 일요일 시작에 "1월 1일이 들어 있는 주가 1주차"라는 규칙이라, 12월 27일(일)부터 다음 해 1주차가 됩니다. 결과는 **1년 뒤 날짜**입니다.
독일 로케일은 ISO와 같은 규칙이라 이번엔 2027년 1월 1일이 **1년 전 날짜**로 찍힙니다. 같은 코드가 서버 로케일에 따라 다르게 틀립니다.

달력 연도는 `yyyy`(또는 `uuuu`)로 씁니다. ISO 주차 문자열이 필요하면 `DateTimeFormatter.ISO_WEEK_DATE` 가 `2026-W53-5` 처럼 정확한 값을 줍니다.

JavaScript 라이브러리는 이 함정을 각자 다르게 다룹니다.

```javascript
import { format, getISOWeek, getISOWeekYear } from 'date-fns';

const d = new Date(2027, 0, 1);
format(d, 'YYYY-MM-dd');                    // RangeError: Use `yyyy` instead of `YYYY` ...
format(d, "RRRR-'W'II");                    // 2026-W53  (ISO 연도 + ISO 주차)
getISOWeekYear(d); getISOWeek(d);           // 2026, 53

format(new Date(2026, 11, 27), 'YYYY-MM-dd', { useAdditionalWeekYearTokens: true });
// 2027-12-27 — 옵션으로 막아둔 걸 풀면 Java와 같은 결과
```

```javascript
// dayjs: YYYY는 달력 연도. ISO 주차는 플러그인으로
dayjs.extend(isoWeek);
dayjs('2027-01-01').isoWeekYear();   // 2026
dayjs('2027-01-01').isoWeek();       // 53

// luxon: kkkk가 ISO 주 기준 연도, WW가 ISO 주차
DateTime.fromISO('2027-01-01').toFormat("kkkk-'W'WW");  // 2026-W53
DateTime.fromISO('2027-01-01').toFormat("yyyy-'W'WW");  // 2027-W53 — 다시 섞인 키
```

date-fns는 대문자 `YYYY` 를 기본으로 막아두고 에러를 냅니다. dayjs는 `YYYY` 를 달력 연도로 해석합니다.
같은 `YYYY` 라는 글자가 라이브러리를 옮기면 뜻이 바뀐다는 점은 기억해둘 만합니다. Python이라면 `strftime` 의 `%G-W%V`, 또는 `date.isocalendar()` 가 ISO 값을 줍니다.

## MySQL `WEEK()` 의 기본값은 ISO가 아니다

MySQL에서 `WEEK(d)` 를 인자 하나로 부르면 `default_week_format` 시스템 변수(기본 0)의 모드를 씁니다. 모드 0은 일요일 시작, 0~53 범위입니다.

```sql
SELECT d,
       WEEK(d)        AS w_default,   -- 모드 0
       WEEK(d, 3)     AS w_iso,       -- 모드 3 = ISO
       YEARWEEK(d)    AS yw_default,
       YEARWEEK(d, 3) AS yw_iso
FROM (SELECT DATE '2026-12-31' AS d
      UNION ALL SELECT '2027-01-01'
      UNION ALL SELECT '2027-01-03'
      UNION ALL SELECT '2027-01-04') t;
```

| d | w_default | w_iso | yw_default | yw_iso |
| --- | --- | --- | --- | --- |
| 2026-12-31 | 52 | 53 | 202652 | 202653 |
| 2027-01-01 | **0** | 53 | 202652 | 202653 |
| 2027-01-03 | 1 | 53 | 202701 | 202653 |
| 2027-01-04 | 1 | 1 | 202701 | 202701 |

`WEEK(d)` 는 "그 해 안에서 몇 번째 주인가"를 답하기 때문에, 해가 바뀌면 0주차가 생깁니다. `YEARWEEK()` 는 연도를 같이 돌려주므로 0주차가 없습니다.
`YEARWEEK()` 는 `default_week_format` 의 영향을 받지 않고 인자가 없으면 모드 0을 쓴다는 점도 다릅니다. 같은 서버에서 `WEEK(d)` 와 `YEARWEEK(d)` 의 규칙이 어긋날 수 있다는 뜻입니다.

ISO가 목적이라면 모드를 생략하지 말고 `WEEK(d, 3)`, `YEARWEEK(d, 3)`, `DATE_FORMAT(d, '%x-%v')` 처럼 **항상 명시**하는 편이 안전합니다. `WEEKOFYEAR(d)` 도 `WEEK(d, 3)` 과 같습니다.

## 집계 키는 주차 대신 주 시작일로

여기까지 보면 "올바른 함수를 쓰면 된다"로 정리될 것 같지만, 주차 문자열을 키로 쓰는 것 자체에 불편함이 남습니다.
`2026-W53` 다음 주가 `2027-W01` 인지 계산하려면 그 해가 53주까지 있는지 알아야 하고, 기간 조인이나 날짜 연산도 한 번씩 변환을 거쳐야 합니다.

그래서 저장과 집계의 키는 **그 주의 월요일 날짜(`DATE`)**로 두고, `2026-W53` 같은 표기는 화면에 보여줄 때만 만드는 방식을 권합니다.

```sql
-- created_at은 UTC로 저장돼 있다고 가정
SELECT DATE_SUB(local_date, INTERVAL WEEKDAY(local_date) DAY) AS week_start,
       COUNT(*) AS cnt
FROM (
  SELECT DATE(created_at + INTERVAL 9 HOUR) AS local_date
  FROM activity_log
  WHERE created_at >= '2026-12-13 15:00:00'   -- 2026-12-14 00:00 KST
    AND created_at <  '2027-01-10 15:00:00'   -- 2027-01-11 00:00 KST
) t
GROUP BY week_start
ORDER BY week_start;
```

`WEEKDAY()` 는 월요일을 0으로 세므로 그만큼 빼면 월요일이 나옵니다. 연도 경계를 신경 쓸 일이 없습니다.
순서도 중요합니다. **먼저 KST 날짜로 바꾼 다음에** 주를 구해야 합니다. UTC 날짜로 주를 자르면 월요일 0시~9시의 데이터가 전 주로 들어갑니다(이 문제는 [타임존 글](/blog/timezone-datetime-day-boundary/)에서 자세히 다뤘습니다).

필터는 `created_at` 원본 컬럼에 반열린 구간으로 겁니다. `WHERE YEARWEEK(created_at, 3) = 202653` 처럼 함수를 씌우면 인덱스를 못 탑니다.

> `+ INTERVAL 9 HOUR` 는 일광 절약 시간이 없는 고정 오프셋일 때만 맞습니다. 여러 타임존을 다뤄야 한다면 `CONVERT_TZ()` 에 지역 이름을 쓰는데, MySQL은 타임존 테이블이 적재돼 있어야 지역 이름을 인식합니다.

데이터가 없는 주도 0으로 보여줘야 한다면 주 목록을 만들어 붙입니다. 주 시작일이 날짜라서 7일씩 더하기만 하면 됩니다.

```sql
WITH RECURSIVE weeks AS (
  SELECT DATE '2026-12-14' AS week_start
  UNION ALL
  SELECT week_start + INTERVAL 7 DAY FROM weeks WHERE week_start < DATE '2027-01-04'
),
counts AS (
  SELECT DATE_SUB(local_date, INTERVAL WEEKDAY(local_date) DAY) AS week_start,
         COUNT(*) AS cnt
  FROM (
    SELECT DATE(created_at + INTERVAL 9 HOUR) AS local_date
    FROM activity_log
    WHERE created_at >= '2026-12-13 15:00:00'
      AND created_at <  '2027-01-10 15:00:00'
  ) t
  GROUP BY week_start
)
SELECT w.week_start,
       DATE_FORMAT(w.week_start, '%x-W%v') AS label,
       COALESCE(c.cnt, 0) AS cnt
FROM weeks w
LEFT JOIN counts c USING (week_start)
ORDER BY w.week_start;
```

| week_start | label | cnt |
| --- | --- | --- |
| 2026-12-14 | 2026-W51 | 0 |
| 2026-12-21 | 2026-W52 | 1 |
| 2026-12-28 | 2026-W53 | 4 |
| 2027-01-04 | 2027-W01 | 1 |

같은 테스트 데이터를 `DATE_FORMAT(…, '%Y-%v')` 로 묶었을 때는 W53의 4건이 `2026-53` 2건과 `2027-53` 2건으로 갈라졌습니다.

주 시작일 방식의 대가는 읽기 쉬움입니다. `2026-12-28` 보다 `2026-W53` 이 "몇 번째 주"인지 바로 읽힙니다. 그래서 라벨은 표시할 때 따로 만듭니다.
주간 요약 테이블을 따로 둔다면 `week_start DATE` 를 기본키로 두고, 필요하면 `iso_year`·`iso_week` 를 보조 컬럼으로 함께 저장하는 정도가 무난합니다.

## TypeScript에서 주차 계산하기

앞 글들처럼 날짜만 다루는 값은 연·월·일 세 숫자로 다룹니다. 계산은 날짜를 "1970-01-01부터 며칠째"인 정수로 바꿔서 합니다.

```typescript
export type PlainDate = { year: number; month: number; day: number }; // month: 1~12

const DAY_MS = 86_400_000;

function toEpochDay(d: PlainDate): number {
  return Date.UTC(d.year, d.month - 1, d.day) / DAY_MS;
}

function fromEpochDay(n: number): PlainDate {
  const t = new Date(n * DAY_MS);
  return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() };
}

// 월요일 = 1 … 일요일 = 7
export function isoWeekday(d: PlainDate): number {
  return new Date(toEpochDay(d) * DAY_MS).getUTCDay() || 7;
}

export function addDays(d: PlainDate, n: number): PlainDate {
  return fromEpochDay(toEpochDay(d) + n);
}

export function startOfIsoWeek(d: PlainDate): PlainDate {
  return addDays(d, 1 - isoWeekday(d));
}

// 그 주의 목요일이 속한 해가 주 기준 연도, 그 해의 몇 번째 목요일인지가 주차
export function isoWeek(d: PlainDate): { weekYear: number; week: number } {
  const thursday = addDays(d, 4 - isoWeekday(d));
  const jan1 = { year: thursday.year, month: 1, day: 1 };
  const week = Math.floor((toEpochDay(thursday) - toEpochDay(jan1)) / 7) + 1;
  return { weekYear: thursday.year, week };
}

export function isoWeekKey(d: PlainDate): string {
  const { weekYear, week } = isoWeek(d);
  return `${weekYear}-W${String(week).padStart(2, '0')}`;
}

// 12월 28일은 항상 그 해의 마지막 ISO 주에 들어간다
export function isoWeeksInYear(year: number): number {
  return isoWeek({ year, month: 12, day: 28 }).week;
}

// 주차 → 구간 [start, end)
export function weekRange(weekYear: number, week: number) {
  const jan4 = { year: weekYear, month: 1, day: 4 }; // 1월 4일은 항상 1주차
  const start = addDays(startOfIsoWeek(jan4), (week - 1) * 7);
  return { start, end: addDays(start, 7) };
}
```

`isoWeek` 는 규칙을 그대로 옮긴 것입니다. 날짜를 그 주의 목요일로 옮기면, 그 목요일의 연도가 곧 주 기준 연도입니다.
`Date` 의 UTC 메서드만 쓰므로 서버 타임존에 영향을 받지 않습니다.

```typescript
isoWeekKey({ year: 2025, month: 12, day: 29 });  // '2026-W01'
isoWeekKey({ year: 2027, month: 1, day: 1 });    // '2026-W53'
isoWeekKey({ year: 2027, month: 1, day: 4 });    // '2027-W01'
[2020, 2025, 2026, 2027].map(isoWeeksInYear);    // [53, 52, 53, 52]
weekRange(2026, 53);                             // 2026-12-28 ~ 2027-01-04 (끝 제외)
```

1990년부터 2059년까지 모든 날짜에 대해 date-fns의 `getISOWeek`·`getISOWeekYear` 와 결과를 비교했고, `weekRange(isoWeek(d))` 의 시작이 `startOfIsoWeek(d)` 와 같은지도 함께 확인했습니다. 어긋난 날은 없었습니다.

> TC39 Temporal의 `PlainDate` 에는 `weekOfYear` 와 `yearOfWeek` 가 있어서 이 계산을 표준 API로 대신할 수 있습니다. 다만 이 글을 확인한 Node.js 22에서는 `Temporal` 이 전역에 없었습니다. 쓰려는 런타임의 지원 여부는 [MDN 호환성 표](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Temporal)에서 확인하세요.

## "N월 M주차"는 또 다른 규칙이다

국내 서비스에서는 ISO 주차보다 "12월 5주차"처럼 **월 안의 주차**를 더 자주 요구받습니다. 이건 ISO가 정해주지 않으니 규칙을 따로 골라야 합니다.

ISO의 목요일 규칙을 월에 그대로 적용하는 방법이 하나입니다. 월~일 한 주를 그 주의 목요일이 속한 달에 붙입니다.

```typescript
export function monthWeek(d: PlainDate) {
  const thursday = addDays(d, 4 - isoWeekday(d));
  return {
    year: thursday.year,
    month: thursday.month,
    week: Math.floor((thursday.day - 1) / 7) + 1,
  };
}

monthWeek({ year: 2027, month: 1, day: 1 });    // 2026년 12월 5주차
monthWeek({ year: 2026, month: 9, day: 28 });   // 2026년 10월 1주차
monthWeek({ year: 2026, month: 11, day: 30 });  // 2026년 12월 1주차
```

이 규칙의 장점은 **모든 주가 정확히 한 달에만 속한다**는 것입니다. 주간 집계를 월별로 다시 묶어도 두 번 세는 주가 없습니다.
대신 화면에서는 어색해 보입니다. 9월 28일 데이터가 "10월 1주차"에 나오고, 1월 1일이 "12월 5주차"에 나옵니다.

다른 선택은 "그 달 1일이 들어 있는 주가 1주차"입니다. 사람이 달력을 보고 세는 방식과 같아 설명하기 쉽습니다.
대신 월말·월초가 걸친 주는 **두 달에 모두 나타납니다.** 이 주를 반씩 나눠 각 달에 넣을지, 한쪽에만 넣을지를 또 정해야 합니다.

어느 쪽이 맞는지는 코드가 아니라 화면을 쓰는 사람이 정할 문제입니다. 주간 보고서와 월간 보고서의 합계가 맞아야 하는지, 날짜가 화면의 달과 어긋나 보이는 걸 받아들일 수 있는지를 먼저 물어보는 편이 좋습니다.
정해진 규칙은 함수 이름과 주석에 남겨둡니다. `monthWeek` 같은 애매한 이름보다 `monthWeekByThursday` 가 1년 뒤의 사람에게 친절합니다.

## 테스트에 넣어둘 날짜

주차 버그는 연말연시 며칠에만 터지므로, 날짜를 고정해서 넣어두지 않으면 1년에 한 번만 검증됩니다.

| 입력 | 확인할 것 |
| --- | --- |
| 2027-01-01 (금) | 2026-W53으로 나오는가 |
| 2025-12-29 (월) | 2026-W01로 나오는가, 2025년 1주차와 합쳐지지 않는가 |
| 2026-12-27 (일) | 포맷 결과의 연도가 2027로 찍히지 않는가 |
| 2026-12-28 ~ 2027-01-03 | 같은 주로 묶이는가 |
| 53주가 있는 해 (2020, 2026) | 주차 범위 검증이 53을 허용하는가 |
| 월요일 00:00~08:59 KST | 전 주로 넘어가지 않는가 |

## 정리

- ISO 주차는 월요일 시작, 첫 목요일이 들어 있는 주가 1주차입니다. 그래서 **주차에는 달력 연도와 다른 주 기준 연도가 따로 있고**, 1년이 53주인 해도 있습니다.
- 달력 연도와 ISO 주차를 이어 붙인 키(`%Y-%v`, `YYYY-IW`, luxon `yyyy-WW`)는 연말의 한 주를 둘로 쪼개고, 다른 해의 1주차와 합칩니다. 연도는 `%x`, `IYYY`, `kkkk`, `RRRR` 처럼 짝이 맞는 쪽을 씁니다.
- 포맷 문자열의 대문자 `YYYY` 는 도구에 따라 주 기준 연도이고, Java에서는 로케일에 따라 결과가 달라집니다. 달력 연도는 `yyyy` 입니다.
- MySQL `WEEK(d)` 의 기본 모드는 ISO가 아닙니다. 모드 3을 항상 명시합니다.
- 저장과 집계의 키는 **주 시작일(월요일 `DATE`)**로 두고, 주차 표기는 화면에서 만듭니다. 주를 자르기 전에 먼저 서비스 타임존의 날짜로 바꿉니다.
- "N월 M주차"는 정해진 표준 없이 선택해야 하는 규칙입니다. 주가 한 달에만 속하게 할지, 달력과 맞게 보이게 할지를 먼저 정하고 테스트로 남겨둡니다.
