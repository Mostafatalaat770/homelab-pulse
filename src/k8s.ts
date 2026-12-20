import { existsSync, readFileSync } from "node:fs";

const SA_TOKEN_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/token";
const CA_CERT_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt";
const CA_CERT = existsSync(CA_CERT_PATH) ? readFileSync(CA_CERT_PATH, "utf8") : undefined;
const K8S_HOST = process.env.KUBERNETES_SERVICE_HOST
  ? `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT_HTTPS ?? "443"}`
  : "https://kubernetes.default.svc";
const K8S_NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const DEFAULT_BLOCKED_LOG_NAMESPACES = ["openbao", "external-secrets", "kube-system", "argocd", "tailscale"];

export function parseBlockedLogNamespaces(raw?: string): Set<string> {
  const source = raw ?? DEFAULT_BLOCKED_LOG_NAMESPACES.join(",");
  return new Set(
    source
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

export const BLOCKED_LOG_NAMESPACES = parseBlockedLogNamespaces(process.env.BLOCKED_LOG_NAMESPACES);
const K8S_FETCH_TIMEOUT_MS = 10_000;

function assertValidK8sName(value: string, field: string): void {
  if (!K8S_NAME_RE.test(value) || value.length > 253) {
    throw new Error(`Invalid ${field}: ${value}`);
  }
}

export interface PodSummary {
  name: string;
  namespace: string;
  phase: string;
  ready: boolean;
  restarts: number;
  node: string;
}

export interface ArgoAppSummary {
  name: string;
  sync: string;
  health: string;
  revision: string;
}

export interface CronJobSummary {
  name: string;
  namespace: string;
  schedule: string;
  suspend: boolean;
  lastSchedule: string | null;
}

export interface NodeSummary {
  name: string;
  ready: boolean;
  arch: string;
  kubelet: string;
  cpuCapacity: string;
  memoryCapacity: string;
}

export interface ClusterOverview {
  inCluster: boolean;
  timestamp: string;
  nodes: NodeSummary[];
  argoApps: ArgoAppSummary[];
  pods: {
    total: number;
    running: number;
    nonRunning: PodSummary[];
  };
  cronJobs: CronJobSummary[];
  error?: string;
}

export interface EventSummary {
  namespace: string;
  name: string;
  type: string;
  reason: string;
  message: string;
  count: number;
  lastTimestamp: string | null;
}

export interface NodeMetricsSummary {
  name: string;
  cpu: string;
  memory: string;
  timestamp: string;
}

export interface PodLogsOptions {
  container?: string;
  previous?: boolean;
}

export interface K8sClient {
  getClusterOverview(): Promise<ClusterOverview>;
  listPods(namespace?: string): Promise<PodSummary[]>;
  listArgoApps(): Promise<ArgoAppSummary[]>;
  listCronJobs(): Promise<CronJobSummary[]>;
  getPodLogs(
    namespace: string,
    pod: string,
    tailLines?: number,
    options?: PodLogsOptions
  ): Promise<string>;
  listEvents(namespace?: string, limit?: number): Promise<EventSummary[]>;
  getNodeMetrics(): Promise<NodeMetricsSummary[]>;
}

export interface K8sClientDeps {
  fetchFn?: typeof fetch;
  readTokenFn?: () => string | null;
  k8sHost?: string;
}

class K8sHttpError extends Error {
  readonly status: number;
  readonly path: string;

  constructor(path: string, status: number) {
    super(`K8s API ${path} returned ${status}`);
    this.status = status;
    this.path = path;
  }
}

function mapPod(item: any): PodSummary {
  const statuses: any[] = item?.status?.containerStatuses ?? [];
  const ready = statuses.length > 0 && statuses.every((c) => Boolean(c.ready));
  const restarts = statuses.reduce((acc, c) => acc + (c.restartCount ?? 0), 0);
  return {
    name: item?.metadata?.name ?? "unknown",
    namespace: item?.metadata?.namespace ?? "default",
    phase: item?.status?.phase ?? "Unknown",
    ready,
    restarts,
    node: item?.spec?.nodeName ?? "",
  };
}

function mapArgoApp(item: any): ArgoAppSummary {
  return {
    name: item?.metadata?.name ?? "unknown",
    sync: item?.status?.sync?.status ?? "Unknown",
    health: item?.status?.health?.status ?? "Unknown",
    revision: String(item?.status?.sync?.revision ?? "").slice(0, 7),
  };
}

function mapCronJob(item: any): CronJobSummary {
  return {
    name: item?.metadata?.name ?? "unknown",
    namespace: item?.metadata?.namespace ?? "default",
    schedule: item?.spec?.schedule ?? "",
    suspend: Boolean(item?.spec?.suspend),
    lastSchedule: item?.status?.lastScheduleTime ?? null,
  };
}

function mapNode(item: any): NodeSummary {
  const conds: any[] = item?.status?.conditions ?? [];
  const ready = conds.some((c) => c.type === "Ready" && c.status === "True");
  return {
    name: item?.metadata?.name ?? "unknown",
    ready,
    arch: item?.status?.nodeInfo?.architecture ?? "",
    kubelet: item?.status?.nodeInfo?.kubeletVersion ?? "",
    cpuCapacity: item?.status?.capacity?.cpu ?? "",
    memoryCapacity: item?.status?.capacity?.memory ?? "",
  };
}

export function createInClusterK8sClient(deps: K8sClientDeps = {}): K8sClient {
  const fetchFn = deps.fetchFn ?? fetch;
  const k8sHost = deps.k8sHost ?? K8S_HOST;
  let cachedToken: string | null = null;
  let cachedTokenAt = 0;

  const readToken = (): string | null => {
    if (deps.readTokenFn) return deps.readTokenFn();
    const now = Date.now();
    if (cachedToken !== null && now - cachedTokenAt < 60_000) {
      return cachedToken;
    }
    cachedToken = existsSync(SA_TOKEN_PATH) ? readFileSync(SA_TOKEN_PATH, "utf8").trim() : null;
    cachedTokenAt = now;
    return cachedToken;
  };

  async function k8sGet<T>(path: string, token: string): Promise<T> {
    const res = await fetchFn(`${k8sHost}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(K8S_FETCH_TIMEOUT_MS),
      ...(CA_CERT ? { tls: { ca: CA_CERT } } : {}),
    } as RequestInit);
    if (!res.ok) {
      throw new K8sHttpError(path, res.status);
    }
    return (await res.json()) as T;
  }

  async function k8sGetText(path: string, token: string): Promise<string> {
    const res = await fetchFn(`${k8sHost}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(K8S_FETCH_TIMEOUT_MS),
      ...(CA_CERT ? { tls: { ca: CA_CERT } } : {}),
    } as RequestInit);
    if (!res.ok) {
      throw new K8sHttpError(path, res.status);
    }
    return await res.text();
  }

  return {
    async listPods(namespace?: string): Promise<PodSummary[]> {
      if (namespace) assertValidK8sName(namespace, "namespace");
      const token = readToken();
      if (!token) return [];
      const path = namespace
        ? `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods`
        : "/api/v1/pods";
      const data = await k8sGet<{ items?: any[] }>(path, token);
      return (data.items ?? []).map(mapPod);
    },

    async listArgoApps(): Promise<ArgoAppSummary[]> {
      const token = readToken();
      if (!token) return [];
      const data = await k8sGet<{ items?: any[] }>(
        "/apis/argoproj.io/v1alpha1/namespaces/argocd/applications",
        token
      );
      return (data.items ?? []).map(mapArgoApp).sort((a, b) => a.name.localeCompare(b.name));
    },

    async listCronJobs(): Promise<CronJobSummary[]> {
      const token = readToken();
      if (!token) return [];
      const data = await k8sGet<{ items?: any[] }>("/apis/batch/v1/cronjobs", token);
      return (data.items ?? []).map(mapCronJob).sort((a, b) => a.name.localeCompare(b.name));
    },

    async getPodLogs(
      namespace: string,
      pod: string,
      tailLines = 50,
      options: PodLogsOptions = {}
    ): Promise<string> {
      assertValidK8sName(namespace, "namespace");
      assertValidK8sName(pod, "pod");
      const container =
        typeof options.container === "string" && options.container.trim().length > 0
          ? options.container.trim()
          : undefined;
      if (container) {
        assertValidK8sName(container, "container");
      }
      const previous = options.previous === true;

      if (BLOCKED_LOG_NAMESPACES.has(namespace)) {
        throw new Error(`Log access denied for namespace: ${namespace}`);
      }
      const token = readToken();
      if (!token) return "";

      const clamped = Math.max(1, Math.min(200, Math.floor(tailLines)));
      const basePath = `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(pod)}/log`;
      const buildQuery = (selectedContainer?: string): string => {
        let q = `?tailLines=${clamped}&limitBytes=65536`;
        if (selectedContainer) {
          q += `&container=${encodeURIComponent(selectedContainer)}`;
        }
        if (previous) {
          q += "&previous=true";
        }
        return q;
      };

      try {
        return await k8sGetText(`${basePath}${buildQuery(container)}`, token);
      } catch (err) {
        if (!container && err instanceof K8sHttpError && err.status === 400) {
          const podSpec = await k8sGet<{ spec?: { containers?: Array<{ name?: string }> } }>(
            `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(pod)}`,
            token
          );
          const firstContainer = podSpec?.spec?.containers?.find((c) => Boolean(c?.name))?.name;
          if (firstContainer) {
            const logs = await k8sGetText(`${basePath}${buildQuery(firstContainer)}`, token);
            return `[container: ${firstContainer}]\n${logs}`;
          }
        }
        throw err;
      }
    },

    async listEvents(namespace?: string, limit = 30): Promise<EventSummary[]> {
      if (namespace) assertValidK8sName(namespace, "namespace");
      const token = readToken();
      if (!token) return [];
      const path = namespace
        ? `/api/v1/namespaces/${encodeURIComponent(namespace)}/events`
        : "/api/v1/events";
      const data = await k8sGet<{ items?: any[] }>(path, token);
      const events = (data.items ?? []).map((item: any) => ({
        namespace: item?.metadata?.namespace ?? "default",
        name: item?.involvedObject?.name ?? item?.metadata?.name ?? "unknown",
        type: item?.type ?? "Normal",
        reason: item?.reason ?? "",
        message: item?.message ?? "",
        count: item?.count ?? 1,
        lastTimestamp: item?.lastTimestamp ?? item?.eventTime ?? item?.metadata?.creationTimestamp ?? null,
      }));
      events.sort((a, b) => String(b.lastTimestamp ?? "").localeCompare(String(a.lastTimestamp ?? "")));
      return events.slice(0, Math.max(1, Math.min(100, Math.floor(limit))));
    },

    async getNodeMetrics(): Promise<NodeMetricsSummary[]> {
      const token = readToken();
      if (!token) return [];
      const data = await k8sGet<{ items?: any[] }>("/apis/metrics.k8s.io/v1beta1/nodes", token);
      return (data.items ?? []).map((item: any) => ({
        name: item?.metadata?.name ?? "unknown",
        cpu: item?.usage?.cpu ?? "0",
        memory: item?.usage?.memory ?? "0",
        timestamp: item?.timestamp ?? "",
      }));
    },

    async getClusterOverview(): Promise<ClusterOverview> {
      const token = readToken();
      const timestamp = new Date().toISOString();
      if (!token) {
        return {
          inCluster: false,
          timestamp,
          nodes: [],
          argoApps: [],
          pods: { total: 0, running: 0, nonRunning: [] },
          cronJobs: [],
        };
      }

      try {
        const [nodesRaw, pods, argoApps, cronJobs] = await Promise.all([
          k8sGet<{ items?: any[] }>("/api/v1/nodes", token),
          this.listPods(),
          this.listArgoApps(),
          this.listCronJobs(),
        ]);
        const running = pods.filter((p) => p.phase === "Running" && p.ready).length;
        const nonRunning = pods.filter((p) => p.phase !== "Succeeded" && (!p.ready || p.phase !== "Running"));
        return {
          inCluster: true,
          timestamp,
          nodes: (nodesRaw.items ?? []).map(mapNode),
          argoApps,
          pods: { total: pods.length, running, nonRunning },
          cronJobs,
        };
      } catch (err) {
        return {
          inCluster: true,
          timestamp,
          nodes: [],
          argoApps: [],
          pods: { total: 0, running: 0, nonRunning: [] },
          cronJobs: [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}
