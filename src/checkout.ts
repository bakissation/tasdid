import { randomUUID } from 'node:crypto';
import { Dinar } from '@bakissation/dinar';
import type { SatimClient } from '@bakissation/satim';
import { TasdidError } from './errors.js';
import { type Logger, noopLogger } from './logger.js';
import { assertTransition, isTerminal } from './state.js';
import { mapSatimStatus } from './status.js';
import type { PaymentStore } from './store.js';
import type {
  Payment,
  PaymentResult,
  PaymentStatus,
  ReturnParams,
  SatimLanguage,
  StartOrder,
  TransitionEvent,
  TransitionRecord,
} from './types.js';

/** SATIM auto-cancels an unconfirmed order after 20 minutes. */
const DEFAULT_EXPIRY_MINUTES = 20;

/** Lifecycle hooks fired when a payment reaches a new terminal-ish state. */
export interface CheckoutEvents {
  onPaid?(result: PaymentResult): void | Promise<void>;
  onFailed?(result: PaymentResult): void | Promise<void>;
  onRefunded?(result: PaymentResult): void | Promise<void>;
  onExpired?(result: PaymentResult): void | Promise<void>;
}

export interface CheckoutOptions extends CheckoutEvents {
  /** The merchant's own configured SATIM client (direct model). */
  satim: SatimClient;
  /** Persistence for payments. */
  store: PaymentStore;
  /** Default gateway language (default `fr`). */
  language?: SatimLanguage;
  /** Default expiry window in minutes (default 20 — SATIM's auto-cancel window). */
  expiresInMinutes?: number;
  /** Override the payment-id generator (default `crypto.randomUUID`). */
  generateId?: () => string;
  /**
   * Fires on **every** state transition (the superset of the typed `onPaid`/…
   * events) — the seam for durable, at-least-once event delivery (an outbox).
   */
  onTransition?(event: TransitionEvent): void | Promise<void>;
  /** Structured diagnostics sink (default: no-op). Only ever receives ids/statuses, never a PAN. */
  logger?: Logger;
  /** Clock source (default `() => new Date()`). Inject to make expiry deterministic in tests. */
  now?: () => Date;
}

export interface StartResult {
  paymentId: string;
  /** SATIM hosted payment page to redirect the buyer to (independent browser context). */
  redirectUrl: string;
  result: PaymentResult;
}

export interface RefundOptions {
  /** Idempotency key — refunding again with the same key is a no-op (returns the current state). */
  idempotencyKey?: string;
}

export interface Checkout {
  start(order: StartOrder): Promise<StartResult>;
  handleReturn(params: ReturnParams): Promise<PaymentResult>;
  reconcile(paymentId: string): Promise<PaymentResult>;
  refund(paymentId: string, amount?: Dinar, options?: RefundOptions): Promise<PaymentResult>;
  /** Read a payment's current state without contacting the gateway (no side effects). */
  get(paymentId: string): Promise<PaymentResult | null>;
}

/**
 * The amount as the SATIM client takes it. A plain number of DZD, because the client
 * is the app's own and may hold another version of dinar, which refuses our `Dinar`.
 */
function toDzd(centimes: number): number {
  return centimes / 100;
}

function toResult(p: Payment): PaymentResult {
  return {
    id: p.id,
    orderNumber: p.orderNumber,
    orderId: p.orderId,
    status: p.status,
    amount: Dinar.fromCentimes(p.amountCentimes),
    refundedAmount: Dinar.fromCentimes(p.refundedCentimes),
    redirectUrl: p.redirectUrl,
    paid: p.status === 'paid',
    expiresAt: p.expiresAt,
    history: p.history,
    refunds: p.refunds,
    satim: {
      orderStatus: p.satimStatus,
      approvalCode: p.approvalCode,
      pan: p.pan,
      actionCodeDescription: p.actionCodeDescription,
      respCode: p.respCode,
      respCodeDesc: p.respCodeDesc,
    },
  };
}

