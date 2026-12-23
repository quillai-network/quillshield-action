// @ts-check
// The job summary the action writes for each run.

const HEADLINES = {
  passed: "Passed",
  failed: "Failed",
  skipped: "Skipped",
  not_run: "Did not finish",
  misconfigured: "Setup problem",
};

/** @param {unknown} value */
function cell(value) {
  return String(value).replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

/** "high" becomes "High and above"; "critical" becomes "Critical only". */
export function thresholdLabel(severity) {
  if (!severity) return "the project threshold (high unless changed in QuillShield)";
  const name = severity.charAt(0).toUpperCase() + severity.slice(1);
  return severity === "critical" ? "Critical only" : `${name} and above`;
}

/**
 * @typedef {{ outcome: "passed" | "failed" | "skipped" | "not_run" | "misconfigured", status: string,
 *   message: string, scan?: import("./api.js").Scan, pullNumber?: number, headSha?: string,
 *   failOn?: string, dashboardUrl: string }} CheckResult
 */

/**
 * @param {CheckResult} result
 * @returns {string}
 */
export function renderSummary(result) {
  const lines = [`### QuillShield pull request check: ${HEADLINES[result.outcome]}`, "", cell(result.message), ""];
  /** @type {[string, string][]} */
  const rows = [];
  if (result.pullNumber) rows.push(["Pull request", `#${result.pullNumber}`]);
  if (result.headSha) rows.push(["Commit", `\`${result.headSha.slice(0, 12)}\``]);
  const scan = result.scan;
  if (scan?.id) {
    const link = `${result.dashboardUrl.replace(/\/+$/, "")}/audits/${encodeURIComponent(scan.id)}`;
    rows.push(["Check", `[${cell(scan.id)}](${link})`]);
  }
  rows.push(["Status", cell(result.status)]);
  if (scan?.security_conclusion) rows.push(["Security conclusion", cell(scan.security_conclusion)]);
  if (scan || result.failOn) rows.push(["Fails on", thresholdLabel(scan?.fail_on_severity || result.failOn || "")]);
  if (scan?.coverage_status) rows.push(["Coverage", cell(scan.coverage_status)]);
  if (rows.length) {
    lines.push("| | |", "|---|---|", ...rows.map(([name, value]) => `| ${name} | ${value} |`), "");
  }
  if (scan?.full_audit_recommended) {
    lines.push(`> ${cell(scan.full_audit_recommend_message || "QuillShield recommends a new full audit for this change.")}`, "");
  }
  return lines.join("\n");
}
