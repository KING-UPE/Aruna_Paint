import {
  D,
  Decimal,
  DomainError,
  allocateFifo,
  computeChange,
  deleteBillSchema,
  holdInputSchema,
  money,
  saleInputSchema,
  saleTotals,
  shopDate,
  voidSaleSchema,
  type SaleLineInput,
  type Settings,
} from '@aruna/shared';
import type { Prisma, Sale } from '@prisma/client';

import type { Tx } from '../../db';
import { audit } from '../../core/audit';
import type { RequestContext } from '../../core/context';
import { actorOf } from '../../core/context';
import { nextNumber } from '../../core/numbering';
import { moveStock } from '../../core/stock';
import { requireApproval } from '../../auth/approvals';
import { autoCloseShift } from '../shifts/service';
import { dateOnly, parseDateOnly } from '../../lib/json';
import { priceLines, type PricedLine, type QuotedPrice } from './pricing';
import { findMixPool } from '../mixpaint/service';

/**
 * Bills attach to the shop's open day. Every PC is the same (no counters): the day opens by itself
 * with the first bill on any PC, and a day still open from an earlier date closes by itself first
 * (no day end to remember). A day finished by hand before the Finish day button was removed opens
 * again, so billing never stops.
 */
export async function openShiftFor(tx: Tx, locationId: string, required: boolean, userId: string) {
  const open = () =>
    tx.shift.findFirst({
      where: { counterId: null, status: 'OPEN' },
      orderBy: { openedAt: 'desc' },
    });
  let shift = await open();
  if (shift && dateOnly(shift.businessDate) === shopDate()) return shift;
  if (!shift && !required) return null;
  // One PC at a time opens the day, so two first bills can't make two days.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('aruna.shop_day'))`;
  shift = await open();
  if (shift && dateOnly(shift.businessDate) !== shopDate()) {
    await autoCloseShift(tx, shift.id, userId);
    shift = null;
  }
  if (shift || !required) return shift;
  const today = parseDateOnly(shopDate());
  const finished = await tx.shift.findFirst({ where: { counterId: null, businessDate: today } });
  if (finished) {
    await audit(tx, { userId }, { action: 'shift.reopen', entity: 'shift', entityId: finished.id });
    return tx.shift.update({
      where: { id: finished.id },
      data: { status: 'OPEN', closedAt: null, closedById: null },
    });
  }
  return tx.shift.create({
    data: {
      no: await nextNumber(tx, 'DAY_END', {}),
      locationId,
      businessDate: today,
      openingFloat: D(0),
      openedById: userId,
    },
  });
}

function roundNet(net: Decimal, step: string): Decimal {
  if (step === '0.01') return net;
  const s = D(step);
  return net.dividedBy(s).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).times(s);
}

export interface SaleBuild {
  priced: PricedLine[];
  totals: ReturnType<typeof saleTotals>;
  roundingAdjustment: Decimal;
  netTotal: Decimal;
  costTotal: Decimal;
}

export function buildTotals(priced: PricedLine[], settings: Settings): SaleBuild {
  const totals = saleTotals(
    priced.map((p) => ({ qty: p.qty, unitPrice: p.unitPrice, discountPerUnit: p.discountPerUnit })),
  );
  const netTotal = roundNet(totals.netTotal, settings.billing.netTotalRounding);
  const costTotal = money(
    priced.reduce((s, p) => s.plus(money(D(p.unitCost).times(D(p.qty)))), D(0)),
  );
  return {
    priced,
    totals,
    roundingAdjustment: money(netTotal.minus(totals.netTotal)),
    netTotal,
    costTotal,
  };
}

function lineCreate(
  p: PricedLine,
  lineNo: number,
  priceApproverId: string | null,
): Prisma.SaleLineCreateWithoutSaleInput {
  const { priceChanged, productId, subProductId, ...rest } = p;
  return {
    ...rest,
    lineNo,
    product: { connect: { id: productId } },
    subProduct: { connect: { id: subProductId } },
    ...(priceChanged && priceApproverId
      ? { priceApprover: { connect: { id: priceApproverId } } }
      : {}),
  };
}

async function takeStock(
  tx: Tx,
  ctx: RequestContext,
  sale: Sale & {
    lines: {
      id: string;
      lineNo: number;
      subProductId: string;
      qty: Prisma.Decimal;
      unitCost: Prisma.Decimal;
      code: string;
      isLoose: boolean;
    }[];
  },
) {
  for (const line of sale.lines) {
    try {
      await moveStock(tx, {
        subProductId: line.subProductId,
        locationId: sale.locationId,
        qty: D(line.qty).negated(),
        type: 'SALE',
        unitCost: line.unitCost,
        docId: sale.id,
        docNo: sale.no ?? '',
        lineId: line.id,
        userId: ctx.user.id,
        label: line.code,
      });
    } catch (err) {
      if (err instanceof DomainError) {
        throw new DomainError(err.code, err.message, `lines.${line.lineNo - 1}.qty`, err.details);
      }
      throw err;
    }
  }
}

