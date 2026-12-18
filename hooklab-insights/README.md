# HookLab Insights

Separate app (own repo, stack `HookLabInsights`, own CDK bootstrap) at https://insights.awsteach.com that lets students ask a chatbot about everything deployed
(HookLab at https://www.awsteach.com, and Insights itself) and browse AWS logs and the LLM prompt/reasoning log.

* **Auth**: none of its own. API Gateway's JWT authorizer trusts HookLab's Cognito pool; HookLab's header link hands over the 1-hour ID token in the URL fragment. Any signed-in HookLab user has full access.
* **Static**: UI in S3 + CloudFront. **Dynamic**: Lambda `Api` + the chat agent on **Amazon Bedrock AgentCore Runtime** (`agent/main.py`, Python code zip built by `scripts/build-agent.sh`; async chat jobs in DynamoDB, 24h TTL).
* **Knowledge**: `projectknowledge.md` in a private S3 bucket = `knowledge/narrative.md` + live inventory generated from CloudFormation/Lambda. The chatbot reads it on every question.
* **LLM**: Claude Sonnet 4.6 on Bedrock (Converse, `us.anthropic.claude-sonnet-4-6`), thinking budget 1024, tools `query_logs`, `get_llm_reasoning`, `list_stack_resources`. Every call is logged as `llm_call` JSON (prompt, reasoning, tool calls, response, usage) in `/hooklab-insights/chat-agent`.
* **No API keys**: IAM roles only. Log access is allow-listed and read-only; IPs masked; tokens/secrets redacted.

```bash
npm ci && npm test
npm run deploy      # needs the HookLab stack; bootstraps its own toolkit stack, deploys, publishes the knowledge file
npm run knowledge   # re-publish projectknowledge.md (run after ANY change to either app; edit knowledge/narrative.md first)
npm run smoke       # end-to-end test against the live site
npm run teardown    # removes this app and its bootstrap stack (run before HookLab's teardown)
```

## Model Lab (switch LLMs without redeploying)
* AppConfig app `hooklab-insights` / env `prod` / profiles `model-catalog` (8 models, 6 vendors, prices, strengths) and `model-selection` (weights 50/25/25, live model, probes, history). Sources: `config/*.json`.
* UI tab **Model Lab**: three linked sliders (always 100%), live preview ranking, **Evaluate & apply**.
* Evaluate = AgentCore agent probes all 8 models (2 tiny tool calls each), ranks by `agent/scoring.py` (mirrored in `web/score.js`, parity-tested), switches the live model if the leader wins by >= 3 points, publishes a new AppConfig version with an instant deployment strategy.
* `npm run smoke` / `node scripts/smoke-modellab.mjs` test it live; `bash scripts/reset-model-lab.sh` restores Sonnet 4.6 and 50/25/25 before a class.
