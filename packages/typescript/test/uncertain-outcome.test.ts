import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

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
import {
  jsonResponse,
  makeFetch,
  odooException,
  type FetchResult,
} from "./helpers.js";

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
      jsonResponse(odooException("builtins.KeyError", "boom"), 500),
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

  it("returns null when Odoo omits result for a method that returns None", async () => {
    const { transport } = transportFor("jsonrpc", [
      jsonResponse({ jsonrpc: "2.0", id: null }),
    ]);
    await expect(
      transport.executeKw("project.task", "action_timer_start", [[1]]),
    ).resolves.toBeNull();
  });

  it.each([
    { jsonrpc: "2.0", id: null, error: null },
    { jsonrpc: "2.0", id: null, error: "gateway failure" },
    { jsonrpc: "2.0", id: null, result: true, error: "gateway failure" },
    { error: "boom" },
  ])(
    "reports a legacy envelope with a non-object error as uncertain: %j",
    async (body) => {
      const { transport } = transportFor("jsonrpc", [jsonResponse(body)]);
      expectUncertain(
        await rejection(transport.write("sale.order", [1], {})),
        "invalid_response",
      );
    },
  );

  it.each([
    ["Forbidden", 403],
    ["werkzeug.exceptions.BadGateway", 502],
  ])(
    "does not take a gateway JSON body without the Odoo shape as a rejection: %s",
    async (name, status) => {
      // No `arguments` and `debug`, or no `module.Class` name: not serialize_exception.
      const { transport } = transportFor("json2", [
        jsonResponse({ name, message: "blocked" }, status),
      ]);
      expectUncertain(
        await rejection(transport.write("sale.order", [1], {})),
        "http_status",
      );
    },
  );
});

describe.each(["json2", "jsonrpc"] as const)(
  "database connection failures (%s)",
  (dialect) => {
    const answer = (name: string): Response =>
      dialect === "json2"
        ? jsonResponse(odooException(name, "connection lost"), 500)
        : jsonResponse({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: 200,
              message: "Odoo Server Error",
              data: odooException(name, "connection lost"),
            },
          });

    it.each([
      "psycopg2.OperationalError",
      "psycopg2.InterfaceError",
      "psycopg2.errors.AdminShutdown",
      "psycopg2.errors.CrashShutdown",
    ])(
      "reports %s as uncertain (the COMMIT can have happened)",
      async (name) => {
        const { transport, requests } = transportFor(dialect, [answer(name)]);
        const error = await rejection(transport.read("sale.order", [1]));
        expectUncertain(error, "commit_unknown");
        expect((error as Error).cause).toBeInstanceOf(TransportError);
        expect(requests()).toBe(1);
      },
    );

    it("keeps a serialization failure after Odoo's retries as a rejection", async () => {
      const { transport } = transportFor(dialect, [
        answer("psycopg2.errors.SerializationFailure"),
      ]);
      const error = await rejection(transport.write("sale.order", [1], {}));
      expect(error).toBeInstanceOf(TransportError);
      expect(error).not.toBeInstanceOf(UncertainOutcomeError);
    });
  },
);

describe("redirects with the real fetch", () => {
  let server: Server;
  let baseUrl: string;
  const seen: string[] = [];

  beforeAll(async () => {
    server = createServer((request, response) => {
      seen.push(`${request.method} ${request.url}`);
      const status = /^\/(\d{3})\//u.exec(request.url ?? "")?.[1];
      if (status !== undefined && request.url?.includes("/json") === true) {
        response.writeHead(Number(status), { Location: "/target" });
        response.end();
        return;
      }
      // The redirect target answers like a successful Odoo call.
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: null, result: true }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  describe.each(["json2", "jsonrpc"] as const)("%s", (dialect) => {
    it.each([301, 302, 303, 307, 308])(
      "does not follow a %i redirect of a write",
      async (status) => {
        seen.length = 0;
        const options: TransportOptions = {
          ...config,
          url: `${baseUrl}/${status}`,
          fetch: globalThis.fetch.bind(globalThis),
        };
        const transport =
          dialect === "json2"
            ? new JSON2Transport(options)
            : new LegacyTransport(options);
        if (transport instanceof LegacyTransport) {
          // Authenticate is a redirect too; skip it with a known uid.
          (transport as unknown as { uid: number }).uid = 7;
        }
        const error = await rejection(
          transport.write("sale.order", [1], { origin: "x" }),
        );
        expectUncertain(error, "http_status");
        expect((error as HttpStatusError).status).toBe(status);
        expect(seen).toEqual([
          dialect === "json2"
            ? `POST /${status}/json/2/sale.order/write`
            : `POST /${status}/jsonrpc`,
        ]);
      },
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
