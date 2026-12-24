# Counter Desk in the browser

A demo of the app on made-up data. `npm run build` writes one file, `dist/index.html`. It runs from any static host, or by opening the file.

## How it works

- `public/` and `src/` are used as they are. `build.js` bundles the server for the browser and swaps in small stand-ins (`shims/`) for Express, better-sqlite3 and the Node modules.
- The page's calls to `/api/...` go to that server inside the page. The database is in memory, so each visitor has their own copy and a reload starts again.
- `seed.js` makes about five weeks of trading, ending on the day of the visit, through the app's own API.
- `pdf.js` writes the A5 PDF from the app's own print layout, as real text.
- `ui.js` adds the bar at the top and the notes where a part is off.

## What is off

Printing, e-mail, backups, restarts and changes to Setup. The in-page server refuses these calls, whatever the screen shows. The page's content security policy blocks all network requests.

Every bill carries a SAMPLE mark on the screen, on paper and in the PDF, and the shop's tax numbers and bank are invented: the GSTIN and PAN are not in a valid format.

## Build and check

```bash
cd demo
npm ci
npm run build
npm run check   # needs Google Chrome, pdftotext, and python3 with openpyxl
```

`check.js` makes three bills in Chrome and reads every printed field back with pdftotext, and opens the accountant's workbook with openpyxl. Neither tool had a part in writing the files.

## Put it online

Firebase Hosting's free Spark plan is enough, because the demo is one static file. Use a project with no other website on it: a deploy goes to the project's default site and takes the place of what is there. New projects start without a Hosting site, so create one first. Its ID becomes the address, `SITE-ID.web.app`.

```bash
npx firebase-tools login
npx firebase-tools hosting:sites:create SITE-ID --project PROJECT-ID
npx firebase-tools deploy --only hosting --project PROJECT-ID
```

## Licences

The demo includes [sql.js](https://github.com/sql-js/sql.js) (MIT) and [ExcelJS](https://github.com/exceljs/exceljs) (MIT), and cut-down copies of the Arimo and Tinos fonts (SIL Open Font License, `fonts/OFL.txt`).
