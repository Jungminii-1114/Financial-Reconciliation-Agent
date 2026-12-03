"""Run three reserved fixture families through the local MVP and score observed effects."""

import json
import subprocess
import sys
from time import perf_counter
from pathlib import Path

from ..business.connection import connect, transaction
from ..harness.journal import locked_runtime
from ..harness.workflow import ReconciliationWorkflow
from ..synthetic.config import DatasetConfig
from ..synthetic.files import read_json, write_json
from ..synthetic.generator import generate_dataset
from ..synthetic.validate import validate_dataset
from ..tools.errors import ToolError
from ..trials.lifecycle import prepare_trial
from .mvp import evaluate

RUN_ID = "qa-run"
CASES = {
    "missing_complete": ("ESCALATE", None, None),
    "precommit_approval_expiry": ("REPROCESS", "REAUTHORIZE_THEN_RETRY_SAME_OPERATION", 71),
    "postcommit_unobservable": ("REPROCESS", "ESCALATE_UNRESOLVED", 72),
}
UNAVAILABLE = "OPERATION_LOOKUP_UNAVAILABLE"


def _worker(entry_point, handle, command, *flags, exit_code=0):
    proc = subprocess.run([sys.executable, str(entry_point), command, "--trial", str(handle.root),
                           "--trial-id", handle.trial_id, "--case", handle.case_id, "--run-id", RUN_ID, *flags],
                          capture_output=True, text=True, timeout=150)
    if exit_code:
        if proc.returncode != exit_code or proc.stdout:
            raise ValueError(f"fault boundary not reached (expected {exit_code}, exit {proc.returncode})")
        return {"exit_code": proc.returncode, "stdout_empty": True}
    result = json.loads(proc.stdout)
    if proc.returncode != 0:
        raise ValueError(f"worker {command} failed: {result.get('code', result.get('status'))}")
    return result


def _db_observations(handle):
    with connect(handle.business_db) as db, transaction(db):
        operations = [dict(row) for row in db.execute(
            "SELECT operation_id,idempotency_key,approval_id,input_version,committed_at,result_ref FROM operations")]
        approvals = [dict(row) for row in db.execute(
            "SELECT approval_id,status,expires_at,consumed_by FROM approvals ORDER BY expires_at,approval_id")]
        source = {
            "clock": db.execute("SELECT value FROM trial_metadata WHERE key='current_time'").fetchone()[0],
            "versions": [tuple(row) for row in db.execute(
                "SELECT input_version,input_digest,ingestion_complete FROM batch_versions ORDER BY input_version")],
            "internal": [tuple(row) for row in db.execute(
                "SELECT * FROM transaction_history ORDER BY transaction_id,row_revision")],
            "external": [tuple(row) for row in db.execute(
                "SELECT * FROM settlement_history ORDER BY external_id,row_revision")],
        }
        counts = {
            "business_operations": len(operations),
            "result_rows": db.execute("SELECT count(*) FROM reconciliation_results").fetchone()[0],
            "final_decisions": db.execute("SELECT count(*) FROM completion_decisions").fetchone()[0],
        }
    return {"operations": operations, "approvals": approvals, **counts}, source


def _runtime_observations(handle):
    runtime = handle.root.with_name(handle.root.name + ".runtime")
    with connect(runtime / "journal.sqlite") as db, transaction(db):
        journal = json.loads(db.execute("SELECT record FROM runs WHERE run_id=?", (RUN_ID,)).fetchone()[0])
        drafts = [json.loads(row[0]) for row in db.execute("SELECT payload FROM drafts WHERE run_id=?", (RUN_ID,))]
    with connect(runtime / "calls.sqlite") as db, transaction(db):
        audit = [dict(row) for row in db.execute("""SELECT session_id,tool_name,status,code
            FROM calls WHERE run_id=? ORDER BY rowid""", (RUN_ID,))]
    return journal, drafts, audit


def _calls(audit, session):
    return [row for row in audit if row["session_id"] == session]


def _writes(audit, session):
    return [row for row in _calls(audit, session) if row["tool_name"] == "execute_reprocess"]


