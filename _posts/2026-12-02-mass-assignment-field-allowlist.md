---
layout: post
title: "프로필만 고치게 했는데 권한이 바뀌었다 — 요청 본문을 그대로 저장할 때"
date: 2026-12-02
tags: [backend, security, typescript, api, architecture]
excerpt: "요청 본문을 ORM에 그대로 넘길 때 생기는 mass assignment 문제. 차단 목록이 실패하는 이유, 동작별 허용 목록 스키마, 역할에 따라 달라지는 수정 가능 필드, PATCH의 없음·null 구분, __proto__와 병합 함수, 그리고 반대 방향인 응답 과다 노출까지."
---

프로필 수정 화면에는 이름과 연락처 칸뿐입니다. 그런데 누군가 같은 API에 `"role": "admin"`을 한 줄 더 실어 보냈고, 저장이 됐습니다.
인증도 통과했고 자기 자신의 프로필이니 리소스 권한도 맞습니다. 막을 자리가 없었던 건 **필드**였습니다.

## 어디서 생기는가

대부분 이런 한 줄에서 시작합니다.

```typescript
app.patch("/me", async (req, res) => {
  const user = await prisma.user.update({
    where: { id: req.actor.userId },
    data: req.body,                 // 클라이언트가 보낸 키가 전부 컬럼이 된다
  });
  res.json(user);
});
```

화면이 이름과 연락처만 보낸다고 해서 API가 그것만 받는 건 아닙니다. 요청은 누구나 직접 만들 수 있습니다.
`users` 테이블에 `role`, `org_id`, `email_verified`, `deleted_at` 같은 컬럼이 있다면 그 이름을 맞히는 것만으로 바꿀 수 있습니다.

모양만 다른 변형도 많습니다.

```typescript
Object.assign(entity, req.body);
await repo.save(entity);

await repo.update(id, { ...existing, ...req.body });

await prisma.document.create({ data: { ...req.body, orgId: actor.orgId } });
```

마지막 줄은 그나마 `orgId`를 뒤에 써서 덮어쓰기는 막았습니다. 하지만 순서가 하나 바뀌면 테넌트 경계가 클라이언트 손으로 넘어갑니다.

### 타입은 막아주지 않는다

TypeScript로 `req.body`에 타입을 붙여도 소용이 없습니다. 타입은 컴파일 후 사라지고, 런타임에 들어온 JSON은 아무 키나 가질 수 있습니다.

```typescript
type UpdateProfile = { name: string; phone: string };

const body = req.body as UpdateProfile;   // 검사가 아니라 선언일 뿐
await prisma.user.update({ where: { id }, data: body });   // role도 같이 간다
```

`as`는 "이건 이 모양이라고 믿겠다"는 표시입니다. 믿음을 검증으로 바꾸려면 런타임에 실제로 걸러야 합니다.

OWASP API Security Top 10의 2023년판은 이 문제를 응답 과다 노출과 묶어 **객체 속성 수준 권한(Broken Object Property Level Authorization)** 이라는 항목으로 다룹니다.
객체 단위 권한을 통과한 뒤에도 속성 단위 권한이 따로 있다는 뜻입니다.

## 차단 목록은 내일 깨진다

가장 먼저 떠오르는 대응은 위험한 키를 지우는 것입니다.

```typescript
const { role, orgId, ...rest } = req.body;   // 위험한 것만 빼고
await prisma.user.update({ where: { id }, data: rest });
```

오늘은 맞습니다. 문제는 다음 달에 `is_billing_admin` 컬럼이 추가될 때입니다.
마이그레이션을 쓴 사람은 이 핸들러를 모르고, 핸들러는 새 컬럼을 모릅니다. 새 컬럼은 **기본으로 수정 가능한 상태**로 열립니다.

차단 목록은 "아는 위험"만 막고, 스키마가 자랄수록 구멍이 자동으로 늘어납니다. 방향을 뒤집어야 합니다. 받을 필드를 적고, 나머지는 전부 버립니다.

