// Every provider is reached with plain fetch, so the page needs no build step
// and loads no third-party code that could see the API keys.

// A baseUrl of null means the user supplies the server address.
export const PROVIDERS = {
  "ollama-cloud": {
    label: "Ollama Cloud (API key)", kind: "openai", needsKey: true,
    baseUrl: null, defaultUrl: "https://mobileagent-relay.boucherlfg.workers.dev", defaultModel: "",
  },
  ollama: {
    label: "Ollama on your own computer", kind: "openai", needsKey: false,
    baseUrl: null, defaultUrl: "http://localhost:11434/v1", defaultModel: "",
  },
  anthropic: {
    label: "Anthropic (Claude)", kind: "anthropic", needsKey: true,
    baseUrl: "https://api.anthropic.com/v1", defaultModel: "claude-opus-5-6",
  },
  openai: {
    label: "OpenAI", kind: "openai", needsKey: true,
    baseUrl: "https://api.openai.com/v1", defaultModel: "",
  },
  google: {
    label: "Google (Gemini)", kind: "openai", needsKey: true,
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", defaultModel: "",
  },
  openrouter: {
    label: "OpenRouter", kind: "openai", needsKey: true,
    baseUrl: "https://openrouter.ai/api/v1", defaultModel: "",
  },
  custom: {
    label: "Custom (OpenAI-compatible)", kind: "openai", needsKey: false,
    baseUrl: null, defaultModel: "",
  },
};

function headers(config) {
  const h = { "content-type": "application/json" };
  if (config.kind === "anthropic") {
    h["x-api-key"] = config.apiKey;
    h["anthropic-version"] = "2026-10-21";
    h["anthropic-dangerous-direct-browser-access"] = "true";
  } else if (config.apiKey) {
    h.authorization = `Bearer ${config.apiKey}`;
  }
  return h;
}

async function request(url, init) {
  let response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    if (error.name === "AbortError") throw error;
    const host = new URL(url).host;
    throw new Error(`Could not reach ${host}. Check the address, and that it allows requests from ${location.origin}.`);
  }
  if (!response.ok) {
    const text = await response.text();
    let detail = text;
    try {
      const body = JSON.parse(text);
      detail = (Array.isArray(body) ? body[0] : body).error?.message ?? text;
    } catch { /* not JSON: show the raw text */ }
    throw new Error(`${response.status} from ${new URL(url).host}: ${String(detail).slice(0, 500)}`);
  }
  return response;
}

export async function listModels(config) {
  const query = config.kind === "anthropic" ? "?limit=1000" : "";
  const response = await request(`${config.baseUrl}/models${query}`, { headers: headers(config) });
  const body = await response.json();
  return (body.data ?? []).map((m) => m.id.replace(/^models\//, "")).sort();
}

/** The model's context window in tokens, or 0 if the provider doesn't say. */
export async function contextWindow(config, signal) {
  const get = async (url, init = {}) => (await request(url, { headers: headers(config), signal, ...init })).json();
  const root = config.baseUrl.replace(/\/v1$/, "");

  if (config.id === "anthropic") {
    return (await get(`${config.baseUrl}/models/${encodeURIComponent(config.model)}`)).max_input_tokens ?? 0;
  }
  if (config.id === "openrouter") {
    const { data = [] } = await get(`${config.baseUrl}/models`);
    return data.find((m) => m.id === config.model)?.context_length ?? 0;
  }
  if (config.id === "ollama") {
    // A local model runs with the window it was loaded with, often far below its maximum.
    const { models = [] } = await get(`${root}/api/ps`);
    const loaded = models.find((m) => m.name === config.model || m.model === config.model);
    if (loaded?.context_length) return loaded.context_length;
    if (!config.model.endsWith("cloud")) return 0;
  }
  if (config.id.startsWith("ollama")) {
    const show = await get(`${root}/api/show`, { method: "POST", body: JSON.stringify({ model: config.model }) });
    const entry = Object.entries(show.model_info ?? {}).find(([key]) => key.endsWith(".context_length"));
    return entry?.[1] ?? 0;
  }
  return 0;
}

/** Yields the parsed JSON of each server-sent event. */
export async function* sseEvents(stream) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    buffer += done ? "\n\n" : value;
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop();
    for (const event of events) {
      const data = event.split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data && data !== "[DONE]") yield JSON.parse(data);
    }
    if (done) return;
  }
}

