import { createHash, timingSafeEqual } from "node:crypto";
import { createInClusterK8sClient, type K8sClient } from "./k8s";
import { createLokiClient, type LokiClient } from "./loki";
import { handleMcpRequest } from "./mcp";
import { renderDashboard } from "./ui";

const MAX_MCP_BODY_BYTES = 65_536;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 60;

function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function createApp(deps?: {
  k8s?: K8sClient;
  loki?: LokiClient;
  gitSha?: string;
  tailnetDomain?: string;
  mcpAuthToken?: string;
  requireMcpAuth?: boolean;
  isShuttingDown?: () => boolean;
}) {
  const k8s = deps?.k8s ?? createInClusterK8sClient();
  const loki = deps?.loki ?? createLokiClient();
  const gitSha = deps?.gitSha ?? process.env.GIT_SHA ?? "dev";
  const tailnetDomain = deps?.tailnetDomain ?? process.env.TAILNET_DOMAIN ?? "";
  const mcpAuthToken = deps?.mcpAuthToken ?? process.env.MCP_AUTH_TOKEN ?? "";
  const requireMcpAuth = deps?.requireMcpAuth ?? Boolean(process.env.KUBERNETES_SERVICE_HOST);
  const isShuttingDown = deps?.isShuttingDown ?? (() => false);
  const rateLimits = new Map<string, number[]>();

  function isRateLimited(ip: string): boolean {
    const now = Date.now();
    if (rateLimits.size > 500) {
      for (const [key, timestamps] of rateLimits.entries()) {
        const fresh = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
        if (fresh.length === 0) rateLimits.delete(key);
        else rateLimits.set(key, fresh);
      }
    }
    const recent = (rateLimits.get(ip) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (recent.length >= RATE_LIMIT_MAX_REQUESTS) {
      rateLimits.set(ip, recent);
      return true;
    }
    recent.push(now);
    rateLimits.set(ip, recent);
    return false;
  }

  return async function fetchHandler(req: Request): Promise<Response> {
    const url = new URL(req.url);

    if (req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key",
        },
      });
    }

    if (url.pathname === "/healthz") {
      if (isShuttingDown()) {
        return Response.json({ ok: false, gitSha }, { status: 503 });
      }
      return Response.json({ ok: true, gitSha });
    }

    if (url.pathname === "/api/status") {
      const overview = await k8s.getClusterOverview();
      return Response.json({ ...overview, gitSha });
    }

    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      const corsHeaders = { "Access-Control-Allow-Origin": "*" };
      if (req.method === "GET") {
        return new Response("Method Not Allowed", {
          status: 405,
          headers: { Allow: "POST, OPTIONS", ...corsHeaders },
        });
      }
      if (req.method === "POST") {
        if (requireMcpAuth && !mcpAuthToken) {
          return Response.json(
            { jsonrpc: "2.0", id: null, error: { code: -32000, message: "MCP auth token not configured" } },
            { status: 503, headers: corsHeaders }
          );
        }
        const clientIp = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
        if (isRateLimited(clientIp)) {
          return Response.json(
            { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Rate limit exceeded" } },
            { status: 429, headers: corsHeaders }
          );
        }
        if (mcpAuthToken) {
          const auth = req.headers.get("authorization") ?? "";
          const apiKey = req.headers.get("x-api-key") ?? "";
          const pathToken = url.pathname.startsWith("/mcp/") ? url.pathname.slice("/mcp/".length) : "";
          const authorized =
            safeEqual(auth, `Bearer ${mcpAuthToken}`) ||
            safeEqual(apiKey, mcpAuthToken) ||
            (pathToken.length > 0 && safeEqual(pathToken, mcpAuthToken));
          if (!authorized) {
            return Response.json(
              { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } },
              { status: 401, headers: { "WWW-Authenticate": "Bearer", ...corsHeaders } }
            );
          }
        }
        const contentLength = Number(req.headers.get("content-length") ?? "0");
        if (Number.isFinite(contentLength) && contentLength > MAX_MCP_BODY_BYTES) {
          return Response.json(
            { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body too large" } },
            { status: 413, headers: corsHeaders }
          );
        }
        const rawText = await req.text();
        if (Buffer.byteLength(rawText, "utf8") > MAX_MCP_BODY_BYTES) {
          return Response.json(
            { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body too large" } },
            { status: 413, headers: corsHeaders }
          );
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          return Response.json(
            { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
            { status: 400, headers: corsHeaders }
          );
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          return Response.json(
            { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
            { status: 400, headers: corsHeaders }
          );
        }
        const { status, payload } = await handleMcpRequest(parsed as Record<string, unknown>, k8s, gitSha, loki);
        if (payload === null) {
          return new Response(null, { status, headers: corsHeaders });
        }
        return Response.json(payload, { status, headers: corsHeaders });
      }
    }

    if (url.pathname === "/" && (req.method === "GET" || req.method === "HEAD")) {
      const overview = await k8s.getClusterOverview();
      return new Response(req.method === "HEAD" ? null : renderDashboard(overview, gitSha, tailnetDomain), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    return new Response("Not Found", { status: 404 });
  };
}

if (import.meta.main) {
  if (process.env.KUBERNETES_SERVICE_HOST && !process.env.MCP_AUTH_TOKEN) {
    console.error("FATAL: MCP_AUTH_TOKEN is required in-cluster");
    process.exit(1);
  }
  let shuttingDown = false;
  const port = Number(process.env.PORT ?? 3000);
  const server = Bun.serve({ port, fetch: createApp({ isShuttingDown: () => shuttingDown }) });
  console.log(`homelab-pulse listening on http://0.0.0.0:${server.port}`);

  const shutdown = () => {
    shuttingDown = true;
    server.stop(false).then(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
