# uploads

A Cloudflare Worker that stores images in a private R2 bucket and serves them at public URLs that can't be guessed. Products use it for feedback screenshots, and Claude sessions use it for images in GitHub issues and PRs.

This repo is only the code. Each deployment is an instance with its own Worker, bucket, URL and keys, configured in its own private repo (see [Instances](#instances)).

## API

`<PUBLIC_URL>` is the instance's base URL, such as `https://cdn.raunaqgupta.com/github`.

- **Upload over HTTP**, for callers outside Cloudflare:

  ```sh
  curl -X POST "<PUBLIC_URL>?source=<source>" \
    -H "Authorization: Bearer $UPLOAD_KEY" \
    -H "Content-Type: image/png" \
    --data-binary @screenshot.png
  ```

  Returns `201 {"url": "<PUBLIC_URL>/<source>/<date>-<uuid>.png"}`.
- **Upload through a service binding**, for Workers and Pages Functions: bind the instance's Worker (Pages: Settings → Bindings → Service binding), for example as `UPLOADS`, then

  ```js
  const url = await env.UPLOADS.store(bytes, { source: "raunaqgupta/court-rules", contentType: "image/png" });
  ```

  `bytes` is a `Uint8Array` or `ArrayBuffer`. This is RPC, so it needs no key, and only Workers bound to the instance can call it. It throws if anything is wrong.
- **Delete:** `DELETE <url>` with a key that covers the URL's source. Returns `204`. GitHub's image proxy may keep showing a deleted image for a while.
- **Serve:** `GET`/`HEAD <url>`. Public, cached for a year.

Rules:

- **Types:** PNG, JPEG, GIF and WebP. The `Content-Type` has to match the file's first bytes. No SVG.
- **Size:** at most 10 MB.
- **Source:** 1 to 5 segments of letters, digits, `.`, `_` or `-`, joined by `/`. On the GitHub instance it's the repo, `<owner>/<repo>`.
- **Names:** `<source>/<date>-<uuid>.<ext>`, made by the Worker, so callers can't choose, guess or overwrite them. Anyone with a URL can see the image.

Errors are JSON, `{"error": "..."}`: `400` bad source, `401` missing or unknown key, `403` the key doesn't cover the source, `404`, `405`, `413` too big, `415` wrong or mismatched type.

## Keys

Each caller has its own key. Browsers never get one; a product's backend uploads.

The Worker stores only the key's SHA-256, as a secret named `KEY_<CALLER>`. Its value is the hash, then the source prefixes the key may use, separated by spaces. A prefix covers that source and every source under it; `*` covers all.

```sh
KEY=$(openssl rand -hex 32)                     # give this to the caller
printf %s "$KEY" | sha256sum                    # <hash>
npx wrangler secret put KEY_SPECK -c <config>   # value: "<hash> raunaqgupta/speck"
```

To revoke a key, delete its secret: `npx wrangler secret delete KEY_SPECK -c <config>`.

## Instances

An instance's config is a `wrangler.toml` kept in its own private repo; [`wrangler.example.toml`](wrangler.example.toml) shows the shape. The code reads only the R2 binding `BUCKET`, the variable `PUBLIC_URL` and the `KEY_*` secrets. Routes aren't bindings, so the config's route has to match `PUBLIC_URL`: `<host>/<path>*`. It needs the trailing `*`, because a route without one doesn't match a URL with a query string, and uploads would go past the Worker.

To deploy, clone this repo and the instance's repo side by side (the config's `main` is `../uploads/src/index.js`), then from the instance's repo:

```sh
npx wrangler deploy -c wrangler.toml
```

| Instance | Config | Worker and bucket | `PUBLIC_URL` |
| --- | --- | --- | --- |
| GitHub | [raunaqgupta/uploads-github](https://github.com/raunaqgupta/uploads-github) (private) | `uploads-github` | `https://cdn.raunaqgupta.com/github` |

## Claude sessions

Claude sessions use the [upload-image plugin](https://github.com/raunaqgupta/ai-harness/tree/main/plugins/upload-image) from raunaqgupta/ai-harness. Its skill tells a session to take a screenshot with Playwright, upload it, and put its URL in the issue or PR. For the GitHub instance, the cloud environment needs:

- `UPLOAD_URL=https://cdn.raunaqgupta.com/github`;
- `UPLOAD_KEY`, the key behind `KEY_CLAUDE` (sources `*`);
- in its setup script, `claude plugin marketplace add raunaqgupta/ai-harness` and `claude plugin install upload-image@ai-harness`;
- if its network access is limited, `cdn.raunaqgupta.com` in its allowed domains.

## Developing

Put a `wrangler.toml` and a `.dev.vars` with `KEY_*` values in a scratch directory, then run `npx wrangler dev -c <that wrangler.toml>`. R2 is simulated locally.
