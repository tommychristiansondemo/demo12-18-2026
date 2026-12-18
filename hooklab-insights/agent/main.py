"""HookLab Insights chat agent (Amazon Bedrock AgentCore Runtime).

Invoked by the Api Lambda with {jobId, sub, username, messages}. It acknowledges immediately, then runs the
Claude Sonnet 4.6 tool-use loop as an AgentCore async task and writes the result to the DynamoDB jobs table
(the browser polls it). Every Bedrock call is logged as an `llm_call` JSON record (prompt, reasoning, tool calls,
response, usage) to the chat log group. Credentials come from the runtime's IAM execution role; there are no API keys.
"""
import hashlib, json, os, re, threading, time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from decimal import Decimal

import boto3
from bedrock_agentcore.runtime import BedrockAgentCoreApp

from scoring import score_models

REGION = os.environ.get("AWS_REGION", "us-east-1")
DEFAULT_MODEL = os.environ["MODEL_ID"]  # fallback only; the live model comes from AppConfig (Model Lab)
APPCONFIG = {"app": os.environ["APPCONFIG_APP_ID"], "env": os.environ["APPCONFIG_ENV_ID"],
             "model-catalog": os.environ["PROFILE_CATALOG_ID"], "model-selection": os.environ["PROFILE_SELECTION_ID"]}
TABLE = os.environ["TABLE_NAME"]
KNOWLEDGE_BUCKET = os.environ["KNOWLEDGE_BUCKET"]
CHAT_LOG_GROUP = os.environ["CHAT_LOG_GROUP"]
SOURCES = json.loads(os.environ.get("LOG_SOURCES", "{}"))
STACKS = os.environ.get("STACK_NAMES", "HookLab,HookLabInsights").split(",")
THINKING_BUDGET = 1024
MAX_ITER = 5

bedrock = boto3.client("bedrock-runtime", region_name=REGION)
logs = boto3.client("logs", region_name=REGION)
cfn = boto3.client("cloudformation", region_name=REGION)
s3 = boto3.client("s3", region_name=REGION)
appcfg = boto3.client("appconfig", region_name=REGION)
appdata = boto3.client("appconfigdata", region_name=REGION)
db = boto3.resource("dynamodb", region_name=REGION)
jobs = db.Table(TABLE)
app = BedrockAgentCoreApp()


def cut(s, n):
    return str(s if s is not None else "")[:n]


# ---------------------------------------------------------------- logging
_stream_lock = threading.Lock()


def emit(level, msg, **fields):
    rec = {"level": level, "msg": msg, "ts": datetime.now(timezone.utc).isoformat(), **fields}
    line = json.dumps(rec, default=str)
    print(line, flush=True)  # runtime log group (/aws/bedrock-agentcore/runtimes/...)
    if fields.get("type") in ("llm_call", "model_eval"):  # also to the log group the Insights UI and tools read
        try:
            stream = f"agent/{fields.get('jobId', 'none')}"
            with _stream_lock:
                try:
                    logs.create_log_stream(logGroupName=CHAT_LOG_GROUP, logStreamName=stream)
                except logs.exceptions.ResourceAlreadyExistsException:
                    pass
                logs.put_log_events(logGroupName=CHAT_LOG_GROUP, logStreamName=stream,
                                    logEvents=[{"timestamp": int(time.time() * 1000), "message": line[:250000]}])
        except Exception as e:  # logging must never break a chat
            print(json.dumps({"level": "error", "msg": "log write failed", "err": cut(e, 200)}), flush=True)


# ---------------------------------------------------------------- AppConfig (Model Lab)
_cfg = {}


def get_config(profile, fresh=False):
    """Deployed AppConfig document via the AppConfig Data API (15 s cache unless fresh)."""
    c = _cfg.get(profile)
    if c and not fresh and time.time() - c["at"] < 15:
        return c["doc"]
    tok = appdata.start_configuration_session(ApplicationIdentifier=APPCONFIG["app"], EnvironmentIdentifier=APPCONFIG["env"],
                                              ConfigurationProfileIdentifier=APPCONFIG[profile], RequiredMinimumPollIntervalInSeconds=15)["InitialConfigurationToken"]
    body = appdata.get_latest_configuration(ConfigurationToken=tok)["Configuration"].read()
    doc = json.loads(body)
    _cfg[profile] = {"at": time.time(), "doc": doc}
    return doc


