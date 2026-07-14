import {
  indexer,
  type BridgeTransfer,
  type DailyTokenStats,
  type NativeDepositMessage,
  type ProtocolStats,
  type TokenStats,
} from "envio";

const ETH_TOKEN = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const L1_WETH_GATEWAY = "0xd92023e9d9911199a6711321d1277285e6d4e2db";
const L1_FUNDED_MESSAGE_KIND = 7n;
const RETRYABLE_MESSAGE_KIND = 9n;
const NATIVE_ETH_MESSAGE_KIND = 12n;
const ADDRESS_ALIAS_OFFSET = 0x1111000000000000000000000000000000001111n;
const ADDRESS_MODULUS = 1n << 160n;
const DAY_SECONDS = 86_400;
const PROTOCOL_ID = "arbitrum-one";

type EntityStore<T> = {
  get(id: string): Promise<T | undefined>;
  set(entity: T): void;
};

type BridgeContext = {
  BridgeTransfer: EntityStore<BridgeTransfer>;
  TokenStats: EntityStore<TokenStats>;
  DailyTokenStats: EntityStore<DailyTokenStats>;
  ProtocolStats: EntityStore<ProtocolStats>;
};

type StatsDelta = {
  depositVolume?: bigint;
  withdrawalVolume?: bigint;
  finalizedDepositVolume?: bigint;
  finalizedWithdrawalVolume?: bigint;
  depositsInitiated?: bigint;
  depositsFinalized?: bigint;
  withdrawalsInitiated?: bigint;
  withdrawalsFinalized?: bigint;
};

const transferId = (chainId: number, transactionHash: string, logIndex: number) =>
  `${chainId}-${transactionHash}-${logIndex}`;

const normalize = (address: string) => address.toLowerCase();

const undoL1ToL2Alias = (address: string) => {
  const value = BigInt(address);
  const unaliased =
    (value - ADDRESS_ALIAS_OFFSET + ADDRESS_MODULUS) % ADDRESS_MODULUS;
  return `0x${unaliased.toString(16).padStart(40, "0")}`;
};

const uint256At = (data: string, offset: number) =>
  BigInt(`0x${data.slice(offset, offset + 64)}`);

const addressAt = (data: string, offset: number) =>
  normalize(`0x${data.slice(offset + 24, offset + 64)}`);

function decodeFundedMessage(kind: bigint, data: string) {
  if (kind === NATIVE_ETH_MESSAGE_KIND) {
    if (data.length !== 104) return undefined;
    return {
      destination: normalize(`0x${data.slice(0, 40)}`),
      amount: BigInt(`0x${data.slice(40, 104)}`),
      messageType: "ETH_DEPOSIT",
    };
  }

  if (kind === RETRYABLE_MESSAGE_KIND) {
    // to, l2CallValue, total amount funded, submission cost, refund addresses,
    // gas limit, max fee, and calldata length are nine packed uint256 words.
    if (data.length < 576) return undefined;
    return {
      destination: addressAt(data, 0),
      amount: uint256At(data, 128),
      messageType: "RETRYABLE_TICKET",
    };
  }

  if (kind === L1_FUNDED_MESSAGE_KIND) {
    const transactionType = data.slice(0, 2);
    if (transactionType === "00" && data.length >= 322) {
      return {
        destination: addressAt(data, 194),
        amount: uint256At(data, 258),
        messageType: "L1_FUNDED_EOA_TRANSACTION",
      };
    }
    if (transactionType === "01" && data.length >= 258) {
      return {
        destination: addressAt(data, 130),
        amount: uint256At(data, 194),
        messageType: "L1_FUNDED_CONTRACT_TRANSACTION",
      };
    }
  }

  return undefined;
}

