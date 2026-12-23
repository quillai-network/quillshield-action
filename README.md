# QuillShield pull request check

QuillShield is an AI security auditor for smart contracts. It runs a full audit of a Solidity codebase, builds a security graph and tests its findings with proofs of concept, then checks every pull request against that graph.

This action starts the pull request check from a GitHub Actions workflow, waits for it, and fails the job on a High or Critical finding, or at the threshold you set. It has no dependencies and no build step, runs on the GitHub-hosted Node 24 runtime, and doesn't check out or run your code.

## Before you start

1. A QuillShield account. [Sign up free](https://shield.quillaudits.com/register?ref=github-action). New accounts get $50 in credit, good for up to half of an order.
2. A QuillShield project for the repository, which needs to be a Solidity project built with Foundry or Hardhat, with a completed full audit on its CI base branch. The CI/CD page in QuillShield shows that branch, and you can change it there under Setup & automation. Each check compares the pull request with that audit.
3. QuillShield must be able to read the repository, through the QuillShield GitHub App or the connected GitHub account of the person who created the key.
4. An API key. An owner or admin of the organization creates it at https://shield.quillaudits.com/settings?tab=keys, after signing in. Save it as the repository secret `QUILLAUDITS_API_KEY`.
5. The project id, from the project's page in QuillShield.

## Workflow

This runs the QuillShield check alone. To run it with your Foundry tests and Slither, copy the workflow in the next section.

```yaml
name: QuillShield
on:
  pull_request:
    branches: [main] # the project's CI base branch
    types: [opened, synchronize, reopened, ready_for_review]

permissions:
  contents: read
  pull-requests: read

concurrency:
  group: quillshield-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 90
    steps:
      - uses: quillai-network/quillshield-action@v1
        with:
          api-url: https://api-production-7027.up.railway.app
          api-key: ${{ secrets.QUILLAUDITS_API_KEY }}
          project-id: YOUR_PROJECT_ID
```

## How to add smart contract security checks to CI on GitHub

Run three jobs on every pull request: your Foundry tests, Slither and QuillShield. Each one looks for something the others don't.

| Job | What it checks | What it needs |
|---|---|---|
| `foundry` | The rules your team wrote as tests, fuzz and invariant tests included | A Foundry project |
| `slither` | Known bug patterns, such as reentrancy and unchecked transfers. Slither is free and open source | Nothing else |
| `quillshield` | The change against the whole protocol, not the diff alone, using the security graph from your last full audit | The account, project and key from "Before you start" |

Save this as `.github/workflows/contract-security.yml`:

```yaml
name: Contract security
on:
  pull_request:
    branches: [main] # the project's CI base branch
    types: [opened, synchronize, reopened, ready_for_review]

permissions:
  contents: read
  pull-requests: read

concurrency:
  group: contract-security-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  foundry:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          submodules: recursive
      - uses: foundry-rs/foundry-toolchain@v1
      - run: forge build
      - run: forge test -vvv

  slither:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          submodules: recursive
      - uses: crytic/slither-action@v0.4.2
        with:
          fail-on: high

  quillshield:
    runs-on: ubuntu-latest
    timeout-minutes: 90
    steps:
      - uses: quillai-network/quillshield-action@v1
        with:
          api-url: https://api-production-7027.up.railway.app
          api-key: ${{ secrets.QUILLAUDITS_API_KEY }}
          project-id: YOUR_PROJECT_ID
```

Two settings finish it:

1. If the code has never been through Slither, start with `fail-on: none`, work through what it reports, then set it to `high`.
2. A failing job doesn't stop a merge until GitHub requires it. In the repository, open Settings, then Branches or Rulesets, add a rule for the base branch, require status checks to pass, and choose `foundry`, `slither` and `quillshield`. GitHub offers this on public repositories and, for private ones, on its Pro, Team and Enterprise plans.

## Inputs

| Input | Required | Default | What it does |
|---|---|---|---|
| `api-url` | yes | none | The QuillShield API. Use `https://api-production-7027.up.railway.app`. |
| `api-key` | yes | none | Your `qs_live_` key, from a secret. |
| `project-id` | yes | none | The QuillShield project for this repository. |
| `org-id` | no | empty | The organization id. The key already belongs to one organization. |
| `fail-on` | no | empty | `critical`, `high`, `medium` or `low`. Empty uses the project's threshold in QuillShield, which is `high` unless changed. |
| `fail-on-error` | no | `false` | Fail the job when QuillShield could not finish the check. |
| `timeout-minutes` | no | `80` | How long to wait for the check, 1 to 360. |
| `github-token` | no | `github.token` | Lists the pull request's changed files. Needs `pull-requests: read`. |
| `dashboard-url` | no | `https://shield.quillaudits.com` | Used for the link in the job summary. |

## Outputs

| Output | Value |
|---|---|
| `scan-id` | The QuillShield check id, empty when no check ran. |
| `status` | `completed`, `failed` or `cancelled` from QuillShield, or `skipped`, `timed_out` or `not_started`. |
| `conclusion` | `passed`, `failed`, `neutral` or `degraded`, empty when there is none. |
| `skipped` | `true` when the pull request was skipped. |

## When the job fails

- The check completed and its security conclusion is anything other than `passed`. At the default threshold, that means a High or Critical finding.
- The action is set up wrong: a missing or invalid input, an API key the API rejects (401 or 403), or a project id it can't find (404).

The job passes with a warning, and the summary says why, when QuillShield could not finish the check: for example the pull request targets a branch other than the CI base branch, that branch has no full audit yet, the wallet can't cover a paid check, the API stayed unavailable after retries, the check ended as failed or cancelled, or it was still running at the timeout. Set `fail-on-error: true` to fail the job in those cases too.

## Pull requests that are skipped

- Pull requests with no `.sol` changes. The action asks GitHub for the changed files and doesn't call QuillShield, so nothing is charged. If GitHub can't list the files, the check runs anyway.
- Pull requests from forks, because GitHub doesn't give repository secrets to those workflows. The QuillShield GitHub App can check them.
- Pull requests opened by Dependabot when the key isn't also saved as a Dependabot secret.
- Runs started by events other than `pull_request`.

## Pricing

The action is free. The checks are billed in QuillShield.

Each full audit of a GitHub or GitLab.com repository includes five pull request checks. After those, a check costs $5 for up to 50 added lines of Solidity plus $0.10 for each added line after that, so a change that adds 150 lines costs $15. Running the action again on the same pull request head returns the same check without another charge. If the QuillShield GitHub App and this action ask for a check on the same commit, they share one check and you pay once.

Full audits start at $49: https://shield.quillaudits.com/pricing/

## Support

- Setup guide: https://shield.quillaudits.com/guides/check-every-pull-request-on-github/
- Privacy: https://shield.quillaudits.com/privacy
- Email: hello@quillaudits.com
