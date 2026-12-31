// Saved chats, one localStorage entry each, and which one is open.

const PREFIX = "mobileagent.chat.";
const CURRENT = "mobileagent.current";
const OLD_SINGLE_CHAT = "mobileagent.chat";

function read(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

export const getChat = (id) => (id ? read(PREFIX + id) : null);
export const currentChat = () => getChat(localStorage.getItem(CURRENT));

export function putChat(chat) {
  localStorage.setItem(PREFIX + chat.id, JSON.stringify(chat));
  localStorage.setItem(CURRENT, chat.id);
}

export const removeChat = (id) => localStorage.removeItem(PREFIX + id);

export function renameChat(id, title) {
  const chat = getChat(id);
  if (chat) localStorage.setItem(PREFIX + id, JSON.stringify({ ...chat, title }));
}

/** Chats that have something in them, most recently used first. */
export function listChats() {
  return Object.keys(localStorage)
    .filter((key) => key.startsWith(PREFIX))
    .map(read)
    .filter((chat) => chat?.log.length)
    .sort((a, b) => b.updated - a.updated);
}

export function chatTitle(chat) {
  const first = chat.log.find((entry) => entry.type === "user")?.text ?? "New chat";
  return chat.title || first.replace(/\s+/g, " ").slice(0, 60);
}

/** Keeps the chat saved by earlier versions, which held only one. */
export function migrateOldChat() {
  const old = read(OLD_SINGLE_CHAT);
  if (old?.log?.length) {
    try {
      const [provider, , model] = JSON.parse(old.identity);
      const { identity, ...chat } = old;
      putChat({ ...chat, id: crypto.randomUUID(), title: "", updated: Date.now(), provider, model, web: false });
    } catch { /* an unreadable chat is dropped */ }
  }
  localStorage.removeItem(OLD_SINGLE_CHAT);
}
