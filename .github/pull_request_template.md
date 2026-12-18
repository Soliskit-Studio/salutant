# Pull Request

## What this changes

<!-- Describe the change. Select all applicable classes. No Class Needed and Test Change each stand alone. In Review questions, replace the prompts with answers. Do not use code fences, indented code, HTML elements, or nested headings in the description. -->

## Class

* [ ] **Refactor:** Project code changes without changing behavior. Requirement or contract entries stay the same, the tests pass, and tests change only to follow renamed or moved code.
* [ ] **Bug Fix:** Project code is brought back in line with an existing requirement or contract. Name it and the test that failed before the fix.
* [ ] **Intentional Change:** Behavior is added, changed, or removed. Name the requirement or contract entries changed in the same commit, where maintained, and the tests that now check the behavior.
* [ ] **Clarification:** Docs, comments, or requirement or contract entries describe behavior the project already has. Name the entries and tests that check it.
* [ ] **Test Change:** Only test paths change. Name the existing requirement or contract and the related tests in the Review questions.
* [ ] **No Class Needed:** No project code, tests, or requirement or contract entries change. Changes to workflows, the checker scripts, this template, the description policy, the repository owners, the code paths the policy lists, and tests always need a class. The review questions still apply.

## Review questions

* **Behavior:** Does this change what the project does or what people see, do, save, share, or control? If so, which tests and, where maintained, requirement or contract entries changed in the same commit?
* **Protection:** Does this loosen, remove, or move a runtime check or a test that proves it works? If so, what requirement or contract change allows it where one is maintained, and what replaces it or proves the same input gets the same outcome at the same boundary? Types don't count.
* **Gates:** Does this lower or remove any existing build, behavior-test, review, privacy, or zero-cost check, including any named in repository requirements or contracts? That is not allowed.
* **Description:** Is any new behavior covered by a test and, where maintained, by a requirement or contract entry? Behavior that isn't covered has no guarantee.
<!-- For Test Change, add two separate bullets below: `* **Requirement or contract:**` with the existing rule, and `* **Related tests:**` with the names or paths of the affected tests. -->
