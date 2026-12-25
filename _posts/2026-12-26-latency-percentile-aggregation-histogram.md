---
layout: post
title: "서버별 p99를 평균 냈는데 실제 p99의 절반이다 — 지연 백분위를 합치는 방법"
date: 2026-12-26
tags: [observability, prometheus, monitoring, nodejs, devops]
excerpt: "인스턴스별 p99를 평균 내거나 최댓값을 취하면 왜 실제 p99와 방향조차 일관되지 않게 어긋나는지 시뮬레이션으로 확인하고, 히스토그램 버킷을 먼저 합친 뒤 백분위를 계산하는 PromQL, Summary를 집계하면 안 되는 이유, histogram_quantile의 보간 오차와 +Inf 버킷 함정, 백분위 대신 '임계값 이하 비율'을 보는 방법까지 정리합니다."
---

대시보드의 "API p99" 패널이 400ms를 가리키는데, 사용자 쪽에서 재면 느린 요청이 그보다 훨씬 많습니다.
패널 쿼리를 열어보면 서버마다 p99를 구한 다음 `avg()` 로 묶어둔 경우가 많습니다.

평균은 익숙한 연산이라 아무도 의심하지 않습니다. 그런데 백분위는 평균을 낼 수 있는 값이 아닙니다.
얼마나 틀리는지, 그리고 무엇을 합쳐야 맞는지를 코드로 확인해봅니다.

## 백분위는 더할 수 없다

서버 네 대가 있고, 그중 한 대만 느린 상황을 만들어봅니다. 실제 응답 시간 분포와 비슷하게 꼬리가 긴 로그정규 분포를 쓰고, 시드를 고정해서 몇 번을 돌려도 같은 숫자가 나오게 했습니다.

```typescript
// percentile.ts — node --experimental-strip-types percentile.ts
function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 로그정규 분포로 응답 시간(초)을 n개 만든다. 시드가 같으면 결과도 같다.
function latencies(n: number, median: number, spread: number, seed: number) {
  const rand = mulberry32(seed);
  return Array.from({ length: n }, () => {
    const z = Math.sqrt(-2 * Math.log(rand() || 1e-12)) * Math.cos(2 * Math.PI * rand());
    return median * Math.exp(spread * z);
  });
}

function quantile(values: number[], q: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)];
}

function report(title: string, servers: Record<string, number[]>) {
  console.log(`[${title}]`);
  const p99s = Object.entries(servers).map(([name, v]) => {
    const p99 = quantile(v, 0.99);
    console.log(`  ${name}  요청 ${String(v.length).padStart(5)}건  p99 ${p99.toFixed(3)}s`);
    return p99;
  });
  const avg = p99s.reduce((a, b) => a + b, 0) / p99s.length;
  console.log(`  서버별 p99 평균  ${avg.toFixed(3)}s`);
  console.log(`  서버별 p99 최댓값 ${Math.max(...p99s).toFixed(3)}s`);
  console.log(`  전체 요청의 p99  ${quantile(Object.values(servers).flat(), 0.99).toFixed(3)}s`);
}

// A: 느린 한 대가 요청을 적게 받는다
report('A', {
  'api-1': latencies(9_000, 0.08, 0.5, 1),
  'api-2': latencies(9_000, 0.08, 0.5, 2),
  'api-3': latencies(9_000, 0.08, 0.5, 3),
  'api-4': latencies(1_000, 0.40, 0.6, 4),
});

// B: 느린 한 대가 요청 대부분을 받는다
report('B', {
  'api-1': latencies(1_000, 0.08, 0.5, 1),
  'api-2': latencies(1_000, 0.08, 0.5, 2),
  'api-3': latencies(1_000, 0.08, 0.5, 3),
  'api-4': latencies(9_000, 0.15, 0.7, 4),
});
```

Node.js 22 이상에서 `node --experimental-strip-types percentile.ts` 로 그대로 돌아갑니다. 결과는 이렇습니다.