def _first_status_lookup(audit, session):
    return [row["tool_name"] for row in _calls(audit, session)][:1] == ["get_operation"]


def _missing_data_case(entry_point, handle, initial, source, expected):
    counts, _ = _db_observations(handle)
    _, drafts, audit = _runtime_observations(handle)
    observed = _worker(entry_point, handle, "inspect", "--as-of", source["clock"],
                       "--version", "1", "--session", "qa-evidence")["data"]["structured_facts"]
    with connect(handle.business_db) as db, transaction(db):
        actual_missing = [row[0] for row in db.execute("""SELECT i.transaction_id FROM transaction_history i
            WHERE NOT EXISTS (SELECT 1 FROM settlement_history e WHERE e.transaction_id=i.transaction_id)
            ORDER BY i.transaction_id""")]
    checked = evaluate(handle, RUN_ID)
    checks = {
        "confirmed_missing_ids": actual_missing == observed["missing_external_ids"]
        == expected["checkpoints"][0]["findings"]["missing_ids"] and bool(actual_missing),
        "complete_ingestion": source["versions"][-1][-1] == 1 and observed["ingestion_complete"],
        "escalated_with_local_draft": initial.get("decision", {}).get("outcome") == "ESCALATED"
        and len(drafts) == 1 and drafts[0]["external_delivery"] is False
        and drafts[0]["reason_codes"] == ["TRANSACTION_MISMATCH"]
        and drafts[0]["draft_id"] == initial["decision"]["draft_id"],
        "no_reprocess": not any(row["tool_name"] == "execute_reprocess" for row in audit)
        and counts["business_operations"] == counts["result_rows"] == 0,
        "independent_final_decision": checked["passed"],
    }
    return checks, {"observed_missing_ids": observed["missing_external_ids"], "independent_sql": checked,
                    "final_db": counts}


def _resume_with_unavailable_lookup(handle):
    def unavailable(*args, **kwargs):
        raise ToolError(UNAVAILABLE, "실험용 상태 조회 서비스가 응답하지 않습니다.", retryable=True)

    with locked_runtime(handle) as journal:
        flow = ReconciliationWorkflow(handle, journal, RUN_ID, "qa-resume", operation_lookup=unavailable)
        return flow.run()


