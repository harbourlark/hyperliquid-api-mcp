import type {
  PortfolioEntry,
  PortfolioPeriod,
  RestClient,
  UserFill,
  UserFunding,
  UserNonFundingLedgerUpdate
} from "@siebly/hyperliquid-api";
import { formatError } from "./symbols.js";

const DAY = 86_400_000;
export const MAX_HISTORY_PAGES = 5;
export const MAX_FILL_PAGES = 3;

export const PORTFOLIO_PERIODS = [
  "day", "week", "month", "allTime",
  "perpDay", "perpWeek", "perpMonth", "perpAllTime"
] as const satisfies readonly PortfolioPeriod[];

export const LEDGER_TYPES = [
  "accountClassTransfer", "deposit", "withdraw", "internalTransfer",
  "subAccountTransfer", "liquidation", "rewardsClaim", "spotTransfer",
  "vaultCreate", "vaultDeposit", "vaultDistribution", "vaultWithdraw",
  "vaultLeaderCommission", "send", "deployGasAuction", "spotGenesis",
  "gossipPriorityGasAuction", "accountActivationGas", "cStakingTransfer",
  "borrowLend", "hip3LiquidatorDeposit", "hip3LiquidatorWithdraw",
  "reserveRequestWeight", "activateDexAbstraction"
] as const satisfies readonly UserNonFundingLedgerUpdate["delta"]["type"][];

export interface HistoryWindow {
  startTime: number;
  endTime: number;
}

function round(value: number): number {
  return Number(value.toFixed(8));
}

function numeric(value: string): number {
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n)) {
    throw new Error(`Hyperliquid returned an invalid numeric value: "${value}".`);
  }
  return n;
}

export function parseHistoryTime(value: string, field: "start" | "end"): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/i.exec(value);
  const invalid = new Error(`Invalid ${field} "${value}". Use a UTC date such as 2026-12-01 or a timestamp with a time zone such as 2026-12-01T09:30:00Z.`);
  if (!match) throw invalid;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1970 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw invalid;
  }
  if (match[4] !== undefined && (Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6] ?? 0) > 59)) {
    throw invalid;
  }
  const time = Date.parse(value.toUpperCase());
  if (!Number.isFinite(time)) throw invalid;
  return time;
}

export function resolveHistoryWindow(
  input: { days?: number; start?: string; end?: string },
  now = Date.now()
): HistoryWindow {
  if (input.days !== undefined && input.start !== undefined) {
    throw new Error("Pass either days or start, not both.");
  }
  const requestedEnd = input.end !== undefined ? parseHistoryTime(input.end, "end") : now;
  const endTime = Math.min(requestedEnd, now);
  const startTime = input.start !== undefined
    ? parseHistoryTime(input.start, "start")
    : endTime - (input.days ?? 7) * DAY;
  if (startTime > now) throw new Error("start is in the future.");
  if (startTime > requestedEnd || startTime > endTime) {
    throw new Error("start must be earlier than or equal to end.");
  }
  if (startTime < 0) throw new Error("start must be on or after 1970-01-01.");
  if (endTime - startTime > 365 * DAY) {
    throw new Error("The requested window is longer than 365 days. Split it into shorter windows.");
  }
  return { startTime, endTime };
}

export interface PagedHistory<T> {
  entries: T[];
  pages: number;
  complete: boolean;
  warning?: string;
  nextStartTime?: number;
  nextEndTime?: number;
}

