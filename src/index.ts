import { createInClusterK8sClient, type K8sClient } from "./k8s";
import { handleMcpRequest } from "./mcp";
import { renderDashboard } from "./ui";

export function createApp(deps?: { k8s?: K8sClient; gitSha?: string; tailnetDomain?: string; mcpAuthToken?: string }) {
  const k8s = deps?.k8s ?? createInClusterK8sClient();
  const gitSha = deps?.gitSha ?? process.env.GIT_SHA ?? "dev";
  const tailnetDomain = deps?.tailnetDomain ?? process.env.TAILNET_DOMAIN ?? "";
  const mcpAuthToken = deps?.mcpAuthToken ?? process.env.MCP_AUTH_TOKEN ?? "";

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
      return Response.json({ ok: true, gitSha });
    }

    if (url.pathname === "/api/status") {
      const overview = await k8s.getClusterOverview();
      return Response.json({ ...overview, gitSha });
    }

    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      if (req.method === "GET") {
        return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST, OPTIONS" } });
      }
      if (req.method === "POST") {
        if (mcpAuthToken) {
          const auth = req.headers.get("authorization") ?? "";
          const apiKey = req.headers.get("x-api-key") ?? "";
          const pathToken = url.pathname.startsWith("/mcp/") ? url.pathname.slice("/mcp/".length) : "";
          if (auth !== `Bearer ${mcpAuthToken}` && apiKey !== mcpAuthToken && pathToken !== mcpAuthToken) {
            return Response.json(
              { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } },
              { status: 401, headers: { "WWW-Authenticate": "Bearer", "Access-Control-Allow-Origin": "*" } }
            );
          }
        }
        let body: Record<string, unknown>;
        try {
          body = (await req.json()) as Record<string, unknown>;
        } catch {
          return Response.json(
            { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
            { status: 400 }
          );
        }
        const { status, payload } = await handleMcpRequest(body, k8s, gitSha);
        if (payload === null) {
          return new Response(null, { status });
        }
        return Response.json(payload, { status, headers: { "Access-Control-Allow-Origin": "*" } });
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
  const port = Number(process.env.PORT ?? 3000);
  const server = Bun.serve({ port, fetch: createApp() });
  console.log(`homelab-pulse listening on http://0.0.0.0:${server.port}`);
}
