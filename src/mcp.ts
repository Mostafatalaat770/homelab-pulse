import type { K8sClient } from "./k8s";
import { createLokiClient, type LokiClient } from "./loki";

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
  {
    name: "get_pod_logs",
    description:
      "Fetch the most recent log lines for a specific Kubernetes pod. Supports optional container name (auto-selects first container for multi-container pods when omitted) and previous crashed container logs.",
    inputSchema: {
      type: "object",
      properties: {
        namespace: { type: "string", description: "Kubernetes namespace of the pod" },
        pod: { type: "string", description: "Exact pod name" },
        tailLines: { type: "number", description: "Number of trailing log lines (1-200, default 50)" },
        container: {
          type: "string",
          description: "Optional container name for multi-container pods (defaults to first container if omitted)",
        },
        previous: {
          type: "boolean",
          description: "If true, fetch logs from the previous terminated container instance (default false)",
        },
      },
      required: ["namespace", "pod"],
      additionalProperties: false,
    },
  },
  {
    name: "list_events",
    description: "List recent Kubernetes cluster events (warnings and normal events), newest first.",
    inputSchema: {
      type: "object",
      properties: {
        namespace: { type: "string", description: "Optional namespace filter" },
        limit: { type: "number", description: "Max events to return (1-100, default 30)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "node_metrics",
    description: "Get live CPU and memory usage for cluster nodes from Kubernetes metrics-server.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "query_loki",
    description:
      "Query read-only logs from Loki for a single explicitly specified allowed namespace (blocked namespaces are denied).",
    inputSchema: {
      type: "object",
      properties: {
        namespace: { type: "string", description: "Required Kubernetes namespace (must not be blocked)" },
        pod: { type: "string", description: "Optional exact pod name filter" },
        filter: { type: "string", description: 'Optional LogQL line filter stage, e.g. |= "error"' },
        limit: { type: "number", description: "Max log entries to return (1-200, default 50)" },
        start: { type: "string", description: "Optional Loki start timestamp (RFC3339 or Unix nanoseconds)" },
        end: { type: "string", description: "Optional Loki end timestamp (RFC3339 or Unix nanoseconds)" },
      },
      required: ["namespace"],
      additionalProperties: false,
    },
  },
];

export async function handleMcpRequest(
  body: JsonRpcRequest,
  k8s: K8sClient,
  version: string,
  loki: LokiClient = createLokiClient()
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

    try {
      if (toolName === "cluster_overview") {
        data = await k8s.getClusterOverview();
      } else if (toolName === "list_pods") {
        const ns = typeof args.namespace === "string" && args.namespace.length > 0 ? args.namespace : undefined;
        data = await k8s.listPods(ns);
      } else if (toolName === "list_argocd_apps") {
        data = await k8s.listArgoApps();
      } else if (toolName === "list_cronjobs") {
        data = await k8s.listCronJobs();
      } else if (toolName === "get_pod_logs") {
        if (typeof args.namespace !== "string" || typeof args.pod !== "string" || !args.namespace || !args.pod) {
          return {
            status: 200,
            payload: {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "Missing required arguments: namespace and pod" },
            },
          };
        }
        const tail = typeof args.tailLines === "number" ? args.tailLines : 50;
        const container =
          typeof args.container === "string" && args.container.trim().length > 0
            ? args.container.trim()
            : undefined;
        const previous = args.previous === true;
        data = await k8s.getPodLogs(args.namespace, args.pod, tail, { container, previous });
      } else if (toolName === "list_events") {
        const ns = typeof args.namespace === "string" && args.namespace.length > 0 ? args.namespace : undefined;
        const limit = typeof args.limit === "number" ? args.limit : 30;
        data = await k8s.listEvents(ns, limit);
      } else if (toolName === "node_metrics") {
        data = await k8s.getNodeMetrics();
      } else if (toolName === "query_loki") {
        if (typeof args.namespace !== "string" || args.namespace.trim().length === 0) {
          return {
            status: 200,
            payload: {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "Missing required argument: namespace" },
            },
          };
        }
        data = await loki.queryLogs({
          namespace: args.namespace,
          pod: typeof args.pod === "string" ? args.pod : undefined,
          filter: typeof args.filter === "string" ? args.filter : undefined,
          limit: typeof args.limit === "number" ? args.limit : 50,
          start: typeof args.start === "string" ? args.start : undefined,
          end: typeof args.end === "string" ? args.end : undefined,
        });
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
    } catch (err) {
      return {
        status: 200,
        payload: {
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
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
