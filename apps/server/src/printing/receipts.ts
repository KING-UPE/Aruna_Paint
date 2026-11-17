import {
  D,
  formatDate,
  formatDateTime,
  formatMoney,
  formatQty,
  type Settings,
} from '@aruna/shared';
import { EscPos } from './escpos';

export interface ReceiptLine {
  name: string;
  /** Sold loose: part of a can, or liters of mix paint. */
  isLoose: boolean;
  unitName?: string;
  /** Part of a can: the ml it is. */
  ml?: string | null;
  qty: string;
  unitPrice: string;
  rPrice: string;
  discountPerUnit: string;
  amount: string;
}

export interface ReceiptSale {
  kind: 'INVOICE' | 'QUOTATION';
  no: string;
  status: string;
  wholesale: boolean;
  completedAt: Date;
  cashier: string;
  customerName: string;
  validUntil: string | null;
  lines: ReceiptLine[];
  itemCount: number;
  totalQty: string;
  gross: string;
  discount: string;
  roundingAdjustment: string;
  netTotal: string;
  cashGiven: string | null;
  change: string | null;
}

function header(p: EscPos, settings: Settings) {
  p.align('center').bold(true).line(settings.shop.shopName.toUpperCase()).bold(false);
  if (settings.shop.address) p.line(settings.shop.address);
  if (settings.shop.phone) p.line(settings.shop.phone);
  if (settings.receipt.headerEn) p.line(settings.receipt.headerEn);
  p.align('left').rule();
}

/** You saved Rs X: what the customer paid below the R-price. */
export function savedAmount(lines: ReceiptLine[]): string {
  const saved = lines.reduce(
    (s, l) => s.plus(D(l.rPrice).minus(D(l.unitPrice)).plus(D(l.discountPerUnit)).times(D(l.qty))),
    D(0),
  );
  return saved.toDecimalPlaces(2).toFixed(2);
}

/**
 * 80 mm receipt: shop name, address and phone, bill no, date and time, cashier, customer name if
 * entered, the lines, totals, cash given, change, "You saved Rs X" and the return policy footer.
 * Quotations use the same layout headed QUOTATION with the validity date.
 */
export function renderSaleReceipt(
  sale: ReceiptSale,
  settings: Settings,
  opts: {
    reprint?: { copyNo: number; at: Date; user: string };
    hour12?: boolean;
  },
): Buffer {
  const p = new EscPos(settings.receipt.lineWidth);
  const w = p.width;
  header(p, settings);
  const title =
    sale.kind === 'QUOTATION' ? 'QUOTATION' : sale.status === 'VOID' ? 'INVOICE (VOID)' : 'INVOICE';
  p.bold(true)
    .pair(`${title} ${sale.no}`, sale.wholesale ? 'WHOLESALE' : '')
    .bold(false);
  p.pair(formatDateTime(sale.completedAt, opts.hour12), `Cashier: ${sale.cashier}`);
  if (sale.customerName) p.line(`Customer: ${sale.customerName}`);
  if (sale.kind === 'QUOTATION' && sale.validUntil)
    p.line(`Valid until ${formatDate(sale.validUntil)}`);
  p.rule();
  const cols = (a: string, b: string, c: string, d: string) =>
    `${a.padStart(w - 30)}${b.padStart(9)}${c.padStart(8)}${d.padStart(13)}`.slice(-w);
  p.line(cols('Price', 'Disc', 'Qty', 'Amount'));
  for (const l of sale.lines) {
    p.line(l.name.slice(0, w));
    if (l.isLoose) {
      const what = l.ml
        ? `${formatQty(l.qty)} (${l.ml} ml, loose)`
        : `${formatQty(l.qty)} ${l.unitName ?? 'L'}`;
      p.pair(`  ${what} x ${formatMoney(l.unitPrice)}`, formatMoney(l.amount));
    } else {
      p.line(
        cols(
          formatMoney(l.unitPrice),
          formatMoney(l.discountPerUnit),
          formatQty(l.qty),
          formatMoney(l.amount),
        ),
      );
    }
  }
  p.rule();
  p.pair(`Net items: ${sale.itemCount}`, `Net qty: ${formatQty(sale.totalQty)}`);
  p.pair('Gross', formatMoney(sale.gross));
  p.pair('Discount', formatMoney(sale.discount));
  if (!D(sale.roundingAdjustment).isZero())
    p.pair('Rounding', formatMoney(sale.roundingAdjustment));
  p.bold(true)
    .big(true)
    .pair('NET TOTAL', formatMoney(sale.netTotal), Math.floor(w / 2))
    .big(false)
    .bold(false);
  if (sale.kind === 'INVOICE' && sale.cashGiven !== null) {
    p.pair('Cash', formatMoney(sale.cashGiven));
    p.pair('Change', formatMoney(sale.change ?? '0'));
  }
  const saved = savedAmount(sale.lines);
  if (D(saved).greaterThan(0))
    p.align('center')
      .line(`You saved Rs ${formatMoney(saved)}`)
      .align('left');
  p.rule();
  if (settings.receipt.footerEn) p.align('center').line(settings.receipt.footerEn).align('left');
  if (opts.reprint) {
    p.align('center')
      .bold(true)
      .line(
        `REPRINT #${opts.reprint.copyNo} - ${formatDateTime(opts.reprint.at, opts.hour12)} - ${opts.reprint.user}`,
      )
      .bold(false)
      .align('left');
  }
  p.cut();
  return p.build();
}

