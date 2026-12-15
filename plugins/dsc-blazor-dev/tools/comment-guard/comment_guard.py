#!/usr/bin/env python3
"""DSC comment guard: code carries no comments except documentation comments.

Allowed everywhere: documentation comments on objects, procedures, types and members
(AL and C# ``///``, JSDoc/C# ``/** */``), and tool directives (``eslint-disable``,
``@ts-expect-error``, ``ReSharper disable``, ``prettier-ignore``, ``language=``).
Allowed in AL test codeunits (``Subtype = Test``): one ``//`` line per test step that starts with
the tag in square brackets and goes on with a short text: ``// [FEATURE] ...``,
``// [SCENARIO] ...`` (or ``// [SCENARIO 123456] ...``), ``// [GIVEN] ...``, ``// [WHEN] ...``,
``// [THEN] ...``. Any other comment in a test codeunit, and these lines anywhere else, are denied.
Allowed in AL: one ``//`` comment beside a ``Commit()`` call: on the same line, on the line just
above it, or above blank or attribute lines directly before it. The analyzer warns on a Commit()
without one, so there it is required.
Allowed in C/AL: customization markers (``// START DSC 1234``, ``//INGEST``), commented-out code
lines and ``{ }`` blocks of commented-out code, ``//Cust.Name``-style lines inside a marker block,
and anything in the Documentation trigger.

Razor (.razor, .cshtml): ``@* *@`` and ``<!-- -->`` are comments everywhere; ``//`` and ``/* */``
only inside ``@code``/``@functions``/``@{ }``, C# control blocks (``@if``, ``@foreach`` ...),
``<script>`` and ``<style>``. In markup they are text (``<p>A // B</p>``), also inside a control
block, where an element stays markup across lines until it closes, as do ``@:`` lines and
``<text>`` blocks.

Usage:
    comment_guard.py hook            PreToolUse hook: reads the tool call JSON on stdin; when a
                                     Write/Edit adds forbidden comments it removes them from the
                                     call (updatedInput, no permission decision: the user's normal
                                     permission flow still runs) and tells the agent what it
                                     removed (additionalContext). It denies instead when the edit
                                     only added comments (nothing left to change), and in C/AL
                                     for a comment line in the property area, outside code.
                                     It also denies when the cut is not certain (a comment
                                     after a string or regex still open on its line, right
                                     after a backslash, a long block comment opening after
                                     code, or a cut that leaves a new comment): a false deny
                                     costs a retry, a false rewrite corrupts code.
                                     MultiEdit: each edit is judged in order against the file
                                     as the cleaned earlier edits leave it; an edit left with
                                     nothing to change is dropped from ``edits``; a later
                                     old_string holding a comment removed from an earlier edit
                                     loses it too (in its new_string as well), or the call is
                                     denied when it still cannot match. The file is
                                     matched with its line endings normalised to LF (old_string
                                     from the Edit tool has LF, CRLF files are common), so
                                     new_string keeps its own line endings. C/AL files that are
                                     not UTF-8 are read as CP850.
    comment_guard.py scan PATH...    lists forbidden comments in files or folders.
    comment_guard.py scan-md PATH... same, inside fenced code blocks of Markdown files.
    Add --json to either scan for machine-readable output.

Telemetry (bc-dev, blazor-dev): one event per decision through ``tools/metrics/hook_event.py``
(``emit_hook``): decision fix or deny, rule strip, only-comment, property-text, unsafe-cut or
stale-reference. JS/TS regex literals (also in Razor ``<script>``), C# verbatim, interpolated
and raw strings, and Razor ``@<tag>`` templates in ``@code`` are text, not comments. Silent when the
helper is missing (nav-dev).

Kill switch: DSC_COMMENT_GUARD_DISABLE=1 (hook only).
"""

import bisect
import contextlib
import json
import os
import re
import sys
from collections import Counter

EXTENSIONS = {
    ".al": "al",
    ".cs": "cs",
    ".razor": "razor",
    ".cshtml": "razor",
    ".js": "js",
    ".mjs": "js",
    ".cjs": "js",
    ".ts": "js",
    ".tsx": "js",
    ".jsx": "js",
    ".css": "css",
    ".scss": "css",
    ".sql": "sql",
    ".cal": "cal",
    ".txt": "cal",
}

FENCE_LANGUAGES = {
    "al": "al",
    "cs": "cs",
    "csharp": "cs",
    "c#": "cs",
    "razor": "razor",
    "cshtml": "razor",
    "html": "razor",
    "js": "js",
    "javascript": "js",
    "ts": "js",
    "typescript": "js",
    "css": "css",
    "scss": "css",
    "sql": "sql",
    "tsql": "sql",
    "cal": "cal",
    "c/al": "cal",
}

SKIPPED_PATH_PARTS = (
    "/obj/", "/bin/", "/node_modules/", "/.alpackages/", "/.git/", "/wwwroot/lib/",
    "/migrations/", "/.vs/", "/.claude/", "/translations/",
)
SKIPPED_SUFFIXES = (".g.cs", ".designer.cs", ".min.js", ".min.css", ".d.ts")

CAL_OBJECT_HEADER = re.compile(
    r"^OBJECT (Table|Page|Form|Codeunit|Report|Dataport|XMLport|Query|MenuSuite) \d+", re.M)
AL_TEST_CODEUNIT = re.compile(r"\bSubtype\s*=\s*Test\s*;", re.I)
AL_COMMIT_CALL = re.compile(r"\bCommit\s*\(\s*\)", re.I)
AL_ATTRIBUTE_LINE = re.compile(r"^\s*(\[.*\]|#pragma\b.*)\s*$")
AL_TEST_MARKER = re.compile(r"^//\s*\[(FEATURE|SCENARIO(\s+\d+)?|GIVEN|WHEN|THEN)\]\s+\S")
TOOL_DIRECTIVE = re.compile(
    r"^(//|/\*)\s*(eslint-|@ts-|prettier-ignore|ReSharper |resharper |NOSONAR|language=|"
    r"istanbul |c8 |<auto-generated|#region|#endregion|stylelint-|sourceMappingURL)")
