import { D, formatDateTime, formatMoney, formatQty } from '@aruna/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRightLeft } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { useAuth } from '@/auth/AuthProvider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader, CardTitle } from '@/components/ui/card';
import { Combobox } from '@/components/ui/combobox';
import { Field } from '@/components/ui/field';
import { Input, Select } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/misc';
import { api, errorMessage, qs } from '@/lib/api';
import type { Page, ProductDetail, StockListItem } from '@/lib/types';

interface Transfer {
  id: string;
  no: string;
  at: string;
  source: { code: string; name: string };
  mix: { code: string; name: string };
  cans: number;
  liters: string;
  oldPricePerLiter: string;
  newPricePerLiter: string;
  fromCounter: boolean;
  by: string;
  approvedBy: string | null;
  costPerLiter?: string;
  newAverageCost?: string;
}

interface MixStatus {
  product: { id: string; code: string; name: string } | null;
  subProductId: string | null;
  litersHere: string;
  litersTotal: string;
  pricePerLiter: string;
  averageCost?: string;
}

/**
 * The one mix paint stock (the shop's request): any can moved in loses its brand and colour and
 * adds its liters to "MP", counted only in liters (three 4 L cans make 12 L). Billing sells MP by
 * liters or ml from that pool.
 */
export function MixPaintPage() {
  const { can } = useAuth();
  const qc = useQueryClient();

  const status = useQuery({
    queryKey: ['mix', 'status'],
    queryFn: () => api.get<MixStatus>('/api/mix-paint'),
  });
  const transfers = useQuery({
    queryKey: ['mix', 'transfers'],
    queryFn: () => api.get<{ items: Transfer[] }>('/api/mix-paint/transfers'),
  });

  const [paint, setPaint] = useState<StockListItem | null>(null);
  const detail = useQuery({
    queryKey: ['product', paint?.id],
    queryFn: () => api.get<ProductDetail>(`/api/products/${paint!.id}`),
    enabled: Boolean(paint?.id),
  });
  const [batchId, setBatchId] = useState('');
  const [cans, setCans] = useState('1');
  const [price, setPrice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const inStock = (detail.data?.subProducts ?? []).filter(
    (s) => !s.hidden && D(s.totalStock).greaterThanOrEqualTo(1),
  );
  const batch = inStock.find((s) => s.id === batchId) ?? inStock[0];
  const pack = D(paint?.packSize ?? 0);
  const cansNum = Math.max(0, parseInt(cans || '0', 10) || 0);
  const liters = pack.times(cansNum);
  const current = D(status.data?.pricePerLiter ?? 0);
  const suggested =
    batch && pack.greaterThan(0) ? D(batch.salesPrice).dividedBy(pack).toFixed(2) : '0.00';

  const pick = (p: StockListItem | null) => {
    setPaint(p);
    setBatchId('');
    setCans('1');
    setError('');
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!paint || !batch) return;
    setError('');
    setBusy(true);
    try {
      const r = await api.post<{ no: string; liters: string; pricePerLiter: string }>(
        '/api/mix-paint/transfers',
        {
          sourceSubProductId: batch.id,
          cans: cansNum,
          // Empty keeps the price per liter; the first can sets it from the can's own price.
          pricePerLiter: price.trim() || (current.greaterThan(0) ? null : suggested),
        },
      );
      toast.success(
        `${r.no}: ${cansNum} can${cansNum === 1 ? '' : 's'} (${formatQty(r.liters)} L) joined the mix paint at Rs ${formatMoney(r.pricePerLiter)} per L.`,
      );
      pick(null);
      setPrice('');
      await qc.invalidateQueries({ queryKey: ['products'] });
      await qc.invalidateQueries({ queryKey: ['mix'] });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const s = status.data;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Mix paint"
        description="One mix paint stock (MP) in liters. Any can moved in drops its brand and colour and adds its liters; billing sells MP by liters or ml."
      />

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Move cans into mix paint</CardTitle>
          </CardHeader>
          <CardBody>
            <form onSubmit={submit} className="flex flex-col gap-4">
              <Field label="Paint can" hint="Type the paint's code or name, then pick it.">
                <Combobox<StockListItem>
                  autoFocus
                  inputProps={{ 'aria-label': 'Paint can' }}
                  placeholder="e.g. 10007 or White 4L"
                  value={paint}
                  onChange={pick}
                  clearable
                  display={(p) => `${p.code} · ${p.name}`}
                  itemKey={(p) => p.id}
                  search={{
                    key: ['products', 'paint-search'],
                    fn: (term) =>
                      api
                        .get<
                          Page<StockListItem>
                        >(`/api/products${qs({ q: term, type: 'STANDARD', pageSize: 15 })}`)
                        .then((r) => r.items.filter((p) => D(p.packSize ?? 0).greaterThan(0))),
                  }}
                  render={(p) => (
                    <>
                      <span className="truncate font-medium">
                        {p.code} · {p.name}
                      </span>
                      <span className="shrink-0 text-sm text-muted">
                        {formatQty(p.stock)} {p.unit.name} · {formatQty(p.packSize)} L each
                      </span>
                    </>
                  )}
                />
              </Field>

              {paint && detail.data && inStock.length === 0 ? (
                <p className="text-sm text-danger">No full cans of {paint.name} in stock.</p>
              ) : null}

              {paint && batch ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {inStock.length > 1 ? (
                    <Field label="Batch" className="sm:col-span-2">
                      <Select value={batch.id} onChange={(e) => setBatchId(e.target.value)}>
                        {inStock.map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.code} · {formatQty(b.totalStock)} in stock
                          </option>
                        ))}
                      </Select>
                    </Field>
                  ) : null}
                  <Field label="Whole cans" hint={`1 can = ${formatQty(pack)} L of MP`}>
                    <Input
                      inputMode="numeric"
                      className="num"
                      value={cans}
                      onChange={(e) => setCans(e.target.value.replace(/\D/g, ''))}
                    />
                  </Field>
                  <Field
                    label="Price per liter (Rs)"
                    hint={
                      current.greaterThan(0)
                        ? `Empty keeps Rs ${formatMoney(current)} per L.`
                        : `Empty sets Rs ${formatMoney(suggested)} per L (this can's price).`
                    }
                  >
                    <Input
                      inputMode="decimal"
                      className="num"
                      placeholder={current.greaterThan(0) ? current.toFixed(2) : suggested}
                      value={price}
                      onChange={(e) => setPrice(e.target.value)}
                    />
                  </Field>
                  <div className="rounded-[var(--radius-input)] bg-surface-2 p-3 text-sm sm:col-span-2">
                    <span className="text-muted">Joins mix paint: </span>
                    <span className="num font-semibold">
                      {cansNum} × {formatQty(pack)} L = {formatQty(liters)} L
                    </span>
                    <span className="text-muted">
                      {' '}
                      · MP will have {formatQty(D(s?.litersHere ?? 0).plus(liters))} L here
                    </span>
                  </div>
                  {error ? (
                    <p role="alert" className="text-sm text-danger sm:col-span-2">
                      {error}
                    </p>
                  ) : null}
                  {can('mix_paint.create') ? (
                    <Button
                      type="submit"
                      variant="primary"
                      icon={<ArrowRightLeft size={16} />}
                      className="sm:col-span-2"
                      disabled={busy || cansNum < 1}
                    >
                      {busy ? 'Moving…' : 'Move into mix paint'}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </form>
          </CardBody>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Mix paint (MP) stock</CardTitle>
          </CardHeader>
          <CardBody className="flex flex-col gap-3">
            <div className="flex items-baseline gap-3">
              <span className="num text-3xl font-bold">{formatQty(s?.litersHere ?? 0)} L</span>
              <span className="text-muted">here</span>
              {D(s?.litersHere ?? 0).greaterThan(0) ? (
                <Badge tone="ok">In stock</Badge>
              ) : (
                <Badge tone="danger">Empty</Badge>
              )}
            </div>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted">All locations</dt>
              <dd className="num">{formatQty(s?.litersTotal ?? 0)} L</dd>
              <dt className="text-muted">Price per liter</dt>
              <dd className="num">Rs {formatMoney(s?.pricePerLiter ?? 0)}</dd>
              {s?.averageCost !== undefined ? (
                <>
                  <dt className="text-muted">Average cost per liter</dt>
                  <dd className="num">Rs {formatMoney(s.averageCost)}</dd>
                </>
              ) : null}
            </dl>
            <p className="text-sm text-muted">
              Every can moved in adds its liters here at a weighted-average cost, whatever its brand
              or colour. In billing, find {s?.product?.code ?? 'MP'} and type the liters (1.5) or
              the ml.
            </p>
          </CardBody>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Cans moved into mix paint</CardTitle>
        </CardHeader>
        <CardBody className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted">
                  <th className="px-4 py-2">No</th>
                  <th className="px-4 py-2">Can</th>
                  <th className="num px-4 py-2">Cans</th>
                  <th className="num px-4 py-2">Liters</th>
                  <th className="num px-4 py-2">Price / L</th>
                  <th className="px-4 py-2">By</th>
                  <th className="px-4 py-2">When</th>
                </tr>
              </thead>
              <tbody>
                {(transfers.data?.items ?? []).slice(0, 50).map((t) => (
                  <tr key={t.id} className="border-t border-border">
                    <td className="px-4 py-2 font-semibold">{t.no}</td>
                    <td className="px-4 py-2">
                      {t.source.code} · {t.source.name}
                    </td>
                    <td className="num px-4 py-2">{t.cans}</td>
                    <td className="num px-4 py-2 font-semibold">{formatQty(t.liters)} L</td>
                    <td className="num px-4 py-2">Rs {formatMoney(t.newPricePerLiter)}</td>
                    <td className="px-4 py-2 text-muted">
                      {t.by}
                      {t.fromCounter ? ' (billing)' : ''}
                      {t.approvedBy ? `, approved by ${t.approvedBy}` : ''}
                    </td>
                    <td className="px-4 py-2 text-muted">{formatDateTime(t.at)}</td>
                  </tr>
                ))}
                {transfers.data?.items.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-6 text-center text-muted">
                      No cans moved yet.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </CardBody>
      </Card>
    </div>
  );
}
