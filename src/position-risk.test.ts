import { test } from "node:test";
import assert from "node:assert/strict";
import type { FrontendOpenOrder, PerpAccountSummaryResponse, PerpPosition } from "@siebly/hyperliquid-api";
import { analysePositionRisk } from "./position-risk.js";

const USER = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";

function position(coin: string, size: number, liquidation: string | null, isolated = false): PerpPosition {
  return {
    coin,
    szi: String(size),
    entryPx: "100",
    positionValue: String(Math.abs(size) * 100),
    unrealizedPnl: "0",
    returnOnEquity: "0",
    liquidationPx: liquidation,
    marginUsed: isolated ? "100" : "200",
    maxLeverage: 10,
    leverage: isolated
      ? { type: "isolated", value: 10, rawUsd: String(100 - size * 100) }
      : { type: "cross", value: 10 },
    cumFunding: { allTime: "0", sinceChange: "0", sinceOpen: "0" }
  };
}

function state(positions: PerpPosition[], crossValue: number, crossMaintenance: number): PerpAccountSummaryResponse {
  const isolated = positions.filter(p => p.leverage.type === "isolated").length * 100;
  const notional = positions.reduce((total, p) => total + Number(p.positionValue), 0);
  return {
    assetPositions: positions.map(p => ({ type: "oneWay", position: p })),
    marginSummary: {
      accountValue: String(crossValue + isolated),
      totalMarginUsed: "300",
      totalNtlPos: String(notional),
      totalRawUsd: "0"
    },
    crossMarginSummary: {
      accountValue: String(crossValue),
      totalMarginUsed: "200",
      totalNtlPos: String(notional),
      totalRawUsd: "0"
    },
    crossMaintenanceMarginUsed: String(crossMaintenance),
    withdrawable: "0",
    time: 1
  };
}

function order(oid: number, coin: string, trigger: string, size: string, extra: Partial<FrontendOpenOrder> = {}): FrontendOpenOrder {
  return {
    oid,
    coin,
    isPositionTpsl: false,
    isTrigger: true,
    limitPx: trigger,
    orderType: "Stop Market",
    origSz: size,
    sz: size,
    reduceOnly: true,
    side: "A",
    tif: null,
    timestamp: 1,
    triggerCondition: "Price below " + trigger,
    triggerPx: trigger,
    ...extra
  };
}

function fixture(overrides: Record<string, unknown> = {}) {
  const calls = { market: 0, orders: [] as string[] };
  const client = {
    getPerpDexs: async () => [null, { name: "xyz" }],
    getUserAbstraction: async () => "disabled",
    resolveAsset: async (input: string) => {
      const name = ["BTC", "ETH", "SOL", "xyz:NVDA"].find(coin => coin.toLowerCase() === input.toLowerCase());
      if (input === "HYPE/USDC") return { canonicalName: "@107", kind: "spot" };
      if (!name) throw new Error("Unknown asset " + input);
      return { canonicalName: name, kind: name.includes(":") ? "hip3" : "perp" };
    },
    getSpotMetadata: async () => ({
      tokens: [{ index: 0, name: "USDC" }, { index: 1, name: "USDH" }],
      universe: []
    }),
    getPerpAccountSummary: async ({ dex }: { user: string; dex?: string }) => dex
      ? state([position("xyz:NVDA", 10, "91", true)], 0, 0)
      : state([position("BTC", 20, "80"), position("ETH", -5, null)], 400, 175),
    getPerpAssetContexts: async (params?: { dex?: string }) => {
      calls.market++;
      const names = params?.dex ? ["xyz:NVDA"] : ["BTC", "ETH", "SOL"];
      return [
        {
          collateralToken: params?.dex ? 1 : 0,
          universe: names.map(name => ({ name, marginTableId: name === "BTC" ? 51 : 10, maxLeverage: 10 })),
          marginTables: [[51, {
            description: "",
            marginTiers: [{ lowerBound: "0", maxLeverage: 10 }, { lowerBound: "1000", maxLeverage: 5 }]
          }]]
        },
        names.map(() => ({ markPx: "100", oraclePx: "100", funding: "0.0001" }))
      ];
    },
    getMarginTable: async () => { throw new Error("Unexpected margin table request"); },
    getFrontendOpenOrders: async ({ user, dex }: { user: string; dex?: string }) => {
      calls.orders.push(user + ":" + (dex ?? "default"));
      if (dex) return [];
      return [
        order(1, "BTC", "90", "5"),
        order(2, "BTC", "75", "15"),
        order(3, "BTC", "120", "0", { orderType: "Take Profit Market", isPositionTpsl: true }),
        order(4, "ETH", "90", "5", {
          side: "B",
          children: [order(5, "BTC", "95", "10")]
        }),
        order(6, "ETH", "104", "0", {
          side: "B",
          orderType: "Stop Limit",
          isPositionTpsl: true
        }),
        order(7, "BTC", "95", "20", { reduceOnly: false })
      ];
    },
    ...overrides
  };
  return { client: client as unknown as Parameters<typeof analysePositionRisk>[0], calls };
}

