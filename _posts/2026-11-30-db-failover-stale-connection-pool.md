---
layout: post
title: "DB 페일오버는 끝났다는데 API는 계속 실패한다 — 커넥션 풀이 붙잡고 있는 옛 주인"
date: 2026-11-30
tags: [backend, mysql, aws, rds, nodejs]
excerpt: "관리형 DB의 페일오버가 끝난 뒤에도 애플리케이션이 한참 실패하는 이유. 응답 없이 매달리는 죽은 소켓, 리더로 강등된 옛 라이터에 붙은 커넥션(ERROR 1290), DNS 캐시, 커밋 도중 끊긴 쓰기의 불확실성, 그리고 mysql2 풀에서 이를 걸러내는 설정과 코드."
---

콘솔의 이벤트 로그는 페일오버가 수십 초 만에 끝났다고 말합니다. 그런데 API의 에러는 그 뒤로도 몇 분씩 이어지고, 결국 누군가 서버를 재시작하고 나서야 멈춥니다.
DB는 이미 멀쩡합니다. 문제는 애플리케이션의 커넥션 풀이 **페일오버 이전의 세계**를 계속 들고 있다는 점입니다.

## 페일오버가 실제로 바꾸는 것

관리형 MySQL에서 페일오버는 대개 두 가지를 바꿉니다. 새 라이터가 정해지고, 쓰기용 엔드포인트의 DNS 레코드가 그 노드를 가리키도록 바뀝니다.
애플리케이션 입장에서 바뀌지 않는 것도 있습니다. **이미 열려 있는 TCP 연결**입니다.

DNS는 새 연결을 맺을 때만 조회됩니다. 풀에 쌓여 있던 연결은 여전히 옛 노드의 IP와 맺어져 있고, 그 연결이 어떤 상태인지는 페일오버 방식에 따라 다릅니다.

| 옛 연결의 상태 | 애플리케이션이 보는 증상 | 언제 드러나는가 |
| --- | --- | --- |
| 상대가 정상적으로 끊음 (FIN/RST 수신) | `ECONNRESET`, `PROTOCOL_CONNECTION_LOST` | 다음 쿼리 즉시 |
| 상대가 사라졌는데 아무 신호도 없음 | 쿼리가 응답 없이 매달림 | 타임아웃이 터질 때까지 |
| 옛 노드가 살아서 리더로 강등됨 | 읽기는 되고 쓰기만 `ERROR 1290` | 쓰기 쿼리마다, 무기한 |

첫 번째는 차라리 다행입니다. 에러가 바로 나고, 대부분의 드라이버가 그 연결을 풀에서 버립니다.
문제는 두 번째와 세 번째입니다.

## 응답 없는 소켓 — 에러조차 안 난다

노드가 갑자기 사라지면 커널이 RST를 보내줄 기회도 없습니다. 클라이언트 쪽 소켓은 **아직 연결된 상태**로 남고, 쿼리를 쓰면 TCP 재전송만 반복합니다.
리눅스의 TCP 재전송 한도는 기본 설정에서 분 단위입니다. 애플리케이션 타임아웃이 없다면 그 시간 내내 요청이 매달려 있습니다.

이게 위험한 이유는 [커넥션 풀 고갈 글](/blog/db-connection-pool-exhaustion/)에서 본 구조 그대로입니다.
매달린 연결은 풀에 반납되지 않고, 새 요청은 남은 연결을 기다리다 줄을 섭니다. DB는 이미 복구됐는데 풀은 죽은 연결로 가득 차 있습니다.

### 쿼리 타임아웃이 먼저다

가장 먼저 막아야 할 건 "영원히 기다리는 쿼리"입니다. mysql2는 쿼리마다 `timeout`을 받습니다.

```typescript
import mysql from "mysql2/promise";

const pool = mysql.createPool({
  uri: process.env.DATABASE_URL,
  connectionLimit: 20,
  connectTimeout: 3_000,     // 새 연결 맺기 (ms)
  enableKeepAlive: true,
  keepAliveInitialDelay: 10_000,
  maxIdle: 5,
  idleTimeout: 60_000,       // 유휴 연결을 오래 쥐고 있지 않기
});

export async function query<T>(sql: string, params: unknown[] = [], timeoutMs = 5_000) {
  const [rows] = await pool.query({ sql, values: params, timeout: timeoutMs });
  return rows as T;
}
```

