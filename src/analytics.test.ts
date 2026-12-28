import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateSlippage, rankFundingRates, orderBookImbalance } from "./analytics.js";

const book = {
  coin: "TEST",
  time: 1_700_000_000_000,
  levels: [
    [
      { px: "99.9", sz: "10", n: 2 },
      { px: "99.8", sz: "20", n: 3 },
      { px: "99.0", sz: "50", n: 1 }
    ],
    [
      { px: "100.1", sz: "5", n: 1 },
      { px: "100.2", sz: "10", n: 2 },
      { px: "101.0", sz: "100", n: 4 }
    ]
  ] as [{ px: string; sz: string; n: number }[], { px: string; sz: string; n: number }[]]
};

test("buy by size walks asks and computes VWAP", () => {
  const r = estimateSlippage(book, { coin: "TEST", side: "buy", size: 10 });
  // 5 @ 100.1 + 5 @ 100.2 = 1001.5 notional over 10 units
  assert.equal(r.vwapFillPrice, 100.15);
  assert.equal(r.levelsWalked, 2);
  assert.equal(r.fullyFilled, true);
  assert.equal(r.bestBid, 99.9);
  assert.equal(r.bestAsk, 100.1);
  assert.equal(r.midPrice, 100);
  assert.equal(r.spreadBps, 20);
  assert.equal(r.estimatedSlippageBps, 15);
  assert.equal(r.priceImpactBps, 4.995);
  assert.equal(r.worstFillPrice, 100.2);
  assert.equal(r.estimatedTakerFeeUsd, 0.4507);
  assert.equal(r.estimatedMakerFeeUsd, 0.1502);
});

test("sell by size walks bids", () => {
  const r = estimateSlippage(book, { coin: "TEST", side: "sell", size: 15 });
  // 10 @ 99.9 + 5 @ 99.8 = 1498 notional over 15 units
  assert.equal(r.vwapFillPrice, 99.86666667);
  assert.equal(r.levelsWalked, 2);
  assert.ok(r.estimatedSlippageBps > 0, "selling below mid is positive slippage");
});

test("buy by USD notional fills partial levels", () => {
  const r = estimateSlippage(book, { coin: "TEST", side: "buy", notionalUsd: 1001 });
  assert.ok(Math.abs(r.filledNotionalUsd - 1001) < 0.01);
  assert.equal(r.fullyFilled, true);
  assert.equal(r.levelsWalked, 2);
  assert.ok(r.vwapFillPrice > 100.1 && r.vwapFillPrice < 100.2);
  assert.equal(r.unfilledNotionalUsd, 0);
});

test("small order fills at the touch with zero price impact", () => {
  const r = estimateSlippage(book, { coin: "TEST", side: "buy", size: 1 });
  assert.equal(r.vwapFillPrice, 100.1);
  assert.equal(r.priceImpactBps, 0);
  assert.equal(r.levelsWalked, 1);
});

test("order larger than visible depth reports unfilled remainder", () => {
  const r = estimateSlippage(book, { coin: "TEST", side: "buy", size: 1000 });
  assert.equal(r.fullyFilled, false);
  assert.equal(r.filledSize, 115);
  assert.equal(r.unfilledSize, 885);
  assert.equal(r.levelsWalked, 3);
});

test("rejects missing or conflicting size inputs", () => {
  assert.throws(() => estimateSlippage(book, { coin: "TEST", side: "buy" }), /exactly one/);
  assert.throws(() => estimateSlippage(book, { coin: "TEST", side: "buy", size: 1, notionalUsd: 1 }), /exactly one/);
  assert.throws(() => estimateSlippage(book, { coin: "TEST", side: "buy", size: 0 }), /greater than 0/);
});

