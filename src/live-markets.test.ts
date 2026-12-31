import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Trade, WebsocketSubscription } from "@siebly/hyperliquid-api";
import { LIVE_CHANNELS, watchLiveMarkets, type LiveOptions, type LiveSocket } from "./live-markets.js";
import type { ResolvedCoin } from "./symbols.js";

const options: LiveOptions = { durationSeconds: 1, channels: LIVE_CHANNELS, interval: "1m", limit: 2 };

async function resolve(coin: string): Promise<ResolvedCoin> {
  if (coin === "bad") throw new Error("Unknown market");
  if (coin === "HYPE/USDC" || coin === "@107") return { coin: "@107", kind: "spot", isDelisted: false };
  return { coin: coin.toUpperCase(), kind: "perp", isDelisted: false };
}

function trade(tid: number, side: Trade["side"], px: string, sz: string): Trade {
  return { coin: "BTC", hash: "0x" + tid, px, side, sz, tid, time: Date.now() + tid, users: ["buyer", "seller"] };
}

class FakeSocket extends EventEmitter {
  subscriptions: readonly WebsocketSubscription[] = [];
  closes = 0;
  constructor(readonly start: (socket: FakeSocket) => void = () => {}) { super(); }
  async subscribe(subscriptions: readonly WebsocketSubscription[]) {
    this.subscriptions = subscriptions;
    this.start(this);
  }
  closeAll() { this.closes++; }
  asSocket(): LiveSocket { return this as unknown as LiveSocket; }
}

test("captures live trades separately from the initial snapshot and closes the socket", async () => {
  const socket = new FakeSocket(ws => {
    const first = trade(1, "B", "90", "10");
    const buy = trade(2, "B", "100", "2");
    const sell = trade(3, "A", "110", "1");
    ws.emit("message", { channel: "trades", wsKey: "public", data: [first] });
    ws.emit("message", { channel: "trades", wsKey: "public", data: [first, buy, sell] });
    const bid = { px: "99", sz: "2", n: 1 };
    const ask = { px: "101", sz: "1", n: 1 };
    ws.emit("message", { channel: "bbo", wsKey: "public", data: { coin: "BTC", time: 1, bbo: [bid, ask] } });
    ws.emit("message", { channel: "l2Book", wsKey: "public", data: { coin: "BTC", time: 1, levels: [[bid], [ask]] } });
    ws.emit("message", { channel: "activeSpotAssetCtx", wsKey: "public", data: {
      coin: "@107",
      ctx: { coin: "@107", markPx: "20", midPx: "20", prevDayPx: "19", dayNtlVlm: "100", dayBaseVlm: "5", circulatingSupply: "10", totalSupply: "10" }
    } });
    ws.emit("message", { channel: "candle", wsKey: "public", data: { t: 1, T: 2, s: "BTC", i: "1m", o: "100", c: "100", h: "100", l: "100", v: "1", n: 1 } });
    ws.emit("message", { channel: "candle", wsKey: "public", data: { t: 1, T: 2, s: "BTC", i: "1m", o: "100", c: "110", h: "110", l: "100", v: "3", n: 3 } });
    setTimeout(() => ws.emit("close", { wsKey: "public" }), 5);
  });
  const data = await watchLiveMarkets(["BTC", "btc", "HYPE/USDC", "@107", "bad"], resolve,
    { ...options, minTradeNotional: 150 }, { createSocket: () => socket.asSocket() });
  assert.equal(data.markets.length, 2);
  assert.equal(socket.subscriptions.length, 10);
  assert.equal(socket.closes, 1);
  assert.equal(socket.listenerCount("message"), 0);
  assert.equal(data.failedMarkets?.[0]?.coin, "bad");
  const btc = data.markets[0]!;
  assert.equal(btc.trades?.initialSnapshot.count, 1);
  assert.equal(btc.trades?.count, 2);
  assert.equal(btc.trades?.duplicatesIgnored, 1);
  assert.equal(btc.trades?.buyNotional, 200);
  assert.equal(btc.trades?.sellNotional, 110);
  assert.equal(btc.trades?.deltaNotional, 90);
  assert.equal(btc.trades?.largestTrades.length, 1);
  assert.equal(btc.bbo?.avgSpreadBps, 200);
  assert.deepEqual(btc.trades?.topTakers.map(w => w.wallet), ["buyer", "seller"]);
  assert.equal(btc.candles?.length, 1);
  assert.equal(btc.candles?.[0]?.c, "110");
  assert.equal(data.markets[1]?.context?.lastMarkPrice, 20);
});

test("cancellation closes an active capture", async () => {
  const controller = new AbortController();
  const socket = new FakeSocket(() => setTimeout(() => controller.abort(), 5));
  await assert.rejects(
    watchLiveMarkets(["BTC"], resolve, options, { signal: controller.signal, createSocket: () => socket.asSocket() }),
    /cancelled/
  );
  assert.equal(socket.closes, 1);
});

test("reports subscription failures and closes connections without data", async () => {
  const socket = new FakeSocket();
  socket.subscribe = async () => { throw new Error("connection refused"); };
  await assert.rejects(
    watchLiveMarkets(["BTC"], resolve, { ...options, channels: ["trades"] }, { createSocket: () => socket.asSocket() }),
    /No WebSocket market data.*connection refused/
  );
  assert.equal(socket.closes, 1);
});

test("does not open a connection when every market is invalid", async () => {
  let created = false;
  await assert.rejects(watchLiveMarkets(["bad"], resolve, options, {
    createSocket: () => { created = true; return new FakeSocket().asSocket(); }
  }), /Unknown market/);
  assert.equal(created, false);
});
