import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { expect, it } from "vitest";
import type { Env } from "../src/config";
import { DEFAULT_IMAGE_COST_MICRO_USD } from "../src/constants";
import { LicenceMeter } from "../src/licence-meter";
import { recordTierUsage, readTierUsage } from "../src/quota";
import { fakeKv } from "./fake-kv";

const now = Date.UTC(2026, 11, 20);
const nextMonth = Date.UTC(2027, 0, 1);

it("migrates existing chat spend, persists the separate frontier balance and resets it in January", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE monthly_usage (
      period_id TEXT PRIMARY KEY, used_micro_usd INTEGER, tokens INTEGER, input_tokens INTEGER,
      output_tokens INTEGER, request_count INTEGER, image_count INTEGER, updated_at INTEGER
    )`);
    db.prepare("INSERT INTO monthly_usage VALUES ('2026-12', ?, 20, 15, 5, 1, 1, ?)")
      .run(6_999_999 + DEFAULT_IMAGE_COST_MICRO_USD, now);
    const sql = {
      exec(query: string, ...args: SQLInputValue[]) {
        if (query.includes("CREATE TABLE")) {
          db.exec(query);
          return [];
        }
        return db.prepare(query).all(...args);
      },
    };
    const open = () => new LicenceMeter({ storage: { sql } } as unknown as DurableObjectState, {
      PRO_OVERFLOW_UPSTREAM_BASE_URL: "https://example.services.ai.azure.com/openai/v1",
      PRO_OVERFLOW_UPSTREAM_MODEL_ID: "deepseek",
    } as Env);
    const meter = open();
    expect((await meter.getUsage(undefined, now)).frontierMicroUsd).toBe(6_999_999);
    await meter.recordSpend({ costMicroUsd: 1, frontierMicroUsd: 1, tokens: 1, now });
    await meter.recordSpend({ costMicroUsd: 4_000_000, frontierMicroUsd: 0, tokens: 1, now });
    await meter.recordImageSpend({ costMicroUsd: 12000, imageCount: 1, now });
    const restored = open();
    expect(await restored.getUsage(undefined, now)).toMatchObject({
      frontierMicroUsd: 7_000_000, usedMicroUsd: 11_012_000 + DEFAULT_IMAGE_COST_MICRO_USD,
      exhausted: false, imageCount: 2, usedPpm: 1_000_000,
    });
    expect((await restored.getUsage(undefined, nextMonth)).frontierMicroUsd).toBe(0);
  } finally {
    db.close();
  }
});

it("persists only frontier spend for KV keys", async () => {
  const kv = fakeKv();
  await recordTierUsage(kv, "test", 10, 1, now, 7_000_000);
  await recordTierUsage(kv, "test", 12, 2, now, 0);
  expect(await readTierUsage(kv, "test", now)).toMatchObject({
    frontierMicroUsd: 7_000_000, inputTokens: 22, outputTokens: 3,
  });
  expect((await readTierUsage(kv, "test", nextMonth)).frontierMicroUsd ?? 0).toBe(0);
});
