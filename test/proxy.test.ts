import { describe, expect, it, vi } from "vitest";
import { mintVirtualKey, sha256Hex } from "../src/base64";
import {
  FREE_CHAT_RATE_LIMIT,
  FREE_MANAGED_MODEL_ALIAS,
  FREE_MANAGED_MODEL_ID,
  FREE_MAX_COMPLETION_TOKENS,
  FREE_MAX_INPUT_TOKENS,
  FREE_MONTHLY_INPUT_TOKENS,
  FREE_MONTHLY_OUTPUT_TOKENS,
  MANAGED_MODEL_ALIAS,
  MAX_COMPLETION_TOKENS,
  MAX_IMAGE_PROMPT_LENGTH,
  MAX_IMAGE_REQUEST_BODY_BYTES,
  PAID_MAX_INPUT_TOKENS,
  PAID_MAX_REQUEST_TOKENS,
  PRO_MONTHLY_IMAGE_LIMIT,
  PRO_MONTHLY_INPUT_TOKENS,
  PRO_MONTHLY_OUTPUT_TOKENS,
  PRODUCT_ID_FREE,
  PRODUCT_ID_LITE,
  PRODUCT_ID_PRO,
  PRODUCT_ID_ULTRA,
  ULTRA_MANAGED_MODEL_ALIAS,
  DEFAULT_IMAGE_COST_MICRO_USD,
  PLAN_FREE,
  PLAN_LITE,
  PLAN_PRO,
  STATUS,
} from "../src/constants";
import { LicenceMeter, callLicenceMeter } from "../src/licence-meter";
import type { LicenceUsageSummary } from "../src/licence-meter";
import type { Env, ProxyConfig } from "../src/config";
import { readConfig } from "../src/config";
import {
  clientVisibleModel,
  handleChatCompletions,
  handleImageGenerations,
  handleModels,
  isAllowedModel,
  PRO_FLAGSHIP_MAX_INPUT_TOKENS,
  PRO_ROUTE_HEADER,
  resolveProOverflowActive,
  rewriteUpstreamBody,
  UPSTREAM_RATE_LIMIT_DEFAULT_WAIT_MS,
  UPSTREAM_RATE_LIMIT_RETRIES,
  upstreamRetryDelayMs,
  upstreamTargetFor,
} from "../src/proxy";
import { isWellFormedVirtualKey, parseProvisionRequest, presentedKey } from "../src/provision";
import { recordTierUsage } from "../src/quota";
import { getKeyRecord, newKeyRecord, putKeyRecord } from "../src/store";
import { fakeKv } from "./fake-kv";

const config: ProxyConfig = {
  productId: "gestu_pro_monthly",
  basePlanId: "gestu-pro-monthly",
  monthlyTokenLimit: 101_500_000,
  freeMonthlyOutputTokenLimit: FREE_MONTHLY_OUTPUT_TOKENS,
  businessMonthlyTokenLimit: 1_015_000_000,
  allowedPackageNames: ["com.gestu.app"],
  proUpstreamBaseUrl: "https://api.deepseek.com/v1",
  proUpstreamModelId: "deepseek-flash",
  freeUpstreamBaseUrl: "https://api.deepseek.com/v1",
  freeUpstreamModelId: "deepseek-flash",
  exposedModels: [MANAGED_MODEL_ALIAS],
  deviceLimit: 2,
  publicBaseUrl: "https://api.gestu.ca",
  proxyBaseUrl: "https://api.gestu.ca/v1",
  allowedOrigins: [],
  googleOAuthTokenUrl: "https://oauth2.googleapis.com/token",
  googlePlayApiBase: "https://androidpublisher.googleapis.com/androidpublisher/v3",
  rtdnAudience: "",
};

describe("parseProvisionRequest", () => {
  it("accepts the exact body ProProvisionRequest serialises", () => {
    const parsed = parseProvisionRequest({
      productId: "gestu_pro_monthly",
      packageName: "com.gestu.app",
      purchaseTokens: ["tok-a", "tok-b"],
      deviceId: "device-1",
      obfuscatedAccountId: "obf-1",
      appVersion: "1.4.2",
    });
    expect(parsed).toEqual({
      productId: "gestu_pro_monthly",
      packageName: "com.gestu.app",
      purchaseTokens: ["tok-a", "tok-b"],
      deviceId: "device-1",
      obfuscatedAccountId: "obf-1",
      appVersion: "1.4.2",
    });
  });

  it("applies the client's own defaults for the optional fields", () => {
    const parsed = parseProvisionRequest({
      productId: "gestu_pro_monthly",
      packageName: "com.gestu.app",
      purchaseTokens: ["tok"],
      deviceId: "device-1",
    });
    expect(parsed.obfuscatedAccountId).toBe("");
    expect(parsed.appVersion).toBe("");
  });

  it("rejects a body that is not an object or has no token array", () => {
    expect(() => parseProvisionRequest(null)).toThrow();
    expect(() => parseProvisionRequest([])).toThrow();
    expect(() => parseProvisionRequest({ purchaseTokens: "tok" })).toThrow();
    expect(() => parseProvisionRequest({})).toThrow();
  });

  it("drops non-string and blank tokens rather than failing the whole request", () => {
    const parsed = parseProvisionRequest({ purchaseTokens: ["tok-a", "", "   ", 42, null, "tok-b"] });
    expect(parsed.purchaseTokens).toEqual(["tok-a", "tok-b"]);
  });

  it("caps the token list so a hostile client cannot burn Play API quota", () => {
    const parsed = parseProvisionRequest({
      purchaseTokens: Array.from({ length: 500 }, (_, index) => `tok-${index}`),
    });
    expect(parsed.purchaseTokens).toHaveLength(12);
  });
});

