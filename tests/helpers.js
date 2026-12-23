// Test helpers: a fake runner environment and a fake fetch that records every request.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const API = "https://api.quillshield.test";
export const GITHUB_API = "https://api.github.test";
export const KEY = "qs_live_secret_value";
export const HEAD = "a".repeat(40);

/** A pull_request event from the repository itself (not a fork). */
export function pullEvent(overrides = {}) {
  return {
    action: "synchronize",
    number: 7,
    pull_request: {
      number: 7,
      changed_files: 2,
      head: { sha: HEAD, repo: { full_name: "acme/vault" } },
      base: { ref: "main", repo: { full_name: "acme/vault" } },
      ...overrides,
    },
  };
}

/**
 * @param {{ inputs?: Record<string, string | undefined>, event?: object, eventName?: string, actor?: string }} [options]
 */
export function setup({ inputs = {}, event, eventName = "pull_request", actor } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "quillshield-action-"));
  const eventPath = join(dir, "event.json");
  writeFileSync(eventPath, JSON.stringify(event ?? pullEvent()));
  const outputPath = join(dir, "output");
  const summaryPath = join(dir, "summary");
  writeFileSync(outputPath, "");
  writeFileSync(summaryPath, "");
  /** @type {Record<string, string>} */
  const env = {
    GITHUB_EVENT_NAME: eventName,
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_OUTPUT: outputPath,
    GITHUB_STEP_SUMMARY: summaryPath,
    GITHUB_API_URL: GITHUB_API,
    GITHUB_REPOSITORY: "acme/vault",
  };
  if (actor) env.GITHUB_ACTOR = actor;
  const defaults = {
    "api-url": API,
    "api-key": KEY,
    "project-id": "01PROJECT",
    "org-id": "",
    "fail-on": "",
    "fail-on-error": "false",
    "timeout-minutes": "80",
    "github-token": "ghs_token",
    "dashboard-url": "https://shield.quillaudits.com",
  };
  for (const [name, value] of Object.entries({ ...defaults, ...inputs })) {
    if (value !== undefined) env[`INPUT_${name.toUpperCase()}`] = value;
  }
  let stdout = "";
  return {
    env,
    write: (text) => {
      stdout += text;
    },
    stdout: () => stdout,
    summary: () => readFileSync(summaryPath, "utf8"),
    outputs: () => parseOutputs(readFileSync(outputPath, "utf8")),
  };
}

/** Parse the name<<delimiter blocks the action appends to GITHUB_OUTPUT. */
export function parseOutputs(text) {
  /** @type {Record<string, string>} */
  const outputs = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(/^([^<]+)<<(ghadelimiter_[0-9a-f-]+)$/);
    if (!match) continue;
    const value = [];
    for (i += 1; i < lines.length && lines[i] !== match[2]; i += 1) value.push(lines[i]);
    outputs[match[1]] = value.join("\n");
  }
  return outputs;
}

export function response(status, body, headers = {}) {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

/**
 * Routes are [RegExp matched against "METHOD url", handler]. A handler is a response spec
 * ({ status, body, headers }), a function returning one, or an array used one item per call
 * (the last item repeats).
 */
export function fakeFetch(routes) {
  const calls = [];
  const counters = new Map();
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const call = {
      method,
      url: String(url),
      headers: init.headers ?? {},
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    for (const [pattern, handler] of routes) {
      if (!pattern.test(`${method} ${url}`)) continue;
      let spec = handler;
      if (Array.isArray(handler)) {
        const n = counters.get(pattern) ?? 0;
        counters.set(pattern, n + 1);
        spec = handler[Math.min(n, handler.length - 1)];
      }
      if (typeof spec === "function") spec = spec(call);
      if (spec instanceof Error) throw spec;
      return response(spec.status ?? 200, spec.body, spec.headers);
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

/** A clock that moves only when the code sleeps, so timeouts run instantly. */
export function fakeClock(start = 1_700_000_000_000) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  };
}

/** GitHub's list of the pull request's changed files. */
export const FILES = /^GET https:\/\/api\.github\.test\/repos\/acme\/vault\/pulls\/7\/files/;
export const TRIGGER = /^POST https:\/\/api\.quillshield\.test\/v1\/ci\/scans\/trigger$/;
export const READ = /^GET https:\/\/api\.quillshield\.test\/v1\/audits\/01SCAN$/;

/** A changed-files answer with one Solidity file. */
export const SOLIDITY = { body: [{ filename: "src/Vault.sol" }, { filename: "README.md" }] };

export function scan(status, extra = {}) {
  return { id: "01SCAN", status, security_conclusion: null, fail_on_severity: "high", coverage_status: null, ...extra };
}
