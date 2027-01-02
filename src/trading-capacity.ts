import type {
  AccountDexRequest,
  FrontendOpenOrder,
  MaxMarketOrderNotional,
  PerpPosition,
  RestClient
} from "@siebly/hyperliquid-api";
import { formatError, type ResolvedCoin } from "./symbols.js";

type CapacityClient = Pick<
  RestClient,
  | "getActiveAssetData"
  | "getPerpAccountSummary"
  | "getFrontendOpenOrders"
  | "getPerpMetadata"
  | "getPerpDexs"
  | "getPerpsAtOpenInterestCap"
  | "getMaxMarketOrderNotionals"
  | "getUserRole"
>;

export interface CapacityOrder {
  coin: string;
  side: "buy" | "sell";
  size?: number;
  notional?: number;
  price?: number;
  reduceOnly?: boolean;
}

export interface TradingCapacityQuery {
  user: string;
  coins?: string[];
  orders?: CapacityOrder[];
}

const MAX_MARKETS = 10;

function num(value: string | number, label: string): number {
  const n = typeof value === "string" && value.trim() === "" ? NaN : Number(value);
  if (!Number.isFinite(n)) throw new Error("Hyperliquid returned an invalid value for " + label + ".");
  return n;
}

function nullable(value: string | null): number | null {
  if (value === null) return null;
  const n = Number(value);
  return value.trim() !== "" && Number.isFinite(n) ? n : null;
}

function clean(n: number): number {
  return Number(n.toPrecision(12));
}

function floorSize(n: number, decimals: number): number {
  if (n <= 0) return 0;
  const factor = 10 ** decimals;
  return Number((Math.floor(Number((n * factor).toPrecision(15))) / factor).toFixed(decimals));
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: string };

async function attempt<T>(fn: () => Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, error: formatError(error) };
  }
}

async function mapped<T, R>(items: T[], fn: (item: T, index: number) => Promise<R>, concurrency = 4): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!, index);
    }
  }));
  return results;
}

function flattenOrders(orders: FrontendOpenOrder[]): FrontendOpenOrder[] {
  const result = new Map<number, FrontendOpenOrder>();
  const visit = (list: FrontendOpenOrder[]) => {
    for (const order of list) {
      if (result.has(order.oid)) continue;
      result.set(order.oid, order);
      if (order.children?.length) visit(order.children);
    }
  };
  visit(orders);
  return [...result.values()];
}

function orderSummary(orders: FrontendOpenOrder[], side: "A" | "B") {
  let count = 0;
  let size = 0;
  let notional = 0;
  let reduceOnlyCount = 0;
  for (const order of orders) {
    if (order.side !== side) continue;
    count++;
    if (order.reduceOnly) reduceOnlyCount++;
    const sz = num(order.sz, "open order size");
    size += sz;
    notional += sz * num(order.limitPx, "open order price");
  }
  return { count, reduceOnlyCount, size: clean(size), notional: clean(notional) };
}

