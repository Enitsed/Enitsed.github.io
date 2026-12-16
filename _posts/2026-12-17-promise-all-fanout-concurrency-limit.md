---
layout: post
title: "다섯 건일 땐 되던 코드가 오천 건에서 무너진다 — Promise.all 팬아웃과 동시성 상한"
date: 2026-12-17
tags: [backend, nodejs, typescript, performance, architecture]
excerpt: "items.map(async ...)을 Promise.all로 감싸는 코드가 입력이 커질 때 외부 API 429, 커넥션 풀 고갈, 메모리 급증으로 무너지는 이유. Promise.all이 실패해도 나머지 작업은 멈추지 않는다는 점, 청크 방식의 한계, 워커 풀과 세마포어 직접 구현, 동시성 상한과 초당 상한의 차이, 상한 숫자를 정하는 기준까지."
---

`await Promise.all(users.map((u) => send(u)))` 는 짧고 읽기 쉽습니다. 테스트 데이터 다섯 건으로는 아무 문제가 없습니다.
그런데 이 한 줄에는 "동시에 몇 개까지"라는 정보가 없습니다. 입력이 오천 건이 되는 날, 오천 개의 요청이 같은 밀리초에 출발합니다.

## Promise.all은 아무것도 실행하지 않는다

흔한 오해부터 정리합니다. `Promise.all` 이 작업을 "병렬로 실행"하는 게 아닙니다.
실행은 그 앞의 `.map` 이 이미 시작했고, `Promise.all` 은 이미 출발한 프로미스들을 **기다리기만** 합니다.

```typescript
// map이 끝나는 순간 5000개의 send()가 전부 시작된 상태다
const promises = users.map((u) => send(u));

// 여기서는 기다리기만 한다
await Promise.all(promises);
```

그래서 동시성을 제한하려면 `Promise.all` 을 바꿀 게 아니라, **작업을 언제 시작할지**를 통제해야 합니다.
프로미스를 만드는 순간이 곧 작업이 시작되는 순간이라는 점이 이 글 전체의 출발점입니다.

## 오천 개가 동시에 출발하면 생기는 일

한꺼번에 출발한 작업은 각자 어딘가의 한정된 자원에 부딪힙니다.

**외부 API의 레이트 리밋.** 대부분의 외부 서비스는 초당 또는 동시 요청 수를 제한합니다. 앞의 몇십 건만 성공하고 나머지는 429로 돌아옵니다.

**DB 커넥션 풀.** 작업마다 쿼리를 하나씩 한다면, 풀 크기를 넘는 요청은 풀 안의 대기열에 줄을 섭니다.
더 나쁜 건 그 풀을 **API 요청 처리와 같이 쓰고 있을 때**입니다. 배치 하나가 풀을 다 차지하면, 상관없는 사용자 요청이 커넥션을 기다리다 타임아웃납니다. [커넥션 풀 글](/blog/db-connection-pool-exhaustion/)에서 다룬 증상이 그대로 나타납니다.

**소켓과 메모리.** 요청마다 소켓을 열고 응답 본문을 버퍼에 담습니다. 응답 하나가 1MB라면 동시에 오천 개는 5GB입니다. 누수가 없어도 고점만으로 컨테이너가 죽을 수 있습니다.

공통점은 "한 건은 문제없다"는 것입니다. 문제는 항상 **곱셈**에서 옵니다.

## 실패해도 나머지는 계속 돈다

`Promise.all` 은 하나라도 거절되면 즉시 거절됩니다. 이걸 "하나 실패하면 전체가 멈춘다"로 읽기 쉬운데, 그렇지 않습니다.

```typescript
try {
  await Promise.all(users.map((u) => send(u)));
} catch (err) {
  // 첫 번째 실패가 여기로 온다.
  // 하지만 나머지 4999개의 send()는 여전히 진행 중이다.
  return res.status(500).json({ message: '발송 실패' });
}
```

호출한 쪽은 500을 받고 끝났다고 생각하지만, 백그라운드에서는 발송이 계속 나갑니다.
사용자가 "실패했네" 하고 다시 누르면 **이미 나간 건까지 한 번 더** 나갑니다. [멱등키 글](/blog/idempotency-key-payment-api/)에서 다룬 중복이 이런 경로로도 생깁니다.

> JavaScript의 프로미스에는 취소 개념이 없습니다. 멈추게 하려면 `AbortSignal` 처럼 작업 쪽에서 확인하는 신호를 따로 넘겨야 합니다.

대량 작업에서는 보통 "어떤 건이 성공하고 어떤 건이 실패했는지"가 필요하므로, 전부 끝날 때까지 기다리는 `Promise.allSettled` 가 더 맞는 경우가 많습니다.
다만 `allSettled` 도 동시성 문제는 그대로입니다. 결과를 모으는 방식만 다릅니다.

