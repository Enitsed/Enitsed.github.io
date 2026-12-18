---
layout: post
title: "응답 시간이 음수로 찍혔다 — 벽시계와 단조 시계, 그리고 서버마다 다른 시각"
date: 2026-12-19
tags: [backend, nodejs, typescript, devops, observability]
excerpt: "Date.now()로 잰 소요 시간이 음수나 수십 초로 튀는 이유. 벽시계와 단조 시계가 각각 무엇을 보장하는지, 프로세스 안의 측정·마감 시각은 단조 시계로, 서버 사이의 비교는 허용 오차와 한쪽 시계로 처리하는 방법, 그리고 시계 동기화 상태를 감시하는 지표까지."
---

`Date.now()` 두 번의 차이로 응답 시간을 재는 코드는 거의 모든 서비스에 있습니다.
대부분의 날에는 맞는 값을 내다가, 어느 날 지표에 `-850ms`나 `37000ms` 같은 값이 한 점 찍힙니다.

코드는 틀리지 않았습니다. 그 순간 **시계가 움직였을 뿐**입니다.
시각을 묻는 것과 시간을 재는 것은 다른 질문이고, 둘에 같은 시계를 쓰면 이런 일이 생깁니다.

## 시계는 두 종류다

운영체제는 적어도 두 개의 시계를 줍니다.

| | 벽시계 (wall clock) | 단조 시계 (monotonic clock) |
| --- | --- | --- |
| 묻는 것 | 지금 몇 시인가 | 어떤 기준점에서 얼마나 지났나 |
| 뒤로 갈 수 있나 | 있음 | 없음 |
| 다른 서버와 비교 | 의미 있음 (동기화돼 있다면) | 의미 없음 |
| Node.js | `Date.now()` | `performance.now()`, `process.hrtime.bigint()` |
| Linux | `CLOCK_REALTIME` | `CLOCK_MONOTONIC` |

벽시계는 NTP 같은 동기화 데몬이 계속 고칩니다. 오차가 작으면 시계 속도를 조금씩 늦추거나 당겨서 맞추고(slew), 크면 한 번에 바꿔버립니다(step).
step이 일어나는 순간, 그 사이에 걸쳐 있던 모든 `Date.now()` 차이 계산이 틀어집니다.

단조 시계는 그런 조정을 받아도 **뒤로 가지 않는다**는 것만 보장합니다.
대신 기준점이 부팅 시각이나 프로세스 시작 같은 임의의 시점이라, 그 값 자체는 "몇 시"라는 뜻이 없습니다.

### 벽시계가 튀는 때

- 인스턴스나 컨테이너가 막 뜬 직후, 동기화 데몬이 첫 보정을 할 때
- VM이 일시정지됐다가 재개될 때 (라이브 마이그레이션, 노트북의 절전 해제)
- 누군가 `date -s`로 시각을 직접 바꿨을 때
- 동기화가 한동안 끊겼다가 다시 붙을 때

많은 배포판의 기본 chrony 설정에는 `makestep 1.0 3` 같은 줄이 있습니다. 오차가 1초를 넘으면 처음 몇 번의 갱신에서만 step을 허용한다는 뜻입니다.
그래서 시계 점프는 대개 **기동 직후**에 몰리고, 그 시점은 하필 배포 직후 트래픽이 붙는 시점과 겹칩니다.

> 컨테이너는 호스트 커널의 시계를 공유합니다. 컨테이너 안에서 시각을 고칠 수 없고, 고칠 필요가 있다면 호스트(또는 관리형 런타임)의 동기화 설정을 봐야 합니다.

## 프로세스 안에서 재는 것은 단조 시계로

가장 흔한 실수부터 고칩니다.

```typescript
// 벽시계로 소요 시간을 잰다 — 시계가 움직이면 음수나 엉뚱한 값이 나온다
const started = Date.now();
await handler(req);
const elapsedMs = Date.now() - started;
```

