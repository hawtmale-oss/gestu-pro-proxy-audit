/**
 * The metered chat proxy: `POST /v1/chat/completions` and `GET /v1/models`.
 *
 * One OpenAI-compatible surface serves **both** managed tiers. Which upstream a request reaches is
 * decided by the virtual key's plan tier, and nothing about the provider (name, URL, key, raw error
 * body) ever reaches the client:
 *
 *  * **Free** keys (`productId = gestu_free`) forward to the Free managed route
 *    (`FREE_UPSTREAM_BASE_URL`, the same DeepSeek Direct API, default `https://api.deepseek.com/v1`)
 *    and are bounded by the per-device monthly allowance (the legacy 200,000-output-token hard
 *    cap in periods before 2027-01; from 2027-01 Free is permanent and the token thresholds only
 *    lower thinking to Low) plus IP+device rate limits;
 *  * **Pro** keys forward to the Pro managed route (`UPSTREAM_BASE_URL`, the same DeepSeek Direct
 *    API, default `https://api.deepseek.com/v1` / `deepseek-flash`) within 1,500,000 output /
 *    100,000,000 input tokens per month and strictly below 200,000 input tokens per request.
 *
 * Both tiers are a reasoning surface: high reasoning is on in normal mode and is forced off only in
 * reduced mode, after the monthly cost cap.
 *
 * The shape of the handler follows from three facts about the client:
 *
 *  1. **It streams.** The managed route must behave exactly like an OpenAI-compatible endpoint, so
 *     the response body is forwarded byte-for-byte (SSE framing included, `[DONE]` included) as it
 *     arrives. Nothing is buffered; time-to-first-token is unchanged.
 *  2. **Its budget is enforced here.** The check happens *before* the upstream call, so the month
 *     cannot be overshot by one more request, and the answer is `429` with the quota headers —
 *     the single signal the app's out-of-credit flow keys off. The outbound `max_tokens` is clamped
 *     to the tier ceiling **before** that estimate, so a hostile huge value can neither fail the
 *     budget check nor slip an unbounded generation past it.
 *  3. **Usage arrives last.** The upstream reports `usage` on the final chunk, so the counter is
 *     updated as the last bytes go past. The headers on that same response therefore describe the
 *     state *before* it; the request's own tokens are added immediately afterwards.
 */

import {
  DEFAULT_IMAGE_COST_MICRO_USD,
  DEFAULT_IMAGE_GEN_BASE_URL,
  DENIAL,
  FREE_MANAGED_MODEL_ALIAS,
  FREE_CHAT_RATE_WINDOW_MS,
  FREE_MANAGED_MODEL_ID,
  HEADER_QUOTA_MODE,
  LEGACY_FREE_MANAGED_MODEL_ID,
  LITE_MANAGED_MODEL_ALIAS,
  MANAGED_MODEL_ALIAS,
  MAX_IMAGE_PROMPT_LENGTH,
  MAX_IMAGE_REQUEST_BODY_BYTES,
  MAX_REQUEST_BODY_BYTES,
  PLAN_FREE,
  PLAN_LITE,
  PLAN_PRO,
  PLAN_ULTRA,
  ULTRA_MANAGED_MODEL_ALIAS,
  PRODUCT_ID_BUSINESS,
  PRO_IMAGE_RATE_LIMIT_PER_MINUTE,
  PRO_MONTHLY_IMAGE_LIMIT,
  QUOTA_UNIT_PPM,
  QUOTA_UNIT_TOKENS,
  STATUS,
  tierForProductId,
} from "./constants";
import type { PlanTier } from "./constants";
import type { Env, ProxyConfig } from "./config";
import {
  chatCompletionsToResponsesRequest,
  createResponsesToChatCompletionsStream,
  requiresResponsesApi,
  responsesJsonToChatCompletion,
} from "./responses-adapter";
import {
  hasFreeUpstreamKey,
  hasImageGenKey,
  hasProUpstreamKey,
  readFreeUpstreamApiKey,
  readImageGenApiKey,
  readProImageRateLimiter,
  readProOverflowApiKey,
  readUpstreamApiKey,
  readUpstreamFallbackApiKey,
} from "./config";
import {
  calculateCostMicroUsd,
  DEFAULT_PRICE_TABLE,
  DEFAULT_FREE_MONTHLY_CAP_MICRO_USD,
  estimateFallbackUsage,
} from "./cost";
import type { DetailedUsage } from "./cost";
import {
  checkFreeChatRateLimit,
  clientIp,
  consumeFreeRateLimit,
  freeIpLimiterIdentity,
  freeLimiterIdentity,
} from "./free";
import { isBlockedRequest } from "./blocked";
import { isExemptRequest, matchesOperatorKey } from "./exempt";
import type { AuthorizeMeterOutcome, LicenceUsageSummary, QuotaMode } from "./licence-meter";
import { callLicenceMeter, hasLiveLicenceMeter } from "./licence-meter";
import {
  checkTierTokenCaps,
  effectiveTierCapsFor,
  isGrantActiveForTier,
  maxInputTokensFor,
  maxRequestTokensFor,
  monthlyInputTokenLimitFor,
  periodIdFor,
  readTierUsage,
  recordTierUsage,
  requestCompletionCapFor,
  tierLabel,
  tokenLimitFor,
} from "./quota";
import type { QuotaHeaderInput } from "./responses";
import {
  quotaExceededResponse,
  quotaHeaders,
  rateLimitedResponse,
  subscriptionInactiveResponse,
} from "./responses";
import {
  createModelAliasRewriter,
  detailedUsageFromJsonBody,
  ensureToolCallReasoningInJsonBody,
  rewriteModelInJsonBody,
  SseInspector,
} from "./streaming";
import { findKeyByVirtualKey, newKeyRecord, readQuota, shortId } from "./store";
import type { KeyRecord } from "./store";
import { presentedKey } from "./provision";
import { isFreeGlobalCapReached, recordFreeGlobalSpend, secondsUntilUtcMidnight } from "./free-global";
import { DAY7_ACTIVE_THRESHOLD_MS, recordFunnelEventOnce } from "./funnel";
import { enforceToolCallsPerTurn, FREE_TOOL_CALLS_PER_MINUTE, isToolContinuation } from "./tool-budget";

/** A completion request body, as much of it as the proxy needs to look at. */
interface ChatCompletionRequest {
  model?: unknown;
  messages?: unknown;
  stream?: unknown;
  stream_options?: unknown;
  max_tokens?: unknown;
  max_completion_tokens?: unknown;
  thinking?: unknown;
  reasoning_effort?: unknown;
  [key: string]: unknown;
}

/**
 * Everything needed to call one managed upstream. Resolved from the key's tier, never from a
 * client-supplied header: a Free key can only ever reach the Free upstream, whatever it asks for.
 */
interface UpstreamTarget {
  tier: PlanTier;
  baseUrl: string;
  modelId: string;
  apiKey: string;
  streamOptionsSupported: boolean;
  /** True when Pro/Ultra silently overflowed to the everyday continuation model. */
  isProOverflow?: boolean;
  /** True when Ultra stepped down to its stage-2 mid-tier frontier model (e.g. $8 -> $11 on 6.2 Sol). */
  isUltraMidOverflow?: boolean;
  /** True when a new Free device is within its flagship taste window and bonus budget. */
  isFreeTaste?: boolean;
}

/**
 * Estimated prompt size above which Pro uses the everyday model for that request. The flagship model
 * bills long prompts at about double its normal rate, so one huge prompt could spend the month's
 * allowance.
 */
export const PRO_FLAGSHIP_MAX_INPUT_TOKENS = 200_000;

/**
 * Set to `1` by the app on work nobody is waiting for (titles, memory, heartbeats, scheduled tasks).
 * It can only move a Pro request to the cheaper everyday model, so it needs no authentication.
 */
export const BACKGROUND_REQUEST_HEADER = "x-gestu-background";

/** Tells the app which Pro model answered: `flagship` or `everyday`. Never a provider's model id. */
export const PRO_ROUTE_HEADER = "X-Gestu-Pro-Route";

/** What a single request adds to the routing decision, beyond the month's spend. */
export interface ProRoutingHints {
  /** Managed images made this month. They share the spend meter but not the flagship allowance. */
  imageCount?: number;
  estimatedInputTokens?: number;
  background?: boolean;
  /** Epoch millis when a Free device's trial first started (stable across reinstalls). */
  trialStartedAt?: number;
  /** Current request timestamp (epoch millis) for time-bounded routing windows. */
  now?: number;
}

/** The everyday upstream Pro falls back to, or `null` when the deployment configures none. */
function proOverflowTarget(env: Env, config: ProxyConfig, tier: PlanTier): UpstreamTarget | null {
  const baseUrl = config.proOverflowUpstreamBaseUrl?.trim() ?? "";
  const modelId = config.proOverflowUpstreamModelId?.trim() ?? "";
  if (baseUrl === "" || modelId === "") return null;
  return {
    tier,
    baseUrl,
    modelId,
    apiKey: readProOverflowApiKey(env),
    streamOptionsSupported: true,
    isProOverflow: true,
  };
}

/** Whether a Pro account has used its monthly flagship allowance. Image spend does not count. */
export function resolveProOverflowActive(
  tier: PlanTier,
  config: ProxyConfig,
  usedMicroUsd: number,
  imageCount = 0,
): boolean {
  if (tier !== PLAN_PRO && tier !== PLAN_ULTRA) return false;
  const overflowBase = config.proOverflowUpstreamBaseUrl?.trim() ?? "";
  const overflowModel = config.proOverflowUpstreamModelId?.trim() ?? "";
  const threshold =
    tier === PLAN_ULTRA
      ? (config.ultraOverflowThresholdMicroUsd ?? config.proOverflowThresholdMicroUsd ?? 0)
      : (config.proOverflowThresholdMicroUsd ?? 0);
  const chatMicroUsd = usedMicroUsd - Math.max(0, imageCount) * DEFAULT_IMAGE_COST_MICRO_USD;
  return overflowBase !== "" && overflowModel !== "" && threshold > 0 && chatMicroUsd >= threshold;
}

/**
 * True when a newly provisioned Free device qualifies for the time- and budget-capped taste of the
 * flagship Pro model (`UPSTREAM_MODEL_ID`). Background jobs and oversized prompts stay on the
 * everyday Free model so they never silently burn the taste allowance.
 */
export function isFreeTasteActive(
  tier: PlanTier,
  config: ProxyConfig,
  frontierMicroUsd: number,
  hints: ProRoutingHints = {},
): boolean {
  if (tier !== PLAN_FREE) return false;
  if (hints.background === true) return false;
  const windowHours = config.freeTasteWindowHours ?? 0;
  const capMicroUsd = config.freeTasteCapMicroUsd ?? 0;
  if (windowHours <= 0 || capMicroUsd <= 0) return false;
  const tasteBase = config.proUpstreamBaseUrl?.trim() ?? "";
  const tasteModel = (config.ultraUpstreamModelId?.trim() || config.proUpstreamModelId?.trim() || "");
  if (tasteBase === "" || tasteModel === "" || tasteModel === config.freeUpstreamModelId) return false;
  const trialStartedAt = hints.trialStartedAt ?? 0;
  const now = hints.now ?? 0;
  if (trialStartedAt <= 0 || now < trialStartedAt) return false;
  if (now - trialStartedAt >= windowHours * 3_600_000) return false;
  if ((hints.estimatedInputTokens ?? 0) > PRO_FLAGSHIP_MAX_INPUT_TOKENS) return false;
  return frontierMicroUsd < capMicroUsd;
}

