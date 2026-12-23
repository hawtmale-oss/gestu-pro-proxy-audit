/**
 * Phone<->desktop pairing relay (S16): a BLIND encrypted mailbox.
 *
 * The relay never sees plaintext. Pairing: the desktop generates a
 * 6-digit code locally and registers only its SHA-256 hash plus its
 * X25519 public key; the phone proves knowledge of the code, creates
 * the per-device mailbox secret, encrypts it to the desktop public
 * key (ephemeral ECDH envelope), and the desktop claims it by code.
 * Afterwards both sides exchange AES-GCM envelopes (fresh ephemeral
 * ECDH per message) as opaque blobs; the relay authenticates senders
 * by bearer mailbox secret (stored only as a SHA-256 hash) and moves
 * ciphertext. The operator learns metadata (timing, sizes, IPs) —
 * never contents, never the pairing code, never the secret.
 *
 * KV layout:
 *   relay:pair:{codeHash}        {desktopId, desktopPubkey, createdAt}   TTL 300s
 *   relay:claim:{codeHash}       {deviceId, envelopeB64, phonePubkey, phoneName}  TTL 3600s
 *   relay:device:{deviceId}      {desktopId, desktopPubkey, phonePubkey, phoneName, secretHash, createdAt}
 *   relay:msg:{deviceId}:{id}    {to, envelopeB64, ts}                   TTL 7d
 *   relay:index:{deviceId}:{to}  string[] (msg ids, capped 100)          TTL 7d
 *   relay:push:{deviceId}        {token, platform, updatedAt}            no TTL (refresh overwrites; revoke/UNREGISTERED delete)
 *   relay:rl:{scope}:{key}       {count, windowStart}                    TTL 3600s (rate windows)
 *
 * Known v1 limits: index read-modify-write can race under concurrent
 * sends (low-volume pairing traffic; worst case an envelope is lost
 * and the sender's retry recovers); no delivery receipts beyond ack.
 */

import type { Env } from "./config";
import { jsonResponse } from "./responses";

const PAIR_TTL_SECS = 300;
const CLAIM_TTL_SECS = 3600;
const MSG_TTL_SECS = 7 * 24 * 3600;
const RL_TTL_SECS = 3600;
const MAX_INDEX = 100;
const MAX_ENVELOPE_CHARS = 16384;
const STARTS_PER_IP_PER_HOUR = 10;
const COMPLETES_PER_CODE = 5;
const CLAIMS_PER_CODE = 30;
const PUBKEY_LOOKUPS_PER_CODE = 30;
const SENDS_PER_DEVICE_PER_HOUR = 600;
const PUSH_REGISTERS_PER_DEVICE_PER_HOUR = 60;
const PUSH_NOTIFIES_PER_DEVICE_PER_HOUR = 600;
const WAKE_POLLS_PER_DEVICE_PER_HOUR = 600;
const BOT_QUEUE_TTL_SECS = 3600;
const BOT_QUEUE_MAX = 20;
const BOT_HOOKS_PER_ALIAS_PER_HOUR = 120;
const BOT_ALIAS_RE = /^[A-Za-z0-9-]{8,64}$/;

interface PairRecord {
  desktopId: string;
  desktopPubkey: string;
  createdAt: number;
}

interface ClaimRecord {
  deviceId: string;
  envelopeB64: string;
  phonePubkey: string;
  phoneName: string;
}

interface DeviceRecord {
  desktopId: string;
  desktopPubkey: string;
  phonePubkey: string;
  phoneName: string;
  secretHash: string;
  createdAt: number;
}

interface MsgRecord {
  to: string;
  envelopeB64: string;
  ts: number;
}

interface PushRecord {
  endpoint: string;
  platform: string;
  updatedAt: number;
}

/** One queued bot message awaiting desktop drain. Text rides in the clear here:
 *  Slack/GitHub already hold it — the blind-mailbox guarantee covers phone<->desktop E2E. */
interface BotMessageRecord {
  id: string;
  source: string;
  text: string;
  reply_ref: string | null;
  project_id: string | null;
  preset: string | null;
  ts: number;
}

