---
layout: post
title: "설정을 바꿨는데 새로고침할 때마다 값이 다르다 — 프로세스 안 캐시와 무효화 전파"
date: 2026-12-20
tags: [backend, redis, cache, architecture, typescript]
excerpt: "서버마다 메모리에 들고 있는 캐시가 각자 다른 시점의 값을 주는 이유. TTL이 정하는 낡음의 상한, Pub/Sub 무효화가 메시지를 잃는 경우, 무효화와 로딩이 엇갈릴 때 낡은 값이 다시 들어가는 경쟁, 버전 폴링이라는 대안, 그리고 요청 하나 안에서 값을 고정하는 방법까지."
---

관리자 화면에서 설정을 저장하고 새로고침하면 새 값이 보입니다. 한 번 더 누르면 옛 값이 보이고, 다시 누르면 또 새 값입니다.
DB에는 분명히 새 값이 들어가 있습니다.

로드밸런서 뒤에 서버가 여러 대 있고, 각자 메모리에 캐시를 들고 있다면 생기는 일입니다.
캐시가 하나가 아니라 **서버 수만큼** 있고, 각각 다른 시점에 채워졌을 뿐입니다.

## 왜 굳이 프로세스 안에 두는가

Redis 같은 공유 캐시를 두면 이 문제는 대부분 사라집니다. 그런데도 프로세스 안에 캐시를 두는 데는 이유가 있습니다.

- 요청마다 읽는 값이 있다 — 테넌트 설정, 기능 플래그, 권한 표, 코드 테이블
- Redis 왕복도 요청당 여러 번이면 무시할 수 없다
- Redis가 흔들려도 이 값들은 계속 읽혀야 한다

이 값들의 공통점은 **읽기는 엄청 많고 쓰기는 드물다**는 것입니다. 그래서 메모리에 두는 게 이득이 큽니다.
대가는 하나입니다. 쓰기가 일어났을 때 다른 서버들이 그 사실을 알 방법이 따로 필요합니다.

| | 프로세스 안 캐시 | 공유 캐시 (Redis 등) |
| --- | --- | --- |
| 읽기 비용 | 메모리 접근 | 네트워크 왕복 |
| 사본 수 | 인스턴스 수만큼 | 하나 |
| 무효화 | 모든 인스턴스에 알려야 함 | 한 번 지우면 끝 |
| 캐시 저장소 장애 | 영향 없음 | 읽기 경로가 같이 흔들림 |
| 메모리 | 인스턴스마다 중복 | 한 곳 |

## 출발점: TTL은 낡음의 상한이다

가장 단순한 형태는 TTL만 거는 것입니다.
TTL이 30초면, 어떤 서버든 **최대 30초까지 낡은 값**을 줄 수 있다는 약속이 됩니다.

이 약속을 먼저 정해야 합니다. 다른 장치는 전부 이 상한을 줄이기 위한 것이고, 그 장치들이 실패했을 때 남는 마지막 안전선도 TTL입니다.
그래서 아래에서 무효화를 붙이더라도 **TTL은 빼지 않습니다.**

캐시 자체를 먼저 만듭니다. 몇 가지를 같이 챙겨야 합니다.

- 만료 판정은 단조 시계로 (벽시계가 움직이면 TTL이 늘거나 줄어듭니다)
- 같은 키를 동시에 여러 요청이 놓치면 로딩은 한 번만
- 개수 상한 (상한 없는 `Map`은 캐시가 아니라 누수입니다)
- **무효화 이후에 끝난 로딩은 저장하지 않기** — 이게 핵심입니다

