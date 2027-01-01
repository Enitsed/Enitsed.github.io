---
layout: post
title: "서른 글자짜리 이메일 하나에 서버가 10초 멈춘다 — 정규식 백트래킹과 ReDoS"
date: 2027-01-02
tags: [backend, nodejs, security, typescript, performance]
excerpt: "맞는 입력에는 0.01ms인 검증 정규식이 틀린 입력 하나에 수 초를 쓰는 이유. 중첩 수량자가 만드는 지수 백트래킹과 끝 고정 패턴의 제곱 시간을 Node.js 22에서 재고, 패턴 재작성·원자 그룹 흉내·길이 제한·eslint-plugin-regexp·RE2·V8 폴백 플래그·vm 타임아웃을 언제 고를지 정리한다."
---

검증 정규식은 맞는 입력으로만 테스트됩니다. 그리고 맞는 입력에는 언제나 빠릅니다.
문제는 **거의 맞다가 마지막에 틀리는 입력**입니다. 어떤 패턴은 그 한 글자를 확인하려고 가능한 모든 쪼개기 방법을 시도하고, 그동안 Node.js의 이벤트 루프는 다른 요청을 하나도 받지 못합니다.

[이벤트 루프 블로킹 글](/blog/nodejs-event-loop-blocking/)에서 한 줄로 넘겼던 정규식 이야기를 따로 정리합니다. 아래 수치는 Node.js 22(V8)에서 직접 잰 것입니다.

## 맞는 입력엔 빠르고, 틀린 입력엔 느리다

회원가입에서 흔히 보이는 모양의 이메일 검증식입니다.

```javascript
const EMAIL = /^([a-zA-Z0-9]+[._-]?)+@[a-zA-Z0-9]+\.[a-z]+$/;

EMAIL.test('ab.cd@ex.com');  // true — 0.01ms
```

여기에 `a`를 늘어놓고 끝에 `!`를 붙여 넣어보면 이렇게 됩니다.

| 입력 (`a` × n + `!`) | 소요 시간 |
| --- | --- |
| n = 16 | 1.3ms |
| n = 20 | 2.5ms |
| n = 24 | 30ms |
| n = 26 | 119ms |
| n = 30 | 약 10,500ms |

두 글자 늘 때마다 약 네 배씩 늘어납니다. 서른한 글자짜리 문자열 하나가 CPU 한 코어를 10초 동안 붙잡습니다.
`@`가 없으니 결과는 당연히 `false`인데, 그 `false`를 확정하는 데 그만큼 걸립니다.

서버에 붙이면 영향 범위가 드러납니다.

```javascript
const http = require('node:http');
const EMAIL = /^([a-zA-Z0-9]+[._-]?)+@[a-zA-Z0-9]+\.[a-z]+$/;

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/health') return res.end('ok\n');
  res.end(String(EMAIL.test(u.searchParams.get('email') ?? '')) + '\n');
}).listen(3000);
```

```bash
curl -s -o /dev/null -w 'signup %{time_total}s\n' \
  "localhost:3000/signup?email=aaaaaaaaaaaaaaaaaaaaaaaaaaaaa!" &
sleep 0.1
curl -s -o /dev/null -w 'health %{time_total}s\n' localhost:3000/health
# signup 5.67s
# health 5.59s
```

정규식과 아무 상관 없는 헬스체크가 같이 5초를 기다렸습니다.
이 상태가 헬스체크 타임아웃보다 길면 로드밸런서는 인스턴스를 빼고, 같은 입력이 재시도로 다른 인스턴스에 가면 거기서 똑같은 일이 반복됩니다. 이것을 ReDoS(Regular expression Denial of Service)라고 부릅니다.

## 왜 이렇게 되는가

JavaScript, Java, Python, PCRE 계열의 정규식 엔진은 **백트래킹** 방식입니다. 패턴의 갈림길마다 하나를 골라 진행하다가, 실패하면 돌아와서 다른 선택지를 시도합니다.
매칭이 성공하면 첫 번째 성공에서 멈추니 빠르고, 실패할 때는 **모든 선택지를 다 써본 뒤에야** 실패를 선언합니다.

위 패턴의 핵심은 `([a-zA-Z0-9]+[._-]?)+`입니다. 구분자 `[._-]?`가 생략 가능하기 때문에, `aaaa`는 이 그룹으로 여러 방식으로 쪼개질 수 있습니다.

```text
(aaaa)
(aaa)(a)
(aa)(aa)
(a)(aaa)
(aa)(a)(a)
...
(a)(a)(a)(a)
```