const markets = [
  { coin: "AAA", funding: "0.0001", markPx: "10", openInterest: "1000", dayNtlVlm: "5000000" },
  { coin: "BBB", funding: "0.00005", markPx: "2", openInterest: "100", dayNtlVlm: "1000" },
  { coin: "CCC", funding: "-0.0002", markPx: "5", openInterest: "2000", dayNtlVlm: "3000000" },
  { coin: "DDD", funding: "-0.00001", markPx: "1", openInterest: "10", dayNtlVlm: "100" },
  { coin: "EEE", funding: "0.0003", markPx: "1", openInterest: "10", dayNtlVlm: "100", isDelisted: true },
  { coin: "FFF", funding: "0", markPx: "1", openInterest: "10", dayNtlVlm: "100" }
];

test("ranks highest positive and most negative funding", () => {
  const r = rankFundingRates(markets);
  assert.equal(r.marketsScreened, 5);
  assert.deepEqual(r.highestPositive.map(x => x.coin), ["AAA", "BBB"]);
  assert.deepEqual(r.mostNegative.map(x => x.coin), ["CCC", "DDD"]);
  assert.equal(r.highestPositive[0].fundingRateAnnualisedPct, 87.6);
  assert.equal(r.highestPositive[0].fundingRateHourlyPct, 0.01);
  assert.equal(r.highestPositive[0].openInterestUsd, 10000);
  assert.equal(r.highestPositive[0].carrySide, "short receives funding");
  assert.equal(r.mostNegative[0].carrySide, "long receives funding");
});

test("funding filters by volume and limit", () => {
  const r = rankFundingRates(markets, { minDayNotionalVolumeUsd: 1_000_000, limit: 1 });
  assert.deepEqual(r.highestPositive.map(x => x.coin), ["AAA"]);
  assert.deepEqual(r.mostNegative.map(x => x.coin), ["CCC"]);
  const oi = rankFundingRates(markets, { minOpenInterestUsd: 5_000 });
  assert.deepEqual(oi.mostNegative.map(x => x.coin), ["CCC"]);
});

test("order book imbalance by depth", () => {
  const r = orderBookImbalance(book, { depth: 2 });
  // bids: 10*99.9 + 20*99.8 = 2995; asks: 5*100.1 + 10*100.2 = 1502.5
  assert.equal(r.bids.notionalUsd, 2995);
  assert.equal(r.asks.notionalUsd, 1502.5);
  assert.equal(r.imbalance, 0.3319);
  assert.equal(r.pressure, "bid heavy");
  assert.equal(r.spreadBps, 20);
  assert.equal(r.band, undefined);
});

test("order book imbalance within a price band", () => {
  const r = orderBookImbalance(book, { depth: 20, bandBps: 50 }) as ReturnType<typeof orderBookImbalance> & { band: { bids: { levels: number }; asks: { levels: number } } };
  // 50 bps band: 99.5 to 100.5, so 99.0 and 101.0 levels are excluded
  assert.equal(r.band.bids.levels, 2);
  assert.equal(r.band.asks.levels, 2);
});

test("balanced book is labelled balanced", () => {
  const r = orderBookImbalance({ coin: "X", time: 0, levels: [[{ px: "99", sz: "1" }], [{ px: "101", sz: "1" }]] });
  assert.equal(r.pressure, "balanced");
});

import { MarketDirectory, delistedMessage, formatError, isEmptyBook } from "./symbols.js";
import type { RestClient } from "@siebly/hyperliquid-api";

