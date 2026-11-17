import {
  D,
  DEFAULT_LOOSE_CHARGE_PERCENT,
  DomainError,
  allocateFifo,
  canShareToMl,
  isPartCanLine,
  lineAmounts,
  money,
  parseDiscountText,
  partCanUnitPrice,
  priceLine,
  saleTotals,
  type SaleLineInput,
} from '@aruna/shared';
import type { Batch, BillingItem } from '@/lib/types';

export type BillMode = 'INVOICE' | 'QUOTATION';

export interface BillLine {
  key: string;
  kind: 'BATCH' | 'LOOSE';
  item: BillingItem;
  batch: Batch | null;
  /** Units (less than one on a can is part of it, sold loose), or liters of mix paint. */
  qty: string;
  /** What the cashier typed in the discount box; empty keeps the batch default. */
  discountText: string;
  /** Loose paint: a price per liter changed while billing (needs an Admin PIN). */
  pricePerLiter: string | null;
}

export interface PricedBillLine extends BillLine {
  description: string;
  unitPrice: string;
  discountPerUnit: string;
  amount: string;
  error: string | null;
}

let seq = 0;
export const newKey = () => `l${Date.now().toString(36)}${(seq++).toString(36)}`;

/**
 * The same rules the server applies, so the screen shows exactly what will be charged.
 * The cost floor is not sent to the screen; `maxDiscount` already keeps lines above it.
 */
export function batchPricing(b: Batch) {
  const max = D(b.maxDiscount);
  return {
    rPrice: b.rPrice,
    wPrice: b.wPrice,
    cost: money(D(b.rPrice).minus(max)),
    purchaseDiscount: max,
    salesDiscount: Decimal_min(D(b.salesDiscount), max),
  };
}

function Decimal_min(a: ReturnType<typeof D>, b: ReturnType<typeof D>) {
  return a.lessThan(b) ? a : b;
}

/** "No discount" on the bill: every line at its full price, whatever each line had. */
const NO_DISCOUNT = parseDiscountText('0%');

/** Part of a can: a can product with less than one can on the line. */
export function isPartLine(line: BillLine): boolean {
  return (
    line.kind === 'BATCH' &&
    isPartCanLine(
      { unitAllowsDecimal: line.item.unit.allowsDecimal, packSize: line.item.packSize },
      line.qty,
    )
  );
}

/** "Weathercoat White 4L · loose 2000 ml" */
export function partLineName(line: BillLine): string {
  return `${line.item.name} · loose ${canShareToMl(line.qty, line.item.packSize ?? 0).toString()} ml`;
}

export function priceBillLine(
  line: BillLine,
  wholesale: boolean,
  noDiscount = false,
  looseChargePercent: number = DEFAULT_LOOSE_CHARGE_PERCENT,
): PricedBillLine {
  try {
    if (line.kind === 'LOOSE') {
      const mix = line.item.mix!;
      const base = wholesale ? mix.wPricePerLiter : mix.pricePerLiter;
      const price = line.pricePerLiter ?? base;
      const a = lineAmounts(price, 0, line.qty);
      return {
        ...line,
        description: `${mix.name}, loose`,
        unitPrice: money(price).toFixed(2),
        discountPerUnit: '0.00',
        amount: a.amount.toFixed(2),
        error: null,
      };
    }
    const batch = line.batch!;
    if (isPartLine(line)) {
      // The can's own price plus the loose charge (20%), with no other discount.
      const full = priceLine(batchPricing(batch), { wholesale, discount: null }).netUnitPrice;
      const unit = partCanUnitPrice(full, looseChargePercent);
      return {
        ...line,
        description: partLineName(line),
        unitPrice: unit.toFixed(2),
        discountPerUnit: '0.00',
        amount: lineAmounts(unit, 0, line.qty).amount.toFixed(2),
        error: null,
      };
    }
    const typed = noDiscount
      ? NO_DISCOUNT
      : line.discountText.trim()
        ? parseDiscountText(line.discountText)
        : null;
    if (!noDiscount && line.discountText.trim() && !typed)
      throw new DomainError('VALIDATION', 'Type 50 for rupees or 5% for percent.');
    const p = priceLine(batchPricing(batch), { wholesale, discount: typed });
    const a = lineAmounts(p.unitPrice, p.discountPerUnit, line.qty);
    return {
      ...line,
      description: line.item.name,
      unitPrice: p.unitPrice.toFixed(2),
      discountPerUnit: p.discountPerUnit.toFixed(2),
      amount: a.amount.toFixed(2),
      error: null,
    };
  } catch (err) {
    return {
      ...line,
      description:
        line.kind === 'LOOSE' ? `${line.item.mix?.name ?? line.item.name}, loose` : line.item.name,
      unitPrice: '0.00',
      discountPerUnit: '0.00',
      amount: '0.00',
      error: err instanceof Error ? err.message : 'Check this line.',
    };
  }
}

