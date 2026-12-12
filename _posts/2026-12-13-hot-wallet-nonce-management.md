---
layout: post
title: "트랜잭션 하나가 멈췄는데 뒤에 보낸 것도 전부 안 나간다 — 서버 지갑의 nonce 관리"
date: 2026-12-13
tags: [blockchain, backend, typescript, mysql, architecture]
excerpt: "서버가 한 지갑으로 트랜잭션을 연달아 보낼 때 nonce가 만드는 순서 제약, 동시 요청·재시작·브로드캐스트 실패에서 nonce가 겹치거나 비는 경로, DB를 nonce 원장으로 두고 서명과 전송을 나누는 설계, 멈춘 트랜잭션을 같은 nonce로 교체하는 법과 기동 시 정합성 맞추기까지."
---

보상 지급 API는 서버가 들고 있는 지갑 하나로 토큰을 보냅니다. 평소에는 아무 문제가 없습니다.
그런데 어느 날 한 건이 수수료를 너무 낮게 잡고 나가자, 그 뒤에 보낸 수십 건이 전부 "대기 중"으로 묶였습니다.

각각은 정상 트랜잭션입니다. 막은 것은 체인의 규칙 하나, **같은 계정의 트랜잭션은 nonce 순서대로만 처리된다**는 것입니다.

## nonce가 강제하는 것

EVM 체인에서 일반 계정(EOA)이 보내는 트랜잭션에는 `nonce` 가 붙습니다. 그 계정이 지금까지 체인에 올린 트랜잭션 수이고, 0부터 하나씩 올라갑니다.
규칙은 두 개뿐인데, 서버 입장에서는 둘 다 무겁습니다.

- **같은 nonce는 하나만 체인에 오른다.** 같은 번호로 두 개를 보내면 하나는 버려진다
- **번호를 건너뛸 수 없다.** 5번이 올라가기 전에는 6번, 7번은 아무리 수수료가 높아도 처리되지 않는다

두 번째 규칙 때문에 한 건이 멈추면 뒤가 전부 멈춥니다. 노드의 트랜잭션 풀은 실행 가능한 것(pending)과 앞 번호를 기다리는 것(queued)을 나눠 들고 있고, 빈 번호 뒤의 트랜잭션은 queued에서 기다리기만 합니다.

현재 번호를 묻는 방법은 두 가지입니다.

```typescript
import { JsonRpcProvider } from 'ethers';

const provider = new JsonRpcProvider(process.env.RPC_URL);

// 블록에 들어간 것만 센다 → 다음에 "채굴될" 번호
const mined = await provider.getTransactionCount(address, 'latest');

// 이 노드의 풀에 있는 것까지 센다 → 다음에 "보낼" 번호의 추정치
const pending = await provider.getTransactionCount(address, 'pending');
```

`pending - mined` 가 지금 풀에 떠 있는 내 트랜잭션 수입니다. 이 차이가 줄지 않고 계속 커지면 어딘가 막혀 있다는 신호입니다.

> `pending` 값은 **질의한 그 노드의 풀** 기준입니다. RPC 제공자가 여러 노드에 요청을 나눠 보내면 호출마다 값이 다를 수 있고, 그 노드가 내 트랜잭션을 아직 못 받았다면 낮게 나옵니다.

## 흔한 구현과 깨지는 지점

처음에는 대개 라이브러리에 맡깁니다.

```typescript
import { Wallet } from 'ethers';

const wallet = new Wallet(process.env.HOT_WALLET_KEY!, provider);

async function sendReward(to: string, amount: bigint) {
  // nonce를 안 주면 ethers가 getTransactionCount(address, 'pending')로 채운다
  const tx = await wallet.sendTransaction({ to, value: amount });
  return tx.hash;
}
```

요청이 하나씩 올 때는 맞게 동작합니다. 깨지는 건 다음 경우들입니다.

### 동시에 두 요청이 들어올 때

