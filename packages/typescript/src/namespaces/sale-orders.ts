import type { OdooClientApi } from "../client-api.js";
import { Cmd } from "../commands.js";
import { formatOdooDate, formatOdooDateTime } from "../dates.js";
import { UncertainOutcomeError } from "../errors.js";
import {
  GeneratedSaleOrderNamespace,
  SALE_ORDER_DATE_FIELDS,
  SALE_ORDER_MODEL,
} from "../generated/sale_orders.js";
import type { OdooRecord } from "../types.js";
import type { ListOptions } from "./domain.js";

const INVOICE_WIZARD_MODEL = "sale.advance.payment.inv";

export interface SaleOrderRecord extends OdooRecord {
  id: number;
  name: string;
  date_order?: Date | null;
  validity_date?: Date | null;
  commitment_date?: Date | null;
  start_date?: Date | null;
  next_invoice_date?: Date | null;
  create_date?: Date | null;
  write_date?: Date | null;
}

/**
 * Values for `sale.order`, with Odoo field names. Known date fields accept a
 * `Date` (UTC) or an Odoo wire string. Other fields pass through unchanged.
 * `plan_id`, `start_date`, and `next_invoice_date` need Odoo subscriptions
 * (`sale_subscription`, Enterprise).
 */
export interface SaleOrderValues {
  partner_id?: number;
  order_line?: readonly unknown[];
  client_order_ref?: string;
  origin?: string;
  user_id?: number;
  journal_id?: number;
  plan_id?: number;
  start_date?: Date | string;
  next_invoice_date?: Date | string;
  [field: string]: unknown;
}

export interface CreateSaleOrderValues extends SaleOrderValues {
  partner_id: number;
}

export type AdvancePaymentMethod = "delivered" | "percentage" | "fixed";

export interface CreateInvoicesOptions {
  /** Defaults to `"delivered"` (a regular invoice). */
  advancePaymentMethod?: AdvancePaymentMethod;
  /** Extra wizard values, for example `amount` or `fixed_amount`. */
  wizardValues?: Readonly<Record<string, unknown>>;
}

function idList(ids: number | readonly number[]): number[] {
  return typeof ids === "number" ? [ids] : [...ids];
}

function encodeDates(
  values: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const encoded: Record<string, unknown> = { ...values };
  for (const [field, kind] of Object.entries(SALE_ORDER_DATE_FIELDS)) {
    const value = encoded[field];
    if (value instanceof Date) {
      encoded[field] =
        kind === "date" ? formatOdooDate(value) : formatOdooDateTime(value);
    }
  }
  return encoded;
}

function isPositiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Return the invoice IDs from the action of `sale.order.action_view_invoice`:
 * `res_id` for one invoice, `domain` `[["id", "in", ids]]` for more, and an
 * `ir.actions.act_window_close` action for none.
 */
export function invoiceIdsFromAction(action: unknown): number[] | null {
  if (typeof action !== "object" || action === null) return null;
  const record = action as Record<string, unknown>;
  if (isPositiveId(record.res_id)) return [record.res_id];
  if (Array.isArray(record.domain)) {
    for (const term of record.domain) {
      if (
        Array.isArray(term) &&
        term[0] === "id" &&
        term[1] === "in" &&
        Array.isArray(term[2]) &&
        term[2].every(isPositiveId)
      ) {
        return [...(term[2] as number[])];
      }
    }
  }
  if (record.type === "ir.actions.act_window_close") return [];
  return null;
}

/** `sale.order`: quotations, confirmation, and invoicing. */
export class SaleOrderNamespace extends GeneratedSaleOrderNamespace {
  constructor(client: OdooClientApi) {
    super(client);
  }

  override async list(options: ListOptions = {}): Promise<SaleOrderRecord[]> {
    return (await super.list(options)) as SaleOrderRecord[];
  }

  override async get(
    recordId: number,
    fields?: readonly string[],
  ): Promise<SaleOrderRecord> {
    return (await super.get(recordId, fields)) as SaleOrderRecord;
  }

  /** Create a quotation and return its ID. Use `Cmd.create` for `order_line`. */
  create(
    values: Readonly<CreateSaleOrderValues>,
    context?: Readonly<Record<string, unknown>>,
  ): Promise<number> {
    return this.client.create(SALE_ORDER_MODEL, encodeDates(values), context);
  }

  /** Write values to one sale order. Known date fields accept `Date`. */
  override set(
    recordId: number,
    values: Readonly<SaleOrderValues>,
  ): Promise<boolean> {
    return super.set(recordId, encodeDates(values));
  }

  /** Confirm quotations (`action_confirm`). Returns Odoo's raw result. */
  confirm(orderIds: number | readonly number[]): Promise<unknown> {
    return this.client.execute(SALE_ORDER_MODEL, "action_confirm", [
      idList(orderIds),
    ]);
  }

  /**
   * Create invoices for confirmed orders through the public wizard
   * `sale.advance.payment.inv` (`create_invoices`). Returns the IDs of the
   * created `account.move` records, which stay in draft. Post them with
   * `client.accountMoves.post(ids)`.
   *
   * The call creates the wizard and then runs it: two writes. Do not send it
   * again after an {@link UncertainOutcomeError}; read `invoice_ids` of the
   * orders first.
   */
  async createInvoices(
    orderIds: number | readonly number[],
    options: CreateInvoicesOptions = {},
  ): Promise<number[]> {
    const wizardId = await this.client.create(INVOICE_WIZARD_MODEL, {
      ...options.wizardValues,
      advance_payment_method: options.advancePaymentMethod ?? "delivered",
      sale_order_ids: [Cmd.set(idList(orderIds))],
    });
    const action = await this.client.execute(
      INVOICE_WIZARD_MODEL,
      "create_invoices",
      [[wizardId]],
    );
    const invoiceIds = invoiceIdsFromAction(action);
    if (invoiceIds === null) {
      throw new UncertainOutcomeError(
        "create_invoices succeeded, but its result does not identify the invoices; read invoice_ids of the sale orders",
        "invalid_response",
      );
    }
    return invoiceIds;
  }
}
