# org-config

The organization as code, the enterprise dependency graph and the merge gate.

| | |
|---|---|
| Sector | Governance |
| Kind | org |
| Default project type | `org-config` |
| Risk tier | critical |
| Physical impact | no |

## Systems in this repository

- `governance.org-config`: Organization as code

## What every pull request here must pass

- Org config validates and generated files are current (org-config)
- Security review (org-config)
- Format and lint (software)
- Tests (software)
- Build (software)
- CodeQL code scanning has no high alerts (software)
- Signed commits (any)
- Secret scanning push protection (any)
- Code owner approval (any)
- No new vulnerable or disallowed dependencies (any)
- Sector maintainer approval (any)

Sectors affected through the dependency graph add their own approvals and checks. The **Lathonia gate**
check on each pull request lists exactly what is still missing.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md). Security problems go to
[private vulnerability reporting](https://github.com/lathoniagroup/org-config/security/advisories/new), never to an issue.
