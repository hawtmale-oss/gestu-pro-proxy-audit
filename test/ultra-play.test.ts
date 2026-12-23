import { describe, expect, it, vi } from "vitest";
import { handleRtdn } from "../src/api";
import { verifyAppleTransaction } from "../src/apple";
import { base64UrlEncode, utf8 } from "../src/base64";
import type { Env, ProxyConfig } from "../src/config";
import {
  PLAN_ULTRA,
  PRODUCT_ID_PRO,
  PRODUCT_ID_ULTRA,
  PRODUCT_ID_ULTRA_YEARLY,
  STATUS,
  tierForProductId,
  ULTRA_MANAGED_MODEL_ALIAS,
} from "../src/constants";
import { importSigningKey, signRs256Jwt } from "../src/crypto";
import { resetGoogleJwksCacheForTests } from "../src/google";
import { LicenceMeter } from "../src/licence-meter";
import { handleProvisionKey, supportedPlayProductIds } from "../src/provision";
import { isAllowedModel, rewriteUpstreamBody } from "../src/proxy";
import { newKeyRecord, purchaseTokenHash, putKeyRecord, putPurchaseRecord } from "../src/store";
import { fakeKv } from "./fake-kv";

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const FUTURE = "2027-01-20T12:00:00Z";
const YEARLY_FUTURE = "2027-12-20T12:00:00Z";

function makeConfig(): ProxyConfig {
  return {
    productId: PRODUCT_ID_PRO,
    basePlanId: "gestu-pro-monthly",
    monthlyTokenLimit: 101_500_000,
    freeMonthlyOutputTokenLimit: 200_000,
    businessMonthlyTokenLimit: 1_015_000_000,
    monthlyCapMicroUsd: 7_000_000,
    allowedPackageNames: ["app.gestu.assistant", "ca.gestu.app"],
    proUpstreamBaseUrl: "https://example-resource.services.ai.azure.com/openai/v1",
    proUpstreamModelId: "gpt-6.2-sol-Pro",
    ultraUpstreamModelId: "gpt-6.3-astra-1",
    proOverflowUpstreamBaseUrl: "https://example-resource.services.ai.azure.com/openai/v1",
    proOverflowUpstreamModelId: "DeepSeek-V4.1-Flash-1017",
    proOverflowThresholdMicroUsd: 7_000_000,
    freeUpstreamBaseUrl: "https://example-resource.services.ai.azure.com/openai/v1",
    freeUpstreamModelId: "DeepSeek-V4.1-Flash-1017",
    exposedModels: ["gestu-pro-flash", "gestu-lite-flash"],
    deviceLimit: 2,
    publicBaseUrl: "https://api.gestu.ca",
    proxyBaseUrl: "https://api.gestu.ca/v1",
    allowedOrigins: [],
    googleOAuthTokenUrl: "https://oauth2.googleapis.com/token",
    googlePlayApiBase: "https://androidpublisher.googleapis.com/androidpublisher/v3",
    rtdnAudience: "https://api.gestu.ca/api/rtdn",
  };
}

function makeFakeJws(payload: object): string {
  const header = base64UrlEncode(utf8(JSON.stringify({ alg: "ES256" })));
  const body = base64UrlEncode(utf8(JSON.stringify(payload)));
  const sig = base64UrlEncode(utf8("fake_sig"));
  return `${header}.${body}.${sig}`;
}

async function generateTestServiceAccountPem(): Promise<string> {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  let b64 = "";
  for (const byte of der) b64 += String.fromCharCode(byte);
  return `-----BEGIN PRIVATE KEY-----\n${btoa(b64)}\n-----END PRIVATE KEY-----`;
}

