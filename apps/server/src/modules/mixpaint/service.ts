import {
  D,
  DomainError,
  assertMixPrice,
  cansToLiters,
  codeKey,
  costPerLiter,
  mixTransferSchema,
  money,
  nameKey,
  weightedAverageCost,
} from '@aruna/shared';
import { z } from 'zod';
import { TX_OPTIONS, type Db, type Tx } from '../../db';
import { audit } from '../../core/audit';
import type { ActorRef } from '../../core/context';
import { nextNumber } from '../../core/numbering';
import { availableQty, moveStock, totalQty } from '../../core/stock';
import { uuidv7 } from '../../lib/ids';
import { litersUnit, refreshSearchText } from '../products/service';

type Actor = ActorRef & { userId: string };

/**
 * The one mix paint stock (the shop's request): any can moved into mix paint loses its brand
 * and colour and adds its liters to this single item, "MP", counted only in liters. Three 4 L
 * cans of different paints make 12 L of MP. Billing sells MP by liters or ml from that pool.
 */
export const MIX_POOL_CODE = 'MP';
export const MIX_POOL_NAME = 'Mix Paint';

/** The MP item and the sub-product that holds its liters, if the shop has it yet. */
export async function findMixPool(tx: Tx) {
  const product = await tx.product.findUnique({
    where: { codeKey: codeKey(MIX_POOL_CODE) },
    include: { subProducts: { orderBy: { seq: 'asc' }, take: 1 } },
  });
  const sub = product?.subProducts[0];
  if (!product || product.type !== 'MIX' || !sub) return null;
  return { product, sub };
}

