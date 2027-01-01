import type {
  PerpAsset,
  PerpDex,
  PerpMarginTier,
  ResolvedAsset,
  RestClient,
  SpotMeta
} from "@siebly/hyperliquid-api";
import { formatError } from "./symbols.js";

export const ROUNDING_MODES = ["down", "up", "nearest"] as const;
export type RoundingMode = typeof ROUNDING_MODES[number];

export interface MarketSpecRequest {
  coin: string;
  price?: string;
  size?: string;
  quoteAmount?: string;
  leverage?: number;
}

type SpecClient = Pick<RestClient,
  "resolveAsset" | "getPerpAssetContexts" | "getSpotAssetContexts" |
  "getPerpsAtOpenInterestCap" | "getPerpDexs" | "getMarginTable"
>;

interface Decimal {
  c: bigint;
  scale: number;
}

const pow10 = (n: number): bigint => 10n ** BigInt(n);
const DECIMAL_PATTERN = /^\d{1,20}(?:\.\d{1,20})?$/;

export function parseDecimal(value: string): Decimal {
  if (!DECIMAL_PATTERN.test(value)) {
    throw new Error(`Expected a plain decimal number with up to 20 digits before and after the decimal point, received "${value}".`);
  }
  const [whole = "0", fraction = ""] = value.split(".");
  return { c: BigInt(whole + fraction), scale: fraction.length };
}

function positive(value: string, label: string): Decimal {
  const d = parseDecimal(value);
  if (d.c <= 0n) throw new Error(`${label} must be greater than zero.`);
  return d;
}

export function formatDecimal(d: Decimal): string {
  const negative = d.c < 0n;
  const raw = (negative ? -d.c : d.c).toString();
  if (d.scale === 0) return (negative ? "-" : "") + raw;
  const padded = raw.padStart(d.scale + 1, "0");
  const whole = padded.slice(0, -d.scale);
  const fraction = padded.slice(-d.scale).replace(/0+$/, "");
  const text = whole + (fraction ? "." + fraction : "");
  return negative && text !== "0" ? "-" + text : text;
}

function aligned(a: Decimal, b: Decimal): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale);
  return [a.c * pow10(scale - a.scale), b.c * pow10(scale - b.scale), scale];
}

function compare(a: Decimal, b: Decimal): number {
  const [x, y] = aligned(a, b);
  return x < y ? -1 : x > y ? 1 : 0;
}

function subtract(a: Decimal, b: Decimal): Decimal {
  const [x, y, scale] = aligned(a, b);
  return { c: x - y, scale };
}

function multiply(a: Decimal, b: Decimal): Decimal {
  return { c: a.c * b.c, scale: a.scale + b.scale };
}

function divideRounded(n: bigint, denominator: bigint, mode: RoundingMode): bigint {
  const floor = n / denominator;
  const remainder = n % denominator;
  if (remainder === 0n || mode === "down") return floor;
  if (mode === "up") return floor + 1n;
  return remainder * 2n >= denominator ? floor + 1n : floor;
}

/** Number of decimal places in positive value and base-10 exponent of its leading digit. */
function exponent(d: Decimal): number {
  if (d.c <= 0n) throw new Error("Value must be greater than zero.");
  return d.c.toString().length - 1 - d.scale;
}

function quantumExponent(exponent10: number, spot: boolean, szDecimals: number): number {
  const maxDecimals = (spot ? 8 : 6) - szDecimals;
  // Every integer price is valid, so the increment never needs to exceed 1.
  return Math.min(0, Math.max(exponent10 - 4, -maxDecimals));
}

function decimalPower(e: number): Decimal {
  return e >= 0 ? { c: pow10(e), scale: 0 } : { c: 1n, scale: -e };
}

/**
 * Round numerator / denominator to a multiple of 10^q.
 * The result is expressed at the requested quantum.
 */
function roundRatio(numerator: bigint, denominator: bigint, q: number, mode: RoundingMode): Decimal {
  let n = numerator;
  let den = denominator;
  if (q >= 0) den *= pow10(q);
  else n *= pow10(-q);
  return multiply({ c: divideRounded(n, den, mode), scale: 0 }, decimalPower(q));
}

