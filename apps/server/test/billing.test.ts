import { readdir, readFile, rm } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, PINS, setPrinter, setupShop, valueId, type Shop } from './helpers';
import { createCatalog, postGrn, subProducts, type Catalog } from './fixtures';

let app: FastifyInstance;
let shop: Shop;
let cat: Catalog;
let thinner: string;
let brush: string;
let emulsionCan: string;

beforeAll(async () => {
  app = await createTestApp();
});
afterAll(async () => {
  await app.close();
});

/**
 * Stock for the plan's billing mock-up: Thinner 4L at R-price 2,600 with Rs 150 default discount,
 * White Emulsion sold loose at Rs 650 per liter, Brush 2 inch at Rs 450.
 */
beforeEach(async () => {
  shop = await setupShop(app);
  cat = await createCatalog(shop);
  await postGrn(shop, cat.supplierA, [
    {
      productId: cat.thinner,
      value: '2600',
      qty: '10',
      discount: { type: 'PERCENT', value: '10' },
      salesDiscount: { type: 'AMOUNT', value: '150' },
    },
    { productId: cat.brush, value: '450', qty: '10' },
    { productId: cat.emulsion, value: '2000', qty: '5' },
  ]);
  thinner = (await subProducts(shop, cat.thinner))[0]!.id;
  brush = (await subProducts(shop, cat.brush))[0]!.id;
  emulsionCan = (await subProducts(shop, cat.emulsion))[0]!.id;
  const t = await shop.stock.post('/api/mix-paint/transfers', {
    sourceSubProductId: emulsionCan,
    cans: 1,
    pricePerLiter: '650',
  });
  expect(t.status).toBe(200);
});

const mockupLines = () => [
  { kind: 'BATCH', subProductId: thinner, qty: '2' },
  { kind: 'LOOSE', productId: cat.emulsion, liters: '1.5' },
  { kind: 'BATCH', subProductId: brush, qty: '1' },
];

async function stockOf(subId: string) {
  const r = await shop.sa.get(`/api/sub-products/${subId}/stock`);
  return Object.fromEntries(
    r.body.items.map((i: { location: string; qty: string }) => [i.location, i.qty]),
  );
}

