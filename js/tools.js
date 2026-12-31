const API = "https://api.github.com";
const MAX_CHARS = 100_000;

export function repoProblem(repo) {
  if (!repo) return "";
  const parts = repo.split("/");
  const ok = parts.length === 2 && parts.every((p) => /^[\w.-]+$/.test(p) && p !== "." && p !== "..");
  return ok ? "" : "Repository must look like owner/name.";
}

function encodePath(path) {
  const parts = String(path).split("/").filter(Boolean);
  // "." and ".." would be resolved by the URL parser and reach other endpoints.
  if (!parts.length || parts.some((p) => p === "." || p === "..")) throw new Error(`Invalid path: ${path}`);
  return parts.map(encodeURIComponent).join("/");
}

const toBase64 = (text) => {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const fromBase64 = (data) => {
  const bytes = Uint8Array.from(atob(data.replace(/\s/g, "")), (c) => c.charCodeAt(0));
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("This is not a UTF-8 text file.");
  }
};

const string = (description) => ({ type: "string", description });
const schema = (properties) => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});

// Kept small so that one page doesn't fill a local model's context.
const MAX_WEB_CHARS = 20_000;

const INSTRUCTION_FILES = ["agent.md", "AGENTS.md"];

/** Skills kept in the chat's repository: one Markdown file per skill. */
const SKILLS_DIR = ".agent/skills";
const MAX_SKILL_CHARS = 20_000;
const MAX_REPO_SKILLS = 20;

