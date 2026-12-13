// Core logic for NYC Building Check.
// Pure / injectable-fetch functions so the same code runs in the browser
// (static site, no server) and under `node --test`.

export const GEOSEARCH_URL = "https://geosearch.planninglabs.nyc/v2/search";
export const SOCRATA_BASE = "https://data.cityofnewyork.us/resource";

export const DATASETS = {
  hpd: {
    id: "wvxf-dwi5",
    name: "Housing Maintenance Code Violations (HPD)",
    url: "https://data.cityofnewyork.us/Housing-Development/Housing-Maintenance-Code-Violations/wvxf-dwi5",
  },
  dob: {
    id: "3h2n-5cm9",
    name: "DOB Violations",
    url: "https://data.cityofnewyork.us/Housing-Development/DOB-Violations/3h2n-5cm9",
  },
  ecb: {
    id: "6bgk-3dad",
    name: "DOB ECB Violations (OATH/ECB)",
    url: "https://data.cityofnewyork.us/Housing-Development/DOB-ECB-Violations/6bgk-3dad",
  },
};

export const MAX_ROWS_PER_SOURCE = 5000;
export const DEFAULT_TIMEOUT_MS = 15000;

export class LookupError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "LookupError";
    this.code = code;
  }
}

/** Fetch JSON with a hard timeout and clear, user-facing error messages. */
export async function fetchJson(url, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, label = "data source" } = {}) {
  if (typeof fetchImpl !== "function") {
    throw new LookupError("This browser cannot make network requests.", "no_fetch");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(url, { signal: controller.signal, headers: { Accept: "application/json" } });
  } catch (err) {
    if (err && (err.name === "AbortError" || controller.signal.aborted)) {
      throw new LookupError(
        `The ${label} took too long to respond (over ${Math.round(timeoutMs / 1000)} seconds). Please try again in a moment.`,
        "timeout",
      );
    }
    throw new LookupError(`Could not reach the ${label}. Check your connection and try again.`, "network");
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new LookupError(`The ${label} returned an error (HTTP ${response.status}). Please try again later.`, "http");
  }
  try {
    return await response.json();
  } catch {
    throw new LookupError(`The ${label} returned data we could not read. Please try again later.`, "bad_json");
  }
}

// ---------------------------------------------------------------------------
// Address lookup (NYC GeoSearch, free, no API key)
// ---------------------------------------------------------------------------

