---
layout: post
title: "catch를 써뒀는데 프로세스가 죽었다 — Node.js의 처리되지 않은 거절과 크래시 정책"
date: 2026-12-01
tags: [backend, nodejs, typescript, devops, architecture]
excerpt: "try/catch로 감싼 코드에서도 프로세스가 종료되는 이유. Node.js가 거절된 Promise를 '처리되지 않았다'고 판정하는 시점, --unhandled-rejections 모드, 흘려보낸 Promise를 막는 헬퍼와 린트 규칙, 그리고 uncaughtException을 받았을 때 살릴지 죽일지의 기준."
---

에러 로그에는 분명히 `catch` 블록 안쪽 줄이 찍혀 있어야 하는데, 실제로 남은 건 스택 하나와 종료 코드 1입니다. 컨테이너는 재시작됐고, 그 순간 처리 중이던 요청은 전부 끊겼습니다.
반대쪽 사고도 있습니다. 누군가 "죽지 않게" 전역 핸들러를 달아둔 서버가, 반쯤 깨진 상태로 며칠째 이상한 응답을 내고 있습니다.

둘 다 같은 질문에서 갈라집니다. **처리되지 않은 에러를 만났을 때 프로세스는 죽어야 하는가.**

## 감싸뒀는데 왜 처리되지 않았나

먼저 재현부터 합니다. 아래 코드는 두 작업을 동시에 시작하고, 둘 다 `try` 안에서 기다립니다.

```javascript
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const slow = sleep(100).then(() => "a");
  const failing = sleep(10).then(() => { throw new Error("b failed"); });

  try {
    await slow;
    await failing;
  } catch (e) {
    console.log("caught:", e.message);
  }
}

main();
```

Node.js 22에서 실행하면 `caught:`는 찍히지 않습니다. `Error: b failed` 스택과 함께 종료 코드 1로 끝납니다.

이유는 **판정 시점**입니다. `failing`은 10ms에 거절되는데, 그때 코드는 `await slow`에서 멈춰 있습니다. `failing`에는 아직 아무도 `.then`이나 `await`를 걸지 않았습니다.
Node.js는 거절된 Promise에 핸들러가 붙지 않은 채로 마이크로태스크 큐가 비면 그 거절을 "처리되지 않음"으로 판정합니다. 90ms 뒤에 `await failing`이 붙는 건 이미 늦습니다.

`try/catch`는 문법적으로 그 줄을 감싸고 있을 뿐, 거절이 일어난 **시간**을 감싸지는 못합니다.

### 고치는 법은 동시에 기다리는 것

여러 Promise를 먼저 만들어두고 하나씩 `await`하는 패턴이 이 문제의 가장 흔한 출처입니다. 동시에 기다리면 사라집니다.

```typescript
const [a, b] = await Promise.all([fetchA(), fetchB()]);
```

`Promise.all`은 만들어지는 순간 모든 입력에 핸들러를 붙입니다. 하나가 실패하면 즉시 거절되고, 나머지 결과는 버려집니다.
일부 실패를 허용해야 한다면 `Promise.allSettled`를 씁니다. 이쪽은 거절되지 않고 각 결과의 `status`를 돌려줍니다.

```typescript
const results = await Promise.allSettled(childIds.map((id) => sendReport(id)));
const failed = results.filter((r) => r.status === "rejected");
```

> `Promise.all`이 거절돼도 나머지 작업은 **취소되지 않고** 계속 돕니다. 결과만 버려질 뿐입니다. 실제로 멈춰야 하는 작업이라면 `AbortSignal`을 함께 넘겨야 합니다.

## Node.js가 거절을 다루는 방식

예전 Node.js는 처리되지 않은 거절에 경고만 찍고 계속 돌았습니다. Node.js 15부터 기본 동작이 바뀌어, 지금은 **처리되지 않은 거절이 곧 크래시**입니다.

이 동작은 `--unhandled-rejections` 플래그로 정해집니다.