`connectTimeout`은 페일오버 도중 아직 DNS가 옛 IP를 돌려줄 때 새 연결이 매달리는 것을 막고, 쿼리 `timeout`은 이미 맺어진 연결이 매달리는 것을 막습니다. 둘은 다른 구간입니다.
타임아웃이 터진 뒤 DB에서 쿼리가 계속 도는 문제는 [쿼리 타임아웃 글](/blog/query-timeout-cancellation-orphaned-queries/)에 따로 정리했습니다.

> 옵션 이름과 기본값은 mysql2 버전마다 다릅니다. 특히 `maxIdle`, `idleTimeout`은 비교적 최근에 들어온 옵션이라, 쓰는 버전의 README에서 지원 여부를 먼저 확인하세요.

### TCP keepalive는 보조 수단이다

`enableKeepAlive`는 유휴 소켓에 주기적으로 탐침을 보내 죽은 연결을 찾습니다. 다만 **탐침 간격과 횟수**는 OS 설정을 따르는 부분이 있고, 쿼리가 진행 중인 소켓에는 재전송 타이머가 먼저 작동합니다.
keepalive는 "쉬고 있는 연결을 미리 정리하는" 용도로 생각하고, 매달린 쿼리는 타임아웃으로 끊는다고 나눠두는 편이 정확합니다.

`idleTimeout`으로 유휴 연결을 짧게 유지하는 것도 같은 효과를 냅니다. 페일오버 순간 풀에 남아 있는 옛 연결의 수 자체가 줄어듭니다.

## 리더로 강등된 옛 라이터 — 가장 오래가는 실패

Aurora MySQL처럼 클러스터 안에 여러 인스턴스를 두는 구조에서는 페일오버 뒤 옛 라이터가 **리더로 다시 살아나는** 경우가 있습니다.
이때 옛 연결은 끊기지 않습니다. 소켓도 멀쩡하고 `SELECT`도 잘 됩니다. 쓰기만 이렇게 실패합니다.

```text
ERROR 1290 (HY000): The MySQL server is running with the --read-only option
so it cannot execute this statement
```

드라이버 입장에서 이건 연결 오류가 아니라 **평범한 쿼리 오류**입니다. 그래서 풀은 이 연결을 버리지 않고 다음 요청에 다시 빌려줍니다.
연결이 살아 있는 한 실패는 끝나지 않습니다. 서버를 재시작하면 고쳐지는 이유가 이것입니다.

### 1290을 받으면 그 연결을 버린다

해결은 단순합니다. 이 오류를 받은 연결은 풀에 돌려주지 말고 파기합니다.
`pool.query()`는 연결을 숨기기 때문에, 이 처리를 하려면 연결을 직접 빌려야 합니다.

```typescript
import type { PoolConnection } from "mysql2/promise";

const READ_ONLY_ERRNO = 1290;

const CONNECTION_LEVEL_CODES = new Set([
  "PROTOCOL_CONNECTION_LOST",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
]);

function isPoisoned(err: unknown): boolean {
  const e = err as { errno?: number; code?: string };
  return e.errno === READ_ONLY_ERRNO || (e.code !== undefined && CONNECTION_LEVEL_CODES.has(e.code));
}

export async function withConnection<T>(fn: (conn: PoolConnection) => Promise<T>): Promise<T> {
  const conn = await pool.getConnection();
  try {
    const result = await fn(conn);
    conn.release();
    return result;
  } catch (err) {
    if (isPoisoned(err)) {
      conn.destroy();   // 풀에서 제거, 다음 요청은 새 연결 → 새 DNS 조회
    } else {
      conn.release();
    }
    throw err;
  }
}
```

`destroy()`된 연결 대신 풀은 새 연결을 맺고, 그때 DNS를 다시 조회해 새 라이터로 갑니다.
쓰기 실패가 연결 하나당 한 번으로 줄어듭니다.

### 연결을 빌릴 때 라이터인지 확인하기

1290을 받은 뒤에 버리는 건 사후 처리입니다. 쓰기 경로가 민감하다면 빌릴 때 확인하는 방법도 있습니다.
Aurora MySQL에서는 리더 인스턴스의 `innodb_read_only`가 켜져 있으므로 이 값으로 구분할 수 있습니다.

