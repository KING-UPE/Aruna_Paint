import { D, formatMoney, formatQty } from '@aruna/shared';
import { useEffect, useState, type FormEvent } from 'react';
import { useAuth } from '@/auth/AuthProvider';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Combobox } from '@/components/ui/combobox';
import { Field } from '@/components/ui/field';
import { Input, Select } from '@/components/ui/input';
import { api, errorMessage, qs } from '@/lib/api';
import type { BillingItem } from '@/lib/types';

export interface OpenCanRequest {
  /** The mix paint (MP) item that runs short. */
  item: BillingItem;
  litersNeeded: string;
  resolve: (item: BillingItem | null) => void;
}

/**
 * The mix paint runs short: a can goes into the one MP stock first. Any can with liters per can
 * will do; its brand and colour are dropped. Only Stock Managers and Admins move cans, so one of
 * them types their PIN here unless the user can do it themselves.
 */
export function OpenCanDialog({
  request,
  onClose,
}: {
  request: OpenCanRequest | null;
  onClose: () => void;
}) {
  const { can } = useAuth();
  const self = can('mix_paint.create');
  const [source, setSource] = useState<BillingItem | null>(null);
  const [batchId, setBatchId] = useState('');
  const [cans, setCans] = useState('1');
  const [pin, setPin] = useState('');
  const [price, setPrice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!request) return;
    setSource(null);
    setBatchId('');
    setCans('1');
    setPin('');
    setPrice('');
    setError('');
  }, [request]);

  if (!request) return null;
  const { item } = request;
  const noPrice = !D(item.mix?.pricePerLiter ?? 0).greaterThan(0);

  const finish = (result: BillingItem | null) => {
    request.resolve(result);
    onClose();
  };

  const pick = (it: BillingItem | null) => {
    setSource(it);
    setBatchId(it?.batches[0]?.id ?? '');
    const pack = D(it?.packSize ?? 1);
    setCans(String(Math.max(1, D(request.litersNeeded).dividedBy(pack).ceil().toNumber())));
    setError('');
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.post('/api/mix-paint/transfers', {
        sourceSubProductId: batchId,
        cans: Number(cans),
        pricePerLiter: price.trim() || null,
        approval: self ? undefined : { pin },
      });
      const fresh = await api.get<{ items: BillingItem[] }>(
        `/api/billing/items/by-products${qs({ ids: item.productId })}`,
      );
      finish(fresh.items[0] ?? null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const liters = source ? D(source.packSize ?? 0).times(D(cans || 0)) : D(0);

  return (
    <Dialog
      open
      onOpenChange={(o) => (!o ? finish(null) : undefined)}
      title="Open a can into mix paint"
      description={`${formatQty(item.mix?.litersHere)} L of mix paint (MP) here; ${formatQty(request.litersNeeded)} L more are needed. Any can goes in; its liters join the MP stock.`}
    >
      <form onSubmit={submit} className="flex flex-col gap-3">
        <Field label="Can to open" hint="Type the paint's code or name, then pick it.">
          <Combobox<BillingItem>
            autoFocus
            inputProps={{ 'aria-label': 'Can to open' }}
            placeholder="e.g. 10007 or White 4L"
            value={source}
            onChange={pick}
            clearable
            display={(it) => `${it.code} · ${it.name}`}
            itemKey={(it) => it.productId}
            search={{
              key: ['billing-items', 'cans-to-open'],
              fn: (term) =>
                api
                  .get<{ items: BillingItem[] }>(`/api/billing/items${qs({ q: term })}`)
                  .then((r) =>
                    r.items.filter((it) => !it.mix && D(it.packSize ?? 0).greaterThan(0)),
                  ),
            }}
            render={(it) => (
              <>
                <span className="truncate font-medium">
                  {it.code} · {it.name}
                </span>
                <span className="shrink-0 text-sm text-muted">
                  {formatQty(it.stockHere)} {it.unit.name} here · {formatQty(it.packSize)} L each
                </span>
              </>
            )}
          />
        </Field>
        {source && source.batches.length === 0 ? (
          <p className="text-sm text-danger">No cans of {source.name} in stock here.</p>
        ) : null}
        {source && source.batches.length > 0 ? (
          <>
            {source.batches.length > 1 ? (
              <Field label="Batch">
                <Select value={batchId} onChange={(e) => setBatchId(e.target.value)}>
                  {source.batches.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.code} · {formatQty(b.available)} in stock
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            <Field
              label="Whole cans"
              hint={`1 can = ${formatQty(source.packSize)} L · ${formatQty(liters)} L go into MP`}
            >
              <Input
                inputMode="numeric"
                value={cans}
                onChange={(e) => setCans(e.target.value.replace(/\D/g, ''))}
                className="num"
              />
            </Field>
          </>
        ) : null}
        {noPrice ? (
          <Field label="Price per liter (Rs)" hint="The mix paint has no price yet.">
            <Input
              inputMode="decimal"
              value={price}
              onChange={(e) => setPrice(e.target.value)}
              className="num"
            />
          </Field>
        ) : (
          <p className="text-sm text-muted">
            Price stays Rs {formatMoney(item.mix?.pricePerLiter)} per L.
          </p>
        )}
        {!self ? (
          <Field label="Stock Manager or Admin PIN">
            <Input
              type="password"
              inputMode="numeric"
              maxLength={6}
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
            />
          </Field>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => finish(null)}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={busy || !batchId || !cans || (!self && pin.length < 4)}
          >
            Open can
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