test("calculates exposure, tiered maintenance margin and funding across DEXs", async () => {
  const { client, calls } = fixture();
  const result = await analysePositionRisk(client, { users: [USER, OTHER], scenarios: [] });
  assert.equal(result.complete, true);
  assert.equal(calls.market, 2);
  const btc = result.positions.find(p => p.coin === "BTC")!;
  assert.equal(btc.maintenanceMargin, 150);
  assert.equal(btc.liquidation.distancePct, 20);
  assert.equal(btc.estimatedFundingCost24h, 4.8);
  assert.equal(result.positions.find(p => p.coin === "ETH")!.estimatedFundingCost24h, -1.2);
  const isolated = result.positions.find(p => p.coin === "xyz:NVDA")!;
  assert.equal(isolated.isolatedMarginRemaining, 100);
  assert.equal(isolated.isolatedMaintenanceBuffer, 50);
  assert.equal(result.positions[0]!.coin, "xyz:NVDA");
  assert.deepEqual(result.combinedByCollateral!.map(t => [t.collateral?.name, t.accountValue, t.grossNotional]), [
    ["USDC", 800, 5000],
    ["USDH", 200, 2000]
  ]);
});

test("counts active protective orders and excludes stops beyond liquidation", async () => {
  const { client } = fixture();
  const result = await analysePositionRisk(client, { users: [USER] });
  const btc = result.positions.find(p => p.coin === "BTC")!;
  assert.equal(btc.protection!.stopLoss.coveredPct, 25);
  assert.equal(btc.protection!.takeProfit.coveredPct, 100);
  assert.deepEqual(btc.flags, ["partial_stop_loss", "stop_loss_beyond_liquidation"]);
  assert.equal(btc.protection!.orders.find(o => o.oid === 5)!.conditional, true);
  assert.equal(btc.protection!.orders.some(o => o.oid === 7), false);
  assert.equal(result.positions.find(p => p.coin === "ETH")!.protection!.stopLoss.coveredPct, 100);
  assert.ok(result.positions.find(p => p.coin === "xyz:NVDA")!.flags.includes("no_stop_loss"));
});

test("runs custom scenarios without excluding positions hidden by display filters", async () => {
  const { client } = fixture();
  const result = await analysePositionRisk(client, {
    users: [USER],
    coins: ["eth"],
    scenarios: [
      { name: "BTC only", coinChanges: [{ coin: "btc", changePct: -15 }] },
      { name: "Rise", defaultChangePct: 20 },
      { name: "Loss", coinChanges: [{ coin: "xyz:nvda", changePct: -10 }] }
    ]
  });
  assert.deepEqual(result.positions.map(p => p.coin), ["ETH"]);
  const [main, hip3] = result.accounts[0]!.dexs;
  assert.equal(main!.scenarios[0]!.pnlChange, -300);
  assert.equal(main!.scenarios[0]!.cross!.estimatedAccountValue, 100);
  assert.equal(main!.scenarios[0]!.cross!.estimatedMaintenanceMargin, 145);
  assert.deepEqual(main!.scenarios[0]!.liquidationRiskCoins, ["BTC", "ETH"]);
  assert.equal(main!.scenarios[1]!.pnlChange, 300);
  assert.deepEqual(main!.scenarios[1]!.liquidationRiskCoins, []);
  assert.deepEqual(hip3!.scenarios[2]!.liquidationRiskCoins, ["xyz:NVDA"]);
  assert.equal(hip3!.scenarios[1]!.pnlChange, 200);
});

