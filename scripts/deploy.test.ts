import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse, type ParseError } from "jsonc-parser";
import { aiGatewayPlan, buildCommands, generateConfigs, validateConfig } from "./deploy.ts";
import type {
  BaseConfigs,
  DeploymentConfig,
  GeneratedConfigs,
  ProdWranglerConfig,
} from "./deployment-config.ts";

const validConfig: DeploymentConfig = {
  accountId: "0123456789abcdef0123456789abcdef",
  publicBaseUrl: null,
  workers: {
    router: { name: "acme-cloudflare-os", route: { customDomain: "os.example.com" } },
    workshop: { name: "acme-cloudflare-os-backend" },
    context: { name: "acme-cloudflare-os-context" },
    scheduler: { name: "acme-cloudflare-os-scheduler" },
    github: { name: "acme-cloudflare-os-github" },
    google: { name: "acme-cloudflare-os-google" },
    pdfRenderer: { name: "acme-cloudflare-os-pdf-renderer" },
    slack: { name: "acme-cloudflare-os-slack" },
    customGatekeeper: { name: "acme-cloudflare-os-custom" },
    book: { name: "acme-cloudflare-os-book" },
    mcpPortal: { name: "acme-cloudflare-os-mcp-portal" },
    errorReporter: { name: "acme-cloudflare-os-errors" },
  },
  access: {
    issuer: "https://acme.cloudflareaccess.com",
    audience: "access-audience",
    admins: ["admin@example.com"],
  },
  aiGateway: {
    enabled: true,
    name: "cloudflare-os",
    accountId: null,
    providers: ["anthropic", "cloudflare"],
  },
  context: {
    sharingDomain: null,
    kvNamespaceId: "context-kv-id",
    artifacts: { enabled: true, namespace: "acme-context-collections" },
  },
  customGatekeeper: { name: "Acme", message: "Use the company handbook." },
  book: {
    displayName: "Acme Book",
    repo: { owner: "acme", name: "acme", branch: "main", path: "docs/book" },
  },
  google: { driveAccess: "read" },
  mcpPortal: {
    url: "https://mcp.example.com/mcp",
    displayName: "Acme MCP Portal",
    auth: "oauth",
    trustAnnotations: false,
  },
  errorReporting: { enabled: true, environment: "production", release: "abc123" },
  resources: {
    blueprintsKvNamespaceId: "blueprints-kv-id",
    avatarsKvNamespaceId: "avatars-kv-id",
    blueprintContentBucket: "cloudflare-os-blueprints",
  },
  observability: {
    enabled: true,
    headSamplingRate: 0.5,
    logs: { invocationLogs: false },
    traces: { enabled: true, headSamplingRate: 0.25 },
  },
};

/**
 * A copy of {@link validConfig} with `mutate` applied, typed loosely on purpose.
 *
 * Most of these variants assign something `DeploymentConfig` forbids, which is exactly what
 * `validateConfig` exists to catch: `deployment.jsonc` is hand-edited JSONC with no schema behind
 * it, so the type describes the valid shape rather than guaranteeing what is on disk.
 */
function variant(mutate: (config: Record<string, any>) => void): DeploymentConfig {
  const config = structuredClone(validConfig) as Record<string, any>;
  mutate(config);
  return config as DeploymentConfig;
}

// Read from disk rather than inlined, including the Error Reporter's: deploy.ts derives every
// generated config from these files, so a copy here could drift from what actually ships.
async function baseConfigs(): Promise<BaseConfigs> {
  return {
    router: await baseConfig("../cloudflare-os/packages/router/wrangler.jsonc"),
    workshop: await baseConfig("../cloudflare-os/packages/workshop-backend/wrangler.jsonc"),
    context: await baseConfig("../cloudflare-os/packages/gatekeeper-context/wrangler.jsonc"),
    scheduler: await baseConfig("../cloudflare-os/packages/gatekeeper-scheduler/wrangler.jsonc"),
    github: await baseConfig("../cloudflare-os/packages/gatekeeper-github/wrangler.jsonc"),
    google: await baseConfig("../cloudflare-os/packages/gatekeeper-google/wrangler.jsonc"),
    pdfRenderer: await baseConfig("../cloudflare-os/packages/pdf-renderer/wrangler.jsonc"),
    slack: await baseConfig("../cloudflare-os/packages/gatekeeper-slack/wrangler.jsonc"),
    customGatekeeper: await baseConfig("../packages/custom-gatekeeper/wrangler.jsonc"),
    book: await baseConfig("../packages/gatekeeper-book/wrangler.jsonc"),
    mcpPortal: await baseConfig(
      "../cloudflare-os/packages/gatekeeper-mcp-portal/wrangler.jsonc"),
    errorReporter: await baseConfig("../packages/error-reporter/wrangler.jsonc"),
  };
}

// Parsed the way `deploy.ts` parses it, errors included. Swallowing them would let a base config
// that the deploy cannot read still pass these tests on a best-effort parse -- which is how the
// Scheduler's trailing commas hid: nine parse errors, and a config object that still looked usable.
async function baseConfig(path: string): Promise<ProdWranglerConfig> {
  const errors: ParseError[] = [];
  const result = parse(
    await readFile(new URL(path, import.meta.url), "utf8"),
    errors,
    { allowTrailingComma: true },
  ) as ProdWranglerConfig;
  assert.deepEqual(errors, [], `${path} did not parse cleanly`);
  return result;
}

/** The Context data-isolation boundary carried by the Workshop's Gatekeeper binding. */
function sharingDomain(generated: GeneratedConfigs): unknown {
  return generated.workshop.services!
    .find((service) => service.binding === "GATEKEEPER_CONTEXT")!.props!.sharingDomain;
}

test("rejects deployment placeholders", () => {
  assert.throws(
    () => validateConfig(variant((c) => { c.accountId = "<CLOUDFLARE_ACCOUNT_ID>"; })),
    /placeholder/i);
});

