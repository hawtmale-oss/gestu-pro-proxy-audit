/**
 * App version gate: refuses app builds older than the supported floor with `426`.
 *
 * The app names itself in every request as `User-Agent: Gestu/<version> (<platform>)` (Ktor's
 * `UserAgent` plugin in `Requests.kt`, present since before 2.0). A request whose agent parses to a
 * version below `GESTU_APP_MIN_VERSION`, or to one listed in `GESTU_APP_RETIRED_VERSIONS`, gets a 426
 * before anything is read, minted or metered.
 *
 * Anything that does not identify as `Gestu/<n>` passes untouched: Google's Pub/Sub push, operator
 * curl, the Windows app (reqwest sends no agent), and the entitlement service. The gate is a
 * retirement notice, not authentication; a client that lies about its version gets in, and that is
 * fine.
 *
 * Why the body looks the way it does — every installed build reads errors the same way
 * (`Requests.handleOpenAICompatibleError`, unchanged from 2.0 through 2.8):
 *
 *  * Only `error.message` from a JSON body reaches the screen. A plain-text body is shown as
 *    "426 Upgrade Required" with no way forward, so the body is the OpenAI error envelope.
 *  * For a status the app has no branch for, it scans the message for "upgrade", "subscription",
 *    "quota", "credit", "exhausted" and "spending limit" and, on a hit, opens the out-of-credit
 *    screen. The message therefore says "update" and never any of those words.
 *  * The account endpoints read a top-level `message`, so the body carries one as well.
 *
 * `GESTU_APP_RETIRED_VERSIONS` exists because the build of 2026-11-11 shipped as 2.23.0 (versionCode
 * 33, between 2.2.0 and 2.5.0). As a number it sorts above every later release, so a floor alone
 * lets it through. Drop it from the list before a real 2.23 ships.
 *
 * Set `GESTU_APP_MIN_VERSION` to "" to switch the whole gate off.
 */

import type { Env } from "./config";
import { jsonResponse } from "./responses";

/** `[major, minor, patch]`; a missing part is 0. */
export type AppVersion = readonly [number, number, number];

export interface AppVersionPolicy {
  /** null = gate off. */
  minimum: AppVersion | null;
  minimumLabel: string;
  latestLabel: string;
  retired: AppVersion[];
  downloadUrl: string;
}

export const DEFAULT_APP_DOWNLOAD_URL = "https://gestu.ca/download";

/** `Gestu/2.8.2 (Android)` → `2.8.2`. Anchored, so `Mozilla/5.0 (compatible; Gestu/1.0)` is not a match. */
const USER_AGENT_PATTERN = /^Gestu\/(\d{1,6})(?:\.(\d{1,6}))?(?:\.(\d{1,6}))?/i;

/** A configured version: `2.8.2`, `2.8`, `v2.8.2`. Strict, so a typo turns the gate off rather than guessing. */
const CONFIG_VERSION_PATTERN = /^v?(\d{1,6})(?:\.(\d{1,6}))?(?:\.(\d{1,6}))?$/i;

export function parseConfigVersion(raw: string | undefined): AppVersion | null {
  const match = CONFIG_VERSION_PATTERN.exec((raw ?? "").trim());
  return match === null ? null : toVersion(match);
}

/** The version the app claims in its User-Agent, or null when the caller is not the Gestu app. */
export function parseClientVersion(userAgent: string | null): AppVersion | null {
  const match = USER_AGENT_PATTERN.exec((userAgent ?? "").trim());
  return match === null ? null : toVersion(match);
}

export function compareVersions(a: AppVersion, b: AppVersion): number {
  return Math.sign(a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
}

export function formatVersion(version: AppVersion): string {
  return version.join(".");
}

export function readAppVersionPolicy(env: Env): AppVersionPolicy {
  const minimumRaw = (env.GESTU_APP_MIN_VERSION ?? "").trim();
  const minimum = parseConfigVersion(minimumRaw);
  if (minimumRaw !== "" && minimum === null) {
    console.error(`config: GESTU_APP_MIN_VERSION "${minimumRaw}" is not a version; the app version gate is off`);
  }
  const latest = parseConfigVersion(env.GESTU_APP_LATEST_VERSION);
  const retired = (env.GESTU_APP_RETIRED_VERSIONS ?? "")
    .split(",")
    .map((part) => parseConfigVersion(part))
    .filter((version): version is AppVersion => version !== null);
  const minimumLabel = minimum === null ? "" : formatVersion(minimum);
  return {
    minimum,
    minimumLabel,
    latestLabel: latest === null ? minimumLabel : formatVersion(latest),
    retired,
    downloadUrl: (env.GESTU_APP_DOWNLOAD_URL ?? "").trim() || DEFAULT_APP_DOWNLOAD_URL,
  };
}

/** True when `version` must update. Always false while the gate is off. */
export function isUnsupported(policy: AppVersionPolicy, version: AppVersion): boolean {
  if (policy.minimum === null) return false;
  if (compareVersions(version, policy.minimum) < 0) return true;
  return policy.retired.some((retired) => compareVersions(version, retired) === 0);
}

/**
 * The 426 for a request from an unsupported build, or null to let it through.
 *
 * Pure: no KV, no Durable Object, so old clients are turned away before they cost a read.
 */
export function appVersionGate(
  request: Request,
  env: Env,
  method: string,
  pathname: string,
  policy: AppVersionPolicy = readAppVersionPolicy(env),
): Response | null {
  const version = parseClientVersion(request.headers.get("user-agent"));
  if (version === null || !isUnsupported(policy, version)) return null;
  const clientLabel = formatVersion(version);
  console.log(`app-version: refused Gestu/${clientLabel} ${method} ${pathname}`);
  return updateRequiredResponse(policy, clientLabel);
}

export function updateRequiredMessage(policy: AppVersionPolicy, clientLabel: string): string {
  const link = policy.downloadUrl.replace(/^https?:\/\//i, "");
  return (
    `Gestu ${clientLabel} is no longer supported. ` +
    `Get Gestu ${policy.latestLabel} at ${link}, or update from Settings > General > Updates.`
  );
}

export function updateRequiredResponse(policy: AppVersionPolicy, clientLabel: string): Response {
  const message = updateRequiredMessage(policy, clientLabel);
  return jsonResponse(
    {
      ok: false,
      reason: "update_required",
      message,
      error: { message, type: "gestu_update_required", code: "update_required", param: null },
      clientVersion: clientLabel,
      minimum: policy.minimumLabel,
      latest: policy.latestLabel,
      downloadUrl: policy.downloadUrl,
    },
    {
      status: 426,
      headers: {
        "X-Gestu-Min-Version": policy.minimumLabel,
        "X-Gestu-Latest-Version": policy.latestLabel,
      },
    },
  );
}

/**
 * `GET /api/app-version`: the launch check for builds that want to ask before they hit a 426.
 * Never gated itself. `updateRequired` is null when the caller did not send a Gestu agent.
 */
export function handleAppVersion(request: Request, env: Env): Response {
  const policy = readAppVersionPolicy(env);
  const version = parseClientVersion(request.headers.get("user-agent"));
  return jsonResponse({
    ok: true,
    latest: policy.latestLabel || null,
    minimum: policy.minimumLabel || null,
    downloadUrl: policy.downloadUrl,
    clientVersion: version === null ? null : formatVersion(version),
    updateRequired: version === null ? null : isUnsupported(policy, version),
  });
}

function toVersion(match: RegExpExecArray): AppVersion {
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}
