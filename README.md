# MobileAgent

An agent harness that is a static web page. There is no server and no build step.

## Features

- Built mainly for **Ollama**. **Ollama Cloud** is the default and needs nothing installed.
- Choose a provider in **Settings**: Ollama, Anthropic, OpenAI, Google Gemini, OpenRouter, or any
  OpenAI-compatible server. The choice, and a key and model per provider, are saved in the browser.
- The agent's edits are held in the browser and pushed as **one commit**. It can make many
  replacements in one step. **Commit** and **Discard** buttons handle anything left over.
- Send a message while the agent works to redirect it at its next step, or press **Stop**.
- Settings has a step limit, an auto-approve option, and can run file reads and web requests in
  the background so the agent keeps working.
- Optionally connect GitHub: save a token in Settings, then enter a repository and branch in each new chat. The agent can list, read, edit and create files.
  Each commit needs your approval unless auto-approve is on.
- The chat survives a page reload. Changing provider or model starts a new chat.

## Run it

```sh
python3 -m http.server 8000
```

Open <http://localhost:8000>. To use it on a phone, host the folder on any static HTTPS host.
Every push to `main` runs the tests and then deploys to GitHub Pages (`.github/workflows/pages.yml`).
One-time setup: repository Settings → Pages → Source: **GitHub Actions**.

## Project instructions and skills

- **agent.md:** if the chat's repository has `agent.md` (or `AGENTS.md`) at its root, it is read when
  the chat starts and followed as instructions. Start a new chat after changing it.
- **Skills:** ask the agent to "save this as a skill". After you approve it, later chats see its name
  and description and load it when it fits. Skills are stored in the browser; view or delete them in
  Settings.
- **Skills in the repository:** a chat whose repository has a `.agent/skills` folder also gets those
  skills: one Markdown file per skill, named after the skill. The folder is read when the chat starts,
  so only their first line or a `description:` in a leading `---` block is listed; the instructions
  themselves are read when the agent loads the skill. They are listed for that chat only, and edits
  are committed from the browser like any other file. A browser skill with the same name wins. At most
  20 files are read.

  ```md
  ---
  description: How releases are cut
  ---
  Run npm test, then tag the commit.
  ```

## Chats

**Chats** lists earlier conversations to reopen, rename or delete. Each keeps its repository,
provider, model and web access, and reopening one switches the settings back to them. Chats are stored in the
browser, so they are lost if its site data is cleared, and they can contain your file contents.

## Context and compaction

A bar above the message box shows how much of the model's context window is left. At 75% used, the
chat is summarized by the model and continues from the summary; **Compact** does it on demand. The
window is detected for Ollama, Anthropic and OpenRouter. For others, enter it in Settings. With your
own Ollama server, detection needs the model to be loaded, which it is after the first reply.

## Ollama Cloud (works from a phone)

ollama.com refuses calls from web pages, so requests go through a relay you own
([`proxy/worker.mjs`](proxy/worker.mjs)). It forwards four paths, only for this site, and stores nothing.

The relay is deployed at `https://mobileagent-relay.boucherlfg.workers.dev`, which is filled in
by default. In Settings, paste an [Ollama API key](https://ollama.com/settings/keys) and load the models.

To run your own: create a Worker in the [Cloudflare dashboard](https://dash.cloudflare.com), replace
its code with `proxy/worker.mjs`, change `ALLOWED_ORIGIN` if you host the page elsewhere, and deploy.
Changes to `proxy/worker.mjs` are not deployed automatically.

## Your own Ollama server

1. Set `OLLAMA_ORIGINS=https://boucherlfg.github.io` (the page's origin).
2. Set `OLLAMA_CONTEXT_LENGTH=64000` if you have the memory. The default can be too small for an agent.
3. Restart Ollama, then pick a tool-capable model in Settings.

[How to set these variables](https://docs.ollama.com/faq#how-do-i-configure-ollama-server).

**From a phone:** `localhost` is the phone itself. Put both devices on Tailscale, set
`OLLAMA_HOST=0.0.0.0` on the computer, run `tailscale serve --bg 11434`, and enter the
`https://…ts.net` address as the server URL. `OLLAMA_HOST=0.0.0.0` also opens Ollama, which has no
password, to your local network. Don't expose it to the public internet.

## Web search and fetch

Tick **Web search and fetch** in Settings. With Ollama Cloud set up, requests use your API key
through the relay, whichever provider you chose. Otherwise they go through your own Ollama server
(after `ollama signin`), using `/api/experimental/` endpoints, which may change. Searches and page addresses are sent to ollama.com.
A malicious page could trick the model into leaking file contents through them.

## Keys

Keys are stored unencrypted in the browser's local storage. Never commit them. Every page on the
same origin can read that storage, and all of one user's GitHub Pages project sites share an origin.

## Test

```sh
npm test
```

Run `npm ci` and `npx playwright install chromium` first. Provider and GitHub responses are simulated; no keys are used.
