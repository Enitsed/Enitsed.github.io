---
layout: post
title: "SIGTERM 핸들러를 넣었는데 한 번도 불리지 않는다 — 컨테이너의 PID 1과 init"
date: 2026-12-08
tags: [devops, docker, nodejs, ecs, kubernetes]
excerpt: "종료 처리 코드는 있는데 컨테이너가 매번 유예 시간을 다 채우고 강제 종료되는 이유. PID 1이 신호를 다르게 받는 커널 규칙, 셸 형식 CMD와 npm start가 끼워 넣는 중간 프로세스, 거두지 않은 좀비, 그리고 tini·--init·initProcessEnabled로 init을 붙이는 법을 실제로 재현해 확인합니다."
---

[그레이스풀 셧다운](/blog/graceful-shutdown-deploy-5xx/)을 붙이면 배포 중 5xx가 사라져야 합니다.
그런데 코드는 맞는데도 로그에 "종료 시작"이 한 줄도 안 찍히고, 컨테이너는 정확히 유예 시간만큼 버티다 강제 종료되는 경우가 있습니다.

이때 문제는 대개 핸들러가 아니라 **신호가 그 프로세스까지 오지 않는 것**입니다.
컨테이너 안에서 "누가 PID 1인가"가 그 답을 정합니다.

## 증상부터

다음 중 하나라도 보이면 이 글의 영역입니다.

- 배포 때마다 태스크·파드 종료가 유예 시간(도커 기본 10초, 쿠버네티스 기본 30초 등)을 **꽉 채우고** 끝난다
- 종료 코드가 `137`(128 + SIGKILL 9)이다. 정상적으로 신호를 받아 끝났다면 앱이 정한 코드나 `143`(128 + SIGTERM 15)이 보통이다
- `docker run -it` 으로 띄운 뒤 Ctrl+C를 눌러도 안 꺼진다
- `SIGTERM` 핸들러 안의 로그가 운영에서 한 번도 찍힌 적이 없다

마지막 항목이 가장 위험합니다. 종료 처리는 평소에 실행되지 않는 코드라서, 안 돌고 있어도 아무도 모릅니다.

## PID 1은 신호를 다르게 받는다

리눅스에서 신호를 받은 프로세스는 핸들러가 없으면 **기본 동작**을 합니다. `SIGTERM` 의 기본 동작은 종료입니다.
그래서 평범한 프로세스는 종료 코드를 한 줄도 안 써도 `SIGTERM` 에 죽습니다.

PID 네임스페이스의 init, 즉 **PID 1은 예외**입니다.
`pid_namespaces(7)` 에 따르면 PID 1에는 **핸들러를 직접 등록한 신호만** 전달되고, 그렇지 않은 신호는 무시됩니다.
상위 네임스페이스(호스트의 컨테이너 런타임)가 보낸 신호도 마찬가지이고, `SIGKILL` 과 `SIGSTOP` 만 강제로 전달됩니다.

컨테이너는 자기만의 PID 네임스페이스를 갖고, `CMD` 로 띄운 프로세스가 그 안의 PID 1이 됩니다.
즉 이렇게 됩니다.

> 핸들러가 없는 프로세스가 컨테이너의 PID 1이면, `docker stop` 이 보낸 `SIGTERM` 은 그냥 사라집니다.
> 런타임은 유예 시간을 기다린 뒤 `SIGKILL` 을 보내고, 그제야 프로세스가 죽습니다.

### 직접 확인해보기

도커가 없어도 `unshare` 로 같은 상황을 만들 수 있습니다. 새 PID 네임스페이스에서 띄운 프로세스는 PID 1이 됩니다.

```javascript
// a.js — 종료 처리 없음
console.log('pid', process.pid);
setInterval(() => {}, 1000);
```

```javascript
// b.js — SIGTERM 핸들러 있음
console.log('pid', process.pid);
process.on('SIGTERM', () => {
  console.log('got SIGTERM');
  process.exit(0);
});
setInterval(() => {}, 1000);
```

```bash
# root 권한 필요. 새 PID 네임스페이스에서 node를 PID 1로 띄운다
sudo unshare --pid --fork --mount-proc node a.js &
sleep 1
sudo kill -TERM "$(pgrep -f 'node a.js' | tail -1)"
sleep 1
pgrep -f 'node a.js' && echo "SIGTERM을 받고도 살아 있음"
```