## 첫 번째 시도: 청크로 자르기

가장 먼저 떠오르는 방법은 50건씩 잘라서 순서대로 처리하는 것입니다.

```typescript
const CHUNK = 50;
for (let i = 0; i < users.length; i += CHUNK) {
  const chunk = users.slice(i, i + CHUNK);
  await Promise.allSettled(chunk.map((u) => send(u)));
}
```

동시 실행 수가 50을 넘지 않으니 목적은 달성합니다. 코드도 단순해서 많은 경우 이걸로 충분합니다.

문제는 **가장 느린 한 건이 청크 전체를 붙잡는다**는 점입니다.
49건이 100ms에 끝나도 한 건이 5초 걸리면, 나머지 4.9초 동안 동시 실행 수는 1입니다. 응답 시간 분포의 꼬리가 길수록 처리량이 꼬리 쪽으로 끌려갑니다.

## 워커 풀: 끝난 자리에 바로 다음 것을 넣는다

원하는 동작은 "항상 N개가 돌고 있고, 하나가 끝나면 즉시 다음 것을 시작"입니다. N개의 워커가 공유 인덱스에서 다음 항목을 하나씩 가져가는 구조로 만들 수 있습니다.

```typescript
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let next = 0;

  async function worker(): Promise<void> {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = { status: 'fulfilled', value: await fn(items[i], i) };
      } catch (reason) {
        results[i] = { status: 'rejected', reason };
      }
    }
  }

  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
```

`next++` 를 여러 워커가 공유해도 안전한 이유는 JavaScript가 단일 스레드이기 때문입니다. `await` 사이의 동기 구간은 끊기지 않으므로 두 워커가 같은 인덱스를 가져갈 수 없습니다.
결과는 입력 순서대로 담기고, 각 워커가 예외를 잡으므로 바깥 `Promise.all` 은 거절되지 않습니다.

```typescript
const results = await mapWithConcurrency(users, 20, (u) => send(u));

const failed = results
  .map((r, i) => ({ r, user: users[i] }))
  .filter(({ r }) => r.status === 'rejected');
```

같은 일을 하는 라이브러리로 `p-limit`, `p-map` 이 널리 쓰입니다. 직접 만든 20줄과 하는 일은 같으니, 의존성을 늘릴지 정도의 문제입니다.

> `p-limit`, `p-map` 의 최근 버전은 ESM 전용으로 배포됩니다. CommonJS 프로젝트라면 도입 전에 설치하려는 버전의 모듈 형식을 확인하세요.

### 중간에 멈추기

치명적인 오류(인증 만료, 상대 서버 전면 장애)가 나면 남은 항목을 시작하지 않는 편이 낫습니다. 워커가 다음 항목을 가져가기 전에 신호를 확인하게 합니다.

```typescript
// mapWithConcurrency가 signal: AbortSignal 을 추가 인자로 받는다고 할 때
async function worker(): Promise<void> {
  while (next < items.length && !signal.aborted) {
    const i = next++;
    // ... fn(items[i], i, signal) 호출은 위와 같다
  }
}
```

`fn` 에도 `signal` 을 넘기면 이미 진행 중인 HTTP 요청까지 끊을 수 있습니다. 이때 시작조차 안 한 항목은 `results` 에서 빈 칸으로 남으니, 호출한 쪽에서 "미처리"로 구분해야 합니다.

## 세마포어: 호출 지점이 여러 곳일 때

워커 풀은 "이 배열 하나"의 동시성을 제한합니다. 하지만 외부 API의 한도는 **프로세스 전체**에 걸립니다.
요청 A의 핸들러와 요청 B의 핸들러가 각자 동시성 20으로 돌면, 실제 동시 호출은 40입니다.

그럴 때는 호출 대상 하나에 세마포어 하나를 두고, 그 대상을 부르는 모든 코드가 같은 세마포어를 거치게 합니다.

```typescript
export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(
    private readonly max: number,
    private readonly maxQueue = Infinity,
  ) {}

  async acquire(): Promise<() => void> {
    if (this.active < this.max) {
      this.active++;
      return this.createRelease();
    }
    if (this.waiters.length >= this.maxQueue) {
      throw new Error('semaphore queue full');
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    return this.createRelease();
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const nextWaiter = this.waiters.shift();
      if (nextWaiter) nextWaiter(); // 자리를 그대로 넘긴다. active는 그대로.
      else this.active--;
    };
  }
}
```

```typescript
const smsApi = new Semaphore(10, 500);

export async function sendSms(to: string, body: string) {
  const release = await smsApi.acquire();
  try {
    return await smsClient.send({ to, body });
  } finally {
    release();
  }
}
```

`release` 를 `finally` 에서 부르지 않으면 예외가 날 때마다 자리가 하나씩 사라지고, 결국 아무도 진입하지 못합니다.
`release` 를 한 번만 동작하게 막아둔 것도 같은 이유입니다. 두 번 불리면 `active` 가 실제보다 작아져 상한이 조용히 풀립니다.

