"""Offline regressions for outbound privacy, leakage, API parsing and budgets."""
import copy
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("jev_benchmark", Path(__file__).parents[1]/"benchmark_jev_classifier.py")
jev = importlib.util.module_from_spec(spec)
spec.loader.exec_module(jev)


def row(index=0, group=None):
    return {"id": f"row-{index}", "merchantGroup": group or f"group-{index}",
            "features": {"description": f"Shop {chr(65+index)}", "amount": -20, "currency": "BRL", "date": "2026-10-12",
                         "accountType": "CREDIT", "transactionType": "DEBIT", "rail": None, "status": "POSTED", "isForecast": False,
                         "hasOverride": True, "category": "GOLD_ONLY_MARKER", "classification": "income", "planningMonth": "2026-10"},
            "decision": {"category": "Groceries", "classification": "expense", "note": "SECRET_REVIEW_NOTE"}}


class PrivacyTests(unittest.TestCase):
    def setUp(self):
        self.redactor = jev.Redactor(["Álvaro Invented Surname"], "secret-key-should-never-leave")

    def test_owner_variants_identifiers_and_secret_are_removed(self):
        text = "ÁLVARO INVENTED SURNAME CPF 123.456.789-01 CNPJ 12.345.678/0001-90 pix name@host.com +55 (11) 99999-8888 card 4111 1111 1111 1111 secret-key-should-never-leave"
        cleaned = self.redactor.clean({"description": text})
        self.redactor.check(cleaned)
        wire = json.dumps(cleaned).lower()
        for forbidden in ("alvaro", "invented", "surname", "123.456", "12.345", "host.com", "99999", "4111", "secret-key"):
            self.assertNotIn(forbidden, wire)

    def test_calendar_and_amount_survive(self):
        self.assertEqual(self.redactor.clean({"date": "2026-10-12", "amount": 1840.25}), {"date": "2026-10-12", "amount": 1840.25})

    def test_check_rejects_unredacted_owner_or_identifier(self):
        for payload in ({"description": "invented"}, {"description": "12345678901"}, {"description": self.redactor.secret}):
            with self.assertRaises(jev.ExperimentError):
                self.redactor.check(payload)

    def test_target_gold_notes_and_unallowlisted_context_are_excluded(self):
        target = row()
        context = {"transactions": {target["id"]: {"originalBankCategory": "Food", "note": "SECRET_REVIEW_NOTE", "classification": "income", "arbitrary": "RAW_PAYLOAD"}}}
        payload = jev.request_for(target, jev.MODELS[0], "full_context", [], {target["id"]: "group"}, context, ["Groceries", "Travel"], self.redactor)
        wire = json.dumps(payload)
        for forbidden in ("GOLD_ONLY_MARKER", "SECRET_REVIEW_NOTE", "RAW_PAYLOAD"):
            self.assertNotIn(forbidden.lower(), wire.lower())
        self.assertNotIn("classification", payload["state"]["target_transaction"])

    def test_training_examples_exclude_same_merchant(self):
        target, same, different = row(0, "shared"), row(1, "shared"), row(2, "different")
        groups = {r["id"]: r["merchantGroup"] for r in (target, same, different)}
        self.assertEqual(jev.neighbors(target, [target, same, different], groups), [different])

    def test_redaction_option_collision_is_rejected(self):
        with self.assertRaises(jev.ExperimentError):
            jev.build_questions(["Alvaro", "Invented"], self.redactor)

    def test_merchants_on_different_accounts_are_in_one_partition(self):
        examples = [row(i) for i in range(12)]
        examples[0]["features"]["description"] = "Identical vendor"
        examples[1]["features"]["description"] = "Identical vendor"
        parts, groups = jev.partitions(examples)
        self.assertEqual(groups[examples[0]["id"]], groups[examples[1]["id"]])
        sets = [{groups[r["id"]] for r in members} for members in parts.values()]
        for i, group_set in enumerate(sets):
            for other in sets[i+1:]:
                self.assertFalse(group_set & other)


