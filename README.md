# MobileAgent

An agent harness that is a static web page. There is no server and no build step.

## Features

- Choose a provider in **Settings**: Anthropic, OpenAI, Google Gemini, OpenRouter, or any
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

## Keys

Keys are stored unencrypted in the browser's local storage. Never commit them. Every page on the
same origin can read that storage, and all of one user's GitHub Pages project sites share an origin.

## Test

```sh
npm test
```

Run `npm ci` and `npx playwright install chromium` first. Provider and GitHub responses are simulated; no keys are used.