CAL_MARKER = re.compile(
    r"^//[-<>=*#+\s]*(START|END|BEGIN|STOP|INIZIO|FINE|BEG|ENDE)\b"
    r"|^//[-<>=*#+\s]*[A-Z][A-Z0-9]+([-_./][A-Z0-9]+)*(\s|$|[-_.:/<>])")
CAL_MARKER_START = re.compile(
    r"^//[-<>=*#+\s]*(START|BEGIN|INIZIO|BEG)\b[-<>=*#+\s:]*(?!(IF|THEN|ELSE|BEGIN|END)\b)[A-Z0-9]")
CAL_MARKER_END = re.compile(
    r"^//[-<>=*#+\s]*(END|STOP|FINE|ENDE)\b[-<>=*#+\s:]*(?!(IF|THEN|ELSE|BEGIN|END)\b)[A-Z0-9]")
CAL_KEYWORDS = re.compile(
    r"^//\s*(IF|THEN|ELSE|BEGIN|END|CASE|OF|REPEAT|UNTIL|EXIT|WITH|DO|WHILE|FOR|TO|"
    r"DOWNTO|ERROR|MESSAGE|CONFIRM|SETRANGE|SETFILTER|FIND|FINDFIRST|FINDSET|FINDLAST|"
    r"GET|INSERT|MODIFY|DELETE|VALIDATE|CALCFIELDS|TESTFIELD|INIT|RESET|NEXT|COMMIT)\b", re.I)
CAL_CODE_LIKE = re.compile(r'^//\s*("[^"\n]+"|[A-Za-z_]\w*)\s*(\.|\(|\[|:=|<>|,|;)')
CAL_CODE_SECTION = re.compile(r"^[ \t]*CODE[ \t]*\r?$", re.M)
CAL_TOKEN = re.compile(r"'|\"|//|\{|\b(?:BEGIN|END|CASE)\b")
CHAR_LITERAL = re.compile(
    r"'(?:\\(?:u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|x[0-9A-Fa-f]{1,4}|.)|[^'\\\n])'")


CAL_TRIGGER_PROPERTY = re.compile(r"\bOn\w+\s*=\s*$")
REGEX_PRECEDERS = set("(,=:[!&|?{};+-*%~^")
REGEX_KEYWORDS = {"return", "typeof", "case", "in", "of", "new", "delete", "void", "throw",
                  "instanceof", "yield", "await", "else", "do"}
COMMENT_CLOSERS = {"/*": "*/", "@*": "*@", "<!--": "-->", "{": "}"}
COMMENT_OPENERS = {
    "al": ("//", "/*"), "cal": ("//", "{"), "sql": ("--", "/*"), "cs": ("//", "/*"),
    "razor": ("//", "/*", "@*", "<!--"), "js": ("//", "/*"), "css": ("/*",),
}
LONG_INLINE_BLOCK = 20


class Syntax:
    def __init__(self, line, blocks, quotes, backslash_escape, multiline_quotes=(),
                 char_literal=None, regex=False):
        self.line = line
        self.blocks = blocks
        self.quotes = quotes
        self.backslash_escape = backslash_escape
        self.multiline_quotes = multiline_quotes
        self.char_literal = char_literal
        self.regex = regex
        self.tokens = sorted({b[0] for b in blocks} | set(line) | set(quotes)
                             | set(multiline_quotes) | ({"/"} if regex else set()),
                             key=len, reverse=True)
        self.finder = re.compile("|".join(re.escape(t) for t in self.tokens)) if self.tokens else None


SYNTAX = {
    "al": Syntax(["//"], [("/*", "*/")], ["'", '"'], False),
    "cal": Syntax(["//"], [], ["'", '"'], False),
    "sql": Syntax(["--"], [("/*", "*/")], ["'"], False),
    "cs": Syntax(["//"], [("/*", "*/")], ['"', "'"], True, char_literal="'"),
    "razor": Syntax(["//"], [("@*", "*@"), ("<!--", "-->"), ("/*", "*/")], ['"', "'"], True,
                    char_literal="'"),
    "js": Syntax(["//"], [("/*", "*/")], ['"', "'"], True, ["`"], regex=True),
    "css": Syntax([], [("/*", "*/")], ['"', "'"], True),
}
RAZOR_MARKUP = Syntax([], [("@*", "*@"), ("<!--", "-->")], [], False)
RAZOR_CODE = Syntax(["//"], [("@*", "*@"), ("<!--", "-->"), ("/*", "*/")], ['"', "'"], True,
                    char_literal="'")
RAZOR_OPENER = re.compile(
    r"@\*|<!--|@@"
    r"|(?<![\w.@])@(?P<block>code|functions)\b\s*\{"
    r"|(?<![\w.@])@(?P<brace>\{)"
    r"|(?<![\w.@])@(?P<control>if|foreach|for|while|switch|using|lock|do|try)\b"
    r"|<(?P<tag>(?i:script|style))\b[^>]*>")
RAZOR_CONTINUATION = re.compile(r"\s*(else\s+if\b|else\b|catch\b|finally\b|while\b)")


def language_of(path, text=None):
    lowered = path.replace("\\", "/").lower()
    if any(part in "/" + lowered for part in SKIPPED_PATH_PARTS):
        return None
    if lowered.endswith(SKIPPED_SUFFIXES):
        return None
    language = EXTENSIONS.get(os.path.splitext(lowered)[1])
    if language == "cal" and lowered.endswith(".txt"):
        if text is None or not CAL_OBJECT_HEADER.search(text):
            return None
    return language


def _skip_string(text, i, quote, syntax):
    """End of the string literal opening at ``i``. A C# char literal is a few characters long:
    an apostrophe that does not close one (markup text such as ``It's``) is plain text."""
    if quote == syntax.char_literal:
        match = CHAR_LITERAL.match(text, i)
        return match.end() if match else i + 1
    if quote == '"' and syntax.char_literal:
        return _skip_cs_string(text, i)
    multiline = quote in syntax.multiline_quotes
    if not syntax.backslash_escape:
        return _skip_doubled(text, i + 1, quote, multiline)
    j = i + 1
    while j < len(text):
        c = text[j]
        if c == "\\":
            j += 2
            continue
        if c == quote:
            return j + 1
        if c == "\n" and not multiline:
            return j
        j += 1
    return j