```typescript
import { performance } from 'node:perf_hooks';

const started = performance.now();
await handler(req);
const elapsedMs = performance.now() - started; // 소수점 밀리초, 뒤로 가지 않음
```

`performance.now()`는 프로세스 기준점(`performance.timeOrigin`)으로부터 지난 밀리초를 소수로 줍니다. 최근 Node.js에서는 전역으로도 쓸 수 있습니다.
나노초 정수가 필요하면 `process.hrtime.bigint()`를 씁니다.

```typescript
const t0 = process.hrtime.bigint();
await work();
const elapsedNs = process.hrtime.bigint() - t0;
const elapsedMs = Number(elapsedNs) / 1e6;
```

다른 언어도 같은 구분을 갖고 있습니다.

| 언어 | 시각 | 경과 시간 |
| --- | --- | --- |
| Python | `time.time()` | `time.monotonic()`, `time.perf_counter()` |
| Java | `System.currentTimeMillis()` | `System.nanoTime()` |
| Go | `time.Now()` | `time.Since(t)` — `Now()`가 단조 값도 함께 들고 있음 |

Go는 `time.Now()`가 반환한 값끼리 빼면 내부의 단조 값을 쓰기 때문에 이 실수가 잘 안 납니다. 다만 값을 직렬화했다 되살리면 단조 값이 떨어져 나가니, 프로세스 경계를 넘긴 시각끼리는 벽시계 비교가 됩니다.

### 마감 시각(deadline)도 같다

요청 전체에 예산을 주고 하위 호출마다 남은 시간을 넘기는 코드는 마감 시각을 어딘가 저장합니다.
이걸 `Date.now() + 3000`으로 저장하면, 시계가 2초 앞으로 점프한 순간 남은 예산이 2초 사라집니다.

```typescript
import { performance } from 'node:perf_hooks';

export class Deadline {
  private readonly at: number;

  constructor(budgetMs: number) {
    this.at = performance.now() + budgetMs;
  }

  remainingMs(): number {
    return Math.max(0, this.at - performance.now());
  }

  expired(): boolean {
    return this.remainingMs() === 0;
  }

  signal(): AbortSignal {
    return AbortSignal.timeout(Math.max(1, Math.floor(this.remainingMs())));
  }
}

// 사용
const deadline = new Deadline(3000);
const user = await fetchUser(id, { signal: deadline.signal() });
if (deadline.expired()) throw new Error('deadline exceeded');
const posts = await fetchPosts(user.id, { signal: deadline.signal() });
```

`setTimeout`과 `AbortSignal.timeout`은 Node.js에서 이벤트 루프의 단조 시간으로 동작하므로, 벽시계 점프에 직접 흔들리지 않습니다.
문제는 그 위에 우리가 `Date.now()`로 계산한 값을 얹을 때 생깁니다.

> 단조 시계의 값은 **그 프로세스 안에서만** 뜻이 있습니다. 다른 서버로 보내거나 DB에 저장하거나 재시작 후에 다시 쓰면 안 됩니다. 프로세스를 넘어가는 마감은 "남은 밀리초"로 바꿔서 넘기고, 받는 쪽이 자기 단조 시계로 다시 세게 합니다.

### 로그와 지표에는 둘 다

요청 로그에는 "언제"와 "얼마나"가 둘 다 필요합니다. 각각 맞는 시계에서 가져옵니다.

```typescript
const startedAt = new Date();          // 언제 — 벽시계, 로그 정렬·검색용
const t0 = performance.now();          // 얼마나 — 단조 시계

res.on('finish', () => {
  logger.info({
    msg: 'request',
    ts: startedAt.toISOString(),
    durationMs: Math.round((performance.now() - t0) * 10) / 10,
    status: res.statusCode,
  });
});
```

이미 쌓인 지표에 음수가 섞여 있다면, 대부분은 이 두 값을 한 시계로 처리한 자리를 찾으면 됩니다.

