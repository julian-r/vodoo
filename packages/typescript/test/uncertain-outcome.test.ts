import { describe, expect, it } from "vitest";

import { OdooClient } from "../src/client.js";
import {
  HttpStatusError,
  NetworkError,
  OdooValidationError,
  TransportError,
  UncertainOutcomeError,
  VodooError,
} from "../src/errors.js";
import {
  JSON2Transport,
  LegacyTransport,
  type OdooTransport,
  type TransportOptions,
} from "../src/transport.js";
import type { FetchLike } from "../src/types.js";
import { jsonResponse, makeFetch, type FetchResult } from "./helpers.js";

const config = {
  url: "https://odoo.example.com/",
  database: "db",
  username: "bot@example.com",
  password: "secret",
};

type Dialect = "json2" | "jsonrpc";

/** A fetch that never answers; it rejects when the transport aborts it. */
const hangingFetch: FetchLike = (_input, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      reject(new DOMException("The operation was aborted.", "AbortError"));
    });
  });

function transportFor(
  dialect: Dialect,
  results: FetchResult[],
  options: Partial<TransportOptions> = {},
): { transport: OdooTransport; requests: () => number } {
  // Legacy JSON-RPC authenticates first; queue a uid answer for it.
  const queue: FetchResult[] =
    dialect === "jsonrpc" ? [jsonResponse({ result: 7 }), ...results] : results;
  const mock = makeFetch(queue);
  const transportOptions: TransportOptions = {
    ...config,
    fetch: mock.fetch,
    sleep: async () => undefined,
    ...options,
  };
  const transport =
    dialect === "json2"
      ? new JSON2Transport(transportOptions)
      : new LegacyTransport(transportOptions);
  const offset = dialect === "jsonrpc" ? 1 : 0;
  return { transport, requests: () => mock.requests.length - offset };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected a rejection");
}

function expectUncertain(
  error: unknown,
  reason: UncertainOutcomeError["reason"],
): void {
  expect(error).toBeInstanceOf(UncertainOutcomeError);
  expect(error).toBeInstanceOf(VodooError);
  expect(error).not.toBeInstanceOf(TransportError);
  expect((error as UncertainOutcomeError).reason).toBe(reason);
}

describe.each(["json2", "jsonrpc"] as const)(
  "uncertain outcomes (%s)",
  (dialect) => {
    it("reports a timeout of a write as uncertain and does not retry it", async () => {
      const { transport, requests } = transportFor(
        dialect,
        [(request) => hangingFetch(request.url, request.init)],
        { timeoutMs: 5 },
      );
      const error = await rejection(
        transport.write("sale.order", [1], { origin: "x" }),
      );
      expectUncertain(error, "timeout");
      expect(error).toBeInstanceOf(NetworkError);
      expect(requests()).toBe(1);
    });

    it("reports a network failure of a write as uncertain and does not retry it", async () => {
      const { transport, requests } = transportFor(dialect, [
        new TypeError("fetch failed"),
      ]);
      const error = await rejection(
        transport.create("sale.order", { partner_id: 3 }),
      );
      expectUncertain(error, "network");
      expect(error).toBeInstanceOf(NetworkError);
      expect(requests()).toBe(1);
    });

    it("reports a failed body read as uncertain", async () => {
      const body = new ReadableStream({
        pull(controller) {
          controller.error(new TypeError("connection reset"));
        },
      });
      const { transport, requests } = transportFor(dialect, [
        new Response(body, { status: 200 }),
      ]);
      const error = await rejection(
        transport.write("sale.order", [1], { origin: "x" }),
      );
      expectUncertain(error, "network");
      expect(requests()).toBe(1);
    });

    it("retries a read only after network failures, then reports it as uncertain", async () => {
      const { transport, requests } = transportFor(dialect, [
        new TypeError("fetch failed"),
        new TypeError("fetch failed"),
        new TypeError("fetch failed"),
      ]);
      const error = await rejection(transport.read("sale.order", [1]));
      expectUncertain(error, "network");
      expect(requests()).toBe(3);
    });

    it.each([
      ["no body", () => new Response(null, { status: 502 })],
      [
        "an HTML body",
        () =>
          new Response("<html>Bad Gateway</html>", {
            status: 502,
            statusText: "Bad Gateway",
          }),
      ],
      ["a non-Odoo JSON body", () => jsonResponse({ message: "busy" }, 503)],
      ["a 504 timeout page", () => new Response("timeout", { status: 504 })],
    ])(
      "reports a gateway response with %s as uncertain and does not retry it",
      async (_label, response) => {
        const { transport, requests } = transportFor(dialect, [response()]);
        const error = await rejection(transport.read("sale.order", [1]));
        expectUncertain(error, "http_status");
        expect(error).toBeInstanceOf(HttpStatusError);
        expect((error as HttpStatusError).status).toBeGreaterThanOrEqual(502);
        expect(requests()).toBe(1);
      },
    );

    it.each(["<html>Sign in</html>", ""])(
      "reports a 2xx body that is not JSON as uncertain: %j",
      async (body) => {
        const { transport, requests } = transportFor(dialect, [
          new Response(body, { status: 200 }),
        ]);
        const error = await rejection(
          transport.write("sale.order", [1], { origin: "x" }),
        );
        expectUncertain(error, "invalid_response");
        expect(requests()).toBe(1);
      },
    );
  },
);

