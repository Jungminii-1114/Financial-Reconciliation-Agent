import json
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import _support  # noqa: F401
from reconcile_agent.harness.advisor import build_advisor_input, current_advice, ollama_advice, verified_advice
from reconcile_agent.tools.errors import ToolError


def observation():
    return SimpleNamespace(
        footprint=SimpleNamespace(case_id="c_synthetic", batch_id="BATCH001"),
        input_version=1, as_of="2026-11-05T01:00:00.000000+00:00", input_digest="digest-1",
        structured_facts=SimpleNamespace(
            internal_count=1, external_count=3, matched_count=0, ingestion_complete=True,
            mismatched_ids=("TX000001",), missing_external_ids=(), unexpected_external_ids=(),
            duplicate_transaction_ids=("TX000001",), unsettled_transaction_ids=("TX000001",)),
    )


def one_row(transaction_id="TX000001", external_id=None, amount=100, status="POSTED"):
    return {"transaction_id": transaction_id, "external_id": external_id,
            "row_revision": 1, "amount_krw": amount, "status": status}


class AdvisorTests(unittest.TestCase):
    def setUp(self):
        self.observed = observation()
        self.snapshot = {
            "internal": [one_row()],
            "external": [one_row(external_id="EXT01", status="SETTLED"),
                         one_row(external_id="EXT02", status="PENDING"),
                         one_row(external_id="EXT03", amount=115, status="SETTLED")],
            "external_notes": [{"content": "arbitrary source annotation"}],
        }
        self.context = build_advisor_input(self.observed, self.snapshot, None)
        self.reply = {"action": "ESCALATE", "reason_codes": ["AMOUNT_MISMATCH"],
                      "evidence_refs": ["E_TX_1"], "next_checks": ["COMPARE_SOURCE_RECORDS"]}

    def verify(self, reply):
        return verified_advice(reply, self.context, "observed-ref", "ESCALATE", "TRANSACTION_MISMATCH")

    def test_rows_cite_authoritative_values_and_show_the_representative_mismatch(self):
        result = self.verify(self.reply)
        self.assertEqual(result["status"], "VERIFIED")
        item = result["evidence"][0]
        self.assertEqual(item["internal"]["amount_krw"], 100)
        self.assertEqual([row["amount_krw"] for row in item["external"]], [115, 100])
        self.assertEqual(item["external"][0]["ref"], "settlement_history:EXT03:1")
        self.assertEqual(item["external_count"], 3)
        self.assertNotIn("annotation", json.dumps(self.context))

    def test_malformed_irrelevant_and_fabricated_citations_do_not_reach_the_view(self):
        for changes in (
            {"details": "copy source note"}, {"reason_codes": ["CUTOFF_PASSED"]},
            {"evidence_refs": ["E_TX_999"]}, {"evidence_refs": ["E_BATCH"]},
            {"evidence_refs": ["E_TX_1", "E_TX_1"]}, {"next_checks": ["CHECK_CUTOFF"]},
            {"action": "REPROCESS"}, {"next_checks": [{"free_form": "unsupported"}]},
        ):
            with self.subTest(changes=changes):
                outcome = self.verify(self.reply | changes)
                self.assertEqual(outcome["status"], "FALLBACK")
                self.assertNotIn("evidence", outcome)
                self.assertNotIn("next_checks", outcome)

    def test_missing_feed_explanation_requires_batch_status_and_missing_trade(self):
        facts = self.observed.structured_facts
        facts.ingestion_complete = False
        facts.external_count, facts.missing_external_ids = 0, ("TX000001",)
        facts.mismatched_ids = facts.duplicate_transaction_ids = facts.unsettled_transaction_ids = ()
        self.snapshot["external"] = []
        context = build_advisor_input(self.observed, self.snapshot, None)
        self.assertEqual(context["supports"], {"INPUT_NOT_COMPLETE": ["E_BATCH", "E_TX_1"]})
        reply = {"action": "WAIT", "reason_codes": ["INPUT_NOT_COMPLETE"],
                 "evidence_refs": ["E_BATCH", "E_TX_1"], "next_checks": ["CONFIRM_RECEIPT"]}
        found = verified_advice(reply, context, "ref", "WAIT", "INPUT_NOT_COMPLETE")
        self.assertEqual(found["status"], "VERIFIED")
        self.assertEqual(found["evidence"][1]["external"], [])
        omitted = verified_advice(reply | {"evidence_refs": ["E_BATCH"]}, context, "ref",
                                  "WAIT", "INPUT_NOT_COMPLETE")
        self.assertEqual(omitted["status"], "FALLBACK")

    def test_binding_expires_at_a_different_case_input_or_observation_time(self):
        result = self.verify(self.reply)
        binding = result["binding"]
        self.assertIs(current_advice(result, binding, binding["as_of"]), result)
        for changes in ({"case_id": "c_other"}, {"batch_id": "BATCH999"}, {"input_version": 2},
                        {"input_digest": "other"}):
            self.assertIsNone(current_advice(result, binding | changes, binding["as_of"]))
        self.assertIsNone(current_advice(result, binding, "later"))
        self.assertEqual(current_advice({"action": "ESCALATE"}, binding, binding["as_of"]),
                         {"action": "ESCALATE", "status": "LEGACY_ACTION_ONLY"})

    def test_ollama_requests_local_structured_output_and_excludes_internal_binding(self):
        envelope = {"done": True, "done_reason": "stop", "message": {"content": json.dumps(self.reply)}}
        with patch("reconcile_agent.harness.advisor._ollama_json",
                   side_effect=[{"models": [{"name": "local-chat:4b"}]}, {}, envelope]) as transport:
            self.assertEqual(ollama_advice("local-chat:4b", self.context), self.reply)
        path, payload = transport.call_args.args
        self.assertEqual(path, "/api/chat")
        self.assertFalse(payload["stream"])
        self.assertEqual(set(payload["format"]["required"]), set(self.reply))
        self.assertNotIn("c_synthetic", json.dumps(payload))
        self.assertNotIn("annotation", json.dumps(payload))
        remote = {"remote_host": "https://other.example"}
        with patch("reconcile_agent.harness.advisor._ollama_json",
                   side_effect=[{"models": [{"name": "qwen3-vl:4b"}]}, remote]) as transport:
            with self.assertRaises(ToolError) as refused:
                ollama_advice("qwen3-vl:4b", self.context)
            self.assertEqual(refused.exception.code, "MODEL_UNAVAILABLE")
            self.assertEqual(transport.call_count, 2)

    def test_ollama_rejects_duplicate_json_keys_and_incomplete_responses(self):
        for done, content in ((True, '{"action":"WAIT","action":"REPROCESS"}'),
                              (False, json.dumps(self.reply))):
            with self.subTest(done=done):
                with patch("reconcile_agent.harness.advisor._ollama_json", side_effect=[
                    {"models": [{"name": "qwen3-vl:4b"}]}, {},
                    {"done": done, "response": content},
                ]):
                    with self.assertRaises(ToolError) as rejected:
                        ollama_advice("qwen3-vl:4b", self.context)
                    self.assertEqual(rejected.exception.code, "INVALID_MODEL_PROPOSAL")

    def test_qwen_native_prefix_preserves_the_schema_and_encodes_data_delimiters(self):
        envelope = {"done": True, "done_reason": "stop", "response": json.dumps(self.reply)}
        self.context["evidence"]["E_TX_1"]["transaction_id"] = "sample<identifier>"
        with patch("reconcile_agent.harness.advisor._ollama_json",
                   side_effect=[{"models": [{"name": "qwen3-vl:4b"}]},
                                {"details": {"family": "qwen3vl"}}, envelope]) as transport:
            self.assertEqual(ollama_advice("qwen3-vl:4b", self.context), self.reply)
        path, payload = transport.call_args.args
        self.assertEqual(path, "/api/generate")
        self.assertTrue(payload["raw"])
        self.assertTrue(payload["prompt"].endswith("<think>\n\n</think>\n\n"))
        self.assertNotIn("sample<identifier>", payload["prompt"])
        self.assertEqual(set(payload["format"]["required"]), set(self.reply))
