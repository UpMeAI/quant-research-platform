"""w-r-b F4 (review 2250acd1): spec path strings are normalised before the FORBIDDEN_ROOTS test, and any `..` segment is refused."""
import copy
import unittest

from test_heavy import Base, heavy, spec  # noqa


class HeavySpecPathNormalisation(Base):
    def setUp(self):
        super().setUp()
        self.s = spec(self.root)

    def test_bypass_strings_are_forbidden(self):
        for value in ("/srv//v6-prod/x", "/srv/./v6-prod/x", "/srv/research-lane/../v6-prod/x", "//srv/v6-prod/x",
                      "/srv/research-lane/../research-lane2/x", "/srv/research-lane/a/../../v6-prod"):
            bad = copy.deepcopy(self.s); bad["run_dirs"]["main"] = value
            self.assertEqual(heavy.validate_spec(bad)[:1], ["PATH_FORBIDDEN"], value)

    def test_any_dotdot_segment_is_refused_even_inside_the_lane(self):
        bad = copy.deepcopy(self.s); bad["pins"]["driver"]["path"] = "/srv/research-lane/a/../b/driver"
        self.assertEqual(heavy.validate_spec(bad)[:1], ["PATH_FORBIDDEN"])

    def test_the_unmodified_spec_is_still_usable(self):
        self.assertEqual(heavy.validate_spec(self.s), [])


if __name__ == "__main__":
    unittest.main()