def _skip_cs_string(text, i):
    """End of the C# string opening at ``i``, by its prefix: verbatim after ``@``, with
    interpolation holes after ``$`` (``$@`` and ``@$`` both), raw from three quotes on (also
    after ``$$``)."""
    k = i
    while k > 0 and text[k - 1] in "$@":
        k -= 1
    prefix, n = text[k:i], len(text)
    verbatim, interpolated = "@" in prefix, "$" in prefix
    quotes = 0
    while i + quotes < n and text[i + quotes] == '"':
        quotes += 1
    if quotes >= 3 and not verbatim:
        end = text.find('"' * quotes, i + quotes)
        return n if end < 0 else end + quotes
    j = i + 1
    while j < n:
        c = text[j]
        if c == '"':
            if verbatim and text.startswith('""', j):
                j += 2
                continue
            return j + 1
        if c == "\\" and not verbatim:
            j += 2
            continue
        if c == "\n" and not verbatim:
            return j
        if interpolated and c == "{":
            if text.startswith("{{", j):
                j += 2
                continue
            j = _skip_hole(text, j + 1)
            continue
        j += 1
    return min(j, n)


def _skip_hole(text, j):
    """Offset after the ``}`` that closes an interpolation hole starting at ``j``."""
    depth, n = 1, len(text)
    while j < n:
        c = text[j]
        if c == '"':
            j = _skip_cs_string(text, j)
            continue
        if c == "'":
            match = CHAR_LITERAL.match(text, j)
            j = match.end() if match else j + 1
            continue
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return j + 1
        j += 1
    return n


def _regex_allowed(text, i):
    """Whether a ``/`` at ``i`` of JS/TS opens a regular expression literal rather than
    dividing: at a line start, or after an operator, an opening bracket or a keyword."""
    k = i - 1
    while k >= 0 and text[k] in " \t":
        k -= 1
    if k < 0 or text[k] in "\r\n":
        return True
    c = text[k]
    if c == ">":
        return k > 0 and text[k - 1] == "="
    if c in REGEX_PRECEDERS:
        return True
    if c.isalnum() or c in "_$":
        word = re.search(r"[A-Za-z_$][\w$]*$", text[max(0, k - 20):k + 1])
        return bool(word) and word.group() in REGEX_KEYWORDS
    return False


def _skip_regex(text, i, hi):
    """End of the regular expression literal opening at ``i`` (flags included), or None when
    it does not close on its line."""
    j, in_class = i + 1, False
    while j < hi:
        c = text[j]
        if c == "\\":
            if j + 1 < hi and text[j + 1] in "\r\n":
                return None
            j += 2
            continue
        if c in "\r\n":
            return None
        if in_class:
            if c == "]":
                in_class = False
        elif c == "[":
            in_class = True
        elif c == "/":
            j += 1
            while j < hi and (text[j].isalpha()):
                j += 1
            return j
        j += 1
    return None


def _skip_doubled(text, j, quote, multiline):
    while j < len(text):
        c = text[j]
        if c == quote:
            if text.startswith(quote * 2, j):
                j += 2
                continue
            return j + 1
        if c == "\n" and not multiline:
            return j
        j += 1
    return j


def _token_at(text, i, hi, syntax):
    """What starts at ``i``: ("comment", end) for a comment, ("string", end) for a string
    literal, or None."""
    opener = next((b for b in syntax.blocks if text.startswith(b[0], i)), None)
    if opener:
        end = text.find(opener[1], i + len(opener[0]), hi)
        return "comment", hi if end < 0 else end + len(opener[1])
    prefix = next((p for p in syntax.line if text.startswith(p, i)), None)
    if prefix and not (prefix == "//" and i > 0 and text[i - 1] == ":"):
        end = text.find("\n", i, hi)
        end = hi if end < 0 else end
        return "comment", i + len(text[i:end].rstrip("\r"))
    if text[i] in syntax.quotes or text[i] in syntax.multiline_quotes:
        return "string", min(_skip_string(text, i, text[i], syntax), hi)
    if syntax.regex and text[i] == "/" and _regex_allowed(text, i):
        end = _skip_regex(text, i, hi)
        if end is not None:
            return "string", end
        line_end = text.find("\n", i, hi)
        return "open", hi if line_end < 0 else line_end
    return None


def _scan(text, syntax, lo=0, hi=None):
    """Yields (start, end, comment text) for every comment of ``syntax`` in ``text[lo:hi]``."""
    hi = len(text) if hi is None else min(hi, len(text))
    i = lo
    while i < hi and syntax.finder:
        match = syntax.finder.search(text, i, hi)
        if not match:
            return
        i = match.start()
        token = _token_at(text, i, hi, syntax)
        if not token:
            i += 1
            continue
        if token[0] == "comment":
            yield i, token[1], text[i:token[1]]
        i = max(token[1], i + 1)


def _match_close(text, pos, syntax, opening, closing):
    """Offset of the bracket that closes the one at ``pos``, skipping strings and comments."""
    finder = re.compile("|".join(re.escape(t) for t in [opening, closing] + syntax.tokens))
    depth, i, n = 1, pos + 1, len(text)
    while True:
        match = finder.search(text, i)
        if not match:
            return n
        i = match.start()
        token = _token_at(text, i, n, syntax)
        if token:
            i = max(token[1], i + 1)
            continue
        depth += 1 if text[i] == opening else -1
        if depth == 0:
            return i
        i += 1