| 모드 | 동작 |
| --- | --- |
| `throw` (기본) | `unhandledRejection` 이벤트를 발생시키고, 리스너가 없으면 처리되지 않은 예외로 던진다 |
| `strict` | 리스너 여부와 관계없이 처리되지 않은 예외로 던진다 |
| `warn` | 경고만 출력하고 계속 실행한다 |
| `warn-with-error-code` | 경고를 출력하고 종료 코드를 1로 설정한다 |
| `none` | 아무것도 하지 않는다 |

기본 모드에서 눈여겨볼 부분은 "리스너가 없으면"입니다. `process.on('unhandledRejection', ...)`을 하나라도 등록하면 **크래시가 사라집니다.**

```javascript
process.on("unhandledRejection", (reason) => {
  console.log("handler:", reason.message);
});

Promise.reject(new Error("x"));
setTimeout(() => console.log("still alive"), 50);
// handler: x
// still alive
// 종료 코드 0
```

로그를 남기려고 달아둔 핸들러 한 줄이 프로세스의 크래시 정책을 통째로 바꿉니다. 이 사실을 모르고 달아둔 코드가 꽤 많습니다.

> 모드 목록과 각 모드의 세부 동작은 Node.js 버전에 따라 달라질 수 있습니다. 실제로 쓰는 버전의 CLI 문서에서 `--unhandled-rejections` 항목을 확인하세요.

## 흘려보낸 Promise — 가장 흔한 출처

처리되지 않은 거절이 실제 서비스에서 터지는 자리는 대부분 정해져 있습니다. **결과를 기다리지 않기로 한 호출**입니다.

```typescript
app.post("/notices", async (req, res) => {
  const notice = await createNotice(req.body);
  sendPushToParents(notice.id);   // 응답을 늦추기 싫어서 await를 뺐다
  res.status(201).json(notice);
});
```

의도는 이해가 됩니다. 푸시 발송은 느리고, 사용자가 그걸 기다릴 이유는 없습니다.
하지만 `sendPushToParents`가 거절되면 아무도 그 거절을 받지 않습니다. 기본 모드라면 프로세스가 죽고, 그 순간 이 인스턴스가 처리 중이던 **다른 요청들**까지 함께 끊깁니다.

### 기다리지 않을 거라면 버리는 곳을 정한다

`await`를 빼는 건 괜찮습니다. 거절을 어디로 보낼지는 정해야 합니다. 그 결정을 한 곳에 모아두는 헬퍼를 씁니다.

```typescript
import { logger } from "./logger";

export function runDetached(name: string, task: () => Promise<unknown>): void {
  Promise.resolve()
    .then(task)
    .catch((err) => {
      logger.error({ err, task: name }, "detached task failed");
    });
}

// 사용
runDetached("push:notice-created", () => sendPushToParents(notice.id));
```

`task()`를 바로 호출하지 않고 `Promise.resolve().then(task)`로 감싼 데는 이유가 있습니다. `async`가 아닌 함수가 **동기적으로** 던지면 `.catch`가 붙기 전에 예외가 호출자에게 튀어나갑니다. `.then` 안에서 부르면 동기 예외도 거절로 바뀝니다.

다만 이 헬퍼는 "실패해도 된다"는 선언이기도 합니다. 진짜로 잃으면 안 되는 작업이라면 프로세스 메모리 안에서 흘려보낼 게 아니라 큐에 넣어야 합니다. 프로세스가 배포로 내려가는 순간 진행 중이던 작업은 그대로 사라집니다.
그 경계는 [트랜잭셔널 아웃박스 글](/blog/transactional-outbox-pattern/)과 [SQS 컨슈머 글](/blog/sqs-consumer-visibility-timeout-dlq/)에서 다뤘습니다.

### 린트로 막는다

사람이 매번 기억하는 방식은 오래가지 않습니다. typescript-eslint에는 이걸 잡는 규칙이 있습니다.

```javascript
// eslint.config.mjs
import tseslint from "typescript-eslint";

export default tseslint.config(
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
    },
  },
);
```

`no-floating-promises`는 반환된 Promise를 `await`하지도, `.catch`를 붙이지도, 반환하지도 않은 줄을 잡습니다. 의도적으로 버리는 경우는 `void` 연산자를 붙여 표시할 수 있는데, 그러면 거절은 여전히 처리되지 않습니다. 위의 `runDetached`처럼 처리 경로가 있는 쪽을 권합니다.
`no-misused-promises`는 `async` 함수를 `forEach` 콜백이나 이벤트 리스너처럼 **반환값을 무시하는 자리**에 넘기는 실수를 잡습니다.

