"use client";

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { FREE_PROVIDERS, AI_PROVIDERS } from "@/shared/constants/providers";

// Keep providers without serviceKinds (default LLM) or with "llm" in serviceKinds
function isLLMProvider(id) {
  const p = AI_PROVIDERS[id];
  if (!p?.serviceKinds) return true;
  return p.serviceKinds.includes("llm");
}
import Badge from "./Badge";
import Card from "./Card";
import OverviewCards from "@/app/(dashboard)/dashboard/usage/components/OverviewCards";
import UsageTable, { fmt, fmtTime } from "@/app/(dashboard)/dashboard/usage/components/UsageTable";
import dynamic from "next/dynamic";
// Lazy-load: keeps @xyflow/react and recharts out of the initial bundle
const ProviderTopology = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/ProviderTopology"), { ssr: false });
const UsageChart = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/UsageChart"), { ssr: false });
const ProviderBarChart = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/ProviderBarChart"), { ssr: false });
const TopModelsChart = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/TopModelsChart"), { ssr: false });
import UsageFilterBar from "@/app/(dashboard)/dashboard/usage/components/UsageFilterBar";
import { useUsageFilters } from "@/app/(dashboard)/dashboard/usage/components/useUsageFilters";

function timeAgo(timestamp) {
  const diff = Math.floor((Date.now() - new Date(timestamp)) / 1000);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

// Auto-update time display every second without re-rendering parent
function TimeAgo({ timestamp }) {
  const [, setTick] = useState(0);
  
  useEffect(() => {
    const timer = setInterval(() => setTick(t => t + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  
  return <>{timeAgo(timestamp)}</>;
}

function RecentRequests({ requests = [], onSelect }) {
  const router = useRouter();
  const [tab, setTab] = useState("recent");
  const [liveSessions, setLiveSessions] = useState([]);

  useEffect(() => {
    if (tab !== "live") return undefined;
    let cancelled = false;
    const load = async () => {
      try {
        const response = await fetch("/api/usage/sessions?limit=20", { cache: "no-store" });
        const payload = await response.json();
        if (!cancelled) {
          setLiveSessions((payload.sessions || []).filter((entry) => entry.live || entry.generating).slice(0, 20));
        }
      } catch {
        // keep the previous list
      }
    };
    void load();
    const timer = setInterval(load, 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [tab]);

  const openSession = (sessionId) => {
    const params = new URLSearchParams({ tab: "sessions", session: sessionId });
    router.push(`/dashboard/usage?${params.toString()}`, { scroll: false });
  };

  return (
    <Card className="flex min-w-0 flex-col overflow-hidden" padding="sm" style={{ height: 480 }}>
      {/* Header with tabs: recent requests / live sessions */}
      <div className="flex items-center justify-between gap-2 px-1 py-1.5 border-b border-border shrink-0">
        <div className="flex items-center gap-1 rounded-lg border border-border bg-bg-subtle p-0.5">
          {[
            { value: "recent", label: "Recent" },
            { value: "live", label: "Live sessions" },
          ].map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => setTab(option.value)}
              className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
                tab === option.value ? "bg-surface text-text-main shadow-sm" : "text-text-muted hover:text-text"
              }`}
            >
              {option.label}
              {option.value === "live" && liveSessions.length > 0 ? (
                <span className="ml-1 rounded-full bg-success/15 px-1 text-[9px] text-success">{liveSessions.length}</span>
              ) : null}
            </button>
          ))}
        </div>
        <span className="text-[10px] text-text-subtle">{tab === "live" ? "click to attach" : "click to inspect"}</span>
      </div>

      {tab === "live" ? (
        liveSessions.length === 0 ? (
          <div className="flex-1 flex items-center justify-center text-text-muted text-sm">No running sessions.</div>
        ) : (
          <div className="flex-1 overflow-y-auto">
            <ul className="divide-y divide-border/50">
              {liveSessions.map((session) => (
                <li key={session.id}>
                  <button
                    type="button"
                    onClick={() => openSession(session.id)}
                    className="flex w-full flex-col gap-0.5 px-2 py-2 text-left transition-colors hover:bg-bg-subtle"
                  >
                    <span className="flex items-center gap-1.5">
                      {session.generating ? (
                        <span className="material-symbols-outlined animate-spin text-[12px] text-sky-500" title="generating now">progress_activity</span>
                      ) : (
                        <span className="block w-1.5 h-1.5 rounded-full bg-success" title="live" />
                      )}
                      <span className="truncate text-xs font-medium text-text-main">
                        {session.label || session.model || session.id}
                      </span>
                    </span>
                    <span className="flex items-center gap-2 text-[10px] text-text-muted">
                      <span className="truncate font-mono">{session.model || "—"}</span>
                      <span>{session.requests} req</span>
                      {session.failures > 0 ? <span className="text-error">{session.failures} failed</span> : null}
                      <span className="ml-auto">
                        {session.generating ? "generating…" : <TimeAgo timestamp={session.lastAt} />}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )
      ) : !requests.length ? (
        <div className="flex-1 flex items-center justify-center text-text-muted text-sm">No requests yet.</div>
      ) : (
        <div className="flex-1 overflow-y-auto">
          <table className="w-full min-w-[300px] border-collapse text-xs">
            <thead className="sticky top-0 bg-bg z-10">
              <tr className="border-b border-border">
                <th className="py-1.5 text-left font-semibold text-text-muted w-2"></th>
                <th className="py-1.5 text-left font-semibold text-text-muted">Model / Route</th>
                <th className="py-1.5 text-right font-semibold text-text-muted whitespace-nowrap">In / Out</th>
                <th className="py-1.5 text-right font-semibold text-text-muted">When</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {requests.map((r, i) => {
                const ok = !r.status || r.status === "ok" || r.status === "success";
                return (
                  <tr
                    key={i}
                    onClick={() => onSelect?.(r)}
                    className="cursor-pointer hover:bg-bg-subtle transition-colors"
                  >
                    <td className="py-1.5">
                      <span className={`block w-1.5 h-1.5 rounded-full ${ok ? "bg-success" : "bg-error"}`} />
                    </td>
                    <td className="py-1.5 truncate max-w-[160px]" title={`${r.provider || "?"} · ${r.model}`}>
                      <span className="block font-mono truncate">{r.model}</span>
                      <span className="block truncate text-[10px] text-text-muted">
                        {r.provider || "?"}
                        {r.connectionName ? ` · ${r.connectionName}` : ""}
                      </span>
                    </td>
                    <td className="py-1.5 text-right whitespace-nowrap">
                      <span className="text-primary">{fmt(r.promptTokens)}↑</span>
                      {" "}
                      <span className="text-success">{fmt(r.completionTokens)}↓</span>
                    </td>
                    <td className="py-1.5 text-right text-text-muted whitespace-nowrap"><TimeAgo timestamp={r.timestamp} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

const ACTION_LABEL = {
  fallback: "rate limit / quota",
  capability: "model not supported",
  "non-fallback": "request error",
};

function RoutingPanel({ period, periodMap, onDrillDown }) {
  const router = useRouter();
  const [data, setData] = useState(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/usage/routing?period=${encodeURIComponent(period)}`)
      .then((res) => res.json())
      .then((payload) => { if (!cancelled && payload && !payload.error) setData(payload); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [period]);

  const goToDetails = useCallback((params) => {
    if (onDrillDown) {
      onDrillDown(params);
      return;
    }
    const query = new URLSearchParams({ tab: "details", period: periodMap?.(period) || "7d", ...params });
    router.push(`/dashboard/usage?${query.toString()}`, { scroll: false });
  }, [router, period, periodMap, onDrillDown]);

  if (!data) return null;
  const providers = data.providers || [];
  const redirects = data.redirects || {};
  const combos = data.combos || [];
  if (providers.length === 0) return null;

  return (
    <Card className="min-w-0" padding="sm">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="material-symbols-outlined text-[18px] text-text-muted">account_tree</span>
          <span className="text-xs font-semibold uppercase tracking-wide text-text-muted">Providers &amp; pools</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {(redirects.byAction || []).map((entry) => (
            <Badge key={entry.action} variant={entry.action === "capability" ? "warning" : "error"} size="sm">
              {ACTION_LABEL[entry.action] || entry.action}: {entry.count}
            </Badge>
          ))}
          {combos.slice(0, 4).map((combo) => (
            <button
              key={combo.name}
              type="button"
              onClick={() => goToDetails({ model: combo.name })}
              className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] text-text-muted hover:bg-surface-3"
              title={combo.models.map((m) => `${m.model} ${m.ok}✓/${m.failed}✗`).join("\n")}
            >
              combo: {combo.name}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-3">
        {providers.slice(0, 6).map((provider) => (
          <div key={provider.provider} className="rounded-[10px] border border-border-subtle bg-bg p-3">
            <button
              type="button"
              onClick={() => goToDetails({ provider: provider.provider })}
              className="flex w-full flex-wrap items-center gap-2 text-left"
            >
              <span className="font-medium text-text-main">{provider.name}</span>
              <span className="text-xs text-text-muted">{fmt(provider.requests)} req</span>
              <span className="text-xs text-text-muted">{fmt(provider.tokens)} tok</span>
              {provider.failures > 0 && <span className="text-xs text-error">{provider.failures} failed</span>}
              <span className="text-xs text-text-subtle">{provider.connections.length} account{provider.connections.length > 1 ? "s" : ""}</span>
              <span className="material-symbols-outlined ml-auto text-[16px] text-text-subtle">chevron_right</span>
            </button>
            {provider.connections.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {provider.connections.slice(0, 6).map((conn) => (
                  <button
                    key={conn.connectionId || conn.name}
                    type="button"
                    onClick={() => conn.connectionId && goToDetails({ provider: provider.provider, connectionId: conn.connectionId })}
                    className="inline-flex items-center gap-1.5 rounded-full bg-surface-2 px-2 py-0.5 text-[11px] text-text-muted hover:bg-surface-3"
                    title={`last used ${timeAgo(conn.lastUsed)}`}
                  >
                    <span className={`size-1.5 rounded-full ${conn.failures > 0 ? "bg-warning" : "bg-success"}`} />
                    {conn.name}
                    <span className="text-text-subtle">{fmt(conn.requests)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </Card>
  );
}

function sortData(dataMap, pendingMap = {}, sortBy, sortOrder) {
  return Object.entries(dataMap || {})
    .map(([key, data]) => {
      const totalTokens = (data.promptTokens || 0) + (data.completionTokens || 0);
      const totalCost = data.cost || 0;
      // ponytail: cost split is a token-share allocation of the (rate-accurate)
      // server total, not a per-rate recompute. cached is a subset of prompt, so
      // peel it out of the input share. Upgrade to a stored per-component cost
      // breakdown if exact cached-rate cost display is needed.
      const cachedTokens = data.cachedTokens || 0;
      const nonCachedInput = Math.max(0, (data.promptTokens || 0) - cachedTokens);
      const inputCost = totalTokens > 0 ? nonCachedInput * (totalCost / totalTokens) : 0;
      const cachedCost = totalTokens > 0 ? cachedTokens * (totalCost / totalTokens) : 0;
      const outputCost = totalTokens > 0 ? (data.completionTokens || 0) * (totalCost / totalTokens) : 0;
      return { ...data, key, totalTokens, totalCost, inputCost, cachedCost, outputCost, pending: pendingMap[key] || 0 };
    })
    .sort((a, b) => {
      let valA = a[sortBy];
      let valB = b[sortBy];
      if (typeof valA === "string") valA = valA.toLowerCase();
      if (typeof valB === "string") valB = valB.toLowerCase();
      if (valA < valB) return sortOrder === "asc" ? -1 : 1;
      if (valA > valB) return sortOrder === "asc" ? 1 : -1;
      return 0;
    });
}

function getGroupKey(item, keyField) {
  switch (keyField) {
    case "rawModel": return item.rawModel || "Unknown Model";
    case "accountName": return item.accountName || `Account ${item.connectionId?.slice(0, 8)}...` || "Unknown Account";
    case "keyName": return item.apiKeyMasked ? `${item.keyName} (${item.apiKeyMasked})` : item.keyName || "Unknown Key";
    case "endpoint": return item.endpoint || "Unknown Endpoint";
    default: return item[keyField] || "Unknown";
  }
}

function groupDataByKey(data, keyField) {
  if (!Array.isArray(data)) return [];
  const groups = {};
  data.forEach((item) => {
    const gk = getGroupKey(item, keyField);
    if (!groups[gk]) {
      groups[gk] = {
        groupKey: gk,
        summary: { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, cost: 0, inputCost: 0, cachedCost: 0, outputCost: 0, lastUsed: null, pending: 0 },
        items: [],
      };
    }
    const s = groups[gk].summary;
    s.requests += item.requests || 0;
    s.promptTokens += item.promptTokens || 0;
    s.completionTokens += item.completionTokens || 0;
    s.cachedTokens += item.cachedTokens || 0;
    s.totalTokens += item.totalTokens || 0;
    s.cost += item.cost || 0;
    s.inputCost += item.inputCost || 0;
    s.cachedCost += item.cachedCost || 0;
    s.outputCost += item.outputCost || 0;
    s.pending += item.pending || 0;
    if (item.lastUsed && (!s.lastUsed || new Date(item.lastUsed) > new Date(s.lastUsed))) {
      s.lastUsed = item.lastUsed;
    }
    groups[gk].items.push(item);
  });
  return Object.values(groups);
}

const MODEL_COLUMNS = [
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last", align: "right" },
];

const ACCOUNT_COLUMNS = [
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "accountName", label: "Account" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last", align: "right" },
];

const API_KEY_COLUMNS = [
  { field: "keyName", label: "API Key Name" },
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last", align: "right" },
];

const ENDPOINT_COLUMNS = [
  { field: "endpoint", label: "Endpoint" },
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last", align: "right" },
];

const TABLE_OPTIONS = [
  { value: "model", label: "Usage by Model" },
  { value: "account", label: "Usage by Account" },
  { value: "apiKey", label: "Usage by API Key" },
  { value: "endpoint", label: "Usage by Endpoint" },
];

const PERIODS = [
  { value: "today", label: "Today" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7D" },
  { value: "30d", label: "30D" },
  { value: "60d", label: "60D" },
  { value: "all", label: "All" },
];

// Overview periods → Details tab periods
const DETAIL_PERIOD = { today: "24h", "24h": "24h", "7d": "7d", "30d": "30d", "60d": "all" };
const toDetailPeriod = (value) => DETAIL_PERIOD[value] || "7d";

export default function UsageStats({ period: periodProp, setPeriod: setPeriodProp, hidePeriodSelector = false } = {}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { filters, queryString, patchFilters, clearFilters, activeCount } = useUsageFilters();

  const sortBy = searchParams.get("sortBy") || "rawModel";
  const sortOrder = searchParams.get("sortOrder") || "asc";

  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [fetching, setFetching] = useState(false);
  const [tableView, setTableView] = useState("model");
  const [viewMode, setViewMode] = useState("costs");
  const [providers, setProviders] = useState([]);
  const [periodLocal, setPeriodLocal] = useState("today");
  const isInitialLoad = useRef(true);
  const hasLoadedStats = useRef(false);
  const period = periodProp ?? periodLocal;
  const setPeriod = setPeriodProp ?? setPeriodLocal;

  // Fetch connected providers once, deduplicate by provider type
  // Always include noAuth free providers (e.g. opencode) regardless of connections
  useEffect(() => {
    Promise.all([
      fetch("/api/providers").then((r) => r.ok ? r.json() : null),
      fetch("/api/provider-nodes").then((r) => r.ok ? r.json() : null),
    ])
      .then(([d, nodesData]) => {
        // Build node name lookup for custom providers
        const nodeNameMap = {};
        for (const node of (nodesData?.nodes || [])) {
          nodeNameMap[node.id] = node.name;
        }
        const grouped = new Map();
        for (const connection of d?.connections || []) {
          if (connection.isActive === false || !isLLMProvider(connection.provider)) continue;
          if (AI_PROVIDERS[connection.provider]?.hidden) continue;
          const provider = connection.provider;
          const entry = grouped.get(provider) || {
            provider,
            name: connection.displayName || connection.name || connection.email || provider,
            nodeName: nodeNameMap[provider] || null,
            connections: [],
          };
          entry.connections.push({
            connectionId: connection.id,
            name: connection.displayName || connection.name || connection.email || connection.id,
            requests: 0,
            tokens: 0,
            failures: 0,
            testStatus: connection.testStatus || null,
            cooldownUntil: connection.rateLimitedUntil || null,
          });
          grouped.set(provider, entry);
        }
        const unique = [...grouped.values()];
        const seen = new Set(grouped.keys());
        const noAuthProviders = Object.values(FREE_PROVIDERS)
          .filter((p) => p.noAuth && !p.hidden && !seen.has(p.id) && isLLMProvider(p.id))
          .map((p) => ({ provider: p.id, name: p.name, connections: [] }));
        setProviders([...unique, ...noAuthProviders]);
      })
      .catch(() => {});
  }, []);

  // Fetch filtered stats via REST when period changes
  useEffect(() => {
    // First load: show full spinner; subsequent: show subtle fetching indicator
    if (isInitialLoad.current) {
      isInitialLoad.current = false;
      setLoading(true);
    } else {
      setFetching(true);
    }

    const suffix = queryString ? `&${queryString}` : "";
    fetch(`/api/usage/stats?period=${period}${suffix}`, { cache: "no-store" })
      .then((r) => r.ok ? r.json() : null)
      .then((data) => {
        if (data) {
          hasLoadedStats.current = true;
          setStats((prev) => ({ ...prev, ...data }));
        }
      })
      .catch(() => {})
      .finally(() => {
        setLoading(false);
        setFetching(false);
      });
  }, [period, queryString]);

  // SSE connection - real-time updates for activeRequests + recentRequests only
  useEffect(() => {
    const es = new EventSource("/api/usage/stream");

    es.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);
        // Always merge only real-time fields, never overwrite full stats from REST
        setStats((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            activeRequests: data.activeRequests,
            recentRequests: data.recentRequests,
            errorProvider: data.errorProvider,
            pending: data.pending,
          };
        });
        if (hasLoadedStats.current) setLoading(false);
      } catch (err) {
        console.error("[SSE CLIENT] parse error:", err);
      }
    };

    es.onerror = () => setLoading(false);

    return () => es.close();
  }, []);

  const toggleSort = useCallback((tableType, field) => {
    const params = new URLSearchParams(searchParams.toString());
    if (params.get("sortBy") === field) {
      params.set("sortOrder", params.get("sortOrder") === "asc" ? "desc" : "asc");
    } else {
      params.set("sortBy", field);
      params.set("sortOrder", "asc");
    }
    router.replace(`?${params.toString()}`, { scroll: false });
  }, [searchParams, router]);

  // Compute active table data
  const activeTableConfig = useMemo(() => {
    if (!stats) return null;
    switch (tableView) {
      case "model": {
        const pendingMap = stats.pending?.byModel || {};
        return {
          columns: MODEL_COLUMNS,
          groupedData: groupDataByKey(sortData(stats.byModel, pendingMap, sortBy, sortOrder), "rawModel"),
          storageKey: "usage-stats:expanded-models",
          emptyMessage: "No usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-3 py-2.5 text-text-muted">—</td>
              <td className="px-3 py-2.5 text-right">{fmt(group.summary.requests)}</td>
              <td className="px-3 py-2.5 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td title={item.rawModel} className={`px-3 py-2.5 font-medium transition-colors ${item.pending > 0 ? "text-primary" : ""}`}>{item.rawModel}</td>
              <td className="px-3 py-2.5"><Badge variant={item.pending > 0 ? "primary" : "neutral"} size="sm">{item.provider}</Badge></td>
              <td className="px-3 py-2.5 text-right">{fmt(item.requests)}</td>
              <td className="px-3 py-2.5 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
      case "account": {
        const pendingMap = {};
        if (stats?.pending?.byAccount) {
          Object.entries(stats.byAccount || {}).forEach(([accountKey, data]) => {
            const connPending = stats.pending.byAccount[data.connectionId];
            if (connPending) {
              const modelKey = data.provider ? `${data.rawModel} (${data.provider})` : data.rawModel;
              pendingMap[accountKey] = connPending[modelKey] || 0;
            }
          });
        }
        return {
          columns: ACCOUNT_COLUMNS,
          groupedData: groupDataByKey(sortData(stats.byAccount, pendingMap, sortBy, sortOrder), "accountName"),
          storageKey: "usage-stats:expanded-accounts",
          emptyMessage: "No account-specific usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-3 py-2.5 text-text-muted">—</td>
              <td className="px-3 py-2.5 text-text-muted">—</td>
              <td className="px-3 py-2.5 text-right">{fmt(group.summary.requests)}</td>
              <td className="px-3 py-2.5 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td title={item.accountName || `Account ${item.connectionId?.slice(0, 8)}...`} className={`px-3 py-2.5 font-medium transition-colors ${item.pending > 0 ? "text-primary" : ""}`}>{item.accountName || `Account ${item.connectionId?.slice(0, 8)}...`}</td>
              <td title={item.rawModel} className={`px-3 py-2.5 font-medium transition-colors ${item.pending > 0 ? "text-primary" : ""}`}>{item.rawModel}</td>
              <td className="px-3 py-2.5"><Badge variant={item.pending > 0 ? "primary" : "neutral"} size="sm">{item.provider}</Badge></td>
              <td className="px-3 py-2.5 text-right">{fmt(item.requests)}</td>
              <td className="px-3 py-2.5 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
      case "apiKey": {
        return {
          columns: API_KEY_COLUMNS,
          groupedData: groupDataByKey(sortData(stats.byApiKey, {}, sortBy, sortOrder), "keyName"),
          storageKey: "usage-stats:expanded-apikeys",
          emptyMessage: "No API key usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-3 py-2.5 text-text-muted">—</td>
              <td className="px-3 py-2.5 text-text-muted">—</td>
              <td className="px-3 py-2.5 text-right">{fmt(group.summary.requests)}</td>
              <td className="px-3 py-2.5 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td title={item.apiKeyMasked || item.keyName} className="px-3 py-2.5 font-medium font-mono text-xs">{item.apiKeyMasked || item.keyName}</td>
              <td title={item.rawModel} className="px-3 py-2.5">{item.rawModel}</td>
              <td className="px-3 py-2.5"><Badge variant="neutral" size="sm">{item.provider}</Badge></td>
              <td className="px-3 py-2.5 text-right">{fmt(item.requests)}</td>
              <td className="px-3 py-2.5 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
      case "endpoint":
      default: {
        return {
          columns: ENDPOINT_COLUMNS,
          groupedData: groupDataByKey(sortData(stats.byEndpoint, {}, sortBy, sortOrder), "endpoint"),
          storageKey: "usage-stats:expanded-endpoints",
          emptyMessage: "No endpoint usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-3 py-2.5 text-text-muted">—</td>
              <td className="px-3 py-2.5 text-text-muted">—</td>
              <td className="px-3 py-2.5 text-right">{fmt(group.summary.requests)}</td>
              <td className="px-3 py-2.5 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td title={item.endpoint} className="px-3 py-2.5 font-medium font-mono text-sm">{item.endpoint}</td>
              <td title={item.rawModel} className="px-3 py-2.5">{item.rawModel}</td>
              <td className="px-3 py-2.5"><Badge variant="neutral" size="sm">{item.provider}</Badge></td>
              <td className="px-3 py-2.5 text-right">{fmt(item.requests)}</td>
              <td className="px-3 py-2.5 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
    }
  }, [stats, tableView, sortBy, sortOrder]);

  if (!stats && !loading) return <div className="text-text-muted">Failed to load usage statistics.</div>;

  const drillDown = (params) => {
    const query = new URLSearchParams({ tab: "details", period: toDetailPeriod(period), ...params });
    router.push(`/dashboard/usage?${query.toString()}`, { scroll: false });
  };

  const spinner = (
    <div className="flex items-center justify-center py-12 text-text-muted">
      <span className="material-symbols-outlined text-[32px] animate-spin">progress_activity</span>
    </div>
  );

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {/* Global filters — shared with the Details tab through the URL */}
      <div className="sticky top-0 z-20 flex flex-wrap items-center gap-2 rounded-xl border border-border-subtle bg-surface/85 px-2 py-1.5 backdrop-blur">
        <span className="material-symbols-outlined text-[16px] text-text-muted">filter_alt</span>
        <UsageFilterBar period={period} filters={filters} onPatch={patchFilters} onClear={clearFilters} />
        {activeCount > 0 && (
          <span className="ml-auto text-[11px] text-text-muted">
            {activeCount} active filter{activeCount > 1 ? "s" : ""} · cards, chart and insights follow the selection
          </span>
        )}
      </div>

      {/* Period selector (hidden when controlled by parent) */}
      {!hidePeriodSelector && (
        <div className="flex w-full items-center gap-2 sm:w-auto sm:self-end">
          <div className="grid flex-1 grid-cols-6 items-center gap-1 rounded-full lg-inset p-1 sm:flex sm:flex-none">
            {PERIODS.map((p) => (
              <button
                key={p.value}
                onClick={() => setPeriod(p.value)}
                disabled={fetching}
                className={`rounded-full px-3 py-1 text-sm font-medium transition-colors ${period === p.value ? "bg-[#e56a4a] text-white shadow-sm" : "text-text-muted hover:bg-surface-2 hover:text-text-main"}`}
              >
                {p.label}
              </button>
            ))}
          </div>
          {fetching && (
            <span className="material-symbols-outlined text-[16px] text-text-muted animate-spin">progress_activity</span>
          )}
        </div>
      )}

      {/* Overview cards */}
      {loading ? spinner : <OverviewCards stats={stats} />}

      {/* Provider topology + Recent Requests */}
      {loading ? spinner : (
        <div className="grid min-w-0 grid-cols-1 items-stretch gap-2 lg:grid-cols-[minmax(0,2fr)_minmax(280px,1fr)]">
          <ProviderTopology
            providers={providers}
            activeRequests={stats.activeRequests || []}
            lastProvider={stats.recentRequests?.[0]?.provider || ""}
            errorProvider={stats.errorProvider || ""}
            period={period}
            onSelectProvider={(providerId) => providerId && drillDown({ provider: providerId })}
            onSelectConnection={(connectionId, provider) =>
              connectionId && drillDown({ connectionId, ...(provider ? { provider } : {}) })}
            onSelectCombo={(name) => name && drillDown({ model: name })}
            onSelectModel={(modelStr) => {
              if (typeof modelStr !== "string" || !modelStr) return;
              const slash = modelStr.indexOf("/");
              if (slash > 0) drillDown({ provider: modelStr.slice(0, slash), model: modelStr.slice(slash + 1) });
              else drillDown({ model: modelStr });
            }}
          />
          <RecentRequests
            requests={stats.recentRequests || []}
            onSelect={(row) => drillDown({ model: row.model, ...(row.provider ? { provider: row.provider } : {}) })}
          />
        </div>
      )}

      {/* Providers, pools, redirects, combos */}
      {loading ? spinner : <RoutingPanel period={period} periodMap={toDetailPeriod} onDrillDown={drillDown} />}

      {/* Token / Cost chart - sync period */}
      {loading ? spinner : <UsageChart period={period} filters={queryString} onSelectPeriod={() => drillDown({})} />}

      {/* Provider and model breakdown charts */}
      {!loading && (stats.byProvider || stats.byModel) && (
        <div className="grid min-w-0 grid-cols-1 gap-2 lg:grid-cols-2">
          <ProviderBarChart byProvider={stats.byProvider} />
          <TopModelsChart byModel={stats.byModel} />
        </div>
      )}

      {/* Table with dropdown selector */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <select
            value={tableView}
            onChange={(e) => setTableView(e.target.value)}
            className="h-9 w-full cursor-pointer rounded-full px-3 text-sm font-medium text-text-main lg-inset outline-none transition-colors hover:bg-black/5 focus:ring-2 focus:ring-primary/30 dark:hover:bg-white/10 sm:w-auto"
          >
            {TABLE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <div className="grid grid-cols-2 items-center gap-1 rounded-full lg-inset p-1 sm:flex">
            <button
              onClick={() => setViewMode("costs")}
              className={`px-3 py-1 rounded-full text-sm font-medium transition-colors ${viewMode === "costs" ? "bg-primary text-white shadow-sm" : "text-text-muted hover:text-text-main hover:bg-surface-2"}`}
            >
              Costs
            </button>
            <button
              onClick={() => setViewMode("tokens")}
              className={`px-3 py-1 rounded-full text-sm font-medium transition-colors ${viewMode === "tokens" ? "bg-primary text-white shadow-sm" : "text-text-muted hover:text-text-main hover:bg-surface-2"}`}
            >
              Tokens
            </button>
          </div>
        </div>
        {loading ? spinner : activeTableConfig && (
          <UsageTable
            title=""
            columns={activeTableConfig.columns}
            groupedData={activeTableConfig.groupedData}
            tableType={tableView}
            sortBy={sortBy}
            sortOrder={sortOrder}
            onToggleSort={toggleSort}
            viewMode={viewMode}
            storageKey={activeTableConfig.storageKey}
            renderSummaryCells={activeTableConfig.renderSummaryCells}
            renderDetailCells={activeTableConfig.renderDetailCells}
            emptyMessage={activeTableConfig.emptyMessage}
          />
        )}
      </div>
    </div>
  );
}
