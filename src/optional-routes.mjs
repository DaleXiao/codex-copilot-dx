import { DASHBOARD_PATHS } from "./dashboard-assets.mjs";

export { DASHBOARD_PATHS };
export const DASHBOARD_API_PATHS = new Set(["/_ccdx/ui/animation", "/_ccdx/ui/models/live", "/_ccdx/ui/usage", "/_ccdx/ui/auth", "/_ccdx/ui/providers", "/_ccdx/ui/settings", "/_ccdx/ui/m365/accounts", "/_ccdx/ui/updates", "/_ccdx/ui/account", "/_ccdx/ui/checks", "/_ccdx/ui/connections", "/_ccdx/ui/context", "/_ccdx/ui/privacy"]);

DASHBOARD_API_PATHS.add("/_ccdx/ui/gemini");
DASHBOARD_API_PATHS.add("/_ccdx/ui/copilot/billing");
DASHBOARD_API_PATHS.add("/_ccdx/ui/annual-report");

export const WELL_KNOWN_DISCOVERY_PREFIXES = Object.freeze([
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
  "/.well-known/openid-configuration",
]);
const WELL_KNOWN_DISCOVERY_MAX_LENGTH = 160;
const WELL_KNOWN_DISCOVERY_MAX_SEGMENTS = 6;
const WELL_KNOWN_DISCOVERY_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;

export function isWellKnownDiscoveryPath(pathname) {
  if (typeof pathname !== "string" || pathname.length === 0 || pathname.length > WELL_KNOWN_DISCOVERY_MAX_LENGTH) {
    return false;
  }
  if (pathname.endsWith("//")) return false;
  const normalized = pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  for (const prefix of WELL_KNOWN_DISCOVERY_PREFIXES) {
    if (normalized === prefix) return true;
    if (!normalized.startsWith(`${prefix}/`)) continue;
    const suffix = normalized.slice(prefix.length + 1);
    if (!suffix) return false;
    const segments = suffix.split("/");
    if (segments.length > WELL_KNOWN_DISCOVERY_MAX_SEGMENTS) return false;
    return segments.every(segment => !segment.includes("..") && WELL_KNOWN_DISCOVERY_SEGMENT_RE.test(segment));
  }
  return false;
}

export function isWellKnownDiscoveryRoute(method, pathname) {
  return (method === "GET" || method === "HEAD") && isWellKnownDiscoveryPath(pathname);
}

export function isOptionalRoute(method, pathname) {
  return DASHBOARD_API_PATHS.has(pathname) || pathname === "/mcp/image"
    || isWellKnownDiscoveryRoute(method, pathname)
    || ((method === "GET" || method === "HEAD") && DASHBOARD_PATHS.has(pathname));
}

// Optional handlers load only on their own routes. Failure is contained by the
// shared HTTP dispatcher and cannot initialize or change core inference.
export function createOptionalRoutes(options = {}) {
  let tools = null;
  let annualReport = null;
  let pending = 0;
  return {
    dispose() { tools?.dispose(); },
    busy: () => pending > 0 || tools?.busy?.() === true,
    exportState() { return { images: [], bytes: 0 }; },
    async importState(state) {
      if (!state || !Array.isArray(state.images)) throw new Error("Invalid optional-service handoff");
      // Old edit handles are retired; completed files remain user artifacts.
    },
    async handle(req, res, pathname) {
      pending++;
      try {
      if (DASHBOARD_API_PATHS.has(pathname)) {
        const { handleDashboardApi } = await import("./dashboard-api.mjs");
        if (["/_ccdx/ui/account", "/_ccdx/ui/checks"].includes(pathname)) {
          const { createDashboardTools } = await import("./dashboard-tools.mjs");
          tools ||= createDashboardTools(options.dashboardOptions);
        }
        if (pathname === "/_ccdx/ui/annual-report" && !annualReport) {
          const { createAnnualReport } = await import("./annual-report.mjs");
          annualReport ||= createAnnualReport({ env: options.dashboardOptions?.env || options.env,
            home: options.dashboardOptions?.home, defaultModel: options.dashboardOptions?.annualReportModel });
        }
        return await handleDashboardApi(req, res, pathname, { ...options.dashboardOptions, tools, annualReport });
      }
      if ((req.method === "GET" || req.method === "HEAD") && DASHBOARD_PATHS.has(pathname)) {
        const { serveDashboard } = await import("./dashboard.mjs");
        return await serveDashboard(req, res, pathname);
      }
      if (isWellKnownDiscoveryRoute(req.method, pathname)) {
        res.writeHead(404, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        if (req.method === "HEAD") res.end();
        else res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      if (pathname === "/mcp/image") {
        res.writeHead(410, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ error: { code: "ccdx_image_mcp_retired", message: "Use Codex's built-in image tool through CCDX. The image MCP is retired." } }));
      }
      } finally { pending--; }
    },
  };
}