두 요청이 같은 순간 `pending` 을 물으면 둘 다 12를 받습니다. 둘 다 12번으로 서명해 보냅니다.
노드는 먼저 받은 것을 풀에 넣고, 두 번째는 "같은 번호를 더 낮거나 같은 수수료로 교체하려 한다"며 거절합니다(geth 계열의 `replacement transaction underpriced`).

[세어보고 넣는 검사](/blog/write-skew-capacity-check/)와 같은 구조입니다. 읽은 값이 쓰는 시점까지 참이라는 보장이 없습니다.

### 프로세스 안에서 세면

ethers v6에는 `NonceManager` 가 있습니다. 서명자를 감싸서 처음 한 번만 체인에 묻고, 이후는 메모리에서 하나씩 올립니다.

```typescript
import { NonceManager } from 'ethers';

const signer = new NonceManager(wallet);
await signer.sendTransaction({ to, value: amount });
```

한 프로세스 안의 동시 요청은 이걸로 풀립니다. 하지만 서버가 두 대가 되면 각자 메모리 카운터를 들고 다시 겹칩니다.
재시작하면 카운터가 사라지고, 다시 `pending` 을 물을 때 위의 "노드마다 다르다" 문제가 돌아옵니다.

### 전송이 실패했을 때

가장 까다로운 경우입니다. 13번을 서명해 보냈는데 RPC 호출이 타임아웃으로 끝났습니다.
노드가 받았는지 못 받았는지 알 수 없습니다. [결제 API의 타임아웃](/blog/idempotency-key-payment-api/)과 같은 상황입니다.

- 받았는데 못 받았다고 보고 **새 트랜잭션을 만들면** → 같은 지급이 두 번 나간다 (새 nonce 14로)
- 못 받았는데 받았다고 보고 **넘어가면** → 13번이 영영 비고, 14번 이후가 전부 queued에 묶인다

메모리 카운터는 이미 14로 올라가 있으니, 두 번째 경우를 스스로 알아차리지도 못합니다.

## 실패를 종류별로 나누기

nonce 문제는 결국 "이 번호가 지금 어떤 상태인가"를 모르는 데서 생깁니다. 일어날 수 있는 상태를 먼저 나눠두면 처리가 정해집니다.

| 상황 | nonce는 소비됐나 | 할 일 |
| --- | --- | --- |
| 서명 전 실패 (가스 추정 실패, 잔액 부족) | 아니오 | 번호를 배정하지 않았어야 한다 |
| 전송 응답이 타임아웃 | 모른다 | **같은 서명본을 다시** 보낸다 |
| 노드가 거절 (`nonce too low`) | 이미 다른 것이 씀 | 어떤 해시가 올라갔는지 확인 |
| 풀에 들어갔지만 안 올라감 | 아직 | 같은 번호로 수수료를 올려 교체 |
| 블록에 들어갔지만 revert | **예** | 업무는 실패, 번호는 끝난 것 |

마지막 줄은 자주 놓칩니다. revert된 트랜잭션도 블록에 들어갔으니 nonce를 소비했고, 수수료도 나갔습니다. 같은 번호로 다시 보낼 수 없습니다.

## DB를 nonce의 원장으로 둔다

여러 인스턴스가 하나의 지갑을 쓰려면 번호를 나눠주는 곳이 하나여야 합니다. 이미 트랜잭션을 보장하는 MySQL을 그 자리로 씁니다.

