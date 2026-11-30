import { describe, expect, it } from "vitest";

import { OdooClient } from "../src/client.js";
import { Cmd } from "../src/commands.js";
import { UncertainOutcomeError } from "../src/errors.js";
import { SALE_ORDER_DEFAULT_FIELDS } from "../src/generated/sale_orders.js";
import { AccountMoveNamespace } from "../src/namespaces/account-moves.js";
import {
  SaleOrderNamespace,
  invoiceIdsFromAction,
} from "../src/namespaces/sale-orders.js";
import { RecordingClient } from "../src/testing.js";
import { jsonResponse, makeFetch } from "./helpers.js";

const config = {
  url: "https://odoo.example.com",
  database: "db",
  username: "billing@example.com",
  password: "secret",
};

describe("SaleOrderNamespace", () => {
  it("lists with a domain and decodes sale dates", async () => {
    const client = new RecordingClient(undefined, [
      [
        {
          id: 5,
          name: "S00005",
          date_order: "2026-11-30 08:15:00",
          next_invoice_date: "2026-12-01",
          validity_date: false,
        },
      ],
    ]);
    const records = await new SaleOrderNamespace(client).list({
      domain: [["client_order_ref", "=", "studio-42"]],
      limit: 1,
    });
    expect(records[0]?.date_order).toEqual(new Date("2026-11-30T08:15:00Z"));
    expect(records[0]?.next_invoice_date).toEqual(
      new Date("2026-12-01T00:00:00Z"),
    );
    expect(records[0]?.validity_date).toBeNull();
    expect(client.calls[0]).toEqual({
      method: "searchRead",
      args: [
        "sale.order",
        {
          fields: SALE_ORDER_DEFAULT_FIELDS,
          limit: 1,
          order: "create_date desc",
          domain: [["client_order_ref", "=", "studio-42"]],
        },
      ],
    });
  });

  it("creates and writes with plain fields and encoded dates", async () => {
    const client = new RecordingClient(undefined, [41, true]);
    const sale = new SaleOrderNamespace(client);
    await expect(
      sale.create(
        {
          partner_id: 3,
          plan_id: 2,
          start_date: new Date("2026-12-01T00:00:00Z"),
          next_invoice_date: "2027-01-01",
          journal_id: 9,
          origin: "studio",
          client_order_ref: "studio-42",
          user_id: 6,
          order_line: [Cmd.create({ product_id: 8, product_uom_qty: 1 })],
        },
        { lang: "en_US" },
      ),
    ).resolves.toBe(41);
    await expect(
      sale.set(41, { next_invoice_date: new Date("2027-02-01T00:00:00Z") }),
    ).resolves.toBe(true);
    expect(client.calls).toEqual([
      {
        method: "create",
        args: [
          "sale.order",
          {
            partner_id: 3,
            plan_id: 2,
            start_date: "2026-12-01",
            next_invoice_date: "2027-01-01",
            journal_id: 9,
            origin: "studio",
            client_order_ref: "studio-42",
            user_id: 6,
            order_line: [[0, 0, { product_id: 8, product_uom_qty: 1 }]],
          },
          { lang: "en_US" },
        ],
      },
      {
        method: "write",
        args: ["sale.order", [41], { next_invoice_date: "2027-02-01" }],
      },
    ]);
  });

  it("raises an uncertain outcome when create_invoices does not identify invoices", async () => {
    const client = new RecordingClient(undefined, [12, { type: "unknown" }]);
    await expect(
      new SaleOrderNamespace(client).createInvoices(41),
    ).rejects.toBeInstanceOf(UncertainOutcomeError);
  });

  it.each([
    [{ type: "ir.actions.act_window", res_id: 77 }, [77]],
    [
      {
        type: "ir.actions.act_window",
        domain: [["id", "in", [77, 78]]],
      },
      [77, 78],
    ],
    [{ type: "ir.actions.act_window_close" }, []],
    [{ type: "ir.actions.act_window", res_id: false }, null],
    [{ domain: [["id", "in", [0]]] }, null],
    [null, null],
    [true, null],
  ])("reads invoice IDs from %j", (action, expected) => {
    expect(invoiceIdsFromAction(action)).toEqual(expected);
  });

  it("sends Odoo 19 JSON-2 requests for the billing flow", async () => {
    const mock = makeFetch([
      jsonResponse([41]),
      jsonResponse(true),
      jsonResponse([12]),
      jsonResponse({
        type: "ir.actions.act_window",
        res_model: "account.move",
        res_id: 77,
        views: [[101, "form"]],
      }),
      jsonResponse(false),
      jsonResponse([{ id: 77, state: "posted" }]),
    ]);
    const client = new OdooClient(config, {
      protocol: "json2",
      fetch: mock.fetch,
    });

    const orderId = await client.sale.create({
      partner_id: 3,
      order_line: [Cmd.create({ product_id: 8 })],
    });
    await client.sale.confirm(orderId);
    const invoiceIds = await client.sale.createInvoices([orderId]);
    await client.accountMoves.post(invoiceIds);
    const invoices = await client.accountMoves.list({
      domain: [["id", "in", invoiceIds]],
      fields: ["id", "state"],
    });

    expect(invoiceIds).toEqual([77]);
    expect(invoices).toEqual([{ id: 77, state: "posted" }]);
    expect(
      mock.requests.map((request) => [
        new URL(request.url).pathname,
        request.body,
      ]),
    ).toEqual([
      [
        "/json/2/sale.order/create",
        {
          vals_list: [
            { partner_id: 3, order_line: [[0, 0, { product_id: 8 }]] },
          ],
        },
      ],
      ["/json/2/sale.order/action_confirm", { ids: [41] }],
      [
        "/json/2/sale.advance.payment.inv/create",
        {
          vals_list: [
            {
              advance_payment_method: "delivered",
              sale_order_ids: [[6, 0, [41]]],
            },
          ],
        },
      ],
      ["/json/2/sale.advance.payment.inv/create_invoices", { ids: [12] }],
      ["/json/2/account.move/action_post", { ids: [77] }],
      [
        "/json/2/account.move/search_read",
        {
          domain: [["id", "in", [77]]],
          fields: ["id", "state"],
          limit: 50,
          order: "create_date desc",
        },
      ],
    ]);
  });

  it("passes the advance payment method and extra wizard values", async () => {
    const client = new RecordingClient(undefined, [
      12,
      { domain: [["id", "in", [80, 81]]] },
    ]);
    await expect(
      new SaleOrderNamespace(client).createInvoices([41, 42], {
        advancePaymentMethod: "percentage",
        wizardValues: { amount: 30 },
      }),
    ).resolves.toEqual([80, 81]);
    expect(client.calls).toEqual([
      {
        method: "create",
        args: [
          "sale.advance.payment.inv",
          {
            amount: 30,
            advance_payment_method: "percentage",
            sale_order_ids: [[6, 0, [41, 42]]],
          },
          undefined,
        ],
      },
      {
        method: "execute",
        args: [
          "sale.advance.payment.inv",
          "create_invoices",
          [[12]],
          undefined,
        ],
      },
    ]);
  });
});

describe("AccountMoveNamespace.post", () => {
  it("posts one move or many moves with action_post", async () => {
    const client = new RecordingClient(undefined, [false, false]);
    const moves = new AccountMoveNamespace(client);
    await moves.post(77);
    await moves.post([77, 78]);
    expect(client.calls).toEqual([
      {
        method: "execute",
        args: ["account.move", "action_post", [[77]], undefined],
      },
      {
        method: "execute",
        args: ["account.move", "action_post", [[77, 78]], undefined],
      },
    ]);
  });
});