export function billTotals(lines: PricedBillLine[]) {
  return saleTotals(
    lines.map((l) => ({ qty: l.qty, unitPrice: l.unitPrice, discountPerUnit: l.discountPerUnit })),
  );
}

/**
 * Asking for more than a batch holds fills the rest from the next batch, each line at its own
 * price: "2 from 10001-01 at Rs 2,300 and 3 from 10001-02 at Rs 2,450". Qty already on the bill
 * is taken off what each batch has.
 */
export function splitIntoBatchLines(
  item: BillingItem,
  qty: string,
  startBatchId: string | null,
  discountText: string,
  existing: BillLine[],
  mode: 'any' | 'whole' | 'part' = 'any',
): BillLine[] {
  const used = new Map<string, ReturnType<typeof D>>();
  for (const l of existing)
    if (l.kind === 'BATCH' && l.batch)
      used.set(l.batch.id, (used.get(l.batch.id) ?? D(0)).plus(D(l.qty)));
  const batches = item.batches.map((b) => ({
    ...b,
    available: D(b.available)
      .minus(used.get(b.id) ?? D(0))
      .toFixed(3),
  }));
  const alloc = allocateFifo(batches, qty, startBatchId ?? undefined, mode);
  return alloc.map((a) => ({
    key: newKey(),
    kind: 'BATCH' as const,
    item,
    batch: item.batches.find((b) => b.id === a.batchId)!,
    qty: a.qty.toFixed(3),
    discountText,
    pricePerLiter: null,
  }));
}

/** Liters of mix paint already on this bill for the same item. */
export function litersOnBill(lines: BillLine[], mixSubProductId: string): ReturnType<typeof D> {
  return lines
    .filter((l) => l.kind === 'LOOSE' && l.item.mix?.subProductId === mixSubProductId)
    .reduce((s, l) => s.plus(D(l.qty)), D(0));
}

export function toSaleInput(lines: BillLine[], noDiscount = false): SaleLineInput[] {
  return lines.map((l) =>
    l.kind === 'LOOSE'
      ? {
          kind: 'LOOSE',
          productId: l.item.productId,
          liters: l.qty,
          pricePerLiter: l.pricePerLiter,
        }
      : {
          kind: 'BATCH',
          subProductId: l.batch!.id,
          qty: l.qty,
          discount: noDiscount
            ? NO_DISCOUNT
            : l.discountText.trim()
              ? parseDiscountText(l.discountText)
              : null,
        },
  );
}

/**
 * Lines that are the same thing at the same price become one, with the quantities added up:
 * the same batch at the same discount, or the same loose paint at the same price per liter.
 * A different batch, discount or price stays its own line. The first line keeps its place.
 */
export function mergeLines(lines: BillLine[], wholesale: boolean): BillLine[] {
  const out: BillLine[] = [];
  // Compared on each line's own discount (not "No discount"), so turning that off gives each
  // line its own discount back.
  const key = (l: BillLine) => {
    // Part cans stay their own lines: two halves are not a full can at the full-can price.
    if (isPartLine(l)) return null;
    const p = priceBillLine(l, wholesale);
    if (p.error) return null;
    return l.kind === 'LOOSE'
      ? `L|${l.item.productId}|${p.unitPrice}`
      : `B|${l.batch?.id}|${p.unitPrice}|${p.discountPerUnit}`;
  };
  const at = new Map<string, number>();
  for (const l of lines) {
    const k = key(l);
    const i = k ? at.get(k) : undefined;
    if (k && i !== undefined) {
      const first = out[i]!;
      out[i] = { ...first, qty: D(first.qty).plus(D(l.qty)).toFixed(3) };
    } else {
      if (k) at.set(k, out.length);
      out.push(l);
    }
  }
  return out;
}
