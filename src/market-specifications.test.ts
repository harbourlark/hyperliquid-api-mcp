import { test } from "node:test";
import assert from "node:assert/strict";
import type { PerpAsset, PerpDex, SpotMeta, SpotToken } from "@siebly/hyperliquid-api";
import { formatDecimal, getMarketSpecifications, parseDecimal, priceIncrement, roundPrice } from "./market-specifications.js";

type Client = Parameters<typeof getMarketSpecifications>[0];

function token(index: number, name: string, szDecimals: number): SpotToken {
  return {
    deployerTradingFeeShare: "0",
    evmContract: null,
    fullName: null,
    index,
    isCanonical: true,
    name,
    szDecimals,
    tokenId: "token-" + index,
    weiDecimals: 8
  };
}

const spot: SpotMeta = {
  tokens: [token(0, "USDC", 8), token(1, "HYPE", 2), token(2, "OTHER", 2)],
  universe: [{ index: 107, isCanonical: false, name: "@107", tokens: [1, 0] }]
};

function perp(name: string, overrides: Partial<PerpAsset> = {}): PerpAsset {
  return { name, szDecimals: 5, maxLeverage: 40, marginTableId: 56, ...overrides };
}

function context() {
  return {
    dayBaseVlm: "1", dayNtlVlm: "1", funding: "0", impactPxs: null,
    markPx: "50000", midPx: "50001", openInterest: "10",
    oraclePx: "50000", premium: null, prevDayPx: "49000"
  };
}

function fixture(failCaps = false) {
  const calls: string[] = [];
  const dex = {
    assetToFundingClamp: [], assetToFundingInterestRate: [], assetToFundingMultiplier: [],
    assetToStreamingOiCap: [["xyz:NVDA", "1000"]],
    deployer: "0x" + "1".repeat(40), feeRecipient: null, fullName: "XYZ",
    name: "xyz", oracleUpdater: null, subDeployers: []
  } satisfies PerpDex;
  const client: Client = {
    async resolveAsset(id) {
      const name = String(id).toUpperCase();
      if (name === "BTC") return { assetId: 0, canonicalName: "BTC", kind: "perp", szDecimals: 5 };
      if (name === "OLD") return { assetId: 1, canonicalName: "OLD", kind: "perp", szDecimals: 0 };
      if (name === "HYPE/USDC" || name === "@107") return { assetId: 10107, canonicalName: "@107", kind: "spot", szDecimals: 2 };
      if (name === "XYZ:NVDA") return { assetId: 110002, canonicalName: "xyz:NVDA", kind: "hip3", szDecimals: 3 };
      if (name === "#0") return { assetId: 100000000, canonicalName: "#0", kind: "outcome" };
      throw new Error("Unknown asset " + id);
    },
    async getPerpAssetContexts(params) {
      calls.push("perp:" + (params?.dex ?? ""));
      if (params?.dex) {
        return [{
          collateralToken: 2,
          marginTables: [],
          universe: [perp("xyz:NVDA", { szDecimals: 3, maxLeverage: 20, marginTableId: 60, marginMode: "noCross" })]
        }, [context()]];
      }
      return [{
        collateralToken: 0,
        marginTables: [[56, {
          description: "",
          marginTiers: [{ lowerBound: "0", maxLeverage: 40 }, { lowerBound: "100000", maxLeverage: 20 }]
        }]],
        universe: [perp("BTC"), perp("OLD", { szDecimals: 0, maxLeverage: 5, marginTableId: 5, isDelisted: true })]
      }, [context(), context()]];
    },
    async getSpotAssetContexts() {
      calls.push("spot");
      return [spot, [{
        circulatingSupply: "1", coin: "@107", dayBaseVlm: "1", dayNtlVlm: "1",
        markPx: "69.8", midPx: null, prevDayPx: "68", totalSupply: "1"
      }]];
    },
    async getPerpsAtOpenInterestCap(params) {
      calls.push("caps:" + (params?.dex ?? ""));
      if (failCaps) throw new Error("offline");
      return params?.dex ? ["xyz:NVDA"] : [];
    },
    async getPerpDexs() {
      calls.push("dexes");
      return [null, dex];
    },
    async getMarginTable({ id }) {
      calls.push("margin:" + id);
      return { description: "", marginTiers: [{ lowerBound: "0", maxLeverage: 20 }] };
    }
  };
  return { client, calls };
}

async function one(request: Parameters<typeof getMarketSpecifications>[1][number], options?: Parameters<typeof getMarketSpecifications>[2]) {
  const result = await getMarketSpecifications(fixture().client, [request], options);
  const market = result.markets[0]!;
  assert.equal(market.status, "ok", "error" in market ? market.error : "");
  if (market.status !== "ok") throw new Error("unreachable");
  return market;
}