/** Fetch pages in either direction, preserving separate events that share a timestamp. */
export async function fetchHistoryPages<T extends { time: number }>(
  load: (window: HistoryWindow) => Promise<T[]>,
  window: HistoryWindow,
  fullPageSize: number,
  options: { reversed?: boolean; maxPages?: number } = {}
): Promise<PagedHistory<T>> {
  const reversed = options.reversed === true;
  const maxPages = options.maxPages ?? MAX_HISTORY_PAGES;
  const entries: T[] = [];
  let cursor = reversed ? window.endTime : window.startTime;
  let boundary: number | undefined;
  const sorted = () => entries.sort((a, b) => a.time - b.time);

  const incomplete = (pages: number, warning: string): PagedHistory<T> => ({
    entries: sorted(),
    pages,
    complete: false,
    warning,
    ...(reversed
      ? { nextEndTime: boundary ?? cursor }
      : { nextStartTime: boundary ?? cursor })
  });

  for (let pageNumber = 0; pageNumber < maxPages; pageNumber++) {
    let page: T[];
    try {
      page = await load(reversed
        ? { startTime: window.startTime, endTime: cursor }
        : { startTime: cursor, endTime: window.endTime });
    } catch (error) {
      if (pageNumber === 0) throw error;
      return incomplete(pageNumber, `Pagination stopped after a failed request: ${formatError(error)}. Summaries cover only the retrieved entries.`);
    }
    if (page.length === 0) {
      return { entries: sorted(), pages: pageNumber + 1, complete: true };
    }

    const overlap = new Map<string, number>();
    if (pageNumber > 0) {
      for (const entry of entries) {
        if (entry.time === cursor) {
          const key = JSON.stringify(entry);
          overlap.set(key, (overlap.get(key) ?? 0) + 1);
        }
      }
    }

    let added = 0;
    let next = cursor;
    for (const entry of page) {
      if (!Number.isFinite(entry.time)) {
        throw new Error("Hyperliquid returned an account history entry with an invalid time.");
      }
      if (entry.time < window.startTime || entry.time > window.endTime) continue;
      if (reversed ? entry.time > cursor : entry.time < cursor) continue;
      if (reversed ? entry.time < next : entry.time > next) next = entry.time;
      if (pageNumber > 0 && entry.time === cursor) {
        const key = JSON.stringify(entry);
        const remaining = overlap.get(key) ?? 0;
        if (remaining > 0) {
          overlap.set(key, remaining - 1);
          continue;
        }
      }
      entries.push(entry);
      added++;
      if (boundary === undefined || (reversed ? entry.time < boundary : entry.time > boundary)) {
        boundary = entry.time;
      }
    }

    if (page.length < fullPageSize) {
      return { entries: sorted(), pages: pageNumber + 1, complete: true };
    }
    if (added === 0) {
      return incomplete(pageNumber + 1, "Pagination could not move past a repeated timestamp. Split the window into shorter ranges. Summaries cover only the retrieved entries.");
    }
    cursor = next;
  }
  const continuation = reversed ? "nextEndTime" : "nextStartTime";
  return incomplete(maxPages, `Stopped after ${maxPages} pages. Summaries cover only the retrieved entries. Continue from ${continuation}, which is inclusive and may repeat entries at that timestamp.`);
}

export type HistoryClient = Pick<
  RestClient,
  "getUserFillsByTime" | "getUserFundingHistory" | "getUserNonFundingLedgerUpdates"
>;

export type AccountHistoryKind = "fills" | "funding" | "ledger";

export interface AccountHistoryQuery extends HistoryWindow {
  user: string;
  kind: AccountHistoryKind;
  coin?: string;
  ledgerTypes?: UserNonFundingLedgerUpdate["delta"]["type"][];
  limit: number;
  offset: number;
}

const MAX_COIN_SUMMARIES = 30;

function iso(time: number): string {
  return new Date(time).toISOString();
}

export function summariseFunding(entries: UserFunding[]) {
  let received = 0;
  let paid = 0;
  const byCoin = new Map<string, { coin: string; entries: number; receivedUsdc: number; paidUsdc: number; netUsdc: number }>();
  for (const entry of entries) {
    const amount = numeric(entry.delta.usdc);
    const row = byCoin.get(entry.delta.coin) ?? { coin: entry.delta.coin, entries: 0, receivedUsdc: 0, paidUsdc: 0, netUsdc: 0 };
    row.entries++;
    if (amount >= 0) {
      received += amount;
      row.receivedUsdc += amount;
    } else {
      paid -= amount;
      row.paidUsdc -= amount;
    }
    row.netUsdc += amount;
    byCoin.set(row.coin, row);
  }
  const coins = [...byCoin.values()].sort((a, b) => Math.abs(b.netUsdc) - Math.abs(a.netUsdc));
  return {
    receivedUsdc: round(received),
    paidUsdc: round(paid),
    netUsdc: round(received - paid),
    byCoin: coins.slice(0, MAX_COIN_SUMMARIES).map(row => ({
      ...row,
      receivedUsdc: round(row.receivedUsdc),
      paidUsdc: round(row.paidUsdc),
      netUsdc: round(row.netUsdc)
    })),
    ...(coins.length > MAX_COIN_SUMMARIES ? { omittedCoins: coins.length - MAX_COIN_SUMMARIES } : {})
  };
}