/** True when Ultra has crossed its stage-1 cap (e.g. $8) and should step down to its stage-2 model (e.g. 6.2 Sol) before stage-3 everyday overflow ($11). */
export function resolveUltraMidOverflowActive(
  tier: PlanTier,
  config: ProxyConfig,
  usedMicroUsd: number,
  imageCount = 0,
): boolean {
  if (tier !== PLAN_ULTRA) return false;
  const midModel = config.ultraMidOverflowModelId?.trim() ?? "";
  const midThreshold = config.ultraMidOverflowThresholdMicroUsd ?? 0;
  if (midModel === "" || midThreshold <= 0) return false;
  const chatMicroUsd = usedMicroUsd - Math.max(0, imageCount) * DEFAULT_IMAGE_COST_MICRO_USD;
  return chatMicroUsd >= midThreshold;
}

export function upstreamTargetFor(
  tier: PlanTier,
  env: Env,
  config: ProxyConfig,
  usedMicroUsd = 0,
  hints: ProRoutingHints = {},
): UpstreamTarget {
  // New Free devices get a time- and spend-capped taste of the flagship model before dropping to
  // the everyday Free upstream.
  if (tier === PLAN_FREE && isFreeTasteActive(tier, config, usedMicroUsd, hints)) {
    const tasteKey = readUpstreamApiKey(env);
    const tasteModel = config.ultraUpstreamModelId?.trim() || config.proUpstreamModelId;
    if (tasteKey !== "" && tasteModel !== "") {
      return {
        tier,
        baseUrl: config.proUpstreamBaseUrl,
        modelId: tasteModel,
        apiKey: tasteKey,
        streamOptionsSupported: true,
        isFreeTaste: true,
      };
    }
  }
  // Both Free and Lite ($4.99/mo) route to the high-margin everyday upstream.
  if (tier === PLAN_FREE || tier === PLAN_LITE) {
    return {
      tier,
      baseUrl: config.freeUpstreamBaseUrl,
      modelId: config.freeUpstreamModelId,
      apiKey: readFreeUpstreamApiKey(env),
      streamOptionsSupported: true,
    };
  }
  const useEveryday =
    hints.background === true ||
    (tier === PLAN_PRO && (hints.estimatedInputTokens ?? 0) > PRO_FLAGSHIP_MAX_INPUT_TOKENS) ||
    resolveProOverflowActive(tier, config, usedMicroUsd, hints.imageCount);
  const everyday = useEveryday ? proOverflowTarget(env, config, tier) : null;
  if (everyday !== null) return everyday;
  if (tier === PLAN_ULTRA && resolveUltraMidOverflowActive(tier, config, usedMicroUsd, hints.imageCount)) {
    return {
      tier,
      baseUrl: config.proUpstreamBaseUrl,
      modelId: config.ultraMidOverflowModelId!,
      apiKey: readUpstreamApiKey(env),
      streamOptionsSupported: true,
      isUltraMidOverflow: true,
    };
  }
  return {
    tier,
    baseUrl: config.proUpstreamBaseUrl,
    modelId: tier === PLAN_ULTRA ? config.ultraUpstreamModelId ?? "" : config.proUpstreamModelId,
    apiKey: readUpstreamApiKey(env),
    streamOptionsSupported: true,
  };
}

function upstreamKeyConfigured(tier: PlanTier, env: Env): boolean {
  return tier === PLAN_FREE || tier === PLAN_LITE ? hasFreeUpstreamKey(env) : hasProUpstreamKey(env);
}

function requestedCompletionBudget(body: ChatCompletionRequest): number {
  const maxTokens =
    typeof body.max_tokens === "number" && Number.isFinite(body.max_tokens) && body.max_tokens > 0
      ? Math.floor(body.max_tokens)
      : 0;
  const maxCompletionTokens =
    typeof body.max_completion_tokens === "number" &&
    Number.isFinite(body.max_completion_tokens) &&
    body.max_completion_tokens > 0
      ? Math.floor(body.max_completion_tokens)
      : 0;
  return Math.max(maxTokens, maxCompletionTokens);
}

/**
 * Rewrites the upstream request body.
 *
 * Deliberate changes:
 *  * the app-facing model id becomes the configured upstream model id for the caller's tier, so
 *    the provider's id is never the thing the client selects and never the thing the client sees;
 *  * `stream_options.include_usage` is forced to `true` whenever `stream` is set, so metering does
 *    not depend on the provider's defaults;
 *  * `max_tokens` / `max_completion_tokens` are clamped by tier and quota mode
 *    (`MAX_COMPLETION_TOKENS` Pro normal, `FREE_MAX_COMPLETION_TOKENS` Free, `4_096` reduced). This is the same number the pre-flight
 *    budget check uses (`requestCompletionCapFor`), so the clamp cannot be bypassed by a huge
 *    requested value;
 *  * thinking depth is enforced server-side:
 *    - `mode === "thinking_low"` (Free, past the monthly token degrade thresholds): thinking is
 *      fixed at Low until rollover or the separate monthly spend limit.
 *    - `mode === "reduced"` (legacy periods past the monthly cost soft cap): keep reasoning on at
 *      `reasoning_effort: "low"` (an explicit client off is honoured) — this is the efficiency mode
 *      that buys the margin back;
 *    - `mode === "normal"`: **Free and Lite always think at `high`**, even when the client says off:
 *      released apps send "off" for every Free turn, which is a plan clamp, not a user's choice. On
 *      Pro an explicit off is honoured; otherwise DeepSeek runs at `max` and GPT models at
 *      `medium` (`low` when the client asked for it).
 */
export function rewriteUpstreamBody(
  body: ChatCompletionRequest,
  config: ProxyConfig,
  options: { mode?: QuotaMode; tier?: PlanTier; overrideModelId?: string; overrideBaseUrl?: string } = {},
): { body: ChatCompletionRequest; upstreamModel: string } {
  const tier: PlanTier = options.tier ?? tierForProductId(config.productId);
  const requested = typeof body.model === "string" ? body.model : "";
  const targetModel =
    options.overrideModelId ??
    (tier === PLAN_FREE || tier === PLAN_LITE ? config.freeUpstreamModelId : config.proUpstreamModelId);
  const isAppFacingId =
    requested === MANAGED_MODEL_ALIAS ||
    requested === LITE_MANAGED_MODEL_ALIAS ||
    requested === FREE_MANAGED_MODEL_ID ||
    requested === FREE_MANAGED_MODEL_ALIAS ||
    requested === LEGACY_FREE_MANAGED_MODEL_ID;
  const everyday = (tier === PLAN_PRO || tier === PLAN_ULTRA) &&
    !!options.overrideModelId && options.overrideModelId === config.proOverflowUpstreamModelId;
  const ultraMidOverflow = tier === PLAN_ULTRA &&
    !!options.overrideModelId &&
    !!config.ultraMidOverflowModelId &&
    options.overrideModelId === config.ultraMidOverflowModelId;
  const upstreamModel = everyday || ultraMidOverflow ? targetModel
    : tier === PLAN_ULTRA ? config.ultraUpstreamModelId ?? ""
    : isAppFacingId ? targetModel : requested;
  const rewritten: ChatCompletionRequest = { ...body };
  if (upstreamModel !== "") rewritten["model"] = upstreamModel;

  const mode: QuotaMode = options.mode ?? "normal";
  const maxCompletionCap = requestCompletionCapFor(tier, mode);

  if (typeof rewritten["max_tokens"] === "number" && rewritten["max_tokens"] > maxCompletionCap) {
    rewritten["max_tokens"] = maxCompletionCap;
  }
  if (
    typeof rewritten["max_completion_tokens"] === "number" &&
    rewritten["max_completion_tokens"] > maxCompletionCap
  ) {
    rewritten["max_completion_tokens"] = maxCompletionCap;
  }

  const upstreamBaseUrl = (
    options.overrideBaseUrl ??
    (tier === PLAN_FREE || tier === PLAN_LITE ? config.freeUpstreamBaseUrl : config.proUpstreamBaseUrl)
  ).toLowerCase();
  // Azure AI Foundry / Azure OpenAI endpoints enforce strict OpenAI schema and reject DeepSeek's
  // custom `thinking` object even when serving a DeepSeek model.
  const isAzureUpstream =
    upstreamBaseUrl.includes("azure.com") || upstreamBaseUrl.includes("azure.cn");
  const isOpenAiReasoningModel = (tier === PLAN_ULTRA && !everyday) || /^(?:gpt-[56]|o[134])/i.test(upstreamModel);
  const rejectsNoneEffort = isOpenAiReasoningModel || /^muse-ember/i.test(upstreamModel);
  const isDeepSeekUpstream =
    !isAzureUpstream &&
    (upstreamModel.toLowerCase().includes("deepseek") || upstreamBaseUrl.includes("deepseek"));

  // OpenAI GPT-5/6 & o-series reasoning models reject `max_tokens` (require `max_completion_tokens`)
  // and reject non-default `temperature`/`top_p`. Normalize cleanly so mobile clients stay untouched.
  if (isOpenAiReasoningModel) {
    if (typeof rewritten["max_tokens"] === "number") {
      if (typeof rewritten["max_completion_tokens"] !== "number") {
        rewritten["max_completion_tokens"] = rewritten["max_tokens"];
      }
      delete rewritten["max_tokens"];
    }
    delete rewritten["temperature"];
    delete rewritten["top_p"];
  }

  if (everyday) {
    delete rewritten.reasoning;
    if (isAzureUpstream) delete rewritten.thinking;
    else rewritten.thinking = { type: "enabled" };
    // Muse Ember overflow runs at Max for both Pro and Ultra; legacy non-Muse overflow keeps High/Max.
    rewritten.reasoning_effort = /^muse-ember/i.test(upstreamModel) || tier === PLAN_ULTRA ? "max" : "high";
  } else if (tier === PLAN_ULTRA) {
    // Accept either input format and cap effort cleanly:
    // - Ultra stage 2 (6.2 Sol, $8–$11): High effort (Low when reduced/disabled/requested low).
    // - Ultra stage 1 (6.3 Astra, $0–$8): Adjustable up to High (Low / Medium / High; anything higher caps to High).
    const nested = (body.reasoning as { effort?: unknown } | null)?.effort;
    const effort = body.reasoning_effort ?? nested;
    const disabled = (body.thinking as { type?: unknown } | null)?.type === "disabled";
    delete rewritten.thinking;
    delete rewritten.reasoning;
    if (mode !== "normal" || disabled || effort === "none" || effort === "low" || effort === "minimal") {
      rewritten.reasoning_effort = "low";
    } else if (ultraMidOverflow) {
      rewritten.reasoning_effort = "high";
    } else if (effort === "high" || effort === "xhigh" || effort === "max") {
      rewritten.reasoning_effort = "high";
    } else {
      rewritten.reasoning_effort = "medium";
    }
  } else if (mode === "thinking_low" || (tier === PLAN_FREE && mode === "reduced")) {
    // Enforce the Free floor even when an older client sends a disabled thinking object.
    delete rewritten.reasoning;
    if (isDeepSeekUpstream) rewritten.thinking = { type: "enabled" };
    else delete rewritten.thinking;
    rewritten.reasoning_effort = "low";
  } else if (mode === "reduced") {
    // Efficiency mode lowers thinking depth to "low" (instead of disabling reasoning) once the
    // $10.00 monthly soft cap is reached, unless the caller explicitly disabled thinking.
    const clientThinking = rewritten["thinking"];
    const clientDisabledThinking =
      clientThinking !== null &&
      typeof clientThinking === "object" &&
      (clientThinking as Record<string, unknown>)["type"] === "disabled";
    if (clientDisabledThinking) {
      if (isDeepSeekUpstream) {
        rewritten["thinking"] = { type: "disabled" };
      } else {
        delete rewritten["thinking"];
      }
      delete rewritten["reasoning_effort"];
    } else {
      if (isDeepSeekUpstream) {
        rewritten["thinking"] = { type: "enabled" };
      } else {
        delete rewritten["thinking"];
      }
      // Azure AI Foundry DeepSeek deployments reject "low" (HTTP 400) and accept only "high" or "none";
      // OpenAI GPT-5/6 and Muse Ember deployments reject "none" (HTTP 400) and accept "low"/"high"/"max".
      rewritten["reasoning_effort"] = isAzureUpstream && !rejectsNoneEffort ? "none" : "low";
    }
  } else {
    // Normal mode: high reasoning is enabled on both tiers. Free used to have these fields stripped
    // outright, which made Free a non-reasoning surface; the only thing
    // that may lower depth now is the cost cap above.
    const clientThinking = rewritten["thinking"];
    const clientDisabledThinking =
      clientThinking !== null &&
      typeof clientThinking === "object" &&
      (clientThinking as Record<string, unknown>)["type"] === "disabled";

    if (tier === PLAN_FREE || tier === PLAN_LITE) {
      if (tier === PLAN_FREE) delete rewritten.reasoning;
      // Free/Lite run Muse Ember at Max effort, GPT taste at Medium, and legacy everyday models at High.
      rewritten["reasoning_effort"] = /^muse-ember/i.test(upstreamModel)
        ? "max"
        : isOpenAiReasoningModel
          ? "medium"
          : "high";
      if (isDeepSeekUpstream) {
        // Keep a client's enabled thinking object as sent (including any budget_tokens); anything
        // else — disabled, another type, or no object — is replaced with a plain enabled object,
        // so a client's "off" cannot turn Free/Lite thinking off.
        const keepEnabledThinking =
          clientThinking !== null &&
          typeof clientThinking === "object" &&
          !Array.isArray(clientThinking) &&
          (clientThinking as Record<string, unknown>)["type"] === "enabled";
        if (!keepEnabledThinking) {
          rewritten["thinking"] = { type: "enabled" };
        }
      } else {
        delete rewritten["thinking"];
      }
    } else if (clientDisabledThinking) {
      // An explicit "off" on Pro is the user's decision. Each provider spells it differently, and
      // dropping both fields would leave the provider's own default, which is thinking on.
      if (isDeepSeekUpstream) {
        rewritten["thinking"] = { type: "disabled" };
        delete rewritten["reasoning_effort"];
      } else {
        delete rewritten["thinking"];
        if (rejectsNoneEffort) {
          rewritten["reasoning_effort"] = "low";
        } else if (isAzureUpstream) {
          rewritten["reasoning_effort"] = "none";
        } else {
          delete rewritten["reasoning_effort"];
        }
      }
    } else {
      if (!isDeepSeekUpstream) {
        // Only DeepSeek honours the `thinking` object; other OpenAI-compatible upstreams take the
        // effort field and reject an unknown thinking block.
        delete rewritten["thinking"];
      } else if (rewritten["thinking"] === undefined || rewritten["thinking"] === null) {
        // Default-on on Pro normal mode when no thinking config was supplied.
        rewritten["thinking"] = { type: "enabled" };
      }
      // Pro runs GPT-6.2 Sol up to High effort (honouring low/medium if explicitly requested),
      // and DeepSeek/Muse at Max.
      const nestedEffort = (body.reasoning as { effort?: unknown } | null)?.effort;
      const requestedEffort = body["reasoning_effort"] ?? nestedEffort;
      rewritten["reasoning_effort"] = isOpenAiReasoningModel
        ? requestedEffort === "low"
          ? "low"
          : requestedEffort === "medium"
            ? "medium"
            : "high"
        : "max";
    }
  }

  // Only enforce a fallback output cap in reduced mode; normal requests keep `max_tokens` blank when unset.
  if (mode === "reduced") {
    if (typeof rewritten["max_completion_tokens"] !== "number") {
      const existingMax =
        typeof rewritten["max_tokens"] === "number" && rewritten["max_tokens"] > 0
          ? Math.floor(rewritten["max_tokens"])
          : maxCompletionCap;
      if (isOpenAiReasoningModel) {
        rewritten["max_completion_tokens"] = Math.min(existingMax, maxCompletionCap);
        delete rewritten["max_tokens"];
      } else {
        rewritten["max_tokens"] = Math.min(existingMax, maxCompletionCap);
      }
    }
  }

  if (body.stream === true) {
    const existing =
      body.stream_options !== null && typeof body.stream_options === "object"
        ? (body.stream_options as Record<string, unknown>)
        : {};
    rewritten["stream_options"] = { ...existing, include_usage: true };
  }
  return { body: rewritten, upstreamModel };
}