def _razor_regions(text):
    """(start, end, syntax, kind) for every code region of a Razor file; kind "mixed" when the
    region may hold markup lines too (``@{ }`` and control blocks), "code" for ``@code`` and
    ``@functions`` (markup only as ``@<tag>`` templates), "plain" for ``<script>``/``<style>``."""
    regions, i = [], 0
    while True:
        match = RAZOR_OPENER.search(text, i)
        if not match:
            return regions
        token = match.group()
        if token in ("@*", "<!--"):
            close = "*@" if token == "@*" else "-->"
            end = text.find(close, match.end())
            i = len(text) if end < 0 else end + len(close)
        elif token == "@@":
            i = match.end()
        elif match.group("block") or match.group("brace"):
            brace = match.end() - 1
            close = _match_close(text, brace, RAZOR_CODE, "{", "}")
            regions.append((brace + 1, close, RAZOR_CODE, "mixed" if match.group("brace") else "code"))
            i = close + 1
        elif match.group("control"):
            i = _razor_control(text, match.end(), regions)
        else:
            tag = match.group("tag").lower()
            end = text.lower().find("</" + tag, match.end())
            end = len(text) if end < 0 else end
            regions.append((match.end(), end, SYNTAX["js" if tag == "script" else "css"], "plain"))
            i = end


def _razor_control(text, j, regions):
    """Records the brace blocks of a control statement (``@if (...) { } else { }``)."""
    bodies, j = _control_bodies(text, j)
    regions.extend((a, b, RAZOR_CODE, "mixed") for a, b in bodies)
    return j


def _control_bodies(text, j):
    """The brace bodies of a control statement starting after its keyword, and where it ends."""
    bodies = []
    while True:
        while j < len(text) and text[j] in " \t\r\n":
            j += 1
        if j < len(text) and text[j] == "(":
            j = _match_close(text, j, RAZOR_CODE, "(", ")") + 1
            while j < len(text) and text[j] in " \t\r\n":
                j += 1
        if j >= len(text) or text[j] != "{":
            return bodies, j
        close = _match_close(text, j, RAZOR_CODE, "{", "}")
        bodies.append((j + 1, close))
        j = close + 1
        follow = RAZOR_CONTINUATION.match(text, j)
        if not follow:
            return bodies, j
        j = follow.end()


RAZOR_VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param",
              "source", "track", "wbr"}
MIXED_CODE_TOKEN = re.compile(r"@\*|<!--|@:|@<|<[A-Za-z]|//|/\*|\"|'")
MARKUP_TOKEN = re.compile(r"<!--|@\*|@@|<|@")
MARKUP_CODE = re.compile(
    r"@(?:(?P<brace>\{)|(?P<paren>\()"
    r"|(?P<control>if|foreach|for|while|switch|using|lock|do|try)\b)")
TAG_NAME = re.compile(r"[A-Za-z][\w:.-]*")


def _markup_starts(text, lo, pos):
    """Whether the ``<`` at ``pos`` of a C# block opens markup: it is the first thing on its
    line or comes right after ``{``, ``}``, ``;`` or the end of another element."""
    k = pos - 1
    while k >= lo and text[k] in " \t":
        k -= 1
    return k < lo or text[k] in "\r\n{};>"


def _tag_end(text, j, hi):
    """Offset after the ``>`` that closes the tag whose attributes start at ``j``."""
    while j < hi:
        c = text[j]
        if c in "\"'":
            end = text.find(c, j + 1, hi)
            j = hi if end < 0 else end + 1
        elif text.startswith("@(", j):
            j = _match_close(text, j + 1, RAZOR_CODE, "(", ")") + 1
        elif c == ">":
            return j + 1
        else:
            j += 1
    return hi


def _mixed_spans(text, lo, hi, bare=True):
    """Comments of a Razor C# block that may hold markup (``@{ }``, ``@if { }`` ...). A line that
    opens an element is markup until that element closes, ``@:`` makes the rest of its line
    markup; there only ``@* *@`` and ``<!-- -->`` are comments. What cannot be told apart is
    treated as markup, so visible text is never removed. In ``@code``/``@functions``
    (``bare`` False) only a ``@<tag`` template starts markup."""
    spans, i = [], lo
    while i < hi:
        match = MIXED_CODE_TOKEN.search(text, i, hi)
        if not match:
            break
        s, token = match.start(), match.group()
        if not bare and token != "@<" and (token == "@:" or token.startswith("<")) \
                and token != "<!--":
            i = s + 1
        elif token == "@:":
            end = text.find("\n", s, hi)
            i = hi if end < 0 else end
        elif token == "@<":
            i = _skip_markup(text, s + 1, hi, spans)
        elif token.startswith("<") and token != "<!--":
            i = _skip_markup(text, s, hi, spans) if _markup_starts(text, lo, s) else s + 1
        else:
            found = _token_at(text, s, hi, RAZOR_CODE)
            if found and found[0] == "comment":
                spans.append((s, found[1], text[s:found[1]]))
            i = max(found[1], s + 1) if found else s + 1
    return spans


def _skip_markup(text, pos, hi, spans):
    """Offset after the element opening at ``pos`` (its close tag); records the markup comments
    and the comments of C# blocks nested in it."""
    depth, j = 0, pos
    while j < hi:
        match = MARKUP_TOKEN.search(text, j, hi)
        if not match:
            return hi
        s, token = match.start(), match.group()
        if token in ("<!--", "@*"):
            close = "-->" if token == "<!--" else "*@"
            end = text.find(close, s + len(token), hi)
            end = hi if end < 0 else end + len(close)
            spans.append((s, end, text[s:end]))
            j = end
        elif token == "@@":
            j = s + 2
        elif token == "<":
            if text.startswith("</", s):
                end = text.find(">", s, hi)
                j = hi if end < 0 else end + 1
                depth -= 1
                if depth <= 0:
                    return j
                continue
            name = TAG_NAME.match(text, s + 1)
            if not name:
                j = s + 1
                continue
            j = _tag_end(text, name.end(), hi)
            tag = name.group().lower()
            if tag in ("script", "style") and text[j - 2:j] != "/>":
                close = text.lower().find("</" + tag, j, hi)
                end = text.find(">", close, hi) if close >= 0 else -1
                j = hi if end < 0 else end + 1
            elif tag not in RAZOR_VOID and text[j - 2:j] != "/>":
                depth += 1
            if depth <= 0:
                return j
        else:
            code = MARKUP_CODE.match(text, s)
            if (s > 0 and re.match(r"[\w.@]", text[s - 1])) or not code:
                j = s + 1
            elif code.group("brace"):
                close = _match_close(text, s + 1, RAZOR_CODE, "{", "}")
                spans.extend(_mixed_spans(text, s + 2, min(close, hi)))
                j = close + 1
            elif code.group("paren"):
                j = _match_close(text, s + 1, RAZOR_CODE, "(", ")") + 1
            else:
                bodies, j = _control_bodies(text, code.end())
                for a, b in bodies:
                    spans.extend(_mixed_spans(text, a, min(b, hi)))
    return hi


