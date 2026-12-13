# Cloud access through OIDC

No workflow holds a cloud key. Jobs ask GitHub for a short-lived token; the cloud accepts it only if
its subject matches exactly. Setup sets the organization's subject to `repo`, `context` and
`job_workflow_ref`, so a token for the payout release looks like:

```
repo:ORG/contracts:environment:testnet:job_workflow_ref:ORG/contracts/.github/workflows/payout.yml@refs/heads/main
```

`aws-payout-trust-policy.json` is the AWS IAM role trust policy for that one job. Replace `ORG` with the
organization login from `config/org.yaml`, replace
`ACCOUNT_ID`, give the role only `kms:Sign` on the testnet signing key, and set the repository
variables `PAYOUT_ROLE_ARN` and `PAYOUT_AWS_REGION` in contracts. Leave `PAYOUTS_ENABLED` unset until
accounting, operations and an independent review agree that testnet payouts may start.
