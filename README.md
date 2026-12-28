# Sunday Stock Check

Mobile-first weekly stock check for Howard's restaurant. Staff fill the Sunday count on their phones, confirm with their name, and Howard sees every submission live on the same shared list.

## What it does

- **Check** — 106 inventory items grouped by supplier, with each supplier's cut-off / order note. Items show the keep/reorder rule from Howard's stock sheet, plus a target level when the rule matches the item unit. JFC items show the supplier unit number. Unit prices and estimated costs stay hidden until the owner unlocks with the PIN. Staff enter In Stock, To Buy, optional expiry, and item note, then confirm and submit. No PIN is required.
- **History** — newest submissions first, with staff name, buy count, and New / Reviewed / Ordered status. Expand a check to copy a supplier order or export CSV. No PIN is required. Estimated costs stay hidden until the owner unlocks. Changing a check's status stays owner-only.
- **Setup** — add, edit, and delete items, including unit number and unit cost; manage suppliers and cut-off notes; manage units; export the full stock list. Owner PIN required.

The first start seeds SQLite with all 106 items, 19 units, and 16 supplier notes from Howard's previous stock list. Existing databases keep their check history and pick up JFC unit numbers, prices, target levels, reorder notes, and the 2690115 Alberta Ltd. (Quantum trading) supplier with its 13 packaging items on the next start.

## Owner PIN

Setup, item prices, estimated costs, History status changes, and the owner API routes stay locked until the owner unlocks with a PIN. Staff can still complete a Check and open History; the server stores catalog prices and sends them on the owner webhook, but it does not return those prices to a staff browser.

Set `OWNER_PIN` on the server. Do not put the real PIN in source code or send it to the browser.

```bash
export OWNER_PIN='choose-a-pin'
npm start
```

If `OWNER_PIN` is missing, Setup and prices fail closed: Setup stays locked, catalog and History responses omit unit prices and estimated costs, and owner API routes return `401`. Check, submitting a stock count, and viewing History still work.

On a shared phone or tablet, tap **Lock** after reviewing Setup so the next person only sees Check and History, with no prices.

## Submission webhook

After a staff check is saved, the server can notify an external alert routine. This is optional.

Set `SUBMISSION_WEBHOOK_URL` to the HTTPS endpoint that should receive a `POST` with JSON event `submission.created`. If the URL is unset or empty, submissions behave as usual and no webhook is sent.

Set `SUBMISSION_WEBHOOK_SECRET` to sign that payload. When the secret is set, the request includes `X-StockCheck-Signature: t=<unix>,v1=<hmac-sha256>` over `<t>.<raw JSON body>`.

Webhook delivery is non-blocking: a slow or failed webhook does not delay or fail the staff submission. Do not put the webhook URL or secret in source code.

```bash
export OWNER_PIN='choose-a-pin'
export SUBMISSION_WEBHOOK_URL='https://example.com/stock-check-hook'
export SUBMISSION_WEBHOOK_SECRET='choose-a-webhook-secret'
npm start
```

## Run

```bash
npm install
export OWNER_PIN='choose-a-pin'
# optional: export SUBMISSION_WEBHOOK_URL and SUBMISSION_WEBHOOK_SECRET
npm start
```

Open [http://localhost:3000](http://localhost:3000). The database file is `data/stock.db` and is kept across restarts.

```bash
npm test
```

## Live sharing

Phones and Howard's computer talk to the same REST API. Submissions are stored in SQLite. The Latest Submissions banner and History tab refresh from `/api/live`, server-sent events, and a short poll so a new check shows up without a manual reload. Those History responses omit prices and estimated costs until the owner unlocks.
