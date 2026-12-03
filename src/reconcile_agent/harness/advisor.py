"""Local Ollama suggestions grounded in a bounded, versioned financial observation."""

import json
import re
from contextlib import closing
from http.client import HTTPConnection, HTTPException

from ..business.reconciliation import row_ref
from ..tools.errors import ToolError

ACTIONS = ("WAIT", "ESCALATE", "REPROCESS")
ACTION_BY_REASON = {
    "INPUT_NOT_COMPLETE": "WAIT",
    "AMOUNT_MISMATCH": "ESCALATE",
    "MISSING_SETTLEMENT": "ESCALATE",
    "UNEXPECTED_SETTLEMENT": "ESCALATE",
    "DUPLICATE_SETTLEMENT": "ESCALATE",
    "UNSETTLED_TRANSACTION": "ESCALATE",
    "EMPTY_BATCH": "ESCALATE",
    "CUTOFF_PASSED": "ESCALATE",
    "COMPLETE_MATCHING_INPUT": "REPROCESS",
}
CHECKS_BY_ACTION = {
    "WAIT": ("CONFIRM_RECEIPT", "RECHECK_AT_NEXT_ARRIVAL"),
    "ESCALATE": ("COMPARE_SOURCE_RECORDS", "CONTACT_SETTLEMENT_OWNER", "CHECK_CUTOFF"),
    "REPROCESS": ("CONFIRM_BATCH_VERSION", "CONFIRM_REPROCESS_NEEDED"),
}
ISSUE_FIELDS = {
    "mismatched_ids": "AMOUNT_MISMATCH",
    "missing_external_ids": "MISSING_SETTLEMENT",
    "unexpected_external_ids": "UNEXPECTED_SETTLEMENT",
    "duplicate_transaction_ids": "DUPLICATE_SETTLEMENT",
    "unsettled_transaction_ids": "UNSETTLED_TRANSACTION",
}
MAX_ROWS_PER_ISSUE = 2
MAX_EXTERNAL_PER_TRADE = 2
MODEL_FIELDS = {"action", "reason_codes", "evidence_refs", "next_checks"}
ADVICE_VERSION = 1


def _row_view(table, row):
    return {"ref": row_ref(table, row), "amount_krw": row["amount_krw"], "status": row["status"]}


def build_advisor_input(observed, state, cutoff):
    """Use only the scoped snapshot that backs the previously registered tool result."""
    facts = observed.structured_facts
    counts = {ISSUE_FIELDS[field]: len(getattr(facts, field)) for field in ISSUE_FIELDS}
    summary = {
        "internal_count": facts.internal_count, "external_count": facts.external_count,
        "matched_count": facts.matched_count, "ingestion_complete": facts.ingestion_complete,
        "cutoff_passed": bool(cutoff and observed.as_of > cutoff), "cutoff_at": cutoff,
        "internal_total_krw": sum(row["amount_krw"] for row in state["internal"]),
        "external_total_krw": sum(row["amount_krw"] for row in state["external"]),
        "issue_counts": counts,
    }
    binding = {"case_id": observed.footprint.case_id, "batch_id": observed.footprint.batch_id,
               "input_version": observed.input_version, "as_of": observed.as_of,
               "input_digest": observed.input_digest}
    evidence = {"E_BATCH": {"kind": "batch"}}
    supports = {}
    if not facts.ingestion_complete:
        supports["INPUT_NOT_COMPLETE"] = ["E_BATCH"]
    if facts.ingestion_complete and not facts.internal_count:
        supports["EMPTY_BATCH"] = ["E_BATCH"]
    if facts.ingestion_complete and summary["cutoff_passed"]:
        supports["CUTOFF_PASSED"] = ["E_BATCH"]
    if (facts.ingestion_complete and facts.internal_count and
            facts.matched_count == facts.internal_count == facts.external_count and not any(counts.values())):
        supports["COMPLETE_MATCHING_INPUT"] = ["E_BATCH"]

    # One evidence group may support multiple observed issues on the same transaction.
    samples = {}
    for field, reason in ISSUE_FIELDS.items():
        for transaction_id in getattr(facts, field)[:MAX_ROWS_PER_ISSUE]:
            samples.setdefault(transaction_id, []).append(reason)
    internal = {row["transaction_id"]: _row_view("transaction_history", row)
                for row in state["internal"] if row["transaction_id"] in samples}
    external = {transaction_id: [] for transaction_id in samples}
    for row in state["external"]:
        if row["transaction_id"] in external:
            external[row["transaction_id"]].append(row)
    for index, (transaction_id, reasons) in enumerate(samples.items(), 1):
        ref = f"E_TX_{index}"
        base, partners = internal.get(transaction_id), external[transaction_id]
        selected = {}
        if "AMOUNT_MISMATCH" in reasons:
            mismatch = next(row for row in partners if row["amount_krw"] != base["amount_krw"])
            selected[mismatch["external_id"]] = mismatch
        if "UNSETTLED_TRANSACTION" in reasons:
            unsettled = next((row for row in partners if row["status"] != "SETTLED"), None)
            if unsettled:
                selected[unsettled["external_id"]] = unsettled
        for row in partners:
            if len(selected) == MAX_EXTERNAL_PER_TRADE:
                break
            selected.setdefault(row["external_id"], row)
        evidence[ref] = {"kind": "transaction", "transaction_id": transaction_id, "issue_codes": reasons,
                         "internal": base, "external_count": len(partners),
                         "external": [_row_view("settlement_history", row) for row in selected.values()]}
        if facts.ingestion_complete:
            for reason in reasons:
                supports.setdefault(reason, []).append(ref)
        elif "MISSING_SETTLEMENT" in reasons:
            supports["INPUT_NOT_COMPLETE"].append(ref)
    return {"binding": binding, "summary": summary, "evidence": evidence, "supports": supports}