Node.js 22에서 돌려보면 `a.js` 는 `pid 1` 을 찍고, `SIGTERM` 을 받은 뒤에도 그대로 살아 있습니다.
같은 파일을 네임스페이스 없이 띄우면 `SIGTERM` 에 바로 죽습니다. 코드는 같고, PID 번호만 다릅니다.

`b.js` 는 PID 1이어도 `got SIGTERM` 을 찍고 정상 종료합니다. 핸들러를 직접 등록했기 때문입니다.

> `/proc/<pid>/status` 의 `SigCgt` 비트로 "핸들러가 있는가"를 확인하려는 방법도 있지만, Node.js에서는 쓸 수 없었습니다.
> 위 실험 환경(Node.js 22)에서는 `a.js` 와 `b.js` 모두 `SIGTERM` 비트가 켜져 있었습니다. 런타임 내부가 신호를 잡아두기 때문으로 보이며, 실제로 받는지는 위처럼 보내서 확인하는 게 확실합니다.

여기까지만 보면 "핸들러를 쓰면 되네"로 끝납니다. 문제는 **핸들러를 쓴 그 프로세스가 PID 1이 아닌 경우**입니다.

## 그 사이에 누가 끼어 있는가

### 셸 형식 CMD

Dockerfile의 `CMD` 와 `ENTRYPOINT` 는 두 형식이 있습니다.

```dockerfile
# exec 형식 — node가 PID 1
CMD ["node", "dist/server.js"]

# 셸 형식 — /bin/sh -c "node dist/server.js" 가 실행된다
CMD node dist/server.js
```

셸 형식은 `/bin/sh -c` 로 감싸서 실행됩니다. 이때 PID 1이 셸이 되는지 node가 되는지는 **셸 구현에 달려 있습니다.**
어떤 셸은 `-c` 로 받은 명령이 하나뿐이면 자식을 만들지 않고 그 명령으로 자기 자신을 대체(exec)합니다.

같은 실험을 셸만 바꿔 돌려보면 차이가 그대로 보입니다.

```bash
sudo unshare --pid --fork --mount-proc sh -c "node b.js" &
sleep 1
pstree -p "$(pgrep -f 'sh -c node b.js')"
```

```text
# dash 0.5.12 (/bin/sh)
sh(600)---node(601)

# bash -c "node b.js" 로 바꾸면
node(652)
```

dash에서는 `sh` 가 PID 1로 남고 node는 그 자식입니다. `sh` 에는 `SIGTERM` 핸들러가 없으니 신호는 무시되고, node의 `got SIGTERM` 은 찍히지 않았습니다.
bash에서는 node가 셸을 대체해 PID 1이 됐고, 핸들러가 정상적으로 불렸습니다.

베이스 이미지가 바뀌면 `/bin/sh` 가 가리키는 셸도 바뀝니다. 그래서 **셸 형식은 이미지를 바꾸는 순간 동작이 달라질 수 있는 설정**입니다.
고민할 것 없이 exec 형식을 쓰는 편이 낫습니다.

### npm start

`CMD ["npm", "start"]` 는 exec 형식이지만 문제가 남습니다. PID 1은 npm이고, npm은 스크립트를 다시 셸로 실행합니다.

```text
npm start(619)
 └─ sh(630)
     └─ node(631)
```

npm 10.9와 dash 조합에서 PID 1(npm)에 `SIGTERM` 을 보냈더니 다음 순서로 진행됐습니다.

1. npm은 핸들러가 있어서 신호를 받고, 자식인 `sh` 에 신호를 넘긴다
2. `sh` 는 PID 1이 아니므로 기본 동작대로 바로 죽는다 — **node까지는 전달되지 않는다**
3. npm은 `command failed ... signal SIGTERM` 을 남기고 종료한다
4. PID 1이 끝났으니 커널이 네임스페이스에 남은 node를 강제로 정리한다

결과적으로 node의 `SIGTERM` 핸들러는 **한 번도 실행되지 않았습니다.** 진행 중이던 요청은 드레이닝 없이 끊깁니다.
겉으로는 컨테이너가 빨리 내려가서 오히려 정상처럼 보인다는 점이 더 고약합니다.