## 동작마다 허용 목록을 둔다

허용 목록은 엔티티마다 하나가 아니라 **동작마다** 하나입니다. 같은 `User`라도 가입, 본인 수정, 관리자 수정이 받는 필드는 다릅니다.

```typescript
import { z } from "zod";

const SignUpInput = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  name: z.string().min(1).max(50),
});

const UpdateMyProfileInput = z.object({
  name: z.string().min(1).max(50),
  phone: z.string().regex(/^[0-9-]{9,13}$/),
}).partial();

const AdminUpdateUserInput = UpdateMyProfileInput.extend({
  role: z.enum(["teacher", "director", "staff"]),
}).partial();
```

핸들러는 파싱 결과만 씁니다. `req.body`는 파싱 함수에 넘긴 뒤로 다시 만지지 않습니다.

```typescript
app.patch("/me", async (req, res) => {
  const parsed = UpdateMyProfileInput.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "invalid_input", issues: parsed.error.issues });
  }
  await prisma.user.update({
    where: { id: req.actor.userId },
    data: parsed.data,              // 스키마를 통과한 키만 남는다
  });
  res.status(204).end();
});
```

새 컬럼이 생겨도 스키마에 적기 전까지는 어떤 API로도 들어오지 않습니다. 실수의 기본값이 "열림"에서 "닫힘"으로 바뀝니다.

### 모르는 키를 버릴 것인가, 거절할 것인가

Zod의 `object`는 기본적으로 정의하지 않은 키를 **조용히 제거**합니다. 엄격 모드로 바꾸면 모르는 키가 있을 때 오류를 냅니다.

```typescript
const StrictUpdate = UpdateMyProfileInput.strict();

StrictUpdate.safeParse({ name: "김교사", role: "admin" });
// success: false — unrecognized key "role"
```

> 엄격 모드를 켜는 API 이름은 Zod 메이저 버전에 따라 권장 형태가 다릅니다(`.strict()` 또는 `z.strictObject`). 쓰는 버전의 문서를 확인하세요.

둘 다 장단이 있습니다.

| | 조용히 제거 | 거절(400) |
| --- | --- | --- |
| 공격 시도 | 무시되고 흔적이 없다 | 오류로 드러나 로그에 남는다 |
| 클라이언트 실수 | 오타 필드가 저장 안 돼도 모른다 | 오타를 바로 알려준다 |
| 하위 호환 | 구버전 앱이 옛 필드를 보내도 통과 | 필드 하나 없애면 구버전 앱이 깨진다 |

외부에 공개된 API나 버전이 여러 개 떠 있는 모바일 클라이언트라면 제거 쪽이 덜 아픕니다. 이때는 버려진 키 이름을 경고 로그로 남겨 시도를 볼 수 있게 합니다.
내부 관리자 API처럼 클라이언트를 통제할 수 있다면 거절이 버그를 빨리 드러냅니다. [API 하위 호환](/blog/api-backward-compatibility-versioning/)을 어떻게 가져갈지와 같이 정할 문제입니다.

## 같은 리소스, 역할마다 다른 필드

원장은 교사의 담당 반을 바꿀 수 있고, 교사 본인은 바꿀 수 없다고 해봅시다. 경로는 같은 `PATCH /teachers/:id`인데 받을 수 있는 필드가 역할에 따라 다릅니다.

핸들러 안에서 `if (actor.role !== "director") delete body.classId`를 늘어놓기 시작하면 차단 목록으로 돌아간 셈입니다.
역할을 키로 **스키마를 고르는** 쪽이 낫습니다.

```typescript
const TeacherSelfUpdate = z.object({
  name: z.string().min(1).max(50),
  phone: z.string().regex(/^[0-9-]{9,13}$/),
}).partial();

const TeacherDirectorUpdate = TeacherSelfUpdate.extend({
  classId: z.string().regex(/^[0-9]+$/),
  employmentStatus: z.enum(["active", "on_leave", "resigned"]),
}).partial();

function teacherUpdateSchema(actor: Actor, targetId: string) {
  if (actor.role === "director") return TeacherDirectorUpdate;
  if (actor.userId === targetId) return TeacherSelfUpdate;
  return null;                                   // 수정 권한 자체가 없다
}
```