export async function getTradingCapacity(
  client: CapacityClient,
  resolve: (coin: string) => Promise<ResolvedCoin>,
  query: TradingCapacityQuery
) {
  const requestedUser = query.user.toLowerCase();
  const role = await client.getUserRole({ user: requestedUser });
  const user = role.role === "agent" ? role.data.user.toLowerCase() : requestedUser;
  const warnings: string[] = [];
  if (role.role === "missing") {
    warnings.push("Hyperliquid does not report an existing account for this address.");
  }

  const dexCache = new Map<string, ReturnType<typeof loadDex>>();
  function loadDex(dex: string | undefined) {
    const params: AccountDexRequest = dex ? { user, dex } : { user };
    return Promise.all([
      attempt(() => client.getPerpAccountSummary(params)),
      attempt(async () => flattenOrders(await client.getFrontendOpenOrders(params))),
      attempt(() => client.getPerpMetadata(dex ? { dex } : undefined)),
      attempt(() => client.getPerpsAtOpenInterestCap(dex ? { dex } : undefined))
    ]).then(([account, orders, metadata, caps]) => ({ account, orders, metadata, caps }));
  }
  function dexData(dex: string | undefined) {
    const key = dex ?? "";
    let pending = dexCache.get(key);
    if (!pending) {
      pending = loadDex(dex);
      dexCache.set(key, pending);
    }
    return pending;
  }

  type MarketError = { status: "error"; requestedCoin: string; coin?: string; error: string };
  const markets = new Map<string, ResolvedCoin>();
  const resolutionErrors: MarketError[] = [];
  let omittedCoins: string[] = [];
  let discovered = false;

  if (query.coins === undefined) {
    discovered = true;
    const dexes = await client.getPerpDexs();
    const names: Array<string | undefined> = [undefined, ...dexes.flatMap(d => d ? [d.name] : [])];
    const candidates = new Map<string, number>();
    await mapped(names, async dex => {
      const data = await dexData(dex);
      const label = dex ?? "default";
      if (data.account.ok) {
        for (const { position } of data.account.value.assetPositions) {
          const size = num(position.szi, "position size");
          if (size !== 0) candidates.set(position.coin, Math.abs(nullable(position.positionValue) ?? 0));
        }
      } else {
        warnings.push("Could not read positions on " + label + ": " + data.account.error);
      }
      if (data.orders.ok) {
        for (const order of data.orders.value) {
          if (!candidates.has(order.coin)) {
            if (data.metadata.ok && data.metadata.value.universe.some(a => a.name === order.coin)) candidates.set(order.coin, 0);
          }
        }
      } else {
        warnings.push("Could not read open orders on " + label + ": " + data.orders.error);
      }
    });

    for (const order of query.orders ?? []) {
      try {
        const resolved = await resolve(order.coin);
        if (resolved.kind !== "perp" && resolved.kind !== "hip3") {
          throw new Error('"' + order.coin + '" is not a perpetual market. Trading capacity covers default perpetual and HIP-3 markets.');
        }
        markets.set(resolved.coin, resolved);
      } catch (error) {
        if (!resolutionErrors.some(e => e.requestedCoin === order.coin)) {
          resolutionErrors.push({ status: "error", requestedCoin: order.coin, error: formatError(error) });
        }
      }
    }

    const discoveredCoins = [...candidates.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([coin]) => coin)
      .filter(coin => !markets.has(coin));
    const discoveredResults = await mapped(discoveredCoins, async coin => {
      const result = await attempt(() => resolve(coin));
      return { coin, result };
    });
    for (const { coin, result } of discoveredResults) {
      if (result.ok && (result.value.kind === "perp" || result.value.kind === "hip3")) {
        if (markets.size < MAX_MARKETS) markets.set(result.value.coin, result.value);
        else omittedCoins.push(result.value.coin);
      } else {
        if (markets.size + resolutionErrors.length < MAX_MARKETS) {
          resolutionErrors.push({
            status: "error",
            requestedCoin: coin,
            error: result.ok ? "Not a perpetual market." : result.error
          });
        } else omittedCoins.push(coin);
      }
    }
  } else {
    const resolved = await mapped(query.coins, async input => ({
      input,
      result: await attempt(async () => {
        const r = await resolve(input);
        if (r.kind !== "perp" && r.kind !== "hip3") {
          throw new Error('"' + input + '" is not a perpetual market. Trading capacity covers default perpetual and HIP-3 markets.');
        }
        return r;
      })
    }));
    for (const { input, result } of resolved) {
      if (result.ok) markets.set(result.value.coin, result.value);
      else resolutionErrors.push({ status: "error", requestedCoin: input, error: result.error });
    }
  }

  const limitResult = markets.size
    ? await attempt(() => client.getMaxMarketOrderNotionals())
    : null;
  if (limitResult && !limitResult.ok) warnings.push("Market order limits unavailable: " + limitResult.error);

  const orders = query.orders ?? [];
  const resolvedOrders = await mapped(orders, async order => {
    const result = await attempt(() => resolve(order.coin));
    return result.ok ? result.value.coin : null;
  });

  const results = await mapped([...markets.values()], async market => {
    const coin = market.coin;
    try {
      const [active, data] = await Promise.all([
        client.getActiveAssetData({ user, coin }),
        dexData(market.dex)
      ]);
      if (!active) throw new Error("Hyperliquid returned no trading capacity data for " + coin + ".");
      const marketWarnings: string[] = [];
      const markPrice = num(active.markPx, "mark price");
      if (markPrice <= 0) throw new Error("Hyperliquid returned an invalid mark price for " + coin + ".");

      const meta = data.metadata.ok ? data.metadata.value : null;
      const asset = meta?.universe.find(a => a.name === coin);
      if (!data.metadata.ok) marketWarnings.push("Market metadata unavailable: " + data.metadata.error);
      else if (!asset) marketWarnings.push("Market metadata does not list " + coin + ".");

      let position: PerpPosition | undefined;
      if (data.account.ok) position = data.account.value.assetPositions.find(p => p.position.coin === coin)?.position;
      else marketWarnings.push("Position unavailable: " + data.account.error);
      const positionSize = data.account.ok ? (position ? num(position.szi, "position size") : 0) : null;

      if (!data.orders.ok) marketWarnings.push("Open orders unavailable: " + data.orders.error);
      const coinOrders = data.orders.ok ? data.orders.value.filter(o => o.coin === coin) : null;
      if (!data.caps.ok) marketWarnings.push("Open interest cap status unavailable: " + data.caps.error);
      const atCap = data.caps.ok ? data.caps.value.includes(coin) : null;
      if (atCap) marketWarnings.push(coin + " is at its open interest cap.");

      const sides = ([
        { name: "buy" as const, index: 0 as const },
        { name: "sell" as const, index: 1 as const }
      ]).map(({ name, index }) => {
        const maxSize = num(active.maxTradeSzs[index], "maximum " + name + " size");
        const available = num(active.availableToTrade[index], "available to " + name);
        return {
          maxSize,
          maxSizeRounded: asset ? floorSize(maxSize, asset.szDecimals) : null,
          estimatedNotionalAtMark: clean(maxSize * markPrice),
          availableToTrade: available,
          closableSize: positionSize === null ? null :
            name === "buy" ? Math.max(0, -positionSize) : Math.max(0, positionSize)
        };
      });
      const buy = sides[0]!;
      const sell = sides[1]!;

      const previews = orders.flatMap((order, index) => {
        if (resolvedOrders[index] !== coin) return [];
        const issues: string[] = [];
        const price = order.price ?? markPrice;
        const requestedSize = order.size ?? ((order.notional ?? 0) / price);
        const size = asset
          ? (order.size !== undefined ? requestedSize : floorSize(requestedSize, asset.szDecimals))
          : requestedSize;
        const side = order.side === "buy" ? buy : sell;
        const delta = order.side === "buy" ? size : -size;
        const resulting = positionSize === null ? null : clean(positionSize + delta);

        if (size <= 0) issues.push("The order size rounds down to zero.");
        if (asset && order.size !== undefined) {
          const scaled = order.size * 10 ** asset.szDecimals;
          if (Math.abs(scaled - Math.round(scaled)) > 1e-7 * Math.max(1, Math.abs(scaled))) {
            issues.push("Size has more than " + asset.szDecimals + " decimal places.");
          }
        }
        if (order.reduceOnly) {
          if (side.closableSize === null) issues.push("Cannot check reduce-only because the current position is unavailable.");
          else if (side.closableSize === 0) issues.push("A reduce-only " + order.side + " order needs an opposite open position.");
          else if (size > side.closableSize) issues.push("The reduce-only size exceeds the current position.");
        } else {
          if (size > side.maxSize) issues.push("The order exceeds the account's maximum " + order.side + " size.");
          if (atCap && resulting !== null && positionSize !== null && Math.abs(resulting) > Math.abs(positionSize)) {
            issues.push("The market is at its open interest cap.");
          }
        }
        const notional = clean(size * price);
        const reducesOnly = positionSize !== null && size > 0 && (
          (positionSize > 0 && order.side === "sell" && size <= positionSize) ||
          (positionSize < 0 && order.side === "buy" && size <= -positionSize)
        );
        if (!order.reduceOnly && !reducesOnly && order.price !== undefined && size > 0 && notional < 10 && !market.dex) {
          issues.push("The order value is below Hyperliquid's 10 USDC minimum for a new order.");
        }
        const openingSize = reducesOnly || positionSize === null ? 0 :
          Math.max(0, size - (side.closableSize ?? 0));
        return [{
          index,
          side: order.side,
          reduceOnly: order.reduceOnly ?? false,
          price,
          priceSource: order.price === undefined ? "mark" : "limit",
          size,
          notional,
          resultingPositionSize: order.reduceOnly && issues.length > 0 ? null : resulting,
          estimatedInitialMarginForNewExposure:
            order.reduceOnly ? (issues.length > 0 ? null : 0) :
            positionSize === null || active.leverage.value <= 0 ? null :
              clean(openingSize * price / active.leverage.value),
          fitsReportedCapacity: issues.length === 0,
          issues
        }];
      });

      return {
        status: "ok" as const,
        coin,
        dex: market.dex ?? "default",
        collateralTokenIndex: meta?.collateralToken ?? null,
        markPrice,
        leverage: { type: active.leverage.type, value: active.leverage.value },
        maxLeverage: asset?.maxLeverage ?? null,
        sizeDecimals: asset?.szDecimals ?? null,
        marginMode: asset?.marginMode ?? (asset?.onlyIsolated ? "noCross" : null),
        openInterestCapped: atCap,
        buy,
        sell,
        position: !data.account.ok ? null : position ? {
          size: positionSize,
          entryPrice: nullable(position.entryPx),
          positionValue: nullable(position.positionValue),
          unrealizedPnl: nullable(position.unrealizedPnl),
          liquidationPrice: nullable(position.liquidationPx),
          marginUsed: nullable(position.marginUsed)
        } : null,
        hasPosition: data.account.ok ? Boolean(position) : null,
        openOrders: coinOrders === null ? null : {
          buy: orderSummary(coinOrders, "B"),
          sell: orderSummary(coinOrders, "A")
        },
        ...(previews.length ? { previews } : {}),
        warnings: marketWarnings
      };
    } catch (error) {
      return { status: "error" as const, requestedCoin: coin, coin, error: formatError(error) };
    }
  });

  const relevantDexes = discovered
    ? [...dexCache.keys()]
    : [...new Set([...markets.values()].map(m => m.dex ?? ""))];
  const accounts = await Promise.all(relevantDexes.map(async key => {
    const data = await dexCache.get(key)!;
    const dex = key || "default";
    if (!data.account.ok) return { dex, status: "error" as const, error: data.account.error };
    const a = data.account.value;
    const hasActivity = a.assetPositions.length > 0 || Number(a.marginSummary.accountValue) !== 0;
    if (discovered && !hasActivity && ![...markets.values()].some(m => (m.dex ?? "") === key)) return null;
    return {
      dex,
      status: "ok" as const,
      collateralTokenIndex: data.metadata.ok ? data.metadata.value.collateralToken : null,
      accountValue: num(a.marginSummary.accountValue, "account value"),
      marginUsed: num(a.marginSummary.totalMarginUsed, "margin used"),
      withdrawable: num(a.withdrawable, "withdrawable"),
      timestamp: new Date(a.time).toISOString()
    };
  }));

  const unmatchedOrders = orders.flatMap((order, index) => {
    const coin = resolvedOrders[index];
    if (coin !== null && results.some(r => r.status === "ok" && r.coin === coin)) return [];
    return [{
      index,
      coin: order.coin,
      error: coin === null
        ? "Could not resolve the order's coin."
        : markets.has(coin)
          ? "Trading capacity is unavailable for this market."
          : "Include this coin in coins to preview the order."
    }];
  });

  const marketOrderLimits = limitResult?.ok
    ? limitResult.value.map(([maxLeverage, notional]: MaxMarketOrderNotional) => ({
        maxLeverage,
        maxMarketOrderNotional: num(notional, "market order limit")
      }))
    : null;

  if (discovered && omittedCoins.length) {
    warnings.push("Only 10 markets are returned. Pass coins to read any of the omitted markets.");
  }

  return {
    requestedUser,
    account: user,
    accountRole: role.role,
    checkedAt: new Date().toISOString(),
    selection: discovered ? "current positions and open orders" : "requested markets",
    markets: [...results, ...resolutionErrors],
    omittedCoins,
    accounts: accounts.filter((a): a is NonNullable<typeof a> => a !== null),
    marketOrderLimits,
    ...(unmatchedOrders.length ? { unmatchedOrders } : {}),
    warnings,
    notes: [
      "Reported capacity is a snapshot for each market separately. Markets on the same DEX can share margin, so their maximum sizes cannot be added together.",
      "Each preview is checked independently against the reported maximum size. Limit prices away from the mark price can change the available capacity. No orders are submitted."
    ]
  };
}