describe('a sale, start to finish', () => {
  it('rings up the plan mock-up: net total Rs 6,325.00, change from Rs 7,000', async () => {
    const r = await shop.cashier.post('/api/sales', { lines: mockupLines(), cashGiven: '7000' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      no: 'INV-000001',
      netTotal: '6325.00',
      cashGiven: '7000.00',
      change: '675.00',
    });
    const sale = (await shop.cashier.get(`/api/sales/${r.body.id}`)).body;
    expect(sale).toMatchObject({
      itemCount: 3,
      totalQty: '4.500',
      gross: '6625.00',
      discount: '300.00',
      netTotal: '6325.00',
    });
    expect(sale.lines.map((l: { name: string; amount: string }) => [l.name, l.amount])).toEqual([
      ['Thinner 4L', '4900.00'],
      ['Mix Paint', '975.00'],
      ['Brush 2 inch', '450.00'],
    ]);
    // Cashiers never see cost on a bill.
    expect(sale.lines[0].unitCost).toBeUndefined();
    expect(await stockOf(thinner)).toEqual({ Shop: '8.000' });
    const mix = (await shop.stock.get('/api/mix-paint')).body;
    expect(mix.litersHere).toBe('2.500');
  });

  it('prints the 80 mm receipt with totals, change and savings, and never opens a cash drawer', async () => {
    const dir = '/tmp/aruna-test-receipts';
    await rm(dir, { recursive: true, force: true });
    await setPrinter(app, { driver: 'file', path: dir });
    const r = await shop.cashier.post('/api/sales', {
      lines: mockupLines(),
      cashGiven: '7000',
      customerName: 'Sunil',
    });
    expect(r.body.print).toEqual({ printed: true });
    const txt = await readFile(`${dir}/INV-000001.txt`, 'utf8');
    expect(txt).toContain('PANNALA ARUNA PAINT CENTER');
    expect(txt).toContain('INVOICE INV-000001');
    expect(txt).toContain('Customer: Sunil');
    expect(txt).toContain('1.5 L x 650.00');
    expect(txt).toMatch(/NET TOTAL\s+6,325.00/);
    expect(txt).toMatch(/Change\s+675.00/);
    expect(txt).toContain('You saved Rs 300.00');
    // The shop uses no cash drawer: no drawer kick on a receipt.
    const bin = await readFile(`${dir}/INV-000001.bin`);
    expect(bin.includes(Buffer.from([0x1b, 0x70, 0x00]))).toBe(false);
    // "Print receipt? No" sends nothing to the printer.
    const files = (await readdir(dir)).length;
    const quiet = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '1' }],
      print: false,
    });
    expect(quiet.body.print).toEqual({ printed: false });
    expect((await readdir(dir)).length).toBe(files);
  });

  it('an empty cash amount means exact cash; less than the total is refused', async () => {
    const exact = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '1' }],
    });
    expect(exact.body).toMatchObject({ cashGiven: '450.00', change: '0.00' });
    const short = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '1' }],
      cashGiven: '400',
    });
    expect(short.status).toBe(400);
    expect(short.body.error.field).toBe('cashGiven');
  });

  it('one day for the whole shop opens with the first bill on any PC and never stops billing', async () => {
    // Every PC is the same: two cashiers bill into the same day, with no counter set up.
    const first = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '1' }],
    });
    expect(first.status).toBe(200);
    const second = await shop.cashier2.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '1' }],
    });
    expect(second.status).toBe(200);
    const day = (await shop.admin.get('/api/shifts/current')).body.shift;
    expect(day).toMatchObject({ status: 'OPEN', billCount: 2, counter: null });
    expect(day.no).toMatch(/^DE-\d{8}$/);
    expect(day.byUser.map((u: { name: string }) => u.name).sort()).toEqual(['Cashier', 'Cashier2']);
    // Each bill is recorded under the user who made it.
    const bills = await app.deps.db.sale.findMany({ where: { shiftId: day.id } });
    expect(bills.every((b) => b.counterId === null)).toBe(true);
    expect(new Set(bills.map((b) => b.cashierId)).size).toBe(2);

    // No Finish day, counters or opening float any more: the routes are gone.
    expect((await shop.cashier.post('/api/shifts/current/close', {})).status).toBe(404);
    expect((await shop.cashier.post('/api/shifts/open', { openingFloat: '0' })).status).toBe(404);
    expect((await shop.sa.get('/api/counters')).status).toBe(404);
    // A day finished by hand before that update opens again on the next bill.
    await app.deps.db.shift.update({ where: { id: day.id }, data: { status: 'CLOSED' } });
    const again = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '1' }],
    });
    expect(again.status).toBe(200);
    expect((await shop.admin.get('/api/shifts/current')).body.shift).toMatchObject({
      id: day.id,
      status: 'OPEN',
      billCount: 3,
    });
  });

  it('a day left open closes by itself the next day; its report prints any time', async () => {
    const first = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '1' }],
    });
    expect(first.status).toBe(200);
    // Pretend the open day was yesterday (nobody did the day end).
    const open = await app.deps.db.shift.findFirstOrThrow({
      where: { status: 'OPEN', counterId: null },
    });
    const yesterday = new Date(
      Date.parse(`${open.businessDate.toISOString().slice(0, 10)}T00:00:00Z`) - 86_400_000,
    );
    // (Day-end numbers carry the date, so yesterday's had a different one.)
    await app.deps.db.shift.update({
      where: { id: open.id },
      data: { businessDate: yesterday, no: `${open.no}-Y` },
    });
    // Today's first bill closes yesterday and opens today, with no message to the cashier.
    const next = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '1' }],
    });
    expect(next.status).toBe(200);
    const old = await app.deps.db.shift.findUniqueOrThrow({ where: { id: open.id } });
    expect(old.status).toBe('CLOSED');
    expect(old.note).toMatch(/automatically/);
    const log = (await shop.sa.get(`/api/audit-log?action=shift.auto_close&entityId=${open.id}`))
      .body;
    expect(log.total).toBe(1);
    expect((await shop.sa.get('/api/dashboard?range=today')).body.watch.autoClosed).toBe(1);

    // Yesterday's report, and today's while it is still open; printing closes nothing.
    const recent = (await shop.cashier.get('/api/shifts?recent=1')).body.items;
    expect(recent.map((x: { id: string }) => x.id)).toContain(open.id);
    expect((await shop.cashier.post(`/api/shifts/${open.id}/print`)).status).toBe(200);
    const today = (await shop.cashier.get('/api/shifts/current')).body.shift;
    expect((await shop.cashier.post(`/api/shifts/${today.id}/print`)).status).toBe(200);
    expect((await shop.cashier.get('/api/shifts/current')).body.shift.status).toBe('OPEN');
  });

  it('any PC bills at the shop location, with no counter to set up', async () => {
    const me = (await shop.admin.get('/api/auth/me')).body;
    expect(me.counter).toBeUndefined();
    expect(me.location.name).toBe('Shop');
    const r = await shop.admin.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '1' }],
    });
    expect(r.status).toBe(200);
  });

  it('invoice numbers have no gaps when a bill fails', async () => {
    const fail = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '99' }],
    });
    expect(fail.status).toBe(422);
    expect(fail.body.error.field).toBe('lines.0.qty');
    const ok = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '1' }],
    });
    expect(ok.body.no).toBe('INV-000001');
    const status = (await shop.cashier.get('/api/billing/status')).body;
    expect(status.nextNumbers.INVOICE).toBe('INV-000002');
    expect(status.today).toEqual({ total: '450', bills: 1 });
  });
});

describe('discounts and prices', () => {
  it('a line gets at most its batch purchase discount and never sells below cost', async () => {
    const line = (value: string) => [
      { kind: 'BATCH', subProductId: thinner, qty: '1', discount: { type: 'AMOUNT', value } },
    ];
    expect((await shop.cashier.post('/api/sales', { lines: line('260') })).status).toBe(200);
    const over = await shop.cashier.post('/api/sales', { lines: line('261') });
    expect(over.status).toBe(422);
    expect(over.body.error).toMatchObject({
      code: 'DISCOUNT_ABOVE_LIMIT',
      field: 'lines.0.discount',
    });
    const pct = await shop.cashier.post('/api/sales', {
      lines: [
        {
          kind: 'BATCH',
          subProductId: thinner,
          qty: '1',
          discount: { type: 'PERCENT', value: '5' },
        },
      ],
    });
    expect(pct.body.netTotal).toBe('2470.00');
  });

  it('wholesale bills take the W-price with no extra discount', async () => {
    const r = await shop.cashier.post('/api/sales', {
      wholesale: true,
      lines: [
        {
          kind: 'BATCH',
          subProductId: thinner,
          qty: '2',
          discount: { type: 'AMOUNT', value: '100' },
        },
      ],
    });
    // W-price defaulted to the sales price at purchase: 2,600 − 150.
    expect(r.body.netTotal).toBe('4900.00');
    const sale = (await shop.cashier.get(`/api/sales/${r.body.id}`)).body;
    expect(sale.wholesale).toBe(true);
    expect(sale.lines[0]).toMatchObject({ unitPrice: '2450.00', discountPerUnit: '0.00' });
  });

  it('pieces are whole numbers', async () => {
    const r = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '1.5' }],
    });
    expect(r.status).toBe(400);
  });
});