interface FillSummary {
  fills: number;
  buys: number;
  sells: number;
  buyNotionalUsd: number;
  sellNotionalUsd: number;
  totalNotionalUsd: number;
  closedPnlUsd: number;
}

function emptyFillSummary(): FillSummary {
  return { fills: 0, buys: 0, sells: 0, buyNotionalUsd: 0, sellNotionalUsd: 0, totalNotionalUsd: 0, closedPnlUsd: 0 };
}

function addFill(summary: FillSummary, fill: UserFill): void {
  const notional = numeric(fill.px) * numeric(fill.sz);
  summary.fills++;
  if (fill.side === "B") {
    summary.buys++;
    summary.buyNotionalUsd += notional;
  } else {
    summary.sells++;
    summary.sellNotionalUsd += notional;
  }
  summary.totalNotionalUsd += notional;
  summary.closedPnlUsd += numeric(fill.closedPnl);
}

function roundFills<T extends FillSummary>(summary: T): T {
  return {
    ...summary,
    buyNotionalUsd: round(summary.buyNotionalUsd),
    sellNotionalUsd: round(summary.sellNotionalUsd),
    totalNotionalUsd: round(summary.totalNotionalUsd),
    closedPnlUsd: round(summary.closedPnlUsd)
  };
}

export function summariseFills(entries: UserFill[]) {
  const total = emptyFillSummary();
  const byCoin = new Map<string, FillSummary & { coin: string }>();
  for (const fill of entries) {
    addFill(total, fill);
    const row = byCoin.get(fill.coin) ?? { coin: fill.coin, ...emptyFillSummary() };
    addFill(row, fill);
    byCoin.set(fill.coin, row);
  }
  const coins = [...byCoin.values()].sort((a, b) => b.totalNotionalUsd - a.totalNotionalUsd);
  return {
    ...roundFills(total),
    byCoin: coins.slice(0, MAX_COIN_SUMMARIES).map(roundFills),
    ...(coins.length > MAX_COIN_SUMMARIES ? { omittedCoins: coins.length - MAX_COIN_SUMMARIES } : {})
  };
}

