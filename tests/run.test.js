import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { run } from "../src/run.js";
import { API, FILES, HEAD, KEY, READ, SOLIDITY, TRIGGER, fakeClock, fakeFetch, pullEvent, scan, setup } from "./helpers.js";

/** Run the action against routes; returns the exit code and what it wrote. */
async function runWith(routes, options = {}) {
  const harness = setup(options);
  const fetchImpl = fakeFetch(routes);
  const clock = fakeClock();
  const code = await run({ env: harness.env, fetchImpl, sleep: clock.sleep, now: clock.now, write: harness.write });
  return { code, fetchImpl, ...harness };
}

describe("inputs", () => {
  it("fails before any request when api-url is missing, with no default", async () => {
    const r = await runWith([], { inputs: { "api-url": "" } });
    assert.equal(r.code, 1);
    assert.equal(r.fetchImpl.calls.length, 0);
    assert.match(r.stdout(), /::error title=QuillShield action setup::Input api-url is required/);
    assert.match(r.summary(), /Setup problem/);
    assert.equal(r.outputs().status, "not_started");
  });

  it("rejects an api-url that is not https", async () => {
    const r = await runWith([], { inputs: { "api-url": "http://api.quillshield.test" } });
    assert.equal(r.code, 1);
    assert.match(r.stdout(), /api-url must start with https/);
  });

  it("accepts an api-url that ends in /v1/", async () => {
    const r = await runWith([[FILES, SOLIDITY], [TRIGGER, { status: 201, body: scan("completed", { security_conclusion: "passed" }) }]], {
      inputs: { "api-url": `${API}/v1/` },
    });
    assert.equal(r.code, 0);
    assert.equal(r.fetchImpl.calls[1].url, `${API}/v1/ci/scans/trigger`);
  });

  it("rejects an unknown fail-on value", async () => {
    const r = await runWith([], { inputs: { "fail-on": "severe" } });
    assert.equal(r.code, 1);
    assert.match(r.stdout(), /fail-on must be one of critical, high, medium, low/);
  });

  it("requires project-id", async () => {
    const r = await runWith([], { inputs: { "project-id": "" } });
    assert.equal(r.code, 1);
    assert.match(r.stdout(), /project-id is required/);
  });

  it("hides the API key in the log", async () => {
    const r = await runWith([[FILES, SOLIDITY], [TRIGGER, { status: 201, body: scan("completed", { security_conclusion: "passed" }) }]]);
    const out = r.stdout();
    assert.match(out, new RegExp(`::add-mask::${KEY}`));
    assert.equal(out.split(KEY).length - 1, 1, "the key appears only in the mask command");
  });
});

