import { describe, expect, it } from "vitest";
import { parseClientVersion, parseConfigVersion } from "../src/app-version";
import type { Env } from "../src/config";
import {
  APP_VERSION_PATH,
  CHAT_COMPLETIONS_PATH,
  FREE_PROVISION_PATH,
  HEALTH_PATH,
  MODELS_PATH,
  RTDN_PATH,
} from "../src/constants";
import worker from "../src/index";
import { fakeKv } from "./fake-kv";

/**
 * App version gate: builds below the floor (or on the retired list) get a 426 the installed app can
 * actually show, and nothing without a Gestu agent is ever caught by it.
 */

/** Words that make every installed build open the out-of-credit screen instead of showing the text. */
const CREDIT_TRIGGER_WORDS = ["credit", "exhausted", "spending limit", "quota", "subscription", "upgrade"];

/** A KV that fails the test if the gate lets a refused request reach storage. */
function untouchableKv(): KVNamespace {
  return new Proxy({} as KVNamespace, {
    get(_target, prop) {
      throw new Error(`KV.${String(prop)} was touched by a request the version gate should have refused`);
    },
  });
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    PRO_KV: fakeKv(),
    GESTU_ALLOWED_PACKAGE_NAMES: "app.gestu.assistant,app.gestu.assistant.foss",
    UPSTREAM_API_KEY: "test-pro-upstream",
    GEMINI_FREE_API_KEY: "test-free-upstream",
    GESTU_APP_MIN_VERSION: "2.8.2",
    GESTU_APP_LATEST_VERSION: "2.8.2",
    GESTU_APP_RETIRED_VERSIONS: "2.23.0",
    GESTU_APP_DOWNLOAD_URL: "https://gestu.ca/download",
    ...overrides,
  };
}

function appRequest(path: string, userAgent: string | null, method = "POST"): Request {
  const headers: Record<string, string> = { "content-type": "application/json", "cf-connecting-ip": "203.0.113.5" };
  if (userAgent !== null) headers["user-agent"] = userAgent;
  return new Request(`https://api.gestu.ca${path}`, {
    method,
    headers,
    body: method === "POST" ? JSON.stringify({ model: "gestu-lite-flash", messages: [] }) : undefined,
  });
}

interface GateBody {
  ok: boolean;
  reason: string;
  message: string;
  error: { message: string; type: string; code: string };
  clientVersion: string;
  minimum: string;
  latest: string;
  downloadUrl: string;
}

describe("version parsing", () => {
  it("reads the app's own agent and nothing else", () => {
    expect(parseClientVersion("Gestu/2.6.0 (Android)")).toEqual([2, 6, 0]);
    expect(parseClientVersion("Gestu/2.8.2 (Windows)")).toEqual([2, 8, 2]);
    expect(parseClientVersion("Gestu/1.5 (Android)")).toEqual([1, 5, 0]);
    expect(parseClientVersion("Gestu/2.8.2-debug (Android)")).toEqual([2, 8, 2]);
    expect(parseClientVersion("Mozilla/5.0 (compatible; Gestu/1.0)")).toBeNull();
    expect(parseClientVersion("Gestu-Windows-Updater/1.0")).toBeNull();
    expect(parseClientVersion("APIs-Google; (+https://developers.google.com/webmasters/APIs-Google.html)")).toBeNull();
    expect(parseClientVersion("curl/8.9.1")).toBeNull();
    expect(parseClientVersion("")).toBeNull();
    expect(parseClientVersion(null)).toBeNull();
  });

  it("accepts only a well-formed configured version", () => {
    expect(parseConfigVersion("2.8.2")).toEqual([2, 8, 2]);
    expect(parseConfigVersion(" v2.8 ")).toEqual([2, 8, 0]);
    expect(parseConfigVersion("2.8.x")).toBeNull();
    expect(parseConfigVersion("")).toBeNull();
  });
});

