from pathlib import Path
import json
import sqlite3
import tempfile
import unittest

from _support import ROOT
from reconcile_agent.web_workspace import DEFAULT_WEB_ROWS, WebWorkspace, WorkspaceError


class WebWorkspaceTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.worker = ROOT / "scripts" / "mvp.py"
        self.workspace = WebWorkspace(self.root, self.worker)

    def act(self, state, action):
        result = self.workspace.act(state["id"], action, state["revision"])
        return result["case"]

    def test_interruption_survives_reload_and_recovery_uses_existing_effect(self):
        clean = self.workspace.case("after_commit")
        pending = self.act(clean, "start")
        self.assertEqual(pending["stage"], "PAUSED_FOR_APPROVAL")
        self.assertEqual(pending["operations"], [])
        self.assertEqual(pending["approvals"], [])
        with self.assertRaises(WorkspaceError) as stale:
            self.act(clean, "start")
        self.assertEqual(stale.exception.code, "STATE_CHANGED")
        with self.assertRaises(WorkspaceError) as unapproved:
            self.act(pending, "interrupt")
        self.assertEqual(unapproved.exception.code, "ACTION_UNAVAILABLE")
        approved = self.act(pending, "approve")
        self.assertEqual(approved["approvals"][0]["status"], "APPROVED")
        stopped = self.workspace.act(approved["id"], "interrupt", approved["revision"])
        self.assertEqual(stopped["last_action"]["exit_code"], 72)
        self.workspace = WebWorkspace(self.root, self.worker)
        interrupted = self.workspace.case("after_commit")
        self.assertEqual(interrupted["stage"], "INTERRUPTED")
        self.assertEqual(len(interrupted["operations"]), 1)
        self.assertIsNone(interrupted["decision"])
        recovered = self.act(interrupted, "resume")
        self.assertEqual(recovered["decision"]["result_ref"], interrupted["operations"][0]["result_ref"])
        self.assertEqual(len(recovered["operations"]), 1)
        self.assertEqual(recovered["result_count"], DEFAULT_WEB_ROWS)
        self.assertTrue(recovered["evaluation"]["passed"])
        session = recovered["audit"][-1]["session_id"]
        self.assertEqual([call["tool_name"] for call in recovered["audit"] if call["session_id"] == session],
                         ["get_operation", "get_case"])

    def test_input_arrival_creates_a_new_run_and_preserves_prior_decision(self):
        waiting = self.act(self.workspace.case("delayed_arrival"), "start")
        self.assertEqual(waiting["decision"]["outcome"], "WAITING_FOR_INPUT")
        self.assertEqual(len(waiting["internal"]), DEFAULT_WEB_ROWS)
        self.assertEqual(len(waiting["external"]), DEFAULT_WEB_ROWS - 1)
        self.assertEqual(waiting["summary"]["missing_external_ids"], (f"TX{DEFAULT_WEB_ROWS:06d}",))
        updated = self.act(waiting, "advance")
        self.assertNotEqual(waiting["run_id"], updated["run_id"])
        self.assertEqual(updated["input_version"], 2)
        self.assertEqual(updated["decision_count"], 1)
        self.assertTrue(updated["summary"]["ingestion_complete"])
        self.assertEqual(updated["stage"], "PAUSED_FOR_APPROVAL")
        self.assertEqual(len(updated["external"]), len(waiting["external"]) + 1)

    def test_start_another_trial_preserves_the_prior_workspace(self):
        first = self.act(self.workspace.case("clean"), "start")
        second = self.act(first, "start")
        self.assertNotEqual(first["trial_id"], second["trial_id"])
        self.assertTrue((self.root / "trials" / "clean" / first["trial_id"] / "business" / "business.sqlite").is_file())
        self.assertEqual(self.workspace.case("clean")["trial_id"], second["trial_id"])

    def test_expanded_amount_swap_retains_two_exceptions_despite_identical_totals(self):
        final = self.act(self.workspace.case("amount_swap"), "start")
        self.assertEqual(final["internal_total_krw"], final["external_total_krw"])
        self.assertEqual(final["summary"]["matched_count"], DEFAULT_WEB_ROWS - 2)
        self.assertEqual(final["summary"]["mismatched_ids"], ("TX000001", "TX000002"))
        self.assertEqual(final["decision"]["outcome"], "ESCALATED")
        self.assertTrue(final["evaluation"]["passed"])

    def test_existing_workspace_keeps_its_transaction_count(self):
        root = self.root / "legacy"
        legacy = WebWorkspace(root, self.worker, rows_per_batch=3)
        state = legacy.case("clean")
        started = legacy.act("clean", "start", state["revision"])["case"]
        self.assertEqual(len(started["internal"]), 3)
        with self.assertRaises(WorkspaceError) as mismatch:
            WebWorkspace(root, self.worker, rows_per_batch=DEFAULT_WEB_ROWS)
        self.assertEqual(mismatch.exception.code, "DATASET_SIZE_MISMATCH")
        resumed = WebWorkspace(root, self.worker).case("clean")
        self.assertEqual(resumed["trial_id"], started["trial_id"])
        self.assertEqual(len(resumed["internal"]), 3)


    def test_model_explanation_is_served_only_for_the_current_batch_and_version(self):
        trial = self.act(self.workspace.case("amount_swap"), "start")
        folder = self.root / "trials" / "amount_swap" / (trial["trial_id"] + ".runtime")
        with sqlite3.connect(folder / "journal.sqlite") as db:
            state = json.loads(db.execute("SELECT record FROM runs").fetchone()[0])
            binding = {key: trial[key] for key in ("case_id", "batch_id", "input_version", "input_digest", "as_of")}
            state["advice"] = {"schema_version": 1, "action": "ESCALATE", "status": "VERIFIED", "binding": binding}
            db.execute("UPDATE runs SET record=?", (json.dumps(state),))
        observed = self.workspace.case("amount_swap")
        self.assertEqual(observed["model_explanation"]["binding"], binding)
        self.assertEqual(observed["model_advice"], "ESCALATE")
        with sqlite3.connect(folder / "journal.sqlite") as db:
            binding["input_version"] = 2
            db.execute("UPDATE runs SET record=?", (json.dumps(state),))
        stale = self.workspace.case("amount_swap")
        self.assertIsNone(stale["model_explanation"])
        self.assertIsNone(stale["model_advice"])
