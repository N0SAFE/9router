export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    // Server-only: the caps a user declared for a custom model live in the
    // database; handed to capabilities.js the same way.
    const { installCustomCapsSource } = await import("open-sse/providers/customCapsOverride.js");
    await installCustomCapsSource();
    // Local tools: create default connections for installed servers (best
    // effort, cached) so the dashboard always shows them.
    try {
      const { autoProvisionLocalConnections } = await import("@/lib/local/autoProvision");
      await autoProvisionLocalConnections();
    } catch {
      // best effort
    }

    // Remote workspace tunnel: restart it after a service restart when it was
    // started from the dashboard (systemd kills the service cgroup processes).
    try {
      const { backfillUsageLatency, backfillSessionIds } = await import("@/lib/db/backfillLatency.js");
      const result = await backfillUsageLatency();
      if (result.updated) {
        console.log(`[Usage] latency backfill: ${result.updated} row(s) updated`);
      }
      const sessions = await backfillSessionIds();
      if (sessions.updated) {
        console.log(`[Usage] session id backfill: ${sessions.updated} row(s) updated`);
      }
    } catch {
      // best effort
    }

    try {
      const { ensureTunnelFromState } = await import("@/lib/remote/tunnel");
      const result = await ensureTunnelFromState();
      if (result.restarted) {
        console.log("[Remote] workspace tunnel restarted:", result.name);
      }
    } catch {
      // best effort
    }

    // Remote agent host: same reasoning (detached supervisor dies with the
    // service cgroup on restart).
    try {
      const { ensureAgentHostFromState } = await import("@/lib/remote/agentHost");
      const result = await ensureAgentHostFromState();
      if (result.restarted) {
        console.log("[Remote] agent host restarted:", result.name);
      }
    } catch {
      // best effort
    }

    const { startModelCatalogSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();

    // Token Saver: start the 9Router-managed Headroom proxy at server boot when
    // enabled. Best-effort — inference fails open to the provider if it fails.
    try {
      const { getSettings } = await import("@/lib/localDb");
      const settings = await getSettings();
      if (settings.headroomEnabled) {
        const { startManagedHeadroomFromSettings } = await import("@/lib/headroom/process");
        const result = await startManagedHeadroomFromSettings(settings);
        if (result?.started === false && result.reason && result.reason !== "external_proxy") {
          console.log("[Headroom] auto-start skipped:", result.reason);
        }
      }
    } catch (e) {
      console.log("[Headroom] auto-start failed:", e.message);
    }
  }
}