describe('loose paint', () => {
  it('changing the price per liter needs an Admin PIN and never goes below the average cost', async () => {
    const line = (p: string) => [
      { kind: 'LOOSE', productId: cat.emulsion, liters: '1', pricePerLiter: p },
    ];
    const noPin = await shop.cashier.post('/api/sales', { lines: line('600') });
    expect(noPin.body.error.code).toBe('APPROVAL_REQUIRED');
    const stockPin = await shop.cashier.post('/api/sales', {
      lines: line('600'),
      approval: { pin: PINS.stock },
    });
    expect(stockPin.body.error.code).toBe('APPROVAL_REQUIRED');
    const below = await shop.cashier.post('/api/sales', {
      lines: line('400'),
      approval: { pin: PINS.admin },
    });
    expect(below.body.error).toMatchObject({ code: 'BELOW_COST', field: 'lines.0.pricePerLiter' });
    const ok = await shop.cashier.post('/api/sales', {
      lines: line('600'),
      approval: { pin: PINS.admin },
    });
    expect(ok.body.netTotal).toBe('600.00');
    const sale = (await shop.cashier.get(`/api/sales/${ok.body.id}`)).body;
    expect(sale.lines[0].priceApprover).toBe('Admin');
  });

  it('cannot sell more liters than the mix paint holds; a can must be opened first', async () => {
    const r = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'LOOSE', productId: cat.emulsion, liters: '5' }],
    });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('INSUFFICIENT_STOCK');
    const open = await shop.cashier.post('/api/mix-paint/transfers', {
      sourceSubProductId: emulsionCan,
      cans: 1,
      approval: { pin: PINS.stock },
    });
    expect(open.body.litersHere).toBe('8.000');
    expect(
      (
        await shop.cashier.post('/api/sales', {
          lines: [{ kind: 'LOOSE', productId: cat.emulsion, liters: '5' }],
        })
      ).status,
    ).toBe(200);
  });
});

describe('part of a can (loose sale)', () => {
  /** A 1 L can at Rs 1,000 (the shop's example), two in stock. */
  async function redGloss() {
    const can = await valueId(shop.stock, 'units', 'can');
    const p = await shop.stock.post('/api/products', {
      name: 'Red Gloss 1L',
      unitId: can,
      packSize: '1',
    });
    expect(p.status).toBe(200);
    await postGrn(shop, cat.supplierA, [
      { productId: p.body.product.id, value: '800', qty: '2', rPrice: '1000' },
    ]);
    return (await subProducts(shop, p.body.product.id))[0]!.id;
  }

  it('half of a Rs 1,000 can is Rs 600.00 and leaves half a can in stock', async () => {
    const red = await redGloss();
    const dir = '/tmp/aruna-test-receipts-part';
    await rm(dir, { recursive: true, force: true });
    await setPrinter(app, { driver: 'file', path: dir });
    const r = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: red, qty: '0.5' }],
    });
    expect(r.status).toBe(200);
    expect(r.body.netTotal).toBe('600.00');
    const sale = (await shop.cashier.get(`/api/sales/${r.body.id}`)).body;
    expect(sale.lines[0]).toMatchObject({
      name: 'Red Gloss 1L',
      isLoose: true,
      qty: '0.500',
      unitPrice: '1200.00',
      amount: '600.00',
      returnableQty: '0.000',
    });
    expect(await stockOf(red)).toEqual({ Shop: '1.500' });
    const txt = await readFile(`${dir}/${r.body.no}.txt`, 'utf8');
    expect(txt).toContain('0.5 (500 ml, loose) x 1,200.00');
  });

  it("takes no discount, keeps whole cans off a part line, and follows the shop's charge", async () => {
    const red = await redGloss();
    const disc = await shop.cashier.post('/api/sales', {
      lines: [
        {
          kind: 'BATCH',
          subProductId: red,
          qty: '0.5',
          discount: { type: 'PERCENT', value: '10' },
        },
      ],
    });
    expect(disc.body.netTotal).toBe('600.00');
    const big = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: red, qty: '1.5' }],
    });
    expect(big.status).toBe(400);
    expect(big.body.error.field).toBe('lines.0.qty');
    const billing = (await shop.sa.get('/api/settings')).body.billing;
    expect(
      (await shop.sa.put('/api/settings/billing', { ...billing, looseChargePercent: 10 })).status,
    ).toBe(200);
    const ten = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: red, qty: '0.25' }],
    });
    // Rs 1,000 × 1.10 = Rs 1,100 a can; a quarter of it is Rs 275.00.
    expect(ten.body.netTotal).toBe('275.00');
    // Pieces still are whole numbers.
    const pieces = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '0.5' }],
    });
    expect(pieces.status).toBe(400);
  });

  it('cannot be returned; a held or quoted part can comes back as part of that can', async () => {
    const red = await redGloss();
    const sold = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: red, qty: '0.5' }],
    });
    const line = (await shop.cashier.get(`/api/sales/${sold.body.id}`)).body.lines[0];
    const reason = await valueId(shop.cashier, 'reasons', 'Wrong item');
    const back = await shop.cashier.post('/api/returns', {
      saleId: sold.body.id,
      lines: [{ saleLineId: line.id, qty: '0.5', reasonId: reason, disposition: 'RESTOCK' }],
    });
    expect(back.status).toBe(400);
    expect(back.body.error.message).toMatch(/Loose/);

    const held = await shop.cashier.post('/api/sales/hold', {
      lines: [
        { kind: 'BATCH', subProductId: red, qty: '0.5' },
        { kind: 'LOOSE', productId: cat.emulsion, liters: '1' },
      ],
    });
    expect(held.status).toBe(200);
    const list = (await shop.cashier.get('/api/sales/held')).body.items;
    const mp = (await shop.cashier.get('/api/billing/items?q=MP')).body.items[0];
    expect(list[0].lines).toMatchObject([
      { kind: 'BATCH', subProductId: red, qty: '0.500' },
      { kind: 'LOOSE', productId: mp.productId, liters: '1.000' },
    ]);

    const q = await shop.cashier.post('/api/sales', {
      kind: 'QUOTATION',
      lines: [{ kind: 'BATCH', subProductId: red, qty: '0.25' }],
    });
    expect(q.status).toBe(200);
    const inv = await shop.cashier.post(`/api/sales/${q.body.id}/convert`, {});
    expect(inv.status).toBe(200);
    expect(inv.body.netTotal).toBe('300.00');
    // 2 − 0.5 − 0.25 = 1.25 cans left.
    expect(await stockOf(red)).toEqual({ Shop: '1.250' });
  });
});