describe("rewriteUpstreamBody", () => {
  it("maps the app's Pro alias onto the DeepSeek Direct model when using default readConfig", () => {
    const defaultConfig = readConfig({ GESTU_ALLOWED_PACKAGE_NAMES: "com.gestu.app" } as Env);
    const { body, upstreamModel } = rewriteUpstreamBody(
      {
        model: MANAGED_MODEL_ALIAS,
        stream: true,
        reasoning_effort: "high",
        thinking: { type: "enabled" },
      },
      defaultConfig,
      { tier: "pro" },
    );
    expect(upstreamModel).toBe("deepseek-flash");
    expect(body["model"]).toBe("deepseek-flash");
    // The provider dialect is the same for both tiers, and Pro gets max reasoning effort.
    expect(body["reasoning_effort"]).toBe("max");
    expect(body["thinking"]).toEqual({ type: "enabled" });
  });

  it("maps the app's Pro alias onto the configured Pro upstream model", () => {
    const { body, upstreamModel } = rewriteUpstreamBody({ model: MANAGED_MODEL_ALIAS, stream: true }, config, {
      tier: "pro",
    });
    expect(upstreamModel).toBe("deepseek-flash");
    expect(body["model"]).toBe("deepseek-flash");
  });

  it("maps both Free model ids onto the configured Free upstream model", () => {
    for (const requested of [FREE_MANAGED_MODEL_ID, FREE_MANAGED_MODEL_ALIAS]) {
      const { body, upstreamModel } = rewriteUpstreamBody(
        { model: requested, stream: true },
        config,
        { tier: "free" },
      );
      expect(upstreamModel, requested).toBe("deepseek-flash");
      expect(body["model"], requested).toBe("deepseek-flash");
    }
  });

  it("forces stream_options.include_usage so usage is always reported", () => {
    const { body } = rewriteUpstreamBody({ model: MANAGED_MODEL_ALIAS, stream: true }, config, { tier: "pro" });
    expect(body["stream_options"]).toEqual({ include_usage: true });
  });

  it("preserves other stream options the client set", () => {
    const { body } = rewriteUpstreamBody(
      { model: MANAGED_MODEL_ALIAS, stream: true, stream_options: { include_usage: false, extra: 1 } },
      config,
      { tier: "pro" },
    );
    expect(body["stream_options"]).toEqual({ include_usage: true, extra: 1 });
  });

  it("does not add stream_options to a non-streaming request, which DeepSeek rejects with 400", () => {
    const { body } = rewriteUpstreamBody({ model: MANAGED_MODEL_ALIAS, stream: false }, config, { tier: "pro" });
    expect(body["stream_options"]).toBeUndefined();
  });

  it("passes every other field through untouched", () => {
    const original = {
      model: MANAGED_MODEL_ALIAS,
      messages: [{ role: "user", content: "hi" }],
      temperature: 0.2,
      tools: [{ type: "function", function: { name: "f" } }],
      stream: true,
    };
    const { body } = rewriteUpstreamBody(original, config, { tier: "pro" });
    expect(body["messages"]).toEqual(original.messages);
    expect(body["temperature"]).toBe(0.2);
    expect(body["tools"]).toEqual(original.tools);
    // The caller's object is never mutated.
    expect(original.model).toBe(MANAGED_MODEL_ALIAS);
  });

  it("leaves a missing model alone rather than inventing one", () => {
    const { body, upstreamModel } = rewriteUpstreamBody({ messages: [] }, config, { tier: "pro" });
    expect(upstreamModel).toBe("");
    expect(body["model"]).toBeUndefined();
  });

  it("ignores a non-boolean stream flag", () => {
    const { body } = rewriteUpstreamBody({ model: MANAGED_MODEL_ALIAS, stream: "true" }, config, { tier: "pro" });
    expect(body["stream_options"]).toBeUndefined();
  });

  it("clamps a Pro max_tokens / max_completion_tokens of 500_000 to the 384_000 output limit", () => {
    const pro = rewriteUpstreamBody({ model: MANAGED_MODEL_ALIAS, max_tokens: 500_000 }, config, {
      tier: "pro",
    });
    expect(pro.body["max_tokens"]).toBe(384_000);

    const proCompletion = rewriteUpstreamBody(
      { model: MANAGED_MODEL_ALIAS, max_completion_tokens: 500_000 },
      config,
      { tier: "pro" },
    );
    expect(proCompletion.body["max_completion_tokens"]).toBe(384_000);

    const proWithin = rewriteUpstreamBody({ model: MANAGED_MODEL_ALIAS, max_tokens: 100_000 }, config, {
      tier: "pro",
    });
    expect(proWithin.body["max_tokens"]).toBe(100_000);
  });

  it("clamps the outbound max_tokens to the tier ceiling (384_000 Pro, 96_000 Free)", () => {
    const pro = rewriteUpstreamBody({ model: MANAGED_MODEL_ALIAS, max_tokens: 1_000_000 }, config, {
      tier: "pro",
    });
    expect(pro.body["max_tokens"]).toBe(MAX_COMPLETION_TOKENS);

    const free = rewriteUpstreamBody({ model: FREE_MANAGED_MODEL_ID, max_tokens: 1_000_000 }, config, {
      tier: "free",
    });
    expect(free.body["max_tokens"]).toBe(FREE_MAX_COMPLETION_TOKENS);

    const freeCompletion = rewriteUpstreamBody(
      { model: FREE_MANAGED_MODEL_ID, max_completion_tokens: 1_000_000 },
      config,
      { tier: "free" },
    );
    expect(freeCompletion.body["max_completion_tokens"]).toBe(FREE_MAX_COMPLETION_TOKENS);
  });

  it("locks Free thinking to high effort whatever depth the client names", () => {
    const { body } = rewriteUpstreamBody(
      {
        model: FREE_MANAGED_MODEL_ID,
        thinking: { type: "enabled", budget_tokens: 8_000 },
        reasoning_effort: "max",
      },
      config,
      { tier: "free" },
    );
    expect(body["thinking"]).toEqual({ type: "enabled", budget_tokens: 8_000 });
    expect(body["reasoning_effort"]).toBe("high");
  });

  it("Free/Lite on DeepSeek Direct: keeps an enabled thinking object, otherwise sends {type:'enabled'}", () => {
    const cases: Array<{ label: string; thinking: unknown; expected: unknown }> = [
      {
        label: "enabled with budget_tokens is kept as sent",
        thinking: { type: "enabled", budget_tokens: 8_000 },
        expected: { type: "enabled", budget_tokens: 8_000 },
      },
      { label: "disabled becomes enabled", thinking: { type: "disabled" }, expected: { type: "enabled" } },
      { label: "another type becomes enabled", thinking: { type: "adaptive" }, expected: { type: "enabled" } },
      { label: "missing becomes enabled", thinking: undefined, expected: { type: "enabled" } },
      { label: "null becomes enabled", thinking: null, expected: { type: "enabled" } },
    ];
    for (const tier of ["free", "lite"] as const) {
      const model = tier === "free" ? FREE_MANAGED_MODEL_ID : MANAGED_MODEL_ALIAS;
      for (const c of cases) {
        const { body } = rewriteUpstreamBody(
          {
            model,
            messages: [{ role: "user", content: "hi" }],
            ...(c.thinking === undefined ? {} : { thinking: c.thinking }),
          } as never,
          config,
          { tier, mode: "normal" },
        );
        expect(body["thinking"], `${tier} ${c.label}`).toEqual(c.expected);
        expect(body["reasoning_effort"], `${tier} ${c.label}`).toBe("high");
      }
    }
  });

  it("Pro on GPT-6.2 Sol: maximum high by default, honours medium/low/off when the client asks", () => {
    const solConfig: ProxyConfig = {
      ...config,
      proUpstreamBaseUrl: "https://example-resource.services.ai.azure.com/openai/v1",
      proUpstreamModelId: "gpt-6.2-sol-Pro",
    };
    const run = (extra: Record<string, unknown>) =>
      rewriteUpstreamBody(
        { model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }], ...extra } as never,
        solConfig,
        { tier: "pro", mode: "normal" },
      ).body;

    expect(run({})["reasoning_effort"]).toBe("high");
    expect(run({ reasoning_effort: "high" })["reasoning_effort"]).toBe("high");
    expect(run({ reasoning_effort: "max" })["reasoning_effort"]).toBe("high");
    expect(run({ reasoning_effort: "medium" })["reasoning_effort"]).toBe("medium");
    expect(run({ reasoning_effort: "low" })["reasoning_effort"]).toBe("low");

    // An explicit off (thinking disabled) on Pro honours the client at the lowest GPT effort.
    const off = run({ thinking: { type: "disabled" }, reasoning_effort: "high" });
    expect(off["thinking"]).toBeUndefined();
    expect(off["reasoning_effort"]).toBe("low");
  });

  it("leaves max_tokens unset when omitted in normal mode, defaults Free to high reasoning, and defaults Pro to max reasoning", () => {
    const freeDefault = rewriteUpstreamBody(
      { model: FREE_MANAGED_MODEL_ID, messages: [{ role: "user", content: "hi" }] },
      config,
      { tier: "free", mode: "normal" },
    );
    expect(freeDefault.body["thinking"]).toEqual({ type: "enabled" });
    expect(freeDefault.body["reasoning_effort"]).toBe("high");
    expect(freeDefault.body["max_tokens"]).toBeUndefined();
    expect(freeDefault.body["max_completion_tokens"]).toBeUndefined();

    const proDefault = rewriteUpstreamBody(
      { model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }] },
      config,
      { tier: "pro", mode: "normal" },
    );
    expect(proDefault.body["thinking"]).toEqual({ type: "enabled" });
    expect(proDefault.body["reasoning_effort"]).toBe("max");
    expect(proDefault.body["max_tokens"]).toBeUndefined();
    expect(proDefault.body["max_completion_tokens"]).toBeUndefined();
  });

  it("honours an explicit request to turn thinking off on Pro, but forces Free/Lite thinking on at high", () => {
    // Pro: an explicit "off" is the user's decision.
    const pro = rewriteUpstreamBody(
      { model: MANAGED_MODEL_ALIAS, thinking: { type: "disabled" }, reasoning_effort: "high" },
      config,
      { tier: "pro", mode: "normal" },
    );
    expect(pro.body["thinking"]).toEqual({ type: "disabled" });
    expect(pro.body["reasoning_effort"]).toBeUndefined();

    // Free and Lite always think at high in normal mode, even if the client sends "off":
    // released apps send "off" for every Free turn, which is a plan clamp, not a user choice.
    for (const tier of ["free", "lite"] as const) {
      const requested = tier === "free" ? FREE_MANAGED_MODEL_ID : MANAGED_MODEL_ALIAS;
      const { body } = rewriteUpstreamBody(
        { model: requested, thinking: { type: "disabled" }, reasoning_effort: "high" },
        config,
        { tier, mode: "normal" },
      );
      expect(body["thinking"], tier).toEqual({ type: "enabled" });
      expect(body["reasoning_effort"], tier).toBe("high");
    }
  });

  it("serves a Pro request at max and keeps the thinking config in normal mode", () => {
    const { body } = rewriteUpstreamBody(
      {
        model: MANAGED_MODEL_ALIAS,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 24_000,
        reasoning_effort: "max",
        thinking: { type: "enabled", budget_tokens: 16_000 },
      },
      config,
      { tier: "pro", mode: "normal" },
    );
    expect(body["reasoning_effort"]).toBe("max");
    expect(body["thinking"]).toEqual({ type: "enabled", budget_tokens: 16_000 });
    expect(body["max_tokens"]).toBe(24_000);
  });

  it("serves every Pro depth the client names at max in normal mode, on DeepSeek and Azure", () => {
    const azureConfig: ProxyConfig = {
      ...config,
      proUpstreamBaseUrl: "https://example-resource.services.ai.azure.com/openai/v1",
      proUpstreamModelId: "DeepSeek-V4.1-Flash-1017",
    };
    for (const [label, cfg] of [["deepseek", config], ["azure", azureConfig]] as const) {
      for (const effort of ["low", "medium", "high", "max", "xhigh", undefined]) {
        const { body } = rewriteUpstreamBody(
          {
            model: MANAGED_MODEL_ALIAS,
            messages: [{ role: "user", content: "hi" }],
            ...(effort === undefined ? {} : { reasoning_effort: effort }),
          },
          cfg,
          { tier: "pro", mode: "normal" },
        );
        expect(body["reasoning_effort"], `${label} ${effort ?? "unset"}`).toBe("max");
      }
    }
  });

  it("lowers reasoning_effort to low in reduced mode while keeping thinking enabled", () => {
    const { body } = rewriteUpstreamBody(
      {
        model: MANAGED_MODEL_ALIAS,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 16_384,
        reasoning_effort: "high",
        thinking: { type: "enabled" },
      },
      config,
      { tier: "pro", mode: "reduced" },
    );
    expect(body["thinking"]).toEqual({ type: "enabled" });
    expect(body["reasoning_effort"]).toBe("low");
    expect(body["max_tokens"]).toBe(4_096);
  });

  it("omits DeepSeek thinking object on Azure AI Foundry and uses reasoning_effort=none in reduced mode", () => {
    const azureConfig: ProxyConfig = {
      ...config,
      proUpstreamBaseUrl: "https://example-resource.services.ai.azure.com/openai/v1",
      proUpstreamModelId: "DeepSeek-V4.1-Flash-1017",
      freeUpstreamBaseUrl: "https://example-resource.services.ai.azure.com/openai/v1",
      freeUpstreamModelId: "DeepSeek-V4.1-Flash-1017",
    };

    const freeNormal = rewriteUpstreamBody(
      {
        model: FREE_MANAGED_MODEL_ID,
        messages: [{ role: "user", content: "hi" }],
        thinking: { type: "enabled" },
        reasoning_effort: "high",
      },
      azureConfig,
      { tier: "free", mode: "normal" },
    );
    expect(freeNormal.body["model"]).toBe("DeepSeek-V4.1-Flash-1017");
    expect(freeNormal.body["thinking"]).toBeUndefined();
    expect(freeNormal.body["reasoning_effort"]).toBe("high");

    const proReduced = rewriteUpstreamBody(
      {
        model: MANAGED_MODEL_ALIAS,
        messages: [{ role: "user", content: "hi" }],
        reasoning_effort: "high",
        thinking: { type: "enabled" },
      },
      azureConfig,
      { tier: "pro", mode: "reduced" },
    );
    expect(proReduced.body["thinking"]).toBeUndefined();
    expect(proReduced.body["reasoning_effort"]).toBe("none");
    expect(proReduced.body["max_tokens"]).toBe(4_096);
  });
});