/** Create a headless SATIM checkout bound to a merchant's SATIM client + a payment store. */
export function createCheckout(options: CheckoutOptions): Checkout {
  const {
    satim,
    store,
    language = 'fr',
    expiresInMinutes = DEFAULT_EXPIRY_MINUTES,
    generateId = randomUUID,
    logger = noopLogger,
    onTransition,
    now = () => new Date(),
  } = options;

  async function fireEvent(prev: PaymentStatus, next: PaymentStatus, result: PaymentResult): Promise<void> {
    if (prev === next) return;
    if (next === 'paid') await options.onPaid?.(result);
    else if (next === 'failed') await options.onFailed?.(result);
    else if (next === 'expired') await options.onExpired?.(result);
    else if (next === 'refunded' || next === 'partially_refunded') await options.onRefunded?.(result);
  }

  async function transition(p: Payment, next: PaymentStatus, satimStatus?: number | null): Promise<void> {
    assertTransition(p.status, next);
    const prev = p.status;
    const record: TransitionRecord = { from: prev, to: next, at: now().toISOString() };
    if (satimStatus !== undefined) record.satimStatus = satimStatus;
    p.history.push(record);
    p.status = next;
    p.updatedAt = record.at;
    await store.save(p);
    logger.info('payment transition', {
      paymentId: p.id,
      orderNumber: p.orderNumber,
      orderId: p.orderId,
      from: prev,
      to: next,
      satimStatus: record.satimStatus ?? null,
    });
    await onTransition?.({ ...record, paymentId: p.id, orderNumber: p.orderNumber });
    await fireEvent(prev, next, toResult(p));
  }

  async function start(order: StartOrder): Promise<StartResult> {
    if (!order.orderNumber) throw new TasdidError('orderNumber is required', 'INVALID_INPUT');
    const key = order.idempotencyKey ?? order.orderNumber;
    const nowIso = now().toISOString();
    const init: Payment = {
      id: generateId(),
      orderNumber: order.orderNumber,
      orderId: null,
      status: 'created',
      amountCentimes: order.amount.toCentimes(),
      refundedCentimes: 0,
      currency: '012',
      redirectUrl: null,
      expiresAt: null,
      satimStatus: null,
      approvalCode: null,
      pan: null,
      actionCodeDescription: null,
      respCode: null,
      respCodeDesc: null,
      idempotencyKey: key,
      history: [],
      refunds: [],
      createdAt: nowIso,
      updatedAt: nowIso,
      metadata: order.metadata,
    };
    const { payment: claimed, created } = await store.claim(key, init);

    // Idempotent: a prior start already registered this order → never double-register.
    if (!created && claimed.orderId && claimed.redirectUrl) {
      logger.debug('start: idempotent hit', { paymentId: claimed.id, orderNumber: claimed.orderNumber });
      return { paymentId: claimed.id, redirectUrl: claimed.redirectUrl, result: toResult(claimed) };
    }
    // A failed payment cannot be started again: refuse before SATIM registers an order for it.
    assertTransition(claimed.status, 'pending');

    // A retry of a start that was never registered: the record takes the amount SATIM is asked for now.
    // On a copy, since another start of the same payment may still be waiting for its answer.
    const payment: Payment = created
      ? claimed
      : { ...claimed, amountCentimes: init.amountCentimes, metadata: order.metadata ?? claimed.metadata };
    if (payment.amountCentimes !== claimed.amountCentimes) {
      logger.warn('start: the retry changes the amount', {
        paymentId: payment.id,
        orderNumber: payment.orderNumber,
        previousCentimes: claimed.amountCentimes,
        amountCentimes: payment.amountCentimes,
      });
    }

    logger.debug('start: registering order', { paymentId: payment.id, orderNumber: payment.orderNumber });
    const res = await satim.register({
      orderNumber: payment.orderNumber,
      amount: toDzd(payment.amountCentimes),
      returnUrl: order.returnUrl,
      failUrl: order.failUrl,
      description: order.description,
      language: order.language ?? language,
      udf1: order.udf1 ?? payment.orderNumber,
    });

    if (!res.isSuccessful() || !res.orderId || !res.formUrl) {
      logger.warn('start: SATIM register failed', { paymentId: payment.id, satimErrorCode: res.errorCode });
      await transition(payment, 'failed');
      throw new TasdidError(`SATIM register failed (errorCode ${res.errorCode})`, 'REGISTER_FAILED', res.errorCode);
    }

    const minutes = order.expiresInMinutes ?? expiresInMinutes;
    payment.orderId = res.orderId;
    payment.redirectUrl = res.formUrl;
    payment.expiresAt = new Date(now().getTime() + minutes * 60_000).toISOString();
    await transition(payment, 'pending');
    return { paymentId: payment.id, redirectUrl: res.formUrl, result: toResult(payment) };
  }

  function isExpired(p: Payment): boolean {
    return p.expiresAt !== null && now().getTime() > Date.parse(p.expiresAt);
  }

  async function reconcile(paymentId: string): Promise<PaymentResult> {
    const payment = await store.load(paymentId);
    if (!payment) throw new TasdidError(`Payment not found: ${paymentId}`, 'NOT_FOUND');
    // Terminal states never change again; nothing to query without a gateway order.
    if (isTerminal(payment.status) || !payment.orderId) return toResult(payment);

    logger.debug('reconcile: querying gateway', { paymentId: payment.id, orderId: payment.orderId });
    const res = await satim.getOrderStatus(payment.orderId, language);

    payment.satimStatus = res.orderStatus;
    if (res.approvalCode) payment.approvalCode = res.approvalCode;
    if (res.pan) payment.pan = res.pan;
    // Capture the gateway result/decline reason — the cert-required failure message.
    if (res.actionCodeDescription) payment.actionCodeDescription = res.actionCodeDescription;
    const respParams = (res.params ?? {}) as Record<string, unknown>;
    if (typeof respParams.respCode === 'string') payment.respCode = respParams.respCode;
    if (typeof respParams.respCode_desc === 'string') payment.respCodeDesc = respParams.respCode_desc;

    if (payment.status === 'pending') {
      // Unregistered order id (errorCode 6) ⇒ gateway auto-cancelled the unconfirmed order ⇒ expired.
      if (res.errorCode === 6) {
        await transition(payment, 'expired', res.orderStatus);
        return toResult(payment);
      }
      const next = mapSatimStatus(res.orderStatus);
      if (next === 'paid') {
        const gatewayCentimes = res.depositAmount ?? res.amount;
        if (gatewayCentimes != null && gatewayCentimes !== payment.amountCentimes) {
          logger.warn('reconcile: gateway amount differs from recorded amount', {
            paymentId: payment.id,
            orderId: payment.orderId,
            recordedCentimes: payment.amountCentimes,
            gatewayCentimes,
          });
        }
        await transition(payment, 'paid', res.orderStatus);
      } else if (next === 'failed') {
        await transition(payment, 'failed', res.orderStatus);
      } else if (isExpired(payment)) {
        // still not paid and the 20-minute window has passed ⇒ SATIM has cancelled it.
        await transition(payment, 'expired', res.orderStatus);
      } else {
        payment.updatedAt = now().toISOString();
        await store.save(payment);
      }
    } else {
      // paid | partially_refunded: converge ONLY on a full refund the gateway reports but
      // tasdid hasn't recorded (an out-of-band refund, or a crash after the gateway refund
      // succeeded). Never downgrade a paid payment on any other status.
      if (res.isSuccessful() && res.orderStatus === 4 && payment.refundedCentimes < payment.amountCentimes) {
        const remaining = payment.amountCentimes - payment.refundedCentimes;
        payment.refundedCentimes = payment.amountCentimes;
        payment.refunds.push({ idempotencyKey: null, amountCentimes: remaining, at: now().toISOString() });
        logger.warn('reconcile: gateway reports a refund not recorded locally — converging to refunded', {
          paymentId: payment.id,
          orderId: payment.orderId,
          amountCentimes: remaining,
        });
        await transition(payment, 'refunded', res.orderStatus);
      } else {
        payment.updatedAt = now().toISOString();
        await store.save(payment);
      }
    }
    return toResult(payment);
  }

  async function handleReturn(params: ReturnParams): Promise<PaymentResult> {
    let payment: Payment | null = null;
    if (params.paymentId) payment = await store.load(params.paymentId);
    else if (params.orderId) payment = await store.findByOrderId(params.orderId);
    if (!payment) throw new TasdidError('Return could not be matched to a payment', 'NOT_FOUND');
    // Never trust the redirect params — confirm against the gateway.
    return reconcile(payment.id);
  }

  async function refund(paymentId: string, amount?: Dinar, refundOptions: RefundOptions = {}): Promise<PaymentResult> {
    const payment = await store.load(paymentId);
    if (!payment) throw new TasdidError(`Payment not found: ${paymentId}`, 'NOT_FOUND');

    // Idempotent: a refund already applied under this key is a no-op.
    const key = refundOptions.idempotencyKey;
    if (key !== undefined && payment.refunds.some((r) => r.idempotencyKey === key)) {
      logger.debug('refund: idempotent no-op', { paymentId: payment.id, idempotencyKey: key });
      return toResult(payment);
    }

    if (payment.status !== 'paid' && payment.status !== 'partially_refunded') {
      throw new TasdidError(`Payment ${paymentId} is not refundable (status: ${payment.status})`, 'NOT_REFUNDABLE');
    }
    if (!payment.orderId) throw new TasdidError('Payment has no gateway order id', 'NOT_REFUNDABLE');

    const remaining = payment.amountCentimes - payment.refundedCentimes;
    const amountCentimes = amount ? amount.toCentimes() : remaining;
    if (amountCentimes <= 0 || amountCentimes > remaining) {
      throw new TasdidError('Refund amount exceeds the refundable balance', 'REFUND_EXCEEDS_DEPOSIT');
    }

    logger.debug('refund: requesting', { paymentId: payment.id, orderId: payment.orderId, amountCentimes });
    const res = await satim.refund(payment.orderId, toDzd(amountCentimes), language);
    if (!res.isSuccessful()) {
      logger.warn('refund: SATIM refund failed', { paymentId: payment.id, satimErrorCode: res.errorCode });
      throw new TasdidError(`SATIM refund failed (errorCode ${res.errorCode})`, 'REFUND_FAILED', res.errorCode);
    }

    payment.refundedCentimes += amountCentimes;
    payment.refunds.push({ idempotencyKey: key ?? null, amountCentimes, at: now().toISOString() });
    const fullyRefunded = payment.refundedCentimes >= payment.amountCentimes;
    await transition(payment, fullyRefunded ? 'refunded' : 'partially_refunded');
    return toResult(payment);
  }

  async function get(paymentId: string): Promise<PaymentResult | null> {
    const payment = await store.load(paymentId);
    return payment ? toResult(payment) : null;
  }

  return { start, handleReturn, reconcile, refund, get };
}