describe("Gestu Ultra yearly & Play Store support", () => {
  it("maps all Ultra product/plan aliases to PLAN_ULTRA and includes both Ultra SKUs in supportedPlayProductIds", () => {
    for (const id of [
      "gestu_ultra_monthly",
      "gestu_ultra_yearly",
      "gestu-ultra-monthly",
      "gestu-ultra-yearly",
      "gestu_ultra_licence",
      "ultra",
      "  GESTU_ULTRA_YEARLY  ",
    ]) {
      expect(tierForProductId(id), id).toBe(PLAN_ULTRA);
    }
    expect(tierForProductId("unknown_ultra_tier")).toBe("free");

    const supported = supportedPlayProductIds(makeConfig());
    expect(supported).toContain(PRODUCT_ID_ULTRA);
    expect(supported).toContain(PRODUCT_ID_ULTRA_YEARLY);
  });

  it("provisions Play Ultra monthly and yearly (via SKU and base plan) with $7 frontier cap and 2 seats", async () => {
    const config = makeConfig();
    const kv = fakeKv();
    const pem = await generateTestServiceAccountPem();
    const env: Env = {
      PRO_KV: kv,
      GOOGLE_SERVICE_ACCOUNT_EMAIL: "test@example.iam.gserviceaccount.com",
      GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: pem,
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      }
      if (url.endsWith(":acknowledge")) {
        return new Response("{}", { status: 200 });
      }
      if (url.includes("tok-ultra-bp-yearly")) {
        return new Response(
          JSON.stringify({
            subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
            acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
            lineItems: [
              {
                productId: PRODUCT_ID_ULTRA,
                expiryTime: YEARLY_FUTURE,
                offerDetails: { basePlanId: "gestu-ultra-yearly" },
                autoRenewingPlan: { autoRenewEnabled: true },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
          acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING",
          lineItems: [
            {
              productId: PRODUCT_ID_ULTRA_YEARLY,
              expiryTime: YEARLY_FUTURE,
              autoRenewingPlan: { autoRenewEnabled: true },
            },
          ],
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      const res1 = await handleProvisionKey(
        new Request("https://api.gestu.ca/api/provision-key", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            productId: PRODUCT_ID_ULTRA,
            packageName: "app.gestu.assistant",
            purchaseTokens: ["tok-ultra-bp-yearly"],
            deviceId: "dev_ultra_1",
            obfuscatedAccountId: "",
            appVersion: "3.2.2",
          }),
        }),
        env,
        config,
        NOW,
      );
      const body1 = (await res1.json()) as any;
      expect(body1.ok).toBe(true);
      expect(body1.expiresAt).toBe(Date.parse(YEARLY_FUTURE));

      const res2 = await handleProvisionKey(
        new Request("https://api.gestu.ca/api/provision-key", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            productId: PRODUCT_ID_ULTRA_YEARLY,
            packageName: "app.gestu.assistant",
            purchaseTokens: ["tok-ultra-sku-yearly"],
            deviceId: "dev_ultra_2",
            obfuscatedAccountId: "",
            appVersion: "3.2.2",
          }),
        }),
        env,
        config,
        NOW,
      );
      const body2 = (await res2.json()) as any;
      expect(body2.ok).toBe(true);
      expect(body2.expiresAt).toBe(Date.parse(YEARLY_FUTURE));

      const p1 = await getStoredKeyForToken(kv, "tok-ultra-bp-yearly");
      expect(p1.productId).toBe(PRODUCT_ID_ULTRA_YEARLY);
      expect(p1.deviceLimit).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("accepts Ultra line items in Play RTDN without product_mismatch", async () => {
    resetGoogleJwksCacheForTests();
    const config = makeConfig();
    const kv = fakeKv();
    const pem = await generateTestServiceAccountPem();
    const oidcPair = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey("jwk", oidcPair.publicKey)) as JsonWebKey;
    const oidcPrivDer = new Uint8Array(
      (await crypto.subtle.exportKey("pkcs8", oidcPair.privateKey)) as ArrayBuffer,
    );
    let oidcB64 = "";
    for (const byte of oidcPrivDer) oidcB64 += String.fromCharCode(byte);
    const oidcPem = `-----BEGIN PRIVATE KEY-----\n${btoa(oidcB64)}\n-----END PRIVATE KEY-----`;
    const oidcKey = await importSigningKey(oidcPem);
    const jwt = await signRs256Jwt(
      oidcKey,
      { alg: "RS256", typ: "JWT", kid: "k1" },
      {
        iss: "https://accounts.google.com",
        aud: config.rtdnAudience,
        email: "pubsub@example.iam.gserviceaccount.com",
        email_verified: true,
        iat: Math.floor(NOW / 1000),
        exp: Math.floor(NOW / 1000) + 3600,
      },
    );

    const token = "tok-rtdn-ultra-yearly";
    const tokenHash = await purchaseTokenHash(token);
    await putKeyRecord(
      kv,
      newKeyRecord({
        keyId: "key_rtdn_ultra",
        packageName: "app.gestu.assistant",
        productId: PRODUCT_ID_ULTRA_YEARLY,
        obfuscatedAccountId: "",
        expiresAt: NOW + 1000,
        status: STATUS.ACTIVE,
        playState: "SUBSCRIPTION_STATE_ACTIVE",
        latestOrderId: "",
        deviceId: "dev_u",
        deviceLimit: 2,
        now: NOW,
      }),
    );
    await putPurchaseRecord(kv, {
      tokenHash,
      keyId: "key_rtdn_ultra",
      packageName: "app.gestu.assistant",
      productId: PRODUCT_ID_ULTRA_YEARLY,
      obfuscatedAccountId: "",
      status: STATUS.ACTIVE,
      expiresAt: NOW + 1000,
      updatedAt: NOW,
      linkedTokenHash: "",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("googleapis.com/oauth2/v3/certs")) {
          return new Response(JSON.stringify({ keys: [{ ...jwk, kid: "k1", use: "sig", alg: "RS256" }] }), {
            status: 200,
          });
        }
        if (url.includes("oauth2.googleapis.com/token")) {
          return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
            lineItems: [{ productId: PRODUCT_ID_ULTRA_YEARLY, expiryTime: FUTURE }],
          }),
          { status: 200 },
        );
      }),
    );

    try {
      const data = base64UrlEncode(
        utf8(
          JSON.stringify({
            version: "1.0",
            packageName: "app.gestu.assistant",
            eventTimeMillis: String(NOW),
            subscriptionNotification: {
              version: "1.0",
              notificationType: 2,
              purchaseToken: token,
            },
          }),
        ),
      );
      const res = await handleRtdn(
        new Request("https://api.gestu.ca/api/rtdn", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${jwt}`,
          },
          body: JSON.stringify({ message: { data, messageId: "msg-ultra-1" } }),
        }),
        {
          PRO_KV: kv,
          GOOGLE_SERVICE_ACCOUNT_EMAIL: "test@example.iam.gserviceaccount.com",
          GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: pem,
        },
        config,
        NOW,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.handled).toBe("SUBSCRIPTION_RENEWED");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("accepts Ultra monthly and yearly in verifyAppleTransaction when allowed list is passed", () => {
    const jws = makeFakeJws({
      transactionId: "tx_u_1",
      originalTransactionId: "orig_u_1",
      bundleId: "ca.gestu.app",
      productId: PRODUCT_ID_ULTRA_YEARLY,
      purchaseDate: NOW - 1000,
      originalPurchaseDate: NOW - 1000,
      expiresDate: NOW + 365 * 86_400_000,
    });
    const res = verifyAppleTransaction(
      jws,
      "ca.gestu.app",
      [PRODUCT_ID_PRO, PRODUCT_ID_ULTRA, PRODUCT_ID_ULTRA_YEARLY],
      NOW,
    );
    expect(res.ok).toBe(true);
  });

  it("uses $7.00 frontier cap with overflow on LicenceMeter and routes gestu-ultra -> gpt-6.3-astra-1 / DeepSeek max", async () => {
    const config = makeConfig();
    const meter = new LicenceMeter(
      {} as DurableObjectState,
      {
        PRO_KV: fakeKv(),
        PRO_OVERFLOW_UPSTREAM_BASE_URL: config.proOverflowUpstreamBaseUrl,
        PRO_OVERFLOW_UPSTREAM_MODEL_ID: config.proOverflowUpstreamModelId,
        PRO_OVERFLOW_THRESHOLD_MICRO_USD: "7000000",
      },
    );
    await meter.setLicenceState({
      licenceId: "lic_u_test",
      status: STATUS.ACTIVE,
      plan: PRODUCT_ID_ULTRA_YEARLY,
      periodEnd: NOW + 86_400_000,
      notAfter: NOW + 86_400_000,
      monthlyCapMicroUsd: 0,
      now: NOW,
    });
    const usage = await meter.getUsage("2026-12", NOW);
    expect(usage.tier).toBe(PLAN_ULTRA);
    expect(usage.monthlyCapMicroUsd).toBe(7_000_000);
    expect(usage.hardCapMicroUsd).toBe(0);

    expect(isAllowedModel(ULTRA_MANAGED_MODEL_ALIAS, config, PLAN_ULTRA)).toBe(true);
    expect(isAllowedModel(ULTRA_MANAGED_MODEL_ALIAS, config, "pro")).toBe(false);

    const flagship = rewriteUpstreamBody(
      { model: ULTRA_MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }] },
      config,
      { tier: PLAN_ULTRA },
    );
    expect(flagship.upstreamModel).toBe("gpt-6.3-astra-1");

    const overflow = rewriteUpstreamBody(
      { model: ULTRA_MANAGED_MODEL_ALIAS, messages: [{ role: "user", content: "hi" }] },
      config,
      {
        tier: PLAN_ULTRA,
        overrideModelId: config.proOverflowUpstreamModelId,
        overrideBaseUrl: config.proOverflowUpstreamBaseUrl,
      },
    );
    expect(overflow.upstreamModel).toBe("DeepSeek-V4.1-Flash-1017");
    expect(overflow.body.reasoning_effort).toBe("max");
  });
});

async function getStoredKeyForToken(kv: KVNamespace, token: string): Promise<any> {
  const tokenHash = await purchaseTokenHash(token);
  const purchase = JSON.parse((await kv.get(`purchase:${tokenHash}`))!);
  return JSON.parse((await kv.get(`key:${purchase.keyId}`))!);
}
