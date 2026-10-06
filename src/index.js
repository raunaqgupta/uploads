/**
 * uploads: stores images in a private R2 bucket and serves them at public, unguessable URLs.
 *
 * One deployment is one instance. The code knows nothing about the instance: it reads the R2 binding BUCKET,
 * the variable PUBLIC_URL (where files are uploaded and served, without a trailing slash) and the KEY_* secrets.
 *
 * - Upload over HTTP: POST <PUBLIC_URL>?source=<source> with `Authorization: Bearer <key>`, the file's
 *   Content-Type and its bytes. Returns 201 {"url": "..."}.
 * - Upload through a service binding: `await env.UPLOADS.store(bytes, { source, contentType })` returns the URL.
 *   That is RPC, so it needs no key; only Workers bound to this one can call it.
 * - Delete: DELETE <url> with a key that covers the URL's source.
 * - Serve: GET/HEAD <PUBLIC_URL>/<source>/<date>-<uuid>.<ext>.
 *
 * A source is one or more path segments, such as `raunaqgupta/court-rules`. Files are named
 * `<source>/<date>-<uuid>.<ext>` by this Worker, so callers can't choose, guess or overwrite names.
 *
 * Keys: each caller has a secret KEY_<CALLER> whose value is the SHA-256 (hex) of its key, then the source
 * prefixes it may use, separated by spaces: `<sha256> raunaqgupta/speck`. A prefix covers that source and every
 * source under it; `*` covers all. Deleting the secret revokes the key.
 */
import { WorkerEntrypoint } from "cloudflare:workers";

const MAX_BYTES = 10 * 1024 * 1024;
const TYPES = {
  "image/png": { ext: "png", matches: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  "image/jpeg": { ext: "jpg", matches: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  "image/gif": { ext: "gif", matches: (b) => startsWith(b, ascii("GIF87a")) || startsWith(b, ascii("GIF89a")) },
  "image/webp": { ext: "webp", matches: (b) => startsWith(b, ascii("RIFF")) && startsWith(b.subarray(8), ascii("WEBP")) },
};
const EXT_TYPES = Object.fromEntries(Object.entries(TYPES).map(([type, { ext }]) => [ext, type]));
const SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;
const MAX_SEGMENTS = 5;
const FILE = /^\d{4}-\d{2}-\d{2}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|gif|webp)$/;

class UploadError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

export default class extends WorkerEntrypoint {
  /**
   * Stores an image (Uint8Array or ArrayBuffer) under `source` and returns its URL. contentType is one of
   * image/png, image/jpeg, image/gif or image/webp and has to match the bytes. Throws if anything is wrong.
   */
  async store(bytes, { source, contentType } = {}) {
    return this.#put(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), source, contentType);
  }

  async fetch(request) {
    try {
      return await this.#route(request);
    } catch (e) {
      if (!(e instanceof UploadError)) throw e;
      return Response.json({ error: e.message }, { status: e.status, headers: e.headers });
    }
  }

  async #route(request) {
    const base = new URL(this.env.PUBLIC_URL);
    const url = new URL(request.url);
    if (url.pathname === base.pathname || url.pathname === base.pathname + "/") {
      if (request.method !== "POST") throw methodNotAllowed("POST");
      return this.#upload(request, url.searchParams.get("source"));
    }
    const key = url.pathname.startsWith(base.pathname + "/") ? url.pathname.slice(base.pathname.length + 1) : "";
    const source = sourceOf(key);
    if (request.method === "DELETE") {
      if (source === null) throw new UploadError(404, "Not found.");
      await this.#authorize(request, source);
      if (!(await this.env.BUCKET.head(key))) throw new UploadError(404, "Not found.");
      await this.env.BUCKET.delete(key);
      return new Response(null, { status: 204 });
    }
    if (request.method !== "GET" && request.method !== "HEAD") throw methodNotAllowed("GET, HEAD, DELETE");
    const obj = source === null ? null : await this.env.BUCKET[request.method === "HEAD" ? "head" : "get"](key);
    if (!obj) return new Response("Not found", { status: 404 });
    return new Response(request.method === "HEAD" ? null : obj.body, {
      headers: {
        "Content-Type": obj.httpMetadata?.contentType ?? EXT_TYPES[key.slice(key.lastIndexOf(".") + 1)],
        "Content-Length": String(obj.size),
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        ETag: obj.httpEtag,
      },
    });
  }

  async #upload(request, source) {
    checkSource(source);
    await this.#authorize(request, source);
    if (Number(request.headers.get("Content-Length")) > MAX_BYTES) throw tooBig();
    const contentType = (request.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
    const url = await this.#put(new Uint8Array(await request.arrayBuffer()), source, contentType);
    return Response.json({ url }, { status: 201 });
  }

  async #put(bytes, source, contentType) {
    checkSource(source);
    const type = TYPES[contentType];
    if (!type) throw new UploadError(415, `Content type must be one of ${Object.keys(TYPES).join(", ")}.`);
    if (bytes.byteLength > MAX_BYTES) throw tooBig();
    if (!type.matches(bytes)) throw new UploadError(415, `The file isn't ${contentType}.`);
    const key = `${source}/${new Date().toISOString().slice(0, 10)}-${crypto.randomUUID()}.${type.ext}`;
    await this.env.BUCKET.put(key, bytes, { httpMetadata: { contentType } });
    return `${this.env.PUBLIC_URL}/${key}`;
  }

  /** Throws unless the request's bearer key is one of the KEY_* secrets and covers `source`. */
  async #authorize(request, source) {
    const [scheme, key] = (request.headers.get("Authorization") ?? "").split(" ");
    if (scheme !== "Bearer" || !key) throw new UploadError(401, "Missing key.");
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
    for (const [name, value] of Object.entries(this.env)) {
      if (!name.startsWith("KEY_") || typeof value !== "string") continue;
      const [stored, ...prefixes] = value.trim().split(/\s+/);
      const storedBytes = fromHex(stored);
      if (!storedBytes || !crypto.subtle.timingSafeEqual(hash, storedBytes)) continue;
      if (prefixes.some((p) => p === "*" || source === p || source.startsWith(p + "/"))) return;
      throw new UploadError(403, "This key can't use that source.");
    }
    throw new UploadError(401, "Unknown key.");
  }
}

function checkSource(source) {
  const segments = typeof source === "string" ? source.split("/") : [];
  const ok =
    segments.length >= 1 &&
    segments.length <= MAX_SEGMENTS &&
    segments.every((s) => SEGMENT.test(s) && s !== "." && s !== "..");
  if (!ok) throw new UploadError(400, "source must be 1 to 5 segments of letters, digits, '.', '_' or '-', joined by '/'.");
}

/** The source of a stored file's key, or null if the key isn't one this Worker makes. */
function sourceOf(key) {
  const slash = key.lastIndexOf("/");
  if (slash < 0 || !FILE.test(key.slice(slash + 1))) return null;
  const source = key.slice(0, slash);
  try {
    checkSource(source);
    return source;
  } catch {
    return null;
  }
}

function startsWith(bytes, prefix) {
  return bytes.byteLength >= prefix.length && prefix.every((b, i) => bytes[i] === b);
}

function ascii(s) {
  return [...s].map((c) => c.charCodeAt(0));
}

function fromHex(hex) {
  if (!/^[0-9a-f]{64}$/i.test(hex ?? "")) return null;
  return new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));
}

function methodNotAllowed(allow) {
  return new UploadError(405, "Method not allowed.", { Allow: allow });
}

function tooBig() {
  return new UploadError(413, `Files are limited to ${MAX_BYTES} bytes.`);
}
