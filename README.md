# Counter Desk

Billing, stock and end-of-day control for small retailers who sell across a counter under GST. It runs on one Windows laptop, works offline, and is built to be run day to day by counter staff with no technical background.

Proven in daily use at an auto-parts retail counter in India, where it replaced paper bill books and a hand-kept stock spreadsheet.

**[Try the demo in your browser](https://yashkaushal95.github.io/counter-desk/demo/)**, on made-up data. Nothing to install.

![Making a bill, with the live A5 preview](docs/screenshots/make-a-bill.png)

## Who it is for

Independent retailers who bill from a single counter. They write quick estimates for walk-in customers and proper GST tax invoices for business buyers, and their accountant keeps the books. It is built for shops where:

- The owner is not at the counter all day.
- The printer is a basic USB laser.
- The only computer is an ordinary Windows laptop.

At the first shop, the alternative was paper bill books and a spreadsheet, with the accountant's Tally as the book of record. Counter Desk takes over the counter, hands the accountant a clean export, and puts the day's numbers in the owner's inbox every evening.

## What it does today

- **Billing.** Estimates, GST tax invoices with HSN codes and proforma invoices on one screen, with discounts by percent or amount and round-off. Payment is a required choice: cash, UPI, cash plus UPI, part payment, or not paid yet.
- **Printing.** One click renders an A5 PDF, archives it and prints it. On Windows each job is confirmed against the Windows Print Service event log, so a job sent to an unplugged printer is reported as not printed.
- **Stock.** Every sale, cancellation and shelf-count correction is a recorded stock movement. The app also keeps price history and supports bulk price revisions. A supplier's invoice can be brought in as stock with its landing prices.
- **Money.** It tracks what customers owe, from real documents, and what the shop owes its suppliers. Realised margin on goods sold is computed one way and shown everywhere it appears.
- **End of day.** A "Finish for the day" button takes a backup and emails a plain-language summary, but only if something new happened. A separate nightly health report goes to whoever maintains the app, never to the person at the counter.
- **Running unattended.** A supervisor restarts the server after a crash, with back-off. Backups are kept as 30 daily and 12 monthly copies, with a weekly CSV export, and a restore script writes only to a scratch copy. There is also an in-app restart, desktop shortcuts and a one-command set-up script.
- **Accountant export.** One Excel workbook of bills, lines and a summary for any date range. It deliberately carries no cost or margin figures, because the file leaves the business.

| | |
|---|---|
| ![Saved bills](docs/screenshots/saved-bills.png) | ![A5 tax invoice render](docs/screenshots/tax-invoice-a5.png) |
| ![Summary](docs/screenshots/summary.png) | ![Stock](docs/screenshots/stock.png) |

## Try it in a browser

The [live demo](https://yashkaushal95.github.io/counter-desk/demo/) is the whole app in one HTML file, built from `demo/`. It runs in the browser on made-up data: no server, no install, and nothing typed into it leaves the page. It runs this repository's own server code, on SQLite compiled to WebAssembly. Printing, e-mail, backups, restarts and changes to Setup are off, and every bill is marked as a sample. See [demo/README.md](demo/README.md).

## Proven in use

These figures come from the app's own database, logs and git history at the first deployment.

- **Speed to launch.** Six days from first commit (7 Aug 2026) to the first real bill (13 Aug 2026).
- **Build history.** 71 commits across 32 phases, 13 before installation and 19 after, with 22 production deploys between 15 Aug and 2 Sep 2026.
- **Bills.** Across eight weeks of trading it issued 383 live bills (359 estimates, 23 tax invoices and 1 proforma) on 48 of 57 days, about 8 per trading day. It archived 351 bill PDFs.
- **Time saved.** By the shop's own estimate it freed about four hours of a nine-hour counter day. The app does not measure this itself.
- **Reliability.** 668 backups with none failed. 385 print jobs, of which 352 were confirmed in the Windows print log, with a median of 10.4 seconds. 1,156 server error exits, all on 13 and 14 Aug 2026 and none after the fix described below.

## Roadmap

These are planned, not built. Each starts from groundwork already in the app.

- **GST compliance and portal integration.**
  - Today: every item carries a validated HSN code, a setting already decides how deep an HSN summary rolls up, and tax invoices number themselves by financial year.
  - Next: GSTR-1 ready exports with an HSN-wise summary, e-invoice generation (IRN and signed QR code), and e-way bills through the GST system's interfaces.
- **Purchases.**
  - Today: a supplier's invoice can be brought in as stock with its landing prices, and the invoice number is recorded against every stock movement it creates.
  - Next: purchase bills as documents in their own right, purchase returns, input tax credit tracked against GSTR-2B, and a supplier ledger that feeds "Money we owe" automatically.
- **Cash flow.**
  - Today: receivables (Outstanding), payables (Money we owe) and payments by mode in the nightly summary.
  - Next: a cash and bank book with UPI and bank reconciliation, ageing for both sides, and expected money in and out by week.
- **Financial statements and day-to-day management.**
  - Today: one margin engine for goods sold, while the accountant's ledger stays the book of record.
  - Next: expenses, a double-entry core, a day book, trial balance, profit and loss and balance sheet. After that come staff, reorder planning and multi-counter use.
- **Ready for more shops.**
  - A Windows installer.
  - Configurable product categories and bill templates (the current set is for auto parts).
  - Users and roles, and optional cloud backup and sync.
  - Import from spreadsheets or existing accounting software.
  - An automated test suite in this repository: the phase-gate checks used during the build ran as scripts outside it.

## How it was built and checked

The build ran phase by phase. Each phase started from a written spec and ended at a gate it had to pass before the next one began.

- **Checked against the files.** Specs for the later phases were written against the code as it stood, not the original plan. Each result was checked against the filesystem (hashing deployed files, diffing trees), not against a summary of the work.
- **One owner per number.** Every figure has a single owning module (prices, stock, documents, payments, margin and the rest), and each one says in its own comments what it alone may write or compute. The duplicated calculations that drifted apart caused eight incidents, and every one was a second copy of something.
- **Invariants checked live.** Documents are immutable and cancelled numbers stay used. Every price write records history, and every stock change records a movement, so `npm run check-stock` can prove quantity equals the sum of movements. The margin engine reconciles itself to the stored document totals on every call and says so on screen when it cannot.
- **A different tool checks the output.** A generated file is checked with a tool that did not generate it (see the Excel incident below).
- **A source for every fact.** Every factual claim about the business carries a source and a date in a facts register. An unsourced claim once sat in the build specs for six commits before it was caught.

## Incidents and fixes

1. **Prints reported as successful to an unplugged printer.** Windows reports this printer's status the same way whether it is connected or not, so the status check could not see a pulled cable. Two other designs failed in testing. The fix was to confirm each job in the Windows Print Service event log after printing. Of the next 368 jobs, 352 were confirmed and 16 were flagged.
2. **A crash loop on 13 and 14 Aug 2026.** It was traced to four compounding defects in the restart tooling: a kill that hid its own failure, pid files deleted too early, one supervisor overwriting another's record, and a flat 3-second respawn. All four were fixed on 15 Aug, with back-off capped at 60 seconds. There have been no error exits since.
3. **An export that passed 296 checks and still crashed Excel.** The checks read the file back with the same library that wrote it, which is a round trip, not a validity check. A different tool diagnosed it, and the rule is now to verify any generated file with something that did not generate it.
4. **A duplicated calculation, eight times.** Each incident was a parallel copy of a figure that diverged. The fix each time was a single owning module.
5. **A health report that could embarrass the person at the counter.** The nightly list of things to check names documents, never people ("EST 1042 line 2 has no rate"), and it goes to the maintainers rather than to the operator.

## Built for the person at the counter

- One screen, opened from a desktop icon.
- Plain-language messages written for someone with no terminal experience.
- No accounting vocabulary on screen.
- A printed, two-sided handbook in English and Hindi. It is not published here.
- The server listens only on the laptop itself (`127.0.0.1`).

## Run it locally

Requires Node.js 24 (pinned in `.nvmrc`) and Google Chrome for PDF rendering.

```bash
npm ci              # installs with ignore-scripts (see .npmrc): no compiler needed
npm run seed        # loads made-up demo stock into an empty database
npm start           # http://127.0.0.1:4173
npm run check-stock # proves every item's quantity equals the sum of its stock movements
```

On Windows, use `npm.cmd` in place of `npm`.

| Variable | Default | Sets |
|---|---|---|
| `DESK_DATA_DIR` | `~/CounterDesk` (macOS), `%LOCALAPPDATA%\CounterDesk` (Windows) | Where the database lives |
| `DESK_BACKUPS_DIR` | iCloud or OneDrive when present, else beside the data | Where backups go |
| `HOST`, `PORT` | `127.0.0.1`, `4173` | The bind address |

Shop name, addresses, GSTIN, bank details, printer and email settings are all entered on the Setup screen. None of them are stored in this repository.

## Stack and layout

- **Stack.** Node.js and Express, SQLite through better-sqlite3 in WAL mode, and plain HTML, CSS and JavaScript with no framework and no build step. Puppeteer renders the PDFs, and SumatraPDF (via pdf-to-printer) prints them on Windows. Everything OS-specific sits behind `src/platform/`, with one implementation for macOS and one for Windows.
- **`src/`.** The server and the single-owner modules (prices, stock, documents, billing, payments, margin, owed, backups, email, day close, health report, restart).
- **`public/`.** The whole counter interface, served from `/`.
- **`scripts/`.** Seed, set-up, supervisor, start and stop, backup, restore and checks.
- **`migrations/`.** Numbered SQL migrations, applied at start-up.
- **`demo/`.** The browser demo and its landing page: stand-ins for the parts that need a computer, the made-up trading data and the build.

This repository is a cleaned copy of the deployed app:

- **Not included.** The first shop's name, tax and bank details, data and git history.
- **Removed.** Two features specific to that shop.
- **Made up.** Every item, price and bill in the screenshots.

Code comments refer to private build documents (the project notes, the build log, the phase specs and the facts register). They are not published because they contain the shop's own data.

## Licence

Copyright 2026 Yash Kaushal. All rights reserved.

The source is published to show the work. It is not licensed for reuse, redistribution or commercial use. For a licence or a pilot in your shop, get in touch through my GitHub profile.