`maxQueue` 는 대기열 길이 상한입니다. 상한 없이 두면 상대가 느려질 때 대기열이 끝없이 쌓이고, 기다리는 요청들이 메모리와 클라이언트 타임아웃을 함께 잡아먹습니다.
줄이 너무 길면 빨리 거절하는 편이 [타임아웃 예산](/blog/retry-timeout-budget-circuit-breaker/) 관점에서도 낫습니다.

## 동시성 상한과 초당 상한은 다르다

"동시에 10개"와 "초당 10개"는 같은 말이 아닙니다. 둘은 응답 시간을 사이에 두고 연결됩니다.

```text
초당 처리량 ≈ 동시 실행 수 ÷ 평균 응답 시간

동시 10개, 응답 100ms  → 초당 약 100건
동시 10개, 응답 1초    → 초당 약 10건
```

동시성 상한에는 좋은 성질이 하나 있습니다. **상대가 느려지면 자동으로 덜 보냅니다.** 응답이 늦어지면 자리가 늦게 비고, 새 요청도 늦게 출발합니다. 느려진 서버를 더 두드리지 않는 자연스러운 배압입니다.

반대로 상대가 빨라지면 초당 요청 수가 올라갑니다. 외부 API의 한도가 "초당 N건"이라면 동시성 상한만으로는 그 한도를 보장하지 못합니다.
그럴 때는 출발 간격을 따로 조절합니다.

```typescript
export function createPacer(perSecond: number) {
  const interval = 1000 / perSecond;
  let nextAt = 0;

  return async function pace(): Promise<void> {
    const now = Date.now();
    const startAt = Math.max(now, nextAt);
    nextAt = startAt + interval; // 자리를 동기적으로 먼저 예약한다
    const wait = startAt - now;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  };
}

const pace = createPacer(20);
await mapWithConcurrency(users, 10, async (u) => {
  await pace();
  return send(u);
});
```

동시 10개를 넘지 않으면서 출발은 초당 20건 이하로 유지됩니다.
이 간격 조절도 프로세스 단위라는 한계는 같습니다. 여러 프로세스가 하나의 한도를 나눠 써야 한다면 [Redis 토큰 버킷](/blog/rate-limiting-token-bucket-redis/)처럼 공유 저장소에서 세야 합니다.

## 상한 숫자는 어떻게 정하는가

정답 숫자는 없고, 아래 제약 중 가장 작은 쪽에 맞춥니다.

**외부 한도.** 상대 API 문서에 적힌 동시·초당 한도. 한도의 100%가 아니라 여유를 두고, 429가 오면 `Retry-After` 를 존중해 재시도합니다.

**공유 자원.** 작업이 DB를 쓴다면 커넥션 풀 크기보다 **충분히 작게**. 풀 크기와 같게 잡으면 배치가 도는 동안 API 요청에 남는 커넥션이 없습니다.
배치 전용 풀을 따로 두는 것도 방법입니다.

**메모리.** 작업 하나의 메모리 고점 × 동시 실행 수가 컨테이너 한도보다 한참 아래여야 합니다.

**인스턴스 수.** 프로세스 안의 상한은 프로세스마다 적용됩니다. 인스턴스가 4대면 실제 동시성은 4배이고, 오토스케일링이 붙어 있다면 그 배수는 고정값이 아닙니다.
전체 동시성을 정확히 묶어야 한다면 작업을 큐에 넣고 [소비자 수를 고정하는 구조](/blog/worker-queue-fairness-tenant-isolation/)가 더 맞습니다.

{% comment %} TODO: 실제로 팬아웃 동시성 때문에 문제가 됐던 사례(대상 서비스, 증상, 정한 상한값)가 있다면 적어주세요 {% endcomment %}

## 어디까지 이 방식으로 버틸까

요청 안에서 수천 건을 처리하는 것 자체가 한계에 가까워지는 신호입니다. 프로세스가 재시작되면 진행 상황이 사라지고, 어디까지 보냈는지 알 길이 없습니다.

- **수십~수백 건, 요청 시간 안에 끝남**: 워커 풀이나 청크로 충분합니다.
- **수천 건 이상, 또는 재시작 후 이어서 해야 함**: 항목별 상태를 DB에 남기거나 큐로 넘깁니다. 동시성은 큐 소비자 수가 정합니다.
- **여러 곳에서 같은 외부 대상을 부름**: 대상별 세마포어, 여러 인스턴스라면 공유 저장소 기반 한도.

어느 쪽이든 출발점은 같습니다. `items.map(async ...)` 을 쓸 때마다, 그 배열이 만 건이 되는 날 몇 개가 동시에 출발하는지 한 번 물어보는 것입니다.
