/**
 * Cash-basis allocation (#172): how each payment on an invoice or bill splits into its pre-tax
 * amount and its tax, in integer minor units.
 *
 * Rounding each payment on its own loses or gains cents: three payments of 35.00 on a 105.00
 * invoice (100.00 + 5.00 tax) give 33.33 income each, 99.99 in all. Instead, the payments on a
 * document are put in a stable order (date, then id) and each one takes the change in the
 * rounded cumulative amount:
 *
 *   cumulative net after a payment = round(net × paid so far / total)
 *   payment's net = cumulative net after − cumulative net before;  its tax = payment − its net
 *
 * So every payment's net plus tax is exactly the payment, a fully paid document carries exactly
 * its net and tax, and because each payment's share depends only on the payments before it, any
 * date range starts from the position the earlier payments left: adjacent periods add up to the
 * combined report. A deleted payment simply isn't in the order. What is paid beyond a document's
 * total is not income, cost or tax: client credit on an invoice, a supplier credit on a bill. The Profit and Loss, the Sales Tax Summary and the
 * dashboard all read these allocations, so they agree to the cent.
 *
 * Splitting further (a payment's tax over GST and PST, its cost over a bill's categories, its
 * taxable sales over an invoice's lines, #858, #859) works the same way: the cumulative amount at
 * each position is apportioned over the parts, and a payment takes the change. The apportionment is
 * a divisor method (Webster / Sainte-Laguë, `apportionMinor`): unlike largest remainder it is
 * house-monotone, so a larger cumulative amount never takes a cent away from a part. A positive
 * payment therefore never makes a category or a tax go negative, no part goes past what was billed
 * for it, periods add up, and ties break on the parts' keys (their content), never on line order.
 *
 * Amounts are minor units at the currency's scale; a whole-unit currency (JPY) counts in steps of
 * `unitMinor` (100), so no share is a fraction of a yen.
 */

export type CashEntry = {
  /** Unique within the document; breaks ties between entries on the same date. */
  id: string;
  /** YYYY-MM-DD. */
  date: string;
  /** Signed: a payment is positive, a refund negative. */
  amountMinor: number;
};

export type CashStep = CashEntry & {
  /** Amount paid toward the document's total before and after this entry. */
  beforeMinor: number;
  afterMinor: number;
  /** The part of this entry that pays the document (all of it, unless the document is capped). */
  allocatedMinor: number;
  /** The part paid beyond the document's total (capped documents only): not net and not tax. */
  excessMinor: number;
  /** This entry's pre-tax share and its tax share (netMinor + taxMinor === allocatedMinor). */
  netMinor: number;
  taxMinor: number;
};

export type CashDocument = {
  /** The document's total (net + tax) and its pre-tax amount, in minor units. */
  grossMinor: number;
  netMinor: number;
  /** The smallest amount the currency holds, in minor units: 1, or 100 for JPY. */
  unitMinor: number;
  steps: CashStep[];
};

/** a × b / c, rounded half away from zero, without losing precision on large values. */
function mulDivRound(a: number, b: number, c: number): number {
  const num = BigInt(a) * BigInt(b);
  const den = BigInt(c);
  const neg = num < 0n !== den < 0n;
  const n = num < 0n ? -num : num;
  const d = den < 0n ? -den : den;
  const q = (n * 2n + d) / (d * 2n);
  return Number(neg ? -q : q);
}

/**
 * The share of `partMinor` (a part of `grossMinor`) that `positionMinor` paid so far carries, in
 * whole `unitMinor` steps (whole yen for JPY).
 */
export function cumulativeShareMinor(
  partMinor: number,
  grossMinor: number,
  positionMinor: number,
  unitMinor = 1,
): number {
  if (grossMinor <= 0) return 0;
  if (unitMinor <= 1) return mulDivRound(partMinor, positionMinor, grossMinor);
  return mulDivRound(partMinor, positionMinor, grossMinor * unitMinor) * unitMinor;
}

