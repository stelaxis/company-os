import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, relative, resolve } from "node:path";
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { pnpmCommand } from "../cloudflare-os/scripts/pnpm-command.ts";
import { resolveBinEntry } from "../cloudflare-os/scripts/bin-entry.ts";
import {
  AI_GATEWAY_PROVIDERS, GOOGLE_DRIVE_ACCESS_LEVELS, MCP_PORTAL_AUTH_KINDS,
} from "./deployment-config.ts";
import type {
  BaseConfigs,
  BuildCommand,
  DeploymentConfig,
  GeneratedConfigs,
  ProdWranglerConfig,
  RouterRoute,
} from "./deployment-config.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// One deployment per checkout; use separate worktrees for concurrent deploys.
const generatedName = "wrangler.prod.jsonc";
const packageDirs = {
  router: "cloudflare-os/packages/router",
  workshop: "cloudflare-os/packages/workshop-backend",
  context: "cloudflare-os/packages/gatekeeper-context",
  scheduler: "cloudflare-os/packages/gatekeeper-scheduler",
  github: "cloudflare-os/packages/gatekeeper-github",
  google: "cloudflare-os/packages/gatekeeper-google",
  pdfRenderer: "cloudflare-os/packages/pdf-renderer",
  slack: "cloudflare-os/packages/gatekeeper-slack",
  customGatekeeper: "packages/custom-gatekeeper",
  book: "packages/gatekeeper-book",
  mcpPortal: "cloudflare-os/packages/gatekeeper-mcp-portal",
  errorReporter: "packages/error-reporter",
} as const;
const generatedPaths = Object.fromEntries(
  Object.entries(packageDirs).map(([name, dir]) => [name, join(root, dir, generatedName)]),
) as Record<keyof typeof packageDirs, string>;
const defaultContextArtifactsNamespace = "gatekeeper-context-collections";
const accountIdPattern = /^[a-f\d]{32}$/i;

const requiredPaths = [
  "accountId",
  "workers.router.name",
  "workers.workshop.name",
  "workers.context.name",
  "workers.scheduler.name",
  "workers.github.name",
  "workers.google.name",
  "workers.pdfRenderer.name",
  "workers.slack.name",
  "workers.customGatekeeper.name",
  "workers.book.name",
  "workers.mcpPortal.name",
  "access.issuer",
  "access.audience",
  "access.admins",
  "aiGateway.enabled",
  "errorReporting.enabled",
  "customGatekeeper.name",
  "customGatekeeper.message",
  "book.displayName",
  "book.repo.owner",
  "book.repo.name",
  "book.repo.branch",
  "book.repo.path",
  "google.driveAccess",
  "mcpPortal.url",
  "mcpPortal.displayName",
  "mcpPortal.auth",
  "observability.enabled",
  "observability.headSamplingRate",
  "observability.logs.invocationLogs",
  "observability.traces.enabled",
  "observability.traces.headSamplingRate",
];

// `aiGateway.accountId` is deliberately absent: null is its normal value, meaning "the gateway
// lives in the deployment's own account".
const aiGatewayPaths = [
  "aiGateway.name",
  "aiGateway.providers",
];

const errorReportingPaths = [
  "workers.errorReporter.name",
  "errorReporting.environment",
];

const resourcePaths = [
  "context.kvNamespaceId",
  "resources.blueprintsKvNamespaceId",
  "resources.avatarsKvNamespaceId",
  "resources.blueprintContentBucket",
];

function valueAt(object: DeploymentConfig, path: string): unknown {
  return path.split(".").reduce<unknown>(
    (value, key) => (value as Record<string, unknown> | undefined)?.[key], object);
}

/**
 * The deployment's public origin: the address the router answers on.
 *
 * Two things read it, and both are load-bearing in different ways. `PUBLIC_BASE_URL` is what
 * upstream builds absolute links and OAuth redirect URIs from. The Context Gatekeeper's
 * `sharingDomain` prop is a data-isolation boundary, so a value that changes silently hides
 * collections rather than breaking a link.
 *
 * `validateConfig` guarantees that one of the two sources below is present, and that they agree when
 * both are.
 */
export function publicOrigin(config: DeploymentConfig): string {
  const explicit = config.publicBaseUrl;
  if (explicit) return explicit.replace(/\/$/, "");
  return `https://${config.workers.router.route.customDomain!}`;
}

function validatePublicBaseUrl(config: DeploymentConfig, route: RouterRoute): void {
  const value = config.publicBaseUrl;
  if (value === undefined) {
    throw new Error(
      "publicBaseUrl must be present. Use null to derive it from " +
      "workers.router.route.customDomain.");
  }
  if (value === null) {
    if (!route.customDomain) {
      throw new Error(
        "publicBaseUrl is required on a workersDev route. The account's workers.dev subdomain is " +
        "not in deployment.jsonc and wrangler exposes no command to look it up, so there is " +
        "nothing to derive the public origin from -- and PUBLIC_BASE_URL and the Context sharing " +
        "boundary both need one. Set it to https://<router-name>.<subdomain>.workers.dev.");
    }
    return;
  }
  if (typeof value !== "string") {
    throw new Error("publicBaseUrl must be null or a string.");
  }
  let origin: string;
  try {
    origin = new URL(value).origin;
  } catch {
    throw new Error("publicBaseUrl must be an HTTPS origin such as https://os.example.com.");
  }
  if (!value.startsWith("https://") || origin !== value) {
    throw new Error(
      "publicBaseUrl must be an HTTPS origin only, with no path and no trailing slash.");
  }
  if (route.customDomain && value !== `https://${route.customDomain}`) {
    throw new Error(
      `publicBaseUrl (${value}) does not match workers.router.route.customDomain ` +
      `(${route.customDomain}). Context data would then be scoped to a hostname this deployment ` +
      "does not answer on. Leave publicBaseUrl null to derive it from the custom domain.");
  }
  // On a workersDev route there is nothing to cross-check the value against the way a custom domain
  // checks itself, so check its shape instead. The account's workers.dev subdomain is unknowable
  // here, but the rest of the hostname is not: wrangler serves the Worker at
  // <worker-name>.<subdomain>.workers.dev, so anything else is a typo or an unrelated host -- and it
  // would silently become both PUBLIC_BASE_URL and the Context isolation boundary, hiding existing
  // Context data and breaking every absolute link and OAuth redirect the backend builds.
  if (route.workersDev) {
    const labels = new URL(value).host.split(".");
    const [worker, subdomain, ...suffix] = labels;
    const routerName = config.workers.router.name;
    if (labels.length !== 4 || suffix.join(".") !== "workers.dev" ||
        !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(subdomain ?? "")) {
      throw new Error(
        `publicBaseUrl (${value}) is not a workers.dev origin. On a workersDev route it must be ` +
        `https://${routerName}.<subdomain>.workers.dev, where <subdomain> is the account's ` +
        "workers.dev subdomain. It becomes PUBLIC_BASE_URL and the Context sharing boundary, so a " +
        "hostname this deployment does not answer on hides Context data and breaks redirects.");
    }
    if (worker !== routerName) {
      throw new Error(
        `publicBaseUrl (${value}) names Worker "${worker}", but the router is ` +
        `"${routerName}". The router is what answers on the public origin, so this origin belongs ` +
        `to a different Worker. Use https://${routerName}.${subdomain}.workers.dev, or change ` +
        "workers.router.name if the other name is the one you meant.");
    }
  }
}

