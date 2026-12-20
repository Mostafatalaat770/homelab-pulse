import { BLOCKED_LOG_NAMESPACES } from "./k8s";

const K8S_NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const LOKI_FETCH_TIMEOUT_MS = 10_000;

export interface LokiQueryOptions {
  namespace: string;
  pod?: string;
  filter?: string;
  limit?: number;
  start?: string;
  end?: string;
}

export interface LokiLogEntry {
  timestamp: string;
  line: string;
  labels: Record<string, string>;
}

export interface LokiQueryResult {
  namespace: string;
  query: string;
  entries: LokiLogEntry[];
}

export interface LokiClient {
  queryLogs(options: LokiQueryOptions): Promise<LokiQueryResult>;
}

export interface LokiClientDeps {
  fetchFn?: typeof fetch;
  lokiUrl?: string;
  blockedNamespaces?: Set<string>;
}

function assertValidK8sName(value: string, field: string): void {
  if (!K8S_NAME_RE.test(value) || value.length > 253) {
    throw new Error(`Invalid ${field}: ${value}`);
  }
}

export function createLokiClient(deps: LokiClientDeps = {}): LokiClient {
  const fetchFn = deps.fetchFn ?? fetch;
  const lokiUrl = (deps.lokiUrl ?? process.env.LOKI_URL ?? "").replace(/\/+$/, "");
  const blockedNamespaces = deps.blockedNamespaces ?? BLOCKED_LOG_NAMESPACES;

  return {
    async queryLogs(options: LokiQueryOptions): Promise<LokiQueryResult> {
      const namespace = options.namespace.trim();
      assertValidK8sName(namespace, "namespace");

      if (blockedNamespaces.has(namespace)) {
        throw new Error(`Log access denied for namespace: ${namespace}`);
      }

      if (!lokiUrl) {
        throw new Error("LOKI_URL is not configured");
      }

      const selectorParts = [`namespace="${namespace}"`];
      if (options.pod && options.pod.trim().length > 0) {
        const pod = options.pod.trim();
        assertValidK8sName(pod, "pod");
        selectorParts.push(`pod="${pod}"`);
      }

      const filter = options.filter?.trim() ?? "";
      if (filter.includes("{") || filter.includes("}")) {
        throw new Error("Loki filter must not contain stream selector braces");
      }
      const query = filter.length > 0 ? `{${selectorParts.join(",")}} ${filter}` : `{${selectorParts.join(",")}}`;
      const rawLimit = typeof options.limit === "number" && Number.isFinite(options.limit) ? options.limit : 50;
      const limit = Math.max(1, Math.min(200, Math.floor(rawLimit)));

      const params = new URLSearchParams({
        query,
        limit: String(limit),
        direction: "backward",
      });
      if (options.start?.trim()) params.set("start", options.start.trim());
      if (options.end?.trim()) params.set("end", options.end.trim());

      const res = await fetchFn(`${lokiUrl}/loki/api/v1/query_range?${params.toString()}`, {
        method: "GET",
        signal: AbortSignal.timeout(LOKI_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`Loki API returned ${res.status}`);
      }

      const data = (await res.json()) as {
        data?: {
          result?: Array<{
            stream?: Record<string, string>;
            values?: Array<[string, string]>;
          }>;
        };
      };

      const entries: LokiLogEntry[] = [];
      for (const stream of data.data?.result ?? []) {
        const labels = stream.stream ?? {};
        for (const [ts, line] of stream.values ?? []) {
          entries.push({ timestamp: ts, line, labels });
        }
      }

      return { namespace, query, entries: entries.slice(0, limit) };
    },
  };
}
