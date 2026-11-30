"""Scanner for fail-open `&&` guard lists in set -e shell (QRP_FAILOPEN_LINT).

Under `set -e`, a failure of a non-final command of an `&&` list does NOT abort.
`test -f X && test ! -L X` therefore passes silently when X is missing.  A
statement is a FAIL-OPEN GUARD PAIR when, at top level (outside quotes, $(...),
${...}, (...), {...}, [[ ]], if/elif/while/until conditions), it has two
adjacent `&&` operands that both start with `test`, `[` or `[[`, and no `||`
consumes the list.  A line carrying `# andlist-ok` is an allowed (intended) case.
Pure stdlib; Linux/CI only.
"""
import os
import re

ALLOW = "andlist-ok"
GUARD_HEAD = re.compile(r"^(test|\[\[?)(\s|$)")
SET_E = re.compile(r"^\s*set\s+-[a-zA-Z]*e", re.M)
SKIP_DIRS = {".git", "node_modules", "__pycache__"}


def _tokens(stmt):
    """Split one logical statement into (operand_text, op_after) at top level."""
    out, cur, i, n = [], [], 0, len(stmt)
    depth = 0          # (), {} nesting
    while i < n:
        c = stmt[i]
        two = stmt[i:i + 2]
        if c == "\\" and i + 1 < n:
            cur.append(stmt[i:i + 2]); i += 2; continue
        if c == "'":
            j = stmt.find("'", i + 1); j = n - 1 if j < 0 else j
            cur.append(stmt[i:j + 1]); i = j + 1; continue
        if c == '"':
            j, d = i + 1, 0
            while j < n:
                if stmt[j] == "\\": j += 2; continue
                if stmt[j:j + 2] == "$(": d += 1; j += 2; continue
                if d and stmt[j] == ")": d -= 1
                elif not d and stmt[j] == '"': break
                j += 1
            cur.append(stmt[i:j + 1]); i = j + 1; continue
        if c == "`":
            j = stmt.find("`", i + 1); j = n - 1 if j < 0 else j
            cur.append(stmt[i:j + 1]); i = j + 1; continue
        if two == "$(" or two == "${" or two == "<(":
            close = ")" if two != "${" else "}"
            d, j = 1, i + 2
            while j < n and d:
                if stmt[j] in "({": d += 1
                elif stmt[j] in ")}": d -= 1
                j += 1
            cur.append(stmt[i:j]); i = j; continue
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
        elif c == "{" and depth >= 0 and re.match(r"\{(\s|$)", stmt[i:]) and (not cur or "".join(cur).strip() == "" or "".join(cur).rstrip().endswith(("&&", "||", ";"))):
            depth += 1
        elif c == "}" and depth > 0 and "".join(cur).rstrip().endswith((";", "{")) or (c == "}" and depth > 0 and re.search(r"\s$", "".join(cur))):
            depth -= 1
        if depth == 0:
            if two in ("&&", "||"):
                out.append(("".join(cur).strip(), two)); cur = []; i += 2; continue
            if c == ";":
                out.append(("".join(cur).strip(), ";")); cur = []; i += 1; continue
            if c == "|":
                out.append(("".join(cur).strip(), "|")); cur = []; i += 1; continue
        cur.append(c); i += 1
    out.append(("".join(cur).strip(), ""))
    return out


def _strip_comment(line):
    q = None
    for i, c in enumerate(line):
        if q:
            if c == q and line[i - 1] != "\\": q = None
        elif c in "'\"": q = c
        elif c == "#" and (i == 0 or line[i - 1] in " \t") and not line[i:].startswith("#!"):
            return line[:i], line[i:]
    return line, ""


