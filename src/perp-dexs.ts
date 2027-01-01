import type { PerpDex, RestClient } from "@siebly/hyperliquid-api";

type DexClient = Pick<
  RestClient,
  | "getPerpDexs"
  | "getPerpAssetContexts"
  | "getPerpDexLimits"
  | "getPerpDexStatus"
  | "getPerpsAtOpenInterestCap"
  | "getSpotMetadata"
  | "getExchangeStatus"
>;

export interface PerpDexQuery {
  dex?: string;
  limit?: number;
  marketLimit?: number;
}

function number(value: string | number | null | undefined): number | null {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function inspectPerpDexs(client: DexClient, query: PerpDexQuery = {}) {
  const [dexs, spot, exchange] = await Promise.all([
    client.getPerpDexs(),
    client.getSpotMetadata().then(
      value => ({ value, error: null }),
      (error: unknown) => ({ value: null, error: message(error) })
    ),
    client.getExchangeStatus().then(
      value => ({ value, error: null }),
      (error: unknown) => ({ value: null, error: message(error) })
    )
  ]);
  const warnings: string[] = [];
  if (spot.error) warnings.push("Spot metadata unavailable: " + spot.error);
  if (exchange.error) warnings.push("Exchange status unavailable: " + exchange.error);

  const entries = dexs.flatMap<{ name: string; fullName: string; index: number; detail: PerpDex | null }>((dex, index) => {
    if (index === 0 && dex === null) return [{ name: "default", fullName: "Hyperliquid", index, detail: null }];
    return dex ? [{ name: dex.name, fullName: dex.fullName, index, detail: dex }] : [];
  });

  let selected = entries;
  if (query.dex !== undefined) {
    const wanted = query.dex.trim().toLowerCase();
    const found = entries.find(entry => entry.name.toLowerCase() === wanted);
    if (!found) throw new Error("Unknown perpetual DEX: " + query.dex + ". Use default or one of: " + entries.filter(e => e.name !== "default").map(e => e.name).join(", "));
    selected = [found];
  }
  const limit = query.limit ?? 10;
  const marketLimit = query.marketLimit ?? 5;
  const page = selected.slice(0, limit);

  async function load(entry: typeof entries[number]) {
    const isDefault = entry.name === "default";
    const params = isDefault ? {} : { dex: entry.name };
    const [markets, caps, limits, status] = await Promise.allSettled([
      client.getPerpAssetContexts(params),
      client.getPerpsAtOpenInterestCap(params),
      isDefault ? Promise.resolve(null) : client.getPerpDexLimits({ dex: entry.name }),
      client.getPerpDexStatus({ dex: isDefault ? "" : entry.name })
    ]);
    const local: string[] = [];
    function value<T>(result: PromiseSettledResult<T>, label: string): T | null {
      if (result.status === "fulfilled") return result.value;
      local.push(label + " unavailable: " + message(result.reason));
      return null;
    }
    const marketData = value(markets, "Market data");
    const capped = value(caps, "Markets at open interest cap");
    const dexLimits = value(limits, "DEX limits");
    const dexStatus = value(status, "DEX deposit status");
    const capMap = new Map((dexLimits?.coinToOiCap ?? []).map(([coin, cap]) => [coin, number(cap)]));
    const cappedSet = new Set(capped ?? []);

    const rows = marketData ? marketData[0].universe.flatMap((asset, index) => {
      if (asset.isDelisted) return [];
      const ctx = marketData[1][index];
      const mark = number(ctx?.markPx);
      const oi = number(ctx?.openInterest);
      const openInterest = mark !== null && oi !== null ? mark * oi : null;
      const cap = capMap.get(asset.name) ?? capMap.get(entry.name + ":" + asset.name) ?? null;
      return [{
        coin: asset.name,
        openInterestNotional: openInterest,
        volume24h: number(ctx?.dayNtlVlm),
        openInterestCap: cap,
        capUsedPct: openInterest !== null && cap !== null && cap > 0 ? openInterest / cap * 100 : null,
        atOpenInterestCap: capped === null ? null : cappedSet.has(asset.name) || cappedSet.has(entry.name + ":" + asset.name)
      }];
    }) : null;
    const sum = (key: "openInterestNotional" | "volume24h"): number | null => {
      if (!rows) return null;
      let total = 0;
      for (const row of rows) {
        const v = row[key];
        if (v === null) return null;
        total += v;
      }
      return total;
    };
    const openInterestNotional = sum("openInterestNotional");
    const totalCap = number(dexLimits?.totalOiCap);
    const collateralIndex = marketData?.[0].collateralToken;
    const collateral = spot.value?.tokens.find(token => token.index === collateralIndex);

    return {
      dex: entry.name,
      fullName: entry.fullName,
      index: entry.index,
      type: isDefault ? "default" : "HIP-3",
      deployer: entry.detail?.deployer ?? null,
      collateralToken: collateralIndex === undefined ? null : { index: collateralIndex, name: collateral?.name ?? null },
      activeMarkets: rows?.length ?? null,
      delistedMarkets: marketData ? marketData[0].universe.filter(asset => asset.isDelisted).length : null,
      openInterestNotional,
      volume24h: sum("volume24h"),
      netDeposits: number(dexStatus?.totalNetDeposit),
      limits: dexLimits ? {
        totalOpenInterestCap: totalCap,
        openInterestSizeCapPerMarket: number(dexLimits.oiSzCapPerPerp),
        maxTransferNotional: number(dexLimits.maxTransferNtl),
        totalCapUsedPct: openInterestNotional !== null && totalCap !== null && totalCap > 0
          ? openInterestNotional / totalCap * 100 : null
      } : null,
      marketsAtOpenInterestCap: capped,
      topMarkets: rows ? [...rows].sort((a, b) => (b.openInterestNotional ?? -1) - (a.openInterestNotional ?? -1)).slice(0, marketLimit) : null,
      warnings: local
    };
  }

  const results: Awaited<ReturnType<typeof load>>[] = [];
  for (let i = 0; i < page.length; i += 3) {
    results.push(...await Promise.all(page.slice(i, i + 3).map(load)));
  }
  return {
    exchangeStatus: exchange.value,
    totalDexs: entries.length,
    dexs: results,
    truncated: selected.length > page.length,
    warnings
  };
}
