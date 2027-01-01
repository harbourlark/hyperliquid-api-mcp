import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectAccountAccess } from "./account-access.js";

const user = "0x1111111111111111111111111111111111111111";
const wallet = "0x2222222222222222222222222222222222222222";
const old = "0x3333333333333333333333333333333333333333";
const day = 86_400_000;
const now = Date.UTC(2027, 0, 1);

function fixture(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const client = {
    getUserRole: async () => ({ role: "user" }),
    getUserRateLimit: async (params: { user?: string }) => {
      calls.push(params.user ?? "");
      return { cumVlm: "1000", nRequestsCap: 100, nRequestsUsed: 95, nRequestsSurplus: 3 };
    },
    getExtraAgents: async () => [
      { address: wallet, name: "trading", validUntil: now + 2 * day },
      { address: old, name: "old", validUntil: now - day }
    ],
    getMultiSigSigners: async () => null,
    ...overrides
  };
  return { client: client as unknown as Parameters<typeof inspectAccountAccess>[0], calls };
}

test("reports request usage and API wallet expiry", async () => {
  const { client } = fixture();
  const result = await inspectAccountAccess(client, { user, wallet }, now);
  assert.equal(result.rateLimit?.remainingRequests, 5);
  assert.equal(result.rateLimit?.requestSurplus, 3);
  assert.deepEqual(result.apiWallets?.map(w => w.status), ["expired", "expiring soon"]);
  assert.equal(result.checkedWallet?.listed, true);
  assert.equal(result.walletSummary?.expired, 1);
  assert.ok(result.warnings.some(w => w.includes("90%")));
});

test("resolves an API wallet to its owning account", async () => {
  const { client, calls } = fixture({
    getUserRole: async () => ({ role: "agent", data: { user } })
  });
  const result = await inspectAccountAccess(client, { user: wallet, expiryWarningDays: 1 }, now);
  assert.equal(result.account, user);
  assert.deepEqual(calls, [user]);
  assert.equal(result.checkedWallet?.wallet?.status, "active");
});

test("keeps available sections when another request fails", async () => {
  const { client } = fixture({
    getExtraAgents: async () => { throw new Error("unavailable"); },
    getMultiSigSigners: async () => ({ authorizedUsers: [user, wallet], threshold: 2 })
  });
  const result = await inspectAccountAccess(client, { user, wallet }, now);
  assert.equal(result.apiWallets, null);
  assert.equal(result.checkedWallet?.listed, null);
  assert.equal(result.rateLimit?.requestsUsed, 95);
  assert.equal(result.multisig.configuration?.threshold, 2);
  assert.ok(result.warnings.includes("API wallets unavailable: unavailable"));
});
