import type { RestClient } from "@siebly/hyperliquid-api";

type History = Awaited<ReturnType<RestClient["getOrderHistory"]>>;
type SpotMeta = Awaited<ReturnType<RestClient["getSpotMetadata"]>>;

function page<T>(items: T[], limit: number, offset: number) {
  return {
    total: items.length,
    offset,
    nextOffset: offset + limit < items.length ? offset + limit : null,
    items: items.slice(offset, offset + limit)
  };
}

function numeric(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function summariseOrderHistory(history: History) {
  const sorted = [...history].sort((a, b) => b.statusTimestamp - a.statusTimestamp);
  const latest = new Map<number, History[number]>();
  for (const entry of sorted) {
    if (!latest.has(entry.order.oid)) latest.set(entry.order.oid, entry);
  }
  return [...latest.values()];
}

export async function orderHistory(
  client: RestClient,
  user: string,
  opts: { coin?: string; status?: string; side?: "buy" | "sell"; limit: number; offset: number }
) {
  const history = await client.getOrderHistory({ user });
  const orders = summariseOrderHistory(history).filter(entry =>
    (opts.coin === undefined || entry.order.coin === opts.coin) &&
    (opts.status === undefined || entry.status.toLowerCase() === opts.status.toLowerCase()) &&
    (opts.side === undefined || entry.order.side === (opts.side === "buy" ? "B" : "A"))
  );
  const statusCounts: Record<string, number> = {};
  for (const entry of orders) statusCounts[entry.status] = (statusCounts[entry.status] ?? 0) + 1;
  return {
    user,
    ...page(orders.map(entry => ({
      oid: entry.order.oid,
      cloid: entry.order.cloid ?? null,
      coin: entry.order.coin,
      side: entry.order.side === "B" ? "buy" : "sell",
      status: entry.status,
      createdAt: new Date(entry.order.timestamp).toISOString(),
      statusAt: new Date(entry.statusTimestamp).toISOString(),
      orderType: entry.order.orderType,
      limitPx: entry.order.limitPx,
      originalSize: entry.order.origSz,
      remainingSize: entry.order.sz,
      timeInForce: entry.order.tif,
      reduceOnly: entry.order.reduceOnly,
      isTrigger: entry.order.isTrigger,
      triggerPrice: entry.order.isTrigger ? entry.order.triggerPx : null,
      triggerCondition: entry.order.isTrigger ? entry.order.triggerCondition : null,
      ...(entry.order.children?.length ? { children: entry.order.children } : {})
    })), opts.limit, opts.offset),
    statusCounts,
    retrievedStatusChanges: history.length,
    historyAtLimit: history.length >= 2000,
    note: "Hyperliquid returns at most the latest 2,000 order status changes. Each order is shown with its latest status."
  };
}

export async function orderDetails(client: RestClient, user: string, id: string | number) {
  const result = await client.getOrderStatus({ user, oid: id });
  if (result.status === "unknownOid") {
    const fills = await client.getUserFills({ user, aggregateByTime: false });
    const matched = /^[0-9]+$/.test(String(id))
      ? fills.filter(fill => String(fill.oid) === String(id))
      : [];
    return {
      user,
      orderId: id,
      found: false,
      fills: matched.slice(0, 50),
      fillCount: matched.length
    };
  }
  const fills = await client.getUserFills({ user, aggregateByTime: false });
  const matched = fills.filter(fill => fill.oid === result.order.order.oid);
  let quantity = 0;
  let notional = 0;
  for (const fill of matched) {
    quantity += Number(fill.sz);
    notional += Number(fill.sz) * Number(fill.px);
  }
  return {
    user,
    orderId: id,
    found: true,
    status: result.order.status,
    statusAt: new Date(result.order.statusTimestamp).toISOString(),
    order: result.order.order,
    execution: {
      fillCount: matched.length,
      retrievedFilledQuantity: quantity,
      averageFillPrice: quantity > 0 ? notional / quantity : null,
      fills: matched.slice(0, 50),
      hasMoreFills: matched.length > 50
    }
  };
}

function resolveToken(meta: SpotMeta, requested: string): SpotMeta["tokens"][number] {
  const value = requested.trim();
  if (/^0x[0-9a-fA-F]+$/.test(value)) {
    const token = meta.tokens.find(t => t.tokenId.toLowerCase() === value.toLowerCase());
    if (token) return token;
    throw new Error('Unknown Hyperliquid token ID "' + requested + '".');
  }
  if (value.includes("/") || value.startsWith("@")) {
    const tokens = new Map(meta.tokens.map(t => [t.index, t]));
    const pair = meta.universe.find(p => {
      const base = tokens.get(p.tokens[0]);
      const quote = tokens.get(p.tokens[1]);
      return p.name.toUpperCase() === value.toUpperCase() ||
        ("@" + p.index) === value ||
        (base && quote && (base.name + "/" + quote.name).toUpperCase() === value.toUpperCase());
    });
    const base = pair ? tokens.get(pair.tokens[0]) : undefined;
    if (base) return base;
    throw new Error('Unknown Hyperliquid Spot pair "' + requested + '".');
  }
  const matches = meta.tokens.filter(t => t.name.toUpperCase() === value.toUpperCase());
  if (matches.length === 1 && matches[0]) return matches[0];
  if (matches.length > 1) {
    throw new Error('Several Hyperliquid tokens are named "' + requested + '". Use a token ID: ' + matches.map(t => t.tokenId).join(", ") + ".");
  }
  throw new Error('Unknown Hyperliquid token "' + requested + '". Use get_spot_markets to find token names and IDs.');
}

export async function tokenDetails(client: RestClient, requested: string) {
  const meta = await client.getSpotMetadata();
  const token = resolveToken(meta, requested);
  const details = await client.getTokenDetails({ tokenId: token.tokenId });
  const tokens = new Map(meta.tokens.map(t => [t.index, t.name]));
  const price = numeric(details.markPx);
  const previous = numeric(details.prevDayPx);
  const circulating = numeric(details.circulatingSupply);
  const total = numeric(details.totalSupply);
  const balances = [...details.nonCirculatingUserBalances]
    .sort((a, b) => Number(b[1]) - Number(a[1]));
  return {
    tokenId: token.tokenId,
    index: token.index,
    name: details.name,
    fullName: token.fullName,
    evmContract: token.evmContract,
    deployer: details.deployer,
    deployTime: details.deployTime,
    markPx: details.markPx,
    midPx: details.midPx,
    prevDayPx: details.prevDayPx,
    change24hPercent: price !== null && previous ? (price - previous) / previous * 100 : null,
    totalSupply: details.totalSupply,
    circulatingSupply: details.circulatingSupply,
    maxSupply: details.maxSupply,
    futureEmissions: details.futureEmissions,
    circulatingPercent: circulating !== null && total ? circulating / total * 100 : null,
    circulatingMarketCap: price !== null && circulating !== null ? price * circulating : null,
    szDecimals: details.szDecimals,
    weiDecimals: details.weiDecimals,
    seededUsdc: details.seededUsdc,
    markets: meta.universe
      .filter(p => p.tokens.includes(token.index))
      .map(p => ({
        coin: p.name,
        pair: (tokens.get(p.tokens[0]) ?? String(p.tokens[0])) + "/" + (tokens.get(p.tokens[1]) ?? String(p.tokens[1]))
      })),
    nonCirculatingAccounts: balances.length,
    largestNonCirculatingBalances: balances.slice(0, 10).map(([user, amount]) => ({ user, amount })),
    genesis: details.genesis
      ? {
          recipientCount: details.genesis.userBalances.length,
          existingTokenBalances: details.genesis.existingTokenBalances
        }
      : null
  };
}

export async function lending(
  client: RestClient,
  opts: { token?: string; user?: string; interestDays: number }
) {
  const [meta, reserves] = await Promise.all([
    client.getSpotMetadata(),
    client.getAllBorrowLendReserveStates()
  ]);
  const tokens = new Map(meta.tokens.map(t => [t.index, t]));
  const selected = opts.token === undefined ? undefined : resolveToken(meta, opts.token);
  const markets = reserves
    .filter(([index]) => !selected || index === selected.index)
    .map(([index, state]) => ({
      tokenIndex: index,
      token: tokens.get(index)?.name ?? String(index),
      tokenId: tokens.get(index)?.tokenId ?? null,
      ...state
    }));
  if (!opts.user) return { markets };

  const now = Date.now();
  const [account, interest] = await Promise.all([
    client.getUserBorrowLendState({ user: opts.user }),
    opts.interestDays > 0
      ? client.getUserBorrowLendInterest({
          user: opts.user,
          startTime: now - opts.interestDays * 86_400_000,
          endTime: now
        })
      : Promise.resolve([])
  ]);
  const positions = account.tokenToState
    .filter(([index]) => !selected || index === selected.index)
    .map(([index, state]) => ({
      tokenIndex: index,
      token: tokens.get(index)?.name ?? String(index),
      ...state
    }));
  const entries = interest
    .filter(i => !selected ||
      i.token === String(selected.index) ||
      i.token.toUpperCase() === selected.name.toUpperCase())
    .sort((a, b) => b.time - a.time);
  const totals = new Map<string, { token: string; borrowedInterest: number; supplyInterest: number }>();
  for (const i of entries) {
    const label = /^\d+$/.test(i.token) ? (tokens.get(Number(i.token))?.name ?? i.token) : i.token;
    const current = totals.get(label) ?? { token: label, borrowedInterest: 0, supplyInterest: 0 };
    current.borrowedInterest += Number(i.borrow);
    current.supplyInterest += Number(i.supply);
    totals.set(label, current);
  }
  return {
    markets,
    account: {
      user: opts.user,
      health: account.health,
      healthFactor: account.healthFactor,
      positions,
      interestDays: opts.interestDays,
      interestTotals: [...totals.values()],
      interestCount: entries.length,
      recentInterest: entries.slice(0, 20)
    }
  };
}