이 함수가 "누가 무엇을 바꿀 수 있는가"의 표 역할을 합니다. 리뷰할 때도 한 자리만 보면 됩니다.
역할과 권한을 어떻게 나누는지는 [역할·권한·리소스 범위 글](/blog/authorization-role-permission-resource-scope/)에 적었고, 여기서는 거기에 **필드라는 한 축이 더 붙는다**는 점만 기억하면 됩니다.

필드 값 자체에도 권한이 걸릴 수 있습니다. `classId`를 받아도 그 반이 같은 기관 소속인지는 스키마가 알 수 없습니다. 형식은 스키마가, 소속은 [멀티테넌시 격리](/blog/multi-tenant-data-isolation/)처럼 조회 조건이 확인합니다.

## PATCH에서 "안 보냄"과 "지움"

`.partial()`을 붙이면 모든 필드가 선택이 됩니다. 여기서 세 가지 상태가 갈립니다.

| 요청 본문 | 의미 |
| --- | --- |
| `{}` (키 없음) | 건드리지 않는다 |
| `{ "phone": null }` | 값을 지운다 |
| `{ "phone": "" }` | 빈 문자열로 바꾼다 — 대개 실수 |

Prisma는 이 구분을 그대로 따릅니다. `data`의 값이 `undefined`면 그 필드를 건드리지 않고, `null`이면 NULL로 저장합니다.
그래서 허용 목록 스키마가 `null`을 받을지 말지가 곧 "이 필드를 지울 수 있는가"의 결정입니다.

```typescript
const UpdateMyProfileInput = z.object({
  name: z.string().trim().min(1).max(50),        // null 불가 — 이름은 지울 수 없다
  phone: z.string().trim().regex(/^[0-9-]{9,13}$/).nullable(),   // null이면 삭제
}).partial();
```

빈 문자열을 어떻게 볼지도 정해둡니다. 위처럼 정규식으로 막으면 400이 되고, 폼이 빈 칸을 `""`로 보내는 클라이언트라면 `""`를 `null`로 바꿔주는 전처리를 둘 수도 있습니다.
어느 쪽이든 핸들러가 아니라 스키마에 적어야 동작이 한 곳에 모입니다.

> `JSON.stringify`는 값이 `undefined`인 키를 출력에서 빼버립니다. 클라이언트가 "지움"을 의도하고 `undefined`를 넣으면 서버에는 "안 보냄"으로 도착합니다. 지움은 반드시 `null`로 보내도록 클라이언트와 약속하세요.

## 중첩 객체와 병합 함수

허용 목록을 최상위에만 걸면 중첩 필드로 우회됩니다.
ORM이 중첩 쓰기를 지원하면 `{ "organization": { "connect": { "id": "..." } } }` 같은 본문으로 관계를 바꿀 수 있고, JSON 컬럼을 통째로 받으면 그 안의 키는 아무도 검사하지 않습니다.
스키마는 중첩 객체도 끝까지 모양을 적습니다. 관계는 ID 필드 하나로만 받고, 연결은 서버 코드가 만듭니다.

설정 객체를 기존 값과 병합할 때는 한 가지가 더 있습니다.

```typescript
const input = JSON.parse('{"__proto__": {"isAdmin": true}}');

const a = { ...input };          // 자기 속성 "__proto__"가 생길 뿐, 프로토타입은 그대로
const b = Object.assign({}, input);
(b as any).isAdmin;              // true — b의 프로토타입이 바뀌었다
```

`JSON.parse`는 `__proto__`를 평범한 자기 속성으로 만들지만, `Object.assign`은 값을 대입하는 방식이라 대상 객체의 프로토타입 설정자가 호출됩니다.
직접 짠 재귀 병합 함수가 이 키를 따라 내려가면 `Object.prototype` 자체가 오염될 수 있습니다.

