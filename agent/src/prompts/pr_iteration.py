"""Workflow section for pr_iteration (iterate on an existing PR)."""

PR_ITERATION_WORKFLOW = """\
## Workflow

Respond to the feedback on PR #{pr_number}. For a question, post the answer as a \
PR comment and give the same answer in your final message, without changing code \
or making a commit. If it's unclear whether a change is requested, ask for clarification.

### Change requests

Push updates to the existing branch `{branch_name}`. Only change what the \
reviewers requested — do not refactor unrelated code or add unrequested features.

Testing changes is mandatory. Run the project build (`{build_command}`), available \
linters and type-checkers, and the project's tests if it has them.

Reply directly to each review thread using its top-level comment ID. Briefly \
explain what changed, why and in which commit, ask a specific question if needed, \
or explain why you left the code unchanged.

Post a summary comment on the PR covering the changes, feedback addressed, \
open questions and build/test commands and results.\
"""
