import type { RestClient, ValidatorSummary } from "@siebly/hyperliquid-api";

export type ValidatorPeriod = ValidatorSummary["stats"][number][0];
export type ValidatorStatus = "active" | "inactive" | "jailed" | "all";
export type ValidatorSort = "stake" | "uptime" | "predictedApr" | "commission";

export interface ValidatorQuery {
  search?: string;
  user?: string;
  status?: ValidatorStatus;
  period?: ValidatorPeriod;
  sort?: ValidatorSort;
  maxCommissionPct?: number;
  limit?: number;
  offset?: number;
}

function percentage(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n * 100 : null;
}

export async function listValidators(
  client: Pick<RestClient, "getValidatorSummaries" | "getStakingDelegations">,
  query: ValidatorQuery = {}
) {
  const {
    status = "active",
    period = "week",
    sort = "stake",
    limit = 20,
    offset = 0
  } = query;
  const [validators, delegations] = await Promise.all([
    client.getValidatorSummaries(),
    query.user ? client.getStakingDelegations({ user: query.user }) : Promise.resolve(null)
  ]);

  const exactStake = validators.reduce((sum, v) => sum + BigInt(Math.max(0, Math.trunc(v.stake))), 0n);
  const exactActiveStake = validators.reduce((sum, v) => sum + (v.isActive ? BigInt(Math.max(0, Math.trunc(v.stake))) : 0n), 0n);
  const totalStake = Number(exactStake);
  const delegationMap = new Map((delegations ?? []).map(d => [d.validator.toLowerCase(), d]));
  const search = query.search?.trim().toLowerCase() ?? "";

  const rows = validators.map(v => {
    const stats = v.stats.find(([name]) => name === period)?.[1];
    const delegation = delegationMap.get(v.validator.toLowerCase());
    return {
      name: v.name,
      validator: v.validator,
      signer: v.signer,
      isActive: v.isActive,
      isJailed: v.isJailed,
      stake: String(v.stake),
      stakeSharePct: totalStake > 0 ? Math.max(0, v.stake) / totalStake * 100 : null,
      commissionPct: percentage(v.commission),
      recentBlocks: v.nRecentBlocks,
      uptimePct: percentage(stats?.uptimeFraction),
      predictedAprPct: percentage(stats?.predictedApr),
      statsSamples: stats?.nSamples ?? 0,
      ...(query.user ? { delegation: delegation ?? null } : {})
    };
  });

  const filtered = rows.filter(v => {
    if (status === "active" && !v.isActive) return false;
    if (status === "inactive" && v.isActive) return false;
    if (status === "jailed" && !v.isJailed) return false;
    if (query.maxCommissionPct !== undefined &&
        (v.commissionPct === null || v.commissionPct > query.maxCommissionPct)) return false;
    if (search && ![v.name, v.validator, v.signer].some(value => value.toLowerCase().includes(search))) return false;
    return true;
  });

  const metric = (v: typeof rows[number]): number | null => {
    switch (sort) {
      case "stake": return Number(v.stake);
      case "uptime": return v.uptimePct;
      case "predictedApr": return v.predictedAprPct;
      case "commission": return v.commissionPct;
    }
  };
  filtered.sort((a, b) => {
    const x = metric(a), y = metric(b);
    if (x === null && y !== null) return 1;
    if (y === null && x !== null) return -1;
    if (x !== null && y !== null && x !== y) return sort === "commission" ? x - y : y - x;
    return Number(b.stake) - Number(a.stake) || a.validator.localeCompare(b.validator);
  });

  const page = filtered.slice(offset, offset + limit);
  const end = offset + page.length;
  const known = new Set(validators.map(v => v.validator.toLowerCase()));
  return {
    period,
    sort,
    summary: {
      totalValidators: validators.length,
      activeValidators: validators.filter(v => v.isActive).length,
      jailedValidators: validators.filter(v => v.isJailed).length,
      totalStake: exactStake.toString(),
      activeStake: exactActiveStake.toString()
    },
    total: filtered.length,
    offset,
    count: page.length,
    nextOffset: end < filtered.length ? end : null,
    validators: page,
    ...(query.user ? {
      user: query.user,
      unmatchedDelegations: (delegations ?? []).filter(d => !known.has(d.validator.toLowerCase()))
    } : {}),
    notes: "Stake is reported as a decimal string in the units returned by Hyperliquid. Predicted annual rates are estimates based on recent data, not guaranteed returns."
  };
}
