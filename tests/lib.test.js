import { test } from "node:test";
import assert from "node:assert/strict";
import {
  lookupAddress,
  parseGeoSearch,
  parseBbl,
  fetchHpdViolations,
  fetchDobViolations,
  fetchEcbViolations,
  fetchReport,
  normalizeHpd,
  normalizeDob,
  normalizeEcb,
  plainEnglish,
  parseAgencyDate,
  riskScore,
  summarize,
  generatePdf,
  reportTextLines,
} from "../src/lib.js";

const building = { label: "350 5 AVENUE, New York, NY, USA", bbl: "1008350041", bin: "1015862", borough: "Manhattan" };

function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    for (const [match, body] of routes) {
      if (String(url).includes(match)) {
        return { ok: true, status: 200, json: async () => body };
      }
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { fetchImpl, calls };
}

const geoJson = {
  features: [
    {
      properties: {
        label: "350 5 AVENUE, New York, NY, USA",
        borough: "Manhattan",
        housenumber: "350",
        postalcode: "10118",
        confidence: 0.8,
        addendum: { pad: { bbl: "1008350041", bin: "1015862" } },
      },
    },
    {
      properties: {
        label: "350 5 AVENUE, Brooklyn, NY, USA",
        borough: "Brooklyn",
        housenumber: "350",
        postalcode: "11215",
        confidence: 0.8,
        addendum: { pad: { bbl: "3009810111", bin: "3021057" } },
      },
    },
    { properties: { label: "No IDs here" } },
  ],
};

test("address lookup parses BBL/BIN candidates and drops ID-less results", async () => {
  const { fetchImpl, calls } = mockFetch([["geosearch.planninglabs.nyc", geoJson]]);
  const candidates = await lookupAddress("350 5th Avenue, Manhattan", { fetchImpl });
  assert.equal(candidates.length, 1); // named borough narrows the fuzzy results
  assert.equal(candidates[0].bbl, "1008350041");
  assert.equal(candidates[0].bin, "1015862");
  assert.match(calls[0], /text=350/);
});

test("address lookup keeps genuinely ambiguous matches for the picker", async () => {
  const { fetchImpl } = mockFetch([["geosearch.planninglabs.nyc", geoJson]]);
  const candidates = await lookupAddress("350 5th Avenue", { fetchImpl });
  assert.equal(candidates.length, 2);
});

test("address lookup rejects vague input without calling the network", async () => {
  let called = false;
  await assert.rejects(
    lookupAddress("somewhere in queens", { fetchImpl: async () => { called = true; } }),
    /house number/,
  );
  assert.equal(called, false);
});

test("address lookup explains when nothing is found", async () => {
  const { fetchImpl } = mockFetch([["geosearch", { features: [] }]]);
  await assert.rejects(lookupAddress("99999 Nowhere Street, Manhattan", { fetchImpl }), /could not find/);
});

test("parseGeoSearch handles malformed payloads", () => {
  assert.deepEqual(parseGeoSearch(null), []);
  assert.deepEqual(parseGeoSearch({ features: "nope" }), []);
});

test("parseBbl splits borough/block/lot and rejects junk", () => {
  assert.deepEqual(parseBbl("1008350041"), { borough: "1", block: "00835", lot: "0041" });
  assert.equal(parseBbl("123"), null);
});

test("HPD source queries open violations by BBL and normalizes rows", async () => {
  const rows = [
    {
      violationid: "123",
      class: "C",
      inspectiondate: "2024-01-15T00:00:00.000",
      currentstatus: "NOV SENT OUT",
      novdescription: "§27-2005 ADM CODE  IMMEDIATELY HAZARDOUS  RESTORE HEAT TO APT 4B",
      apartment: "4B",
    },
  ];
  const { fetchImpl, calls } = mockFetch([["wvxf-dwi5", rows]]);
  const out = await fetchHpdViolations(building, { fetchImpl });
  assert.match(calls[0], /bbl=1008350041/);
  assert.match(calls[0], /violationstatus=Open/);
  assert.equal(out[0].classLabel, "Class C — immediately hazardous");
  assert.equal(out[0].date, "2024-01-15");
  assert.equal(out[0].points, 10);
  assert.match(out[0].description, /immediately hazardous/);
  assert.equal(out[0].details, "Apartment 4B");
});

test("DOB source queries active violations by BIN and normalizes rows", async () => {
  const rows = [
    {
      number: "V123",
      bin: "1015862",
      issue_date: "20230601",
      violation_category: "VH-VIOLATION HAZARDOUS - ACTIVE",
      violation_type: "B-BOILER",
      description: "FAILURE TO MAINTAIN BOILER",
    },
  ];
  const { fetchImpl, calls } = mockFetch([["3h2n-5cm9", rows]]);
  const out = await fetchDobViolations(building, { fetchImpl });
  assert.match(calls[0], /bin=1015862/);
  assert.match(decodeURIComponent(calls[0]), /ACTIVE/);
  assert.equal(out[0].classLabel, "Hazardous DOB violation");
  assert.equal(out[0].date, "2023-06-01");
  assert.equal(out[0].points, 12);
});