/** KV get + JSON parse (explicit parse works with real KV and test fakes alike). */
async function kvGetJson<T>(kv: KVNamespace, key: string): Promise<T | null> {
  const raw = await kv.get(key);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function pairKey(codeHash: string): string {
  return `relay:pair:${codeHash}`;
}
function claimKey(codeHash: string): string {
  return `relay:claim:${codeHash}`;
}
function deviceKey(deviceId: string): string {
  return `relay:device:${deviceId}`;
}
function msgKey(deviceId: string, id: string): string {
  return `relay:msg:${deviceId}:${id}`;
}
function indexKey(deviceId: string, to: string): string {
  return `relay:index:${deviceId}:${to}`;
}
function pushKey(deviceId: string): string {
  return `relay:push:${deviceId}`;
}
function wakeKey(deviceId: string): string {
  return `relay:wake:${deviceId}`;
}
function botKey(alias: string): string {
  return `relay:bot:${alias}`;
}
function rlKey(scope: string, key: string): string {
  return `relay:rl:${scope}:${key}`;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function constEq(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function isB64OfBytes(value: unknown, bytes: number): value is string {
  if (typeof value !== "string") return false;
  try {
    return atob(value).length === bytes;
  } catch {
    return false;
  }
}

function isB64String(value: unknown, maxChars: number): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxChars) return false;
  try {
    atob(value);
    return true;
  } catch {
    return false;
  }
}

const HEX64 = /^[0-9a-f]{64}$/;

function badRequest(message: string): Response {
  return jsonResponse({ ok: false, error: message }, { status: 400 });
}

async function rlAllow(kv: KVNamespace, scope: string, key: string, cap: number): Promise<boolean> {
  const k = rlKey(scope, key);
  const now = Date.now();
  const cur = await kvGetJson<{ count: number; windowStart: number }>(kv, k);
  if (cur === null || now - cur.windowStart >= RL_TTL_SECS * 1000) {
    await kv.put(k, JSON.stringify({ count: 1, windowStart: now }), { expirationTtl: RL_TTL_SECS });
    return true;
  }
  if (cur.count >= cap) return false;
  await kv.put(k, JSON.stringify({ count: cur.count + 1, windowStart: cur.windowStart }), {
    expirationTtl: RL_TTL_SECS,
  });
  return true;
}

/** POST /relay/pair/start {desktop_id, desktop_pubkey, code_hash} */
export async function handleRelayPairStart(request: Request, env: Env): Promise<Response> {
  const kv = env.PRO_KV;
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  if (!(await rlAllow(kv, "start-ip", await sha256Hex(ip), STARTS_PER_IP_PER_HOUR))) {
    return jsonResponse({ ok: false, error: "too many pairing attempts — try again later" }, { status: 429 });
  }
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return badRequest("invalid JSON body");
  }
  const desktopId = body.desktop_id;
  const desktopPubkey = body.desktop_pubkey;
  const codeHash = body.code_hash;
  if (typeof desktopId !== "string" || desktopId.length < 8 || desktopId.length > 64) {
    return badRequest("desktop_id is required");
  }
  if (!isB64OfBytes(desktopPubkey, 32)) {
    return badRequest("desktop_pubkey must be base64-encoded 32 bytes");
  }
  if (typeof codeHash !== "string" || !HEX64.test(codeHash)) {
    return badRequest("code_hash must be a SHA-256 hex digest");
  }
  const record: PairRecord = { desktopId, desktopPubkey, createdAt: Date.now() };
  await kv.put(pairKey(codeHash), JSON.stringify(record), { expirationTtl: PAIR_TTL_SECS });
  return jsonResponse({ ok: true, expires_at: Math.floor(Date.now() / 1000) + PAIR_TTL_SECS });
}

/**
 * GET /relay/pair/pubkey?code_hash=… — the phone's pre-complete lookup.
 *
 * The phone must seal its mailbox secret TO the desktop public key before it can complete
 * pairing, but it never attended pair/start, so it cannot know that key. The pair record is
 * keyed by the code hash, which the phone can compute from the 6-digit code it is about to
 * prove knowledge of. Anyone who can name a code hash can read the key — harmless: a public
 * key is public, and the 6-digit space behind the hash is brute-forceable to this endpoint
 * only, never to a pairing (complete/claim still demand the code itself). Rate-limited per
 * code hash on the same window counter as the other pairing handlers.
 */