def _razor_spans(text):
    """(start, end, body) of every Razor comment: markup comments everywhere, C#/JS/CSS comments
    only in code regions."""
    found, cursor = [], 0
    for start, end, syntax, kind in sorted(_razor_regions(text), key=lambda r: r[0]):
        if start < cursor:
            continue
        found.extend(_scan(text, RAZOR_MARKUP, cursor, start))
        if kind == "plain":
            found.extend(_scan(text, syntax, start, end))
        else:
            found.extend(_mixed_spans(text, start, end, bare=kind == "mixed"))
        cursor = end
    found.extend(_scan(text, RAZOR_MARKUP, cursor))
    return found


class CalLayout:
    """Where C/AL code is: the CODE section and the BEGIN..END bodies of triggers in property
    text. ``spans`` are the comments: ``//`` anywhere, ``{ }`` inside bodies; none from the
    Documentation trigger (the body that ends with ``END.``). Outside code a ``//`` after other
    text on its line is part of a property value (``CaptionML=[ENU=A // B]``), not a comment.
    A body opens only with a BEGIN in the CODE section or right after a trigger property
    (``OnValidate=BEGIN``): BEGIN, END or CASE in a property value (``OptionString=UPPER
    CASE``) is text."""

    def __init__(self, text):
        section = CAL_CODE_SECTION.search(text)
        self.code_start = section.end() if section else len(text) + 1
        self.bodies, docs, spans = [], [], []
        depth, body_start, i, n = 0, 0, 0, len(text)
        while True:
            match = CAL_TOKEN.search(text, i)
            if not match:
                break
            token, s = match.group(), match.start()
            if token in ("'", '"'):
                i = _skip_doubled(text, s + 1, token, False)
                continue
            if token == "//":
                if s > 0 and text[s - 1] == ":":
                    i = s + 2
                    continue
                if depth == 0 and s < self.code_start and text[text.rfind("\n", 0, s) + 1:s].strip():
                    i = s + 2
                    continue
                end = text.find("\n", s)
                end = n if end < 0 else end
                body = text[s:end].rstrip("\r")
                spans.append((s, s + len(body), body))
                i = end
                continue
            if token == "{":
                if depth > 0:
                    end = text.find("}", s)
                    end = n if end < 0 else end + 1
                    spans.append((s, end, text[s:end]))
                    i = end
                else:
                    i = s + 1
                continue
            if token in ("BEGIN", "CASE"):
                if depth == 0:
                    line_start = text.rfind("\n", 0, s) + 1
                    if token == "CASE" or not (
                            s >= self.code_start
                            or CAL_TRIGGER_PROPERTY.search(text[line_start:s])):
                        i = match.end()
                        continue
                    body_start = s
                depth += 1
            elif depth > 0:
                depth -= 1
                if depth == 0:
                    self.bodies.append((body_start, match.end()))
                    if text.startswith(".", match.end()):
                        docs.append((body_start, match.end()))
            i = match.end()
        self.spans = [sp for sp in spans if not any(a <= sp[0] < b for a, b in docs)]

    def in_code(self, offset):
        return offset >= self.code_start or any(a <= offset < b for a, b in self.bodies)


def comment_spans(text, language):
    """Yields (line number, start offset, end offset, comment text) for every comment."""
    if language == "razor":
        spans = _razor_spans(text)
    elif language == "cal":
        spans = CalLayout(text).spans
    else:
        spans = _scan(text, SYNTAX[language])
    newlines = [m.start() for m in re.finditer("\n", text)]
    for start, end, body in spans:
        yield bisect.bisect_left(newlines, start) + 1, start, end, body


def comments(text, language):
    """Yields (line number, comment text) for every comment in ``text``."""
    for line, _start, _end, body in comment_spans(text, language):
        yield line, body


def allowed(comment, language, is_test):
    stripped = comment.strip()
    if TOOL_DIRECTIVE.match(stripped):
        return True
    if language in ("al", "cs", "razor", "js") and stripped.startswith("///"):
        return True
    if language in ("cs", "razor", "js") and stripped.startswith("/**") and not stripped.startswith("/**/"):
        return True
    if language == "al" and is_test and AL_TEST_MARKER.match(stripped):
        return True
    if language == "cal":
        if stripped.startswith("{"):
            lines = [ln.strip() for ln in stripped[1:].rstrip("}").splitlines() if ln.strip()]
            return bool(lines) and all(_cal_code_line("//" + ln) for ln in lines)
        return _cal_code_line(stripped)
    return False


def _cal_code_line(stripped):
    return bool(CAL_MARKER.match(stripped) or CAL_KEYWORDS.match(stripped)
                or ":=" in stripped or stripped.rstrip().endswith(";")
                or re.match(r"^//\s*$", stripped))


def _cal_marker(stripped):
    """"start", "end" or "toggle" for a C/AL change-marker line, else None."""
    if CAL_MARKER_END.match(stripped):
        return "end"
    if CAL_MARKER_START.match(stripped):
        return "start"
    if not CAL_MARKER.match(stripped) or CAL_KEYWORDS.match(stripped):
        return None
    if "<<" in stripped or re.search(r"\b(END|STOP|FINE|ENDE)\b", stripped):
        return "end"
    if ">>" in stripped or re.search(r"\b(START|BEGIN|INIZIO)\b", stripped):
        return "start"
    return "toggle"


def _code_part(line):
    return line.split("//", 1)[0]


def _justifies_commit(lines, ln, body):
    if not body.startswith("//") or body.startswith("///"):
        return False
    own = lines[ln - 1] if ln <= len(lines) else ""
    if AL_COMMIT_CALL.search(_code_part(own)):
        return True
    if own.strip() != body.strip():
        return False
    for line in lines[ln:]:
        if not line.strip() or AL_ATTRIBUTE_LINE.match(line):
            continue
        return bool(AL_COMMIT_CALL.search(_code_part(line)))
    return False


