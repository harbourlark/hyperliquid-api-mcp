import { test } from "node:test";
import assert from "node:assert/strict";
import type { AccountRequest, StakingDelegation, ValidatorSummary } from "@siebly/hyperliquid-api";
import { listValidators } from "./validators.js";

function validator(name: string, index: number, overrides: Partial<ValidatorSummary> = {}): ValidatorSummary {
  return {
    commission: "0.05",
    description: "",
    isActive: true,
    isJailed: false,
    name,
    nRecentBlocks: 2,
    signer: "0x" + String(index + 5).padStart(40, "0"),
    stake: 100,
    stats: [["week", { uptimeFraction: "0.99", predictedApr: "0.02", nSamples: 100 }]],
    unjailableAfter: null,
    validator: "0x" + String(index).padStart(40, "0"),
    ...overrides
  };
}

const a = validator("Alpha", 1, { stake: 600 });
const b = validator("Beta", 2, {
  stake: 300,
  commission: "0.01",
  stats: [["week", { uptimeFraction: "1", predictedApr: "0.03", nSamples: 100 }]]
});
const c = validator("Gamma", 3, { stake: 100, isActive: false, isJailed: true, stats: [] });
const d = validator("Delta", 4, { stake: 0, stats: [] });

function client() {
  const calls: AccountRequest[] = [];
  const delegations: StakingDelegation[] = [
    { validator: b.validator, amount: "12.5", lockedUntilTimestamp: 1000 },
    { validator: "0x" + "f".repeat(40), amount: "2", lockedUntilTimestamp: 2000 }
  ];
  return {
    calls,
    async getValidatorSummaries() { return [c, d, b, a]; },
    async getStakingDelegations(params: AccountRequest = {}) { calls.push(params); return delegations; }
  };
}

test("validators default to active validators ranked by stake and paginate", async () => {
  const cl = client();
  const first = await listValidators(cl, { limit: 2 });
  assert.deepEqual(first.validators.map(v => v.name), ["Alpha", "Beta"]);
  assert.equal(first.nextOffset, 2);
  assert.equal(first.validators[0]!.stakeSharePct, 60);
  assert.deepEqual(first.summary, {
    totalValidators: 4, activeValidators: 3, jailedValidators: 1, totalStake: "1000", activeStake: "900"
  });
  assert.equal(cl.calls.length, 0);
  const second = await listValidators(cl, { limit: 2, offset: 2 });
  assert.deepEqual(second.validators.map(v => v.name), ["Delta"]);
  assert.equal(second.nextOffset, null);
});

test("validators sort missing statistics last and apply commission filters", async () => {
  const cl = client();
  const uptime = await listValidators(cl, { status: "all", sort: "uptime" });
  assert.deepEqual(uptime.validators.map(v => v.name), ["Beta", "Alpha", "Gamma", "Delta"]);
  const commission = await listValidators(cl, { maxCommissionPct: 1 });
  assert.deepEqual(commission.validators.map(v => v.name), ["Beta"]);
  assert.equal(commission.validators[0]!.predictedAprPct, 3);
  const jailed = await listValidators(cl, { status: "jailed" });
  assert.deepEqual(jailed.validators.map(v => v.name), ["Gamma"]);
});

test("validators attach public delegations and match names and addresses", async () => {
  const cl = client();
  const user = "0x" + "a".repeat(40);
  const result = await listValidators(cl, { user, search: "BETA" });
  assert.equal(result.validators[0]!.delegation?.amount, "12.5");
  assert.equal(result.unmatchedDelegations?.length, 1);
  assert.deepEqual(cl.calls, [{ user }]);
  assert.equal((await listValidators(cl, { search: a.validator })).validators[0]!.name, "Alpha");
  const empty = await listValidators(cl, { search: "missing" });
  assert.equal(empty.count, 0);
});