export async function handleRelayPairPubkey(request: Request, env: Env): Promise<Response> {
  const kv = env.PRO_KV;
  const codeHash = new URL(request.url).searchParams.get("code_hash") ?? "";
  if (!HEX64.test(codeHash)) {
    return badRequest("code_hash must be a SHA-256 hex digest");
  }
  if (!(await rlAllow(kv, "pubkey", codeHash, PUBKEY_LOOKUPS_PER_CODE))) {
    return jsonResponse({ ok: false, error: "too many pairing attempts — try again later" }, { status: 429 });
  }
  const pair = await kvGetJson<PairRecord>(kv, pairKey(codeHash));
  if (pair === null) {
    return jsonResponse({ ok: false, error: "pairing window closed" }, { status: 404 });
  }
  return jsonResponse({ ok: true, desktop_pubkey: pair.desktopPubkey });
}

/** POST /relay/pair/complete {code, phone_name, phone_pubkey, envelope_b64, secret_hash, device_id?} */
export async function handleRelayPairComplete(request: Request, env: Env): Promise<Response> {
  const kv = env.PRO_KV;
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return badRequest("invalid JSON body");
  }
  const code = body.code;
  const phonePubkey = body.phone_pubkey;
  const envelopeB64 = body.envelope_b64;
  const secretHash = body.secret_hash;
  const phoneName = typeof body.phone_name === "string" ? body.phone_name.slice(0, 64) : "Phone";
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
    return badRequest("code must be 6 digits");
  }
  if (!isB64OfBytes(phonePubkey, 32)) {
    return badRequest("phone_pubkey must be base64-encoded 32 bytes");
  }
  if (!isB64String(envelopeB64, MAX_ENVELOPE_CHARS)) {
    return badRequest("envelope_b64 is invalid or too large");
  }
  if (typeof secretHash !== "string" || !HEX64.test(secretHash)) {
    return badRequest("secret_hash must be a SHA-256 hex digest");
  }
  const codeHash = await sha256Hex(code);
  if (!(await rlAllow(kv, "complete", codeHash, COMPLETES_PER_CODE))) {
    await kv.delete(pairKey(codeHash));
    return jsonResponse({ ok: false, error: "pairing window closed" }, { status: 404 });
  }
  const pair = await kvGetJson<PairRecord>(kv, pairKey(codeHash));
  if (pair === null) {
    return jsonResponse({ ok: false, error: "pairing window closed" }, { status: 404 });
  }
  // Additive: a phone may mint its own device_id and bind it into the sealed envelope
  // payload before completing (the id is unknowable until complete returns otherwise, and
  // the desktop's claim parser requires the payload to carry the matching id). Older
  // clients omit it and keep the relay-minted id.
  const claimedDeviceId = body.device_id;
  const deviceId =
    typeof claimedDeviceId === "string" && claimedDeviceId.length >= 8 && claimedDeviceId.length <= 64
      ? claimedDeviceId
      : crypto.randomUUID();
  const device: DeviceRecord = {
    desktopId: pair.desktopId,
    desktopPubkey: pair.desktopPubkey,
    phonePubkey,
    phoneName,
    secretHash,
    createdAt: Date.now(),
  };
  await kv.put(deviceKey(deviceId), JSON.stringify(device));
  const claim: ClaimRecord = { deviceId, envelopeB64, phonePubkey, phoneName };
  await kv.put(claimKey(codeHash), JSON.stringify(claim), { expirationTtl: CLAIM_TTL_SECS });
  await kv.delete(pairKey(codeHash));
  return jsonResponse({ ok: true, device_id: deviceId });
}

/** POST /relay/pair/claim {code} — desktop proves code knowledge, gets the envelope. */
export async function handleRelayPairClaim(request: Request, env: Env): Promise<Response> {
  const kv = env.PRO_KV;
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return badRequest("invalid JSON body");
  }
  const code = body.code;
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
    return badRequest("code must be 6 digits");
  }
  const codeHash = await sha256Hex(code);
  if (!(await rlAllow(kv, "claim", codeHash, CLAIMS_PER_CODE))) {
    return jsonResponse({ ok: false, error: "too many claim attempts — try again later" }, { status: 429 });
  }
  const claim = await kvGetJson<ClaimRecord>(kv, claimKey(codeHash));
  if (claim === null) {
    return jsonResponse({ ok: false, error: "no pairing yet" }, { status: 404 });
  }
  return jsonResponse({
    ok: true,
    device_id: claim.deviceId,
    envelope_b64: claim.envelopeB64,
    phone_pubkey: claim.phonePubkey,
    phone_name: claim.phoneName,
  });
}