def offender_spans(text, language, is_test=None):
    if is_test is None:
        is_test = language == "al" and bool(AL_TEST_CODEUNIT.search(text))
    if language == "cs" and "<auto-generated" in text:
        return []
    lines = text.splitlines()
    result, in_marker_block = [], False
    for ln, start, end, body in comment_spans(text, language):
        stripped = body.strip()
        if language == "cal" and stripped.startswith("//"):
            marker = _cal_marker(stripped)
            if marker:
                in_marker_block = marker == "start" or (marker == "toggle" and not in_marker_block)
        if allowed(body, language, is_test):
            continue
        if language == "al" and _justifies_commit(lines, ln, body):
            continue
        if language == "cal" and in_marker_block and CAL_CODE_LIKE.match(stripped):
            continue
        result.append((ln, start, end, body))
    return result


def offenders(text, language, is_test=None):
    return [(ln, body) for ln, _start, _end, body in offender_spans(text, language, is_test)]


def _cut(text, start, end):
    """``text`` without the comment at [start, end): its whole line when nothing else is on
    it, else the comment and the blanks before it."""
    line_start = text.rfind("\n", 0, start) + 1
    line_end = text.find("\n", end)
    line_end = len(text) if line_end < 0 else line_end
    before, after = text[line_start:start], text[end:line_end]
    if not before.strip() and not after.strip():
        if line_end < len(text):
            return text[:line_start] + text[line_end + 1:]
        cut_from = line_start - 1 if line_start > 0 else 0
        if cut_from > 0 and text[cut_from - 1] == "\r":
            cut_from -= 1
        return text[:cut_from]
    if not after.strip():
        return text[:start].rstrip(" \t") + text[end:]
    if before.endswith((" ", "\t")) and after.startswith((" ", "\t")):
        end += 1
    return text[:start] + text[end:]


def added_spans(new_fragment, old_fragment, language, is_test, new_full=None, new_base=0,
                old_full=None, old_base=0):
    """The forbidden comments ``new_fragment`` adds over ``old_fragment``, as (line, start, end,
    text) in ``new_full``. Each fragment is judged inside its whole file (``new_full`` and
    ``old_full``, where it starts at ``new_base`` and ``old_base``), so line numbers are file
    lines and a Commit() or a C/AL body outside the fragment still counts. A comment already in
    ``old_fragment`` is left alone: it is not this edit's."""
    if new_full is None:
        new_full, new_base = new_fragment, 0
    if old_full is None:
        old_full, old_base = old_fragment, 0
    old_end, new_end = old_base + len(old_fragment), new_base + len(new_fragment)
    before = Counter(_normalized(body) for _ln, start, end, body
                     in offender_spans(old_full, language, is_test)
                     if old_base <= start and end <= old_end)
    spans = []
    for ln, start, end, body in offender_spans(new_full, language, is_test):
        if start < new_base or end > new_end:
            continue
        key = _normalized(body)
        if before[key] > 0:
            before[key] -= 1
            continue
        spans.append((ln, start, end, body))
    return spans


def cut_spans(fragment, spans, base=0):
    """``fragment`` without the comments in ``spans`` (offsets counted from ``base``)."""
    text = fragment
    for _ln, start, end, _body in sorted(spans, key=lambda s: s[1], reverse=True):
        text = _cut(text, start - base, end - base)
    return text


def strip_added(new_fragment, old_fragment, language, is_test):
    """``new_fragment`` without the forbidden comments it adds over ``old_fragment``, and the
    comments removed."""
    spans = added_spans(new_fragment, old_fragment, language, is_test)
    return cut_spans(new_fragment, spans), [(ln, body) for ln, _s, _e, body in spans]


def _normalized(body):
    return re.sub(r"\s+", " ", body).strip()


def added_offenders(old_text, new_text, language, is_test):
    before = Counter(_normalized(b) for _, b in offenders(old_text, language, is_test))
    result = []
    for ln, body in offenders(new_text, language, is_test):
        key = _normalized(body)
        if before[key] > 0:
            before[key] -= 1
            continue
        result.append((ln, body))
    return result


EXCEPTIONS = {
    "al": " In test codeunits (Subtype = Test) one line per step is allowed: // [FEATURE], [SCENARIO],"
          " [GIVEN], [WHEN] or [THEN] in square brackets, then a short text; no other prose there,"
          " and none of these lines outside test codeunits."
          " One // comment beside a Commit() call (same line, or the line just above it or above"
          " the blank or attribute lines right before it) is allowed and required.",
    "cal": " In C/AL the change markers (// START DSC <ticket>, // END DSC), commented-out code"
           " inside a marker block ( //Cust.Name, { old code } ) and the Documentation trigger"
           " are allowed; prose is not.",
}

ONLY_COMMENT_REASON = (
    "This edit only added a forbidden comment; after removing it there is nothing to change. "
    "Do not retry it.")


def _shown(found):
    shown = "; ".join(f"line {ln}: {_normalized(body)[:100]}" for ln, body in found[:5])
    more = f" (+{len(found) - 5} more)" if len(found) > 5 else ""
    return shown + more


def cleanup_notice(found, language, path):
    return (
        f"DSC hard rule -- no comments in code. Your edit to {os.path.basename(path)} added "
        f"{len(found)} forbidden comment(s); the comment guard REMOVED them before the edit was "
        f"applied, and the rest of the edit went through unchanged: {_shown(found)}. "
        "Do not add them back and do not redo the edit. Only documentation comments are allowed: "
        "/// (AL, C#) or /** */ (C#, JS) on objects, procedures, types and members."
        + EXCEPTIONS.get(language, "") + " "
        "If a removed comment explained a choice, make the code explain itself instead (a "
        "clearer name, an extracted procedure, a named constant or label), or put the text in "
        "the doc comment or the docs. If it was commented-out code, it is gone on purpose. "
        "Your next old_string must match the file as it is now, without those comments."
    )