async function recordTransfer(
  context: BridgeContext,
  transfer: BridgeTransfer,
  delta: StatsDelta,
) {
  context.BridgeTransfer.set(transfer);

  const token = normalize(transfer.token);
  const day = Math.floor(transfer.timestamp / DAY_SECONDS) * DAY_SECONDS;
  const dailyId = `${day}-${token}`;

  const [existingToken, existingDaily, existingProtocol] = await Promise.all([
    context.TokenStats.get(token),
    context.DailyTokenStats.get(dailyId),
    context.ProtocolStats.get(PROTOCOL_ID),
  ]);

  const depositVolume = delta.depositVolume ?? 0n;
  const withdrawalVolume = delta.withdrawalVolume ?? 0n;
  const finalizedDepositVolume = delta.finalizedDepositVolume ?? 0n;
  const finalizedWithdrawalVolume = delta.finalizedWithdrawalVolume ?? 0n;
  const depositsInitiated = delta.depositsInitiated ?? 0n;
  const depositsFinalized = delta.depositsFinalized ?? 0n;
  const withdrawalsInitiated = delta.withdrawalsInitiated ?? 0n;
  const withdrawalsFinalized = delta.withdrawalsFinalized ?? 0n;

  const tokenStats: TokenStats = existingToken ?? {
    id: token,
    assetType: transfer.assetType,
    totalDeposited: 0n,
    totalWithdrawalsInitiated: 0n,
    totalWithdrawalsFinalized: 0n,
    lockedAmount: 0n,
    depositsInitiated: 0n,
    depositsFinalized: 0n,
    withdrawalsInitiated: 0n,
    withdrawalsFinalized: 0n,
    lastUpdatedBlock: transfer.blockNumber,
    lastUpdatedTimestamp: transfer.timestamp,
  };

  context.TokenStats.set({
    ...tokenStats,
    totalDeposited: tokenStats.totalDeposited + depositVolume,
    totalWithdrawalsInitiated:
      tokenStats.totalWithdrawalsInitiated + withdrawalVolume,
    totalWithdrawalsFinalized:
      tokenStats.totalWithdrawalsFinalized + finalizedWithdrawalVolume,
    // Escrow is released only when the L1 withdrawal finalizes, not when the
    // user starts the seven-day L2 withdrawal process.
    lockedAmount:
      tokenStats.lockedAmount + depositVolume - finalizedWithdrawalVolume,
    depositsInitiated: tokenStats.depositsInitiated + depositsInitiated,
    depositsFinalized: tokenStats.depositsFinalized + depositsFinalized,
    withdrawalsInitiated:
      tokenStats.withdrawalsInitiated + withdrawalsInitiated,
    withdrawalsFinalized:
      tokenStats.withdrawalsFinalized + withdrawalsFinalized,
    lastUpdatedBlock: transfer.blockNumber,
    lastUpdatedTimestamp: transfer.timestamp,
  });

  const daily: DailyTokenStats = existingDaily ?? {
    id: dailyId,
    day,
    token,
    assetType: transfer.assetType,
    depositVolume: 0n,
    withdrawalVolume: 0n,
    finalizedDepositVolume: 0n,
    finalizedWithdrawalVolume: 0n,
    depositsInitiated: 0n,
    depositsFinalized: 0n,
    withdrawalsInitiated: 0n,
    withdrawalsFinalized: 0n,
  };

  context.DailyTokenStats.set({
    ...daily,
    depositVolume: daily.depositVolume + depositVolume,
    withdrawalVolume: daily.withdrawalVolume + withdrawalVolume,
    finalizedDepositVolume:
      daily.finalizedDepositVolume + finalizedDepositVolume,
    finalizedWithdrawalVolume:
      daily.finalizedWithdrawalVolume + finalizedWithdrawalVolume,
    depositsInitiated: daily.depositsInitiated + depositsInitiated,
    depositsFinalized: daily.depositsFinalized + depositsFinalized,
    withdrawalsInitiated: daily.withdrawalsInitiated + withdrawalsInitiated,
    withdrawalsFinalized: daily.withdrawalsFinalized + withdrawalsFinalized,
  });

  const protocol: ProtocolStats = existingProtocol ?? {
    id: PROTOCOL_ID,
    trackedTokens: 0n,
    depositsInitiated: 0n,
    depositsFinalized: 0n,
    withdrawalsInitiated: 0n,
    withdrawalsFinalized: 0n,
    lastUpdatedBlock: transfer.blockNumber,
    lastUpdatedTimestamp: transfer.timestamp,
  };

  context.ProtocolStats.set({
    ...protocol,
    trackedTokens: protocol.trackedTokens + (existingToken === undefined ? 1n : 0n),
    depositsInitiated: protocol.depositsInitiated + depositsInitiated,
    depositsFinalized: protocol.depositsFinalized + depositsFinalized,
    withdrawalsInitiated:
      protocol.withdrawalsInitiated + withdrawalsInitiated,
    withdrawalsFinalized:
      protocol.withdrawalsFinalized + withdrawalsFinalized,
    lastUpdatedBlock: transfer.blockNumber,
    lastUpdatedTimestamp: transfer.timestamp,
  });
}