export function validateConfig(config: DeploymentConfig): DeploymentConfig {
  const activePaths = [
    ...requiredPaths,
    ...(config.aiGateway?.enabled ? aiGatewayPaths : []),
    ...(config.errorReporting?.enabled ? errorReportingPaths : []),
  ];
  for (const path of activePaths) {
    const value = valueAt(config, path);
    if (value === undefined || value === null || value === "" || Array.isArray(value) && !value.length) {
      throw new Error(`Missing required deployment value: ${path}`);
    }
  }

  for (const path of resourcePaths) {
    const value = valueAt(config, path);
    if (value === undefined || value !== null && (typeof value !== "string" || !value)) {
      throw new Error(`Deployment resource must be null or a non-empty string: ${path}`);
    }
  }

  let activeConfig: DeploymentConfig = config.aiGateway.enabled
    ? config
    : { ...config, aiGateway: { enabled: false } };
  if (!config.errorReporting.enabled) {
    activeConfig = {
      ...activeConfig,
      workers: { ...activeConfig.workers, errorReporter: undefined },
      errorReporting: { enabled: false },
    };
  }
  const placeholder = JSON.stringify(activeConfig).match(/<[^>]+>/)?.[0];
  if (placeholder) throw new Error(`Replace deployment placeholder ${placeholder}.`);

  const stringPaths = activePaths.filter((path) => ![
    "access.admins",
    "aiGateway.enabled",
    "aiGateway.providers",
    "errorReporting.enabled",
    "observability.enabled",
    "observability.headSamplingRate",
    "observability.logs.invocationLogs",
    "observability.traces.enabled",
    "observability.traces.headSamplingRate",
  ].includes(path));
  for (const path of stringPaths) {
    if (typeof valueAt(config, path) !== "string") {
      throw new Error(`Deployment value must be a string: ${path}`);
    }
  }

  if (!accountIdPattern.test(config.accountId)) {
    throw new Error("Cloudflare account IDs must be 32 hexadecimal characters.");
  }
  const workerNames = Object.entries(config.workers)
    .filter(([key]) => key !== "errorReporter" || config.errorReporting.enabled)
    .map(([, worker]) => worker.name);
  if (new Set(workerNames).size !== workerNames.length) {
    throw new Error("Every workers.*.name must be unique: two Workers share one name.");
  }
  if (!workerNames.every((name) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name))) {
    throw new Error("Worker names must use lowercase letters, numbers, and hyphens.");
  }

  const route = config.workers.router.route;
  if (!route || Boolean(route.workersDev) === Boolean(route.customDomain)) {
    throw new Error("Set exactly one router route: workersDev or customDomain.");
  }
  if (route.workersDev !== undefined && route.workersDev !== true) {
    throw new Error("Router workersDev must be boolean true when selected.");
  }
  if (route.customDomain !== undefined && typeof route.customDomain !== "string") {
    throw new Error("Router customDomain must be a string.");
  }
  const hostnamePattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (route.customDomain && !hostnamePattern.test(route.customDomain)) {
    throw new Error("Router customDomain must be a lowercase hostname.");
  }

  validatePublicBaseUrl(config, route);

  const sharingDomain = config.context.sharingDomain;
  if (sharingDomain !== null &&
      (typeof sharingDomain !== "string" || !sharingDomain.trim())) {
    throw new Error(
      "context.sharingDomain must be null or a non-empty string. null scopes Context data to the " +
      "deployment's public origin, which is what the hosted deploy does.");
  }

  const issuer = new URL(config.access.issuer);
  if (issuer.protocol !== "https:" ||
      issuer.origin !== config.access.issuer.replace(/\/$/, "")) {
    throw new Error("Cloudflare Access issuer must be an HTTPS origin only.");
  }
  if (!config.access.audience.trim() || config.access.audience !== config.access.audience.trim()) {
    throw new Error("Cloudflare Access audience must not be blank or padded with whitespace.");
  }
  if (!Array.isArray(config.access.admins) ||
      !config.access.admins.every((email) =>
        typeof email === "string" && /^[^@\s]+@[^@\s]+$/.test(email))) {
    throw new Error("Every Access administrator must be an email address.");
  }

  validateAiGateway(config);
  validateMcpPortal(config);
  // Checked here, not left to the Worker: upstream reads any value but "write" as read-only, so a
  // typo of "write" would deploy silently read-only, and one of "read" is the only safe miss.
  if (!GOOGLE_DRIVE_ACCESS_LEVELS.includes(config.google.driveAccess)) {
    throw new Error(`google.driveAccess must be one of ${GOOGLE_DRIVE_ACCESS_LEVELS.join(", ")}.`);
  }

  if (typeof config.errorReporting.enabled !== "boolean") {
    throw new Error("Error reporting enabled must be a boolean.");
  }
  const release = config.errorReporting.release;
  if (release !== null && release !== undefined &&
      (typeof release !== "string" || !release.trim() || release !== release.trim())) {
    throw new Error("Error reporting release must be null or a non-padded string.");
  }

  const artifactsConfig = config.context.artifacts;
  if (artifactsConfig !== undefined &&
      (artifactsConfig === null || typeof artifactsConfig !== "object" ||
       Array.isArray(artifactsConfig))) {
    throw new Error("Context Artifacts configuration must be an object when present.");
  }
  const artifactsEnabled = artifactsConfig?.enabled;
  if (artifactsEnabled !== undefined && typeof artifactsEnabled !== "boolean") {
    throw new Error("Context Artifacts enabled must be a boolean.");
  }
  const artifactsNamespace = artifactsConfig?.namespace;
  if (artifactsNamespace !== undefined &&
      (typeof artifactsNamespace !== "string" ||
       !/^[a-z\d][a-z\d._-]*$/i.test(artifactsNamespace))) {
    throw new Error("Context Artifacts namespace must be omitted or start with a letter or number and use only letters, numbers, dots, underscores, and hyphens.");
  }

  const sampling = config.observability.headSamplingRate;
  if (typeof config.observability.enabled !== "boolean") {
    throw new Error("Observability enabled must be a boolean.");
  }
  if (typeof sampling !== "number" || sampling < 0 || sampling > 1) {
    throw new Error("Observability headSamplingRate must be between 0 and 1.");
  }
  if (typeof config.observability.logs.invocationLogs !== "boolean" ||
      typeof config.observability.traces.enabled !== "boolean") {
    throw new Error("Observability log and trace controls must be booleans.");
  }
  const traceSampling = config.observability.traces.headSamplingRate;
  if (typeof traceSampling !== "number" || traceSampling < 0 || traceSampling > 1) {
    throw new Error("Observability trace sampling must be between 0 and 1.");
  }
  return config;
}