> npm의 신호 전달 동작은 버전에 따라 바뀌어 왔고, 중간 셸의 동작도 이미지마다 다릅니다.
> 위 결과는 특정 버전 조합에서 관찰한 것이니, 다른 조합에서는 직접 확인하세요. 어느 쪽이든 **운영 컨테이너에서 npm을 거쳐 띄울 이유는 거의 없습니다.**

### 엔트리포인트 스크립트

설정 파일을 만들거나 시크릿을 받아오는 셸 스크립트를 `ENTRYPOINT` 로 두는 경우도 흔합니다.
이 스크립트가 마지막에 node를 그냥 호출하면, 스크립트를 돌리는 셸이 PID 1로 남습니다.

```bash
#!/bin/sh
set -e

# 준비 작업
./scripts/render-config.sh

# 틀린 예: 셸이 PID 1로 남고 node는 자식이 된다
# node dist/server.js

# 맞는 예: 셸을 node로 대체한다
exec "$@"
```

```dockerfile
COPY docker-entrypoint.sh /usr/local/bin/
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist/server.js"]
```

마지막 줄의 `exec` 가 핵심입니다. `exec` 는 새 프로세스를 만드는 대신 현재 셸 프로세스를 그 명령으로 바꿉니다. PID는 1 그대로이고, 그 자리에 node가 들어앉습니다.

## 신호 말고 하나 더: 좀비

PID 1에는 신호 말고도 맡은 일이 있습니다. **부모를 잃은 프로세스를 입양하고, 끝나면 거둬들이는 것(reap)**입니다.

자식 프로세스가 끝나면 부모가 `wait` 로 종료 상태를 읽어갈 때까지 프로세스 테이블에 흔적이 남습니다. 이게 좀비입니다.
부모가 먼저 죽은 프로세스는 PID 1의 자식이 되고, 이후 거둬들이는 책임도 PID 1이 집니다.

Node.js는 **자기가 직접 띄운 자식만** 거둡니다. 입양된 손자까지 챙기는 init 역할은 하지 않습니다.

```javascript
// z.js — 손자를 남기고 끝나는 자식을 띄운다
const { spawn } = require('child_process');
spawn('sh', ['-c', 'sleep 0.2 & exit 0'], { stdio: 'ignore' });
setInterval(() => {}, 1000);
```

```bash
sudo unshare --pid --fork --mount-proc node z.js &
sleep 2
ps -o pid,ppid,stat,args --ppid "$(pgrep -f 'node z.js' | tail -1)"
```

```text
  PID  PPID STAT COMMAND
  721   713 Z    [sleep] <defunct>
```

`sh` 는 node가 직접 거뒀지만, `sh` 가 남긴 `sleep` 은 PID 1(node)에 입양된 뒤 끝났고, 아무도 거두지 않아 `Z` 상태로 남았습니다.

웹 서버 하나만 도는 컨테이너라면 거의 문제가 되지 않습니다.
하지만 이미지 변환, PDF 생성용 헤드리스 브라우저, `ffmpeg` 같은 외부 프로세스를 자주 띄우는 서비스라면, 그것들이 다시 띄운 손자 프로세스가 쌓일 수 있습니다.
좀비는 메모리는 거의 안 먹지만 **PID를 하나씩 점유**하고, 컨테이너에 PID 수 제한이 걸려 있으면 결국 새 프로세스를 못 띄우게 됩니다.

## 해법: 작은 init을 PID 1에 두기

앱을 PID 1에 두지 않고, init 역할만 하는 작은 프로그램을 PID 1로 두는 방법이 정석입니다.
`tini` 나 `dumb-init` 이 대표적이고, 둘 다 하는 일은 같습니다.

- 받은 신호를 자식(앱)에게 그대로 전달한다
- 입양된 프로세스를 거둔다
- 앱이 끝나면 그 종료 코드로 같이 끝난다

앱은 PID 1이 아니게 되므로, 핸들러가 없어도 `SIGTERM` 기본 동작으로 죽고, 핸들러가 있으면 정상적으로 불립니다.

### 이미지에 직접 넣기

```dockerfile
FROM node:22-alpine

RUN apk add --no-cache tini

WORKDIR /app
COPY --chown=node:node dist ./dist
COPY --chown=node:node node_modules ./node_modules
USER node

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/server.js"]
```

