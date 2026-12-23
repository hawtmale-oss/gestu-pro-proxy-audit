import { describe, expect, it, vi } from "vitest";
import { mintVirtualKey, sha256Hex } from "../src/base64";
import type { AnalyticsEngineBinding, Env } from "../src/config";
import { readConfig } from "../src/config";
import {
  FREE_MANAGED_MODEL_ID,
  MANAGED_MODEL_ALIAS,
  PRODUCT_ID_FREE,
  PRODUCT_ID_PRO,
  STATUS,
} from "../src/constants";
import { handleChatCompletions, isFreeTasteActive, rewriteUpstreamBody, upstreamTargetFor } from "../src/proxy";
import { LicenceMeter } from "../src/licence-meter";
import { calculateCostMicroUsd, parsePriceTable } from "../src/cost";
import { newKeyRecord, putKeyRecord } from "../src/store";
import { fakeKv } from "./fake-kv";

interface CapturedPoint {
  indexes?: string[];
  blobs?: (string | null)[];
  doubles?: number[];
}

describe("USAGE_ANALYTICS (Analytics Engine per-user telemetry)", () => {
  const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
  const FUTURE = NOW + 30 * 86_400_000;

  async function seedCaller(opts: {
    productId: string;
    meterIdOverride?: string;
    licenceId?: string;
    exemptIp?: string;
    analytics?: AnalyticsEngineBinding;
  }) {
    const kv = fakeKv();
    const vKey = mintVirtualKey();
    const keyId = await sha256Hex(vKey);
    const meterId =
      opts.meterIdOverride ??
      (opts.productId === PRODUCT_ID_FREE ? `free-device:${keyId}` : (opts.licenceId ?? keyId));
    const record = newKeyRecord({
      keyId,
      packageName: "com.gestu.app",
      productId: opts.productId,
      obfuscatedAccountId: "",
      expiresAt: opts.productId === PRODUCT_ID_FREE ? 0 : FUTURE,
      status: STATUS.ACTIVE,
      playState: "SUBSCRIPTION_STATE_ACTIVE",
      latestOrderId: "GPA.1",
      deviceId: "dev-1",
      deviceLimit: 2,
      now: NOW,
    });
    await putKeyRecord(kv, {
      ...record,
      meterId,
      ...(opts.licenceId ? { licenceId: opts.licenceId } : {}),
    });
    const env: Env = {
      PRO_KV: kv,
      GESTU_ALLOWED_PACKAGE_NAMES: "com.gestu.app",
      UPSTREAM_API_KEY: "test-pro-upstream",
      UPSTREAM_BASE_URL: "https://api.deepseek.com",
      UPSTREAM_MODEL_ID: "deepseek-flash",
      DEEPSEEK_FREE_API_KEY: "test-free-upstream",
      FREE_UPSTREAM_BASE_URL: "https://api.deepseek.com",
      FREE_UPSTREAM_MODEL_ID: "deepseek-flash",
      ...(opts.exemptIp ? { GESTU_UNLIMITED_IPS: opts.exemptIp } : {}),
      ...(opts.analytics ? { USAGE_ANALYTICS: opts.analytics } : {}),
    };
    return { env, vKey, meterId };
  }

  function makeReq(vKey: string, body: unknown, ip = "203.0.113.10"): Request {
    return new Request("https://api.gestu.ca/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${vKey}`,
        "content-type": "application/json",
        "cf-connecting-ip": ip,
      },
      body: JSON.stringify(body),
    });
  }

  it("records input, cache-hit, cache-miss, and output tokens per user for Pro buffered completions", async () => {
    const points: CapturedPoint[] = [];
    const analytics: AnalyticsEngineBinding = {
      writeDataPoint: (event) => points.push(event),
    };
    const { env, vKey, meterId } = await seedCaller({
      productId: PRODUCT_ID_PRO,
      licenceId: "lic_pro_user_42",
      analytics,
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "chatcmpl-1",
          model: "deepseek-flash",
          choices: [{ index: 0, message: { role: "assistant", content: "hello" } }],
          usage: {
            prompt_tokens: 1200,
            completion_tokens: 350,
            prompt_cache_hit_tokens: 900,
            prompt_cache_miss_tokens: 300,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    try {
      const res = await handleChatCompletions(
        makeReq(vKey, { model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }] }),
        env,
        readConfig(env),
        NOW,
      );
      expect(res.status).toBe(200);
      expect(points).toHaveLength(1);
      expect(points[0]).toEqual({
        indexes: [meterId],
        blobs: ["pro", PRODUCT_ID_PRO, "lic_pro_user_42", meterId, "standard", "deepseek-flash"],
        doubles: [1200, 350, 1550, NOW, 900, 300, 0, 0],
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("records input, cache-hit, cache-miss, and output tokens per user for Free streamed completions", async () => {
    const points: CapturedPoint[] = [];
    const analytics: AnalyticsEngineBinding = {
      writeDataPoint: (event) => points.push(event),
    };
    const { env, vKey, meterId } = await seedCaller({
      productId: PRODUCT_ID_FREE,
      analytics,
    });

    const ssePayload =
      'data: {"id":"1","model":"deepseek-flash","choices":[{"delta":{"content":"hi"}}]}\n\n' +
      'data: {"id":"1","model":"deepseek-flash","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2000,"completion_tokens":400,"prompt_tokens_details":{"cached_tokens":1500}}}\n\n' +
      "data: [DONE]\n\n";

    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(ssePayload, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    );
    try {
      const pending: Promise<unknown>[] = [];
      const ctx = {
        waitUntil: (p: Promise<unknown>) => pending.push(p),
        passThroughOnException: () => {},
        props: {},
      } as unknown as ExecutionContext;
      const res = await handleChatCompletions(
        makeReq(vKey, { model: FREE_MANAGED_MODEL_ID, stream: true, messages: [{ role: "user", content: "hi" }] }),
        env,
        readConfig(env),
        NOW,
        ctx,
      );
      expect(res.status).toBe(200);
      await res.text();
      await Promise.all(pending);
      expect(points).toHaveLength(1);
      expect(points[0]).toEqual({
        indexes: [meterId],
        blobs: ["free", PRODUCT_ID_FREE, "", meterId, "standard", "deepseek-flash"],
        doubles: [2000, 400, 2400, NOW, 1500, 500, 0, 0],
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("tags exempt callers and truncates overlong index keys to 96 bytes while keeping full meterId in blob4", async () => {
    const points: CapturedPoint[] = [];
    const analytics: AnalyticsEngineBinding = {
      writeDataPoint: (event) => points.push(event),
    };
    const longMeterId = `free-device:${"a".repeat(120)}`;
    const { env, vKey } = await seedCaller({
      productId: PRODUCT_ID_FREE,
      meterIdOverride: longMeterId,
      exemptIp: "198.51.100.99",
      analytics,
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "chatcmpl-exempt",
          model: "deepseek-flash",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 500, completion_tokens: 100, prompt_cache_hit_tokens: 400 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    try {
      const res = await handleChatCompletions(
        makeReq(
          vKey,
          { model: FREE_MANAGED_MODEL_ID, messages: [{ role: "user", content: "test" }] },
          "198.51.100.99",
        ),
        env,
        readConfig(env),
        NOW,
      );
      expect(res.status).toBe(200);
      expect(points).toHaveLength(1);
      expect(points[0]?.indexes?.[0]).toBe(longMeterId.slice(0, 96));
      expect(points[0]?.blobs?.[3]).toBe(longMeterId);
      expect(points[0]?.blobs?.[4]).toBe("exempt");
      expect(points[0]?.doubles).toEqual([500, 100, 600, NOW, 400, 100, 0, 0]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not fail the completion when USAGE_ANALYTICS.writeDataPoint throws", async () => {
    const analytics: AnalyticsEngineBinding = {
      writeDataPoint: () => {
        throw new Error("analytics engine unavailable");
      },
    };
    const { env, vKey } = await seedCaller({
      productId: PRODUCT_ID_PRO,
      analytics,
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "chatcmpl-2",
          model: "deepseek-flash",
          choices: [{ index: 0, message: { role: "assistant", content: "still ok" } }],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    try {
      const res = await handleChatCompletions(
        makeReq(vKey, { model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }] }),
        env,
        readConfig(env),
        NOW,
      );
      expect(res.status).toBe(200);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("muse-ember-1.1 Azure routing and pricing", () => {
  const azureBase = "https://example-resource.services.ai.azure.com/openai/v1";
  const baseEnv: Env = {
    PRO_KV: fakeKv(),
    GESTU_ALLOWED_PACKAGE_NAMES: "com.gestu.app",
    UPSTREAM_BASE_URL: azureBase,
    UPSTREAM_MODEL_ID: "gpt-6.2-sol-Pro",
    FREE_UPSTREAM_BASE_URL: azureBase,
    FREE_UPSTREAM_MODEL_ID: "muse-ember-1.1",
    PRO_OVERFLOW_UPSTREAM_BASE_URL: azureBase,
    PRO_OVERFLOW_UPSTREAM_MODEL_ID: "muse-ember-1.1",
  };
  const cfg = readConfig(baseEnv);

  it("never sends reasoning_effort='none' to muse-ember-1.1 on Azure", () => {
    const freeNormal = rewriteUpstreamBody(
      { model: FREE_MANAGED_MODEL_ID, messages: [{ role: "user", content: "hi" }] },
      cfg,
      { tier: "free", mode: "normal" },
    );
    expect(freeNormal.upstreamModel).toBe("muse-ember-1.1");
    expect(freeNormal.body["reasoning_effort"]).toBe("max");
    expect(freeNormal.body["thinking"]).toBeUndefined();

    const freeLow = rewriteUpstreamBody(
      { model: FREE_MANAGED_MODEL_ID, messages: [{ role: "user", content: "hi" }] },
      cfg,
      { tier: "free", mode: "thinking_low" },
    );
    expect(freeLow.body["reasoning_effort"]).toBe("low");

    const proOverflow = rewriteUpstreamBody(
      { model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }] },
      cfg,
      { tier: "pro", mode: "reduced", overrideBaseUrl: azureBase, overrideModelId: "muse-ember-1.1" },
    );
    expect(proOverflow.body["reasoning_effort"]).toBe("max");
    expect(proOverflow.body["thinking"]).toBeUndefined();

    const emberPrimaryCfg = { ...cfg, proUpstreamModelId: "muse-ember-1.1", proOverflowUpstreamModelId: "" };
    const reduced = rewriteUpstreamBody(
      { model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }] },
      emberPrimaryCfg,
      { tier: "pro", mode: "reduced" },
    );
    expect(reduced.body["reasoning_effort"]).toBe("low");

    const disabledThinking = rewriteUpstreamBody(
      { model: MANAGED_MODEL_ALIAS, thinking: { type: "disabled" }, messages: [{ role: "user", content: "hi" }] },
      emberPrimaryCfg,
      { tier: "pro", mode: "normal" },
    );
    expect(disabledThinking.body["reasoning_effort"]).toBe("low");
  });

  it("meters muse-ember-1.1 at $0.002 cache-hit / $0.07 cache-miss / $0.35 output per 1M tokens", () => {
    const table = parsePriceTable(
      JSON.stringify({
        "muse-ember-1.1": { cacheHit: 0.002, cacheMiss: 0.07, output: 0.35 },
      }),
    );
    const microUsd = calculateCostMicroUsd({
      usage: {
        promptTokens: 1_000_000,
        cacheHitTokens: 500_000,
        cacheMissTokens: 500_000,
        completionTokens: 100_000,
      },
      model: "muse-ember-1.1",
      priceTable: table,
      now: Date.UTC(2026, 11, 22, 15, 0, 0),
    });
    // 0.5M * $0.002 ($0.001 = 1,000 µUSD) + 0.5M * $0.07 ($0.035 = 35,000 µUSD) + 0.1M * $0.35 ($0.035 = 35,000 µUSD) = 71,000 µUSD
    expect(microUsd).toBe(71_000);
  });

  it("routes Ultra ($0-$8 Astra -> $8-$11 Sol High -> $11+ Muse Max) and Pro ($0-$5 Sol High -> $5+ Muse Max)", () => {
    const tieredCfg = readConfig({
      UPSTREAM_BASE_URL: azureBase,
      UPSTREAM_MODEL_ID: "gpt-6.2-sol-Pro",
      ULTRA_UPSTREAM_MODEL_ID: "gpt-6.3-astra-1",
      ULTRA_MID_OVERFLOW_MODEL_ID: "gpt-6.2-sol-Pro",
      ULTRA_MID_OVERFLOW_THRESHOLD_MICRO_USD: "8000000",
      PRO_OVERFLOW_UPSTREAM_BASE_URL: azureBase,
      PRO_OVERFLOW_UPSTREAM_MODEL_ID: "muse-ember-1.1",
      PRO_OVERFLOW_THRESHOLD_MICRO_USD: "5000000",
      ULTRA_OVERFLOW_THRESHOLD_MICRO_USD: "11000000",
      FREE_UPSTREAM_BASE_URL: azureBase,
      FREE_UPSTREAM_MODEL_ID: "muse-ember-1.1",
    } as Env);
    const fakeEnv = { DEEPSEEK_FREE_API_KEY: "test-key", PRO_UPSTREAM_KEY_SOURCE: "free" } as Env;

    // Pro: $0-$5 on 6.2 Sol, $5+ on Muse Ember
    expect(upstreamTargetFor("pro", fakeEnv, tieredCfg, 4_999_999).modelId).toBe("gpt-6.2-sol-Pro");
    expect(upstreamTargetFor("pro", fakeEnv, tieredCfg, 5_000_000).modelId).toBe("muse-ember-1.1");

    // Ultra: $0-$8 on 6.3 Astra, $8-$11 on 6.2 Sol, $11+ on Muse Ember
    expect(upstreamTargetFor("ultra", fakeEnv, tieredCfg, 7_999_999).modelId).toBe("gpt-6.3-astra-1");
    const ultraStage2 = upstreamTargetFor("ultra", fakeEnv, tieredCfg, 8_000_000);
    expect(ultraStage2.modelId).toBe("gpt-6.2-sol-Pro");
    expect(ultraStage2.isUltraMidOverflow).toBe(true);
    expect(upstreamTargetFor("ultra", fakeEnv, tieredCfg, 10_999_999).modelId).toBe("gpt-6.2-sol-Pro");
    expect(upstreamTargetFor("ultra", fakeEnv, tieredCfg, 11_000_000).modelId).toBe("muse-ember-1.1");

    // Ultra Stage 2 rewrites to gpt-6.2-sol-Pro at high effort
    const stage2Body = rewriteUpstreamBody(
      { model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }] },
      tieredCfg,
      { tier: "ultra", mode: "normal", overrideModelId: ultraStage2.modelId, overrideBaseUrl: ultraStage2.baseUrl },
    );
    expect(stage2Body.upstreamModel).toBe("gpt-6.2-sol-Pro");
    expect(stage2Body.body["reasoning_effort"]).toBe("high");
  });

  it("gives new Free devices a 12h / $1 bonus taste of gpt-6.3-astra-1 without consuming Free's $1/mo cap", async () => {
    const tasteCfg = readConfig({
      UPSTREAM_BASE_URL: azureBase,
      UPSTREAM_MODEL_ID: "gpt-6.3-astra-1",
      FREE_UPSTREAM_BASE_URL: azureBase,
      FREE_UPSTREAM_MODEL_ID: "muse-ember-1.1",
      FREE_TASTE_WINDOW_HOURS: "12",
      FREE_TASTE_CAP_MICRO_USD: "1000000",
    } as Env);
    const fakeEnv = { DEEPSEEK_FREE_API_KEY: "test-key", PRO_UPSTREAM_KEY_SOURCE: "free" } as Env;
    const trialStart = Date.UTC(2026, 11, 22, 15, 0, 0);
    const hour1 = trialStart + 1 * 3_600_000;
    const hour12 = trialStart + 12 * 3_600_000;

    // Within 12h and under $1 bonus cap -> gpt-6.3-astra-1
    const active = upstreamTargetFor("free", fakeEnv, tasteCfg, 999_999, { trialStartedAt: trialStart, now: hour1 });
    expect(active.modelId).toBe("gpt-6.3-astra-1");
    expect(active.isFreeTaste).toBe(true);

    // Rewritten request uses medium reasoning effort and OpenAI Responses fields
    const rewritten = rewriteUpstreamBody(
      { model: FREE_MANAGED_MODEL_ID, messages: [{ role: "user", content: "hi" }], max_tokens: 512, temperature: 0.7 },
      tasteCfg,
      { tier: "free", mode: "normal", overrideModelId: active.modelId, overrideBaseUrl: active.baseUrl },
    );
    expect(rewritten.upstreamModel).toBe("gpt-6.3-astra-1");
    expect(rewritten.body["reasoning_effort"]).toBe("medium");
    expect(rewritten.body["max_completion_tokens"]).toBe(512);
    expect(rewritten.body["max_tokens"]).toBeUndefined();
    expect(rewritten.body["temperature"]).toBeUndefined();

    // Background jobs stay on muse-ember-1.1
    expect(
      isFreeTasteActive("free", tasteCfg, 0, { trialStartedAt: trialStart, now: hour1, background: true }),
    ).toBe(false);

    // At $1.00 bonus cap -> drops to muse-ember-1.1
    expect(
      upstreamTargetFor("free", fakeEnv, tasteCfg, 1_000_000, { trialStartedAt: trialStart, now: hour1 }).modelId,
    ).toBe("muse-ember-1.1");

    // At 12 hours -> drops to muse-ember-1.1
    expect(
      upstreamTargetFor("free", fakeEnv, tasteCfg, 0, { trialStartedAt: trialStart, now: hour12 }).modelId,
    ).toBe("muse-ember-1.1");

    // Bonus $1 Astra taste in LicenceMeter does NOT exhaust Free's $1/mo everyday budget
    const meter = new LicenceMeter({} as DurableObjectState, fakeEnv);
    await meter.upsertDevice({
      licenceId: "free-device:taste-test",
      deviceId: "dev-taste-1",
      keyId: "key-taste-1",
      plan: PRODUCT_ID_FREE,
      status: STATUS.ACTIVE,
      periodEnd: 0,
      notAfter: 0,
      monthlyCapMicroUsd: 1_000_000,
      deviceLimit: 1,
      now: hour1,
    });
    const afterTaste = await meter.recordSpend({
      periodId: "2026-12",
      costMicroUsd: 1_000_000,
      frontierMicroUsd: 1_000_000,
      tokens: 25_000,
      inputTokens: 15_000,
      outputTokens: 10_000,
      now: hour1,
    });
    expect(afterTaste.frontierMicroUsd).toBe(1_000_000);
    expect(afterTaste.usedMicroUsd).toBe(1_000_000);
    expect(afterTaste.usedPpm).toBe(0);
    expect(afterTaste.exhausted).toBe(false);
  });
});