```typescript
import { performance } from 'node:perf_hooks';

type Entry<V> = { value: V; expiresAt: number };

export class LocalCache<V> {
  private entries = new Map<string, Entry<V>>();
  private inflight = new Map<string, Promise<V>>();
  private epoch = 0; // 무효화가 일어날 때마다 증가

  constructor(private readonly opts: { ttlMs: number; maxEntries: number }) {}

  async get(key: string, load: () => Promise<V>): Promise<V> {
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > performance.now()) {
      // Map은 삽입 순서를 기억한다. 다시 넣어서 가장 최근으로 옮긴다
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit.value;
    }

    const pending = this.inflight.get(key);
    if (pending) return pending;

    const epochAtStart = this.epoch;
    const p: Promise<V> = load()
      .then((value) => {
        // 로딩 도중 무효화가 있었다면 이 값은 이미 낡았을 수 있다
        if (this.epoch === epochAtStart) this.store(key, value);
        return value;
      })
      .finally(() => {
        if (this.inflight.get(key) === p) this.inflight.delete(key);
      });

    this.inflight.set(key, p);
    return p;
  }

  invalidate(key: string): void {
    this.entries.delete(key);
    this.inflight.delete(key); // 이후 요청은 진행 중인 옛 로딩에 합류하지 않는다
    this.epoch++;
  }

  clear(): void {
    this.entries.clear();
    this.inflight.clear();
    this.epoch++;
  }

  private store(key: string, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: performance.now() + this.opts.ttlMs });
    while (this.entries.size > this.opts.maxEntries) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
  }
}
```

검증된 LRU 라이브러리를 써도 됩니다. 다만 그 경우에도 `epoch` 검사에 해당하는 부분은 직접 챙겨야 하는 경우가 많습니다.

### 무효화와 로딩이 엇갈리는 경쟁

`epoch` 검사가 왜 필요한지는 순서를 적어보면 보입니다.

```text
t0  요청 A: 캐시 미스 → DB에서 읽기 시작 (옛 값)
t1  관리자: DB 갱신 커밋
t2  무효화 도착 → 캐시에서 키 삭제 (지울 게 아직 없음)
t3  요청 A: 옛 값 로딩 완료 → 캐시에 저장
    → 이후 TTL이 끝날 때까지 이 서버는 옛 값을 준다
```

무효화는 "지금 있는 걸 지워라"라서, **아직 도착하지 않은 값**은 막지 못합니다.
그래서 로딩을 시작한 시점의 세대를 기억해두고, 끝났을 때 세대가 바뀌었으면 저장하지 않습니다.

위 구현은 세대를 키별이 아니라 캐시 전체에 하나만 둡니다. 키별로 두면 정확하지만, 무효화된 키마다 세대 기록이 쌓여서 그것도 상한이 필요해집니다.
전체 하나로 두면 다른 키의 무효화 때문에 저장을 한 번 건너뛸 뿐이라, 쓰기가 드문 데이터에서는 손해가 거의 없습니다.

> 쓰기가 잦은 데이터라면 이 방식은 캐시가 계속 저장을 건너뛰게 만듭니다. 그런 데이터는 애초에 프로세스 안 캐시에 맞지 않는다는 신호이기도 합니다.

## 방법 1: Pub/Sub로 무효화를 방송한다

쓰기가 일어나면 모든 인스턴스에 "이 키를 지워라"를 보냅니다. Redis Pub/Sub가 흔한 선택입니다.

```typescript
import Redis from 'ioredis';

const CHANNEL = 'cache:invalidate';

// 구독 모드에 들어간 연결은 다른 명령을 못 쓴다. 발행용과 구독용을 따로 둔다
const pub = new Redis(process.env.REDIS_URL!);
const sub = new Redis(process.env.REDIS_URL!);

export async function listenInvalidations(cache: LocalCache<unknown>): Promise<void> {
  sub.on('message', (channel: string, message: string) => {
    if (channel !== CHANNEL) return;
    const { key } = JSON.parse(message) as { key: string };
    cache.invalidate(key);
  });

  // 연결이 끊겼던 동안의 메시지는 오지 않는다. 다시 붙으면 전부 비운다
  sub.on('ready', () => cache.clear());

  await sub.subscribe(CHANNEL);
}

export async function broadcastInvalidation(key: string): Promise<void> {
  await pub.publish(CHANNEL, JSON.stringify({ key }));
}
```

쓰는 쪽은 **커밋이 끝난 뒤에** 방송합니다. 커밋 전에 보내면, 다른 서버가 무효화를 받고 곧바로 다시 읽었을 때 아직 옛 값이 보입니다.

```typescript
await db.transaction(async (tx) => {
  await tx.updateTenantSettings(tenantId, patch);
});

settingsCache.invalidate(tenantId);           // 자기 자신은 즉시
await broadcastInvalidation(tenantId).catch((err) => {
  // 방송이 실패해도 쓰기는 성공이다. TTL이 상한을 지켜준다
  logger.warn({ err, tenantId }, 'cache invalidation broadcast failed');
});
```

### Pub/Sub가 놓치는 것