> 두 규칙 모두 타입 정보가 필요해서 린트 시간이 늘어납니다. 설정 방식(`projectService` 등)은 typescript-eslint 메이저 버전마다 바뀌어 왔으니, 쓰는 버전의 문서를 따르세요.

### 프레임워크가 받아주는지 확인한다

Express 4는 라우트 핸들러가 반환한 Promise를 보지 않습니다. 핸들러 안에서 `await`한 쿼리가 실패하면 에러 미들웨어로 가지 않고 처리되지 않은 거절이 됩니다.
Express 5부터는 핸들러가 반환한 Promise가 거절되면 `next(err)`로 넘겨줍니다. 4를 쓰고 있다면 감싸는 함수가 필요합니다.

```typescript
import type { RequestHandler } from "express";

export const asyncHandler =
  (fn: (...args: Parameters<RequestHandler>) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };

app.get("/children/:id", asyncHandler(async (req, res) => {
  res.json(await findChild(req.params.id));
}));
```

이벤트 기반 API도 같은 구멍이 있습니다. `EventEmitter`는 `error` 이벤트에 리스너가 없으면 그 에러를 던지고, 스트림은 연결된 쪽 어디서든 `error`가 나면 같은 일이 벌어집니다.
스트림을 이어 붙일 때 `.pipe()` 대신 `node:stream/promises`의 `pipeline`을 쓰면 어느 단계의 에러든 하나의 거절로 모입니다.

## 그래서, 죽일 것인가 살릴 것인가

여기까지가 "처리되지 않은 에러를 만들지 않는 법"입니다. 그래도 언젠가는 하나가 빠져나옵니다. 그때의 정책을 정해둬야 합니다.

### uncaughtException은 살리지 않는다

동기 코드에서 던져진 예외가 아무 데서도 잡히지 않으면 `uncaughtException`이 됩니다. Node.js 공식 문서는 이 이벤트 뒤에 **정상적으로 실행을 재개하는 것은 안전하지 않다**고 명시합니다.
예외가 어느 지점에서 실행을 끊었는지 알 수 없기 때문입니다. 락을 잡고 풀기 전이었을 수도 있고, 메모리 상의 캐시를 반쯤 갱신한 상태였을 수도 있습니다.

"죽지 않게" 핸들러에서 로그만 찍고 넘어가면, 프로세스는 살아 있지만 그 상태를 아무도 보장하지 못합니다. 헬스체크는 통과하고, 일부 요청만 이상하게 실패하는 가장 찾기 어려운 장애가 됩니다.

### unhandledRejection은 선택지가 있다

거절은 조금 다릅니다. 거절된 Promise는 대개 그 비동기 흐름 하나만 끊고, 다른 요청의 상태를 직접 망가뜨리지는 않습니다.
그래서 "로그를 남기고 계속 돈다"는 선택이 `uncaughtException`보다는 덜 위험합니다.

| 정책 | 얻는 것 | 잃는 것 |
| --- | --- | --- |
| 크래시 (기본 동작) | 버그가 즉시 드러남, 상태 오염 위험 없음 | 같은 인스턴스의 진행 중 요청이 함께 끊김 |
| 로그 후 계속 실행 | 다른 요청은 영향 없음 | 버그가 로그 속에 묻힘, 리소스가 반납되지 않았을 수 있음 |
| 로그 후 정상 종료 | 진행 중 요청을 마무리하고 내려감 | 종료 경로를 구현·검증해야 함 |

여기서 "리소스가 반납되지 않았을 수 있음"이 실제 문제입니다. 거절이 `finally` 없이 커넥션을 빌린 함수에서 났다면, 그 커넥션은 풀에 돌아오지 않습니다. 계속 돌수록 [풀이 조금씩 마릅니다](/blog/db-connection-pool-exhaustion/).

정답은 서비스마다 다릅니다. 다만 어느 쪽을 고르든 **"어떤 정책인지 모르는 상태"**는 피해야 합니다.

