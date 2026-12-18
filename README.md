# HookLab + HookLab Insights (AWS class demo, 2026-12-18)

Two separate AWS CDK (TypeScript) applications, both in us-east-1.

| Folder | App | URL |
|---|---|---|
| [`hooklab/`](hooklab) | **HookLab**: webhook inspector and payment-event simulator (CloudFront + WAF, S3, Cognito, API Gateway, Lambda, DynamoDB) | https://www.awsteach.com |
| [`hooklab-insights/`](hooklab-insights) | **HookLab Insights**: Bedrock AgentCore chatbot, AWS log and LLM-reasoning explorer, and the **Model Lab** (AppConfig-driven switching between 8 LLMs from 6 vendors) | https://insights.awsteach.com |

Each folder has its own README with architecture, deploy, test and teardown instructions.

* Deploy order: `hooklab` first, then `hooklab-insights` (it reads HookLab's Cognito pool and log groups).
* Teardown order: `hooklab-insights` first (`npm run teardown`), then `hooklab`.
* No credentials are stored in this repo; AWS access comes from the environment. Set `ALERT_EMAIL` when deploying HookLab to receive budget/alarm notifications.
