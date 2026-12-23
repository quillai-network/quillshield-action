// @ts-check
// QuillShield pull request check for GitHub Actions.
//
// The job fails only when the check completes and its security conclusion is not "passed"
// (a High or Critical finding at the default threshold), or when the action is set up wrong.
// Pull requests with no .sol changes are skipped without calling QuillShield.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ApiError, createQuillShieldClient, normalizeApiUrl, waitForScan } from "./api.js";
import { listChangedFiles, MAX_LISTED_FILES } from "./github.js";
import { renderSummary } from "./summary.js";
import { createIO, InputError, isSolidityPath, readBooleanInput, readInput, sleep as realSleep } from "./util.js";

export const SEVERITIES = ["critical", "high", "medium", "low"];
const PULL_REQUEST_EVENTS = new Set(["pull_request", "pull_request_target"]);
const DEFAULT_DASHBOARD_URL = "https://shield.quillaudits.com";
/** Answers that mean the action itself is set up wrong (key, org, role or project). */
const SETUP_STATUSES = new Set([401, 403, 404]);

/**
 * @typedef {import("./summary.js").CheckResult} CheckResult
 * @typedef {{ env: Record<string, string | undefined>, fetchImpl: typeof fetch,
 *   sleep: (ms: number) => Promise<void>, now: () => number,
 *   io: ReturnType<typeof createIO> }} Deps
 */

/** @param {Record<string, string | undefined>} env */
function readSettings(env) {
  const apiUrl = normalizeApiUrl(readInput(env, "api-url"));
  const projectId = readInput(env, "project-id");
  if (!projectId) throw new InputError("Input project-id is required. Copy it from the project's page in QuillShield.");
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(projectId)) throw new InputError(`Input project-id is not a QuillShield project id: "${projectId}".`);
  const failOn = readInput(env, "fail-on").toLowerCase();
  if (failOn && !SEVERITIES.includes(failOn)) {
    throw new InputError(`Input fail-on must be one of ${SEVERITIES.join(", ")}, or empty for the project threshold. Got "${failOn}".`);
  }
  const timeoutText = readInput(env, "timeout-minutes") || "80";
  const timeoutMinutes = Number(timeoutText);
  if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 360) {
    throw new InputError(`Input timeout-minutes must be a whole number from 1 to 360, not "${timeoutText}".`);
  }
  const dashboardUrl = readInput(env, "dashboard-url") || DEFAULT_DASHBOARD_URL;
  if (!/^https:\/\/[^\s/?#]+(\/[^\s?#]*)?$/.test(dashboardUrl)) {
    throw new InputError("Input dashboard-url must be an https:// address.");
  }
  return {
    apiUrl,
    apiKey: readInput(env, "api-key"),
    orgId: readInput(env, "org-id"),
    projectId,
    failOn,
    timeoutMs: timeoutMinutes * 60_000,
    githubToken: readInput(env, "github-token"),
    dashboardUrl,
    failOnError: readBooleanInput(env, "fail-on-error", false),
  };
}

/** @param {Record<string, string | undefined>} env */
function readEvent(env) {
  const path = env.GITHUB_EVENT_PATH;
  if (!path) throw new InputError("GITHUB_EVENT_PATH is not set. Run this action from a GitHub Actions workflow.");
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new InputError(`Could not read the workflow event at ${path}.`);
  }
}

/**
 * Decide whether the pull request changes Solidity. If GitHub can't list the files, or the
 * list would be cut off, the check runs anyway, because skipping by mistake is worse.
 * @param {Deps} deps
 * @param {{ githubToken: string, repository: string, pullNumber: number, changedFiles: number | undefined }} pr
 */
async function changesSolidity(deps, pr) {
  if (typeof pr.changedFiles === "number" && pr.changedFiles > MAX_LISTED_FILES) {
    deps.io.info(`This pull request changes ${pr.changedFiles} files, more than GitHub lists, so the check runs.`);
    return true;
  }
  if (!pr.githubToken || !pr.repository) {
    deps.io.warning("No github-token, so changed files could not be listed. The check runs anyway.");
    return true;
  }
  try {
    const paths = await listChangedFiles({
      apiUrl: deps.env.GITHUB_API_URL || "https://api.github.com",
      token: pr.githubToken,
      repository: pr.repository,
      pullNumber: pr.pullNumber,
      fetchImpl: deps.fetchImpl,
    });
    return paths.some(isSolidityPath);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const hint = /HTTP 40[34]/.test(reason) ? ' Give the workflow "pull-requests: read" permission.' : "";
    deps.io.warning(`${reason}.${hint} The check runs anyway.`);
    return true;
  }
}

