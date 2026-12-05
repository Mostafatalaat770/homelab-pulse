import type { K8sClient } from "./k8s";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, any>;
}

const TOOLS = [
  {
    name: "cluster_overview",
    description: "Get live Kubernetes node health, ArgoCD application summary, pod counts, and CronJobs.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_pods",
    description: "List Kubernetes pods and their readiness/restart counts, optionally filtered by namespace.",
    inputSchema: {
      type: "object",
      properties: {
        namespace: { type: "string", description: "Optional Kubernetes namespace filter" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_argocd_apps",
    description: "List all ArgoCD Applications with sync status, health status, and deployed Git revision.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_cronjobs",
    description: "List all Kubernetes CronJobs with schedules and last scheduled timestamps.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

export async function handleMcpRequest(
  body: JsonRpcRequest,
  k8s: K8sClient,
  version: string
): Promise<{ status: number; payload: Record<string, unknown> | null }> {
  const id = body.id ?? null;

  if (body.method === "notifications/initialized") {
    return { status: 202, payload: null };
  }

  if (body.method === "initialize") {
    return {
      status: 200,
      payload: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "homelab-pulse", version },
        },
      },
    };
  }

  if (body.method === "tools/list") {
    return {
      status: 200,
      payload: { jsonrpc: "2.0", id, result: { tools: TOOLS } },
    };
  }

  if (body.method === "tools/call") {
    const toolName = body.params?.name;
    const args = (body.params?.arguments ?? {}) as Record<string, unknown>;
    let data: unknown;

    if (toolName === "cluster_overview") {
      data = await k8s.getClusterOverview();
    } else if (toolName === "list_pods") {
      const ns = typeof args.namespace === "string" && args.namespace.length > 0 ? args.namespace : undefined;
      data = await k8s.listPods(ns);
    } else if (toolName === "list_argocd_apps") {
      data = await k8s.listArgoApps();
    } else if (toolName === "list_cronjobs") {
      data = await k8s.listCronJobs();
    } else {
      return {
        status: 200,
        payload: {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${String(toolName)}` },
        },
      };
    }

    return {
      status: 200,
      payload: {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        },
      },
    };
  }

  return {
    status: 200,
    payload: {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(body.method)}` },
    },
  };
}