## 서버 사이에서는 시계를 믿지 않는다

여기부터는 단조 시계가 답이 아닙니다. 두 서버가 같은 순간을 비교하려면 벽시계밖에 없고, **두 벽시계는 항상 조금 다릅니다.**
동기화가 잘 돼 있어도 오차는 0이 아니고, 잘 안 돼 있으면 초 단위로 벌어집니다.

### 토큰 만료에는 허용 오차를

발급 서버의 시계가 검증 서버보다 몇 초 빠르면, 방금 발급한 토큰의 `nbf`(not before)나 `iat`가 검증 서버 기준으로 미래가 됩니다. 발급 직후 첫 요청이 401로 떨어집니다.
대부분의 JWT 라이브러리는 이 오차를 위한 옵션을 갖고 있습니다.

```typescript
import { jwtVerify } from 'jose';

const { payload } = await jwtVerify(token, key, {
  issuer: 'https://auth.example.com',
  audience: 'api',
  clockTolerance: 30, // 초. exp·nbf·iat 판정에 앞뒤로 여유를 준다
});
```

허용 오차는 만료된 토큰을 그만큼 더 받아준다는 뜻이기도 합니다. 수명이 짧은 액세스 토큰일수록 비율로는 커지니, 수십 초 단위에서 고르는 편이 무난합니다.

{% comment %} TODO: 실제 서비스에서 쓰는 clockTolerance 값과 근거가 있다면 적어주세요 {% endcomment %}

### 만료 판정은 한 곳의 시계에 맡긴다

락이나 세션의 만료를 "클라이언트가 계산한 만료 시각"으로 저장하고 다른 서버가 자기 시계로 비교하면, 두 시계의 차이만큼 만료가 당겨지거나 늦어집니다.
판정을 저장소 한 곳에 맡기면 그 차이가 사라집니다.

```typescript
// 서버 A가 만든 만료 시각을 서버 B가 자기 시계로 비교한다 — 시계 차이만큼 틀어진다
await redis.set(key, JSON.stringify({ owner, expiresAt: Date.now() + 30_000 }));

// 만료를 Redis에 맡긴다 — 판정하는 시계가 하나뿐이다
await redis.set(key, owner, 'PX', 30_000, 'NX');
```

DB도 같습니다. "최근 5분 안에 갱신된 행"을 고를 때 애플리케이션이 계산한 시각을 넘기기보다 DB의 `NOW()`를 기준으로 비교하면, 여러 애플리케이션 서버의 시계 차이가 조건에 섞이지 않습니다.

```sql
-- 애플리케이션 서버마다 다른 시각이 :since로 들어온다
SELECT id FROM jobs WHERE heartbeat_at < :since;

-- 비교 기준이 DB 한 곳의 시계다
SELECT id FROM jobs WHERE heartbeat_at < NOW(3) - INTERVAL 5 MINUTE;
```

다만 이건 `heartbeat_at`도 DB 쪽에서 `NOW(3)`으로 쓸 때만 성립합니다. 쓸 때는 애플리케이션 시각, 비교할 때는 DB 시각이면 다시 두 시계가 섞입니다.

> 분산 락에서 TTL만으로는 안전하지 않은 이유(GC 멈춤, 네트워크 지연)는 시계와 별개의 문제입니다. 펜싱 토큰 이야기는 [분산 락과 펜싱 토큰](/blog/distributed-lock-fencing/) 글에 정리해 두었습니다.

### 시각으로 순서를 정하지 않는다

여러 서버가 각자 `created_at = new Date()`를 넣은 행을 `ORDER BY created_at`으로 읽으면, 실제로 나중에 일어난 일이 앞에 올 수 있습니다.
밀리초가 같은 행끼리는 순서가 정해지지도 않습니다.