test("ECB source queries ACTIVE violations by BIN and normalizes rows", async () => {
  const rows = [
    {
      ecb_violation_number: "38203884L",
      ecb_violation_status: "ACTIVE",
      issue_date: "20240102",
      severity: "CLASS - 1",
      violation_type: "Elevators",
      violation_description: "FAILURE TO MAINTAIN ELEVATOR",
      hearing_status: "IN VIOLATION",
      balance_due: "1500",
    },
  ];
  const { fetchImpl, calls } = mockFetch([["6bgk-3dad", rows]]);
  const out = await fetchEcbViolations(building, { fetchImpl });
  assert.match(calls[0], /ecb_violation_status=ACTIVE/);
  assert.equal(out[0].classLabel, "Class 1 — immediately hazardous");
  assert.equal(out[0].points, 10);
  assert.match(out[0].details, /Balance due: \$1,500/);
});

test("DOB/ECB fall back to borough/block/lot when BIN is missing", async () => {
  const { fetchImpl, calls } = mockFetch([["3h2n-5cm9", []], ["6bgk-3dad", []]]);
  const noBin = { ...building, bin: null };
  await fetchDobViolations(noBin, { fetchImpl });
  await fetchEcbViolations(noBin, { fetchImpl });
  assert.match(calls[0], /boro=1/);
  assert.match(calls[0], /block=00835/);
  assert.match(calls[1], /lot=0041/);
});

test("a failing source does not sink the whole report", async () => {
  const { fetchImpl } = mockFetch([
    ["wvxf-dwi5", [{ violationid: "1", class: "B", inspectiondate: "2024-05-01T00:00:00", currentstatus: "NOV SENT OUT", novdescription: "LEAK" }]],
    ["6bgk-3dad", []],
    // DOB route intentionally missing -> HTTP 404
  ]);
  const report = await fetchReport(building, { fetchImpl });
  assert.equal(report.hpd.length, 1);
  assert.equal(report.ecb.length, 0);
  assert.match(report.errors.dob, /HTTP 404/);
  assert.equal(report.summary.counts.total, 1);
});

test("timeouts produce a clear message", async () => {
  const fetchImpl = (url, { signal }) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
  await assert.rejects(fetchHpdViolations(building, { fetchImpl, timeoutMs: 10 }), /took too long/);
});

test("plainEnglish sentence-cases agency shouting and expands abbreviations", () => {
  assert.equal(plainEnglish("RESTORE HEAT TO APT 4B"), "Restore heat to apartment 4b.");
  assert.equal(plainEnglish(""), "No description was provided by the agency.");
  assert.equal(plainEnglish("Already readable text"), "Already readable text.");
});

test("parseAgencyDate handles ISO, compact and junk dates", () => {
  assert.equal(parseAgencyDate("2024-01-15T00:00:00.000"), "2024-01-15");
  assert.equal(parseAgencyDate("19880909"), "1988-09-09");
  assert.equal(parseAgencyDate("00000000"), null);
  assert.equal(parseAgencyDate(undefined), null);
});

test("risk score: zero when clean, caps per source, bands", () => {
  assert.deepEqual(riskScore({}), { score: 0, band: "None found", breakdown: { hpd: 0, dob: 0, ecb: 0 } });
  const many = (points, n) => Array.from({ length: n }, () => ({ points }));
  const maxed = riskScore({ hpd: many(10, 20), dob: many(12, 20), ecb: many(10, 20) });
  assert.equal(maxed.score, 100);
  assert.equal(maxed.band, "Severe");
  assert.equal(riskScore({ hpd: many(2, 3) }).band, "Low");
  assert.equal(riskScore({ hpd: many(10, 3) }).band, "Moderate");
  assert.equal(riskScore({ hpd: many(10, 4), dob: many(5, 2) }).band, "High");
});

test("summary counts by type and finds the oldest open item", () => {
  const summary = summarize({
    hpd: [normalizeHpd({ class: "A", inspectiondate: "2020-03-01T00:00:00", novdescription: "X" })],
    dob: [normalizeDob({ issue_date: "20190101", violation_category: "V-DOB VIOLATION - ACTIVE", description: "Y" })],
    ecb: [normalizeEcb({ issue_date: "20240101", severity: "CLASS - 3", violation_description: "Z" })],
  });
  assert.deepEqual(summary.counts, { hpd: 1, dob: 1, ecb: 1, total: 3 });
  assert.equal(summary.oldest.date, "2019-01-01");
  assert.equal(summary.oldest.source, "dob");
});

test("PDF output is a valid-looking PDF containing the report", async () => {
  const { fetchImpl } = mockFetch([["wvxf-dwi5", []], ["3h2n-5cm9", []], ["6bgk-3dad", []]]);
  const report = await fetchReport(building, { fetchImpl });
  const bytes = generatePdf(report);
  const text = new TextDecoder().decode(bytes);
  assert.ok(text.startsWith("%PDF-1.4"));
  assert.ok(text.trimEnd().endsWith("%%EOF"));
  assert.match(text, /NYC Building Check/);
  assert.match(text, /Risk score: 0 \/ 100/);
  assert.ok(reportTextLines(report).some((line) => line.includes("wvxf-dwi5")));
});