describe("isAllowedModel / clientVisibleModel", () => {
  it("keeps each tier's ids separate", () => {
    expect(isAllowedModel(MANAGED_MODEL_ALIAS, config, "pro")).toBe(true);
    expect(isAllowedModel("deepseek-flash", config, "pro")).toBe(false);
    expect(isAllowedModel("deepseek-flash", { ...config, exposedModels: ["deepseek-flash"] }, "pro")).toBe(true);

    expect(isAllowedModel(FREE_MANAGED_MODEL_ID, config, "free")).toBe(true);
    expect(isAllowedModel(FREE_MANAGED_MODEL_ALIAS, config, "free")).toBe(true);
    // A Free key cannot ask for the Pro alias, and a Pro key cannot ask for the Free model.
    expect(isAllowedModel(MANAGED_MODEL_ALIAS, config, "free")).toBe(false);
    expect(isAllowedModel(FREE_MANAGED_MODEL_ID, config, "pro")).toBe(false);
  });

  it("refuses an arbitrary model id", () => {
    expect(isAllowedModel("gpt-4o", config, "pro")).toBe(false);
    expect(isAllowedModel("gpt-4o", config, "free")).toBe(false);
    expect(isAllowedModel("", config, "pro")).toBe(false);
    expect(isAllowedModel("", config, "free")).toBe(false);
  });

  it("echoes the client's own id back, never the upstream's", () => {
    expect(clientVisibleModel(MANAGED_MODEL_ALIAS, "pro")).toBe(MANAGED_MODEL_ALIAS);
    expect(clientVisibleModel(FREE_MANAGED_MODEL_ID, "free")).toBe(FREE_MANAGED_MODEL_ID);
    expect(clientVisibleModel(FREE_MANAGED_MODEL_ALIAS, "free")).toBe(FREE_MANAGED_MODEL_ALIAS);
    expect(clientVisibleModel("", "free")).toBe(FREE_MANAGED_MODEL_ID);
    expect(clientVisibleModel("", "pro")).toBe(MANAGED_MODEL_ALIAS);
  });
});

describe("handleModels", () => {
  it("advertises both managed tiers without naming a provider", async () => {
    const response = handleModels({} as Env, config);
    const body = (await response.json()) as { data: Array<{ id: string; owned_by: string }> };
    const ids = body.data.map((entry) => entry.id);
    expect(ids).toContain(MANAGED_MODEL_ALIAS);
    expect(ids).toContain(FREE_MANAGED_MODEL_ID);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of body.data) expect(entry.owned_by).toBe("gestu");
    expect(JSON.stringify(body).toLowerCase()).not.toContain("deepseek");
  });
});

describe("presentedKey", () => {
  const request = (headers: Record<string, string>): Request =>
    new Request("https://api.gestu.ca/v1/chat/completions", { method: "POST", headers });

  it("prefers the app's own subscription header", () => {
    expect(
      presentedKey(request({ "X-Gestu-Subscription": "msk_from-header", authorization: "Bearer msk_from-bearer" })),
    ).toBe("msk_from-header");
  });

  it("accepts a bearer token, which is how the app's managed route authenticates", () => {
    expect(presentedKey(request({ authorization: "Bearer msk_bearer" }))).toBe("msk_bearer");
    expect(presentedKey(request({ authorization: "bearer msk_lower" }))).toBe("msk_lower");
  });

  it("returns empty when nothing was presented", () => {
    expect(presentedKey(request({}))).toBe("");
    expect(presentedKey(request({ authorization: "Basic abc" }))).toBe("");
    expect(presentedKey(request({ "X-Gestu-Subscription": "   " }))).toBe("");
  });
});

describe("Pro routing: flagship vs everyday (upstreamTargetFor / resolveProOverflowActive)", () => {
  const routingEnv = {
    UPSTREAM_API_KEY: "flagship-secret",
    GEMINI_FREE_API_KEY: "free-secret",
    PRO_OVERFLOW_API_KEY: "everyday-secret",
  } as unknown as Env;
  const routingConfig: ProxyConfig = {
    ...config,
    proUpstreamBaseUrl: "https://example-resource.services.ai.azure.com/openai/v1",
    proUpstreamModelId: "gpt-6.2-sol-Pro",
    proOverflowUpstreamBaseUrl: "https://example-resource.services.ai.azure.com/openai/v1",
    proOverflowUpstreamModelId: "DeepSeek-V4.1-Flash-1017",
    proOverflowThresholdMicroUsd: 2_000_000,
  };

  it("uses the flagship model below $2 of chat spend and the everyday model at/after $2", () => {
    expect(resolveProOverflowActive(PLAN_PRO, routingConfig, 1_999_999)).toBe(false);
    expect(resolveProOverflowActive(PLAN_PRO, routingConfig, 2_000_000)).toBe(true);

    const below = upstreamTargetFor(PLAN_PRO, routingEnv, routingConfig, 1_999_999);
    expect(below.modelId).toBe("gpt-6.2-sol-Pro");
    expect(below.isProOverflow).toBeFalsy();

    const at = upstreamTargetFor(PLAN_PRO, routingEnv, routingConfig, 2_000_000);
    expect(at.modelId).toBe("DeepSeek-V4.1-Flash-1017");
    expect(at.isProOverflow).toBe(true);
  });

  it("does not spend the $2 flagship allowance on images", () => {
    // One image is billed at DEFAULT_IMAGE_COST_MICRO_USD on the shared meter but excluded here:
    // $2.00 total including one image is only $1.9765 of chat, so still flagship.
    expect(
      resolveProOverflowActive(PLAN_PRO, routingConfig, 2_000_000, 1),
    ).toBe(false);
    expect(
      upstreamTargetFor(PLAN_PRO, routingEnv, routingConfig, 2_000_000, { imageCount: 1 }).modelId,
    ).toBe("gpt-6.2-sol-Pro");

    // Exactly $2.00 of chat once the image is excluded does overflow.
    const usedWithImage = 2_000_000 + DEFAULT_IMAGE_COST_MICRO_USD;
    expect(resolveProOverflowActive(PLAN_PRO, routingConfig, usedWithImage, 1)).toBe(true);
    expect(
      upstreamTargetFor(PLAN_PRO, routingEnv, routingConfig, usedWithImage, { imageCount: 1 }).modelId,
    ).toBe("DeepSeek-V4.1-Flash-1017");
  });

  it("uses the everyday model only for estimated prompts over 200K tokens", () => {
    expect(PRO_FLAGSHIP_MAX_INPUT_TOKENS).toBe(200_000);
    expect(
      upstreamTargetFor(PLAN_PRO, routingEnv, routingConfig, 0, {
        estimatedInputTokens: PRO_FLAGSHIP_MAX_INPUT_TOKENS,
      }).modelId,
    ).toBe("gpt-6.2-sol-Pro");
    expect(
      upstreamTargetFor(PLAN_PRO, routingEnv, routingConfig, 0, {
        estimatedInputTokens: PRO_FLAGSHIP_MAX_INPUT_TOKENS + 1,
      }).modelId,
    ).toBe("DeepSeek-V4.1-Flash-1017");
  });

  it("uses the everyday model for background work (x-gestu-background hint)", () => {
    expect(upstreamTargetFor(PLAN_PRO, routingEnv, routingConfig, 0, { background: true }).modelId).toBe(
      "DeepSeek-V4.1-Flash-1017",
    );
    expect(upstreamTargetFor(PLAN_PRO, routingEnv, routingConfig, 0, { background: false }).modelId).toBe(
      "gpt-6.2-sol-Pro",
    );
  });

  it("never overflows Free or Lite, and stays on flagship when no everyday upstream is configured", () => {
    for (const tier of [PLAN_FREE, PLAN_LITE] as const) {
      expect(resolveProOverflowActive(tier, routingConfig, 9_000_000, 0)).toBe(false);
      expect(
        upstreamTargetFor(tier, routingEnv, routingConfig, 9_000_000, { background: true }).isProOverflow,
      ).toBeFalsy();
    }
    const noEveryday: ProxyConfig = { ...routingConfig, proOverflowUpstreamBaseUrl: "", proOverflowUpstreamModelId: "" };
    expect(upstreamTargetFor(PLAN_PRO, routingEnv, noEveryday, 9_000_000, { background: true }).modelId).toBe(
      "gpt-6.2-sol-Pro",
    );
  });
});

describe("isWellFormedVirtualKey", () => {
  it("accepts a minted key and refuses everything else", () => {
    expect(isWellFormedVirtualKey(`gsk_${"a".repeat(43)}`)).toBe(true);
    expect(isWellFormedVirtualKey(`msk_${"a".repeat(43)}`)).toBe(true);
    expect(isWellFormedVirtualKey("msk_short")).toBe(false);
    expect(isWellFormedVirtualKey(`sk-${"a".repeat(43)}`)).toBe(false);
  });
});

