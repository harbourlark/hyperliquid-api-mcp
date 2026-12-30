import type { RestClient } from "@siebly/hyperliquid-api";

export async function listSpotMarkets(
  client: Pick<RestClient, "getSpotAssetContexts">,
  options: { search?: string; quote?: string; limit: number; offset: number }
) {
  const [meta, contexts] = await client.getSpotAssetContexts();
  const tokens = new Map(meta.tokens.map(token => [token.index, token]));
  const byCoin = new Map(contexts.map(context => [context.coin, context]));
  const search = options.search?.trim().toUpperCase();
  const quote = options.quote?.trim().toUpperCase();
  const markets = meta.universe.flatMap(pair => {
    const baseToken = tokens.get(pair.tokens[0]);
    const quoteToken = tokens.get(pair.tokens[1]);
    if (!baseToken || !quoteToken) return [];
    const name = baseToken.name + "/" + quoteToken.name;
    if (quote && quoteToken.name.toUpperCase() !== quote) return [];
    if (search && !name.toUpperCase().includes(search) && pair.name.toUpperCase() !== search &&
        baseToken.tokenId.toUpperCase() !== search) return [];
    const context = byCoin.get(pair.name);
    const mark = context ? Number(context.markPx) : null;
    const previous = context ? Number(context.prevDayPx) : null;
    return [{
      pair: name,
      coin: pair.name,
      base: { name: baseToken.name, tokenId: baseToken.tokenId, szDecimals: baseToken.szDecimals },
      quote: { name: quoteToken.name, tokenId: quoteToken.tokenId, szDecimals: quoteToken.szDecimals },
      midPx: context?.midPx ?? null,
      markPx: context?.markPx ?? null,
      changePercent: mark !== null && previous ? ((mark - previous) / previous) * 100 : null,
      dayBaseVlm: context?.dayBaseVlm ?? null,
      dayNtlVlm: context?.dayNtlVlm ?? null,
      circulatingSupply: context?.circulatingSupply ?? null
    }];
  }).sort((a, b) => Number(b.dayNtlVlm ?? 0) - Number(a.dayNtlVlm ?? 0));
  const page = markets.slice(options.offset, options.offset + options.limit);
  const end = options.offset + page.length;
  return { total: markets.length, offset: options.offset, count: page.length, nextOffset: end < markets.length ? end : null, markets: page };
}

export async function inspectVault(
  client: Pick<RestClient, "getVaultDetails" | "getPerpAccountSummary">,
  vaultAddress: string,
  user: string | undefined,
  followersLimit: number
) {
  const [vault, state] = await Promise.all([
    client.getVaultDetails(user ? { vaultAddress, user } : { vaultAddress }),
    client.getPerpAccountSummary({ user: vaultAddress })
  ]);
  if (!vault) throw new Error("No Hyperliquid vault found for " + vaultAddress + ".");
  const followers = [...vault.followers].sort((a, b) => Number(b.vaultEquity) - Number(a.vaultEquity));
  return {
    name: vault.name,
    vaultAddress: vault.vaultAddress,
    description: vault.description,
    leader: vault.leader,
    isClosed: vault.isClosed,
    allowDeposits: vault.allowDeposits,
    apr: vault.apr,
    leaderFraction: vault.leaderFraction,
    leaderCommission: vault.leaderCommission,
    relationship: vault.relationship,
    followerState: vault.followerState,
    reportedFollowerCount: followers.length,
    followers: followers.slice(0, followersLimit),
    defaultDexAccount: {
      marginSummary: state.marginSummary,
      positions: state.assetPositions.map(p => p.position)
    },
    portfolio: vault.portfolio.map(([period, data]) => ({
      period,
      latestAccountValue: data.accountValueHistory.at(-1) ?? null,
      latestPnl: data.pnlHistory.at(-1) ?? null,
      volume: data.vlm
    }))
  };
}

export async function inspectHoldings(
  client: Pick<RestClient,
    "getUserVaultDeposits" | "getLeadingVaults" | "getStakingSummary" |
    "getStakingDelegations" | "getStakingRewards" | "getStakingHistory">,
  user: string,
  limit: number
) {
  const [deposits, leading, summary, delegations, rewards, history] = await Promise.all([
    client.getUserVaultDeposits({ user }),
    client.getLeadingVaults({ user }),
    client.getStakingSummary({ user }),
    client.getStakingDelegations({ user }),
    client.getStakingRewards({ user }),
    client.getStakingHistory({ user })
  ]);
  return {
    user,
    vaults: {
      totalEquity: deposits.reduce((sum, deposit) => sum + Number(deposit.equity), 0),
      depositCount: deposits.length,
      deposits: deposits.slice(0, limit),
      leadingCount: leading.length,
      leading: leading.slice(0, limit)
    },
    staking: {
      summary,
      delegationCount: delegations.length,
      delegations: delegations.slice(0, limit),
      rewardCount: rewards.length,
      rewards: [...rewards].sort((a, b) => b.time - a.time).slice(0, limit),
      historyCount: history.length,
      history: [...history].sort((a, b) => b.time - a.time).slice(0, limit)
    }
  };
}

export async function listSubaccounts(
  client: Pick<RestClient, "getSubAccountsWithAllDexStates">,
  user: string,
  limit: number,
  offset: number
) {
  const all = (await client.getSubAccountsWithAllDexStates({ user })) ?? [];
  const page = all.slice(offset, offset + limit);
  const end = offset + page.length;
  return {
    user,
    total: all.length,
    offset,
    count: page.length,
    nextOffset: end < all.length ? end : null,
    subaccounts: page.map(account => ({
      name: account.name,
      address: account.subAccountUser,
      master: account.master,
      abstraction: account.abstraction ?? null,
      spotBalances: account.spotState.balances,
      perpetualDexes: account.dexToClearinghouseState.map(([dex, state]) => ({
        dex: dex || "default",
        marginSummary: state.marginSummary,
        withdrawable: state.withdrawable,
        positions: state.assetPositions.map(p => p.position)
      }))
    }))
  };
}
