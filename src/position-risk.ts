import type {
  AccountDexRequest,
  FrontendOpenOrder,
  PerpAccountSummaryResponse,
  PerpAsset,
  PerpAssetContext,
  PerpMarginTier,
  PerpMetaAndAssetContexts,
  PerpPosition,
  RestClient
} from "@siebly/hyperliquid-api";
import { formatError } from "./symbols.js";

type RiskClient = Pick<
  RestClient,
  | "getPerpDexs"
  | "getPerpAccountSummary"
  | "getPerpAssetContexts"
  | "getFrontendOpenOrders"
  | "getSpotMetadata"
  | "getMarginTable"
  | "getUserAbstraction"
  | "resolveAsset"
>;

export interface RiskScenario {
  name?: string;
  defaultChangePct?: number;
  coinChanges?: Array<{ coin: string; changePct: number }>;
}

export interface PositionRiskQuery {
  users: string[];
  dexs?: string[];
  scenarios?: RiskScenario[];
  liquidationWarningPct?: number;
  coins?: string[];
  sort?: "liquidation" | "size";
  limit?: number;
  offset?: number;
}

const DEFAULT_SCENARIOS: RiskScenario[] = [-20, -10, -5, 5, 10, 20].map(change => ({
  name: "All markets " + (change > 0 ? "+" : "") + change + "%",
  defaultChangePct: change
}));