```sql
CREATE TABLE hot_wallets (
  address     CHAR(42)  NOT NULL PRIMARY KEY,
  chain_id    BIGINT    NOT NULL,
  next_nonce  BIGINT    NOT NULL
);

CREATE TABLE chain_txs (
  id          BIGINT AUTO_INCREMENT PRIMARY KEY,
  address     CHAR(42)     NOT NULL,
  nonce       BIGINT       NOT NULL,
  purpose     VARCHAR(100) NOT NULL,      -- 'reward:8812' 같은 업무 키
  status      ENUM('pending','mined','reverted') NOT NULL DEFAULT 'pending',
  mined_hash  CHAR(66)     NULL,
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_wallet_nonce (address, nonce),
  UNIQUE KEY uq_purpose (purpose)
);

-- 같은 nonce로 교체를 보낼 때마다 한 줄씩 쌓인다
CREATE TABLE chain_tx_attempts (
  id                        BIGINT AUTO_INCREMENT PRIMARY KEY,
  chain_tx_id               BIGINT        NOT NULL,
  tx_hash                   CHAR(66)      NOT NULL,
  raw_tx                    TEXT          NOT NULL,
  max_fee_per_gas           DECIMAL(78,0) NOT NULL,
  max_priority_fee_per_gas  DECIMAL(78,0) NOT NULL,
  created_at                DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_hash (tx_hash),
  KEY idx_tx (chain_tx_id)
);
```

`uq_wallet_nonce` 가 "같은 번호는 하나만"을 DB에서도 강제합니다. `uq_purpose` 는 같은 지급을 두 번 만들지 않게 하는 멱등키입니다.
교체 시도를 별도 테이블로 뺀 이유는, 한 nonce에 해시가 여러 개 생기고 그중 **무엇이 올라갈지는 체인이 정하기** 때문입니다.

### 배정과 서명은 한 트랜잭션, 전송은 그 밖에서

```typescript
import { Wallet, keccak256 } from 'ethers';
import type { Pool, RowDataPacket, ResultSetHeader } from 'mysql2/promise';

interface TxRequest { to: string; data?: string; value?: bigint }

async function enqueue(pool: Pool, wallet: Wallet, purpose: string, req: TxRequest) {
  // 네트워크가 필요한 일은 락을 잡기 전에 끝낸다
  const gasLimit = await wallet.estimateGas({ ...req, from: wallet.address });
  const fee = await wallet.provider!.getFeeData();
  if (fee.maxFeePerGas == null || fee.maxPriorityFeePerGas == null) {
    throw new Error('EIP-1559 fee data unavailable');
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [[w]] = await conn.query<RowDataPacket[]>(
      'SELECT chain_id, next_nonce FROM hot_wallets WHERE address = ? FOR UPDATE',
      [wallet.address],
    );
    const nonce = Number(w.next_nonce);

    // 서명은 로컬 연산이라 락 안에서 해도 짧다
    const raw = await wallet.signTransaction({
      type: 2,
      chainId: BigInt(w.chain_id),
      nonce,
      to: req.to,
      data: req.data ?? '0x',
      value: req.value ?? 0n,
      gasLimit: (gasLimit * 120n) / 100n,
      maxFeePerGas: fee.maxFeePerGas,
      maxPriorityFeePerGas: fee.maxPriorityFeePerGas,
    });
    const hash = keccak256(raw);

    const [ins] = await conn.query<ResultSetHeader>(
      'INSERT INTO chain_txs (address, nonce, purpose) VALUES (?, ?, ?)',
      [wallet.address, nonce, purpose],
    );
    await conn.query(
      `INSERT INTO chain_tx_attempts
         (chain_tx_id, tx_hash, raw_tx, max_fee_per_gas, max_priority_fee_per_gas)
       VALUES (?, ?, ?, ?, ?)`,
      [ins.insertId, hash, raw,
       fee.maxFeePerGas.toString(), fee.maxPriorityFeePerGas.toString()],
    );
    await conn.query(
      'UPDATE hot_wallets SET next_nonce = next_nonce + 1 WHERE address = ?',
      [wallet.address],
    );

    await conn.commit();
    return { chainTxId: ins.insertId, raw, hash };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}
```

순서가 핵심입니다.

1. 가스 추정과 수수료 조회는 락 밖에서 한다. [트랜잭션 안에서 외부 API를 기다리면](/blog/long-transaction-external-call/) 지갑 행 락이 그만큼 길어진다
2. 가스 추정이 실패하면(컨트랙트가 revert할 호출이면) 번호를 아예 배정하지 않는다. 위 표의 첫 줄이다
3. **서명본(raw)을 커밋한 뒤에** 보낸다. 커밋 전에 보내면, 롤백됐을 때 DB에 없는 트랜잭션이 체인에 오른다