test("prices follow significant figure, decimal and integer rules", () => {
  const p = { spot: false, szDecimals: 0 };
  const round = (v: string, mode: "down" | "up" | "nearest" = "nearest", x = p) => {
    const r = roundPrice(parseDecimal(v), x, mode);
    return r ? formatDecimal(r) : null;
  };
  assert.equal(round("1234.54"), "1234.5");
  assert.equal(round("1234.55"), "1234.6");
  assert.equal(round("1234.55", "down"), "1234.5");
  assert.equal(round("1234.51", "up"), "1234.6");
  assert.equal(round("9999.96"), "10000");
  assert.equal(round("123456.7", "down"), "123456");
  assert.equal(round("123456.1", "up"), "123457");
  assert.equal(round("123456"), "123456");
  assert.equal(round("0.0000012", "down"), "0.000001");
  assert.equal(round("0.0000002", "down"), null);
  assert.equal(round("0.0000002", "up"), "0.000001");
  assert.equal(round("0.000123456", "nearest", { spot: true, szDecimals: 0 }), "0.00012346");
  assert.equal(round("0.0123456", "nearest", { spot: false, szDecimals: 1 }), "0.01235");
  assert.equal(priceIncrement("0.5", false, 5), "0.1");
  assert.equal(priceIncrement("150", true, 2), "0.01");
});

test("previews perpetual orders and calculates margin tiers", async () => {
  const m = await one({ coin: "btc", price: "50000.4", size: "0.123456", leverage: 5 });
  assert.equal(m.assetId, 0);
  assert.equal(m.orderPreview?.price, "50000");
  assert.equal(m.orderPreview?.size, "0.12345");
  assert.equal(m.orderPreview?.orderValue, "6172.5");
  assert.equal(m.orderPreview?.inputPrecisionValid, false);
  assert.equal(m.orderPreview?.previewChecksPassed, true);
  assert.deepEqual(m.orderPreview?.leverage, {
    requested: 5, maximum: 40, valid: true, initialMargin: "1234.5", maintenanceMargin: 77.15625
  });
  assert.equal(m.perpetual?.marginTiers?.[1]?.maintenanceMarginRate, 0.025);
  assert.equal(m.perpetual?.marginTiers?.[1]?.maintenanceDeduction, 1250);

  const large = await one({ coin: "BTC", price: "50000", size: "3", leverage: 25 });
  assert.deepEqual(large.orderPreview?.previewIssues, ["Leverage must be an integer between 1 and 20."]);
  const small = await one({ coin: "BTC", price: "50000", size: "0.00001" });
  assert.equal(small.orderPreview?.inputPrecisionValid, true);
  assert.equal(small.orderPreview?.previewChecksPassed, false);
});

test("converts quote amounts using the rounded price and requested direction", async () => {
  const down = await one({ coin: "BTC", quoteAmount: "100" });
  assert.equal(down.orderPreview?.priceSource, "midPrice");
  assert.equal(down.orderPreview?.size, "0.00199");
  const up = await one({ coin: "BTC", quoteAmount: "100" }, { sizeRounding: "up" });
  assert.equal(up.orderPreview?.size, "0.002");
  assert.equal(down.minimumOrder.minimumSizeAtReferencePrice, "0.0002");
});

test("covers Spot and HIP-3 markets, delisted markets and partial failures", async () => {
  const { client, calls } = fixture();
  const result = await getMarketSpecifications(client, [
    { coin: "BTC" },
    { coin: "BTC", size: "1" },
    { coin: "HYPE/USDC", price: "0.000123456", size: "1000000.129" },
    { coin: "xyz:NVDA", price: "100", size: "1", leverage: 2 },
    { coin: "OLD" },
    { coin: "OLD", price: "10", size: "1" },
    { coin: "#0" },
    { coin: "missing" },
    { coin: "HYPE/USDC", size: "1", quoteAmount: "20" },
    { coin: "HYPE/USDC", leverage: 2 }
  ]);
  assert.equal(result.successful, 6);
  const [btc, , hype, nvda, old, oldOrder] = result.markets;
  assert.ok(btc?.status === "ok" && hype?.status === "ok" && nvda?.status === "ok");
  assert.equal(btc.orderPreview, undefined);
  assert.equal(hype.displayName, "HYPE/USDC");
  assert.equal(hype.orderPreview?.price, "0.000123");
  assert.equal(hype.orderPreview?.size, "1000000.12");
  assert.equal(nvda.perpetual?.atOpenInterestCap, true);
  assert.equal(nvda.perpetual?.openInterestCap, "1000");
  assert.equal(nvda.perpetual?.marginMode, "noCross");
  assert.equal(nvda.perpetual?.collateral, "OTHER");
  assert.equal(nvda.minimumOrder.value, null);
  assert.ok(old?.status === "ok" && old.isDelisted);
  assert.equal(old.perpetual?.marginTiers?.[0]?.maxLeverage, 5);
  assert.ok(oldOrder?.status === "ok" && oldOrder.orderPreview?.previewChecksPassed === false);
  assert.equal(calls.filter(c => c === "perp:").length, 1);
  assert.equal(calls.filter(c => c === "spot").length, 1);
  assert.equal(calls.filter(c => c === "margin:60").length, 1);
});

test("keeps specifications when optional market data fails and rejects invalid values", async () => {
  const result = await getMarketSpecifications(fixture(true).client, [
    { coin: "BTC" }, { coin: "BTC", price: "0" }, { coin: "BTC", size: "1e-3" }
  ]);
  const m = result.markets[0]!;
  assert.ok(m.status === "ok");
  assert.equal(m.perpetual?.atOpenInterestCap, null);
  assert.match(m.warnings?.[0] ?? "", /Open interest cap status unavailable/);
  assert.equal(result.successful, 1);
  await assert.rejects(getMarketSpecifications(fixture().client, []), /between 1 and 10/);
});