```typescript
async function assertWriter(conn: PoolConnection): Promise<void> {
  const [rows] = await conn.query<any[]>("SELECT @@innodb_read_only AS ro");
  if (Number(rows[0].ro) === 1) {
    conn.destroy();
    throw Object.assign(new Error("connected to a reader"), { errno: READ_ONLY_ERRNO });
  }
}
```

대가는 왕복 한 번입니다. 매 대여마다 하면 쿼리 수가 두 배가 되니, 트랜잭션을 시작하는 쓰기 경로에만 붙이거나 페일오버 이벤트를 받은 뒤 일정 시간만 켜는 식으로 범위를 좁히는 게 현실적입니다.

> 어떤 변수로 라이터를 판별할지는 엔진마다 다릅니다. RDS MySQL의 리드 리플리카, Multi-AZ DB 클러스터, Aurora는 각각 구성이 다르니 쓰는 엔진의 공식 문서에서 확인하세요.

## DNS가 아직 옛 주소를 돌려줄 때

풀이 연결을 버리고 새로 맺어도, 이름 해석 결과가 옛 IP라면 같은 노드로 다시 갑니다.
관리형 DB의 엔드포인트는 TTL을 짧게 잡아두지만, 그 사이 어딘가에서 결과를 더 오래 쥐고 있으면 소용이 없습니다.

- **런타임** — Node.js는 기본적으로 `dns.lookup`을 매번 호출하고 자체 캐시를 두지 않습니다. 하지만 DNS 캐시 라이브러리를 붙였다면 TTL을 지키는지 확인해야 합니다. [HTTP keep-alive 글](/blog/http-client-keepalive-socket-exhaustion/)에서 본 것과 같은 함정입니다.
- **OS·사이드카** — 호스트의 로컬 캐시 리졸버나 서비스 메시 프록시가 별도 TTL을 가질 수 있습니다.
- **JVM 계열** — 다른 언어의 서비스가 같은 DB를 쓴다면, 런타임 수준의 DNS 캐시 설정이 따로 있다는 점을 기억해두세요.

확인은 페일오버 중에 애플리케이션 컨테이너 안에서 직접 해봅니다.

```bash
# 컨테이너 안에서 1초마다 엔드포인트가 어디로 풀리는지 찍기
while true; do
  printf '%s ' "$(date +%T)"
  getent hosts "$DB_HOST" | awk '{print $1}'
  sleep 1
done
```

`getent`는 OS의 리졸버 경로를 그대로 타기 때문에, `dig`로 권한 DNS에 직접 묻는 것보다 애플리케이션이 실제로 보는 값에 가깝습니다.

## 커밋 도중에 끊긴 쓰기

페일오버가 남기는 가장 까다로운 문제는 에러가 아니라 **모르는 상태**입니다.
`COMMIT`을 보냈는데 응답을 받기 전에 연결이 끊겼다면, 그 트랜잭션은 반영됐을 수도 있고 아닐 수도 있습니다.

```typescript
await withConnection(async (conn) => {
  await conn.beginTransaction();
  await conn.query("INSERT INTO payments (order_id, amount) VALUES (?, ?)", [orderId, amount]);
  await conn.commit();   // 여기서 ECONNRESET이면? 반영 여부를 알 수 없다
});
```

이 자리에서 무조건 재시도하면 중복 쓰기가 생기고, 무조건 실패로 처리하면 성공한 쓰기를 잃어버립니다.
그래서 페일오버를 견디는 쓰기는 결국 **다시 실행해도 안전한 쓰기**여야 합니다.

- 재시도해도 결과가 같도록 유니크 키나 [멱등키](/blog/idempotency-key-payment-api/)를 둔다.
- 재시도 전에 "이미 반영됐는가"를 조회할 수 있는 식별자를 요청 쪽에서 만든다.
- 재시도는 횟수와 시간을 제한한다. 페일오버 구간에 모든 인스턴스가 동시에 재시도하면 새 라이터가 뜨자마자 몰립니다. [재시도 증폭 글](/blog/retry-timeout-budget-circuit-breaker/)의 지수 백오프와 지터가 여기서 필요합니다.