/** The share of `partMinor` one step carries: the change in its cumulative share. */
export function stepShareMinor(
  partMinor: number,
  grossMinor: number,
  step: Pick<CashStep, "beforeMinor" | "afterMinor">,
  unitMinor = 1,
): number {
  return (
    cumulativeShareMinor(partMinor, grossMinor, step.afterMinor, unitMinor) -
    cumulativeShareMinor(partMinor, grossMinor, step.beforeMinor, unitMinor)
  );
}

/** One part an amount is apportioned over: its size, and a key that orders ties by content. */
export type ApportionPart = { minor: number; key: string };

/**
 * Apportions `totalMinor` over `parts` in whole `unitMinor` steps by the Webster / Sainte-Laguë
 * divisor method: the result for a total is the `total` highest of the priorities
 * part / (k + ½), k = 0 … part − 1 (ties: the smaller key, then the smaller k), so it depends on the
 * total alone and only ever grows with it (no Alabama paradox, #858). While the total is within the
 * parts' sum each part is capped at its own size, and the whole sum gives every part exactly its
 * size; past it (parts that don't add up to the document) the priorities simply continue. A
 * negative total is apportioned by its size, negated. Parts are sizes: negative ones count as 0.
 */
export function apportionMinor(
  parts: ApportionPart[],
  totalMinor: number,
  unitMinor = 1,
): number[] {
  const unit = Math.max(1, unitMinor);
  const sign = totalMinor < 0 ? -1 : 1;
  const sizes = parts.map((p) => BigInt(Math.max(0, Math.round(p.minor / unit))));
  const total = BigInt(Math.round(Math.abs(totalMinor) / unit));
  const sum = sizes.reduce((a, b) => a + b, 0n);
  const out = sizes.map(() => 0n);
  if (total === 0n || parts.length === 0) return out.map(() => 0);
  if (sum === 0n) {
    // Nothing to weigh by: the part with the smallest key takes it all.
    const first = parts.map((p, i) => i).sort((a, b) => cmpKey(parts[a].key, parts[b].key))[0];
    out[first] = total;
    return out.map((v) => sign * Number(v) * unit);
  }
  const capped = total <= sum;
  // Webster's rounding of the exact quota, then add or remove by priority to reach the total.
  for (let i = 0; i < sizes.length; i++) {
    const q = (sizes[i] * total * 2n + sum) / (sum * 2n);
    out[i] = capped && q > sizes[i] ? sizes[i] : q;
  }
  // Priority of a part's next unit (a = what it has): size / (a + ½); compared exactly.
  const before = (i: number, j: number, ai: bigint, aj: bigint) => {
    const l = sizes[i] * (2n * aj + 1n);
    const r = sizes[j] * (2n * ai + 1n);
    if (l !== r) return l > r;
    return cmpKey(parts[i].key, parts[j].key) < 0 || (parts[i].key === parts[j].key && i < j);
  };
  let have = out.reduce((a, b) => a + b, 0n);
  while (have < total) {
    let best = -1;
    for (let i = 0; i < sizes.length; i++) {
      if (sizes[i] === 0n || (capped && out[i] >= sizes[i])) continue;
      if (best < 0 || before(i, best, out[i], out[best])) best = i;
    }
    out[best] += 1n;
    have += 1n;
  }
  while (have > total) {
    // The unit ranked last among those given out: the smallest priority size / (a − ½).
    let worst = -1;
    for (let i = 0; i < sizes.length; i++) {
      if (out[i] === 0n) continue;
      if (worst < 0 || before(worst, i, out[worst] - 1n, out[i] - 1n)) worst = i;
    }
    out[worst] -= 1n;
    have -= 1n;
  }
  return out.map((v) => sign * Number(v) * unit);
}

const cmpKey = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Each part's share of one step: the change in its apportioned share of the cumulative amount. */
export function stepPartsMinor(
  parts: ApportionPart[],
  cumulativeAt: (positionMinor: number) => number,
  step: Pick<CashStep, "beforeMinor" | "afterMinor">,
  unitMinor = 1,
): number[] {
  const after = apportionMinor(parts, cumulativeAt(step.afterMinor), unitMinor);
  const before = apportionMinor(parts, cumulativeAt(step.beforeMinor), unitMinor);
  return after.map((v, i) => v - before[i]);
}