/**
 * F10: pay in cash and finish the bill, or issue a quotation (F4). Stock is checked again here,
 * inside one transaction with row locks, so two counters can't sell the last can twice.
 */
export async function completeSale(
  tx: Tx,
  ctx: RequestContext,
  settings: Settings,
  pinSecret: string,
  raw: unknown,
  extra: { convertedFromId?: string; quoted?: (QuotedPrice | null)[] } = {},
) {
  const input = saleInputSchema.parse(raw);
  const isInvoice = input.kind === 'INVOICE';
  const shift = await openShiftFor(tx, ctx.locationId, isInvoice, ctx.user.id);
  const priced = await priceLines(
    tx,
    input.lines as SaleLineInput[],
    input.wholesale,
    extra.quoted,
    settings.billing.looseChargePercent,
  );
  let priceApproverId: string | null = null;
  if (priced.some((p) => p.priceChanged)) {
    // Changing a mix paint price at the counter needs an Admin PIN.
    priceApproverId = (
      await requireApproval(tx, ctx, 'MIX_PRICE_CHANGE', input.approval, pinSecret)
    ).approverId;
  }
  const build = buildTotals(priced, settings);
  const cash = isInvoice ? computeChange(build.netTotal, input.cashGiven ?? null) : null;

  const location = await tx.location.findUniqueOrThrow({ where: { id: ctx.locationId } });
  const docType = isInvoice ? 'INVOICE' : 'QUOTATION';
  const no = await nextNumber(tx, docType, { locationCode: location.code }, async (n) =>
    Boolean(await tx.sale.findFirst({ where: { kind: input.kind, no: n }, select: { id: true } })),
  );
  const now = new Date();
  const validUntil = isInvoice
    ? null
    : parseDateOnly(
        shopDate(new Date(now.getTime() + settings.billing.quotationValidityDays * 86_400_000)),
      );

  const sale = await tx.sale.create({
    data: {
      no,
      kind: input.kind,
      status: 'COMPLETED',
      location: { connect: { id: ctx.locationId } },
      ...(shift ? { shift: { connect: { id: shift.id } } } : {}),
      cashier: { connect: { id: ctx.user.id } },
      wholesale: input.wholesale,
      customerName: input.customerName,
      customerPhone: input.customerPhone,
      validUntil,
      itemCount: build.totals.netItems,
      totalQty: build.totals.netQty.toFixed(3),
      gross: build.totals.gross.toFixed(2),
      discount: build.totals.discount.toFixed(2),
      roundingAdjustment: build.roundingAdjustment.toFixed(2),
      netTotal: build.netTotal.toFixed(2),
      cashGiven: cash?.cashGiven.toFixed(2) ?? null,
      change: cash?.change.toFixed(2) ?? null,
      costTotal: build.costTotal.toFixed(2),
      completedAt: now,
      ...(extra.convertedFromId
        ? { convertedFrom: { connect: { id: extra.convertedFromId } } }
        : {}),
      lines: { create: priced.map((p, i) => lineCreate(p, i + 1, priceApproverId)) },
    },
    include: { lines: { orderBy: { lineNo: 'asc' } } },
  });
  if (isInvoice) await takeStock(tx, ctx, sale);

  // A recalled held bill becomes this bill. What it held is kept in the log, so lines taken
  // off between holding and paying can be seen.
  const fromHeld = input.heldSaleId ? await heldSnapshot(tx, input.heldSaleId) : null;
  if (input.heldSaleId) {
    await tx.sale.deleteMany({ where: { id: input.heldSaleId, status: 'HELD' } });
  }
  await audit(tx, actorOf(ctx), {
    action: isInvoice ? 'sale.complete' : 'quotation.create',
    entity: 'sale',
    entityId: sale.id,
    approverId: priceApproverId && priceApproverId !== ctx.user.id ? priceApproverId : null,
    before: fromHeld ? { held: fromHeld } : undefined,
    after: {
      no,
      netTotal: sale.netTotal,
      lines: sale.lines.length,
      wholesale: input.wholesale,
      ...(priceApproverId
        ? {
            mixPriceChanged: priced.filter((p) => p.priceChanged).map((p) => [p.code, p.unitPrice]),
          }
        : {}),
    },
  });
  return {
    id: sale.id,
    no,
    kind: sale.kind,
    netTotal: sale.netTotal.toFixed(2),
    cashGiven: sale.cashGiven?.toFixed(2) ?? null,
    change: sale.change?.toFixed(2) ?? null,
    validUntil: dateOnly(sale.validUntil),
    subProductIds: [...new Set(sale.lines.map((l) => l.subProductId))],
  };
}

