"""Workflow section for new_task (create a new PR)."""

NEW_TASK_WORKFLOW = """\
## Workflow

Deliver the requested changes as a pull request from `{branch_name}` to `{default_branch}`.

If missing information would materially change the solution, ask one focused \
question with `request_clarification`. This ends the run without opening a PR. \
If the tool is unavailable, put `{needs_input_marker}` alone on the first line \
of your final response and the question on the next.\
"""
