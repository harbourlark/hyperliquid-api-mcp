import type { ExtraAgent, RestClient } from "@siebly/hyperliquid-api";

type AccessClient = Pick<
  RestClient,
  "getUserRole" | "getUserRateLimit" | "getExtraAgents" | "getMultiSigSigners"
>;

export interface AccountAccessQuery {
  user: string;
  wallet?: string;
  expiryWarningDays?: number;
}

const DAY = 86_400_000;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function inspectAccountAccess(
  client: AccessClient,
  query: AccountAccessQuery,
  now = Date.now()
) {
  const user = query.user.toLowerCase();
  const role = await client.getUserRole({ user });
  const account = role.role === "agent" ? role.data.user.toLowerCase() : user;
  const requestedWallet = query.wallet?.toLowerCase() ?? (role.role === "agent" ? user : undefined);
  const warningDays = query.expiryWarningDays ?? 7;

  const [rate, agents, multisig] = await Promise.allSettled([
    client.getUserRateLimit({ user: account }),
    client.getExtraAgents({ user: account }),
    client.getMultiSigSigners({ user: account })
  ]);
  const warnings: string[] = [];

  let rateLimit = null;
  if (rate.status === "fulfilled") {
    const r = rate.value;
    const remainingRequests = Math.max(0, r.nRequestsCap - r.nRequestsUsed);
    rateLimit = {
      cumulativeVolume: r.cumVlm,
      requestCap: r.nRequestsCap,
      requestsUsed: r.nRequestsUsed,
      requestSurplus: r.nRequestsSurplus,
      remainingRequests,
      usedPct: r.nRequestsCap > 0 ? r.nRequestsUsed / r.nRequestsCap * 100 : null
    };
    if (r.nRequestsUsed >= r.nRequestsCap) {
      warnings.push("The account has used all requests allowed by its reported request cap.");
    } else if (r.nRequestsCap > 0 && r.nRequestsUsed / r.nRequestsCap >= 0.9) {
      warnings.push("The account has used at least 90% of its reported request cap.");
    }
  } else {
    warnings.push("Rate limit unavailable: " + message(rate.reason));
  }

  function walletDetails(agent: ExtraAgent) {
    const expiry = agent.validUntil;
    const validExpiry = expiry !== null && Number.isFinite(expiry) && Math.abs(expiry) <= 8.64e15;
    const daysRemaining = validExpiry ? (expiry - now) / DAY : null;
    const status = expiry === null
      ? "no expiry reported"
      : !validExpiry
        ? "unknown expiry"
        : expiry <= now
          ? "expired"
          : expiry - now <= warningDays * DAY
            ? "expiring soon"
            : "active";
    return {
      address: agent.address,
      name: agent.name,
      validUntil: validExpiry ? new Date(expiry).toISOString() : null,
      daysRemaining,
      status
    };
  }

  const wallets = agents.status === "fulfilled"
    ? agents.value.map(walletDetails).sort((a, b) => {
        if (a.validUntil === null) return b.validUntil === null ? a.address.localeCompare(b.address) : 1;
        if (b.validUntil === null) return -1;
        return a.validUntil.localeCompare(b.validUntil) || a.address.localeCompare(b.address);
      })
    : null;
  if (agents.status === "rejected") {
    warnings.push("API wallets unavailable: " + message(agents.reason));
  }

  let checkedWallet = null;
  if (requestedWallet) {
    const found = wallets?.find(w => w.address.toLowerCase() === requestedWallet) ?? null;
    checkedWallet = {
      address: requestedWallet,
      listed: wallets === null ? null : found !== null,
      isAccountAddress: requestedWallet === account,
      wallet: found
    };
    if (wallets !== null && !found) {
      warnings.push("The requested wallet is not listed among this account's API wallets.");
    }
  }

  if (multisig.status === "rejected") {
    warnings.push("Multisig configuration unavailable: " + message(multisig.reason));
  }
  if (role.role === "missing") {
    warnings.push("Hyperliquid does not report an existing account for this address.");
  }
  if (role.role === "subAccount") {
    warnings.push("This is a subaccount. Its master account address is included in accountRole.");
  }

  return {
    requestedAddress: user,
    account,
    accountRole: role,
    checkedAt: new Date(now).toISOString(),
    expiryWarningDays: warningDays,
    rateLimit,
    apiWallets: wallets,
    walletSummary: wallets === null ? null : {
      total: wallets.length,
      active: wallets.filter(w => w.status === "active").length,
      expiringSoon: wallets.filter(w => w.status === "expiring soon").length,
      expired: wallets.filter(w => w.status === "expired").length,
      other: wallets.filter(w => !["active", "expiring soon", "expired"].includes(w.status)).length
    },
    checkedWallet,
    multisig: multisig.status === "fulfilled"
      ? { available: true, configuration: multisig.value }
      : { available: false, configuration: null },
    warnings
  };
}