async function authedDevice(request: Request, env: Env, deviceId: string): Promise<DeviceRecord | null> {
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
  if (token.length === 0) return null;
  const device = await kvGetJson<DeviceRecord>(env.PRO_KV, deviceKey(deviceId));
  if (device === null) return null;
  const presented = await sha256Hex(token);
  return constEq(presented, device.secretHash) ? device : null;
}

function unauthorized(): Response {
  return jsonResponse({ ok: false, error: "unauthorized" }, { status: 401 });
}

/** POST /relay/send {device_id, to, envelope_b64} (Bearer mailbox secret) */
export async function handleRelaySend(request: Request, env: Env): Promise<Response> {
  const kv = env.PRO_KV;
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return badRequest("invalid JSON body");
  }
  const deviceId = body.device_id;
  const to = body.to;
  const envelopeB64 = body.envelope_b64;
  if (typeof deviceId !== "string" || deviceId.length === 0) return badRequest("device_id is required");
  if (to !== "desktop" && to !== "phone") return badRequest("to must be desktop or phone");
  if (!isB64String(envelopeB64, MAX_ENVELOPE_CHARS)) return badRequest("envelope_b64 is invalid or too large");
  if ((await authedDevice(request, env, deviceId)) === null) return unauthorized();
  if (!(await rlAllow(kv, "send", deviceId, SENDS_PER_DEVICE_PER_HOUR))) {
    return jsonResponse({ ok: false, error: "too many messages — try again later" }, { status: 429 });
  }
  const id = crypto.randomUUID();
  const msg: MsgRecord = { to, envelopeB64, ts: Date.now() };
  await kv.put(msgKey(deviceId, id), JSON.stringify(msg), { expirationTtl: MSG_TTL_SECS });
  const ikey = indexKey(deviceId, to);
  const index = (await kvGetJson<string[]>(kv, ikey)) ?? [];
  index.push(id);
  const dropped = index.splice(0, Math.max(0, index.length - MAX_INDEX));
  for (const old of dropped) {
    await kv.delete(msgKey(deviceId, old));
  }
  await kv.put(ikey, JSON.stringify(index), { expirationTtl: MSG_TTL_SECS });
  return jsonResponse({ ok: true, id });
}

/** GET /relay/inbox?device_id=&to= (Bearer mailbox secret) */
export async function handleRelayInbox(request: Request, env: Env): Promise<Response> {
  const kv = env.PRO_KV;
  const url = new URL(request.url);
  const deviceId = url.searchParams.get("device_id") ?? "";
  const to = url.searchParams.get("to") ?? "";
  if (deviceId.length === 0 || (to !== "desktop" && to !== "phone")) {
    return badRequest("device_id and to (desktop|phone) are required");
  }
  if ((await authedDevice(request, env, deviceId)) === null) return unauthorized();
  const index = (await kvGetJson<string[]>(kv, indexKey(deviceId, to))) ?? [];
  const messages: Array<{ id: string; envelope_b64: string; ts: number }> = [];
  for (const id of index) {
    const msg = await kvGetJson<MsgRecord>(kv, msgKey(deviceId, id));
    if (msg !== null && msg.to === to) {
      messages.push({ id, envelope_b64: msg.envelopeB64, ts: msg.ts });
    }
  }
  return jsonResponse({ ok: true, messages });
}

/** POST /relay/ack {device_id, ids[]} (Bearer mailbox secret) */
export async function handleRelayAck(request: Request, env: Env): Promise<Response> {
  const kv = env.PRO_KV;
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return badRequest("invalid JSON body");
  }
  const deviceId = body.device_id;
  const ids = body.ids;
  if (typeof deviceId !== "string" || deviceId.length === 0) return badRequest("device_id is required");
  if (!Array.isArray(ids) || ids.some((i) => typeof i !== "string")) {
    return badRequest("ids must be an array of strings");
  }
  if ((await authedDevice(request, env, deviceId)) === null) return unauthorized();
  const idSet = new Set(ids as string[]);
  for (const id of idSet) {
    await kv.delete(msgKey(deviceId, id));
  }
  for (const to of ["desktop", "phone"] as const) {
    const ikey = indexKey(deviceId, to);
    const index = (await kvGetJson<string[]>(kv, ikey)) ?? [];
    const kept = index.filter((id) => !idSet.has(id));
    if (kept.length !== index.length) {
      await kv.put(ikey, JSON.stringify(kept), { expirationTtl: MSG_TTL_SECS });
    }
  }
  return jsonResponse({ ok: true });
}

