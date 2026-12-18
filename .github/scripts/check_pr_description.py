"""Live structural checker. Pure data only; no network or repository effects."""

import re

QUESTIONS = ("Behavior", "Protection", "Gates", "Description")
CLASSES = (
    "Refactor",
    "Bug Fix",
    "Intentional Change",
    "Clarification",
    "Test Change",
    "No Class Needed",
)

# The gate's own files always count as code, listed or not: workflows, the
# checker scripts, the template, and the files that set the policy and owners
GATE_PREFIXES = (".github/workflows/", ".github/scripts/")
GATE_FILES = frozenset(
    {
        ".github/description-policy.json",
        ".github/pull_request_template.md",
        ".github/repository-owners.json",
    }
)
POLICY_FIELDS = frozenset(
    {"test_prefixes", "test_files", "code_prefixes", "code_files"}
)
TEST_CHANGE_FIELDS = ("Requirement or contract", "Related tests")
NO_EVIDENCE = frozenset({"n/a", "na", "none", "not applicable", "no", "tbd", "todo"})

# Older forms can still be open in GitHub. Their unfilled prompts stay invalid.
LEGACY_PROMPTS = {
    "Behavior": (
        "does this change the sign-in flow, code or proof handling, or the app's session boundary? if so, which requirement entries changed in the same commit?",
        "does this change what callers see, do, share or control, or how the server handles a call? if so, which requirement entries changed in the same commit?",
        "does this change what the player sees or does? if so, which tests changed in the same commit?",
        "does this change what the player sees, does, saves or can load? if so, which requirement entries changed in the same commit?",
        "does this change what the project does or what its users see? if so, which requirement entries changed in the same commit?",
        "does this change what the tools accept, record, publish or verify? if so, which contract entries changed in the same commit?",
        "does this change what visitors see or do? if so, which tests changed in the same commit?",
    ),
    "Protection": (
        "does this loosen, remove or move a runtime check, or a check that proves one works? if so, which contract change allows it and what replaces it, or which check proves the same input still gets the same outcome at the same boundary? types don't count.",
        "does this loosen, remove or move a runtime check, or a test that proves one works? if so, what replaces it, or which test proves the same input still gets the same outcome at the same boundary?",
        "does this loosen, remove or move a runtime check, or a test that proves one works? if so, which requirement change allows it and what replaces it, or which test proves the same input still gets the same outcome at the same boundary? types don't count.",
    ),
    "Gates": (
        "does this lower or remove a gate in qa-1 to qa-6? that is not allowed.",
        "does this lower or remove an existing check? that is not allowed.",
        "does this lower or remove the existing build and behavior-test workflow? that is not allowed.",
        "does this lower or remove the existing check, review, privacy or zero-cost gates? that is not allowed.",
        "does this lower or remove the existing test, review, privacy or zero-cost gates? that is not allowed.",
    ),
    "Description": (
        "is any new behavior covered by a test? behavior that isn't has no guarantee.",
        "is any new behavior described by a contract entry and a check? behavior that isn't has no guarantee.",
        "is any new behavior described by a requirement entry and a test? behavior that isn't has no guarantee.",
    ),
}


# A credit line, judged by its shape as Byline judges commit messages, never
# by a product or a person's name. Inline code is left out first, so a
# description can still name a rule it discusses, such as `Co-authored-by:`.
INLINE_CODE = re.compile(r"`[^`\n]*`")
CREDIT_LINE_SHAPES = (
    # A co-author label in any spelling, anywhere on the line.
    re.compile(r"(?<![a-z0-9])co[ -]?author(?:ed)?[ -]?by(?![a-z0-9])"),
    # A hyphenated "-by" label followed by ":", anywhere on the line.
    re.compile(r"(?<![a-z0-9-])[a-z]+(?:-[a-z]+)*-by\s*:"),
)
CREDIT_LINE_STARTS = (
    # A spaced "... by" label at the start of the line, followed by ":".
    re.compile(r"[a-z]+(?: [a-z]+){0,3} by\s*:"),
    # A tool footer, such as "Generated with ..." or "Made by ...".
    re.compile(
        r"(?:generated|made|created|written|built|produced|assisted|authored)"
        r"(?:\s+|\s*-\s*)(?:with|by|using)(?![a-z0-9])"
    ),
)
EMAIL_ADDRESS = re.compile(r"[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+")
NO_REPLY_MAILBOXES = frozenset({"noreply", "no-reply"})


def credit_lines(body):
    """Returns the lines that read as a credit line."""
    found = []
    for original_line in body.splitlines():
        line = INLINE_CODE.sub(" ", original_line).casefold()
        # Markdown and symbols before the words, such as "- ", "_" or an emoji
        start = re.sub(r"^[^a-z0-9]*", "", line)
        if (
            any(shape.search(line) for shape in CREDIT_LINE_SHAPES)
            or any(shape.match(start) for shape in CREDIT_LINE_STARTS)
            or any(
                NO_REPLY_MAILBOXES.intersection(re.split(r"[.@+]", address))
                for address in EMAIL_ADDRESS.findall(line)
            )
        ):
            found.append(original_line.strip())
    return found