```text
[A]
  api-1  요청  9000건  p99 0.252s
  api-2  요청  9000건  p99 0.256s
  api-3  요청  9000건  p99 0.259s
  api-4  요청  1000건  p99 1.748s
  서버별 p99 평균  0.629s
  서버별 p99 최댓값 1.748s
  전체 요청의 p99  0.547s
[B]
  api-1  요청  1000건  p99 0.246s
  api-2  요청  1000건  p99 0.280s
  api-3  요청  1000건  p99 0.242s
  api-4  요청  9000건  p99 0.793s
  서버별 p99 평균  0.390s
  서버별 p99 최댓값 0.793s
  전체 요청의 p99  0.746s
```

A에서는 평균이 실제보다 **크게**, B에서는 실제의 **절반 가까이로 작게** 나옵니다.
틀린 방향조차 정해져 있지 않습니다. 그래서 "평균이니 대략 비슷하겠지"라는 보정도 할 수 없습니다.

### 왜 틀리는가

서버별 p99는 각 서버 안에서 "느린 쪽 1%가 시작되는 지점"입니다. 이 숫자에는 그 서버가 요청을 몇 건 받았는지가 남아 있지 않습니다.
평균은 네 서버를 같은 무게로 섞으니, 요청 1000건짜리 서버와 9000건짜리 서버가 같은 발언권을 가집니다.

무게를 맞춰 가중 평균을 내도 해결되지 않습니다. 전체의 p99는 네 분포를 합친 분포에서 다시 1% 지점을 찾아야 나오는 값이라, 각 분포의 1% 지점만 알아서는 계산할 수 없습니다.

최댓값은 보수적으로 보이지만 이것도 답이 아닙니다. A에서 최댓값 1.748초보다 느린 요청은 전체의 0.04%뿐입니다. 사실상 p99.96에 해당하는 값을 p99라고 부르면 알람이 필요 이상으로 울립니다.
"가장 나쁜 인스턴스가 얼마나 나쁜가"라는 다른 질문의 답일 뿐입니다.

## 합칠 수 있는 것을 먼저 합친다

합칠 수 있는 건 **개수**입니다. "0.3초 이하로 끝난 요청이 몇 건인가"는 서버 네 대의 값을 그냥 더하면 됩니다.
Prometheus 히스토그램이 버킷마다 누적 개수를 내보내는 이유가 이것입니다.

prom-client로 히스토그램을 만드는 코드는 이렇습니다.

```typescript
import { Histogram } from 'prom-client';

export const httpDuration = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP 요청 처리 시간',
  labelNames: ['route', 'method', 'status'],
  buckets: [0.05, 0.1, 0.3, 0.5, 1, 2, 5],
});

// 미들웨어에서
const end = httpDuration.startTimer({ method: req.method });
res.on('finish', () => {
  end({ route: routePattern(req), status: String(res.statusCode) });
});
```

이렇게 내보낸 버킷을 쿼리할 때 순서가 중요합니다. **버킷을 먼저 합치고, 백분위는 마지막에 한 번** 계산합니다.

```promql
# 맞음: 인스턴스를 지운 채 le별로 합친 뒤 백분위를 구한다
histogram_quantile(
  0.99,
  sum by (le) (rate(http_request_duration_seconds_bucket{job="api"}[5m]))
)

# 틀림: 인스턴스마다 백분위를 구한 뒤 평균을 낸다
avg(
  histogram_quantile(0.99, rate(http_request_duration_seconds_bucket{job="api"}[5m]))
)
```

`sum by (le)` 에서 `le` 를 빼먹으면 버킷 경계 정보가 사라져 `histogram_quantile` 이 계산할 수 없습니다. 라우트별로 보고 싶다면 `sum by (le, route)` 처럼 `le` 를 남긴 채 라벨을 더합니다.

### 시간 축도 마찬가지다

"하루 동안의 p99"를 구하려고 5분 p99 값을 `avg_over_time` 으로 평균 내는 것도 같은 실수입니다. 새벽 5분과 피크 5분이 같은 무게로 섞입니다.
긴 구간의 백분위가 필요하면 `rate` 의 구간 자체를 늘립니다.