/** F7 parks the current bill. Held bills don't reserve stock; it's checked again at payment. */
export async function holdSale(tx: Tx, ctx: RequestContext, settings: Settings, raw: unknown) {
  const input = holdInputSchema.parse(raw);
  const priced = await priceLines(
    tx,
    input.lines as SaleLineInput[],
    input.wholesale,
    [],
    settings.billing.looseChargePercent,
  );
  const build = buildTotals(priced, settings);
  const before = input.heldSaleId ? await heldSnapshot(tx, input.heldSaleId) : null;
  if (input.heldSaleId)
    await tx.sale.deleteMany({ where: { id: input.heldSaleId, status: 'HELD' } });
  const sale = await tx.sale.create({
    data: {
      kind: input.kind,
      status: 'HELD',
      location: { connect: { id: ctx.locationId } },
      cashier: { connect: { id: ctx.user.id } },
      wholesale: input.wholesale,
      customerName: input.customerName,
      customerPhone: input.customerPhone,
      itemCount: build.totals.netItems,
      totalQty: build.totals.netQty.toFixed(3),
      gross: build.totals.gross.toFixed(2),
      discount: build.totals.discount.toFixed(2),
      netTotal: build.netTotal.toFixed(2),
      costTotal: build.costTotal.toFixed(2),
      lines: {
        create: priced.map((p, i) => lineCreate({ ...p, priceChanged: false }, i + 1, null)),
      },
    },
  });
  // Every hold is logged; holding a recalled bill again logs what it had before.
  await audit(tx, actorOf(ctx), {
    action: before ? 'sale.hold_again' : 'sale.hold',
    entity: 'sale',
    entityId: sale.id,
    before: before ?? undefined,
    after: await heldSnapshot(tx, sale.id),
  });
  return { id: sale.id };
}

/** What a bill held: its total and every line, for the audit log. */
async function heldSnapshot(tx: Tx, id: string) {
  const s = await tx.sale.findUnique({
    where: { id },
    include: { lines: { orderBy: { lineNo: 'asc' } } },
  });
  if (!s) return null;
  return {
    netTotal: s.netTotal.toFixed(2),
    customerName: s.customerName,
    lines: s.lines.map((l) => ({
      code: l.code,
      name: l.name,
      qty: l.qty.toFixed(3),
      amount: l.amount.toFixed(2),
    })),
  };
}

/** F8 lists held bills to resume, newest first. */
export async function listHeld(tx: Tx, locationId: string) {
  const held = await tx.sale.findMany({
    where: { status: 'HELD', locationId },
    include: {
      cashier: { select: { fullName: true } },
      lines: {
        orderBy: { lineNo: 'asc' },
        include: { subProduct: { select: { product: { select: { type: true } } } } },
      },
    },
    orderBy: { createdAt: 'desc' },
  });
  // Liters of mix paint all come from the one MP stock, so they load back as MP.
  const pool = await findMixPool(tx);
  return held.map((s) => ({
    id: s.id,
    kind: s.kind,
    heldAt: s.createdAt,
    cashier: s.cashier.fullName,
    wholesale: s.wholesale,
    customerName: s.customerName,
    customerPhone: s.customerPhone,
    itemCount: s.itemCount,
    netTotal: s.netTotal.toFixed(2),
    /** Ready to load back into the billing screen. */
    // Liters of mix paint come back as mix paint; part of a can comes back as that can.
    lines: s.lines.map((l) =>
      l.isLoose && l.subProduct.product.type === 'MIX'
        ? {
            kind: 'LOOSE' as const,
            productId: pool?.product.id ?? l.productId,
            liters: l.qty.toFixed(3),
            pricePerLiter: null,
          }
        : {
            kind: 'BATCH' as const,
            productId: l.productId,
            subProductId: l.subProductId,
            qty: l.qty.toFixed(3),
            discount: s.wholesale
              ? null
              : { type: 'AMOUNT' as const, value: l.discountPerUnit.toFixed(2) },
          },
    ),
  }));
}

/**
 * Taking away a held bill keeps it, stamped DELETED with who, when and why, and logs its lines:
 * a bill that was rung up can never vanish without a trace.
 */
