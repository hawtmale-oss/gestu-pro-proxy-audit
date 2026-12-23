/**
 * Translates between OpenAI Chat Completions (`/v1/chat/completions`) and OpenAI Responses API
 * (`/v1/responses`) so OpenAI reasoning models (such as `gpt-6.2-sol` on Azure AI Foundry, which
 * require `/v1/responses` whenever function tools are combined with reasoning effort) can serve
 * stock Chat Completions clients transparently.
 */

export interface ResponsesRequest {
  model: string;
  input: Array<Record<string, unknown>>;
  instructions?: string;
  tools?: Array<Record<string, unknown>>;
  tool_choice?: unknown;
  parallel_tool_calls?: boolean;
  reasoning?: { effort: string };
  max_output_tokens?: number;
  stream?: boolean;
  store: boolean;
  text?: { format: Record<string, unknown> };
}

/** True for OpenAI GPT-5/6 and o-series reasoning models that require Responses API for tools + reasoning. */
export function requiresResponsesApi(model: string): boolean {
  return /^(?:gpt-[56]|o[134])/i.test(model.trim());
}

/** Extracts plain text from a Chat Completions message `content` field (string or array of parts). */
function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      if (typeof rec["text"] === "string") parts.push(rec["text"]);
    }
  }
  return parts.join("\n");
}

