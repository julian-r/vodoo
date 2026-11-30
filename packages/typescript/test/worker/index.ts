import {
  Cmd,
  OdooClient,
  TransportError,
  UncertainOutcomeError,
  formatOdooDate,
  type OdooVpcBinding,
  type OdooWorkerBindings,
} from "../../src/index.js";

interface Env extends OdooWorkerBindings {
  ODOO: OdooVpcBinding;
}

/** A minimal Odoo 19 JSON-2 server behind the fake VPC binding. */
function fakeOdoo(request: Request): Response {
  const url = new URL(request.url);
  if (request.headers.get("authorization") !== "bearer unused") {
    return Response.json(
      { name: "werkzeug.exceptions.Unauthorized", message: "bad key" },
      { status: 401 },
    );
  }
  switch (url.pathname) {
    case "/json/2/res.partner/search_read":
      return Response.json([{ id: 11, host: url.host }]);
    case "/json/2/sale.order/create":
      return Response.json(
        {
          name: "odoo.exceptions.ValidationError",
          message: "Missing customer",
          arguments: ["Missing customer"],
          context: {},
          debug: "",
        },
        { status: 422 },
      );
    case "/json/2/sale.order/action_confirm":
      // If followed, the redirect target answers 2xx like a successful call.
      return Response.redirect(
        new URL("/json/2/res.partner/search_read", url).toString(),
        302,
      );
    default:
      return new Response("<html>Bad Gateway</html>", { status: 502 });
  }
}

async function errorSummary(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (error) {
    return {
      name: (error as Error).name,
      uncertain: error instanceof UncertainOutcomeError,
      rejected: error instanceof TransportError,
      reason: error instanceof UncertainOutcomeError ? error.reason : null,
    };
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname.startsWith("/json/2/")) {
      return fakeOdoo(request);
    }
    const client = OdooClient.fromBindings(env, { protocol: "json2" });
    const vpcClient = OdooClient.fromBindings(
      { ...env, ODOO_URL: "https://odoo.internal.example" },
      { protocol: "json2", vpc: env.ODOO },
    );
    return Response.json({
      url: client.projects.url(7),
      command: Cmd.set([2, 3]),
      date: formatOdooDate(new Date("2026-09-20T23:30:00Z")),
      vpcRead: await vpcClient.searchRead("res.partner"),
      vpcRejected: await errorSummary(vpcClient.sale.create({ partner_id: 0 })),
      vpcUncertain: await errorSummary(
        vpcClient.sale.set(1, { origin: "studio" }),
      ),
      vpcRedirect: await errorSummary(vpcClient.sale.confirm(1)),
    });
  },
};