function roundDecimal(d: Decimal, q: number, mode: RoundingMode): Decimal {
  return roundRatio(d.c, pow10(d.scale), q, mode);
}

interface Precision {
  spot: boolean;
  szDecimals: number;
}

function maxPriceDecimals(p: Precision): number {
  return Math.max(0, (p.spot ? 8 : 6) - p.szDecimals);
}

export function priceIncrement(value: string, spot: boolean, szDecimals: number): string {
  const d = positive(value, "Price");
  return formatDecimal(decimalPower(quantumExponent(exponent(d), spot, szDecimals)));
}

export function roundPrice(value: Decimal, p: Precision, mode: RoundingMode): Decimal | null {
  const q = quantumExponent(exponent(value), p.spot, p.szDecimals);
  const rounded = roundDecimal(value, q, mode);
  return rounded.c > 0n ? rounded : null;
}

function priceIssues(value: Decimal, p: Precision): string[] {
  const text = formatDecimal(value);
  if (!text.includes(".")) return [];
  const issues: string[] = [];
  const [whole = "", fraction = ""] = text.split(".");
  const significant = (whole + fraction).replace(/^0+/, "");
  if (significant.length > 5) issues.push("Price has more than 5 significant figures.");
  const allowed = maxPriceDecimals(p);
  if (fraction.length > allowed) issues.push(`Price has more than ${allowed} decimal places.`);
  return issues;
}

function optionalMarketDecimal(value: string | null | undefined): Decimal | null {
  if (!value || !DECIMAL_PATTERN.test(value)) return null;
  const d = parseDecimal(value);
  return d.c > 0n ? d : null;
}

function marginTiers(input: PerpMarginTier[]) {
  let previousRate = 0;
  let deduction = 0;
  return [...input].sort((a, b) => Number(a.lowerBound) - Number(b.lowerBound)).map(tier => {
    const rate = tier.maxLeverage > 0 ? 1 / (2 * tier.maxLeverage) : 0;
    deduction += Number(tier.lowerBound) * (rate - previousRate);
    previousRate = rate;
    return {
      lowerBound: tier.lowerBound,
      maxLeverage: tier.maxLeverage,
      maintenanceMarginRate: rate,
      maintenanceDeduction: Number(deduction.toFixed(8))
    };
  });
}

type Tiers = ReturnType<typeof marginTiers>;

interface MarketDetails {
  asset: ResolvedAsset;
  szDecimals: number;
  displayName: string;
  quote: string | null;
  markPrice: string | null;
  midPrice: string | null;
  delisted: boolean;
  warnings: string[];
  derivatives?: {
    perp: PerpAsset;
    dex: PerpDex | null;
    collateral: string | null;
    tiers: Tiers | null;
    atOpenInterestCap: boolean | null;
    openInterest: string | null;
    openInterestCap: string | null;
  };
  spotDetails?: {
    base: string;
    baseTokenId: string;
    quote: string;
    quoteTokenId: string;
    canonical: boolean;
  };
}

