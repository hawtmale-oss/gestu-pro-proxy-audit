import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { calculateCostMicroUsd, parsePriceTable } from "../src/cost";
import { responsesJsonToChatCompletion } from "../src/responses-adapter";
import { createUsageCollector } from "../src/streaming";

const config = readFileSync(existsSync("wrangler.toml") ? "wrangler.toml" : "wrangler.example.toml", "utf8");
const priceTable = parsePriceTable(config.match(/^GESTU_PRICE_TABLE = '(.+)'/m)?.[1]);
const model = config.match(/^ULTRA_UPSTREAM_MODEL_ID = "(.+)"/m)?.[1];

function price(input: number, details: Record<string, unknown>, deployment = model) {
  const chat = responsesJsonToChatCompletion({
    usage: { input_tokens: input, input_tokens_details: details, output_tokens: 10 },
  }, "gestu-ultra");
  const collector = createUsageCollector();
  collector.add(chat.usage);
  collector.add(chat.usage);
  return calculateCostMicroUsd({
    usage: collector.detailedCounts(), model: deployment, priceTable, now: 0,
  });
}

it("prices Azure Astra cache reads and both write lifetimes exactly once", () => {
  const details = {
    cached_tokens: 100,
    cache_write_tokens: 50,
    cache_write_tokens_details: { ttl_30m_tokens: 30, ttl_12h_tokens: 20 },
  };
  expect(price(200, details)).toBe(40 + 400 + 300 + 400 + 400);
  expect(price(300000, details)).toBe(80 + 299850 * 16 + 600 + 800 + 600);
  expect(price(200, details, "gpt-6.2-sol-Pro")).toBe(10 + 250 + 100);
});

it("switches the entire request to long pricing only above 272k including cached input", () => {
  expect(price(272000, { cached_tokens: 100 })).toBe(40 + 271900 * 8 + 400);
  expect(price(272001, { cached_tokens: 100 })).toBe(80 + 271901 * 16 + 600);
});

it("bounds writes to misses and uses the default lifetime without a breakdown", () => {
  expect(price(100, { cached_tokens: 80, cache_write_tokens: 100 })).toBe(32 + 200 + 400);
});