export function parseGeoSearch(json) {
  const features = Array.isArray(json?.features) ? json.features : [];
  const seen = new Set();
  const candidates = [];
  for (const feature of features) {
    const props = feature?.properties ?? {};
    const pad = props.addendum?.pad ?? {};
    const bbl = pad.bbl ? String(pad.bbl) : null;
    // PAD uses BINs like 1000000 as a placeholder when there is no building.
    const rawBin = pad.bin ? String(pad.bin) : null;
    const bin = rawBin && !/^\d000000$/.test(rawBin) ? rawBin : null;
    if (!bbl && !bin) continue; // cannot look up violations without a lot/building id
    const key = `${bbl ?? ""}|${bin ?? ""}|${props.label ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({
      label: props.label ?? props.name ?? "Unknown address",
      bbl,
      bin,
      borough: props.borough ?? null,
      postcode: props.postalcode ?? null,
      housenumber: props.housenumber ? String(props.housenumber) : null,
      confidence: typeof props.confidence === "number" ? props.confidence : null,
    });
  }
  return candidates;
}

export async function lookupAddress(address, opts = {}) {
  const text = String(address ?? "").trim();
  if (text.length < 5 || !/\d/.test(text)) {
    throw new LookupError(
      "Please enter a full NYC street address, including the house number — for example “350 5th Avenue, Manhattan”.",
      "bad_address",
    );
  }
  const url = `${GEOSEARCH_URL}?${new URLSearchParams({ text, size: "10" })}`;
  const json = await fetchJson(url, { ...opts, label: "NYC address lookup (GeoSearch)" });
  let candidates = parseGeoSearch(json);
  // GeoSearch is fuzzy and returns near-misses. Narrow to exact house-number
  // matches, then to a borough the user actually named, then dedupe by lot —
  // so the picker only appears for genuinely ambiguous addresses.
  const houseNumber = text.match(/\d+[A-Za-z]?/)?.[0]?.toUpperCase();
  const exactHouse = candidates.filter((c) => c.housenumber?.toUpperCase() === houseNumber);
  if (exactHouse.length > 0) candidates = exactHouse;
  const boroughNames = ["Manhattan", "Brooklyn", "Queens", "Bronx", "Staten Island"];
  const namedBorough = boroughNames.find((b) => new RegExp(`\\b${b}\\b`, "i").test(text));
  if (namedBorough) {
    const inBorough = candidates.filter((c) => c.borough?.toLowerCase() === namedBorough.toLowerCase());
    if (inBorough.length > 0) candidates = inBorough;
  }
  const byLot = new Map();
  for (const c of candidates) {
    const key = `${c.bbl ?? ""}|${c.bin ?? ""}`;
    if (!byLot.has(key)) byLot.set(key, c);
  }
  candidates = [...byLot.values()];
  if (candidates.length === 0) {
    throw new LookupError(
      `We could not find “${text}” in New York City. Check the house number and street name, and add the borough or ZIP code.`,
      "not_found",
    );
  }
  return candidates;
}

/** Split a 10-digit BBL into borough / block / lot. */
export function parseBbl(bbl) {
  const s = String(bbl ?? "");
  if (!/^\d{10}$/.test(s)) return null;
  return { borough: s[0], block: s.slice(1, 6), lot: s.slice(6, 10) };
}

// ---------------------------------------------------------------------------
// Socrata queries
// ---------------------------------------------------------------------------

export function socrataUrl(datasetId, params) {
  return `${SOCRATA_BASE}/${datasetId}.json?${new URLSearchParams(params)}`;
}

function buildingFilter(building) {
  // DOB/ECB are keyed by BIN; fall back to borough/block/lot from the BBL.
  if (building.bin) return { bin: String(building.bin) };
  const parts = parseBbl(building.bbl);
  if (parts) return { boro: parts.borough, block: parts.block, lot: parts.lot };
  throw new LookupError("This address has no building or lot ID, so violations cannot be looked up.", "no_id");
}

export async function fetchHpdViolations(building, opts = {}) {
  if (!building.bbl) throw new LookupError("This address has no lot ID (BBL), so HPD violations cannot be looked up.", "no_id");
  const url = socrataUrl(DATASETS.hpd.id, {
    bbl: String(building.bbl),
    violationstatus: "Open",
    $limit: String(MAX_ROWS_PER_SOURCE),
    $order: "inspectiondate ASC",
  });
  const rows = await fetchJson(url, { ...opts, label: "HPD violations dataset" });
  return rows.map(normalizeHpd);
}

export async function fetchDobViolations(building, opts = {}) {
  const url = socrataUrl(DATASETS.dob.id, {
    ...buildingFilter(building),
    $where: "upper(violation_category) like '%ACTIVE%'",
    $limit: String(MAX_ROWS_PER_SOURCE),
    $order: "issue_date ASC",
  });
  const rows = await fetchJson(url, { ...opts, label: "DOB violations dataset" });
  return rows.map(normalizeDob);
}

export async function fetchEcbViolations(building, opts = {}) {
  const url = socrataUrl(DATASETS.ecb.id, {
    ...buildingFilter(building),
    ecb_violation_status: "ACTIVE",
    $limit: String(MAX_ROWS_PER_SOURCE),
    $order: "issue_date ASC",
  });
  const rows = await fetchJson(url, { ...opts, label: "ECB/OATH violations dataset" });
  return rows.map(normalizeEcb);
}

// ---------------------------------------------------------------------------
// Normalization + plain-English descriptions
// ---------------------------------------------------------------------------

const ABBREVIATIONS = [
  [/\bNOV\b/g, "notice of violation"],
  [/\bAPT\b/g, "apartment"],
  [/\bBLDG\b/g, "building"],
  [/\bW\/O\b/g, "without"],
  [/\bREQD\b/g, "required"],
  [/\bMAINT\b/g, "maintenance"],
  [/\bDEPT\b/g, "department"],
  [/\bINSP\b/g, "inspection"],
  [/\bCERT\b/g, "certificate"],
  [/\bOCC\b/g, "occupancy"],
];

/** Turn shouty agency text into a readable sentence. Keeps the meaning. */
export function plainEnglish(text) {
  let s = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!s) return "No description was provided by the agency.";
  // Sentence-case only when the text is (mostly) all caps, so proper names survive.
  const letters = s.replace(/[^A-Za-z]/g, "");
  const upper = letters.replace(/[^A-Z]/g, "").length;
  const shouty = letters.length > 0 && upper / letters.length > 0.8;
  if (shouty) s = s.toLowerCase();
  for (const [pattern, replacement] of ABBREVIATIONS) {
    s = s.replace(new RegExp(pattern.source, "gi"), replacement);
  }
  if (shouty) {
    s = s.replace(/(^\s*[a-z])|([.!?]\s+[a-z])/g, (m) => m.toUpperCase());
  }
  if (!/[.!?]$/.test(s)) s += ".";
  return s;
}

export function parseAgencyDate(value) {
  if (!value) return null;
  const s = String(value).trim();
  const compact = s.match(/^(\d{4})(\d{2})(\d{2})$/); // DOB/ECB: YYYYMMDD
  if (compact) {
    const [, y, m, d] = compact;
    if (y === "0000" || m === "00" || d === "00") return null;
    return `${y}-${m}-${d}`;
  }
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/); // HPD: ISO timestamp
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  return null;
}

export function formatDate(isoDate) {
  if (!isoDate) return "Date not listed";
  const [y, m, d] = isoDate.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
}

const HPD_CLASS = {
  C: { label: "Class C — immediately hazardous", points: 10 },
  B: { label: "Class B — hazardous", points: 5 },
  A: { label: "Class A — non-hazardous", points: 2 },
  I: { label: "Class I — informational", points: 1 },
};

export function normalizeHpd(row) {
  const cls = HPD_CLASS[String(row.class ?? "").toUpperCase()] ?? { label: `Class ${row.class ?? "unknown"}`, points: 2 };
  const date = parseAgencyDate(row.inspectiondate ?? row.novissueddate);
  const where = [row.apartment ? `Apartment ${row.apartment}` : null, row.story ? `Floor ${row.story}` : null]
    .filter(Boolean)
    .join(", ");
  return {
    source: "hpd",
    id: row.violationid ? `HPD #${row.violationid}` : "HPD violation",
    classLabel: cls.label,
    points: cls.points,
    date,
    status: plainEnglish(row.currentstatus ?? "Open").replace(/\.$/, ""),
    description: plainEnglish(row.novdescription),
    details: where || null,
  };
}

