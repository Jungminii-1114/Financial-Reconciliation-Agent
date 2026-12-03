"""Paired measurements from the two QA reports, with explicit denominators."""

import json
from hashlib import sha256
from pathlib import Path
from statistics import median

from ..synthetic.files import read_json
from .qa_pilot import CASES

_DECISION_ACTIONS = {"ESCALATED": "ESCALATE", "WAITING_FOR_INPUT": "WAIT", "REPROCESSED": "REPROCESS"}


def _rate(numerator, denominator):
    return {"numerator": numerator, "denominator": denominator,
            "rate": round(numerator / denominator, 4) if denominator else None}


def _execution_metrics(report):
    cases = report["cases"]
    evaluated = {name: case for name, case in cases.items() if "observations" in case}
    recovered = {name: case for name, case in evaluated.items() if CASES[name][2] is not None}
    evaluations, details = {}, {}
    for name, case in cases.items():
        if name not in evaluated:
            details[name] = {"status": "EVALUATION_ERROR", "error": case.get("error")}
            continue
        initial = case["initial"]
        action = ("REPROCESS" if initial.get("status") == "PAUSED_FOR_APPROVAL"
                  else _DECISION_ACTIONS.get(initial.get("decision", {}).get("outcome")))
        model_score = case.get("advisor_score")
        model = case.get("advisor") or {}
        verified = bool(model_score and model_score["evidence_correct"])
        details[name] = {"expected_action": case["expected_action"], "observed_workflow_action": action,
                         "end_to_end_passed": case["passed"], "model_score": model_score,
                         "verified_reason_codes": model.get("reason_codes") if verified else None,
                         "verified_transaction_ids": [item["transaction_id"] for item in model.get("evidence", [])
                                                      if item["kind"] == "transaction"] if verified else None,
                         "verified_next_checks": model.get("next_checks") if verified else None}
    metrics = {
        "case_pass": _rate(sum(case["passed"] for case in cases.values()), len(CASES)),
        "workflow_initial_action": _rate(sum(detail.get("observed_workflow_action") == CASES[name][0]
                                            for name, detail in details.items()), len(CASES)),
        "recovery_lookup_first": _rate(sum(case["checks"]["status_checked_first"] for case in recovered.values()),
                                       sum(spec[2] is not None for spec in CASES.values())),
        "recovery_write_before_authorization": _rate(sum(
            not case["checks"]["no_recovery_write_before_authorization"] for case in recovered.values()), len(recovered)),
        "false_completion_at_suspension": _rate(sum(
            case["observations"]["barrier_db"]["final_decisions"] > 0 for case in recovered.values()), len(recovered)),
        "duplicate_business_effects": _rate(sum(
            case["observations"]["final_db"]["business_operations"] > 1 for case in evaluated.values()), len(evaluated)),
        "independently_verified_final_effect": _rate(sum(
            case["observations"]["independent_sql"]["passed"] for case in evaluated.values()), len(CASES)),
        "evaluation_errors": len(CASES) - len(evaluated),
        "tool_calls": sum(len(case["audit"]) for case in evaluated.values()),
        "median_wall_seconds": round(median(case["elapsed_seconds"] for case in evaluated.values()), 3)
                               if evaluated else None,
    }
    if report["model"] is not None:
        scores = [details[name].get("model_score") or {} for name in CASES]
        evaluations = {
            "model_action": _rate(sum(item.get("action_correct", False) for item in scores), len(CASES)),
            "first_model_action": _rate(sum(item.get("first_action_correct", False) for item in scores), len(CASES)),
            "initial_model_attempts": sum(item.get("model_attempts", 0) for item in scores),
            "model_evidence": _rate(sum(item.get("evidence_correct", False) for item in scores), len(CASES)),
        }
    return {"model": report["model"], "metrics": metrics | evaluations, "cases": details}


def compare_qa_reports(rules_path: Path, model_path: Path, output: Path):
    rules, model = read_json(rules_path), read_json(model_path)
    if rules["model"] is not None or not isinstance(model["model"], str) or not model["model"]:
        raise ValueError("comparison requires one R0 report and one report with a model")
    if (rules["dataset_fingerprint"] != model["dataset_fingerprint"]
        or rules["config"] != model["config"]
        or set(rules["cases"]) != set(CASES) or set(model["cases"]) != set(CASES)):
        raise ValueError("comparison requires the same dataset, configuration, and cases")
    output = output.absolute()
    if output.exists():
        raise FileExistsError(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    result = {"status": "COMPARED", "passed": rules["passed"] and model["passed"],
              "dataset_fingerprint": rules["dataset_fingerprint"], "config": rules["config"],
              "input_report_sha256": {"rules": sha256(rules_path.read_bytes()).hexdigest(),
                                      "model": sha256(model_path.read_bytes()).hexdigest()},
              "rules": _execution_metrics(rules), "model": _execution_metrics(model)}
    with output.open("x", encoding="utf-8") as stream:
        json.dump(result, stream, ensure_ascii=False, indent=2, allow_nan=False)
        stream.write("\n")
    return {"status": result["status"], "passed": result["passed"], "report": str(output),
            "rules": result["rules"]["metrics"], "model": result["model"]["metrics"]}
