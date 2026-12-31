// How much of the model's context window a chat uses, and compaction.
import { ADAPTERS, contextWindow } from "./providers.js";

const COMPACT_AT = 0.75;

const SUMMARIZE = "The conversation is about to be compacted: everything above will be replaced by your reply. " +
  "Write a summary that lets you carry on: what the user wants, what was done and found, file paths, " +
  "decisions, and what remains. Reply with the summary only, and do not call any tool.";

/** Rough token count, for servers that report no usage and for freshly compacted chats. */
export const estimateTokens = (value) => Math.ceil(JSON.stringify(value).length / 4);

export const shouldCompact = (chat) =>
  chat.limit > 0 && chat.used > chat.limit * COMPACT_AT && chat.history.length > 1;

/** Looks up the window once it is needed. 0 means unknown. */
export async function updateLimit(chat, config, signal) {
  if (chat.limit) return;
  chat.limit = config.context || await contextWindow(config, signal).catch(() => 0);
}

/**
 * Replaces the history with a summary written by the model. request is the
 * user's message still being worked on, which is kept word for word.
 */
export async function compact({ chat, config, tools, signal, request }) {
  const adapter = ADAPTERS[config.kind];
  const { message, stop } = await adapter.turn({
    config, system: chat.system, tools, signal, onText: () => {},
    history: [...chat.history, adapter.userMessage(SUMMARIZE)],
  });
  const summary = adapter.textOf(message).trim();
  if (!summary || stop === "truncated" || stop === "refused") {
    throw new Error("Could not compact the conversation. Start a new chat if it gets too long.");
  }
  const resume = request ? `\n\nStill working on this request from the user:\n${request}` : "";
  chat.history.splice(0, chat.history.length,
    adapter.userMessage(`Summary of the conversation so far:\n${summary}${resume}`));
  chat.used = estimateTokens([chat.system, chat.history]);
}