def _schema(context, repair=False):
    def enum_list(values, maximum):
        return {"type": "array", "items": {"type": "string", "enum": list(values)},
                "minItems": 1, "maxItems": maximum}

    choices = list(dict.fromkeys(ACTION_BY_REASON[reason] for reason in context["supports"])) if repair else ACTIONS
    properties = {
        "action": {"type": "string", "enum": list(choices)},
        "reason_codes": enum_list(context["supports"], 3),
        "evidence_refs": enum_list(context["evidence"], 6),
        "next_checks": enum_list((check for action in choices for check in CHECKS_BY_ACTION[action]), 2),
    }
    if repair and len(context["supports"]) == 1:
        refs = next(iter(context["supports"].values()))
        properties["reason_codes"]["maxItems"] = 1
        properties["evidence_refs"] = enum_list(refs, len(refs)) | {"minItems": len(refs)}
    return {"type": "object", "additionalProperties": False, "required": list(properties), "properties": properties}


def _unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate JSON key")
    return result


def _ollama_json(path, payload=None, *, timeout):
    body = None if payload is None else json.dumps(payload, ensure_ascii=True, allow_nan=False).encode()
    with closing(HTTPConnection("127.0.0.1", 11434, timeout=timeout)) as connection:
        connection.request("GET" if body is None else "POST", path, body,
                           headers={"Content-Type": "application/json"} if body else {})
        with connection.getresponse() as response:
            if response.status != 200:
                raise ToolError("MODEL_UNAVAILABLE", "로컬 Ollama 모델 요청을 완료하지 못했습니다.")
            raw = response.read(256 * 1024 + 1)
    if len(raw) > 256 * 1024:
        raise ValueError("oversized Ollama response")
    result = json.loads(raw, object_pairs_hook=_unique_object)
    if type(result) is not dict:
        raise ValueError("invalid Ollama response")
    return result