{% comment %} TODO: 실제 페일오버(계획·비계획)를 겪은 적이 있다면 애플리케이션이 정상화되기까지 걸린 시간과 원인이 됐던 경로를 적어주세요 {% endcomment %}

## 드라이버를 바꾸거나, 사이에 하나를 둔다

여기까지는 애플리케이션 코드로 버티는 방법입니다. 구조적으로 이 문제를 줄이는 선택지도 있습니다.

### DB 프록시

AWS RDS Proxy 같은 관리형 프록시를 두면 애플리케이션은 프록시와 연결을 맺고, 프록시가 DB 쪽 연결을 관리합니다.
페일오버 때 클라이언트 연결을 유지한 채 뒤쪽만 새 라이터로 옮겨주기 때문에, 위에서 본 DNS·옛 연결 문제의 상당 부분이 애플리케이션 밖으로 나갑니다.

대가도 분명합니다.

- 비용이 추가되고, 네트워크 홉이 하나 늘어납니다.
- 세션 상태(임시 테이블, 세션 변수, 일부 `SET` 문)를 쓰면 연결이 특정 DB 연결에 **고정(pinning)**되어 다중화 이점이 줄어듭니다.
- 프록시 자체의 동작과 제한값을 새로 이해해야 합니다.

### 토폴로지를 아는 드라이버

AWS는 클러스터 토폴로지를 직접 조회해 DNS를 거치지 않고 새 라이터로 붙는 고급 드라이버 래퍼를 JDBC 등 몇몇 언어용으로 제공합니다.
DNS 전파를 기다리지 않는다는 장점이 있지만, 쓰는 언어와 ORM에서 지원되는지, 운영 중인 라이브러리 위에 얹을 수 있는지를 먼저 봐야 합니다. 지원 언어와 기능은 공식 문서에서 확인하세요.

| | 애플리케이션 처리 | DB 프록시 | 토폴로지 인식 드라이버 |
| --- | --- | --- | --- |
| 추가 비용 | 없음 | 있음 | 없음 |
| 코드 변경 | 풀 래퍼, 에러 분류 | 엔드포인트만 교체 | 드라이버 교체 |
| DNS 의존 | 있음 | 프록시가 흡수 | 줄어듦 |
| 커밋 불확실성 | 남음 | 남음 | 남음 |

마지막 행이 중요합니다. 어떤 선택을 해도 **응답을 못 받은 커밋**은 사라지지 않습니다. 멱등한 쓰기는 구조와 상관없이 필요합니다.

## 미리 페일오버시켜 보기

이 모든 건 실제로 페일오버를 일으켜 봐야 확인됩니다. 스테이징 환경에서 부하를 건 채로 강제 페일오버를 실행합니다.

```bash
# Aurora 클러스터
aws rds failover-db-cluster --db-cluster-identifier "$CLUSTER_ID"

# RDS Multi-AZ 인스턴스
aws rds reboot-db-instance --db-instance-identifier "$INSTANCE_ID" --force-failover
```

실행하는 동안 볼 것은 정해져 있습니다.

- 에러가 **언제 시작해서 언제 멈추는가**. 콘솔의 페일오버 완료 시각과의 차이가 애플리케이션이 더한 시간입니다.
- 에러 종류의 분포. `ECONNRESET`만 잠깐 나고 끝나면 정상이고, 1290이 계속 이어지면 옛 연결이 남아 있는 것입니다.
- 풀의 사용 중 연결 수. 타임아웃 없이 매달리면 여기서 천장에 붙습니다.
- [헬스체크](/blog/health-check-depth-dependency-cascade/)가 DB를 깊게 검사한다면 페일오버 동안 인스턴스가 전부 빠지지 않는지.

> 강제 페일오버는 실제로 쓰기를 끊습니다. 운영 환경에서는 점검 시간에, 영향 범위를 공지한 뒤에만 실행하세요.

한 번 돌려보면 "DB는 30초, 애플리케이션은 몇 분"이던 차이가 어디서 왔는지 대부분 드러납니다. [백업 복구 훈련](/blog/db-backup-restore-pitr-drill/)처럼, 이것도 사고가 나기 전에 한 번 해보는 것 자체가 대비입니다.
