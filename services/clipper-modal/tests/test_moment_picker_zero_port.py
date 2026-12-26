import unittest

from spawn_clipper.policy import moment_picker


class MomentPickerZeroPortTest(unittest.TestCase):
    def test_zero_port_cannot_be_the_picker(self):
        self.assertEqual(
            moment_picker({"LLM_BASE_URL": "http://llm.example.com:0/v1"}),
            ("transcript_windows_no_llm", False),
        )
        self.assertEqual(
            moment_picker({"LLM_BASE_URL": "http://localhost:0/v1"}),
            ("transcript_windows_no_llm", False),
        )

    def test_real_ports_still_work(self):
        self.assertEqual(
            moment_picker({"LLM_BASE_URL": "http://localhost:8000/v1"}),
            ("local_llm", False),
        )
        self.assertEqual(
            moment_picker({"LLM_BASE_URL": "https://llm.example.com/v1"}),
            ("local_llm", True),
        )


if __name__ == "__main__":
    unittest.main()