export function normalizeDob(row) {
  const category = String(row.violation_category ?? "");
  const hazardous = /HAZARDOUS/i.test(category);
  const workWithoutPermit = /WORK (W\/O|WITHOUT) PERMIT/i.test(category);
  const date = parseAgencyDate(row.issue_date);
  const type = plainEnglish(row.violation_type ?? row.violation_type_code ?? "DOB violation").replace(/\.$/, "");
  return {
    source: "dob",
    id: row.number ? `DOB #${row.number}` : row.violation_number ? `DOB #${row.violation_number}` : "DOB violation",
    classLabel: hazardous
      ? "Hazardous DOB violation"
      : workWithoutPermit
        ? "Work without a permit"
        : "Active DOB violation",
    points: hazardous ? 12 : workWithoutPermit ? 8 : 5,
    date,
    status: "Active",
    description: plainEnglish(row.description || type),
    details: type,
  };
}

const ECB_SEVERITY = [
  [/CLASS\s*-\s*1|HAZARDOUS/i, "Class 1 — immediately hazardous", 10],
  [/CLASS\s*-\s*2/i, "Class 2 — major", 6],
  [/CLASS\s*-\s*3|NON-HAZARDOUS/i, "Class 3 — lesser / non-hazardous", 3],
];

export function normalizeEcb(row) {
  const severity = String(row.severity ?? "");
  const match = ECB_SEVERITY.find(([pattern]) => pattern.test(severity));
  const date = parseAgencyDate(row.issue_date);
  const balance = Number(row.balance_due);
  const details = [
    row.hearing_status ? `Hearing: ${plainEnglish(row.hearing_status).replace(/\.$/, "")}` : null,
    Number.isFinite(balance) && balance > 0 ? `Balance due: $${balance.toLocaleString("en-US")}` : null,
    row.violation_type ? plainEnglish(row.violation_type).replace(/\.$/, "") : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    source: "ecb",
    id: row.ecb_violation_number ? `ECB #${row.ecb_violation_number}` : "ECB violation",
    classLabel: match ? match[1] : `Severity: ${severity || "unknown"}`,
    points: match ? match[2] : 4,
    date,
    status: "Active",
    description: plainEnglish(row.violation_description || row.section_law_description1),
    details: details || null,
  };
}