indexer.onEvent(
  { contract: "L1TokenGateway", event: "DepositInitiated" },
  async ({ event, context }) => {
    const token = normalize(event.params.l1Token);
    await recordTransfer(
      context,
      {
        id: transferId(event.chainId, event.transaction.hash, event.logIndex),
        direction: "L1_TO_L2",
        phase: "INITIATED",
        assetType: "ERC20",
        token,
        from: normalize(event.params.from),
        to: normalize(event.params.to),
        amount: event.params.amount,
        messageId: event.params.sequenceNumber.toString(),
        transactionHash: event.transaction.hash,
        chainId: event.chainId,
        blockNumber: event.block.number,
        timestamp: event.block.timestamp,
        logIndex: event.logIndex,
        gateway: normalize(event.srcAddress),
      },
      { depositVolume: event.params.amount, depositsInitiated: 1n },
    );
  },
);

indexer.onEvent(
  { contract: "L2TokenGateway", event: "DepositFinalized" },
  async ({ event, context }) => {
    const token = normalize(event.params.l1Token);
    await recordTransfer(
      context,
      {
        id: transferId(event.chainId, event.transaction.hash, event.logIndex),
        direction: "L1_TO_L2",
        phase: "FINALIZED",
        assetType: "ERC20",
        token,
        from: normalize(event.params.from),
        to: normalize(event.params.to),
        amount: event.params.amount,
        messageId: undefined,
        transactionHash: event.transaction.hash,
        chainId: event.chainId,
        blockNumber: event.block.number,
        timestamp: event.block.timestamp,
        logIndex: event.logIndex,
        gateway: normalize(event.srcAddress),
      },
      { finalizedDepositVolume: event.params.amount, depositsFinalized: 1n },
    );
  },
);

indexer.onEvent(
  { contract: "L2TokenGateway", event: "WithdrawalInitiated" },
  async ({ event, context }) => {
    const token = normalize(event.params.l1Token);
    await recordTransfer(
      context,
      {
        id: transferId(event.chainId, event.transaction.hash, event.logIndex),
        direction: "L2_TO_L1",
        phase: "INITIATED",
        assetType: "ERC20",
        token,
        from: normalize(event.params.from),
        to: normalize(event.params.to),
        amount: event.params.amount,
        messageId: event.params.l2ToL1Id.toString(),
        transactionHash: event.transaction.hash,
        chainId: event.chainId,
        blockNumber: event.block.number,
        timestamp: event.block.timestamp,
        logIndex: event.logIndex,
        gateway: normalize(event.srcAddress),
      },
      { withdrawalVolume: event.params.amount, withdrawalsInitiated: 1n },
    );
  },
);

indexer.onEvent(
  { contract: "L1TokenGateway", event: "WithdrawalFinalized" },
  async ({ event, context }) => {
    const token = normalize(event.params.l1Token);
    await recordTransfer(
      context,
      {
        id: transferId(event.chainId, event.transaction.hash, event.logIndex),
        direction: "L2_TO_L1",
        phase: "FINALIZED",
        assetType: "ERC20",
        token,
        from: normalize(event.params.from),
        to: normalize(event.params.to),
        amount: event.params.amount,
        messageId: event.params.exitNum.toString(),
        transactionHash: event.transaction.hash,
        chainId: event.chainId,
        blockNumber: event.block.number,
        timestamp: event.block.timestamp,
        logIndex: event.logIndex,
        gateway: normalize(event.srcAddress),
      },
      {
        finalizedWithdrawalVolume: event.params.amount,
        withdrawalsFinalized: 1n,
      },
    );
  },
);

