import { randomBytes } from 'crypto';

export const EVENT_TYPES = ['payment.completed', 'payment.reversed', 'payment.expired', 'disbursement.failed'] as const;
export type EventType = (typeof EVENT_TYPES)[number];

const id = (p: string) => `${p}_${randomBytes(6).toString('hex')}`;

/** Builds a realistic but entirely synthetic event. No real PII or card data. */
export function buildEvent(type: EventType, now = new Date()) {
  const amount = (Math.floor(Math.random() * 49000) + 500); // cents
  const base = {
    id: id('evt'), type, created: now.toISOString(), livemode: false, synthetic: true,
  };
  switch (type) {
    case 'payment.completed':
      return { ...base, data: { payment_id: id('pay'), order_ref: id('ord'), amount, currency: 'USD', status: 'completed', channel: 'cash_at_retail', store_id: `store_${Math.floor(Math.random() * 900) + 100}`, completed_at: now.toISOString() } };
    case 'payment.reversed':
      return { ...base, data: { payment_id: id('pay'), reversal_id: id('rev'), amount, currency: 'USD', status: 'reversed', reason: 'duplicate_payment', reversed_at: now.toISOString() } };
    case 'payment.expired':
      return { ...base, data: { payment_id: id('pay'), order_ref: id('ord'), amount, currency: 'USD', status: 'expired', expired_at: now.toISOString() } };
    case 'disbursement.failed':
      return { ...base, data: { disbursement_id: id('dis'), amount, currency: 'USD', status: 'failed', failure_code: 'account_closed', failure_message: 'Destination account is closed (synthetic)', failed_at: now.toISOString() } };
  }
}