class TransportAndMetricsTests(unittest.TestCase):
    def response(self):
        return {"model": jev.MODELS[0], "answers": {"category": {"type": "choice", "choice": "food", "confidence": .8,
                "probabilities": {"food": .9, "travel": .1}}}, "usage": {"input_tokens": 100, "output_tokens": 10}}

    def payload(self):
        return {"model": jev.MODELS[0], "state": {}, "questions": {"category": {"type": "choice", "criteria": {"food": "Food", "travel": "Travel"}}}}

    def test_pinned_model_and_validated_distribution(self):
        payload, result = self.payload(), self.response()
        self.assertEqual(jev.validate_response(result, payload)["answers"]["category"]["choice"], "food")
        for mutation in ("model", "probability", "winner", "tokens"):
            bad = copy.deepcopy(result)
            if mutation == "model":
                bad["model"] = "different-model"
            elif mutation == "probability":
                bad["answers"]["category"]["probabilities"]["food"] = float("nan")
            elif mutation == "winner":
                bad["answers"]["category"]["choice"] = "travel"
            else:
                bad["usage"]["input_tokens"] = -1
            with self.assertRaises(jev.ExperimentError):
                jev.validate_response(bad, payload)

    def test_redirects_do_not_forward_authentication(self):
        self.assertIsNone(jev.NoRedirect().redirect_request(None, None, 302, "", {}, "https://other.example"))

    def test_option_order_survives_transport_and_has_a_distinct_cache_key(self):
        a = self.payload()
        b = copy.deepcopy(a)
        b["questions"]["category"]["criteria"] = dict(reversed(list(b["questions"]["category"]["criteria"].items())))
        self.assertNotEqual(jev.request_fingerprint(a), jev.request_fingerprint(b))
        wire_a, wire_b = [json.loads(jev.request_wire(value)) for value in (a, b)]
        self.assertEqual(list(wire_a["questions"]["category"]["criteria"]), ["food", "travel"])
        self.assertEqual(list(wire_b["questions"]["category"]["criteria"]), ["travel", "food"])
        self.assertEqual(jev.request_fingerprint(a), jev.digest(a))

    def test_call_budget_blocks_before_network(self):
        with tempfile.TemporaryDirectory() as folder:
            client = jev.Client("fake-key", Path(folder), max_calls=0)
            with self.assertRaises(jev.ExperimentError):
                client.call(self.payload())
            self.assertEqual(client.events, [])

    def test_cached_success_does_not_repeat_network(self):
        with tempfile.TemporaryDirectory() as folder:
            client = jev.Client("fake-key", Path(folder), max_calls=0)
            event = {"response": self.response()}
            client.cache[jev.digest(self.payload())] = event
            self.assertEqual(client.call(self.payload()), event)

    def test_group_repetitions_and_currencies_are_not_combined(self):
        rows = [{"group": "same", "currency": "BRL", "amount": 100, "needsReview": 0,
                 "category": {"label": "a", "correct": correct, "confidence": 1}} for correct in (True, False)]
        rows.append({"group": "other", "currency": "USD", "amount": 50, "needsReview": 0,
                     "category": {"label": "a", "correct": True, "confidence": 1}})
        result = jev.gate(rows, "category")
        self.assertEqual(result["groups"], 2)
        self.assertEqual(result["money"]["BRL"]["wrongAmountShare"], .5)
        self.assertEqual(result["money"]["USD"]["wrongAmountShare"], 0)
        self.assertLess(result["groupPrecisionLowerBound95"], .5)

    def test_macro_f1_includes_labels_predicted_but_absent_from_gold(self):
        observations = []
        for index, predicted in enumerate(("a", "b")):
            observations.append({"group": f"group-{index}", "currency": "BRL", "amount": 10, "needsReview": 0,
                                 "rareCategory": False, "elapsedMs": 1,
                                 "category": {"label": predicted, "gold": "a", "correct": predicted == "a",
                                              "confidence": .8, "topProbability": .9, "top3Correct": True, "seen": True}})
        self.assertAlmostEqual(jev.summarize(observations, "category")["macroF1"], .3333)


POSIX_ONLY = "the credential checks use POSIX owners and modes"
NO_SYMLINKS = "creating a symlink on Windows needs a privilege a test cannot count on"


class ResearchScriptSafetyTests(unittest.TestCase):
    @unittest.skipIf(sys.platform == "win32", POSIX_ONLY)
    def test_credential_mode_is_never_changed(self):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "config"
            file.write_text("API_KEY=invented-key-0123456789\n")
            file.chmod(0o600)
            self.assertEqual(jev.credential(file), "invented-key-0123456789")
            self.assertEqual(file.stat().st_mode & 0o777, 0o600)
            file.chmod(0o640)
            with self.assertRaises(jev.ExperimentError):
                jev.credential(file)
            self.assertEqual(file.stat().st_mode & 0o777, 0o640)

    def test_output_inside_repository_is_refused(self):
        root = jev.repository_root()
        for inside in (root, root / "packages" / "new-output", root / "a" / ".." / "b"):
            with self.assertRaises(jev.ExperimentError):
                jev.check_output_directory(inside)
        with tempfile.TemporaryDirectory() as folder:
            self.assertEqual(jev.check_output_directory(Path(folder) / "new-output"), (Path(folder) / "new-output").resolve())

    @unittest.skipIf(sys.platform == "win32", NO_SYMLINKS)
    def test_output_through_a_link_into_the_repository_is_refused(self):
        root = jev.repository_root()
        with tempfile.TemporaryDirectory() as folder:
            link = Path(folder) / "link"
            link.symlink_to(root)
            with self.assertRaises(jev.ExperimentError):
                jev.check_output_directory(link / "new-output")

    def test_redaction_names_come_from_a_separate_file(self):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "redaction-names.json"
            file.write_text(json.dumps({"version": 1, "names": ["Invented Person One", "Invented Person Two"]}))
            self.assertEqual(jev.load_redaction_names(file), ["Invented Person One", "Invented Person Two"])
            file.write_text(json.dumps({"names": "not a list"}))
            with self.assertRaises(jev.ExperimentError):
                jev.load_redaction_names(file)

    def test_ollama_ignores_proxy_environment(self):
        spec = importlib.util.spec_from_file_location("ollama_benchmark", Path(__file__).parents[1]/"benchmark_ollama_classifier.py")
        ollama = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(ollama)
        import http.server, os, threading
        from unittest import mock

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.dumps({"response": json.dumps({"ok": 1})}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            url = f"http://127.0.0.1:{server.server_port}/api/generate"
            # A dead proxy: a client that honours the variables cannot reach the server.
            environment = {"http_proxy": "http://127.0.0.1:9", "HTTP_PROXY": "http://127.0.0.1:9", "no_proxy": "", "NO_PROXY": ""}
            with mock.patch.dict(os.environ, environment), mock.patch.object(ollama, "LOOPBACK_URL", url):
                self.assertEqual(ollama.ollama("prompt", "model", 5), {"ok": 1})
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