/**
 * How the Workshop reaches AI Gateway, derived rather than configured.
 *
 * The Worker cannot discover its own account at runtime, so it cannot tell whether the gateway it
 * is pointed at is one its `WORKERS_AI` binding can reach. This script can: it holds both account
 * IDs. Everything below follows from comparing them.
 */
export interface AiGatewayPlan {
  /** The account owning the gateway, with `aiGateway.accountId: null` resolved. */
  gatewayAccountId: string;
  /** Whether the gateway lives outside the deployment's own account. */
  crossAccount: boolean;
  /** Whether `CF_AI_GATEWAY_API_TOKEN` has to be installed before the Workshop will start a chat. */
  needsToken: boolean;
  /** One sentence per reason a token is needed. Empty when the binding transport covers it all. */
  tokenReasons: string[];
}

/**
 * {@link AiGatewayPlan} for `config`, or null when the deployment advertises no model catalog.
 *
 * Both IDs are lowercased first. `accountIdPattern` accepts either case, so the same account can be
 * written two ways across `accountId` and `aiGateway.accountId`; comparing the raw strings would
 * read that as cross-account and demand a token for a gateway the binding can reach in-account.
 * Lowercase is also the form the dashboard and the API expect, so it is what the vars carry.
 */
export function aiGatewayPlan(config: DeploymentConfig): AiGatewayPlan | null {
  if (!config.aiGateway.enabled) return null;
  const deploymentAccountId = config.accountId.toLowerCase();
  const gatewayAccountId = (config.aiGateway.accountId ?? config.accountId).toLowerCase();
  const crossAccount = gatewayAccountId !== deploymentAccountId;
  const tokenReasons: string[] = [];
  if (crossAccount) {
    tokenReasons.push(
      `aiGateway.accountId (${gatewayAccountId}) is not the deployment account, so the generated ` +
      "config sets CF_AI_GATEWAY_USE_BINDING=false: the Workers AI binding only reaches gateways " +
      "in the Worker's own account. That leaves the HTTPS transport, which needs a Run + Read " +
      "CF_AI_GATEWAY_API_TOKEN. The opt-out is a flag rather than an unbound WORKERS_AI because " +
      "webFetch's toMarkdown() runs on that binding too.");
  }
  if (config.aiGateway.providers?.includes("google")) {
    tokenReasons.push(
      "The google provider needs CF_AI_GATEWAY_API_TOKEN: pi's Google adapter refuses a custom " +
      "fetch, so Google inference cannot ride the Workers AI binding transport.");
  }
  return { gatewayAccountId, crossAccount, needsToken: tokenReasons.length > 0, tokenReasons };
}

/**
 * The deploy-time half of `AiGatewayConfig`'s constructor checks
 * (cloudflare-os/packages/workshop-backend/src/ai-gateway.ts), mirroring `resolveAiGateway()` in
 * cloudflare-os/scripts/preview/staging-config.ts. A configuration the backend would reject belongs
 * in a failed `pnpm check`, not in somebody's first chat.
 */
function validateAiGateway(config: DeploymentConfig): void {
  if (config.aiGateway.workersAi !== undefined) {
    throw new Error(
      "aiGateway.workersAi does nothing: Workers AI rides the same gateway route as every other " +
      "provider. Leaving the key in place deploys a Workshop with an empty model picker. Delete " +
      "it; list \"cloudflare\" in aiGateway.providers to keep Workers AI models.");
  }
  if (typeof config.aiGateway.enabled !== "boolean") {
    throw new Error("AI Gateway enabled must be a boolean.");
  }
  if (!config.aiGateway.enabled) return;

  const providers = config.aiGateway.providers;
  if (!Array.isArray(providers) || providers.length === 0 ||
      !providers.every((provider) => AI_GATEWAY_PROVIDERS.includes(provider))) {
    throw new Error(
      `AI Gateway providers must be a non-empty subset of ${AI_GATEWAY_PROVIDERS.join(", ")}.`);
  }

  const gatewayAccountId = config.aiGateway.accountId;
  if (gatewayAccountId !== undefined && gatewayAccountId !== null &&
      (typeof gatewayAccountId !== "string" || !accountIdPattern.test(gatewayAccountId))) {
    throw new Error(
      "aiGateway.accountId must be null or 32 hexadecimal characters. null reuses the " +
      "deployment's own account, which is what lets the Workers AI binding reach the gateway " +
      "without an API token.");
  }
}

