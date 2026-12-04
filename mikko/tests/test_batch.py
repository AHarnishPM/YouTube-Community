import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from claim_detection.batch import add_context, group_claims, predict_export
from claim_detection.core import Segment, detect
from claim_detection.detectors import RuleDetector
from claim_detection.firebase import convert


def transcript(n=65):
    return {"videoId": "video", "languageCode": "en", "lines": [
        {"start": i*2, "duration": 2, "text": f"Research shows {i} percent increase"}
        for i in range(n)]}


class BatchTests(unittest.TestCase):
    def test_chunking_preserves_ids_context_and_groups(self):
        calls = []
        def transport(url, body, timeout):
            calls.append(body)
            return {"schema_version": "1.0", "predictions": [
                detect(Segment.from_dict(s), RuleDetector(), body["threshold"])
                for s in body["segments"]]}
        doc = transcript()
        result = predict_export(doc, api_url="http://localhost:8000", transport=transport)
        self.assertEqual([len(c["segments"]) for c in calls], [32, 32, 1])
        self.assertEqual([r["segment_id"] for r in result], [r["segment_id"] for r in convert(doc)])
        self.assertIn(doc["lines"][32]["text"], result[31]["context_text"])
        self.assertNotIn(doc["lines"][31]["text"], result[31]["context_text"])
        self.assertEqual(len({r["claim_group_id"] for r in result}), 1)
        self.assertEqual(result, predict_export(doc, batch_size=1))
        self.assertEqual([r["source_line_index"] for r in result], list(range(65)))

    def test_group_boundaries(self):
        rows = predict_export(transcript(6))
        rows[1]["text"] += "."
        rows[3]["is_context_worthy"] = False
        rows[5]["start"] = 30
        result = group_claims(rows)
        self.assertEqual(result[0]["claim_group_id"], result[1]["claim_group_id"])
        self.assertNotEqual(result[1]["claim_group_id"], result[2]["claim_group_id"])
        self.assertIsNone(result[3]["claim_group_id"])
        self.assertNotEqual(result[4]["claim_group_id"], result[5]["claim_group_id"])

    def test_api_response_rejected(self):
        for mutation in (lambda r: r.pop(), lambda r: r.reverse(),
                         lambda r: r[0].update(confidence=2),
                         lambda r: r[0].update(is_context_worthy=False)):
            def transport(url, body, timeout):
                results = [detect(Segment.from_dict(s), RuleDetector()) for s in body["segments"]]
                mutation(results)
                return {"schema_version": "1.0", "predictions": results}
            with self.assertRaises(ValueError):
                predict_export(transcript(2), api_url="http://localhost", transport=transport)

    def test_validation_and_context_limits(self):
        for options in ({"batch_size":33}, {"batch_size":0}, {"context_radius":-1},
                        {"threshold":float("nan")}, {"max_gap":-1}):
            with self.assertRaises(ValueError): predict_export(transcript(), **options)
        rows = convert(transcript(3))
        rows[0]["text"] = rows[2]["text"] = "x"*7000
        with self.assertRaises(ValueError): add_context(rows)
        self.assertEqual(add_context(rows, 0)[0]["context_text"], "")

    def test_cli_no_overwrite_and_failure_no_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            source, output = Path(tmp)/"input.json", Path(tmp)/"output.jsonl"
            source.write_text(json.dumps(transcript()))
            command = [sys.executable, "-m", "claim_detection.batch", str(source), "--output", str(output)]
            first = subprocess.run(command, capture_output=True)
            self.assertEqual(first.returncode, 0, first.stderr)
            saved = output.read_bytes()
            self.assertEqual(len(saved.splitlines()), 65)
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
            self.assertEqual(output.read_bytes(), saved)
            output.unlink()
            doc = transcript(); doc["lines"][-1]["duration"] = 0
            source.write_text(json.dumps(doc))
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
            self.assertFalse(output.exists())
