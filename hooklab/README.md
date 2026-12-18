# HookLab: webhook inspector & payment-event simulator

Internal developer tool (demo). Sign in, create a named endpoint, and every HTTP request sent to its capture URL is stored and shown live
(headers, body, source IP, timestamp, HMAC signature valid/invalid). Replay captured requests (with edits) and send realistic, **synthetic**,
signed payment events (`payment.completed`, `payment.reversed`, `payment.expired`, `disbursement.failed`).

Live: https://www.awsteach.com  (region us-east-1, tag `project=hooklab`)

## Architecture

```mermaid
flowchart LR
  U[Browser / curl] -->|HTTPS| CF[CloudFront + WAF<br/>www.awsteach.com]
  CF -->|/ default| S3[(S3 static UI<br/>private, OAC)]
  CF -->|/api/*| APIGW[API Gateway HTTP API<br/>throttled]
  CF -->|/h/:id any method| APIGW
  APIGW -->|JWT authorizer| COG[Cognito user pool]
  APIGW -->|/api/*| API[Lambda: api<br/>endpoints, events, replay, simulate]
  APIGW -->|/h/:id| CAP[Lambda: capture<br/>256KB cap, HMAC check]
  API --> DDB[(DynamoDB<br/>TTL 7 days)]
  CAP --> DDB
  API -->|SSRF-guarded HTTPS| EXT[Target URL]
  R53[Route 53 www alias + ACM cert] --> CF
  CW[CloudWatch dashboard + alarms] --> SNS[SNS email]
```

| Concern | Choice and why |
|---|---|
| UI | Static JS (no framework, no build) in private S3 behind CloudFront. Cheapest and simplest. CSP forbids inline script. |
| One origin | Capture URLs (`/h/*`) and API (`/api/*`) are CloudFront behaviours, so WAF covers everything and no CORS is needed. |
| Auth | Cognito, self sign-up, pre-sign-up Lambda auto-confirms. No email, no MFA, min password 6, no complexity. Every student registers their own users. |
| Isolation | Every API call derives the user from the JWT `sub`; endpoints are looked up under `USER#<sub>`, so other users' IDs return 404. |
| Storage | DynamoDB on-demand, encrypted at rest. Events and rate-limit counters carry a `ttl` (events: 7 days). |
| Secrets | Per-endpoint signing secrets live in the DynamoDB table (KMS-encrypted), shown only to the owner, never logged. Secrets Manager would cost $0.40 per endpoint, so it is not used; the platform itself has no other secrets. |
| Live view | UI polls every 2.5s (paused when the tab is hidden). Cheaper and simpler than WebSockets. |
| IaC | AWS CDK (TypeScript), single stack `HookLab`, plus a dedicated bootstrap stack (see below). |

### Signature scheme
`X-HookLab-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Results: `valid`, `invalid`, `missing`; a valid signature older than 5 minutes is flagged `stale`.

## Deploy
```bash
npm ci
npm test                       # unit tests
export ALERT_EMAIL=you@example.com   # budget + alarm notifications (SNS needs a one-time confirm click)
# one-time, only if the shared CDK bootstrap is unusable (it was here: asset bucket missing):
npx cdk bootstrap aws://<acct>/us-east-1 --qualifier hooklab --toolkit-stack-name CDKToolkit-hooklab --tags project=hooklab
npm run deploy                 # ~7 min (CloudFront + ACM validation)
node scripts/smoke.mjs         # end-to-end smoke test against https://www.awsteach.com
```
`HOSTED_ZONE_ID` defaults to this account's awsteach.com zone. The stack only **adds** `www` A/AAAA and the ACM validation CNAME.

## Teardown (one command)
```bash
npm run teardown      # = bash scripts/teardown.sh : destroys the stack and HookLab's own bootstrap stack/bucket
```

## Observability and cost controls
* Structured JSON logs (1-week retention), API Gateway access logs, X-Ray active tracing.
* Dashboard **HookLab**: Lambda invocations/errors/throttles/p99, API requests/4xx/5xx/latency, WAF allowed vs blocked, DynamoDB capacity, alarm states.
* Alarms (to SNS email): Lambda errors and throttles, API 5xx, API p99 latency >= 5s, WAF blocks. 
* AWS Budget `hooklab-monthly` ($25, alerts at 80% actual and 100% forecast). It is account-wide because tag-based filtering needs cost-allocation tags activated.
* All resources tagged `project=hooklab`; everything stored has a TTL; all resources are `DESTROY` on teardown.
* Estimated cost: about $10-12/month idle (WAF is ~$7 of it: web ACL + 2 rules), pennies of usage on top.

## Guard rails
Request-size limits (capture 200 KB, API 300 KB), API Gateway throttle (100 rps / 200 burst), WAF per-IP rate limit (10,000 / 5 min) and AWS managed common rules on `/api/*`
(not `/h/*`, which must accept arbitrary payloads), per-user cap of 20 endpoints and 30 outbound requests/minute, strict input validation, least-privilege IAM
(capture can only `GetItem`/`PutItem`), no real PII or card data (the simulator emits synthetic values only; a unit test checks for card-length digit runs).

## Threat model (top 5)
| # | Risk | Mitigation | Residual |
|---|---|---|---|
| 1 | **SSRF via replay/simulate** (hit internal or metadata addresses) | http/https only, no credentials in URL, blocked private/loopback/link-local/CGNAT ranges validated **at connect time** (defeats DNS rebinding), no redirects, 8s timeout, 64 KB response cap, Lambda is outside any VPC; WAF also blocks metadata strings | Low |
| 2 | **Cross-tenant data access** | JWT `sub` from the authorizer is the only identity source; ownership item checked before every endpoint operation; unguessable 96-bit endpoint IDs; 404 for foreign IDs | Low |
| 3 | **Abuse as an attack relay / cost run-up** (replay flood, capture flood) | per-user 30/min outbound cap, API throttling, WAF rate rule, size limits, TTLs, Budget + alarms | Medium: the API Gateway URL is reachable directly (bypassing WAF); only API throttling applies there |
| 4 | **Capture URL leakage / secret exposure** | capture URL is an unguessable bearer; signing secret shown only to the owner, never logged; signature verified with constant-time compare; sensitive headers in captured data are visible only to the endpoint owner and expire in 7 days | Medium (anyone with a URL can post to it by design) |
| 5 | **XSS from captured content** (attacker sends HTML/JS as a webhook body) | UI renders everything with `textContent`, never `innerHTML`; strict CSP (`script-src 'self'`), `X-Frame-Options: DENY`, no-referrer, HSTS | Low |

Also accepted for a demo: open self-registration with no verification (anyone can create users), 6-character passwords, `USER_PASSWORD_AUTH`.
Do not send real payment data or credentials to this system.

## CI/CD
`.github/workflows/deploy.yml`: type-check, unit tests, `cdk synth` on every PR; on `main` it deploys via GitHub OIDC (`AWS_DEPLOY_ROLE_ARN` secret, no stored keys) and runs the smoke test.

## Tests
* Unit (`npm test`): signing, SSRF guard, simulator payloads, header sanitising.
* End-to-end (`node scripts/smoke.mjs`): redirect, auth, register, create endpoint, signed capture, size limit, signature detection, simulator, replay, SSRF block, isolation, cleanup.