def logical_statements(lines):
    """Yield (first_lineno, text, allowed) joining continuations / open quotes."""
    buf, start, allowed, qopen = [], None, False, None
    heredoc = None
    for no, raw in enumerate(lines, 1):
        if heredoc:
            # A heredoc that feeds a shell (bash/sh -s) is code: scan it.
            if raw.strip() == heredoc[0]:
                heredoc = None
                continue
            if not heredoc[1]:
                continue
        code, comment = _strip_comment(raw) if not qopen else (raw, "")
        if ALLOW in comment:
            allowed = True
        if start is None:
            start = no
        buf.append(code)
        # track unbalanced quotes across physical lines
        for m in re.finditer(r"\\.|'|\"", code):
            t = m.group(0)
            if t[0] == "\\": continue
            if qopen is None: qopen = t
            elif qopen == t: qopen = None
        s = code.rstrip()
        if qopen or s.endswith("\\") or s.endswith(("&&", "||", "|")):
            if s.endswith("\\") and not qopen: buf[-1] = s[:-1]
            continue
        hm = re.search(r"<<-?\s*(['\"]?)(\w+)\1", code)
        text = " ".join(buf)
        yield start, text, allowed
        if hm:
            feeds_shell = bool(re.search(r"\b(ba)?sh\b", code))
            heredoc = (hm.group(2), feeds_shell)
        buf, start, allowed = [], None, False


def _segments(stmt):
    """Return list of segments (list of (operand, op)) split by top-level `;`."""
    segs, cur = [], []
    for operand, op in _tokens(stmt):
        cur.append((operand, op))
        if op in (";", ""):
            segs.append(cur); cur = []
    if cur: segs.append(cur)
    return segs


def find_guard_pairs(lines, _depth=0):
    """Return [(lineno, text)] of fail-open guard pairs (not allowlisted)."""
    hits = []
    for no, text, allowed in logical_statements(lines):
        if allowed:
            continue
        hits += [(no, t) for t in _check(text, _depth)]
    return hits


def _check(text, depth):
    res = []
    for seg in _segments(text):
        ops = [o for _, o in seg]
        operands = [a for a, _ in seg]
        if not operands: continue
        first = re.sub(r"^(then|do|else)\s+", "", operands[0])
        first = re.sub(r"^[\w*|\"$.-]+\)\s+", "", first)       # case label
        if re.match(r"^(if|elif|while|until)\b", first):
            continue
        operands[0] = first
        if "||" in ops:
            continue                                       # consumed by ||
        if re.match(r"^\{\s", operands[0]) and depth < 4 and "&&" not in ops:
            inner = re.match(r"^\{\s(.*?);?\s*\}$", operands[0], re.S)
            if inner:
                res += _check(inner.group(1), depth + 1)
            continue
        if "&&" in ops and "|" not in ops:
            heads = [GUARD_HEAD.match(re.sub(r"^!\s*", "", a)) for a in operands]
            if any(heads[k] and heads[k + 1] for k in range(len(heads) - 1) if ops[k] == "&&"):
                res.append(" && ".join(operands)[:200])
    return res


def md_sh_blocks(text):
    """Yield (first_lineno_of_block_body, [lines]) for ```sh/bash/shell fences."""
    lines, i = text.split("\n"), 0
    while i < len(lines):
        if re.match(r"^```(sh|bash|shell)\s*$", lines[i]):
            j = i + 1
            while j < len(lines) and not lines[j].startswith("```"): j += 1
            yield i + 2, lines[i + 1:j]
            i = j
        i += 1


def scan_repo(root):
    """Return [(relpath, lineno, text)] of fail-open guard pairs under root."""
    found = []
    for d, dirs, files in os.walk(root):
        dirs[:] = sorted(x for x in dirs if x not in SKIP_DIRS)
        for f in sorted(files):
            p = os.path.join(d, f); rel = os.path.relpath(p, root)
            if f.endswith(".sh"):
                try:
                    with open(p, encoding="utf-8") as fh: t = fh.read()
                except (UnicodeDecodeError, OSError): continue
                if SET_E.search(t):
                    found += [(rel, n, s) for n, s in find_guard_pairs(t.split("\n"))]
            elif f.endswith(".md"):
                try:
                    with open(p, encoding="utf-8") as fh: t = fh.read()
                except (UnicodeDecodeError, OSError): continue
                for first, blk in md_sh_blocks(t):
                    found += [(rel, first + n - 1, s) for n, s in find_guard_pairs(blk)]
    return found