def active_model():
    """The catalog entry the live application should use right now (falls back to the built-in default)."""
    try:
        cat, sel = get_config("model-catalog"), get_config("model-selection")
        by_id = {m["id"]: m for m in cat["models"]}
        return by_id.get(sel.get("activeModelId")) or next(m for m in cat["models"] if m["modelId"] == DEFAULT_MODEL)
    except Exception as e:  # noqa: BLE001
        emit("warn", "appconfig unavailable, using default model", err=cut(e, 200))
        return {"id": "default", "name": DEFAULT_MODEL, "vendor": "Anthropic", "modelId": DEFAULT_MODEL, "thinking": "budget"}


def converse_for(model, system, msgs, tools, max_tokens=4096):
    """Per-vendor request shape: only Anthropic models get extended thinking; others use plain Converse."""
    kw = dict(modelId=model["modelId"], messages=msgs, inferenceConfig={"maxTokens": max_tokens})
    if system:
        kw["system"] = [{"text": system}]
    if tools:
        kw["toolConfig"] = tools
    if model.get("thinking") == "budget":
        kw["additionalModelRequestFields"] = {"thinking": {"type": "enabled", "budget_tokens": THINKING_BUDGET}}
    return bedrock.converse(**kw)


PROBE_TOOLS = {"tools": [{"toolSpec": {"name": "lookup", "description": "Look up a topic.", "inputSchema": {"json": {
    "type": "object", "properties": {"topic": {"type": "string"}}, "required": ["topic"]}}}}]}


def probe_model(m):
    """Two tiny tool-calling requests: measures latency and confirms the model can drive the agent's tool loop."""
    times, tool_ok, err = [], True, None
    for _ in range(2):
        t0 = time.time()
        try:
            r = bedrock.converse(modelId=m["modelId"], messages=[{"role": "user", "content": [{"text": "Call the lookup tool with topic set to ping."}]}],
                                 toolConfig=PROBE_TOOLS, inferenceConfig={"maxTokens": 300})
            times.append((time.time() - t0) * 1000)
            tool_ok = tool_ok and any("toolUse" in c for c in r["output"]["message"]["content"])
        except Exception as e:  # noqa: BLE001
            err = cut(e, 160)
            break
    ok = err is None and tool_ok
    return {"ok": ok, "latencyMs": int(sum(times) / len(times)) if times else None, "toolUse": tool_ok if err is None else False,
            "error": err or (None if tool_ok else "model did not call the tool"), "at": datetime.now(timezone.utc).isoformat()}


