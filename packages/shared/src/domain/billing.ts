import { D, Decimal, money, qty, type DecimalLike } from '../decimal';
import { DomainError } from '../errors';
import { discountPerUnit, type DiscountInput } from './discount';

// ---------------------------------------------------------------------------
// Qty box
// ---------------------------------------------------------------------------

export type ParsedQty =
  | { kind: 'UNITS'; qty: string }
  /**
   * Part of a can (the shop's loose sale): `whole` full cans at the normal price plus `part`
   * (less than one can) at the loose price. `qty` is the two together, taken off the can's stock.
   */
  | { kind: 'PART'; whole: string; part: string; qty: string; ml: string }
  /** Liters (or ml) from the one mix paint (MP) stock. */
  | { kind: 'LOOSE'; liters: string; display: string };

export interface ParseQtyOptions {
  /** The item is the mix paint (MP) stock, sold by liters. */
  mix?: boolean;
  /** Liters per can (4 L). A can with a pack size can be sold in part cans. */
  packSize?: DecimalLike | null;
  /** L and kg take decimals; pieces and cans are whole numbers. */
  unitAllowsDecimal: boolean;
}

/** A can product: whole units with liters per can, so part of a can can be sold loose. */
export function sellsPartCans(item: {
  unitAllowsDecimal: boolean;
  packSize?: DecimalLike | null;
}): boolean {
  return !item.unitAllowsDecimal && D(item.packSize ?? 0).greaterThan(0);
}

/** ml in a share of a can: 0.5 of a 1 L can = 500 ml, 0.5 of a 4 L can = 2000 ml. */
export function canShareToMl(share: DecimalLike, packSize: DecimalLike): Decimal {
  return D(share).times(D(packSize)).times(1000).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
}

/**
 * The share of a can that `ml` fills, kept to 3 decimals like every quantity (so 250 ml of a
 * 4 L can is 0.063 of it, which is 252 ml).
 */
export function mlToCanShare(ml: DecimalLike, packSize: DecimalLike): Decimal {
  const pack = D(packSize);
  if (!pack.greaterThan(0))
    throw new DomainError('VALIDATION', 'This item has no liters per can.', 'qty');
  return qty(D(ml).dividedBy(pack.times(1000)));
}

const NUMBER = String.raw`(\d+(?:\.\d+)?|\.\d+)`;

/**
 * Reads the Qty box at the counter.
 * - Pieces and cans: 2 sells two. On a can (it has liters per can), a decimal is part of a
 *   can, sold loose: 0.5 is half a can, 1.5 is one can and half of another; 1L or 500ml is
 *   that much of a can (1 L of a 4 L can is 0.25 of it).
 * - L and kg take decimals (2.25 or 2.25L).
 * - The mix paint (MP) stock is sold by liters: 1.5, 1.5L or 500ml.
 */
export function parseQtyInput(text: string, opts: ParseQtyOptions): ParsedQty {
  const t = text.trim().toUpperCase().replace(/\s+/g, '');
  const ml = new RegExp(`^${NUMBER}ML$`).exec(t);
  const liters = new RegExp(`^${NUMBER}L$`).exec(t);
  const plain = new RegExp(`^${NUMBER}$`).exec(t);
  if (!ml && !liters && !plain)
    throw new DomainError('VALIDATION', 'Type a quantity, for example 2, 0.5 or 500ml.', 'qty');
  const n = D((ml ?? liters ?? plain)![1]!);
  if (!n.greaterThan(0)) throw new DomainError('VALIDATION', 'Qty must be more than 0.', 'qty');

  if (opts.mix) return looseQty(ml ? n.dividedBy(1000) : n);

  if (opts.unitAllowsDecimal) {
    if (ml) throw new DomainError('VALIDATION', 'Type the qty in liters, for example 0.5.', 'qty');
    return unitsQty(n, true);
  }

  if (sellsPartCans({ unitAllowsDecimal: false, packSize: opts.packSize })) {
    const pack = D(opts.packSize);
    const share = ml ? mlToCanShare(n, pack) : liters ? mlToCanShare(n.times(1000), pack) : n;
    return partQty(share, pack);
  }

  if (ml || liters) throw new DomainError('VALIDATION', 'This item is not sold loose.', 'qty');
  return unitsQty(n, false);
}

