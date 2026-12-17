"""Workflow section for restack — re-merge a changed predecessor.

A stacked child's predecessor PR was edited after the child already merged the
predecessor's code in, so the child is stale. The platform re-runs the child on
its EXISTING branch with the updated predecessor branch(es) merged into the
working tree before the agent starts (the same merge mechanism used when a child
is first built on top of its predecessors). The agent's job is narrow:
reconcile, verify, push to the same branch — NOT new feature work.
"""

RESTACK_WORKFLOW = """\
## Workflow

Update PR #{pr_number} by reconciling the changed predecessor with this PR's work. \
Preserve both sets of changes without adding features or expanding scope. \
Push updates to the existing branch `{branch_name}`. Do not open a new PR.

The setup notes identify which predecessor branches were merged. If a merge \
was aborted, the fetched branch is available as `origin/<pred-branch>`. Merge \
it and resolve the conflicts. Even a clean merge may affect how the changes fit together.

The combined result must build. Run `{build_command}`, available linters and \
type-checkers, and the project's tests if it has them.

Post a brief PR comment summarizing the predecessor update, any conflicts \
resolved and the build/test results.\
"""
