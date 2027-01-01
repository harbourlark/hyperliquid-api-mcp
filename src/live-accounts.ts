import {
  WebsocketClient,
  type DefaultLogger,
  type FrontendOpenOrder,
  type OpenOrder,
  type PerpAccountSummaryResponse,
  type PerpPosition,
  type RestClient,
  type SpotBalance,
  type UserFill,
  type UserFundingsEvent,
  type WebsocketMessageEvent,
  type WebsocketSubscription
} from "@siebly/hyperliquid-api";
import type { LiveSocket } from "./live-markets.js";
import { formatError, type ResolvedCoin } from "./symbols.js";

export const ACCOUNT_CHANNELS = [
  "positions", "fills", "orders", "spot", "funding", "ledger", "twaps"
] as const;
export type AccountChannel = typeof ACCOUNT_CHANNELS[number];

export interface LiveAccountOptions {
  durationSeconds: number;
  channels: readonly AccountChannel[];
  coins?: readonly string[];
  dexs?: readonly string[];
  limit: number;
  stopOnActivity?: boolean;
  includeInitialData?: boolean;
}

type AccountClient = Pick<RestClient, "getUserRole">;
type Funding = UserFundingsEvent["fundings"][number];
type Twap = { twapId: number; dex: string; coin: string; side: "buy" | "sell"; size: number; executedSize: number; executedNotional: number };

interface TimelineEvent {
  receivedAt: string;
  time: number;
  user: string;
  channel: AccountChannel;
  type: string;
  coin: string | null;
  details: Record<string, unknown>;
}

const silentLogger: DefaultLogger = { trace: () => {}, info: () => {}, error: () => {} };
const MAX_RECORDS = 100000;

function num(value: string | number | null | undefined): number | null {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function round(value: number): number {
  return Number(value.toPrecision(12));
}

function difference(first: string | number | null | undefined, last: string | number | null | undefined): number | null {
  const a = num(first);
  const b = num(last);
  return a === null || b === null ? null : round(b - a);
}

function side(value: "A" | "B"): "buy" | "sell" {
  return value === "B" ? "buy" : "sell";
}

function dexName(dex: string): string {
  return dex === "" ? "default" : dex;
}

function marketDex(coin: string): string {
  const index = coin.indexOf(":");
  return index < 0 ? "default" : coin.slice(0, index);
}

const LEDGER_FIELDS = new Set([
  "type", "toPerp", "usdc", "destination", "user", "accountValue", "leverageType",
  "liquidatedNtlPos", "liquidatedPositions", "amount", "token", "usdcValue", "vault",
  "basis", "closingCost", "netWithdrawnUsd", "requestedUsd", "sourceDex",
  "destinationDex", "isDeposit", "interestAmount", "operation", "dex"
]);

function clean(delta: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(delta).filter(([key]) => LEDGER_FIELDS.has(key)));
}

class History<T> {
  count = 0;
  snapshotCount = 0;
  snapshotConfigured = false;
  duplicates = 0;
  initial: T[] = [];
  recent: T[] = [];
  readonly seen = new Set<string>();

  constructor(readonly limit: number) {}

  remember(key: string): boolean {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }

  storeInitial(item: T): void {
    this.snapshotCount++;
    this.initial.push(item);
    if (this.initial.length > this.limit) this.initial.shift();
  }

  storeLive(item: T): void {
    this.count++;
    this.recent.push(item);
    if (this.recent.length > this.limit) this.recent.shift();
  }

  result(includeInitial: boolean) {
    return {
      count: this.count,
      duplicatesIgnored: this.duplicates,
      initialSnapshot: {
        count: this.snapshotCount,
        includedInStatistics: false,
        ...(includeInitial ? { items: this.initial } : {})
      },
      recent: this.recent,
      truncated: this.count > this.recent.length
    };
  }
}