// Offline stand-in for the SDK client: resolveAsset behaves like @siebly/hyperliquid-api 1.2.0.
const assets: Record<string, { assetId: number; canonicalName: string; kind: "perp" | "spot" | "hip3" | "outcome" }> = {
  BTC: { assetId: 0, canonicalName: "BTC", kind: "perp" },
  KPEPE: { assetId: 15, canonicalName: "kPEPE", kind: "perp" },
  MATIC: { assetId: 3, canonicalName: "MATIC", kind: "perp" },
  "HYPE/USDC": { assetId: 10107, canonicalName: "@107", kind: "spot" },
  "@107": { assetId: 10107, canonicalName: "@107", kind: "spot" },
  "XYZ:NVDA": { assetId: 110002, canonicalName: "xyz:NVDA", kind: "hip3" },
  "XYZ:URANIUM": { assetId: 110003, canonicalName: "xyz:URANIUM", kind: "hip3" },
  "#538920": { assetId: 100538920, canonicalName: "#538920", kind: "outcome" }
};
const fakeClient = {
  async resolveAsset(id: string | number) {
    const hit = assets[String(id).toUpperCase()];
    if (!hit) throw new Error(`Unknown Hyperliquid asset "${String(id)}". Call refreshAssetMetadata() after a new listing.`);
    return hit;
  },
  async getPerpDexs() {
    return [null, { name: "xyz" }, { name: "io" }];
  },
  async getPerpMetadata(params?: { dex?: string }) {
    if (params?.dex === "xyz") return { universe: [{ name: "xyz:NVDA" }, { name: "xyz:URANIUM", isDelisted: true }] };
    if (params?.dex === "io") return { universe: [{ name: "io:NVDA" }] };
    return { universe: [{ name: "BTC" }, { name: "kPEPE" }, { name: "MATIC", isDelisted: true }] };
  }
} as unknown as RestClient;

test("resolveCoin uses resolveAsset for case variants, spot pairs and HIP-3 names", async () => {
  const dir = new MarketDirectory(fakeClient);
  assert.deepEqual(await dir.resolveCoin("btc"), { coin: "BTC", kind: "perp", isDelisted: false });
  assert.deepEqual(await dir.resolveCoin("hype/usdc"), { coin: "@107", kind: "spot", isDelisted: false });
  assert.deepEqual(await dir.resolveCoin("XYZ:nvda"), { coin: "xyz:NVDA", kind: "hip3", dex: "xyz", isDelisted: false });
  assert.equal((await dir.resolveCoin("MATIC")).isDelisted, true);
  assert.equal((await dir.resolveCoin("xyz:URANIUM")).isDelisted, true);
  assert.equal((await dir.resolveCoin("#538920")).kind, "outcome");
});

test("unknown coins get readable errors that name HIP-3 markets or DEX names", async () => {
  const dir = new MarketDirectory(fakeClient);
  await assert.rejects(dir.resolveCoin("NVDA"), /"NVDA" is a HIP-3 ticker\. Use the full HIP-3 name: xyz:NVDA or io:NVDA\./);
  await assert.rejects(dir.resolveCoin("zzz:NVDA"), /Unknown HIP-3 perp DEX "zzz" in coin "zzz:NVDA"\. Known DEX names: xyz, io\./);
  await assert.rejects(dir.resolveCoin("NOPE"), (err: Error) => {
    assert.match(err.message, /^Unknown Hyperliquid coin "NOPE"\./);
    assert.doesNotMatch(err.message, /refreshAssetMetadata/);
    return true;
  });
});

test("dex arguments are validated case-insensitively", async () => {
  const dir = new MarketDirectory(fakeClient);
  assert.equal(await dir.canonicalDex("XYZ"), "xyz");
  assert.equal(await dir.canonicalDex(undefined), undefined);
  await assert.rejects(dir.canonicalDex("nope"), /Unknown HIP-3 perp DEX "nope"\. Known DEX names: xyz, io\./);
});

test("errors are formatted readably and empty books are detected", () => {
  assert.equal(formatError(new Error("Unknown Hyperliquid asset \"X\". Call refreshAssetMetadata() after a new listing.")), "Unknown Hyperliquid asset \"X\".");
  assert.equal(formatError({ message: "plain object failure" }), "plain object failure");
  assert.equal(formatError({ code: 1 }), "{\"code\":1}");
  assert.equal(isEmptyBook({ levels: [[], []] }), true);
  assert.equal(isEmptyBook({ levels: [[{ px: "1" }], []] }), false);
  assert.match(delistedMessage("MATIC"), /delisted/);
});