/** Converts a user message `content` field into Responses API `content` (string or `input_*` parts). */
function convertUserContent(content: unknown): string | Array<Record<string, unknown>> {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const out: Array<Record<string, unknown>> = [];
  for (const raw of content) {
    if (typeof raw === "string") {
      out.push({ type: "input_text", text: raw });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const part = raw as Record<string, unknown>;
    const type = typeof part["type"] === "string" ? part["type"] : "";
    if (type === "text" && typeof part["text"] === "string") {
      out.push({ type: "input_text", text: part["text"] });
    } else if (type === "image_url") {
      const img = part["image_url"];
      if (typeof img === "string") {
        out.push({ type: "input_image", image_url: img });
      } else if (img && typeof img === "object") {
        const imgRec = img as Record<string, unknown>;
        if (typeof imgRec["url"] === "string") {
          const item: Record<string, unknown> = { type: "input_image", image_url: imgRec["url"] };
          if (typeof imgRec["detail"] === "string") item["detail"] = imgRec["detail"];
          out.push(item);
        }
      }
    } else if (type === "file" && part["file"] && typeof part["file"] === "object") {
      const fileRec = part["file"] as Record<string, unknown>;
      const item: Record<string, unknown> = { type: "input_file" };
      if (typeof fileRec["file_data"] === "string") item["file_data"] = fileRec["file_data"];
      if (typeof fileRec["file_id"] === "string") item["file_id"] = fileRec["file_id"];
      if (typeof fileRec["filename"] === "string") item["filename"] = fileRec["filename"];
      out.push(item);
    } else if (type.startsWith("input_")) {
      out.push(part);
    }
  }
  return out.length > 0 ? out : "";
}

/** Converts a Chat Completions request body into a Responses API request body. */
export function chatCompletionsToResponsesRequest(body: Record<string, unknown>): ResponsesRequest {
  const model = typeof body["model"] === "string" ? body["model"] : "";
  const input: Array<Record<string, unknown>> = [];
  const rawMessages = Array.isArray(body["messages"]) ? body["messages"] : [];

  for (const raw of rawMessages) {
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as Record<string, unknown>;
    const role = typeof msg["role"] === "string" ? msg["role"] : "";

    if (role === "system" || role === "developer") {
      const text = extractText(msg["content"]);
      if (text !== "") {
        input.push({ role: "developer", content: text });
      }
      continue;
    }

    if (role === "user") {
      input.push({ role: "user", content: convertUserContent(msg["content"]) });
      continue;
    }

    if (role === "assistant") {
      const text = extractText(msg["content"]);
      if (text !== "") {
        input.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text }],
        });
      }
      const toolCalls = Array.isArray(msg["tool_calls"]) ? msg["tool_calls"] : [];
      for (const rawTc of toolCalls) {
        if (!rawTc || typeof rawTc !== "object") continue;
        const tc = rawTc as Record<string, unknown>;
        const fn = tc["function"] && typeof tc["function"] === "object"
          ? (tc["function"] as Record<string, unknown>)
          : null;
        if (!fn) continue;
        const callId = typeof tc["id"] === "string" && tc["id"] !== "" ? tc["id"] : "call_0";
        const name = typeof fn["name"] === "string" ? fn["name"] : "";
        const args =
          typeof fn["arguments"] === "string"
            ? fn["arguments"]
            : JSON.stringify(fn["arguments"] ?? {});
        input.push({
          type: "function_call",
          call_id: callId,
          name,
          arguments: args,
        });
      }
      continue;
    }

    if (role === "tool") {
      const callId = typeof msg["tool_call_id"] === "string" ? msg["tool_call_id"] : "";
      const output =
        typeof msg["content"] === "string"
          ? msg["content"]
          : JSON.stringify(msg["content"] ?? "");
      input.push({
        type: "function_call_output",
        call_id: callId,
        output,
      });
    }
  }

  const req: ResponsesRequest = {
    model,
    input,
    // Privacy-first: never persist conversation state on the upstream server.
    store: false,
  };

  if (body["stream"] === true) {
    req.stream = true;
  }

  if (typeof body["reasoning_effort"] === "string" && body["reasoning_effort"] !== "") {
    req.reasoning = { effort: body["reasoning_effort"] };
  }

  const maxOut =
    typeof body["max_completion_tokens"] === "number" && body["max_completion_tokens"] > 0
      ? Math.floor(body["max_completion_tokens"])
      : typeof body["max_tokens"] === "number" && body["max_tokens"] > 0
        ? Math.floor(body["max_tokens"])
        : undefined;
  if (maxOut !== undefined) {
    req.max_output_tokens = maxOut;
  }

  if (Array.isArray(body["tools"]) && body["tools"].length > 0) {
    const convertedTools: Array<Record<string, unknown>> = [];
    for (const rawTool of body["tools"]) {
      if (!rawTool || typeof rawTool !== "object") continue;
      const tool = rawTool as Record<string, unknown>;
      if (tool["type"] === "function" && tool["function"] && typeof tool["function"] === "object") {
        const fn = tool["function"] as Record<string, unknown>;
        const out: Record<string, unknown> = {
          type: "function",
          name: fn["name"],
        };
        if (typeof fn["description"] === "string") out["description"] = fn["description"];
        if (fn["parameters"] !== undefined && fn["parameters"] !== null) {
          out["parameters"] = fn["parameters"];
        }
        // Responses API defaults `strict` to true (unlike Chat Completions, which defaults to
        // false), normalizing optional parameters and aliases into required fields. Match Chat
        // Completions unless the caller explicitly requested strict mode.
        out["strict"] = typeof fn["strict"] === "boolean" ? fn["strict"] : false;
        convertedTools.push(out);
      } else if (typeof tool["type"] === "string") {
        convertedTools.push(tool);
      }
    }
    if (convertedTools.length > 0) {
      req.tools = convertedTools;
    }
  }

  if (typeof body["tool_choice"] === "string") {
    req.tool_choice = body["tool_choice"];
  } else if (body["tool_choice"] && typeof body["tool_choice"] === "object") {
    const tc = body["tool_choice"] as Record<string, unknown>;
    if (tc["type"] === "function" && tc["function"] && typeof tc["function"] === "object") {
      const fn = tc["function"] as Record<string, unknown>;
      if (typeof fn["name"] === "string") {
        req.tool_choice = { type: "function", name: fn["name"] };
      }
    } else {
      req.tool_choice = tc;
    }
  }

  if (typeof body["parallel_tool_calls"] === "boolean") {
    req.parallel_tool_calls = body["parallel_tool_calls"];
  }

  if (body["response_format"] && typeof body["response_format"] === "object") {
    const rf = body["response_format"] as Record<string, unknown>;
    if (rf["type"] === "json_object") {
      req.text = { format: { type: "json_object" } };
    } else if (rf["type"] === "json_schema" && rf["json_schema"] && typeof rf["json_schema"] === "object") {
      const schema = rf["json_schema"] as Record<string, unknown>;
      req.text = { format: { type: "json_schema", ...schema } };
    }
  }

  return req;
}