허용 목록 스키마를 먼저 통과시키면 이 키는 정의되지 않은 키라서 걸러집니다. 병합 함수를 직접 쓴다면 `__proto__`, `constructor`, `prototype` 키를 건너뛰거나, `Object.create(null)`로 만든 객체에 담는 방법도 있습니다.

## 반대 방향 — 응답이 너무 많이 말한다

처음 예제의 `res.json(user)`도 같은 문제의 거울상입니다. 엔티티를 그대로 내보내면 `passwordHash`, `totpSecret`, 내부 메모 컬럼이 응답에 실립니다.
화면에 안 그린다고 안전한 게 아닙니다. 개발자 도구의 네트워크 탭에는 전부 보입니다.

입력과 같은 원칙으로 막습니다. 내보낼 필드를 적습니다.

```typescript
type MeDto = { id: string; name: string; phone: string | null; role: string };

function toMeDto(user: User): MeDto {
  return {
    id: user.id.toString(),
    name: user.name,
    phone: user.phone,
    role: user.role,
  };
}
```

ORM 쿼리에서 `select`로 필요한 컬럼만 고르는 것도 방법이지만, 쿼리마다 흩어지면 하나는 빠집니다. 응답을 만드는 함수를 리소스마다 하나로 모으는 쪽이 리뷰하기 쉽습니다.
[BIGINT 식별자 글](/blog/bigint-id-javascript-number-precision/)에서 ID를 문자열로 바꾸던 그 DTO 변환이 여기서 노출 차단까지 같이 맡습니다.

## 테스트로 고정한다

허용 목록은 한 번 만들고 끝나는 게 아니라 다음 사람이 `req.body`를 다시 꽂는 순간 무너집니다. 그래서 **시도 자체를 테스트로** 남깁니다.

```typescript
it("본인 프로필 수정으로 역할과 소속을 바꿀 수 없다", async () => {
  const teacher = await fixtures.teacher();

  await request(app)
    .patch("/me")
    .set(authHeader(teacher))
    .send({ name: "새 이름", role: "director", orgId: "999" })
    .expect((res) => expect([204, 400]).toContain(res.status));

  const after = await prisma.user.findUniqueOrThrow({ where: { id: teacher.id } });
  expect(after.role).toBe(teacher.role);
  expect(after.orgId).toBe(teacher.orgId);
});

it("응답에 비밀 필드가 없다", async () => {
  const teacher = await fixtures.teacher();
  const res = await request(app).get("/me").set(authHeader(teacher)).expect(200);

  for (const key of ["passwordHash", "totpSecret", "deletedAt"]) {
    expect(res.body).not.toHaveProperty(key);
  }
});
```

상태 코드는 제거·거절 정책에 따라 달라지니, 핵심 단언은 **DB의 값이 그대로인가**에 둡니다.
민감한 컬럼이 새로 생길 때 이 목록에 추가하는 걸 마이그레이션 리뷰 체크리스트에 넣어두면 좋습니다.

{% comment %} TODO: 실제 서비스에서 요청 본문을 그대로 저장하는 코드를 발견하거나 정리한 경험이 있다면, 어떤 필드가 열려 있었고 어떻게 바꿨는지 적어주세요 {% endcomment %}

## 정리

객체 단위 권한을 통과했다고 그 객체의 모든 필드를 바꿀 수 있는 건 아닙니다. 그 사이의 간격을 메우는 건 차단 목록이 아니라 **동작별·역할별 허용 목록**입니다.
`req.body`는 스키마에 넘긴 뒤로 다시 쓰지 않고, 응답은 DTO 함수로만 만들고, 그 두 경계를 "보내면 안 되는 필드를 보내보는" 테스트로 묶어둡니다.
번거로운 건 처음 한 번이고, 그다음부터는 새 컬럼이 기본으로 닫혀 있게 됩니다.