> 패키지가 설치하는 경로는 배포판마다 다를 수 있습니다. 이미지를 빌드한 뒤 `command -v tini` 로 실제 경로를 확인하고 `ENTRYPOINT` 에 적으세요.

이미지에 넣어두면 어떤 런타임에서 띄우든 같은 동작을 보장합니다. 대신 이미지마다 챙겨야 합니다.

### 런타임 옵션으로 붙이기

이미지를 건드리지 않고 런타임이 init을 넣어주게 할 수도 있습니다.

```bash
# 도커: 내장 init(tini 기반)을 PID 1로 넣는다
docker run --init my-api:latest
```

```yaml
# docker compose
services:
  api:
    image: my-api:latest
    init: true
```

```json
{
  "containerDefinitions": [
    {
      "name": "api",
      "image": "my-api:latest",
      "linuxParameters": {
        "initProcessEnabled": true
      }
    }
  ]
}
```

ECS는 태스크 정의의 `linuxParameters.initProcessEnabled` 로 같은 효과를 냅니다.

쿠버네티스에는 컨테이너 단위로 init을 끼워 넣는 옵션이 없습니다.
파드에 `shareProcessNamespace: true` 를 켜면 파드의 인프라 컨테이너(pause)가 PID 1이 되어 좀비를 거두지만, 이건 같은 파드의 컨테이너끼리 프로세스가 서로 보이게 되는 변경이기도 합니다.
쿠버네티스에서는 이미지에 tini를 넣는 쪽이 대개 더 단순합니다.

{% comment %} TODO: 실제로 쓰는 배포 환경(ECS/쿠버네티스)에서 init을 어느 쪽으로 붙였는지, 바꾸기 전후 종료 시간 비교가 있다면 적어주세요 {% endcomment %}

## 무엇을 고를까

| | exec 형식 + 핸들러 | 이미지에 tini | 런타임 init 옵션 |
| --- | --- | --- | --- |
| 신호 전달 | 앱이 PID 1이라 **핸들러가 있는 신호만** 받음 | 됨 | 됨 |
| 좀비 회수 | 안 됨 | 됨 | 됨 |
| 런타임 독립성 | 높음 | 높음 | 런타임 설정에 의존 |
| 빠뜨리기 쉬운 지점 | `SIGINT` 등 핸들러를 안 단 신호 | 이미지마다 추가 | 로컬·CI·운영 설정이 따로 놀기 쉬움 |

외부 프로세스를 띄우지 않는 단순한 API 서버라면 exec 형식과 `SIGTERM` 핸들러만으로도 충분히 버틸 수 있습니다.
다만 그 경우 앱이 PID 1이라는 사실을 계속 기억해야 합니다. 핸들러를 빼먹은 신호는 조용히 무시됩니다.

자식 프로세스를 띄운다면 init은 사실상 필수입니다. 한 번 넣어두면 고민할 거리가 줄어드니, 기본값으로 넣는 쪽을 권합니다.

## 고쳤는지 확인하는 법

배포 파이프라인을 의심하기 전에, 컨테이너 안에서 PID 1이 누구인지부터 봅니다.

```bash
# PID 1의 실제 명령줄. ps가 없는 최소 이미지에서도 동작한다
docker exec <container> sh -c "tr '\0' ' ' < /proc/1/cmdline; echo"
```

```text
# 기대하는 결과
/sbin/tini -- node dist/server.js

# 고쳐야 하는 결과
/bin/sh -c node dist/server.js
npm start
```

그다음 실제로 종료 신호를 보내고, 핸들러 로그와 걸린 시간을 확인합니다.

```bash
time docker stop <container>
docker logs --tail 20 <container>
docker inspect <container> | grep '"ExitCode"'
```

`docker stop` 이 유예 시간을 꽉 채우고 끝났거나 종료 코드가 `137` 이라면 신호가 아직 앱까지 가지 않고 있습니다.
핸들러 로그가 찍히고 몇 초 안에 끝났다면, 이제 [드레이닝 순서](/blog/graceful-shutdown-deploy-5xx/)를 다듬을 차례입니다.

종료 처리는 배포할 때만 실행되는 코드라서 정상 경로에서는 절대 검증되지 않습니다.
로컬에서 한 번, 운영과 같은 이미지·같은 런타임 설정으로 한 번, 직접 신호를 보내보는 것이 가장 확실한 테스트입니다.