/** Converts a Responses API `usage` block into Chat Completions `usage` format. */
function convertUsage(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const inputTokens = typeof u["input_tokens"] === "number" ? u["input_tokens"] : 0;
  const outputTokens = typeof u["output_tokens"] === "number" ? u["output_tokens"] : 0;
  const totalTokens = typeof u["total_tokens"] === "number" ? u["total_tokens"] : inputTokens + outputTokens;
  const inputDetails =
    u["input_tokens_details"] && typeof u["input_tokens_details"] === "object"
      ? (u["input_tokens_details"] as Record<string, unknown>)
      : undefined;
  const cachedTokens =
    inputDetails && typeof inputDetails["cached_tokens"] === "number"
      ? inputDetails["cached_tokens"]
      : 0;
  const outputDetails =
    u["output_tokens_details"] && typeof u["output_tokens_details"] === "object"
      ? (u["output_tokens_details"] as Record<string, unknown>)
      : undefined;
  const reasoningTokens =
    outputDetails && typeof outputDetails["reasoning_tokens"] === "number"
      ? outputDetails["reasoning_tokens"]
      : 0;

  return {
    prompt_tokens: inputTokens,
    completion_tokens: outputTokens,
    total_tokens: totalTokens,
    prompt_tokens_details: {
      cached_tokens: cachedTokens,
      cache_write_tokens: inputDetails?.["cache_write_tokens"],
      cache_write_tokens_details: inputDetails?.["cache_write_tokens_details"],
    },
    completion_tokens_details: { reasoning_tokens: reasoningTokens },
  };
}

/** Converts a non-streaming Responses API JSON response into a Chat Completions JSON response. */
export function responsesJsonToChatCompletion(
  raw: Record<string, unknown>,
  visibleModel: string,
): Record<string, unknown> {
  const id = typeof raw["id"] === "string" ? raw["id"] : "chatcmpl-gestu";
  const created =
    typeof raw["created_at"] === "number" ? raw["created_at"] : Math.floor(Date.now() / 1000);
  const output = Array.isArray(raw["output"]) ? raw["output"] : [];

  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: Array<Record<string, unknown>> = [];

  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec["type"] === "message" && Array.isArray(rec["content"])) {
      for (const part of rec["content"]) {
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        if (p["type"] === "output_text" && typeof p["text"] === "string") {
          textParts.push(p["text"]);
        }
      }
    } else if (rec["type"] === "reasoning" && Array.isArray(rec["summary"])) {
      for (const part of rec["summary"]) {
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        if (typeof p["text"] === "string") reasoningParts.push(p["text"]);
      }
    } else if (rec["type"] === "function_call") {
      toolCalls.push({
        id: typeof rec["call_id"] === "string" ? rec["call_id"] : (rec["id"] ?? "call_0"),
        type: "function",
        function: {
          name: typeof rec["name"] === "string" ? rec["name"] : "",
          arguments: typeof rec["arguments"] === "string" ? rec["arguments"] : "{}",
        },
      });
    }
  }

  const message: Record<string, unknown> = {
    role: "assistant",
    content: textParts.length > 0 ? textParts.join("") : toolCalls.length > 0 ? null : "",
  };
  if (reasoningParts.length > 0) {
    message["reasoning_content"] = reasoningParts.join("\n");
  } else if (toolCalls.length > 0) {
    // Stock Chat Completions clients using the DeepSeek wire dialect require non-blank
    // `reasoning_content` on every tool-calling assistant turn; without it they re-ask twice
    // per step and fold tool results into plain user text, breaking multi-step tool loops.
    message["reasoning_content"] = "Using tools.";
  }
  if (toolCalls.length > 0) {
    message["tool_calls"] = toolCalls;
  }

  const incomplete =
    raw["incomplete_details"] && typeof raw["incomplete_details"] === "object"
      ? (raw["incomplete_details"] as Record<string, unknown>)["reason"]
      : undefined;
  const finishReason =
    toolCalls.length > 0
      ? "tool_calls"
      : raw["status"] === "incomplete" && incomplete === "max_output_tokens"
        ? "length"
        : "stop";

  const out: Record<string, unknown> = {
    id,
    object: "chat.completion",
    created,
    model: visibleModel,
    choices: [{ index: 0, message, finish_reason: finishReason }],
  };
  const usage = convertUsage(raw["usage"]);
  if (usage) out["usage"] = usage;
  return out;
}