def run_eval(ev):
    """Probe all catalog models, rank them for the student's weights, and switch the live model if warranted."""
    job_key = {"pk": f"JOB#{ev['jobId']}", "sk": "JOB"}
    started = time.time()
    try:
        cat, sel = get_config("model-catalog", True), get_config("model-selection", True)
        models, w = cat["models"], ev["weights"]
        with ThreadPoolExecutor(max_workers=8) as ex:
            probes = dict(zip([m["id"] for m in models], ex.map(probe_model, models)))
        lat = {m["id"]: (probes[m["id"]]["latencyMs"] if probes[m["id"]]["ok"] else m["typicalLatencyMs"]) for m in models}
        ranking = score_models(models, w, lat)
        for r in ranking:
            r["eligible"] = probes[r["id"]]["ok"]
        eligible = [r for r in ranking if r["eligible"]]
        previous = sel.get("activeModelId")
        cur = next((r for r in ranking if r["id"] == previous and r["eligible"]), None)
        top = eligible[0]
        thr = float(sel.get("switchThreshold", 3))
        if cur is None:
            new_active, switched, reason = top["id"], True, f"Previous model {previous} failed its probe; switched to the best available model."
        elif top["id"] != previous and top["score"] - cur["score"] >= thr:
            new_active, switched, reason = top["id"], True, f"{top['id']} scores {top['score']} vs {cur['score']} for {previous} (margin {round(top['score'] - cur['score'], 2)} >= {thr}); switched."
        elif top["id"] != previous:
            new_active, switched, reason = previous, False, f"{top['id']} leads {previous} by only {round(top['score'] - cur['score'], 2)} points (< {thr} hysteresis); kept the current model."
        else:
            new_active, switched, reason = previous, False, f"{previous} is already the best match for these preferences."
        now = datetime.now(timezone.utc).isoformat()
        last = {"at": now, "by": ev["username"], "weights": w, "previous": previous, "active": new_active, "switched": switched, "reason": reason, "ranking": ranking}
        history = ([{k: last[k] for k in ("at", "by", "weights", "previous", "active", "switched")}] + sel.get("history", []))[:10]
        new_sel = {**sel, "weights": w, "activeModelId": new_active, "probes": probes, "lastEvaluation": last, "history": history}
        # Publish: new hosted version + deployment (AllAtOnce), then wait until it is live.
        ver = appcfg.create_hosted_configuration_version(ApplicationId=APPCONFIG["app"], ConfigurationProfileId=APPCONFIG["model-selection"],
                                                         Content=json.dumps(new_sel).encode(), ContentType="application/json",
                                                         Description=f"Model Lab by {ev['username']}: {w}")["VersionNumber"]
        dep = appcfg.start_deployment(ApplicationId=APPCONFIG["app"], EnvironmentId=APPCONFIG["env"], DeploymentStrategyId=os.environ["APPCONFIG_STRATEGY_ID"],
                                      ConfigurationProfileId=APPCONFIG["model-selection"], ConfigurationVersion=str(ver),
                                      Description="Model Lab")["DeploymentNumber"]
        state = "DEPLOYING"
        for _ in range(40):
            state = appcfg.get_deployment(ApplicationId=APPCONFIG["app"], EnvironmentId=APPCONFIG["env"], DeploymentNumber=dep)["State"]
            if state in ("COMPLETE", "BAKING", "ROLLED_BACK"):  # BAKING = already live
                break
            time.sleep(1.5)
        _cfg.pop("model-selection", None)
        try:  # keep well under AppConfig's 100-hosted-versions-per-profile quota
            vs = appcfg.list_hosted_configuration_versions(ApplicationId=APPCONFIG["app"], ConfigurationProfileId=APPCONFIG["model-selection"], MaxResults=50)["Items"]
            for v in sorted(vs, key=lambda x: -x["VersionNumber"])[12:]:
                appcfg.delete_hosted_configuration_version(ApplicationId=APPCONFIG["app"], ConfigurationProfileId=APPCONFIG["model-selection"], VersionNumber=v["VersionNumber"])
        except Exception as e:  # noqa: BLE001
            emit("warn", "version prune failed", err=cut(e, 160))
        emit("info", "model_eval", type="model_eval", jobId=ev["jobId"], user=ev["username"], weights=w, previous=previous, active=new_active,
             switched=switched, reason=reason, deployment=state, version=ver, ranking=[{k: r[k] for k in ("rank", "id", "score")} for r in ranking],
             probes={k: {"ok": v["ok"], "latencyMs": v["latencyMs"]} for k, v in probes.items()}, latencyMs=int((time.time() - started) * 1000))
        jobs.update_item(Key=job_key, UpdateExpression="SET #s = :s, #r = :r, ms = :ms", ExpressionAttributeNames={"#s": "status", "#r": "result"},
                         ExpressionAttributeValues={":s": "done", ":ms": int((time.time() - started) * 1000),
                                                    ":r": json.loads(json.dumps({"selection": new_sel, "deployment": state, "version": ver}), parse_float=Decimal)})
    except Exception as e:  # noqa: BLE001
        emit("error", "model eval failed", jobId=ev["jobId"], err=cut(e, 300))
        jobs.update_item(Key=job_key, UpdateExpression="SET #s = :s, #e = :e", ExpressionAttributeNames={"#s": "status", "#e": "error"},
                         ExpressionAttributeValues={":s": "error", ":e": "The model evaluation failed. Please try again."})
    finally:
        try:
            jobs.delete_item(Key={"pk": "LOCK#eval", "sk": "LOCK"})
        except Exception:  # noqa: BLE001
            pass


