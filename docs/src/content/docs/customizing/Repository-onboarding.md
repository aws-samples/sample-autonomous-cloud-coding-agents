---
title: "Repository onboarding"
---

Before submitting tasks against a repository, the repository must be **onboarded** to the platform. A platform administrator onboards it with `bgagent repo onboard <owner/repo>`, which needs no deploy, or with a `Blueprint` in the CDK app, which is checked in and applied by a deploy. Both write the repository's configuration record to the `RepoTable` DynamoDB table.

If you submit a task against a repository that has not been onboarded, the API returns a `422` error with code `REPO_NOT_ONBOARDED`:

```json
{
  "error": {
    "code": "REPO_NOT_ONBOARDED",
    "message": "Repository 'owner/repo' is not onboarded. Register it with 'bgagent repo onboard' or a Blueprint before submitting tasks."
  }
}
```

Contact your platform administrator to onboard a new repository. For details on how administrators register repositories, see the [Developer guide](/sample-autonomous-cloud-coding-agents/developer-guide/repository-preparation).

`bgagent repo offboard <owner/repo>` marks a repository's record removed, and so does deleting its Blueprint and deploying. Both also remove the per-repo settings from the record. A task submitted for a removed repository is answered `REPO_NOT_ONBOARDED`. A record that the command removed expires about 30 days later. A record that a deleted Blueprint removed expires 30 days after the synthesis of the last deploy that still declared the repository: less than 30 days after the removal, and at once when that deploy is more than 30 days old. If a Blueprint declares a repository that the command offboarded, the next deploy activates it again, and it then stays active: to stop it for good, remove its Blueprint.

A repository that is registered again starts from the settings of the new registration. A record that an earlier version removed is the exception: the earlier CLI, and the delete of a Blueprint that an earlier version last deployed, left the settings in the record. Such a record keeps them until it expires, and a repository registered again in that time has them, except those the new registration changes. `bgagent repo show <owner/repo>` lists what a record holds. To remove the settings of such a record, run `bgagent repo offboard <owner/repo>` on it again before the repository is registered again (its 30 days then start again), or `bgagent repo onboard <owner/repo> --unset <column>` for each setting afterwards.