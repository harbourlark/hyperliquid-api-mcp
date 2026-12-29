import type { FundingHistory, GetFundingHistoryRequest, RestClient } from "@siebly/hyperliquid-api";

// The exchange returns at most 500 funding entries per request. Ten pages comfortably
// cover the 30-day maximum of a single tool call while bounding repeated requests.
export const MAX_FUNDING_PAGES = 10;
export const MAX_FUNDING_RECORDS = 1000;

/** Fetch every funding entry in an inclusive time range, oldest first. */
export async function fetchFundingHistory(
  client: Pick<RestClient, "getFundingHistory">,
  params: GetFundingHistoryRequest & { endTime: number }
): Promise<FundingHistory[]> {
  const { coin, startTime, endTime } = params;
  const entries = new Map<string, FundingHistory>();
  let cursor = startTime;

  for (let pageNumber = 0; pageNumber < MAX_FUNDING_PAGES && cursor <= endTime; pageNumber++) {
    const page = await client.getFundingHistory({ coin, startTime: cursor, endTime });
    if (page.length === 0) break;

    let added = 0;
    let latest = -Infinity;
    for (const entry of page) {
      if (!Number.isFinite(entry.time)) {
        throw new Error(`Hyperliquid returned a funding entry with an invalid time for ${coin}.`);
      }
      latest = Math.max(latest, entry.time);
      if (entry.time < startTime || entry.time > endTime) continue;
      const key = JSON.stringify([entry.coin, entry.time]);
      if (!entries.has(key)) {
        entries.set(key, entry);
        added++;
      }
    }

    if (entries.size > MAX_FUNDING_RECORDS) {
      throw new Error(`Funding history for ${coin} exceeded ${MAX_FUNDING_RECORDS} records. Request a shorter window.`);
    }
    if (latest < cursor) {
      throw new Error(`Hyperliquid returned a funding page that did not move forwards for ${coin}.`);
    }
    if (added === 0 || latest >= endTime) break;

    // startTime is inclusive, so the next page repeats the last entry; duplicates are removed above.
    cursor = latest;

    if (pageNumber === MAX_FUNDING_PAGES - 1) {
      throw new Error(`Funding history for ${coin} exceeded ${MAX_FUNDING_PAGES} pages. Request a shorter window.`);
    }
  }

  return [...entries.values()].sort((a, b) => a.time - b.time);
}

