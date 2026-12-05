# homelab-pulse

Lightweight Kubernetes Platform Dashboard & MCP Server built with Bun + TypeScript.

## Endpoints
- `GET /` — Live dark-mode cluster dashboard (ArgoCD apps, pods, CronJobs, quick links)
- `GET /healthz` — Liveness/readiness probe
- `GET /api/status` — JSON cluster snapshot
- `POST /mcp` — MCP JSON-RPC 2.0 server (`cluster_overview`, `list_pods`, `list_argocd_apps`, `list_cronjobs`)

## Local Development
```bash
bun test
TAILNET_DOMAIN=example.ts.net bun run start
```
