# Mortgage File Assembler

Tools for preparing Canadian mortgage files (Alberta & Ontario).

| Page | What it does |
|---|---|
| `index.html` | The original tool: merge, reorder and flatten PDFs by hand. |
| `app/` | **AI file prep.** Drop in a client's documents and get them sorted, renamed, read and checked, with an income calculation, a down payment check, flagged deposits, a missing-documents checklist, one ordered compliance PDF and a copy-ready summary. |

## AI file prep (`app/`)

### What it does
1. **Sorts and renames** each document: NOA, T4, T1 General, pay stub, employment letter, ROE, bank/investment statement or CRA record (for example `2025_NOA_SMITH-J.pdf`).
2. **Extracts key data** (names, income lines, employer, dates, balances), and each value records **the page it came from**. Click a page link to see that page.
3. **Calculates income:** salaried (stated salary, or base pay × pay periods), hourly (rate × hours × 52), variable (2-year NOA/T4 average), self-employed (2-year T1 line 15000 average plus CCA and business-use-of-home add-backs, or the latest year if income fell) and rental (gross rents × add-back %). It also works out the **minimum down payment** and any surplus or shortfall.
4. **Flags large deposits** in bank statements that are not payroll or government payments (you set the threshold; $1,000 by default).
5. **Builds one ordered compliance PDF**, with a cover, contents, summary and checklist, then every document in order, each page stamped with its file name. It also lists missing or out-of-date documents.
6. **Gives you a copy-ready summary** for Filogix Expert, Velocity or your notes. You can also download the renamed files (.zip) and all the data (.json).

The calculations are plain code, not AI. They follow common Canadian lending practice, but lender policies differ, so check each figure against its source page before you submit.

### Privacy (PIPEDA)
- **Runs entirely in your browser.** No server and no database. Documents are read on your computer and are gone when you close the tab or press *Clear all documents*.
- **The only outside service is the Claude API**, called directly from your browser with your own API key. The page's security policy blocks every other host. All libraries are bundled into `app/` and nothing loads from a CDN.
- **SINs are removed before anything is sent.** Every 9-digit number that passes the SIN checksum, or that follows a "SIN" label, is replaced with `[SIN REDACTED]`. Claude is told never to return a SIN, and everything it returns is scrubbed again.
- **SINs are blacked out in the files you download.** Pages that contain a SIN are rebuilt as images with a black box, so no hidden text remains.
- **Scanned pages** (images with no text) can't be cleaned before sending. You can turn off *Send scanned pages to Claude as images* in Privacy settings. Claude reports any SIN it sees on a scanned page, and the checklist tells you to black it out by hand.
- Your API key stays in the browser tab (or on this computer if you tick *Remember*) and goes only to `api.anthropic.com`.
- Anthropic does not train on API data. For PIPEDA, also check Anthropic's data-retention terms for your account (zero-data-retention is available on request) and record this setup in your brokerage's privacy policy.

### Using it
1. Get a Claude API key at console.anthropic.com.
2. Open the app, paste the key in **Settings**, and enter the purchase price.
3. Drop in a client's folder (or choose files): PDF, JPG or PNG.
4. Click **Process files**, then review each tab: Documents, Income, Down payment, Deposits, Checklist and Summary. You can correct any document's type, applicant or file name, or override the income type.
5. Download the compliance PDF, renamed files or data.

Costs: one Claude request per document. Opus 5.5 (the default, most accurate) is roughly US$0.02–0.10 per typical document. The app shows a running estimate.

### Publishing on GitHub Pages
The built app is committed in `app/`, so it needs no build step to host:
1. On GitHub: **Settings → Pages → Build and deployment → Deploy from a branch**, then pick the branch and the `/ (root)` folder.
2. The original tool will be at `https://<user>.github.io/mortgage-file-assembler/` and the AI app at `…/mortgage-file-assembler/app/`.

Hosting on Pages only serves the page's code; client documents never go to GitHub. **Never commit client documents to this repository.** `.gitignore` blocks the usual output names, but only you can keep real files out.

You can also run it without GitHub: from this folder, `python3 -m http.server 8000`, then open http://localhost:8000/app/.

### Developing
Source is in `web/src/`; `web/build.mjs` bundles it into `app/`.
```bash
cd web
npm install
npm test          # unit tests: SIN redaction, income, down payment, deposits, checklist, naming
npm run build     # rebuild app/
```
| File | Role |
|---|---|
| `web/src/redact.js` | SIN detection (Luhn and labels) and scrubbing |
| `web/src/ingest.js` | Reads PDFs and images with pdf.js; finds scanned pages and SIN positions |
| `web/src/claude.js` | Prompt, output schema and API call (structured outputs) |
| `web/src/doctypes.js` | Document types, field names, file naming, package order |
| `web/src/calc.js` | Income, down payment and deposit rules |
| `web/src/checklist.js` | Missing and out-of-date documents |
| `web/src/summary.js` | Copy-ready summary text |
| `web/src/assemble.js` | Compliance PDF, redaction and zip |
| `web/src/main.js` | User interface |
