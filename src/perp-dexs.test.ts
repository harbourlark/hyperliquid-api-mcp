import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectPerpDexs } from "./perp-dexs.js";

function fixture(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const client = {
    getPerpDexs: async () => [null, { name: "xyz", fullName: "XYZ", deployer: "0x1111111111111111111111111111111111111111" }],
    getSpotMetadata: async () => ({ tokens: [{ index: 0, name: "USDC" }], universe: [] }),
    getExchangeStatus: async () => ({ specialStatuses: null, time: 1 }),
    getPerpAssetContexts: async (params: { dex?: string }) => {
      const prefix = params.dex ? params.dex + ":" : "";
      return [
        { collateralToken: 0, universe: [{ name: prefix + "BTC" }, { name: prefix + "OLD", isDelisted: true }] },
        [{ markPx: "100", openInterest: "5", dayNtlVlm: "1000" }, { markPx: "1", openInterest: "1", dayNtlVlm: "1" }]
      ];
    },
    getPerpsAtOpenInterestCap: async () => [],
    getPerpDexLimits: async (params: { dex: string }) => {
      calls.push(params.dex);
      return { coinToOiCap: [[params.dex + ":BTC", "1000"]], maxTransferNtl: "5000", oiSzCapPerPerp: "100", totalOiCap: "2000" };
    },
    getPerpDexStatus: async () => ({ totalNetDeposit: "300" }),
    ...overrides
  };
  return { client: client as unknown as Parameters<typeof inspectPerpDexs>[0], calls };
}

test("summarises default and HIP-3 perpetual DEXs", async () => {
  const { client, calls } = fixture();
  const result = await inspectPerpDexs(client);
  assert.deepEqual(result.dexs.map(d => d.dex), ["default", "xyz"]);
  assert.deepEqual(calls, ["xyz"]);
  assert.equal(result.dexs[0]?.limits, null);
  assert.equal(result.dexs[1]?.activeMarkets, 1);
  assert.equal(result.dexs[1]?.delistedMarkets, 1);
  assert.equal(result.dexs[1]?.openInterestNotional, 500);
  assert.equal(result.dexs[1]?.limits?.totalCapUsedPct, 25);
  assert.equal(result.dexs[1]?.topMarkets?.[0]?.capUsedPct, 50);
  assert.deepEqual(result.dexs[1]?.collateralToken, { index: 0, name: "USDC" });
});

test("selects a DEX and rejects unknown names", async () => {
  const { client } = fixture();
  assert.equal((await inspectPerpDexs(client, { dex: "XYZ" })).dexs[0]?.dex, "xyz");
  assert.equal((await inspectPerpDexs(client, { limit: 1 })).truncated, true);
  await assert.rejects(inspectPerpDexs(client, { dex: "missing" }), /Unknown perpetual DEX/);
});

test("retains available data after a partial failure", async () => {
  const { client } = fixture({
    getPerpDexLimits: async () => { throw new Error("unavailable"); },
    getExchangeStatus: async () => { throw new Error("offline"); }
  });
  const result = await inspectPerpDexs(client, { dex: "xyz" });
  assert.equal(result.dexs[0]?.limits, null);
  assert.equal(result.dexs[0]?.volume24h, 1000);
  assert.deepEqual(result.dexs[0]?.warnings, ["DEX limits unavailable: unavailable"]);
  assert.deepEqual(result.warnings, ["Exchange status unavailable: offline"]);
});

test("includes markets at the open interest cap", async () => {
  const { client } = fixture({ getPerpsAtOpenInterestCap: async () => ["xyz:BTC"] });
  const result = await inspectPerpDexs(client, { dex: "xyz" });
  assert.equal(result.dexs[0]?.topMarkets?.[0]?.atOpenInterestCap, true);
});