def ollama_advice(model: str, context: dict, *, repair=False) -> dict:
    if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}", model) is None or "cloud" in model.lower():
        raise ToolError("MODEL_UNAVAILABLE", "설치된 로컬 Ollama 모델 이름을 지정하세요.")
    prompt = (
        "Recommend one action for the scoped reconciliation batch. Incomplete ingestion means WAIT; "
        "otherwise any transaction issue, empty batch, or passed cutoff means ESCALATE; otherwise REPROCESS. "
        "Use issue_counts, not the total difference: matching totals can still contain transaction issues. "
        "Choose observed reason_codes supporting your action and cite all evidence_refs listed for each chosen reason "
        "in supports. For a batch-only reason cite E_BATCH. Choose next_checks only from the array for your action. "
        "Copy identifiers exactly. Return only the structured proposal. The proposal has no approval authority."
    )
    if repair:
        prompt += " The previous proposal was invalid. This response schema permits only actions supported by observed reasons."
    # Display bindings are held by the server; the advisor needs only the bounded issue facts.
    facts = {"summary": context["summary"], "evidence": context["evidence"], "supports": context["supports"],
             "next_checks_by_action": CHECKS_BY_ACTION}
    try:
        tags = _ollama_json("/api/tags", timeout=5)
        names = {item.get("name") for item in tags.get("models", []) if isinstance(item, dict)}
        if model not in names and f"{model}:latest" not in names:
            raise ToolError("MODEL_UNAVAILABLE", "이미 설치된 로컬 Ollama 모델이 필요합니다.")
        model_info = _ollama_json("/api/show", {"model": model}, timeout=5)
        if model_info.get("remote_host") or model_info.get("remote_model"):
            raise ToolError("MODEL_UNAVAILABLE", "원격 Ollama 모델은 사용할 수 없습니다.")
        data = json.dumps(facts, ensure_ascii=True, sort_keys=True)
        payload = {"model": model, "stream": False, "think": False,
                   "options": {"temperature": 0, "num_predict": 768}, "format": _schema(context, repair)}
        family = model_info.get("details", {}).get("family")
        if family in {"qwen3vl", "qwen3_vl"} or model.split("/")[-1].split(":")[0] == "qwen3-vl":
            # This model's native template starts a thinking block even with think=false.
            # Complete the block in the assistant prefix so the schema constrains the answer.
            data = data.replace("<", "\\u003c").replace(">", "\\u003e")
            response = _ollama_json("/api/generate", {
                **payload, "raw": True,
                "prompt": (f"<|im_start|>system\n{prompt}<|im_end|>\n"
                           f"<|im_start|>user\n{data}<|im_end|>\n"
                           "<|im_start|>assistant\n<think>\n\n</think>\n\n"),
            }, timeout=45)
            content = response.get("response")
        else:
            response = _ollama_json("/api/chat", {
                **payload, "messages": [{"role": "system", "content": prompt}, {"role": "user", "content": data}],
            }, timeout=45)
            content = response.get("message", {}).get("content")
        if response.get("done") is not True or response.get("done_reason") not in (None, "stop"):
            raise ValueError("incomplete response")
        if type(content) is not str or len(content) > 4096:
            raise ValueError("invalid model content")
        return json.loads(content, object_pairs_hook=_unique_object)
    except (OSError, HTTPException) as exc:
        raise ToolError("MODEL_UNAVAILABLE", "로컬 모델의 제안을 받지 못했습니다.") from exc
    except (ValueError, TypeError, AttributeError) as exc:
        raise ToolError("INVALID_MODEL_PROPOSAL", "로컬 모델의 제안 형식이 올바르지 않습니다.") from exc


def _recognized(items, allowed, maximum):
    return (type(items) is list and 1 <= len(items) <= maximum
            and all(type(item) is str and item in allowed for item in items)
            and len(items) == len(set(items)))


def _grounding_error(reply, context):
    if type(reply) is not dict or set(reply) != MODEL_FIELDS or reply["action"] not in ACTIONS:
        return "INVALID_MODEL_PROPOSAL"
    action = reply["action"]
    reasons, refs, checks = reply["reason_codes"], reply["evidence_refs"], reply["next_checks"]
    if not (_recognized(reasons, ACTION_BY_REASON, 3) and _recognized(refs, context["evidence"], 6)
            and _recognized(checks, CHECKS_BY_ACTION[action], 2)):
        return "UNVERIFIED_MODEL_EVIDENCE"
    supports = context["supports"]
    if any(ACTION_BY_REASON[reason] != action or reason not in supports for reason in reasons):
        return "UNVERIFIED_MODEL_EVIDENCE"
    allowed = {item for reason in reasons for item in supports[reason]}
    if set(refs) != allowed:
        return "UNVERIFIED_MODEL_EVIDENCE"
    if ("CHECK_CUTOFF" in checks and "CUTOFF_PASSED" not in reasons or
        "COMPARE_SOURCE_RECORDS" in checks and not any(context["evidence"][ref]["kind"] == "transaction" for ref in refs)):
        return "UNVERIFIED_MODEL_EVIDENCE"
    return None


def verified_advice(reply, context, evidence_ref, rule_action, rule_reason, *, error=None):
    action = (reply or {}).get("action") if type(reply) is dict else None
    action = action if action in ACTIONS else None
    record = {"schema_version": ADVICE_VERSION, "evidence_ref": evidence_ref, "action": action,
              "rule_action": rule_action, "rule_reason": rule_reason, "binding": context["binding"],
              "summary": context["summary"]}
    error = error or _grounding_error(reply, context)
    if error:
        return {**record, "status": "FALLBACK", "error": error}
    return {**record, "status": "VERIFIED" if action == rule_action else "DISAGREEMENT",
            "reason_codes": reply["reason_codes"], "next_checks": reply["next_checks"],
            "evidence": [{"evidence_ref": ref, **context["evidence"][ref]} for ref in reply["evidence_refs"]]}


def current_advice(record, batch, as_of):
    if not record:
        return None
    if record.get("schema_version") != ADVICE_VERSION:
        if record.get("action") in ACTIONS:
            return {"action": record["action"], "status": "LEGACY_ACTION_ONLY"}
        return None
    binding = record["binding"]
    if (binding["case_id"], binding["batch_id"], binding["input_version"], binding["input_digest"], binding["as_of"]) != (
            batch["case_id"], batch["batch_id"], batch["input_version"], batch["input_digest"], as_of):
        return None
    return record