`purpose` 가 중복이면 INSERT가 실패하고 전체가 롤백되니 번호도 소비되지 않습니다.

> 가스 추정은 **추정 시점의 상태** 기준입니다. 앞 번호 트랜잭션이 아직 안 올라간 상태에서 그 결과에 의존하는 호출을 추정하면 실패하거나 틀린 값이 나옵니다. 같은 지갑에서 서로 의존하는 호출을 연달아 보낸다면 가스 한도를 고정값으로 두는 편이 낫습니다.

### 전송은 같은 서명본을 몇 번이고

```typescript
import { isError } from 'ethers';

async function broadcast(provider: JsonRpcProvider, raw: string, hash: string) {
  try {
    await provider.broadcastTransaction(raw);
  } catch (err) {
    // 이미 받은 트랜잭션인지 먼저 확인한다. 노드마다 에러 문구가 달라 메시지에 기대지 않는다
    if (await provider.getTransaction(hash)) return;
    if (isError(err, 'NONCE_EXPIRED')) return; // 번호가 이미 쓰였다 → 확인 단계에서 판정
    throw err; // 진짜 실패. 재시도 큐로
  }
}
```

같은 서명본은 해시도 같습니다. 그래서 다시 보내는 것이 **멱등**입니다. 노드가 이미 갖고 있으면 거절하거나 무시할 뿐이고, 두 번 올라가는 일은 없습니다.
타임아웃이 나면 고민할 필요 없이 같은 `raw` 를 다시 보내면 됩니다. 새로 서명하면 안 되는 이유가 여기 있습니다.

`nonce too low` 는 그 자체로 실패가 아닙니다. 이 번호를 **이전에 보낸 내 시도 중 하나**가 이미 차지했을 수 있습니다. 판정은 확인 단계에 넘깁니다.

## 멈춘 트랜잭션을 같은 번호로 교체하기

수수료를 낮게 잡아 풀에서 안 빠지는 트랜잭션은, **같은 nonce로 수수료를 올린 새 트랜잭션**을 보내 대체합니다.
노드는 같은 번호의 기존 것을 버리고 새 것을 받습니다. 둘 중 하나만 올라가므로 이중 지급은 생기지 않습니다.

```typescript
import { Transaction } from 'ethers';

function bumped(prev: bigint, pct = 15n): bigint {
  return (prev * (100n + pct) + 99n) / 100n; // 올림
}

const max = (...xs: bigint[]) => xs.reduce((a, b) => (a > b ? a : b));

async function speedUp(pool: Pool, wallet: Wallet, chainTxId: number) {
  const [[last]] = await pool.query<RowDataPacket[]>(
    `SELECT a.raw_tx, a.max_fee_per_gas, a.max_priority_fee_per_gas
       FROM chain_txs t
       JOIN chain_tx_attempts a ON a.chain_tx_id = t.id
      WHERE t.id = ? AND t.status = 'pending'
      ORDER BY a.id DESC LIMIT 1`,
    [chainTxId],
  );
  if (!last) return;

  const prev = Transaction.from(last.raw_tx);
  const market = await wallet.provider!.getFeeData();

  const maxPriority = max(bumped(BigInt(last.max_priority_fee_per_gas)), market.maxPriorityFeePerGas ?? 0n);
  const maxFee = max(bumped(BigInt(last.max_fee_per_gas)), market.maxFeePerGas ?? 0n, maxPriority);

  const raw = await wallet.signTransaction({
    type: 2,
    chainId: prev.chainId,
    nonce: prev.nonce,          // 번호는 그대로
    to: prev.to,
    data: prev.data,
    value: prev.value,
    gasLimit: prev.gasLimit,
    maxFeePerGas: maxFee,
    maxPriorityFeePerGas: maxPriority,
  });
  const hash = keccak256(raw);

  // 기록을 먼저 남기고 보낸다. 어느 해시가 올라가도 추적할 수 있도록
  await pool.query(
    `INSERT INTO chain_tx_attempts
       (chain_tx_id, tx_hash, raw_tx, max_fee_per_gas, max_priority_fee_per_gas)
     VALUES (?, ?, ?, ?, ?)`,
    [chainTxId, hash, raw, maxFee.toString(), maxPriority.toString()],
  );
  await broadcast(wallet.provider as JsonRpcProvider, raw, hash);
}
```

