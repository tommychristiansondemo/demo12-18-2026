# HookLab and HookLab Insights: project knowledge

This document is the single source of truth the Insights chatbot reads. Anything not written here (or returned by the chatbot's live tools) is unknown to it.
The "Live inventory" section at the bottom is regenerated from AWS every time this file is published.

## 1. What was built (two separate applications)

| App | URL | Purpose |
|---|---|---|
| **HookLab** | https://www.awsteach.com | A webhook inspector and payment-event simulator for developers at a payments company. |
| **HookLab Insights** (this app) | https://insights.awsteach.com | Lets students ask a chatbot about everything deployed, and browse the AWS logs and the LLM prompt/reasoning logs. |

Both live in one AWS account, region **us-east-1**, and are separate CloudFormation stacks (`HookLab`, `HookLabInsights`) from separate code repos (`hooklab/`, `hooklab-insights/`), deployed with the AWS CDK (TypeScript).
A link on HookLab's header ("Insights & AI chatbot") opens Insights.

## 2. HookLab: what it does
- A signed-in user creates a **named endpoint**. It gets a unique capture URL `https://www.awsteach.com/h/<24 hex chars>` and a per-endpoint signing secret (`whsec_...`).
- Any HTTP request (any method) to the capture URL is stored and shown in the UI within a few seconds: headers, body, source IP, timestamp and an **HMAC signature check** (`valid`, `invalid`, or no signature; valid-but-older-than-5-minutes is flagged stale).
- **Replay**: re-send a captured request to another URL, optionally editing the body and re-signing it with the endpoint secret, and see the response.
- **Simulator**: sends realistic fake signed events (`payment.completed`, `payment.reversed`, `payment.expired`, `disbursement.failed`) to any URL (by default the endpoint's own capture URL).
- Captured events **expire after 7 days** (DynamoDB TTL).
- Signature format: header `X-HookLab-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` (Stripe-like).

## 3. Where does the data come from?
- There is **no external dataset, no database import and no third-party API**. All data is created at runtime:
  1. **User-generated**: endpoints the user creates and requests captured at capture URLs.
  2. **Synthetic**: the simulator generates random fake ids, amounts (in cents), fake store ids and failure messages. No real PII and no card data exist anywhere (a unit test checks that no card-length digit strings are produced).
  3. **Cognito** holds only a username and password hash for each self-registered student.
- Logs (CloudWatch) record metadata such as endpoint id, sizes, signature result, status codes and latency. Captured request bodies and signing secrets are never logged.

## 4. HookLab architecture
Request path: browser -> **CloudFront** (with **AWS WAF**) -> either the static UI in a private **S3** bucket, or **API Gateway (HTTP API)** for `/api/*` and `/h/*` -> **Lambda** -> **DynamoDB**.

- **Front end**: plain JavaScript (no framework or build step) served from a private S3 bucket through CloudFront with Origin Access Control. HTTPS only (HTTP redirects to HTTPS), TLS 1.2+, strict CSP (no inline scripts), HSTS, no framing. The UI polls for new events every 2.5 s (paused when the tab is hidden), which is simpler and cheaper than WebSockets.
- **One origin for everything**: capture URLs and the API are CloudFront behaviours (`/h/*`, `/api/*`) on the same hostname, so WAF protects all traffic and no CORS is needed.
- **DNS/TLS**: Route 53 `www` A and AAAA alias records to CloudFront; ACM certificate for `www.awsteach.com` validated by DNS.
- **Authentication**: **Amazon Cognito** user pool with self sign-up. A tiny pre-sign-up Lambda auto-confirms users, so there is no email, no verification and no MFA. Minimum password length 6, no complexity rules. There are no shared sample accounts: each student registers their own username (and can register as many as they like). HookLab has one kind of user.
- **Management API** (Lambda `Api`): create/list/get/delete endpoints, list events, replay, simulate. Protected by an API Gateway **JWT authorizer** (Cognito ID token).
- **Capture API** (Lambda `Capture`): public, unauthenticated by design (webhook senders are third parties). It looks up the endpoint, verifies the HMAC with a constant-time compare, enforces a 200 KB body limit (413 above that) and stores the event.
- **Storage**: one **DynamoDB** on-demand table (encrypted at rest). Keys: `EP#<id>/META` (endpoint + secret), `USER#<sub>/EP#<id>` (ownership index), `EP#<id>/EV#<time>_<rand>` (events, with `ttl`), `USER#<sub>/RL#<minute>` (outbound rate-limit counters, short TTL).
- **Per-user isolation**: the user id comes only from the verified JWT `sub`. Every endpoint operation first checks the `USER#<sub>` ownership item, so another user's endpoint id returns 404. Endpoint ids are 96-bit random.
- **Secrets**: per-endpoint signing secrets are stored in the DynamoDB table (encrypted at rest) and shown only to their owner. Secrets Manager was not used because it costs $0.40 per secret per month and every endpoint has one. The platform itself has no other secrets: Lambdas use IAM roles, nothing is stored in code, environment variables or logs.
- **Outbound requests (replay/simulate) are SSRF-guarded**: http/https only, no credentials in URLs, private/loopback/link-local/CGNAT addresses blocked and re-validated at connect time (defeats DNS rebinding), no redirects followed, 8 s timeout, 64 KB response cap, 30 outbound requests per user per minute.
- **WAF** (CloudFront scope): a per-IP rate rule (10,000 requests per 5 minutes) and the AWS managed Common rule set applied to everything except `/h/*` (capture URLs must accept arbitrary payloads). Two body rules (size and XSS) are set to count-only because replay bodies are user-authored. A side effect worth knowing: the WAF blocks request bodies that mention `localhost` or `169.254.169.254`, so SSRF test attempts often get a CloudFront/WAF HTML 403 before reaching the Lambda.
- **Throttling and limits**: API Gateway stage throttle 100 requests/s (burst 200); max 20 endpoints per user; API body limit 300 KB.
- **Observability**: structured JSON logs (1 week retention), API Gateway access logs, X-Ray tracing on Lambdas, a CloudWatch dashboard named `HookLab`, and alarms for Lambda errors, Lambda throttles, API 5xx, API p99 latency >= 5 s and WAF blocks, sent to an SNS topic with an operator email subscription.
- **Cost controls**: everything tagged `project=hooklab`, TTLs on stored data, and an account-level AWS Budget of $25/month with alerts at 80% actual and 100% forecast.
- **Tests**: Jest unit tests (signing, SSRF guard, simulator payloads, header sanitising) and an end-to-end smoke script that registers a throwaway user and exercises the live site (redirect, auth, create, signed capture, size limit, signature detection, simulator, replay, SSRF blocks, isolation).
- **CI/CD**: a GitHub Actions workflow (type-check, tests, `cdk synth`, then deploy via OIDC and run the smoke test on main).

## 5. Does HookLab use an LLM?
**No.** HookLab itself makes no LLM calls, so it has no LLM prompts or reasoning to log. The only LLM in the whole project is the Insights chatbot (section 7).

## 6. HookLab Insights architecture
- **Static site**: HTML/JS/CSS in a private **S3** bucket behind **CloudFront** at `insights.awsteach.com` (own ACM certificate, own Route 53 alias records).
- **Knowledge bucket**: a separate private S3 bucket holding `projectknowledge.md` (this file). The chatbot Lambda reads it on every question (cached 30 s), so updating the file immediately changes the chatbot's answers. It is also shown on the "Project knowledge" tab.
- **Dynamic content**: the `Api` Lambda (logs, LLM log, knowledge, chat job create/poll) behind an API Gateway HTTP API with a JWT authorizer, and the chatbot itself, which runs as an **Amazon Bedrock AgentCore Runtime** agent (`hooklab_insights_agent`, Python 3.13, arm64, deployed as a code zip from the CDK asset bucket, no containers). Until 2026-12-18 the chatbot ran in a `Worker` Lambda; that Lambda no longer exists.
- **No separate credentials**: Insights trusts the **same Cognito user pool and app client as HookLab**. Any signed-in HookLab user gets full access. HookLab's header link passes the user's 1-hour ID token in the URL fragment (`#handoff=...`, which browsers never send to servers); Insights stores it in sessionStorage and strips it from the address bar. When it expires, the user clicks the link in HookLab again.
- **No API keys exist anywhere**: Lambdas call Bedrock, CloudWatch Logs, S3, DynamoDB and CloudFormation with IAM role credentials. Nothing sensitive is in the browser, code or logs. All design and deployment information is intentionally visible to students.
- **Chat jobs are asynchronous** (API Gateway has a 30 s limit): `POST /api/chat` stores a job in a DynamoDB table (TTL 24 h), calls `InvokeAgentRuntime` (one AgentCore session per job; the Api Lambda's role is allowed `bedrock-agentcore:InvokeAgentRuntime` on this one runtime), and the browser polls `GET /api/chat/<job>` every 1.5 s. A user can only read their own jobs. Limit: 6 questions per user per minute, plus API throttling (2 requests/s on POST).
- **Log access is read-only and allow-listed**: the Api Lambda and the agent's execution role can only call `logs:FilterLogEvents` on six named log groups (HookLab capture, HookLab API, API Gateway access logs, pre-sign-up trigger, and Insights' own two), and `cloudformation:ListStackResources` on the two stacks. IPv4 addresses are masked (last octet), and JWT-like strings, signing secrets and Authorization values are redacted from anything shown.

## 7. The chatbot and its LLM
- **Where it runs**: the **AgentCore Runtime** agent `hooklab_insights_agent` (resource type `AWS::BedrockAgentCore::Runtime`). The agent acknowledges the Api Lambda immediately, then runs the tool-use loop as an AgentCore *async task* (the session stays busy until it finishes) and writes the answer to the DynamoDB jobs table. Its IAM execution role is the only credential: it can invoke the one Bedrock model, read the knowledge file, read/write the jobs table, read the allow-listed logs and list the two stacks' resources. Agent stdout also goes to the runtime's own log group `/aws/bedrock-agentcore/runtimes/<runtime-id>-DEFAULT`. Source: `agent/main.py`; built by `scripts/build-agent.sh`.
- **Model**: chosen at runtime from **AppConfig** (see section 7a). It starts as Anthropic **Claude Sonnet 4.6** on **Amazon Bedrock**, invoked through the **Converse API** (US cross-region inference profile `us.anthropic.claude-sonnet-4-6`), but students can switch it on the **Model Lab** tab to any of 8 models. The model that answered is shown under each answer and recorded in every `llm_call` log record (`model`, `modelKey`).
- **Reasoning**: for Anthropic models, extended thinking is enabled with a fixed `budget_tokens` of 1024 (other vendors' models are called without extra parameters; gpt-oss returns its own reasoning text, which is logged when present). Max output 4096 tokens per call, up to 5 tool-use iterations per question.
- **Grounding**: the system prompt contains the full text of `projectknowledge.md` plus rules (answer from the knowledge or tool results, never invent, say so when unknown).
- **Tools the model can call**: `query_logs` (any allow-listed log group, with a window and word filter), `get_llm_reasoning` (the logged LLM calls), `list_stack_resources` (live resource counts and types from CloudFormation).
- **Conversation memory**: the browser sends the last 10 turns with each question; the server stores no chat history except the short-lived job result.
- **Reasoning/prompt logging**: every Bedrock call writes one structured JSON log line (`type: "llm_call"`) to the log group `/hooklab-insights/chat-agent` (log source name `insights-chat-agent`) with `runtime: "agentcore"` and: job id, username, iteration number, model id, thinking budget, the user's prompt, number of history messages, a SHA-256 prefix and length of the system prompt (not the whole text), knowledge file modification time, the model's reasoning text, tool calls and inputs, the response text, stop reason, token usage and latency. Fields are length-capped. Students can see these under "LLM prompts & reasoning" and ask the chatbot about them.
- **Security note**: user questions and model answers are visible to every signed-in student in the LLM log by design.

## 7a. Model Lab: switching LLMs without redeploying
Purpose: show Bedrock's flexibility. All models are called through the same Converse API, so changing LLM is a configuration change, not a code change. (HookLab itself has no LLM, so this applies to the Insights chatbot.)
- **The 8 models** (6 vendors; catalog stored in AppConfig profile `model-catalog`): Anthropic Claude Opus 4.6 (deepest reasoning, slowest, priciest), Claude Sonnet 4.6 (balanced all-rounder, the starting model), Claude Haiku 4.5 (fast and cheap Claude); Amazon Nova Pro (balanced multimodal); Meta Llama 4 Maverick (open weights, very fast and cheap); Mistral Large 3 (open weights, multilingual/coding/function calling, very fast); OpenAI gpt-oss-120b (open-weights reasoning, cheapest); DeepSeek V3.2 (open weights, coding/math, moderate latency). Claude Opus 4.8 was tried but this account is not authorised for it.
- **Starting preferences** (AppConfig profile `model-selection`): quality 50%, cost 25%, latency 25%. The Model Lab tab has three sliders; moving one rescales the other two so the total is always exactly 100% (the server also rejects any other total).
- **What "Evaluate & apply" does**: the API Lambda validates the weights and hands an `eval` job to the same AgentCore agent. The agent (1) probes all 8 models in parallel with two tiny tool-calling requests each, which measures latency and confirms the model can drive the agent's tool loop (a model that fails is ineligible); (2) scores and ranks them; (3) decides whether to switch; (4) writes a new hosted version of `model-selection` in AppConfig and starts an AppConfig deployment using a custom instant strategy (100% at once, no bake time; the predefined AllAtOnce strategy has a hidden 10-minute bake that would block further deployments), waits for it to finish, then reports back. The agent re-reads the deployed AppConfig document (15 s cache) at the start of each chat job, so the next answer uses the new model. Only one evaluation can run at a time (a short lock), and each user is limited to 6 requests per minute.
- **Scoring**: each model gets three 0-100 scores, then composite = (wQ x quality + wC x cost + wL x latency) / 100. Quality is an editorial index I assigned for this demo (Opus 97, Sonnet 93, DeepSeek 85, Haiku 82, Mistral 81, gpt-oss 80, Llama 76, Nova Pro 74), rescaled linearly min..max; it is not a benchmark result. Cost is the blended price (3 parts input : 1 part output) from approximate public per-million-token list prices stored in the catalog (verify on the Bedrock pricing page), rescaled on a log scale (cheapest = 100). Latency is the measured average of the probe calls (typical values from the catalog before the first evaluation), rescaled on a log scale (fastest = 100). The same formula runs in the browser (live preview of the ranking as sliders move) and in the agent (the authoritative decision); a unit test checks they agree.
- **Switching rule (hysteresis)**: the live model changes only if the top-ranked model beats the current one by at least `switchThreshold` = 3 points, so noise does not cause flip-flopping. If the current model fails its probe, it switches to the best available.
- **Typical outcomes**: quality-heavy preferences favour Claude Opus 4.6 (then Sonnet 4.6); cost-heavy favour gpt-oss-120b and Llama 4 Maverick; latency-heavy favour Mistral Large 3 and Llama 4 Maverick. Because latency is measured live, results vary slightly run to run. At the default 50/25/25, the first evaluation observed on 2026-12-18 ranked Mistral Large 3 first (58.0), ahead of Claude Opus 4.6 (50.0) and Sonnet 4.6 (49.7), so the first student click normally switches the chatbot away from Sonnet 4.6.
- **Where things are logged**: every evaluation writes a `model_eval` JSON record (weights, ranking, probe latencies, previous and new model, reason, AppConfig deployment state) to `/hooklab-insights/chat-agent`; ask the chatbot "who changed the model recently?" and it can read these with its log tools. The Model Lab tab also lists the last 10 evaluations.
- **Safety**: the agent can only use models listed in the AppConfig catalog and the IAM role only allows those 8 models; the weights document cannot point at an arbitrary model.
- **Resetting**: redeploying the Insights stack with an unchanged config leaves the live selection alone; changing `config/model-selection.json` and redeploying resets it to the starting values.

## 8. Deployment notes and design decisions
- Everything is infrastructure as code (AWS CDK, TypeScript). HookLab deploys in about 7 minutes (CloudFront + ACM validation dominate).
- The account's shared CDK bootstrap stack (`CDKToolkit`) was found to have lost its asset bucket, and existing resources were not to be modified, so each app uses its **own isolated bootstrap stack** with a unique qualifier (`hooklab`, `hlinsights`). Teardown removes them.
- Only new DNS records were added to the shared `awsteach.com` hosted zone (`www`, `insights`, and the ACM validation CNAMEs); no existing records were touched.
- Why polling not WebSockets: simpler, cheaper, still feels live.
- Why DynamoDB: key-value access by endpoint/user, TTL expiry, on-demand pricing.
- Why AgentCore for the chatbot: it is the only part of the project that calls an LLM, so it is the only workload moved from Lambda to AgentCore Runtime (managed agent hosting with per-session isolation, no 29-second API limit to design around, and a clearly separated identity/permissions boundary). HookLab's own Lambdas make no LLM calls and stay on Lambda. AgentCore Memory and Gateway are not used (chat history is sent by the browser; tools are plain Python functions inside the agent).
- Why one capture Lambda and one API Lambda: least-privilege IAM (capture can only `GetItem`/`PutItem`).
- Known residual risks: the API Gateway default URL is reachable directly, bypassing WAF (API throttling still applies); self-registration with weak passwords is open to anyone; capture URLs are bearer secrets.
- The Insights stack has no WAF (to save about $7/month); it relies on JWT auth, API throttling and per-user rate limits.

## 9. Cost (approximate)
- HookLab: about $10-12/month while idle; roughly $7 of that is AWS WAF (one web ACL plus two rules). Everything else is pennies at demo volume.
- Insights: about $1/month plus Bedrock usage and AgentCore Runtime usage (billed per active CPU/memory second while a chat job runs; idle sessions cost almost nothing) (a typical question with a few tool calls is a few cents or less).

## 10. Teardown
- Insights: `npm run teardown` in `hooklab-insights/` (run this first).
- HookLab: `npm run teardown` in `hooklab/`. Both scripts destroy the stack and their own bootstrap stack and bucket. Neither touches other resources in the account.

## 11. Maintenance of this file
`projectknowledge.md` = this narrative (`knowledge/narrative.md` in the Insights repo) + a generated live inventory. It is re-published with `npm run knowledge` (also run by every Insights deploy) and should be updated whenever functionality is added. The chatbot can always call `list_stack_resources` for live counts.

## 12. Change log
- 2026-12-18: HookLab deployed (CloudFront/WAF/S3, Cognito, API Gateway, 3 Lambdas, DynamoDB, CloudWatch dashboard and alarms, Budget).
- 2026-12-18 (later still): added the Model Lab (8 LLMs from 6 vendors, AppConfig-stored weights 50/25/25, slider UI, live probe-based ranking, automatic model switching).
- 2026-12-18 (later): the chatbot was migrated from the `Worker` Lambda to an AgentCore Runtime agent (same model, tools and logging; log group renamed `/hooklab-insights/chat-agent`, earlier test prompts in the old group were discarded). Fixed a blank-page bug in the Insights UI (a script variable shadowed `window.history`).
- 2026-12-18: Insights link added to HookLab's header. HookLab Insights deployed (chatbot on Claude Sonnet 4.6, log explorer, LLM reasoning log, knowledge tab).