/**
 * End a message from the API with a full stop, so the sentence after it reads as its own.
 * @param {string} text
 */
function sentence(text) {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * @param {ApiError} error
 * @param {{ pullNumber: number, headSha: string, failOn: string, dashboardUrl: string }} context
 * @returns {CheckResult}
 */
function apiFailure(error, context) {
  if (SETUP_STATUSES.has(error.status)) {
    const hint = error.status === 404
      ? "Check project-id."
      : "Check api-key and org-id. The key must belong to the project's organization, and the person who created it must still be an owner or admin there.";
    return { outcome: "misconfigured", status: "not_started", message: `QuillShield answered ${error.status}: ${sentence(error.message)} ${hint}`, ...context };
  }
  const where = error.status ? `QuillShield answered ${error.status}` : "The QuillShield API could not be reached";
  return { outcome: "not_run", status: "not_started", message: `${where}: ${sentence(error.message)}`, ...context };
}

/**
 * Run the check and describe what happened. Never throws for API or scan outcomes.
 * @param {Deps} deps
 * @returns {Promise<CheckResult & { failOnError: boolean }>}
 */
async function check(deps) {
  const { env, io } = deps;
  const settings = readSettings(env);
  const base = { dashboardUrl: settings.dashboardUrl, failOn: settings.failOn, failOnError: settings.failOnError };
  const eventName = env.GITHUB_EVENT_NAME || "";
  if (!PULL_REQUEST_EVENTS.has(eventName)) {
    return {
      ...base,
      outcome: "skipped",
      status: "skipped",
      message: `QuillShield checks pull requests. This run was started by a ${eventName || "non-pull-request"} event, so there was nothing to check.`,
    };
  }

  const event = readEvent(env);
  const pull = event.pull_request;
  const pullNumber = Number(pull?.number);
  const headSha = typeof pull?.head?.sha === "string" ? pull.head.sha : "";
  if (!Number.isInteger(pullNumber) || pullNumber < 1 || !headSha) {
    throw new InputError("The workflow event has no pull request number or head commit.");
  }
  const context = { ...base, pullNumber, headSha };
  const repository = pull?.base?.repo?.full_name || env.GITHUB_REPOSITORY || "";
  const fromFork = Boolean(pull?.head?.repo?.full_name && pull?.base?.repo?.full_name && pull.head.repo.full_name !== pull.base.repo.full_name);

  if (!settings.apiKey && fromFork) {
    return {
      ...context,
      outcome: "skipped",
      status: "skipped",
      message: "GitHub does not give repository secrets to workflows from forks, so this pull request was skipped. The QuillShield GitHub App can check pull requests from forks.",
    };
  }
  io.mask(settings.apiKey);

  const solidity = await changesSolidity(deps, {
    githubToken: settings.githubToken,
    repository,
    pullNumber,
    changedFiles: typeof pull?.changed_files === "number" ? pull.changed_files : undefined,
  });
  if (!solidity) {
    return {
      ...context,
      outcome: "skipped",
      status: "skipped",
      message: "This pull request changes no .sol files, so QuillShield was not called and nothing was charged.",
    };
  }

  if (!settings.apiKey) {
    if (env.GITHUB_ACTOR === "dependabot[bot]") {
      return {
        ...context,
        outcome: "skipped",
        status: "skipped",
        message: "Workflows started by Dependabot only get Dependabot secrets, so this pull request was skipped. Add the key as a Dependabot secret too to check these.",
      };
    }
    throw new InputError("Input api-key is required. Store the key as a repository secret, such as QUILLAUDITS_API_KEY, and pass it in.");
  }

  const client = createQuillShieldClient({
    apiUrl: settings.apiUrl,
    apiKey: settings.apiKey,
    orgId: settings.orgId,
    fetchImpl: deps.fetchImpl,
    sleep: deps.sleep,
  });

  let scan;
  try {
    scan = await client.triggerScan({
      project_id: settings.projectId,
      pull_request_number: pullNumber,
      head_sha: headSha,
      ...(settings.failOn ? { fail_on: settings.failOn } : {}),
    });
  } catch (error) {
    if (error instanceof ApiError) return apiFailure(error, context);
    throw error;
  }
  io.info(`QuillShield check ${scan.id} for pull request #${pullNumber} is ${scan.status}.`);

  let waited;
  try {
    let lastPhase = "";
    waited = await waitForScan(client, scan, {
      timeoutMs: settings.timeoutMs,
      now: deps.now,
      sleep: deps.sleep,
      onProgress: (current) => {
        const phase = current.progress?.phase ? `${current.status}, ${current.progress.phase}` : current.status;
        if (phase !== lastPhase) io.info(`Check ${current.id}: ${phase}`);
        lastPhase = phase;
      },
    });
  } catch (error) {
    if (error instanceof ApiError) return { ...apiFailure(error, context), scan };
    throw error;
  }

  const current = waited.scan;
  if (waited.timedOut) {
    return {
      ...context,
      scan: current,
      outcome: "not_run",
      status: "timed_out",
      message: `The check was still ${current.status} after ${settings.timeoutMs / 60_000} minutes. It keeps running in QuillShield, and its result shows in the dashboard.`,
    };
  }
  if (current.status !== "completed") {
    return {
      ...context,
      scan: current,
      outcome: "not_run",
      status: current.status,
      message: `The check ended as ${current.status} without a security conclusion${current.error ? `: ${sentence(current.error)}` : "."}`,
    };
  }
  if (current.security_conclusion === "passed") {
    return { ...context, scan: current, outcome: "passed", status: "completed", message: "No finding at or above the threshold." };
  }
  const conclusion = current.security_conclusion || "missing";
  const why = conclusion === "failed"
    ? "QuillShield found at least one finding at or above the threshold."
    : `The check completed with the security conclusion "${conclusion}", which is not passed.`;
  return { ...context, scan: current, outcome: "failed", status: "completed", message: `${why} Open the check in QuillShield for the findings.` };
}

/**
 * Run the action. Returns the process exit code.
 * @param {{ env?: Record<string, string | undefined>, fetchImpl?: typeof fetch,
 *   sleep?: (ms: number) => Promise<void>, now?: () => number, write?: (text: string) => void }} [options]
 */
export async function run({
  env = process.env,
  fetchImpl = globalThis.fetch,
  sleep = realSleep,
  now = Date.now,
  write = (text) => process.stdout.write(text),
} = {}) {
  const io = createIO({ env, write });
  /** @type {CheckResult & { failOnError?: boolean }} */
  let result;
  try {
    result = await check({ env, fetchImpl, sleep, now, io });
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    result = {
      outcome: "misconfigured",
      status: "not_started",
      message: error.message,
      dashboardUrl: readInput(env, "dashboard-url") || DEFAULT_DASHBOARD_URL,
    };
  }

  io.setOutput("skipped", String(result.outcome === "skipped"));
  io.setOutput("scan-id", result.scan?.id ?? "");
  io.setOutput("status", result.status);
  io.setOutput("conclusion", result.scan?.security_conclusion ?? "");
  io.appendSummary(renderSummary(result));

  switch (result.outcome) {
    case "passed":
      io.notice(result.message, "QuillShield check passed");
      return 0;
    case "skipped":
      io.notice(result.message, "QuillShield check skipped");
      return 0;
    case "failed":
      io.error(result.message, "QuillShield check failed");
      return 1;
    case "misconfigured":
      io.error(result.message, "QuillShield action setup");
      return 1;
    default:
      if (result.failOnError) {
        io.error(`${result.message} The job fails because fail-on-error is true.`, "QuillShield check did not finish");
        return 1;
      }
      io.warning(`${result.message} The job does not fail for this; set fail-on-error: true to change that.`, "QuillShield check did not finish");
      return 0;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stdout.write(`::error title=QuillShield action::${String(error?.stack || error).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}\n`);
      process.exitCode = 1;
    },
  );
}