test("rejects destructive or malformed deployment values", () => {
  const duplicateWorkers = structuredClone(validConfig);
  duplicateWorkers.workers.context.name = duplicateWorkers.workers.workshop.name;
  assert.throws(() => validateConfig(duplicateWorkers), /unique/i);

  assert.throws(
    () => validateConfig(variant((c) => { c.observability.enabled = "true"; })), /boolean/i);

  assert.throws(
    () => validateConfig(variant((c) => {
      c.workers.router.route.customDomain = "os.example.com/path";
    })), /hostname/i);

  assert.throws(
    () => validateConfig(variant((c) => { c.context.sharingDomain = ""; })),
    /sharingDomain must be null or a non-empty string/i);

  assert.throws(
    () => validateConfig(variant((c) => { c.access.issuer += "/team"; })), /issuer.*origin/i);

  assert.throws(
    () => validateConfig(variant((c) => { c.access.audience = "   "; })), /audience/i);

  assert.throws(
    () => validateConfig(variant((c) => { c.access.audience = " access-audience "; })), /audience/i);

  assert.throws(
    () => validateConfig(variant((c) => { c.access.admins = ["bad-address"]; })), /email/i);

  assert.throws(
    () => validateConfig(variant((c) => {
      c.observability.traces.headSamplingRate = 2;
    })), /sampling/i);

  assert.throws(
    () => validateConfig(variant((c) => { c.context.artifacts.enabled = "true"; })),
    /Artifacts enabled.*boolean/i);

  assert.throws(
    () => validateConfig(variant((c) => { c.context.artifacts = null; })),
    /Artifacts configuration.*object/i);

  assert.throws(
    () => validateConfig(variant((c) => { c.context.artifacts = []; })),
    /Artifacts configuration.*object/i);

  assert.throws(
    () => validateConfig(variant((c) => { c.context.artifacts.namespace = null; })),
    /namespace must be omitted/i);

  assert.throws(
    () => validateConfig(variant((c) => { c.context.artifacts.namespace = "context/collections"; })),
    /namespace must be omitted/i);
});

test("rejects AI Gateway keys that no longer do anything", () => {
  // A silently-ignored workersAi block is how a deploy succeeds with an empty model picker.
  assert.throws(
    () => validateConfig(variant((c) => { c.aiGateway.workersAi = { mode: "gateway" }; })),
    /aiGateway\.workersAi does nothing/i);
  // Even with AI off: the key means the operator believes it still does something.
  assert.throws(
    () => validateConfig(variant((c) => {
      c.aiGateway = { enabled: false, workersAi: { mode: "direct" } };
    })),
    /aiGateway\.workersAi does nothing/i);
});

test("rejects malformed AI Gateway providers and account", () => {
  assert.throws(
    () => validateConfig(variant((c) => { c.aiGateway.providers = []; })),
    /Missing required deployment value: aiGateway.providers/);

  assert.throws(
    () => validateConfig(variant((c) => { c.aiGateway.providers = ["anthropic", "mistral"]; })),
    /providers must be a non-empty subset/i);

  assert.throws(
    () => validateConfig(variant((c) => { c.aiGateway.accountId = "not-an-account"; })),
    /aiGateway.accountId must be null or 32 hexadecimal/i);
});

test("generates Access-mode Workshop, Context, and custom Gatekeeper configs", async () => {
  const generated = generateConfigs(validConfig, await baseConfigs());
  const vars = generated.workshop.vars!;

  assert.equal(generated.workshop.name, "acme-cloudflare-os-backend");
  assert.deepEqual(vars.ADMINS, ["admin@example.com"]);
  assert.equal(vars.CF_ACCESS_ISS, validConfig.access.issuer);
  assert.equal(vars.CF_ACCESS_AUD, validConfig.access.audience);
  assert.equal(vars.PUBLIC_BASE_URL, "https://os.example.com");
  assert.equal(vars.CF_AI_GATEWAY, "cloudflare-os");
  assert.equal(vars.CF_AI_GATEWAY_PROVIDERS, "anthropic,cloudflare");
  assert.deepEqual(generated.workshop.ai, { binding: "WORKERS_AI" });
  assert.deepEqual(generated.workshop.services, [
    {
      binding: "ERROR_REPORTER",
      service: "acme-cloudflare-os-errors",
      entrypoint: "ErrorReporter",
      props: {
        service: "acme-cloudflare-os-backend",
        environment: "production",
        release: "abc123",
      },
    },
    {
      binding: "GATEKEEPER_CONTEXT",
      service: "acme-cloudflare-os-context",
      entrypoint: "GatekeeperVendor",
      props: { sharingDomain: "https://os.example.com" },
    },
    {
      binding: "GATEKEEPER_SCHEDULER",
      service: "acme-cloudflare-os-scheduler",
      entrypoint: "GatekeeperVendor",
    },
    {
      binding: "GATEKEEPER_GITHUB",
      service: "acme-cloudflare-os-github",
      entrypoint: "GatekeeperVendor",
    },
    {
      binding: "GATEKEEPER_GOOGLE",
      service: "acme-cloudflare-os-google",
      entrypoint: "GatekeeperVendor",
    },
    {
      binding: "GATEKEEPER_SLACK",
      service: "acme-cloudflare-os-slack",
      entrypoint: "GatekeeperVendor",
    },
    {
      binding: "GATEKEEPER_CUSTOM",
      service: "acme-cloudflare-os-custom",
      entrypoint: "GatekeeperVendor",
    },
    {
      binding: "GATEKEEPER_BOOK",
      service: "acme-cloudflare-os-book",
      entrypoint: "GatekeeperVendor",
    },
    {
      binding: "GATEKEEPER_MCP_PORTAL",
      service: "acme-cloudflare-os-mcp-portal",
      entrypoint: "GatekeeperVendor",
    },
  ]);
  assert.deepEqual(generated.workshop.kv_namespaces, [
    { binding: "BLUEPRINTS", id: "blueprints-kv-id" },
    { binding: "AVATARS", id: "avatars-kv-id" },
  ]);
  assert.equal(generated.workshop.r2_buckets![0].bucket_name, "cloudflare-os-blueprints");
  assert.equal(generated.context.name, "acme-cloudflare-os-context");
  assert.equal(generated.context.kv_namespaces![0].id, "context-kv-id");
  assert.deepEqual(generated.context.artifacts, [{
    binding: "ARTIFACTS",
    namespace: "acme-context-collections",
  }]);
  assert.equal(generated.customGatekeeper.name, "acme-cloudflare-os-custom");
  assert.deepEqual(generated.customGatekeeper.vars, {
    CUSTOM_NAME: "Acme",
    CUSTOM_MESSAGE: "Use the company handbook.",
  });
  assert.equal(generated.errorReporter!.name, "acme-cloudflare-os-errors");
  assert.deepEqual(generated.workshop.observability!.logs, {
    invocation_logs: false,
  });
  assert.deepEqual(generated.workshop.observability!.traces, {
    enabled: true,
    head_sampling_rate: 0.25,
  });
  assert.equal(generated.workshop.services!.some(
    (service) => service.binding === "FRONTEND_ERROR_REPORTER"), false);
});