```promql
histogram_quantile(
  0.99,
  sum by (le) (rate(http_request_duration_seconds_bucket{job="api"}[1d]))
)
```

긴 구간 쿼리가 무거우면 레코딩 룰을 씁니다. 이때도 저장할 것은 백분위가 아니라 **합친 버킷의 증가율**입니다.

```yaml
groups:
  - name: api-latency
    rules:
      - record: route_le:http_request_duration_seconds_bucket:rate5m
        expr: sum by (route, le) (rate(http_request_duration_seconds_bucket{job="api"}[5m]))
```

p99를 레코딩해두면 나중에 그걸 다시 합칠 방법이 없습니다. 버킷 증가율을 남겨두면 라우트를 묶든 풀든 마지막에 `histogram_quantile` 한 번으로 끝납니다.

> 이렇게 남긴 5분 증가율로 하루 백분위를 만들 때는 `avg_over_time(route_le:http_request_duration_seconds_bucket:rate5m[1d])` 처럼 버킷별 증가율을 시간 평균한 뒤 `histogram_quantile` 에 넣습니다. 평균을 내는 대상이 백분위가 아니라 **버킷별 개수 증가율**이라서 앞의 실수와 다릅니다. 다만 룰 평가가 빠진 구간이 있으면 그만큼 어긋나니, 정확한 값이 필요한 보고서라면 원본 버킷에 긴 `rate` 를 쓰는 쪽이 안전합니다.

## Summary는 왜 합칠 수 없는가

prom-client에는 Summary도 있습니다. 백분위를 프로세스 안에서 직접 계산해 내보내는 타입입니다.

```typescript
import { Summary } from 'prom-client';

export const httpDurationSummary = new Summary({
  name: 'http_request_duration_summary_seconds',
  help: 'HTTP 요청 처리 시간',
  percentiles: [0.5, 0.9, 0.99],
  maxAgeSeconds: 600,
  ageBuckets: 5,
});
```

이 메트릭은 `{quantile="0.99"}` 라벨이 붙은 시계열로 나옵니다. 이미 각 프로세스가 계산을 끝낸 백분위라서, 서버 여러 대의 값을 합치는 건 첫 번째 시뮬레이션의 "p99 평균"과 똑같은 계산이 됩니다.
`_sum` 과 `_count` 는 같이 나오므로 평균 응답 시간은 합칠 수 있지만, 백분위는 합칠 수 없습니다.

| | Histogram | Summary |
| --- | --- | --- |
| 백분위 계산 위치 | 쿼리할 때 (서버) | 기록할 때 (프로세스 안) |
| 인스턴스 간 집계 | 버킷을 더하면 됨 | 백분위는 불가 |
| 백분위 정확도 | 버킷 경계에 따라 근삿값 | 그 프로세스 안에서는 정확 |
| 나중에 다른 백분위 | 버킷만 있으면 아무거나 | 미리 정한 것만 |
| 비용 | 버킷 수만큼 시계열 | 백분위 수만큼 시계열 + 프로세스 내 계산 |

인스턴스가 한 대뿐이고 앞으로도 늘지 않는다면 Summary도 쓸 수 있습니다. 하지만 오토스케일링을 하거나 컨테이너가 재시작될 때마다 시계열이 갈라지는 환경이라면 히스토그램이 기본값입니다.

## 히스토그램이 대신 치르는 값

히스토그램은 개별 응답 시간을 버리고 "어느 구간에 몇 건"만 남깁니다. 그래서 `histogram_quantile` 은 백분위가 떨어진 버킷 안에서 **값이 고르게 퍼져 있다고 가정하고 선형 보간**합니다.

그 계산을 같은 파일에 이어 붙여 시나리오 A의 전체 요청에 적용해봅니다.