/**
 * True when the requested model is one this proxy will forward **for the caller's tier**.
 *
 * A Free key may only ask for the Free managed model ids; a Pro key may ask for the Pro alias (and
 * anything an operator explicitly exposed). Cross-tier requests are refused rather than silently
 * downgraded, so a client cannot probe which upstream a key is bound to.
 */
export function isAllowedModel(requested: string, config: ProxyConfig, tier: PlanTier = "pro"): boolean {
  if (tier === PLAN_ULTRA) {
    return requested === ULTRA_MANAGED_MODEL_ALIAS || requested === MANAGED_MODEL_ALIAS;
  }
  if (requested === ULTRA_MANAGED_MODEL_ALIAS) return false;
  if (config.ultraUpstreamModelId && requested === config.ultraUpstreamModelId) return false;
  if (tier === PLAN_FREE) {
    return (
      requested === FREE_MANAGED_MODEL_ID ||
      requested === FREE_MANAGED_MODEL_ALIAS ||
      requested === LEGACY_FREE_MANAGED_MODEL_ID
    );
  }
  if (tier === PLAN_LITE) {
    if (requested === LITE_MANAGED_MODEL_ALIAS) return true;
    return config.exposedModels.includes(requested);
  }
  if (requested === MANAGED_MODEL_ALIAS) return true;
  // Operators may expose the upstream ids as well; an empty list means "alias only".
  return config.exposedModels.includes(requested);
}

/**
 * The model id a response should carry: the id the client asked for, never the upstream's.
 *
 * For the Free route a missing/alias model resolves to the public `FREE_MANAGED_MODEL_ID`, which is
 * the id the app itself labels; for Lite it resolves to `LITE_MANAGED_MODEL_ALIAS`; for Pro a
 * missing model resolves to the Pro managed alias.
 */
export function clientVisibleModel(requested: string, tier: PlanTier): string {
  if (tier === PLAN_FREE) {
    return requested === LEGACY_FREE_MANAGED_MODEL_ID ? LEGACY_FREE_MANAGED_MODEL_ID : FREE_MANAGED_MODEL_ID;
  }
  if (tier === PLAN_LITE) {
    return requested !== "" ? requested : LITE_MANAGED_MODEL_ALIAS;
  }
  if (tier === PLAN_ULTRA) {
    return requested === MANAGED_MODEL_ALIAS ? MANAGED_MODEL_ALIAS : ULTRA_MANAGED_MODEL_ALIAS;
  }
  return requested !== "" ? requested : MANAGED_MODEL_ALIAS;
}

export interface AuthorizedCaller {
  record: KeyRecord;
  quota: QuotaHeaderInput;
  mode: QuotaMode;
  tier: PlanTier;
  leaseId: string;
  /**
   * True when this device (or its address) is on the operator exemption list. An exempt caller is
   * authenticated exactly like any other — but the subscription's *limits* are not applied to it:
   * no allowance caps, no rate windows, no seat lease, and no counter is written for it. Revoked
   * and expired grants are still refused: a state is not a limit.
   */
  exempt: boolean;
  /** Monthly Sol/Astra spend, independent of the image and DeepSeek counters. */
  frontierMicroUsd?: number;
  /** Month-to-date managed image count from LicenceMeter (when DO-backed). */
  imageCount?: number;
}

/** Allowance shown for the operator master key: a real number, not a cap it can ever reach. */
const OPERATOR_QUOTA_TOKENS = 1_000_000_000;

/**
 * The caller for the operator master key.
 *
 * Synthesised per request: there is no KV lookup, no licence, and no meter. The record is never
 * written back, because `persistDetailedUsage` returns early for an exempt caller — a static
 * credential must not accumulate counters that some other device could later inherit.
 */
function operatorCaller(now: number): AuthorizedCaller {
  const record = newKeyRecord({
    keyId: "operator-master-key",
    packageName: "operator",
    productId: PRODUCT_ID_BUSINESS,
    obfuscatedAccountId: "operator",
    expiresAt: 0,
    status: STATUS.ACTIVE,
    playState: "",
    latestOrderId: "",
    deviceId: "operator-master-key",
    deviceLimit: 0,
    now,
  });
  return {
    record,
    quota: {
      usedTokens: 0,
      limitTokens: OPERATOR_QUOTA_TOKENS,
      periodId: periodIdFor(now),
      renewsAt: 0,
      unit: QUOTA_UNIT_TOKENS,
      mode: "normal",
      inputTokensUsed: 0,
      inputTokensLimit: OPERATOR_QUOTA_TOKENS,
      outputTokensUsed: 0,
      outputTokensLimit: OPERATOR_QUOTA_TOKENS,
    },
    mode: "normal",
    tier: tierForProductId(PRODUCT_ID_BUSINESS),
    leaseId: "",
    exempt: true,
  };
}

