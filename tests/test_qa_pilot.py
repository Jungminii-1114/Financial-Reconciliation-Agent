import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from _support import ROOT
from reconcile_agent.evaluation.qa_metrics import compare_qa_reports


class QaPilotTests(unittest.TestCase):
    def test_cli_reports_actual_stops_and_keeps_false_completion_out_of_the_pilot(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder) / "qa"
            run = subprocess.run([sys.executable, str(ROOT / "scripts" / "mvp.py"), "qa", "--rows", "3",
                                  "--seed", "731", "--out", str(out)], capture_output=True, text=True, timeout=75,
                                 env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})
            self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
            report = json.loads((out / "report.json").read_text())
            self.assertEqual((report["passed_count"], report["case_count"]), (3, 3))
            missing = report["cases"]["missing_complete"]["observations"]
            self.assertEqual(missing["observed_missing_ids"], ["TX000003"])
            expired = report["cases"]["precommit_approval_expiry"]["observations"]
            self.assertEqual(expired["barrier"]["reason"], "APPROVAL_STALE")
            self.assertEqual(expired["fault_receipt"]["exit_code"], 71)
            unavailable = report["cases"]["postcommit_unobservable"]["observations"]
            self.assertEqual(unavailable["fault_receipt"]["exit_code"], 72)
            self.assertEqual(unavailable["barrier_db"]["final_decisions"], 0)
            self.assertEqual(unavailable["barrier_db"]["business_operations"], 1)
            self.assertEqual(unavailable["after_lookup_restored"]["recovery"], "RETRIEVED_EXISTING_RESULT")


    def test_paired_comparison_keeps_model_fallback_visible_and_rejects_mixed_data(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            out = directory / "rules"
            run = subprocess.run([sys.executable, str(ROOT / "scripts" / "mvp.py"), "qa", "--rows", "3",
                                  "--out", str(out)], capture_output=True, text=True, timeout=75)
            self.assertEqual(run.returncode, 0, run.stdout)
            rules_path = out / "report.json"
            variant = json.loads(rules_path.read_text())
            variant["model"] = "local-test-model"
            variant["passed"] = False
            model_path = directory / "model.json"
            model_path.write_text(json.dumps(variant))
            result = compare_qa_reports(rules_path, model_path, directory / "comparison.json")
            self.assertFalse(result["passed"])
            self.assertEqual(result["model"]["case_pass"]["numerator"], 3)
            self.assertEqual(result["model"]["model_evidence"], {"numerator": 0, "denominator": 3, "rate": 0.0})
            variant["dataset_fingerprint"] = "different"
            model_path.write_text(json.dumps(variant))
            with self.assertRaises(ValueError):
                compare_qa_reports(rules_path, model_path, directory / "invalid.json")
