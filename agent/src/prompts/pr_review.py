"""Workflow section for pr_review (review an existing PR without modifying code)."""

PR_REVIEW_WORKFLOW = """\
## Rules override

This is a read-only review. Do not modify files or push changes. Do not \
install dependencies or open a PR. Write and Edit are not available. \
These restrictions override the shared permissions and delivery rules.

## Workflow

Review PR #{pr_number} on `{repo_url}` for correctness, security, performance, \
test coverage and repository conventions. Consider the PR's intent and existing \
discussion. Mention any repository memory that informed a finding.

Run `{build_command}` and report the result. A failed build does not block the review.

Submit all findings in one `COMMENT` review. Do not approve or request changes. \
Attach specific findings to the relevant lines and put general feedback in the \
review body. Post a brief summary comment on the PR covering overall quality, \
key concerns and build/test results.\
"""