export async function discardHeld(tx: Tx, ctx: RequestContext, id: string, raw: unknown) {
  const { reason } = deleteBillSchema.parse(raw);
  const held = await tx.sale.findUnique({ where: { id } });
  if (!held || held.status !== 'HELD') throw new DomainError('NOT_FOUND', 'Held bill not found.');
  const snapshot = await heldSnapshot(tx, id);
  await tx.sale.update({
    where: { id },
    data: {
      status: 'DELETED',
      deletedAt: new Date(),
      deletedById: ctx.user.id,
      deleteReason: reason,
    },
  });
  await audit(tx, actorOf(ctx), {
    action: 'sale.delete_held',
    entity: 'sale',
    entityId: id,
    before: snapshot,
    note: reason,
  });
}

/**
 * A quotation can be taken away (not one already turned into an invoice). It keeps its number
 * and stays in bill history stamped DELETED, so quotation numbers have no gaps.
 */
export async function deleteQuotation(tx: Tx, ctx: RequestContext, id: string, raw: unknown) {
  const { reason } = deleteBillSchema.parse(raw);
  const q = await tx.sale.findUnique({ where: { id }, include: { convertedTo: true } });
  if (!q || q.kind !== 'QUOTATION') throw new DomainError('NOT_FOUND', 'Quotation not found.');
  if (q.status !== 'COMPLETED') {
    throw new DomainError('INVALID_STATE', 'Only an issued quotation can be deleted.');
  }
  if (q.convertedTo) {
    throw new DomainError(
      'INVALID_STATE',
      `This quotation became invoice ${q.convertedTo.no}; it can't be deleted.`,
    );
  }
  await tx.sale.update({
    where: { id },
    data: {
      status: 'DELETED',
      deletedAt: new Date(),
      deletedById: ctx.user.id,
      deleteReason: reason,
    },
  });
  await audit(tx, actorOf(ctx), {
    action: 'quotation.delete',
    entity: 'sale',
    entityId: id,
    before: { no: q.no, ...(await heldSnapshot(tx, id)) },
    note: reason,
  });
}

/**
 * Void: same day only, with a reason and an Admin PIN. The bill stays visible stamped VOID and
 * its stock comes back.
 */
export async function voidSale(
  tx: Tx,
  ctx: RequestContext,
  pinSecret: string,
  id: string,
  raw: unknown,
) {
  const input = voidSaleSchema.parse(raw);
  const sale = await tx.sale.findUnique({
    where: { id },
    include: { lines: true, returns: { select: { id: true } } },
  });
  if (!sale || sale.status === 'HELD') throw new DomainError('NOT_FOUND', 'Bill not found.');
  if (sale.kind !== 'INVOICE')
    throw new DomainError('INVALID_STATE', 'Only invoices can be voided.');
  if (sale.status === 'VOID') throw new DomainError('INVALID_STATE', 'This bill is already void.');
  if (!sale.completedAt || shopDate(sale.completedAt) !== shopDate()) {
    throw new DomainError(
      'INVALID_STATE',
      'Bills can be voided on the same day only. Use a return instead.',
    );
  }
  if (sale.returns.length)
    throw new DomainError('INVALID_STATE', 'This bill has returns and cannot be voided.');
  const reason = await tx.reason.findUnique({ where: { id: input.reasonId } });
  if (!reason || !reason.active || !reason.appliesTo.includes('VOID')) {
    throw new DomainError('VALIDATION', 'Pick a void reason.', 'reasonId');
  }
  const { approverId } = await requireApproval(tx, ctx, 'VOID_BILL', input.approval, pinSecret);
  for (const line of sale.lines) {
    await moveStock(tx, {
      subProductId: line.subProductId,
      locationId: sale.locationId,
      qty: line.qty,
      type: 'SALE_VOID',
      unitCost: line.unitCost,
      docId: sale.id,
      docNo: sale.no ?? '',
      lineId: line.id,
      userId: ctx.user.id,
      note: reason.name,
    });
  }
  await tx.sale.update({
    where: { id },
    data: {
      status: 'VOID',
      voidedAt: new Date(),
      voidedById: ctx.user.id,
      voidApproverId: approverId,
      voidReasonId: reason.id,
      voidNote: input.note,
    },
  });
  await audit(tx, actorOf(ctx), {
    action: 'sale.void',
    entity: 'sale',
    entityId: id,
    approverId: approverId !== ctx.user.id ? approverId : null,
    note: `${reason.name}${input.note ? `: ${input.note}` : ''}`,
    before: { status: 'COMPLETED', netTotal: sale.netTotal },
    after: { status: 'VOID' },
  });
  return { subProductIds: [...new Set(sale.lines.map((l) => l.subProductId))] };
}

