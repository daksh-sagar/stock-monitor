# Stock monitor

A GitHub Actions workflow checks the full Shopify catalog for new listings
and restocks. It sends alerts through Telegram. An external cron service
triggers the workflow every two minutes through the `workflow_dispatch` API.

## How it works

The monitor reads every page of `/products.json`, including sold-out products.
A bottle can trigger a restock alert even if the store never adds it to
**Restocked Gems**. Each page holds up to 250 products. The monitor waits
half a second between pages and retries transient failures up to twice,
honoring `Retry-After` when the store sends it.

- **New listings.** A new product ID triggers one alert when the storefront
  confirms at least one variant is available. The monitor remembers the ID
  in `state/new-arrivals.json` and records the available bottles so the
  listing doesn't also trigger a restock alert.
- **Restocks.** The monitor checks individual variants, including new sizes
  and batches on existing listings. It ignores decants, samples, miniatures
  and roll-ons for restock alerts. It checks `/products/<handle>.js` before
  sending a notification so hidden listings and unavailable bottles stay quiet.
- **Sell-outs.** If a tracked variant appears sold out or disappears from a
  complete scan, the monitor checks `/variants/<id>.js`. It removes the ID
  from `state/restocked-gems.json` only after the store confirms that exact
  variant is unavailable. Each run checks up to 16 possible sell-outs and
  rotates through larger batches.
- **Delivery.** The monitor groups restocked variants by product and lists
  every product in larger batches. If Telegram rejects a message, the monitor
  retries on the next check if the items are still available. The Actions
  log records the variant IDs for restock alerts Telegram accepted.

### When a scan fails

The monitor discards an incomplete catalog scan and tries **New Arrivals**
and **Restocked Gems**. Both sources use the same saved IDs. During a catalog
outage, only products in the fallback collections can trigger alerts. If
neither source returns usable data, the run fails and keeps the previous
state. The next run starts with the full catalog again.

A complete catalog scan must finish before the first run can save a baseline.
It sends two startup messages and skips alerts for existing stock. Later
runs commit sorted IDs only when they change. Stock changes that happen
entirely between checks can go undetected.

> **Why GitHub Actions (and not a Cloudflare Worker)?** Reading the *whole*
> catalog needs more CPU than the Workers Free plan allows (10 ms
> per invocation — the run was killed mid-parse). GitHub Actions runners have no
> per-run CPU cap.
>
> **Why an external trigger (and not GitHub's `schedule`)?** GitHub's native
> cron is best-effort: it never reliably dispatched the schedule (first-run
> activation can lag for hours, and `*/5` ticks get dropped under load). So the
> workflow is `workflow_dispatch`-only and a free external cron service calls
> the dispatch API on a fixed cadence — punctual, and with no 5-minute floor.

> **Why Telegram (and not ntfy)?** ntfy.sh meters its free quota **per IP**
> (`"basis": "ip"`), so on shared/cloud egress IPs the daily cap is burned
> through by unrelated tenants and every send 429s — *even with an access
> token*. The Telegram Bot API is keyed by bot token + chat, independent of
> source IP, with no daily cap.

## One-time setup

### 1. Create a Telegram bot and find your chat id

- In Telegram, message [**@BotFather**](https://t.me/BotFather): send `/newbot`,
  follow the prompts, and copy the **bot token** (looks like `123456789:AA…`).
- **Start a chat with your new bot** and send it any message (e.g. `hi`) — a bot
  can't message you until you've messaged it first.
- **Get your chat id:** open
  `https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser and read
  `result[].message.chat.id` (a number, negative for groups).

### 2. Add the GitHub Secrets

In the repo: **Settings → Secrets and variables → Actions → New repository
secret** (or via the CLI). The store URL is a secret too, so the target site
isn't hard-coded in this repo:

```bash
printf '%s' "https://your-store.example"  | gh secret set STORE_BASE_URL
printf '%s' "123456789:AA_your_bot_token" | gh secret set TG_BOT_TOKEN
printf '%s' "your_chat_id"                | gh secret set TG_CHAT_ID
```

### 3. Allow the workflow to commit state back

**Settings → Actions → General → Workflow permissions → Read and write
permissions.** (The job commits `state/*.json` back to the repo.) The workflow
lives in `.github/workflows/monitor.yml` on the default branch; its first run
seeds `state/` and sends the "monitoring started" messages.

### 4. Set up the external trigger (the scheduler)

The workflow is `workflow_dispatch`-only, so something must call it on a
cadence. Use any free cron service (e.g. [cron-job.com](https://cron-job.com)):

1. **Create a fine-grained PAT** (github.com/settings/personal-access-tokens):
   repository access = **only this repo**; permission **Actions: Read and
   write**; set an expiry.
2. **Create a cron job** that POSTs every ~2 minutes:
   ```
   URL:    https://api.github.com/repos/<owner>/<repo>/actions/workflows/monitor.yml/dispatches
   Method: POST
   Headers: Accept: application/vnd.github+json
            Authorization: Bearer <YOUR_PAT>
            X-GitHub-Api-Version: 2022-11-28
   Body:   {"ref":"main"}
   ```
   A successful trigger returns HTTP **204**.

## Testing & operating it

- **Logic tests** (offline, no network): `npm test`
- **Run it locally** (does a real check + sends real notifications):
  ```bash
  STORE_BASE_URL=… TG_BOT_TOKEN=… TG_CHAT_ID=… npm start
  ```
- **Run it on demand in CI:** Actions tab → *Stock monitor* → **Run
  workflow** (or `gh workflow run monitor.yml`).
- **Logs.** The Actions tab shows `[catalog]` or `[fallback]` and separate
  summaries for listings and restocks.
- **Change frequency:** adjust the schedule in the external cron service
  (no 5-minute floor — dispatch can fire as often as you like).
- **Change which SKU types alert:** edit `EXCLUDE_VARIANT_TYPES` in
  `src/monitor.js`.
- **Reset a tracker.** Delete `state/<name>.json` (`new-arrivals` or
  `restocked-gems`) and commit. The next complete run saves a fresh baseline
  and sends a startup message.

## Notes

- State (`state/*.json`) is committed by `github-actions[bot]` with
  `[skip ci]`, and a `concurrency` group prevents two runs from racing.
- Credentials live in **GitHub Secrets**, so this repo is safe to keep public.