def path_matchers(policy):
    """Returns (is_test, is_code) for the repository's description policy.

    Each repository lists its own code folders and files. A path under tests/
    or a listed test path is a test. Changes to code or tests need a class.
    """
    if not isinstance(policy, dict) or set(policy) != POLICY_FIELDS:
        raise ValueError("Invalid description policy fields.")
    for key in sorted(POLICY_FIELDS):
        values = policy[key]
        is_prefix = key.endswith("_prefixes")
        if (
            not isinstance(values, list)
            or any(
                not isinstance(path, str)
                or not path
                or path.endswith("/") != is_prefix
                or any(
                    part in {"", ".", ".."}
                    for part in path.removesuffix("/").split("/")
                )
                for path in values
            )
            or len(set(values)) != len(values)
        ):
            raise ValueError("Invalid description paths: " + key + ".")
    code_prefixes = tuple(policy["code_prefixes"])
    code_files = frozenset(policy["code_files"])

    def is_code(path):
        return (
            path.startswith(GATE_PREFIXES)
            or path in GATE_FILES
            or path.startswith(code_prefixes)
            or path in code_files
        )

    # A test path may not overlap a gate path or any code path, in either
    # direction, or Test Change could change them
    test_paths = ("tests/", *policy["test_prefixes"], *policy["test_files"])
    guarded = (*GATE_PREFIXES, *GATE_FILES, *code_prefixes, *code_files)
    if any(
        test == path
        or (path.endswith("/") and test.startswith(path))
        or (test.endswith("/") and path.startswith(test))
        for test in test_paths
        for path in guarded
    ):
        raise ValueError("Test paths cannot be gate or code paths.")
    test_prefixes = ("tests/", *policy["test_prefixes"])
    test_files = frozenset(policy["test_files"])

    def is_test(path):
        return path.startswith(test_prefixes) or path in test_files

    return is_test, is_code


def check(body, changed_paths, template, policy=None):
    errors = []
    is_test, is_code = path_matchers(
        policy if policy is not None else {field: [] for field in POLICY_FIELDS}
    )
    paths = tuple(changed_paths)
    # Restricted grammar: do not certify Markdown whose presentation
    # can turn apparent fields into code or hidden HTML. Comments are ignored.
    visible = re.sub(r"<!--.*?-->", "", body, flags=re.DOTALL)
    if "<!--" in visible or "-->" in visible:
        errors.append("Close every HTML comment before the required description.")
    body = visible
    template = re.sub(r"<!--.*?-->", "", template, flags=re.DOTALL)
    if re.search(r"^ {0,3}(?:`{3,}|~{3,})", body, re.MULTILINE):
        errors.append("Code fences are not supported in the required description.")
    if any(
        line.strip()
        and len(line.expandtabs(4)) - len(line.expandtabs(4).lstrip(" ")) >= 4
        for line in body.splitlines()
    ):
        errors.append("Indented code is not supported in the required description.")
    if re.search(r"</?[A-Za-z][^>]*>", body):
        errors.append("HTML elements are not supported in the required description.")
    if re.search(r"^#{3,}\s", body, re.MULTILINE):
        errors.append("Nested headings are not supported in the required description.")
    credits = credit_lines(body)
    if credits:
        errors.append("Remove the credit line: " + credits[0][:80])

    def section(text, title):
        found = re.findall(
            r"^## " + re.escape(title) + r"\s*\n(.*?)(?=^## |\Z)",
            text,
            re.MULTILINE | re.DOTALL,
        )
        return found

    for name in ("What this changes", "Class", "Review questions"):
        if len(section(body, name)) != 1:
            errors.append("Keep exactly one " + name + " section.")
    what = section(body, "What this changes")
    if what and not what[0].strip():
        errors.append("Answer What this changes.")
    classes = section(body, "Class")
    selected = []
    if classes:
        selected = re.findall(
            r"^\s*[*-] \[[xX]\] \*\*([^*]+):\*\*", classes[0], re.MULTILINE
        )
        if not selected or any(c not in CLASSES for c in selected):
            errors.append("Select one or more recognized classes.")
        if len(set(selected)) != len(selected):
            errors.append("Do not repeat a selected class.")
        if "No Class Needed" in selected and len(selected) != 1:
            errors.append("No Class Needed cannot be combined with another class.")
        code = sorted(p for p in paths if is_code(p) or is_test(p))
        if "No Class Needed" in selected and code:
            errors.append(
                "No Class Needed is for pull requests with no project code or tests; "
                "this one changes " + ", ".join(code[:3]) + "."
            )
        if "Test Change" in selected and (
            len(selected) != 1
            or not paths
            or not all(is_test(path) and not is_code(path) for path in paths)
        ):
            errors.append("Test Change must stand alone and change only test paths.")
    review = section(body, "Review questions")
    original = section(template, "Review questions")

    def answers(text):
        return re.findall(
            r"^\s*[*-] \*\*([^*]+):\*\*\s*(.*?)(?=^\s*[*-] \*\*|\Z)",
            text,
            re.MULTILINE | re.DOTALL,
        )

    original_answers = dict(answers(original[0])) if original else {}
    if review:
        fields = answers(review[0])
        for label in QUESTIONS:
            found = [a.strip() for k, a in fields if k == label]
            if len(found) != 1:
                errors.append("Keep exactly one " + label + " answer.")
            elif not found[0] or " ".join(found[0].casefold().split()) in (
                " ".join(original_answers.get(label, "").casefold().split()),
                *LEGACY_PROMPTS[label],
            ):
                errors.append("Replace the " + label + " prompt with an answer.")
        if "Test Change" in selected:
            for label in TEST_CHANGE_FIELDS:
                found = [a.strip() for k, a in fields if k == label]
                if (
                    len(found) != 1
                    or not re.search(r"[\w]", found[0])
                    or found[0].lower().strip(" .!") in NO_EVIDENCE
                ):
                    errors.append("Name the " + label.lower() + " for Test Change.")
    return errors
