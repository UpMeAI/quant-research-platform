#!/usr/bin/env python3
"""PROMPT_DEFECT_F1: create-only disclosure for a round whose LLM prompts listed readings as `undefined`.

Plan-coord ruling 11-30 (RULING_LOOP_1130 sha 3b1d44af, F1).  The round's own records (generate.json,
attempts.jsonl, selection.json) are opened READ-ONLY and are never changed; the disclosure is a new file next to the
round's post-round records: <post_root>/<round_id>/PROMPT_DEFECT_F1.json.  It is written exclusively (never replaced):
a second run fails with DISCLOSURE_EXISTS.  Nothing is rescored or deleted; candidates stay eligible, because the
defect hit only the generator's prompt and the gates score the formulas themselves.
usage: prompt_defect_disclosure.py <round_id> <disclosed_at_iso> <fix_ref>   (env RF1116_LANE_OUT, RF1116_POST_ROOT)
"""
import hashlib
import json
import os
import pathlib
import sys

DISCLOSURE_ID = "PROMPT_DEFECT_F1"
ROUND_FILES = ("generate.json", "attempts.jsonl", "selection.json")


class DisclosureError(RuntimeError):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def canonical(value) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def build(round_id: str, disclosed_at: str, fix_ref: str, lane_out: pathlib.Path) -> dict:
    if not (round_id and disclosed_at and fix_ref):
        raise DisclosureError("DISCLOSURE_INPUT_MISSING")
    directory = pathlib.Path(lane_out) / "rounds" / round_id
    if not directory.is_dir():
        raise DisclosureError("ROUND_NOT_FOUND")
    shas = {}
    for name in ROUND_FILES:
        path = directory / name
        if not path.is_file():
            raise DisclosureError("ROUND_FILE_MISSING:%s" % name)
        shas[name] = hashlib.sha256(path.read_bytes()).hexdigest()
    attempts = [ln for ln in (directory / "attempts.jsonl").read_text().splitlines() if ln.strip()]
    return {
        "disclosure_id": DISCLOSURE_ID, "round_id": round_id, "disclosed_at": disclosed_at,
        "defect": "LLM_PROMPT_READINGS_RENDERED_UNDEFINED",
        "defect_detail": "llm/index.js buildPrompt read r.name on plain-string readings (round-runner passes dslSpaceOf output), "
                         "so every request listed its readings as 'undefined; undefined; undefined'.",
        "affected": "the generator's prompt only: all %d attempts of this round were generated with that prompt" % len(attempts),
        "attempt_rows": len(attempts), "fix_ref": fix_ref,
        "round_record_sha256": shas,
        "round_records_changed": False, "rescored": False, "deleted": False,
        "candidate_eligibility": "UNCHANGED: candidates stay eligible for scoring; the gates score the formulas themselves",
        "travels_with": "every row derived from this round",
        "sandbox_rules_changed": False,
    }


def write(round_id: str, disclosed_at: str, fix_ref: str, lane_out: pathlib.Path, post_root: pathlib.Path) -> pathlib.Path:
    doc = build(round_id, disclosed_at, fix_ref, lane_out)
    path = pathlib.Path(post_root) / round_id / (DISCLOSURE_ID + ".json")
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o444)
    except FileExistsError:
        raise DisclosureError("DISCLOSURE_EXISTS")
    with os.fdopen(fd, "w") as fh:
        fh.write(canonical(doc) + "\n")
    return path


def main(argv=None) -> int:
    a = list(sys.argv[1:] if argv is None else argv)
    if len(a) != 3:
        print("usage: prompt_defect_disclosure.py <round_id> <disclosed_at_iso> <fix_ref>", file=sys.stderr)
        return 2
    try:
        p = write(a[0], a[1], a[2], pathlib.Path(os.environ.get("RF1116_LANE_OUT", "/srv/research-lane/rf1116-mining/out")),
                  pathlib.Path(os.environ.get("RF1116_POST_ROOT", "/srv/research-lane/rf1116-mining/post-round")))
    except DisclosureError as e:
        print(e.code, file=sys.stderr)
        return 1
    print(p)
    return 0


if __name__ == "__main__":
    sys.exit(main())