indexer.onEvent(
  { contract: "L1Bridge", event: "MessageDelivered" },
  async ({ event, context }) => {
    if (
      event.params.kind !== NATIVE_ETH_MESSAGE_KIND &&
      event.params.kind !== RETRYABLE_MESSAGE_KIND &&
      event.params.kind !== L1_FUNDED_MESSAGE_KIND
    ) {
      return;
    }

    const message: NativeDepositMessage = {
      id: event.params.messageIndex.toString(),
      messageKind: Number(event.params.kind),
      messageType:
        event.params.kind === NATIVE_ETH_MESSAGE_KIND
          ? "ETH_DEPOSIT"
          : event.params.kind === RETRYABLE_MESSAGE_KIND
            ? "RETRYABLE_TICKET"
            : "L1_FUNDED_TRANSACTION",
      // Inbox aliases every L1 sender before it enqueues the Bridge message.
      sender: undoL1ToL2Alias(event.params.sender),
      destination: undefined,
      amount: undefined,
      payloadHash: event.params.messageDataHash,
      transactionHash: event.transaction.hash,
      blockNumber: event.block.number,
      timestamp: Number(event.params.timestamp),
    };
    context.NativeDepositMessage.set(message);
  },
);

indexer.onEvent(
  { contract: "DelayedInbox", event: "InboxMessageDelivered" },
  async ({ event, context }) => {
    const messageId = event.params.messageNum.toString();
    const message = await context.NativeDepositMessage.get(messageId);
    if (message === undefined) return;

    const data = event.params.data.startsWith("0x")
      ? event.params.data.slice(2)
      : event.params.data;
    const decoded = decodeFundedMessage(BigInt(message.messageKind), data);
    if (decoded === undefined) return;

    const { destination, amount, messageType } = decoded;
    context.NativeDepositMessage.set({
      ...message,
      destination,
      amount,
      messageType,
    });
    if (amount === 0n) return;

    await recordTransfer(
      context,
      {
        id: transferId(event.chainId, event.transaction.hash, event.logIndex),
        direction: "L1_TO_L2",
        phase: "INITIATED",
        assetType: "NATIVE",
        token: ETH_TOKEN,
        from: message.sender,
        to: destination,
        amount,
        messageId,
        transactionHash: event.transaction.hash,
        chainId: event.chainId,
        blockNumber: event.block.number,
        timestamp: event.block.timestamp,
        logIndex: event.logIndex,
        gateway: normalize(event.srcAddress),
      },
      { depositVolume: amount, depositsInitiated: 1n },
    );
  },
);

indexer.onEvent(
  { contract: "ArbSys", event: "L2ToL1Tx" },
  async ({ event, context }) => {
    if (event.params.callvalue === 0n) return;

    await recordTransfer(
      context,
      {
        id: transferId(event.chainId, event.transaction.hash, event.logIndex),
        direction: "L2_TO_L1",
        phase: "INITIATED",
        assetType: "NATIVE",
        token: ETH_TOKEN,
        from: normalize(event.params.caller),
        to: normalize(event.params.destination),
        amount: event.params.callvalue,
        messageId: event.params.hash.toString(),
        transactionHash: event.transaction.hash,
        chainId: event.chainId,
        blockNumber: event.block.number,
        timestamp: event.block.timestamp,
        logIndex: event.logIndex,
        gateway: normalize(event.srcAddress),
      },
      { withdrawalVolume: event.params.callvalue, withdrawalsInitiated: 1n },
    );
  },
);

indexer.onEvent(
  { contract: "L1Bridge", event: "BridgeCallTriggered" },
  async ({ event, context }) => {
    // WETH releases ETH to the WETH gateway before wrapping it. The gateway's
    // WithdrawalFinalized event accounts for that flow, so skip it here.
    if (
      event.params.value === 0n ||
      normalize(event.params.to) === L1_WETH_GATEWAY
    ) {
      return;
    }

    await recordTransfer(
      context,
      {
        id: transferId(event.chainId, event.transaction.hash, event.logIndex),
        direction: "L2_TO_L1",
        phase: "FINALIZED",
        assetType: "NATIVE",
        token: ETH_TOKEN,
        from: normalize(event.params.outbox),
        to: normalize(event.params.to),
        amount: event.params.value,
        messageId: undefined,
        transactionHash: event.transaction.hash,
        chainId: event.chainId,
        blockNumber: event.block.number,
        timestamp: event.block.timestamp,
        logIndex: event.logIndex,
        gateway: normalize(event.srcAddress),
      },
      {
        finalizedWithdrawalVolume: event.params.value,
        withdrawalsFinalized: 1n,
      },
    );
  },
);