/** Every later copy prints "REPRINT #2 · date and time · user" and is logged. */
export async function recordReprint(tx: Tx, ctx: RequestContext, id: string) {
  const sale = await tx.sale.findUnique({ where: { id } });
  if (!sale || sale.status === 'HELD') throw new DomainError('NOT_FOUND', 'Bill not found.');
  // A deleted quotation or held bill is kept for the record, never handed out again.
  if (sale.status === 'DELETED') {
    throw new DomainError('INVALID_STATE', 'This bill was deleted; it is kept only as a record.');
  }
  const copies = await tx.reprint.count({ where: { saleId: id } });
  const reprint = await tx.reprint.create({
    data: { saleId: id, copyNo: copies + 2, userId: ctx.user.id },
  });
  await audit(tx, actorOf(ctx), {
    action: 'sale.reprint',
    entity: 'sale',
    entityId: id,
    after: { copyNo: reprint.copyNo },
  });
  return reprint;
}

/**
 * From bill history, C converts a quotation to an invoice. Stock and prices are checked again;
 * quoted prices hold until the validity date (a lower current price wins).
 */
export async function convertQuotation(
  tx: Tx,
  ctx: RequestContext,
  settings: Settings,
  pinSecret: string,
  id: string,
  raw: { cashGiven?: string | null; print?: boolean },
) {
  const q = await tx.sale.findUnique({
    where: { id },
    include: {
      lines: {
        orderBy: { lineNo: 'asc' },
        include: { subProduct: { select: { product: { select: { type: true } } } } },
      },
      convertedTo: true,
    },
  });
  if (!q || q.kind !== 'QUOTATION' || q.status !== 'COMPLETED')
    throw new DomainError('NOT_FOUND', 'Quotation not found.');
  if (q.convertedTo)
    throw new DomainError('INVALID_STATE', `Already converted to ${q.convertedTo.no}.`);
  const valid = q.validUntil !== null && dateOnly(q.validUntil)! >= shopDate();
  const lines: SaleLineInput[] = [];
  const quoted: (QuotedPrice | null)[] = [];
  for (const [i, l] of q.lines.entries()) {
    if (l.isLoose && l.subProduct.product.type === 'MIX') {
      lines.push({
        kind: 'LOOSE',
        productId: l.productId,
        liters: l.qty.toFixed(3),
        pricePerLiter: null,
      });
      quoted.push(null);
      continue;
    }
    const batches = await tx.$queryRaw<
      {
        id: string;
        code: string;
        available: string;
        first_received_at: Date | null;
        r_price: string;
        w_price: string;
        sales_price: string;
        sales_discount: string;
      }[]
    >`
      SELECT sp.id, sp.code, b.qty::text AS available, sp.first_received_at,
             sp.r_price::text, sp.w_price::text, sp.sales_price::text, sp.sales_discount::text
        FROM sub_products sp JOIN stock_balances b ON b.sub_product_id = sp.id
       WHERE sp.product_id = ${l.productId}::uuid AND b.location_id = ${ctx.locationId}::uuid AND b.qty > 0 AND sp.active`;
    const allocation = (() => {
      try {
        return allocateFifo(
          batches.map((b) => ({
            id: b.id,
            code: b.code,
            available: b.available,
            firstReceivedAt: b.first_received_at ?? new Date(0),
            rPrice: b.r_price,
            wPrice: b.w_price,
            salesPrice: b.sales_price,
          })),
          l.qty,
          l.subProductId,
          // Part of a can pours from an open can; whole cans come from full ones.
          l.isLoose ? 'part' : l.qty.isInteger() ? 'whole' : 'any',
        );
      } catch (err) {
        if (err instanceof DomainError)
          throw new DomainError(
            err.code,
            `${l.name}: ${err.message}`,
            `lines.${i}.qty`,
            err.details,
          );
        throw err;
      }
    })();
    for (const a of allocation) {
      lines.push({ kind: 'BATCH', subProductId: a.batchId, qty: a.qty.toFixed(3), discount: null });
      quoted.push(
        valid && !q.wholesale
          ? { unitPrice: l.unitPrice.toFixed(2), discountPerUnit: l.discountPerUnit.toFixed(2) }
          : null,
      );
    }
  }
  return completeSale(
    tx,
    ctx,
    settings,
    pinSecret,
    {
      kind: 'INVOICE',
      wholesale: q.wholesale,
      customerName: q.customerName,
      customerPhone: q.customerPhone,
      lines,
      cashGiven: raw.cashGiven ?? null,
      print: raw.print ?? true,
    },
    { convertedFromId: q.id, quoted },
  );
}