test("gives the router the public route, the frontend, and every service binding", async () => {
  const bases = await baseConfigs();
  const generated = generateConfigs(validConfig, bases);

  assert.equal(generated.router.name, "acme-cloudflare-os");
  assert.equal(generated.router.workers_dev, false);
  assert.deepEqual(generated.router.routes, [{ pattern: "os.example.com", custom_domain: true }]);
  // No entrypoint on any Gatekeeper: the router forwards whole HTTP requests rather than making
  // vendor RPC calls, and the binding name is what selects the /gatekeeper/<name> path.
  assert.deepEqual(generated.router.services, [
    { binding: "WORKSHOP_BACKEND", service: "acme-cloudflare-os-backend" },
    { binding: "GATEKEEPER_CONTEXT", service: "acme-cloudflare-os-context" },
    { binding: "GATEKEEPER_SCHEDULER", service: "acme-cloudflare-os-scheduler" },
    { binding: "GATEKEEPER_GITHUB", service: "acme-cloudflare-os-github" },
    { binding: "GATEKEEPER_GOOGLE", service: "acme-cloudflare-os-google" },
    { binding: "GATEKEEPER_SLACK", service: "acme-cloudflare-os-slack" },
    { binding: "GATEKEEPER_CUSTOM", service: "acme-cloudflare-os-custom" },
    { binding: "GATEKEEPER_BOOK", service: "acme-cloudflare-os-book" },
    { binding: "GATEKEEPER_MCP_PORTAL", service: "acme-cloudflare-os-mcp-portal" },
  ]);
  // Inherited untouched: the base config already carries the ASSETS binding, the SPA fallback, and
  // the /gatekeeper/* prefix an OAuth Gatekeeper redirect needs.
  assert.deepEqual(generated.router.assets, bases.router.assets);
  assert.equal(generated.router.assets!.binding, "ASSETS");
  assert.equal(generated.router.assets!.directory, "../workshop-frontend/dist");
  assert.ok(generated.router.assets!.run_worker_first!.includes("/gatekeeper/*"),
    JSON.stringify(generated.router.assets));
});

/**
 * The hosted deploy preinstalls this one on every fresh instance (`PREINSTALL` in
 * cloudflare-os/scripts/release/manifest-lib.ts), so a starter that skipped it would not be the same
 * topology: a migrated instance would show none of its existing schedules, and the
 * Durable Objects holding them would be orphaned behind a Worker nothing is bound to.
 */
test("deploys the ambient Scheduler Gatekeeper the hosted flow preinstalls", async () => {
  const bases = await baseConfigs();
  const generated = generateConfigs(validConfig, bases);

  assert.equal(generated.scheduler.name, "acme-cloudflare-os-scheduler");
  // Reached by both, for the two different things a Gatekeeper does: vendor RPC from the backend,
  // and whole HTTP requests under /gatekeeper/scheduler from the router.
  assert.deepEqual(
    generated.workshop.services!.find((service) => service.binding === "GATEKEEPER_SCHEDULER"),
    {
      binding: "GATEKEEPER_SCHEDULER",
      service: "acme-cloudflare-os-scheduler",
      entrypoint: "GatekeeperVendor",
    });
  assert.deepEqual(
    generated.router.services!.find((service) => service.binding === "GATEKEEPER_SCHEDULER"),
    { binding: "GATEKEEPER_SCHEDULER", service: "acme-cloudflare-os-scheduler" });

  // Its Durable Object history has to arrive verbatim: those classes are where the schedules live.
  assert.deepEqual(generated.scheduler.migrations, bases.scheduler.migrations);
  assert.ok(generated.scheduler.migrations!.length > 0, "scheduler lost its DO migrations");
  // No configuration surface of its own -- which is what makes it installable with no user input
  // upstream, and deployable here from nothing but a Worker name.
  assert.equal(generated.scheduler.vars, undefined);
  assert.equal(generated.scheduler.kv_namespaces, undefined);
  assert.equal(generated.scheduler.secrets, undefined);

  const builds = buildCommands(validConfig)
    .map(({ args }) => args)
    .filter((args) => args.includes("@gadgets/gatekeeper-scheduler"));
  assert.deepEqual(builds.map((args) => args.at(-1)), ["build:app", "build"]);
});

test("points the GitHub Gatekeeper at the public origin and its OAuth App", async () => {
  const bases = await baseConfigs();
  const generated = generateConfigs(validConfig, bases);

  assert.equal(generated.github.name, "acme-cloudflare-os-github");
  // Its fetch handler throws on any request whose path does not start with BASE_URL's path, and
  // builds the OAuth callback from it. The committed default is a localhost dev value, so an
  // unset BASE_URL is not a missing nicety -- it is every forwarded request failing.
  assert.deepEqual(generated.github.vars, {
    BASE_URL: "https://os.example.com/gatekeeper/github",
  });
  // The GitHub OAuth App's registered callback URL has to be this exact string.
  assert.equal(`${generated.github.vars!.BASE_URL}/oauth`,
    "https://os.example.com/gatekeeper/github/oauth");
  assert.deepEqual(generated.github.secrets, { required: ["CLIENT_ID", "CLIENT_SECRET"] });

  // Reached by both, for the two things this Gatekeeper does: vendor RPC from the backend, and the
  // OAuth callback, which arrives as a whole HTTP request under /gatekeeper/github.
  assert.deepEqual(
    generated.workshop.services!.find((service) => service.binding === "GATEKEEPER_GITHUB"),
    {
      binding: "GATEKEEPER_GITHUB",
      service: "acme-cloudflare-os-github",
      entrypoint: "GatekeeperVendor",
    });
  assert.deepEqual(
    generated.router.services!.find((service) => service.binding === "GATEKEEPER_GITHUB"),
    { binding: "GATEKEEPER_GITHUB", service: "acme-cloudflare-os-github" });

  // Verbatim: `UserAccount` is where each user's OAuth grant lives, so a lost migration history is
  // every connected account disconnected.
  assert.deepEqual(generated.github.migrations, bases.github.migrations);
  assert.ok(generated.github.migrations!.length > 0, "github gatekeeper lost its DO migrations");

  // Its UI is a configurator, and its `build` is the type check alone -- `build:configurator` is
  // what writes the bundle that check reads.
  const builds = buildCommands(validConfig)
    .map(({ args }) => args)
    .filter((args) => args.includes("@gadgets/github-gatekeeper"));
  assert.deepEqual(builds.map((args) => args.at(-1)), ["build:configurator", "build"]);
});