// ---------------------------------------------------------------------------
// Risk score + summary
// ---------------------------------------------------------------------------

/**
 * Risk score, 0–100. Each open violation adds points by severity
 * (see normalize* above); each source is capped so one agency's long
 * list cannot swamp the others: HPD max 40, DOB max 30, ECB max 30.
 */
export function riskScore({ hpd = [], dob = [], ecb = [] } = {}) {
  const capped = (rows, cap) => Math.min(cap, rows.reduce((sum, r) => sum + (r.points ?? 0), 0));
  const breakdown = {
    hpd: capped(hpd, 40),
    dob: capped(dob, 30),
    ecb: capped(ecb, 30),
  };
  const score = breakdown.hpd + breakdown.dob + breakdown.ecb;
  const band =
    score === 0 ? "None found" : score < 20 ? "Low" : score < 45 ? "Moderate" : score < 70 ? "High" : "Severe";
  return { score, band, breakdown };
}

export function summarize({ hpd = [], dob = [], ecb = [] } = {}) {
  const all = [...hpd, ...dob, ...ecb];
  const dated = all.filter((r) => r.date).sort((a, b) => a.date.localeCompare(b.date));
  return {
    counts: { hpd: hpd.length, dob: dob.length, ecb: ecb.length, total: all.length },
    oldest: dated[0] ?? null,
    risk: riskScore({ hpd, dob, ecb }),
  };
}

/** Fetch all three sources in parallel; one failing source does not sink the report. */
export async function fetchReport(building, opts = {}) {
  const jobs = [
    ["hpd", fetchHpdViolations],
    ["dob", fetchDobViolations],
    ["ecb", fetchEcbViolations],
  ];
  const settled = await Promise.allSettled(jobs.map(([, fn]) => fn(building, opts)));
  const report = { building, hpd: [], dob: [], ecb: [], errors: {}, generatedAt: new Date().toISOString() };
  settled.forEach((result, i) => {
    const key = jobs[i][0];
    if (result.status === "fulfilled") report[key] = result.value;
    else report.errors[key] = result.reason?.message ?? "This data source failed.";
  });
  report.summary = summarize(report);
  return report;
}

// ---------------------------------------------------------------------------
// PDF generation (dependency-free, uncompressed text PDF)
// ---------------------------------------------------------------------------