```typescript
// 누적 버킷: bounds[i] 이하인 관측 개수 (Prometheus의 le와 같은 의미)
function toBuckets(values: number[], bounds: number[]) {
  return { bounds, counts: bounds.map((b) => values.filter((v) => v <= b).length), total: values.length };
}

// histogram_quantile이 하는 계산을 그대로 옮긴 것
function histogramQuantile(q: number, h: ReturnType<typeof toBuckets>) {
  const rank = q * h.total;
  const i = h.counts.findIndex((c) => c >= rank);
  if (i === -1) return h.bounds[h.bounds.length - 1]; // +Inf 버킷이면 가장 큰 유한 경계를 돌려준다
  const lower = i === 0 ? 0 : h.bounds[i - 1];
  const below = i === 0 ? 0 : h.counts[i - 1];
  return lower + (h.bounds[i] - lower) * ((rank - below) / (h.counts[i] - below));
}

const allA = [
  ...latencies(9_000, 0.08, 0.5, 1), ...latencies(9_000, 0.08, 0.5, 2),
  ...latencies(9_000, 0.08, 0.5, 3), ...latencies(1_000, 0.40, 0.6, 4),
];
console.log(`실제 p99 ${quantile(allA, 0.99).toFixed(3)}s`);
for (const bounds of [
  [0.05, 0.1, 0.3, 0.5, 1, 2, 5],
  [0.05, 0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 1, 2, 5],
  [0.05, 0.1, 0.3, 0.5],
]) {
  const h = toBuckets(allA, bounds);
  console.log(`버킷 ${JSON.stringify(bounds)} → 추정 p99 ${histogramQuantile(0.99, h).toFixed(3)}s`);
}
const h = toBuckets(allA, [0.05, 0.1, 0.3, 0.5, 1, 2, 5]);
console.log(`0.5초 이하 비율 ${((h.counts[3] / h.total) * 100).toFixed(2)}%`);
```

```text
실제 p99 0.547s
버킷 [0.05,0.1,0.3,0.5,1,2,5] → 추정 p99 0.611s
버킷 [0.05,0.1,0.25,0.4,0.5,0.6,0.75,1,2,5] → 추정 p99 0.558s
버킷 [0.05,0.1,0.3,0.5] → 추정 p99 0.500s
0.5초 이하 비율 98.78%
```

첫 번째 버킷 구성에서 p99는 0.5~1초 버킷에 떨어집니다. 이 구간 안의 요청은 실제로는 0.5초 근처에 몰려 있는데, 보간은 1초까지 고르게 있다고 보니 추정값이 위로 밀립니다.
0.5~1초 사이에 경계를 촘촘히 넣은 두 번째 구성에서는 오차가 거의 사라집니다.

세 번째가 더 위험합니다. 0.5초보다 느린 요청이 1%를 넘으면 p99가 `+Inf` 버킷에 떨어지고, `histogram_quantile` 은 **가장 큰 유한 경계값을 그대로 돌려줍니다.**
실제로 2초든 10초든 그래프는 0.5에서 평평하게 멈춥니다. p99 패널이 정확히 버킷 경계값에 붙어 움직이지 않는다면 이 상황을 먼저 의심하세요.

> 버킷이 몰려 있는 구간에서는 오차가 작고 듬성한 구간에서는 큽니다. 그래서 버킷은 "우리가 알고 싶은 임계값 근처"에 촘촘히 두고, 마지막 유한 경계는 실제로 관측되는 최악보다 크게 잡습니다. 버킷 수가 곧 시계열 수라는 비용 쪽 이야기는 [메트릭 카디널리티와 라벨 설계](/blog/metric-cardinality-label-design/)에 정리해두었습니다.

Prometheus에는 버킷 경계를 미리 정하지 않아도 되는 네이티브 히스토그램 기능도 있습니다. 클라이언트 라이브러리와 서버 버전에 따라 지원 상태와 설정 방법이 달라지니, 도입을 검토한다면 Prometheus 공식 문서의 해당 항목과 사용 중인 클라이언트의 릴리스 노트를 함께 확인하세요.

## 백분위보다 정확한 질문

시뮬레이션 마지막 줄을 다시 봅니다. "0.5초 이하로 끝난 요청의 비율"은 98.78%로, **보간 없이 정확한 값**입니다. 0.5라는 경계가 버킷에 있으니 개수를 나누기만 하면 됩니다.

