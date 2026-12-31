# MobileAgent

An agent harness that is a static web page. There is no server and no build step.

## Features

- Built mainly for **Ollama** (the default).
- Choose a provider in **Settings**: Ollama, Anthropic, OpenAI, Google Gemini, OpenRouter, or any
  OpenAI-compatible server. The choice, and a key and model per provider, are saved in the browser.
- Optionally connect a GitHub repository. The agent can list, read, edit and create files.
  Each change is a commit that you approve first.
- The chat survives a page reload. Changing provider, model or repository starts a new chat.

## Run it

```sh
python3 -m http.server 8000
```

Open <http://localhost:8000>. To use it on a phone, host the folder on any static HTTPS host.
Every push to `main` runs the tests and then deploys to GitHub Pages (`.github/workflows/pages.yml`).
One-time setup: repository Settings → Pages → Source: **GitHub Actions**.

## Ollama

1. Set `OLLAMA_ORIGINS=https://boucherlfg.github.io` (the page's origin).
2. Set `OLLAMA_CONTEXT_LENGTH=64000` if you have the memory. The default can be too small for an agent.
3. Restart Ollama, then pick a tool-capable model in Settings.

[How to set these variables](https://docs.ollama.com/faq#how-do-i-configure-ollama-server).

**From a phone:** `localhost` is the phone itself. Put both devices on Tailscale, set
`OLLAMA_HOST=0.0.0.0` on the computer, run `tailscale serve --bg 11434`, and enter the
`https://…ts.net` address as the server URL. `OLLAMA_HOST=0.0.0.0` also opens Ollama, which has no
password, to your local network. Don't expose it to the public internet.

## Web search and fetch

Tick **Web search and fetch** in Settings. Requests go through your Ollama server, which needs
`ollama signin` (a free ollama.com account), and work with any provider. They use Ollama's
`/api/experimental/` endpoints, which may change. Searches and page addresses are sent to ollama.com.
A malicious page could trick the model into leaking file contents through them.

## Keys

Keys are stored unencrypted in the browser's local storage. Never commit them. Every page on the
same origin can read that storage, and all of one user's GitHub Pages project sites share an origin.

## Test

```sh
npm test
```

Run `npm ci` and `npx playwright install chromium` first. Provider and GitHub responses are simulated; no keys are used.