test("follows the public origin when the router moves to workers.dev", async () => {
  // BASE_URL is derived, not configured, so it cannot drift from the origin the router answers on:
  // a mismatch is a redirect_uri_mismatch at GitHub, or a Gatekeeper that throws on every request.
  const onWorkersDev = variant((c) => {
    c.workers.router.route = { workersDev: true };
    c.publicBaseUrl = "https://acme-cloudflare-os.acme.workers.dev";
  });

  const generated = generateConfigs(onWorkersDev, await baseConfigs());

  assert.equal(generated.github.vars!.BASE_URL,
    "https://acme-cloudflare-os.acme.workers.dev/gatekeeper/github");
});

test("gives the Book Gatekeeper its repository, its secret, and its schedule", async () => {
  const bases = await baseConfigs();
  const generated = generateConfigs(validConfig, bases);

  assert.equal(generated.book.name, "acme-cloudflare-os-book");
  assert.deepEqual(generated.book.vars, {
    BOOK_DISPLAY_NAME: "Acme Book",
    BOOK_REPO_OWNER: "acme",
    BOOK_REPO_NAME: "acme",
    BOOK_REPO_BRANCH: "main",
    BOOK_REPO_PATH: "docs/book",
  });
  // Declared so wrangler refuses a Worker whose first cron tick would fail on a missing credential.
  assert.deepEqual(generated.book.secrets, { required: ["GITHUB_TOKEN"] });
  // The cadence belongs to the mirror, not the deployment: it survives generation untouched and
  // nothing in deployment.jsonc can reach it.
  assert.deepEqual(generated.book.triggers, bases.book.triggers);
  assert.deepEqual(generated.book.triggers!.crons, ["*/5 * * * *"]);
});

test("trims a trailing slash from the mirrored path", async () => {
  // The sync builds its prefix as `${path}/`, so a trailing slash here would produce "docs/book//".
  const trailing = variant((c) => { c.book.repo.path = "docs/book/"; });
  const generated = generateConfigs(trailing, await baseConfigs());
  assert.equal(generated.book.vars!.BOOK_REPO_PATH, "docs/book");
});

/**
 * Gmail, Docs, Sheets, Slides, Drive, Calendar, Chat and BigQuery arrive together: they are
 * resource types of one vendor behind one OAuth client, so there is nothing here that selects among
 * them. Which ones users may reach is runtime policy in /admin, which opts resources *out* of an
 * offer every bound Gatekeeper makes by default
 * (cloudflare-os/packages/workshop-backend/src/admin-config.ts).
 */
test("gives the Google Gatekeeper one OAuth client and the base URL it redirects to", async () => {
  const bases = await baseConfigs();
  const generated = generateConfigs(validConfig, bases);

  assert.equal(generated.google.name, "acme-cloudflare-os-google");
  // Both halves of the OAuth flow hang off this: the redirect URI registered with Google is this
  // value plus "/oauth", and its pathname is the base path the Worker answers on. The upstream
  // default is a localhost dev URL, so an absent value is a working deploy that redirects users to
  // their own machine.
  assert.deepEqual(generated.google.vars, {
    BASE_URL: "https://os.example.com/gatekeeper/google",
    GOOGLE_DRIVE_ACCESS: "read",
  });
  assert.deepEqual(generated.google.secrets, { required: ["CLIENT_ID", "CLIENT_SECRET"] });

  // Reached by both, for the two different things this Gatekeeper does: vendor RPC from the
  // backend, and whole HTTP requests -- the OAuth callback -- from the router.
  assert.deepEqual(
    generated.workshop.services!.find((service) => service.binding === "GATEKEEPER_GOOGLE"),
    {
      binding: "GATEKEEPER_GOOGLE",
      service: "acme-cloudflare-os-google",
      entrypoint: "GatekeeperVendor",
    });
  assert.deepEqual(
    generated.router.services!.find((service) => service.binding === "GATEKEEPER_GOOGLE"),
    { binding: "GATEKEEPER_GOOGLE", service: "acme-cloudflare-os-google" });

  // Every connected account and its refresh token lives in these Durable Objects, so the migration
  // history has to arrive verbatim: a redeploy that dropped a tag would strand them all.
  assert.deepEqual(generated.google.migrations, bases.google.migrations);
  assert.ok(generated.google.migrations!.length > 0, "google lost its DO migrations");

  // google.ts imports the generated configurator bundles, so the codegen runs before the type check
  // that reads them.
  const builds = buildCommands(validConfig)
    .map(({ args }) => args)
    .filter((args) => args.includes("@gadgets/google-gatekeeper"));
  assert.deepEqual(builds.map((args) => args.at(-1)), ["build:configurator", "build"]);
});

test("points the Google Gatekeeper's PDF_RENDERER at this deployment's renderer", async () => {
  const bases = await baseConfigs();
  const generated = generateConfigs(validConfig, bases);

  // Upstream's base binds the Worker by its upstream name, "pdf-renderer". Left as is, the binding
  // names a Worker this deployment never deploys, and Cloudflare refuses the Google upload.
  assert.deepEqual(generated.google.services, [{
    binding: "PDF_RENDERER",
    service: "acme-cloudflare-os-pdf-renderer",
    entrypoint: "PdfRenderer",
  }]);

  assert.equal(generated.pdfRenderer.name, "acme-cloudflare-os-pdf-renderer");
  assert.equal(generated.pdfRenderer.account_id, validConfig.accountId);
  // No route of its own, like every Worker but the router.
  assert.equal(generated.pdfRenderer.workers_dev, false);
  assert.equal(generated.pdfRenderer.preview_urls, false);
  assert.equal(generated.pdfRenderer.routes, undefined);
  // PDFium's CPU budget and the wasm module rule are what make it render at all.
  assert.deepEqual(generated.pdfRenderer.limits, bases.pdfRenderer.limits);
  assert.deepEqual(generated.pdfRenderer.rules, bases.pdfRenderer.rules);
});

