import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { PerpAccountSummaryResponse, UserFill, UserRoleResponse, WebsocketSubscription } from "@siebly/hyperliquid-api";
import { ACCOUNT_CHANNELS, watchLiveAccounts, type LiveAccountOptions } from "./live-accounts.js";
import type { LiveSocket } from "./live-markets.js";
import type { ResolvedCoin } from "./symbols.js";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const AGENT = "0x3333333333333333333333333333333333333333";
const BAD = "0x4444444444444444444444444444444444444444";

const client = {
  async getUserRole(params?: { user?: string }): Promise<UserRoleResponse> {
    if (params?.user === BAD) throw new Error("Account lookup failed");
    if (params?.user === AGENT) return { role: "agent", data: { user: A } };
    return { role: "user" };
  }
};

async function resolve(coin: string): Promise<ResolvedCoin> {
  if (coin === "bad") throw new Error("Unknown market");
  if (coin === "HYPE/USDC") return { coin: "@107", kind: "spot", isDelisted: false };
  return { coin, kind: coin.includes(":") ? "hip3" : "perp", isDelisted: false };
}

async function canonicalDex(dex: string): Promise<string> {
  if (dex.toLowerCase() === "xyz") return "xyz";
  throw new Error("Unknown DEX");
}

const options: LiveAccountOptions = { durationSeconds: 1, channels: ACCOUNT_CHANNELS, limit: 5 };

class FakeSocket extends EventEmitter {
  subscriptions: readonly WebsocketSubscription[] = [];
  closes = 0;
  constructor(readonly start: (socket: FakeSocket) => void = () => {}) { super(); }
  async subscribe(subscriptions: readonly WebsocketSubscription[]) {
    this.subscriptions = subscriptions;
    this.start(this);
  }
  send(channel: string, data: unknown) {
    this.emit("message", { channel, data, wsKey: "public" });
  }
  closeAll() { this.closes++; }
  asSocket(): LiveSocket { return this as unknown as LiveSocket; }
}

function state(time: number, btc: number | null): PerpAccountSummaryResponse {
  const margin = { accountValue: String(1000 + (btc ?? 0)), totalMarginUsed: "100", totalNtlPos: "200", totalRawUsd: "1000" };
  return {
    time,
    marginSummary: margin,
    crossMarginSummary: margin,
    crossMaintenanceMarginUsed: "20",
    withdrawable: "900",
    assetPositions: btc === null ? [] : [{
      type: "oneWay",
      position: {
        coin: "BTC",
        cumFunding: { allTime: "0", sinceChange: "0", sinceOpen: "0" },
        entryPx: "100",
        leverage: { type: "cross", value: 2 },
        liquidationPx: "50",
        marginUsed: "100",
        maxLeverage: 20,
        positionValue: String(Math.abs(btc) * 100),
        returnOnEquity: "0",
        szi: String(btc),
        unrealizedPnl: "0"
      }
    }]
  };
}

function fill(tid: number, coin: string, side: "A" | "B", px: string, sz: string, time = Date.now()): UserFill {
  return {
    closedPnl: side === "A" ? "5" : "0",
    coin, crossed: side === "B", dir: side === "B" ? "Open Long" : "Close Long",
    fee: "1", feeToken: "USDC", hash: "0x" + tid, oid: tid, px,
    side, startPosition: "0", sz, time, tid
  };
}

function order(oid: number, coin = "BTC") {
  return { coin, limitPx: "100", oid, sz: "1", origSz: "1", side: "B" as const, timestamp: 1 };
}

