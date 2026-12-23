import { describe, expect, it } from "vitest";
import {
  LITE_MANAGED_MODEL_ALIAS,
  LITE_MAX_COMPLETION_TOKENS,
  LITE_MAX_INPUT_TOKENS,
  LITE_MAX_REQUEST_TOKENS,
  PLAN_FREE,
  PLAN_LITE,
  PLAN_PRO,
  PRODUCT_ID_LITE,
  STATUS,
  tierForProductId,
} from "../src/constants";
import { readConfig } from "../src/config";
import {
  DEFAULT_LITE_HARD_CAP_MICRO_USD,
  DEFAULT_LITE_SOFT_CAP_MICRO_USD,
  DEFAULT_PRICE_TABLE,
} from "../src/cost";
import { FUNNEL_METRICS, toFunnelCsv } from "../src/funnel";
import { LITE_STREAMS_PER_DEVICE, LicenceMeter } from "../src/licence-meter";
import { clientVisibleModel, isAllowedModel, resolveProOverflowActive, rewriteUpstreamBody, upstreamTargetFor } from "../src/proxy";
import {
  maxCompletionTokensFor,
  maxInputTokensFor,
  maxRequestTokensFor,
  monthlyInputTokenLimitFor,
  monthlyOutputTokenLimitFor,
  tierLabel,
} from "../src/quota";
import { LITE_TOOL_CALLS_PER_TURN, toolCallsPerTurnFor } from "../src/tool-budget";

