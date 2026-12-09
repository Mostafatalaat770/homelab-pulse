import { describe, expect, it } from "bun:test";
import type { K8sClient } from "./k8s";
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
  async getPodLogs(namespace: string, pod: string, tailLines = 50) {
    return `[${namespace}/${pod}] tail=${tailLines} ok`;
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
    expect(okJson.result.tools).toHaveLength(7);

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
    expect(okPathJson.result.tools).toHaveLength(7);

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
});