/** POST /relay/revoke {device_id} (Bearer mailbox secret) — deletes the pairing entirely. */
export async function handleRelayRevoke(request: Request, env: Env): Promise<Response> {
  const kv = env.PRO_KV;
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return badRequest("invalid JSON body");
  }
  const deviceId = body.device_id;
  if (typeof deviceId !== "string" || deviceId.length === 0) return badRequest("device_id is required");
  if ((await authedDevice(request, env, deviceId)) === null) return unauthorized();
  for (const to of ["desktop", "phone"] as const) {
    const ikey = indexKey(deviceId, to);
    const index = (await kvGetJson<string[]>(kv, ikey)) ?? [];
    for (const id of index) {
      await kv.delete(msgKey(deviceId, id));
    }
    await kv.delete(ikey);
  }
  await kv.delete(deviceKey(deviceId));
  await kv.delete(pushKey(deviceId));
  return jsonResponse({ ok: true });
}

/** POST /relay/push/register {device_id, endpoint, platform?} (Bearer mailbox secret) — UnifiedPush endpoint URL from the phone's distributor. */
export async function handleRelayPushRegister(request: Request, env: Env): Promise<Response> {
  const kv = env.PRO_KV;
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return badRequest("invalid JSON body");
  }
  const deviceId = body.device_id;
  const endpoint = typeof body.endpoint === "string" ? body.endpoint : body.token;
  const platform = body.platform === undefined ? "unifiedpush" : body.platform;
  if (typeof deviceId !== "string" || deviceId.length === 0) return badRequest("device_id is required");
  if (
    typeof endpoint !== "string" ||
    endpoint.length < 20 ||
    endpoint.length > 600 ||
    !endpoint.startsWith("https://")
  ) {
    return badRequest("endpoint must be an https URL of 20..600 characters");
  }
  if (platform !== "unifiedpush") return badRequest('platform must be "unifiedpush"');
  if ((await authedDevice(request, env, deviceId)) === null) return unauthorized();
  if (!(await rlAllow(kv, "push-register", deviceId, PUSH_REGISTERS_PER_DEVICE_PER_HOUR))) {
    return jsonResponse({ ok: false, error: "too many push registrations — try again later" }, { status: 429 });
  }
  const record: PushRecord = { endpoint, platform, updatedAt: Date.now() };
  // No TTL: an endpoint refresh overwrites in place; revoke deletes it.
  await kv.put(pushKey(deviceId), JSON.stringify(record));
  return jsonResponse({ ok: true });
}


/** POST /relay/push/notify {device_id} (Bearer mailbox secret) — wakes the paired phone:
 *  sets the wake flag its in-app daemon long-poll observes, and POSTs the registered
 *  UnifiedPush distributor endpoint when one exists (best-effort knock). */
export async function handleRelayPushNotify(request: Request, env: Env): Promise<Response> {
  const kv = env.PRO_KV;
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return badRequest("invalid JSON body");
  }
  const deviceId = body.device_id;
  if (typeof deviceId !== "string" || deviceId.length === 0) return badRequest("device_id is required");
  if ((await authedDevice(request, env, deviceId)) === null) return unauthorized();
  if (!(await rlAllow(kv, "push-notify", deviceId, PUSH_NOTIFIES_PER_DEVICE_PER_HOUR))) {
    return jsonResponse({ ok: false, error: "too many push notifications — try again later" }, { status: 429 });
  }
  // Primary delivery: the in-app daemon long-poll (/relay/wake) observes this flag.
  await kv.put(wakeKey(deviceId), "1", { expirationTtl: 120 });
  const push = await kvGetJson<PushRecord>(kv, pushKey(deviceId));
  const endpoint = push?.endpoint ?? (push as { token?: unknown } | null)?.token;
  if (typeof endpoint === "string" && endpoint !== "") {
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "needs_you" }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 404 || res.status === 410) {
        // Endpoint gone (distributor forgot this app): forget it; wake flag above still delivered.
        await kv.delete(pushKey(deviceId));
      }
    } catch {
      // Best-effort knock; the wake flag is the reliable path.
    }
  }
  return jsonResponse({ ok: true, delivered: true });
}