/**
 * The deploy-time half of `readPortalConfig()`
 * (cloudflare-os/packages/gatekeeper-mcp-portal/src/config.ts).
 *
 * That function answers an unusable endpoint with `null`, which makes the connector advertise no
 * resources and the Workshop drop it entirely. That is the right runtime behaviour -- a
 * misconfiguration hides the connector rather than producing one that fails on first use -- but it
 * is a silent one: a deployment that meant to offer the portal would ship a Workshop where it
 * simply is not listed, with nothing in the deploy output saying so. So the same rules are checked
 * here, where they can name the field that is wrong.
 */
function validateMcpPortal(config: DeploymentConfig): void {
  const portal = config.mcpPortal;
  if (!MCP_PORTAL_AUTH_KINDS.includes(portal.auth)) {
    throw new Error(`mcpPortal.auth must be one of ${MCP_PORTAL_AUTH_KINDS.join(", ")}.`);
  }
  if (portal.trustAnnotations !== undefined && typeof portal.trustAnnotations !== "boolean") {
    throw new Error(
      "mcpPortal.trustAnnotations must be a boolean. Leave it out or false unless every server " +
      "behind the portal is trusted to write its own auto-approval annotations.");
  }

  let url: URL;
  try {
    url = new URL(portal.url);
  } catch {
    throw new Error(
      "mcpPortal.url must be the portal's MCP endpoint, such as https://mcp.example.com/mcp.");
  }
  // `guardedFetch` refuses http:// anyway, and MCP_ALLOW_INSECURE -- the one flag that relaxes it --
  // is pinned off by `generateConfigs`. A typo here would otherwise hide the connector rather than
  // fail loudly.
  if (url.protocol !== "https:") {
    throw new Error(`mcpPortal.url must be https, not ${url.protocol.replace(":", "")}.`);
  }
  // URL userinfo is an ambient credential: fetch and URL APIs copy it into requests, and this
  // endpoint is persisted on accounts and handed back to configurator frames. Portal auth is
  // explicit (`auth`, and MCP_PORTAL_TOKEN), so there is nothing a URL credential could mean here.
  if (url.username || url.password) {
    throw new Error(
      "mcpPortal.url must not carry a username or password. Use auth: \"token\" and the " +
      "MCP_PORTAL_TOKEN secret for a bearer credential.");
  }
  // A fragment on a resource URL is the *grant scope* (`#server=github&tool=...`), which the
  // Gatekeeper mints per binding. One on the endpoint is a copied grant URL, not an endpoint.
  if (url.hash) {
    throw new Error(
      "mcpPortal.url must have no #fragment: a fragment is the per-grant tool scope, which the " +
      "Gatekeeper adds itself. Configure the bare endpoint.");
  }
}

function routeConfig(route: RouterRoute) {
  return route.workersDev
    ? { workers_dev: true, routes: undefined }
    : { workers_dev: false, routes: [{ pattern: route.customDomain!, custom_domain: true }] };
}

function setCommon(
  config: ProdWranglerConfig,
  deployment: DeploymentConfig,
  name: string,
  route: RouterRoute = { workersDev: false },
): void {
  config.account_id = deployment.accountId;
  config.name = name;
  config.workers_dev = route.workersDev;
  delete config.routes;
  if (route.customDomain) Object.assign(config, routeConfig(route));
  // The router is the Access-protected origin, and a preview URL is an unauthenticated path around
  // it. Off on every Worker: the ones behind the router have no business being publicly reachable
  // either.
  config.preview_urls = false;
  config.observability = {
    ...config.observability,
    enabled: deployment.observability.enabled,
    head_sampling_rate: deployment.observability.headSamplingRate,
    logs: {
      ...config.observability?.logs,
      invocation_logs: deployment.observability.logs.invocationLogs,
    },
    traces: {
      ...config.observability?.traces,
      enabled: deployment.observability.traces.enabled,
      head_sampling_rate: deployment.observability.traces.headSamplingRate,
    },
  };
}

/**
 * A base config's own service bindings, pointed at this deployment's Worker names.
 *
 * Upstream names the Workers a base config binds by their upstream names (`pdf-renderer`), which
 * are not the names this deployment gives them. A binding to a Worker this script does not deploy
 * throws rather than passing through: Cloudflare refuses an upload whose binding names a missing
 * Worker, and a new upstream binding is a review item for the next submodule bump, not a deploy
 * failure halfway through the sequence.
 */
function renameServices(
  base: ProdWranglerConfig,
  names: Record<string, string>,
): ProdWranglerConfig["services"] {
  return base.services?.map((binding) => {
    const name = names[binding.service];
    if (!name) {
      throw new Error(
        `${base.name}'s base config binds ${binding.binding} to "${binding.service}", a Worker ` +
        "this deployment does not deploy. Add it to scripts/deploy.ts (see docs/customization.md#upgrade).");
    }
    return { ...binding, service: name };
  });
}