test("paginates positions and selects a single DEX", async () => {
  const { client, calls } = fixture({
    getPerpDexs: async () => { throw new Error("Not needed"); }
  });
  const first = await analysePositionRisk(client, { users: [USER], dexs: ["DEFAULT"], sort: "size", limit: 1 });
  assert.equal(first.complete, true);
  assert.equal(first.positions[0]!.coin, "BTC");
  assert.equal(first.nextOffset, 1);
  const second = await analysePositionRisk(client, { users: [USER], dexs: ["default"], sort: "size", limit: 1, offset: 1 });
  assert.equal(second.positions[0]!.coin, "ETH");
  assert.equal(second.nextOffset, null);
  assert.deepEqual(calls.orders, [USER + ":default", USER + ":default"]);
  const hip = await analysePositionRisk(fixture().client, { users: [USER], dexs: ["XYZ"], limit: 0 });
  assert.deepEqual(hip.dexsChecked, ["xyz"]);
  assert.deepEqual(hip.positions, []);
  assert.equal(hip.positionSummary.total, 1);
});

test("returns partial results and warns about unified accounts", async () => {
  const { client } = fixture({
    getUserAbstraction: async () => "unifiedAccount",
    getPerpAccountSummary: async ({ dex }: { dex?: string }) => {
      if (dex) throw new Error("DEX offline");
      return state([position("SOL", 2, "102")], 100, 10);
    },
    getFrontendOpenOrders: async () => { throw new Error("orders offline"); }
  });
  const result = await analysePositionRisk(client, { users: [USER] });
  assert.equal(result.complete, false);
  assert.deepEqual(result.accounts[0]!.unavailableDexs, ["xyz"]);
  assert.equal(result.positions[0]!.protection, null);
  assert.deepEqual(result.positions[0]!.flags, ["at_or_beyond_liquidation"]);
  assert.equal(result.warnings.length, 3);
});

test("approximates maintenance margin when market data is unavailable", async () => {
  const { client } = fixture({
    getPerpAssetContexts: async () => { throw new Error("offline"); }
  });
  const result = await analysePositionRisk(client, { users: [USER], dexs: ["xyz"] });
  assert.equal(result.complete, false);
  assert.equal(result.accounts[0]!.dexs[0]!.maintenanceApproximate, true);
  assert.equal(result.positions[0]!.maintenanceMargin, 50);
  assert.equal(result.positions[0]!.estimatedFundingCost24h, null);
});

test("rejects invalid inputs and reports total account failure", async () => {
  const { client } = fixture();
  await assert.rejects(analysePositionRisk(client, { users: [] }), /between 1 and 3/);
  await assert.rejects(analysePositionRisk(client, { users: ["invalid"] }), /42-character/);
  await assert.rejects(analysePositionRisk(client, { users: [USER], dexs: ["missing"] }), /Unknown perpetual DEX/);
  await assert.rejects(analysePositionRisk(client, { users: [USER], scenarios: [{}] }), /needs defaultChangePct/);
  await assert.rejects(analysePositionRisk(client, { users: [USER], scenarios: [{ defaultChangePct: -101 }] }), /between -100%/);
  await assert.rejects(analysePositionRisk(client, { users: [USER], coins: ["HYPE/USDC"] }), /not a perpetual/);
  await assert.rejects(analysePositionRisk(client, {
    users: [USER],
    scenarios: [{ coinChanges: [{ coin: "BTC", changePct: 1 }, { coin: "btc", changePct: 2 }] }]
  }), /Duplicate coin/);
  const offline = fixture({ getPerpAccountSummary: async () => { throw new Error("offline"); } });
  await assert.rejects(analysePositionRisk(offline.client, { users: [USER] }), /Unable to read any account state/);
});
