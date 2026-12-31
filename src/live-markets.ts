import {
  WebsocketClient,
  type BboEvent,
  type Candle,
  type DefaultLogger,
  type GetCandlesRequest,
  type OrderBookLevel,
  type OrderBookResponse,
  type PerpAssetContext,
  type SpotAssetContext,
  type Trade,
  type WebsocketMessageEvent,
  type WebsocketSubscription
} from "@siebly/hyperliquid-api";
import { formatError, type ResolvedCoin } from "./symbols.js";

export const LIVE_CHANNELS = ["trades", "bbo", "l2Book", "activeAssetCtx", "candle"] as const;
export type LiveChannel = typeof LIVE_CHANNELS[number];

export interface LiveOptions {
  durationSeconds: number;
  channels: readonly LiveChannel[];
  interval: GetCandlesRequest["interval"];
  minTradeNotional?: number;
  limit: number;
}

export type LiveSocket = Pick<WebsocketClient, "on" | "removeAllListeners" | "subscribe" | "closeAll">;

interface PricedTrade {
  time: number;
  side: "buy" | "sell";
  price: number;
  size: number;
  notional: number;
  tid: number;
  hash: string;
  taker: string | null;
}

interface WalletFlow {
  wallet: string;
  buyNotional: number;
  sellNotional: number;
  trades: number;
}

interface Bucket {
  start: number;
  trades: number;
  buyNotional: number;
  sellNotional: number;
}

function round(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return Number(value.toPrecision(10));
}