function unitsQty(n: Decimal, allowDecimal: boolean): ParsedQty {
  if (!n.greaterThan(0)) throw new DomainError('VALIDATION', 'Qty must be more than 0.', 'qty');
  if (!allowDecimal && !n.isInteger()) {
    throw new DomainError('VALIDATION', 'Pieces and cans are whole numbers.', 'qty');
  }
  if (n.decimalPlaces() > 3) throw new DomainError('VALIDATION', 'Use up to 3 decimals.', 'qty');
  return { kind: 'UNITS', qty: n.toFixed(3) };
}

function partQty(share: Decimal, pack: Decimal): ParsedQty {
  if (share.decimalPlaces() > 3)
    throw new DomainError('VALIDATION', 'Use up to 3 decimals.', 'qty');
  if (!share.greaterThan(0))
    throw new DomainError(
      'VALIDATION',
      `Too little: the smallest part of this can is ${canShareToMl('0.001', pack).toString()} ml.`,
      'qty',
    );
  if (share.isInteger()) return { kind: 'UNITS', qty: share.toFixed(3) };
  const whole = share.floor();
  return {
    kind: 'PART',
    whole: whole.toFixed(3),
    part: share.minus(whole).toFixed(3),
    qty: share.toFixed(3),
    ml: canShareToMl(share.minus(whole), pack).toString(),
  };
}

function looseQty(l: Decimal): ParsedQty {
  const rounded = qty(l);
  if (!rounded.greaterThan(0))
    throw new DomainError('VALIDATION', 'Liters must be more than 0.', 'qty');
  return { kind: 'LOOSE', liters: rounded.toFixed(3), display: `${trimZeros(rounded)} L` };
}

// ---------------------------------------------------------------------------
// Loose sale of part of a can
// ---------------------------------------------------------------------------

/** The shop's loose charge on part of a can, unless the Super Admin sets another. */
export const DEFAULT_LOOSE_CHARGE_PERCENT = 20;

/**
 * The price of one can when it is sold in part: its normal price plus the loose charge.
 * "Final Price = Base Proportional Price + (Base Proportional Price × 0.20)": a 1 L can at
 * Rs 1,000 sold as 0.5 is Rs 500 + Rs 100 = Rs 600, so the line is 0.5 × Rs 1,200.
 */
export function partCanUnitPrice(
  fullCanPrice: DecimalLike,
  chargePercent: DecimalLike = DEFAULT_LOOSE_CHARGE_PERCENT,
): Decimal {
  return money(D(fullCanPrice).times(D(chargePercent).dividedBy(100).plus(1)));
}

/** A bill line that is part of a can: a can product with less than one can on it. */
export function isPartCanLine(
  item: { unitAllowsDecimal: boolean; packSize?: DecimalLike | null },
  lineQty: DecimalLike,
): boolean {
  return sellsPartCans(item) && !D(lineQty).isInteger();
}

export function trimZeros(value: DecimalLike): string {
  const s = D(value).toFixed(3);
  return s.replace(/\.?0+$/, '');
}

// ---------------------------------------------------------------------------
// Line pricing
// ---------------------------------------------------------------------------

/** The prices of one batch (sub-product) that billing needs. */
export interface BatchPricing {
  rPrice: DecimalLike;
  wPrice: DecimalLike;
  /** Cost per unit; no line sells below it. */
  cost: DecimalLike;
  /** Purchase discount per unit: the most a line can get. */
  purchaseDiscount: DecimalLike;
  /** Default discount filled in at billing. */
  salesDiscount: DecimalLike;
}

export interface LinePriceResult {
  /** The R-price, or the W-price on a wholesale bill. */
  unitPrice: Decimal;
  discountPerUnit: Decimal;
  netUnitPrice: Decimal;
}