interface Fill {
  time: number;
  coin: string;
  side: "buy" | "sell";
  price: number;
  size: number;
  notional: number;
  direction: string;
  closedPnl: number;
  execution: "maker" | "taker";
  orderId: number;
  tradeId: number;
  hash: string;
  liquidation: boolean;
}

interface Order {
  orderId: number;
  clientOrderId: string | null;
  coin: string;
  side: "buy" | "sell";
  price: number;
  remainingSize: number;
  originalSize: number | null;
  timestamp: number;
  reduceOnly: boolean;
  isTrigger: boolean;
}

interface OrderUpdate {
  time: number;
  status: string;
  order: Order;
}

function orderView(order: OpenOrder | FrontendOpenOrder): Order {
  return {
    orderId: order.oid,
    clientOrderId: order.cloid ?? null,
    coin: order.coin,
    side: side(order.side),
    price: Number(order.limitPx),
    remainingSize: Number(order.sz),
    originalSize: num(order.origSz),
    timestamp: order.timestamp,
    reduceOnly: order.reduceOnly === true,
    isTrigger: order.isTrigger === true
  };
}

function positionView(p: PerpPosition) {
  return {
    coin: p.coin,
    size: Number(p.szi),
    side: Number(p.szi) > 0 ? "long" : Number(p.szi) < 0 ? "short" : "flat",
    entryPrice: num(p.entryPx),
    liquidationPrice: num(p.liquidationPx),
    positionValue: num(p.positionValue),
    marginUsed: num(p.marginUsed),
    unrealizedPnl: num(p.unrealizedPnl),
    leverage: p.leverage.value,
    marginMode: p.leverage.type
  };
}

interface FillTotals {
  fills: number;
  buySize: number;
  sellSize: number;
  buyNotional: number;
  sellNotional: number;
  closedPnl: number;
}

interface FundingTotals {
  payments: number;
  total: number;
}

function spotView(balance: SpotBalance | undefined, coin: string) {
  const total = Number(balance?.total ?? 0);
  const hold = Number(balance?.hold ?? 0);
  return { coin, total, hold, available: round(total - hold) };
}

class AccountCapture {
  readonly counts = Object.fromEntries(ACCOUNT_CHANNELS.map(c => [c, 0])) as Record<AccountChannel, number>;
  readonly fills: History<Fill>;
  readonly orders: History<OrderUpdate>;
  readonly funding: History<Funding>;
  readonly ledger: History<{ time: number; hash: string; type: string; delta: unknown }>;
  readonly positionChanges: History<{ time: number; dex: string; coin: string; change: string; previousSize: number; size: number }>;
  readonly twapChanges: History<{ time: number; dex: string; twapId: number; coin: string; change: string; executedSize: number }>;
  readonly fillTotals = new Map<string, FillTotals>();
  readonly fundingTotals = new Map<string, FundingTotals>();
  readonly initialDex = new Map<string, PerpAccountSummaryResponse>();
  readonly latestDex = new Map<string, PerpAccountSummaryResponse>();
  readonly initialSpot = new Map<string, { balance: SpotBalance[] }>();
  latestSpot: SpotBalance[] | null = null;
  readonly initialOrders = new Map<string, Map<number, Order>>();
  readonly openOrders = new Map<string, Map<number, Order>>();
  readonly twaps = new Map<string, Map<number, Twap>>();

  constructor(readonly user: string, readonly requested: string[], readonly limit: number) {
    this.fills = new History(limit);
    this.orders = new History(limit);
    this.funding = new History(limit);
    this.ledger = new History(limit);
    this.positionChanges = new History(limit);
    this.twapChanges = new History(limit);
  }

  get records(): number {
    return this.fills.seen.size + this.orders.seen.size + this.funding.seen.size +
      this.ledger.seen.size;
  }
}

async function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) throw new Error("Live account capture was cancelled.");
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error("Live account capture was cancelled."));
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort)).catch(() => {});
  });
}

