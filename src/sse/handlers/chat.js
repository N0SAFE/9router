import "open-sse/index.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { handleAntigravityQuotaError, clearAntigravityStrikes } from "../services/antigravityQuota.js";
import { getSettings } from "@/lib/localDb";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse, toPlainErrorMessage } from "open-sse/utils/error.js";
import { classifyClaudeError } from "open-sse/utils/claudeCloaking.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { formatRetryAfter } from "open-sse/services/accountFallback.js";
import {
  createRoutingTrace,
  ensureCombo,
  recordComboModel,
  recordModelSelection,
  recordPool,
  recordAccountSelected,
  recordAccountAttempt,
} from "open-sse/services/routingTrace.js";
import {
  classifyPoolError,
  resolvePoolSessionKey,
  getSessionExcludedAccountIds,
  getSessionRetryAt,
  recordAccountFailure,
  recordAccountSuccess,
  POOL_ACTIONS,
} from "open-sse/services/accountPool.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities } from "open-sse/services/combo.js";
import { augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy } from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { getKeyAccessContext, enforceKeyAccess, filterAdapterModels } from "../services/keyAccess.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";
import {
  checkModelAccess,
  enforceKeyPolicy,
  filterComboModels,
  loadKeyPolicy,
  policyBlocks,
  policyErrorResponse,
  resolveDowngradeTarget,
} from "@/lib/keys/enforce.js";
import { beginKeyRequest, endKeyRequest } from "@/lib/keys/concurrency.js";
import { isConnectionAllowed } from "@/lib/keys/policy.js";
import { registerSessionStart } from "@/lib/usage/liveSessions.js";
import { finishLiveRequest, pushRoutingEvent, startLiveRequest } from "@/lib/usage/liveRouting.js";
import { finishContentTurn, startLiveTurn } from "@/lib/usage/liveContent.js";
import { lastRealUserText, liveKeyForRequest, sanitizeLabel } from "@/lib/usage/sessions.js";

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const { model: modelName, contextMarker } = stripModelContextMarker(body.model);
  let modelStr = modelName;
  if (contextMarker) body.model = modelStr;

  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!modelStr) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // Per-key access control: a restricted key may call only its listed combos and
  // models. Checked once on the requested target, before bypass, combo expansion
  // and any credential lookup; an allowed combo grants the members it routes to.
  const keyAccess = await getKeyAccessContext(request);
  const keyAccessDenied = await enforceKeyAccess(keyAccess, modelStr);
  if (keyAccessDenied) return keyAccessDenied;

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return bypassResponse.response || bypassResponse;

  // ── API key access policy (per-key providers/models/budgets/limits/…) ──
  const keyContext = await loadKeyPolicy(apiKey);
  const policy = keyContext?.policy || null;
  if (policy) {
    const endpoint = request?.url ? new URL(request.url).pathname : "/v1/chat/completions";
    const comboForPolicy = await getComboModels(modelStr);
    const preflight = await enforceKeyPolicy({
      row: keyContext.row,
      policy,
      request,
      endpoint,
      body,
      modelStr,
      isCombo: Boolean(comboForPolicy),
    });
    if (!preflight.ok) {
      log.warn("POLICY", `blocked key "${keyContext.row?.name || keyContext.row?.id}": ${preflight.message}`);
      return policyErrorResponse(preflight.status || 403, preflight.message, preflight.details);
    }
    if (preflight.warnings?.length) {
      log.warn(
        "POLICY",
        `key "${keyContext.row?.name || keyContext.row?.id}" ${policy.dryRun ? "dry-run" : "warn"}: ${preflight.warnings.map((v) => v.message).join(" | ")}`
      );
    }
    if (preflight.clampedMaxTokens) {
      for (const field of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
        if (body[field] !== undefined) body[field] = preflight.clampedMaxTokens;
      }
    }
    if (preflight.downgradeTarget && preflight.downgradeTarget !== modelStr) {
      log.warn(
        "POLICY",
        `key "${keyContext.row?.name || keyContext.row?.id}" downgraded ${modelStr} → ${preflight.downgradeTarget}`
      );
      modelStr = preflight.downgradeTarget;
      body.model = modelStr;
    }
  }

  const requiredCapabilities = detectRequiredCapabilities(body);
  let liveRequestId = null;

  // Announce the session start before routing so the Sessions tab can list and
  // attach to a session while its first request is still generating (details
  // are only written when a request finishes).
  try {
    const meta = body?.metadata && typeof body.metadata === "object" ? body.metadata : {};
    const explicitSessionId = typeof meta.sessionId === "string" && meta.sessionId.trim()
      ? meta.sessionId.trim()
      : (typeof meta.conversationId === "string" && meta.conversationId.trim() ? meta.conversationId.trim() : null);
    const slash = typeof modelStr === "string" ? modelStr.indexOf("/") : -1;
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const firstUser = messages.find((message) => message?.role === "user");
    const firstText = typeof firstUser?.content === "string"
      ? firstUser.content
      : Array.isArray(firstUser?.content)
        ? firstUser.content.map((part) => part?.text || "").join(" ")
        : "";
    const liveKey = explicitSessionId ? null : liveKeyForRequest({ apiKey, messages });
    registerSessionStart({
      sessionId: explicitSessionId,
      liveKey,
      provider: slash > 0 ? modelStr.slice(0, slash) : null,
      model: slash > 0 ? modelStr.slice(slash + 1) : modelStr,
      label: sanitizeLabel(firstText),
      apiKey,
    });
    liveRequestId = globalThis.crypto?.randomUUID?.() || `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    startLiveRequest({
      id: liveRequestId,
      sessionId: explicitSessionId,
      liveKey,
      requestedModel: modelStr,
      provider: slash > 0 ? modelStr.slice(0, slash) : null,
      model: slash > 0 ? modelStr.slice(slash + 1) : modelStr,
      apiKey,
      label: sanitizeLabel(firstText),
    });
    // Only a real user message belongs in the chat: context blocks and tool
    // output sent as plain user messages are not shown as user bubbles.
    const lastUserText = lastRealUserText(messages) || "";
    startLiveTurn({
      requestId: liveRequestId,
      sessionId: explicitSessionId,
      liveKey,
      provider: slash > 0 ? modelStr.slice(0, slash) : null,
      model: slash > 0 ? modelStr.slice(slash + 1) : modelStr,
      userText: lastUserText || null,
    });
  } catch {
    // the live registry is best-effort and must never break routing
  }

  // Check if model is a combo (has multiple models with fallback)
  const comboModels = await getComboModels(modelStr);
  if (comboModels) {
    const policyModels = policy ? filterComboModels(policy, modelStr, comboModels) : comboModels;
    if (policyModels.length === 0) {
      log.warn("POLICY", `combo "${modelStr}" has no policy-allowed models for this key`);
      return policyErrorResponse(403, `No model in combo “${modelStr}” is allowed for this API key.`, [
        { code: "combo_denied", message: `Combo “${modelStr}” has no models allowed by this key's policy.` },
      ]);
    }
    // Check for combo-specific strategy first, fallback to global
    const comboStrategies = settings.comboStrategies || {};
    const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
    const comboStrategy = comboSpecificStrategy || settings.comboStrategy || "fallback";
    const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(policyModels, requiredCapabilities, settings), policyModels);
    const adapterAdded = augmentedModels.filter((m) => !policyModels.includes(m));
    const trace = createRoutingTrace({ requestedModel: modelStr, comboName: modelStr, comboStrategy, adapterAdded });
    trace.liveId = liveRequestId;
    ensureCombo(trace, { name: modelStr, strategy: comboStrategy, adapterAdded, kind: trace.combo?.kind || null });
    const runComboModel = async (b, m) => {
      recordComboModel(trace, m, { status: "pending" });
      const res = await handleSingleModelChat(b, m, clientRawRequest, request, apiKey, trace, policy, null, liveRequestId);
      recordComboModel(trace, m, { status: res?.ok ? "success" : `failed:${res?.status ?? "?"}` });
      return res;
    };

    if (comboStrategy === "fusion") {
      log.info("CHAT", `Combo "${modelStr}" with ${policyModels.length} models (strategy: fusion)`);
      return handleFusionChat({
        body,
        models: policyModels,
        handleSingleModel: (b, m, isPanel) => {
          let cleanRawReq = clientRawRequest;
          if (isPanel && clientRawRequest) {
            const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
            cleanRawReq = { ...clientRawRequest, body: cleanBody };
          }
          return runComboModel(cleanRawReq, m);
        },
        log,
        comboName: modelStr,
        judgeModel: comboStrategies[modelStr]?.judgeModel,
        tuning: comboStrategies[modelStr]?.fusionTuning,
      });
    }

    const comboStickyLimit = settings.comboStickyRoundRobinLimit;
    const comboCfg = comboStrategies[modelStr] || {};
    log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
    return handleComboChat({
      body,
      models: augmentedModels,
      handleSingleModel: withCapacityAdapterStripping(runComboModel, adapterAdded),
      log,
      comboName: modelStr,
      comboStrategy,
      comboStickyLimit,
      sessionId,
      smartPolicy: comboCfg.smartPolicy || "smart",
      sessionSticky: comboCfg.sessionSticky !== false,
      confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
      resolveSmartChoice: comboStrategy === "smart"
        ? (b, m) => resolveSmartChoice({
            body: b,
            models: m,
            routerModel: comboCfg.routerModel,
            log,
          })
        : null,
    });
  }

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const soloAugmented = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings), [modelStr]);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    const comboStrategy = getActiveAdapterStrategy(requiredCapabilities, settings);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    const trace = createRoutingTrace({ requestedModel: modelStr, comboName: modelStr, comboStrategy, adapterAdded, kind: "capacity" });
    trace.liveId = liveRequestId;
    ensureCombo(trace, { name: modelStr, strategy: comboStrategy, adapterAdded, kind: "capacity" });
    const runAdapterModel = async (b, m) => {
      recordComboModel(trace, m, { status: "pending" });
      const res = await handleSingleModelChat(b, m, clientRawRequest, request, apiKey, trace, policy, null, liveRequestId);
      recordComboModel(trace, m, { status: res?.ok ? "success" : `failed:${res?.status ?? "?"}` });
      return res;
    };
    return handleComboChat({
      body,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(runAdapterModel, adapterAdded),
      log,
      comboName: modelStr,
      comboStrategy
    });
  }

  const soloTrace = createRoutingTrace({ requestedModel: modelStr });
  soloTrace.liveId = liveRequestId;
  return handleSingleModelChat(body, modelStr, clientRawRequest, request, apiKey, soloTrace, policy, contextMarker ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${contextMarker}]` : null, liveRequestId);
}

/**
 * Handle single model chat request
 */
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, trace = null, policy = null, requestedModel = null, liveRequestId = null) {
  const routing = trace || createRoutingTrace({ requestedModel: modelStr });
  const modelInfo = await getModelInfo(modelStr);

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      const policyModels = policy ? filterComboModels(policy, modelStr, comboModels) : comboModels;
      if (policyModels.length === 0) {
        return policyErrorResponse(403, `No model in combo “${modelStr}” is allowed for this API key.`, [
          { code: "combo_denied", message: `Combo “${modelStr}” has no models allowed by this key's policy.` },
        ]);
      }
      const chatSettings = await getSettings();
      // Check for combo-specific strategy first, fallback to global
      const comboStrategies = chatSettings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      const comboStrategy = comboSpecificStrategy || chatSettings.comboStrategy || "fallback";
      const requiredCapabilities = detectRequiredCapabilities(body);
      // Nested combo (a combo member that is itself a combo): the access decision
      // was made on the outer target; only drop adapter models the key may not call.
      const keyAccess = await getKeyAccessContext(request);
      const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(policyModels, requiredCapabilities, chatSettings), policyModels);
      const adapterAdded = augmentedModels.filter((m) => !policyModels.includes(m));
      ensureCombo(routing, { name: modelStr, strategy: comboStrategy, adapterAdded, kind: "combo" });
      const runComboModel = async (b, m) => {
        recordComboModel(routing, m, { status: "pending" });
        const res = await handleSingleModelChat(b, m, clientRawRequest, request, apiKey, routing, policy, null, liveRequestId);
        recordComboModel(routing, m, { status: res?.ok ? "success" : `failed:${res?.status ?? "?"}` });
        return res;
      };

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${policyModels.length} models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: policyModels,
          handleSingleModel: (b, m, isPanel) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            return runComboModel(cleanRawReq, m);
          },
          log,
          comboName: modelStr,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
        });
      }

      const comboStickyLimit = chatSettings.comboStickyRoundRobinLimit;
      const comboCfg = comboStrategies[modelStr] || {};
      const nestedSession = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
      const nestedSessionId = nestedSession?.sessionId || null;
      log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
      return handleComboChat({
        body,
        models: augmentedModels,
        handleSingleModel: withCapacityAdapterStripping(runComboModel, adapterAdded),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit,
        sessionId: nestedSessionId,
        smartPolicy: comboCfg.smartPolicy || "smart",
        sessionSticky: comboCfg.sessionSticky !== false,
        confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
        resolveSmartChoice: comboStrategy === "smart"
          ? (b, m) => resolveSmartChoice({
              body: b,
              models: m,
              routerModel: comboCfg.routerModel,
              log,
            })
          : null,
      });
    }
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;
  recordModelSelection(routing, { provider, model });
  recordPool(routing, { provider });

  // Policy access check for the resolved provider/model (covers bare aliases
  // that only reveal their provider after resolution).
  if (policy) {
    const accessViolations = checkModelAccess(policy, provider, model);
    if (accessViolations.length > 0) {
      const target = resolveDowngradeTarget(policy, `${provider}/${model}`);
      if (target && target !== `${provider}/${model}` && target !== modelStr) {
        log.warn("POLICY", `downgrading ${provider}/${model} → ${target} (${accessViolations[0].message})`);
        return handleSingleModelChat(body, target, clientRawRequest, request, apiKey, trace, policy, null, liveRequestId);
      }
      log.warn("POLICY", `blocked ${provider}/${model}: ${accessViolations[0].message}`);
      return policyErrorResponse(403, accessViolations[0].message, accessViolations);
    }
  }

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  // Provider account pool: all active connections of this provider are tried in
  // selection order. A session-scoped cache remembers failures within the
  // current conversation so a follow-up request does not retry an account that
  // is still cooling down (the durable modelLock_* state covers the rest).
  const poolSessionKey = resolvePoolSessionKey({ provider, headers: clientRawRequest?.headers, body });
  const excludeConnectionIds = new Set(getSessionExcludedAccountIds(poolSessionKey, model));
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;
  let lastPoolAction = null;

  while (true) {
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, { requestedModel: requestedModel || model });

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        // Every account rejected this exact model (unsupported / not in plan):
        // surface the upstream error instead of a retry-after that implies the
        // model might work later. Quota/rate-limit exhaustion still returns 503.
        if (lastPoolAction === POOL_ACTIONS.CAPABILITY && lastStatus && lastError) {
          log.warn("POOL", `[${provider}/${model}] no account supports this model (${lastStatus}) → returning upstream error`);
          return errorResponse(lastStatus, `[${provider}/${model}] ${toPlainErrorMessage(lastError, "request failed")}`);
        }
        const errorMsg = toPlainErrorMessage(lastError || credentials.lastError, "Unavailable");
        const status = HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`);
      }
      // Every remaining account was filtered by the session pool cache: expose
      // the earliest cooldown so the client knows when the pool frees up again.
      const retryAt = getSessionRetryAt(poolSessionKey, model);
      if (retryAt && new Date(retryAt).getTime() > Date.now()) {
        const errorMsg = toPlainErrorMessage(lastError, `[${provider}/${model}] All accounts unavailable`);
        const human = formatRetryAfter(retryAt);
        log.warn("CHAT", `[${provider}/${model}] session pool cooling down (${human})`);
        return unavailableResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, errorMsg, retryAt, human);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, toPlainErrorMessage(lastError, "All accounts unavailable"), lastHeaders);
    }

    // Policy: connection allowlist — skip disallowed accounts like cooldowns.
    if (policy && policyBlocks(policy) && !isConnectionAllowed(policy, credentials.connectionId)) {
      log.warn("POLICY", `[${provider}/${model}] connection ${credentials.connectionName} not allowed → skipping`);
      excludeConnectionIds.add(credentials.connectionId);
      if (excludeConnectionIds.size >= 100) {
        return policyErrorResponse(403, `No connection allowed for this API key on provider “${provider}”.`);
      }
      continue;
    }

    // Account selection shown in the unified "▶" line (acc:...)
    if (excludeConnectionIds.size > 0 && log?.debug) {
      log.debug("POOL", `[${provider}/${model}] selected ACC:${credentials.connectionName} · skipped ${excludeConnectionIds.size} cooling account(s)`);
    }
    recordAccountSelected(routing, {
      connectionId: credentials.connectionId,
      connectionName: credentials.connectionName,
      reason: credentials.selectionReason,
    });
    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Use shared chatCore
    const chatSettings = await getSettings();
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    beginKeyRequest(apiKey);
    let result;
    try {
      result = await handleChatCore({
        body: { ...body, model: `${provider}/${model}` },
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      routing,
      userAgent,
      apiKey,
      liveRequestId,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      rtkEnabled: !!chatSettings.rtkEnabled,
      headroomEnabled: !!chatSettings.headroomEnabled,
      headroomMode: chatSettings.headroomMode || "compress",
      headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      headroomTimeoutMs: chatSettings.headroomTimeoutMs,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || "full",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      customPromptEnabled: !!chatSettings.customPromptEnabled,
      customPrompt: chatSettings.customPrompt || "",
      reaAllowEnabled: !!chatSettings.reaAllowEnabled,
      pxpipeEnabled: !!chatSettings.pxpipeEnabled,
      pxpipeMinChars: chatSettings.pxpipeMinChars,
      pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
      // Lazily warms the in-process module on first use; null when not installed (fail-open)
      pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
      onPxpipeEvent: appendPxpipeEvent,
      providerThinking,
      // Per-provider user overrides (custom headers / connect timeout) from settings
      providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
      // Detect source format by endpoint + body
      sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
        // "Consecutive" strikes: a success clears the breaker for this pair.
        clearAntigravityStrikes(credentials.connectionId, model);
      }
      });
    } finally {
      endKeyRequest(apiKey);
    }

    if (!result.success) {
      // Providers report failures in many shapes (`{message}`, `{error:{message}}`,
      // bare objects). Everything downstream — routing events, the live-request
      // feed, account pool records, log lines — is string-based, so flatten once
      // here or the UI renders `[object Object]`.
      result.error = toPlainErrorMessage(result.error, `HTTP ${result.status ?? "error"}`);
    }

    if (result.success) {
      // Account served the request: forget session-scoped failures for it so it
      // is immediately eligible again for the rest of the conversation.
      recordAccountSuccess(poolSessionKey, credentials.connectionId, model);
      pushRoutingEvent(liveRequestId, {
        type: "streaming",
        message: `served by ${credentials.connectionName || credentials.connectionId}`,
        connectionId: credentials.connectionId,
        connectionName: credentials.connectionName,
      });
      finishLiveRequest(liveRequestId, {
        status: "streaming",
        provider,
        model,
        connectionId: credentials.connectionId,
        connectionName: credentials.connectionName,
      });
      // Content keeps streaming after routing is done; the detail write finishes it.
      return result.response;
    }

    // Decide at the account-pool level whether this failure is worth rotating.
    // Explicit ERROR_RULES (429/quota/5xx/auth) keep their fallback semantics;
    // malformed requests stop here; model-ineligibility retires the pair.
    const poolError = classifyPoolError(result.status, result.error, credentials._connection?.backoffLevel || 0);

    pushRoutingEvent(liveRequestId, {
      type: "error",
      status: result.status,
      error: result.error,
      message: `${result.status ?? "error"}${result.error ? ` — ${result.error}` : ""}`,
    });
    if (poolError.action !== POOL_ACTIONS.NON_FALLBACK) {
      pushRoutingEvent(liveRequestId, {
        type: "fallback",
        message: `rotating after ${result.status ?? "error"} (${poolError.action})`,
      });
    } else {
      finishContentTurn(liveRequestId, { status: "error", error: result.error || result.status || "request failed" });
    }

    if (poolError.action === POOL_ACTIONS.NON_FALLBACK) {
      recordAccountAttempt(routing, {
        connectionId: credentials.connectionId,
        name: credentials.connectionName,
        status: result.status,
        error: result.error,
        action: "non-fallback",
      });
      log.warn("POOL", `[${provider}/${model}] permanent ${result.status} on ACC:${credentials.connectionName} → not rotating`);
      return result.response;
    }

    // A request-scoped Claude failure (model-level 429, entitlement refusal,
    // transport error) belongs to this request. Rotating accounts or cooling
    // the credential down would evict a healthy connection.
    const claudeError = provider === "claude"
      ? classifyClaudeError(result.status, result.error, result.response?.headers)
      : null;
    if (claudeError?.requestScoped) return result.response;

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    let resetsAtMs = result.resetsAtMs || claudeError?.resetsAtMs;
    if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData
      );
      if (quotaResetMs) resetsAtMs = quotaResetMs;
    }
    // Model ineligible for this account: pin a long model lock so later requests
    // skip the pair without re-hitting upstream.
    if (poolError.action === POOL_ACTIONS.CAPABILITY && !resetsAtMs) {
      resetsAtMs = Date.now() + poolError.cooldownMs;
    }

    // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
    // Do not persist a modelLock_* for this path.
    const shouldFallback = provider === "antigravity" && quotaResetMs
      ? true
      : (await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, resetsAtMs)).shouldFallback;

    // Remember the failure for this conversation regardless of the durable lock,
    // so subsequent requests in the same session skip the account immediately.
    // When upstream reports a precise quota reset, keep the account parked until
    // then (the session cache clamps to its own ceiling).
    const poolCooldownMs = resetsAtMs && resetsAtMs > Date.now()
      ? Math.max(poolError.cooldownMs, resetsAtMs - Date.now())
      : poolError.cooldownMs;
    recordAccountFailure(poolSessionKey, credentials.connectionId, {
      model,
      status: result.status,
      cooldownMs: poolCooldownMs,
      action: poolError.action,
    });
    recordAccountAttempt(routing, {
      connectionId: credentials.connectionId,
      name: credentials.connectionName,
      status: result.status,
      error: result.error,
      action: poolError.action,
      cooldownMs: poolCooldownMs,
    });

    if (shouldFallback) {
      if (poolError.action === POOL_ACTIONS.CAPABILITY) {
        log.info("POOL", `[${provider}/${model}] ACC:${credentials.connectionName} model-ineligible (${result.status}) → next account`);
      } else {
        log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      }
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      lastPoolAction = poolError.action;
      continue;
    }

    return result.response;
  }
}