describe('the one mix paint stock (MP)', () => {
  it('any can moved in adds its liters to MP, which sells by the liter', async () => {
    // beforeEach moved one 4 L emulsion can: 4 L. A different paint joins the same stock.
    const can = await valueId(shop.stock, 'units', 'can');
    const blue = await shop.stock.post('/api/products', {
      name: 'Blue Gloss 4L',
      unitId: can,
      packSize: '4',
    });
    await postGrn(shop, cat.supplierB, [
      { productId: blue.body.product.id, value: '2400', qty: '2' },
    ]);
    const blueCan = (await subProducts(shop, blue.body.product.id))[0]!.id;
    const t = await shop.stock.post('/api/mix-paint/transfers', {
      sourceSubProductId: blueCan,
      cans: 1,
    });
    expect(t.status).toBe(200);
    await shop.stock.post('/api/mix-paint/transfers', { sourceSubProductId: emulsionCan, cans: 1 });
    // Three 4 L cans of two paints make 12 L of one MP.
    const status = (await shop.stock.get('/api/mix-paint')).body;
    expect(status).toMatchObject({
      product: { code: 'MP', name: 'Mix Paint' },
      litersHere: '12.000',
      pricePerLiter: '650.00',
    });
    const mixItems = (await shop.stock.get('/api/products?type=MIX')).body.items;
    expect(mixItems.map((m: { code: string }) => m.code)).toEqual(['MP']);
    expect(mixItems[0].brand).toBeNull();
    const mp = (await shop.cashier.get('/api/billing/items?q=MP')).body.items[0];
    const sale = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'LOOSE', productId: mp.productId, liters: '0.75' }],
    });
    expect(sale.status).toBe(200);
    // 750 ml at Rs 650 per L.
    expect(sale.body.netTotal).toBe('487.50');
    expect((await shop.stock.get('/api/mix-paint')).body.litersHere).toBe('11.250');
  });

  it('mix paint kept the old way joins the one MP stock at the start', async () => {
    const { joinOldMixPaint } = await import('../src/modules/mixpaint/service');
    const { moveStock } = await import('../src/core/stock');
    const db = app.deps.db;
    const liters = await db.unit.findFirstOrThrow({ where: { nameKey: 'l' } });
    const old = await db.product.create({
      data: {
        code: 'MP-10009',
        codeKey: 'mp-10009',
        name: 'Old Mix',
        nameKey: 'old mix',
        type: 'MIX',
        unitId: liters.id,
        subProducts: {
          create: [
            {
              seq: 0,
              code: 'MP-10009',
              codeKey: 'mp-10009',
              name: 'Old Mix',
              actualPrice: '560',
              salesPrice: '700',
            },
          ],
        },
      },
      include: { subProducts: true },
    });
    const userId = (await db.user.findFirstOrThrow({ where: { usernameKey: 'stock' } })).id;
    await db.$transaction((tx) =>
      moveStock(tx, {
        subProductId: old.subProducts[0]!.id,
        locationId: shop.ids.shop!,
        qty: '2',
        type: 'MP_IN',
        unitCost: '560',
        docId: old.id,
        docNo: 'old',
        userId,
      }),
    );
    const r = await db.$transaction((tx) => joinOldMixPaint(tx, userId));
    expect(r).toEqual({ moved: 1, liters: '2.000' });
    const status = (await shop.stock.get('/api/mix-paint')).body;
    // 4 L at Rs 500 and 2 L at Rs 560 average Rs 520; the higher old price per liter stays.
    expect(status).toMatchObject({ litersHere: '6.000', pricePerLiter: '700.00' });
    expect((await shop.sa.get('/api/mix-paint')).body.averageCost).toBe('520.00');
    expect((await db.product.findUniqueOrThrow({ where: { id: old.id } })).active).toBe(false);
    expect(await db.$transaction((tx) => joinOldMixPaint(tx, userId))).toEqual({
      moved: 0,
      liters: '0.000',
    });
  });
});

describe('two cashiers at once', () => {
  it("can't sell the last can twice", async () => {
    const reason = await valueId(shop.admin, 'reasons', 'Damaged');
    await shop.admin.post('/api/adjustments', {
      lines: [{ subProductId: brush, qty: '-9', reasonId: reason }],
    });
    const bill = { lines: [{ kind: 'BATCH', subProductId: brush, qty: '1' }] };
    const [a, b] = await Promise.all([
      shop.cashier.post('/api/sales', bill),
      shop.cashier2.post('/api/sales', bill),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 422]);
    expect(await stockOf(brush)).toEqual({});
  });
});

