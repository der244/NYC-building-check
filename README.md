# NYC Building Check

**Live site: https://der244.github.io/NYC-building-check/**

Type a New York City address and get one page showing that building's **open**
HPD violations, **open** DOB violations, and **open** ECB/OATH violations,
pulled live from [NYC Open Data](https://data.cityofnewyork.us) in your browser.
No server, no account, no API key.

## What you get

- Address → BBL (borough-block-lot) and BIN (building ID) via the free
  [NYC GeoSearch](https://geosearch.planninglabs.nyc/) geocoder. If an address
  matches more than one building (e.g. the same street address in two
  boroughs), you pick from a list instead of getting a silent guess.
- A summary at the top: open counts by type, the oldest open item, and a
  0–100 risk score (explained below).
- One list per source with class/severity, date, status, and a plain-English
  description (agency all-caps text is sentence-cased and common
  abbreviations are expanded; meaning is unchanged).
- A **Download PDF** button that generates the full report in the browser.
- Clear messages for bad addresses, no matches, empty results, and API
  timeouts (15 seconds per source). If one dataset fails, the other two
  still show, with a note saying which one is missing.
- Deep links: `?address=350+5th+Avenue,+Manhattan` runs a search on load.

## Datasets used

| Source | Dataset | ID | "Open" means |
| --- | --- | --- | --- |
| HPD | [Housing Maintenance Code Violations](https://data.cityofnewyork.us/Housing-Development/Housing-Maintenance-Code-Violations/wvxf-dwi5) | `wvxf-dwi5` | `violationstatus = Open`, matched by BBL |
| DOB | [DOB Violations](https://data.cityofnewyork.us/Housing-Development/DOB-Violations/3h2n-5cm9) | `3h2n-5cm9` | `violation_category` contains `ACTIVE`, matched by BIN |
| ECB/OATH | [DOB ECB Violations](https://data.cityofnewyork.us/Housing-Development/DOB-ECB-Violations/6bgk-3dad) | `6bgk-3dad` | `ecb_violation_status = ACTIVE`, matched by BIN |

Address lookup: [NYC GeoSearch](https://geosearch.planninglabs.nyc/v2/search)
(Department of City Planning PAD data; returns BBL/BIN in
`properties.addendum.pad`). Geoclient was not used because it now requires an
API key, and this app must work as a keyless static site.

## Risk score

A rough triage aid, not an official rating. Each open violation adds points
by severity, and each source is capped so one agency's long list cannot swamp
the others:

- **HPD (max 40):** Class C (immediately hazardous) 10, Class B (hazardous) 5,
  Class A (non-hazardous) 2, Class I (informational) 1.
- **DOB (max 30):** hazardous 12, work without a permit 8, other active 5.
- **ECB/OATH (max 30):** Class 1 / hazardous 10, Class 2 6, Class 3 /
  non-hazardous 3, unknown severity 4.

Bands: 0 = none found, 1–19 low, 20–44 moderate, 45–69 high, 70+ severe.
The score deliberately ignores building size, unit count, violation age, and
money owed; the oldest open item and ECB balances due are shown separately so
you can judge those yourself.

## Run it locally

No build step and no dependencies. Any static file server works:

```sh
npm start          # python3 -m http.server 8000
# then open http://localhost:8000
```

(Opening `index.html` as a `file://` URL will not work, because browsers
block ES module imports from disk.)

## Tests

```sh
npm test           # node --test tests/  (Node 20+)
```

Tests mock `fetch` and cover: address lookup parsing and error cases, each
data source's query and row normalization, BIN-missing fallback, partial
failure (one source down), timeouts, the risk score (including caps and
bands), the summary/oldest item, and PDF generation. GitHub Actions runs
them on every push and pull request (`.github/workflows/test.yml`), and
deploys to GitHub Pages on every push to `main`
(`.github/workflows/pages.yml`).

## Assumptions and choices

1. **GeoSearch over Geoclient** — free, keyless, CORS-enabled; Geoclient
   needs an API key, which cannot be kept secret in a static site.
2. **"Open" definitions** are the dataset fields in the table above, verified
   against the live data on 2026-12-12. In particular, DOB rows whose
   category has no `ACTIVE` marker (e.g. the rare bare `V%-DOB VIOLATION`)
   are treated as not open, and ECB rows marked `RESOLVE` are treated as
   closed even if a balance was once owed.
3. **HPD is matched by BBL, DOB/ECB by BIN** (the keys those datasets are
   built around). If GeoSearch returns no BIN, DOB/ECB fall back to
   borough/block/lot from the BBL. A lot with several buildings can therefore
   show HPD violations for the whole lot.
4. **Ambiguous addresses ask, never guess.** Multiple distinct BBLs produce
   a picker. Adding a borough or ZIP usually resolves it in one step.
5. **Caps:** at most 5,000 open rows per source are fetched (oldest first, so
   the "oldest open item" stays correct even if the cap is hit). Real
   buildings are far below this; counts would understate only in extreme
   cases.
6. **No Socrata app token.** Anonymous requests are rate-limited by NYC Open
   Data; for a personal tool this is fine, and timeouts/HTTP errors surface
   as clear messages with a Refresh button.
7. **PDF is generated locally** with a small dependency-free PDF writer
   (built-in Helvetica, plain text layout) rather than a CDN library, so the
   download works offline-of-CDNs and is unit-testable. Non-ASCII characters
   are replaced with `-` in the PDF only.
8. **Plain-English descriptions** are cosmetic: sentence-casing plus a short
   abbreviation list (APT → apartment, NOV → notice of violation, …). The
   agency's wording and codes are otherwise preserved.
9. **Dates** are inspection/issue dates as published. DOB/ECB publish
   `YYYYMMDD`; HPD publishes ISO timestamps. Undated rows sort last and are
   excluded from "oldest open item".
10. **Data freshness** is whatever NYC Open Data has; it can lag agency
    systems. The footer and PDF say so. Verify before relying on a report
    for a transaction or legal matter.

## Layout

```
index.html          page shell
styles.css          styling (responsive; tables stack on phones)
src/lib.js          all logic: geocoding, Socrata queries, normalization,
                    risk score, summary, PDF writer (browser + Node)
src/app.js          DOM wiring only
tests/lib.test.js   node:test suite with mocked fetch
.github/workflows/  tests on push/PR; Pages deploy on push to main
```

## License

MIT