순서가 의미 있는 곳이라면 한 곳에서 증가하는 값(AUTO_INCREMENT, 시퀀스, 큐의 오프셋)을 기준으로 삼고, 시각은 표시용으로만 씁니다.
시각을 앞자리에 넣는 ID 생성기(Snowflake 계열, UUIDv7, ULID)도 같은 제약을 받습니다. 생성기 구현이 시계가 뒤로 갔을 때 어떻게 처리하는지 — 멈추는지, 카운터로 이어붙이는지, 그냥 뒤로 가는지 — 쓰기 전에 확인해 둘 만합니다.

## 시계가 맞는지 감시하기

시계 동기화는 한 번 설정하고 잊는 대상이라, 깨졌을 때 아무도 모릅니다. 확인할 수 있는 지점을 만들어 둡니다.

```bash
# chrony를 쓰는 호스트에서 현재 오차와 동기화 대상 확인
chronyc tracking
chronyc sources -v

# systemd 기반이라면 동기화 여부만 빠르게
timedatectl status
```

`chronyc tracking` 출력의 `System time` 줄이 지금 시계가 기준보다 얼마나 앞서거나 뒤처져 있는지를 보여줍니다.
EC2라면 링크 로컬 주소로 제공되는 Amazon Time Sync Service를 동기화 대상으로 쓰는 구성이 일반적입니다. 설정 방법은 [EC2 시간 설정 문서](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/set-time.html)를 참고하세요.

Prometheus의 node_exporter를 쓰고 있다면 timex 수집기가 커널의 동기화 상태를 지표로 내보냅니다.

```yaml
groups:
  - name: clock
    rules:
      - alert: ClockNotSynchronised
        expr: min_over_time(node_timex_sync_status[10m]) == 0
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "시계 동기화가 끊겼습니다 (instance 라벨 확인)"

      - alert: ClockOffsetLarge
        expr: abs(node_timex_offset_seconds) > 0.05
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "시계 오차가 50ms를 넘었습니다 (instance 라벨 확인)"
```

> 수집기 이름과 지표 이름은 node_exporter 버전과 활성화된 collector에 따라 다를 수 있습니다. 먼저 `/metrics`에서 `node_timex_`로 시작하는 지표가 실제로 나오는지 확인하고 규칙을 거세요. 임계값 50ms도 예시이고, 서비스가 견딜 수 있는 오차에 맞춰 정해야 합니다.

관리형 런타임(Fargate, Lambda 등)에서는 호스트에 들어가 볼 수 없습니다. 이 경우엔 애플리케이션이 받은 응답의 `Date` 헤더나 DB의 `NOW()`와 자기 시각의 차이를 주기적으로 지표로 내보내는 정도가 현실적인 대안입니다.

## 언제 무엇을 쓰나

| 하려는 것 | 쓸 시계 |
| --- | --- |
| 소요 시간 측정, 타임아웃, 재시도 간격 | 단조 시계 |
| 프로세스 안의 마감 시각 | 단조 시계 |
| 로그·이벤트의 발생 시각 기록 | 벽시계 |
| 다른 서버로 넘기는 마감 | "남은 시간"으로 변환 |
| 토큰 만료 검증 | 벽시계 + 허용 오차 |
| 락·세션 만료 | 저장소의 TTL (한 곳의 시계) |
| 이벤트 순서 | 시각이 아닌 증가 값 |

## 정리

- `Date.now()`의 차이는 시간이 아니라 **두 시각의 차이**입니다. 그 사이에 시계가 움직이면 같이 틀어집니다.
- 프로세스 안에서 재는 것은 전부 `performance.now()`나 `process.hrtime.bigint()`로 바꿔도 손해가 없습니다.
- 서버 사이의 비교는 시계가 다르다는 전제에서 출발합니다. 허용 오차를 주거나, 판정을 한 곳의 시계에 맡기거나, 시각 대신 증가 값을 씁니다.
- 시계 동기화는 조용히 깨집니다. 오차를 지표로 꺼내두는 것만으로 "가끔 이상한 값"의 원인 하나를 지울 수 있습니다.