describe('quotations', () => {
  it('F4 issues a quotation with no stock change and a validity date', async () => {
    const q = await shop.cashier.post('/api/sales', {
      kind: 'QUOTATION',
      lines: mockupLines(),
      customerName: 'Kamal',
    });
    expect(q.status).toBe(200);
    expect(q.body.no).toBe('QT-000001');
    expect(q.body.validUntil).toBeTruthy();
    expect(await stockOf(thinner)).toEqual({ Shop: '10.000' });
  });

  it('converting re-checks stock and holds the quoted price until the validity date', async () => {
    const q = await shop.cashier.post('/api/sales', {
      kind: 'QUOTATION',
      lines: [{ kind: 'BATCH', subProductId: thinner, qty: '2' }],
    });
    expect(q.body.netTotal).toBe('4900.00');
    await shop.admin.post(`/api/products/${cat.thinner}/prices`, {
      rPrice: '2800',
      salesDiscount: { type: 'AMOUNT', value: '150' },
      wPrice: '2500',
    });
    const inv = await shop.cashier.post(`/api/sales/${q.body.id}/convert`, { cashGiven: '5000' });
    expect(inv.status).toBe(200);
    expect(inv.body).toMatchObject({ no: 'INV-000001', netTotal: '4900.00', change: '100.00' });
    expect(await stockOf(thinner)).toEqual({ Shop: '8.000' });
    const again = await shop.cashier.post(`/api/sales/${q.body.id}/convert`, {});
    expect(again.status).toBe(409);
    const list = (await shop.cashier.get('/api/sales?kind=QUOTATION')).body.items;
    expect(list[0].convertedTo).toBe('INV-000001');
  });
});

describe('hold and recall', () => {
  it('F7 parks a bill without reserving stock and F8 brings it back', async () => {
    const held = await shop.cashier.post('/api/sales/hold', {
      lines: mockupLines(),
      customerName: 'Nimal',
    });
    expect(held.status).toBe(200);
    expect(await stockOf(thinner)).toEqual({ Shop: '10.000' });
    const list = (await shop.cashier2.get('/api/sales/held')).body.items;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ customerName: 'Nimal', netTotal: '6325.00' });
    // Liters of mix paint come back as the one MP stock.
    expect(list[0].lines[1]).toEqual({
      kind: 'LOOSE',
      productId: (await shop.cashier.get('/api/mix-paint')).body.product.id,
      liters: '1.500',
      pricePerLiter: null,
    });
    const paid = await shop.cashier.post('/api/sales', {
      lines: list[0].lines,
      heldSaleId: list[0].id,
      cashGiven: '6325',
    });
    expect(paid.status).toBe(200);
    expect((await shop.cashier.get('/api/sales/held')).body.items).toEqual([]);
  });
});

describe('nothing rung up disappears', () => {
  const brushLine = () => [{ kind: 'BATCH', subProductId: brush, qty: '2' }];
  const logOf = async (action: string, entityId: string) =>
    (await shop.sa.get(`/api/audit-log?action=${action}&entityId=${entityId}`)).body.items;

  it('a held bill is deleted only with a reason, and stays in history stamped DELETED', async () => {
    const held = await shop.cashier.post('/api/sales/hold', {
      lines: brushLine(),
      customerName: 'Kamal',
    });
    expect(await logOf('sale.hold', held.body.id)).toHaveLength(1);
    const noReason = await shop.cashier.post(`/api/sales/held/${held.body.id}/delete`, {
      reason: ' ',
    });
    expect(noReason.status).toBe(400);
    expect(noReason.body.error.field).toBe('reason');
    const r = await shop.cashier.post(`/api/sales/held/${held.body.id}/delete`, {
      reason: 'Customer left',
    });
    expect(r.status).toBe(200);
    expect((await shop.cashier.get('/api/sales/held')).body.items).toEqual([]);
    // Not in the normal history, but in the Deleted view with who, when and why.
    expect((await shop.cashier.get('/api/sales')).body.items).toEqual([]);
    const deleted = (await shop.cashier.get('/api/sales?status=DELETED')).body.items;
    expect(deleted).toEqual([
      expect.objectContaining({
        id: held.body.id,
        netTotal: '900.00',
        customerName: 'Kamal',
        deleted: expect.objectContaining({ by: 'Cashier', reason: 'Customer left' }),
      }),
    ]);
    const detail = (await shop.cashier.get(`/api/sales/${held.body.id}`)).body;
    expect(detail.lines).toHaveLength(1);
    expect((await logOf('sale.delete_held', held.body.id))[0].before.lines).toEqual([
      expect.objectContaining({ name: 'Brush 2 inch', qty: '2.000', amount: '900.00' }),
    ]);
  });

  it('lines taken off a bill before payment are logged and counted for the owner', async () => {
    const bad = await shop.cashier.post('/api/sales/removed-lines', { why: 'removed', lines: [] });
    expect(bad.status).toBe(400);
    const r = await shop.cashier.post('/api/sales/removed-lines', {
      why: 'removed',
      lines: [{ code: '10005-01', name: 'Brush 2 inch', qty: '3.000', amount: '1350.00' }],
    });
    expect(r.status).toBe(200);
    const log = (await shop.sa.get('/api/audit-log?action=bill.lines_removed')).body.items;
    expect(log[0]).toMatchObject({ note: 'Line removed before payment' });
    const watch = (await shop.sa.get('/api/dashboard?range=today')).body.watch;
    expect(watch.removedLines).toEqual({ count: 1, total: '1350.00' });
  });

  it('holding again and paying a recalled bill keep what it had in the log', async () => {
    const first = await shop.cashier.post('/api/sales/hold', { lines: mockupLines() });
    // Recalled, a line taken off, held again: the log keeps the three original lines.
    const again = await shop.cashier.post('/api/sales/hold', {
      lines: mockupLines().slice(0, 2),
      heldSaleId: first.body.id,
    });
    const log = await logOf('sale.hold_again', again.body.id);
    expect(log[0].before.lines).toHaveLength(3);
    expect(log[0].after.lines).toHaveLength(2);
    // Paid with one line: the bill's log still shows the two it was held with.
    const paid = await shop.cashier.post('/api/sales', {
      lines: mockupLines().slice(0, 1),
      heldSaleId: again.body.id,
    });
    expect(paid.status).toBe(200);
    expect((await logOf('sale.complete', paid.body.id))[0].before.held.lines).toHaveLength(2);
  });

  it('a quotation is deleted with a reason, keeps its number, and can no longer be converted', async () => {
    const q = await shop.cashier.post('/api/sales', { kind: 'QUOTATION', lines: brushLine() });
    expect(q.status).toBe(200);
    expect((await shop.cashier.post(`/api/sales/${q.body.id}/delete-quotation`, {})).status).toBe(
      400,
    );
    const r = await shop.cashier.post(`/api/sales/${q.body.id}/delete-quotation`, {
      reason: 'Wrong prices quoted',
    });
    expect(r.status).toBe(200);
    expect((await shop.cashier.get('/api/sales?kind=QUOTATION')).body.items).toEqual([]);
    const deleted = (await shop.cashier.get('/api/sales?status=DELETED')).body.items;
    expect(deleted[0]).toMatchObject({ no: q.body.no, deleted: { reason: 'Wrong prices quoted' } });
    const conv = await shop.cashier.post(`/api/sales/${q.body.id}/convert`, {});
    expect(conv.status).not.toBe(200);
    // Nor reprinted to hand out again.
    expect((await shop.cashier.post(`/api/sales/${q.body.id}/reprint`)).status).toBe(409);
    // A quotation that already became an invoice stays.
    const q2 = await shop.cashier.post('/api/sales', { kind: 'QUOTATION', lines: brushLine() });
    expect((await shop.cashier.post(`/api/sales/${q2.body.id}/convert`, {})).status).toBe(200);
    expect(
      (await shop.cashier.post(`/api/sales/${q2.body.id}/delete-quotation`, { reason: 'Oops' }))
        .status,
    ).toBe(409);
    // The owner sees all of it on the dashboard.
    const held = await shop.cashier.post('/api/sales/hold', { lines: brushLine() });
    await shop.cashier.post(`/api/sales/held/${held.body.id}/delete`, { reason: 'Mistake' });
    const watch = (await shop.sa.get('/api/dashboard?range=today')).body.watch;
    expect(watch.deletedQuotations).toEqual({ count: 1, total: '900.00' });
    expect(watch.deletedHeld).toEqual({ count: 1, total: '900.00' });
  });
});