test("writes the Drive access cap the deployment chose, and refuses anything else", async () => {
  const bases = await baseConfigs();
  // Upstream's in-code default is "write", so the var is written either way: an unset one would
  // follow whatever the submodule defaults to.
  const write = generateConfigs(variant((c) => { c.google.driveAccess = "write"; }), bases);
  assert.equal(write.google.vars!.GOOGLE_DRIVE_ACCESS, "write");
  // Upstream reads every value but "write" as read-only, so a typo would deploy silently.
  assert.throws(
    () => generateConfigs(variant((c) => { c.google.driveAccess = "wirte"; }), bases),
    /google.driveAccess must be one of read, write/);
  assert.throws(
    () => generateConfigs(variant((c) => { delete c.google; }), bases),
    /google.driveAccess/);
});

test("refuses a base config that binds a Worker this deployment does not deploy", async () => {
  const bases = await baseConfigs();
  bases.google.services = [
    ...bases.google.services!,
    { binding: "SOMETHING_NEW", service: "something-new" },
  ];
  assert.throws(
    () => generateConfigs(validConfig, bases),
    /binds SOMETHING_NEW to "something-new", a Worker this deployment does not deploy/);
});

test("gives the Slack Gatekeeper one Slack app and the base URL it redirects to", async () => {
  const bases = await baseConfigs();
  const generated = generateConfigs(validConfig, bases);

  assert.equal(generated.slack.name, "acme-cloudflare-os-slack");
  // Same shape as GitHub's and Google's, and load-bearing for the same two reasons: the redirect
  // URL registered with the Slack app is this value plus "/oauth", and `fetch` throws outright on
  // any request whose path does not start with its pathname.
  assert.deepEqual(generated.slack.vars, { BASE_URL: "https://os.example.com/gatekeeper/slack" });
  assert.deepEqual(generated.slack.secrets, { required: ["CLIENT_ID", "CLIENT_SECRET"] });

  // Vendor RPC from the backend; whole HTTP requests -- the OAuth callback -- from the router.
  assert.deepEqual(
    generated.workshop.services!.find((service) => service.binding === "GATEKEEPER_SLACK"),
    {
      binding: "GATEKEEPER_SLACK",
      service: "acme-cloudflare-os-slack",
      entrypoint: "GatekeeperVendor",
    });
  assert.deepEqual(
    generated.router.services!.find((service) => service.binding === "GATEKEEPER_SLACK"),
    { binding: "GATEKEEPER_SLACK", service: "acme-cloudflare-os-slack" });

  // Four classes here rather than GitHub's one: the per-user `UserAccount` plus a Durable Object
  // per grant granularity. Dropping a tag would strand every connected account and every grant.
  assert.deepEqual(generated.slack.migrations, bases.slack.migrations);
  assert.ok(generated.slack.migrations!.length > 0, "slack lost its DO migrations");

  // slack.ts imports three generated configurator bundles -- workspace, conversation, thread -- so
  // the codegen runs before the type check that reads them.
  const builds = buildCommands(validConfig)
    .map(({ args }) => args)
    .filter((args) => args.includes("@gadgets/slack-gatekeeper"));
  assert.deepEqual(builds.map((args) => args.at(-1)), ["build:configurator", "build"]);
});

test("points the MCP Portal Gatekeeper at the organization's portal", async () => {
  const bases = await baseConfigs();
  const generated = generateConfigs(validConfig, bases);

  assert.equal(generated.mcpPortal.name, "acme-cloudflare-os-mcp-portal");
  assert.deepEqual(generated.mcpPortal.vars, {
    // The Gatekeeper has no route of its own, so the portal's OAuth redirect has to come back
    // through the router, on the path the GATEKEEPER_MCP_PORTAL binding serves.
    BASE_URL: "https://os.example.com/gatekeeper/mcp-portal",
    MCP_PORTAL_URL: "https://mcp.example.com/mcp",
    MCP_PORTAL_NAME: "Acme MCP Portal",
    MCP_PORTAL_AUTH: "oauth",
    MCP_PORTAL_TRUST_ANNOTATIONS: "false",
    MCP_ALLOW_INSECURE: "false",
  });
  // Under oauth there is no deployment-held credential to demand.
  assert.equal(generated.mcpPortal.secrets, undefined);

  // Those Durable Objects hold each user's portal credentials and transport session, so their
  // migration history has to arrive verbatim.
  assert.deepEqual(generated.mcpPortal.migrations, bases.mcpPortal.migrations);
  assert.ok(generated.mcpPortal.migrations!.length > 0, "mcp-portal lost its DO migrations");
  // OAuth discovery follows a WWW-Authenticate header and then an issuer, both chosen by the far
  // side. This flag is what makes workerd refuse reserved IP ranges *after* DNS resolution, which
  // no hostname check can do -- so it survives generation.
  assert.ok(generated.mcpPortal.compatibility_flags!.includes("global_fetch_strictly_public"),
    JSON.stringify(generated.mcpPortal.compatibility_flags));

  const builds = buildCommands(validConfig)
    .map(({ args }) => args)
    .filter((args) => args.includes("@gadgets/mcp-portal-gatekeeper"));
  assert.deepEqual(builds.map((args) => args.at(-1)), ["build:configurator", "build"]);
});

test("derives the portal redirect from a workersDev origin too", async () => {
  const onWorkersDev = variant((c) => {
    c.workers.router.route = { workersDev: true };
    c.publicBaseUrl = "https://acme-cloudflare-os.acme.workers.dev";
  });

  const generated = generateConfigs(onWorkersDev, await baseConfigs());

  assert.equal(generated.mcpPortal.vars!.BASE_URL,
    "https://acme-cloudflare-os.acme.workers.dev/gatekeeper/mcp-portal");
});

