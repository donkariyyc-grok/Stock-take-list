# Sunday Stock Check

Mobile-first weekly stock check for Howard's restaurant. Staff fill the Sunday count on their phones, confirm with their name, and Howard sees every submission live on the same shared list.

## What it does

- **Check** — 93 inventory items grouped by supplier, with each supplier's cut-off / order note. Staff enter In Stock, To Buy, optional expiry, unit cost, and item note, then confirm and submit.
- **History** — newest submissions first, with staff name, buy count, estimated cost, and New / Reviewed / Ordered status. Expand a check to copy a supplier order or export CSV.
- **Setup** — add, edit, and delete items; manage suppliers and cut-off notes; manage units; export the full stock list.

The first start seeds SQLite with all 93 items, 19 units, and 15 supplier notes from Howard's previous stock list. There is no login wall.

## Run

```bash
npm install
npm start
```

Open [http://localhost:3000](http://localhost:3000). The database file is `data/stock.db` and is kept across restarts.

```bash
npm test
```

## Live sharing

Phones and Howard's computer talk to the same REST API. Submissions are stored in SQLite. The Latest Submissions banner and History tab refresh from `/api/live`, server-sent events, and a short poll so a new check shows up without a manual reload.