function num(value: string | number | null | undefined): number | null {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function required(value: string | number | null | undefined, field: string): number {
  const parsed = num(value);
  if (parsed === null) throw new Error("Invalid numeric value for " + field);
  return parsed;
}

function round(value: number): number {
  return Number(value.toFixed(8));
}

function nullableRound(value: number | null): number | null {
  return value === null ? null : round(value);
}

function sum<T>(items: readonly T[], select: (item: T) => number): number {
  return items.reduce((total, item) => total + select(item), 0);
}

function limiter(maximum: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(action: () => Promise<T>): Promise<T> => {
    if (active >= maximum) await new Promise<void>(resolve => queue.push(resolve));
    else active++;
    try {
      return await action();
    } finally {
      const next = queue.shift();
      if (next) next();
      else active--;
    }
  };
}

type Maintenance = (notional: number) => number;

function maintenanceFunction(input: PerpMarginTier[]): Maintenance {
  if (input.length === 0) throw new Error("Empty margin table");
  let previous = 0;
  let deduction = 0;
  const tiers = [...input]
    .sort((a, b) => Number(a.lowerBound) - Number(b.lowerBound))
    .map(tier => {
      const lower = required(tier.lowerBound, "margin tier lower bound");
      if (!(tier.maxLeverage > 0)) throw new Error("Invalid margin tier leverage");
      const rate = 1 / (2 * tier.maxLeverage);
      deduction += lower * (rate - previous);
      previous = rate;
      return { lower, rate, deduction };
    });
  return notional => {
    let selected = tiers[0]!;
    for (const tier of tiers) {
      if (notional >= tier.lower) selected = tier;
    }
    return Math.max(0, notional * selected.rate - selected.deduction);
  };
}

function validChange(value: number): boolean {
  return Number.isFinite(value) && value >= -100 && value <= 1000;
}

interface Holding {
  position: PerpPosition;
  size: number;
  price: number;
  notional: number;
  maintenance: Maintenance;
  isolatedEquity: number | null;
  context: PerpAssetContext | undefined;
}

function protectiveOrders(holding: Holding, orders: FrontendOpenOrder[] | null) {
  if (orders === null) return null;
  const { position, size, price } = holding;
  const quantity = Math.abs(size);
  const liquidation = num(position.liquidationPx);
  const seen = new Set<number>();
  const matched: Array<{
    oid: number;
    kind: "stop_loss" | "take_profit";
    triggerPrice: number;
    size: number;
    wholePosition: boolean;
    conditional: boolean;
    beyondLiquidation: boolean;
  }> = [];

  function visit(list: FrontendOpenOrder[], conditional: boolean) {
    for (const order of list) {
      if (!seen.has(order.oid)) {
        seen.add(order.oid);
        const type = order.orderType.toLowerCase();
        const kind = type.startsWith("stop") ? "stop_loss" : type.startsWith("take profit") ? "take_profit" : null;
        const opposite = size > 0 ? order.side === "A" : order.side === "B";
        const trigger = num(order.triggerPx);
        if (
          order.coin === position.coin && opposite && order.isTrigger && kind &&
          (order.reduceOnly || order.isPositionTpsl) && trigger !== null && trigger > 0
        ) {
          const orderSize = Math.abs(num(order.sz) ?? 0);
          matched.push({
            oid: order.oid,
            kind,
            triggerPrice: trigger,
            size: order.isPositionTpsl ? quantity : orderSize,
            wholePosition: order.isPositionTpsl,
            conditional,
            beyondLiquidation: liquidation !== null && (
              size > 0 ? trigger <= liquidation : trigger >= liquidation
            )
          });
        }
      }
      if (order.children?.length) visit(order.children, true);
    }
  }
  visit(orders, false);

  function coverage(kind: "stop_loss" | "take_profit") {
    const active = matched.filter(order => order.kind === kind && !order.conditional);
    const eligible = kind === "stop_loss" ? active.filter(order => !order.beyondLiquidation) : active;
    const covered = Math.min(quantity, sum(eligible, order => order.size));
    return {
      coveredSize: round(covered),
      coveredPct: round(covered / quantity * 100)
    };
  }
  return {
    stopLoss: coverage("stop_loss"),
    takeProfit: coverage("take_profit"),
    orders: matched.map(order => ({
      ...order,
      distanceFromCurrentPct: round((order.triggerPrice - price) / price * 100)
    }))
  };
}

export async function analysePositionRisk(client: RiskClient, query: PositionRiskQuery) {
  const users = [...new Set(query.users.map(user => user.trim().toLowerCase()))];
  if (users.length < 1 || users.length > 3) throw new Error("Provide between 1 and 3 public accounts.");
  for (const user of users) {
    if (!/^0x[a-f0-9]{40}$/.test(user)) throw new Error("Expected a 42-character 0x EVM address: " + user);
  }
  const warningPct = query.liquidationWarningPct ?? 5;
  const limit = query.limit ?? 20;
  const offset = query.offset ?? 0;
  if (!Number.isFinite(warningPct) || warningPct <= 0 || warningPct > 100) {
    throw new Error("liquidationWarningPct must be greater than 0 and at most 100.");
  }
  if (!Number.isInteger(limit) || limit < 0 || limit > 100 || !Number.isInteger(offset) || offset < 0) {
    throw new Error("Invalid position pagination.");
  }

  const run = limiter(8);
  const warnings: string[] = [];
  let complete = true;

  async function optional<T>(label: string, action: () => Promise<T>): Promise<T | null> {
    try {
      return await run(action);
    } catch (error) {
      complete = false;
      warnings.push(label + " unavailable: " + formatError(error));
      return null;
    }
  }

  const resolvedCoins = new Map<string, Promise<string>>();
  function resolve(input: string): Promise<string> {
    const key = input.trim();
    let result = resolvedCoins.get(key);
    if (!result) {
      result = run(async () => {
        const asset = await client.resolveAsset(key);
        if (asset.kind !== "perp" && asset.kind !== "hip3") {
          throw new Error('"' + key + '" is not a perpetual market.');
        }
        return asset.canonicalName;
      });
      resolvedCoins.set(key, result);
    }
    return result;
  }

  const inputScenarios = query.scenarios ?? DEFAULT_SCENARIOS;
  if (inputScenarios.length > 10) throw new Error("Provide at most 10 scenarios.");
  for (const scenario of inputScenarios) {
    if (scenario.defaultChangePct === undefined && !scenario.coinChanges?.length) {
      throw new Error("Each scenario needs defaultChangePct or coinChanges.");
    }
    if (scenario.defaultChangePct !== undefined && !validChange(scenario.defaultChangePct)) {
      throw new Error("Scenario changes must be between -100% and 1000%.");
    }
    for (const change of scenario.coinChanges ?? []) {
      if (!validChange(change.changePct)) throw new Error("Scenario changes must be between -100% and 1000%.");
    }
  }
  const scenarios = await Promise.all(inputScenarios.map(async (scenario, index) => {
    const changes = new Map<string, number>();
    for (const change of scenario.coinChanges ?? []) {
      const coin = await resolve(change.coin);
      if (changes.has(coin)) throw new Error("Duplicate coin in scenario: " + coin);
      changes.set(coin, change.changePct);
    }
    return {
      name: scenario.name ?? (query.scenarios === undefined ? "" : "Scenario " + (index + 1)),
      defaultChangePct: scenario.defaultChangePct ?? 0,
      changes
    };
  }));
  const filter = query.coins ? new Set(await Promise.all(query.coins.map(resolve))) : null;

  let selected: string[];
  let dexDiscoveryAvailable = true;
  if (query.dexs && query.dexs.length === 0) throw new Error("dexs cannot be empty.");
  if (query.dexs?.length === 1 && query.dexs[0]!.trim().toLowerCase() === "default") {
    selected = ["default"];
  } else {
    try {
      const discovered = await run(() => client.getPerpDexs());
      const names = discovered.flatMap(dex => dex ? [dex.name] : []);
      const known = ["default", ...names];
      if (query.dexs) {
        selected = [...new Set(query.dexs.map(input => {
          const match = known.find(name => name === input.trim()) ?? known.find(name => name.toLowerCase() === input.trim().toLowerCase());
          if (!match) throw new Error('Unknown perpetual DEX "' + input + '". Use one of: ' + known.join(", "));
          return match;
        }))];
      } else {
        selected = known;
      }
    } catch (error) {
      if (query.dexs) throw error;
      dexDiscoveryAvailable = false;
      complete = false;
      warnings.push("HIP-3 DEX list unavailable; only the default DEX was checked: " + formatError(error));
      selected = ["default"];
    }
  }

  const params = (user: string, dex: string): AccountDexRequest =>
    dex === "default" ? { user } : { user, dex };

  const markets = new Map<string, Promise<PerpMetaAndAssetContexts | null>>();
  function market(dex: string) {
    let result = markets.get(dex);
    if (!result) {
      result = optional("Market data for " + dex, () =>
        client.getPerpAssetContexts(dex === "default" ? undefined : { dex })
      );
      markets.set(dex, result);
    }
    return result;
  }

  const marginTables = new Map<number, Promise<PerpMarginTier[] | null>>();
  function marginTable(id: number) {
    let result = marginTables.get(id);
    if (!result) {
      result = optional("Margin table " + id, async () => (await client.getMarginTable({ id })).marginTiers);
      marginTables.set(id, result);
    }
    return result;
  }

  const accounts = await Promise.all(users.map(async user => {
    const [mode, states] = await Promise.all([
      optional("Account mode for " + user, () => client.getUserAbstraction({ user })),
      Promise.all(selected.map(async dex => ({
        dex,
        state: await optional("Account state for " + user + " on " + dex, () =>
          client.getPerpAccountSummary(params(user, dex))
        )
      })))
    ]);
    return { user, mode, states };
  }));
  if (accounts.every(account => account.states.every(entry => entry.state === null))) {
    throw new Error("Unable to read any account state. " + warnings.join("; "));
  }

  const active = accounts.flatMap(account => account.states.flatMap(({ dex, state }) => {
    if (!state) return [];
    const hasPositions = state.assetPositions.some(({ position }) => Number(position.szi) !== 0);
    const hasBalance = Number(state.marginSummary.accountValue) !== 0;
    return hasPositions || hasBalance ? [{ user: account.user, dex, state, hasPositions }] : [];
  }));
  const collateralDexs = new Set(active.map(entry => entry.dex));
  const spot = collateralDexs.size
    ? await optional("Collateral metadata", () => client.getSpotMetadata())
    : null;

  for (const account of accounts) {
    if (account.mode === "unifiedAccount" || account.mode === "portfolioMargin" || account.mode === "dexAbstraction") {
      warnings.push(
        "Account " + account.user + " uses " + account.mode +
        ". Scenario estimates use perpetual account balances only and may omit Spot collateral or shared margin."
      );
    }
  }

  const groups = await Promise.all(active.map(async entry => {
    const { user, dex, state, hasPositions } = entry;
    const [data, orders] = await Promise.all([
      market(dex),
      hasPositions
        ? optional("Open orders for " + user + " on " + dex, () => client.getFrontendOpenOrders(params(user, dex)))
        : Promise.resolve([] as FrontendOpenOrder[])
    ]);
    const marketMap = new Map<string, { asset: PerpAsset; context: PerpAssetContext | undefined }>();
    data?.[0].universe.forEach((asset, index) => marketMap.set(asset.name, { asset, context: data[1][index] }));
    let maintenanceApproximate = false;

    const holdings = await Promise.all(state.assetPositions
      .filter(({ position }) => required(position.szi, "position size") !== 0)
      .map(async ({ position }): Promise<Holding> => {
        const size = required(position.szi, "position size");
        const detail = marketMap.get(position.coin);
        const positionValue = Math.abs(required(position.positionValue, "position value"));
        const price = positionValue > 0 ? positionValue / Math.abs(size) : required(detail?.context?.markPx, "mark price");
        if (!(price > 0)) throw new Error("No positive price available for " + position.coin);
        let tiers: PerpMarginTier[] | null = null;
        if (detail && data) {
          const id = detail.asset.marginTableId;
          tiers = id < 50 && id > 0
            ? [{ lowerBound: "0", maxLeverage: id }]
            : data[0].marginTables.find(([tableId]) => tableId === id)?.[1].marginTiers ?? await marginTable(id);
        }
        let maintenance: Maintenance;
        try {
          if (!tiers) throw new Error("No margin tiers");
          maintenance = maintenanceFunction(tiers);
        } catch {
          complete = false;
          maintenanceApproximate = true;
          warnings.push("Maintenance margin for " + position.coin + " is approximated from the position's maximum leverage.");
          const leverage = position.maxLeverage;
          maintenance = notional => leverage > 0 ? notional / (2 * leverage) : 0;
        }
        let isolatedEquity: number | null = null;
        if (position.leverage.type === "isolated") {
          const raw = num(position.leverage.rawUsd);
          isolatedEquity = raw !== null ? raw + size * price : required(position.marginUsed, "isolated margin");
        }
        return { position, size, price, notional: positionValue, maintenance, isolatedEquity, context: detail?.context };
      }));

    const collateralIndex = data?.[0].collateralToken ?? null;
    const collateral = collateralIndex === null ? null : {
      index: collateralIndex,
      name: spot?.tokens.find(token => token.index === collateralIndex)?.name ?? null
    };
    return summariseGroup({ user, dex, state, holdings, orders, collateral, maintenanceApproximate, warningPct, scenarios });
  }));

  type Group = ReturnType<typeof summariseGroup>;
  function consolidate(list: Group[]) {
    const totals = new Map<string, {
      collateral: Group["summary"]["collateral"];
      accountValue: number;
      longNotional: number;
      shortNotional: number;
      unrealizedPnl: number;
      fundingCost24h: number;
      fundingKnown: boolean;
      scenarioPnl: number[];
    }>();
    for (const group of list) {
      const s = group.summary;
      const key = s.collateral === null ? "unknown:" + s.dex : String(s.collateral.index);
      let total = totals.get(key);
      if (!total) {
        total = {
          collateral: s.collateral,
          accountValue: 0,
          longNotional: 0,
          shortNotional: 0,
          unrealizedPnl: 0,
          fundingCost24h: 0,
          fundingKnown: true,
          scenarioPnl: scenarios.map(() => 0),
        };
        totals.set(key, total);
      }
      total.accountValue += s.accountValue;
      total.longNotional += s.longNotional;
      total.shortNotional += s.shortNotional;
      total.unrealizedPnl += s.unrealizedPnl;
      if (s.estimatedFundingCost24h === null) total.fundingKnown = false;
      else total.fundingCost24h += s.estimatedFundingCost24h;
      group.scenarios.forEach((scenario, index) => {
        total!.scenarioPnl[index] = total!.scenarioPnl[index]! + scenario.pnlChange;
      });
    }
    return [...totals.values()].map(total => ({
      collateral: total.collateral,
      accountValue: round(total.accountValue),
      longNotional: round(total.longNotional),
      shortNotional: round(total.shortNotional),
      grossNotional: round(total.longNotional + total.shortNotional),
      netNotional: round(total.longNotional - total.shortNotional),
      unrealizedPnl: round(total.unrealizedPnl),
      estimatedFundingCost24h: total.fundingKnown ? round(total.fundingCost24h) : null,
      scenarios: scenarios.map((scenario, index) => ({
        name: scenario.name,
        pnlChange: round(total.scenarioPnl[index]!)
      }))
    }));
  }

  const exposure = new Map<string, {
    coin: string;
    dex: string;
    collateral: Group["summary"]["collateral"];
    longNotional: number;
    shortNotional: number;
    accounts: number;
  }>();
  for (const group of groups) {
    for (const row of group.positions) {
      const key = group.summary.dex + "/" + row.coin;
      const item = exposure.get(key) ?? {
        coin: row.coin,
        dex: group.summary.dex,
        collateral: group.summary.collateral,
        longNotional: 0,
        shortNotional: 0,
        accounts: 0
      };
      if (row.side === "long") item.longNotional += row.notional;
      else item.shortNotional += row.notional;
      item.accounts++;
      exposure.set(key, item);
    }
  }

  const allPositions = groups.flatMap(group => group.positions);
  const matching = allPositions
    .filter(position => !filter || filter.has(position.coin))
    .sort((a, b) => {
      if (query.sort === "size") return b.notional - a.notional;
      const distance = (p: typeof a) => p.liquidation.status === "reached" ? 0 : p.liquidation.distancePct ?? Infinity;
      const da = distance(a);
      const db = distance(b);
      return da === db ? b.notional - a.notional : da < db ? -1 : 1;
    });

  return {
    complete,
    dexsChecked: selected,
    dexDiscoveryAvailable,
    liquidationWarningPct: warningPct,
    accounts: accounts.map(account => {
      const own = groups.filter(group => group.summary.user === account.user);
      return {
        user: account.user,
        accountMode: account.mode,
        unavailableDexs: account.states.filter(entry => entry.state === null).map(entry => entry.dex),
        totalsByCollateral: consolidate(own),
        dexs: own.map(group => ({ ...group.summary, scenarios: group.scenarios }))
      };
    }),
    ...(users.length > 1 ? { combinedByCollateral: consolidate(groups) } : {}),
    marketExposure: [...exposure.values()]
      .filter(item => !filter || filter.has(item.coin))
      .sort((a, b) => (b.longNotional + b.shortNotional) - (a.longNotional + a.shortNotional))
      .slice(0, 20)
      .map(item => ({
        ...item,
        longNotional: round(item.longNotional),
        shortNotional: round(item.shortNotional),
        netNotional: round(item.longNotional - item.shortNotional)
      })),
    positionSummary: {
      total: allPositions.length,
      nearOrAtLiquidation: allPositions.filter(p => p.flags.includes("near_liquidation") || p.flags.includes("at_or_beyond_liquidation")).length,
      withoutStopLoss: allPositions.filter(p => p.flags.includes("no_stop_loss")).length,
      matching: matching.length
    },
    positions: matching.slice(offset, offset + limit),
    nextOffset: limit > 0 && offset + limit < matching.length ? offset + limit : null,
    warnings: [...new Set(warnings)],
    notes: [
      "Values are denominated in each DEX's collateral token. Separate accounts and DEXs are not assumed to share margin.",
      "Scenarios move prices instantly and keep existing positions open. They exclude funding, trading costs, slippage and the execution of open orders.",
      "Funding estimates assume the current hourly funding rate and price remain unchanged for 24 hours. Positive funding cost means payment by the account; negative means receipt.",
      "Stop-loss coverage counts active reducing orders that trigger before liquidation. Overlapping orders can overstate coverage. Child orders attached to another order are listed as conditional and are not counted.",
      "Position filters and pagination affect the displayed positions only. Account summaries and scenarios always include every retrieved position."
    ]
  };
}


function summariseGroup(input: {
  user: string;
  dex: string;
  state: PerpAccountSummaryResponse;
  holdings: Holding[];
  orders: FrontendOpenOrder[] | null;
  collateral: { index: number; name: string | null } | null;
  maintenanceApproximate: boolean;
  warningPct: number;
  scenarios: Array<{ name: string; defaultChangePct: number; changes: Map<string, number> }>;
}) {
  const { user, dex, state, holdings, orders, warningPct } = input;
  const accountValue = required(state.marginSummary.accountValue, "account value");
  const crossValue = required(state.crossMarginSummary.accountValue, "cross account value");
  const crossMaintenance = required(state.crossMaintenanceMarginUsed, "cross maintenance margin");
  const cross = holdings.filter(h => h.position.leverage.type === "cross");
  const isolated = holdings.filter(h => h.position.leverage.type === "isolated");
  const calculatedCross = sum(cross, h => h.maintenance(h.notional));

  const funding = (h: Holding): number | null => {
    const rate = num(h.context?.funding);
    const price = num(h.context?.oraclePx) ?? h.price;
    return rate === null ? null : h.size * price * rate * 24;
  };

  const positions = holdings.map(h => {
    const p = h.position;
    const liquidation = num(p.liquidationPx);
    const reached = liquidation !== null && (h.size > 0 ? h.price <= liquidation : h.price >= liquidation);
    const distance = liquidation === null ? null : Math.abs(h.price - liquidation) / h.price * 100;
    const protection = protectiveOrders(h, orders);
    const flags: string[] = [];
    if (reached) flags.push("at_or_beyond_liquidation");
    else if (distance !== null && distance <= warningPct) flags.push("near_liquidation");
    if (protection) {
      if (protection.stopLoss.coveredPct === 0) flags.push("no_stop_loss");
      else if (protection.stopLoss.coveredPct < 99.9999) flags.push("partial_stop_loss");
      if (protection.orders.some(o => o.kind === "stop_loss" && !o.conditional && o.beyondLiquidation)) {
        flags.push("stop_loss_beyond_liquidation");
      }
    }
    const individualMaintenance = h.maintenance(h.notional);
    return {
      user,
      dex,
      collateral: input.collateral,
      coin: p.coin,
      side: h.size > 0 ? "long" as const : "short" as const,
      size: Math.abs(h.size),
      marginMode: p.leverage.type,
      leverage: p.leverage.value,
      entryPrice: num(p.entryPx),
      price: round(h.price),
      notional: round(h.notional),
      unrealizedPnl: required(p.unrealizedPnl, "unrealised PnL"),
      marginUsed: required(p.marginUsed, "margin used"),
      maintenanceMargin: round(individualMaintenance),
      isolatedMarginRemaining: nullableRound(h.isolatedEquity),
      isolatedMaintenanceBuffer: nullableRound(h.isolatedEquity === null ? null : h.isolatedEquity - individualMaintenance),
      liquidation: {
        price: liquidation,
        changePct: liquidation === null ? null : round((liquidation - h.price) / h.price * 100),
        distancePct: nullableRound(distance),
        status: liquidation === null ? "not_reported" as const : reached ? "reached" as const : "reported" as const
      },
      fundingRateHourly: num(h.context?.funding),
      estimatedFundingCost24h: nullableRound(funding(h)),
      protection,
      flags
    };
  });

  const scenarios = input.scenarios.map(scenario => {
    const results = holdings.map(h => {
      const change = (scenario.changes.get(h.position.coin) ?? scenario.defaultChangePct) / 100;
      const price = h.price * (1 + change);
      return {
        h,
        pnl: h.size * (price - h.price),
        maintenance: h.maintenance(Math.abs(h.size) * price)
      };
    });
    const crossResults = results.filter(r => r.h.position.leverage.type === "cross");
    const crossPnl = sum(crossResults, r => r.pnl);
    const estimatedCrossValue = crossValue + crossPnl;
    const estimatedCrossMaintenance = Math.max(0, crossMaintenance + sum(crossResults, r => r.maintenance) - calculatedCross);
    const crossBelowMaintenance = cross.length > 0 && estimatedCrossValue < estimatedCrossMaintenance;
    const isolatedAtRisk = results
      .filter(r => r.h.isolatedEquity !== null && r.h.isolatedEquity + r.pnl < r.maintenance)
      .map(r => r.h.position.coin);
    const pnlChange = sum(results, r => r.pnl);
    return {
      name: scenario.name,
      pnlChange: round(pnlChange),
      pnlChangePctOfAccount: accountValue > 0 ? round(pnlChange / accountValue * 100) : null,
      estimatedAccountValue: round(accountValue + pnlChange),
      cross: cross.length ? {
        estimatedAccountValue: round(estimatedCrossValue),
        estimatedMaintenanceMargin: round(estimatedCrossMaintenance),
        belowMaintenance: crossBelowMaintenance
      } : null,
      liquidationRiskCoins: [
        ...(crossBelowMaintenance ? cross.map(h => h.position.coin) : []),
        ...isolatedAtRisk
      ]
    };
  });

  const longNotional = sum(holdings, h => h.size > 0 ? h.notional : 0);
  const shortNotional = sum(holdings, h => h.size < 0 ? h.notional : 0);
  const fundingValues = holdings.map(funding);
  return {
    summary: {
      user,
      dex,
      collateral: input.collateral,
      time: state.time,
      accountValue: round(accountValue),
      withdrawable: num(state.withdrawable),
      positionCount: holdings.length,
      isolatedPositionCount: isolated.length,
      longNotional: round(longNotional),
      shortNotional: round(shortNotional),
      grossNotional: round(longNotional + shortNotional),
      netNotional: round(longNotional - shortNotional),
      effectiveLeverage: accountValue > 0 ? round((longNotional + shortNotional) / accountValue) : null,
      unrealizedPnl: round(sum(holdings, h => required(h.position.unrealizedPnl, "unrealised PnL"))),
      estimatedFundingCost24h: fundingValues.some(value => value === null)
        ? null
        : round(sum(fundingValues, value => value ?? 0)),
      cross: {
        accountValue: round(crossValue),
        maintenanceMargin: round(crossMaintenance),
        maintenanceBuffer: round(crossValue - crossMaintenance),
        belowMaintenance: cross.length > 0 && crossValue < crossMaintenance
      },
      maintenanceApproximate: input.maintenanceApproximate
    },
    positions,
    scenarios
  };
}
