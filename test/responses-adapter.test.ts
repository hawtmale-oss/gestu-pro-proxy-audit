import { describe, expect, it } from "vitest";
import {
  chatCompletionsToResponsesRequest,
  createResponsesToChatCompletionsStream,
  requiresResponsesApi,
  responsesJsonToChatCompletion,
} from "../src/responses-adapter";

describe("OpenAI Responses API adapter", () => {
  it("detects OpenAI reasoning models that require /responses", () => {
    expect(requiresResponsesApi("gpt-6.2-sol")).toBe(true);
    expect(requiresResponsesApi("gpt-5.4")).toBe(true);
    expect(requiresResponsesApi("o3-mini")).toBe(true);
    expect(requiresResponsesApi("DeepSeek-V4.1-Flash-1017")).toBe(false);
    expect(requiresResponsesApi("deepseek-flash")).toBe(false);
  });

  it("converts Chat Completions request with tools, history, multimodal content, and reasoning effort", () => {
    const req = chatCompletionsToResponsesRequest({
      model: "gpt-6.2-sol",
      stream: true,
      reasoning_effort: "high",
      max_completion_tokens: 8192,
      messages: [
        { role: "system", content: "You are Gestu." },
        {
          role: "user",
          content: [
            { type: "text", text: "What is in this photo?" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AAA", detail: "high" } },
          ],
        },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "get_time", arguments: '{"tz":"UTC"}' } },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "19:20 UTC" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "get_time",
            description: "Gets current time",
            parameters: { type: "object", properties: { tz: { type: "string" } }, required: ["tz"] },
          },
        },
      ],
      tool_choice: { type: "function", function: { name: "get_time" } },
    });

    expect(req.model).toBe("gpt-6.2-sol");
    expect(req.store).toBe(false);
    expect(req.stream).toBe(true);
    expect(req.reasoning).toEqual({ effort: "high" });
    expect(req.max_output_tokens).toBe(8192);
    expect(req.input).toEqual([
      { role: "developer", content: "You are Gestu." },
      {
        role: "user",
        content: [
          { type: "input_text", text: "What is in this photo?" },
          { type: "input_image", image_url: "data:image/png;base64,AAA", detail: "high" },
        ],
      },
      { type: "function_call", call_id: "call_1", name: "get_time", arguments: '{"tz":"UTC"}' },
      { type: "function_call_output", call_id: "call_1", output: "19:20 UTC" },
    ]);
    expect(req.tools).toEqual([
      {
        type: "function",
        name: "get_time",
        description: "Gets current time",
        parameters: { type: "object", properties: { tz: { type: "string" } }, required: ["tz"] },
        strict: false,
      },
    ]);
    expect(req.tool_choice).toEqual({ type: "function", name: "get_time" });
  });

  it("preserves explicit strict: true while defaulting omitted strict to false", () => {
    const req = chatCompletionsToResponsesRequest({
      model: "gpt-6.3-astra-1",
      messages: [{ role: "user", content: "Check my email" }],
      tools: [
        {
          type: "function",
          function: {
            name: "check_email",
            parameters: {
              type: "object",
              properties: { account_id: { type: "string" } },
              required: [],
            },
          },
        },
        {
          type: "function",
          function: {
            name: "strict_tool",
            strict: true,
            parameters: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
              additionalProperties: false,
            },
          },
        },
      ],
    });
    expect(req.tools?.[0]).toMatchObject({ name: "check_email", strict: false });
    expect(req.tools?.[1]).toMatchObject({ name: "strict_tool", strict: true });
  });

  it("translates Responses SSE stream (text + tool call + usage) into Chat Completions SSE", async () => {
    const sse = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_123","created_at":1795825180}}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"id":"fc_1","type":"function_call","call_id":"call_abc","name":"get_time","arguments":""}}\n\n',
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"tz\\":\\"UTC\\"}"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_123","status":"completed","usage":{"input_tokens":46,"input_tokens_details":{"cached_tokens":10},"output_tokens":18,"output_tokens_details":{"reasoning_tokens":4},"total_tokens":64}}}\n\n',
    ].join("");

    const encoder = new TextEncoder();
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sse));
        controller.close();
      },
    });
    const outStream = input.pipeThrough(createResponsesToChatCompletionsStream("gestu-pro-flash"));
    const outText = await new Response(outStream).text();

    const dataLines = outText
      .split(/\r?\n\r?\n/)
      .filter((b) => b.startsWith("data: "))
      .map((b) => b.slice(6));
    expect(dataLines[dataLines.length - 1]).toBe("[DONE]");

    const chunks = dataLines.slice(0, -1).map((s) => JSON.parse(s));
    expect(chunks[0].choices[0].delta).toEqual({
      role: "assistant",
      reasoning_content: "Using tools.",
    });
    expect(chunks[1].choices[0].delta).toEqual({
      tool_calls: [{ index: 0, id: "call_abc", type: "function", function: { name: "get_time", arguments: "" } }],
    });
    expect(chunks[2].choices[0].delta).toEqual({
      tool_calls: [{ index: 0, function: { arguments: '{"tz":"UTC"}' } }],
    });
    expect(chunks[3].choices[0].finish_reason).toBe("tool_calls");
    expect(chunks[4].usage).toEqual({
      prompt_tokens: 46,
      completion_tokens: 18,
      total_tokens: 64,
      prompt_tokens_details: { cached_tokens: 10 },
      completion_tokens_details: { reasoning_tokens: 4 },
    });
  });

  it("preserves real reasoning_summary_text.delta without emitting a synthetic fallback", async () => {
    const sse = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_456","created_at":1795825181}}\n\n',
      'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"Checking inbox first."}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"id":"fc_1","type":"function_call","call_id":"call_mail","name":"check_email","arguments":""}}\n\n',
      'event: response.function_call_arguments.done\ndata: {"type":"response.function_call_arguments.done","item_id":"fc_1","arguments":"{}"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_456","status":"completed"}}\n\n',
    ].join("");

    const encoder = new TextEncoder();
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sse));
        controller.close();
      },
    });
    const outStream = input.pipeThrough(createResponsesToChatCompletionsStream("gestu-pro-flash"));
    const outText = await new Response(outStream).text();
    const chunks = outText
      .split(/\r?\n\r?\n/)
      .filter((b) => b.startsWith("data: ") && b !== "data: [DONE]")
      .map((b) => JSON.parse(b.slice(6)));

    expect(chunks[0].choices[0].delta).toEqual({
      role: "assistant",
      reasoning_content: "Checking inbox first.",
    });
    expect(chunks[1].choices[0].delta).toEqual({
      tool_calls: [{ index: 0, id: "call_mail", type: "function", function: { name: "check_email", arguments: "" } }],
    });
    expect(chunks[2].choices[0].delta).toEqual({
      tool_calls: [{ index: 0, function: { arguments: "{}" } }],
    });
    expect(chunks[3].choices[0].finish_reason).toBe("tool_calls");
  });

  it("falls back to output_item.done when function_call added/delta events are omitted", async () => {
    const sse = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_789","created_at":1795825182}}\n\n',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"id":"fc_9","type":"function_call","call_id":"call_done","name":"check_email","arguments":"{\\"limit\\":5}"}}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_789","status":"completed"}}\n\n',
    ].join("");

    const encoder = new TextEncoder();
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sse));
        controller.close();
      },
    });
    const outStream = input.pipeThrough(createResponsesToChatCompletionsStream("gestu-pro-flash"));
    const outText = await new Response(outStream).text();
    const chunks = outText
      .split(/\r?\n\r?\n/)
      .filter((b) => b.startsWith("data: ") && b !== "data: [DONE]")
      .map((b) => JSON.parse(b.slice(6)));

    expect(chunks[0].choices[0].delta).toEqual({
      role: "assistant",
      reasoning_content: "Using tools.",
    });
    expect(chunks[1].choices[0].delta).toEqual({
      tool_calls: [{ index: 0, id: "call_done", type: "function", function: { name: "check_email", arguments: '{"limit":5}' } }],
    });
    expect(chunks[2].choices[0].finish_reason).toBe("tool_calls");
  });

  it("converts non-streaming Responses JSON into Chat Completions JSON", () => {
    const converted = responsesJsonToChatCompletion(
      {
        id: "resp_999",
        created_at: 1795825199,
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Hello there." }],
          },
        ],
        usage: {
          input_tokens: 12,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 5,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 17,
        },
      },
      "gestu-pro-flash",
    );
    expect(converted.object).toBe("chat.completion");
    expect(converted.model).toBe("gestu-pro-flash");
    expect((converted.choices as any)[0].message.content).toBe("Hello there.");
    expect((converted.choices as any)[0].message.reasoning_content).toBeUndefined();
    expect((converted.choices as any)[0].finish_reason).toBe("stop");
    expect((converted.usage as any).prompt_tokens).toBe(12);
    expect((converted.usage as any).completion_tokens).toBe(5);
  });

  it("adds fallback reasoning_content to non-streaming function_call responses without summary", () => {
    const converted = responsesJsonToChatCompletion(
      {
        id: "resp_tool",
        created_at: 1795825200,
        status: "completed",
        output: [
          {
            type: "function_call",
            call_id: "call_email_1",
            name: "check_email",
            arguments: "{}",
          },
        ],
      },
      "gestu-pro-flash",
    );
    const msg = (converted.choices as any)[0].message;
    expect(msg.reasoning_content).toBe("Using tools.");
    expect(msg.tool_calls).toHaveLength(1);
    expect(msg.tool_calls[0].function.name).toBe("check_email");
    expect((converted.choices as any)[0].finish_reason).toBe("tool_calls");
  });
});