def property_text_reason(found, path):
    return (
        f"DSC hard rule -- no comments in code. This edit to {os.path.basename(path)} puts "
        f"a comment line into the C/AL property area, outside trigger and procedure code: "
        f"{_shown(found)}. The guard does not rewrite object properties (CaptionML, Description, "
        "OptionString ...). Redo the edit without it: the reason for a change goes in the "
        "ticket and the Documentation() trigger. A // inside a property value is text and "
        "passes.")


def unsafe_reason(found, why, path):
    return (
        f"DSC hard rule -- no comments in code. This edit to {os.path.basename(path)} adds "
        f"forbidden comment(s): {_shown(found)}. The guard could not remove them safely ({why}), "
        "so the edit was not applied. Redo it without those comments. Only documentation "
        "comments are allowed: /// (AL, C#) or /** */ (C#, JS) on objects, procedures, types "
        "and members.")


def stale_reference_reason(number, source, path):
    return (
        f"DSC hard rule -- no comments in code. Edit {number} of this MultiEdit on "
        f"{os.path.basename(path)} refers to a comment that the guard removed from edit {source}, "
        "and its old_string cannot be matched without it. Nothing was applied. Resend the "
        "MultiEdit without that comment, in edit "
        f"{source} and in the old_string of edit {number}.")


def _read(path):
    """The file's text with its own line endings: UTF-8, or CP850 for a C/AL export that is not
    valid UTF-8 (NAV exports are CP850)."""
    try:
        with open(path, "rb") as handle:
            data = handle.read()
    except OSError:
        return None
    if data.startswith(b"\xef\xbb\xbf"):
        data = data[3:]
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        if path.lower().endswith((".txt", ".cal")):
            return data.decode("cp850")
        return data.decode("utf-8", errors="replace")


def _lf(text):
    return text.replace("\r\n", "\n")


def _lf_offsets(text):
    """For each offset of ``_lf(text)`` (and its end), the offset in ``text``."""
    offsets, i = [], 0
    while i < len(text):
        offsets.append(i)
        i += 2 if text.startswith("\r\n", i) else 1
    offsets.append(len(text))
    return offsets


def _open_literal(prefix, syntax):
    """Whether a string or regex opened in ``prefix`` (the code before a comment on its line)
    is still open at its end: the comment may then be literal text."""
    i, n = 0, len(prefix)
    while i < n and syntax.finder:
        match = syntax.finder.search(prefix, i)
        if not match:
            return False
        i = match.start()
        token = _token_at(prefix, i, n, syntax)
        if not token:
            i += 1
            continue
        kind, end = token
        if kind == "open":
            return True
        if kind == "string" and prefix[i] != syntax.char_literal:
            if end >= n and (end - i < 2 or prefix[end - 1] != prefix[i]):
                return True
        i = max(end, i + 1)
    return False


def unsafe_cut(text, spans, language):
    """Why the comments at ``spans`` of ``text`` cannot be cut with confidence, or None: a
    comment that does not start or end as one, one right after a backslash, one after a string
    or regex still open on its line, or a block comment over 20 lines opening after code."""
    syntaxes = [RAZOR_CODE, SYNTAX["js"]] if language == "razor" else [SYNTAX[language]]
    for _ln, start, end, body in spans:
        opener = next((o for o in COMMENT_OPENERS[language] if body.startswith(o)), None)
        if not opener:
            return "a removed span does not start as a comment"
        closer = COMMENT_CLOSERS.get(opener)
        if closer is None and "\n" in body:
            return "a line comment runs over a line end"
        if closer and (len(body) < len(opener) + len(closer) or not body.endswith(closer)):
            return "a block comment is not closed"
        if start > 0 and text[start - 1] == "\\":
            return "a comment follows a backslash"
        if opener in ("@*", "<!--") or (language == "cal" and opener == "{"):
            continue
        prefix = text[text.rfind("\n", 0, start) + 1:start]
        if closer and prefix.strip() and body.count("\n") >= LONG_INLINE_BLOCK:
            return "a long block comment opens after code"
        if any(_open_literal(prefix, syntax) for syntax in syntaxes):
            return "a comment follows a string or regex still open on its line"
    return None


class Judgement:
    """What one Write, Edit or MultiEdit step adds: ``found`` (line, comment), ``in_text`` (those
    in C/AL property text), ``cleaned`` (the step's own new text without them, with the caller's
    line endings), ``noop`` (nothing left to change), ``unsafe`` (why the cut is not trusted)
    and ``after`` (the file once the cleaned step is applied)."""

    def __init__(self, path, state, old, new, replace_all, write):
        new_n = _lf(new)
        self.found, self.in_text, self.cleaned, self.language = [], [], new, None
        self.unsafe = None
        count = -1 if replace_all else 1
        if write:
            old_n, base, new_text, old_full = state, 0, new_n, state
            self.after = new_text
        else:
            old_n = _lf(old)
            base = state.find(old_n) if old_n else -1
            if base >= 0:
                new_text = state.replace(old_n, new_n, count)
                old_full, self.after = state, new_text
            else:
                new_text, base, old_full, self.after = new_n, 0, old_n, state
        self.noop = new_n == old_n
        language = language_of(path, new_text + "\n" + state)
        if not language:
            return
        self.language = language
        is_test = language == "al" and bool(AL_TEST_CODEUNIT.search(new_text or state))
        spans = added_spans(new_n, old_n, language, is_test, new_text, base, old_full, base)
        if not spans:
            return
        self.found = [(ln, body) for ln, _s, _e, body in spans]
        if language == "cal":
            layout = CalLayout(new_text)
            self.in_text = [(ln, body) for ln, start, _e, body in spans if not layout.in_code(start)]
        offsets = _lf_offsets(new)
        self.cleaned = cut_spans(new, [(ln, offsets[s - base], offsets[e - base], body)
                                       for ln, s, e, body in spans])
        cleaned_n = _lf(self.cleaned)
        self.noop = cleaned_n == old_n
        if write:
            cleaned_full = cleaned_n
        elif old_full is state:
            cleaned_full = state.replace(old_n, cleaned_n, count)
        else:
            cleaned_full = cleaned_n
        self.unsafe = unsafe_cut(new_text, spans, language)
        if not self.unsafe and added_spans(cleaned_n, old_n, language, is_test, cleaned_full,
                                           base, old_full, base):
            self.unsafe = "the text left after the cut reads as a new comment"
        if old_full is state or write:
            self.after = cleaned_full