/** The MP item, made the first time it is needed (one PC at a time). */
export async function ensureMixPool(tx: Tx) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('aruna.mix_pool'))`;
  const found = await findMixPool(tx);
  if (found) return found;
  const taken = await tx.product.findUnique({ where: { codeKey: codeKey(MIX_POOL_CODE) } });
  if (taken)
    throw new DomainError(
      'INVALID_STATE',
      `The code ${MIX_POOL_CODE} belongs to ${taken.name}. Give that product another code so the mix paint stock can use ${MIX_POOL_CODE}.`,
    );
  const unit = await litersUnit(tx);
  const product = await tx.product.create({
    data: {
      code: MIX_POOL_CODE,
      codeKey: codeKey(MIX_POOL_CODE),
      name: MIX_POOL_NAME,
      nameKey: nameKey(MIX_POOL_NAME),
      printName: MIX_POOL_NAME,
      description: 'All paint moved into mix paint, counted in liters.',
      type: 'MIX',
      unitId: unit.id,
      active: true,
    },
  });
  const sub = await tx.subProduct.create({
    data: {
      productId: product.id,
      seq: 0,
      code: MIX_POOL_CODE,
      codeKey: codeKey(MIX_POOL_CODE),
      name: MIX_POOL_NAME,
      active: true,
    },
  });
  await refreshSearchText(tx, product.id);
  return { product: { ...product, subProducts: [sub] }, sub };
}

export interface MixTransferResult {
  id: string;
  no: string;
  mixSubProductId: string;
  sourceSubProductId: string;
  liters: string;
  newAverageCost: string;
  pricePerLiter: string;
  litersHere: string;
}

/**
 * Turns whole cans into liters of mix paint: the can's liters go into the one MP stock at a new
 * weighted-average cost, whatever its brand or colour. The price per liter can be kept or
 * changed, never below the new average cost.
 */
export async function transferToMix(
  tx: Tx,
  actor: Actor,
  input: z.output<typeof mixTransferSchema> & { locationId: string },
  opts: { approverId: string; fromCounter: boolean },
): Promise<MixTransferResult> {
  let source = input.sourceSubProductId
    ? await tx.subProduct.findUnique({
        where: { id: input.sourceSubProductId },
        include: { product: true },
      })
    : null;

  if (!source && input.sourceProductId) {
    source = await tx.subProduct.findFirst({
      where: { productId: input.sourceProductId, active: true },
      include: { product: true },
      orderBy: { seq: 'asc' },
    });
  }

  if (!source) throw new DomainError('NOT_FOUND', 'Can / paint product not found.');
  const product = source.product;
  if (product.type !== 'STANDARD')
    throw new DomainError('VALIDATION', 'Pick a can of paint to move into mix paint.');
  if (!product.packSize || Number(product.packSize) <= 0)
    throw new DomainError(
      'INVALID_STATE',
      `${product.name} has no liters per can. Set it on the product first.`,
    );

  const { sub: mix } = await ensureMixPool(tx);

  const liters = cansToLiters(input.cans, product.packSize);
  const perLiter = costPerLiter(source.actualPrice, product.packSize);

  const oldLiters = D(await totalQty(tx, mix.id));
  const oldAvg = D(mix.actualPrice);
  const newAvg = weightedAverageCost({
    oldLiters,
    oldCost: oldAvg,
    addLiters: liters,
    addCost: perLiter,
  });
  const oldPrice = D(mix.salesPrice);
  let price: typeof oldPrice;
  if (input.adminCanPrice) {
    price = money(D(input.adminCanPrice).dividedBy(product.packSize));
  } else if (input.pricePerLiter) {
    price = money(input.pricePerLiter);
  } else if (oldPrice.greaterThan(0)) {
    price = oldPrice;
  } else {
    price = money(D(source.salesPrice).dividedBy(product.packSize));
  }
  // "The price per liter can be kept or changed, but never below the new average cost."
  assertMixPrice(price, newAvg);

  // Update MP selling price so POS sells at this price per liter
  await tx.subProduct.update({
    where: { id: mix.id },
    data: {
      salesPrice: price.toFixed(2),
      wPrice: price.toFixed(2),
      rPrice: price.toFixed(2),
      costPrice: perLiter.toFixed(2),
      actualPrice: newAvg.toFixed(2),
    },
  });

  const no = await nextNumber(tx, 'MP_TRANSFER');
  const transfer = await tx.mpTransfer.create({
    data: {
      no,
      locationId: input.locationId,
      sourceSubProductId: source.id,
      mixSubProductId: mix.id,
      cans: input.cans,
      litersPerCan: product.packSize,
      liters: liters.toFixed(3),
      canActualPrice: source.actualPrice,
      costPerLiter: perLiter.toFixed(2),
      oldLiters: oldLiters.toFixed(3),
      oldAverageCost: oldAvg.toFixed(2),
      newAverageCost: newAvg.toFixed(2),
      oldPricePerLiter: oldPrice.toFixed(2),
      newPricePerLiter: price.toFixed(2),
      fromCounter: opts.fromCounter,
      createdById: actor.userId,
      approvedById: opts.approverId === actor.userId ? null : opts.approverId,
    },
  });
  await moveStock(tx, {
    subProductId: source.id,
    locationId: input.locationId,
    qty: D(input.cans).negated(),
    type: 'MP_OUT',
    unitCost: source.actualPrice,
    docId: transfer.id,
    docNo: no,
    userId: actor.userId,
    label: source.code,
  });
  await moveStock(tx, {
    subProductId: mix.id,
    locationId: input.locationId,
    qty: liters,
    type: 'MP_IN',
    unitCost: perLiter,
    docId: transfer.id,
    docNo: no,
    userId: actor.userId,
  });
  // Mix paint sells at one price per liter with no discount; cost floor is the average cost.
  await tx.subProduct.update({
    where: { id: mix.id },
    data: {
      actualPrice: newAvg.toFixed(2),
      costPrice: newAvg.toFixed(2),
      marketValue: price.toFixed(2),
      purchaseDiscount: '0',
      salesDiscount: '0',
      rPrice: price.toFixed(2),
      wPrice: price.toFixed(2),
      salesPrice: price.toFixed(2),
      active: true,
      firstReceivedAt: mix.firstReceivedAt ?? new Date(),
    },
  });
  if (!price.equals(oldPrice)) {
    await tx.priceHistory.create({
      data: {
        subProductId: mix.id,
        changedById: opts.approverId,
        source: 'MIX_TRANSFER',
        oldRPrice: mix.rPrice,
        newRPrice: price.toFixed(2),
        oldWPrice: mix.wPrice,
        newWPrice: price.toFixed(2),
        oldSalesDiscount: mix.salesDiscount,
        newSalesDiscount: '0',
        oldSalesPrice: mix.salesPrice,
        newSalesPrice: price.toFixed(2),
        note: no,
      },
    });
  }
  await audit(tx, actor, {
    action: 'mix_paint.transfer',
    entity: 'mp_transfer',
    entityId: transfer.id,
    approverId: opts.approverId === actor.userId ? null : opts.approverId,
    after: {
      no,
      source: source.code,
      cans: input.cans,
      liters: liters.toFixed(3),
      mix: mix.code,
      price: price.toFixed(2),
    },
  });
  return {
    id: transfer.id,
    no,
    mixSubProductId: mix.id,
    sourceSubProductId: source.id,
    liters: liters.toFixed(3),
    newAverageCost: newAvg.toFixed(2),
    pricePerLiter: price.toFixed(2),
    litersHere: await availableQty(tx, mix.id, input.locationId),
  };
}

/** The MP stock: liters here and in all, price per liter, and (for cost viewers) the average cost. */
export async function mixStatus(tx: Tx, locationId: string, canSeeCost: boolean) {
  const pool = await findMixPool(tx);
  if (!pool)
    return {
      product: null,
      subProductId: null,
      litersHere: '0.000',
      litersTotal: '0.000',
      pricePerLiter: '0.00',
      ...(canSeeCost ? { averageCost: '0.00' } : {}),
    };
  return {
    product: { id: pool.product.id, code: pool.product.code, name: pool.product.name },
    subProductId: pool.sub.id,
    litersHere: await availableQty(tx, pool.sub.id, locationId),
    litersTotal: await totalQty(tx, pool.sub.id),
    pricePerLiter: pool.sub.salesPrice.toFixed(2),
    ...(canSeeCost ? { averageCost: pool.sub.actualPrice.toFixed(2) } : {}),
  };
}

/**
 * Brings mix paint kept the old way (one MP item per paint) into the one MP stock, at the shop
 * server's start: their liters move over at the weighted-average cost, and the old items are
 * switched off (their history stays). The pool keeps the highest price per liter they had, so
 * nothing sells cheaper than before. Does nothing when there is nothing to move.
 */
export async function joinOldMixPaint(tx: Tx, userId: string) {
  const { product: poolProduct, sub: pool } = await ensureMixPool(tx);
  const old = await tx.product.findMany({
    where: { type: 'MIX', id: { not: poolProduct.id }, active: true },
    include: { subProducts: { include: { balances: true } } },
  });
  if (!old.length) return { moved: 0, liters: '0.000' };
  const docId = uuidv7();
  const docNo = 'MP joined';
  let liters = D(0);
  let avg = D(pool.actualPrice);
  let held = D(await totalQty(tx, pool.id));
  let price = D(pool.salesPrice);
  for (const p of old) {
    for (const sp of p.subProducts) {
      for (const b of sp.balances) {
        const q = D(b.qty);
        if (!q.greaterThan(0)) continue;
        avg = weightedAverageCost({
          oldLiters: held,
          oldCost: avg,
          addLiters: q,
          addCost: sp.actualPrice,
        });
        held = held.plus(q);
        liters = liters.plus(q);
        const note = `${sp.code} joined the one mix paint stock (MP).`;
        await moveStock(tx, {
          subProductId: sp.id,
          locationId: b.locationId,
          qty: q.negated(),
          type: 'MP_OUT',
          unitCost: sp.actualPrice,
          docId,
          docNo,
          userId,
          note,
          label: sp.code,
        });
        await moveStock(tx, {
          subProductId: pool.id,
          locationId: b.locationId,
          qty: q,
          type: 'MP_IN',
          unitCost: sp.actualPrice,
          docId,
          docNo,
          userId,
          note,
        });
      }
      if (sp.salesPrice.greaterThan(price)) price = D(sp.salesPrice);
      await tx.subProduct.update({ where: { id: sp.id }, data: { active: false } });
    }
    await tx.product.update({ where: { id: p.id }, data: { active: false } });
  }
  if (price.lessThan(avg)) price = money(avg);
  await tx.subProduct.update({
    where: { id: pool.id },
    data: {
      actualPrice: money(avg).toFixed(2),
      costPrice: money(avg).toFixed(2),
      marketValue: money(price).toFixed(2),
      purchaseDiscount: '0',
      salesDiscount: '0',
      rPrice: money(price).toFixed(2),
      wPrice: money(price).toFixed(2),
      salesPrice: money(price).toFixed(2),
      active: true,
      firstReceivedAt: pool.firstReceivedAt ?? (liters.greaterThan(0) ? new Date() : null),
    },
  });
  await audit(
    tx,
    { userId },
    {
      action: 'mix_paint.join',
      entity: 'product',
      entityId: poolProduct.id,
      note: `${old.length} old mix paint item${old.length === 1 ? '' : 's'} joined the one MP stock (${liters.toFixed(3)} L).`,
      after: {
        items: old.map((p) => p.code),
        liters: liters.toFixed(3),
        price: money(price).toFixed(2),
      },
    },
  );
  return { moved: old.length, liters: liters.toFixed(3) };
}

/**
 * At the shop server's start: the MP item is there for billing, and mix paint kept the old way
 * joins it. A problem here never stops the server; it is logged and tried at the next start.
 */
export async function setUpMixPoolAtStart(
  db: Db,
  log: { info: (msg: string) => void; warn: (obj: unknown, msg: string) => void },
) {
  try {
    if (!(await db.unit.findFirst({ where: { nameKey: 'l', active: true } }))) return;
    const users = await db.$queryRaw<{ id: string }[]>`
      SELECT u.id FROM users u
        LEFT JOIN user_roles ur ON ur.user_id = u.id
        LEFT JOIN roles r ON r.id = ur.role_id AND r.code = 'SUPER_ADMIN'
       ORDER BY u.owner DESC, (r.id IS NOT NULL) DESC, u.created_at ASC
       LIMIT 1`;
    const userId = users[0]?.id;
    if (!userId) return;
    const r = await db.$transaction((tx) => joinOldMixPaint(tx, userId), TX_OPTIONS);
    if (r.moved)
      log.info(`${r.moved} old mix paint items joined the one MP stock (${r.liters} L).`);
  } catch (err) {
    log.warn({ err }, 'Could not set up the mix paint (MP) stock');
  }
}