Redis Pub/Sub는 **최대 한 번 전달**입니다. 구독자가 그 순간 연결돼 있지 않으면 메시지는 그냥 사라지고, 나중에 다시 받을 방법이 없습니다.

- 네트워크가 잠깐 끊긴 인스턴스
- 재접속 직후, 재구독이 끝나기 전의 짧은 틈
- 막 기동해서 아직 구독을 시작하지 않은 인스턴스 (이건 캐시도 비어 있으니 대개 괜찮습니다)

재접속할 때 전부 비우는 처리로 대부분을 덮을 수 있지만, 재구독이 끝나기 전의 틈까지 완전히 막지는 못합니다.
그래서 Pub/Sub 방식의 실제 약속은 "보통은 즉시, 최악의 경우 TTL"입니다.

> `ready` 이벤트가 언제 발생하는지, 재접속 시 자동 재구독을 하는지는 클라이언트 라이브러리와 설정에 따라 다릅니다. 쓰는 라이브러리의 문서에서 재연결 동작을 확인하세요.

전달 보장이 꼭 필요하면 Redis Streams처럼 소비 위치를 기억하는 구조를 쓸 수 있지만, 인스턴스마다 읽은 위치를 관리해야 해서 설정 캐시 하나에 들이기엔 무거운 편입니다.

## 방법 2: 버전을 폴링한다

방송 대신, 각 인스턴스가 **작은 버전 번호 하나**를 주기적으로 확인하는 방법도 있습니다.

```sql
CREATE TABLE cache_versions (
  namespace VARCHAR(64) NOT NULL PRIMARY KEY,
  version   BIGINT UNSIGNED NOT NULL DEFAULT 0
);

-- 설정을 바꾸는 트랜잭션 안에서 같이 올린다
UPDATE cache_versions
SET version = version + 1
WHERE namespace = 'tenant_settings';
```

데이터 변경과 버전 증가가 **같은 트랜잭션**에 들어가므로, 버전이 올랐는데 데이터는 그대로인 상태가 없습니다. 방송이 실패하는 경우를 따로 생각할 필요도 없습니다.

```typescript
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { setTimeout as sleep } from 'node:timers/promises';

export async function pollVersions(
  pool: Pool,
  caches: Record<string, LocalCache<unknown>>,
  intervalMs = 2_000,
): Promise<never> {
  const seen = new Map<string, number>();

  for (;;) {
    try {
      const [rows] = await pool.query<RowDataPacket[]>(
        'SELECT namespace, version FROM cache_versions',
      );
      for (const { namespace, version } of rows) {
        const v = Number(version);
        const prev = seen.get(namespace);
        if (prev !== undefined && prev !== v) caches[namespace]?.clear();
        seen.set(namespace, v);
      }
    } catch (err) {
      logger.warn({ err }, 'cache version poll failed');
    }
    // setInterval 대신 끝난 뒤 기다린다. 쿼리가 느려도 겹쳐 돌지 않는다
    await sleep(intervalMs);
  }
}
```

이 방식의 성질은 Pub/Sub와 반대입니다.

- 메시지를 잃을 일이 없습니다. 언제 확인하든 지금 버전과 비교하니까요.
- 대신 즉시 반영되지 않습니다. 낡음의 상한이 **폴링 간격**이 됩니다.
- 무효화 단위가 거칠어집니다. 네임스페이스 안의 키 하나가 바뀌어도 그 네임스페이스 전체를 비웁니다.
- 부하는 "인스턴스 수 ÷ 폴링 간격"만큼의 가벼운 조회로 일정합니다.

버전 행 하나에 쓰기가 몰리면 그 행이 경합 지점이 됩니다. 설정처럼 쓰기가 드문 데이터에서는 문제가 안 되지만, 자주 바뀌는 데이터에 같은 구조를 쓰면 쓰기 쪽이 막힙니다.

> 버전과 데이터를 서로 다른 곳에서 읽지 않도록 주의하세요. 버전은 프라이머리에서, 데이터는 지연이 있는 리플리카에서 읽으면 "버전은 새것, 다시 채운 값은 옛것"이 됩니다.

## 저장한 사람에게는 바로 보여줘야 한다

무효화가 아무리 빨라도, 저장 직후의 다음 요청이 다른 서버로 가면 그 순간에는 옛 값이 보일 수 있습니다.
다른 사용자에게는 몇 초 늦어도 대개 괜찮지만, **방금 저장한 사람**에게는 저장이 안 된 것처럼 보입니다.

