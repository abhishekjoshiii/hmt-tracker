# HMT watch stock tracker

Checks [hmtwatches.in](https://www.hmtwatches.in/) on a schedule and messages you on Telegram (and optionally WhatsApp) when a watch becomes buyable. One file, no dependencies, Node 18 or newer.

## How it works

| Step | What happens |
|---|---|
| 1 | Reads two listing pages (`/` and `/all_product`). About 55 products in 2 requests. |
| 2 | Reads the sitemap once a day to learn every product URL (about 130). |
| 3 | Reads a few product pages per run, rotating through the ones the listing pages did not cover. |
| 4 | Compares with `state.json`. A watch that was not in stock before and is now sends an alert. |

The first run sends one "tracker is live" message with whatever is in stock. That is your proof the alerts work.

## Staying under the rate limit

The site answers `429 Too Many Requests` quickly, so every run is small and the tracker slows itself down.

| Behaviour | Detail |
|---|---|
| Few requests | 2 listing pages plus at most `budget` product pages per run (starts at 4, tops out at 8). |
| Spacing | About 6 seconds between requests, with jitter. |
| On 429, 403 or 503 | Stops the run at once, halves the budget, and pauses. |
| Pause length | 15 min, then 30, 60 and so on up to 6 hours. A `Retry-After` header wins if it asks for longer. |
| Recovery | Each clean run adds 1 back to the budget and clears the pause count. |
| Going blind | If it is locked out for hours, or finds no products at all, it tells you once a day. |

## Setup

### 1. Telegram

1. In Telegram, message `@BotFather`, send `/newbot`, and copy the token it gives you.
2. Open your new bot and send it any message.
3. Open `https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser and copy `chat.id`.

### 2. WhatsApp (optional)

Uses [CallMeBot](https://www.callmebot.com/), which is free for personal use. Follow the WhatsApp steps on that site to get an API key for your own number. Your number and the message go through CallMeBot's servers, so skip this if you do not want that.

### 3. Run it free on GitHub Actions

1. Create a **public** GitHub repository and push this folder to it. Public repositories get free Actions minutes. A private one would use up the 2,000 free minutes at this schedule.
2. In the repository go to Settings, then Secrets and variables, then Actions.
3. Add secrets `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`. For WhatsApp also add `CALLMEBOT_PHONE` (with country code) and `CALLMEBOT_APIKEY`.
4. Optional: add a **variable** named `WATCH` to track only some watches (see Settings below).
5. Open the Actions tab, pick "HMT stock tracker", and press "Run workflow" once. After that it runs every 15 minutes.

Your tokens stay in GitHub secrets. Only `state.json` (product names and stock) is public.

### Run it on your own machine instead

```powershell
node tracker.mjs
```

Put the same names in a `.env` file and use `node --env-file=.env tracker.mjs`. Schedule it with Windows Task Scheduler or cron. With no tokens set it only prints, which makes a safe dry run.

## Settings

All are environment variables and all are optional.

| Name | Default | Meaning |
|---|---|---|
| `WATCH` | empty (everything) | Comma-separated keywords, such as `janata,pilot,kohinoor`. Only matching watches are checked page by page and alerted. |
| `GAP_MS` | `6000` | Pause between requests. |
| `MAX_BUDGET` | `8` | Most product pages read in one run. |
| `LIST_PAGES` | `/,/all_product` | Listing pages read on every run. |
| `STATE_FILE` | `state.json` beside the script | Where the last known stock is kept. |

## Good to know

- With `WATCH` empty, a watch not shown on the listing pages is rechecked every 2 to 3 hours. Set `WATCH` to a few models to get them checked on every run.
- GitHub may start a scheduled run several minutes late, and it switches off schedules in a public repository with no activity for 60 days. The state commit made on each run should count as activity.
- Stock is read from the page's own buttons: "Add to cart" means in stock and "Notify me" means out. A page with neither is treated as unknown and never triggers an alert.

## Check the logic

```powershell
node tracker.mjs --selftest
```