export async function fetchAccountHistory(client: HistoryClient, query: AccountHistoryQuery) {
  const window = { startTime: query.startTime, endTime: query.endTime };
  const { user } = query;
  if (query.kind === "ledger" && query.coin !== undefined) {
    throw new Error("coin applies only to fills and funding. Use ledgerTypes to filter ledger entries.");
  }
  if (query.kind !== "ledger" && query.ledgerTypes !== undefined) {
    throw new Error("ledgerTypes applies only when kind is ledger.");
  }

  function output<T extends { time: number }>(history: PagedHistory<T>, filtered: T[], summary: unknown) {
    const newest = [...filtered].reverse();
    const selected = newest.slice(query.offset, query.offset + query.limit);
    const nextOffset = query.offset + selected.length;
    return {
      kind: query.kind,
      start: iso(query.startTime),
      end: iso(query.endTime),
      ...(query.coin !== undefined ? { coin: query.coin } : {}),
      complete: history.complete,
      ...(history.warning ? { warning: history.warning } : {}),
      ...(history.nextStartTime !== undefined ? { nextStartTime: iso(history.nextStartTime) } : {}),
      ...(history.nextEndTime !== undefined ? { nextEndTime: iso(history.nextEndTime) } : {}),
      ...(query.kind === "fills" ? { retentionNote: "Hyperliquid provides only the 10,000 most recent fills for an account." } : {}),
      retrievedCount: history.entries.length,
      matchingCount: filtered.length,
      summary,
      count: selected.length,
      entries: selected.map(entry => ({ ...entry, timeUtc: iso(entry.time) })),
      ...(query.limit > 0 && nextOffset < filtered.length ? { nextOffset } : {})
    };
  }

  if (query.kind === "fills") {
    const history = await fetchHistoryPages(
      range => client.getUserFillsByTime({ user, ...range, reversed: true }),
      window,
      2000,
      // Each 2000-fill page carries a high request weight, so fills stop sooner.
      { reversed: true, maxPages: MAX_FILL_PAGES }
    );
    const filtered = query.coin === undefined ? history.entries : history.entries.filter(e => e.coin === query.coin);
    return output(history, filtered, summariseFills(filtered));
  }
  if (query.kind === "funding") {
    const history = await fetchHistoryPages(
      range => client.getUserFundingHistory({ user, ...range }),
      window,
      500
    );
    const filtered = query.coin === undefined ? history.entries : history.entries.filter(e => e.delta.coin === query.coin);
    return output(history, filtered, summariseFunding(filtered));
  }
  const history = await fetchHistoryPages(
    range => client.getUserNonFundingLedgerUpdates({ user, ...range }),
    window,
    // Continue at 500 to handle either ledger page size; the SDK documents up to 2000.
    500
  );
  const types = query.ledgerTypes ? new Set<string>(query.ledgerTypes) : undefined;
  const filtered = types ? history.entries.filter(e => types.has(e.delta.type)) : history.entries;
  const countByType: Record<string, number> = {};
  for (const entry of filtered) {
    countByType[entry.delta.type] = (countByType[entry.delta.type] ?? 0) + 1;
  }
  return output(history, filtered, { countByType });
}

function sample<T>(values: T[], maxPoints: number): T[] {
  if (maxPoints <= 0) return [];
  if (values.length <= maxPoints) return values;
  return Array.from({ length: maxPoints }, (_, i) => {
    const index = Math.round(i * (values.length - 1) / (maxPoints - 1));
    return values[index];
  });
}

export function summarisePortfolio(
  portfolio: PortfolioEntry[],
  options: { period?: PortfolioPeriod; maxPoints?: number } = {}
) {
  const selected = options.period ? portfolio.filter(([period]) => period === options.period) : portfolio;
  const maxPoints = options.maxPoints ?? (options.period ? 20 : 0);
  return selected.map(([period, snapshot]) => {
    const values = [...snapshot.accountValueHistory].sort((a, b) => a[0] - b[0]);
    const pnls = [...snapshot.pnlHistory].sort((a, b) => a[0] - b[0]);
    const valueNumbers = values.map(([, value]) => numeric(value));
    let peak: number | undefined;
    let maxDecline = 0;
    for (const [, value] of pnls) {
      const pnl = numeric(value);
      peak = peak === undefined ? pnl : Math.max(peak, pnl);
      maxDecline = Math.max(maxDecline, peak - pnl);
    }
    const pnlByTime = new Map(pnls);
    const point = ([time, value]: [number, string]) => ({ timeUtc: iso(time), value: numeric(value) });
    return {
      period,
      start: values[0] ? point(values[0]) : null,
      end: values.length > 0 ? point(values[values.length - 1]) : null,
      accountValueChange: valueNumbers.length > 0
        ? round(valueNumbers[valueNumbers.length - 1] - valueNumbers[0])
        : null,
      minAccountValue: valueNumbers.length > 0 ? valueNumbers.reduce((a, b) => Math.min(a, b)) : null,
      maxAccountValue: valueNumbers.length > 0 ? valueNumbers.reduce((a, b) => Math.max(a, b)) : null,
      pnl: pnls.length > 0 ? round(numeric(pnls[pnls.length - 1][1]) - numeric(pnls[0][1])) : null,
      maxPnlDecline: pnls.length > 0 ? round(maxDecline) : null,
      volume: numeric(snapshot.vlm),
      ...(maxPoints > 0 ? {
        history: sample(values, maxPoints).map(([time, value]) => ({
          timeUtc: iso(time),
          accountValue: numeric(value),
          pnl: pnlByTime.has(time) ? numeric(pnlByTime.get(time)!) : null
        }))
      } : {})
    };
  });
}