describe('void and reprint', () => {
  it('void needs a reason and an Admin PIN, stays visible stamped VOID and returns the stock', async () => {
    const sale = await shop.cashier.post('/api/sales', { lines: mockupLines() });
    const reason = await valueId(shop.cashier, 'reasons', 'Wrong entry');
    const noPin = await shop.cashier.post(`/api/sales/${sale.body.id}/void`, { reasonId: reason });
    expect(noPin.body.error.code).toBe('APPROVAL_REQUIRED');
    const ok = await shop.cashier.post(`/api/sales/${sale.body.id}/void`, {
      reasonId: reason,
      approval: { pin: PINS.admin },
    });
    expect(ok.status).toBe(200);
    const detail = (await shop.cashier.get(`/api/sales/${sale.body.id}`)).body;
    expect(detail.status).toBe('VOID');
    expect(detail.void).toMatchObject({ by: 'Cashier', approver: 'Admin', reason: 'Wrong entry' });
    expect(await stockOf(thinner)).toEqual({ Shop: '10.000' });
    expect(
      (
        await shop.cashier.post(`/api/sales/${sale.body.id}/void`, {
          reasonId: reason,
          approval: { pin: PINS.admin },
        })
      ).status,
    ).toBe(409);
  });

  it('only today’s bills can be voided', async () => {
    const sale = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '1' }],
    });
    await app.deps.db.sale.update({
      where: { id: sale.body.id },
      data: { completedAt: new Date(Date.now() - 2 * 86_400_000) },
    });
    const reason = await valueId(shop.cashier, 'reasons', 'Wrong entry');
    const r = await shop.admin.post(`/api/sales/${sale.body.id}/void`, { reasonId: reason });
    expect(r.status).toBe(409);
  });

  it('reprints are numbered from #2 and logged', async () => {
    const sale = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '1' }],
    });
    expect((await shop.cashier.post(`/api/sales/${sale.body.id}/reprint`)).body.copyNo).toBe(2);
    expect((await shop.cashier.post(`/api/sales/${sale.body.id}/reprint`)).body.copyNo).toBe(3);
    const detail = (await shop.cashier.get(`/api/sales/${sale.body.id}`)).body;
    expect(detail.reprints.map((r: { copyNo: number }) => r.copyNo)).toEqual([2, 3]);
    const log = (await shop.sa.get(`/api/audit-log?action=sale.reprint&entityId=${sale.body.id}`))
      .body;
    expect(log.total).toBe(2);
  });
});

describe('bill history', () => {
  it('finds bills by any part of the number, customer and amount', async () => {
    await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '1' }],
      customerName: 'Ruwan',
    });
    await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '2' }],
    });
    const byNo = (await shop.cashier.get('/api/sales?q=0002')).body.items;
    expect(byNo.map((s: { no: string }) => s.no)).toEqual(['INV-000002']);
    const byCustomer = (await shop.cashier.get('/api/sales?customer=ruw')).body.items;
    expect(byCustomer.map((s: { no: string }) => s.no)).toEqual(['INV-000001']);
    const byAmount = (await shop.cashier.get('/api/sales?amount=900')).body.items;
    expect(byAmount.map((s: { no: string }) => s.no)).toEqual(['INV-000002']);
    const customers = (await shop.cashier.get('/api/billing/customers?q=ru')).body.items;
    expect(customers.map((c: { name: string }) => c.name)).toEqual(['Ruwan']);
  });
});