/**
 * Applies the line discount rules: at most the batch's purchase discount, never below cost,
 * never above the R-price. Wholesale lines take the W-price with no extra discount.
 */
export function priceLine(
  batch: BatchPricing,
  opts: { wholesale: boolean; discount?: DiscountInput | null },
): LinePriceResult {
  if (opts.wholesale) {
    const w = money(batch.wPrice);
    return { unitPrice: w, discountPerUnit: new Decimal(0), netUnitPrice: w };
  }
  const rPrice = money(batch.rPrice);
  const disc = opts.discount ? discountPerUnit(rPrice, opts.discount) : money(batch.salesDiscount);
  if (disc.isNegative())
    throw new DomainError('VALIDATION', 'Discount must be 0 or more.', 'discount');
  const cap = money(batch.purchaseDiscount);
  if (disc.greaterThan(cap)) {
    const maxPct = rPrice.greaterThan(0)
      ? cap.dividedBy(rPrice).times(100).toDecimalPlaces(1).toString()
      : '0';
    throw new DomainError(
      'DISCOUNT_ABOVE_LIMIT',
      `The most this item can get is ${maxPct}% off (max Rs ${cap.toFixed(2)}).`,
      'discount',
      { max: cap.toFixed(2) },
    );
  }
  const net = money(rPrice.minus(disc));
  if (net.lessThan(money(batch.cost))) {
    throw new DomainError('BELOW_COST', 'This discount sells the item below cost.', 'discount');
  }
  return { unitPrice: rPrice, discountPerUnit: disc, netUnitPrice: net };
}

export interface SaleLineAmounts {
  gross: Decimal;
  discount: Decimal;
  amount: Decimal;
}

/** Per-line amounts; the discount is the gap so gross − discount always equals the amount. */
export function lineAmounts(
  unitPrice: DecimalLike,
  discountPerUnitValue: DecimalLike,
  q: DecimalLike,
): SaleLineAmounts {
  const gross = money(D(unitPrice).times(D(q)));
  const amount = money(D(unitPrice).minus(D(discountPerUnitValue)).times(D(q)));
  return { gross, discount: money(gross.minus(amount)), amount };
}

export interface SaleTotals {
  netItems: number;
  netQty: Decimal;
  gross: Decimal;
  discount: Decimal;
  netTotal: Decimal;
}

export function saleTotals(
  lines: { qty: DecimalLike; unitPrice: DecimalLike; discountPerUnit: DecimalLike }[],
): SaleTotals {
  let netQty = new Decimal(0);
  let gross = new Decimal(0);
  let amount = new Decimal(0);
  for (const l of lines) {
    const a = lineAmounts(l.unitPrice, l.discountPerUnit, l.qty);
    netQty = netQty.plus(D(l.qty));
    gross = gross.plus(a.gross);
    amount = amount.plus(a.amount);
  }
  return {
    netItems: lines.length,
    netQty: qty(netQty),
    gross: money(gross),
    discount: money(gross.minus(amount)),
    netTotal: money(amount),
  };
}

/** Cash only: an empty amount means exact cash; the cash given must cover the net total. */
export function computeChange(netTotal: DecimalLike, cashGiven: DecimalLike | null | undefined) {
  const net = money(netTotal);
  const given =
    cashGiven === null || cashGiven === undefined || cashGiven === '' ? net : money(cashGiven);
  if (given.lessThan(net)) {
    throw new DomainError('VALIDATION', `Cash given must cover Rs ${net.toFixed(2)}.`, 'cashGiven');
  }
  return { cashGiven: given, change: money(given.minus(net)) };
}

// ---------------------------------------------------------------------------
// Batches (multi-price pop-up and first-in, first-out)
// ---------------------------------------------------------------------------

export interface StockBatch {
  id: string;
  code: string;
  available: DecimalLike;
  /** Oldest stock sells first. */
  firstReceivedAt: string | Date;
  rPrice: DecimalLike;
  wPrice: DecimalLike;
  salesPrice: DecimalLike;
}

