import type { AllMidsResponse, Outcome, OutcomeMetadata, OutcomeQuestion, RestClient } from "@siebly/hyperliquid-api";

type MarketClient = Pick<RestClient, "getOutcomeMetadata" | "getAllMids">;

function price(mids: AllMidsResponse, coin: string): number | null {
  const raw = mids[coin];
  if (raw === undefined || raw === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function sides(outcome: Outcome, mids: AllMidsResponse) {
  return outcome.sideSpecs.map((side, index) => {
    const encoding = outcome.outcome * 10 + index;
    return {
      side: index,
      name: side.name.replace(/^template:/, ""),
      coin: "#" + encoding,
      token: "+" + encoding,
      assetId: 100_000_000 + encoding,
      midPrice: price(mids, "#" + encoding)
    };
  });
}

function questionMap(meta: OutcomeMetadata): Map<number, OutcomeQuestion> {
  const map = new Map<number, OutcomeQuestion>();
  for (const q of meta.questions) {
    for (const id of [...q.namedOutcomes, ...q.settledNamedOutcomes, q.fallbackOutcome]) map.set(id, q);
  }
  return map;
}

function page<T>(items: T[], limit: number, offset: number) {
  const selected = items.slice(offset, offset + limit);
  const end = offset + selected.length;
  return { total: items.length, offset, count: selected.length, nextOffset: end < items.length ? end : null, selected };
}

export async function listPredictionMarkets(
  client: MarketClient,
  options: { search?: string; venue?: string; question?: number; limit: number; offset: number }
) {
  const [meta, mids] = await Promise.all([client.getOutcomeMetadata(), client.getAllMids()]);
  const questions = questionMap(meta);
  const terms = (options.search ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const matching = meta.outcomes.filter(o => {
    if (options.venue !== undefined && o.venue !== options.venue) return false;
    const q = questions.get(o.outcome);
    if (options.question !== undefined && q?.question !== options.question) return false;
    const text = [o.name, o.description, q?.name ?? "", q?.description ?? "", String(o.outcome)].join(" ").toLowerCase();
    return terms.every(term => text.includes(term));
  }).sort((a, b) => a.outcome - b.outcome);
  const { selected, ...pagination } = page(matching, options.limit, options.offset);
  return {
    ...pagination,
    availableVenues: [...new Set(meta.outcomes.flatMap(o => o.venue ? [o.venue] : []))].sort(),
    markets: selected.map(o => {
      const q = questions.get(o.outcome);
      return {
        outcome: o.outcome,
        name: o.name,
        description: o.description,
        venue: o.venue ?? null,
        quoteToken: o.quoteToken,
        question: q ? { question: q.question, name: q.name, description: q.description } : null,
        sides: sides(o, mids)
      };
    })
  };
}

export async function inspectPredictionMarket(
  client: MarketClient & Pick<RestClient, "getSettledOutcome" | "getOrderBook" | "getRecentTrades">,
  outcome: number,
  depth: number
) {
  const selected = await client.getOutcomeMetadata();
  const active = selected.outcomes.find(o => o.outcome === outcome);
  if (!active) {
    const settled = await client.getSettledOutcome({ outcome });
    if (!settled) throw new Error("No Hyperliquid prediction market found for outcome " + outcome + ".");
    const fraction = Number(settled.settleFraction);
    return {
      outcome,
      status: "settled" as const,
      name: settled.spec.name,
      description: settled.spec.description,
      quoteToken: settled.spec.quoteToken,
      settleFraction: fraction,
      details: settled.details,
      question: settled.question ?? null,
      payoutsPerToken: settled.spec.sideSpecs.map((s, side) => ({
        side,
        name: s.name.replace(/^template:/, ""),
        payout: side === 0 ? fraction : 1 - fraction
      }))
    };
  }
  const first = "#" + outcome * 10;
  const [mids, book, trades] = await Promise.all([
    client.getAllMids(),
    client.getOrderBook({ coin: first }),
    client.getRecentTrades({ coin: first })
  ]);
  const q = questionMap(selected).get(outcome);
  const outcomes = new Map(selected.outcomes.map(o => [o.outcome, o]));
  return {
    outcome,
    status: "active" as const,
    name: active.name,
    description: active.description,
    venue: active.venue ?? null,
    quoteToken: active.quoteToken,
    sides: sides(active, mids),
    orderBook: book ? {
      coin: first,
      time: book.time,
      bids: book.levels[0].slice(0, depth),
      asks: book.levels[1].slice(0, depth)
    } : null,
    recentTrades: trades.slice(0, 10).map(t => ({
      time: t.time,
      coin: t.coin,
      side: t.side === "B" ? "buy" : "sell",
      price: t.px,
      size: t.sz
    })),
    question: q ? {
      question: q.question,
      name: q.name,
      description: q.description,
      fallbackOutcome: q.fallbackOutcome,
      outcomes: q.namedOutcomes.map(id => ({
        outcome: id,
        name: outcomes.get(id)?.name ?? null,
        description: outcomes.get(id)?.description ?? null,
        firstSidePrice: price(mids, "#" + id * 10)
      })),
      settledOutcomes: q.settledNamedOutcomes
    } : null
  };
}

export async function predictionAccount(
  client: MarketClient & Pick<RestClient, "getSpotBalances" | "getFrontendOpenOrders" | "getSettledOutcome">,
  user: string,
  limit: number,
  offset: number
) {
  const [meta, mids, balances, orders] = await Promise.all([
    client.getOutcomeMetadata(),
    client.getAllMids(),
    client.getSpotBalances({ user }),
    client.getFrontendOpenOrders({ user })
  ]);
  const active = new Map(meta.outcomes.map(o => [o.outcome, o]));
  const tokens = balances.balances.flatMap(b => {
    const m = /^\+(\d+)$/.exec(b.coin);
    if (!m) return [];
    const encoding = Number(m[1]);
    if (!Number.isSafeInteger(encoding) || encoding % 10 > 1 || Number(b.total) === 0) return [];
    return [{ balance: b, outcome: Math.floor(encoding / 10), side: encoding % 10 }];
  });
  // Fetch settlement data only for the requested page to keep public API usage bounded.
  const { selected, ...pagination } = page(tokens, limit, offset);
  const settlementIds = [...new Set(selected.filter(t => !active.has(t.outcome)).map(t => t.outcome))];
  const settlements = new Map<number, Awaited<ReturnType<typeof client.getSettledOutcome>>>();
  for (let i = 0; i < settlementIds.length; i += 3) {
    await Promise.all(settlementIds.slice(i, i + 3).map(async id => {
      settlements.set(id, await client.getSettledOutcome({ outcome: id }));
    }));
  }
  const holdings = selected.map(({ balance, outcome, side }) => {
    const settled = settlements.get(outcome);
    const spec = active.get(outcome) ?? settled?.spec;
    const valuePerToken = settled
      ? side === 0 ? Number(settled.settleFraction) : 1 - Number(settled.settleFraction)
      : active.has(outcome) ? price(mids, "#" + (outcome * 10 + side)) : null;
    const total = Number(balance.total);
    const oppositeId = outcome * 10 + (1 - side);
    const opposite = balances.balances.find(b => b.coin === "+" + oppositeId);
    return {
      outcome,
      name: spec?.name ?? null,
      description: spec?.description ?? null,
      status: active.has(outcome) ? "active" : settled ? "settled" : "unknown",
      side: spec?.sideSpecs[side]?.name.replace(/^template:/, "") ?? String(side),
      token: balance.coin,
      quoteToken: spec?.quoteToken ?? null,
      total,
      held: Number(balance.hold),
      price: valuePerToken,
      value: valuePerToken === null ? null : total * valuePerToken,
      entryValue: Number(balance.entryNtl),
      mergeable: opposite
        ? Math.max(0, Math.min(total - Number(balance.hold), Number(opposite.total) - Number(opposite.hold)))
        : 0
    };
  });
  const openOrders = orders.filter(o => /^#\d+$/.test(o.coin));
  return {
    user,
    ...pagination,
    holdings,
    openOrderCount: openOrders.length,
    openOrders: openOrders.slice(0, 50).map(o => ({
      orderId: o.oid,
      coin: o.coin,
      side: o.side === "B" ? "buy" : "sell",
      price: o.limitPx,
      remaining: o.sz,
      time: o.timestamp
    }))
  };
}

export async function twapHistory(
  client: Pick<RestClient, "getTwapHistory" | "getUserTwapSliceFills">,
  user: string,
  options: { coin?: string; limit: number; offset: number }
) {
  const [history, fills] = await Promise.all([
    client.getTwapHistory({ user }),
    client.getUserTwapSliceFills({ user })
  ]);
  const filtered = history
    .filter(h => options.coin === undefined || h.state.coin === options.coin)
    .sort((a, b) => b.time - a.time);
  const latest = new Map<string, typeof history[number]>();
  for (const h of filtered) {
    const key = h.twapId !== undefined
      ? "id:" + h.twapId
      : [h.state.coin, h.state.timestamp, h.state.side, h.state.sz].join(":");
    if (!latest.has(key)) latest.set(key, h);
  }
  const { selected, ...pagination } = page([...latest.values()], options.limit, options.offset);
  const related = fills
    .filter(f => options.coin === undefined || f.fill.coin === options.coin)
    .sort((a, b) => b.fill.time - a.fill.time);
  return {
    user,
    ...pagination,
    orders: selected.map(h => {
      const s = h.state;
      const executedSz = Number(s.executedSz);
      const size = Number(s.sz);
      return {
        twapId: h.twapId ?? null,
        coin: s.coin,
        side: s.side === "B" ? "buy" : "sell",
        status: h.status,
        startedAt: new Date(s.timestamp).toISOString(),
        updatedAt: new Date(h.time < 1e12 ? h.time * 1000 : h.time).toISOString(), // Hyperliquid returns TWAP history times in seconds
        minutes: s.minutes,
        size,
        executedSize: executedSz,
        executedValue: Number(s.executedNtl),
        averagePrice: executedSz > 0 ? Number((Number(s.executedNtl) / executedSz).toFixed(8)) : null,
        executedPercent: size > 0 ? executedSz / size * 100 : null,
        reduceOnly: s.reduceOnly,
        randomised: s.randomize,
        trigger: s.trigger ?? null,
        stopPrice: s.stopPx ?? null
      };
    }),
    recentFillCount: related.length,
    recentFills: related.slice(0, options.limit).map(f => ({
      twapId: f.twapId,
      time: new Date(f.fill.time).toISOString(),
      coin: f.fill.coin,
      side: f.fill.side === "B" ? "buy" : "sell",
      price: Number(f.fill.px),
      size: Number(f.fill.sz)
    }))
  };
}