test("demands the portal bearer secret only under token auth", async () => {
  const bases = await baseConfigs();

  const token = generateConfigs(
    variant((c) => { c.mcpPortal.auth = "token"; }), bases);
  assert.equal(token.mcpPortal.vars!.MCP_PORTAL_AUTH, "token");
  // Declared so wrangler refuses a Worker that would present no credential to a portal expecting
  // one -- the same reason the Book declares GITHUB_TOKEN.
  assert.deepEqual(token.mcpPortal.secrets, { required: ["MCP_PORTAL_TOKEN"] });

  const anonymous = generateConfigs(
    variant((c) => { c.mcpPortal.auth = "none"; }), bases);
  assert.equal(anonymous.mcpPortal.secrets, undefined);
});

test("carries an explicit annotation-trust decision to the Worker", async () => {
  const bases = await baseConfigs();

  // Omitted is the same as false: a portal relays annotations its administrator never reviewed.
  const omitted = generateConfigs(
    variant((c) => { delete c.mcpPortal.trustAnnotations; }), bases);
  assert.equal(omitted.mcpPortal.vars!.MCP_PORTAL_TRUST_ANNOTATIONS, "false");

  const trusted = generateConfigs(
    variant((c) => { c.mcpPortal.trustAnnotations = true; }), bases);
  assert.equal(trusted.mcpPortal.vars!.MCP_PORTAL_TRUST_ANNOTATIONS, "true");
});

/**
 * Every case here is one `readPortalConfig()` answers with null, which hides the connector instead
 * of failing: the Workshop would simply not list it, and nothing in the deploy output would say
 * why. Catching them at check time is the whole point of duplicating its rules.
 */