이건 캐시 무효화로 풀기보다 경로를 나누는 편이 쉽습니다.

- 저장 응답에 저장된 값을 그대로 담아 돌려주고, 화면은 그 값을 쓴다
- 관리 화면의 조회 API는 캐시를 거치지 않고 원본을 읽는다

관리 화면의 조회는 양이 적어서 캐시를 우회해도 부담이 없습니다. 캐시는 요청이 많은 쪽에만 두면 됩니다.

## 요청 하나 안에서는 값을 고정한다

요청 처리 도중에 무효화가 도착하면, 한 요청이 앞부분에서는 옛 설정을, 뒷부분에서는 새 설정을 읽을 수 있습니다.
"알림 켜짐"을 보고 작업을 시작했는데 마지막 단계에서 "알림 꺼짐"을 읽는 식입니다.

요청 시작 시점에 한 번 읽어서 그 요청이 끝날 때까지 같은 객체를 쓰면 이 문제가 없어집니다.

```typescript
app.use(async (req, res, next) => {
  try {
    req.settings = await settingsCache.get(req.tenantId, () => loadSettings(req.tenantId));
    next();
  } catch (err) {
    next(err);
  }
});
```

이후 코드는 `req.settings`만 봅니다. 캐시를 직접 다시 조회하지 않습니다.
값 자체를 고정하고 싶다면 캐시에 넣기 전에 `Object.freeze`를 걸어, 어느 요청이 공유 객체를 고쳐버리는 사고도 같이 막습니다.

## 무엇을 캐시하면 안 되는가

결국 질문은 하나입니다. **이 값이 몇 초 낡으면 무슨 일이 생기는가.**

- 화면 문구, 코드 테이블, 기능 플래그 — 몇 초 늦어도 괜찮습니다. 긴 TTL에 무효화를 얹으면 됩니다.
- 테넌트 설정 — 대개 괜찮지만, 저장한 사람에게는 바로 보여야 합니다.
- 권한 회수, 계정 정지 — 낡은 값이 곧 보안 사고입니다. 캐시하더라도 TTL을 아주 짧게 하거나, 회수만큼은 원본을 확인합니다.
- 잔액, 재고, 정원 — 프로세스 안 캐시에 두지 않습니다. 판단은 원본에서 해야 합니다.

{% comment %} TODO: 실제 서비스에서 프로세스 안 캐시에 두고 있는 데이터와 정한 TTL·무효화 방식이 있다면 예시로 덧붙여 주세요 {% endcomment %}

## 비교

| | TTL만 | Pub/Sub 무효화 | 버전 폴링 |
| --- | --- | --- | --- |
| 낡음의 상한 | TTL | 보통 즉시, 최악 TTL | 폴링 간격 |
| 메시지 유실 | 해당 없음 | 있음 (끊긴 동안) | 없음 |
| 추가 인프라 | 없음 | Redis 등 | 버전 테이블 하나 |
| 무효화 단위 | — | 키 | 네임스페이스 |
| 쓰기와의 원자성 | — | 커밋 후 별도 발행 | 같은 트랜잭션 |
| 상시 부하 | 없음 | 연결 유지 | 주기적 조회 |

둘을 섞는 것도 흔합니다. Pub/Sub로 빠르게 지우고, 버전 폴링을 긴 간격으로 돌려 놓친 무효화를 줍고, TTL을 마지막 안전선으로 둡니다.

## 정리

- 프로세스 안 캐시는 서버 수만큼 존재합니다. 새로고침할 때마다 값이 바뀌는 건 그 사본들이 서로 다른 시점에 채워졌기 때문입니다.
- TTL은 낡음의 상한입니다. 무효화를 붙여도 TTL은 남겨둡니다.
- 무효화는 "지금 있는 것"만 지웁니다. 로딩 도중 무효화가 있었다면 그 결과를 저장하지 않아야 합니다.
- Redis Pub/Sub는 끊긴 동안의 메시지를 잃습니다. 재접속 시 전부 비우고, TTL이나 버전 폴링으로 뒤를 받칩니다.
- 저장한 사람에게 보여주는 값과 요청 하나 안의 일관성은 캐시 무효화가 아니라 경로 설계로 풉니다.