교체가 받아들여지려면 **이전보다 충분히 높아야** 합니다. geth 계열은 기본적으로 `maxFeePerGas` 와 `maxPriorityFeePerGas` 를 **둘 다** 일정 비율 이상 올려야 받아주고, 하나만 올리면 `replacement transaction underpriced` 로 거절합니다.
위 코드가 두 값을 함께 올리고 여유를 두는 이유입니다.

> 교체 기준 비율은 노드 구현과 설정에 따라 다릅니다. 쓰는 체인과 RPC 노드의 문서를 확인하세요. 고정 가스비를 쓰는 체인이나 별도의 시퀀서를 쓰는 L2는 교체 규칙 자체가 다를 수 있습니다.

교체했다고 새 해시가 올라간다는 보장은 없습니다. 교체를 보내는 사이에 옛것이 먼저 블록에 들어갈 수 있습니다.
그래서 확인 단계는 "마지막 해시"가 아니라 **그 nonce의 모든 시도**를 봐야 합니다.

### 업무를 취소하고 싶을 때

이미 번호를 받은 지급을 취소해야 한다면 행을 지우면 안 됩니다. 그 번호가 비면 뒤가 전부 막힙니다.
대신 같은 번호로 **자기 자신에게 0을 보내는** 트랜잭션을 더 높은 수수료로 보냅니다. 번호는 소비되고 지급은 일어나지 않습니다.

이것도 교체이므로 원래 지급이 먼저 올라갈 가능성은 남습니다. "취소 요청을 보냈다"와 "취소됐다"를 구분해서 기록하세요.

## 확정 판정과 기동 시 정합성

확인 작업은 주기적으로 `pending` 행을 훑고, 각 시도의 영수증을 찾습니다.

```typescript
async function confirm(pool: Pool, provider: JsonRpcProvider, chainTxId: number, minConf = 12) {
  const [attempts] = await pool.query<RowDataPacket[]>(
    'SELECT tx_hash FROM chain_tx_attempts WHERE chain_tx_id = ?',
    [chainTxId],
  );
  const head = await provider.getBlockNumber();

  for (const { tx_hash } of attempts) {
    const receipt = await provider.getTransactionReceipt(tx_hash);
    if (!receipt) continue;
    if (head - receipt.blockNumber + 1 < minConf) return; // 아직 뒤집힐 수 있다

    await pool.query(
      'UPDATE chain_txs SET status = ?, mined_hash = ? WHERE id = ? AND status = ?',
      [receipt.status === 1 ? 'mined' : 'reverted', tx_hash, chainTxId, 'pending'],
    );
    return;
  }
}
```

확인 수(`minConf`)는 체인의 최종성 모델에 따라 정합니다. 즉시 최종성을 주는 합의를 쓰는 체인이라면 1로 충분하고, 확률적 최종성이라면 업무의 금액에 맞춰 늘립니다.
{% comment %} TODO: 실제로 운영했던 체인과 그때 쓴 확인 수 기준이 있다면 적어주세요 {% endcomment %}

시도 중 어느 것도 영수증이 없는데 체인의 `latest` 카운트가 이 번호를 이미 넘었다면, **DB가 모르는 트랜잭션이 이 번호를 썼다**는 뜻입니다. 자동으로 처리하지 말고 알람을 울려야 하는 상황입니다.