/** GET /relay/wake?device_id=&timeout_ms= (Bearer mailbox secret) — long-poll for knocks.
 *  Holds up to timeout_ms (clamped 25s) for the wake flag notify sets; consuming it clears it. */
export async function handleRelayWake(request: Request, env: Env): Promise<Response> {
  const kv = env.PRO_KV;
  const deviceId = new URL(request.url).searchParams.get("device_id") ?? "";
  if (deviceId.length === 0) return badRequest("device_id is required");
  if ((await authedDevice(request, env, deviceId)) === null) return unauthorized();
  if (!(await rlAllow(kv, "wake", deviceId, WAKE_POLLS_PER_DEVICE_PER_HOUR))) {
    return jsonResponse({ ok: false, error: "too many wake polls — try again later" }, { status: 429 });
  }
  const rawTimeout = Number.parseInt(new URL(request.url).searchParams.get("timeout_ms") ?? "25000", 10);
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.min(Math.max(rawTimeout, 0), 25_000) : 25_000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const flag = await kv.get(wakeKey(deviceId));
    if (flag !== null) {
      await kv.delete(wakeKey(deviceId));
      return jsonResponse({ ok: true, wake: true });
    }
    if (Date.now() >= deadline) {
      return jsonResponse({ ok: true, wake: false });
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

/** Bot-ingress auth: shared secret via path segment, `x-gestu-bot-secret` header, or the
 *  Slack legacy verification-token form field; or a valid GitHub HMAC signature. */
async function botSecretOk(
  request: Request,
  env: Env,
  presentedPathSecret: string,
  formToken: string | null,
  rawBody: string,
): Promise<boolean> {
  const shared = env.BOT_SHARED_SECRET ?? "";
  if (shared.length > 0) {
    const headerSecret = request.headers.get("x-gestu-bot-secret") ?? "";
    if (constEq(presentedPathSecret, shared)) return true;
    if (constEq(headerSecret, shared)) return true;
    if (formToken !== null && constEq(formToken, shared)) return true;
  }
  const ghSecret = env.BOT_GITHUB_SECRET ?? "";
  const sig = request.headers.get("x-hub-signature-256") ?? "";
  if (ghSecret.length > 0 && sig.startsWith("sha256=")) {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(ghSecret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
    const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (constEq(sig.slice("sha256=".length), hex)) return true;
  }
  return false;
}

/** POST /relay/bot/hook/{alias}/{secret} — Slack slash commands, GitHub webhooks, and
 *  generic JSON posts land in the desktop's bot queue (drained over the device-auth
 *  relay channel). The desktop never listens on the public internet itself. */
export async function handleRelayBotHook(request: Request, env: Env): Promise<Response> {
  const kv = env.PRO_KV;
  if ((env.BOT_SHARED_SECRET ?? "").length === 0 && (env.BOT_GITHUB_SECRET ?? "").length === 0) {
    return jsonResponse(
      { ok: false, error: "bot ingress is not configured on this relay" },
      { status: 503 },
    );
  }
  const rest = new URL(request.url).pathname.slice("/relay/bot/hook/".length);
  const parts = rest.split("/").map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  });
  const alias = parts[0] ?? "";
  const pathSecret = parts[1] ?? "";
  if (!BOT_ALIAS_RE.test(alias)) return badRequest("invalid bot alias");

  const rawBody = await request.text();
  if (rawBody.length > 16384) return badRequest("bot payload too large");
  const contentType = request.headers.get("content-type") ?? "";
  const isJson = contentType.includes("application/json");

  let form: URLSearchParams | null = null;
  let json: Record<string, unknown> | null = null;
  if (isJson) {
    try {
      json = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return badRequest("invalid JSON body");
    }
  } else {
    form = new URLSearchParams(rawBody);
  }

  const formToken = form?.get("token") ?? null;
  if (!(await botSecretOk(request, env, pathSecret, formToken, rawBody))) return unauthorized();
  if (!(await rlAllow(kv, "bot-hook", alias, BOT_HOOKS_PER_ALIAS_PER_HOUR))) {
    return jsonResponse({ ok: false, error: "too many bot messages — try again later" }, { status: 429 });
  }

  let source = "webhook";
  let text = "";
  let replyRef: string | null = null;
  let projectId: string | null = null;
  let preset: string | null = null;
  const ghEvent = request.headers.get("x-github-event");
  const ghObj =
    json !== null && typeof json === "object"
      ? ((json.pull_request ?? json.issue) as Record<string, unknown> | undefined)
      : undefined;
  if (ghEvent !== null || ghObj !== undefined || json?.check_run !== undefined) {
    const sender = (json?.sender as Record<string, unknown> | undefined)?.login;
    const url = typeof ghObj?.html_url === "string" ? ghObj.html_url : "";
    const title = typeof ghObj?.title === "string" ? ghObj.title : "";
    source = "github";
    const comment = json?.comment as Record<string, unknown> | undefined;
    const commentBody = typeof comment?.body === "string" ? comment.body : "";
    const checkRun = json?.check_run as Record<string, unknown> | undefined;
    if (commentBody.length > 0) {
      // issue_comment: the comment text is the job; reply_ref routes the result
      // back as a comment on the same issue/PR via the GitHub API.
      const cUser = (comment?.user as Record<string, unknown> | undefined)?.login;
      const cUrl = typeof comment?.html_url === "string" ? comment.html_url : "";
      text = `GitHub comment by ${typeof cUser === "string" ? cUser : "unknown"} on ${title}: ${commentBody} ${cUrl}`.trim();
      const repoFull = (json?.repository as Record<string, unknown> | undefined)?.full_name;
      const issueNum = typeof ghObj?.number === "number" ? ghObj.number : null;
      if (typeof repoFull === "string" && issueNum !== null) {
        replyRef = `github:${repoFull}/${issueNum}`;
      }
    } else if (checkRun !== undefined) {
      // check_run: CI result becomes the job; reply lands on the linked PR.
      const cName = typeof checkRun.name === "string" ? checkRun.name : "check";
      const cConc =
        typeof checkRun.conclusion === "string"
          ? checkRun.conclusion
          : typeof checkRun.status === "string"
            ? checkRun.status
            : "";
      const cUrl = typeof checkRun.html_url === "string" ? checkRun.html_url : "";
      text = [`GitHub check_run ${cName} ${cConc}:`, cUrl].filter((s) => s.length > 0).join(" ");
      const repoFull = (json?.repository as Record<string, unknown> | undefined)?.full_name;
      const prs = checkRun.pull_requests as Array<Record<string, unknown>> | undefined;
      const prNum = typeof prs?.[0]?.number === "number" ? (prs[0].number as number) : null;
      if (typeof repoFull === "string" && prNum !== null) {
        replyRef = `github:${repoFull}/${prNum}`;
      }
    } else {
      text = [
        `GitHub ${ghEvent ?? "event"}${typeof sender === "string" ? ` by ${sender}` : ""}:`,
        title,
        url,
      ]
        .filter((s) => s.length > 0)
        .join(" ");
    }
    if (typeof json?.gestu_project_id === "string") projectId = json.gestu_project_id;
    if (typeof json?.gestu_preset === "string") preset = json.gestu_preset.slice(0, 32);
  } else if (form !== null && (form.get("text") !== null || form.get("response_url") !== null)) {
    const channel = form.get("channel_name") ?? "";
    const user = form.get("user_name") ?? "";
    const who = [channel ? `#${channel}` : "", user ? `@${user}` : ""].filter(Boolean).join(" ");
    source = "slack";
    text = `${who ? `[${who}] ` : ""}${form.get("text") ?? ""}`.trim();
    replyRef = form.get("response_url");
    projectId = form.get("project_id");
    preset = form.get("preset")?.slice(0, 32) ?? null;
  } else if (json !== null) {
    source = typeof json.source === "string" && json.source.length > 0 ? json.source : "webhook";
    text = typeof json.text === "string" ? json.text : "";
    replyRef = typeof json.reply_ref === "string" ? json.reply_ref : null;
    projectId = typeof json.project_id === "string" ? json.project_id : null;
    preset = typeof json.preset === "string" ? json.preset.slice(0, 32) : null;
  }
  text = text.trim().slice(0, 4000);
  if (text.length === 0) return badRequest("text is required");

  const msg: BotMessageRecord = {
    id: crypto.randomUUID(),
    source,
    text,
    reply_ref: replyRef,
    project_id: projectId,
    preset,
    ts: Date.now(),
  };
  const queue = (await kvGetJson<BotMessageRecord[]>(kv, botKey(alias))) ?? [];
  queue.push(msg);
  while (queue.length > BOT_QUEUE_MAX) queue.shift();
  await kv.put(botKey(alias), JSON.stringify(queue), { expirationTtl: BOT_QUEUE_TTL_SECS });

  if (source === "slack" && replyRef !== null) {
    return jsonResponse({
      response_type: "ephemeral",
      text: "Gestu received it — working on it. The result will be posted here when the job finishes.",
    });
  }
  return jsonResponse({ ok: true, queued: true, id: msg.id }, { status: 202 });
}

/** GET /relay/bot/drain?device_id=&alias= (Bearer mailbox secret) — desktop pulls + clears its queue. */
export async function handleRelayBotDrain(request: Request, env: Env): Promise<Response> {
  const kv = env.PRO_KV;
  const url = new URL(request.url);
  const deviceId = url.searchParams.get("device_id") ?? "";
  const alias = url.searchParams.get("alias") ?? "";
  if (deviceId.length === 0 || !BOT_ALIAS_RE.test(alias)) return badRequest("device_id and a valid alias are required");
  if ((await authedDevice(request, env, deviceId)) === null) return unauthorized();
  const messages = (await kvGetJson<BotMessageRecord[]>(kv, botKey(alias))) ?? [];
  await kv.delete(botKey(alias));
  return jsonResponse({ ok: true, messages });
}

/** POST /relay/bot/reply {device_id, reply_ref, text} (Bearer mailbox secret) — forwards a
 *  finished-job note to a Slack response_url (host-locked to hooks.slack.com, SSRF guard)
 *  or posts it as a GitHub issue/PR comment for `github:{owner}/{repo}/{issue}` refs. */
export async function handleRelayBotReply(request: Request, env: Env): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return badRequest("invalid JSON body");
  }
  const deviceId = body.device_id;
  const replyRef = body.reply_ref;
  const text = body.text;
  if (typeof deviceId !== "string" || deviceId.length === 0) return badRequest("device_id is required");
  const ghMatch =
    typeof replyRef === "string"
      ? replyRef.match(/^github:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(\d+)$/)
      : null;
  if (
    typeof replyRef !== "string" ||
    (!replyRef.startsWith("https://hooks.slack.com/") && ghMatch === null)
  ) {
    return badRequest("reply_ref must be an https://hooks.slack.com/ URL or github:{owner}/{repo}/{issue}");
  }
  if (typeof text !== "string" || text.trim().length === 0) return badRequest("text is required");
  if ((await authedDevice(request, env, deviceId)) === null) return unauthorized();
  if (ghMatch !== null) {
    const token = env.BOT_GITHUB_TOKEN ?? "";
    if (token.length === 0) {
      return jsonResponse({ ok: false, error: "github replies not configured" }, { status: 503 });
    }
    const [, owner, repo, issue] = ghMatch;
    let ghRes: Response;
    try {
      ghRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/issues/${issue}/comments`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ body: text.slice(0, 4000) }),
      });
    } catch {
      return jsonResponse({ ok: false, error: "github reply failed" }, { status: 502 });
    }
    if (!ghRes.ok) return jsonResponse({ ok: false, error: "github reply failed" }, { status: 502 });
    return jsonResponse({ ok: true });
  }
  let res: Response;
  try {
    res = await fetch(replyRef, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: text.slice(0, 4000) }),
    });
  } catch {
    return jsonResponse({ ok: false, error: "slack reply failed" }, { status: 502 });
  }
  if (!res.ok) return jsonResponse({ ok: false, error: "slack reply failed" }, { status: 502 });
  return jsonResponse({ ok: true });
}
