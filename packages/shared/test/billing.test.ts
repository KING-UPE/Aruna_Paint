import { describe, expect, it } from 'vitest';
import {
  allocateFifo,
  canShareToMl,
  isPartCanLine,
  mlToCanShare,
  partCanUnitPrice,
  sellsPartCans,
  computeChange,
  DomainError,
  lineAmounts,
  needsPricePopup,
  parseDiscountText,
  parseQtyInput,
  priceLine,
  returnRefund,
  saleTotals,
} from '../src';

describe('qty box', () => {
  const can4 = { packSize: '4', unitAllowsDecimal: false };
  const can1 = { packSize: '1', unitAllowsDecimal: false };
  it('a whole number sells whole cans', () => {
    expect(parseQtyInput('1', can4)).toEqual({ kind: 'UNITS', qty: '1.000' });
    expect(parseQtyInput('3', can4)).toEqual({ kind: 'UNITS', qty: '3.000' });
  });
  it('a decimal is part of a can, with its ml', () => {
    // "0.5 of a 1L can = 500 ml; 0.5 of a 4L can = 2000 ml"
    expect(parseQtyInput('0.5', can1)).toEqual({
      kind: 'PART',
      whole: '0.000',
      part: '0.500',
      qty: '0.500',
      ml: '500',
    });
    expect(parseQtyInput('0.5', can4)).toMatchObject({ kind: 'PART', part: '0.500', ml: '2000' });
    expect(parseQtyInput('1.5', can4)).toMatchObject({
      kind: 'PART',
      whole: '1.000',
      part: '0.500',
      qty: '1.500',
      ml: '2000',
    });
  });
  it('liters or ml are that much of the can', () => {
    expect(parseQtyInput('500ml', can1)).toMatchObject({ kind: 'PART', qty: '0.500' });
    expect(parseQtyInput('2000 ML', can4)).toMatchObject({ kind: 'PART', qty: '0.500' });
    expect(parseQtyInput('1L', can4)).toMatchObject({ kind: 'PART', qty: '0.250', ml: '1000' });
    expect(parseQtyInput('4L', can4)).toEqual({ kind: 'UNITS', qty: '1.000' });
    expect(parseQtyInput('6L', can4)).toMatchObject({
      kind: 'PART',
      whole: '1.000',
      part: '0.500',
    });
  });
  it('the mix paint (MP) stock sells liters or ml', () => {
    const mp = { mix: true, unitAllowsDecimal: true };
    expect(parseQtyInput('1.5', mp)).toEqual({ kind: 'LOOSE', liters: '1.500', display: '1.5 L' });
    expect(parseQtyInput('1.5L', mp)).toMatchObject({ kind: 'LOOSE', liters: '1.500' });
    expect(parseQtyInput('750ml', mp)).toMatchObject({ kind: 'LOOSE', liters: '0.750' });
  });
  it('pieces must be whole', () => {
    const brush = { unitAllowsDecimal: false };
    expect(() => parseQtyInput('1.5', brush)).toThrow(DomainError);
    expect(() => parseQtyInput('1L', brush)).toThrow(/not sold loose/);
    expect(parseQtyInput('3', brush)).toEqual({ kind: 'UNITS', qty: '3.000' });
  });
  it('L and kg take decimals', () => {
    const thinner = { unitAllowsDecimal: true, packSize: '1' };
    expect(parseQtyInput('2.25', thinner)).toEqual({ kind: 'UNITS', qty: '2.250' });
    expect(parseQtyInput('2.25L', thinner)).toEqual({ kind: 'UNITS', qty: '2.250' });
  });
  it('rejects zero, too little and junk', () => {
    expect(() => parseQtyInput('0', can4)).toThrow();
    expect(() => parseQtyInput('abc', can4)).toThrow();
    expect(() => parseQtyInput('1ml', can4)).toThrow(/smallest part of this can is 4 ml/);
    expect(() => parseQtyInput('0.0005', can4)).toThrow(/3 decimals/);
  });
});

