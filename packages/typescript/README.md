# vodoo for TypeScript

Dependency-free ESM client for Odoo's legacy JSON-RPC API (17–18) and JSON-2 API (19+). It uses the standard `fetch` API and is designed to run in Cloudflare Workers without Node.js compatibility flags.

Typed namespaces are available for projects, tasks, CRM, helpdesk, knowledge, documents, activities, account moves, sale orders, timers, and security, plus an arbitrary-model `generic` namespace. Shared namespace support includes CRUD, chatter messages, tags, and in-memory attachments.

## Cloudflare Worker

`OdooClient.fromBindings` accepts any generated Worker `Env` with the four standard Vodoo bindings. `OdooWorkerBindings` is only the minimum structural contract; keep the complete `Env` definition owned by your Worker and regenerate it with `wrangler types`.

```ts
import { OdooClient } from "vodoo";

export default {
  async fetch(_request: Request, env: Env): Promise<Response> {
    const client = OdooClient.fromBindings(env, {
      protocol: "json2",
      headers: {
        "CF-Access-Client-Id": env.CF_ACCESS_CLIENT_ID,
        "CF-Access-Client-Secret": env.CF_ACCESS_CLIENT_SECRET,
      },
    });

    const projects = await client.projects.list({ limit: 10 });
    const milestones = await client.projects.milestones(7);
    const milestoneId = await client.projects.createMilestone(
      7,
      "Launch",
      new Date("2026-12-01T00:00:00Z"),
    );

    return Response.json({ projects, milestones, milestoneId });
  },
};
```

Store non-sensitive configuration as Worker vars:

```jsonc
{
  "vars": {
    "ODOO_URL": "https://my-instance.odoo.com",
    "ODOO_DATABASE": "production",
    "ODOO_USERNAME": "worker@example.com",
  },
}
```

Store passwords, API keys, and Cloudflare Access credentials as secrets, never in source or `wrangler.jsonc`:

```bash
npx wrangler secret put ODOO_PASSWORD
npx wrangler secret put CF_ACCESS_CLIENT_ID
npx wrangler secret put CF_ACCESS_CLIENT_SECRET
npx wrangler types
```

Use separate secrets for each Wrangler environment. Bindings are not inherited between environments.

### Odoo in a private network (Workers VPC)

