import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/config";
import worker from "../src/index";
import { fakeKv } from "./fake-kv";

/**
 * S16 relay: blind E2E mailbox. Pairing is code-hash based (relay never
 * sees the code), mailbox secret travels only inside the phone-made
 * envelope, and send/inbox auth is the secret's SHA-256 hash.
 */

function makeEnv(): Env {
  return {
    PRO_KV: fakeKv(),
    GESTU_ALLOWED_PACKAGE_NAMES: "app.gestu.assistant,app.gestu.assistant.foss",
    UPSTREAM_API_KEY: "test-pro-upstream",
    GEMINI_FREE_API_KEY: "test-free-upstream",
    GESTU_APP_MIN_VERSION: "2.8.2",
    GESTU_APP_LATEST_VERSION: "2.8.2",
    GESTU_APP_RETIRED_VERSIONS: "2.23.0",
    GESTU_APP_DOWNLOAD_URL: "https://gestu.ca/download",
  } as unknown as Env;
}

const CODE = "424242";
const SECRET = "mailbox-secret-for-tests";

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function b64OfBytes(n: number): string {
  return btoa(String.fromCharCode(...new Uint8Array(n).fill(7)));
}

async function call(
  env: Env,
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await worker.fetch(
    new Request(`https://api.gestu.ca${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    {} as ExecutionContext,
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function pairedEnv(): Promise<{ env: Env; deviceId: string }> {
  const env = makeEnv();
  const codeHash = await sha256Hex(CODE);
  const start = await call(env, "POST", "/relay/pair/start", {
    desktop_id: "desktop-12345678",
    desktop_pubkey: b64OfBytes(32),
    code_hash: codeHash,
  });
  expect(start.status).toBe(200);
  const complete = await call(env, "POST", "/relay/pair/complete", {
    code: CODE,
    phone_name: "Pixel",
    phone_pubkey: b64OfBytes(32),
    envelope_b64: btoa("envelope-bytes"),
    secret_hash: await sha256Hex(SECRET),
  });
  expect(complete.status).toBe(200);
  return { env, deviceId: complete.json.device_id as string };
}

describe("relay pairing", () => {
  it("claim returns the phone envelope only with the right code", async () => {
    const env = makeEnv();
    const codeHash = await sha256Hex(CODE);
    await call(env, "POST", "/relay/pair/start", {
      desktop_id: "desktop-12345678",
      desktop_pubkey: b64OfBytes(32),
      code_hash: codeHash,
    });
    const wrong = await call(env, "POST", "/relay/pair/claim", { code: "000000" });
    expect(wrong.status).toBe(404);
    const complete = await call(env, "POST", "/relay/pair/complete", {
      code: CODE,
      phone_name: "Pixel",
      phone_pubkey: b64OfBytes(32),
      envelope_b64: btoa("envelope-bytes"),
      secret_hash: await sha256Hex(SECRET),
    });
    expect(complete.status).toBe(200);
    const claim = await call(env, "POST", "/relay/pair/claim", { code: CODE });
    expect(claim.status).toBe(200);
    expect(claim.json.device_id).toBe(complete.json.device_id);
    expect(claim.json.envelope_b64).toBe(btoa("envelope-bytes"));
    // Pair record consumed: second complete with same code fails.
    const again = await call(env, "POST", "/relay/pair/complete", {
      code: CODE,
      phone_name: "Pixel",
      phone_pubkey: b64OfBytes(32),
      envelope_b64: btoa("envelope-bytes"),
      secret_hash: await sha256Hex(SECRET),
    });
    expect(again.status).toBe(404);
  });

  it("pair/pubkey hands the desktop public key to whoever names the code hash", async () => {
    const env = makeEnv();
    const codeHash = await sha256Hex(CODE);
    const before = await call(env, "GET", `/relay/pair/pubkey?code_hash=${codeHash}`);
    expect(before.status).toBe(404);
    const bad = await call(env, "GET", "/relay/pair/pubkey?code_hash=xyz");
    expect(bad.status).toBe(400);
    const missing = await call(env, "GET", "/relay/pair/pubkey");
    expect(missing.status).toBe(400);

    await call(env, "POST", "/relay/pair/start", {
      desktop_id: "desktop-12345678",
      desktop_pubkey: b64OfBytes(32),
      code_hash: codeHash,
    });
    const got = await call(env, "GET", `/relay/pair/pubkey?code_hash=${codeHash}`);
    expect(got.status).toBe(200);
    expect(got.json.desktop_pubkey).toBe(b64OfBytes(32));

    // After complete consumes the pair record the lookup closes again.
    const complete = await call(env, "POST", "/relay/pair/complete", {
      code: CODE,
      phone_name: "Pixel",
      phone_pubkey: b64OfBytes(32),
      envelope_b64: btoa("envelope-bytes"),
      secret_hash: await sha256Hex(SECRET),
      device_id: "phone-minted-device-1",
    });
    expect(complete.status).toBe(200);
    // Additive device_id: the phone-minted id wins so it can match the sealed payload.
    expect(complete.json.device_id).toBe("phone-minted-device-1");
    const after = await call(env, "GET", `/relay/pair/pubkey?code_hash=${codeHash}`);
    expect(after.status).toBe(404);
    // And the claimed mailbox is keyed by that same id.
    const claim = await call(env, "POST", "/relay/pair/claim", { code: CODE });
    expect(claim.json.device_id).toBe("phone-minted-device-1");
  });

  it("rejects malformed pairing inputs", async () => {
    const env = makeEnv();
    const bad1 = await call(env, "POST", "/relay/pair/start", {
      desktop_id: "x",
      desktop_pubkey: b64OfBytes(32),
      code_hash: await sha256Hex(CODE),
    });
    expect(bad1.status).toBe(400);
    const bad2 = await call(env, "POST", "/relay/pair/start", {
      desktop_id: "desktop-12345678",
      desktop_pubkey: btoa("short"),
      code_hash: await sha256Hex(CODE),
    });
    expect(bad2.status).toBe(400);
    const bad3 = await call(env, "POST", "/relay/pair/complete", {
      code: "12345",
      phone_name: "P",
      phone_pubkey: b64OfBytes(32),
      envelope_b64: btoa("x"),
      secret_hash: await sha256Hex(SECRET),
    });
    expect(bad3.status).toBe(400);
  });
});

describe("relay mailbox", () => {
  it("send/inbox/ack round-trips only with the mailbox secret", async () => {
    const { env, deviceId } = await pairedEnv();
    const envelope = btoa("ciphertext-blob");
    const noAuth = await call(env, "POST", "/relay/send", {
      device_id: deviceId,
      to: "desktop",
      envelope_b64: envelope,
    });
    expect(noAuth.status).toBe(401);

    const sent = await call(
      env,
      "POST",
      "/relay/send",
      { device_id: deviceId, to: "desktop", envelope_b64: envelope },
      SECRET,
    );
    expect(sent.status).toBe(200);
    const msgId = sent.json.id as string;

    const inbox = await call(env, "GET", `/relay/inbox?device_id=${deviceId}&to=desktop`, undefined, SECRET);
    expect(inbox.status).toBe(200);
    const messages = inbox.json.messages as Array<{ id: string; envelope_b64: string }>;
    expect(messages).toHaveLength(1);
    expect(messages[0]?.envelope_b64).toBe(envelope);

    const wrongSide = await call(env, "GET", `/relay/inbox?device_id=${deviceId}&to=phone`, undefined, SECRET);
    expect(wrongSide.json.messages).toEqual([]);

    const ack = await call(env, "POST", "/relay/ack", { device_id: deviceId, ids: [msgId] }, SECRET);
    expect(ack.status).toBe(200);
    const after = await call(env, "GET", `/relay/inbox?device_id=${deviceId}&to=desktop`, undefined, SECRET);
    expect(after.json.messages).toEqual([]);
  });

  it("revoke kills the device (auth and inbox both die)", async () => {
    const { env, deviceId } = await pairedEnv();
    const revoke = await call(env, "POST", "/relay/revoke", { device_id: deviceId }, SECRET);
    expect(revoke.status).toBe(200);
    const after = await call(env, "GET", `/relay/inbox?device_id=${deviceId}&to=desktop`, undefined, SECRET);
    expect(after.status).toBe(401);
  });
});

describe("relay push", () => {
  const ENDPOINT = "https://distributor.example.com/up/gestu-push-endpoint-1";

  function dump(env: Env): Map<string, string> {
    return (env.PRO_KV as unknown as { dump(): Map<string, string> }).dump();
  }

  it("register stores the token and requires the mailbox secret", async () => {
    const { env, deviceId } = await pairedEnv();
    const noAuth = await call(env, "POST", "/relay/push/register", { device_id: deviceId, endpoint: ENDPOINT });
    expect(noAuth.status).toBe(401);
    const badAuth = await call(
      env,
      "POST",
      "/relay/push/register",
      { device_id: deviceId, endpoint: ENDPOINT },
      "wrong-secret",
    );
    expect(badAuth.status).toBe(401);
    expect(dump(env).has(`relay:push:${deviceId}`)).toBe(false);

    const short = await call(
      env,
      "POST",
      "/relay/push/register",
      { device_id: deviceId, endpoint: "http://x" },
      SECRET,
    );
    expect(short.status).toBe(400);
    const ios = await call(
      env,
      "POST",
      "/relay/push/register",
      { device_id: deviceId, endpoint: ENDPOINT, platform: "ios" },
      SECRET,
    );
    expect(ios.status).toBe(400);

    const ok = await call(env, "POST", "/relay/push/register", { device_id: deviceId, endpoint: ENDPOINT }, SECRET);
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({ ok: true });
    const stored = JSON.parse(dump(env).get(`relay:push:${deviceId}`) ?? "{}") as Record<string, unknown>;
    expect(stored.endpoint).toBe(ENDPOINT);
    expect(stored.platform).toBe("unifiedpush");
    expect(typeof stored.updatedAt).toBe("number");
  });

  it("notify sets the wake flag (delivered even without an endpoint); wake long-poll consumes it", async () => {
    const { env, deviceId } = await pairedEnv();
    // A device id that was never paired cannot authenticate -> 401, like every sibling route.
    const unknown = await call(env, "POST", "/relay/push/notify", { device_id: "never-paired-device" }, SECRET);
    expect(unknown.status).toBe(401);

    // No endpoint registered: notify still succeeds via the wake flag the in-app
    // daemon long-poll observes.
    const notify = await call(env, "POST", "/relay/push/notify", { device_id: deviceId }, SECRET);
    expect(notify.status).toBe(200);
    expect(notify.json).toEqual({ ok: true, delivered: true });
    expect(dump(env).has(`relay:wake:${deviceId}`)).toBe(true);

    // Wake long-poll returns immediately with the flag set, and consumes it.
    const wake = await call(env, "GET", `/relay/wake?device_id=${deviceId}&timeout_ms=1000`, undefined, SECRET);
    expect(wake.status).toBe(200);
    expect(wake.json).toEqual({ ok: true, wake: true });
    expect(dump(env).has(`relay:wake:${deviceId}`)).toBe(false);
    // Next poll times out cleanly with wake:false.
    const quiet = await call(env, "GET", `/relay/wake?device_id=${deviceId}&timeout_ms=30`, undefined, SECRET);
    expect(quiet.status).toBe(200);
    expect(quiet.json).toEqual({ ok: true, wake: false });

    const reg = await call(env, "POST", "/relay/push/register", { device_id: deviceId, endpoint: ENDPOINT }, SECRET);
    expect(reg.status).toBe(200);

    const seen: { url: string; body: string }[] = [];
    vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
      seen.push({ url: String(input), body: String(init?.body ?? "") });
      return new Response("ok", { status: 200 });
    });
    try {
      const notify = await call(env, "POST", "/relay/push/notify", { device_id: deviceId }, SECRET);
      expect(notify.status).toBe(200);
      expect(notify.json).toEqual({ ok: true, delivered: true });
      expect(seen).toHaveLength(1);
      expect(seen[0]!.url).toBe(ENDPOINT);
      expect(seen[0]!.body).toContain("needs_you");
    } finally {
      vi.unstubAllGlobals();
    }

    // Distributor says the endpoint is gone (404): record dropped, next notify 404s.
    vi.stubGlobal("fetch", async () => new Response("gone", { status: 404 }));
    try {
      const gone = await call(env, "POST", "/relay/push/notify", { device_id: deviceId }, SECRET);
      expect(gone.status).toBe(200);
      expect(gone.json).toEqual({ ok: true, delivered: true });
    } finally {
      vi.unstubAllGlobals();
    }
    const afterGone = await call(env, "POST", "/relay/push/notify", { device_id: deviceId }, SECRET);
    expect(afterGone.status).toBe(200);
    expect(afterGone.json).toEqual({ ok: true, delivered: true });
  });

  it("revoke deletes the push record", async () => {
    const { env, deviceId } = await pairedEnv();
    const reg = await call(env, "POST", "/relay/push/register", { device_id: deviceId, endpoint: ENDPOINT }, SECRET);
    expect(reg.status).toBe(200);
    expect(dump(env).has(`relay:push:${deviceId}`)).toBe(true);

    const revoke = await call(env, "POST", "/relay/revoke", { device_id: deviceId }, SECRET);
    expect(revoke.status).toBe(200);
    expect(dump(env).has(`relay:push:${deviceId}`)).toBe(false);
    expect(dump(env).has(`relay:device:${deviceId}`)).toBe(false);

    // The device record is gone too, so notify can no longer authenticate (401, like inbox
    // after revoke). The push record itself is proven deleted by the KV dump above.
    const after = await call(env, "POST", "/relay/push/notify", { device_id: deviceId }, SECRET);
    expect(after.status).toBe(401);
  });
});

describe("relay bot ingress", () => {
  const ALIAS = "test-alias-1234";
  const BOTSECRET = "test-bot-secret";

  async function rawCall(
    env: Env,
    method: string,
    path: string,
    body: string,
    contentType: string,
    token?: string,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const headers: Record<string, string> = { "content-type": contentType };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await worker.fetch(
      new Request(`https://api.gestu.ca${path}`, { method, headers, body }),
      env,
      {} as ExecutionContext,
    );
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  it("generic JSON hook queues and device drain returns then clears", async () => {
    const { env, deviceId } = await pairedEnv();
    env.BOT_SHARED_SECRET = BOTSECRET;
    const hook = await call(env, "POST", `/relay/bot/hook/${ALIAS}/${BOTSECRET}`, {
      text: "fix the login bug",
      source: "slack-test",
      preset: "standard",
    });
    expect(hook.status).toBe(202);
    expect(hook.json.ok).toBe(true);

    const drain = await call(env, "GET", `/relay/bot/drain?device_id=${deviceId}&alias=${ALIAS}`, undefined, SECRET);
    expect(drain.status).toBe(200);
    const messages = drain.json.messages as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(1);
    expect(messages[0]!.text).toBe("fix the login bug");
    expect(messages[0]!.source).toBe("slack-test");
    expect(messages[0]!.preset).toBe("standard");

    const again = await call(env, "GET", `/relay/bot/drain?device_id=${deviceId}&alias=${ALIAS}`, undefined, SECRET);
    expect(again.json.messages).toEqual([]);
  });

  it("wrong secret is 401 and missing secret config is 503", async () => {
    const { env } = await pairedEnv();
    env.BOT_SHARED_SECRET = BOTSECRET;
    const wrong = await call(env, "POST", `/relay/bot/hook/${ALIAS}/nope`, { text: "hi" });
    expect(wrong.status).toBe(401);

    const unconfigured = makeEnv();
    const off = await call(unconfigured, "POST", `/relay/bot/hook/${ALIAS}/${BOTSECRET}`, { text: "hi" });
    expect(off.status).toBe(503);
  });

  it("slack form post answers ephemeral and queues with channel/user prefix", async () => {
    const { env, deviceId } = await pairedEnv();
    env.BOT_SHARED_SECRET = BOTSECRET;
    const form = new URLSearchParams({
      token: BOTSECRET,
      text: "hello there",
      channel_name: "eng",
      user_name: "sam",
      response_url: "https://hooks.slack.com/commands/123/456/abcdef",
    }).toString();
    const res = await rawCall(env, "POST", `/relay/bot/hook/${ALIAS}/ignored`, form, "application/x-www-form-urlencoded");
    expect(res.status).toBe(200);
    expect(res.json.response_type).toBe("ephemeral");

    const drain = await call(env, "GET", `/relay/bot/drain?device_id=${deviceId}&alias=${ALIAS}`, undefined, SECRET);
    const messages = drain.json.messages as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(1);
    expect(messages[0]!.text).toBe("[#eng @sam] hello there");
    expect(messages[0]!.reply_ref).toBe("https://hooks.slack.com/commands/123/456/abcdef");
  });

  it("reply posts text to a slack response_url", async () => {
    const { env, deviceId } = await pairedEnv();
    env.BOT_SHARED_SECRET = BOTSECRET;
    const seen: Array<{ url: string; body: string }> = [];
    vi.stubGlobal(
      "fetch",
      async (url: string, init?: RequestInit) => {
        seen.push({ url: String(url), body: String(init?.body ?? "") });
        return new Response("ok", { status: 200 });
      },
    );
    try {
      const res = await call(
        env,
        "POST",
        "/relay/bot/reply",
        {
          device_id: deviceId,
          reply_ref: "https://hooks.slack.com/commands/123/456/abcdef",
          text: "Job finished: done thing",
        },
        SECRET,
      );
      expect(res.status).toBe(200);
      expect(res.json.ok).toBe(true);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.url).toBe("https://hooks.slack.com/commands/123/456/abcdef");
      expect(JSON.parse(seen[0]!.body).text).toBe("Job finished: done thing");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("github issue_comment queues comment text with a github reply_ref", async () => {
    const { env, deviceId } = await pairedEnv();
    env.BOT_SHARED_SECRET = BOTSECRET;
    const res = await rawCall(
      env,
      "POST",
      `/relay/bot/hook/${ALIAS}/${BOTSECRET}`,
      JSON.stringify({
        action: "created",
        issue: { number: 7, title: "Login loop", html_url: "https://github.com/octo/repo/issues/7" },
        comment: {
          body: "please fix the redirect",
          html_url: "https://github.com/octo/repo/issues/7#issuecomment-1",
          user: { login: "sam" },
        },
        repository: { full_name: "octo/repo" },
        sender: { login: "sam" },
      }),
      "application/json",
    );
    expect(res.status).toBe(202);
    const drain = await call(env, "GET", `/relay/bot/drain?device_id=${deviceId}&alias=${ALIAS}`, undefined, SECRET);
    const messages = drain.json.messages as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(1);
    expect(messages[0]!.source).toBe("github");
    expect(messages[0]!.text).toContain("GitHub comment by sam on Login loop: please fix the redirect");
    expect(messages[0]!.reply_ref).toBe("github:octo/repo/7");
  });

  it("github check_run queues CI result with a PR reply_ref", async () => {
    const { env, deviceId } = await pairedEnv();
    env.BOT_SHARED_SECRET = BOTSECRET;
    const res = await rawCall(
      env,
      "POST",
      `/relay/bot/hook/${ALIAS}/${BOTSECRET}`,
      JSON.stringify({
        action: "completed",
        check_run: {
          name: "build",
          status: "completed",
          conclusion: "failure",
          html_url: "https://github.com/octo/repo/runs/1",
          pull_requests: [{ number: 9 }],
        },
        repository: { full_name: "octo/repo" },
        sender: { login: "octocat" },
      }),
      "application/json",
    );
    expect(res.status).toBe(202);
    const drain = await call(env, "GET", `/relay/bot/drain?device_id=${deviceId}&alias=${ALIAS}`, undefined, SECRET);
    const messages = drain.json.messages as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(1);
    expect(messages[0]!.text).toContain("GitHub check_run build failure:");
    expect(messages[0]!.reply_ref).toBe("github:octo/repo/9");
  });

  it("github reply posts a comment with the configured token; unconfigured is 503", async () => {
    const { env, deviceId } = await pairedEnv();
    env.BOT_SHARED_SECRET = BOTSECRET;
    const unconfigured = await call(
      env,
      "POST",
      "/relay/bot/reply",
      { device_id: deviceId, reply_ref: "github:octo/repo/7", text: "done" },
      SECRET,
    );
    expect(unconfigured.status).toBe(503);

    env.BOT_GITHUB_TOKEN = "test-gh-token";
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      async (url: string, init?: RequestInit) => {
        seen.push({ url: String(url), init });
        return new Response("{}", { status: 201 });
      },
    );
    try {
      const res = await call(
        env,
        "POST",
        "/relay/bot/reply",
        { device_id: deviceId, reply_ref: "github:octo/repo/7", text: "Fixed in abc1234" },
        SECRET,
      );
      expect(res.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.url).toBe("https://api.github.com/repos/octo/repo/issues/7/comments");
      const headers = seen[0]!.init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer test-gh-token");
      expect(JSON.parse(String(seen[0]!.init?.body)).body).toBe("Fixed in abc1234");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reply rejects non-slack hosts", async () => {
    const { env, deviceId } = await pairedEnv();
    env.BOT_SHARED_SECRET = BOTSECRET;
    const bad = await call(
      env,
      "POST",
      "/relay/bot/reply",
      { device_id: deviceId, reply_ref: "https://example.com/hook", text: "done" },
      SECRET,
    );
    expect(bad.status).toBe(400);
  });
});