def _drop_comments(fragment, bodies):
    """``fragment`` without each comment of ``bodies`` it contains, or None if it holds none."""
    text, hit = _lf(fragment), False
    for body in bodies:
        start = text.find(body)
        if start >= 0:
            text, hit = _cut(text, start, start + len(body)), True
    if not hit:
        return None
    return text.replace("\n", "\r\n") if "\r\n" in fragment else text


def _emit(decision, rule, event, params):
    """One telemetry event through tools/metrics/hook_event.py; never fails the hook."""
    try:
        metrics = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "metrics")
        if metrics not in sys.path:
            sys.path.append(metrics)
        from hook_event import emit_hook
        with contextlib.redirect_stdout(sys.stderr):
            emit_hook("comment-guard", decision, rule, str(event.get("agent_type") or ""),
                      len(json.dumps(params)))
    except Exception:
        pass


def _deny(reason):
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "deny",
        "permissionDecisionReason": reason,
    }}))
    return 0


def hook():
    if os.environ.get("DSC_COMMENT_GUARD_DISABLE") == "1":
        return 0
    try:
        event = json.loads(sys.stdin.buffer.read().decode("utf-8", errors="replace") or "{}")
    except ValueError:
        return 0
    tool = event.get("tool_name", "")
    params = event.get("tool_input") or {}
    path = params.get("file_path") or ""
    if tool not in ("Write", "Edit", "MultiEdit") or not path:
        return 0
    state = _lf(_read(path) or "")
    if tool == "MultiEdit":
        steps = [e if isinstance(e, dict) else {} for e in params.get("edits") or []]
    elif tool == "Write":
        steps = [{"old_string": None, "new_string": params.get("content") or ""}]
    else:
        steps = [params]
    judged, removed, sent = [], [], []
    for number, step in enumerate(steps, 1):
        old, new = step.get("old_string") or "", step.get("new_string") or ""
        if tool != "Write" and old and _lf(old) not in state and removed:
            bodies = [body for _m, body in removed if body in _lf(old)]
            fixed_old = _drop_comments(old, bodies) if bodies else None
            if fixed_old is not None:
                if _lf(fixed_old) not in state:
                    _emit("deny", "stale-reference", event, params)
                    source = next(m for m, body in removed if body in bodies)
                    return _deny(stale_reference_reason(number, source, path))
                fixed_new = _drop_comments(new, bodies)
                old, new = fixed_old, new if fixed_new is None else fixed_new
                step = dict(step, old_string=old, new_string=new)
        judgement = Judgement(path, state, old, new, step.get("replace_all"), tool == "Write")
        state = judgement.after
        removed.extend((number, body) for _ln, body in judgement.found)
        judged.append(judgement)
        sent.append(step)
    found = [f for j in judged for f in j.found]
    if not found:
        return 0
    in_text = [f for j in judged for f in j.in_text]
    if in_text:
        _emit("deny", "property-text", event, params)
        return _deny(property_text_reason(in_text, path))
    unsafe = next((j for j in judged if j.unsafe), None)
    if unsafe:
        _emit("deny", "unsafe-cut", event, params)
        return _deny(unsafe_reason(found, unsafe.unsafe, path))
    updated = dict(params)
    if tool == "MultiEdit":
        updated["edits"] = [dict(step, new_string=j.cleaned) if j.found else step
                            for step, j in zip(sent, judged)
                            if not (j.found and j.noop)]
        only_comment = not updated["edits"]
    else:
        updated["content" if tool == "Write" else "new_string"] = judged[0].cleaned
        only_comment = judged[0].noop
    if only_comment:
        _emit("deny", "only-comment", event, params)
        return _deny(ONLY_COMMENT_REASON)
    language = next(j.language for j in judged if j.found)
    _emit("fix", "strip", event, params)
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "updatedInput": updated,
        "additionalContext": cleanup_notice(found, language, path),
    }}))
    return 0


def _walk(paths):
    for root in paths:
        if os.path.isfile(root):
            yield root
            continue
        for folder, dirs, files in os.walk(root):
            dirs[:] = [d for d in dirs if d.lower() not in
                       ("obj", "bin", "node_modules", ".alpackages", ".git", ".vs", ".claude")]
            for name in files:
                yield os.path.join(folder, name)


def scan(paths):
    for path in _walk(paths):
        if not language_of(path, ""):
            if not path.lower().endswith(".txt"):
                continue
        text = _read(path)
        if text is None:
            continue
        language = language_of(path, text)
        if not language:
            continue
        for ln, body in offenders(text, language):
            yield path, ln, body


FENCE = re.compile(r"^(\s*)(```+|~~~+)\s*([^\s`]*)[^\n]*\n(.*?)^\1\2\s*$", re.M | re.S)


def scan_md(paths):
    for path in _walk(paths):
        if not path.lower().endswith(".md"):
            continue
        text = _read(path)
        if text is None:
            continue
        for match in FENCE.finditer(text):
            language = FENCE_LANGUAGES.get(match.group(3).lower())
            if not language:
                continue
            first_line = text.count("\n", 0, match.start(4)) + 1
            for ln, body in offenders(match.group(4), language):
                yield path, first_line + ln - 1, body


def report(rows, as_json):
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    rows = list(rows)
    if as_json:
        print(json.dumps([{"file": p, "line": ln, "comment": b} for p, ln, b in rows], indent=1))
    else:
        for p, ln, b in rows:
            print(f"{p}:{ln}: {_normalized(b)[:160]}")
        files = len({p for p, _, _ in rows})
        print(f"{len(rows)} forbidden comment(s) in {files} file(s)", file=sys.stderr)
    return 1 if rows else 0


def main(argv):
    if len(argv) < 2:
        print(__doc__)
        return 2
    command, rest = argv[1], argv[2:]
    as_json = "--json" in rest
    rest = [a for a in rest if a != "--json"] or ["."]
    if command == "hook":
        return hook()
    if command == "scan":
        return report(scan(rest), as_json)
    if command == "scan-md":
        return report(scan_md(rest), as_json)
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