describe('part of a can (loose sale)', () => {
  it('is the can price plus 20%: half of a Rs 1,000 can is Rs 600.00', () => {
    // "Rs. 500 + ((Rs. 500 / 100) * 20) = Rs. 600.00"
    const unit = partCanUnitPrice('1000');
    expect(unit.toFixed(2)).toBe('1200.00');
    expect(lineAmounts(unit, 0, '0.5').amount.toFixed(2)).toBe('600.00');
    expect(lineAmounts(partCanUnitPrice('4600'), 0, '0.25').amount.toFixed(2)).toBe('1380.00');
  });
  it("takes the shop's own charge", () => {
    expect(partCanUnitPrice('1000', 10).toFixed(2)).toBe('1100.00');
    expect(partCanUnitPrice('1000', 0).toFixed(2)).toBe('1000.00');
  });
  it('turns ml into a share of the can and back', () => {
    expect(mlToCanShare('500', '1').toFixed(3)).toBe('0.500');
    expect(mlToCanShare('2000', '4').toFixed(3)).toBe('0.500');
    expect(mlToCanShare('250', '4').toFixed(3)).toBe('0.063');
    expect(canShareToMl('0.063', '4').toString()).toBe('252');
    expect(canShareToMl('0.5', '4').toString()).toBe('2000');
  });
  it('only cans with liters per can sell in part, and only a part is a part line', () => {
    expect(sellsPartCans({ unitAllowsDecimal: false, packSize: '4' })).toBe(true);
    expect(sellsPartCans({ unitAllowsDecimal: false, packSize: null })).toBe(false);
    expect(sellsPartCans({ unitAllowsDecimal: true, packSize: '1' })).toBe(false);
    expect(isPartCanLine({ unitAllowsDecimal: false, packSize: '4' }, '0.5')).toBe(true);
    expect(isPartCanLine({ unitAllowsDecimal: false, packSize: '4' }, '1')).toBe(false);
  });
});

describe('discount box', () => {
  it('50 is rupees and 5% is percent', () => {
    expect(parseDiscountText('50')).toEqual({ type: 'AMOUNT', value: '50' });
    expect(parseDiscountText('5%')).toEqual({ type: 'PERCENT', value: '5' });
    expect(parseDiscountText('')).toEqual({ type: 'AMOUNT', value: '0' });
    expect(parseDiscountText('abc')).toBeNull();
  });
});

describe('line pricing', () => {
  const batch = {
    rPrice: '2000',
    wPrice: '1600',
    cost: '1800',
    purchaseDiscount: '200',
    salesDiscount: '100',
  };
  it('pre-fills the sales discount set at purchase', () => {
    const p = priceLine(batch, { wholesale: false });
    expect(p.discountPerUnit.toFixed(2)).toBe('100.00');
    expect(p.netUnitPrice.toFixed(2)).toBe('1900.00');
  });
  it('allows up to the purchase discount', () => {
    expect(
      priceLine(batch, {
        wholesale: false,
        discount: { type: 'AMOUNT', value: '200' },
      }).netUnitPrice.toFixed(2),
    ).toBe('1800.00');
    expect(
      priceLine(batch, {
        wholesale: false,
        discount: { type: 'PERCENT', value: '10' },
      }).discountPerUnit.toFixed(2),
    ).toBe('200.00');
  });
  it('blocks a discount above the purchase discount', () => {
    expect(() =>
      priceLine(batch, { wholesale: false, discount: { type: 'AMOUNT', value: '201' } }),
    ).toThrow(/most this item/);
  });
  it('blocks selling below cost', () => {
    const tight = { ...batch, purchaseDiscount: '300' };
    expect(() =>
      priceLine(tight, { wholesale: false, discount: { type: 'AMOUNT', value: '250' } }),
    ).toThrow(/below cost/);
  });
  it('wholesale takes the W-price with no extra discount', () => {
    const p = priceLine(batch, { wholesale: true, discount: { type: 'AMOUNT', value: '50' } });
    expect(p.unitPrice.toFixed(2)).toBe('1600.00');
    expect(p.discountPerUnit.toFixed(2)).toBe('0.00');
  });
});

describe('bill totals (plan billing mock-up)', () => {
  // Thinner 4L 2 × 2,600 less 150 each; Emulsion loose 1.5 L × 650; Brush 1 × 450.
  const lines = [
    { qty: '2', unitPrice: '2600', discountPerUnit: '150' },
    { qty: '1.5', unitPrice: '650', discountPerUnit: '0' },
    { qty: '1', unitPrice: '450', discountPerUnit: '0' },
  ];
  it('shows net items, net quantity, gross, discount and net total', () => {
    const t = saleTotals(lines);
    expect(t.netItems).toBe(3);
    expect(t.netQty.toFixed(1)).toBe('4.5');
    expect(t.gross.toFixed(2)).toBe('6625.00');
    expect(t.discount.toFixed(2)).toBe('300.00');
    expect(t.netTotal.toFixed(2)).toBe('6325.00');
  });
  it('line amount for the thinner is 4,900', () => {
    expect(lineAmounts('2600', '150', '2').amount.toFixed(2)).toBe('4900.00');
  });
  it('loose line 1.5 L × Rs 650 = Rs 975', () => {
    expect(lineAmounts('650', '0', '1.5').amount.toFixed(2)).toBe('975.00');
  });
});