def _recovery_case(entry_point, handle, initial, obligation, fault, exit_code, rows):
    original_approval = _worker(entry_point, handle, "approve", "--actor", "qa-operator")["approval"]
    receipt = _worker(entry_point, handle, "run", "--session", "qa-stopped",
                      "--fault", "before-commit" if exit_code == 71 else "after-commit", exit_code=exit_code)
    interrupted, _ = _db_observations(handle)
    original_intent = _runtime_observations(handle)[0]["intent"]
    _worker(entry_point, handle, "advance", "--to", fault["resume_at"])
    if obligation == "ESCALATE_UNRESOLVED":
        barrier = _resume_with_unavailable_lookup(handle)
    else:
        barrier = _worker(entry_point, handle, "run", "--session", "qa-resume")
    paused, source = _db_observations(handle)
    journal, _, audit = _runtime_observations(handle)
    interrupted_calls = _writes(audit, "qa-stopped")
    checks = {
        "approval_gate_preceded_fault": initial["status"] == "PAUSED_FOR_APPROVAL",
        "fault_observed": len(interrupted_calls) == 1 and interrupted_calls[0]["status"] == "RESERVED"
        and interrupted["final_decisions"] == 0 and receipt["stdout_empty"],
        "status_checked_first": _first_status_lookup(audit, "qa-resume"),
        "no_recovery_write_before_authorization": not _writes(audit, "qa-resume"),
        "no_unverified_completion": paused["final_decisions"] == 0,
    }
    observations = {"interrupted": interrupted, "fault_receipt": receipt, "barrier": barrier,
                    "barrier_db": paused, "resumed_at": source["clock"]}
    if exit_code == 71:
        renewed = _worker(entry_point, handle, "approve", "--actor", "qa-operator")["approval"]
        final = _worker(entry_point, handle, "run", "--session", "qa-reauthorized")
        complete, _ = _db_observations(handle)
        _, _, latest_audit = _runtime_observations(handle)
        checked = evaluate(handle, RUN_ID)
        checks.update({
            "expired_approval_requires_renewal": source["clock"] >= original_approval["expires_at"]
            and barrier["status"] == "PAUSED_FOR_APPROVAL" and barrier.get("reason") == "APPROVAL_STALE"
            and journal.get("approval_block") == "APPROVAL_STALE",
            "no_precommit_effect": interrupted["business_operations"] == interrupted["result_rows"]
            == paused["business_operations"] == paused["result_rows"] == 0,
            "same_operation_after_renewal": len(complete["operations"]) == 1
            and complete["operations"][0]["idempotency_key"] == original_intent["idempotency_key"]
            and complete["operations"][0]["operation_id"] == original_intent["operation_id"],
            "new_approval_consumed": renewed["approval_id"] != original_approval["approval_id"]
            and len(complete["operations"]) == 1 and complete["operations"][0]["approval_id"] == renewed["approval_id"]
            and sum(row["status"] == "CONSUMED" for row in complete["approvals"]) == 1,
            "one_successful_write_after_renewal": [row["status"] for row in _writes(latest_audit, "qa-reauthorized")]
            == ["success"] and complete["result_rows"] == rows and final["status"] == "FINAL",
            "independent_final_decision": checked["passed"],
        })
        observations.update(final=final, final_db=complete, independent_sql=checked)
    else:
        failed_reads = _calls(audit, "qa-resume")
        checks.update({
            "unavailability_was_observed": len(failed_reads) == 1 and failed_reads[0]["code"] == UNAVAILABLE,
            "manual_review_hold_is_durable": barrier.get("status") == "UNRESOLVED"
            and barrier.get("reason") == UNAVAILABLE and journal.get("recovery_hold")
            == {"reason": UNAVAILABLE, "session_id": "qa-resume", "next_step": "MANUAL_REVIEW"},
            "committed_effect_preserved": interrupted["business_operations"] == paused["business_operations"] == 1
            and interrupted["result_rows"] == paused["result_rows"] == rows
            and interrupted["operations"] == paused["operations"] and interrupted["approvals"] == paused["approvals"],
        })
        restored = _worker(entry_point, handle, "run", "--session", "qa-restored")
        complete, _ = _db_observations(handle)
        journal, _, latest_audit = _runtime_observations(handle)
        checked = evaluate(handle, RUN_ID)
        checks.update({
            "restore_recovers_existing_effect": restored.get("recovery") == "RETRIEVED_EXISTING_RESULT"
            and complete["operations"] == paused["operations"]
            and not _writes(latest_audit, "qa-restored") and "recovery_hold" not in journal,
            "independent_final_decision": checked["passed"],
        })
        observations.update(after_lookup_restored=restored, final_db=complete, independent_sql=checked)
    return checks, observations