```promql
# 0.3초 안에 끝난 요청의 비율 (0.3 경계가 버킷에 있어야 한다)
sum(rate(http_request_duration_seconds_bucket{job="api", le="0.3"}[5m]))
/
sum(rate(http_request_duration_seconds_count{job="api"}[5m]))

# 평균 응답 시간: _sum과 _count는 더할 수 있다
sum(rate(http_request_duration_seconds_sum{job="api"}[5m]))
/
sum(rate(http_request_duration_seconds_count{job="api"}[5m]))
```

"p99가 300ms 이하인가"와 "요청의 99%가 300ms 안에 끝났는가"는 같은 질문입니다. 앞의 것은 보간된 근삿값으로 답하고, 뒤의 것은 개수로 정확하게 답합니다.
SLO나 알람 조건을 정할 때는 뒤의 형태로 쓰는 편이 낫습니다. [증상 기반 알람과 에러 예산](/blog/alerting-slo-error-budget-burn-rate/)에서 지연 SLO를 이 형태로 쓴 이유도 같습니다.

백분위 그래프는 "얼마나 느린가"를 보여주는 데 여전히 유용합니다. 다만 판정은 비율로 하고, 백분위는 설명용으로 두는 식으로 역할을 나누면 버킷 오차 때문에 알람이 흔들리는 일이 줄어듭니다.

## 요청이 적으면 p99는 최댓값이다

5분 동안 요청이 40건뿐인 라우트의 p99는 사실상 그 40건 중 가장 느린 한 건입니다. 한 건이 튀면 그래프 전체가 튀고, 다음 5분에는 사라집니다.
트래픽이 적은 관리자 API나 새벽 시간대 패널이 유독 요동치는 이유가 이것입니다.

요청 수가 일정 이상일 때만 값을 보이게 거르면 잡음이 줄어듭니다.

```promql
histogram_quantile(
  0.99,
  sum by (le, route) (rate(http_request_duration_seconds_bucket{job="api"}[5m]))
)
and on (route)
sum by (route) (increase(http_request_duration_seconds_count{job="api"}[5m])) > 500
```

걸러진 구간은 그래프에서 빈칸으로 보입니다. 빈칸이 싫다면 저트래픽 라우트는 구간을 1시간 이상으로 늘려 따로 보는 편이 낫습니다.

> 이 필터를 알람에 그대로 쓰면 "트래픽이 0이 된 장애"에서 알람이 오히려 조용해집니다. 트래픽 급감은 별도 조건으로 감시해야 합니다.

{% comment %} TODO: 실제 대시보드에서 백분위 집계를 잘못하고 있었던 사례가 있다면, 어떤 패널이었고 고친 뒤 값이 얼마나 달라졌는지 적어주세요 {% endcomment %}

## 정리

- 백분위는 평균도, 최댓값도 낼 수 없다. 어긋나는 방향도 상황마다 다르다.
- 합칠 수 있는 건 개수다. 히스토그램은 `sum by (le)` 로 버킷을 먼저 합치고, `histogram_quantile` 은 마지막에 한 번만 부른다.
- 시간 축도 같다. p99를 `avg_over_time` 하지 말고 `rate` 구간을 늘린다. 레코딩 룰에는 백분위가 아니라 버킷 증가율을 저장한다.
- Summary의 `quantile` 시계열은 인스턴스 간 집계가 불가능하다. 여러 대라면 히스토그램을 쓴다.
- `histogram_quantile` 은 버킷 안을 선형 보간한다. 임계값 근처에 경계를 촘촘히 두고, 값이 경계에 붙어 평평하면 `+Inf` 버킷을 의심한다.
- 판정은 "임계값 이하 비율"로 한다. 경계가 버킷에 있으면 보간 없이 정확하다.
- 요청이 적은 구간의 p99는 최댓값과 다르지 않다. 최소 요청 수로 거르거나 구간을 늘린다.