describe('dashboard', () => {
  it('charts paid bills only, keeps profit for the Super Admin and hides it from others', async () => {
    const sale = await shop.cashier.post('/api/sales', { lines: mockupLines(), cashGiven: '7000' });
    expect(sale.status).toBe(200);
    // A quotation is not a sale.
    await shop.cashier.post('/api/sales', {
      kind: 'QUOTATION',
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '1' }],
    });
    const d = (await shop.sa.get('/api/dashboard?range=7d')).body;
    expect(d.totals.current).toMatchObject({ sales: '6325.00', bills: 1, averageBill: '6325.00' });
    expect(d.totals.current.profit).toBeDefined();
    expect(d.daily).toHaveLength(7);
    expect(d.daily.at(-1)).toMatchObject({ date: d.today, sales: '6325.00', bills: 1 });
    expect(d.topProducts[0]).toMatchObject({ name: 'Thinner 4L', sales: '4900.00' });
    expect(d.counters).toBeUndefined();
    expect(d.cashiers).toEqual([expect.objectContaining({ name: 'Cashier', sales: '6325.00' })]);
    expect(d.hourly.reduce((n: number, h: { bills: number }) => n + h.bills, 0)).toBe(1);

    const forAdmin = (await shop.admin.get('/api/dashboard?range=today')).body;
    expect(forAdmin.totals.current.profit).toBeUndefined();
    expect(forAdmin.daily[0].profit).toBeUndefined();
    expect((await shop.cashier.get('/api/dashboard')).status).toBe(403);
  });
});

describe('renaming a product', () => {
  it('old bills show the new code and name, and the Super Admin sees what changed', async () => {
    const sale = await shop.cashier.post('/api/sales', { lines: mockupLines(), cashGiven: '7000' });
    expect(sale.status).toBe(200);
    const p = (await shop.stock.get(`/api/products/${cat.thinner}`)).body.product;
    const body = {
      name: 'Thinner Extra 4L',
      code: '30001',
      unitId: p.unit.id,
      packSize: p.packSize,
      categoryId: p.category?.id,
      brandId: p.brand?.id,
      confirmCodeChange: true,
    };
    expect((await shop.stock.put(`/api/products/${cat.thinner}`, body)).status).toBe(200);
    const bill = (await shop.cashier.get(`/api/sales/${sale.body.id}`)).body;
    const line = bill.lines.find((l: { subProductId: string }) => l.subProductId === thinner);
    expect(line).toMatchObject({ code: '30001-01', name: 'Thinner Extra 4L' });
    // Totals never change.
    expect(bill.netTotal).toBe('6325.00');

    const history = await shop.sa.get(`/api/products/${cat.thinner}/renames`);
    expect(history.status).toBe(200);
    expect(history.body.items[0].changes).toEqual(
      expect.arrayContaining([
        { field: 'code', from: p.code, to: '30001' },
        { field: 'name', from: p.name, to: 'Thinner Extra 4L' },
      ]),
    );
    expect(history.body.items[0].note).toMatch(/1 line on old bills/);
    expect((await shop.admin.get(`/api/products/${cat.thinner}/renames`)).status).toBe(403);
  });
});

describe('returns', () => {
  it('refunds what was paid after the line discount and restocks the same batch', async () => {
    const sale = await shop.cashier.post('/api/sales', { lines: mockupLines(), cashGiven: '7000' });
    const detail = (await shop.cashier.get(`/api/sales/${sale.body.id}`)).body;
    const reason = await valueId(shop.cashier, 'reasons', 'Customer changed mind');
    const r = await shop.cashier.post('/api/returns', {
      saleId: sale.body.id,
      lines: [
        { saleLineId: detail.lines[0].id, qty: '1', reasonId: reason, disposition: 'RESTOCK' },
      ],
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ no: 'SR-000001', refundTotal: '2450.00' });
    expect(await stockOf(thinner)).toEqual({ Shop: '9.000' });
    const after = (await shop.cashier.get(`/api/sales/${sale.body.id}`)).body;
    expect(after.lines[0]).toMatchObject({ returnedQty: '1.000', returnableQty: '1.000' });
    expect(after.refundedTotal).toBe('2450.00');
    const over = await shop.cashier.post('/api/returns', {
      saleId: sale.body.id,
      lines: [
        { saleLineId: detail.lines[0].id, qty: '2', reasonId: reason, disposition: 'RESTOCK' },
      ],
    });
    expect(over.status).toBe(400);
    expect(over.body.error.message).toMatch(/Only 1 can be returned/);
  });

  it('damaged units go to the Damaged location; loose paint cannot be returned', async () => {
    const sale = await shop.cashier.post('/api/sales', { lines: mockupLines(), cashGiven: '7000' });
    const detail = (await shop.cashier.get(`/api/sales/${sale.body.id}`)).body;
    const reason = await valueId(shop.cashier, 'reasons', 'Damaged');
    const dmg = await shop.cashier.post('/api/returns', {
      saleId: sale.body.id,
      lines: [
        { saleLineId: detail.lines[2].id, qty: '1', reasonId: reason, disposition: 'DAMAGED' },
      ],
    });
    expect(dmg.status).toBe(200);
    expect(await stockOf(brush)).toEqual({ Shop: '9.000', Damaged: '1.000' });
    const loose = await shop.cashier.post('/api/returns', {
      saleId: sale.body.id,
      lines: [
        { saleLineId: detail.lines[1].id, qty: '1', reasonId: reason, disposition: 'RESTOCK' },
      ],
    });
    expect(loose.status).toBe(400);
    expect(loose.body.error.message).toMatch(/Loose/);
  });

  it('a hidden zero-stock sub-product reappears when its units come back', async () => {
    const sale = await shop.cashier.post('/api/sales', {
      lines: [{ kind: 'BATCH', subProductId: brush, qty: '10' }],
    });
    expect((await subProducts(shop, cat.brush))[0]!.hidden).toBe(true);
    const detail = (await shop.cashier.get(`/api/sales/${sale.body.id}`)).body;
    const reason = await valueId(shop.cashier, 'reasons', 'Wrong item');
    await shop.cashier.post('/api/returns', {
      saleId: sale.body.id,
      lines: [
        { saleLineId: detail.lines[0].id, qty: '2', reasonId: reason, disposition: 'RESTOCK' },
      ],
    });
    expect((await subProducts(shop, cat.brush))[0]!.hidden).toBe(false);
  });

  it('old-system bills without an invoice are Admin only', async () => {
    const reason = await valueId(shop.cashier, 'reasons', 'Damaged');
    const body = {
      oldBillRef: 'OLD-4471',
      lines: [
        { subProductId: brush, qty: '1', refund: '400', reasonId: reason, disposition: 'RESTOCK' },
      ],
    };
    expect((await shop.cashier.post('/api/returns', body)).body.error.code).toBe(
      'APPROVAL_REQUIRED',
    );
    const ok = await shop.cashier.post('/api/returns', { ...body, approval: { pin: PINS.admin } });
    expect(ok.body.refundTotal).toBe('400.00');
    expect(await stockOf(brush)).toEqual({ Shop: '11.000' });
  });
});