test("separates initial account snapshots from live changes across accounts and DEXs", async () => {
  const socket = new FakeSocket(ws => {
    const t = Date.now();
    const old = fill(1, "BTC", "B", "90", "1", t - 10000);
    const buy = fill(2, "BTC", "B", "100", "2", t + 1);
    const sell = fill(3, "BTC", "A", "110", "1", t + 2);
    ws.send("allDexsClearinghouseState", { user: A, clearinghouseStates: [["", state(t, 1)], ["xyz", state(t, null)]] });
    ws.send("userFills", { user: A, isSnapshot: true, fills: [old] });
    ws.send("spotState", { user: A, spotState: { balances: [{ coin: "USDC", token: 0, total: "100", hold: "10", entryNtl: "0" }] } });
    ws.send("openOrders", { user: A, dex: "", orders: [order(10)] });
    ws.send("userHistoricalOrders", { user: A, isSnapshot: true, orderHistory: [{ order: order(10), status: "open", statusTimestamp: t - 1000 }] });

    ws.send("allDexsClearinghouseState", { user: A, clearinghouseStates: [["", state(t + 1, 3)]] });
    ws.send("allDexsClearinghouseState", { user: A, clearinghouseStates: [["", state(t + 2, null)]] });
    ws.send("allDexsClearinghouseState", { user: A, clearinghouseStates: [["", state(t - 1, 9)]] });
    ws.send("userFills", { user: A, fills: [buy, sell, buy] });
    ws.send("userFills", { user: A, isSnapshot: true, fills: [old, buy, sell] });
    ws.send("userFills", { user: B, isSnapshot: true, fills: [] });
    ws.send("openOrders", { user: A, dex: "", orders: [order(11)] });
    ws.send("userHistoricalOrders", { user: A, orderHistory: [
      { order: order(10), status: "filled", statusTimestamp: t + 2 },
      { order: order(11), status: "open", statusTimestamp: t + 3 }
    ] });
    ws.send("spotState", { user: A, spotState: { balances: [{ coin: "USDC", token: 0, total: "120", hold: "20", entryNtl: "0" }] } });
    ws.send("userFundings", { user: A, isSnapshot: true, fundings: [] });
    ws.send("userFundings", { user: B, fundings: [{ coin: "BTC", fundingRate: "0.0001", nSamples: null, szi: "1", time: t + 4, usdc: "-0.5" }] });
    ws.send("userNonFundingLedgerUpdates", { user: A, isSnapshot: true, nonFundingLedgerUpdates: [] });
    ws.send("userNonFundingLedgerUpdates", { user: A, nonFundingLedgerUpdates: [
      { time: t + 5, hash: "0xabc", delta: { type: "withdraw", usdc: "10", fee: "1", nonce: 1 } }
    ] });
    const twap = { coin: "BTC", executedNtl: "0", executedSz: "0", minutes: 5, randomize: false, reduceOnly: false, side: "B", sz: "2", timestamp: t };
    ws.send("twapStates", { user: A, dex: "", states: [[1, twap]] });
    ws.send("twapStates", { user: A, dex: "", states: [[1, { ...twap, executedNtl: "100", executedSz: "1" }]] });
    ws.send("twapStates", { user: A, dex: "", states: [] });
    setTimeout(() => ws.emit("close", { wsKey: "public" }), 5);
  });

  const data = await watchLiveAccounts([A, AGENT, B, BAD], client, resolve, canonicalDex,
    { ...options, includeInitialData: true }, { createSocket: () => socket.asSocket() });

  assert.equal(data.accounts.length, 2);
  assert.deepEqual(data.accounts[0]!.requestedAddresses, [A, AGENT]);
  assert.equal(data.failedAccounts?.[0]?.user, BAD);
  assert.equal(socket.closes, 1);
  assert.equal(socket.listenerCount("message"), 0);
  const a = data.accounts[0]!;
  assert.equal(a.fills?.count, 2);
  assert.equal(a.fills?.duplicatesIgnored, 1);
  assert.equal(a.fills?.initialSnapshot.count, 1);
  assert.equal(a.fills?.initialSnapshot.items?.[0]?.tradeId, 1);
  assert.equal(a.fills?.byMarket[0]?.closedPnl, 5);
  assert.equal(a.fills?.byMarket[0]?.vwap, 103.333333333);
  const dex = a.positions!.dexs.find(d => d.dex === "default")!;
  assert.equal(dex.current.count, 0);
  assert.deepEqual(a.positions!.changes.recent.map(c => c.change), ["increased", "closed"]);
  assert.equal(dex.netChanges.items[0]?.change, -1);
  assert.equal(a.orders!.count, 2);
  assert.equal(a.orders!.newlyOpen.items[0]?.orderId, 11);
  assert.equal(a.orders!.noLongerOpen.items[0]?.orderId, 10);
  assert.equal(a.spot!.changes.items[0]?.totalChange, 20);
  assert.equal(data.accounts[1]!.funding!.byDex[0]?.total, -0.5);
  assert.equal(a.ledger!.count, 1);
  assert.deepEqual(a.twaps!.changes.recent.map(c => c.change), ["updated", "ended"]);
  assert.equal(JSON.stringify(data).toLowerCase().includes('"fee"'), false);
  assert.ok(data.timeline.events.some(e => e.user === B && e.channel === "funding"));
});