export function sortBatchesFifo<T extends StockBatch>(batches: T[]): T[] {
  return [...batches].sort((a, b) => {
    const ta = new Date(a.firstReceivedAt).getTime();
    const tb = new Date(b.firstReceivedAt).getTime();
    if (ta !== tb) return ta - tb;
    return a.code.localeCompare(b.code, undefined, { numeric: true });
  });
}

/** The pop-up opens only when two or more in-stock batches have different prices. */
export function needsPricePopup(batches: StockBatch[], wholesale: boolean): boolean {
  const inStock = batches.filter((b) => D(b.available).greaterThan(0));
  if (inStock.length < 2) return false;
  const keys = new Set(
    inStock.map((b) =>
      wholesale
        ? money(b.wPrice).toFixed(2)
        : `${money(b.rPrice).toFixed(2)}|${money(b.salesPrice).toFixed(2)}`,
    ),
  );
  return keys.size > 1;
}

export interface BatchAllocation {
  batchId: string;
  qty: Decimal;
}

/**
 * Takes `wanted` from the chosen batch first (or the oldest), then fills the rest from the next
 * oldest batches, each at its own price.
 * - `whole`: full cans only. A batch whose last can is open (2.5 left) gives its 2 full ones.
 * - `part`: part of a can pours from an open can first (a batch with a part left), then the
 *   oldest.
 */
export function allocateFifo(
  batches: StockBatch[],
  wanted: DecimalLike,
  startBatchId?: string,
  mode: 'any' | 'whole' | 'part' = 'any',
): BatchAllocation[] {
  const usable = (b: StockBatch) => (mode === 'whole' ? D(b.available).floor() : D(b.available));
  let sorted = sortBatchesFifo(batches).filter((b) => usable(b).greaterThan(0));
  if (mode === 'part')
    sorted = [
      ...sorted.filter((b) => !D(b.available).isInteger()),
      ...sorted.filter((b) => D(b.available).isInteger()),
    ];
  if (startBatchId) {
    const idx = sorted.findIndex((b) => b.id === startBatchId);
    if (idx > 0) sorted.unshift(...sorted.splice(idx, 1));
  }
  let remaining = D(wanted);
  const out: BatchAllocation[] = [];
  for (const b of sorted) {
    if (!remaining.greaterThan(0)) break;
    const take = Decimal.min(remaining, usable(b));
    out.push({ batchId: b.id, qty: qty(take) });
    remaining = remaining.minus(take);
  }
  if (remaining.greaterThan(0)) {
    const have = sorted.reduce((s, b) => s.plus(usable(b)), new Decimal(0));
    const open = batches.reduce(
      (s, b) => s.plus(D(b.available).minus(D(b.available).floor())),
      new Decimal(0),
    );
    const message =
      mode === 'whole' && open.greaterThan(0)
        ? `Only ${trimZeros(have)} full in stock here, and ${trimZeros(open)} of an open one.`
        : `Only ${trimZeros(have)} in stock here.`;
    throw new DomainError('INSUFFICIENT_STOCK', message, 'qty', { available: have.toFixed(3) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Returns
// ---------------------------------------------------------------------------

/**
 * The refund is the cash the customer actually paid for those units, after line discounts.
 * The last units returned take whatever is left of the line amount, so rounding never drifts.
 */
export function returnRefund(
  line: {
    soldQty: DecimalLike;
    returnedQty: DecimalLike;
    amount: DecimalLike;
    refundedAmount: DecimalLike;
  },
  returnQty: DecimalLike,
): Decimal {
  const sold = D(line.soldQty);
  const returnable = sold.minus(D(line.returnedQty));
  const r = D(returnQty);
  if (!r.greaterThan(0))
    throw new DomainError('VALIDATION', 'Return qty must be more than 0.', 'qty');
  if (r.greaterThan(returnable)) {
    throw new DomainError('VALIDATION', `Only ${trimZeros(returnable)} can be returned.`, 'qty', {
      returnable: returnable.toFixed(3),
    });
  }
  if (r.equals(returnable)) return money(D(line.amount).minus(D(line.refundedAmount)));
  return money(D(line.amount).times(r).dividedBy(sold));
}