/** The project instructions at the repository root: {path, text}, or null if there are none. */
export async function loadInstructions(github, signal) {
  const repo = repoClient(github);
  if (!repo) return null;
  for (const path of INSTRUCTION_FILES) {
    try {
      const { text } = await repo.getFile(path, signal);
      return { path, text: text.slice(0, MAX_WEB_CHARS) };
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  return null;
}

/** A skill file is Markdown; a leading --- block may hold a "description:" line. */
function skillParts(text) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  const instructions = (front ? front[2] : text).trim();
  const given = front ? /^description:\s*(.+)$/m.exec(front[1])?.[1] : "";
  const first = instructions.split("\n").find((line) => line.trim()) ?? "";
  const description = (given || first).replace(/^#+\s*/, "").replace(/\s+/g, " ").trim().slice(0, 200);
  return { instructions, description };
}

/**
 * The skills in the chat's repository without their instructions, so that they
 * cost little context: {skills: [{name, description, path}], skipped}, where
 * skipped counts the files over the limit. Read a skill with readRepoSkill.
 */
export async function loadRepoSkills(github, signal) {
  const repo = repoClient(github);
  const none = { skills: [], skipped: 0 };
  if (!repo) return none;
  let entries;
  try {
    entries = await repo.getDirectory(SKILLS_DIR, signal);
  } catch (error) {
    if (error.status === 404) return none; // this repository has no skills
    throw error;
  }
  const markdown = entries.filter((e) => e.type === "file" && /\.md$/i.test(e.name));
  const files = markdown.slice(0, MAX_REPO_SKILLS);
  const skills = [];
  // One at a time: a burst of parallel requests would get rate limited sooner.
  for (const file of files) {
    try {
      const { text } = await repo.getFile(file.path, signal);
      // The description comes from the top of the file, so the rest can be left out.
      const { description } = skillParts(text.slice(0, 4000));
      skills.push({ name: file.name.replace(/\.md$/i, ""), description, path: file.path });
    } catch (error) {
      if (error.status !== 404) throw error; // deleted while we were looking
    }
  }
  return { skills, skipped: markdown.length - files.length };
}

/** The instructions in one skill file of the repository, without its front matter. */
export async function readRepoSkill(github, path, signal) {
  const repo = repoClient(github);
  if (!repo) throw new Error("This chat has no repository, so its skills can't be read.");
  const { text } = await repo.getFile(path, signal);
  const { instructions } = skillParts(text);
  if (!instructions) throw new Error(`The skill file ${path} has no instructions.`);
  return instructions.length > MAX_SKILL_CHARS
    ? `${instructions.slice(0, MAX_SKILL_CHARS)}\n[file truncated]`
    : instructions;
}

/**
 * Browsers can't read most sites directly, so this uses Ollama's web service,
 * reached through the user's relay (with an API key) or their own Ollama server.
 */
export function webTools(access) {
  if (!access) return [];
  const { base, apiKey } = access;

  async function call(name, input, signal) {
    let response;
    try {
      response = await fetch(`${base}/${name}`, {
        method: "POST", signal,
        headers: { "content-type": "application/json", ...(apiKey && { authorization: `Bearer ${apiKey}` }) },
        body: JSON.stringify(input),
      });
    } catch (error) {
      if (error.name === "AbortError") throw error;
      throw new Error(`Could not reach ${new URL(base).host} for web access.`);
    }
    if (response.status === 401) {
      throw new Error(apiKey ? "Ollama rejected the API key." : "Ollama is not signed in. Run `ollama signin` on the computer running Ollama.");
    }
    if (response.status === 404) throw new Error("No web access at this address. Update Ollama or your relay.");
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = body.error?.message ?? body.error ?? response.statusText;
      throw new Error(`Ollama ${response.status}: ${detail}`);
    }
    return body;
  }

  const clip = (text, limit) => (text.length > limit ? `${text.slice(0, limit)}\n[truncated]` : text);

  return [
    {
      name: "web_search",
      description: "Search the web. Returns titles, URLs and excerpts.",
      schema: schema({ query: string("What to search for.") }),
      async run({ query }, signal) {
        const { results = [] } = await call("web_search", { query, max_results: 5 }, signal);
        return results.map((r) => `${r.title}\n${r.url}\n${clip(r.content ?? "", 2000)}`).join("\n\n") || "No results.";
      },
    },
    {
      name: "web_fetch",
      description: "Read one web page as text.",
      schema: schema({ url: string("Address of the page.") }),
      async run({ url }, signal) {
        const page = await call("web_fetch", { url }, signal);
        return clip(`${page.title ?? ""}\n\n${page.content ?? ""}`.trim(), MAX_WEB_CHARS) || "The page has no text.";
      },
    },
  ];
}

/** The repository calls that need no confirmation, or null without a usable repository. */
function repoClient(github) {
  if (!github.repo || !github.token || repoProblem(github.repo)) return null;
  const root = `${API}/repos/${github.repo}`;

  async function call(url, { signal, ...init } = {}) {
    const response = await fetch(url, {
      ...init, signal, cache: "no-store",
      headers: {
        accept: "application/vnd.github+json", authorization: `Bearer ${github.token}`,
        ...(init.body && { "content-type": "application/json" }),
      },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(`GitHub ${response.status}: ${body.message ?? response.statusText}`);
      error.status = response.status;
      throw error;
    }
    return body;
  }

  const ref = () => (github.branch ? `?ref=${encodeURIComponent(github.branch)}` : "");

  return {
    root,
    call,
    async getFile(path, signal) {
      const file = await call(`${root}/contents/${encodePath(path)}${ref()}`, { signal });
      if (Array.isArray(file) || file.type !== "file") throw new Error(`${path} is not a file.`);
      if (file.encoding !== "base64") throw new Error(`${path} is too large to read (over 1 MB).`);
      return { sha: file.sha, text: fromBase64(file.content) };
    },
    async getDirectory(path, signal) {
      const list = await call(`${root}/contents/${encodePath(path)}${ref()}`, { signal });
      if (!Array.isArray(list)) throw new Error(`${path} is not a directory.`);
      return list;
    },
  };
}

const cleanPath = (path) => {
  encodePath(path); // rejects "." and ".."
  return String(path).split("/").filter(Boolean).join("/");
};

/**
 * Edits are held in `staged` ({path: {content, base}}, where base is the blob the
 * edit started from, or null for a new file) until they are committed together.
 * confirm({title, message, detail}) resolves to true if the user approves.
 */
export function githubTools(github, confirm, staged = {}) {
  const repo = repoClient(github);
  if (!repo) return [];
  const { root, call, getFile } = repo;
  const pending = (path) => (Object.hasOwn(staged, path) ? staged[path] : null);

  /** The file as it would be committed: {text, base}, or null if there is none. */
  async function current(path, signal) {
    const held = pending(path);
    if (held) return { text: held.content, base: held.base };
    try {
      const { text, sha } = await getFile(path, signal);
      return { text, base: sha };
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }

  const stagedSummary = (paths) =>
    `Staged ${paths.join(", ")}. Not committed yet: call commit_changes when all edits are done.`;

  /** Applies exact replacements in order; stages nothing unless all of them work. */
  async function replace(edits, signal) {
    const files = new Map();
    for (const [index, edit] of edits.entries()) {
      const where = edits.length > 1 ? `Edit ${index + 1}: ` : "";
      const path = cleanPath(edit.path);
      const file = files.get(path) ?? await current(path, signal);
      if (!file) throw new Error(`${where}${path} does not exist.`);
      const parts = file.text.split(edit.old_text);
      if (!edit.old_text || parts.length !== 2) {
        throw new Error(`${where}old_text must appear exactly once in ${path}; found ${edit.old_text ? parts.length - 1 : 0} matches.`);
      }
      files.set(path, { text: parts.join(edit.new_text), base: file.base });
    }
    for (const [path, file] of files) staged[path] = { content: file.text, base: file.base };
    return stagedSummary([...files.keys()]);
  }

  async function readTree(sha, signal) {
    const tree = await call(`${root}/git/trees/${encodeURIComponent(sha)}?recursive=1`, { signal });
    return { entries: new Map(tree.tree.map((e) => [e.path, e])), truncated: tree.truncated };
  }

  /** Commits every staged file as one commit. */
  async function commitAll(message, signal) {
    const paths = Object.keys(staged);
    if (!paths.length) throw new Error("There are no staged changes.");
    const post = (url, body, method = "POST") => call(url, { method, signal, body: JSON.stringify(body) });
    const branch = github.branch || (await call(root, { signal })).default_branch;
    const refPath = `heads/${encodePath(branch)}`;

    const approved = await confirm({
      title: `Commit ${paths.length} file${paths.length > 1 ? "s" : ""} to ${github.repo} (${branch})?`,
      message,
      detail: paths.map((p) => `=== ${staged[p].base ? "change" : "create"} ${p}\n${staged[p].content}`).join("\n\n"),
    });
    signal.throwIfAborted();
    if (!approved) throw new Error("The user rejected this commit. The changes are still staged.");

    let head = null;
    try {
      head = (await call(`${root}/git/ref/${refPath}`, { signal })).object.sha;
    } catch (error) {
      if (error.status !== 409) throw error; // 409: the repository has no commits
    }
    if (!head) {
      // The Git database API can't write to an empty repository, so the first file starts it.
      const [first] = paths;
      await post(`${root}/contents/${encodePath(first)}`, {
        message, content: toBase64(staged[first].content), ...(github.branch && { branch }),
      }, "PUT");
      delete staged[first];
      if (paths.length === 1) return `Committed ${first}.`;
      paths.shift();
      head = (await call(`${root}/git/ref/${refPath}`, { signal })).object.sha;
    }

    const { tree: base } = await call(`${root}/git/commits/${head}`, { signal });
    const { entries, truncated } = await readTree(base.sha, signal);
    const changedUpstream = [];
    for (const path of paths) {
      let sha = entries.get(path)?.sha ?? null;
      if (!sha && truncated) sha = (await remoteFile(path, signal))?.sha ?? null;
      if (sha !== staged[path].base) changedUpstream.push(path);
    }
    if (changedUpstream.length) {
      throw new Error(`Changed on GitHub since you read them: ${changedUpstream.join(", ")}. ` +
        "Call discard_changes for each, read it again and redo the edit.");
    }
    const { sha: tree } = await post(`${root}/git/trees`, {
      base_tree: base.sha,
      // Keep the file mode, so that scripts stay executable.
      tree: paths.map((path) => ({ path, mode: entries.get(path)?.mode ?? "100644", type: "blob", content: staged[path].content })),
    });
    const { sha } = await post(`${root}/git/commits`, { message, tree, parents: [head] });
    // Not forced: if the branch moved meanwhile, this fails and nothing is lost.
    await post(`${root}/git/refs/${refPath}`, { sha }, "PATCH");
    for (const path of paths) delete staged[path];
    return `Committed ${paths.length} file${paths.length > 1 ? "s" : ""} as ${sha.slice(0, 7)}.`;
  }

  async function remoteFile(path, signal) {
    try {
      return await getFile(path, signal);
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }

  return [
    {
      name: "list_files",
      description: "List every file path in the repository, including staged new files.",
      schema: schema({}),
      async run(_, signal) {
        const branch = github.branch || (await call(root, { signal })).default_branch;
        let files = [];
        let truncated = false;
        try {
          const tree = await readTree(branch, signal);
          files = [...tree.entries.values()].filter((e) => e.type === "blob").map((e) => e.path);
          truncated = tree.truncated;
        } catch (error) {
          if (error.status !== 409) throw error;
        }
        const paths = [...new Set([...files, ...Object.keys(staged)])].join("\n");
        const partial = truncated || paths.length > MAX_CHARS;
        return (paths.slice(0, MAX_CHARS) || "The repository is empty.") + (partial ? "\n[list truncated]" : "");
      },
    },
    {
      name: "read_file",
      description: "Read one text file, with any staged changes.",
      schema: schema({ path: string("Path from the repository root.") }),
      async run({ path }, signal) {
        const clean = cleanPath(path);
        const text = pending(clean)?.content ?? (await getFile(clean, signal)).text;
        return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n[file truncated]` : text;
      },
    },
    {
      name: "edit_file",
      description: "Replace one exact piece of text in an existing file. The change is staged, not committed.",
      schema: schema({
        path: string("Path from the repository root."),
        old_text: string("Text to replace. Must appear exactly once."),
        new_text: string("Replacement text."),
      }),
      run: (input, signal) => replace([input], signal),
    },
    {
      name: "edit_files",
      description: "Make many exact text replacements at once, in one or several files. Either all are staged or none.",
      schema: schema({
        edits: {
          type: "array",
          description: "The replacements, applied in order.",
          items: schema({
            path: string("Path from the repository root."),
            old_text: string("Text to replace. Must appear exactly once."),
            new_text: string("Replacement text."),
          }),
        },
      }),
      run: ({ edits }, signal) => replace(edits, signal),
    },
    {
      name: "write_file",
      description: "Create a file, or replace its whole content. The change is staged, not committed.",
      schema: schema({
        path: string("Path from the repository root."),
        content: string("Complete new content."),
      }),
      async run({ path, content }, signal) {
        const clean = cleanPath(path);
        const file = await current(clean, signal);
        staged[clean] = { content, base: file?.base ?? null };
        return stagedSummary([clean]);
      },
    },
    {
      name: "discard_changes",
      description: "Drop the staged change to one file.",
      schema: schema({ path: string("Path from the repository root.") }),
      async run({ path }) {
        const clean = cleanPath(path);
        if (!pending(clean)) throw new Error(`Nothing is staged for ${clean}.`);
        delete staged[clean];
        return `Discarded the staged change to ${clean}.`;
      },
    },
    {
      name: "commit_changes",
      description: "Commit all staged changes as one commit. Call it once, after all related edits.",
      schema: schema({ message: string("Commit message.") }),
      run: ({ message }, signal) => commitAll(message, signal),
    },
  ];
}