A [Workers VPC](https://developers.cloudflare.com/workers-vpc/configuration/vpc-services/) binding sends requests through a Cloudflare Tunnel to a private Odoo. Give the binding to `fromBindings` with the `vpc` option. Vodoo then sends every request through `env.ODOO.fetch()`.

```toml
# wrangler.toml
[[vpc_services]]
binding = "ODOO"
service_id = "<VPC_SERVICE_ID>"

[vars]
ODOO_URL = "https://odoo.internal.example"
ODOO_DATABASE = "production"
ODOO_USERNAME = "billing@example.com"
# ODOO_PASSWORD: npx wrangler secret put ODOO_PASSWORD
```

```ts
import { OdooClient } from "vodoo";

export default {
  async fetch(_request: Request, env: Env): Promise<Response> {
    const client = OdooClient.fromBindings(env, {
      protocol: "json2",
      vpc: env.ODOO,
    });
    const orders = await client.sale.list({ limit: 10 });
    return Response.json({ orders });
  },
};
```

- `ODOO_URL` gives the scheme and the path. Its host becomes the `Host` header and, for `https`, the TLS SNI name. The VPC Service configuration selects the target host and port; the port in `ODOO_URL` is ignored. Use the host name that Odoo expects.
- The `vpc` option accepts any binding with a `fetch(input, init)` method (`OdooVpcBinding`), so the `Fetcher` type from `wrangler types` fits. Vodoo calls `fetch` as a method of the binding. Do not combine `vpc` with `fetch`.
- Record URLs such as `client.projects.url(7)` use `ODOO_URL`, so they contain the private host name.
- When the tunnel cannot reach Odoo, `fetch()` throws. Vodoo reports this as a `NetworkError` (see [Errors](#errors)).

## Transport behavior

The default `protocol: "auto"` lazily tries Odoo 19 JSON-2 authentication and falls back to legacy JSON-RPC under the same conditions as the Python async client. Use `protocol: "json2"` for Odoo 19 to send the requested operation directly, without a detection/authentication request first. Use `protocol: "jsonrpc"` for Odoo 17–18. Custom `headers` are included on every request for all protocols.

The client uses a 30-second timeout and retries only the read methods `search`, `search_read`, `read`, `fields_get`, and `name_search` after a `NetworkError` (two retries with exponential backoff by default). It never retries a write, and it never retries after an HTTP status error or an invalid body. The older `autoDetect: false` constructor option remains as a compatibility alias for `protocol: "jsonrpc"`; new code should use `protocol` or `fromBindings`.

Known date and datetime fields exposed by typed namespaces are JavaScript `Date` values interpreted in UTC. Generic model operations preserve raw Odoo wire values because arbitrary model field types are not known.

Markdown passed through namespace helpers or the exported `Markdown` wrapper is rendered by a dependency-free safe subset: raw markup is escaped and links are limited to safe protocols. Use the exported `HTML` wrapper only for explicitly trusted raw HTML. `create` and `write` process these wrappers at the top level, matching Python's content-wrapper behavior.

Filesystem paths are intentionally absent from the Worker API. `attach` and `documents.upload` accept `Uint8Array`, `ArrayBuffer`, or `Blob`; attachment helpers and `documents.downloadFile` return bytes in memory. Persisting those bytes is the caller's runtime-specific responsibility. Document filenames are sanitized but no directory is created or written.

The documents namespace probes the running server's legacy `documents.folder` versus modern folder-record schema. The timer namespace similarly selects legacy `timer.timer` behavior or Odoo 19 analytic-line timers and handles stop-confirmation wizards. Security password generation uses the Web Crypto API. These paths use only Worker-native globals (`fetch`, `Blob`, `Uint8Array`, `atob`/`btoa`, and `crypto`) and do not import Node runtime modules.

`url(recordId)` remains synchronous. It builds the canonical `/odoo/{model}/{id}` form URL when JSON-2 is explicitly selected or has been selected by an earlier operation, and retains the legacy `/web#...` URL for JSON-RPC or an uninitialized auto-detecting client. URL generation never performs a detection request. Knowledge articles additionally expose `resolveUrl(recordId)` for the asynchronous `article_url` lookup with this transport-aware fallback.

## Errors

Every error tells you if Odoo rejected the call or if the outcome is unknown.

| Error                                                                                                                                        | Meaning                                                                                              | Thrown when                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TransportError` and its subclasses (`OdooUserError`, `OdooValidationError`, `OdooAccessError`, `OdooMissingError`, `OdooAccessDeniedError`) | **Rejected.** Odoo answered with an error. Odoo normally rolled back the call (see the limit below). | JSON-2: a non-2xx response with an Odoo `serialize_exception` body (`name` as `module.Class`, `message`, `arguments`, `debug`). JSON-RPC: a `jsonrpc` response with an `error` object. |
| `UncertainOutcomeError`                                                                                                                      | **Unknown.** Odoo can have applied the call.                                                         | See the `reason` values below.                                                                                                                                                         |

`UncertainOutcomeError.reason` tells why the outcome is unknown:

- `"timeout"`: the request timed out (`timeoutMs`) or was aborted. Class `NetworkError`.
- `"network"`: `fetch()` threw, or the response body could not be read. Class `NetworkError`.
- `"http_status"`: a non-2xx response without an Odoo error body. Examples: a 502, 503, or 504 from a proxy, an HTML error page, a WAF JSON body, or a 3xx redirect. Vodoo never follows a redirect (`redirect: "manual"`), because a followed 301/302/303 turns the POST into a GET. Class `HttpStatusError` with `status`.
- `"invalid_response"`: a 2xx response with a body that is not JSON, a JSON-RPC body with a non-object `error` or without `result`, `error`, and `jsonrpc`, or a `create` result that is not one record ID.
- `"commit_unknown"`: Odoo answered with `psycopg2.OperationalError`, `psycopg2.InterfaceError`, `psycopg2.errors.AdminShutdown`, or `psycopg2.errors.CrashShutdown`. Its database connection broke, possibly during `COMMIT`. The `cause` is the `TransportError`.

Both classes extend `VodooError`. `UncertainOutcomeError` does not extend `TransportError`, so a `catch` for rejections never catches an unknown outcome.

Limit: Odoo runs post-commit hooks after `COMMIT`. If such a hook fails, Odoo answers with an error body although the data is committed. Vodoo cannot tell this case from a rejection. It is rare; for money flows, read the record state before you retry a rejected write.

```ts
import { TransportError, UncertainOutcomeError } from "vodoo";

try {
  await client.sale.confirm(orderId);
} catch (error) {
  if (error instanceof UncertainOutcomeError) {
    // Unknown: read `state` of the order before you send the write again.
  } else if (error instanceof TransportError) {
    // Rejected: Odoo answered with an error and normally rolled back the call.
  }
  throw error;
}
```

With `protocol: "auto"`, a `NetworkError` during detection stops the detection. Other errors, including `HttpStatusError`, select legacy JSON-RPC, as before.

### Breaking changes in 5.0.0

Version 5.0.0 changes how the TypeScript SDK reports errors. Python and Swift do not change.

- `NetworkError` and `HttpStatusError` now extend `UncertainOutcomeError` and so `VodooError`. Before, they extended only `Error`. A `catch` for `VodooError` now also catches timeouts, network failures, and HTTP status errors.
- JSON-2: a non-2xx response without an Odoo error body is now `HttpStatusError`, not `TransportError`. A `catch` for `TransportError` no longer catches a proxy 502, 503, or 504 or a WAF response. Catch `UncertainOutcomeError` for these.
- JSON-2: an Odoo error body must now have the full `serialize_exception` shape. A JSON body with only `name` and `message` is now `HttpStatusError`.
- A 2xx body that is not JSON (or is empty) now throws `UncertainOutcomeError` (`invalid_response`). Before, JSON-2 returned the raw text as a string.
- An invalid `create` result now throws `UncertainOutcomeError` (`invalid_response`), not `TransportError`.
- Legacy JSON-RPC: a body with a non-object `error`, or without `result`, `error`, and `jsonrpc`, now throws `UncertainOutcomeError` (`invalid_response`). Before, it resolved to `undefined`. A method that returns `None` now resolves to `null`, not `undefined`.
- `psycopg2.OperationalError`, `psycopg2.InterfaceError`, `psycopg2.errors.AdminShutdown`, and `psycopg2.errors.CrashShutdown` from Odoo are now `UncertainOutcomeError` (`commit_unknown`), not `TransportError`.
- Redirects are no longer followed. A 3xx response is now `HttpStatusError` with the 3xx `status`. Set `ODOO_URL` to the final URL of Odoo.

## Sale orders and invoices

`client.sale` works on `sale.order`. Values use Odoo field names. Known date fields accept a `Date` (UTC) or an Odoo date string.

```ts
import { Cmd } from "vodoo";

const orderId = await client.sale.create({
  partner_id: 42,
  client_order_ref: "studio-workspace-7",
  origin: "Makespan Studio",
  user_id: 2,
  journal_id: 1,
  // Odoo subscriptions (Enterprise `sale_subscription`) only:
  plan_id: 1,
  start_date: new Date("2026-12-01T00:00:00Z"),
  next_invoice_date: "2026-12-01",
  order_line: [Cmd.create({ product_id: 8, product_uom_qty: 1 })],
});
await client.sale.confirm(orderId); // action_confirm

const orders = await client.sale.list({
  domain: [["client_order_ref", "=", "studio-workspace-7"]],
  fields: ["id", "name", "state", "invoice_ids"],
});
await client.sale.set(orderId, { origin: "renewal" });

// sale.advance.payment.inv wizard, create_invoices; returns draft account.move IDs.
const invoiceIds = await client.sale.createInvoices(orderId);
await client.accountMoves.post(invoiceIds); // action_post
```

- `createInvoices(orderIds, { advancePaymentMethod, wizardValues })` uses `"delivered"` (a regular invoice) by default. It creates the wizard and then runs `create_invoices`. It returns the IDs of the created invoices. After an `UncertainOutcomeError`, read `invoice_ids` of the order before you call it again.
- `accountMoves.post(ids)` returns Odoo's raw result. Read `state` to make sure that the moves are posted.
- `get(id)` reads one order with detail fields. `set(id, values)` writes one order.

## Development

The source manifest is intentionally marked private and has no hard-coded version. `scripts/stage_typescript_package.py` creates a publishable manifest from the repository git-tag version. CI verifies the staged tarball, and the release workflow publishes it to npm alongside PyPI.

```bash
uv run python -m tools.codegen check
pnpm --dir packages/typescript typecheck
pnpm --dir packages/typescript test
pnpm --dir packages/typescript build
```

The native Vitest live suite reports 75 independently named Community scenarios per Odoo version and 107 Enterprise scenarios. It covers transport, projects, tasks, CRM, activities, security, binary data, account moves, errors, helpdesk, knowledge, documents, and timers. Public pull-request CI runs the Community Odoo 17–19 matrix; Enterprise compatibility runs only in the protected, main-branch `enterprise-ci` environment.

Python and TypeScript also consume the same normative fixture at `conformance/fixtures/v1.json`. Their hermetic tests independently verify JSON-RPC/JSON-2 request semantics, normalization, and errors. Date and binary rows are neutral cross-runtime vectors; TypeScript runs them through its production codecs, while Python uses a test-local stdlib adapter because it has no standalone codec API.

```bash
# After provisioning an integration instance:
set -a
source tests/integration/.env.test.19
set +a
pnpm --dir packages/typescript typecheck:integration
pnpm --dir packages/typescript test:integration
```
