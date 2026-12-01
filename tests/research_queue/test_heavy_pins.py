"""w-r-b G1: pins for the two heavy templates (plan-coord accepted the values at a43e4072 after the Opus freeze review 2250acd1).

The test RECOMPUTES both template_sha256 values with QRP's own canonicalisation (rq.templates.template_sha256 =
core.sha256_hex(core.canonical(t))) and requires them to equal the accepted values and the pins file entries.
"""
import json
import unittest

from helpers import *  # noqa

ACCEPTED = {
    "T-HEAVY-Q0-LANE-V1-LINUX": "17d8b3ff034be917c12074c315fe1e0e31dd905788be74704ea8089f5e276c9f",
    "T-HEAVY-LAB-E2E-V1-LINUX": "af7212e2a004d3fe813e3c4f3a96f21f897608d3e96ecb6e661031d35e1e4446",
}
FREEZE_1_PAGE = "554d137ee5692ee7049157d2ca02dc48631539b2944aca2949582f980e3856b7"
TEMPLATES = ROOT / "config/research_queue_templates.v1.json"
PINS = ROOT / "config/research_queue_template_pins.v1.json"


class HeavyTemplatePins(unittest.TestCase):
    def test_recomputed_template_shas_equal_the_accepted_values(self):
        doc = json.loads(TEMPLATES.read_text())
        got = {t["template_id"]: templates.template_sha256(t) for t in doc["templates"] if t["template_id"] in ACCEPTED}
        self.assertEqual(got, ACCEPTED)
        t = next(t for t in doc["templates"] if t["template_id"] == "T-HEAVY-LAB-E2E-V1-LINUX")
        self.assertEqual(core.sha256_hex(json.dumps(t, sort_keys=True, separators=(",", ":"), ensure_ascii=False)), ACCEPTED[t["template_id"]])

    def test_pins_file_carries_exactly_the_accepted_entries(self):
        pins = [p for p in json.loads(PINS.read_text())["pins"] if p["template_id"] in ACCEPTED]
        self.assertEqual(sorted(pins, key=lambda p: p["template_id"]), sorted(
            [{"template_id": k, "template_sha256": v, "frozen_page_sha256": FREEZE_1_PAGE} for k, v in ACCEPTED.items()],
            key=lambda p: p["template_id"]))

    def test_both_heavy_templates_are_frozen_and_admissible(self):
        reg = templates.Registry.load(TEMPLATES, PINS)
        for t in reg.templates:
            if t["template_id"] in ACCEPTED:
                self.assertTrue(reg.is_frozen(t), t["template_id"])


if __name__ == "__main__":
    unittest.main()