describe("handleChatCompletions server-enforced moat (Free / Pro)", () => {
  const NOW = Date.UTC(2026, 10, 15, 12, 0, 0);
  const FUTURE = NOW + 30 * 86_400_000;

  interface Seeded {
    kv: ReturnType<typeof fakeKv>;
    env: Env;
    vKey: string;
    meterId: string;
  }

  async function seedKey(productId: string, expiresAtOverride?: number): Promise<Seeded> {
    const kv = fakeKv();
    const vKey = mintVirtualKey();
    const keyId = await sha256Hex(vKey);
    const meterId = productId === PRODUCT_ID_FREE ? `free-device:${keyId}` : keyId;
    const record = newKeyRecord({
      keyId,
      packageName: "com.gestu.app",
      productId,
      obfuscatedAccountId: "",
      // Free keys never expire (unless a test seeds a stored trial expiry); Pro keys carry the paid period.
      expiresAt: expiresAtOverride ?? (productId === PRODUCT_ID_FREE ? 0 : FUTURE),
      status: STATUS.ACTIVE,
      playState: "SUBSCRIPTION_STATE_ACTIVE",
      latestOrderId: "GPA.1",
      deviceId: "dev-1",
      deviceLimit: 2,
      now: NOW,
    });
    await putKeyRecord(kv, { ...record, meterId });
    const env: Env = {
      PRO_KV: kv,
      GESTU_ALLOWED_PACKAGE_NAMES: "com.gestu.app",
      UPSTREAM_API_KEY: "test-pro-upstream",
      UPSTREAM_BASE_URL: "https://api.deepseek.com",
      UPSTREAM_MODEL_ID: "deepseek-flash",
      GEMINI_FREE_API_KEY: "test-free-upstream",
    };
    return { kv, env, vKey, meterId };
  }

  function makeChatReq(vKey: string, bodyObj: unknown, ip = "203.0.113.7"): Request {
    return new Request("https://api.gestu.ca/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${vKey}`,
        "content-type": "application/json",
        "cf-connecting-ip": ip,
      },
      body: JSON.stringify(bodyObj),
    });
  }

  function mockJsonUpstream(capture: (body: Record<string, unknown> | null, url: string) => void): () => void {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      const body = init?.body === undefined ? null : (JSON.parse(String(init.body)) as Record<string, unknown>);
      capture(body, url);
      return new Response(
        JSON.stringify({
          id: "chatcmpl-test",
          model: String(body?.["model"] ?? ""),
          choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    return () => {
      globalThis.fetch = originalFetch;
    };
  }

  const ultraVars = {
    UPSTREAM_BASE_URL: "https://example.services.ai.azure.com/openai/v1",
    ULTRA_UPSTREAM_MODEL_ID: "gpt-6.3-astra-1",
    PRO_OVERFLOW_UPSTREAM_BASE_URL: "https://example.services.ai.azure.com/openai/v1",
    PRO_OVERFLOW_UPSTREAM_MODEL_ID: "deepseek",
    PRO_OVERFLOW_THRESHOLD_MICRO_USD: "1",
    UPSTREAM_FALLBACK_BASE_URL: "https://backup.example.com",
  };

  it.each([
    [{}, "medium"],
    [{ reasoning_effort: "high" }, "high"],
    [{ reasoning_effort: "xhigh", reasoning: { effort: "max" } }, "high"],
    [{ reasoning: { effort: "low" } }, "low"],
    [{ reasoning_effort: "low" }, "low"],
    [{ thinking: { type: "disabled" } }, "low"],
  ] as const)("Ultra caps Azure Responses reasoning for %j", async (options, effort) => {
    const key = await seedKey(PRODUCT_ID_ULTRA);
    const env = { ...key.env, ...ultraVars };
    const calls: unknown[] = [];
    const restore = mockJsonUpstream((body, url) => calls.push({ url, body }));
    try {
      const request = makeChatReq(key.vKey, {
        model: ULTRA_MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "Hi" }], ...options,
      });
      const response = await handleChatCompletions(request, env, readConfig(env), NOW);
      expect(response.status).toBe(200);
      expect(calls).toEqual([{
        url: ultraVars.UPSTREAM_BASE_URL + "/responses",
        body: expect.objectContaining({
          model: ultraVars.ULTRA_UPSTREAM_MODEL_ID, reasoning: { effort }, store: false,
        }),
      }]);
      expect(await response.json()).toMatchObject({ model: ULTRA_MANAGED_MODEL_ALIAS });
    } finally {
      restore();
    }
  });

  it("reserves Ultra and its deployment even when included in exposed models", () => {
    const config = readConfig(ultraVars as Env);
    config.exposedModels = [ULTRA_MANAGED_MODEL_ALIAS, ultraVars.ULTRA_UPSTREAM_MODEL_ID];
    for (const tier of [PLAN_FREE, PLAN_LITE, PLAN_PRO] as const) {
      for (const model of config.exposedModels) expect(isAllowedModel(model, config, tier)).toBe(false);
    }
    expect(isAllowedModel(MANAGED_MODEL_ALIAS, config, "ultra")).toBe(true);
    expect(isAllowedModel(FREE_MANAGED_MODEL_ID, config, "ultra")).toBe(false);
  });

  it.each([
    [PRODUCT_ID_PRO, MANAGED_MODEL_ALIAS, "gpt-6.2-sol-Pro", "high"],
    [PRODUCT_ID_ULTRA, ULTRA_MANAGED_MODEL_ALIAS, "gpt-6.3-astra-1", "max"],
  ] as const)("routes %s by monthly frontier spend with isolated background and outage costs", async (product, alias, model, effort) => {
    const key = await seedKey(product);
    const env: Env = {
      ...key.env, ...ultraVars, UPSTREAM_MODEL_ID: "gpt-6.2-sol-Pro",
      PRO_OVERFLOW_UPSTREAM_MODEL_ID: "DeepSeek-V4.1-Flash-1017",
      PRO_OVERFLOW_THRESHOLD_MICRO_USD: "7000000",
      GESTU_PRICE_TABLE: JSON.stringify({ [model]: { cacheHit: 1, cacheMiss: 1, output: 1 } }),
    };
    const meter = new LicenceMeter({} as DurableObjectState, env);
    env.LICENCE_METER = {
      idFromName: () => "test",
      get: () => meter,
    } as unknown as DurableObjectNamespace;
    const keyId = await sha256Hex(key.vKey);
    const record = await getKeyRecord(key.kv, keyId);
    await putKeyRecord(key.kv, { ...record!, licenceId: "test", deviceId: "dev-1" });
    await meter.upsertDevice({
      licenceId: "test", deviceId: "dev-1", keyId, plan: product, status: STATUS.ACTIVE,
      periodEnd: FUTURE, notAfter: FUTURE, monthlyCapMicroUsd: 6_500_000, deviceLimit: 2, now: NOW,
    });
    const calls: [string, string, string][] = [];
    let outage = false;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push([String(url), body.model, body.reasoning?.effort ?? body.reasoning_effort]);
      if (String(url).endsWith("/responses")) {
        if (outage) return new Response(null, { status: 503 });
        return Response.json({ model, output: [], usage: { input_tokens: 1, output_tokens: 0 } });
      }
      return Response.json({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100 } });
    });
    const send = async (background = false) => {
      const request = makeChatReq(key.vKey, { model: alias, messages: [{ role: "user", content: "test" }] });
      if (background) request.headers.set("x-gestu-background", "1");
      const response = await handleChatCompletions(request, env, readConfig(env), NOW);
      expect(response.status).toBe(200);
      return calls.splice(0);
    };
    const premiumEffort = product === PRODUCT_ID_PRO ? "high" : "medium";
    const premium = [ultraVars.UPSTREAM_BASE_URL + "/responses", model, premiumEffort];
    const deepseek = [ultraVars.UPSTREAM_BASE_URL + "/chat/completions", env.PRO_OVERFLOW_UPSTREAM_MODEL_ID, effort];
    try {
      await meter.recordSpend({ costMicroUsd: 6_999_999, tokens: 1, now: NOW });
      expect(await send(true)).toEqual([deepseek]);
      outage = true;
      expect(await send()).toEqual([premium, deepseek]);
      outage = false;
      expect((await meter.getUsage(undefined, NOW)).frontierMicroUsd).toBe(6_999_999);
      expect(await send()).toEqual([premium]);
      expect((await meter.getUsage(undefined, NOW)).frontierMicroUsd).toBe(7_000_000);
      expect(await send()).toEqual([deepseek]);
      await meter.recordSpend({ costMicroUsd: 4_000_000, frontierMicroUsd: 0, tokens: 1000, now: NOW });
      expect(await send()).toEqual([deepseek]);
      expect(await meter.getUsage(undefined, NOW)).toMatchObject({
        exhausted: false, frontierMicroUsd: 7_000_000, usedPpm: 1_000_000,
      });
      expect((await meter.getUsage(undefined, NOW + 30 * 86400000)).frontierMicroUsd).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("never sends Ultra to the secondary host or silently uses Pro when unconfigured", async () => {
    const key = await seedKey(PRODUCT_ID_ULTRA);
    const env = { ...key.env, ...ultraVars };
    const send = () => handleChatCompletions(
      makeChatReq(key.vKey, { messages: [{ role: "user", content: "Hi" }] }), env, readConfig(env), NOW,
    );
    const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("", { status: 503 }));
    try {
      expect((await send()).status).toBeGreaterThanOrEqual(500);
      expect(upstream).toHaveBeenCalledTimes(2);
      expect(upstream.mock.calls[1]?.[0]).toBe(ultraVars.PRO_OVERFLOW_UPSTREAM_BASE_URL + "/chat/completions");
      env.ULTRA_UPSTREAM_MODEL_ID = "";
      expect((await send()).status).toBe(503);
      expect(upstream).toHaveBeenCalledTimes(2);
    } finally {
      upstream.mockRestore();
    }
  });

  it("Pro route header: flagship by default, everyday for background and >200K-token prompts, absent on Free", async () => {
    const overflowVars = {
      PRO_OVERFLOW_UPSTREAM_BASE_URL: "https://example.services.ai.azure.com/openai/v1",
      PRO_OVERFLOW_UPSTREAM_MODEL_ID: "DeepSeek-V4.1-Flash-1017",
      PRO_OVERFLOW_THRESHOLD_MICRO_USD: "2000000",
    };

    // Default Pro request: flagship model, X-Gestu-Pro-Route: flagship.
    const pro = await seedKey(PRODUCT_ID_PRO);
    const proEnv: Env = { ...pro.env, ...overflowVars };
    let sentModels: string[] = [];
    const restoreFlags = mockJsonUpstream((body) => {
      if (body?.["model"]) sentModels.push(String(body["model"]));
    });
    try {
      const res = await handleChatCompletions(
        makeChatReq(pro.vKey, { model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }] }),
        proEnv,
        readConfig(proEnv),
        NOW,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get(PRO_ROUTE_HEADER)).toBe("flagship");
      expect(sentModels).toEqual(["deepseek-flash"]);

      // Background work (x-gestu-background: 1): everyday model.
      sentModels = [];
      const bgReq = new Request("https://api.gestu.ca/v1/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${pro.vKey}`,
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.7",
          "x-gestu-background": "1",
        },
        body: JSON.stringify({ model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "title please" }] }),
      });
      const bgRes = await handleChatCompletions(bgReq, proEnv, readConfig(proEnv), NOW);
      expect(bgRes.status).toBe(200);
      expect(bgRes.headers.get(PRO_ROUTE_HEADER)).toBe("everyday");
      expect(sentModels).toEqual(["DeepSeek-V4.1-Flash-1017"]);

      // Prompt over 200K estimated tokens: everyday model for that request.
      sentModels = [];
      const bigRes = await handleChatCompletions(
        makeChatReq(pro.vKey, {
          model: MANAGED_MODEL_ALIAS,
          messages: [{ role: "user", content: "x".repeat(810_000) }],
        }),
        proEnv,
        readConfig(proEnv),
        NOW,
      );
      expect(bigRes.status).toBe(200);
      expect(bigRes.headers.get(PRO_ROUTE_HEADER)).toBe("everyday");
      expect(sentModels).toEqual(["DeepSeek-V4.1-Flash-1017"]);
    } finally {
      restoreFlags();
    }

    // Free is not Pro-routed: no route header.
    const free = await seedKey(PRODUCT_ID_FREE);
    const freeEnv: Env = { ...free.env, ...overflowVars };
    const restoreFree = mockJsonUpstream(() => undefined);
    try {
      const res = await handleChatCompletions(
        makeChatReq(free.vKey, { model: FREE_MANAGED_MODEL_ID, messages: [{ role: "user", content: "hi" }] }),
        freeEnv,
        readConfig(freeEnv),
        NOW,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get(PRO_ROUTE_HEADER)).toBeNull();
    } finally {
      restoreFree();
    }
  });

  it("Pro falls back to the everyday model when the flagship returns 429/5xx or no answer", async () => {
    const overflowVars = {
      PRO_OVERFLOW_UPSTREAM_BASE_URL: "https://example.services.ai.azure.com/openai/v1",
      PRO_OVERFLOW_UPSTREAM_MODEL_ID: "DeepSeek-V4.1-Flash-1017",
      PRO_OVERFLOW_THRESHOLD_MICRO_USD: "2000000",
    };
    for (const failure of ["429", "500", "throw"] as const) {
      const pro = await seedKey(PRODUCT_ID_PRO);
      const proEnv: Env = { ...pro.env, ...overflowVars };
      const seenModels: string[] = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockImplementation(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const model = String(body["model"] ?? "");
        seenModels.push(model);
        if (model === "deepseek-flash") {
          if (failure === "throw") throw new Error("flagship unreachable");
          return new Response(JSON.stringify({ error: "busy" }), {
            status: failure === "429" ? 429 : 500,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            id: "chatcmpl-everyday",
            model,
            choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
      try {
        const res = await handleChatCompletions(
          makeChatReq(pro.vKey, { model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }] }),
          proEnv,
          readConfig(proEnv),
          NOW,
        );
        expect(res.status, failure).toBe(200);
        expect(res.headers.get(PRO_ROUTE_HEADER), failure).toBe("everyday");
        expect(seenModels, failure).toEqual(["deepseek-flash", "DeepSeek-V4.1-Flash-1017"]);
      } finally {
        globalThis.fetch = originalFetch;
      }
    }
  });

  it("Free tier: routes to the DeepSeek Direct upstream, clamps max_tokens before the budget check, locks thinking to the default, and enforces the output cap", async () => {
    const { kv, env, vKey, meterId } = await seedKey(PRODUCT_ID_FREE);
    const requestConfig = readConfig(env);

    // 1. A hostile huge max_tokens is clamped BEFORE the pre-flight estimate, so the request
    //    succeeds (it used to be rejected by the per-request budget check) and the outbound body
    //    carries the Free ceiling.
    let sentBody: Record<string, unknown> | null = null;
    let sentUrl = "";
    const restore = mockJsonUpstream((body, url) => {
      sentBody = body;
      sentUrl = url;
    });
    try {
      const res = await handleChatCompletions(
        makeChatReq(vKey, {
          model: FREE_MANAGED_MODEL_ID,
          messages: [{ role: "user", content: "hello" }],
          max_tokens: 500_000,
          reasoning_effort: "high",
          thinking: { type: "enabled", budget_tokens: 4_000 },
        }),
        env,
        requestConfig,
        NOW,
      );
      expect(res.status).toBe(200);
      expect(sentUrl).toContain("api.deepseek.com");
      expect(sentBody!["model"]).toBe("deepseek-flash");
      expect(sentBody!["max_tokens"]).toBe(FREE_MAX_COMPLETION_TOKENS);
      // Free thinking is locked to high effort, whatever the client asked for.
      expect(sentBody!["thinking"]).toEqual({ type: "enabled", budget_tokens: 4_000 });
      expect(sentBody!["reasoning_effort"]).toBe("high");
      // The response body is rewritten back to the public model id, not the upstream's raw id.
      const payload = (await res.json()) as { model: string };
      expect(payload.model).toBe(FREE_MANAGED_MODEL_ID);
      // The quota mirror describes the output allowance the plan advertises.
      expect(res.headers.get("X-Gestu-Quota-Limit")).toBe(String(FREE_MONTHLY_OUTPUT_TOKENS));
      expect(res.headers.get("X-Gestu-Quota-Unit")).toBe("tokens");
    } finally {
      restore();
    }

    // 2. Request body larger than the Free per-request input budget is refused (413).
    const oversizedInputText = "x".repeat((FREE_MAX_INPUT_TOKENS + 100) * 4);
    const bigInputRes = await handleChatCompletions(
      makeChatReq(vKey, { model: FREE_MANAGED_MODEL_ID, messages: [{ role: "user", content: oversizedInputText }] }),
      env,
      requestConfig,
      NOW,
    );
    expect(bigInputRes.status).toBe(413);

    // 3. Enforces the 200,000 monthly output cap (429 + quota headers).
    await recordTierUsage(kv, meterId, 1_000, FREE_MONTHLY_OUTPUT_TOKENS, NOW);
    const outCapRes = await handleChatCompletions(
      makeChatReq(vKey, { model: FREE_MANAGED_MODEL_ID, messages: [{ role: "user", content: "hello" }] }),
      env,
      requestConfig,
      NOW,
    );
    expect(outCapRes.status).toBe(429);
    expect(outCapRes.headers.get("X-Gestu-Quota-Limit")).toBe(String(FREE_MONTHLY_OUTPUT_TOKENS));
    const outCapBody = (await outCapRes.json()) as { error: { code: string; message: string } };
    expect(outCapBody.error.code).toBe("quota_exceeded");
    expect(outCapBody.error.message).toContain("Gestu Free");
    expect(outCapBody.error.message.toLowerCase()).not.toContain("deepseek");
    expect(outCapBody.error.message.toLowerCase()).not.toContain("gemini");

    // 4. Enforces the Free input cost-control cap (429) on a fresh Free key.
    const freeInKey = await seedKey(PRODUCT_ID_FREE);
    await recordTierUsage(freeInKey.kv, freeInKey.meterId, FREE_MONTHLY_INPUT_TOKENS, 100, NOW);
    const inCapRes = await handleChatCompletions(
      makeChatReq(freeInKey.vKey, { model: FREE_MANAGED_MODEL_ID, messages: [{ role: "user", content: "hi" }] }),
      freeInKey.env,
      readConfig(freeInKey.env),
      NOW,
    );
    expect(inCapRes.status).toBe(429);
  });

  it("stops Free KV users at $1 even when the thinking counters are low", async () => {
    const now = Date.UTC(2027, 0, 15);
    const { kv, meterId, vKey, env } = await seedKey(PRODUCT_ID_FREE, FUTURE);
    await recordTierUsage(kv, meterId, 10, 10, now, 0, 999_999);
    await recordTierUsage(kv, meterId, 1, 1, now, 0, 1);
    let called = false;
    const restore = mockJsonUpstream(() => { called = true; });
    try {
      const res = await handleChatCompletions(
        makeChatReq(vKey, { model: FREE_MANAGED_MODEL_ID, messages: [{ role: "user", content: "hi" }] }),
        env, readConfig(env), now,
      );
      expect(res.status).toBe(429);
      expect(called).toBe(false);
    } finally {
      restore();
    }
  });

  it("Free KV keys continue with Low after the thinking thresholds", async () => {
    // Mirrors the LicenceMeter DO degrade test ("Free thinking degrade (2027-01+): token caps
    // switch mode to thinking_low without exhausting") for a KV-backed key with a stored
    // 7-day trial expiry long in the past.
    const NOW_2027 = Date.UTC(2027, 0, 15, 12, 0, 0);
    const TRIAL_EXPIRED = Date.UTC(2026, 10, 22); // trial started 2026-11-15, +7 days

    // At both degrade thresholds post-grace: the request flows (200, not exhausted), thinking
    // is lowered server-side, and the quota headers report the thresholds + thinking_low mode.
    const degraded = await seedKey(PRODUCT_ID_FREE, TRIAL_EXPIRED);
    await recordTierUsage(degraded.kv, degraded.meterId, 1_500_000, 500_000, NOW_2027);
    let sentBody: Record<string, unknown> | null = null;
    const restore = mockJsonUpstream((body) => {
      sentBody = body;
    });
    try {
      const res = await handleChatCompletions(
        makeChatReq(degraded.vKey, {
          model: FREE_MANAGED_MODEL_ID,
          messages: [{ role: "user", content: "hello" }],
          thinking: { type: "enabled" },
          reasoning_effort: "high",
        }),
        degraded.env,
        readConfig(degraded.env),
        NOW_2027,
      );
      expect(res.status).toBe(200);
      expect(sentBody).not.toBeNull();
      expect(sentBody!["thinking"]).toEqual({ type: "enabled" });
      expect(sentBody!["reasoning_effort"]).toBe("low");
      expect(res.headers.get("X-Gestu-Quota-Mode")).toBe("thinking_low");
      expect(res.headers.get("X-Gestu-Quota-Limit")).toBe("500000");
      expect(res.headers.get("X-Gestu-Quota-Input-Limit")).toBe("1500000");
      expect(res.headers.get("X-Gestu-Quota-Output-Limit")).toBe("500000");
    } finally {
      restore();
    }

    // Just under both thresholds post-grace: normal mode, thinking stays on.
    const calm = await seedKey(PRODUCT_ID_FREE, TRIAL_EXPIRED);
    await recordTierUsage(calm.kv, calm.meterId, 1_499_999, 499_999, NOW_2027);
    let calmBody: Record<string, unknown> | null = null;
    const restoreCalm = mockJsonUpstream((body) => {
      calmBody = body;
    });
    try {
      const res = await handleChatCompletions(
        makeChatReq(calm.vKey, {
          model: FREE_MANAGED_MODEL_ID,
          messages: [{ role: "user", content: "hello" }],
          thinking: { type: "enabled" },
        }),
        calm.env,
        readConfig(calm.env),
        NOW_2027,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("X-Gestu-Quota-Mode")).toBe("normal");
      expect(calmBody!["reasoning_effort"]).toBe("high");
    } finally {
      restoreCalm();
    }

    // Pre-grace contrast: the same expired trial in November 2026 (after the 7-day window, before
    // the permanent period from 2026-12) is still refused as expired. In December the request
    // would instead proceed as permanent Free to the (unmocked) upstream and surface as a
    // sanitised 503, which is why this case is pinned to November.
    const legacy = await seedKey(PRODUCT_ID_FREE, TRIAL_EXPIRED);
    const legacyRes = await handleChatCompletions(
      makeChatReq(legacy.vKey, {
        model: FREE_MANAGED_MODEL_ID,
        messages: [{ role: "user", content: "hello" }],
      }),
      legacy.env,
      readConfig(legacy.env),
      Date.UTC(2026, 10, 30, 12, 0, 0),
    );
    expect(legacyRes.status).toBe(403);
    const legacyBody = (await legacyRes.json()) as { error: { message: string } };
    expect(legacyBody.error.message).toMatch(/7-day/i);
  });

  it("Free tier: refuses the Pro alias, applies per-IP+device rate limiting, and requires the Free upstream key", async () => {
    const { env, vKey } = await seedKey(PRODUCT_ID_FREE);
    const requestConfig = readConfig(env);

    // Cross-tier model request is refused by the router, not silently downgraded.
    const wrongModel = await handleChatCompletions(
      makeChatReq(vKey, { model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }] }, "198.51.100.11"),
      env,
      requestConfig,
      NOW,
    );
    expect(wrongModel.status).toBe(404);

    // The Free route fails closed when its own upstream secret is missing.
    const noKeyEnv: Env = { ...env, GEMINI_FREE_API_KEY: undefined };
    const noKey = await handleChatCompletions(
      makeChatReq(
        vKey,
        { model: FREE_MANAGED_MODEL_ID, messages: [{ role: "user", content: "hi" }] },
        "198.51.100.12",
      ),
      noKeyEnv,
      readConfig(noKeyEnv),
      NOW,
    );
    expect(noKey.status).toBe(503);
    const noKeyBody = (await noKey.json()) as { error: { code: string; message: string } };
    expect(noKeyBody.error.code).toBe("server_misconfigured");
    expect(JSON.stringify(noKeyBody).toLowerCase()).not.toContain("gemini");
    expect(JSON.stringify(noKeyBody).toLowerCase()).not.toContain("vendor");

    // FREE_CHAT_RATE_LIMIT requests in the same minute are allowed; the next is the anti-abuse 429 with Retry-After.
    const rateLimitIp = "198.51.100.13";
    const restore = mockJsonUpstream(() => undefined);
    try {
      for (let index = 0; index < FREE_CHAT_RATE_LIMIT; index += 1) {
        const allowed = await handleChatCompletions(
          makeChatReq(
            vKey,
            { model: FREE_MANAGED_MODEL_ID, messages: [{ role: "user", content: "hi" }] },
            rateLimitIp,
          ),
          env,
          requestConfig,
          NOW,
        );
        expect(allowed.status, `request ${index}`).toBe(200);
      }
      const limited = await handleChatCompletions(
        makeChatReq(
          vKey,
          { model: FREE_MANAGED_MODEL_ID, messages: [{ role: "user", content: "hi" }] },
          rateLimitIp,
        ),
        env,
        requestConfig,
        NOW,
      );
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
      const limitedBody = (await limited.json()) as { error: { code: string } };
      expect(limitedBody.error.code).toBe("rate_limited");
      expect(limited.headers.get("X-Gestu-Quota-Limit")).toBe(String(FREE_MONTHLY_OUTPUT_TOKENS));
    } finally {
      restore();
    }
  });

  it("Pro tier: routes to the Pro upstream, serves max thinking at high, and reports uncapped monthly token limits", async () => {
    const { kv, env, vKey, meterId } = await seedKey(PRODUCT_ID_PRO);
    const requestConfig = readConfig(env);

    let sentBody: Record<string, unknown> | null = null;
    let sentUrl = "";
    const restore = mockJsonUpstream((body, url) => {
      sentBody = body;
      sentUrl = url;
    });
    try {
      const res = await handleChatCompletions(
        makeChatReq(vKey, {
          model: MANAGED_MODEL_ALIAS,
          messages: [{ role: "user", content: "deep analysis" }],
          reasoning_effort: "max",
          thinking: { type: "enabled", budget_tokens: 16_000 },
          max_tokens: MAX_COMPLETION_TOKENS,
        }),
        env,
        requestConfig,
        NOW,
      );
      expect(res.status).toBe(200);
      expect(sentUrl).toContain("api.deepseek.com");
      expect(sentBody!["model"]).toBe("deepseek-flash");
      expect(sentBody!["reasoning_effort"]).toBe("max");
      expect(sentBody!["thinking"]).toEqual({ type: "enabled", budget_tokens: 16_000 });
      expect(sentBody!["max_tokens"]).toBe(MAX_COMPLETION_TOKENS);
      const payload = (await res.json()) as { model: string };
      expect(payload.model).toBe(MANAGED_MODEL_ALIAS);
      // Monthly token limits are uncapped (0 = unlimited); the $15.00 dollar valve governs spend.
      expect(res.headers.get("X-Gestu-Quota-Limit")).toBe("0");
    } finally {
      restore();
    }

    // Rejects input beyond PAID_MAX_INPUT_TOKENS (413).
    const oversizedPro = "x".repeat((PAID_MAX_INPUT_TOKENS + 100) * 4);
    const overInput = await handleChatCompletions(
      makeChatReq(vKey, { model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: oversizedPro }] }),
      env,
      requestConfig,
      NOW,
    );
    expect(overInput.status).toBe(413);

    // Monthly token usage is uncapped for Pro: usage past the legacy 1.5M output / 100M input
    // caps still serves (the single-stage $15.00 dollar valve governs spend instead).
    await recordTierUsage(kv, meterId, 1_000, PRO_MONTHLY_OUTPUT_TOKENS, NOW);
    const restore2 = mockJsonUpstream(() => {});
    try {
      const outCapRes = await handleChatCompletions(
        makeChatReq(vKey, { model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }] }),
        env,
        requestConfig,
        NOW,
      );
      expect(outCapRes.status).toBe(200);
      expect(outCapRes.headers.get("X-Gestu-Quota-Limit")).toBe("0");
    } finally {
      restore2();
    }

    const proInKey = await seedKey(PRODUCT_ID_PRO);
    await recordTierUsage(proInKey.kv, proInKey.meterId, PRO_MONTHLY_INPUT_TOKENS, 100, NOW);
    const restore3 = mockJsonUpstream(() => {});
    try {
      const inCapRes = await handleChatCompletions(
        makeChatReq(proInKey.vKey, { model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }] }),
        proInKey.env,
        readConfig(proInKey.env),
        NOW,
      );
      expect(inCapRes.status).toBe(200);
    } finally {
      restore3();
    }
  });

  it("Pro tier: a huge max_tokens is clamped, not rejected by the pre-flight budget", async () => {
    const { env, vKey } = await seedKey(PRODUCT_ID_PRO);
    let sentBody: Record<string, unknown> | null = null;
    const restore = mockJsonUpstream((body) => {
      sentBody = body;
    });
    try {
      const res = await handleChatCompletions(
        makeChatReq(vKey, {
          model: MANAGED_MODEL_ALIAS,
          messages: [{ role: "user", content: "hi" }],
          max_tokens: PAID_MAX_REQUEST_TOKENS * 4,
        }),
        env,
        readConfig(env),
        NOW,
      );
      expect(res.status).toBe(200);
      expect(sentBody!["max_tokens"]).toBe(MAX_COMPLETION_TOKENS);
    } finally {
      restore();
    }
  });

  it("rejects a cancelled-but-paid subscription only once the paid period has ended", async () => {
    const { kv, env, vKey } = await seedKey(PRODUCT_ID_PRO);
    const requestConfig = readConfig(env);
    const record = JSON.parse((await kv.get(`key:${await sha256Hex(vKey)}`))!);
    await putKeyRecord(kv, { ...record, status: STATUS.CANCELED, expiresAt: NOW + 86_400_000 });

    const restore = mockJsonUpstream(() => undefined);
    try {
      const res = await handleChatCompletions(
        makeChatReq(vKey, { model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }] }),
        env,
        requestConfig,
        NOW,
      );
      expect(res.status).toBe(200);
    } finally {
      restore();
    }

    // Past the paid period, the same record is refused with the subscription-inactive 403.
    const expired = await handleChatCompletions(
      makeChatReq(vKey, { model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }] }),
      env,
      requestConfig,
      NOW + 2 * 86_400_000,
    );
    expect(expired.status).toBe(403);
  });

  it("never leaves an unhandled rejection when quota persistence fails after a stream", async () => {
    const { env, vKey } = await seedKey(PRODUCT_ID_PRO);
    // A KV that fails only on the metering writes, after the client response has already started.
    const seeded = (env.PRO_KV as ReturnType<typeof fakeKv>).dump();
    const baseKv = fakeKv();
    for (const [key, value] of seeded) baseKv.dump().set(key, value);
    const failingKv = {
      ...baseKv,
      get: baseKv.get.bind(baseKv),
      delete: baseKv.delete.bind(baseKv),
      list: baseKv.list.bind(baseKv),
      put: async (key: string, value: string, options?: unknown) => {
        if (key.startsWith("quota:")) throw new Error("KV write failed");
        return baseKv.put(key, value, options as never);
      },
    } as unknown as Env["PRO_KV"];
    const streamEnv: Env = { ...env, PRO_KV: failingKv };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"id":"1","model":"deepseek-flash","choices":[{"delta":{"content":"Hi"}}]}\n\n' +
                  'data: {"id":"1","model":"deepseek-flash","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n' +
                  "data: [DONE]\n\n",
              ),
            );
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    );

    const waitUntilPromises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        waitUntilPromises.push(promise);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    try {
      const res = await handleChatCompletions(
        makeChatReq(vKey, {
          model: MANAGED_MODEL_ALIAS,
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
        streamEnv,
        readConfig(streamEnv),
        NOW,
        ctx,
      );
      expect(res.status).toBe(200);
      await res.text();
      expect(waitUntilPromises).toHaveLength(1);
      // The detached meter promise must settle (and swallow/log the failure), never reject.
      await expect(Promise.all(waitUntilPromises)).resolves.toBeDefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("retries a provider rate limit (429) and serves the turn once the provider admits it", async () => {
    const { env, vKey } = await seedKey(PRODUCT_ID_PRO);
    const ok = () =>
      new Response(
        JSON.stringify({
          id: "1",
          model: "deepseek-flash",
          choices: [{ index: 0, message: { role: "assistant", content: "Hi" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const limited = () =>
      new Response(JSON.stringify({ error: { code: "RateLimitReached", message: "slow down" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after-ms": "0" },
      });
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn().mockResolvedValueOnce(limited()).mockResolvedValueOnce(limited()).mockResolvedValueOnce(ok());
    globalThis.fetch = fetchMock;
    try {
      const res = await handleChatCompletions(
        makeChatReq(vKey, { model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }] }),
        env,
        readConfig(env),
        NOW,
      );
      expect(res.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1 + UPSTREAM_RATE_LIMIT_RETRIES);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("gives up after the retry budget and answers busy (503) when the provider keeps rate limiting", async () => {
    const { env, vKey } = await seedKey(PRODUCT_ID_PRO);
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn().mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: { code: "RateLimitReached", message: "slow down" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after-ms": "0" },
        }),
    );
    globalThis.fetch = fetchMock;
    try {
      const res = await handleChatCompletions(
        makeChatReq(vKey, { model: MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }] }),
        env,
        readConfig(env),
        NOW,
      );
      expect(res.status).toBe(503);
      expect(fetchMock).toHaveBeenCalledTimes(1 + UPSTREAM_RATE_LIMIT_RETRIES);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("reads the provider's retry delay and refuses waits longer than the cap", () => {
    const r = (headers: Record<string, string>) => new Response(null, { status: 429, headers });
    expect(upstreamRetryDelayMs(r({ "retry-after-ms": "250" }))).toBe(250);
    expect(upstreamRetryDelayMs(r({ "retry-after": "2" }))).toBe(2_000);
    expect(upstreamRetryDelayMs(r({}))).toBe(UPSTREAM_RATE_LIMIT_DEFAULT_WAIT_MS);
    expect(upstreamRetryDelayMs(r({ "retry-after": "60" }))).toBeNull();
  });

  it("POST /v1/images/generations: blocks Free tier (403), fails closed without IMAGE_GEN_API_KEY (503), and forwards Pro requests with bearer secret", async () => {
    const freeSeed = await seedKey(PRODUCT_ID_FREE);
    const freeRes = await handleImageGenerations(
      new Request("https://api.gestu.ca/v1/images/generations", {
        method: "POST",
        headers: { authorization: `Bearer ${freeSeed.vKey}`, "content-type": "application/json" },
        body: JSON.stringify({ prompt: "Mars horizon" }),
      }),
      { ...freeSeed.env, IMAGE_GEN_API_KEY: "img-secret-123" },
      readConfig(freeSeed.env),
      NOW,
    );
    expect(freeRes.status).toBe(403);

    const proSeed = await seedKey(PRODUCT_ID_PRO);
    const noSecretRes = await handleImageGenerations(
      new Request("https://api.gestu.ca/v1/images/generations", {
        method: "POST",
        headers: { authorization: `Bearer ${proSeed.vKey}`, "content-type": "application/json" },
        body: JSON.stringify({ prompt: "Mars horizon" }),
      }),
      proSeed.env,
      readConfig(proSeed.env),
      NOW,
    );
    expect(noSecretRes.status).toBe(503);

    let capturedAuth = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      capturedAuth = headers.get("authorization") ?? "";
      return new Response(JSON.stringify({ created: 1, data: [{ b64_json: "aGVsbG8=" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      const proEnv: Env = { ...proSeed.env, IMAGE_GEN_API_KEY: "img-secret-123" };
      const proRes = await handleImageGenerations(
        new Request("https://api.gestu.ca/v1/images/generations", {
          method: "POST",
          headers: { authorization: `Bearer ${proSeed.vKey}`, "content-type": "application/json" },
          body: JSON.stringify({ prompt: "Mars horizon", response_format: "b64_json" }),
        }),
        proEnv,
        readConfig(proEnv),
        NOW,
      );
      expect(proRes.status).toBe(200);
      expect(capturedAuth).toBe("Bearer img-secret-123");
      expect(proRes.headers.get("X-Gestu-Image-Quota-Used")).toBe("1");
      expect(proRes.headers.get("X-Gestu-Quota-Input-Used")).toBe("0");
      expect(proRes.headers.get("X-Gestu-Quota-Output-Used")).toBe("0");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("POST /v1/images/generations: calls the image worker over the IMAGE_GEN service binding, never public fetch", async () => {
    const proSeed = await seedKey(PRODUCT_ID_PRO);
    const originalFetch = globalThis.fetch;
    const publicFetch = vi.fn();
    globalThis.fetch = publicFetch;
    let captured: Request | null = null;
    const binding = {
      fetch: vi.fn().mockImplementation(async (req: Request) => {
        captured = req;
        return new Response(JSON.stringify({ created: 1, data: [{ b64_json: "aGVsbG8=" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    } as unknown as Fetcher;
    try {
      const proEnv: Env = { ...proSeed.env, IMAGE_GEN_API_KEY: "img-secret-123", IMAGE_GEN: binding };
      const res = await handleImageGenerations(
        new Request("https://api.gestu.ca/v1/images/generations", {
          method: "POST",
          headers: {
            authorization: `Bearer ${proSeed.vKey}`,
            "content-type": "application/json",
            "CF-Connecting-IP": "203.0.113.9",
          },
          body: JSON.stringify({ prompt: "Mars horizon", response_format: "b64_json" }),
        }),
        proEnv,
        readConfig(proEnv),
        NOW,
      );
      expect(res.status).toBe(200);
      expect(publicFetch).not.toHaveBeenCalled();
      expect(captured!.method).toBe("POST");
      expect(captured!.headers.get("authorization")).toBe("Bearer img-secret-123");
      expect(captured!.headers.get("x-forwarded-for")).toBe("203.0.113.9");
      expect(await captured!.json()).toMatchObject({ prompt: "Mars horizon" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("POST /v1/images/generations: blocks Lite tier (403), enforces 64 KiB body cap (413), prompt <= 2000 & n === 1 (400)", async () => {
    const liteSeed = await seedKey(PRODUCT_ID_LITE);
    const liteRes = await handleImageGenerations(
      new Request("https://api.gestu.ca/v1/images/generations", {
        method: "POST",
        headers: { authorization: `Bearer ${liteSeed.vKey}`, "content-type": "application/json" },
        body: JSON.stringify({ prompt: "Nordic coast" }),
      }),
      { ...liteSeed.env, IMAGE_GEN_API_KEY: "img-secret-123" },
      readConfig(liteSeed.env),
      NOW,
    );
    expect(liteRes.status).toBe(403);
    const liteBody = (await liteRes.json()) as { error: { code: string } };
    expect(liteBody.error.code).toBe("subscription_inactive");

    const proSeed = await seedKey(PRODUCT_ID_PRO);
    const proEnv: Env = {
      ...proSeed.env,
      IMAGE_GEN_API_KEY: "img-secret-123",
      PRO_IMAGE_RATE_LIMITER: { limit: async () => ({ success: true }) },
    };

    const oversized = await handleImageGenerations(
      new Request("https://api.gestu.ca/v1/images/generations", {
        method: "POST",
        headers: { authorization: `Bearer ${proSeed.vKey}`, "content-type": "application/json" },
        body: JSON.stringify({ prompt: "x".repeat(MAX_IMAGE_REQUEST_BODY_BYTES + 100) }),
      }),
      proEnv,
      readConfig(proEnv),
      NOW,
    );
    expect(oversized.status).toBe(413);

    const tooLongPrompt = await handleImageGenerations(
      new Request("https://api.gestu.ca/v1/images/generations", {
        method: "POST",
        headers: { authorization: `Bearer ${proSeed.vKey}`, "content-type": "application/json" },
        body: JSON.stringify({ prompt: "a".repeat(MAX_IMAGE_PROMPT_LENGTH + 1) }),
      }),
      proEnv,
      readConfig(proEnv),
      NOW,
    );
    expect(tooLongPrompt.status).toBe(400);

    const multiN = await handleImageGenerations(
      new Request("https://api.gestu.ca/v1/images/generations", {
        method: "POST",
        headers: { authorization: `Bearer ${proSeed.vKey}`, "content-type": "application/json" },
        body: JSON.stringify({ prompt: "Sunset", n: 4 }),
      }),
      proEnv,
      readConfig(proEnv),
      NOW,
    );
    expect(multiN.status).toBe(400);
  });

  it("POST /v1/images/generations: meters costMicroUsd + imageCount atomically in LicenceMeter DO, forwards normal mode under the single-stage valve, uses PRO_IMAGE_RATE_LIMITER with 0 KV writes, and leaves moderation unbilled", async () => {
    const kv = fakeKv();
    const putSpy = vi.spyOn(kv, "put");
    const instances = new Map<string, LicenceMeter>();
    const env: Env = {
      PRO_KV: kv,
      GESTU_ALLOWED_PACKAGE_NAMES: "com.gestu.app",
      UPSTREAM_API_KEY: "sk-upstream",
      IMAGE_GEN_API_KEY: "img-secret-123",
    };
    env.LICENCE_METER = {
      idFromName(name: string): DurableObjectId {
        return { toString: () => name, equals: (o: DurableObjectId) => o.toString() === name } as DurableObjectId;
      },
      get(id: DurableObjectId): DurableObjectStub {
        const key = id.toString();
        let inst = instances.get(key);
        if (!inst) {
          inst = new LicenceMeter({} as DurableObjectState, env);
          instances.set(key, inst);
        }
        return inst as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace;

    const rateLimiterCalls: string[] = [];
    env.PRO_IMAGE_RATE_LIMITER = {
      limit: async ({ key }: { key: string }) => {
        rateLimiterCalls.push(key);
        return { success: true };
      },
    };

    const vKey = mintVirtualKey();
    const keyId = await sha256Hex(vKey);
    const licenceId = "lic_pro_img_1";
    await putKeyRecord(kv, {
      ...newKeyRecord({
        keyId,
        packageName: "com.gestu.app",
        productId: PRODUCT_ID_PRO,
        obfuscatedAccountId: licenceId,
        expiresAt: NOW + 30 * 86_400_000,
        status: STATUS.ACTIVE,
        playState: "",
        latestOrderId: "",
        deviceId: "dev-1",
        deviceLimit: 2,
        now: NOW,
      }),
      licenceId,
    });
    await callLicenceMeter(env.LICENCE_METER, licenceId, "upsertDevice", {
      licenceId,
      deviceId: "dev-1",
      keyId,
      status: STATUS.ACTIVE,
      plan: PRODUCT_ID_PRO,
      periodEnd: NOW + 30 * 86_400_000,
      notAfter: NOW + 30 * 86_400_000,
      monthlyCapMicroUsd: 6_500_000, // single-stage $6.50 hard valve
      deviceLimit: 2,
      now: NOW,
    });

    // Clear spy counts from seeding — image requests themselves must perform 0 KV writes!
    putSpy.mockClear();

    const seenModes: string[] = [];
    let nextResponse: () => Response = () =>
      new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
        status: 200,
        headers: {
          "content-type": "image/jpeg",
          "X-Internal-Cost-Micro-Usd": "21936",
          "X-Internal-Images-Count": "1",
          "X-Internal-Provider-Used": "primary",
        },
      });
    env.IMAGE_GEN = {
      fetch: vi.fn().mockImplementation(async (req: Request) => {
        seenModes.push(req.headers.get("X-Gestu-Quota-Mode") ?? "");
        return nextResponse();
      }),
    } as unknown as Fetcher;

    // 1. Successful image: charges 21,936 µUSD + imageCount = 1 in DO, 0 KV writes, strips internal headers
    const r1 = await handleImageGenerations(
      new Request("https://api.gestu.ca/v1/images/generations", {
        method: "POST",
        headers: { authorization: `Bearer ${vKey}`, "content-type": "application/json" },
        body: JSON.stringify({ prompt: "Cedar desk in morning sun" }),
      }),
      env,
      readConfig(env),
      NOW,
    );
    expect(r1.status).toBe(200);
    expect(r1.headers.get("X-Gestu-Image-Quota-Used")).toBe("1");
    expect(r1.headers.get("X-Gestu-Image-Quota-Limit")).toBe(String(PRO_MONTHLY_IMAGE_LIMIT));
    expect(r1.headers.get("X-Internal-Cost-Micro-Usd")).toBeNull();
    expect(r1.headers.get("X-Internal-Provider-Used")).toBeNull();
    expect(seenModes[0]).toBe("normal");
    expect(rateLimiterCalls).toHaveLength(1);
    expect(putSpy).not.toHaveBeenCalled();

    const usage1 = await callLicenceMeter<LicenceUsageSummary>(env.LICENCE_METER, licenceId, "getUsage", { now: NOW });
    expect(usage1.usedMicroUsd).toBe(21_936);
    expect(usage1.imageCount).toBe(1);

    // 2. Moderation 400: 0 quota & 0 spend charged
    nextResponse = () =>
      new Response(
        JSON.stringify({ error: { code: "content_policy_violation", message: "blocked" } }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    const rMod = await handleImageGenerations(
      new Request("https://api.gestu.ca/v1/images/generations", {
        method: "POST",
        headers: { authorization: `Bearer ${vKey}`, "content-type": "application/json" },
        body: JSON.stringify({ prompt: "disallowed content" }),
      }),
      env,
      readConfig(env),
      NOW,
    );
    expect(rMod.status).toBe(400);
    expect(((await rMod.json()) as { error: { code: string } }).error.code).toBe("content_policy_violation");
    const usageAfterMod = await callLicenceMeter<LicenceUsageSummary>(env.LICENCE_METER, licenceId, "getUsage", {
      now: NOW,
    });
    expect(usageAfterMod.usedMicroUsd).toBe(21_936);
    expect(usageAfterMod.imageCount).toBe(1);

    // 3. Push spend toward the single-stage $6.50 valve via chat spend -> still normal mode
    //    (no reduced stage anymore)
    await callLicenceMeter(env.LICENCE_METER, licenceId, "recordSpend", {
      costMicroUsd: 5_000_000,
      tokens: 1000,
      now: NOW,
    });
    nextResponse = () =>
      new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
        status: 200,
        headers: {
          "content-type": "image/jpeg",
          "X-Internal-Cost-Micro-Usd": "0",
          "X-Internal-Images-Count": "1",
          "X-Internal-Provider-Used": "fallback",
        },
      });
    const rReduced = await handleImageGenerations(
      new Request("https://api.gestu.ca/v1/images/generations", {
        method: "POST",
        headers: { authorization: `Bearer ${vKey}`, "content-type": "application/json" },
        body: JSON.stringify({ prompt: "Coastal mist" }),
      }),
      env,
      readConfig(env),
      NOW,
    );
    expect(rReduced.status).toBe(200);
    expect(seenModes[2]).toBe("normal");
    expect(rReduced.headers.get("X-Gestu-Image-Quota-Used")).toBe("2");
    expect(putSpy).not.toHaveBeenCalled();

    // 4. Push spend past the $6.50 hard valve -> blocked with 429 quota_exceeded
    await callLicenceMeter(env.LICENCE_METER, licenceId, "recordSpend", {
      costMicroUsd: 2_000_000,
      tokens: 1000,
      now: NOW,
    });
    const rHardCap = await handleImageGenerations(
      new Request("https://api.gestu.ca/v1/images/generations", {
        method: "POST",
        headers: { authorization: `Bearer ${vKey}`, "content-type": "application/json" },
        body: JSON.stringify({ prompt: "Blocked over hard cap" }),
      }),
      env,
      readConfig(env),
      NOW,
    );
    expect(rHardCap.status).toBe(429);

    // 5. Monthly 50-image cap enforced atomically via LicenceMeter DO
    const licCapId = "lic_pro_img_50";
    const vKey2 = mintVirtualKey();
    const keyId2 = await sha256Hex(vKey2);
    await putKeyRecord(kv, {
      ...newKeyRecord({
        keyId: keyId2,
        packageName: "com.gestu.app",
        productId: PRODUCT_ID_PRO,
        obfuscatedAccountId: licCapId,
        expiresAt: NOW + 30 * 86_400_000,
        status: STATUS.ACTIVE,
        playState: "",
        latestOrderId: "",
        deviceId: "dev-2",
        deviceLimit: 2,
        now: NOW,
      }),
      licenceId: licCapId,
    });
    await callLicenceMeter(env.LICENCE_METER, licCapId, "upsertDevice", {
      licenceId: licCapId,
      deviceId: "dev-2",
      keyId: keyId2,
      status: STATUS.ACTIVE,
      plan: PRODUCT_ID_PRO,
      periodEnd: NOW + 30 * 86_400_000,
      notAfter: NOW + 30 * 86_400_000,
      monthlyCapMicroUsd: 10_000_000,
      deviceLimit: 2,
      now: NOW,
    });
    await callLicenceMeter(env.LICENCE_METER, licCapId, "recordImageSpend", {
      costMicroUsd: 0,
      imageCount: PRO_MONTHLY_IMAGE_LIMIT,
      now: NOW,
    });
    const rCap = await handleImageGenerations(
      new Request("https://api.gestu.ca/v1/images/generations", {
        method: "POST",
        headers: { authorization: `Bearer ${vKey2}`, "content-type": "application/json" },
        body: JSON.stringify({ prompt: "Image 51 should be refused" }),
      }),
      env,
      readConfig(env),
      NOW,
    );
    expect(rCap.status).toBe(429);
    expect(rCap.headers.get("X-Gestu-Image-Quota-Used")).toBe(String(PRO_MONTHLY_IMAGE_LIMIT));
  });

  it("POST /v1/images/generations: honors caller.exempt (GESTU_UNLIMITED_KEY bypasses rate limiter and image quota)", async () => {
    const kv = fakeKv();
    const putSpy = vi.spyOn(kv, "put");
    const rateLimiter = { limit: vi.fn().mockResolvedValue({ success: false }) };
    const binding = {
      fetch: vi.fn().mockResolvedValue(
        new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
          status: 200,
          headers: {
            "content-type": "image/jpeg",
            "X-Internal-Cost-Micro-Usd": "21936",
            "X-Internal-Images-Count": "1",
          },
        }),
      ),
    } as unknown as Fetcher;
    const env: Env = {
      PRO_KV: kv,
      GESTU_ALLOWED_PACKAGE_NAMES: "com.gestu.app",
      GESTU_UNLIMITED_KEY: "op-master-key-xyz",
      IMAGE_GEN_API_KEY: "img-secret-123",
      PRO_IMAGE_RATE_LIMITER: rateLimiter,
      IMAGE_GEN: binding,
    };

    const res = await handleImageGenerations(
      new Request("https://api.gestu.ca/v1/images/generations", {
        method: "POST",
        headers: { authorization: "Bearer op-master-key-xyz", "content-type": "application/json" },
        body: JSON.stringify({ prompt: "Operator smoke test" }),
      }),
      env,
      readConfig(env),
      NOW,
    );
    expect(res.status).toBe(200);
    expect(rateLimiter.limit).not.toHaveBeenCalled();
    expect(putSpy).not.toHaveBeenCalled();
    expect(res.headers.get("X-Gestu-Image-Quota-Used")).toBe("0");
  });
});