test("filters HIP-3 markets and stops only on matching live activity", async () => {
  const socket = new FakeSocket(ws => {
    const t = Date.now();
    ws.send("userFills", { user: A, isSnapshot: true, fills: [fill(1, "xyz:NVDA", "B", "100", "1")] });
    ws.send("openOrders", { user: A, dex: "xyz", orders: [order(1, "xyz:NVDA"), order(2, "xyz:TSLA")] });
    assert.equal(ws.closes, 0);
    setTimeout(() => ws.send("userFills", { user: A, fills: [fill(2, "BTC", "B", "100", "1")] }), 2);
    setTimeout(() => ws.send("userFills", { user: A, fills: [fill(3, "xyz:NVDA", "B", "100", "1")] }), 5);
  });
  const data = await watchLiveAccounts([A], client, resolve, canonicalDex,
    { ...options, durationSeconds: 10, channels: ["fills", "orders", "spot"], dexs: ["XYZ"], coins: ["xyz:NVDA"], stopOnActivity: true },
    { createSocket: () => socket.asSocket() });
  assert.equal(data.stoppedOnActivity, true);
  assert.equal(data.accounts[0]!.fills!.count, 1);
  assert.equal(data.accounts[0]!.fills!.recent[0]!.tradeId, 3);
  assert.equal(data.accounts[0]!.orders!.open.count, 1);
  assert.equal(data.accounts[0]!.spot, undefined);
  assert.ok(data.warnings?.length);
  assert.ok(socket.subscriptions.some(s => s.type === "openOrders" && s.dex === "xyz"));
  assert.equal(socket.subscriptions.some(s => s.type === "spotState"), false);
  assert.equal(socket.closes, 1);
});

test("closes sockets after cancellation, subscription errors and missing data", async () => {
  const controller = new AbortController();
  const cancelled = new FakeSocket(() => setTimeout(() => controller.abort(), 5));
  await assert.rejects(watchLiveAccounts([A], client, resolve, canonicalDex, options,
    { signal: controller.signal, createSocket: () => cancelled.asSocket() }), /cancelled/);
  assert.equal(cancelled.closes, 1);

  const failed = new FakeSocket();
  failed.subscribe = async () => { throw new Error("connection refused"); };
  await assert.rejects(watchLiveAccounts([A], client, resolve, canonicalDex, options,
    { createSocket: () => failed.asSocket() }), /No WebSocket account data.*connection refused/);
  assert.equal(failed.closes, 1);

  let created = false;
  await assert.rejects(watchLiveAccounts([A], client, resolve, canonicalDex,
    { ...options, coins: ["bad"] },
    { createSocket: () => { created = true; return new FakeSocket().asSocket(); } }), /Unknown market/);
  await assert.rejects(watchLiveAccounts([BAD], client, resolve, canonicalDex, options,
    { createSocket: () => { created = true; return new FakeSocket().asSocket(); } }), /Account lookup failed/);
  assert.equal(created, false);
});

test("limits concurrent account captures and releases the slots", async () => {
  const controllers = [new AbortController(), new AbortController()];
  const sockets = [new FakeSocket(), new FakeSocket()];
  const running = controllers.map((controller, i) =>
    watchLiveAccounts([A], client, resolve, canonicalDex, options,
      { signal: controller.signal, createSocket: () => sockets[i]!.asSocket() }));
  await assert.rejects(watchLiveAccounts([A], client, resolve, canonicalDex, options), /Two live account captures/);
  for (const controller of controllers) controller.abort();
  const settled = await Promise.allSettled(running);
  assert.ok(settled.every(r => r.status === "rejected"));

  const next = new FakeSocket(ws => {
    ws.send("spotState", { user: A, spotState: { balances: [] } });
    setTimeout(() => ws.emit("close", { wsKey: "public" }), 2);
  });
  const data = await watchLiveAccounts([A], client, resolve, canonicalDex,
    { ...options, channels: ["spot"] }, { createSocket: () => next.asSocket() });
  assert.equal(data.accounts[0]!.spot!.current.count, 0);
});