function wrapText(text, width = 92) {
  const lines = [];
  for (const paragraph of String(text).split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if ((line + " " + word).trim().length > width && line) {
        lines.push(line);
        line = word;
      } else {
        line = line ? `${line} ${word}` : word;
      }
    }
    lines.push(line);
  }
  return lines;
}

export function reportTextLines(report) {
  const { building, summary } = report;
  const lines = [
    "NYC Building Check — Open Violations Report",
    "",
    `Address: ${building.label}`,
    `BBL (borough-block-lot): ${building.bbl ?? "not available"}    BIN (building ID): ${building.bin ?? "not available"}`,
    `Generated: ${new Date(report.generatedAt).toLocaleString("en-US")}`,
    "",
    `Risk score: ${summary.risk.score} / 100 (${summary.risk.band})`,
    `Open violations: ${summary.counts.total} total — HPD ${summary.counts.hpd}, DOB ${summary.counts.dob}, ECB/OATH ${summary.counts.ecb}`,
    summary.oldest
      ? `Oldest open item: ${formatDate(summary.oldest.date)} (${summary.oldest.id}, ${summary.oldest.classLabel})`
      : "Oldest open item: none — no open violations found.",
    "",
    "Risk score: severity points per open violation, capped per source (HPD 40, DOB 30, ECB 30).",
    "It is a rough triage aid, not an official rating.",
  ];
  const sections = [
    ["hpd", "HPD violations (Housing Maintenance Code)"],
    ["dob", "DOB violations"],
    ["ecb", "ECB / OATH violations"],
  ];
  for (const [key, title] of sections) {
    lines.push("", `${title} — ${report[key].length} open`);
    if (report.errors?.[key]) lines.push(`  Could not load: ${report.errors[key]}`);
    if (report[key].length === 0 && !report.errors?.[key]) lines.push("  No open violations found.");
    for (const row of [...report[key]].sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""))) {
      lines.push(`  - ${formatDate(row.date)} | ${row.classLabel} | ${row.status} | ${row.id}`);
      lines.push(`    ${row.description}`);
      if (row.details) lines.push(`    ${row.details}`);
    }
  }
  lines.push(
    "",
    `Sources: NYC Open Data datasets ${DATASETS.hpd.id} (HPD), ${DATASETS.dob.id} (DOB), ${DATASETS.ecb.id} (ECB); address via NYC GeoSearch.`,
    "Open means: HPD violationstatus=Open; DOB category contains ACTIVE; ECB status=ACTIVE.",
    "Data can lag agency systems. Verify before relying on this report for a transaction or legal matter.",
  );
  return lines.flatMap((line) => wrapText(line));
}

function escapePdfText(text) {
  return String(text)
    .replace(/[^\x20-\x7E]/g, "-") // keep the built-in Helvetica encoding simple
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

/** Build a valid multi-page PDF as bytes. No external dependencies. */
export function generatePdf(report) {
  const lines = reportTextLines(report);
  const linesPerPage = 46;
  const pages = [];
  for (let i = 0; i < lines.length; i += linesPerPage) pages.push(lines.slice(i, i + linesPerPage));
  if (pages.length === 0) pages.push(["NYC Building Check"]);

  const objects = [];
  const addObject = (body) => {
    objects.push(body);
    return objects.length; // 1-based object number
  };
  const fontId = addObject("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const pageIds = [];
  for (const pageLines of pages) {
    const content = [
      "BT /F1 10 Tf 14 TL 48 744 Td",
      ...pageLines.map((line, i) => `${i === 0 ? "" : "T* "}(${escapePdfText(line)}) Tj`),
      "ET",
    ].join("\n");
    const contentId = addObject(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    pageIds.push({ contentId });
  }
  const pagesId = objects.length + pageIds.length + 1;
  const pageObjectIds = pageIds.map(({ contentId }) =>
    addObject(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`),
  );
  addObject(`<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageObjectIds.length} >>`);
  const catalogId = addObject(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}
