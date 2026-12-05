import type { ClusterOverview } from "./k8s";

function escapeHtml(str: string): string {
  return str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function badgeClass(val: string): string {
  if (val === "Healthy" || val === "Synced" || val === "true") return "ok";
  if (val === "Progressing" || val === "OutOfSync") return "warn";
  return "err";
}

export function renderDashboard(overview: ClusterOverview, gitSha: string, tailnetDomain: string): string {
  const shortSha = escapeHtml(gitSha.slice(0, 7) || "dev");
  const domain = tailnetDomain.trim();
  const quickLinks = domain
    ? [
        { name: "Sure Finance", sub: "Personal Finance", url: `https://sure.${domain}` },
        { name: "ArgoCD", sub: "GitOps Sync", url: `https://argocd.${domain}` },
        { name: "Grafana", sub: "Observability", url: `https://grafana.${domain}` },
        { name: "OpenBao", sub: "Secrets Vault", url: `https://openbao.${domain}` },
        { name: "Uptime Kuma", sub: "Monitors", url: `https://status.${domain}` },
      ]
    : [];

  const node = overview.nodes[0];

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="refresh" content="30" />
  <title>Homelab Pulse</title>
  <style>
    :root {
      --bg: #0b0f19; --card: #111827; --border: #1f2937;
      --text: #f3f4f6; --muted: #9ca3af; --accent: #38bdf8;
      --ok: #10b981; --warn: #f59e0b; --err: #ef4444;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); padding: 24px; line-height: 1.5; }
    .wrap { max-width: 1080px; margin: 0 auto; display: grid; gap: 20px; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; border-bottom: 1px solid var(--border); padding-bottom: 16px; }
    h1 { margin: 0; font-size: 22px; display: flex; align-items: center; gap: 10px; }
    .dot { width: 10px; height: 10px; border-radius: 999px; background: var(--ok); box-shadow: 0 0 10px var(--ok); }
    .meta { display: flex; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--muted); font-family: ui-monospace, monospace; }
    .pill { padding: 4px 10px; border-radius: 999px; background: var(--card); border: 1px solid var(--border); }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
    a.card { text-decoration: none; color: inherit; transition: border-color 150ms; }
    a.card:hover { border-color: var(--accent); }
    .label { font-size: 12px; color: var(--muted); }
    .val { font-size: 20px; font-weight: 700; margin-top: 2px; }
    .section-title { font-size: 13px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin: 0 0 10px 0; }
    .apps { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; }
    .app { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 12px; display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    .badges { display: flex; gap: 6px; font-size: 11px; font-family: ui-monospace, monospace; }
    .b { padding: 2px 7px; border-radius: 6px; }
    .ok { background: rgba(16,185,129,.15); color: var(--ok); }
    .warn { background: rgba(245,158,11,.15); color: var(--warn); }
    .err { background: rgba(239,68,68,.15); color: var(--err); }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 500; }
    code { font-family: ui-monospace, monospace; font-size: 12px; color: var(--accent); }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1><span class="dot"></span>Homelab Pulse</h1>
        <div class="label">Live Kubernetes Control-Plane Dashboard &amp; MCP Server</div>
      </div>
      <div class="meta">
        <span class="pill">commit: ${shortSha}</span>
        <span class="pill">MCP: POST /mcp</span>
        <span class="pill">mode: ${overview.inCluster ? "in-cluster" : "standalone"}</span>
      </div>
    </header>

    <div class="grid">
      <div class="card">
        <div class="label">Cluster Node</div>
        <div class="val">${escapeHtml(node?.name ?? "local")}</div>
        <div class="label">${escapeHtml(node ? `${node.arch} · ${node.kubelet}` : "Offline preview")}</div>
      </div>
      <div class="card">
        <div class="label">Pods Ready</div>
        <div class="val">${overview.pods.running} / ${overview.pods.total}</div>
        <div class="label">${overview.pods.nonRunning.length === 0 ? "All workloads healthy" : `${overview.pods.nonRunning.length} attention`}</div>
      </div>
      <div class="card">
        <div class="label">ArgoCD Apps</div>
        <div class="val">${overview.argoApps.filter((a) => a.health === "Healthy").length} / ${overview.argoApps.length}</div>
        <div class="label">GitOps reconciled</div>
      </div>
      <div class="card">
        <div class="label">Scheduled CronJobs</div>
        <div class="val">${overview.cronJobs.length}</div>
        <div class="label">Automated backups &amp; sync</div>
      </div>
    </div>

    ${
      quickLinks.length > 0
        ? `<div>
      <h2 class="section-title">Private Tailnet Services</h2>
      <div class="grid">
        ${quickLinks
          .map(
            (l) => `<a class="card" href="${escapeHtml(l.url)}" target="_blank" rel="noreferrer">
          <div style="font-weight:600">${escapeHtml(l.name)} ↗</div>
          <div class="label">${escapeHtml(l.sub)}</div>
        </a>`
          )
          .join("")}
      </div>
    </div>`
        : ""
    }

    <div>
      <h2 class="section-title">ArgoCD Applications (${overview.argoApps.length})</h2>
      <div class="apps">
        ${
          overview.argoApps.length > 0
            ? overview.argoApps
                .map(
                  (a) => `<div class="app">
          <div>
            <div style="font-weight:600;font-size:13px">${escapeHtml(a.name)}</div>
            <div class="label">${escapeHtml(a.revision || "helm")}</div>
          </div>
          <div class="badges">
            <span class="b ${badgeClass(a.sync)}">${escapeHtml(a.sync)}</span>
            <span class="b ${badgeClass(a.health)}">${escapeHtml(a.health)}</span>
          </div>
        </div>`
                )
                .join("")
            : `<div class="card label">No ArgoCD applications found (running outside cluster).</div>`
        }
      </div>
    </div>

    <div class="card">
      <h2 class="section-title">Scheduled CronJobs</h2>
      <table>
        <thead><tr><th>Namespace</th><th>Name</th><th>Schedule</th><th>Last Run</th></tr></thead>
        <tbody>
          ${
            overview.cronJobs.length > 0
              ? overview.cronJobs
                  .map(
                    (c) => `<tr>
              <td><code>${escapeHtml(c.namespace)}</code></td>
              <td>${escapeHtml(c.name)}</td>
              <td><code>${escapeHtml(c.schedule)}</code></td>
              <td class="label">${escapeHtml(c.lastSchedule ?? "pending")}</td>
            </tr>`
                  )
                  .join("")
              : `<tr><td colspan="4" class="label">No CronJobs reported.</td></tr>`
          }
        </tbody>
      </table>
    </div>
  </div>
</body>
</html>`;
}
