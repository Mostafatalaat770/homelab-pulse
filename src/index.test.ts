import { describe, expect, it } from "bun:test";
import { createInClusterK8sClient, parseBlockedLogNamespaces, type K8sClient, type PodLogsOptions } from "./k8s";
import { createLokiClient } from "./loki";
import { createApp } from "./index";

const mockK8s: K8sClient = {
  async getClusterOverview() {
    return {
      inCluster: true,
      timestamp: "2026-12-05T10:00:00Z",
      nodes: [
        {
          name: "oci-arm-01",
          ready: true,
          arch: "arm64",
          kubelet: "v1.37.3+k3s1",
          cpuCapacity: "4",
          memoryCapacity: "24Gi",
        },
      ],
      argoApps: [
        { name: "sure", sync: "Synced", health: "Healthy", revision: "abc1234" },
        { name: "openbao", sync: "Synced", health: "Healthy", revision: "def5678" },
      ],
      pods: { total: 12, running: 12, nonRunning: [] },
      cronJobs: [
        { name: "sure-backup", namespace: "sure", schedule: "0 2 * * *", suspend: false, lastSchedule: null },
      ],
    };
  },
  async listPods(namespace?: string) {
    const pods = [
      { name: "sure-web-1", namespace: "sure", phase: "Running", ready: true, restarts: 0, node: "oci-arm-01" },
      { name: "openbao-0", namespace: "openbao", phase: "Running", ready: true, restarts: 0, node: "oci-arm-01" },
    ];
    return namespace ? pods.filter((p) => p.namespace === namespace) : pods;
  },
  async listArgoApps() {
    return [{ name: "sure", sync: "Synced", health: "Healthy", revision: "abc1234" }];
  },
  async listCronJobs() {
    return [{ name: "sure-backup", namespace: "sure", schedule: "0 2 * * *", suspend: false, lastSchedule: null }];
  },
  async getPodLogs(namespace: string, pod: string, tailLines = 50, options: PodLogsOptions = {}) {
    return `[${namespace}/${pod}] tail=${tailLines} container=${options.container ?? "default"} previous=${Boolean(options.previous)}`;
  },
  async listEvents(namespace?: string) {
    return [
      {
        namespace: namespace ?? "sure",
        name: "sure-web-1",
        type: "Normal",
        reason: "Started",
        message: "Started container sure-web",
        count: 1,
        lastTimestamp: "2026-12-05T10:00:00Z",
      },
    ];
  },
  async getNodeMetrics() {
    return [{ name: "oci-arm-01", cpu: "320m", memory: "5100Mi", timestamp: "2026-12-05T10:00:00Z" }];
  },
};

const app = createApp({ k8s: mockK8s, gitSha: "1a2b3c4d", tailnetDomain: "example.ts.net" });

