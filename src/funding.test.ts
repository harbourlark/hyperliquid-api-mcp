import { test } from "node:test";
import assert from "node:assert/strict";
import type { FundingHistory, GetFundingHistoryRequest } from "@siebly/hyperliquid-api";
import { fetchFundingHistory, MAX_FUNDING_PAGES } from "./funding.js";

const HOUR = 3_600_000;
const startTime = Date.UTC(2026, 10, 29, 13);
const endTime = startTime + 720 * HOUR;

const funding = (time: number): FundingHistory => ({
  coin: "BTC",
  fundingRate: "0.0000125",
  premium: "-0.0003",
  time
});

function fakeClient(data: FundingHistory[]) {
  const calls: GetFundingHistoryRequest[] = [];
  return {
    calls,
    async getFundingHistory(params: GetFundingHistoryRequest): Promise<FundingHistory[]> {
      calls.push(params);
      return data
        .filter(entry => entry.time >= params.startTime && entry.time <= (params.endTime ?? Infinity))
        .slice(0, 500);
    }
  };
}

test("funding history paginates across 30 days and removes overlapping entries", async () => {
  const data = Array.from({ length: 721 }, (_, i) => funding(startTime + i * HOUR));
  const client = fakeClient(data);

  const history = await fetchFundingHistory(client, { coin: "BTC", startTime, endTime });

  assert.deepEqual(history, data);
  assert.deepEqual(client.calls, [
    { coin: "BTC", startTime, endTime },
    { coin: "BTC", startTime: data[499]!.time, endTime }
  ]);
});

test("funding history stops when the exchange returns no new data", async () => {
  const data = [
    funding(startTime - HOUR),
    funding(startTime + HOUR),
    funding(startTime + 2 * HOUR),
    funding(endTime + HOUR)
  ];
  const history = await fetchFundingHistory(fakeClient(data), { coin: "BTC", startTime, endTime });
  assert.deepEqual(history, data.slice(1, 3));

  const empty = fakeClient([]);
  assert.deepEqual(await fetchFundingHistory(empty, { coin: "BTC", startTime, endTime }), []);
  assert.equal(empty.calls.length, 1);
});

test("funding history removes duplicates, keeps chronological order and excludes out-of-range entries", async () => {
  const first = funding(startTime + HOUR);
  const second = funding(startTime + 2 * HOUR);
  const third = funding(endTime);
  const pages: FundingHistory[][] = [
    [second, first, first],
    [second, third, funding(endTime + HOUR), funding(startTime - HOUR)]
  ];
  let calls = 0;
  const client = {
    async getFundingHistory(): Promise<FundingHistory[]> {
      return pages[calls++] ?? [];
    }
  };
  assert.deepEqual(
    await fetchFundingHistory(client, { coin: "BTC", startTime, endTime }),
    [first, second, third]
  );
});

test("funding history fails instead of returning a partial result at the pagination limit", async () => {
  let calls = 0;
  const client = {
    async getFundingHistory(params: GetFundingHistoryRequest): Promise<FundingHistory[]> {
      calls++;
      return [funding(params.startTime + HOUR)];
    }
  };
  await assert.rejects(
    fetchFundingHistory(client, { coin: "BTC", startTime, endTime }),
    /Request a shorter window/
  );
  assert.equal(calls, MAX_FUNDING_PAGES);
});
