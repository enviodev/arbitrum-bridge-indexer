import { describe, expect, it } from "vitest";
import { createTestIndexer, TestHelpers } from "envio";

const { Addresses } = TestHelpers;
const [user, recipient, token] = Addresses.mockAddresses;
const aliasOffset = 0x1111000000000000000000000000000000001111n;
const addressModulus = 1n << 160n;

const applyAlias = (address: string) =>
  `0x${((BigInt(address) + aliasOffset) % addressModulus)
    .toString(16)
    .padStart(40, "0")}` as `0x${string}`;

const word = (value: bigint | string) => {
  const hex = typeof value === "bigint" ? value.toString(16) : value.slice(2);
  return hex.padStart(64, "0");
};

const tx = (hashByte: string) => ({
  hash: `0x${hashByte.repeat(64)}`,
});

const block = (number: number, timestamp: number) => ({ number, timestamp });

describe("canonical ERC-20 bridge accounting", () => {
  it("tracks initiated flow separately from L1 escrow release", async () => {
    const indexer = createTestIndexer();

    await indexer.process({
      chains: {
        1: {
          simulate: [
            {
              contract: "L1TokenGateway",
              event: "DepositInitiated",
              params: {
                l1Token: token!,
                from: user!,
                to: recipient!,
                sequenceNumber: 7n,
                amount: 100n,
              },
              transaction: tx("1"),
              block: block(12_600_000, 1_700_000_000),
            },
          ],
        },
      },
    });

    await indexer.process({
      chains: {
        42161: {
          simulate: [
            {
              contract: "L2TokenGateway",
              event: "WithdrawalInitiated",
              params: {
                l1Token: token!,
                from: recipient!,
                to: user!,
                l2ToL1Id: 88n,
                exitNum: 4n,
                amount: 40n,
              },
              transaction: tx("2"),
              block: block(150_000_000, 1_700_000_100),
            },
          ],
        },
      },
    });

    let stats = await indexer.TokenStats.getOrThrow(token!.toLowerCase());
    expect(stats.lockedAmount).toBe(100n);
    expect(stats.totalWithdrawalsInitiated).toBe(40n);

    await indexer.process({
      chains: {
        1: {
          simulate: [
            {
              contract: "L1TokenGateway",
              event: "WithdrawalFinalized",
              params: {
                l1Token: token!,
                from: recipient!,
                to: user!,
                exitNum: 4n,
                amount: 40n,
              },
              transaction: tx("3"),
              block: block(18_000_000, 1_700_700_000),
            },
          ],
        },
      },
    });

    stats = await indexer.TokenStats.getOrThrow(token!.toLowerCase());
    expect(stats).toMatchObject({
      totalDeposited: 100n,
      totalWithdrawalsInitiated: 40n,
      totalWithdrawalsFinalized: 40n,
      lockedAmount: 60n,
      depositsInitiated: 1n,
      withdrawalsInitiated: 1n,
      withdrawalsFinalized: 1n,
    });

    const protocol = await indexer.ProtocolStats.getOrThrow("arbitrum-one");
    expect(protocol.trackedTokens).toBe(1n);
  });
});

describe("native ETH bridge accounting", () => {
  it("correlates Bridge and Inbox logs to decode the exact deposit amount", async () => {
    const indexer = createTestIndexer();
    const amount = 2_500_000_000_000_000_000n;
    const payload = `${recipient!.slice(2)}${amount.toString(16).padStart(64, "0")}`;

    await indexer.process({
      chains: {
        1: {
          simulate: [
            {
              contract: "L1Bridge",
              event: "MessageDelivered",
              params: {
                messageIndex: 123n,
                beforeInboxAcc: `0x${"0".repeat(64)}`,
                inbox: "0x4dbd4fc535ac27206064b68ffcf827b0a60bab3f",
                kind: 12n,
                sender: applyAlias(user!),
                messageDataHash: `0x${"a".repeat(64)}`,
                baseFeeL1: 1n,
                timestamp: 1_700_000_000n,
              },
              transaction: tx("4"),
              block: block(18_000_100, 1_700_000_000),
            },
            {
              contract: "DelayedInbox",
              event: "InboxMessageDelivered",
              params: { messageNum: 123n, data: `0x${payload}` },
              transaction: tx("4"),
              block: block(18_000_100, 1_700_000_000),
            },
            {
              contract: "L1Bridge",
              event: "MessageDelivered",
              params: {
                messageIndex: 124n,
                beforeInboxAcc: `0x${"1".repeat(64)}`,
                inbox: "0x4dbd4fc535ac27206064b68ffcf827b0a60bab3f",
                kind: 9n,
                sender: applyAlias(user!),
                messageDataHash: `0x${"b".repeat(64)}`,
                baseFeeL1: 1n,
                timestamp: 1_700_000_000n,
              },
              transaction: tx("5"),
              block: block(18_000_100, 1_700_000_000),
            },
            {
              contract: "DelayedInbox",
              event: "InboxMessageDelivered",
              params: {
                messageNum: 124n,
                data: `0x${[
                  word(recipient!),
                  word(0n),
                  word(500n),
                  word(0n),
                  word(user!),
                  word(user!),
                  word(0n),
                  word(0n),
                  word(0n),
                ].join("")}`,
              },
              transaction: tx("5"),
              block: block(18_000_100, 1_700_000_000),
            },
          ],
        },
      },
    });

    const message = await indexer.NativeDepositMessage.getOrThrow("123");
    expect(message.amount).toBe(amount);
    expect(message.destination).toBe(recipient!.toLowerCase());
    expect(message.sender).toBe(user!.toLowerCase());

    const retryable = await indexer.NativeDepositMessage.getOrThrow("124");
    expect(retryable).toMatchObject({
      messageType: "RETRYABLE_TICKET",
      amount: 500n,
      destination: recipient!.toLowerCase(),
      sender: user!.toLowerCase(),
    });

    const ethStats = await indexer.TokenStats.getOrThrow(
      "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    );
    expect(ethStats.lockedAmount).toBe(amount + 500n);
    expect(ethStats.depositsInitiated).toBe(2n);
  });

  it("ignores the duplicate ETH release emitted by a WETH withdrawal", async () => {
    const indexer = createTestIndexer();
    const weth = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";

    await indexer.process({
      chains: {
        1: {
          simulate: [
            {
              contract: "L1TokenGateway",
              event: "DepositInitiated",
              params: {
                l1Token: weth,
                from: user!,
                to: recipient!,
                sequenceNumber: 9n,
                amount: 50n,
              },
              transaction: tx("5"),
              block: block(18_000_200, 1_700_000_200),
            },
            {
              contract: "L1TokenGateway",
              event: "WithdrawalFinalized",
              params: {
                l1Token: weth,
                from: recipient!,
                to: user!,
                exitNum: 10n,
                amount: 10n,
              },
              transaction: tx("6"),
              block: block(18_000_201, 1_700_000_201),
            },
            {
              contract: "L1Bridge",
              event: "BridgeCallTriggered",
              params: {
                outbox: Addresses.mockAddresses[3]!,
                to: "0xd92023e9d9911199a6711321d1277285e6d4e2db",
                value: 10n,
                data: "0x",
              },
              transaction: tx("6"),
              block: block(18_000_201, 1_700_000_201),
            },
          ],
        },
      },
    });

    const wethStats = await indexer.TokenStats.getOrThrow(weth);
    expect(wethStats.lockedAmount).toBe(40n);
    expect(wethStats.withdrawalsFinalized).toBe(1n);
  });
});