/**
 * Authenticates and authorizes one proxied request.
 *
 * Returns either the caller's key record with a fresh quota snapshot, or the `Response` to send
 * instead. The order matters: authenticate (401), then check the subscription (403), then check
 * the budget (429) — so a client can always tell which of the three is wrong.
 */export async function authorizeProxyRequest(input: {
  request: Request;
  env: Env;
  config: ProxyConfig;
  now: number;
  acquireLease?: boolean;
  promptHash?: string;
}): Promise<AuthorizedCaller | Response> {
  const { request, env, config, now } = input;
  const virtualKey = presentedKey(request);
  if (virtualKey === "") {
    return unauthorized("Missing subscription credential.");
  }

  // Operator master key: authenticates with no key record at all, so a stock client that has never
  // provisioned — and cannot be asked to provision again — still has a working credential.
  if (await matchesOperatorKey(env, virtualKey)) {
    return operatorCaller(now);
  }

  const record = await findKeyByVirtualKey(env.PRO_KV, virtualKey);
  if (record === null) {
    // Deliberately terse and identical for "wrong key" and "revoked key": the app's answer to 401
    // is to drop the key and re-provision, which is right in both cases.
    return unauthorized("Invalid or unknown virtual key.");
  }

  // A ban is resolved before the exemption and before any meter. It has to be: the app answers a
  // 401 by dropping the key and provisioning a new one, so revoking alone lets a banned device walk
  // straight back in. Answered with the same terse 401, so nothing reveals whether the key was
  // wrong, revoked, or banned.
  // `||`, not `!== ""`: a record written by `newKeyRecord` carries its device in `devices[0]` and
  // often has no top-level `deviceId` at all, and `undefined !== ""` is true — the old form passed
  // `undefined` into these lookups, which silently matches neither list.
  const recordDeviceId = record.deviceId || record.devices[0]?.deviceId;
  if (await isBlockedRequest(env, recordDeviceId, clientIp(input.request))) {
    return unauthorized("Invalid or unknown virtual key.");
  }

  // Operator exemption: the owner's own devices, and the networks they test from. Resolved once,
  // before any limit is consulted, so every branch below reads the same answer.
  const exempt = await isExemptRequest(env, recordDeviceId, clientIp(input.request));

  if (record.licenceId && hasLiveLicenceMeter(env)) {
    const outcome = await callLicenceMeter<AuthorizeMeterOutcome>(
      env.LICENCE_METER,
      record.licenceId,
      "authorizeRequest",
      {
        keyId: record.keyId,
        deviceId: record.deviceId,
        now,
        // An exempt device holds no stream lease: its concurrency ceiling does not apply.
        acquireLease: exempt ? false : (input.acquireLease ?? true),
        promptHash: input.promptHash,
      },
    );
    const frontierMicroUsd = outcome.usage.frontierMicroUsd ?? Math.max(0,
      outcome.usage.usedMicroUsd - outcome.usage.imageCount * DEFAULT_IMAGE_COST_MICRO_USD);
    const tier = outcome.usage.tier ?? tierForProductId(outcome.state.plan || record.productId);
    const quota: QuotaHeaderInput = {
      usedTokens: outcome.usage.usedPpm,
      limitTokens: outcome.usage.limitPpm,
      periodId: outcome.usage.periodId,
      renewsAt: outcome.usage.renewsAt,
      unit: QUOTA_UNIT_PPM,
      mode: outcome.usage.mode,
      inputTokensUsed: outcome.usage.inputTokens,
      inputTokensLimit: outcome.usage.monthlyInputTokenLimit,
      outputTokensUsed: outcome.usage.outputTokens,
      outputTokensLimit: outcome.usage.monthlyOutputTokenLimit,
    };

    if (!outcome.allowed) {
      if (outcome.httpStatus === 403) {
        if (!exempt && tier === PLAN_FREE && outcome.reason === "expired") {
          await recordFunnelEventOnce(
            env,
            "trial_cap_hit",
            record.meterId ?? record.licenceId ?? record.keyId,
            now,
          );
        }
        const denial = outcome.reason === "revoked" ? DENIAL.REVOKED : DENIAL.EXPIRED;
        return subscriptionInactiveResponse(denial, outcome.message, quotaHeaders(quota));
      }
      if (!exempt) {
        if (outcome.reason === "rate_limited") {
          return rateLimitedResponse(quota, outcome.retryAfterSeconds ?? 15, outcome.message);
        }
        if (tier === PLAN_FREE && outcome.reason === "quota_exceeded") {
          await recordFunnelEventOnce(
            env,
            "trial_cap_hit",
            record.meterId ?? record.licenceId ?? record.keyId,
            now,
          );
        }
        return quotaExceededResponse(quota, {}, outcome.message, outcome.reason);
      }
      // Exempt device that would otherwise have been stopped by a cap, window or seat limit: serve
      // it in normal mode with no lease. The header snapshot above keeps the metered numbers, so
      // the client still renders a quota bar rather than a blank.
      return {
        record,
        quota,
        mode: "normal",
        tier,
        leaseId: "",
        exempt,
        frontierMicroUsd,
        imageCount: outcome.usage.imageCount,
      };
    }

    return {
      record,
      quota,
      mode: outcome.mode,
      tier,
      leaseId: outcome.leaseId,
      exempt,
      frontierMicroUsd,
      imageCount: outcome.usage.imageCount,
    };
  }

  const tier = tierForProductId(record.productId);
  // Free keys meter under a stable device id, not the rotating key id: a reinstall must not reset
  // the device's month. Pro keys have no `meterId`, so this is their key id, exactly as before.
  const meterId = record.meterId ?? record.keyId;
  const tierUsage = await readTierUsage(env.PRO_KV, meterId, now);
  const rawQuota = await readQuota(env.PRO_KV, meterId, tokenLimitFor(record.productId, config), now);
  // Permanent-Free (Free tier, periods from 2027-01): the limits below are the thinking-degrade
  // token thresholds, never a hard stop — identical to the LicenceMeter DO summary, whose
  // The separate monthly cost limit still applies.
  // Earlier periods resolve to the legacy hard caps and `normal` mode, unchanged.
  const caps = effectiveTierCapsFor(tierUsage, record.productId, rawQuota.periodId);
  const outputLimit = caps.outputLimit;
  const inputLimit = caps.inputLimit;
  const quota: QuotaHeaderInput = {
    // The app's meter shows the *output* allowance — the number the plan advertises (200,000 Free
    // pre-2027-01, 1,500,000 Pro; post-grace Free reports its 500,000 thinking threshold).
    // The month's input cost control is enforced below and exposed in dedicated headers.
    usedTokens: tierUsage.outputTokens,
    limitTokens: outputLimit,
    periodId: rawQuota.periodId,
    renewsAt: rawQuota.renewsAt,
    unit: record.quotaUnit ?? QUOTA_UNIT_TOKENS,
    mode: caps.mode,
    inputTokensUsed: tierUsage.inputTokens,
    inputTokensLimit: inputLimit,
    outputTokensUsed: tierUsage.outputTokens,
    outputTokensLimit: outputLimit,
  };

  if (!isGrantActiveForTier(record.status, record.expiresAt, now, record.productId)) {
    const reason = record.status === "revoked" ? DENIAL.REVOKED : DENIAL.EXPIRED;
    if (!exempt && tier === PLAN_FREE && reason === DENIAL.EXPIRED && !caps.permanentFree) {
      await recordFunnelEventOnce(env, "trial_cap_hit", meterId, now);
    }
    const message =
      tier === PLAN_FREE && reason === DENIAL.EXPIRED && !caps.permanentFree
        ? "Your 7-day Gestu Free trial has ended. Upgrade to Gestu Pro, use an on-device model, or add your own API key in Settings."
        : `This ${tierLabel(tier)} subscription is ${record.status}. Renew it in Google Play, or add your own API key in Settings.`;
    return subscriptionInactiveResponse(reason, message, quotaHeaders(quota));
  }

  // Belt-and-braces combined ceiling. The split caps below are the product promise; this catches a
  // counter that drifted and keeps `used` from ever exceeding what the two caps allow together.
  // An exempt device is not held to either: its counters are never written, so they stay at zero,
  // but the check is skipped explicitly. Permanent Free has a spend cap independent of thinking.
  if (!exempt && tier === PLAN_FREE && (tierUsage.freeMicroUsd ?? 0) >= DEFAULT_FREE_MONTHLY_CAP_MICRO_USD) {
    return quotaExceededResponse(quota, {}, "Gestu Free monthly usage allowance reached. Resets on the 1st.", "quota_exceeded");
  }
  if (!exempt && !caps.permanentFree) {
    if (rawQuota.limitTokens > 0 && rawQuota.usedTokens >= rawQuota.limitTokens) {
      if (tier === PLAN_FREE) {
        await recordFunnelEventOnce(env, "trial_cap_hit", meterId, now);
      }
      return quotaExceededResponse(quota, {}, quotaExhaustedMessage(tier, quota, record.productId), "quota_exceeded");
    }

    const capCheck = checkTierTokenCaps(tierUsage, record.productId, rawQuota.periodId);
    if (!capCheck.allowed) {
      if (tier === PLAN_FREE) {
        await recordFunnelEventOnce(env, "trial_cap_hit", meterId, now);
      }
      return quotaExceededResponse(quota, {}, capCheck.message, "quota_exceeded");
    }
  }

  return { record, quota, mode: caps.mode, tier, leaseId: "", exempt, frontierMicroUsd: tierUsage.frontierMicroUsd };
}

/**
 * A user-facing exhaustion sentence that names the right allowance and numbers.
 *
 * It deliberately mentions both Pro caps when the output side is what remains displayed, because a
 * user who hit the 100,000,000-input cost control while their 1,500,000-output meter still shows
 * headroom would otherwise be looking at a contradiction.
 */
function quotaExhaustedMessage(
  tier: PlanTier,
  quota: QuotaHeaderInput,
  productId: string,
): string {
  const inputLimit = monthlyInputTokenLimitFor(productId);
  return (
    `${tierLabel(tier)} monthly allowance for ${quota.periodId} is used up ` +
    `(${quota.usedTokens} of ${quota.limitTokens} output tokens, ${inputLimit} input-token cap). ` +
    "The allowance resets on the 1st."
  );
}

async function releaseCallerLease(caller: AuthorizedCaller, env: Env): Promise<void> {
  if (caller.leaseId && caller.record.licenceId && hasLiveLicenceMeter(env)) {
    try {
      await callLicenceMeter(env.LICENCE_METER, caller.record.licenceId, "releaseLease", {
        leaseId: caller.leaseId,
      });
    } catch {
      // Lease will auto-expire after 60s.
    }
  }
}

function unauthorized(message: string): Response {
  return new Response(
    JSON.stringify({
      error: { message, type: "invalid_request_error", code: "invalid_api_key", param: null },
    }),
    {
      status: 401,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    },
  );
}

/** Header block for a proxied answer: the client's mirror plus any extra headers. */
function proxyHeaders(
  quota: AuthorizedCaller["quota"],
  extra: Record<string, string> = {},
): Record<string, string> {
  return { ...quotaHeaders(quota), ...extra };
}

/**
 * `POST /v1/chat/completions`.
 *
 * Never throws for an upstream problem: every upstream failure is mapped to a clean, stable
 * Gestu-branded error body. The provider's own error body, headers, name, URL and any credential it
 * mentions are dropped entirely — the client only ever sees `error.message`/`error.code` in the
 * vocabulary its own `Requests.kt` understands.
 *
 * The Free tier is additionally rate-limited per IP+device before any budget is spent, and refuses
 * with a `429` + `Retry-After` + the standard quota headers (the numbers unchanged, so the app does
 * not mistake an anti-abuse throttle for an exhausted allowance).
 */