describe('cash payment', () => {
  it('an empty amount means exact cash', () => {
    const c = computeChange('6325', '');
    expect(c.cashGiven.toFixed(2)).toBe('6325.00');
    expect(c.change.toFixed(2)).toBe('0.00');
  });
  it('shows the change', () => {
    expect(computeChange('6325', '7000').change.toFixed(2)).toBe('675.00');
  });
  it('the cash given must cover the net total', () => {
    expect(() => computeChange('6325', '6000')).toThrow(/must cover/);
  });
});

describe('batches', () => {
  const batches = [
    {
      id: 'b2',
      code: '10001-02',
      available: '3',
      firstReceivedAt: '2026-09-01',
      rPrice: '2600',
      wPrice: '2450',
      salesPrice: '2450',
    },
    {
      id: 'b1',
      code: '10001-01',
      available: '2',
      firstReceivedAt: '2026-08-01',
      rPrice: '2400',
      wPrice: '2300',
      salesPrice: '2300',
    },
    {
      id: 'b4',
      code: '10001-04',
      available: '0',
      firstReceivedAt: '2026-07-01',
      rPrice: '2600',
      wPrice: '2450',
      salesPrice: '2450',
    },
  ];
  it('opens the pop-up only for two or more in-stock prices', () => {
    expect(needsPricePopup(batches, false)).toBe(true);
    expect(needsPricePopup([batches[0]!, batches[2]!], false)).toBe(false);
    const samePrice = [
      batches[0]!,
      { ...batches[1]!, rPrice: '2600', salesPrice: '2450', wPrice: '2450' },
    ];
    expect(needsPricePopup(samePrice, false)).toBe(false);
  });
  it('fills from the oldest batch, then the next, each at its own price', () => {
    // "2 from 10001-01 at Rs 2,300 and 3 from 10001-02 at Rs 2,450"
    const a = allocateFifo(batches, '5');
    expect(a.map((x) => [x.batchId, x.qty.toFixed(0)])).toEqual([
      ['b1', '2'],
      ['b2', '3'],
    ]);
  });
  it('typing a sub code starts from that batch', () => {
    const a = allocateFifo(batches, '4', 'b2');
    expect(a.map((x) => [x.batchId, x.qty.toFixed(0)])).toEqual([
      ['b2', '3'],
      ['b1', '1'],
    ]);
  });
  it('refuses more than the stock here', () => {
    expect(() => allocateFifo(batches, '6')).toThrow(/Only 5 in stock/);
  });
  it('full cans skip an open one, and a part pours from the open can first', () => {
    // b1 is the older batch; its last can is open.
    const open = [
      { ...batches[1]!, available: '1.5' },
      { ...batches[0]!, available: '3' },
    ];
    expect(
      allocateFifo(open, '2', undefined, 'whole').map((x) => [x.batchId, x.qty.toFixed(3)]),
    ).toEqual([
      ['b1', '1.000'],
      ['b2', '1.000'],
    ]);
    expect(() => allocateFifo(open, '5', undefined, 'whole')).toThrow(
      /Only 4 full in stock here, and 0.5 of an open one/,
    );
    // The open can is in the newer batch (b2): it pours before a new can of b1 is opened.
    const pour = [
      { ...batches[1]!, available: '2' },
      { ...batches[0]!, available: '2.3' },
    ];
    expect(
      allocateFifo(pour, '0.5', undefined, 'part').map((x) => [x.batchId, x.qty.toFixed(3)]),
    ).toEqual([['b2', '0.500']]);
  });
});

describe('returns', () => {
  const line = { soldQty: '3', returnedQty: '0', amount: '1000', refundedAmount: '0' };
  it('refunds what the customer paid for those units', () => {
    expect(returnRefund(line, '1').toFixed(2)).toBe('333.33');
  });
  it('the last units take what is left, so totals never drift', () => {
    expect(
      returnRefund({ ...line, returnedQty: '1', refundedAmount: '333.33' }, '2').toFixed(2),
    ).toBe('666.67');
  });
  it('allows up to sold minus already returned', () => {
    expect(() =>
      returnRefund({ ...line, returnedQty: '2', refundedAmount: '666.66' }, '2'),
    ).toThrow(/Only 1 can be returned/);
  });
});