export function renderReturnReceipt(
  ret: {
    no: string;
    saleNo: string | null;
    oldBillRef: string;
    at: Date;
    cashier: string;
    lines: { name: string; qty: string; amount: string; disposition: string; reason: string }[];
    refundTotal: string;
  },
  settings: Settings,
  hour12?: boolean,
): Buffer {
  const p = new EscPos(settings.receipt.lineWidth);
  header(p, settings);
  p.bold(true).line(`SALES RETURN ${ret.no}`).bold(false);
  p.line(ret.saleNo ? `For invoice ${ret.saleNo}` : `Old-system bill ${ret.oldBillRef}`);
  p.pair(formatDateTime(ret.at, hour12), `Cashier: ${ret.cashier}`);
  p.rule();
  for (const l of ret.lines) {
    p.line(l.name.slice(0, p.width));
    p.pair(
      `  ${formatQty(l.qty)} - ${l.reason}${l.disposition === 'DAMAGED' ? ' (damaged)' : ''}`,
      formatMoney(l.amount),
    );
  }
  p.rule();
  p.bold(true)
    .pair('REFUND', `Rs ${formatMoney(ret.refundTotal)}`)
    .bold(false);
  p.cut();
  return p.build();
}

export function renderDayEnd(
  s: {
    no: string;
    status: string;
    /** Days from before counters were removed. */
    counter: string | null;
    businessDate: string;
    openedBy: string;
    closedBy: string;
    billCount: number;
    cashSales: string;
    cashRefunds: string;
    returnCount: number;
    byUser: { name: string; bills: number; sales: string; refunds: string; net: string }[];
  },
  settings: Settings,
): Buffer {
  const p = new EscPos(settings.receipt.lineWidth);
  header(p, settings);
  p.bold(true).line(`DAY END ${s.no}`).bold(false);
  p.pair(s.counter ? `Counter ${s.counter}` : 'Whole shop', formatDate(s.businessDate));
  p.pair(`Opened: ${s.openedBy}`, s.status === 'OPEN' ? 'Still open' : `Closed: ${s.closedBy}`);
  p.rule();
  p.pair(`Sales (${s.billCount} bills)`, formatMoney(s.cashSales));
  p.pair(`Refunds (${s.returnCount})`, `-${formatMoney(s.cashRefunds)}`);
  p.rule();
  p.bold(true)
    .pair('NET SALES', formatMoney(D(s.cashSales).minus(D(s.cashRefunds))))
    .bold(false);
  if (s.byUser.length) {
    p.rule();
    for (const u of s.byUser) {
      p.pair(`${u.name} (${u.bills} bills)`.slice(0, p.width - 12), formatMoney(u.net));
      if (Number(u.refunds) > 0)
        p.line(`  sales ${formatMoney(u.sales)}, refunds -${formatMoney(u.refunds)}`);
    }
  }
  p.cut();
  return p.build();
}