export function generateConfigs(config: DeploymentConfig, bases: BaseConfigs): GeneratedConfigs {
  validateConfig(config);
  const router = structuredClone(bases.router);
  const workshop = structuredClone(bases.workshop);
  const context = structuredClone(bases.context);
  const scheduler = structuredClone(bases.scheduler);
  const github = structuredClone(bases.github);
  const google = structuredClone(bases.google);
  const pdfRenderer = structuredClone(bases.pdfRenderer);
  const slack = structuredClone(bases.slack);
  const customGatekeeper = structuredClone(bases.customGatekeeper);
  const book = structuredClone(bases.book);
  const mcpPortal = structuredClone(bases.mcpPortal);
  const errorReporter = config.errorReporting.enabled
    ? structuredClone(bases.errorReporter)
    : undefined;
  const origin = publicOrigin(config);

  setCommon(router, config, config.workers.router.name, config.workers.router.route);
  router.services = [
    { binding: "WORKSHOP_BACKEND", service: config.workers.workshop.name },
    // No entrypoint and no props: the router forwards whole HTTP requests, unlike the backend's
    // vendor-RPC bindings. The binding name is what picks the /gatekeeper/<name> path.
    { binding: "GATEKEEPER_CONTEXT", service: config.workers.context.name },
    { binding: "GATEKEEPER_SCHEDULER", service: config.workers.scheduler.name },
    // The OAuth Gatekeepers genuinely need this half: the GitHub callback lands on
    // /gatekeeper/github/oauth, which reaches the Worker only through this binding.
    { binding: "GATEKEEPER_GITHUB", service: config.workers.github.name },
    // And the Google Gatekeeper for the same reason: /gatekeeper/google/oauth is the redirect URI
    // registered with Google, and it exists only because this binding names it. Vendor RPC alone
    // would leave every connect attempt dead-ending.
    { binding: "GATEKEEPER_GOOGLE", service: config.workers.google.name },
    // And the Slack Gatekeeper, third of the three: /gatekeeper/slack/oauth is the redirect URL
    // registered with the Slack app.
    { binding: "GATEKEEPER_SLACK", service: config.workers.slack.name },
    { binding: "GATEKEEPER_CUSTOM", service: config.workers.customGatekeeper.name },
    { binding: "GATEKEEPER_BOOK", service: config.workers.book.name },
    // Not decoration: the portal's OAuth redirect lands on /gatekeeper/mcp-portal, which is this
    // binding name lowercased with underscores turned into hyphens (router/src/index.ts).
    { binding: "GATEKEEPER_MCP_PORTAL", service: config.workers.mcpPortal.name },
  ];

  setCommon(workshop, config, config.workers.workshop.name);
  workshop.vars = {
    ADMINS: config.access.admins,
    CF_ACCESS_ISS: config.access.issuer.replace(/\/$/, ""),
    CF_ACCESS_AUD: config.access.audience,
    // Upstream builds OAuth redirect URIs and other absolute links from this. The backend has no
    // public route of its own, so the router's origin is the only correct value.
    PUBLIC_BASE_URL: origin,
  };
  const gateway = aiGatewayPlan(config);
  if (gateway) {
    Object.assign(workshop.vars, {
      CF_AI_GATEWAY: config.aiGateway.name,
      CF_AI_GATEWAY_ACCOUNT_ID: gateway.gatewayAccountId,
      CF_AI_GATEWAY_PROVIDERS: config.aiGateway.providers!.join(","),
      ...(gateway.crossAccount ? { CF_AI_GATEWAY_USE_BINDING: "false" } : {}),
    });
    // Only when a token is genuinely needed. On the common path the WORKERS_AI binding is the
    // transport and is pre-authenticated in-account, so demanding a secret would block a deploy
    // that has everything it needs. Where one IS needed, wrangler refusing to deploy without it is
    // a better check than anything this script could do.
    if (gateway.needsToken) {
      workshop.secrets = {
        required: [...new Set([
          ...(workshop.secrets?.required ?? []),
          "CF_AI_GATEWAY_API_TOKEN",
        ])],
      };
    }
  }
  // Unconditional: as well as being the AI Gateway transport, this binding is what webFetch's
  // toMarkdown() runs on.
  workshop.ai = { binding: "WORKERS_AI" };
  workshop.services = [
    ...(config.errorReporting.enabled ? [{
      binding: "ERROR_REPORTER",
      service: config.workers.errorReporter!.name,
      entrypoint: "ErrorReporter",
      props: {
        service: config.workers.workshop.name,
        environment: config.errorReporting.environment,
        ...(config.errorReporting.release ? { release: config.errorReporting.release } : {}),
      },
    }] : []),
    {
      binding: "GATEKEEPER_CONTEXT",
      service: config.workers.context.name,
      entrypoint: "GatekeeperVendor",
      props: { sharingDomain: config.context.sharingDomain ?? origin },
    },
    // No props: unlike Context, the Scheduler scopes nothing to a domain -- its schedules live in
    // its own `ScheduleDriver`/`SchedulerGatekeeper` Durable Objects, which belong to that Worker's
    // script identity and are reached through `ctx.exports` rather than a binding.
    {
      binding: "GATEKEEPER_SCHEDULER",
      service: config.workers.scheduler.name,
      entrypoint: "GatekeeperVendor",
    },
    // No props either: the GitHub Gatekeeper holds one `UserAccount` Durable Object per signed-in
    // user, keyed by the OAuth grant that user completed, so nothing about it is deployment-scoped.
    {
      binding: "GATEKEEPER_GITHUB",
      service: config.workers.github.name,
      entrypoint: "GatekeeperVendor",
    },
    // Gmail, Docs, Sheets, Slides, Drive, Calendar, Chat and BigQuery all arrive with this one
    // binding: they are resource types of a single vendor, not separate Gatekeepers. Which of them
    // users may reach is runtime policy in /admin, not a deploy-time choice -- every bound
    // Gatekeeper is offered by default and the admin UI opts individual resources back out.
    {
      binding: "GATEKEEPER_GOOGLE",
      service: config.workers.google.name,
      entrypoint: "GatekeeperVendor",
    },
    // No props, for GitHub's reason: one `UserAccount` Durable Object per signed-in user, keyed by
    // that user's own OAuth grant. What it holds is a Slack *user* token, so a connection reaches
    // exactly the channels, DMs and threads that person already reaches -- there is no
    // workspace-wide bot identity for a deployment-scoped prop to narrow.
    {
      binding: "GATEKEEPER_SLACK",
      service: config.workers.slack.name,
      entrypoint: "GatekeeperVendor",
    },
    {
      binding: "GATEKEEPER_CUSTOM",
      service: config.workers.customGatekeeper.name,
      entrypoint: "GatekeeperVendor",
    },
    {
      binding: "GATEKEEPER_BOOK",
      service: config.workers.book.name,
      entrypoint: "GatekeeperVendor",
    },
    // The suffix is also the vendor id the backend derives (buildGatekeeperVendorMap), and the
    // Gatekeeper hardcodes its own as "mcp_portal", so this binding name is not free to change.
    {
      binding: "GATEKEEPER_MCP_PORTAL",
      service: config.workers.mcpPortal.name,
      entrypoint: "GatekeeperVendor",
    },
  ];
  workshop.kv_namespaces = [
    { binding: "BLUEPRINTS", ...(config.resources.blueprintsKvNamespaceId
      ? { id: config.resources.blueprintsKvNamespaceId } : {}) },
    { binding: "AVATARS", ...(config.resources.avatarsKvNamespaceId
      ? { id: config.resources.avatarsKvNamespaceId } : {}) },
  ];
  workshop.r2_buckets = [
    { binding: "BLUEPRINT_CONTENT", ...(config.resources.blueprintContentBucket
      ? { bucket_name: config.resources.blueprintContentBucket } : {}) },
  ];
  // The router serves the frontend, and it is the only Worker with a public route.
  delete workshop.assets;

  setCommon(context, config, config.workers.context.name);
  context.kv_namespaces = [
    { binding: "CONTEXT_COLLECTIONS", ...(config.context.kvNamespaceId
      ? { id: config.context.kvNamespaceId } : {}) },
  ];
  if (config.context.artifacts?.enabled ?? false) {
    context.artifacts = [{
      binding: "ARTIFACTS",
      namespace: config.context.artifacts?.namespace ?? defaultContextArtifactsNamespace,
    }];
  } else {
    delete context.artifacts;
  }

  // Nothing but the common block: the Scheduler takes no vars, no secrets and no storage bindings of
  // its own -- which is what makes it installable with no user interaction upstream, and deployable
  // here without adding a configuration surface for it.
  setCommon(scheduler, config, config.workers.scheduler.name);

  // BASE_URL is not cosmetic: `getBasePath()` derives the OAuth callback and every link the
  // Gatekeeper serves from it, and its fetch handler throws on any request whose path does not
  // start with it. The default is a localhost dev value, so leaving it unset breaks every request
  // the router forwards.
  setCommon(github, config, config.workers.github.name);
  github.vars = { BASE_URL: `${origin}/gatekeeper/github` };
  // Both halves of one GitHub OAuth App, whose callback URL must be `${BASE_URL}/oauth`. Required
  // rather than optional: without them the Gatekeeper deploys and then answers "Not configured" to
  // the first user who tries to connect an account.
  github.secrets = { required: ["CLIENT_ID", "CLIENT_SECRET"] };

  // The Google Gatekeeper reads its own BASE_URL the same way (`getBaseUrl` in
  // cloudflare-os/packages/gatekeeper-google/src/google.ts) and carries the same localhost default,
  // so it is derived here for the same reason.
  setCommon(google, config, config.workers.google.name);
  google.vars = {
    BASE_URL: `${origin}/gatekeeper/google`,
    // Written rather than inherited: upstream's in-code default is "write", so leaving it out would
    // let a submodule bump widen what a Drive connection may do without anyone deciding it.
    GOOGLE_DRIVE_ACCESS: config.google.driveAccess,
  };
  // One OAuth client behind all eight Google resource types -- Gmail, Docs, Sheets, Slides, Drive,
  // Calendar, Chat and BigQuery -- required for the same reason GitHub's is.
  google.secrets = { required: ["CLIENT_ID", "CLIENT_SECRET"] };
  google.services = renameServices(google, { "pdf-renderer": config.workers.pdfRenderer.name });

  // Nothing but the common block, like the Scheduler: the renderer has no vars, secrets or storage,
  // and is reached only over the Google Gatekeeper's `PDF_RENDERER` binding to its `PdfRenderer`
  // entrypoint. Its base `limits` (CPU time per page render) and wasm `rules` carry over unchanged.
  setCommon(pdfRenderer, config, config.workers.pdfRenderer.name);

  // The third Gatekeeper reading BASE_URL the same way, down to the same localhost default and the
  // same throw on a path that does not match it (`getBaseUrl`/`getBasePath` in
  // cloudflare-os/packages/gatekeeper-slack/src/slack.ts).
  setCommon(slack, config, config.workers.slack.name);
  slack.vars = { BASE_URL: `${origin}/gatekeeper/slack` };
  // One Slack app's credentials, whose redirect URL must be `${BASE_URL}/oauth`. Required for the
  // same reason the other two pairs are.
  slack.secrets = { required: ["CLIENT_ID", "CLIENT_SECRET"] };

  setCommon(customGatekeeper, config, config.workers.customGatekeeper.name);
  customGatekeeper.vars = {
    CUSTOM_NAME: config.customGatekeeper.name,
    CUSTOM_MESSAGE: config.customGatekeeper.message,
  };

  // The cron schedule stays as the package's wrangler.jsonc declares it: the cadence is a
  // property of the mirror, not of the deployment, and nothing in deployment.jsonc can reach it.
  setCommon(book, config, config.workers.book.name);
  book.vars = {
    BOOK_DISPLAY_NAME: config.book.displayName,
    BOOK_REPO_OWNER: config.book.repo.owner,
    BOOK_REPO_NAME: config.book.repo.name,
    BOOK_REPO_BRANCH: config.book.repo.branch,
    // Trailing slashes would double up against the prefix the sync builds.
    BOOK_REPO_PATH: config.book.repo.path.replace(/\/+$/, ""),
  };
  // A private repository needs it; a public one does not. Declared either way so wrangler refuses
  // to deploy a Worker whose first cron tick would fail on a missing secret.
  book.secrets = { required: ["GITHUB_TOKEN"] };

  setCommon(mcpPortal, config, config.workers.mcpPortal.name);
  mcpPortal.vars = {
    // Where the portal sends the browser back after authorization. The Gatekeeper has no route of
    // its own, so this is the router's origin plus the path the GATEKEEPER_MCP_PORTAL binding
    // routes; its own default (localhost) is for `wrangler dev`.
    BASE_URL: `${origin}/gatekeeper/mcp-portal`,
    MCP_PORTAL_URL: config.mcpPortal.url,
    MCP_PORTAL_NAME: config.mcpPortal.displayName,
    MCP_PORTAL_AUTH: config.mcpPortal.auth,
    MCP_PORTAL_TRUST_ANNOTATIONS: String(config.mcpPortal.trustAnnotations ?? false),
    // Written rather than inherited from the base config. It is the flag that lets the connector
    // reach http:// and private, loopback, and cloud-metadata hosts -- including every OAuth URL
    // discovered from the portal, which the far side chooses -- so the deployment states it instead
    // of tracking whatever an upgraded submodule happens to default to.
    MCP_ALLOW_INSECURE: "false",
  };
  // Only under `auth: "token"`. Declared there so wrangler refuses a Worker that would present no
  // credential to a portal expecting one; under oauth/none there is no secret to demand.
  if (config.mcpPortal.auth === "token") {
    mcpPortal.secrets = { required: ["MCP_PORTAL_TOKEN"] };
  }

  if (errorReporter) {
    setCommon(errorReporter, config, config.workers.errorReporter!.name);
  }

  return {
    router, workshop, context, scheduler, github, google, pdfRenderer, slack, customGatekeeper, book,
    mcpPortal, ...(errorReporter && { errorReporter }),
  };
}

