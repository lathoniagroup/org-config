# What each GitHub plan gives Lathonia

`config/org.yaml` names the plan and the paid add-ons. The setup applies what the plan allows and lists
the rest under "Skipped on this plan", so nothing silently half-works.

`repositoryVisibility` in `config/org.yaml` makes every repository public or private (`.github-private`
always stays private). On Free, public repositories get almost everything below for free: each one
carries the rulesets itself (the required workflow becomes a required "Lathonia gate" status check from
GitHub Actions), and wiki, environments with required reviewers, secret scanning and CodeQL all work.
Push rulesets and one organization-wide ruleset still need Team.

| Feature                                          | Free        | Team               | Enterprise Cloud | How Lathonia uses it                                                                    |
| ------------------------------------------------ | ----------- | ------------------ | ---------------- | --------------------------------------------------------------------------------------- |
| Teams, nested teams, team-only write access      | yes         | yes                | yes              | Access only through teams                                                               |
| Repository rulesets (branch, tag)                | public only | yes                | yes              | On Free: each public repository carries the rules and requires the gate check           |
| Organization rulesets (branch, tag, push)        | no          | yes                | yes              | Pull requests only, signed commits, linear history, code owners, required gate workflow |
| Push rulesets (file paths, size, extensions)     | no          | yes                | yes              | Blocks keys, certificates, `.env` files and large binaries                              |
| Branch-name and commit-metadata rules            | no          | no                 | yes              | `lathonia-metadata` ruleset                                                             |
| Wiki                                             | public only | yes                | yes              | Constitution handbook and sector pages                                                  |
| Projects (v2), Discussions, Issue forms          | yes         | yes                | yes              | Roadmap, Growth Engine, Assurance, Capital Pipeline, sector boards                      |
| Environments with branch policies                | public only | yes                | yes              | Deploy only from `main`                                                                 |
| Environment required reviewers / wait timer      | public only | public only        | yes              | Payout environments; the gate also enforces two different approvers                     |
| Secret scanning + push protection                | public only | add-on for private | add-on           | Security configuration "Lathonia baseline"                                              |
| CodeQL, dependency review                        | public only | add-on for private | add-on           | Code scanning rule in rulesets (Team+), dependency review check                         |
| Dependabot alerts and updates                    | yes         | yes                | yes              | Every repository, actions and npm                                                       |
| Actions allow-list, SHA pinning, read-only token | yes         | yes                | yes              | Only GitHub's own actions plus four named ones, all pinned                              |
| OIDC with custom subject claims                  | yes         | yes                | yes              | Cloud access scoped to repository, environment and workflow file                        |
| SAML single sign-on, SCIM                        | no          | no                 | yes              | Recommended once people outside the founders join                                       |
| Audit log API and streaming                      | no          | no                 | yes              | Until then: monthly export by hand                                                      |

Recommended start: **Team** with **Secret Protection** and **Code Security**. Move to Enterprise Cloud when
payouts go live or when more than a handful of people hold verified roles.