function num(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function changePct(first: number | null, last: number | null): number | null {
  return first !== null && last !== null && first !== 0 ? round((last - first) / first * 100) : null;
}

function depth(levels: OrderBookLevel[]): number {
  return levels.reduce((sum, l) => sum + Number(l.px) * Number(l.sz), 0);
}

function summariseBook(book: OrderBookResponse | undefined) {
  if (!book) return null;
  const [bids, asks] = book.levels;
  const bid = depth(bids);
  const ask = depth(asks);
  return {
    time: book.time,
    bidNotional: round(bid),
    askNotional: round(ask),
    imbalance: bid + ask > 0 ? round((bid - ask) / (bid + ask)) : null,
    bids: bids.slice(0, 5),
    asks: asks.slice(0, 5)
  };
}

function isPerpContext(ctx: PerpAssetContext | SpotAssetContext): ctx is PerpAssetContext {
  return "openInterest" in ctx;
}

function summariseContext(first: PerpAssetContext | SpotAssetContext | undefined, last: PerpAssetContext | SpotAssetContext | undefined) {
  if (!first || !last) return null;
  const result = {
    firstMarkPrice: num(first.markPx),
    lastMarkPrice: num(last.markPx),
    markPriceChangePct: changePct(num(first.markPx), num(last.markPx)),
    dayNotionalVolume: num(last.dayNtlVlm)
  };
  if (isPerpContext(first) && isPerpContext(last)) {
    const initial = num(first.openInterest);
    const current = num(last.openInterest);
    return {
      ...result,
      oraclePrice: num(last.oraclePx),
      firstFundingRate: num(first.funding),
      lastFundingRate: num(last.funding),
      firstOpenInterest: initial,
      lastOpenInterest: current,
      openInterestChange: initial !== null && current !== null ? round(current - initial) : null,
      openInterestChangePct: changePct(initial, current)
    };
  }
  return result;
}

class MarketCapture {
  readonly counts: Record<LiveChannel, number> = {
    trades: 0, bbo: 0, l2Book: 0, activeAssetCtx: 0, candle: 0
  };
  readonly seen = new Set<string>();
  duplicates = 0;
  snapshotCount = 0;
  snapshotNotional = 0;
  trades = 0;
  buySize = 0;
  sellSize = 0;
  buyNotional = 0;
  sellNotional = 0;
  firstPrice: number | null = null;
  lastPrice: number | null = null;
  firstTradeTime: number | null = null;
  lastTradeTime = -Infinity;
  high: number | null = null;
  low: number | null = null;
  largeCount = 0;
  largeTrades: PricedTrade[] = [];
  wallets = new Map<string, WalletFlow>();
  walletsTruncated = false;
  buckets = new Map<number, Bucket>();
  firstBook: OrderBookResponse | undefined;
  lastBook: OrderBookResponse | undefined;
  lastBbo: BboEvent | undefined;
  firstMid: number | null = null;
  lastMid: number | null = null;
  spreadCount = 0;
  spreadSum = 0;
  minSpread: number | null = null;
  maxSpread: number | null = null;
  firstContext: PerpAssetContext | SpotAssetContext | undefined;
  lastContext: PerpAssetContext | SpotAssetContext | undefined;
  candles = new Map<number, Candle>();

  constructor(readonly requested: string, readonly market: ResolvedCoin) {}

  addTrade(trade: Trade, now: number, startedAt: number, options: LiveOptions): void {
    const key = trade.time + ":" + trade.tid;
    if (this.seen.has(key)) {
      this.duplicates++;
      return;
    }
    const price = Number(trade.px);
    const size = Number(trade.sz);
    if (!Number.isFinite(price) || !Number.isFinite(size) || price <= 0 || size < 0) return;
    this.seen.add(key);
    const notional = price * size;

    // Hyperliquid sends a batch of recent trades when a client first subscribes.
    // Keep that batch separate; it must not be counted as newly observed trading.
    if (this.counts.trades === 1) {
      this.snapshotCount++;
      this.snapshotNotional += notional;
      return;
    }

    const buy = trade.side === "B";
    this.trades++;
    if (buy) {
      this.buySize += size;
      this.buyNotional += notional;
    } else {
      this.sellSize += size;
      this.sellNotional += notional;
    }
    if (this.firstTradeTime === null || trade.time < this.firstTradeTime) {
      this.firstTradeTime = trade.time;
      this.firstPrice = price;
    }
    if (trade.time >= this.lastTradeTime) {
      this.lastTradeTime = trade.time;
      this.lastPrice = price;
    }
    this.high = this.high === null ? price : Math.max(this.high, price);
    this.low = this.low === null ? price : Math.min(this.low, price);

    const width = Math.max(1, Math.ceil(options.durationSeconds / 10));
    const elapsed = Math.min(options.durationSeconds - 1, Math.max(0, Math.floor((now - startedAt) / 1000)));
    const start = Math.floor(elapsed / width) * width;
    const bucket = this.buckets.get(start) ?? { start, trades: 0, buyNotional: 0, sellNotional: 0 };
    bucket.trades++;
    if (buy) bucket.buyNotional += notional;
    else bucket.sellNotional += notional;
    this.buckets.set(start, bucket);

    const taker = trade.users?.[buy ? 0 : 1] ?? null;
    if (taker) {
      let wallet = this.wallets.get(taker);
      if (!wallet && this.wallets.size < 5000) {
        wallet = { wallet: taker, buyNotional: 0, sellNotional: 0, trades: 0 };
        this.wallets.set(taker, wallet);
      }
      if (wallet) {
        wallet.trades++;
        if (buy) wallet.buyNotional += notional;
        else wallet.sellNotional += notional;
      } else {
        this.walletsTruncated = true;
      }
    }

    if (options.minTradeNotional === undefined || notional >= options.minTradeNotional) {
      this.largeCount++;
      const item: PricedTrade = {
        time: trade.time, side: buy ? "buy" : "sell", price, size,
        notional: round(notional) ?? 0, tid: trade.tid, hash: trade.hash, taker
      };
      this.largeTrades.push(item);
      this.largeTrades.sort((a, b) => b.notional - a.notional || b.time - a.time);
      if (this.largeTrades.length > options.limit) this.largeTrades.pop();
    }
  }

  addBbo(data: BboEvent): void {
    if (this.lastBbo && data.time < this.lastBbo.time) return;
    this.lastBbo = data;
    const [bid, ask] = data.bbo;
    if (!bid || !ask) return;
    const b = Number(bid.px);
    const a = Number(ask.px);
    if (!(b > 0) || !(a > 0)) return;
    const mid = (a + b) / 2;
    const spread = (a - b) / mid * 10000;
    if (this.firstMid === null) this.firstMid = mid;
    this.lastMid = mid;
    this.spreadCount++;
    this.spreadSum += spread;
    this.minSpread = this.minSpread === null ? spread : Math.min(this.minSpread, spread);
    this.maxSpread = this.maxSpread === null ? spread : Math.max(this.maxSpread, spread);
  }

  addContext(ctx: PerpAssetContext | SpotAssetContext): void {
    if (!this.firstContext) this.firstContext = ctx;
    this.lastContext = ctx;
  }

  result(options: LiveOptions, endedAt: number) {
    const selected = new Set(options.channels);
    const total = this.buyNotional + this.sellNotional;
    const size = this.buySize + this.sellSize;
    const width = Math.max(1, Math.ceil(options.durationSeconds / 10));
    return {
      requested: this.requested,
      coin: this.market.coin,
      market: this.market.kind,
      messages: Object.fromEntries(options.channels.map(c => [c, this.counts[c]])),
      channelsWithoutData: options.channels.filter(c => this.counts[c] === 0),
      ...(selected.has("trades") ? {
        trades: {
          initialSnapshot: { count: this.snapshotCount, notional: round(this.snapshotNotional), includedInStatistics: false },
          count: this.trades,
          duplicatesIgnored: this.duplicates,
          firstPrice: this.firstPrice,
          lastPrice: this.lastPrice,
          high: this.high,
          low: this.low,
          priceChangePct: changePct(this.firstPrice, this.lastPrice),
          size: round(size),
          vwap: size > 0 ? round(total / size) : null,
          buyNotional: round(this.buyNotional),
          sellNotional: round(this.sellNotional),
          deltaNotional: round(this.buyNotional - this.sellNotional),
          timeline: [...this.buckets.values()].sort((a, b) => a.start - b.start).map(b => ({
            fromSecond: b.start,
            toSecond: Math.min(options.durationSeconds, b.start + width),
            trades: b.trades,
            buyNotional: round(b.buyNotional),
            sellNotional: round(b.sellNotional)
          })),
          matchingLargestTrades: this.largeCount,
          largestTrades: this.largeTrades,
          topTakers: [...this.wallets.values()]
            .sort((a, b) => (b.buyNotional + b.sellNotional) - (a.buyNotional + a.sellNotional))
            .slice(0, options.limit)
            .map(w => ({
              wallet: w.wallet,
              trades: w.trades,
              buyNotional: round(w.buyNotional),
              sellNotional: round(w.sellNotional),
              netBuyNotional: round(w.buyNotional - w.sellNotional)
            })),
          ...(this.walletsTruncated ? { topTakersLimitedToFirst5000Wallets: true } : {})
        }
      } : {}),
      ...(selected.has("bbo") ? {
        bbo: this.lastBbo ? {
          time: this.lastBbo.time,
          bid: this.lastBbo.bbo[0],
          ask: this.lastBbo.bbo[1],
          firstMid: round(this.firstMid),
          lastMid: round(this.lastMid),
          midChangePct: changePct(this.firstMid, this.lastMid),
          avgSpreadBps: this.spreadCount ? round(this.spreadSum / this.spreadCount) : null,
          minSpreadBps: round(this.minSpread),
          maxSpreadBps: round(this.maxSpread)
        } : null
      } : {}),
      ...(selected.has("l2Book") ? {
        orderBook: {
          first: this.firstBook ? {
            time: this.firstBook.time,
            bidNotional: round(depth(this.firstBook.levels[0])),
            askNotional: round(depth(this.firstBook.levels[1]))
          } : null,
          last: summariseBook(this.lastBook)
        }
      } : {}),
      ...(selected.has("activeAssetCtx") ? { context: summariseContext(this.firstContext, this.lastContext) } : {}),
      ...(selected.has("candle") ? {
        candles: [...this.candles.values()].sort((a, b) => a.t - b.t).map(c => ({ ...c, closed: c.T < endedAt }))
      } : {})
    };
  }
}

const silentLogger: DefaultLogger = {
  trace: () => {},
  info: () => {},
  error: () => {}
};

let activeCaptures = 0;
const openSockets = new Set<LiveSocket>();
let registeredShutdown = false;

function registerShutdown(): void {
  if (registeredShutdown) return;
  registeredShutdown = true;
  process.once("exit", () => {
    for (const socket of openSockets) socket.closeAll();
  });
}

/** Captures a bounded sample of public WebSocket data and always closes the connection. */
export async function watchLiveMarkets(
  coins: string[],
  resolve: (coin: string) => Promise<ResolvedCoin>,
  options: LiveOptions,
  settings: { testnet?: boolean; signal?: AbortSignal; createSocket?: () => LiveSocket } = {}
) {
  const signal = settings.signal;
  if (signal?.aborted) throw new Error("Live market capture was cancelled.");
  if (activeCaptures >= 2) throw new Error("Two live market captures are already running. Retry when one finishes.");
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
    const resolved = await Promise.allSettled(coins.map(resolve));
    const markets = new Map<string, MarketCapture>();
    const failedMarkets: { coin: string; error: string }[] = [];
    resolved.forEach((r, i) => {
      const requested = coins[i]!;
      if (r.status === "rejected") failedMarkets.push({ coin: requested, error: formatError(r.reason) });
      else if (!markets.has(r.value.coin)) markets.set(r.value.coin, new MarketCapture(requested, r.value));
    });
    if (!markets.size) throw new Error(failedMarkets.map(f => f.coin + ": " + f.error).join("; "));
    if (signal?.aborted) throw new Error("Live market capture was cancelled.");

    const channels = [...new Set(options.channels)];
    const opts = { ...options, channels };
    const subscriptions: WebsocketSubscription[] = [];
    for (const coin of markets.keys()) {
      for (const channel of channels) {
        if (channel === "candle") subscriptions.push({ type: "candle", coin, interval: options.interval });
        else subscriptions.push({ type: channel, coin });
      }
    }

    const ws = settings.createSocket ? settings.createSocket() : new WebsocketClient({
      testnet: settings.testnet === true,
      autoReconnect: true,
      connectionTimeout: Math.min(10, options.durationSeconds) * 1000
    }, silentLogger);
    socket = ws;
    openSockets.add(ws);
    registerShutdown();

    const startedAt = Date.now();
    const warnings: string[] = [];
    let reconnects = 0;
    let capped = false;

    const warn = (message: string) => {
      if (warnings.length < 10 && !warnings.includes(message)) warnings.push(message);
    };

    const add = (coin: string, channel: LiveChannel): MarketCapture | undefined => {
      const capture = markets.get(coin);
      if (!capture || !channels.includes(channel)) return undefined;
      capture.counts[channel]++;
      return capture;
    };

    await new Promise<void>((resolveDone, rejectDone) => {
      let finished = false;
      let dedupCount = 0;
      const finish = (error?: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (error) rejectDone(error);
        else resolveDone();
      };
      const abort = () => finish(new Error("Live market capture was cancelled."));
      const timer = setTimeout(() => finish(), options.durationSeconds * 1000);
      signal?.addEventListener("abort", abort, { once: true });

      ws.on("message", (event: WebsocketMessageEvent) => {
        if (finished) return;
        try {
          switch (event.channel) {
            case "trades": {
              const groups = new Map<string, Trade[]>();
              for (const trade of event.data) {
                const group = groups.get(trade.coin) ?? [];
                group.push(trade);
                groups.set(trade.coin, group);
              }
              for (const [coin, trades] of groups) {
                const capture = add(coin, "trades");
                if (!capture) continue;
                for (const trade of trades) {
                  if (dedupCount >= 100000) {
                    capped = true;
                    finish();
                    return;
                  }
                  capture.addTrade(trade, Date.now(), startedAt, opts);
                  dedupCount++;
                }
              }
              break;
            }
            case "bbo":
              add(event.data.coin, "bbo")?.addBbo(event.data);
              break;
            case "l2Book": {
              const capture = add(event.data.coin, "l2Book");
              if (capture) {
                if (!capture.firstBook) capture.firstBook = event.data;
                if (!capture.lastBook || event.data.time >= capture.lastBook.time) capture.lastBook = event.data;
              }
              break;
            }
            case "activeAssetCtx":
            case "activeSpotAssetCtx":
              add(event.data.coin, "activeAssetCtx")?.addContext(event.data.ctx);
              break;
            case "candle": {
              if (event.data.i !== options.interval) break;
              const capture = add(event.data.s, "candle");
              if (capture) {
                capture.candles.set(event.data.t, event.data);
                if (capture.candles.size > 5) {
                  const oldest = Math.min(...capture.candles.keys());
                  capture.candles.delete(oldest);
                }
              }
              break;
            }
          }
        } catch (error) {
          warn("Could not process a WebSocket message: " + formatError(error));
        }
      });
      ws.on("exception", event => {
        const detail = event.event ?? event.data;
        warn(detail === undefined ? "WebSocket error" : formatError(detail));
      });
      ws.on("reconnecting", () => { reconnects++; });
      ws.on("close", () => {
        if (!finished) finish();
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
    const received = [...markets.values()].reduce(
      (sum, m) => sum + Object.values(m.counts).reduce((a, b) => a + b, 0), 0
    );
    if (received === 0) {
      throw new Error(["No WebSocket market data arrived during the capture.", ...warnings].join(" "));
    }
    if (reconnects) warn("The WebSocket connection was interrupted; some market data may be missing.");
    return {
      transport: "websocket",
      startedAt: new Date(startedAt).toISOString(),
      endedAt: new Date(endedAt).toISOString(),
      durationSeconds: round((endedAt - startedAt) / 1000),
      connectionClosed: true,
      reconnects,
      stoppedAtTradeLimit: capped,
      markets: [...markets.values()].map(m => m.result(opts, endedAt)),
      ...(failedMarkets.length ? { failedMarkets } : {}),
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
