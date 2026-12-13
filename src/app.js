import { lookupAddress, fetchReport, generatePdf, formatDate, DATASETS } from "./lib.js";

const form = document.querySelector("#search-form");
const input = document.querySelector("#address");
const button = document.querySelector("#search-button");
const statusEl = document.querySelector("#status");
const candidatesEl = document.querySelector("#candidates");
const resultsEl = document.querySelector("#results");

let currentReport = null;

function esc(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.className = isError ? "status error" : "status";
}

function setBusy(busy) {
  button.disabled = busy;
  button.textContent = busy ? "Checking…" : "Check building";
}

async function runSearch(address) {
  candidatesEl.innerHTML = "";
  resultsEl.hidden = true;
  currentReport = null;
  setBusy(true);
  setStatus("Looking up the address…");
  try {
    const candidates = await lookupAddress(address);
    const distinctLots = new Set(candidates.map((c) => c.bbl ?? c.bin));
    if (candidates.length > 1 && distinctLots.size > 1) {
      setStatus("That address matches more than one building. Which one did you mean?");
      candidatesEl.innerHTML = `<ul class="candidate-list">${candidates
        .map(
          (c, i) =>
            `<li><button type="button" data-index="${i}">${esc(c.label)}${c.borough ? ` — ${esc(c.borough)}` : ""} (BBL ${esc(c.bbl ?? "n/a")}, BIN ${esc(c.bin ?? "n/a")})</button></li>`,
        )
        .join("")}</ul>`;
      candidatesEl.querySelectorAll("button").forEach((btn) => {
        btn.addEventListener("click", () => loadReport(candidates[Number(btn.dataset.index)]));
      });
      setBusy(false);
      return;
    }
    await loadReport(candidates[0]);
  } catch (err) {
    setStatus(err.message ?? "Something went wrong. Please try again.", true);
    setBusy(false);
  }
}

async function loadReport(building) {
  candidatesEl.innerHTML = "";
  setBusy(true);
  setStatus(`Found ${building.label}. Pulling open violations from HPD, DOB and ECB/OATH…`);
  try {
    currentReport = await fetchReport(building);
    render(currentReport);
    const failed = Object.keys(currentReport.errors);
    setStatus(
      failed.length
        ? `Done, but ${failed.map((k) => k.toUpperCase()).join(", ")} could not be loaded — see the notes below. You can retry.`
        : "Done. Results are live from NYC Open Data.",
      failed.length > 0,
    );
  } catch (err) {
    setStatus(err.message ?? "Something went wrong. Please try again.", true);
  } finally {
    setBusy(false);
  }
}

function sourceSection(key, title, rows, error) {
  const dataset = DATASETS[key];
  let body;
  if (error) {
    body = `<p class="source-error">Could not load this list: ${esc(error)}</p>`;
  } else if (rows.length === 0) {
    body = `<p class="empty">No open violations found in this dataset. 🎉</p>`;
  } else {
    const sorted = [...rows].sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
    body = `<table>
      <thead><tr><th>Date</th><th>Class / severity</th><th>Status</th><th>Description</th></tr></thead>
      <tbody>${sorted
        .map(
          (r) => `<tr>
            <td>${esc(formatDate(r.date))}</td>
            <td>${esc(r.classLabel)}<div class="details">${esc(r.id)}</div></td>
            <td>${esc(r.status)}</td>
            <td>${esc(r.description)}${r.details ? `<div class="details">${esc(r.details)}</div>` : ""}</td>
          </tr>`,
        )
        .join("")}</tbody></table>`;
  }
  return `<section class="source">
    <h2>${esc(title)} — ${rows.length} open</h2>
    <p class="details">Source: <a href="${dataset.url}">${esc(dataset.name)} (${dataset.id})</a></p>
    ${body}
  </section>`;
}

function render(report) {
  const { building, summary } = report;
  const riskClass = summary.risk.score >= 70 ? "severe" : summary.risk.score >= 45 ? "high" : "";
  resultsEl.innerHTML = `
    <h2>${esc(building.label)}</h2>
    <p class="building-line">BBL (borough-block-lot): ${esc(building.bbl ?? "not available")} ·
       BIN (building ID): ${esc(building.bin ?? "not available")}${building.borough ? ` · ${esc(building.borough)}` : ""}</p>

    <div class="summary">
      <div class="card">
        <div class="big">${summary.risk.score}<span class="label"> / 100</span></div>
        <div class="label">Risk score — ${esc(summary.risk.band)}</div>
        <div class="meter"><div class="${riskClass}" style="width:${summary.risk.score}%"></div></div>
        <div class="details">HPD ${summary.risk.breakdown.hpd}/40 · DOB ${summary.risk.breakdown.dob}/30 · ECB ${summary.risk.breakdown.ecb}/30</div>
      </div>
      <div class="card"><div class="big">${summary.counts.total}</div><div class="label">Open violations, all sources</div></div>
      <div class="card"><div class="big">${summary.counts.hpd}</div><div class="label">HPD open</div></div>
      <div class="card"><div class="big">${summary.counts.dob}</div><div class="label">DOB open (active)</div></div>
      <div class="card"><div class="big">${summary.counts.ecb}</div><div class="label">ECB/OATH open (active)</div></div>
      <div class="card">
        <div class="big" style="font-size:1.15rem">${summary.oldest ? esc(formatDate(summary.oldest.date)) : "—"}</div>
        <div class="label">Oldest open item${summary.oldest ? ` (${esc(summary.oldest.id)})` : ""}</div>
      </div>
    </div>

    <p class="details">
      How the risk score works: every open violation adds points by severity
      (HPD Class C 10 / B 5 / A 2 / I 1; DOB hazardous 12, work without a permit 8, other active 5;
      ECB Class 1 10, Class 2 6, Class 3 3). Each source is capped (HPD 40, DOB 30, ECB 30)
      so one long list cannot swamp the others. Bands: 0 none, 1–19 low, 20–44 moderate, 45–69 high, 70+ severe.
      It is a rough triage aid, not an official rating.
    </p>

    <div class="actions">
      <button type="button" id="download-pdf">Download PDF</button>
      <button type="button" id="retry">Refresh data</button>
    </div>

    ${sourceSection("hpd", "HPD violations", report.hpd, report.errors.hpd)}
    ${sourceSection("dob", "DOB violations", report.dob, report.errors.dob)}
    ${sourceSection("ecb", "ECB / OATH violations", report.ecb, report.errors.ecb)}
  `;
  resultsEl.hidden = false;
  document.querySelector("#download-pdf").addEventListener("click", downloadPdf);
  document.querySelector("#retry").addEventListener("click", () => loadReport(building));
}

function downloadPdf() {
  if (!currentReport) return;
  const bytes = generatePdf(currentReport);
  const blob = new Blob([bytes], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const slug = currentReport.building.label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  a.href = url;
  a.download = `nyc-building-check-${slug || "report"}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  runSearch(input.value);
});

document.querySelectorAll(".example").forEach((btn) => {
  btn.addEventListener("click", () => {
    input.value = btn.dataset.address;
    runSearch(btn.dataset.address);
  });
});

// Deep link: ?address=350+5th+Avenue,+Manhattan
const preset = new URLSearchParams(location.search).get("address");
if (preset) {
  input.value = preset;
  runSearch(preset);
}