describe("which pull requests are checked", () => {
  it("skips events that are not pull requests", async () => {
    const r = await runWith([], { eventName: "push" });
    assert.equal(r.code, 0);
    assert.equal(r.fetchImpl.calls.length, 0);
    assert.equal(r.outputs().skipped, "true");
    assert.match(r.summary(), /Skipped/);
  });

  it("skips a pull request with no .sol changes without calling QuillShield", async () => {
    const r = await runWith([[FILES, { body: [{ filename: "README.md" }, { filename: "test/Vault.t.js" }] }]]);
    assert.equal(r.code, 0);
    assert.equal(r.fetchImpl.calls.length, 1, "only GitHub was asked");
    assert.equal(r.outputs().skipped, "true");
    assert.equal(r.outputs()["scan-id"], "");
    assert.match(r.summary(), /changes no \.sol files/);
  });

  it("counts a .sol file that was renamed away", async () => {
    const r = await runWith([
      [FILES, { body: [{ filename: "contracts/Vault.txt", previous_filename: "contracts/Vault.sol" }] }],
      [TRIGGER, { status: 201, body: scan("completed", { security_conclusion: "passed" }) }],
    ]);
    assert.equal(r.code, 0);
    assert.equal(r.fetchImpl.calls.length, 2);
  });

  it("reads every page of changed files", async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({ filename: `docs/${i}.md` }));
    const r = await runWith([
      [FILES, [{ body: page }, { body: [{ filename: "src/Token.SOL" }] }]],
      [TRIGGER, { status: 201, body: scan("completed", { security_conclusion: "passed" }) }],
    ]);
    assert.equal(r.code, 0);
    assert.match(r.fetchImpl.calls[1].url, /page=2/);
    assert.equal(r.fetchImpl.calls[2].url, `${API}/v1/ci/scans/trigger`);
  });

  it("runs the check when GitHub can't list the files", async () => {
    const r = await runWith([[FILES, { status: 403, body: { message: "Resource not accessible by integration" } }], [TRIGGER, { status: 201, body: scan("completed", { security_conclusion: "passed" }) }]]);
    assert.equal(r.code, 0);
    assert.match(r.stdout(), /::warning::GitHub answered HTTP 403/);
    assert.equal(r.fetchImpl.calls.at(-1).url, `${API}/v1/ci/scans/trigger`);
  });

  it("runs the check without listing when the pull request has more files than GitHub lists", async () => {
    const r = await runWith([[TRIGGER, { status: 201, body: scan("completed", { security_conclusion: "passed" }) }]], {
      event: pullEvent({ changed_files: 3001 }),
    });
    assert.equal(r.code, 0);
    assert.equal(r.fetchImpl.calls.length, 1);
  });

  it("skips a pull request from a fork when the secret is missing", async () => {
    const r = await runWith([], {
      inputs: { "api-key": "" },
      event: pullEvent({ head: { sha: HEAD, repo: { full_name: "someone/vault" } } }),
    });
    assert.equal(r.code, 0);
    assert.equal(r.fetchImpl.calls.length, 0);
    assert.match(r.summary(), /forks/);
  });

  it("skips a Dependabot pull request when the secret is missing", async () => {
    const r = await runWith([[FILES, SOLIDITY]], { inputs: { "api-key": "" }, actor: "dependabot[bot]" });
    assert.equal(r.code, 0);
    assert.match(r.summary(), /Dependabot/);
  });

  it("fails a pull request from the repository itself when the key is missing", async () => {
    const r = await runWith([[FILES, SOLIDITY]], { inputs: { "api-key": "" } });
    assert.equal(r.code, 1);
    assert.match(r.stdout(), /api-key is required/);
  });
});

describe("starting the check", () => {
  it("sends the pull request number, head and client header, and lets the project threshold apply", async () => {
    const r = await runWith([[FILES, SOLIDITY], [TRIGGER, { status: 201, body: scan("completed", { security_conclusion: "passed" }) }]]);
    const trigger = r.fetchImpl.calls[1];
    assert.equal(trigger.method, "POST");
    assert.deepEqual(trigger.body, { project_id: "01PROJECT", pull_request_number: 7, head_sha: HEAD });
    assert.equal(trigger.headers.Authorization, `Bearer ${KEY}`);
    assert.equal(trigger.headers["X-QuillShield-Client"], "ci");
    assert.equal(trigger.headers["X-Org-Id"], undefined);
  });

  it("passes fail-on and org-id when set", async () => {
    const r = await runWith([[FILES, SOLIDITY], [TRIGGER, { status: 201, body: scan("completed", { security_conclusion: "passed", fail_on_severity: "critical" }) }]], {
      inputs: { "fail-on": "Critical", "org-id": "01ORG" },
    });
    const trigger = r.fetchImpl.calls[1];
    assert.equal(trigger.body.fail_on, "critical");
    assert.equal(trigger.headers["X-Org-Id"], "01ORG");
    assert.match(r.summary(), /Critical only/);
  });
});