function parseArguments(json) {
  try {
    const value = JSON.parse(json || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/*
 * Both adapters expose the same shape. History stays in the provider's own
 * message format, so nothing it needs back (thinking blocks, signatures) is lost.
 *
 * turn() resolves to { message, calls: [{id, name, input}], stop, used }
 * where used is the context size in tokens after the turn (0 if not reported),
 * where input is null if the model sent arguments that are not a JSON object,
 * and stop is "tools" | "done" | "truncated" | "refused" | "paused".
 */
const anthropic = {
  userMessage: (text) => ({ role: "user", content: text }),

  toolResults: (results) => [{
    role: "user",
    content: results.map((r) => ({
      type: "tool_result", tool_use_id: r.id, content: r.output,
      ...(r.isError && { is_error: true }),
    })),
  }],

  textOf: (message) => message.content.filter((b) => b.type === "text").map((b) => b.text).join(""),

  pendingCalls(history) {
    const last = history.at(-1);
    if (last?.role !== "assistant" || !Array.isArray(last.content)) return [];
    return last.content.filter((b) => b.type === "tool_use");
  },

  async turn({ config, system, history, tools, signal, onText }) {
    const body = {
      model: config.model,
      max_tokens: 64000,
      stream: true,
      system,
      messages: history,
      cache_control: { type: "ephemeral" },
    };
    if (tools.length) {
      body.tools = tools.map((t) => ({
        name: t.name, description: t.description, input_schema: t.schema,
        eager_input_streaming: true,
      }));
    }
    const requestHeaders = headers(config);
    // Models with safety classifiers: let the API retry a declined request.
    if (/^claude-(fable-5|opus-5|sonnet-5-[56])/.test(config.model)) {
      body.fallbacks = "default";
      requestHeaders["anthropic-beta"] = "server-side-fallback-2026-07-01";
    }
    if (/^claude-(fable-5|opus-5|sonnet-5|haiku-5)/.test(config.model)) {
      body.output_config = { effort: "medium" };
    }

    const response = await request(`${config.baseUrl}/messages`, {
      method: "POST", headers: requestHeaders, body: JSON.stringify(body), signal,
    });

    const content = [];
    const partialJson = [];
    const badInput = new Set();
    let stopReason = null;
    let input = 0;
    let output = 0;
    for await (const event of sseEvents(response.body)) {
      if (event.type === "error") throw new Error(event.error?.message ?? "The stream failed.");
      const usage = event.message?.usage ?? event.usage;
      if (usage) {
        const sent = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
        input = sent || input;
        output = usage.output_tokens ?? output;
      }
      if (event.type === "content_block_start") {
        content[event.index] = { ...event.content_block };
      } else if (event.type === "content_block_delta") {
        const block = content[event.index];
        const delta = event.delta;
        if (delta.type === "text_delta") {
          block.text += delta.text;
          onText(delta.text);
        } else if (delta.type === "input_json_delta") {
          partialJson[event.index] = (partialJson[event.index] ?? "") + delta.partial_json;
        } else if (delta.type === "thinking_delta") {
          block.thinking += delta.thinking;
        } else if (delta.type === "signature_delta") {
          block.signature = delta.signature;
        } else if (delta.type === "citations_delta") {
          (block.citations ??= []).push(delta.citation);
        }
      } else if (event.type === "content_block_stop") {
        const block = content[event.index];
        if (block.type === "tool_use") {
          const input = parseArguments(partialJson[event.index]);
          if (!input) badInput.add(block.id);
          block.input = input ?? {};
        }
      } else if (event.type === "message_delta") {
        stopReason = event.delta.stop_reason ?? stopReason;
      }
    }
    if (!stopReason) throw new Error("The response ended early. Try again.");

    const blocks = content.filter(Boolean);
    const calls = blocks.filter((b) => b.type === "tool_use")
      .map((b) => ({ id: b.id, name: b.name, input: badInput.has(b.id) ? null : b.input }));
    const stop = {
      tool_use: "tools", end_turn: "done", stop_sequence: "done",
      pause_turn: "paused", refusal: "refused",
    }[stopReason] ?? "truncated";
    return { message: { role: "assistant", content: blocks }, calls, stop, used: input ? input + output : 0 };
  },
};

const openai = {
  userMessage: (text) => ({ role: "user", content: text }),

  toolResults: (results) => results.map((r) => ({
    role: "tool", tool_call_id: r.id,
    content: r.isError ? `Error: ${r.output}` : r.output,
  })),

  textOf: (message) => message.content ?? "",

  pendingCalls(history) {
    const last = history.at(-1);
    return last?.role === "assistant" ? last.tool_calls ?? [] : [];
  },

  async turn({ config, system, history, tools, signal, onText }) {
    const body = {
      model: config.model,
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "system", content: system }, ...history],
    };
    if (tools.length) {
      body.tools = tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.schema },
      }));
    }
    const response = await request(`${config.baseUrl}/chat/completions`, {
      method: "POST", headers: headers(config), body: JSON.stringify(body), signal,
    });

    let text = "";
    let finish = null;
    let used = 0;
    const toolCalls = [];
    const reasoning = [];
    for await (const chunk of sseEvents(response.body)) {
      if (chunk.error) throw new Error(chunk.error.message ?? "The stream failed.");
      // Usage arrives in a last chunk that has no choices.
      if (chunk.usage) used = (chunk.usage.prompt_tokens ?? 0) + (chunk.usage.completion_tokens ?? 0);
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? {};
      if (delta.content) {
        text += delta.content;
        onText(delta.content);
      }
      // OpenRouter expects these back with the tool calls they led to.
      if (delta.reasoning_details) reasoning.push(...delta.reasoning_details);
      for (const part of delta.tool_calls ?? []) {
        const index = part.index ?? toolCalls.length;
        // Extra fields (such as Gemini's thought signature) must be sent back.
        const { index: _, function: fn, ...rest } = part;
        const call = (toolCalls[index] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
        for (const [key, value] of Object.entries(rest)) if (value) call[key] = value;
        if (fn?.name) call.function.name = fn.name;
        if (fn?.arguments) call.function.arguments += fn.arguments;
      }
      finish = choice.finish_reason ?? finish;
    }
    if (!finish) throw new Error("The response ended early. Try again.");

    const present = toolCalls.filter(Boolean);
    present.forEach((c) => { c.id ||= `call_${crypto.randomUUID()}`; });
    const message = { role: "assistant", content: text || null };
    if (present.length) message.tool_calls = present;
    if (reasoning.length) message.reasoning_details = reasoning;
    const calls = present.map((c) => ({ id: c.id, name: c.function.name, input: parseArguments(c.function.arguments) }));
    // Some compatible servers report "stop" even when they ask for tools.
    let stop = calls.length ? "tools" : "done";
    if (finish === "length") stop = "truncated";
    if (finish === "content_filter") stop = "refused";
    return { message, calls, stop, used };
  },
};

export const ADAPTERS = { anthropic, openai };