// `--no-cache` goes before the task name. Everything after it is `[ADDITIONAL_ARGS]`, forwarded to
// the task's own command -- `vp run -F x build --no-cache` reaches `tsc` as an unknown option.

/** `vp run --no-cache <task>` for a package in the submodule's workspace. */
function submoduleBuild(pkg: string, task = "build"): string[] {
  return ["--dir", "cloudflare-os", "exec", "vp", "run", "-F", pkg, "--no-cache", task];
}

/** `vp run --no-cache <task>` for a package in this repository's own workspace. */
function ownBuild(pkg: string, task = "build"): string[] {
  return ["exec", "vp", "run", "-F", pkg, "--no-cache", task];
}

/**
 * The build steps `pnpm check` and `pnpm deploy` run, in order, from the repository root.
 *
 * Every one goes through `vp run` rather than `pnpm --filter <pkg> build`. Two of the three
 * submodule targets have no `build` *script* at all any more -- they have a Vite+ *task*, which
 * `pnpm --filter` cannot see -- and `vp run` runs scripts and tasks alike, so one form covers both.
 *
 * `--no-cache` on every one. A cache hit is only as good as its fingerprint, which is cheap to get
 * wrong on a build you can re-run and expensive on a deploy you cannot; it is upstream's rule for
 * the same reason (cloudflare-os/scripts/deploy-scripts.test.ts). It also restores the full ambient
 * environment, which is the belt to `workshop-frontend`'s `env: ['VITE_*']` braces: under a *cached*
 * `vp` run only declared patterns survive, and an undeclared variable is dropped from the command
 * and from the fingerprint both.
 *
 * The ordering matters at the end: the frontend has to build before the router deploy picks up
 * `../workshop-frontend/dist` as its assets.
 */
