# Plans of changes in flight

A plan records a change that takes more than one pull request or more than one working session: what is done, what is open and what was decided on the way. Whoever continues the change, a person or an agent, starts from the plan and not from the history.

A plan is not a design document (`docs/design/`) and not a decision record (`docs/decisions/`). It is deleted when the change is finished, so what has to outlast the change goes into one of those. Plans are not published on the docs site.

## Form

A plan has these parts, in this order:

- `# <title>`: the change, named by its result
- `Issue: #<number>`, or `Issue: none yet`
- `## Goal`: what is true when the change is finished
- `## Steps`: a checkbox list. A finished step links the file that holds it, an open step says what it waits for, if anything
- `## Progress log`: dated lines, newest last
- `## Decision log`: the date, the decision and its reason

## Rules

- One file per change, named `<issue-number>-<short-name>.md`, or `<short-name>.md` while no issue exists, and linked under "Plans in flight".
- A pull request that finishes a step ticks it and adds a line to the progress log.
- The pull request that finishes the change deletes the file and its line below.

## Plans in flight

- [Hold the reference documents and instruction files to the code](./docs-reference-checks.md)