describe("version gate", () => {
  it("refuses a build below the floor with a 426 before touching storage", async () => {
    const env = makeEnv({ PRO_KV: untouchableKv() });
    const res = await worker.fetch(appRequest(CHAT_COMPLETIONS_PATH, "Gestu/2.6.0 (Android)"), env);

    expect(res.status).toBe(426);
    expect(res.headers.get("x-gestu-min-version")).toBe("2.8.2");
    expect(res.headers.get("x-gestu-latest-version")).toBe("2.8.2");
    const body = (await res.json()) as GateBody;
    expect(body.ok).toBe(false);
    expect(body.reason).toBe("update_required");
    expect(body.error.code).toBe("update_required");
    expect(body.clientVersion).toBe("2.6.0");
    expect(body.minimum).toBe("2.8.2");
    expect(body.latest).toBe("2.8.2");
    expect(body.downloadUrl).toBe("https://gestu.ca/download");
    expect(body.error.message).toBe(
      "Gestu 2.6.0 is no longer supported. Get Gestu 2.8.2 at gestu.ca/download, or update from Settings > General > Updates.",
    );
    // The account endpoints read the top-level message, the chat path reads error.message.
    expect(body.message).toBe(body.error.message);
  });

  it("never says a word the app reads as out-of-credit", async () => {
    const res = await worker.fetch(appRequest(CHAT_COMPLETIONS_PATH, "Gestu/2.0.0 (Android)"), makeEnv());
    const text = (await res.text()).toLowerCase();
    for (const word of CREDIT_TRIGGER_WORDS) expect(text).not.toContain(word);
  });

  it("covers every app route, not only chat", async () => {
    const env = makeEnv({ PRO_KV: untouchableKv() });
    for (const [path, method] of [
      [FREE_PROVISION_PATH, "POST"],
      ["/api/provision-key", "POST"],
      ["/api/subscription-status", "POST"],
      ["/v1/images/generations", "POST"],
      [MODELS_PATH, "GET"],
    ] as const) {
      const res = await worker.fetch(appRequest(path, "Gestu/2.8.1 (Android)", method), env);
      expect(res.status, `${method} ${path}`).toBe(426);
    }
  });

  it("refuses the 2.23.0 build even though it sorts above the floor", async () => {
    const res = await worker.fetch(appRequest(CHAT_COMPLETIONS_PATH, "Gestu/2.23.0 (Android)"), makeEnv());
    expect(res.status).toBe(426);
  });

  it("lets the current and newer builds through", async () => {
    for (const agent of ["Gestu/2.8.2 (Android)", "Gestu/2.8.3 (Android)", "Gestu/2.9.0 (Windows)", "Gestu/3.0 (Android)"]) {
      const res = await worker.fetch(appRequest(CHAT_COMPLETIONS_PATH, agent), makeEnv());
      // No key in the request: past the gate, the proxy's own 401 is the expected answer.
      expect(res.status, agent).toBe(401);
    }
  });

  it("ignores callers that are not the Gestu app", async () => {
    for (const agent of [null, "curl/8.9.1", "Mozilla/5.0 (compatible; Gestu/1.0)", "reqwest"]) {
      const res = await worker.fetch(appRequest(CHAT_COMPLETIONS_PATH, agent), makeEnv());
      expect(res.status, String(agent)).toBe(401);
    }
    const rtdn = await worker.fetch(appRequest(RTDN_PATH, "APIs-Google"), makeEnv());
    expect(rtdn.status).not.toBe(426);
  });

  it("keeps /health and the version check open to old builds", async () => {
    const env = makeEnv();
    const health = await worker.fetch(appRequest(HEALTH_PATH, "Gestu/2.6.0 (Android)", "GET"), env);
    expect(health.status).not.toBe(426);
    const version = await worker.fetch(appRequest(APP_VERSION_PATH, "Gestu/2.6.0 (Android)", "GET"), env);
    expect(version.status).toBe(200);
  });

  it("answers HEAD with the 426 status and no body", async () => {
    const res = await worker.fetch(appRequest(MODELS_PATH, "Gestu/2.6.0 (Android)", "HEAD"), makeEnv());
    expect(res.status).toBe(426);
    expect(await res.text()).toBe("");
  });

  it("switches off when the minimum is empty or malformed", async () => {
    for (const minimum of ["", "2.8.x"]) {
      const env = makeEnv({ GESTU_APP_MIN_VERSION: minimum });
      for (const agent of ["Gestu/2.6.0 (Android)", "Gestu/2.23.0 (Android)"]) {
        const res = await worker.fetch(appRequest(CHAT_COMPLETIONS_PATH, agent), env);
        expect(res.status, `${minimum} ${agent}`).toBe(401);
      }
    }
  });
});

describe("GET /api/app-version", () => {
  async function check(agent: string | null, env = makeEnv()) {
    const res = await worker.fetch(appRequest(APP_VERSION_PATH, agent, "GET"), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    return (await res.json()) as Record<string, unknown>;
  }

  it("tells a build whether it must update", async () => {
    expect(await check("Gestu/2.6.0 (Android)")).toEqual({
      ok: true,
      latest: "2.8.2",
      minimum: "2.8.2",
      downloadUrl: "https://gestu.ca/download",
      clientVersion: "2.6.0",
      updateRequired: true,
    });
    expect((await check("Gestu/2.23.0 (Android)")).updateRequired).toBe(true);
    expect((await check("Gestu/2.8.2 (Android)")).updateRequired).toBe(false);
  });

  it("reports the versions without a verdict when the caller is not the app", async () => {
    const body = await check(null);
    expect(body.latest).toBe("2.8.2");
    expect(body.clientVersion).toBeNull();
    expect(body.updateRequired).toBeNull();
  });

  it("reports no floor while the gate is off", async () => {
    const body = await check("Gestu/2.6.0 (Android)", makeEnv({ GESTU_APP_MIN_VERSION: "", GESTU_APP_LATEST_VERSION: "2.8.2" }));
    expect(body.minimum).toBeNull();
    expect(body.latest).toBe("2.8.2");
    expect(body.updateRequired).toBe(false);
  });

  it("allows 2.6.9+ and gates 2.6.8 when minimum is 2.6.9", async () => {
    const env = makeEnv({ GESTU_APP_MIN_VERSION: "2.6.9", GESTU_APP_LATEST_VERSION: "2.8.4" });

    for (const agent of ["Gestu/2.6.9 (Android)", "Gestu/2.8.4 (Android)"]) {
      const versionBody = await check(agent, env);
      expect(versionBody.minimum).toBe("2.6.9");
      expect(versionBody.latest).toBe("2.8.4");
      expect(versionBody.updateRequired).toBe(false);

      const chatRes = await worker.fetch(appRequest(CHAT_COMPLETIONS_PATH, agent), env);
      expect(chatRes.status, agent).toBe(401);
    }

    const blockedVersion = await check("Gestu/2.6.8 (Android)", env);
    expect(blockedVersion.minimum).toBe("2.6.9");
    expect(blockedVersion.latest).toBe("2.8.4");
    expect(blockedVersion.updateRequired).toBe(true);

    const blockedChat = await worker.fetch(appRequest(CHAT_COMPLETIONS_PATH, "Gestu/2.6.8 (Android)"), env);
    expect(blockedChat.status).toBe(426);
  });
});