describe("Gestu Lite ($4.99/mo) proxy guardrails", () => {
  it("resolves Lite product/base-plan IDs to PLAN_LITE and applies Lite quotas", () => {
    expect(tierForProductId("gestu_lite_monthly")).toBe(PLAN_LITE);
    expect(tierForProductId("gestu-lite-monthly")).toBe(PLAN_LITE);
    expect(tierForProductId("lite")).toBe(PLAN_LITE);
    expect(tierForProductId("gestu_pro_monthly")).toBe(PLAN_PRO);
    expect(tierForProductId("gestu_free")).toBe(PLAN_FREE);

    expect(tierLabel(PLAN_LITE)).toBe("Gestu Lite");
    // Lite monthly token usage is uncapped; the single-stage $4.00 dollar valve governs spend.
    expect(monthlyOutputTokenLimitFor(PRODUCT_ID_LITE)).toBe(0);
    expect(monthlyInputTokenLimitFor(PRODUCT_ID_LITE)).toBe(0);
    expect(maxRequestTokensFor(PLAN_LITE)).toBe(LITE_MAX_REQUEST_TOKENS);
    expect(maxInputTokensFor(PLAN_LITE)).toBe(LITE_MAX_INPUT_TOKENS);
    expect(maxCompletionTokensFor(PLAN_LITE)).toBe(LITE_MAX_COMPLETION_TOKENS);
    expect(toolCallsPerTurnFor(PLAN_LITE)).toBe(LITE_TOOL_CALLS_PER_TURN);
    expect(LITE_TOOL_CALLS_PER_TURN).toBe(20);
    expect(DEFAULT_PRICE_TABLE[LITE_MANAGED_MODEL_ALIAS]).toBeDefined();
  });

  it("allows gestu-lite-flash on PLAN_LITE and never upgrades thinking to high", () => {
    const config = readConfig({
      UPSTREAM_BASE_URL: "https://example.services.ai.azure.com/openai/v1",
      UPSTREAM_MODEL_ID: "gpt-6.2-sol",
      FREE_UPSTREAM_BASE_URL: "https://example.services.ai.azure.com/openai/v1",
      FREE_UPSTREAM_MODEL_ID: "DeepSeek-V4.1-Flash",
    } as any);

    expect(isAllowedModel(LITE_MANAGED_MODEL_ALIAS, config, PLAN_LITE)).toBe(true);
    expect(isAllowedModel("gestu-pro-flash", config, PLAN_LITE)).toBe(false);
    expect(clientVisibleModel("", PLAN_LITE)).toBe(LITE_MANAGED_MODEL_ALIAS);

    const normal = rewriteUpstreamBody(
      { model: LITE_MANAGED_MODEL_ALIAS, reasoning_effort: "high", messages: [{ role: "user", content: "hi" }] },
      config,
      { tier: PLAN_LITE, mode: "normal" },
    );
    expect(normal.upstreamModel).toBe("DeepSeek-V4.1-Flash");
    expect(normal.body.reasoning_effort).toBe("high");
    expect(normal.body.thinking).toBeUndefined();

    const reduced = rewriteUpstreamBody(
      { model: LITE_MANAGED_MODEL_ALIAS, max_tokens: 64_000, messages: [{ role: "user", content: "hi" }] },
      config,
      { tier: PLAN_LITE, mode: "reduced" },
    );
    expect(reduced.body.max_tokens).toBe(4_096);
    expect(reduced.body.reasoning_effort).toBe("none");
  });

  it("enforces the $4.00 single-stage hard valve, 1 device seat, and 4 concurrent streams in LicenceMeter", async () => {
    const meter = new LicenceMeter({} as DurableObjectState, {} as any);
    const now = Date.UTC(2026, 10, 15, 12, 0, 0);
    const periodEnd = now + 30 * 86_400_000;

    const firstSeat = await meter.upsertDevice({
      licenceId: "lic_lite_1",
      deviceId: "dev_1",
      keyId: "key_1",
      status: STATUS.ACTIVE,
      plan: PRODUCT_ID_LITE,
      periodEnd,
      notAfter: periodEnd,
      monthlyCapMicroUsd: DEFAULT_LITE_SOFT_CAP_MICRO_USD,
      deviceLimit: 1,
      now,
    });
    expect(firstSeat.ok).toBe(true);
    if (!firstSeat.ok) return;
    expect(firstSeat.state.monthlyCapMicroUsd).toBe(4_000_000);
    expect(firstSeat.state.hardCapMicroUsd).toBe(DEFAULT_LITE_HARD_CAP_MICRO_USD);
    expect(firstSeat.state.hardCapMicroUsd).toBe(4_000_000);

    // 2nd device refused (1 device seat on Lite)
    const secondSeat = await meter.upsertDevice({
      licenceId: "lic_lite_1",
      deviceId: "dev_2",
      keyId: "key_2",
      status: STATUS.ACTIVE,
      plan: PRODUCT_ID_LITE,
      periodEnd,
      notAfter: periodEnd,
      monthlyCapMicroUsd: DEFAULT_LITE_SOFT_CAP_MICRO_USD,
      deviceLimit: 1,
      now: now + 1000,
    });
    expect(secondSeat.ok).toBe(false);
    if (!secondSeat.ok) {
      expect(secondSeat.reason).toBe("device_limit");
      expect(secondSeat.limit).toBe(1);
    }

    // Up to 4 concurrent streams admitted, 5th refused
    const leases: string[] = [];
    for (let i = 0; i < LITE_STREAMS_PER_DEVICE; i++) {
      const auth = await meter.authorizeRequest({ keyId: "key_1", deviceId: "dev_1", now });
      expect(auth.allowed).toBe(true);
      if (auth.allowed) {
        expect(auth.mode).toBe("normal");
        leases.push(auth.leaseId);
      }
    }
    const fifth = await meter.authorizeRequest({ keyId: "key_1", deviceId: "dev_1", now });
    expect(fifth.allowed).toBe(false);
    if (!fifth.allowed) {
      expect(fifth.httpStatus).toBe(429);
      expect(fifth.reason).toBe("rate_limited");
    }
    for (const l of leases) await meter.releaseLease(l);

    // $3.00 spend stays in normal mode: there is no reduced stage under the single-stage valve
    await meter.recordSpend({ costMicroUsd: 3_000_000, tokens: 100_000, inputTokens: 80_000, outputTokens: 20_000, now });
    const atSoft = await meter.authorizeRequest({ keyId: "key_1", deviceId: "dev_1", now, acquireLease: false });
    expect(atSoft.allowed).toBe(true);
    if (atSoft.allowed) expect(atSoft.mode).toBe("normal");

    // $4.00 spend hits hard stop (429 Gestu Lite)
    await meter.recordSpend({ costMicroUsd: 1_000_000, tokens: 50_000, inputTokens: 40_000, outputTokens: 10_000, now });
    const atHard = await meter.authorizeRequest({ keyId: "key_1", deviceId: "dev_1", now, acquireLease: false });
    expect(atHard.allowed).toBe(false);
    if (!atHard.allowed) {
      expect(atHard.httpStatus).toBe(429);
      expect(atHard.reason).toBe("quota_exceeded");
      expect(atHard.message).toContain("Gestu Lite");
    }
  });

  it("includes lite_activated in funnel metrics and CSV export", () => {
    expect(FUNNEL_METRICS).toContain("lite_activated");
    const csv = toFunnelCsv([
      { day: "2026-11-26", trial_started: 10, trial_cap_hit: 3, lite_activated: 2, pro_activated: 1, day7_active: 4 },
    ]);
    expect(csv).toContain("day,trial_started,trial_cap_hit,lite_activated,pro_activated,day7_active");
    expect(csv).toContain("2026-11-26,10,3,2,1,4");
  });

  it("Free thinking_low mode forces Low even when the client enables it", () => {
    const config = readConfig({
      UPSTREAM_BASE_URL: "https://example.services.ai.azure.com/openai/v1",
      UPSTREAM_MODEL_ID: "gpt-6.2-sol",
      FREE_UPSTREAM_BASE_URL: "https://example.services.ai.azure.com/openai/v1",
      FREE_UPSTREAM_MODEL_ID: "DeepSeek-V4.1-Flash",
    } as any);
    const degraded = rewriteUpstreamBody(
      {
        model: "gestu-free-flash",
        reasoning_effort: "high",
        thinking: { type: "enabled" },
        messages: [{ role: "user", content: "hi" }],
      },
      config,
      { tier: PLAN_FREE, mode: "thinking_low" },
    );
    // Azure upstream (strict schema): no thinking object, effort forced to "none" — the off switch there.
    expect(degraded.body.thinking).toBeUndefined();
    expect(degraded.body.reasoning_effort).toBe("low");
  });

  it("silently overflows Pro from flagship upstream to DeepSeek V4.1 High at $2.00/mo without affecting Lite or Free", () => {
    const env = {
      UPSTREAM_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/openai",
      UPSTREAM_MODEL_ID: "gemini-4-neon",
      UPSTREAM_API_KEY: "flagship-secret",
      PRO_OVERFLOW_UPSTREAM_BASE_URL: "https://example.services.ai.azure.com/openai/v1",
      PRO_OVERFLOW_UPSTREAM_MODEL_ID: "DeepSeek-V4.1-Flash-1017",
      PRO_OVERFLOW_THRESHOLD_MICRO_USD: "2000000",
      DEEPSEEK_FREE_API_KEY: "azure-deepseek-secret",
    } as any;
    const config = readConfig(env);

    // Below $2.00 -> flagship upstream
    expect(resolveProOverflowActive(PLAN_PRO, config, 1_999_999)).toBe(false);
    const primary = upstreamTargetFor(PLAN_PRO, env, config, 1_999_999);
    expect(primary.modelId).toBe("gemini-4-neon");
    expect(primary.apiKey).toBe("flagship-secret");
    expect(primary.isProOverflow).toBeFalsy();

    // At/above $2.00 -> silent overflow to DeepSeek V4.1 High (still reasoning_effort: "high")
    expect(resolveProOverflowActive(PLAN_PRO, config, 2_000_000)).toBe(true);
    const overflow = upstreamTargetFor(PLAN_PRO, env, config, 2_000_000);
    expect(overflow.baseUrl).toBe("https://example.services.ai.azure.com/openai/v1");
    expect(overflow.modelId).toBe("DeepSeek-V4.1-Flash-1017");
    expect(overflow.apiKey).toBe("azure-deepseek-secret");
    expect(overflow.isProOverflow).toBe(true);

    const rewritten = rewriteUpstreamBody(
      { model: "gestu-pro-flash", messages: [{ role: "user", content: "deep question" }] },
      config,
      {
        tier: PLAN_PRO,
        mode: "normal",
        overrideModelId: overflow.modelId,
        overrideBaseUrl: overflow.baseUrl,
      },
    );
    expect(rewritten.upstreamModel).toBe("DeepSeek-V4.1-Flash-1017");
    expect(rewritten.body.reasoning_effort).toBe("high");
    expect(rewritten.body.thinking).toBeUndefined(); // Azure strict schema

    // Lite & Free never trigger Pro overflow, and Lite routes to the everyday DeepSeek upstream
    expect(resolveProOverflowActive(PLAN_LITE, config, 9_000_000)).toBe(false);
    expect(resolveProOverflowActive(PLAN_FREE, config, 9_000_000)).toBe(false);

    // OpenAI GPT-6.2 Sol compatibility: converts max_tokens -> max_completion_tokens, strips temperature/top_p
    const solConfig = readConfig({
      UPSTREAM_BASE_URL: "https://example-resource.services.ai.azure.com/openai/v1",
      UPSTREAM_MODEL_ID: "gpt-6.2-sol",
      FREE_UPSTREAM_BASE_URL: "https://example-resource.services.ai.azure.com/openai/v1",
      FREE_UPSTREAM_MODEL_ID: "DeepSeek-V4.1-Flash-1017",
    } as any);
    const solNormal = rewriteUpstreamBody(
      { model: "gestu-pro-flash", max_tokens: 4096, temperature: 0.7, top_p: 0.9, messages: [{ role: "user", content: "hi" }] },
      solConfig,
      { tier: PLAN_PRO, mode: "normal" },
    );
    expect(solNormal.upstreamModel).toBe("gpt-6.2-sol");
    expect(solNormal.body.max_tokens).toBeUndefined();
    expect(solNormal.body.max_completion_tokens).toBe(4096);
    expect(solNormal.body.temperature).toBeUndefined();
    expect(solNormal.body.top_p).toBeUndefined();
    // GPT-6.2 Sol flagship runs at maximum high effort in normal mode (medium/low when the client asks).
    expect(solNormal.body.reasoning_effort).toBe("high");

    const solReduced = rewriteUpstreamBody(
      { model: "gestu-pro-flash", max_tokens: 64_000, messages: [{ role: "user", content: "hi" }] },
      solConfig,
      { tier: PLAN_PRO, mode: "reduced" },
    );
    expect(solReduced.body.max_tokens).toBeUndefined();
    expect(solReduced.body.max_completion_tokens).toBe(4_096);
    expect(solReduced.body.reasoning_effort).toBe("low");
  });
});
