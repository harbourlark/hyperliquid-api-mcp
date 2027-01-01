import type { RestClient } from "@siebly/hyperliquid-api";

type SearchClient = Pick<
  RestClient,
  | "getPerpDexs"
  | "getPerpAssetContexts"
  | "getPerpCategories"
  | "getConcisePerpAnnotations"
  | "getPerpAnnotation"
>;

export type MarketSort =
  | "relevance"
  | "volume"
  | "openInterest"
  | "gainers"
  | "losers"
  | "name";

export interface MarketSearchQuery {
  query?: string;
  category?: string;
  dexs?: string[];
  minVolume?: number;
  includeDelisted?: boolean;
  sort?: MarketSort;
  limit?: number;
  offset?: number;
  includeDescriptions?: boolean;
}

function numeric(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normaliseCategory(value: string): string {
  const v = value.trim().toLowerCase();
  return v === "stock" ? "stocks" : v;
}

async function inBatches<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: "fulfilled", value: await fn(items[index] as T) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

export async function searchMarkets(client: SearchClient, options: MarketSearchQuery = {}) {
  const [dexList, categoryResult, annotationResult] = await Promise.all([
    client.getPerpDexs(),
    client.getPerpCategories().then(
      value => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    ),
    client.getConcisePerpAnnotations().then(
      value => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    )
  ]);
  const warnings: string[] = [];
  if (!categoryResult.ok) warnings.push("Market categories unavailable: " + message(categoryResult.error));
  if (!annotationResult.ok) warnings.push("Market annotations unavailable: " + message(annotationResult.error));

  const available = dexList.map(d => ({
    dex: d?.name ?? "",
    name: d?.fullName ?? "Hyperliquid"
  }));
  let selected = available;
  if (options.dexs) {
    const names: string[] = [];
    for (const requested of options.dexs) {
      const r = requested.trim().toLowerCase();
      const wanted = r === "default" || r === "hyperliquid" ? "" : r;
      const found = available.find(d => d.dex.toLowerCase() === wanted);
      if (!found) {
        throw new Error(
          "Unknown perpetual DEX: " + requested + ". Available DEXs: " +
          available.map(d => d.dex || "default").join(", ")
        );
      }
      names.push(found.dex);
    }
    selected = available.filter(d => names.includes(d.dex));
  }

  const categories = new Map<string, string>();
  if (categoryResult.ok) {
    for (const [coin, category] of categoryResult.value) {
      categories.set(coin, normaliseCategory(category));
    }
  }
  const annotations = new Map(
    annotationResult.ok ? annotationResult.value : []
  );

  const responses = await inBatches(selected, 4, async d =>
    client.getPerpAssetContexts(d.dex ? { dex: d.dex } : {})
  );
  type Market = {
    coin: string;
    dex: string;
    category: string | null;
    displayName: string | null;
    keywords: string[];
    delisted: boolean;
    maxLeverage: number;
    sizeDecimals: number;
    markPrice: number | null;
    change24hPct: number | null;
    volume24h: number | null;
    openInterest: number | null;
    openInterestNotional: number | null;
    fundingRate: number | null;
  };
  const markets: Market[] = [];
  let successfulDexs = 0;
  responses.forEach((response, index) => {
    const d = selected[index];
    if (!d) return;
    if (response.status === "rejected") {
      warnings.push("Markets unavailable for " + (d.dex || "default") + ": " + message(response.reason));
      return;
    }
    successfulDexs++;
    const [meta, contexts] = response.value;
    meta.universe.forEach((asset, i) => {
      const annotation = annotations.get(asset.name);
      const ctx = contexts[i];
      const mark = numeric(ctx?.markPx);
      const previous = numeric(ctx?.prevDayPx);
      const oi = numeric(ctx?.openInterest);
      const category = categories.get(asset.name) ??
        (annotation?.category ? normaliseCategory(annotation.category) : null);
      markets.push({
        coin: asset.name,
        dex: d.dex,
        category,
        displayName: annotation?.displayName ?? null,
        keywords: annotation?.keywords ?? [],
        delisted: asset.isDelisted === true,
        maxLeverage: asset.maxLeverage,
        sizeDecimals: asset.szDecimals,
        markPrice: mark,
        change24hPct: mark !== null && previous !== null && previous > 0
          ? (mark - previous) / previous * 100
          : null,
        volume24h: numeric(ctx?.dayNtlVlm),
        openInterest: oi,
        openInterestNotional: oi !== null && mark !== null ? oi * mark : null,
        fundingRate: numeric(ctx?.funding)
      });
    });
  });
  if (selected.length > 0 && successfulDexs === 0) {
    throw new Error("No perpetual DEX could be read. " + warnings.join("; "));
  }

  const visible = markets.filter(m =>
    (options.includeDelisted || !m.delisted) &&
    (options.minVolume === undefined || (m.volume24h !== null && m.volume24h >= options.minVolume))
  );
  const counts = new Map<string, number>();
  for (const m of visible) {
    const key = m.category ?? "uncategorised";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const query = (options.query ?? "").trim().toLowerCase();
  const terms = query.split(/\s+/).filter(Boolean);
  const category = options.category ? normaliseCategory(options.category) : undefined;

  const matched = visible.flatMap(m => {
    if (category && (m.category ?? "uncategorised") !== category) return [];
    const coin = m.coin.toLowerCase();
    const base = coin.includes(":") ? coin.slice(coin.indexOf(":") + 1) : coin;
    const display = (m.displayName ?? "").toLowerCase();
    const text = [coin, display, m.category ?? "", ...m.keywords.map(k => k.toLowerCase())].join(" ");
    if (!terms.every(t => text.includes(t))) return [];
    const score = !query ? 0
      : coin === query ? 100
      : base === query ? 90
      : display === query ? 80
      : coin.startsWith(query) || base.startsWith(query) ? 60
      : coin.includes(query) || display.includes(query) ? 40
      : 20;
    return [{ market: m, score }];
  });

  const sort = options.sort ?? (query ? "relevance" : "volume");
  function descending(a: number | null, b: number | null): number {
    if (a === null) return b === null ? 0 : 1;
    if (b === null) return -1;
    return b - a;
  }
  matched.sort((a, b) => {
    const x = a.market;
    const y = b.market;
    let order = 0;
    switch (sort) {
      case "relevance": order = b.score - a.score; break;
      case "volume": order = descending(x.volume24h, y.volume24h); break;
      case "openInterest": order = descending(x.openInterestNotional, y.openInterestNotional); break;
      case "gainers": order = descending(x.change24hPct, y.change24hPct); break;
      case "losers":
        order = x.change24hPct === null
          ? (y.change24hPct === null ? 0 : 1)
          : y.change24hPct === null ? -1 : x.change24hPct - y.change24hPct;
        break;
      case "name": order = x.coin.localeCompare(y.coin); break;
    }
    return order || descending(x.volume24h, y.volume24h) || x.coin.localeCompare(y.coin);
  });

  const limit = options.limit ?? 20;
  const offset = options.offset ?? 0;
  const page = matched.slice(offset, offset + limit).map(m => m.market);
  let result: Array<Market & { description?: string | null }> = page;
  if (options.includeDescriptions) {
    if (limit > 10) {
      throw new Error("Set limit to 10 or fewer when includeDescriptions is true.");
    }
    const descriptions = await inBatches(page, 4, m => client.getPerpAnnotation({ coin: m.coin }));
    result = page.map((m, i) => {
      const d = descriptions[i];
      if (d?.status === "fulfilled") return { ...m, description: d.value?.description ?? null };
      warnings.push(
        "Description unavailable for " + m.coin + ": " +
        (d?.status === "rejected" ? message(d.reason) : "no response")
      );
      return { ...m, description: null };
    });
  }

  return {
    total: matched.length,
    offset,
    limit,
    nextOffset: offset + page.length < matched.length ? offset + page.length : null,
    sort,
    searchedDexs: selected.filter((_, i) => responses[i]?.status === "fulfilled").map(d => d.dex),
    categories: [...counts.entries()]
      .map(([name, count]) => ({ category: name, markets: count }))
      .sort((a, b) => b.markets - a.markets || a.category.localeCompare(b.category)),
    markets: result,
    warnings
  };
}
