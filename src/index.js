/**
 * feedback-screenshots: stores the screenshots apps send with feedback, and serves them.
 *
 * - An app stores one through a service binding to this Worker: `await env.FEEDBACK_SCREENSHOTS.store(png)`
 *   with the PNG's bytes returns the URL it is served at. That is RPC, so it can't be reached over HTTP.
 * - GET <PUBLIC_URL>/<name>.png serves it from the private R2 bucket bound as BUCKET. The Worker runs on a
 *   route for that path. A name is the date and a random UUID, so it can't be guessed.
 */
import { WorkerEntrypoint } from "cloudflare:workers";

const MAX_BYTES = 5 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const NAME = /^\d{4}-\d{2}-\d{2}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/;

export default class extends WorkerEntrypoint {
  /** Stores a PNG (Uint8Array or ArrayBuffer) and returns its URL. Throws if it isn't a PNG or is too big. */
  async store(png) {
    const bytes = png instanceof Uint8Array ? png : new Uint8Array(png);
    if (bytes.byteLength > MAX_BYTES) throw new Error(`Screenshots are limited to ${MAX_BYTES} bytes.`);
    if (!PNG_SIGNATURE.every((b, i) => bytes[i] === b)) throw new Error("Not a PNG.");
    const name = `${new Date().toISOString().slice(0, 10)}-${crypto.randomUUID()}.png`;
    await this.env.BUCKET.put(name, bytes, { httpMetadata: { contentType: "image/png" } });
    return `${this.env.PUBLIC_URL}/${name}`;
  }

  async fetch(request) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    const base = new URL(this.env.PUBLIC_URL);
    const url = new URL(request.url);
    const name = url.pathname.startsWith(base.pathname + "/") ? url.pathname.slice(base.pathname.length + 1) : "";
    const obj = NAME.test(name) ? await this.env.BUCKET.get(name) : null;
    if (!obj) return new Response("Not found", { status: 404 });
    return new Response(request.method === "HEAD" ? null : obj.body, {
      headers: {
        "Content-Type": "image/png",
        "Content-Length": String(obj.size),
        "Cache-Control": "public, max-age=31536000, immutable",
        ETag: obj.httpEtag,
      },
    });
  }
}