test("rejects a portal endpoint the Gatekeeper would silently refuse", () => {
  assert.throws(
    () => validateConfig(variant((c) => { c.mcpPortal.url = "http://mcp.example.com/mcp"; })),
    /mcpPortal.url must be https/i);

  assert.throws(
    () => validateConfig(variant((c) => { c.mcpPortal.url = "mcp.example.com/mcp"; })),
    /mcpPortal.url must be the portal's MCP endpoint/i);

  // URL userinfo is an ambient credential, and this endpoint is persisted on accounts and handed
  // back to configurator frames.
  assert.throws(
    () => validateConfig(variant((c) => {
      c.mcpPortal.url = "https://user:secret@mcp.example.com/mcp";
    })),
    /must not carry a username or password/i);

  // A fragment on a resource URL is the per-grant tool scope, which the Gatekeeper mints itself.
  assert.throws(
    () => validateConfig(variant((c) => {
      c.mcpPortal.url = "https://mcp.example.com/mcp#server=github";
    })),
    /no #fragment/i);

  assert.throws(
    () => validateConfig(variant((c) => { c.mcpPortal.auth = "bearer"; })),
    /mcpPortal.auth must be one of oauth, none, token/i);

  assert.throws(
    () => validateConfig(variant((c) => { c.mcpPortal.trustAnnotations = "true"; })),
    /trustAnnotations must be a boolean/i);

  assert.throws(
    () => validateConfig(variant((c) => { delete c.mcpPortal.url; })),
    /Missing required deployment value: mcpPortal.url/);

  // A query string is legitimate -- "?codemode=off" is how a default-on portal is made to expose
  // its upstream tools directly -- so it stays valid, and stays part of the endpoint identity.
  const withQuery = variant((c) => { c.mcpPortal.url = "https://mcp.example.com/mcp?codemode=off"; });
  assert.equal(validateConfig(withQuery).mcpPortal.url, "https://mcp.example.com/mcp?codemode=off");
});

test("keeps every Worker behind the router off the public internet", async () => {
  const generated = generateConfigs(validConfig, await baseConfigs());
  const workers = Object.entries(generated) as [string, ProdWranglerConfig][];

  for (const [name, worker] of workers) {
    if (name !== "router") {
      assert.equal(worker.workers_dev, false, `${name} answers on workers.dev`);
      assert.equal(worker.routes, undefined, `${name} carries a public route`);
    }
    // A preview URL is an unauthenticated path around the Access-protected origin.
    assert.equal(worker.preview_urls, false, `${name} leaves preview URLs enabled`);
  }
  // The router serves the frontend, so the backend uploads no assets of its own.
  assert.equal(generated.workshop.assets, undefined);
});

test("scopes PUBLIC_BASE_URL and Context sharing to the public origin", async () => {
  const onWorkersDev = variant((c) => {
    c.workers.router.route = { workersDev: true };
    c.publicBaseUrl = "https://acme-cloudflare-os.acme.workers.dev";
  });

  const derived = generateConfigs(validConfig, await baseConfigs());
  const explicit = generateConfigs(onWorkersDev, await baseConfigs());

  assert.equal(derived.workshop.vars!.PUBLIC_BASE_URL, "https://os.example.com");
  assert.equal(
    explicit.workshop.vars!.PUBLIC_BASE_URL, "https://acme-cloudflare-os.acme.workers.dev");
  assert.equal(explicit.router.workers_dev, true);
  assert.equal(explicit.router.routes, undefined);

  // The Google Gatekeeper's OAuth redirect is built from its own BASE_URL, so it has to follow the
  // origin too: a redirect URI naming a hostname this deployment does not answer on is rejected by
  // Google rather than by anything here.
  assert.equal(derived.google.vars!.BASE_URL, "https://os.example.com/gatekeeper/google");
  assert.equal(explicit.google.vars!.BASE_URL,
    "https://acme-cloudflare-os.acme.workers.dev/gatekeeper/google");

  // sharingDomain: null follows the public origin, which is what the hosted deploy sets it to.
  assert.equal(sharingDomain(derived), "https://os.example.com");
  assert.equal(sharingDomain(explicit), "https://acme-cloudflare-os.acme.workers.dev");

  // A pinned literal keeps the boundary stable across a hostname change, so it wins.
  const pinned = generateConfigs(
    variant((c) => { c.context.sharingDomain = "production"; }), await baseConfigs());
  assert.equal(sharingDomain(pinned), "production");
  assert.equal(pinned.workshop.vars!.PUBLIC_BASE_URL, "https://os.example.com");
});

test("rejects a public origin it cannot derive or cannot trust", async () => {
  // Nothing in deployment.jsonc names the account's workers.dev subdomain, and PUBLIC_BASE_URL and
  // the Context sharing boundary both need an origin, so this cannot be left to a fallback.
  assert.throws(
    () => validateConfig(variant((c) => { c.workers.router.route = { workersDev: true }; })),
    /publicBaseUrl is required on a workersDev route/i);

  // Scoping Context data to a hostname the deployment does not answer on hides its collections.
  assert.throws(
    () => validateConfig(variant((c) => { c.publicBaseUrl = "https://other.example.com"; })),
    /does not match workers.router.route.customDomain/i);

  assert.throws(
    () => validateConfig(variant((c) => { c.publicBaseUrl = "https://os.example.com/"; })),
    /HTTPS origin only/i);

  assert.throws(
    () => validateConfig(variant((c) => { c.publicBaseUrl = "http://os.example.com"; })),
    /HTTPS origin only/i);

  assert.throws(
    () => validateConfig(variant((c) => { delete c.publicBaseUrl; })),
    /publicBaseUrl must be present/i);
});

test("rejects a workersDev origin that is not the router's own", async () => {
  const onWorkersDev = (publicBaseUrl: string) => variant((c) => {
    c.workers.router.route = { workersDev: true };
    c.publicBaseUrl = publicBaseUrl;
  });

  // The account's workers.dev subdomain is unknowable here, but the rest of the hostname is not: a
  // typo in the Worker label, or an unrelated host, would silently become both PUBLIC_BASE_URL and
  // the Context isolation boundary.
  assert.throws(
    () => validateConfig(onWorkersDev("https://acme-cloudflare-o.acme.workers.dev")),
    /names Worker "acme-cloudflare-o", but the router is "acme-cloudflare-os"/);

  assert.throws(
    () => validateConfig(onWorkersDev("https://os.example.com")),
    /not a workers.dev origin/i);

  // A deeper name is a preview URL or an unrelated host, not the route wrangler serves.
  assert.throws(
    () => validateConfig(onWorkersDev("https://staging.acme-cloudflare-os.acme.workers.dev")),
    /not a workers.dev origin/i);

  // The shape wrangler actually serves stays valid, whatever the account subdomain is.
  const generated = generateConfigs(
    onWorkersDev("https://acme-cloudflare-os.some-account.workers.dev"), await baseConfigs());
  assert.equal(
    generated.workshop.vars!.PUBLIC_BASE_URL, "https://acme-cloudflare-os.some-account.workers.dev");

  // The rule is scoped to the workersDev route. A custom domain has its own hostname, unrelated to
  // any Worker name, and is checked against `customDomain` instead -- both spellings stay valid.
  assert.equal(
    validateConfig(variant((c) => { c.publicBaseUrl = "https://os.example.com"; })).publicBaseUrl,
    "https://os.example.com");
  assert.equal(validateConfig(validConfig).publicBaseUrl, null);
});

test("routes AI Gateway over the Workers AI binding without an API token", async () => {
  const generated = generateConfigs(validConfig, await baseConfigs());
  const vars = generated.workshop.vars!;

  assert.equal(vars.CF_AI_GATEWAY_ACCOUNT_ID, validConfig.accountId);
  // Absent, not "true": the backend takes the binding whenever it is bound, and the binding is
  // pre-authenticated inside the deployment's own account.
  assert.equal(vars.CF_AI_GATEWAY_USE_BINDING, undefined);
  assert.equal(generated.workshop.secrets, undefined);
  assert.deepEqual(aiGatewayPlan(validConfig), {
    gatewayAccountId: validConfig.accountId,
    crossAccount: false,
    needsToken: false,
    tokenReasons: [],
  });
});

test("requires a token for a gateway in another account", async () => {
  const config = variant((c) => { c.aiGateway.accountId = "fedcba9876543210fedcba9876543210"; });
  const generated = generateConfigs(config, await baseConfigs());
  const vars = generated.workshop.vars!;

  assert.equal(vars.CF_AI_GATEWAY_ACCOUNT_ID, "fedcba9876543210fedcba9876543210");
  assert.equal(vars.CF_AI_GATEWAY_USE_BINDING, "false");
  assert.deepEqual(generated.workshop.secrets, { required: ["CF_AI_GATEWAY_API_TOKEN"] });
  // The Workers AI binding stays bound: webFetch's toMarkdown() runs on it too.
  assert.deepEqual(generated.workshop.ai, { binding: "WORKERS_AI" });
  assert.equal(aiGatewayPlan(config)!.tokenReasons.length, 1);
});

test("treats a differently-cased account ID as the same account", async () => {
  const config = variant((c) => { c.aiGateway.accountId = c.accountId.toUpperCase(); });
  const generated = generateConfigs(config, await baseConfigs());

  // Same account written two ways, which the hex pattern accepts: the binding reaches this gateway,
  // so no CF_AI_GATEWAY_USE_BINDING opt-out and no token.
  assert.equal(generated.workshop.vars!.CF_AI_GATEWAY_ACCOUNT_ID, validConfig.accountId);
  assert.equal(generated.workshop.vars!.CF_AI_GATEWAY_USE_BINDING, undefined);
  assert.equal(generated.workshop.secrets, undefined);
  assert.equal(aiGatewayPlan(config)!.crossAccount, false);
  assert.deepEqual(aiGatewayPlan(config)!.tokenReasons, []);
});

test("requires a token for the google provider", async () => {
  const config = variant((c) => { c.aiGateway.providers = ["cloudflare", "google"]; });
  const generated = generateConfigs(config, await baseConfigs());

  assert.deepEqual(generated.workshop.secrets, { required: ["CF_AI_GATEWAY_API_TOKEN"] });
  // Same account, so the binding still carries every other provider.
  assert.equal(generated.workshop.vars!.CF_AI_GATEWAY_USE_BINDING, undefined);
  assert.match(aiGatewayPlan(config)!.tokenReasons[0], /google/i);
});

test("omits disabled backend error reporting", async () => {
  const config = variant((c) => {
    c.errorReporting = { enabled: false, environment: "<ENVIRONMENT>", release: "<RELEASE>" };
  });

  const generated = generateConfigs(config, await baseConfigs());

  assert.equal(generated.errorReporter, undefined);
  assert.equal(generated.workshop.services!.some(
    (service) => service.binding === "ERROR_REPORTER"), false);
});

test("omits dormant AI Gateway configuration", async () => {
  const config = variant((c) => {
    c.aiGateway = {
      enabled: false,
      name: "<AI_GATEWAY_NAME>",
      accountId: "<AI_GATEWAY_ACCOUNT_ID>",
      providers: [],
    };
  });

  const generated = generateConfigs(config, await baseConfigs());
  const vars = generated.workshop.vars!;

  assert.equal(vars.CF_AI_GATEWAY, undefined);
  assert.equal(vars.CF_AI_GATEWAY_ACCOUNT_ID, undefined);
  assert.equal(vars.CF_AI_GATEWAY_PROVIDERS, undefined);
  assert.equal(generated.workshop.secrets, undefined);
  // Still bound: it is what webFetch's toMarkdown() runs on, independent of the model catalog.
  assert.deepEqual(generated.workshop.ai, { binding: "WORKERS_AI" });
  assert.equal(aiGatewayPlan(config), null);
});

test("uses the default Context Artifacts namespace when omitted", async () => {
  const config = variant((c) => { delete c.context.artifacts.namespace; });

  const generated = generateConfigs(config, await baseConfigs());

  assert.deepEqual(generated.context.artifacts, [{
    binding: "ARTIFACTS",
    namespace: "gatekeeper-context-collections",
  }]);
});

test("omits disabled Context Artifacts configuration", async () => {
  const config = variant((c) => { c.context.artifacts = {}; });
  const bases = await baseConfigs();
  bases.context.artifacts = [{ binding: "ARTIFACTS", namespace: "upstream-default" }];

  const generated = generateConfigs(config, bases);

  assert.equal(generated.context.artifacts, undefined);
});

test("defaults Context Artifacts to disabled when configuration is omitted", async () => {
  const config = variant((c) => { delete c.context.artifacts; });

  const generated = generateConfigs(config, await baseConfigs());

  assert.equal(generated.context.artifacts, undefined);
});

test("generates binding-only storage for automatic provisioning", async () => {
  const config = variant((c) => {
    c.context.kvNamespaceId = null;
    c.resources = {
      blueprintsKvNamespaceId: null,
      avatarsKvNamespaceId: null,
      blueprintContentBucket: null,
    };
  });

  const generated = generateConfigs(config, await baseConfigs());

  assert.deepEqual(generated.workshop.kv_namespaces, [
    { binding: "BLUEPRINTS" },
    { binding: "AVATARS" },
  ]);
  assert.deepEqual(generated.workshop.r2_buckets, [{ binding: "BLUEPRINT_CONTENT" }]);
  assert.deepEqual(generated.context.kv_namespaces, [{ binding: "CONTEXT_COLLECTIONS" }]);
});

/**
 * The equivalent, for this repository, of upstream's `deploy-scripts.test.ts`. That one
 * auto-discovers per-package `deploy` scripts; here deploying is centralised in `deploy.ts`, so the
 * same invariant has to be asserted against the commands it spawns.
 *
 * Both halves are silent failures: a replayed cache hit and a dropped build-time flag each exit
 * zero and each still deploy.
 */
test("never lets a deploy replay a cached build artifact", () => {
  const commands = buildCommands(validConfig);
  assert.ok(commands.length > 0, "expected at least one build command");
  for (const { args } of commands) {
    const command = args.join(" ");
    // `pnpm --filter <pkg> build` cannot see a Vite+ task, and two of the three submodule targets
    // are now tasks rather than scripts. `vp run` runs both.
    assert.ok(command.includes("vp run"),
      `build step does not go through vp run: ${command}`);
    assert.ok(command.includes("--no-cache"),
      `build step runs a vp task while deploying without --no-cache: ${command}\n` +
      "Deploys must not replay a cached artifact -- add --no-cache.");
    // Everything after the task specifier is forwarded to the task's own command, so a trailing
    // flag reaches `tsc` as an unknown option instead of reaching vp.
    assert.ok(args.indexOf("--no-cache") < args.indexOf("run") + 4,
      `--no-cache must precede the task name, not follow it: ${command}`);
  }
});

test("rebuilds the Context configurator app rather than replaying it", () => {
  // `gatekeeper-context`'s `build` script spawns `vp run --cache build:app` of its own, which the
  // outer --no-cache does not reach. Without this step a deploy ships whatever app.txt the cache
  // last archived.
  const context = buildCommands(validConfig)
    .map(({ args }) => args)
    .filter((args) => args.includes("@gadgets/gatekeeper-context"));
  assert.deepEqual(context.map((args) => args.at(-1)), ["build:app", "build"]);
  assert.ok(context.every((args) => args.at(-2) === "--no-cache"), context.join("\n"));
});

test("passes VITE_CF_ACCESS_MODE explicitly rather than inheriting it", () => {
  const withAccessMode = buildCommands(validConfig).filter(({ env }) => env);
  assert.deepEqual(withAccessMode.map(({ env }) => env), [{ VITE_CF_ACCESS_MODE: "true" }]);
  // It has to reach the frontend, which inlines it into the bundle, and nothing else.
  assert.match(withAccessMode[0].args.join(" "), /@gadgets\/workshop-frontend/);
});

test("builds the frontend before the router", () => {
  const order = buildCommands(validConfig).map(({ args }) => args.join(" "));
  const frontend = order.findIndex((command) => command.includes("workshop-frontend"));
  const router = order.findIndex((command) => command.includes("@gadgets/router"));
  // The router deploy picks up ../workshop-frontend/dist as its assets.
  assert.ok(frontend >= 0 && router >= 0 && frontend < router, order.join("\n"));
});

test("skips the Error Reporter build when error reporting is disabled", () => {
  const config = variant((c) => {
    c.errorReporting = { enabled: false, environment: "<ENVIRONMENT>", release: null };
  });
  const commands = buildCommands(config).map(({ args }) => args.join(" "));
  assert.equal(commands.some((command) => command.includes("error-reporter")), false);
});