### 정상 종료로 내려가는 핸들러

출발점으로 권할 만한 것은 세 번째, 둘 다 로그를 남기고 정상 종료 경로를 타는 방식입니다.
오케스트레이터가 새 인스턴스를 띄우고, 진행 중이던 요청은 가능한 만큼 마무리됩니다.

```typescript
import type { Server } from "node:http";
import { logger } from "./logger";
import { pool } from "./db";

let exiting = false;

export function installCrashHandlers(server: Server): void {
  const die = (kind: string, err: unknown) => {
    logger.fatal({ err, kind }, "fatal error, shutting down");
    if (exiting) return;
    exiting = true;
    process.exitCode = 1;

    // 정리가 끝나지 않아도 반드시 내려간다
    setTimeout(() => process.exit(1), 10_000).unref();

    server.close(() => {
      pool.end().finally(() => process.exit(1));
    });
  };

  process.on("uncaughtException", (err) => die("uncaughtException", err));
  process.on("unhandledRejection", (reason) => die("unhandledRejection", reason));
}
```

몇 가지 선택이 들어 있습니다.

- **하드 타임아웃.** `uncaughtException` 뒤의 상태는 믿을 수 없으니, 정리 코드 자체가 매달릴 수도 있습니다. 시간이 지나면 무조건 종료합니다. `unref()`는 이 타이머 때문에 프로세스가 붙잡히지 않게 합니다.
- **두 번째 에러는 무시.** 종료 중에 또 에러가 나면 핸들러가 다시 호출됩니다. `exiting` 플래그로 정리를 한 번만 시작합니다.
- **종료 코드 1.** 정상 종료 경로를 타더라도 오케스트레이터와 알람이 "비정상 종료"로 인식하게 합니다.

`server.close()`가 새 연결을 받지 않고 기존 요청이 끝나기를 기다리는 동작, 그리고 로드밸런서에서 빠지기까지의 시간차는 [배포 5xx 글](/blog/graceful-shutdown-deploy-5xx/)의 드레이닝과 같은 이야기입니다. 그쪽 종료 함수가 이미 있다면 여기서 그걸 재사용하면 됩니다.

> 로거가 비동기로 기록한다면 `process.exit()` 직전의 마지막 로그가 유실될 수 있습니다. 쓰는 로거가 종료 시점에 버퍼를 비우는 방법을 제공하는지 확인하세요. 크래시 직전 로그는 가장 필요한 로그입니다.

### 크래시는 숫자로 본다

크래시 정책을 정했다면, 크래시가 얼마나 자주 나는지가 지표가 되어야 합니다. 재시작이 자동이라 아무도 모르는 사이 하루 수십 번 죽고 있을 수 있습니다.

- 컨테이너 재시작 횟수와 비정상 종료 코드를 알람 대상에 넣습니다.
- `fatal` 로그에 `kind`를 남겨, `uncaughtException`과 `unhandledRejection`을 구분해 셉니다.
- 같은 스택이 반복되면 그건 운이 아니라 버그입니다. 핸들러가 아니라 원래 코드를 고칠 차례입니다.

{% comment %} TODO: 실제 서비스에서 처리되지 않은 거절로 인스턴스가 재시작된 사례가 있다면 원인이 된 코드 경로와 정한 정책을 적어주세요 {% endcomment %}

## 정리

- `try/catch`는 시간을 감싸지 못합니다. 먼저 만들어둔 Promise를 나중에 `await`하면, 그 사이의 거절은 처리되지 않은 것으로 판정됩니다. 동시에 기다리려면 `Promise.all`·`allSettled`를 씁니다.
- Node.js 15 이후 기본 동작은 처리되지 않은 거절에서 크래시입니다. `unhandledRejection` 리스너를 하나 달면 그 동작이 꺼집니다.
- 기다리지 않는 호출은 거절을 받을 곳을 정해서 흘려보내고, `no-floating-promises`로 빠뜨린 자리를 잡습니다.
- `uncaughtException` 뒤에는 계속 돌지 않습니다. 로그를 남기고, 하드 타임아웃을 둔 정상 종료로 내려가는 것이 출발점입니다.