export async function handleChatCompletions(
  request: Request,
  env: Env,
  config: ProxyConfig,
  now = Date.now(),
  ctx?: ExecutionContext,
): Promise<Response> {
  const caller = await authorizeProxyRequest({ request, env, config, now });
  if (caller instanceof Response) return caller;

  // PII-free Day-7 retention counter: fires at most once per opaque meter/licence when a returning
  // user makes a request 6+ days after first seen. Skips KV completely when FUNNEL_DB is unbound.
  if (!caller.exempt) {
    const firstSeenAt = caller.record.trialStartedAt ?? caller.record.devices[0]?.firstSeenAt ?? 0;
    if (firstSeenAt > 0 && now - firstSeenAt >= DAY7_ACTIVE_THRESHOLD_MS) {
      const dedupeId = caller.record.meterId ?? caller.record.licenceId ?? caller.record.keyId;
      await recordFunnelEventOnce(env, "day7_active", dedupeId, now);
    }
  }

  // Only the Free tier has a request-rate throttle. Pro is deliberately unthrottled per minute:
  // what bounds a Pro account is the LicenceMeter spend cap and the monthly token allowance, and
  // both are charged per request, so a burst can exhaust an allowance sooner but cannot exceed it.
  // A per-minute ceiling on top of that shaped traffic without changing the worst case — it only
  // made a paying customer wait.
  if (!caller.exempt && caller.tier === PLAN_FREE) {
    const identity = await freeLimiterIdentity(
      request,
      caller.record.deviceId ?? caller.record.devices[0]?.deviceId ?? caller.record.keyId,
    );
    const ipIdentity = await freeIpLimiterIdentity(request);
    const limit = await checkFreeChatRateLimit(env, identity, now, ipIdentity);
    if (!limit.allowed) {
      await releaseCallerLease(caller, env);
      console.warn(`proxy: free route rate limited for ${shortId(caller.record.keyId)} (${limit.scope})`);
      return rateLimitedResponse(caller.quota, limit.retryAfterSeconds);
    }
  }

  const background = request.headers.get(BACKGROUND_REQUEST_HEADER) === "1";
  let target = upstreamTargetFor(caller.tier, env, config, caller.frontierMicroUsd ?? 0, {
    background,
    trialStartedAt: caller.record.trialStartedAt,
    now,
  });
  const ultraUnavailable = caller.tier === PLAN_ULTRA &&
    (!config.ultraUpstreamModelId || !target.modelId || !target.apiKey || !/^https:\/\/[a-z0-9.-]+\.azure\.com\/openai\/v1$/i.test(target.baseUrl));
  if (ultraUnavailable || (!upstreamKeyConfigured(caller.tier, env) && target.apiKey === "")) {
    await releaseCallerLease(caller, env);
    console.error(
      `proxy: ${caller.tier} upstream is not configured — refusing to forward (fail closed)`,
    );
    return new Response(
      JSON.stringify({
        error: {
          message:
            caller.tier === PLAN_FREE
              ? "The Gestu Free managed route is not configured. Add your own API key in Settings meanwhile."
              : "The managed proxy is not configured. Use your own API key in Settings meanwhile.",
          type: "gestu_server_error",
          code: "server_misconfigured",
          param: null,
        },
      }),
      { status: 503, headers: proxyHeaders(caller.quota, { "content-type": "application/json" }) },
    );
  }

  const rawBody = await request.text();
  const requestBytes = new TextEncoder().encode(rawBody).byteLength;
  if (requestBytes > MAX_REQUEST_BODY_BYTES) {
    await releaseCallerLease(caller, env);
    return new Response(
      JSON.stringify({
        error: {
          message: `Request body exceeds maximum size of ${MAX_REQUEST_BODY_BYTES} bytes.`,
          type: "invalid_request_error",
          code: "request_too_large",
          param: null,
        },
      }),
      { status: 413, headers: proxyHeaders(caller.quota, { "content-type": "application/json" }) },
    );
  }

  let parsedBody: ChatCompletionRequest;
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    parsedBody = parsed as ChatCompletionRequest;
  } catch {
    await releaseCallerLease(caller, env);
    return new Response(
      JSON.stringify({
        error: { message: "Request body must be a JSON object.", type: "invalid_request_error", code: null },
      }),
      { status: 400, headers: proxyHeaders(caller.quota, { "content-type": "application/json" }) },
    );
  }

  const requestedModel = typeof parsedBody.model === "string" ? parsedBody.model : "";
  if (requestedModel !== "" && !isAllowedModel(requestedModel, config, caller.tier)) {
    await releaseCallerLease(caller, env);
    return new Response(
      JSON.stringify({
        error: {
          message: `Model '${requestedModel}' is not available on the managed route.`,
          type: "invalid_request_error",
          code: "model_not_found",
          param: "model",
        },
      }),
      { status: 404, headers: proxyHeaders(caller.quota, { "content-type": "application/json" }) },
    );
  }

  if (caller.tier === PLAN_FREE) {
    // Global Free circuit breaker: once all Free traffic has spent the daily cap, Free answers
    // "busy, try later" until midnight UTC. Pro is never affected.
    if (!caller.exempt && (await isFreeGlobalCapReached(env, now))) {
      await releaseCallerLease(caller, env);
      console.warn("proxy: free route paused, global daily spend cap reached");
      return new Response(
        JSON.stringify({
          error: {
            message:
              "Gestu Free is busy right now. Please try again later, or use your own API key or an on-device model meanwhile.",
            type: "gestu_server_busy",
            code: "free_capacity_reached",
            param: null,
          },
        }),
        {
          status: 503,
          headers: proxyHeaders(caller.quota, {
            "content-type": "application/json",
            "retry-after": String(secondsUntilUtcMidnight(now)),
          }),
        },
      );
    }
    // Tool loops are rate-limited apart from ordinary chat: every tool round is a paid request.
    if (!caller.exempt && isToolContinuation(parsedBody.messages)) {
      const toolIdentity = await freeLimiterIdentity(
        request,
        caller.record.deviceId ?? caller.record.devices[0]?.deviceId ?? caller.record.keyId,
      );
      const toolLimit = await consumeFreeRateLimit({
        env,
        scope: "free-tool-minute",
        identity: toolIdentity,
        max: FREE_TOOL_CALLS_PER_MINUTE,
        windowMs: FREE_CHAT_RATE_WINDOW_MS,
        now,
        useBinding: false,
      });
      if (!toolLimit.allowed) {
        await releaseCallerLease(caller, env);
        return rateLimitedResponse(
          caller.quota,
          toolLimit.retryAfterSeconds,
          "Too many tool calls this minute on Gestu Free. Please wait a moment.",
        );
      }
    }
  }
  // Per-turn tool-call budget (Free 6, Pro 60): at the cap the model must answer in text.
  if (enforceToolCallsPerTurn(parsedBody, caller.tier)) {
    console.info(`proxy: tool-call budget reached for ${shortId(caller.record.keyId)} (${caller.tier}); tools disabled for this request`);
  }

  const estimatedInputTokens = Math.ceil(requestBytes / 4);
  // The prompt is readable now, so let its size and purpose decide the Pro model too.
  target = upstreamTargetFor(caller.tier, env, config, caller.frontierMicroUsd ?? 0, {
    estimatedInputTokens,
    background,
    trialStartedAt: caller.record.trialStartedAt,
    now,
  });
  const maxInputTokens = maxInputTokensFor(caller.tier);
  if (estimatedInputTokens > maxInputTokens) {
    await releaseCallerLease(caller, env);
    return new Response(
      JSON.stringify({
        error: {
          code: "request_budget_exceeded",
          message: `Estimated input tokens (${estimatedInputTokens}) exceed the ${tierLabel(caller.tier)} limit of ${maxInputTokens} input tokens per request.`,
          type: "invalid_request_error",
          param: "messages",
        },
      }),
      { status: 413, headers: proxyHeaders(caller.quota, { "content-type": "application/json" }) },
    );
  }

  // Clamp BEFORE the pre-flight estimate, with the same number `rewriteUpstreamBody` will write
  // outbound. A hostile `max_tokens: 10_000_000` therefore cannot fail this check while the
  // clamped body would pass it, and cannot slip past the clamp either.
  const completionCap = requestCompletionCapFor(caller.tier, caller.mode);
  const requestedOutputTokens = requestedCompletionBudget(parsedBody);
  const maxRequestTokens = maxRequestTokensFor(caller.tier);
  const availableContextOutput = Math.max(0, maxRequestTokens - estimatedInputTokens);
  if (
    caller.tier !== PLAN_FREE &&
    requestedOutputTokens > 0 &&
    estimatedInputTokens + Math.min(requestedOutputTokens, completionCap) > maxRequestTokens &&
    availableContextOutput > 0
  ) {
    // Clamp requested output to fit within the 1M total context window on Pro.
    const clampedToWindow = Math.min(completionCap, availableContextOutput);
    if (typeof parsedBody.max_tokens === "number") parsedBody.max_tokens = clampedToWindow;
    if (typeof parsedBody.max_completion_tokens === "number") parsedBody.max_completion_tokens = clampedToWindow;
  }
  const effectiveOutputTokens =
    requestedOutputTokens > 0
      ? Math.min(
          typeof parsedBody.max_tokens === "number"
            ? parsedBody.max_tokens
            : requestedOutputTokens,
          completionCap,
        )
      : 0;
  if (estimatedInputTokens + effectiveOutputTokens > maxRequestTokens) {
    await releaseCallerLease(caller, env);
    return new Response(
      JSON.stringify({
        error: {
          code: "request_budget_exceeded",
          message: `Estimated request tokens (${estimatedInputTokens + effectiveOutputTokens}) exceed the ${tierLabel(caller.tier)} per-request budget of ${maxRequestTokens} tokens.`,
          type: "invalid_request_error",
          param: "max_tokens",
        },
      }),
      { status: 400, headers: proxyHeaders(caller.quota, { "content-type": "application/json" }) },
    );
  }

  // Ensure model-less Pro requests carry the selected deployment for metering.
  if (caller.tier === PLAN_PRO && !requestedModel) parsedBody.model = MANAGED_MODEL_ALIAS;
  const { body, upstreamModel } = rewriteUpstreamBody(parsedBody, config, {
    mode: caller.mode,
    tier: caller.tier,
    ...(target.isProOverflow || target.isUltraMidOverflow || target.isFreeTaste
      ? { overrideModelId: target.modelId, overrideBaseUrl: target.baseUrl }
      : {}),
  });
  const streamRequested = parsedBody.stream === true;
  const acceptHeader = streamRequested ? "text/event-stream" : "application/json";
  const visibleModel = clientVisibleModel(requestedModel, caller.tier);

  let upstream: Response | null = null;
  let activeUpstreamModel = upstreamModel;

  // Paid chat fallback: when the flagship model is busy or down, the everyday model answers at once
  // instead of the user waiting out a rate limit.
  const proEveryday = (caller.tier === PLAN_PRO || caller.tier === PLAN_ULTRA) && !target.isProOverflow
    ? proOverflowTarget(env, config, caller.tier) : null;

  try {
    upstream =
      proEveryday !== null
        ? await postChatCompletions(target, body, acceptHeader)
        : await postChatCompletionsWithRateLimitRetry(target, body, acceptHeader, caller.tier);
  } catch (error) {
    console.error(
      `proxy: ${caller.tier} upstream fetch failed (${error instanceof Error ? error.name : "unknown"})`,
    );
  }

  if (proEveryday !== null && (upstream === null || upstream.status === 429 || upstream.status >= 500)) {
    console.warn(`proxy: ${caller.tier} flagship unavailable (${upstream?.status ?? "no answer"}); using the everyday model`);
    await upstream?.body?.cancel();
    upstream = null;
    const everyday = rewriteUpstreamBody(parsedBody, config, {
      mode: caller.mode,
      tier: caller.tier,
      overrideModelId: proEveryday.modelId,
      overrideBaseUrl: proEveryday.baseUrl,
    });
    target = proEveryday;
    activeUpstreamModel = everyday.upstreamModel;
    try {
      upstream = await postChatCompletionsWithRateLimitRetry(proEveryday, everyday.body, acceptHeader, caller.tier);
    } catch (error) {
      console.error(
        `proxy: ${caller.tier} everyday upstream fetch failed (${error instanceof Error ? error.name : "unknown"})`,
      );
    }
  }

  // Some OpenAI-compatible providers reject `stream_options`. The Free upstream is the one we
  // cannot assume: retry once without it rather than fail a valid turn. Metering falls back to the
  // byte-count estimate for that stream (already the documented behaviour for a stream with no
  // usage chunk).
  if (
    upstream !== null &&
    upstream.status === 400 &&
    caller.tier === PLAN_FREE &&
    streamRequested &&
    target.streamOptionsSupported
  ) {
    console.warn("proxy: free upstream rejected the request with stream_options; retrying without it");
    const retryBody: ChatCompletionRequest = { ...body };
    delete retryBody["stream_options"];
    try {
      upstream = await postChatCompletions(target, retryBody, acceptHeader);
    } catch (error) {
      console.error(
        `proxy: free upstream retry failed (${error instanceof Error ? error.name : "unknown"})`,
      );
    }
  }

  // Optional secondary managed-host failover for the Pro route only. The fallback must never target
  // the default upstream (that would be a silent second provider), and it is configuration the
  // operator owns, not a residency promise.
  const canTryFallbackUpstream =
    caller.tier !== PLAN_ULTRA &&
    caller.tier !== PLAN_FREE &&
    config.upstreamFallbackBaseUrl !== undefined &&
    config.upstreamFallbackBaseUrl !== "" &&
    !config.upstreamFallbackBaseUrl.includes("api.deepseek.com") &&
    (upstream === null || upstream.status === 502 || upstream.status === 503 || upstream.status === 504);

  if (canTryFallbackUpstream) {
    const fallbackModel = config.upstreamFallbackModelId || config.proUpstreamModelId;
    const rewrittenFallback = rewriteUpstreamBody(parsedBody, config, {
      mode: caller.mode,
      tier: caller.tier,
      overrideModelId: fallbackModel,
    });
    try {
      upstream = await fetch(`${config.upstreamFallbackBaseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${readUpstreamFallbackApiKey(env)}`,
          "content-type": "application/json",
          accept: acceptHeader,
        },
        body: JSON.stringify(rewrittenFallback.body),
      });
      activeUpstreamModel = rewrittenFallback.upstreamModel;
    } catch (fallbackErr) {
      console.error(
        `proxy: fallback upstream fetch failed (${fallbackErr instanceof Error ? fallbackErr.name : "unknown"})`,
      );
    }
  }

  if (upstream === null) {
    await releaseCallerLease(caller, env);
    return new Response(
      JSON.stringify({
        error: {
          message: "Could not reach the managed model service.",
          type: "gestu_upstream_unreachable",
          code: "upstream_unreachable",
          param: null,
        },
      }),
      { status: 502, headers: proxyHeaders(caller.quota, { "content-type": "application/json" }) },
    );
  }

  if (!upstream.ok) {
    await releaseCallerLease(caller, env);
    // Operator log only: the provider's own error code and message, so a 400 can be diagnosed
    // from the Worker log. Nothing here reaches the client, and no request content is logged.
    console.warn(`proxy: ${caller.tier} upstream ${upstream.status}: ${await upstreamErrorSummary(upstream)}`);
    return sanitizedUpstreamFailure(upstream.status, caller);
  }

  const withProRoute = (response: Response): Response => {
    if (caller.tier === PLAN_PRO || caller.tier === PLAN_ULTRA) {
      response.headers.set(PRO_ROUTE_HEADER, target.isProOverflow === true ? "everyday" : "flagship");
    }
    return response;
  };

  const isStream = upstream.headers.get("content-type")?.includes("text/event-stream") === true;
  if (isStream) {
    return withProRoute(await streamedCompletion({
      upstream,
      caller,
      env,
      config,
      upstreamModel: activeUpstreamModel,
      upstreamBaseUrl: target.baseUrl,
      visibleModel,
      requestBytes,
      now,
      ctx,
    }));
  }
  return withProRoute(await bufferedCompletion({
    upstream,
    caller,
    env,
    config,
    upstreamModel: activeUpstreamModel,
    upstreamBaseUrl: target.baseUrl,
    visibleModel,
    requestBytes,
    now,
  }));
}