길이 n인 문자열을 쪼개는 방법은 2ⁿ⁻¹가지입니다. 뒤에서 `@`가 안 나와 실패할 때마다 엔진은 다음 쪼개기로 돌아가고, 결국 전부 시도합니다. 그래서 한 글자마다 시간이 약 두 배가 됩니다.

위험한 모양은 대략 세 갈래로 정리됩니다.

| 모양 | 예 | 최악 시간 |
| --- | --- | --- |
| 반복 안에 반복 (중첩 수량자) | `(a+)+`, `([가-힣]+\s?)+` | 지수 |
| 같은 문자를 먹을 수 있는 선택지 | <code>(a&#124;a)*</code>, <code>(\w&#124;\d)+</code> | 지수 |
| 같은 문자를 나눠 먹는 인접 수량자 | `\d+\d*`, `\s*.*\s*` | 다항 (제곱 이상) |

한국어 서비스라면 이름 검증에서 같은 모양이 쉽게 나옵니다. `/^([가-힣]+\s?)+$/`에 `가` 26개와 `!`를 넣으면 455ms가 걸렸습니다.

### 끝을 고정한 패턴의 제곱 시간

지수까지 가지 않아도 문제가 됩니다. 문자열 끝의 공백을 찾는 `/\s+$/`가 대표적입니다.

```javascript
/\s+$/.test(' '.repeat(n) + 'x');
// n = 1,000     →     0.5ms
// n = 10,000    →      40ms
// n = 100,000   →   3,980ms
```

앵커가 `^`로 시작하지 않으면 엔진은 **모든 시작 위치에서** 매칭을 다시 시도합니다. 각 위치에서 공백을 끝까지 먹고, `$`에서 실패하고, 한 칸 옮겨 다시 먹습니다. n × n입니다.
지수 패턴처럼 30글자에 터지지는 않지만, 본문 필드처럼 입력이 수십 KB까지 허용되는 곳에서는 충분히 큽니다. 100KB면 4초입니다.

이 경우는 정규식을 쓰지 않는 게 답입니다. `str.trimEnd()`는 같은 입력에 0.03ms였습니다.

## 고치는 방법들

### 1. 모호하지 않게 다시 쓰기

가장 근본적인 해결입니다. 같은 문자열이 **한 가지 방식으로만** 매칭되도록 패턴을 바꿉니다.

```javascript
// 전: 구분자가 선택이라 쪼개기 방법이 2ⁿ⁻¹가지
/^([a-zA-Z0-9]+[._-]?)+@[a-zA-Z0-9]+\.[a-z]+$/

// 후: 첫 덩어리 다음에는 반드시 구분자 + 덩어리
/^[a-zA-Z0-9]+(?:[._-][a-zA-Z0-9]+)*@[a-zA-Z0-9]+\.[a-z]+$/
```

반복되는 그룹이 반드시 구분자로 시작하니, 이제 `aaaa`를 쪼갤 방법은 하나뿐입니다. 10,000글자 입력도 0.13ms였습니다.

이름 검증도 같은 방식으로 바꿉니다.

```javascript
/^[가-힣]+(?:\s[가-힣]+)*$/   // 100,000글자 + '!' → 0.44ms
```

> 다시 쓴 패턴이 **같은 언어를 받는지** 반드시 확인하세요. 위의 이메일 수정본은 원래 패턴이 통과시키던 `ab.@ex.com`(구분자로 끝나는 로컬 파트)을 거부합니다. 이 경우엔 더 엄격해진 쪽이 낫지만, 기존 가입자 데이터가 새 규칙을 통과하는지는 따로 확인해야 합니다.

### 2. 의미를 유지해야 하면 원자 그룹 흉내

PCRE나 Java에는 한 번 먹은 것을 되돌려주지 않는 원자 그룹 `(?>...)`과 소유 수량자 `a++`가 있습니다. JavaScript 정규식에는 둘 다 없습니다.
대신 전방 탐색과 역참조로 같은 효과를 낼 수 있습니다. 전방 탐색 안에서 캡처한 것은 나중에 되돌아와도 다시 쪼개지지 않기 때문입니다.

```javascript
// (?=(X))\1 은 (?>X) 처럼 동작한다
const EMAIL_ATOMIC = /^(?:(?=([a-zA-Z0-9]+))\1[._-]?)+@[a-zA-Z0-9]+\.[a-z]+$/;

EMAIL_ATOMIC.test('a'.repeat(30) + '!');  // false — 0.08ms
EMAIL_ATOMIC.test('ab.@ex.com');          // true — 원래 패턴과 같은 판정
```

원래 패턴의 판정을 그대로 두면서 백트래킹만 막습니다. 읽기가 어렵다는 게 대가라서, 주석 없이 남겨두면 다음 사람이 "정리"하다가 되돌리기 쉽습니다.

### 3. 입력 길이를 먼저 자르기

정규식 앞에 길이 검사를 두는 건 언제나 해야 할 일이지만, 효과는 패턴 종류에 따라 다릅니다.

```typescript
function isValidEmail(s: string): boolean {
  if (s.length > 254) return false;  // 정규식보다 먼저
  return EMAIL_SAFE.test(s);
}
```

제곱 시간 패턴에는 잘 듣습니다. `/\s+$/`도 1,000글자로 자르면 0.5ms입니다.
그러나 **지수 패턴에는 소용이 없습니다.** 이메일 길이 상한인 254글자보다 훨씬 짧은 30글자에서 이미 10초였습니다. 길이 제한은 보조 장치이지 해결이 아닙니다.

요청 본문 크기 제한도 같은 맥락입니다. 정규식이 도는 필드의 최대 길이는 결국 [본문 크기 제한](/blog/request-body-size-limit-413/)이 정합니다.

### 4. CI에서 패턴을 검사하기

사람이 리뷰에서 중첩 수량자를 매번 찾아내기는 어렵습니다. 정적 분석에 맡기는 편이 확실합니다.
`eslint-plugin-regexp`에 백트래킹 관련 규칙이 있습니다.

```javascript
// eslint.config.mjs
import regexp from 'eslint-plugin-regexp';

export default [
  {
    plugins: { regexp },
    rules: {
      'regexp/no-super-linear-backtracking': 'error',
      'regexp/no-super-linear-move': 'error',
    },
  },
];
```

이 글의 예시 패턴 네 개를 넣으면 전부 잡힙니다.

```text
1:25  error  This quantifier can reach itself via the loop '([a-zA-Z0-9]+[._-]?)+'. ...
             This is going to cause exponential backtracking ...   regexp/no-super-linear-backtracking
3:23  error  Any attack string /\s+/ plus some rejecting suffix will cause
             quadratic runtime because of this quantifier           regexp/no-super-linear-move
```

`no-super-linear-backtracking`은 중첩·인접 수량자를, `no-super-linear-move`는 `/\s+$/`처럼 시작 위치를 옮기며 생기는 제곱 시간을 봅니다.

패턴 하나를 직접 확인하고 싶다면 `recheck` 패키지가 공격 문자열까지 만들어줍니다.

```javascript
const { checkSync } = require('recheck');

checkSync('^([a-zA-Z0-9]+[._-]?)+@[a-zA-Z0-9]+\\.[a-z]+$', '');
// status: 'vulnerable', complexity.type: 'exponential', attack.string: 'aaaa…a'
checkSync('^[a-zA-Z0-9]+(?:[._-][a-zA-Z0-9]+)*@[a-zA-Z0-9]+\\.[a-z]+$', '');
// status: 'safe', complexity.type: 'linear'
```

린트는 코드에 적힌 리터럴만 봅니다. `new RegExp(config.pattern)`처럼 실행 중에 만들어지는 패턴은 잡지 못합니다.

### 5. 사용자가 패턴을 정하는 곳이라면 RE2

검색 필터나 알림 규칙처럼 **패턴 자체를 사용자가 입력하는** 기능은 위 방법들이 통하지 않습니다. 패턴을 고칠 수도, 미리 검사할 수도 없습니다.
이럴 땐 백트래킹을 하지 않는 엔진을 씁니다. Go와 Rust의 표준 정규식이 이 방식이고, Node.js에서는 RE2 바인딩인 `re2` 패키지를 씁니다.

```javascript
const RE2 = require('re2');

const re = new RE2('^([a-zA-Z0-9]+[._-]?)+@[a-zA-Z0-9]+\\.[a-z]+$');
re.test('a'.repeat(30) + '!');       // 0.05ms
re.test('a'.repeat(100_000) + '!');  // 0.23ms
'a-b'.replace(new RE2('-', 'g'), '+');  // 'a+b' — String 메서드에 그대로 넘길 수 있다

new RE2('(a)\\1');   // Error: invalid escape sequence: \1
new RE2('(?=a)a');   // Error: invalid perl operator: (?=
```

같은 위험한 패턴도 입력 길이에 선형으로 끝납니다. 대신 역참조와 전방·후방 탐색을 지원하지 않습니다. 사용자에게 받는 패턴이라면 오히려 지원 범위를 좁히는 효과도 있습니다.

> `re2`는 네이티브 애드온입니다. 빌드 이미지와 실행 이미지의 아키텍처·libc(예: Alpine의 musl)가 다르면 설치나 로딩에서 문제가 생길 수 있으니, 실제 배포 이미지에서 한 번 돌려보세요.

### 6. 런타임 안전망: V8 폴백과 vm 타임아웃

V8에는 백트래킹이 일정 횟수를 넘으면 선형 엔진으로 갈아타는 실험적 플래그가 있습니다.

```bash
node --enable-experimental-regexp-engine-on-excessive-backtracks app.js
```

처음의 이메일 패턴, 30글자 입력이 10,500ms에서 2ms로 줄었습니다. 코드를 한 줄도 바꾸지 않았습니다.
하지만 선형 엔진이 처리할 수 없는 패턴은 폴백하지 않습니다. 같은 패턴에 전방 탐색 `(?=\w)`을 하나 붙이자 2,500ms, 역참조를 넣자 8,400ms로 그대로 느렸습니다.

> 이름에 experimental이 붙은 V8 내부 플래그입니다. Node.js 버전에 따라 동작이나 존재 여부가 바뀔 수 있으니, 근본 대책이 아니라 사고를 줄이는 보험으로만 두고 업그레이드 때마다 확인하세요. `node --v8-options | grep regexp`로 현재 버전의 플래그 목록과 기본값을 볼 수 있습니다.

전방 탐색이 꼭 필요한 사용자 정의 패턴이라면 `node:vm`의 타임아웃으로 실행 시간을 끊을 수 있습니다.

```typescript
import vm from 'node:vm';

const ctx = vm.createContext({});
const script = new vm.Script('re.test(input)');

export function testWithTimeout(re: RegExp, input: string, timeoutMs = 50): boolean {
  ctx.re = re;
  ctx.input = input;
  try {
    return script.runInContext(ctx, { timeout: timeoutMs }) as boolean;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      throw new Error(`regex timed out: ${re.source.slice(0, 50)}`);
    }
    throw e;
  } finally {
    ctx.re = ctx.input = undefined;
  }
}
```

위험한 입력이 정확히 50ms에서 끊겼습니다. 대가는 호출마다의 비용입니다. 정상 입력 1만 번에 직접 호출은 0.4ms, 이 함수는 1,200ms였습니다. 호출 한 번에 0.1ms 남짓이 붙는 셈이라, 모든 검증에 씌울 것은 아니고 사용자 정의 패턴처럼 좁은 경로에만 둡니다.
`vm`은 보안 경계가 아니라는 점도 기억해야 합니다. 시간을 끊는 용도로만 씁니다.

## 어떤 걸 고를까

| 상황 | 권하는 방법 |
| --- | --- |
| 코드에 적힌 검증 정규식 | 모호하지 않게 다시 쓰기 + 길이 제한 + CI 린트 |
| 기존 판정을 한 글자도 바꾸면 안 되는 패턴 | 원자 그룹 흉내 `(?=(X))\1` + 주석 |
| 끝 공백 제거·분리처럼 단순한 일 | 정규식 대신 `trimEnd()`, `split()`, 문자 검사 |
| 사용자가 패턴을 입력하는 기능 | RE2, 필요하면 패턴 길이도 제한 |
| 전부 손볼 시간이 없을 때의 보험 | V8 폴백 플래그 (버전마다 확인) |

> DB 쪽 정규식도 엔진이 제각각입니다. MySQL 8.0의 `REGEXP`는 ICU 엔진을 쓰고 `regexp_time_limit`, `regexp_stack_limit` 시스템 변수로 실행을 제한합니다. 기본값과 동작은 [MySQL 공식 문서](https://dev.mysql.com/doc/refman/8.0/en/regexp.html)에서 확인하세요.

## 정리

- 백트래킹 정규식은 **실패할 때** 모든 선택지를 다 시도합니다. 맞는 입력으로만 짠 테스트로는 발견되지 않습니다.
- 반복 안의 반복, 같은 문자를 먹는 선택지·인접 수량자가 위험합니다. 30글자에 10초가 걸리는 지수 시간도, 100KB에 4초가 걸리는 제곱 시간도 있습니다.
- Node.js에서는 그 시간 동안 **프로세스 전체가 멈춥니다.** 헬스체크까지 실패해 인스턴스가 빠질 수 있습니다.
- 먼저 같은 문자열이 한 방식으로만 매칭되도록 다시 쓰고, 판정이 바뀌는지 확인합니다. 길이 제한은 제곱 패턴에만 효과가 있습니다.
- `eslint-plugin-regexp`로 CI에서 막고, 사용자가 정하는 패턴에는 RE2를 씁니다. V8 폴백 플래그와 `vm` 타임아웃은 보험입니다.