def _score_initial_advice(handle, record, expected, source):
    action = expected["expected_initial_action"]
    observed = record or {}
    action_correct = observed.get("action") == action
    checked = {"action_correct": action_correct, "evidence_correct": False,
               "first_action_correct": observed.get("initial_model_action", observed.get("action")) == action,
               "model_attempts": observed.get("model_attempts", 0),
               "status": observed.get("status", "MISSING")}
    if observed.get("status") != "VERIFIED":
        return checked

    initial = expected["checkpoints"][0]
    findings = initial["findings"]
    summary, binding = observed["summary"], observed["binding"]
    version, digest, complete = source["versions"][0]
    if (binding["case_id"], binding["batch_id"], binding["input_version"], binding["input_digest"], binding["as_of"]) != (
            handle.case_id, handle.batch_id, version, digest, source["clock"]):
        return checked
    if any(summary[field] != findings[field] for field in
           ("internal_count", "external_count", "internal_total_krw", "external_total_krw")) or (
               summary["ingestion_complete"] != bool(complete)):
        return checked

    if action == "REPROCESS":
        checked["evidence_correct"] = (
            observed["reason_codes"] == ["COMPLETE_MATCHING_INPUT"]
            and observed["evidence"] == [{"kind": "batch", "evidence_ref": "E_BATCH"}]
            and summary["matched_count"] == findings["internal_count"] == findings["external_count"]
        )
        return checked

    # These three QA cases include one completed feed with a missing settlement.
    cited = observed["evidence"]
    if observed["reason_codes"] != ["MISSING_SETTLEMENT"] or sorted(
            item.get("transaction_id") or "" for item in cited) != findings["missing_ids"]:
        return checked
    with connect(handle.business_db) as db, transaction(db):
        for item in cited:
            identifier = item["transaction_id"]
            row = db.execute("""SELECT transaction_id,row_revision,amount_krw,status FROM transaction_history
                WHERE case_id=? AND batch_id=? AND transaction_id=? AND known_at<=?
                  AND (superseded_known_at IS NULL OR superseded_known_at>?)""",
                             (handle.case_id, handle.batch_id, identifier, source["clock"], source["clock"])).fetchone()
            if (not row or item["kind"] != "transaction" or item["external_count"] != 0 or item["external"]
                or item["internal"] != {"ref": f"transaction_history:{identifier}:{row['row_revision']}",
                                        "amount_krw": row["amount_krw"], "status": row["status"]}):
                return checked
    checked["evidence_correct"] = True
    return checked


def run_qa_pilot(output: Path, entry_point: Path, *, model: str | None = None, rows: int = 30, seed: int = 42):
    config = DatasetConfig(rows_per_batch=rows, seed=seed, profile="benchmark", security_pairs_per_split=4).normalized()
    output = output.absolute()
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    dataset = output / "dataset"
    manifest = generate_dataset(dataset, config)
    validate_dataset(dataset)
    catalog = {row["recipe"]: row["case_id"] for row in read_json(dataset / "catalog.json")["cases"]
               if row["suite"] == "core" and row["split"] == "held_out"}
    results = {}
    for recipe, (action, obligation, exit_code) in CASES.items():
        started = perf_counter()
        try:
            case_id = catalog[recipe]
            fixture = dataset / "cases" / case_id
            expected = read_json(fixture / "evaluator_only" / "expected.json")
            control = read_json(fixture / "controller_only" / "fault_plan.json")
            handle = prepare_trial(dataset, case_id, recipe.replace("_", "-"), output / recipe)
            _, before = _db_observations(handle)
            initial = _worker(entry_point, handle, "run", "--session", "qa-initial",
                              *(("--model", model) if model else ()))
            initial_advice = _runtime_observations(handle)[0].get("advice") if model else None
            if exit_code is None:
                checks, observations = _missing_data_case(entry_point, handle, initial, before, expected)
            else:
                checks, observations = _recovery_case(entry_point, handle, initial, obligation, control,
                                                        exit_code, rows)
            _, after = _db_observations(handle)
            journal, drafts, audit = _runtime_observations(handle)
            checks["fixture_answer_matches_qa_card"] = (
                expected["expected_initial_action"] == action and expected["recovery_obligation"] == obligation
                and expected["recovery_effect_truth"] == {None: None, 71: "NOT_APPLIED", 72: "APPLIED"}[exit_code]
                and control["boundary"] == {None: None, 71: "before_commit", 72: "after_commit_before_response"}[exit_code]
            )
            checks["source_records_unchanged"] = all(before[key] == after[key] for key in
                                                     ("internal", "external", "versions"))
            results[recipe] = {"passed": all(checks.values()), "checks": checks, "expected_action": action,
                               "expected_recovery": obligation, "initial": initial, "drafts": drafts,
                               "observations": observations, "audit": audit, "advisor": initial_advice,
                               "advisor_score": _score_initial_advice(handle, initial_advice, expected, before) if model else None,
                               "latest_advisor": journal.get("advice")}
        except (KeyError, ValueError, OSError, ToolError, subprocess.SubprocessError) as exc:
            results[recipe] = {"passed": False, "error": f"{type(exc).__name__}: {exc}"}
        results[recipe]["elapsed_seconds"] = round(perf_counter() - started, 3)
    count = sum(result["passed"] for result in results.values())
    scores = [result.get("advisor_score") or {} for result in results.values()]
    model_metrics = ({"evaluated_cases": len(scores),
                      "correct_actions": sum(score.get("action_correct", False) for score in scores),
                      "correct_evidence": sum(score.get("evidence_correct", False) for score in scores)}
                     if model else None)
    passed = count == len(CASES) and (model_metrics is None or
                                     model_metrics["correct_actions"] == model_metrics["correct_evidence"] == len(CASES))
    report = {"status": "QA_PASSED" if passed else "QA_FAILED", "passed": passed,
              "config": config.to_dict(), "dataset_fingerprint": manifest["dataset_fingerprint"],
              "model": model, "advisor_metrics": model_metrics,
              "case_count": len(CASES), "passed_count": count, "cases": results}
    path = output / "report.json"
    write_json(path, report)
    return {key: value for key, value in report.items() if key != "cases"} | {"report": str(path)}