/** How many times a provider rate limit (429) is retried before the client sees "busy". */
export const UPSTREAM_RATE_LIMIT_RETRIES = 2;
/** Wait used when the provider's 429 names no delay. */
export const UPSTREAM_RATE_LIMIT_DEFAULT_WAIT_MS = 1_500;
/** Longest single wait honoured, so a long `Retry-After` fails fast instead of holding the request. */
export const UPSTREAM_RATE_LIMIT_MAX_WAIT_MS = 6_000;

/**
 * How long to wait before retrying a provider 429: `retry-after-ms`, else `retry-after` (seconds),
 * else the default, clamped to `[0, UPSTREAM_RATE_LIMIT_MAX_WAIT_MS]`. Returns `null` when the
 * provider asks for longer than the cap, so the caller gives up rather than retrying too early.
 */
export function upstreamRetryDelayMs(response: Response): number | null {
  const ms = Number.parseFloat(response.headers.get("retry-after-ms") ?? "");
  const seconds = Number.parseFloat(response.headers.get("retry-after") ?? "");
  const wanted = Number.isFinite(ms)
    ? ms
    : Number.isFinite(seconds)
      ? seconds * 1_000
      : UPSTREAM_RATE_LIMIT_DEFAULT_WAIT_MS;
  if (wanted > UPSTREAM_RATE_LIMIT_MAX_WAIT_MS) return null;
  return Math.max(0, Math.ceil(wanted));
}

/**
 * Posts a chat-completions body and, when the provider answers with a rate limit (429), waits the
 * delay it names and tries again, up to `UPSTREAM_RATE_LIMIT_RETRIES` times. Azure enforces its
 * tokens-per-minute limit over short windows, so a burst (an agent's tool loop) is usually admitted
 * a second or two later; retrying here keeps that burst from surfacing as "busy". Any other status
 * is returned as-is on the first answer.
 */
async function postChatCompletionsWithRateLimitRetry(
  target: UpstreamTarget,
  body: ChatCompletionRequest,
  acceptHeader: string,
  tier: PlanTier,
): Promise<Response> {
  let response = await postChatCompletions(target, body, acceptHeader);
  for (let attempt = 1; attempt <= UPSTREAM_RATE_LIMIT_RETRIES && response.status === 429; attempt++) {
    const waitMs = upstreamRetryDelayMs(response);
    if (waitMs === null) break;
    console.warn(`proxy: ${tier} upstream 429, retry ${attempt}/${UPSTREAM_RATE_LIMIT_RETRIES} in ${waitMs}ms`);
    await response.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    response = await postChatCompletions(target, body, acceptHeader);
  }
  return response;
}

/** POSTs one chat-completions body to a managed upstream with that upstream's own credential. */
async function postChatCompletions(
  target: UpstreamTarget,
  body: ChatCompletionRequest,
  acceptHeader: string,
): Promise<Response> {
  const effectiveModel = typeof body.model === "string" && body.model !== "" ? body.model : target.modelId;
  if (!target.isProOverflow && (target.tier === PLAN_ULTRA || requiresResponsesApi(effectiveModel))) {
    const responsesBody = chatCompletionsToResponsesRequest(body);
    const upstream = await fetch(`${target.baseUrl}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${target.apiKey}`,
        "content-type": "application/json",
        accept: acceptHeader,
      },
      body: JSON.stringify(responsesBody),
    });
    if (!upstream.ok) return upstream;

    const isStream = upstream.headers.get("content-type")?.includes("text/event-stream") === true;
    if (isStream && upstream.body) {
      const translated = upstream.body.pipeThrough(
        createResponsesToChatCompletionsStream(effectiveModel),
      );
      return new Response(translated, {
        status: upstream.status,
        headers: upstream.headers,
      });
    }
    const rawJson = (await upstream.json()) as Record<string, unknown>;
    if (target.tier === PLAN_ULTRA) {
      // Record only routing metadata. The public response keeps the managed alias.
      const effort = (rawJson.reasoning as { effort?: unknown } | null)?.effort;
      console.info(JSON.stringify({
        evt: "ultra.route",
        deployment: responsesBody.model,
        sentEffort: responsesBody.reasoning?.effort,
        returnedModel: typeof rawJson.model === "string" ? rawJson.model : null,
        returnedEffort: typeof effort === "string" ? effort : null,
      }));
    }
    const converted = responsesJsonToChatCompletion(rawJson, effectiveModel);
    return new Response(JSON.stringify(converted), {
      status: upstream.status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  return fetch(`${target.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${target.apiKey}`,
      "content-type": "application/json",
      accept: acceptHeader,
    },
    body: JSON.stringify(body),
  });
}

/**
 * The provider's error `code` and `message` from a failed upstream response, trimmed for the log.
 *
 * Reads only the documented error envelope (`{error: {code, message, param}}`), never the request,
 * and caps the length so an unexpected body cannot flood the log. Returns a placeholder when the
 * body is not that shape.
 */
export async function upstreamErrorSummary(response: Response): Promise<string> {
  try {
    const text = await response.clone().text();
    const parsed = JSON.parse(text) as { error?: { code?: unknown; message?: unknown; param?: unknown } };
    const err = parsed.error ?? {};
    const parts = [err.code, err.param, err.message].filter((v) => typeof v === "string" && v !== "");
    return parts.length > 0 ? parts.join(" | ").slice(0, 300) : "(no error envelope)";
  } catch {
    return "(unreadable error body)";
  }
}

/**
 * Maps any upstream failure to a clean Gestu-branded answer.
 *
 * The upstream body is **never** forwarded: provider error payloads contain provider names, doc
 * URLs, request ids and sometimes fragments of auth diagnostics, and none of that belongs in front
 * of a customer — nor does it help debugging, because the operator reads the Worker log. The mapped
 * status keeps the client's existing retry/final semantics:
 *
 *  * `400`-class → `400` (the request itself is wrong; retrying unchanged will not help);
 *  * provider auth/balance/route/rate-limit failures → `503 upstream_unavailable`, which the app
 *    treats as transient and retries — this is an operator problem, not the user's;
 *  * anything else → `502 upstream_unreachable`/`upstream_unavailable`, also retryable.
 *
 * No branch names the provider, its host, its key, or echoes its message.
 */
export function sanitizedUpstreamFailure(upstreamStatus: number, caller: AuthorizedCaller): Response {
  const headers = proxyHeaders(caller.quota);
  if (upstreamStatus === 400 || upstreamStatus === 413 || upstreamStatus === 422) {
    console.warn(`proxy: upstream rejected the request (status 400-class)`);
    return jsonProxyError(
      400,
      "invalid_request_error",
      "invalid_request_error",
      "The model rejected this request. Check the model and parameters and try again.",
      headers,
    );
  }
  if (upstreamStatus === 401 || upstreamStatus === 403 || upstreamStatus === 402 || upstreamStatus === 404) {
    console.error(
      `CRITICAL: managed upstream credential/route/balance failure (status ${upstreamStatus}) — check the Worker secret and upstream configuration`,
    );
    return jsonProxyError(
      503,
      "gestu_upstream_unavailable",
      "upstream_unavailable",
      "The managed model service is temporarily unavailable. Please try again shortly.",
      headers,
    );
  }
  if (upstreamStatus === 429) {
    console.warn("proxy: upstream rate limited the Worker");
    return jsonProxyError(
      503,
      "gestu_upstream_unavailable",
      "upstream_unavailable",
      "The managed model is busy right now. Please try again shortly.",
      headers,
    );
  }
  console.error(`proxy: upstream failure (status ${upstreamStatus})`);
  return jsonProxyError(
    502,
    "gestu_upstream_unreachable",
    "upstream_unreachable",
    "Could not reach the managed model service. Please try again shortly.",
    headers,
  );
}

