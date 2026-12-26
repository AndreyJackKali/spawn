import contextlib
import hashlib
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "qualify_public_import.py"


def _load_script():
    spec = importlib.util.spec_from_file_location("qualify_public_import", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


class EvidenceSourceUrlTest(unittest.TestCase):
    def test_strips_signed_query_and_fragment(self):
        module = _load_script()
        self.assertEqual(
            module._evidence_source_url(
                "https://media.example/trailer.mp4?token=abc#fragment"
            ),
            "https://media.example",
        )

    def test_port_preserved_path_dropped(self):
        module = _load_script()
        self.assertEqual(
            module._evidence_source_url("https://media.example:8443/trailer.mp4"),
            "https://media.example:8443",
        )

    def test_path_credentials_never_recorded(self):
        module = _load_script()
        for url in (
            "https://media.example/token=SECRET/trailer.mp4",
            "https://media.example/SECRET/trailer.mp4",
            "https://media.example/trailer.mp4;token=SECRET",
            "https://media.example/SECRET.mp4",
        ):
            recorded = module._evidence_source_url(url)
            self.assertNotIn("SECRET", recorded)
            self.assertEqual(recorded, "https://media.example")

    def test_default_port_and_root_dot_canonicalized(self):
        module = _load_script()
        self.assertEqual(
            module._evidence_source_url(
                "https://media.example.:443/trailer.mp4?token=signed"
            ),
            "https://media.example",
        )


class PublishProofTest(unittest.TestCase):
    def _run_main(self, module, output):
        def fetch(_url, destination):
            destination.write_bytes(b"fetched")
            return destination

        def fit(_fetched, root, _max_bytes, _max_ms):
            fitted = root / "fitted.mp4"
            fitted.write_bytes(b"fitted-proof-bytes")
            return fitted

        argv = [
            "qualify_public_import.py",
            "--url", "https://media.example/trailer.mp4?token=abc",
            "--output", str(output),
        ]
        stdout = io.StringIO()
        with mock.patch.object(sys, "argv", argv), \
                mock.patch.object(
                    module, "classify_import_url",
                    return_value=("direct", "direct", ()),
                ), \
                mock.patch.object(module, "_fetch_direct", side_effect=fetch), \
                mock.patch.object(module, "_fit", side_effect=fit), \
                mock.patch.object(module, "_assert_mp4_header"), \
                mock.patch.object(module, "_probe", return_value={}), \
                mock.patch.object(module, "_duration_ms", return_value=1234), \
                mock.patch.object(
                    module, "_sha256",
                    side_effect=lambda path: hashlib.sha256(
                        Path(path).read_bytes()
                    ).hexdigest(),
                ), \
                contextlib.redirect_stdout(stdout):
            module.main()
        return stdout.getvalue()

    def test_evidence_describes_delivered_file(self):
        module = _load_script()
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "proof"
            printed = self._run_main(module, output)
            delivered = (output / "imported.mp4").read_bytes()
            evidence = json.loads((output / "evidence.json").read_text())
            self.assertEqual(delivered, b"fitted-proof-bytes")
            self.assertEqual(evidence["bytes"], len(delivered))
            self.assertEqual(
                evidence["sha256"], hashlib.sha256(delivered).hexdigest()
            )
            self.assertEqual(evidence["source_url"], "https://media.example")
            self.assertEqual(json.loads(printed)["sha256"], evidence["sha256"])
            self.assertEqual(
                sorted(path.name for path in output.iterdir()),
                ["evidence.json", "imported.mp4"],
            )

    def test_failed_copy_keeps_previous_proof_intact(self):
        module = _load_script()
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "proof"
            output.mkdir()
            (output / "imported.mp4").write_bytes(b"previous-proof")
            (output / "evidence.json").write_text('{"sha256": "previous"}')

            def failing_copy(_source, destination):
                # A copy that dies midway has already written partial bytes
                # to its destination before raising.
                Path(destination).write_bytes(b"partial")
                raise OSError("disk full")

            with mock.patch.object(module.shutil, "copyfile",
                                   side_effect=failing_copy):
                with self.assertRaises(OSError):
                    self._run_main(module, output)
            self.assertEqual((output / "imported.mp4").read_bytes(),
                             b"previous-proof")
            self.assertEqual((output / "evidence.json").read_text(),
                             '{"sha256": "previous"}')
            self.assertEqual(
                sorted(path.name for path in output.iterdir()),
                ["evidence.json", "imported.mp4"],
            )


if __name__ == "__main__":
    unittest.main()