export async function getMarketSpecifications(
  client: SpecClient,
  requests: MarketSpecRequest[],
  options: { priceRounding?: RoundingMode; sizeRounding?: RoundingMode } = {}
) {
  const priceRounding = options.priceRounding ?? "nearest";
  const sizeRounding = options.sizeRounding ?? "down";
  const memoStore = new Map<string, Promise<unknown>>();
  function memo<T>(key: string, load: () => Promise<T>): Promise<T> {
    if (!memoStore.has(key)) memoStore.set(key, load());
    return memoStore.get(key) as Promise<T>;
  }

  const perpData = (dex: string) => memo("perp:" + dex, () =>
    client.getPerpAssetContexts(dex ? { dex } : undefined));
  const spotData = () => memo("spot", () => client.getSpotAssetContexts());

  async function optional<T>(label: string, warnings: string[], load: () => Promise<T>): Promise<T | null> {
    try {
      return await load();
    } catch (error) {
      warnings.push(`${label} unavailable: ${formatError(error)}`);
      return null;
    }
  }

  function token(meta: SpotMeta, index: number) {
    return meta.tokens.find(t => t.index === index);
  }

  async function loadMarket(coin: string): Promise<MarketDetails> {
    const asset = await client.resolveAsset(coin.trim());
    const warnings: string[] = [];
    if (asset.kind === "outcome") {
      throw new Error(`"${coin}" is an outcome market. This tool covers perpetual, HIP-3 and Spot markets.`);
    }
    if (asset.kind === "spot") {
      const [meta, contexts] = await spotData();
      const pair = meta.universe.find(p => p.name === asset.canonicalName);
      if (!pair) throw new Error(`Spot metadata not found for "${asset.canonicalName}".`);
      const base = token(meta, pair.tokens[0]);
      const quote = token(meta, pair.tokens[1]);
      if (!base || !quote) throw new Error(`Spot token metadata not found for "${asset.canonicalName}".`);
      const context = contexts.find(c => c.coin === pair.name);
      return {
        asset,
        szDecimals: base.szDecimals,
        displayName: `${base.name}/${quote.name}`,
        quote: quote.name,
        markPrice: context?.markPx ?? null,
        midPrice: context?.midPx ?? null,
        delisted: false,
        warnings,
        spotDetails: {
          base: base.name,
          baseTokenId: base.tokenId,
          quote: quote.name,
          quoteTokenId: quote.tokenId,
          canonical: pair.isCanonical
        }
      };
    }

    const dexName = asset.kind === "hip3" ? asset.canonicalName.split(":")[0]! : "";
    const [meta, contexts] = await perpData(dexName);
    const index = meta.universe.findIndex(p => p.name === asset.canonicalName);
    const perp = meta.universe[index];
    if (!perp) throw new Error(`Perpetual metadata not found for "${asset.canonicalName}".`);
    const context = contexts[index];

    const [caps, dexes, collateralMeta, table] = await Promise.all([
      optional("Open interest cap status", warnings, () => memo("caps:" + dexName, () =>
        client.getPerpsAtOpenInterestCap(dexName ? { dex: dexName } : undefined))),
      dexName ? optional("HIP-3 DEX metadata", warnings, () => memo("dexes", () => client.getPerpDexs())) : Promise.resolve(null),
      optional("Collateral metadata", warnings, async () => {
        const [spot] = await spotData();
        return spot;
      }),
      optional<PerpMarginTier[]>("Margin table", warnings, async () => {
        const id = perp.marginTableId;
        if (id < 50) return [{ lowerBound: "0", maxLeverage: id }];
        const embedded = meta.marginTables.find(([tableId]) => tableId === id)?.[1];
        if (embedded) return embedded.marginTiers;
        const fetched = await memo("margin:" + id, () => client.getMarginTable({ id }));
        return fetched.marginTiers;
      })
    ]);
    const dex = dexes?.find(d => d?.name === dexName) ?? null;
    const collateral = collateralMeta ? token(collateralMeta, meta.collateralToken)?.name ?? null : null;
    return {
      asset,
      szDecimals: perp.szDecimals,
      displayName: perp.name,
      quote: collateral,
      markPrice: context?.markPx ?? null,
      midPrice: context?.midPx ?? null,
      delisted: perp.isDelisted === true,
      warnings,
      derivatives: {
        perp,
        dex,
        collateral,
        tiers: table ? marginTiers(table) : null,
        atOpenInterestCap: caps ? caps.includes(perp.name) : null,
        openInterest: context?.openInterest ?? null,
        openInterestCap: dex?.assetToStreamingOiCap.find(([name]) => name === perp.name)?.[1] ?? null
      }
    };
  }

  function describe(request: MarketSpecRequest, m: MarketDetails) {
    const p: Precision = { spot: m.asset.kind === "spot", szDecimals: m.szDecimals };
    const marketMid = optionalMarketDecimal(m.midPrice);
    const marketMark = optionalMarketDecimal(m.markPrice);
    const reference = request.price !== undefined ? positive(request.price, "Price") : marketMid ?? marketMark;
    const priceSource = request.price !== undefined ? "input" : marketMid ? "midPrice" : marketMark ? "markPrice" : null;
    const warnings = [...m.warnings];
    if (m.delisted) warnings.push("This perpetual market is delisted.");
    if (m.derivatives?.atOpenInterestCap) warnings.push("This market is at its open interest cap.");
    if (request.size !== undefined && request.quoteAmount !== undefined) {
      throw new Error("Supply either size or quoteAmount, not both.");
    }
    if (request.leverage !== undefined && !m.derivatives) {
      throw new Error("Leverage applies only to perpetual and HIP-3 markets.");
    }

    const roundedPrice = reference ? roundPrice(reference, p, priceRounding) : null;
    const hasOrder = request.price !== undefined || request.size !== undefined ||
      request.quoteAmount !== undefined || request.leverage !== undefined;

    let orderPreview: Record<string, unknown> | undefined;
    if (hasOrder) {
      const inputIssues: string[] = [];
      const previewIssues: string[] = [];
      if (m.delisted) previewIssues.push("Market is delisted.");
      if (!reference) previewIssues.push("No reference price is available; supply a price.");
      if (reference && !roundedPrice) previewIssues.push("Price rounds to zero at this market's precision.");
      if (request.price !== undefined && reference) inputIssues.push(...priceIssues(reference, p));

      let size: Decimal | null = null;
      let roundedSize: Decimal | null = null;
      let previewNotional: Decimal | null = null;
          if (request.size !== undefined) {
        size = positive(request.size, "Size");
        roundedSize = roundDecimal(size, -m.szDecimals, sizeRounding);
        const fraction = formatDecimal(size).split(".")[1] ?? "";
        if (fraction.length > m.szDecimals) {
          inputIssues.push(`Size has more than ${m.szDecimals} decimal places.`);
        }
      } else if (request.quoteAmount !== undefined) {
        const amount = positive(request.quoteAmount, "quoteAmount");
        if (roundedPrice) {
          // amount / price, rounded directly to the market's lot size.
          roundedSize = roundRatio(
            amount.c * pow10(roundedPrice.scale),
            pow10(amount.scale) * roundedPrice.c,
            -m.szDecimals,
            sizeRounding
          );
        }
      }
      if (roundedSize && roundedSize.c === 0n) previewIssues.push("Size rounds to zero at this market's precision.");
      if (roundedSize && roundedPrice) previewNotional = multiply(roundedSize, roundedPrice);

      const minimum = minimumOrder(m);
      if (previewNotional && minimum !== null && compare(previewNotional, parseDecimal(minimum)) < 0) {
        previewIssues.push(`Order value is below the minimum of ${minimum} ${m.quote ?? "quote units"}.`);
      }

      let leverageCheck: Record<string, unknown> | undefined;
      const tiers = m.derivatives?.tiers;
      const tier = previewNotional && tiers
        ? [...tiers].reverse().find(t => compare(previewNotional!, parseDecimal(t.lowerBound)) >= 0)
        : undefined;
      if (request.leverage !== undefined && m.derivatives) {
        const allowed = tier
          ? Math.min(m.derivatives.perp.maxLeverage, tier.maxLeverage)
          : m.derivatives.perp.maxLeverage;
        const valid = Number.isInteger(request.leverage) && request.leverage >= 1 && request.leverage <= allowed;
        if (!valid) previewIssues.push(`Leverage must be an integer between 1 and ${allowed}.`);
        leverageCheck = {
          requested: request.leverage,
          maximum: allowed,
          valid,
          ...(previewNotional && valid ? {
            initialMargin: formatDecimal(roundRatio(previewNotional.c, pow10(previewNotional.scale) * BigInt(request.leverage), -8, "up"))
          } : {}),
          ...(previewNotional && tier ? {
            maintenanceMargin: Math.max(0, Number(formatDecimal(previewNotional)) * tier.maintenanceMarginRate - tier.maintenanceDeduction)
          } : {})
        };
      }

      const suppliedInput = request.price !== undefined || size !== null;
      orderPreview = {
        priceSource,
        input: {
          ...(request.price !== undefined ? { price: request.price } : {}),
          ...(request.size !== undefined ? { size: request.size } : {}),
          ...(request.quoteAmount !== undefined ? { quoteAmount: request.quoteAmount } : {})
        },
        ...(suppliedInput ? {
          inputPrecisionValid: inputIssues.length === 0,
          inputPrecisionIssues: inputIssues
        } : {}),
        price: roundedPrice ? formatDecimal(roundedPrice) : null,
        priceDifference: reference && roundedPrice ? formatDecimal(subtract(roundedPrice, reference)) : null,
        ...(request.size !== undefined || request.quoteAmount !== undefined ? {
          size: roundedSize ? formatDecimal(roundedSize) : null,
          sizeDifference: size && roundedSize ? formatDecimal(subtract(roundedSize, size)) : null
        } : {}),
        orderValue: previewNotional ? formatDecimal(previewNotional) : null,
        orderValueUnit: m.quote,
        ...(leverageCheck ? { leverage: leverageCheck } : {}),
        previewChecksPassed: previewIssues.length === 0,
        previewIssues
      };
    }

    const referenceForLot = roundedPrice ?? reference;
    const min = minimumOrder(m);
    let minimumSize: string | null = null;
    if (referenceForLot && min !== null) {
      const minimum = parseDecimal(min);
      minimumSize = formatDecimal(roundRatio(
        minimum.c * pow10(referenceForLot.scale),
        pow10(minimum.scale) * referenceForLot.c,
        -m.szDecimals,
        "up"
      ));
    }

    const derivatives = m.derivatives;
    return {
      requested: request.coin,
      status: "ok" as const,
      coin: m.asset.canonicalName,
      displayName: m.displayName,
      kind: m.asset.kind,
      assetId: m.asset.assetId,
      isDelisted: m.delisted,
      markPrice: m.markPrice,
      midPrice: m.midPrice,
      precision: {
        szDecimals: m.szDecimals,
        sizeIncrement: formatDecimal(decimalPower(-m.szDecimals)),
        maxPriceDecimals: maxPriceDecimals(p),
        maxPriceSignificantFigures: 5,
        integerPricesAlwaysAllowed: true,
        referencePrice: reference ? formatDecimal(reference) : null,
        referencePriceSource: priceSource,
        priceIncrement: reference ? formatDecimal(decimalPower(quantumExponent(exponent(reference), p.spot, p.szDecimals))) : null
      },
      minimumOrder: {
        value: min,
        unit: m.quote,
        minimumSizeAtReferencePrice: minimumSize
      },
      ...(m.spotDetails ? { spot: m.spotDetails } : {}),
      ...(derivatives ? {
        perpetual: {
          dex: m.asset.kind === "hip3" ? m.asset.canonicalName.split(":")[0] : "default",
          ...(derivatives.dex ? {
            dexFullName: derivatives.dex.fullName,
            deployer: derivatives.dex.deployer
          } : {}),
          collateral: derivatives.collateral,
          maxLeverage: derivatives.perp.maxLeverage,
          marginMode: derivatives.perp.marginMode ?? (derivatives.perp.onlyIsolated ? "noCross" : "crossOrIsolated"),
          marginTableId: derivatives.perp.marginTableId,
          marginTiers: derivatives.tiers,
          openInterest: derivatives.openInterest,
          atOpenInterestCap: derivatives.atOpenInterestCap,
          ...(m.asset.kind === "hip3" ? { openInterestCap: derivatives.openInterestCap } : {}),
          growthMode: derivatives.perp.growthMode ?? null
        }
      } : {}),
      ...(orderPreview ? { orderPreview } : {}),
      ...(warnings.length ? { warnings } : {})
    };
  }

  if (requests.length < 1 || requests.length > 10) {
    throw new Error("Supply between 1 and 10 markets.");
  }
  const markets = await Promise.all(requests.map(async request => {
    try {
      const market = await memo("asset:" + request.coin.trim(), () => loadMarket(request.coin));
      return describe(request, market);
    } catch (error) {
      return {
        requested: request.coin,
        status: "error" as const,
        error: formatError(error)
      };
    }
  }));
  return {
    priceRounding,
    sizeRounding,
    count: markets.length,
    successful: markets.filter(m => m.status === "ok").length,
    retrievedAt: new Date().toISOString(),
    markets,
    notes: "Read-only preview. No order was submitted. Margin estimates cover only the previewed order, excluding existing positions. Minimum order checks may differ for reduce-only orders that close a position."
  };
}

function minimumOrder(m: MarketDetails): string | null {
  if (m.asset.kind === "spot") return "10";
  // The documented minimum is $10. Do not assume the same value for other collateral tokens.
  return m.quote === "USDC" || m.quote === null ? "10" : null;
}