describe('day end', () => {
  it("shows the day's sales less refunds; there is no cash float, cash count or drawer", async () => {
    const sale = await shop.cashier.post('/api/sales', { lines: mockupLines(), cashGiven: '7000' });
    const detail = (await shop.cashier.get(`/api/sales/${sale.body.id}`)).body;
    const ret = await valueId(shop.cashier, 'reasons', 'Customer changed mind');
    await shop.cashier.post('/api/returns', {
      saleId: sale.body.id,
      lines: [{ saleLineId: detail.lines[2].id, qty: '1', reasonId: ret, disposition: 'RESTOCK' }],
    });
    const current = (await shop.cashier.get('/api/shifts/current')).body.shift;
    expect(current).toMatchObject({
      status: 'OPEN',
      billCount: 1,
      cashSales: '6325.00',
      cashRefunds: '450.00',
      net: '5875.00',
    });
    expect(current).not.toHaveProperty('openingFloat');
    expect(current.no).toMatch(/^DE-\d{8}$/);
    // Cash in and out of a drawer is gone too.
    expect((await shop.cashier.post('/api/shifts/current/cash', { kind: 'OUT' })).status).toBe(404);
  });

  it("one day for the shop; a cashier sees the totals and their own line, Admins see everyone's", async () => {
    for (const c of [shop.cashier, shop.cashier2])
      await c.post('/api/sales', { lines: [{ kind: 'BATCH', subProductId: brush, qty: '1' }] });
    const forCashier = (await shop.cashier.get('/api/shifts')).body.items;
    expect(forCashier).toHaveLength(1);
    expect(forCashier[0]).toMatchObject({ billCount: 2, counter: null });
    expect(forCashier[0].byUser.map((u: { name: string }) => u.name)).toEqual(['Cashier']);
    const forAdmin = (await shop.admin.get('/api/shifts')).body.items;
    expect(forAdmin[0].byUser.map((u: { name: string }) => u.name).sort()).toEqual([
      'Cashier',
      'Cashier2',
    ]);
  });
});

describe('billing lookup', () => {
  it('returns in-stock batches oldest first with the discount cap but no cost', async () => {
    await postGrn(shop, cat.supplierB, [{ productId: cat.thinner, value: '2700', qty: '3' }]);
    const items = (await shop.cashier.get('/api/billing/items?q=thinner')).body.items;
    const t = items.find((i: { name: string }) => i.name === 'Thinner 4L');
    expect(
      t.batches.map((b: { code: string; maxDiscount: string }) => [b.code, b.maxDiscount]),
    ).toEqual([
      ['10001-01', '260.00'],
      ['10001-02', '0.00'],
    ]);
    expect(t.batches[0].costPrice).toBeUndefined();
    expect(t.stockHere).toBe('13.000');
    // A can with liters per can sells in part; it is not mix paint itself.
    const emulsion = (await shop.cashier.get('/api/billing/items?q=emulsion')).body.items.find(
      (i: { code: string }) => i.code === '10002',
    );
    expect(emulsion).toMatchObject({ packSize: '4.000', mix: null });
    // The one mix paint stock is found by MP and sells by the liter.
    const mp = (await shop.cashier.get('/api/billing/items?q=MP')).body.items.find(
      (i: { code: string }) => i.code === 'MP',
    );
    expect(mp).toMatchObject({ name: 'Mix Paint', unit: { name: 'L' }, stockHere: '4.000' });
    expect(mp.mix).toMatchObject({ code: 'MP', litersHere: '4.000', pricePerLiter: '650.00' });
    const bySub = (await shop.cashier.get('/api/billing/items?q=10001-02')).body.items[0];
    expect(bySub.matchedSubProductId).toBe(t.batches[1].id);
  });
});

describe('sync outbox', () => {
  it('captures the bill, its lines and the stock moves in the same transaction', async () => {
    await shop.cashier.post('/api/sales', { lines: mockupLines() });
    const tables = await app.deps.db.syncOutbox.groupBy({ by: ['tableName'], _count: true });
    const names = tables.map((t) => t.tableName);
    expect(names).toEqual(
      expect.arrayContaining([
        'sales',
        'sale_lines',
        'stock_movements',
        'stock_balances',
        'audit_logs',
      ]),
    );
    expect(names).not.toContain('sessions');
  });
});