export function buildCommands(config: DeploymentConfig): BuildCommand[] {
  return [
    // `build:app` first, and separately. `gatekeeper-context`'s `build` is a package.json script
    // that spawns `vp run --cache build:app` itself, and the outer `--no-cache` does not reach a
    // nested invocation carrying its own flag -- measured: the configurator app replayed from
    // cache. Rebuilding it here from source is what upstream's own `deploy` script does; the
    // `build` step below then type-checks and replays the bytes this step just wrote.
    { args: submoduleBuild("@gadgets/gatekeeper-context", "build:app") },
    { args: submoduleBuild("@gadgets/gatekeeper-context") },
    // The Scheduler's `build` nests the same cached `vp run build:app`, so it needs the same pair.
    { args: submoduleBuild("@gadgets/gatekeeper-scheduler", "build:app") },
    { args: submoduleBuild("@gadgets/gatekeeper-scheduler") },
    // The GitHub Gatekeeper's UI is a configurator rather than a full-page app, and its `build` is
    // the type check alone. `build:configurator` is what writes the generated bundle `build`
    // depends on, and running it here uncached is what upstream's own package `deploy` script does.
    { args: submoduleBuild("@gadgets/github-gatekeeper", "build:configurator") },
    { args: submoduleBuild("@gadgets/github-gatekeeper") },
    // The same pair under the Google Gatekeeper's own names. `google.ts` imports ten generated
    // configurator bundles rather than one, but the reason for running the codegen by name -- and
    // therefore uncached -- is the same.
    { args: submoduleBuild("@gadgets/google-gatekeeper", "build:configurator") },
    { args: submoduleBuild("@gadgets/google-gatekeeper") },
    // The type check alone: the wasm and the capnweb-validate bundle are wrangler's own build step.
    { args: submoduleBuild("@gadgets/pdf-renderer") },
    // And once more for Slack, whose three configurator bundles -- workspace, conversation and
    // thread -- `slack.ts` imports the same way.
    { args: submoduleBuild("@gadgets/slack-gatekeeper", "build:configurator") },
    { args: submoduleBuild("@gadgets/slack-gatekeeper") },
    // And the MCP Portal Gatekeeper's grant form. Its `build` is a vp task that dependsOn
    // `build:configurator`, so naming the codegen explicitly is belt and braces rather than
    // strictly required -- but it is the same shape as the pairs above, for the same reason.
    { args: submoduleBuild("@gadgets/mcp-portal-gatekeeper", "build:configurator") },
    { args: submoduleBuild("@gadgets/mcp-portal-gatekeeper") },
    { args: ownBuild("custom-gatekeeper") },
    // The app bundle first: `book.ts` imports src/generated/app.txt, so the type-check in the
    // step below fails outright if the bundle has never been written.
    { args: ownBuild("gatekeeper-book", "build:app") },
    { args: ownBuild("gatekeeper-book") },
    ...(config.errorReporting.enabled ? [{ args: ownBuild("error-reporter") }] : []),
    // Access mode is a build-time constant in the frontend bundle (`src/useAuth.ts`), so it is set
    // here rather than inherited: a bundle built under a different value is wrong, not just stale.
    { args: submoduleBuild("@gadgets/workshop-frontend"), env: { VITE_CF_ACCESS_MODE: "true" } },
    { args: submoduleBuild("@gadgets/router") },
    { args: submoduleBuild("@gadgets/workshop-backend") },
  ];
}

// `allowTrailingComma` because wrangler accepts them and upstream uses them: the Scheduler's base
// config closes `build`, `migrations` and `observability` with one. Without the option every such
// comma is a parse *error*, so the deploy refuses a file wrangler itself reads happily.
const jsoncOptions = { allowTrailingComma: true };

async function readJsonc<T>(path: string): Promise<T> {
  const errors: ParseError[] = [];
  const result = parse(await readFile(path, "utf8"), errors, jsoncOptions) as T;
  if (errors.length) {
    const where = relative(root, path) || path;
    throw new Error(`${where}: ${printParseErrorCode(errors[0].error)} at offset ${errors[0].offset}`);
  }
  return result;
}