/**
 * TransformStream that converts a Responses API SSE stream (`event: response.*\ndata: {...}\n\n`)
 * into a standard Chat Completions SSE stream (`data: {...}\n\n` + `data: [DONE]\n\n`).
 */
export function createResponsesToChatCompletionsStream(
  visibleModel: string,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let chatId = "chatcmpl-gestu";
  let created = Math.floor(Date.now() / 1000);
  let sentRole = false;
  let sentReasoning = false;
  let hasToolCalls = false;
  let sentDone = false;
  let nextToolIndex = 0;
  const toolIndexByItemId = new Map<string, number>();
  const receivedArgsByItemId = new Set<string>();

  function emitChunk(
    controller: TransformStreamDefaultController<Uint8Array>,
    payload: Record<string, unknown>,
  ): void {
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
  }

  function makeDeltaChunk(
    delta: Record<string, unknown>,
    finishReason: string | null = null,
  ): Record<string, unknown> {
    if (!sentRole && finishReason === null) {
      sentRole = true;
      delta = { role: "assistant", ...delta };
    }
    return {
      id: chatId,
      object: "chat.completion.chunk",
      created,
      model: visibleModel,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    };
  }

  function processEventBlock(
    block: string,
    controller: TransformStreamDefaultController<Uint8Array>,
  ): void {
    const lines = block.split(/\r?\n/);
    let eventName = "";
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const rawData = dataLines.join("\n");
    if (rawData === "[DONE]") {
      if (!sentDone) {
        sentDone = true;
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      }
      return;
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawData) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = typeof parsed["type"] === "string" ? parsed["type"] : eventName;

    if (type === "response.created") {
      const resp =
        parsed["response"] && typeof parsed["response"] === "object"
          ? (parsed["response"] as Record<string, unknown>)
          : undefined;
      if (resp) {
        if (typeof resp["id"] === "string") chatId = resp["id"];
        if (typeof resp["created_at"] === "number") created = resp["created_at"];
      }
      return;
    }

    if (type === "response.output_text.delta") {
      const delta = typeof parsed["delta"] === "string" ? parsed["delta"] : "";
      if (delta !== "") {
        emitChunk(controller, makeDeltaChunk({ content: delta }));
      }
      return;
    }

    if (type === "response.reasoning_summary_text.delta") {
      const delta = typeof parsed["delta"] === "string" ? parsed["delta"] : "";
      if (delta !== "") {
        if (delta.trim() !== "") sentReasoning = true;
        emitChunk(controller, makeDeltaChunk({ reasoning_content: delta }));
      }
      return;
    }

    if (type === "response.output_item.added") {
      const item =
        parsed["item"] && typeof parsed["item"] === "object"
          ? (parsed["item"] as Record<string, unknown>)
          : undefined;
      if (item && item["type"] === "function_call") {
        hasToolCalls = true;
        if (!sentReasoning) {
          sentReasoning = true;
          emitChunk(controller, makeDeltaChunk({ reasoning_content: "Using tools." }));
        }
        const itemId = typeof item["id"] === "string" ? item["id"] : `fc_${nextToolIndex}`;
        const index = nextToolIndex++;
        toolIndexByItemId.set(itemId, index);
        const callId = typeof item["call_id"] === "string" ? item["call_id"] : itemId;
        const name = typeof item["name"] === "string" ? item["name"] : "";
        const initialArgs = typeof item["arguments"] === "string" ? item["arguments"] : "";
        if (initialArgs !== "") receivedArgsByItemId.add(itemId);
        emitChunk(
          controller,
          makeDeltaChunk({
            tool_calls: [
              {
                index,
                id: callId,
                type: "function",
                function: { name, arguments: initialArgs },
              },
            ],
          }),
        );
      }
      return;
    }

    if (type === "response.function_call_arguments.delta") {
      const itemId = typeof parsed["item_id"] === "string" ? parsed["item_id"] : "";
      const delta = typeof parsed["delta"] === "string" ? parsed["delta"] : "";
      const index = toolIndexByItemId.get(itemId);
      if (index !== undefined && delta !== "") {
        receivedArgsByItemId.add(itemId);
        emitChunk(
          controller,
          makeDeltaChunk({
            tool_calls: [{ index, function: { arguments: delta } }],
          }),
        );
      }
      return;
    }

    if (type === "response.function_call_arguments.done") {
      const itemId = typeof parsed["item_id"] === "string" ? parsed["item_id"] : "";
      const args = typeof parsed["arguments"] === "string" ? parsed["arguments"] : "";
      const index = toolIndexByItemId.get(itemId);
      if (index !== undefined && args !== "" && !receivedArgsByItemId.has(itemId)) {
        receivedArgsByItemId.add(itemId);
        emitChunk(
          controller,
          makeDeltaChunk({
            tool_calls: [{ index, function: { arguments: args } }],
          }),
        );
      }
      return;
    }

    if (type === "response.output_item.done") {
      const item =
        parsed["item"] && typeof parsed["item"] === "object"
          ? (parsed["item"] as Record<string, unknown>)
          : undefined;
      if (item && item["type"] === "function_call") {
        const itemId = typeof item["id"] === "string" ? item["id"] : `fc_${nextToolIndex}`;
        const existingIndex = toolIndexByItemId.get(itemId);
        const args = typeof item["arguments"] === "string" ? item["arguments"] : "";
        if (existingIndex === undefined) {
          hasToolCalls = true;
          if (!sentReasoning) {
            sentReasoning = true;
            emitChunk(controller, makeDeltaChunk({ reasoning_content: "Using tools." }));
          }
          const index = nextToolIndex++;
          toolIndexByItemId.set(itemId, index);
          const callId = typeof item["call_id"] === "string" ? item["call_id"] : itemId;
          const name = typeof item["name"] === "string" ? item["name"] : "";
          if (args !== "") receivedArgsByItemId.add(itemId);
          emitChunk(
            controller,
            makeDeltaChunk({
              tool_calls: [
                {
                  index,
                  id: callId,
                  type: "function",
                  function: { name, arguments: args },
                },
              ],
            }),
          );
        } else if (args !== "" && !receivedArgsByItemId.has(itemId)) {
          receivedArgsByItemId.add(itemId);
          emitChunk(
            controller,
            makeDeltaChunk({
              tool_calls: [{ index: existingIndex, function: { arguments: args } }],
            }),
          );
        }
      }
      return;
    }

    if (type === "response.completed" || type === "response.incomplete") {
      const resp =
        parsed["response"] && typeof parsed["response"] === "object"
          ? (parsed["response"] as Record<string, unknown>)
          : undefined;
      const incompleteReason =
        resp?.["incomplete_details"] && typeof resp["incomplete_details"] === "object"
          ? (resp["incomplete_details"] as Record<string, unknown>)["reason"]
          : undefined;
      const finishReason = hasToolCalls
        ? "tool_calls"
        : type === "response.incomplete" || incompleteReason === "max_output_tokens"
          ? "length"
          : "stop";
      emitChunk(controller, makeDeltaChunk({}, finishReason));

      const usage = convertUsage(resp?.["usage"]);
      if (usage) {
        emitChunk(controller, {
          id: chatId,
          object: "chat.completion.chunk",
          created,
          model: visibleModel,
          choices: [],
          usage,
        });
      }
      if (!sentDone) {
        sentDone = true;
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      }
      return;
    }

    if (type === "response.failed" || type === "error") {
      emitChunk(controller, {
        error: {
          message: "Upstream generation failed.",
          type: "server_error",
          code: "upstream_failed",
        },
      });
    }
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        if (block.trim() !== "") processEventBlock(block, controller);
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer.trim() !== "") {
        processEventBlock(buffer, controller);
      }
      if (!sentDone) {
        sentDone = true;
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      }
    },
  });
}
