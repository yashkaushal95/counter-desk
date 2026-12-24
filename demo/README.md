# Counter Desk in the browser

The [landing page](https://yashkaushal95.github.io/counter-desk/) and the [demo](https://yashkaushal95.github.io/counter-desk/demo/) of the app, on made-up data. `npm run build` writes both to `dist/`: the landing page at the top, and the whole app in one file, `dist/demo/index.html`. They run from any static host, or by opening the files.

## How it works

- `public/` and `src/` are used as they are. `build.js` bundles the server for the browser and swaps in small stand-ins (`shims/`) for Express, better-sqlite3 and the Node modules.
- The page's calls to `/api/...` go to that server inside the page. The database is in memory, so each visitor has their own copy and a reload starts again.
- `seed.js` makes about five weeks of trading, ending on the day of the visit, through the app's own API.
- `pdf.js` writes the A5 PDF from the app's own print layout, as real text.
- `ui.js` adds the bar at the top and the notes where a part is off.
- `site/` is the landing page, copied as it is.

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

GitHub Pages serves the `gh-pages` branch, which holds a copy of `dist/` and nothing else. Merging to `main` does not change the live site. To update it, build, run the checks, then:

```bash
npm run publish
```

## Licences

The demo includes [sql.js](https://github.com/sql-js/sql.js) (MIT) and [ExcelJS](https://github.com/exceljs/exceljs) (MIT), and cut-down copies of the Arimo and Tinos fonts (SIL Open Font License, `fonts/OFL.txt`). The landing page uses Khand and Hind (the same licence, `site/fonts/OFL.txt`).