// Every validateConfig message names a config path, so say which file those paths live in.
async function readDeployment(path: string): Promise<DeploymentConfig> {
  const config = await readJsonc<DeploymentConfig>(path);
  try {
    return validateConfig(config);
  } catch (error) {
    throw new Error(`${relative(root, path)}: ${(error as Error).message}`, { cause: error });
  }
}

function runCommand(
  command: string,
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  label: string,
): void {
  const result = spawnSync(command, argv, { cwd, env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const where = relative(root, cwd) || ".";
    throw new Error(`${where}: ${label} failed. Its output is above.`);
  }
}

// Spawned through pnpmCommand rather than as a bare "pnpm": on Windows the pnpm on PATH is a `.cmd`
// shim Node refuses to spawn without a shell, and `shell: true` would re-split argv and break any
// checkout path containing a space.
function run(args: string[], cwd = root, env: NodeJS.ProcessEnv = process.env): void {
  const [command, argv] = pnpmCommand(args, env);
  runCommand(command, argv, cwd, env, `pnpm ${args.join(" ")}`);
}

/**
 * `wrangler deploy` for one package, spawned as `node <entry>` when the entry point behind the
 * `.bin` shim can be found. That saves the ~0.33s `pnpm exec` costs per call and sidesteps the
 * Windows `.cmd` shim entirely; when it cannot be resolved, the pnpm path is still there.
 */
function deployWorker(dir: string, extraArgs: string[]): void {
  const cwd = join(root, dir);
  const args = ["deploy", "--config", generatedName, ...extraArgs];
  const entry = resolveBinEntry(cwd, "wrangler");
  if (entry) {
    runCommand(process.execPath, [entry, ...args], cwd, process.env, `wrangler ${args.join(" ")}`);
  } else {
    run(["exec", "wrangler", ...args], cwd);
  }
}

function requireSubmodule(): void {
  if (!existsSync(join(root, "cloudflare-os/package.json"))) {
    throw new Error("CloudflareOS submodule is not initialized. Run git submodule update --init.");
  }
}

function build(config: DeploymentConfig): void {
  for (const { args, env } of buildCommands(config)) {
    run(args, root, env ? { ...process.env, ...env } : process.env);
  }
}

// Said once, up front, rather than discovered when the first chat throws.
function reportAiGateway(config: DeploymentConfig): void {
  const gateway = aiGatewayPlan(config);
  if (!gateway) {
    console.warn(
      "\naiGateway.enabled is false: this deployment advertises no model catalog, and each user " +
      "supplies their own model API keys. A Workshop migrated from the hosted deploy will show an " +
      "empty model picker -- see docs/migrate-from-hosted.md.");
    return;
  }
  if (!gateway.needsToken) return;
  // CLOUDFLARE_ACCOUNT_ID pins the account the way the deploys themselves are pinned: every
  // generated config carries `account_id`, but `wrangler secret put` takes only `--name`
  console.warn(
    `\nCF_AI_GATEWAY_API_TOKEN is required by this configuration:\n` +
    gateway.tokenReasons.map((reason) => `  - ${reason}`).join("\n") +
    `\nInstall it before deploying:\n  CLOUDFLARE_ACCOUNT_ID=${config.accountId} ` +
    `pnpm exec wrangler secret put CF_AI_GATEWAY_API_TOKEN ` +
    `--name ${config.workers.workshop.name}\n`);
}

async function main(): Promise<void> {
  requireSubmodule();
  const config = await readDeployment(join(root, "deployment.jsonc"));
  const generated = generateConfigs(config, {
    router: await readJsonc(join(root, packageDirs.router, "wrangler.jsonc")),
    workshop: await readJsonc(join(root, packageDirs.workshop, "wrangler.jsonc")),
    context: await readJsonc(join(root, packageDirs.context, "wrangler.jsonc")),
    scheduler: await readJsonc(join(root, packageDirs.scheduler, "wrangler.jsonc")),
    github: await readJsonc(join(root, packageDirs.github, "wrangler.jsonc")),
    google: await readJsonc(join(root, packageDirs.google, "wrangler.jsonc")),
    pdfRenderer: await readJsonc(join(root, packageDirs.pdfRenderer, "wrangler.jsonc")),
    slack: await readJsonc(join(root, packageDirs.slack, "wrangler.jsonc")),
    customGatekeeper: await readJsonc(join(root, packageDirs.customGatekeeper, "wrangler.jsonc")),
    book: await readJsonc(join(root, packageDirs.book, "wrangler.jsonc")),
    mcpPortal: await readJsonc(join(root, packageDirs.mcpPortal, "wrangler.jsonc")),
    errorReporter: await readJsonc(join(root, packageDirs.errorReporter, "wrangler.jsonc")),
  });
  reportAiGateway(config);

  try {
    for (const [name, generatedConfig] of Object.entries(generated)) {
      await writeFile(
        generatedPaths[name as keyof typeof generatedPaths],
        JSON.stringify(generatedConfig, null, 2) + "\n");
    }
    const check = process.argv.includes("--check");
    if (check) run(["test"]);
    build(config);
    const deployArgs = check ? ["--dry-run"] : [];
    if (config.errorReporting.enabled) {
      deployWorker(packageDirs.errorReporter, deployArgs);
    }
    // Before the Google Gatekeeper, whose PDF_RENDERER binding names it: Cloudflare refuses an
    // upload that binds a Worker which does not exist yet.
    deployWorker(packageDirs.pdfRenderer, deployArgs);
    deployWorker(packageDirs.context, deployArgs);
    deployWorker(packageDirs.scheduler, deployArgs);
    deployWorker(packageDirs.github, deployArgs);
    deployWorker(packageDirs.google, deployArgs);
    deployWorker(packageDirs.slack, deployArgs);
    deployWorker(packageDirs.customGatekeeper, deployArgs);
    deployWorker(packageDirs.book, deployArgs);
    deployWorker(packageDirs.mcpPortal, deployArgs);
    deployWorker(packageDirs.workshop, deployArgs);
    // Last: it binds every one of the above.
    deployWorker(packageDirs.router, deployArgs);
  } finally {
    await Promise.all(Object.values(generatedPaths).map((path) => rm(path, { force: true })));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    // One line, no stack: every failure here is a config or subprocess problem, not a script bug.
    console.error(`\nDeploy failed. ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