let activeCaptures = 0;
const openSockets = new Set<LiveSocket>();
let registeredShutdown = false;

/** Captures public account streams for a bounded period and closes the WebSocket afterwards. */
export async function watchLiveAccounts(
  users: readonly string[],
  client: AccountClient,
  resolve: (coin: string) => Promise<ResolvedCoin>,
  canonicalDex: (dex: string) => Promise<string>,
  options: LiveAccountOptions,
  settings: { testnet?: boolean; signal?: AbortSignal; createSocket?: () => LiveSocket } = {}
) {
  const signal = settings.signal;
  if (signal?.aborted) throw new Error("Live account capture was cancelled.");
  if (activeCaptures >= 2) throw new Error("Two live account captures are already running. Retry when one finishes.");
  activeCaptures++;
  let socket: LiveSocket | undefined;
  let closed = false;
  const close = () => {
    if (socket && !closed) {
      closed = true;
      socket.removeAllListeners();
      socket.closeAll();
    }
  };

  try {
    const channels = [...new Set(options.channels)];
    const selected = new Set(channels);
    const warnings: string[] = [];
    const warn = (message: string) => {
      if (warnings.length < 20 && !warnings.includes(message)) warnings.push(message);
    };

    const [roles, resolvedCoins, resolvedDexs] = await abortable(Promise.all([
      Promise.allSettled(users.map(async user => {
        const address = user.toLowerCase();
        const role = await client.getUserRole({ user: address });
        return { address, role };
      })),
      Promise.all((options.coins ?? []).map(resolve)),
      Promise.all((options.dexs ?? []).map(dex =>
        dex.trim().toLowerCase() === "default" ? Promise.resolve("default") : canonicalDex(dex.trim())
      ))
    ]), signal);

    const accounts = new Map<string, AccountCapture>();
    const failedAccounts: { user: string; error: string }[] = [];
    roles.forEach((result, index) => {
      const requested = users[index]!;
      if (result.status === "rejected") {
        failedAccounts.push({ user: requested, error: formatError(result.reason) });
        return;
      }
      const { address, role } = result.value;
      const user = role.role === "agent" ? role.data.user.toLowerCase() : address;
      if (role.role === "missing") warn(address + ": Hyperliquid has not reported an account for this address.");
      const existing = accounts.get(user);
      if (existing) existing.requested.push(address);
      else accounts.set(user, new AccountCapture(user, [address], options.limit));
    });
    if (!accounts.size) {
      throw new Error(failedAccounts.map(f => f.user + ": " + f.error).join("; ") || "No accounts were provided.");
    }

    const coins = new Set(resolvedCoins.map(c => c.coin));
    const dexs = new Set(resolvedDexs);
    const orderDexs = dexs.size ? [...dexs] : ["default"];
    const dexAllowed = (dex: string) => !dexs.size || dexs.has(dexName(dex));
    const coinAllowed = (coin: string) => !options.coins?.length || coins.has(coin);
    const matches = (coin: string) => coinAllowed(coin) && dexAllowed(marketDex(coin));
    const accountWide = !dexs.size || dexs.has("default");

    const subscriptions: WebsocketSubscription[] = [];
    for (const user of accounts.keys()) {
      if (selected.has("positions")) subscriptions.push({ type: "allDexsClearinghouseState", user });
      if (selected.has("fills")) subscriptions.push({ type: "userFills", user });
      if (selected.has("orders")) {
        subscriptions.push({ type: "userHistoricalOrders", user });
        for (const dex of orderDexs) {
          subscriptions.push(dex === "default"
            ? { type: "openOrders", user }
            : { type: "openOrders", user, dex });
        }
      }
      if (selected.has("spot") && accountWide) subscriptions.push({ type: "spotState", user });
      if (selected.has("funding")) subscriptions.push({ type: "userFundings", user });
      if (selected.has("twaps")) {
        for (const dex of orderDexs) {
          subscriptions.push(dex === "default"
            ? { type: "twapStates", user }
            : { type: "twapStates", user, dex });
        }
      }
      if (selected.has("ledger") && accountWide) subscriptions.push({ type: "userNonFundingLedgerUpdates", user });
    }
    if (!subscriptions.length) throw new Error("The selected channels are account-wide and require the default DEX. Remove the DEX filter or select other channels.");
    if (!accountWide && (selected.has("spot") || selected.has("ledger"))) {
      warn("Spot balances and ledger entries are omitted because the DEX filter excludes the default DEX.");
    }

    const ws = settings.createSocket ? settings.createSocket() : new WebsocketClient({
      testnet: settings.testnet === true,
      autoReconnect: true,
      connectionTimeout: Math.min(10, options.durationSeconds) * 1000
    }, silentLogger);
    socket = ws;
    openSockets.add(ws);
    if (!registeredShutdown) {
      registeredShutdown = true;
      process.once("exit", () => {
        for (const open of openSockets) open.closeAll();
      });
    }

    const startedAt = Date.now();
    const timeline: TimelineEvent[] = [];
    const timelineLimit = Math.min(100, options.limit * 2);
    let timelineCount = 0;
    let reconnects = 0;
    let capped = false;
    let stoppedEarly = false;
    let closedEarly = false;

    await new Promise<void>((resolveDone, rejectDone) => {
      let finished = false;
      const finish = (error?: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (error) rejectDone(error);
        else resolveDone();
      };
      const abort = () => finish(new Error("Live account capture was cancelled."));
      const timer = setTimeout(() => finish(), options.durationSeconds * 1000);
      signal?.addEventListener("abort", abort, { once: true });

      const activity = (
        account: AccountCapture,
        channel: AccountChannel,
        type: string,
        coin: string | null,
        time: number,
        details: Record<string, unknown>
      ) => {
        timelineCount++;
        timeline.push({
          receivedAt: new Date().toISOString(),
          time,
          user: account.user,
          channel,
          type,
          coin,
          details
        });
        if (timeline.length > timelineLimit) timeline.shift();
      };

      function history<T>(
        h: History<T>,
        snapshot: boolean,
        entries: readonly T[],
        key: (entry: T) => string,
        time: (entry: T) => number,
        onLive: (entry: T) => void
      ) {
        const firstSnapshot = snapshot && !h.snapshotConfigured;
        const ordered = snapshot ? [...entries].sort((a, b) => time(a) - time(b)) : entries;
        for (const entry of ordered) {
          const k = key(entry);
          if (firstSnapshot) {
            if (h.remember(k)) h.storeInitial(entry);
            continue;
          }
          if (!h.remember(k)) {
            if (!snapshot) h.duplicates++;
            continue;
          }
          // A reconnect sends another snapshot. Recover only records from this capture.
          if (snapshot && time(entry) < startedAt) continue;
          h.storeLive(entry);
          onLive(entry);
        }
        h.snapshotConfigured = true;
      }

      const accountFor = (user: string, channel: AccountChannel): AccountCapture | undefined => {
        if (!selected.has(channel)) return undefined;
        const account = accounts.get(user.toLowerCase());
        if (account) account.counts[channel]++;
        return account;
      };

      ws.on("message", (event: WebsocketMessageEvent) => {
        if (finished) return;
        const before = timelineCount;
        try {
          switch (event.channel) {
            case "allDexsClearinghouseState": {
              const account = accountFor(event.data.user, "positions");
              if (!account) break;
              for (const [rawDex, state] of event.data.clearinghouseStates) {
                if (!state || !dexAllowed(rawDex)) continue;
                const dex = dexName(rawDex);
                const previous = account.latestDex.get(dex);
                if (previous && state.time < previous.time) continue;
                if (!previous) account.initialDex.set(dex, state);
                else {
                  const oldPositions = new Map(previous.assetPositions.map(p => [p.position.coin, Number(p.position.szi)]));
                  const newPositions = new Map(state.assetPositions.map(p => [p.position.coin, Number(p.position.szi)]));
                  for (const coin of new Set([...oldPositions.keys(), ...newPositions.keys()])) {
                    if (!coinAllowed(coin)) continue;
                    const oldSize = oldPositions.get(coin) ?? 0;
                    const size = newPositions.get(coin) ?? 0;
                    if (oldSize === size) continue;
                    const change = oldSize === 0 ? "opened"
                      : size === 0 ? "closed"
                      : Math.sign(oldSize) !== Math.sign(size) ? "reversed"
                      : Math.abs(size) > Math.abs(oldSize) ? "increased" : "reduced";
                    const item = { time: state.time, dex, coin, change, previousSize: oldSize, size };
                    account.positionChanges.storeLive(item);
                    activity(account, "positions", change, coin, state.time, { dex, previousSize: oldSize, size });
                  }
                }
                account.latestDex.set(dex, state);
              }
              break;
            }
            case "userFills": {
              const account = accountFor(event.data.user, "fills");
              if (!account) break;
              const entries: Fill[] = event.data.fills.filter((f: UserFill) => matches(f.coin)).map(f => ({
                time: f.time,
                coin: f.coin,
                side: side(f.side),
                price: Number(f.px),
                size: Number(f.sz),
                notional: round(Number(f.px) * Number(f.sz)),
                direction: f.dir,
                closedPnl: Number(f.closedPnl),
                execution: f.crossed ? "taker" : "maker",
                orderId: f.oid,
                tradeId: f.tid,
                hash: f.hash,
                liquidation: f.liquidation !== undefined && f.liquidation !== null || /liquidation/i.test(f.dir)
              }));
              history(account.fills, event.data.isSnapshot === true, entries,
                f => [f.coin, f.time, f.tradeId, f.orderId].join(":"), f => f.time, f => {
                  const total = account.fillTotals.get(f.coin) ?? {
                    fills: 0, buySize: 0, sellSize: 0, buyNotional: 0, sellNotional: 0, closedPnl: 0
                  };
                  total.fills++;
                  if (f.side === "buy") {
                    total.buySize += f.size;
                    total.buyNotional += f.notional;
                  } else {
                    total.sellSize += f.size;
                    total.sellNotional += f.notional;
                  }
                  total.closedPnl += f.closedPnl;
                  account.fillTotals.set(f.coin, total);
                  activity(account, "fills", f.liquidation ? "liquidation fill" : "fill", f.coin, f.time, {
                    side: f.side, price: f.price, size: f.size, orderId: f.orderId
                  });
                });
              break;
            }
            case "openOrders": {
              const account = accountFor(event.data.user, "orders");
              if (!account || !dexAllowed(event.data.dex)) break;
              const dex = dexName(event.data.dex);
              const orders = new Map(event.data.orders.filter(o => matches(o.coin)).map(o => [o.oid, orderView(o)]));
              if (!account.initialOrders.has(dex)) account.initialOrders.set(dex, orders);
              account.openOrders.set(dex, orders);
              break;
            }
            case "userHistoricalOrders": {
              const account = accountFor(event.data.user, "orders");
              if (!account) break;
              const entries: OrderUpdate[] = event.data.orderHistory
                .filter(o => matches(o.order.coin))
                .map(o => ({ time: o.statusTimestamp, status: String(o.status), order: orderView(o.order) }));
              history(account.orders, event.data.isSnapshot === true, entries,
                o => [o.order.orderId, o.status, o.time, o.order.remainingSize].join(":"),
                o => o.time, o => {
                  activity(account, "orders", o.status, o.order.coin, o.time, {
                    orderId: o.order.orderId,
                    side: o.order.side,
                    price: o.order.price,
                    remainingSize: o.order.remainingSize
                  });
                });
              break;
            }
            case "spotState": {
              const account = accountFor(event.data.user, "spot");
              if (!account) break;
              const balances = event.data.spotState.balances;
              const previous = account.latestSpot;
              if (previous === null) account.initialSpot.set("initial", { balance: balances });
              else {
                const oldBalances = new Map(previous.map(b => [b.coin, b]));
                const newBalances = new Map(balances.map(b => [b.coin, b]));
                for (const coin of new Set([...oldBalances.keys(), ...newBalances.keys()])) {
                  const old = spotView(oldBalances.get(coin), coin);
                  const current = spotView(newBalances.get(coin), coin);
                  if (old.total !== current.total) {
                    activity(account, "spot", "balance changed", coin, Date.now(), {
                      previousTotal: old.total, total: current.total
                    });
                  }
                }
              }
              account.latestSpot = balances;
              break;
            }
            case "userFundings": {
              const account = accountFor(event.data.user, "funding");
              if (!account) break;
              history(account.funding, event.data.isSnapshot === true,
                event.data.fundings.filter(f => matches(f.coin)),
                f => f.coin + ":" + f.time, f => f.time, f => {
                  const dex = marketDex(f.coin);
                  const total = account.fundingTotals.get(dex) ?? { payments: 0, total: 0 };
                  total.payments++;
                  total.total += Number(f.usdc);
                  account.fundingTotals.set(dex, total);
                  activity(account, "funding", "funding payment", f.coin, f.time, {
                    amount: Number(f.usdc), fundingRate: Number(f.fundingRate)
                  });
                });
              break;
            }
            case "userNonFundingLedgerUpdates": {
              const account = accountFor(event.data.user, "ledger");
              if (!account) break;
              const entries = event.data.nonFundingLedgerUpdates
                .filter(entry => {
                  if (entry.delta.type !== "liquidation" || (!options.coins?.length && !dexs.size)) return true;
                  return entry.delta.liquidatedPositions.some(p => matches(p.coin));
                })
                .map(entry => ({
                  time: entry.time,
                  hash: entry.hash,
                  type: entry.delta.type,
                  delta: clean(entry.delta)
                }));
              history(account.ledger, event.data.isSnapshot === true, entries,
                entry => JSON.stringify(entry), entry => entry.time, entry => {
                  activity(account, "ledger", entry.type, null, entry.time, { hash: entry.hash, delta: entry.delta });
                });
              break;
            }
            case "twapStates": {
              const account = accountFor(event.data.user, "twaps");
              if (!account || !dexAllowed(event.data.dex)) break;
              const dex = dexName(event.data.dex);
              const previous = account.twaps.get(dex);
              const current = new Map<number, Twap>(event.data.states
                .filter(([, state]) => matches(state.coin))
                .map(([twapId, state]) => [twapId, {
                  twapId, dex, coin: state.coin, side: side(state.side),
                  size: Number(state.sz),
                  executedSize: Number(state.executedSz),
                  executedNotional: Number(state.executedNtl)
                }]));
              if (previous) {
                for (const id of new Set([...previous.keys(), ...current.keys()])) {
                  const old = previous.get(id);
                  const next = current.get(id);
                  if (old && next && old.executedSize === next.executedSize && old.size === next.size) continue;
                  const item = (next ?? old)!;
                  const change = !old ? "started" : !next ? "ended" : "updated";
                  const time = Date.now();
                  account.twapChanges.storeLive({ time, dex, twapId: id, coin: item.coin, change, executedSize: item.executedSize });
                  activity(account, "twaps", change, item.coin, time, { dex, twapId: id, executedSize: item.executedSize });
                }
              }
              account.twaps.set(dex, current);
              break;
            }
          }
        } catch (error) {
          warn("Could not process a WebSocket message: " + formatError(error));
        }
        if ([...accounts.values()].reduce((sum, a) => sum + a.records, 0) >= MAX_RECORDS) {
          capped = true;
          finish();
        } else if (options.stopOnActivity && timelineCount > before) {
          stoppedEarly = true;
          finish();
        }
      });

      ws.on("exception", event => {
        const detail = event.event ?? event.data;
        warn(detail === undefined ? "WebSocket error" : formatError(detail));
      });
      ws.on("reconnecting", () => { reconnects++; });
      ws.on("close", () => {
        if (!finished) {
          closedEarly = true;
          finish();
        }
      });
      Promise.resolve().then(() => {
        if (!finished) return ws.subscribe(subscriptions);
        return undefined;
      }).catch(error => {
        warn("WebSocket subscription failed: " + formatError(error));
      });
    });

    const endedAt = Date.now();
    close();
    const received = [...accounts.values()].reduce(
      (sum, a) => sum + Object.values(a.counts).reduce((x, y) => x + y, 0), 0
    );
    if (received === 0) {
      throw new Error(["No WebSocket account data arrived during the capture.", ...warnings].join(" "));
    }
    if (reconnects) warn("The WebSocket connection was interrupted; some account data may be missing.");
    if (closedEarly) warn("The WebSocket connection closed before the capture duration ended.");

    const includeInitial = options.includeInitialData === true;
    const limited = <T>(items: T[]) => ({ count: items.length, items: items.slice(0, options.limit), truncated: items.length > options.limit });

    return {
      transport: "websocket",
      startedAt: new Date(startedAt).toISOString(),
      endedAt: new Date(endedAt).toISOString(),
      durationSeconds: round((endedAt - startedAt) / 1000),
      connectionClosed: true,
      reconnects,
      stoppedOnActivity: stoppedEarly,
      stoppedAtRecordLimit: capped,
      filters: {
        coins: [...coins],
        dexs: [...dexs],
        openOrderAndTwapDexs: orderDexs
      },
      accounts: [...accounts.values()].map(account => {
        const positions = [...account.latestDex].flatMap(([dex, last]) => {
          const first = account.initialDex.get(dex)!;
          const firstPositions = new Map(first.assetPositions.filter(p => coinAllowed(p.position.coin)).map(p => [p.position.coin, p.position]));
          const lastPositions = new Map(last.assetPositions.filter(p => coinAllowed(p.position.coin)).map(p => [p.position.coin, p.position]));
          const netChanges = [...new Set([...firstPositions.keys(), ...lastPositions.keys()])].flatMap(coin => {
            const initialSize = Number(firstPositions.get(coin)?.szi ?? 0);
            const currentSize = Number(lastPositions.get(coin)?.szi ?? 0);
            return initialSize === currentSize ? [] : [{ coin, initialSize, currentSize, change: round(currentSize - initialSize) }];
          });
          const current = [...lastPositions.values()].map(positionView)
            .sort((a, b) => Math.abs(b.positionValue ?? 0) - Math.abs(a.positionValue ?? 0));
          if (!current.length && !netChanges.length && Number(last.marginSummary.accountValue) === 0 &&
              Number(first.marginSummary.accountValue) === 0 && Number(last.marginSummary.totalNtlPos) === 0) return [];
          return [{
            dex,
            firstTime: first.time,
            lastTime: last.time,
            accountValue: num(last.marginSummary.accountValue),
            accountValueChange: difference(first.marginSummary.accountValue, last.marginSummary.accountValue),
            marginUsed: num(last.marginSummary.totalMarginUsed),
            maintenanceMarginUsed: num(last.crossMaintenanceMarginUsed),
            withdrawable: num(last.withdrawable),
            current: limited(current),
            netChanges: limited(netChanges)
          }];
        });

        const initialSpot = new Map((account.initialSpot.get("initial")?.balance ?? []).map(b => [b.coin, b]));
        const lastSpot = new Map((account.latestSpot ?? []).map(b => [b.coin, b]));
        const spotChanges = [...new Set([...initialSpot.keys(), ...lastSpot.keys()])].flatMap(coin => {
          const first = spotView(initialSpot.get(coin), coin);
          const last = spotView(lastSpot.get(coin), coin);
          if (first.total === last.total && first.hold === last.hold) return [];
          return [{ coin, initialTotal: first.total, currentTotal: last.total, totalChange: round(last.total - first.total), initialHold: first.hold, currentHold: last.hold }];
        });

        const currentOrders = [...account.openOrders.values()].flatMap(m => [...m.values()])
          .sort((a, b) => b.timestamp - a.timestamp);
        const initialOrderIds = new Set([...account.initialOrders.values()].flatMap(m => [...m.keys()]));
        const currentOrderIds = new Set(currentOrders.map(o => o.orderId));
        const initialOrders = [...account.initialOrders.values()].flatMap(m => [...m.values()]);

        return {
          user: account.user,
          requestedAddresses: account.requested,
          messages: Object.fromEntries(channels.map(c => [c, account.counts[c]])),
          channelsWithoutData: channels.filter(c => account.counts[c] === 0),
          ...(selected.has("positions") ? {
            positions: account.counts.positions ? {
              dexs: positions,
              changes: { count: account.positionChanges.count, recent: account.positionChanges.recent, truncated: account.positionChanges.count > account.positionChanges.recent.length }
            } : null
          } : {}),
          ...(selected.has("fills") ? {
            fills: {
              ...account.fills.result(includeInitial),
              byMarket: [...account.fillTotals].map(([coin, t]) => ({
                coin,
                fills: t.fills,
                buySize: round(t.buySize),
                sellSize: round(t.sellSize),
                netSize: round(t.buySize - t.sellSize),
                buyNotional: round(t.buyNotional),
                sellNotional: round(t.sellNotional),
                vwap: t.buySize + t.sellSize > 0 ? round((t.buyNotional + t.sellNotional) / (t.buySize + t.sellSize)) : null,
                closedPnl: round(t.closedPnl)
              }))
            }
          } : {}),
          ...(selected.has("orders") ? {
            orders: {
              ...account.orders.result(includeInitial),
              open: limited(currentOrders),
              dexsWithoutOpenOrderData: orderDexs.filter(dex => !account.openOrders.has(dex)),
              newlyOpen: limited(currentOrders.filter(o => !initialOrderIds.has(o.orderId))),
              noLongerOpen: limited(initialOrders.filter(o => !currentOrderIds.has(o.orderId)))
            }
          } : {}),
          ...(selected.has("spot") && accountWide ? {
            spot: account.latestSpot === null ? null : {
              current: limited(account.latestSpot.map(b => spotView(b, b.coin))),
              changes: limited(spotChanges)
            }
          } : {}),
          ...(selected.has("funding") ? {
            funding: {
              ...account.funding.result(includeInitial),
              byDex: [...account.fundingTotals].map(([dex, t]) => ({ dex, payments: t.payments, total: round(t.total) }))
            }
          } : {}),
          ...(selected.has("ledger") && accountWide ? { ledger: account.ledger.result(includeInitial) } : {}),
          ...(selected.has("twaps") ? {
            twaps: {
              active: limited([...account.twaps.values()].flatMap(m => [...m.values()])),
              dexsWithoutData: orderDexs.filter(dex => !account.twaps.has(dex)),
              changes: { count: account.twapChanges.count, recent: account.twapChanges.recent, truncated: account.twapChanges.count > account.twapChanges.recent.length }
            }
          } : {})
        };
      }),
      timeline: {
        count: timelineCount,
        events: timeline,
        truncated: timelineCount > timeline.length
      },
      ...(failedAccounts.length ? { failedAccounts } : {}),
      ...(warnings.length ? { warnings } : {})
    };
  } finally {
    if (socket) {
      close();
      openSockets.delete(socket);
    }
    activeCaptures--;
  }
}