/** Builds an OpenAI-shaped proxy error without touching an upstream response. */
function jsonProxyError(
  status: number,
  type: string,
  code: string,
  message: string,
  headers: Record<string, string>,
  param: string | null = null,
): Response {
  return new Response(JSON.stringify({ error: { message, type, code, param } }), {
    status,
    headers: { ...headers, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function persistDetailedUsage(input: {
  caller: AuthorizedCaller;
  env: Env;
  config: ProxyConfig;
  detailed: DetailedUsage;
  now: number;
  upstreamModel?: string;
  upstreamBaseUrl?: string;
}): Promise<void> {
  const { caller, env, config, detailed, now } = input;
  const totalTokens = detailed.promptTokens + detailed.completionTokens;

  // Emitted before any branch: the Pro path returns early (its exact counters live in the
  // Durable Object), and telemetry must cover both tiers or the report has a hole in it.
  reportUsageTelemetry(env, caller, detailed, now, input.upstreamModel);

  // An exempt device is never metered: no allowance is consumed, no spend is accumulated against
  // the licence meter, and no counter can drift toward a cap that does not apply to it. Telemetry
  // above still records the request, so usage stays visible in the operator report.
  if (caller.exempt) return;

  const isFreeTaste =
    caller.tier === PLAN_FREE &&
    !!input.upstreamModel &&
    input.upstreamModel !== config.freeUpstreamModelId &&
    (input.upstreamModel === config.proUpstreamModelId || input.upstreamModel === config.ultraUpstreamModelId);
  const frontier =
    isFreeTaste ||
    ((caller.tier === PLAN_PRO || caller.tier === PLAN_ULTRA) &&
      !!input.upstreamModel &&
      input.upstreamModel !== config.proOverflowUpstreamModelId &&
      (input.upstreamModel === config.proUpstreamModelId ||
        input.upstreamModel === config.ultraUpstreamModelId ||
        (!!config.ultraMidOverflowModelId && input.upstreamModel === config.ultraMidOverflowModelId)));
  const licenceBacked = caller.record.licenceId && hasLiveLicenceMeter(env);
  let frontierMicroUsd = 0;
  let freeMicroUsd = 0;
  if (licenceBacked || frontier || caller.tier === PLAN_FREE) {
    const useEverydayUpstream = caller.tier === PLAN_FREE || caller.tier === PLAN_LITE;
    const upstreamBase =
      input.upstreamBaseUrl ??
      (useEverydayUpstream ? config.freeUpstreamBaseUrl : config.proUpstreamBaseUrl);
    let upstreamHost: string | undefined;
    try {
      upstreamHost = new URL(upstreamBase).hostname.toLowerCase();
    } catch {
      upstreamHost = undefined;
    }
    const costMicroUsd = calculateCostMicroUsd({
      usage: detailed,
      model:
        input.upstreamModel ??
        (useEverydayUpstream ? config.freeUpstreamModelId : config.proUpstreamModelId),
      upstreamHost,
      priceTable: config.priceTable ?? DEFAULT_PRICE_TABLE,
      now,
    });
    frontierMicroUsd = frontier ? costMicroUsd : 0;
    if (caller.record.licenceId && licenceBacked) {
      await callLicenceMeter(env.LICENCE_METER, caller.record.licenceId, "recordSpend", {
        frontierMicroUsd,
        periodId: periodIdFor(now),
        costMicroUsd,
        tokens: totalTokens,
        inputTokens: detailed.promptTokens,
        outputTokens: detailed.completionTokens,
        leaseId: caller.leaseId,
        now,
      });
      if (caller.tier !== PLAN_FREE) {
        return;
      }
    }
    if (caller.tier === PLAN_FREE) {
      // Bonus flagship taste spend is tracked in `frontierMicroUsd` and does not consume Free's
      // $1/mo everyday budget, though it still counts toward the global daily emergency cap.
      freeMicroUsd = isFreeTaste ? 0 : costMicroUsd;
      await recordFreeGlobalSpend(env, costMicroUsd, now);
    }
  }

  if (totalTokens > 0) {
    // One record, one KV write. `recordTierUsage` now carries the combined total as well as the
    // split, so `recordUsage` no longer writes a second key for the same request. The meter id,
    // not the key id: a Free key rotates its secret on reinstall but the device's monthly
    // allowance must survive that rotation.
    const meterId = caller.record.meterId ?? caller.record.keyId;
    await recordTierUsage(env.PRO_KV, meterId, detailed.promptTokens, detailed.completionTokens, now, frontierMicroUsd, freeMicroUsd);
  }
}

/**
 * Emits per-request usage to the two *lossy* channels: a structured log line and, when the
 * binding exists, an Analytics Engine data point.
 *
 * Deliberately separate from the counters above. Those are exact and are what a quota decision
 * reads; these exist to answer "who called what, and when" — a forensic question, not a billing
 * one. Workers Logs only retains a sample (`head_sampling_rate` in `wrangler.toml`), so a report
 * built from these numbers will always undercount. Use `/admin/usage` for anything that must
 * reconcile.
 *
 * Both writes are wrapped: a telemetry failure must never fail a completion that has already been
 * paid for upstream, and `writeDataPoint` is fire-and-forget by contract.
 *
 * The log line carries `shortId(meterId)`, never the virtual key — the same rule the existing
 * warn paths follow, so a log dump cannot be replayed as a credential.
 */
function reportUsageTelemetry(
  env: Env,
  caller: AuthorizedCaller,
  detailed: DetailedUsage,
  now: number,
  model?: string,
): void {
  const meterId = caller.record.meterId ?? caller.record.keyId;
  const total = detailed.promptTokens + detailed.completionTokens;

  try {
    console.log(
      JSON.stringify({
        evt: "chat.usage",
        model,
        at: new Date(now).toISOString(),
        meter: shortId(meterId),
        tier: caller.tier,
        product: caller.record.productId ?? "",
        prompt: detailed.promptTokens,
        completion: detailed.completionTokens,
        cacheHit: detailed.cacheHitTokens,
        cacheMiss: detailed.cacheMissTokens,
        total,
        exempt: Boolean(caller.exempt),
      }),
    );
  } catch {
    // A logger that throws is not a reason to fail a metered request.
  }

  const analytics = env.USAGE_ANALYTICS;
  if (analytics === undefined) return;
  try {
    analytics.writeDataPoint({
      // One index (max 96 bytes): Analytics Engine samples on it, so per-meter rows stay attributable.
      indexes: [meterId.slice(0, 96)],
      blobs: [
        caller.tier,
        caller.record.productId ?? "",
        caller.record.licenceId ?? "",
        meterId,
        caller.exempt ? "exempt" : "standard",
        model ?? "",
      ],
      doubles: [
        detailed.promptTokens,
        detailed.completionTokens,
        total,
        now,
        detailed.cacheHitTokens,
        detailed.cacheMissTokens,
        detailed.cacheWriteTokens ?? 0,
        detailed.cacheWrite12hTokens ?? 0,
      ],
    });
  } catch {
    // Same rule: telemetry is best-effort.
  }
}

async function bufferedCompletion(input: {
  upstream: Response;
  caller: AuthorizedCaller;
  env: Env;
  config: ProxyConfig;
  upstreamModel: string;
  upstreamBaseUrl?: string;
  visibleModel: string;
  requestBytes: number;
  now: number;
}): Promise<Response> {
  const { upstream, caller, env, config, upstreamModel, upstreamBaseUrl, visibleModel, requestBytes, now } = input;
  const text = await upstream.text();

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    console.warn("proxy: upstream 200 body was not JSON; forwarding without metering");
  }

  // A 200 carrying an error envelope is an upstream failure, not an answer. Forwarding it would put
  // the provider's wording in front of the customer; treat it as the retryable outage it is.
  if (
    parsed !== null &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    "error" in (parsed as Record<string, unknown>)
  ) {
    await releaseCallerLease(caller, env);
    console.error("proxy: upstream returned HTTP 200 with an error body — masking as 502 upstream_unreachable");
    return jsonProxyError(
      502,
      "gestu_upstream_unreachable",
      "upstream_unreachable",
      "Could not reach the managed model service. Please try again shortly.",
      proxyHeaders(caller.quota),
    );
  }

  let detailed: DetailedUsage = {
    promptTokens: 0,
    completionTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
  };
  if (parsed !== null) detailed = detailedUsageFromJsonBody(parsed);

  if (detailed.promptTokens === 0 && detailed.completionTokens === 0 && text.length > 0) {
    detailed = estimateFallbackUsage(requestBytes, new TextEncoder().encode(text).byteLength);
  }

  await persistDetailedUsage({ caller, env, config, detailed, now, upstreamModel, upstreamBaseUrl });

  const headers = safeUpstreamHeaders(upstream);
  for (const [name, value] of Object.entries(proxyHeaders(caller.quota))) headers.set(name, value);
  // The client sees the model id it asked for, never the upstream's.
  // Pro/Ultra clients enforce reasoning echo on Chat Completions; ensure tool-calling turns on
  // everyday/overflow upstreams always carry non-blank reasoning_content.
  const ensureToolCallReasoning = caller.tier === PLAN_PRO || caller.tier === PLAN_ULTRA;
  const rewrittenBody = rewriteModelInJsonBody(text, upstreamModel, visibleModel);
  const responseBody = ensureToolCallReasoning
    ? ensureToolCallReasoningInJsonBody(rewrittenBody)
    : rewrittenBody;
  return new Response(responseBody, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

/**
 * Streams the answer through untouched while metering it.
 */
function streamedCompletion(input: {
  upstream: Response;
  caller: AuthorizedCaller;
  env: Env;
  config: ProxyConfig;
  upstreamModel: string;
  upstreamBaseUrl?: string;
  visibleModel: string;
  requestBytes: number;
  now: number;
  ctx?: ExecutionContext;
}): Response {
  const { upstream, caller, env, config, upstreamModel, upstreamBaseUrl, visibleModel, requestBytes, now, ctx } = input;
  if (upstream.body === null) {
    void releaseCallerLease(caller, env);
    console.error("proxy: upstream returned an event stream with no body");
    return new Response(null, { status: 502, headers: proxyHeaders(caller.quota) });
  }

  const ensureToolCallReasoning = caller.tier === PLAN_PRO || caller.tier === PLAN_ULTRA;
  const aliased = upstream.body.pipeThrough(
    createModelAliasRewriter(upstreamModel, visibleModel, { ensureToolCallReasoning }),
  );
  const [toClient, toInspector] = aliased.tee();

  // The meter branch is detached from the client response, so it is also detached from the
  // request's error handling. Catch here or a quota-write failure becomes an unhandled rejection in
  // the Workers runtime (and a lost `waitUntil` promise).
  const meter = meterStream({
    stream: toInspector,
    caller,
    env,
    config,
    now,
    upstreamModel,
    upstreamBaseUrl,
    requestBytes,
  }).catch((error) => {
    console.error(
      `proxy: metering failed for ${shortId(caller.record.keyId)} (${error instanceof Error ? error.name : "unknown"})`,
    );
  });

  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(meter);
  } else {
    try {
      (globalThis as { event?: { waitUntil?: (promise: Promise<unknown>) => void } }).event?.waitUntil?.(meter);
    } catch {
      void meter;
    }
  }

  const headers = safeUpstreamHeaders(upstream);
  for (const [name, value] of Object.entries(proxyHeaders(caller.quota))) headers.set(name, value);
  return new Response(toClient, { status: upstream.status, statusText: upstream.statusText, headers });
}

/**
 * The upstream response headers that may be forwarded to a client.
 *
 * Only the content type matters to the app. Everything else an upstream sends — `server`, provider
 * request ids, rate-limit metadata, cookies — is either useless to the client or identifies the
 * private provider, so it is dropped rather than reflected.
 */
function safeUpstreamHeaders(upstream: Response): Headers {
  const headers = new Headers();
  const contentType = upstream.headers.get("content-type");
  if (contentType !== null) headers.set("content-type", contentType);
  return headers;
}

/**
 * Drains the inspection branch and records what it saw.
 */
async function meterStream(input: {
  stream: ReadableStream<Uint8Array>;
  caller: AuthorizedCaller;
  env: Env;
  config: ProxyConfig;
  now: number;
  upstreamModel: string;
  upstreamBaseUrl?: string;
  requestBytes: number;
}): Promise<void> {
  const { stream, caller, env, config, now, upstreamModel, upstreamBaseUrl, requestBytes } = input;
  const inspector = new SseInspector();
  const reader = stream.getReader();
  let firstTokenMs = 0;
  let leaseHandled = false;
  const startedAt = Date.now();
  try {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        if (firstTokenMs === 0) firstTokenMs = Date.now() - startedAt;
        inspector.inspect(value);
      }
      inspector.flush();
    } catch (error) {
      console.warn(`proxy: meter stream ended early (${error instanceof Error ? error.message : String(error)})`);
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Already closed; nothing to release.
      }
    }

    let detailed = inspector.detailedCounts();
    if (detailed.promptTokens === 0 && detailed.completionTokens === 0) {
      if (inspector.bytesSeen() > 0) {
        detailed = estimateFallbackUsage(requestBytes, inspector.bytesSeen());
        console.warn(
          `proxy: stream ended without usage chunk for ${shortId(caller.record.keyId)}; ` +
            `estimated ${detailed.promptTokens}+${detailed.completionTokens} tokens from byte counts`,
        );
      } else {
        await releaseCallerLease(caller, env);
        leaseHandled = true;
        console.warn(
          `proxy: no usage reported for ${shortId(caller.record.keyId)} (first token ${firstTokenMs} ms); nothing metered`,
        );
        return;
      }
    }

    await persistDetailedUsage({ caller, env, config, detailed, now, upstreamModel, upstreamBaseUrl });
    leaseHandled = true;
  } finally {
    if (!leaseHandled) {
      await releaseCallerLease(caller, env);
    }
  }
}

/**
 * `GET /v1/models` — the alias list, in OpenAI's list shape.
 *
 * Both managed tiers are advertised because one gateway serves both: the Pro alias and the Free
 * model id (which is the public name the app labels, not a provider credential). Operator-exposed
 * ids are added first, deduplicated.
 */
export function handleModels(env: Env, config: ProxyConfig): Response {
  void env;
  const ids = [
    ...config.exposedModels.filter(id => id !== config.ultraUpstreamModelId && id !== ULTRA_MANAGED_MODEL_ALIAS),
    ...(config.ultraUpstreamModelId ? [ULTRA_MANAGED_MODEL_ALIAS] : []),
    MANAGED_MODEL_ALIAS,
    LITE_MANAGED_MODEL_ALIAS,
    FREE_MANAGED_MODEL_ID,
    FREE_MANAGED_MODEL_ALIAS,
  ].filter((id, index, all) => id !== "" && all.indexOf(id) === index);
  const models = ids.map((id) => ({
    id,
    object: "model",
    created: 0,
    owned_by: "gestu",
  }));
  return new Response(JSON.stringify({ object: "list", data: models }), {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/** Timeout for proxied calls to `gestu-image-gen` (above image-gen's 80s upstream timeout, inside KMP 90s tool timeout). */
const IMAGE_GEN_FETCH_TIMEOUT_MS = 85_000;

/**
 * `POST /v1/images/generations` — Pro-only managed image generation proxy.
 *
 * Authenticates the caller's Pro virtual key (`gsk_...`), refuses Free/Lite-tier keys (`403`),
 * enforces per-minute (`10/min` via `PRO_IMAGE_RATE_LIMITER`, 0 KV writes) and monthly (`200/mo`
 * + shared `$10` soft / `$15` hard spend cap via `LicenceMeter` DO) limits, respects
 * `caller.exempt`, forwards `X-Gestu-Quota-Mode`, and strips all `X-Internal-*` headers before
 * replying.
 */
export async function handleImageGenerations(
  request: Request,
  env: Env,
  config: ProxyConfig,
  now = Date.now(),
): Promise<Response> {
  const caller = await authorizeProxyRequest({ request, env, config, now, acquireLease: false });
  if (caller instanceof Response) return caller;

  if (caller.tier !== PLAN_PRO) {
    return subscriptionInactiveResponse(
      DENIAL.EXPIRED,
      "Managed image generation is a Gestu Pro feature. Upgrade to Gestu Pro or add your own image API key in Settings.",
      quotaHeaders(caller.quota),
    );
  }

  if (!hasImageGenKey(env)) {
    console.error("proxy: IMAGE_GEN_API_KEY is not configured — refusing Pro image generation (fail closed)");
    return jsonProxyError(
      503,
      "gestu_server_error",
      "server_misconfigured",
      "Managed image generation is not configured on this server.",
      proxyHeaders(caller.quota),
    );
  }

  const meterId = caller.record.licenceId ?? caller.record.meterId ?? caller.record.keyId;
  const useLicenceMeter = Boolean(caller.record.licenceId && hasLiveLicenceMeter(env));
  const periodId = periodIdFor(now);
  const imageQuotaKey = `quota:images:${meterId}:${periodId}`;

  let usedImages = 0;
  if (!caller.exempt) {
    const minuteLimit = await consumeFreeRateLimit({
      env,
      scope: "pro-image-minute",
      identity: meterId,
      max: PRO_IMAGE_RATE_LIMIT_PER_MINUTE,
      windowMs: 60_000,
      now,
      // Consult PRO_IMAGE_RATE_LIMITER when bound (0 KV writes); never borrow FREE_RATE_LIMITER.
      useBinding: false,
      binding: readProImageRateLimiter(env),
    });
    if (!minuteLimit.allowed) {
      return rateLimitedResponse(caller.quota, minuteLimit.retryAfterSeconds);
    }

    if (useLicenceMeter) {
      usedImages = Math.max(0, Math.floor(caller.imageCount ?? 0));
    } else {
      const rawUsed = await env.PRO_KV.get(imageQuotaKey);
      usedImages = rawUsed === null ? 0 : Math.max(0, Math.floor(Number(rawUsed) || 0));
    }

    if (usedImages >= PRO_MONTHLY_IMAGE_LIMIT) {
      return quotaExceededResponse(
        caller.quota,
        {
          "X-Gestu-Image-Quota-Used": String(usedImages),
          "X-Gestu-Image-Quota-Limit": String(PRO_MONTHLY_IMAGE_LIMIT),
        },
        `Gestu Pro monthly image allowance (${PRO_MONTHLY_IMAGE_LIMIT} images) for ${periodId} is reached. Resets on the 1st.`,
      );
    }
  }

  const declaredContentLength = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredContentLength) && declaredContentLength > MAX_IMAGE_REQUEST_BODY_BYTES) {
    return jsonProxyError(
      413,
      "invalid_request_error",
      "request_too_large",
      `Request body exceeds maximum size of ${MAX_IMAGE_REQUEST_BODY_BYTES} bytes.`,
      proxyHeaders(caller.quota),
    );
  }

  const rawBody = await request.text();
  const bodyBytes = new TextEncoder().encode(rawBody).byteLength;
  if (bodyBytes > MAX_IMAGE_REQUEST_BODY_BYTES) {
    return jsonProxyError(
      413,
      "invalid_request_error",
      "request_too_large",
      `Request body exceeds maximum size of ${MAX_IMAGE_REQUEST_BODY_BYTES} bytes.`,
      proxyHeaders(caller.quota),
    );
  }

  let parsed: Record<string, unknown>;
  try {
    const json = JSON.parse(rawBody) as unknown;
    if (json === null || typeof json !== "object" || Array.isArray(json)) throw new Error("not object");
    parsed = json as Record<string, unknown>;
  } catch {
    return jsonProxyError(
      400,
      "invalid_request_error",
      "invalid_request_error",
      "Request body must be a JSON object.",
      proxyHeaders(caller.quota),
    );
  }

  const prompt =
    typeof parsed["prompt"] === "string"
      ? parsed["prompt"].replace(/[\u200B-\u200D\u2060\uFEFF]/g, "").trim()
      : "";
  if (prompt === "") {
    return jsonProxyError(
      400,
      "invalid_request_error",
      "invalid_request_error",
      "Prompt is required.",
      proxyHeaders(caller.quota),
      "prompt",
    );
  }
  if (prompt.length > MAX_IMAGE_PROMPT_LENGTH) {
    return jsonProxyError(
      400,
      "invalid_request_error",
      "invalid_request_error",
      `Prompt exceeds maximum length of ${MAX_IMAGE_PROMPT_LENGTH} characters.`,
      proxyHeaders(caller.quota),
      "prompt",
    );
  }

  if (parsed["n"] !== undefined && parsed["n"] !== null) {
    const nVal = Number(parsed["n"]);
    if (!Number.isInteger(nVal) || nVal !== 1) {
      return jsonProxyError(
        400,
        "invalid_request_error",
        "invalid_request_error",
        "Only n = 1 is supported on the managed image route.",
        proxyHeaders(caller.quota),
        "n",
      );
    }
  }

  if (typeof parsed["response_format"] === "string") {
    const rf = parsed["response_format"].trim().toLowerCase();
    if (rf !== "" && rf !== "b64_json" && rf !== "binary") {
      return jsonProxyError(
        400,
        "invalid_request_error",
        "invalid_request_error",
        "Only b64_json or binary response formats are supported.",
        proxyHeaders(caller.quota),
        "response_format",
      );
    }
  }

  const outboundBody: Record<string, unknown> = {
    ...parsed,
    prompt,
    n: 1,
  };

  const baseUrl = (config.imageGenBaseUrl || DEFAULT_IMAGE_GEN_BASE_URL).replace(/\/+$/, "");
  let upstream: Response;
  try {
    const imageHeaders: Record<string, string> = {
      authorization: `Bearer ${readImageGenApiKey(env)}`,
      "content-type": "application/json",
      [HEADER_QUOTA_MODE]: caller.exempt ? "normal" : caller.mode,
    };
    // The image worker rate-limits per client address; pass the caller's, not the proxy's.
    const callerIp = request.headers.get("CF-Connecting-IP");
    if (callerIp) imageHeaders["x-forwarded-for"] = callerIp;
    const imageInit: RequestInit = {
      method: "POST",
      headers: imageHeaders,
      body: JSON.stringify(outboundBody),
      signal: AbortSignal.timeout(IMAGE_GEN_FETCH_TIMEOUT_MS),
    };
    // Same-zone Worker-to-Worker calls must use the service binding; the public route answers 522.
    upstream = env.IMAGE_GEN
      ? await env.IMAGE_GEN.fetch(new Request(`${baseUrl}/`, imageInit))
      : await fetch(`${baseUrl}/`, imageInit);
  } catch (err) {
    const isTimeout =
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError" || /timeout|aborted/i.test(err.message));
    console.error(`proxy: image-gen fetch failed (${err instanceof Error ? err.name : "unknown"})`);
    if (isTimeout) {
      return jsonProxyError(
        504,
        "gestu_upstream_timeout",
        "upstream_timeout",
        "Image generation timed out. Please try again shortly.",
        proxyHeaders(caller.quota),
      );
    }
    return jsonProxyError(
      502,
      "gestu_upstream_unreachable",
      "upstream_unreachable",
      "Could not reach the managed image service.",
      proxyHeaders(caller.quota),
    );
  }

  if (!upstream.ok) {
    if (upstream.status === 400) {
      let isModeration = false;
      try {
        const errJson = (await upstream.json()) as { error?: { code?: unknown; type?: unknown } };
        if (errJson?.error?.code === "content_policy_violation") {
          isModeration = true;
        }
      } catch {
        // Non-JSON 400 falls through to generic sanitized 400 below.
      }
      if (isModeration) {
        return jsonProxyError(
          400,
          "invalid_request_error",
          "content_policy_violation",
          "This image prompt could not be generated under safety guidelines. Try rephrasing your prompt.",
          proxyHeaders(caller.quota),
          "prompt",
        );
      }
    }
    if (upstream.status === 504) {
      return jsonProxyError(
        504,
        "gestu_upstream_timeout",
        "upstream_timeout",
        "Image generation timed out. Please try again shortly.",
        proxyHeaders(caller.quota),
      );
    }
    return sanitizedUpstreamFailure(upstream.status, caller);
  }

  // Read internal metering headers BEFORE stripping them from the client response.
  const rawImagesHeader = upstream.headers.get("X-Internal-Images-Count");
  const parsedImagesCount = rawImagesHeader !== null ? Number.parseInt(rawImagesHeader, 10) : NaN;
  const imagesCount =
    Number.isFinite(parsedImagesCount) && parsedImagesCount > 0 ? Math.min(10, parsedImagesCount) : 1;

  const rawCostHeader = upstream.headers.get("X-Internal-Cost-Micro-Usd");
  const parsedCostMicroUsd =
    rawCostHeader !== null && /^\d+$/.test(rawCostHeader.trim())
      ? Number.parseInt(rawCostHeader.trim(), 10)
      : NaN;
  const costMicroUsd =
    Number.isFinite(parsedCostMicroUsd) && parsedCostMicroUsd >= 0
      ? parsedCostMicroUsd
      : DEFAULT_IMAGE_COST_MICRO_USD * imagesCount;

  try {
    console.log(
      JSON.stringify({
        evt: "image.usage",
        at: new Date(now).toISOString(),
        meter: shortId(meterId),
        tier: caller.tier,
        product: caller.record.productId ?? "",
        images: imagesCount,
        costMicroUsd,
        mode: caller.mode,
        exempt: caller.exempt,
      }),
    );
  } catch {
    // Telemetry must never fail a completed image response.
  }

  let nextUsedImages = usedImages;
  let quotaForHeaders = caller.quota;
  if (!caller.exempt) {
    if (useLicenceMeter && caller.record.licenceId && hasLiveLicenceMeter(env)) {
      const updated = await callLicenceMeter<LicenceUsageSummary>(
        env.LICENCE_METER,
        caller.record.licenceId,
        "recordImageSpend",
        {
          periodId,
          costMicroUsd,
          imageCount: imagesCount,
          now,
        },
      );
      nextUsedImages = updated.imageCount;
      quotaForHeaders = {
        ...caller.quota,
        usedTokens: updated.usedPpm,
        limitTokens: updated.limitPpm,
        mode: updated.mode,
      };
    } else {
      nextUsedImages = usedImages + imagesCount;
      await env.PRO_KV.put(imageQuotaKey, String(nextUsedImages));
    }
  }

  // `safeUpstreamHeaders` copies ONLY `content-type`, strictly stripping `X-Internal-*` and any
  // upstream provider headers before replying to the client.
  const headers = safeUpstreamHeaders(upstream);
  for (const [name, value] of Object.entries(proxyHeaders(quotaForHeaders))) {
    headers.set(name, value);
  }
  headers.set("X-Gestu-Image-Quota-Used", String(caller.exempt ? 0 : nextUsedImages));
  headers.set("X-Gestu-Image-Quota-Limit", String(PRO_MONTHLY_IMAGE_LIMIT));
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}
