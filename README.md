# Arbitrum One Canonical Bridge Indexer

An [Envio HyperIndex](https://docs.envio.dev/) indexer for the canonical bridge
between Ethereum and Arbitrum One. It normalizes ERC-20, WETH, and native ETH
flows into one GraphQL API and maintains token-denominated bridge accounting.

This is built as a demo-ready data product rather than a raw event mirror:

- L1 → L2 deposits and L2 → L1 withdrawals
- initiated and finalized phases
- standard ERC-20, custom-token, WETH, and native ETH paths
- per-token locked balances and lifetime flow
- per-token daily deposit and withdrawal aggregates
- protocol-wide transaction counters
- funded ETH message correlation across `MessageDelivered` and
  `InboxMessageDelivered`, including direct deposits and retryable tickets

## TVL methodology

For every L1 asset, `TokenStats.lockedAmount` is:

```text
L1 deposits initiated - L1 withdrawals finalized
```

An L2 withdrawal does **not** reduce locked balance until its L1 execution
releases escrow. This matters during Arbitrum's withdrawal delay and makes the
figure a better representation of the canonical bridge's locked collateral.

Amounts remain in each token's native units. A correct USD TVL view should join
`TokenStats` with token decimals and a historical/current price source. The
indexer deliberately does not add unlike token quantities or present an
unpriced sum as USD TVL.

## Indexed contracts

Addresses come from the current
[Offchain Labs Arbitrum SDK network configuration](https://github.com/OffchainLabs/arbitrum-sdk/blob/main/packages/sdk/src/lib/dataEntities/networks.ts).

| Chain | Contract | Address |
| --- | --- | --- |
| Ethereum | L1 ERC-20 Gateway | `0xa3a7b6f88361f48403514059f1f16c8e78d60eec` |
| Ethereum | L1 Custom Gateway | `0xcee284f754e854890e311e3280b767f80797180d` |
| Ethereum | L1 WETH Gateway | `0xd92023e9d9911199a6711321d1277285e6d4e2db` |
| Ethereum | Delayed Inbox | `0x4dbd4fc535ac27206064b68ffcf827b0a60bab3f` |
| Ethereum | Bridge | `0x8315177ab297ba92a06054ce80a67ed4dbd7ed3a` |
| Arbitrum One | L2 ERC-20 Gateway | `0x09e9222e96e7b4ae2a407b98d48e330053351eee` |
| Arbitrum One | L2 Custom Gateway | `0x096760f208390250649e3e8763348e783aef5562` |
| Arbitrum One | L2 WETH Gateway | `0x6c411ad3e74de3e7bd422b94a27770f5b86c623b` |
| Arbitrum One | ArbSys | `0x0000000000000000000000000000000000000064` |

## Run locally

Prerequisites: Node.js 22+, pnpm 8+, Docker or Podman, and an Envio API token.

```bash
cp .env.example .env
# Add ENVIO_API_TOKEN to .env
pnpm install
pnpm codegen
pnpm test
pnpm dev
```

Open [http://localhost:8080](http://localhost:8080). The local Hasura password is
`testing`.

If another Envio indexer is already using the shared local Postgres and Hasura
containers, give this indexer its own schema and metrics port:

```bash
ENVIO_PG_SCHEMA=arbitrum_bridge_demo \
ENVIO_INDEXER_PORT=9917 \
pnpm dev
```

Hasura remains at `http://localhost:8080`; the unique Postgres schema prevents
dataset collisions and the separate indexer port prevents process collisions.

Useful checks:

```bash
pnpm typecheck
pnpm check
```

## Demo queries

Largest token-denominated locked balances:

```graphql
query LockedAssets {
  TokenStats(order_by: { lockedAmount: desc }, limit: 20) {
    id
    assetType
    lockedAmount
    totalDeposited
    totalWithdrawalsFinalized
    depositsInitiated
    withdrawalsInitiated
  }
}
```

Recent bridge activity in both directions:

```graphql
query RecentBridgeTransfers {
  BridgeTransfer(order_by: { timestamp: desc }, limit: 50) {
    transactionHash
    direction
    phase
    assetType
    token
    from
    to
    amount
    chainId
    timestamp
  }
}
```

Daily flow for a token:

```graphql
query TokenFlow($token: String!) {
  DailyTokenStats(
    where: { token: { _eq: $token } }
    order_by: { day: asc }
  ) {
    day
    depositVolume
    withdrawalVolume
    finalizedWithdrawalVolume
    depositsInitiated
    withdrawalsInitiated
  }
}
```

Protocol activity summary:

```graphql
query BridgeSummary {
  ProtocolStats_by_pk(id: "arbitrum-one") {
    trackedTokens
    depositsInitiated
    depositsFinalized
    withdrawalsInitiated
    withdrawalsFinalized
    lastUpdatedTimestamp
  }
}
```

## Scope notes

- The indexer covers the canonical Ethereum ↔ Arbitrum One bridge, not
  third-party bridges or Arbitrum Nova.
- ERC-20 transfer finalization is represented as a separate normalized event;
  the gateway events do not expose one shared ID on both chains.
- Funded L1 → L2 messages are decoded from the Inbox's packed payload after
  correlating their message number and type with the Bridge log. This includes
  direct ETH deposits, retryable-ticket funding, and L1-funded transactions.
- WETH L1 releases also emit an ETH `BridgeCallTriggered`; that call is skipped
  to avoid double-counting the WETH gateway's `WithdrawalFinalized` event.
- USD pricing, token metadata, dashboards, and alerting are natural downstream
  enrichments rather than responsibilities of the core event indexer.