describe("Odoo errors stay rejections", () => {
  it("maps a JSON-2 Odoo error body to a TransportError", async () => {
    const { transport } = transportFor("json2", [
      jsonResponse(
        {
          name: "odoo.exceptions.ValidationError",
          message: "Missing customer",
          arguments: ["Missing customer"],
          context: {},
          debug: "",
        },
        422,
      ),
    ]);
    const error = await rejection(
      transport.create("sale.order", { origin: "x" }),
    );
    expect(error).toBeInstanceOf(OdooValidationError);
    expect(error).not.toBeInstanceOf(UncertainOutcomeError);
    expect((error as TransportError).code).toBe(422);
  });

  it("maps an unknown JSON-2 server exception to a TransportError", async () => {
    const { transport } = transportFor("json2", [
      jsonResponse({ name: "builtins.KeyError", message: "boom" }, 500),
    ]);
    const error = await rejection(transport.write("sale.order", [1], {}));
    expect(error).toBeInstanceOf(TransportError);
    expect(error).not.toBeInstanceOf(UncertainOutcomeError);
  });

  it("maps a legacy JSON-RPC error to a TransportError", async () => {
    const { transport } = transportFor("jsonrpc", [
      jsonResponse({
        jsonrpc: "2.0",
        id: null,
        error: {
          code: 200,
          message: "Odoo Server Error",
          data: { name: "odoo.exceptions.UserError", message: "Nope" },
        },
      }),
    ]);
    const error = await rejection(transport.write("sale.order", [1], {}));
    expect(error).toBeInstanceOf(TransportError);
    expect(error).not.toBeInstanceOf(UncertainOutcomeError);
  });

  it("reports a legacy 2xx JSON body without result or error as uncertain", async () => {
    const { transport } = transportFor("jsonrpc", [jsonResponse({ ok: 1 })]);
    expectUncertain(
      await rejection(transport.write("sale.order", [1], {})),
      "invalid_response",
    );
  });
});

describe("auto-detection with uncertain outcomes", () => {
  it("does not fall back to legacy after a timeout", async () => {
    const client = new OdooClient(
      { ...config, timeoutMs: 5, retry: { maxRetries: 0 } },
      { fetch: hangingFetch },
    );
    expectUncertain(await rejection(client.getUid()), "timeout");
  });

  it("falls back to legacy after a gateway response", async () => {
    const mock = makeFetch([
      new Response("<html>Not Found</html>", { status: 404 }),
      jsonResponse({ result: 7 }),
    ]);
    const client = new OdooClient(config, { fetch: mock.fetch });
    await expect(client.getUid()).resolves.toBe(7);
    expect(client.isJson2).toBe(false);
  });
});