const byDateThenId = (a: CashEntry, b: CashEntry) =>
  a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/**
 * Allocate a document's payments. With no positive total, or no tax, each payment is all net.
 * The pre-tax amount is kept between 0 and the total.
 *
 * `capAtTotal` (invoices and bills): only what pays the document, up to its total, is allocated.
 * What is paid beyond it is the step's `excessMinor`: on an invoice an overpayment, which becomes
 * client credit (a liability, #68); on a bill a supplier credit (an asset, #233). Either way it is
 * neither income, cost nor tax. Without it, every payment is allocated at the document's ratio.
 */
export function allocateCash(
  grossMinor: number,
  netMinor: number,
  entries: CashEntry[],
  opts: { capAtTotal?: boolean; unitMinor?: number } = {},
): CashDocument {
  const unitMinor = Math.max(1, opts.unitMinor ?? 1);
  const net = grossMinor > 0 ? Math.min(grossMinor, Math.max(0, netMinor)) : 0;
  const counted = (paid: number) =>
    opts.capAtTotal ? Math.min(Math.max(grossMinor, 0), Math.max(0, paid)) : paid;
  let paid = 0;
  const steps: CashStep[] = [...entries].sort(byDateThenId).map((e) => {
    const beforeMinor = counted(paid);
    paid += e.amountMinor;
    const afterMinor = counted(paid);
    const allocatedMinor = afterMinor - beforeMinor;
    const step = {
      ...e,
      beforeMinor,
      afterMinor,
      allocatedMinor,
      excessMinor: e.amountMinor - allocatedMinor,
      netMinor: 0,
      taxMinor: 0,
    };
    step.netMinor =
      grossMinor > 0 ? stepShareMinor(net, grossMinor, step, unitMinor) : allocatedMinor;
    step.taxMinor = allocatedMinor - step.netMinor;
    return step;
  });
  return { grossMinor, netMinor: net, unitMinor, steps };
}

/** The cumulative tax at a position: what is paid less its pre-tax share. */
export function cumulativeTaxMinor(doc: CashDocument, positionMinor: number): number {
  if (doc.grossMinor <= 0) return 0;
  return (
    positionMinor - cumulativeShareMinor(doc.netMinor, doc.grossMinor, positionMinor, doc.unitMinor)
  );
}

/**
 * Split one step's tax over the document's tax lines (`partsMinor`, e.g. GST and PST, as sizes),
 * each keyed by its content (`keys`, e.g. its tax name) so the split never depends on line order.
 * When the parts add up to the document's tax, the cumulative tax at each position is apportioned
 * over them (apportionMinor), so the parts add up to the step's tax exactly and none goes below
 * what an earlier payment gave it (#858, #859). Otherwise their combined cumulative share is.
 */
export function stepTaxPartsMinor(
  doc: CashDocument,
  step: CashStep,
  partsMinor: number[],
  keys: string[] = partsMinor.map((_, i) => String(i).padStart(6, "0")),
): number[] {
  if (doc.grossMinor <= 0) return partsMinor.map(() => 0);
  const total = partsMinor.reduce((s, p) => s + p, 0);
  const docTax = doc.grossMinor - doc.netMinor;
  const sign = total < 0 ? -1 : 1;
  const parts = partsMinor.map((p, i) => ({ minor: sign * p, key: keys[i] ?? String(i) }));
  const cumulativeAt =
    total === docTax
      ? (pos: number) => cumulativeTaxMinor(doc, pos)
      : (pos: number) => cumulativeShareMinor(total, doc.grossMinor, pos, doc.unitMinor);
  return stepPartsMinor(parts, (pos) => sign * cumulativeAt(pos), step, doc.unitMinor).map(
    (v) => sign * v,
  );
}
