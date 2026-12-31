// Relay for Cloudflare Workers. ollama.com does not accept calls from web pages,
// so MobileAgent sends them here and this forwards them. It stores nothing.

// The page allowed to use this relay. Change it if you host MobileAgent elsewhere.
const ALLOWED_ORIGIN = "https://boucherlfg.github.io";

const ROUTES = {
  "/v1/models": "GET",
  "/api/show": "POST", // context window of a model
  "/v1/chat/completions": "POST",
  "/api/web_search": "POST",
  "/api/web_fetch": "POST",
};

export default {
  async fetch(request) {
    const cors = {
      "access-control-allow-origin": ALLOWED_ORIGIN,
      "access-control-allow-methods": "GET, POST",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-max-age": "86400",
      vary: "origin",
    };
    if (request.headers.get("origin") !== ALLOWED_ORIGIN) return new Response("Forbidden", { status: 403 });

    const { pathname } = new URL(request.url);
    const method = ROUTES[pathname];
    if (!method) return new Response("Not found", { status: 404, headers: cors });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== method) return new Response("Method not allowed", { status: 405, headers: cors });

    const headers = new Headers();
    for (const name of ["authorization", "content-type"]) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const upstream = await fetch(`https://ollama.com${pathname}`, {
      method, headers, redirect: "manual",
      body: method === "POST" ? await request.text() : undefined,
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: { ...cors, "content-type": upstream.headers.get("content-type") ?? "application/json" },
    });
  },
};
