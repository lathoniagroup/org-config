# Lathonia org-config

The whole Lathonia GitHub organization as code: settings, teams, repositories, rulesets, security,
the dependency graph between sectors, the checks each kind of project needs, projects, wiki pages and
the gate that ties it together. Repositories are public or private as `repositoryVisibility` in
`config/org.yaml` says; the members-only `.github-private` is always private.

The organization's GitHub login is written once, in `config/org.yaml` (`org:`). The plan is set there
too; `npm run features` shows what that plan gives and what it skips.

## How it fits together

- **Sectors** (`config/sectors.yaml`): Governance, Robotics, Botanics, Intelligence, Infrastructure,
  Systems, Energy, Assurance and Capital. Each has maintainers, contributors, an MCP server for
  context and guardrails.
- **Repositories** (`config/repos.yaml`): one per sector, plus `constitution`, `platform` (the web
  application on the Coinbase Design System), `contracts`, one per readiness capability (`cap-*`) and
  one per parcel (`parcel-*`). 37 in all.
- **Teams** (`config/teams.yaml`): the only way to get access. Teams for law and money (legal,
  accounting, operations, independent assurance) are verified roles and never have a stand-in.
- **Enterprise dependency graph** (`config/dependency-graph.yaml`): systems and the impact a change in
  one has on another. A required impact makes that sector's maintainers approve.
- **Check matrix** (`config/check-matrix.yaml`): checks per project type, from the most specific to the
  most general, plus checks per affected sector and per path.
- **Lathonia gate** (`src/gate`, bundled to `gate/`): a required workflow on every repository. It
  works out the project types and affected sectors of a pull request, labels it, comments the list of
  what is missing and fails until all of it is there. It also verifies payouts.
- **Setup** (`setup.sh`, `src/apply`): applies everything idempotently through your own `gh` sign-in.
  A second run changes nothing.

## Money

A payout is a pull request adding a file under `payouts/` in `contracts`. After merge the Payout
workflow releases it only if accounting and operations approved as two different people (neither the
author) on the merged commit, the payout environments let it through, `PAYOUTS_ENABLED` is set on
purpose, and the cloud accepts the OIDC token of that exact workflow. It runs on testnet only. A
founder's bypass merge pays nothing.

## Genesis mode

With only founders, nobody else can approve their pull requests, so founders may merge past branch
rules through a pull request; GitHub logs every bypass. Set `genesisMode: false` in `config/org.yaml`
when the teams are staffed.

## Commands

```bash
npm ci
npm run ci                 # format, types, config validation, tests, generated files, gate bundle
npm run affected -- --repo energy grid/inverter.yaml   # which sectors must check a change
./setup.sh --plan          # what would change in the organization
./setup.sh                 # asks, then applies (never creates the org or touches billing)
./setup.sh --wiki          # pushes the generated wiki pages
```

Changing the gate's code takes two reviewed pull requests: one that changes `src/gate` and the
bundle, then the sync pull request that setup opens to move the pinned commit in every workflow.

See `docs/PLANS.md` for what each GitHub plan allows and `docs/SETUP.bs.md` for the step-by-step
setup guide.
