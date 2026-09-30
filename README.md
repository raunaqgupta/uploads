# feedback-screenshots

A Cloudflare Worker that stores the screenshots apps send with user feedback, and serves them so a feedback issue can show them.

- **Storing:** an app's Worker or Pages Function binds this Worker as a service and calls `store(png)` with the PNG's bytes (a `Uint8Array` or `ArrayBuffer`, at most 5 MB). It returns the screenshot's URL, for example `https://cdn.raunaqgupta.com/feedback/2026-09-30-<uuid>.png`. This is an RPC method, so only Workers bound to this one can call it; it isn't reachable over HTTP.
- **Serving:** `GET https://cdn.raunaqgupta.com/feedback/<name>.png` returns it from the private R2 bucket `feedback`. `cdn.raunaqgupta.com` is another bucket's custom domain; this Worker's route on `cdn.raunaqgupta.com/feedback/*` takes those paths over. Names are the date and a random UUID, so they can't be guessed or listed.

## Using it from an app

In the app's Cloudflare settings, add a service binding (Pages: Settings → Bindings → Service binding) to the Worker `feedback-screenshots`, for example as `FEEDBACK_SCREENSHOTS`. Then:

```js
const url = await env.FEEDBACK_SCREENSHOTS.store(pngBytes);
```

Used by [court-rules](https://github.com/raunaqgupta/court-rules) (`code/functions/api/feedback.js`).

## Configuration

`wrangler.toml`: the R2 bucket bound as `BUCKET`, `PUBLIC_URL` (where screenshots are served, without a trailing slash) and the route that matches it.

## Deploying

```sh
npx wrangler deploy
```
