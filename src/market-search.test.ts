import { test } from "node:test";
import assert from "node:assert/strict";
import { searchMarkets } from "./market-search.js";

function context(mark: string, previous: string, volume: string) {
  return {
    markPx: mark, prevDayPx: previous, dayNtlVlm: volume, dayBaseVlm: "1",
    openInterest: "10", funding: "0.0001", midPx: mark, oraclePx: mark,
    premium: null, impactPxs: null
  };
}

function fixture(overrides: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = {
    "": [
      { universe: [{ name: "BTC", maxLeverage: 40, szDecimals: 5 }, { name: "ETH", maxLeverage: 25, szDecimals: 4 }, { name: "OLD", maxLeverage: 3, szDecimals: 0, isDelisted: true }] },
      [context("110", "100", "1000"), context("90", "100", "2000"), context("1", "1", "0")]
    ],
    xyz: [
      { universe: [{ name: "xyz:AAPL", maxLeverage: 10, szDecimals: 2 }, { name: "xyz:BTC", maxLeverage: 5, szDecimals: 3 }] },
      [context("200", "200", "3000"), context("110", "100", "500")]
    ]
  };
  const client = {
    getPerpDexs: async () => [null, { name: "xyz", fullName: "XYZ" }],
    getPerpCategories: async () => [["xyz:AAPL", "stock"], ["xyz:BTC", "crypto"]],
    getConcisePerpAnnotations: async () => [["xyz:AAPL", { category: "stocks", displayName: "Apple", keywords: ["technology"] }]],
    getPerpAnnotation: async ({ coin }: { coin: string }) => ({ category: "stocks", description: "Description of " + coin }),
    getPerpAssetContexts: async (params: { dex?: string }) => data[params.dex ?? ""],
    ...overrides
  };
  return client as unknown as Parameters<typeof searchMarkets>[0];
}

test("searches all DEXs, excludes delisted markets and ranks exact matches first", async () => {
  const r = await searchMarkets(fixture(), { query: "btc" });
  assert.deepEqual(r.markets.map(m => m.coin), ["BTC", "xyz:BTC"]);
  assert.equal(r.markets[0]?.openInterestNotional, 1100);
  const all = await searchMarkets(fixture());
  assert.deepEqual(all.markets.map(m => m.coin), ["xyz:AAPL", "ETH", "BTC", "xyz:BTC"]);
  assert.equal((await searchMarkets(fixture(), { query: "old" })).total, 0);
  assert.equal((await searchMarkets(fixture(), { query: "old", includeDelisted: true })).total, 1);
});

test("filters by display name, keyword, category, DEX and volume", async () => {
  assert.equal((await searchMarkets(fixture(), { query: "apple technology" })).markets[0]?.coin, "xyz:AAPL");
  assert.equal((await searchMarkets(fixture(), { category: "STOCKS" })).total, 1);
  assert.equal((await searchMarkets(fixture(), { category: "uncategorised" })).total, 2);
  const r = await searchMarkets(fixture(), { dexs: ["default"], minVolume: 1500 });
  assert.deepEqual(r.markets.map(m => m.coin), ["ETH"]);
  await assert.rejects(searchMarkets(fixture(), { dexs: ["missing"] }), /Unknown perpetual DEX/);
});

test("sorts, paginates and retrieves descriptions", async () => {
  const gainers = await searchMarkets(fixture(), { sort: "losers", limit: 1 });
  assert.equal(gainers.markets[0]?.coin, "ETH");
  assert.equal(gainers.nextOffset, 1);
  const last = await searchMarkets(fixture(), { limit: 3, offset: 3, includeDescriptions: true });
  assert.equal(last.markets.length, 1);
  assert.equal(last.nextOffset, null);
  assert.equal(last.markets[0]?.description, "Description of xyz:BTC");
  await assert.rejects(searchMarkets(fixture(), { includeDescriptions: true }), /limit to 10/);
});

test("returns partial results with warnings and fails when no DEX can be read", async () => {
  const base = fixture();
  const partial = fixture({
    getPerpCategories: async () => { throw new Error("category failure"); },
    getPerpAssetContexts: async (params: { dex?: string }) => {
      if (params.dex === "xyz") throw new Error("dex failure");
      return base.getPerpAssetContexts(params);
    }
  });
  const r = await searchMarkets(partial);
  assert.deepEqual(r.searchedDexs, [""]);
  assert.equal(r.warnings.length, 2);
  const failed = fixture({ getPerpAssetContexts: async () => { throw new Error("offline"); } });
  await assert.rejects(searchMarkets(failed), /No perpetual DEX could be read/);
});