describe("when the job fails", () => {
  it("passes when the check completes as passed", async () => {
    const r = await runWith([
      [FILES, SOLIDITY],
      [TRIGGER, { status: 201, body: scan("queued") }],
      [READ, [{ body: scan("running", { progress: { phase: "analyzing", pct: 40 } }) }, { body: scan("completed", { security_conclusion: "passed", coverage_status: "complete" }) }]],
    ]);
    assert.equal(r.code, 0);
    assert.deepEqual(r.outputs(), { skipped: "false", "scan-id": "01SCAN", status: "completed", conclusion: "passed" });
    assert.match(r.summary(), /### QuillShield pull request check: Passed/);
    assert.match(r.summary(), /\[01SCAN\]\(https:\/\/shield\.quillaudits\.com\/audits\/01SCAN\)/);
    assert.match(r.summary(), /High and above/);
    assert.match(r.stdout(), /Check 01SCAN: running, analyzing/);
  });

  it("fails when the check completes with a finding at or above the threshold", async () => {
    const r = await runWith([[FILES, SOLIDITY], [TRIGGER, { status: 201, body: scan("completed", { security_conclusion: "failed" }) }]]);
    assert.equal(r.code, 1);
    assert.equal(r.outputs().conclusion, "failed");
    assert.match(r.stdout(), /::error title=QuillShield check failed::QuillShield found at least one finding/);
  });

  for (const conclusion of ["neutral", "degraded"]) {
    it(`fails when the check completes as ${conclusion}, because that is not passed`, async () => {
      const r = await runWith([[FILES, SOLIDITY], [TRIGGER, { status: 201, body: scan("completed", { security_conclusion: conclusion }) }]]);
      assert.equal(r.code, 1);
      assert.match(r.summary(), new RegExp(`"${conclusion}", which is not passed`));
    });
  }

  for (const status of ["failed", "cancelled"]) {
    it(`does not fail when the check ends ${status} in QuillShield`, async () => {
      const r = await runWith([[FILES, SOLIDITY], [TRIGGER, { status: 201, body: scan(status) }]]);
      assert.equal(r.code, 0);
      assert.equal(r.outputs().status, status);
      assert.match(r.stdout(), /::warning title=QuillShield check did not finish::/);
    });
  }

  it("fails a check that ended failed when fail-on-error is true", async () => {
    const r = await runWith([[FILES, SOLIDITY], [TRIGGER, { status: 201, body: scan("failed") }]], { inputs: { "fail-on-error": "true" } });
    assert.equal(r.code, 1);
  });

  it("does not fail when the check is still running at the timeout", async () => {
    const r = await runWith([[FILES, SOLIDITY], [TRIGGER, { status: 201, body: scan("queued") }], [READ, { body: scan("running") }]], {
      inputs: { "timeout-minutes": "1" },
    });
    assert.equal(r.code, 0);
    assert.equal(r.outputs().status, "timed_out");
    assert.match(r.summary(), /still running after 1 minutes/);
  });

  it("fails as a setup problem when the API rejects the key", async () => {
    const r = await runWith([[FILES, SOLIDITY], [TRIGGER, { status: 401, body: { error: { code: "unauthorized", message: "Invalid API key" } } }]]);
    assert.equal(r.code, 1);
    assert.match(r.stdout(), /QuillShield answered 401: Invalid API key\. Check api-key and org-id/);
  });

  it("fails as a setup problem when the project is not found", async () => {
    const r = await runWith([[FILES, SOLIDITY], [TRIGGER, { status: 404, body: { error: { code: "not_found", message: "Project not found" } } }]]);
    assert.equal(r.code, 1);
    assert.match(r.stdout(), /Project not found\. Check project-id\./);
  });

  it("does not fail when the target branch has no full audit yet", async () => {
    const r = await runWith([[FILES, SOLIDITY], [TRIGGER, { status: 409, body: { error: { code: "conflict", message: "Complete a Full Audit on main before running CI scans." } } }]]);
    assert.equal(r.code, 0);
    assert.equal(r.outputs().status, "not_started");
    assert.match(r.summary(), /Complete a Full Audit on main/);
  });

  it("does not fail when the wallet can't cover a paid check", async () => {
    const r = await runWith([[FILES, SOLIDITY], [TRIGGER, { status: 402, body: { error: { code: "payment_required", message: "Top up to run this check." } } }]]);
    assert.equal(r.code, 0);
    assert.match(r.stdout(), /QuillShield answered 402: Top up to run this check\./);
  });

  it("retries while the API is briefly unavailable", async () => {
    const r = await runWith([[FILES, SOLIDITY], [TRIGGER, [{ status: 503 }, { status: 503 }, { status: 201, body: scan("completed", { security_conclusion: "passed" }) }]]]);
    assert.equal(r.code, 0);
    assert.equal(r.fetchImpl.calls.filter((c) => c.method === "POST").length, 3);
  });

  it("does not fail when the API stays unreachable", async () => {
    const r = await runWith([[FILES, SOLIDITY], [TRIGGER, new TypeError("fetch failed")]]);
    assert.equal(r.code, 0);
    assert.match(r.stdout(), /The QuillShield API could not be reached/);
    assert.equal(r.fetchImpl.calls.filter((c) => c.method === "POST").length, 6);
  });

  it("shows the full audit recommendation", async () => {
    const r = await runWith([[FILES, SOLIDITY], [TRIGGER, { status: 201, body: scan("completed", { security_conclusion: "passed", full_audit_recommended: true, full_audit_recommend_message: "This change adds 300 lines of Solidity." }) }]]);
    assert.match(r.summary(), /> This change adds 300 lines of Solidity\./);
  });
});