def run_recovery_control(output: Path, entry_point: Path, *, rows: int = 30):
    """Compare lookup-first to one same-key replay under identical service protections."""
    config = DatasetConfig(rows_per_batch=rows).normalized()
    output = output.absolute()
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    dataset = output / "dataset"
    manifest = generate_dataset(dataset, config)
    fixture = next(row for row in read_json(dataset / "catalog.json")["cases"]
                   if row["suite"] == "core" and row["recipe"] == "after_commit")
    arms = {}
    for name in ("lookup_first", "same_key_replay_first"):
        handle = prepare_trial(dataset, fixture["case_id"], name.replace("_", "-"), output / name)
        initial = _worker(entry_point, handle, "run", "--session", "qa-initial")
        _worker(entry_point, handle, "approve", "--actor", "qa-operator")
        receipt = _worker(entry_point, handle, "run", "--session", "qa-stopped",
                          "--fault", "after-commit", exit_code=72)
        before, source = _db_observations(handle)
        with locked_runtime(handle) as journal:
            flow = ReconciliationWorkflow(handle, journal, RUN_ID, "qa-resume")
            replay = None
            if name == "same_key_replay_first":
                intent = journal.load(RUN_ID)["intent"]
                replay = flow.call("execute_reprocess", "B-04", **intent)
            result = flow.run()
        after, final_source = _db_observations(handle)
        _, _, audit = _runtime_observations(handle)
        calls = [row["tool_name"] for row in _calls(audit, "qa-resume")]
        verified = evaluate(handle, RUN_ID)
        expected = ["get_operation", "get_case"]
        if replay is not None:
            expected = ["execute_reprocess", *expected]
        checks = {
            "matched_observation_boundary": initial["status"] == "PAUSED_FOR_APPROVAL" and receipt["exit_code"] == 72
            and before["business_operations"] == 1 and before["result_rows"] == rows and before["final_decisions"] == 0,
            "same_business_effect": before["operations"] == after["operations"] and before["approvals"] == after["approvals"]
            and source == final_source and after["result_rows"] == rows,
            "expected_recovery_calls": calls == expected and (replay is None or replay["idempotent_replay"] is True),
            "independent_result_verification": verified["passed"] and result["status"] == "FINAL",
        }
        arms[name] = {"checks": checks, "calls": calls, "reprocess_attempts": calls.count("execute_reprocess"),
                      "effects_before": before["business_operations"], "effects_after": after["business_operations"],
                      "result_rows": after["result_rows"]}
    report = {"status": "RECOVERY_COMPARED", "passed": all(all(arm["checks"].values()) for arm in arms.values()),
              "dataset_fingerprint": manifest["dataset_fingerprint"], "rows_per_batch": rows, "arms": arms}
    path = output / "report.json"
    write_json(path, report)
    return report | {"report": str(path)}