# ---------------------------------------------------------------- tools (read-only, allow-listed)
def mask(s):
    s = re.sub(r"\b(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}\b", r"\1.x", s)
    s = re.sub(r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*", "[jwt-redacted]", s)
    s = re.sub(r"whsec_[0-9a-f]{8,}", "whsec_[redacted]", s)
    s = re.sub(r"(authorization[\"']?\s*[:=]\s*[\"']?)[^\"',}\s]+(\s[^\"',}\s]+)?", r"\1[redacted]", s, flags=re.I)
    return s


def build_pattern(flt):
    terms = [t for t in re.sub(r'["\\]', " ", flt or "").split() if t][:6]
    return " ".join(f'"{t}"' for t in terms) or None


def _filter_events(group, minutes, pattern, max_pages=6):
    start = int((time.time() - minutes * 60) * 1000)
    kwargs = {"logGroupName": group, "startTime": start, "limit": 100}
    if pattern:
        kwargs["filterPattern"] = pattern
    events, token = [], None
    for _ in range(max_pages):
        r = logs.filter_log_events(**kwargs, **({"nextToken": token} if token else {}))
        events.extend(r.get("events", []))
        token = r.get("nextToken")
        if not token:
            break
    return events


def query_logs(source, minutes=60, flt=None, limit=25):
    group = SOURCES.get(source)
    if not group:
        raise ValueError(f"unknown source '{source}'. Valid: {', '.join(SOURCES)}")
    minutes = min(max(int(minutes or 60), 1), 10080)
    limit = min(max(int(limit or 25), 1), 50)
    ev = _filter_events(group, minutes, build_pattern(flt))
    recent = list(reversed(ev[-limit:]))
    return {"source": source, "logGroup": group, "windowMinutes": minutes, "matched": len(ev), "returned": len(recent),
            "events": [{"time": datetime.fromtimestamp(e["timestamp"] / 1000, timezone.utc).isoformat(),
                        "message": mask(e["message"].strip())[:1500]} for e in recent]}


def llm_call_records(minutes=120, limit=5, flt=None):
    minutes = min(max(int(minutes or 120), 1), 10080)
    limit = min(max(int(limit or 5), 1), 30)
    out = []
    for e in _filter_events(CHAT_LOG_GROUP, minutes, build_pattern(f"llm_call {flt or ''}"), 8):
        m = e["message"]
        i = m.find("{")
        if i < 0:
            continue
        try:
            j = json.loads(m[i:])
        except ValueError:
            continue
        if j.get("type") == "llm_call":
            out.append(json.loads(mask(json.dumps(j))))
    return list(reversed(out[-limit:]))


def list_stack_resources(stack=None):
    names = [s for s in STACKS if s == stack] if stack else STACKS
    if not names:
        raise ValueError(f"unknown stack. Valid: {', '.join(STACKS)}")
    result, totals, total = {"stacks": {}}, {}, 0
    for name in names:
        by = {}
        for page in cfn.get_paginator("list_stack_resources").paginate(StackName=name):
            for it in page["StackResourceSummaries"]:
                if it["ResourceStatus"] == "DELETE_COMPLETE":
                    continue
                by[it["ResourceType"]] = by.get(it["ResourceType"], 0) + 1
                totals[it["ResourceType"]] = totals.get(it["ResourceType"], 0) + 1
                total += 1
        result["stacks"][name] = {"resources": sum(by.values()), "byType": by}
    result["totals"] = {"resources": total, "distinctResourceTypes": len(totals), "byType": totals}
    return result


_kn = {"at": 0, "text": "", "modified": None}


def load_knowledge():
    if time.time() - _kn["at"] < 30:
        return _kn
    r = s3.get_object(Bucket=KNOWLEDGE_BUCKET, Key="projectknowledge.md")
    _kn.update(at=time.time(), text=r["Body"].read().decode("utf-8"), modified=r["LastModified"].isoformat())
    return _kn


def run_tool(name, inp):
    if name == "query_logs":
        return query_logs(str(inp.get("source", "")), inp.get("minutes") or 60, inp.get("filter"), inp.get("limit") or 25)
    if name == "get_llm_reasoning":
        return {"calls": llm_call_records(inp.get("minutes") or 120, inp.get("limit") or 5, inp.get("filter"))}
    if name == "list_stack_resources":
        return list_stack_resources(inp.get("stack"))
    raise ValueError("unknown tool " + name)


def tool_config():
    def spec(name, desc, props, required=None):
        schema = {"type": "object", "properties": props}
        if required:
            schema["required"] = required
        return {"toolSpec": {"name": name, "description": desc, "inputSchema": {"json": schema}}}
    return {"tools": [
        spec("query_logs", f"Fetch recent entries from an allow-listed AWS CloudWatch log group. Sources: {', '.join(SOURCES)}. "
             "hooklab-* are the original application; insights-* are this chatbot/log app. Use for questions about what actually "
             "happened (requests, errors, latency, sign-ups).",
             {"source": {"type": "string"}, "minutes": {"type": "integer", "description": "look-back window, 1-10080"},
              "filter": {"type": "string", "description": "optional words that must all appear in the line"},
              "limit": {"type": "integer", "description": "1-50"}}, ["source"]),
        spec("get_llm_reasoning", "Fetch logged LLM calls made by THIS chatbot agent (the only LLM in the project): the prompt, tool calls, "
             "model reasoning (thinking), final response, token usage and latency. Use for any question about prompts, reasoning, or LLM behaviour.",
             {"minutes": {"type": "integer"}, "limit": {"type": "integer", "description": "1-30"},
              "filter": {"type": "string", "description": "optional words, e.g. a username or a topic"}}),
        spec("list_stack_resources", f"Live count of AWS resources and distinct resource types per CloudFormation stack ({', '.join(STACKS)}). "
             "Use for 'how many / which types of AWS resources' questions.", {"stack": {"type": "string"}}),
    ]}


def system_prompt(knowledge, model):
    return f"""You are the Class Insights assistant for students in an AWS course. You explain two things: (1) HookLab, a webhook inspector/payment-event simulator deployed at https://www.awsteach.com, and (2) this Insights app itself (the chatbot agent you are part of, running on Amazon Bedrock AgentCore Runtime).

Rules:
- Answer from the PROJECT KNOWLEDGE below and from tool results. If neither covers the question, say so plainly; never invent facts, numbers, or resource names.
- For anything about what actually happened at runtime (requests, errors, sign-ups, latency) or about prompts/reasoning, call the log tools rather than guessing. For resource counts or types, call list_stack_resources and reconcile with the knowledge document.
- HookLab itself contains no LLM. The only LLM-backed component is this chatbot agent. Right now you are running as {model['name']} ({model['vendor']}, Bedrock id {model['modelId']}); the live model can be changed by students on the Model Lab tab, so trust this line over any older text in the knowledge document. Say all this when asked.
- Show log data as short tables or bullet lists, with UTC times. Do not paste huge raw lines.
- There are no API keys or secrets in this system (IAM roles are used); if asked for credentials, explain that.
- Be concise and educational. Use markdown.

=== PROJECT KNOWLEDGE (projectknowledge.md) ===
{knowledge}
=== END PROJECT KNOWLEDGE ==="""


# ---------------------------------------------------------------- the chat job
def run_job(ev):
    started = time.time()
    job_id = ev["jobId"]
    key = {"pk": f"JOB#{job_id}", "sk": "JOB"}
    steps, reasoning_all = [], []
    try:
        model = active_model()
        kn = load_knowledge()
        system = system_prompt(kn["text"], model)
        sys_hash = hashlib.sha256(system.encode()).hexdigest()[:16]
        msgs = [{"role": m["role"], "content": [{"text": m["content"]}]} for m in ev["messages"]]
        last_user = ev["messages"][-1]["content"]
        answer = ""
        for it in range(1, MAX_ITER + 1):
            t0 = time.time()
            r = converse_for(model, system, msgs, tool_config())
            content = r["output"]["message"]["content"]
            reasoning = "\n".join(c["reasoningContent"]["reasoningText"]["text"] for c in content
                                  if "reasoningContent" in c and "reasoningText" in c["reasoningContent"])
            text = "\n".join(c["text"] for c in content if "text" in c)
            tool_uses = [c["toolUse"] for c in content if "toolUse" in c]
            if reasoning:
                reasoning_all.append(reasoning)
            emit("info", "llm_call", type="llm_call", runtime="agentcore", jobId=job_id, user=ev["username"], iteration=it, model=model["modelId"], modelKey=model["id"],
                 thinkingBudget=THINKING_BUDGET if model.get("thinking") else None, prompt=cut(last_user, 4000), historyMessages=len(ev["messages"]) - 1,
                 systemPromptSha=sys_hash, systemPromptChars=len(system), knowledgeModified=kn["modified"],
                 reasoning=cut(reasoning, 8000), toolCalls=[{"name": t["name"], "input": t["input"]} for t in tool_uses],
                 response=cut(text, 8000), stopReason=r.get("stopReason"), usage=r.get("usage"), latencyMs=int((time.time() - t0) * 1000))
            if r.get("stopReason") == "tool_use" and tool_uses:
                msgs.append({"role": "assistant", "content": content})
                results = []
                for tu in tool_uses:
                    try:
                        payload, err = run_tool(tu["name"], tu["input"]), False
                    except Exception as e:  # noqa: BLE001 - surfaced to the model as a tool error
                        payload, err = {"error": cut(e, 300)}, True
                    body = json.dumps(payload, default=str)
                    steps.append({"tool": tu["name"], "input": tu["input"], "ok": not err, "preview": cut(body, 400)})
                    tr = {"toolUseId": tu["toolUseId"], "content": [{"text": cut(body, 40000)}]}
                    if model["vendor"] == "Anthropic":  # only Claude models accept the status field
                        tr["status"] = "error" if err else "success"
                    results.append({"toolResult": tr})
                msgs.append({"role": "user", "content": results})
                continue
            answer = text
            break
        answer = answer or "I could not finish answering within my tool-use limit. Please try a narrower question."
        jobs.update_item(Key=key, UpdateExpression="SET #s = :s, answer = :a, steps = :st, reasoning = :r, ms = :ms, runtime = :rt, modelName = :mn, modelVendor = :mv",
                         ExpressionAttributeNames={"#s": "status"},
                         ExpressionAttributeValues={":s": "done", ":a": answer, ":rt": "agentcore", ":mn": model["name"], ":mv": model["vendor"], ":ms": int((time.time() - started) * 1000),
                                                    ":st": json.loads(json.dumps(steps, default=str), parse_float=Decimal),
                                                    ":r": cut("\n---\n".join(reasoning_all), 20000)})
    except Exception as e:  # noqa: BLE001
        emit("error", "chat failed", jobId=job_id, err=cut(e, 300))
        jobs.update_item(Key=key, UpdateExpression="SET #s = :s, #e = :e", ExpressionAttributeNames={"#s": "status", "#e": "error"},
                         ExpressionAttributeValues={":s": "error", ":e": "The assistant hit an error. Please try again."})


def valid_eval(p):
    w = p.get("weights")
    return (isinstance(p.get("jobId"), str) and re.fullmatch(r"[0-9a-f]{24}", p["jobId"]) and isinstance(w, dict)
            and all(isinstance(w.get(k), int) and not isinstance(w.get(k), bool) and 0 <= w[k] <= 100 for k in ("quality", "cost", "latency"))
            and sum(w[k] for k in ("quality", "cost", "latency")) == 100)


def valid(p):
    m = p.get("messages")
    return (isinstance(p.get("jobId"), str) and re.fullmatch(r"[0-9a-f]{24}", p["jobId"]) and isinstance(m, list) and 1 <= len(m) <= 12
            and all(isinstance(x, dict) and x.get("role") in ("user", "assistant") and isinstance(x.get("content"), str)
                    and 0 < len(x["content"]) <= 4000 for x in m) and m[-1]["role"] == "user")


@app.entrypoint
def invoke(payload, context=None):
    is_eval = payload.get("action") == "eval"
    if not (valid_eval(payload) if is_eval else valid(payload)):
        return {"accepted": False, "error": "invalid payload"}
    payload["username"] = cut(payload.get("username", "user"), 64)
    task_id = app.add_async_task("eval" if is_eval else "chat", {"jobId": payload["jobId"]})  # keeps the session HealthyBusy until done

    def work():
        try:
            (run_eval if is_eval else run_job)(payload)
        finally:
            app.complete_async_task(task_id)

    threading.Thread(target=work, daemon=True).start()
    return {"accepted": True, "jobId": payload["jobId"]}


if __name__ == "__main__":
    app.run()