서버가 뜰 때는 DB와 체인을 한 번 맞춰봅니다.

```typescript
async function reconcile(pool: Pool, provider: JsonRpcProvider, address: string) {
  const [[w]] = await pool.query<RowDataPacket[]>(
    'SELECT next_nonce FROM hot_wallets WHERE address = ?', [address],
  );
  const onChain = await provider.getTransactionCount(address, 'latest');

  if (onChain > Number(w.next_nonce)) {
    // 체인이 DB보다 앞서 있다 = 이 키로 다른 곳에서 보냈다
    throw new Error(`nonce ahead of ledger: chain=${onChain} db=${w.next_nonce}`);
  }
  // DB가 앞선 만큼은 아직 체인에 안 올라간 것. pending 행의 서명본을 다시 보낸다
}
```

체인이 DB보다 앞서 있는 경우를 자동으로 맞추고 싶어지지만, 그 원인은 거의 항상 **같은 키를 다른 데서 쓴 것**입니다. 누군가 지갑 앱에 키를 넣고 수동으로 보냈거나, 옛 버전 서버가 아직 살아 있는 경우입니다.
DB의 `next_nonce` 를 체인 값으로 덮어쓰면 그 사이의 트랜잭션은 기록 없이 묻힙니다. 서비스 지갑의 키는 이 송신기 외에 아무 데서도 쓰지 않는다는 규칙을 먼저 세우세요.

## 트레이드오프 — 지갑 하나의 한계

이 설계는 한 지갑의 송신을 `hot_wallets` 한 행의 락으로 **직렬화**합니다. [한 행에 몰리는 갱신](/blog/hot-row-counter-contention/)과 같은 구조라, 처리량의 상한이 그 행 락 구간의 길이로 정해집니다.
락 안에서는 서명과 INSERT만 하니 짧지만, 그보다 큰 제약은 체인 쪽에 있습니다. 한 건이 막히면 뒤가 전부 막힌다는 규칙은 설계로 없앨 수 없습니다.

처리량이나 격리가 더 필요하면 지갑을 여러 개로 나눕니다.

| 방식 | 장점 | 비용 |
| --- | --- | --- |
| 지갑 하나 | 잔액·키 관리가 단순 | 한 건이 막히면 전체 정지 |
| 용도별 지갑 | 보상 지급이 막혀도 민팅은 계속 | 지갑마다 가스 잔액을 채워야 함 |
| 지갑 풀 + 배정 | 처리량이 지갑 수만큼 | 잔액 분산, 순서 보장이 지갑 단위로만 |
| 컨트랙트 계정(ERC-4337) | key별 독립 순번 | 번들러·EntryPoint 의존 |

마지막 줄은 [ERC-4337 글](/blog/erc4337-social-login-wallet/)에서 다룬 2차원 nonce입니다. 순번을 여러 갈래로 나눌 수 있어서, 서로 무관한 작업이 서로를 막지 않습니다. 대신 구조 전체가 바뀝니다.

## 정리

- 같은 계정의 트랜잭션은 nonce 순서대로만 처리되고, 빈 번호 뒤는 전부 기다린다
- `pending` 카운트를 매번 묻거나 메모리에서 세는 방식은 동시 요청·다중 인스턴스·재시작에서 번호가 겹치거나 빈다
- 번호 배정은 DB 한 곳에서 행 락으로 하고, 서명본을 커밋한 뒤에 보낸다. 재전송은 항상 같은 서명본으로
- 가스 추정이 실패하면 번호를 배정하지 않는다. 배정한 번호는 지우지 말고, 취소하려면 같은 번호의 0 전송으로 소비한다
- 멈춘 트랜잭션은 같은 nonce로 두 수수료 값을 함께 올려 교체하고, 확인은 그 nonce의 모든 해시를 대상으로 한다
- 체인 카운트가 DB보다 앞서면 자동으로 맞추지 말고 알람. 서비스 지갑의 키는 송신기 한 곳에서만 쓴다