describe("homelab-pulse", () => {
  it("responds ok on /healthz", async () => {
    const res = await app(new Request("http://localhost/healthz"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, gitSha: "1a2b3c4d" });
  });

  it("returns cluster snapshot on /api/status", async () => {
    const res = await app(new Request("http://localhost/api/status"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.nodes[0].name).toBe("oci-arm-01");
    expect(body.argoApps).toHaveLength(2);
  });

  it("renders dashboard HTML with commit sha and links", async () => {
    const res = await app(new Request("http://localhost/"));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Homelab Pulse");
    expect(html).toContain("1a2b3c4");
    expect(html).toContain("https://sure.example.ts.net");
  });

  it("handles MCP initialize, tools/list, and tools/call", async () => {
    const initRes = await app(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      })
    );
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as any;
    expect(initJson.result.serverInfo.name).toBe("homelab-pulse");

    const listRes = await app(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      })
    );
    const listJson = (await listRes.json()) as any;
    expect(listJson.result.tools.map((t: any) => t.name)).toContain("list_argocd_apps");

    const callRes = await app(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "list_pods", arguments: { namespace: "sure" } },
        }),
      })
    );
    const callJson = (await callRes.json()) as any;
    const parsed = JSON.parse(callJson.result.content[0].text);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].name).toBe("sure-web-1");
  });

  it("passes container and previous options to get_pod_logs via MCP", async () => {
    const res = await app(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "get_pod_logs",
            arguments: {
              namespace: "n8n",
              pod: "n8n-abc123",
              tailLines: 25,
              container: "task-runners",
              previous: true,
            },
          },
        }),
      })
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    const text = JSON.parse(json.result.content[0].text);
    expect(text).toBe("[n8n/n8n-abc123] tail=25 container=task-runners previous=true");
  });

  it("supports explicit container, previous=true, and multi-container fallback in K8sClient.getPodLogs", async () => {
    const calls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/log?tailLines=20&limitBytes=65536&container=task-runners&previous=true")) {
        return new Response("runner crashed\n", { status: 200 });
      }
      if (url.endsWith("/pods/n8n-multi/log?tailLines=50&limitBytes=65536")) {
        return new Response("a container name must be specified", { status: 400 });
      }
      if (url.endsWith("/pods/n8n-multi")) {
        return new Response(
          JSON.stringify({ spec: { containers: [{ name: "n8n" }, { name: "task-runners" }] } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/pods/n8n-multi/log?tailLines=50&limitBytes=65536&container=n8n")) {
        return new Response("n8n ready\n", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const k8s = createInClusterK8sClient({
      fetchFn: fakeFetch,
      readTokenFn: () => "test-token",
      k8sHost: "https://k8s.test",
    });

    const explicitLogs = await k8s.getPodLogs("n8n", "n8n-multi", 20, {
      container: "task-runners",
      previous: true,
    });
    expect(explicitLogs).toBe("runner crashed\n");

    const fallbackLogs = await k8s.getPodLogs("n8n", "n8n-multi", 50);
    expect(fallbackLogs).toBe("[container: n8n]\nn8n ready\n");
    expect(calls).toContain("https://k8s.test/api/v1/namespaces/n8n/pods/n8n-multi");
  });

  it("enforces Bearer token auth on /mcp when mcpAuthToken is set", async () => {
    const authedApp = createApp({ k8s: mockK8s, gitSha: "1a2b3c4d", mcpAuthToken: "super-secret" });

    const unauthRes = await authedApp(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
    );
    expect(unauthRes.status).toBe(401);

    const wrongRes = await authedApp(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
    );
    expect(wrongRes.status).toBe(401);

    const okRes = await authedApp(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer super-secret" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
    );
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as any;
    expect(okJson.result.tools).toHaveLength(8);

    const wrongPathRes = await authedApp(
      new Request("http://localhost/mcp/wrong", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
    );
    expect(wrongPathRes.status).toBe(401);

    const okPathRes = await authedApp(
      new Request("http://localhost/mcp/super-secret", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
    );
    expect(okPathRes.status).toBe(200);
    const okPathJson = (await okPathRes.json()) as any;
    expect(okPathJson.result.tools).toHaveLength(8);

    const metricsRes = await authedApp(
      new Request("http://localhost/mcp/super-secret", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "node_metrics" },
        }),
      })
    );
    expect(metricsRes.status).toBe(200);
    const metricsJson = (await metricsRes.json()) as any;
    expect(JSON.parse(metricsJson.result.content[0].text)[0].name).toBe("oci-arm-01");
  });

  it("fails closed on /mcp when requireMcpAuth is true and token is empty", async () => {
    const lockedApp = createApp({ k8s: mockK8s, gitSha: "1a2b3c4d", mcpAuthToken: "", requireMcpAuth: true });
    const res = await lockedApp(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
    );
    expect(res.status).toBe(503);
  });

  it("rejects null JSON body and oversized bodies on /mcp", async () => {
    const nullRes = await app(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "null",
      })
    );
    expect(nullRes.status).toBe(400);

    const bigBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", pad: "a".repeat(70_000) });
    const bigRes = await app(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: bigBody,
      })
    );
    expect(bigRes.status).toBe(413);
  });

  it("returns JSON-RPC -32000 error when k8s call throws", async () => {
    const failingK8s: K8sClient = {
      ...mockK8s,
      async getPodLogs() {
        throw new Error("Log access denied for namespace: openbao");
      },
    };
    const failingApp = createApp({ k8s: failingK8s, gitSha: "1a2b3c4d" });
    const res = await failingApp(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "get_pod_logs", arguments: { namespace: "openbao", pod: "openbao-0" } },
        }),
      })
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.error.code).toBe(-32000);
    expect(json.error.message).toContain("openbao");
  });

  it("parses BLOCKED_LOG_NAMESPACES with safe default fallback", () => {
    const defaults = parseBlockedLogNamespaces(undefined);
    expect(defaults.has("tailscale")).toBe(true);
    expect(defaults.has("openbao")).toBe(true);

    const custom = parseBlockedLogNamespaces("openbao, external-secrets, kube-system, argocd");
    expect(custom.has("tailscale")).toBe(false);
    expect(custom.has("openbao")).toBe(true);
  });

  it("enforces blocked namespaces and clamps limit in query_loki", async () => {
    let calledUrl = "";
    const loki = createLokiClient({
      lokiUrl: "http://loki.monitoring.svc.cluster.local:3100",
      blockedNamespaces: new Set(["openbao", "kube-system"]),
      fetchFn: (async (input: string | URL | Request) => {
        calledUrl = String(input);
        return Response.json({
          data: {
            result: [{ stream: { namespace: "tailscale" }, values: [["1", "ready"]] }],
          },
        });
      }) as typeof fetch,
    });

    await expect(loki.queryLogs({ namespace: "openbao" })).rejects.toThrow("Log access denied");

    const result = await loki.queryLogs({ namespace: "tailscale", limit: 999 });
    expect(calledUrl).toContain("/loki/api/v1/query_range?");
    expect(calledUrl).toContain("limit=200");
    expect(result.entries[0]?.line).toBe("ready");
  });
});
