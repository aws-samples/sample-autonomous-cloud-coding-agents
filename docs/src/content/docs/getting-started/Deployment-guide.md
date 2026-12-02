---
title: "Deployment guide"
---

This guide covers deploying ABCA into an AWS account, including compute backend choices, scale-to-zero characteristics, and the complete AWS service inventory. For day-to-day development workflow, see the [Developer guide](/sample-autonomous-cloud-coding-agents/developer-guide/introduction). For a quick first deployment, see the [Quick start](/sample-autonomous-cloud-coding-agents/getting-started/quick-start). For least-privilege IAM deployment roles, see [DEPLOYMENT_ROLES.md](/sample-autonomous-cloud-coding-agents/architecture/deployment-roles).

## Architecture overview

ABCA deploys from the `backgroundagent-dev` application stack with nested stacks for selected subsystems, including registry infrastructure. Networking stays in that stack by default; `networkTopology=split` gives it a separate top-level stack. A deployment can provision one or more compute backends:

| Aspect | AgentCore (default) | ECS Fargate (opt-in) | Lambda MicroVMs (experimental) |
|--------|--------------------|--------------------|--------------------|
| **Compute** | Bedrock AgentCore Runtime (Firecracker MicroVMs) | ECS Fargate containers | AWS Lambda MicroVMs |
| **Resources** | 2 vCPU, 8 GB RAM, 2 GB max image size | Build: 4 vCPU / 16 GiB; planning: 2 vCPU / 8 GiB (configurable) | 8 GiB baseline / 32 GiB peak memory |
| **Orchestration** | Durable Lambda (checkpoint/replay) | Same durable Lambda via `ComputeStrategy` | Same durable Lambda via `ComputeStrategy` |
| **Agent mode** | FastAPI server (HTTP invocation) | Batch (run-to-completion) | FastAPI server (lifecycle hooks) |
| **Startup** | ~10s (warm MicroVM) | ~60-180s (Fargate cold start) | ~6s to `RUNNING` (live-measured) |
| **Max duration** | 8 hours (AgentCore service limit) | 9 hours (orchestrator `executionTimeout`) | 8 hours (`maximumDurationInSeconds`) |

All backends are orchestrated by the same durable Lambda function. The `ComputeStrategy` interface abstracts `startSession()`, `pollSession()`, and `stopSession()` -- the ECS strategy calls `ecs:RunTask` / `ecs:DescribeTasks` / `ecs:StopTask` directly from the Lambda. Task orchestration does not use Step Functions; other platform features may use them.

AgentCore is the default. `compute_types` selects a comma-separated list (or a JSON array in `cdk/cdk.json`); its first entry is the repository default. For example, `-c compute_types=agentcore,ecs` deploys both, while `-c compute_types=ecs` deploys only ECS. Repository overrides can select any deployed backend. Memory, Gateway, Registry and the Linear vault remain independently configurable.

Without `compute_types`, legacy `compute_type=ecs` or `compute_type=lambda-microvm` keeps AgentCore alongside that backend, including on upgrade. An unchanged legacy context therefore does not remove AgentCore. Use the updated CLI for lists whose default is not AgentCore or that omit AgentCore; it reads the ordered `ComputeTypes` output. See the [backend transition procedure](/sample-autonomous-cloud-coding-agents/architecture/compute#selecting-and-changing-the-backend) before deliberately removing a backend or changing the default.

### Network stack topology

`networkTopology=inline` is the default. Use `networkTopology=split` for a new environment to put the VPC, subnets, endpoints, flow logs and DNS firewall in `${stackName}-network`. The application stack retains its name, data stores, compute resources and shared Task API. It depends on network exports, so CDK deploys the network first. The complete VPC/subnet/security-group export set stays present across compute-backend changes. Keep the same topology context on subsequent synth, diff and deploy commands.

Every synthesis, local or in the CI build, enforces a **490-resource ceiling per parent or nested template**, including operator configurations outside the census. CDK fails synthesis with the stack name, resource count and ceiling when a template exceeds it. `@aws-cdk/core:stackResourceLimit` accepts a stricter integer from 1 to 490, as either a JSON number or CLI string; it cannot raise the production ceiling.

The budget covers complete configurations, including multiple backends, Gateway, Registry, the Linear vault, managed MicroVM images, alert email, a fork Blueprint, explicit three-zone pins and expanded model allowlists. With the approval, maintenance and MicroVM subsystems in nested stacks, every sampled combination fits inline (the widest is all three backends with every option, on two zones with the default model allowlist); split reduces the application template further. The budget guard never changes topology automatically. The [offline census](/sample-autonomous-cloud-coding-agents/developer-guide/repository-preparation#stack-decomposition-and-synthesis-budgets) reports counts for each supported profile.

For a **new installation**:

```bash
mise //cdk:deploy -- --all \
  -c networkTopology=split -c compute_types=agentcore
```

Replace the compute list as needed and supply image settings for MicroVM. Persist the selected context in `cdk/cdk.json` for subsequent synth, diff and deploy commands. The split preserves the supported-AZ policy, HTTPS egress, endpoints and DNS observation mode. Configure additional Blueprint domains in `cdk/src/blueprints/definitions.ts`; both stacks consume those inputs before repository resources are constructed.

**Existing inline-to-split migration is deferred.** Do not flip `networkTopology` on an existing inline deployment. An ordinary deploy creates a new VPC and removes old resources; identical logical IDs in different stacks do not preserve physical identity. Keep the existing topology until a separately reviewed migration has established resource-type eligibility, source retention and cleanup behavior, an ownership mapping, physical-ID/data preservation, and rollback on a populated disposable deployment. The `cdk refactor --unstable=refactor` criterion in #852 remains open; it is not waived or satisfied by synthesis tests.

This change does not install broad retention, change the Blueprint provider or create an ownership ledger. Those prerequisites belong in separate releases. The guardrail versioning scheme, once listed with them, was replaced separately ([#1079](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/issues/1079)). CloudFormation exports still prevent removing a network used by the application; switching back to `inline` is not an automatic rollback. See [ADR-023's deferred work](/sample-autonomous-cloud-coding-agents/decisions/adr-023-cloudformation-stack-boundaries#deferred-migration-work).

Stacks used to test earlier revisions with `blueprintProvisioning=prepare|adopt|managed` or the broad retention aspect require a separate recovery plan before adopting this narrowed version. Returning those stacks directly to the original Blueprint provider can overwrite or soft-delete repository rows. Synthesis rejects the removed `blueprintProvisioning` and `guardrailVersionMigration` context keys instead of silently ignoring them; removing those keys does not make an experimental stack safe to update. Preserve its deployed templates, repository data and ledger inventory; the removed experimental modes are not an upgrade path supported by this release.

#### Reducing AZs in an existing split network

A normal `--all` deployment updates the network first, so removing an AZ can fail because the old application still imports its private-subnet export. Reducing the count also shifts CDK's private-subnet CIDRs unless the vacated address slot stays reserved. Use the following staged procedure for a **three-to-two-zone reduction that keeps the first two existing AZs in their original order**. Replacing or reordering AZs requires a separate network migration.

1. Pause automated deployments, task submissions, webhooks and scheduled work. Drain running and suspended sessions. Record the deployed templates, AZ order, subnet CIDRs, physical IDs and network exports. Keep the same account, region, stack identity, backend, image and Blueprint configuration throughout.
2. Persist the target AZ list in the existing `cdk/cdk.json` context, keeping `networkTopology=split`. Increase `networkReservedAzs` by the number of removed trailing AZs, so active plus reserved slots remains constant. For three active zones with no reservations, the target is two active zones and one reserved slot. These example names must match the deployment's first two AZs:

   ```json
   "agentcore:availabilityZones": ["us-east-1a", "us-east-1b"],
   "networkReservedAzs": 1
   ```

   `networkReservedAzs` accepts an integer from 0 to 6, as a JSON number or CLI string; the default is 0. It reserves address space and creates no AWS resources. Keep this setting in every subsequent synth/deploy, including automation.
3. Set `APP_STACK` to the existing application stack name and review both target templates. The remaining subnets must keep their logical IDs, CIDRs and AZs; the target application must stop importing the removed subnet. Stop if the diff changes a retained subnet or any unrelated configuration.

   ```bash
   APP_STACK=backgroundagent-dev
   mise //cdk:diff -- --all --method template
   ```

4. Deploy **only the application**, leaving the existing three-zone network in place. `--exclusively` prevents CDK from deploying its network dependency:

   ```bash
   mise //cdk:deploy -- "$APP_STACK" --exclusively
   ```

5. Copy each removed private-subnet export's exact name from the deployed network outputs. Verify that `list-imports` returns `[]` before changing the network. Any additional consumer stack must also release that export.

   ```bash
   aws cloudformation describe-stacks --stack-name "${APP_STACK}-network" \
     --query 'Stacks[0].Outputs[].{ExportName:ExportName,Value:OutputValue}' --output table
   REMOVED_SUBNET_EXPORT='<exact removed private-subnet export name>'
   aws cloudformation list-imports --export-name "$REMOVED_SUBNET_EXPORT" \
     --query Imports --output json
   ```

6. Deploy both stacks with the same persisted target context. The network can now remove the unused export and AZ resources. Verify the remaining subnet physical IDs and CIDRs, DNS/egress behavior and a task before resuming producers and automation.

   ```bash
   mise //cdk:deploy -- --all
   ```

To restore the previous three-zone layout, restore its AZ list and reservation count, then deploy the network before the application (`--all` uses this order). The network must recreate the third subnet and export before the application imports it again. Keep active plus reserved slots constant during this recovery too.

Local synthesis tests verify the import ordering and unchanged remaining subnet properties for all three backends. This procedure still requires a disposable AWS rehearsal before a production network update.

### Lambda MicroVMs backend (experimental)

> **Not for production.** `lambda-microvm` carries no smoke-parity guarantee for an unattended deployment. Keep production repositories on `agentcore` or `ecs`. Synth emits a verification warning whenever a MicroVM image is configured; selecting the backend without an image emits a separate setup warning. Design detail: [COMPUTE.md](/sample-autonomous-cloud-coding-agents/architecture/compute) and [ADR-021](/sample-autonomous-cloud-coding-agents/decisions/adr-021-lambda-microvms-compute-backend).

Include it in the deployment's backend list, preserving any backends already in use. A new installation also selects the nested layout:

```bash
mise //cdk:deploy -- --context compute_types=agentcore,lambda-microvm --context microvm_nested_stack=true
```

Existing flat installations must retain `microvm_nested_stack=false` until
completing the [resource migration](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/docs/verification/645-p3-nested-stack.md).

**You must re-bootstrap first.** This is the single most common way this backend fails, and the failure does not look like a configuration problem:

1. Check the bootstrap policy bundle already deployed in the account:

   ```bash
   aws cloudformation describe-stacks --stack-name CDKToolkit \
     --query "Stacks[0].Outputs[?OutputKey=='BootstrapPolicyVersion'].OutputValue | [0]" --output text
   ```

2. If it is **below 1.6.0**, re-bootstrap with the backend included in `ComputeTypes` (for example `agentcore,lambda-microvm`). `cdk bootstrap` cannot pass template parameters, so the parameter goes on the `CDKToolkit` stack directly: see [Bootstrap with least-privilege](#bootstrap-with-least-privilege).

   Bundle 1.6.0 adds the `MicrovmPassRoles` statement, without which the CDK-managed MicroVM image deploy fails with an `iam:PassRole` **AccessDenied on the build role** -- an IAM error that reads like a code bug. Rationale and the live evidence for the missing `iam:PassedToService` condition: [DEPLOYMENT_ROLES.md](/sample-autonomous-cloud-coding-agents/architecture/deployment-roles#iacrole-abca-compute-lambdamicrovms).

3. Regional availability is limited (5 Regions at launch; the list is the `compute.lambda-microvm` entry of the [capability catalog](#regional-availability)). Synth fails fast with the supported list if the stack's Region is not among them, and `bgagent setup` rejects the backend before it runs the diff; `bgagent platform doctor` probes it live.

Operational notes specific to this backend:

- **Nothing self-terminates.** A MicroVM whose task finished, crashed, or hung stays `RUNNING` and billing until the 8-hour cap. The orchestrator calls `TerminateMicrovm` on finalize, and the heartbeat-staleness check detects loss of the in-guest heartbeat writer (a pipeline hang can leave that writer running) -- but a leaked handle is a cost incident. The one exception: the service reaps a VM whose `/run` hook returns 4xx (~12s).
- **Logs** land in `/aws/lambda-microvms/<image-name>`. Guest stdout goes there too, which is the fallback path when the agent cannot reach the application log group.
- **Approval-wait sleep.** With `microvm_approval_suspend_enabled=true`, a task waiting for approval sleeps after its `microvm_sleep_after_s` delay (default 60 s, `--microvm-sleep-after off` keeps it awake) and wakes on the decision or 60 s before the gate deadline. A Parameter Store switch created by the stack can stop new suspensions without a redeploy; it never strands a suspended worker. Only images that declare the lifecycle protocol are suspended.
- **Registry tools share the runtime network restriction.** Remote HTTP/SSE MCP assets need reachable HTTPS/443 endpoints. AgentCore and ECS defaults also block remote non-443 ports. `stdio` programs run locally but their outbound calls remain restricted; resolution does not test connectivity. The image builder's 80/443 access does not widen runtime egress. See [REGISTRY.md](/sample-autonomous-cloud-coding-agents/architecture/registry).
- **Logging failures leave a line on stdout.** When a debug or warn write to CloudWatch fails, the agent prints `[server/debug/self] CloudWatch write failed: <error class>: <error message>` (`[server/warn/self]` for the warn writer) to stdout and makes no further AWS call for it. Nothing counts these lines and no metric or alarm is configured; verify collection in the guest log stream while the VM is running.

### Optional Agent Registry

Without a [deployment profile](#deployment-profiles), AWS Agent Registry is enabled. In an account or Region where the service is unavailable or prohibited, set `agentRegistry` to `false` in `abca.deployment.json`, or use the context switch, to omit the registry, its REST API, IAM grants, environment wiring and stack outputs:

```bash
cdk deploy --context enableAgentRegistry=false
```

Blueprints without `registry://` asset references continue to work. A remaining registry reference fails task startup rather than silently skipping the asset.

The string form is case-sensitive: use lowercase `true` or `false`. Any other value fails synthesis with an actionable validation error.

This context is an infrastructure switch, not a pause control. Applying it to an existing enabled deployment deletes the CloudFormation-managed registry and its records; re-enabling creates an empty registry that must be republished. The optional network split preserves that lifecycle; registry retention remains deferred. See [REGISTRY.md](/sample-autonomous-cloud-coding-agents/architecture/registry) for the catalog migration and runtime behavior.

## Bootstrap with least-privilege

By default, `cdk bootstrap` gives the CloudFormation execution role `AdministratorAccess`. ABCA bootstraps with its own template instead, which attaches the scoped `IaCRole-ABCA-*` policies described in [DEPLOYMENT_ROLES.md](/sample-autonomous-cloud-coding-agents/architecture/deployment-roles). Those policies cover stacks named `backgroundagent-dev` or `backgroundagent-dev-<suffix>` only. `bgagent setup` prepares the bootstrap as part of a deploy (see [Choosing features with `bgagent setup`](#choosing-features-with-bgagent-setup)); the commands here are for deploying with mise directly.

**An account and Region with no `CDKToolkit` stack:**

```bash
mise //cdk:bootstrap
```

The task regenerates the artifacts in `cdk/bootstrap/` and runs `cdk bootstrap` with `cdk/bootstrap/bootstrap-template.yaml`. Arguments after `--` go to `cdk bootstrap`. During the run the CDK CLI prints `Using default execution policy of 'arn:aws:iam::aws:policy/AdministratorAccess'`. That line describes the standard template: this one attaches the ABCA policies, unless `--cloudformation-execution-policies` is passed, which attaches that list in their place.

**Compute backends.** The AgentCore policy is always in the bootstrap's policy set. ECS Fargate and Lambda MicroVMs each have their own policy, added only when the `ComputeTypes` parameter of the `CDKToolkit` stack lists the backend (`ecs`, `lambda-microvm`). `cdk bootstrap` cannot set that parameter: bootstrap first, then update it as shown under [Using these policies](/sample-autonomous-cloud-coding-agents/architecture/deployment-roles#using-these-policies).

**An account that already has a bootstrap:**

- **An older ABCA bundle:** run `mise //cdk:bootstrap` again from the checkout you deploy. The stack keeps its `ComputeTypes` value.
- **A standard CDK bootstrap:** every CDK app in the account and Region deploys through the same execution role, so `bgagent setup` leaves it unchanged and skips the preflight below. `mise //cdk:bootstrap` replaces it. The execution role then carries the ABCA policies in place of `AdministratorAccess`, so every other CDK app that deploys through it can deploy only what those policies allow. The exception is a standard bootstrap that was given `--cloudformation-execution-policies`: that list stays attached in place of the ABCA policies. The task also replaces a bootstrap whose CDK bootstrap version (the `BootstrapVersion` output) is newer than this template's. [Using these policies](/sample-autonomous-cloud-coding-agents/architecture/deployment-roles#using-these-policies) says why the task passes `--force` and how to check the result.

### Bootstrap preflight

Before it runs `cdk deploy`, `mise //cdk:deploy` compares the outputs of the `CDKToolkit` stack with the checkout. A bootstrap the check rejects stops the task there, instead of failing with an IAM `AccessDenied` after every asset is built and uploaded.

`mise //cdk:preflight` runs the same check on its own. It is read-only. It needs the AWS CLI on `PATH` and no permission beyond `cloudformation:DescribeStacks`. Arguments after `--` are those of the deploy (`--profile`, `--region`, `-c compute_types=...`), plus `--json` for CI.

The compute backends the preflight checks are those of the `compute_types` (or `compute_type`) context, from `-c` arguments and `cdk/cdk.json`. A backend that only the `compute` list of a [deployment profile](#profile-file-and-precedence) selects is not checked. A bare `cdk deploy` does not run the preflight.

| Result | When | What to do |
|---|---|---|
| PASS | The account's bundle is this checkout's version or newer, and its policy set covers the compute backends in `compute_types` | Nothing: the deploy continues |
| WARN | Same version, different policy hash: the account was bootstrapped from policies that differ from this checkout's | The deploy continues. Bootstrap again if it is denied |
| FAIL | No `CDKToolkit` stack | `mise //cdk:bootstrap` |
| FAIL | A standard CDK bootstrap (no `BootstrapPolicyVersion` output) | Replace it, or keep it and set `ABCA_SKIP_BOOTSTRAP_PREFLIGHT=1` (see above) |
| FAIL | An older bundle than this checkout's | Bootstrap again (see above) with the same account, Region and profile, then deploy again |
| FAIL | The policy of a compute backend named in `compute_types` is missing | Add the backend to `ComputeTypes` (see above) |
| FAIL | The stack could not be read (no AWS CLI on `PATH`, expired credentials) | Fix the cause and run it again |

The exit code is 1 on FAIL and 0 otherwise. `ABCA_SKIP_BOOTSTRAP_PREFLIGHT=1` skips the check. [Versioning](/sample-autonomous-cloud-coding-agents/architecture/deployment-roles#versioning) says what the three compared values are, and what they do not show.

## Deployment profiles

ABCA's core always deploys:
- the AgentCore runtime with VPC/DNS egress controls;
- the Task API, with Cognito and API-key authentication;
- task state, admission and concurrency control, and budgets;
- repository onboarding and the GitHub task/PR workflow;
- Cedar HITL approvals and audit events;
- attachments, reconcilers, alarms and diagnostics.

Six features are optional and can be enabled independently ([ADR-024](/sample-autonomous-cloud-coding-agents/decisions/adr-024-deployment-profiles)):

| Feature (`abca.deployment.json` key) | Context switch | Root resources (enabled alone) | Region-limited by |
|---|---|---:|---|
| Slack (`slack`) | `enableSlack` | ~51 | — |
| Linear (`linear`) | `enableLinear` | ~45 | — |
| Jira (`jira`) | `enableJira` | ~35 | — |
| Deploy-preview screenshots (`deployPreviewScreenshots`) | `enableDeployPreviewScreenshots` | ~23 | AgentCore Built-in Tools (Browser) |
| AWS Agent Registry (`agentRegistry`) | `enableAgentRegistry` | 2 (plus nested stacks) | AWS Agent Registry |
| Tool Gateway (`toolGateway`, experimental) | `enableToolGateway` | ~7 | AgentCore Gateway |

Linear and Jira share the stranded-orchestration sweep and the iteration heartbeat, so enabling both costs slightly less than the sum. The minimal profile deploys about 317 root resources; the legacy topology deploys about 463.

### Choosing features with `bgagent setup`

Run the wizard from your ABCA checkout. The examples use the short `bgagent` form. Without a global install, run `node lib/bin/bgagent.js setup …` from `cli/` instead, as the [Quick Start](/sample-autonomous-cloud-coding-agents/getting-started/quick-start) Step 3 does. Setup prints its next steps in whichever form you launched it with.

```bash
bgagent setup                                   # interactive
bgagent setup --features slack,jira --yes       # scripted
bgagent setup --features none --no-deploy       # only write the profile
bgagent setup -c networkTopology=split          # pass the context you deploy with
```

The wizard works in this order:

1. Resolves the Region (`--region`, configured region, `AWS_REGION`) and rejects Regions without AgentCore Runtime and Memory. It shows the AWS account and identity your credentials resolve to (STS `GetCallerIdentity`) and asks you to confirm it. Before deploying it also checks for a running container engine, because the agent image is built locally: `CDK_DOCKER` if set, otherwise Docker, otherwise Finch (passed to CDK as `CDK_DOCKER=finch`).
   - **Which deployment:** without `--stack-name`, it lists the ABCA deployments already in the account and Region. You can update one, or create a new deployment under a name you choose (the suggestion avoids existing names). With none yet, it asks for a name (default `backgroundagent-dev`).
   - **Stack names:** ABCA's least-privilege bootstrap scopes its deploy role to `backgroundagent-dev` and `backgroundagent-dev-<suffix>`. When the account uses it (or setup installs it), setup only creates stacks with those names, for example `backgroundagent-dev-team-b`; a name outside that scope would fail partway through the create and leave a stack in `ROLLBACK_FAILED`. A standard CDK bootstrap with administrator access deploys any name. A stack that exists but is not a working deployment (for example after a failed first create) is not listed; setup tells you to delete it or pass `--stack-name`.
2. Reads the existing stack (`--stack-name`, default `backgroundagent-dev`). It preselects the features listed in the stack's `DeploymentFeatures` output, or infers them for stacks that predate profiles. Accepting the defaults never removes anything. A new stack defaults to the minimal profile.
   - The wizard passes only `stackName`, the profile and any `-c/--context key=value` you supply to CDK, alongside whatever `cdk/cdk.json` already holds.
   - It refuses to continue if a `${stackName}-network` stack exists and `networkTopology=split` is missing from `--context` and `cdk/cdk.json`, because dropping it would rebuild the VPC rather than change features. Compute comes from the stack itself (see step 3).
3. **New installations only:** asks where agents run: AgentCore Runtime (recommended), ECS Fargate, or both (`--compute agentcore|ecs|agentcore,ecs` when scripted). The first backend is the repository default. An existing stack keeps its deployed backends (`ComputeTypes` output; stacks from before it that report a non-AgentCore `ComputeSubstrate` must pass `--compute`). `--compute` may add a backend, and setup warns before changing which one is first, but it refuses to remove one (see the [backend transition procedure](/sample-autonomous-cloud-coding-agents/architecture/compute#selecting-and-changing-the-backend)). Lambda MicroVMs are experimental and are selected only with `--compute`. Setup rejects a backend that the [capability catalog](#regional-availability) does not list for the Region (only Lambda MicroVMs is Region-limited) before it asks about features or runs the diff, whether the backend comes from `--compute`, the existing stack or the profile.
4. Marks features that the Region does not support as unavailable and does not offer them. A scripted request for one fails with the supported Regions.
5. Plans any one-time account preparation and lists it on the review screen:
   - **No `CDKToolkit` stack:** installs ABCA's least-privilege CDK bootstrap (`mise //cdk:bootstrap`). For ECS it also sets the bootstrap's `ComputeTypes` parameter, which `cdk bootstrap` cannot set.
   - **An older ABCA bootstrap:** updates it to the version this CLI requires, and adds missing backends to `ComputeTypes`.
   - **A standard CDK bootstrap** (no ABCA policy outputs): left unchanged, because other apps in the account may depend on it. `mise //cdk:deploy` starts with a check that fails on a standard bootstrap, so setup passes `ABCA_SKIP_BOOTSTRAP_PREFLIGHT=1` to that deploy, and the review screen says so. To switch to the least-privilege bootstrap instead, run `mise //cdk:bootstrap` before setup: see [Bootstrap with least-privilege](#bootstrap-with-least-privilege).

   Preparation runs only after you confirm the deploy.
6. Shows a review screen of what you chose, then runs `cdk diff` against a temporary copy of the profile and summarizes it in one line (for example `317 to create · 0 to update · 0 to remove`). The full change list goes to `~/.bgagent/logs/<stack>/setup-changes.log`. Nothing in the repository changes until you confirm.
7. Requires stronger confirmation if the diff deletes, replaces or orphans state-bearing resources (DynamoDB tables, secrets, buckets, log groups, user pools, VPCs, nested stacks): type the stack name interactively, or pass `--accept-data-loss` together with `--yes`. Declining, or closing the terminal at any prompt, exits with code 130 and leaves the repository unchanged.
8. Prepares the account, writes `abca.deployment.json` (or `abca.deployment.<stack>.json`), and deploys with `mise //cdk:deploy -- -c stackName=<name> -c deploymentProfile=<file> --all`. If preparation fails, nothing is written.
   - While deploying, it shows a progress bar and one line per component (Networking, Task API, Agent runtime, each enabled feature), with a check mark as each finishes. Raw CDK output goes to `~/.bgagent/logs/<stack>/setup-deploy.log`.
   - Your confirmation replaces CDK's own IAM approval prompt; the change summary says how many IAM roles and policies are included.
   - On success it configures the CLI from the stack outputs and prints next steps, in the same command form you launched setup with. A new installation lists storing a GitHub token, creating a user, signing in and onboarding a repository. Any Slack, Linear or Jira feature added by this run lists its own setup command. If the CLI was previously signed in to another stack's user pool, the cached tokens are removed; run `bgagent login` again. On failure it names the failed component and CloudFormation's reason, and keeps your selection so you can rerun.

`--no-deploy` writes the profile without a diff. If it removes a stateful feature from an existing stack, it asks for the same data-loss confirmation, because the next `mise //cdk:deploy` applies the removal with no wizard in the loop.

Commit `abca.deployment.json`. Each additional deployment from the same checkout gets its own `abca.deployment.<stackName>.json`, so deploying one never changes another's features. Synthesis uses only the file matching `-c stackName=…`: the default stack `backgroundagent-dev` uses `abca.deployment.json`, and any other stack without its own file keeps the legacy topology rather than inheriting the default stack's features. Every synthesis reads the profile, including `mise //cdk:synth`, `mise //cdk:deploy` and the CI build.

Deployments in one account and Region share the CDK bootstrap and two account-level logging settings: Bedrock model-invocation logging and the API Gateway CloudWatch role. Each setting has one owner. By default every deployment owns them, so the one deployed last takes them over. [Account-level logging](#account-level-logging) says how to name one owner and how to retire it.

### Profile file and precedence

```json
{
  "schemaVersion": 1,
  "features": {
    "slack": false,
    "linear": false,
    "jira": false,
    "deployPreviewScreenshots": false,
    "agentRegistry": false,
    "toolGateway": false
  },
  "compute": ["agentcore"]
}
```

Every feature must be listed explicitly. `accountLoggingOwner` is optional (`true` or `false`, default `true`): whether the deployment owns the account-level logging settings of its account and Region ([Account-level logging](#account-level-logging)). The `accountLoggingOwner` context switch overrides it (`-c accountLoggingOwner=false`). `compute` is optional: the ordered list of backends, first = repository default. It applies unless `compute_types` or `compute_type` context is set, so a later plain `mise //cdk:deploy` keeps the backends `bgagent setup` deployed. Without it, today's compute context rules apply. Unknown keys, a different `schemaVersion` or a non-boolean value fail synthesis. For each feature, the first source that sets it wins:

1. the per-feature context switch (for example `-c enableSlack=true`);
2. the profile;
3. the legacy topology.

`-c deploymentProfile=<path>` selects another file; relative paths resolve against the repository root, not `cdk/`. `-c deploymentProfile=none` ignores the profile. The wizard refuses to deploy while `~/.cdk.json`, `cdk/cdk.json` or `cdk/cdk.context.json` sets a switch that contradicts your selection.

**No profile means no change.** Without `abca.deployment.json`, Slack, Linear, Jira, screenshots and the Agent Registry deploy as before, and the Tool Gateway stays opt-in. The only template change for an existing stack is the new `DeploymentFeatures` output.

### What disabling a feature removes

A disabled feature synthesizes no API routes, WAF body-size exemptions, Lambdas, IAM grants, tables, secrets, fan-out wiring, alarms or outputs. That includes the compute roles (AgentCore, ECS, MicroVM): they can read a tracker's OAuth secrets only when that tracker is deployed. Screenshot-to-Linear or screenshot-to-Jira posting exists only when screenshots and that tracker are both enabled. The orchestration table and live reconciler remain core because the reconciler also owns per-task budget rollups. The task table keeps its `LinearIssueIndex` and `JiraIssueIndex` indexes, which do nothing while unused.

Removing a feature from an existing stack **deletes its data**: Slack installations and mappings, Linear and Jira workspace registries, project and user mappings, webhook secrets, the screenshot bucket, or the Agent Registry and its records. Re-enabling it creates empty resources, and there is no import or recovery path. Rerun the feature's setup command (`bgagent slack setup`, `bgagent linear setup`, `bgagent jira setup`, `bgagent github set-webhook-secret`), and republish registry assets. Per-workspace OAuth secrets created by the CLI (`bgagent-linear-oauth-*`, `bgagent-jira-oauth-*`, `bgagent/slack/*`) are not managed by CloudFormation and survive removal. Delete them separately if you no longer need them.

CLI commands for an omitted feature (for example `bgagent slack setup`) fail with a message directing you to `bgagent setup`. They check the stack named by `--stack-name`, or else the stack the CLI was configured from (`bgagent setup` or `bgagent configure --stack-name`); with neither, the command runs its own checks.

### Regional availability

`contracts/deployment-capabilities.json` records the services each capability needs, the Regions that support it, and the source and date of the last verification. Its `compute` section lists the compute backends in the same way; Lambda MicroVMs is the only Region-limited one. `source` and `lastVerified` describe core and the features only: the Lambda MicroVMs Regions come from the launch list of [ADR-021](/sample-autonomous-cloud-coding-agents/decisions/adr-021-lambda-microvms-compute-backend#regional-availability-enforcement) (2026-06-22). CDK synthesis enforces the catalog for a concrete Region, so a deploy made without the wizard also fails before CloudFormation runs. Environment-agnostic synthesis is not checked.

A Region listed in the catalog has the required services; the list says nothing more. It includes `us-gov-west-1` for the core platform, but ABCA's least-privilege bootstrap, which `bgagent setup` installs when the account and Region have no `CDKToolkit` stack, covers the commercial `aws` partition only and cannot deploy ABCA in another one. See [DEPLOYMENT_ROLES.md](/sample-autonomous-cloud-coding-agents/architecture/deployment-roles#using-these-policies).

To update the data when AWS expands coverage:

1. Check the [supported AgentCore Regions](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-regions.html) page. For `compute.lambda-microvm`, check the Regions where AWS Lambda MicroVMs has launched.
2. Edit `regions` in `contracts/deployment-capabilities.json`. Set `lastVerified` only when you have checked the AgentCore page again. The date records the last check of that page.
3. Mirror the change into `cli/src/deployment-capabilities.ts`.
4. Run `mise //cdk:test` and `mise //cli:build`. The parity test fails if the mirror drifts, and the census fails if a footprint estimate drifts by more than 15%.

A stale entry blocks a newly supported Region until it is updated. The check fails closed by design, and for core and the features there is no context override: editing the catalog is the only way to unblock a Region. Lambda MicroVMs keeps the escape hatch of ADR-021: `-c microvm_region_override=true` (or the same key in `cdk/cdk.json`) lifts its check, at synthesis and in `bgagent setup`, until the catalog lists the Region. Stacks that synthesize without a concrete Region (for example CI without credentials) are not checked; synthesis fails before any AWS lookup when a Region is known.

### Optional operator console

The operator console is a read-only web UI for tasks, approvals and agent health. It deploys as a separate stack, `${stackName}-console`: a private S3 bucket served through CloudFront, plus a Cognito app client and managed-login domain on the platform's existing user pool. Enable it with:

```bash
mise //cdk:deploy -- --all -c operatorConsole=true
```

`--all` is required because the app now has more than one stack. The deploy task builds the bundle (`mise //web:bundle`) first. Open the `ConsoleUrl` stack output and sign in with the same Cognito user as the `bgagent` CLI.

The static app shell is public, like any single-page app on a CDN. It holds no data or secrets. Every request for data goes to the REST API, which requires a Cognito ID token. The console stack also deploys a small console-only API for the issue picker. It lists the open issues of onboarded repositories, using the stored GitHub token on the server side; the browser never receives the token. That API requires a Cognito ID token on every route, and its CORS rules allow only the console's own address. To sign in from a local `vite` dev server against a deployed stack, add `-c operatorConsoleDevOrigins=http://localhost:5173`. Bootstrap policy bundle 1.8.0 or later is required for the managed-login domain; `mise //cdk:preflight` reports a stale bundle.

## Account-level logging

Two settings belong to an account and Region, not to a deployment:

| Setting | Created by the owner | What depends on it |
|---------|----------------------|--------------------|
| Bedrock model-invocation logging | Log group `/aws/bedrock/model-invocation-logs/<stack>` (three-month retention, deleted with the stack), `BedrockLoggingRole`, and a custom resource that calls `PutModelInvocationLoggingConfiguration` | Per-task cost attribution: Bedrock records `requestMetadata` only while logging is on ([Cost attribution](/sample-autonomous-cloud-coding-agents/getting-started/cost-attribution)) |
| API Gateway CloudWatch role | `AWS::ApiGateway::Account` and its role, for the Task API and the registry API | Method logging of every REST API in the account and Region |

The account holds one value of each, so only one deployment can own them. Before this setting existed every deployment set both, and the last one deployed won. Deleting that deployment then left the Bedrock configuration pointing at a deleted log group, silently, for the deployments that remained.

### Naming the owner

`accountLoggingOwner` is a deploy-time setting, `true` by default, so existing deployments behave as before. Set it in the profile file (`abca.deployment.json` or `abca.deployment.<stack>.json`):

```json
{ "schemaVersion": 1, "features": { "...": false }, "accountLoggingOwner": false }
```

A deployment with `accountLoggingOwner: false` creates none of the log group, the role, the custom resource or the API Gateway account role, and both of its REST APIs set `cloudWatchRole: false`. It still writes API access logs to its own log groups, and it relies on the owner's account role for method logging. The stack output `AccountLoggingOwner` (`true` or `false`) records the value; a stack from before the setting has no output and owns the settings.

API Gateway method logging needs a CloudWatch role in the account. When no role is set, API Gateway rejects the stage and the deploy fails. `bgagent setup` checks first: it refuses to deploy a non-owner into an account and Region where no role is set, and tells you to deploy the owner first or pass `--account-logging-owner true`.

### What `bgagent setup` and `bgagent platform doctor` report

`bgagent setup` reads `GetModelInvocationLoggingConfiguration` and `apigateway:GetAccount`, then prints which deployment owns each setting and whether that stack still exists. The Bedrock owner comes from the log group name (`/aws/bedrock/model-invocation-logs/<stack>`). The API Gateway owner comes from the stack that holds the role.

- A new deployment in an account and Region where another live ABCA deployment owns the settings defaults to `accountLoggingOwner: false`, says so, and writes it to its profile. Pass `--account-logging-owner true` to take the settings over instead.
- With no live owner, a new deployment owns them.
- An existing deployment keeps the value in its profile, or else the value its stack published.
- Setting an owner to `false` warns you to hand the settings to another deployment first, because the stack then deletes its log group. If no other live deployment owns the settings, `setup` refuses to deploy that change: deploy the successor with `--account-logging-owner true` first, or pass `--accept-data-loss` to deploy anyway.
- When `setup` cannot read the current owners (a denied or failed read, or an owning stack it cannot check) and nothing else decides the value, it stops and asks you to pass `--account-logging-owner true` or `false`. It does not guess, because a wrong guess either takes the settings over or leaves them without an owner.

`bgagent platform doctor` repeats the report as two checks and warns when:

- Bedrock logging points at a log group that does not exist, or at a stack that no longer exists;
- Bedrock logging is not configured, or points at a log group that no ABCA deployment created;
- the API Gateway role belongs to a deleted stack (the role is retained, so logging still works), is not an ABCA role, or is not set;
- the owner of the API Gateway role cannot be checked (for example a denied CloudFormation read). The check then says the owner is unknown, not that there is none.

The reads need `bedrock:GetModelInvocationLoggingConfiguration`, `apigateway:GET` on `/account`, `logs:DescribeLogGroups`, and `cloudformation:DescribeStacks` and `DescribeStackResources`. A read that is denied is a warning, not a verdict. The bootstrap policies already allow the first two for the CloudFormation execution role, so no re-bootstrap is needed.

### Retiring a deployment

If the deployment you retire does not own the settings, nothing needs handing over. If it does:

1. **Pick the successor**: another live deployment in the same account and Region.
2. **Hand over.** In the successor's profile set `accountLoggingOwner` to `true` (or remove the key) and deploy it, for example `bgagent setup --stack-name <successor> --account-logging-owner true`. A successor that was a non-owner creates its log group, role and custom resource, and its first deploy points Bedrock and API Gateway at them. A successor that already owned its own copies changes nothing in CloudFormation, so re-apply Bedrock logging yourself with the `put-model-invocation-logging-configuration` command in [Cost attribution](/sample-autonomous-cloud-coding-agents/getting-started/cost-attribution), using the successor's log group and `BedrockLoggingRole`, and set the API Gateway role with `aws apigateway update-account --patch-operations op=replace,path=/cloudwatchRoleArn,value=<successor role ARN>`.
3. **Verify delivery under the successor before removing anything.**
   - `bgagent platform doctor --stack-name <successor>` shows the successor as the owner of both settings, with no warning.
   - `aws bedrock get-model-invocation-logging-configuration` names `/aws/bedrock/model-invocation-logs/<successor>`, and `aws apigateway get-account` shows the successor's role.
   - Run a task, then check that new records with `requestMetadata` arrive: `aws logs tail /aws/bedrock/model-invocation-logs/<successor> --since 10m`.
4. **Move the log readers.** Dashboards, Logs Insights queries, metric filters and subscription filters that read `/aws/bedrock/model-invocation-logs/<retiring>` read nothing new from now on. Point them at the successor's log group. History stays in the old group.
5. **Settle retention.** The old log group has three-month retention and is deleted with its stack. Export what you need to keep first. The successor's group starts empty and has the same retention.
6. **Delete the retiring stack**, then run `bgagent platform doctor` on the successor again. The API Gateway role of a deleted owner is retained in the account, but the successor's role replaced it in step 2.

Integrations are separate from the logging owner. Before you delete a deployment, run `bgagent platform integrations list` and, for each installation it owns, either hand it to a live deployment with `handoff` or give it up with `release`. A claim left behind by a deleted stack keeps every other deployment from connecting that workspace until you run `bgagent platform integrations release <provider> <id> --owner <retired-stack>`.

Retiring an owner without these steps leaves Bedrock logging pointing at a deleted log group (no per-task cost data until another deployment takes it over) and an API Gateway role no live deployment manages.

## Integration ownership

A Slack workspace, a Jira site or a Linear workspace can be connected to one deployment of an AWS account and Region. The factories of that deployment share the connection. Before this rule, two deployments in one account could read each other's tokens, and installing a second deployment into a Slack workspace replaced the first one's bot token.

### How a connection is claimed

Before a deployment stores anything for an installation, it claims it. The claim is a small Secrets Manager secret, `bgagent-claims/<provider>/<id>`, that holds the name and Region of the owning deployment and no credential. It is created with `CreateSecret`, which fails when the name exists, so two deployments that connect the same workspace at the same moment cannot both win.

Each claim carries the tag `bgagent:deployment=<owner>`. A deployment's Lambda functions can create a claim only with their own name in that tag, and can delete only claims tagged with their own name. They can read any claim, to name the owner in a refusal. The CLI acts with your own AWS credentials, so `handoff` and `release` are limited by your IAM permissions, not by the tag.

| Provider | Claimed by | Claim id |
|----------|-----------|----------|
| Slack | the OAuth callback of the deployment's Slack app | team id |
| Jira | `bgagent jira setup` | cloud id |
| Linear | `bgagent linear setup` and `bgagent linear add-workspace` | workspace id |

A claim covers one AWS account and Region, because Secrets Manager is regional. A deployment in another Region of the same account is not stopped by it. The owner can reconnect at any time. Any other deployment is refused before it reads or replaces a credential, and the refusal names the owner. With the Linear identity vault (`enableLinearIdentityVault`), setup registers an AgentCore provider whose name is per workspace slug and shared by the account, before the workspace id is known. So it first claims the slug as well (`bgagent-claims/linear/slug=<slug>`), and a slug another deployment holds is refused before the provider is touched. A workspace connected with the vault before this release has no slug claim until its owner runs `bgagent linear setup` or `bgagent platform integrations migrate linear <slug>` again. The Slack callback answers with HTTP 409 and an error page. The CLI exits with an error.

### Where credentials are stored

A new connection stores its credential under `bgagent/<deployment>/<provider>/<id>`. The id is the Slack team id, the Jira cloud id or the Linear workspace slug. Each deployment's IAM grants cover `bgagent/<deployment>/<provider>/*`, including the grants that write back a refreshed Jira or Linear token. A stack name cannot contain `/`, so that pattern never matches the secrets of another deployment. The stack names `slack` and `webhook` are refused at synth, because `bgagent/slack/...` and `bgagent/webhook/...` are the names of older account-wide secrets.

Connections made before this release sit under the account-wide names `bgagent/slack/<team>`, `bgagent-jira-oauth-<cloudId>` and `bgagent-linear-oauth-<slug>`. Every deployment keeps the grants for those names until you retire them, so an upgrade breaks nothing. The stack output `LegacyIntegrationSecretGrants` shows whether a deployment still holds them.

The claim stops a competing install. It does not take away the old access. While a deployment still holds the account-wide grants, it can read and replace every connection under the old names, whoever owns the claim. A deployment is cut off from another's tokens only after you retire those grants (see [Migrating existing connections](#migrating-existing-connections)).

### Commands

- `bgagent platform integrations list` lists the claimed installations of the Region and their owners. It reads the claims only.
- `bgagent platform integrations handoff <provider> <id> --to <deployment> [--from <owner>] [--slug <slug>]` hands an installation over. It changes the claim only while `--from` still owns it, and `--to` must be a live deployment of the Region. Secrets Manager cannot make the write conditional, so each claim holds a random value that the command checks after writing. If the claim changed in between, the command says so and names the current owner; a claim made by another deployment in that moment can be overwritten, so do not run a handoff while the installation is being connected or released elsewhere. For a Linear workspace on the identity vault, pass `--slug` to hand over its slug claim too; without it the command lists the slug claims the same owner still holds. A retired owner can be named with `--from`. Reconnect the installation from the new owner afterwards, so that its credential is stored under that deployment's name.
- `bgagent platform integrations release <provider> <id> [--owner <deployment>]` deletes the claim of an installation, so that any deployment can connect it. It deletes the claim only, never a credential, and refuses a claim that another deployment holds. For a Linear workspace on the vault, `--slug <slug>` releases its slug claim too. Name a retired stack with `--owner`. The Slack uninstall event and `bgagent linear remove-workspace` run the same release for the deployment that handles them. Jira has no removal command, so release a Jira site with this command. A Linear claim is keyed by the Linear workspace id, not the slug. `list` shows it. If a Slack event never arrives, for example because the deployment was already deleted, run this command.
- `bgagent platform integrations migrate <provider> <id> --stack-name <owner>` moves a connection made before this release. Here a Linear `<id>` is the workspace slug, not the workspace id that `handoff` and `release` take. The command first checks that the connection belongs to `<owner>`: an active row in its Slack installation table, Jira registry or Linear registry, and a credential under the legacy or the scoped name. Only then does it claim the installation (and, for a Linear workspace on the vault, its slug), copy the credential to the deployment's name, and point the Jira or Linear registry row at the copy. A mistyped id therefore leaves no claim. It leaves the legacy secret in place and is safe to run again.
- `bgagent platform doctor` warns when a credential under an account-wide name is readable by two or more deployments of the Region, and when such a credential exists but no deployment holds the grants that read it (its connection no longer works). It reads secret names and stack outputs only, never a secret value.

`bgagent linear remove-workspace` reports what happened to the workspace's claims (`released`, `absent`, `not-owner` or `failed`) and prints the `release` command to run after a failure. When the registry row names no secret, it tries the account-wide legacy name only if no other deployment holds the workspace or slug claim, and deletes it with the normal recovery window. A Slack uninstall deletes a bot token under the legacy name only when this deployment owns the workspace.

### Migrating existing connections

Move one connection at a time:

1. Run `bgagent platform integrations migrate <provider> <id> --stack-name <owner>`.
2. Wait a few minutes and run it again. Lambda functions keep the old registry row in their cache for up to a minute, and a Jira or Linear token refresh in that time lands on the legacy secret. The second run copies a newer legacy value over the copy.
3. Check that the connection still works: for Slack, mention the bot in a mapped channel; for Jira and Linear, start a task from an issue.

When every connection of every deployment in the Region is migrated:

4. Deploy each deployment with `-c legacyIntegrationSecretGrants=false`. The handlers then read only the names of their deployment, and the account-wide grants are removed.
5. Run `bgagent platform doctor` on each deployment and check that the integration check passes.
6. Wait until no task started before the migration is still running, because such a task carries the ARN of the legacy secret. Then delete the legacy secrets with `aws secretsmanager delete-secret --secret-id <name>`. They have a recovery window of 30 days by default.

**Rollback:** deploy without `-c legacyIntegrationSecretGrants=false` to restore the account-wide grants. A connection that was migrated keeps working from its copy. To move a Jira or Linear connection back, point its registry row at the legacy secret again with `aws dynamodb update-item`.

## Bedrock inference geography

The shipped `cdk/cdk.json` sets `bedrockGeoRegion: "global"`, so inference routes to
any supported commercial Region — better throughput and resilience under burst, which
matters for tasks that run for hours.

**If you have a data-residency requirement, set the geography before upgrading:**

```bash
mise //cdk:deploy -- -c bedrockGeoRegion=us   # or eu, apac, jp, au, us-gov
```

One value drives every Bedrock grant and both injected model env vars, so the geography
cannot disagree with what the agent calls. Changing it needs a redeploy, because the IAM
grants are scoped to explicit profile ARNs resolved at synth. Full detail, including the
per-layer model precedence, is in
[Model configuration](/sample-autonomous-cloud-coding-agents/developer-guide/model-configuration).

## Scale-to-zero analysis

### Components that scale to zero (pay-per-use)

| Component | Billing Model | Idle Cost |
|-----------|--------------|-----------|
| DynamoDB (8 core tables; integrations add more) | PAY_PER_REQUEST | $0 |
| Lambda (all functions) | Per invocation | $0 |
| API Gateway REST | Per request | $0 |
| ECS Fargate tasks (when enabled) | Per running task | $0 (cluster is free) |
| AgentCore Runtime | Per session | $0 |
| Bedrock inference | Per token | $0 |
| AgentCore Memory | Proportional to usage | ~$0 |
| Cognito | Free tier (50K MAU) | $0 |

### Components that do not scale to zero (always-on)

| Component | Est. Monthly Idle Cost | Why |
|-----------|----------------------|-----|
| NAT Gateway (1x) | ~$32 | $0.045/hr fixed charge |
| VPC Interface Endpoints (7x, 2 AZs) | ~$102 | $0.01/hr × 7 endpoints × 2 AZs × 730 hrs |
| WAF v2 Web ACL | ~$5 | Base monthly charge |
| CloudWatch Dashboard | ~$3 | Per-dashboard charge |
| Secrets Manager (1+ secrets) | ~$0.40/secret | Per-secret monthly |
| CloudWatch Alarms | ~$0.10/alarm | Per standard alarm |
| CloudWatch Logs retention | ~$1-5 | Storage for retained logs |
| **Total always-on baseline** | **~$140-150/month** | |

The dominant idle cost is VPC networking: 7 interface endpoints across 2 AZs (~$102/month) plus the NAT Gateway (~$32/month).

For the full cost model including per-task costs, see [COST_MODEL.md](/sample-autonomous-cloud-coding-agents/architecture/cost-model).

### Incremental cost-control cost

Monthly user/team controls add one DynamoDB on-demand table with PITR and three standard CloudWatch alarms. The table, API/Lambda reads, stream rollups, and SNS notifications are usage-based; the existing list Lambda and TaskTable reconciler perform the work, so there is no additional always-running compute.

At public US East (N. Virginia) first-tier list rates verified in August 2026, the three alarms are approximately $0.30/month total. The three possible custom metric series can add up to approximately $0.90/month when active. CloudWatch's account-wide free tier includes 10 custom metrics and 10 alarm metrics, so the incremental CloudWatch charge may be $0 when that allowance is still available. DynamoDB storage/PITR and request charges depend on task volume and the number of team scopes. See [Setting up cost controls](/sample-autonomous-cloud-coding-agents/getting-started/cost-attribution#setting-up-cost-controls) for the operational overhead and pricing links.

## AWS services inventory

### Compute

| Service | Used By | Scales to Zero |
|---------|---------|---------------|
| Bedrock AgentCore Runtime (MicroVMs) | Agent sessions (default) | Yes |
| ECS Fargate (when enabled) | Agent sessions (opt-in) | Yes |
| AWS Lambda MicroVMs (when enabled) | Agent sessions (experimental, include `lambda-microvm` in `compute_types`) | Yes |
| Lambda (Node.js 24, ARM64) | Orchestrator, API handlers, fanout consumer, reconcilers, custom resources | Yes |

### AI/ML

| Service | Used By | Scales to Zero |
|---------|---------|---------------|
| Bedrock (Claude Opus 5.5, Haiku 5.5, plus Sonnet 4.6, Opus 4.8, Opus 5, Haiku 4.5 for pinned repos) | Agent reasoning, cross-region inference profiles | Yes |
| Bedrock Guardrails | Prompt injection detection on task input | Yes |
| Bedrock AgentCore Memory | Semantic + episodic extraction strategies | Yes |
| AWS Agent Registry (preview, default-on) | Versioned agent asset catalog and governance | N/A (managed preview service) |

### Networking

| Service | Used By | Scales to Zero |
|---------|---------|---------------|
| VPC (public + private subnets, 2 AZs) | All compute | N/A (no direct cost) |
| NAT Gateway (1x) | Private subnet internet egress | **No** (~$32/mo) |
| VPC Interface Endpoints (7x, 2 AZs) | AWS service connectivity from private subnets | **No** (~$102/mo) |
| VPC Gateway Endpoints (2x: S3, DynamoDB) | S3 and DynamoDB connectivity | Yes (free) |
| Security Groups | HTTPS-only egress | N/A |
| Route 53 Resolver DNS Firewall | Domain allowlisting for agent egress | Minimal |

### Storage / Database

| Service | Used By | Scales to Zero |
|---------|---------|---------------|
| DynamoDB (8 core tables, PAY_PER_REQUEST) | Task state, events, nudges, concurrency, monthly budgets, webhooks, repo config, approvals. Enabling integrations adds their mapping, registry, and deduplication tables. | Yes |
| DynamoDB Streams | TaskEventsTable → FanOut Consumer; TaskTable → combined orchestration/budget reconciler | Yes |
| S3 | CDK asset bucket, ECR image layers, FUSE session storage, trace artifacts (7-day lifecycle) | Minimal |
| SQS (DLQ) | FanOut, approval metrics, screenshot, and orchestration/budget reconciler dead-letter queues | Yes |
| Secrets Manager | GitHub PAT, webhook HMAC secrets | **No** (~$0.40/secret/mo) |

### API / Auth

| Service | Used By | Scales to Zero |
|---------|---------|---------------|
| API Gateway (REST) | Task REST API | Yes |
| Cognito User Pool | CLI/API authentication | Yes (free tier) |
| WAF v2 | API Gateway protection (managed rules + rate limiting) | **No** (~$5/mo base) |

### Scheduling

| Service | Used By | Scales to Zero |
|---------|---------|---------------|
| EventBridge (scheduled rule) | Stranded task reconciler (every 5 min), and the other jobs of the scheduled maintenance stack, the hourly read of pull-request outcomes among them | Yes (rule is free; Lambda invocation is the cost) |

### Observability

| Service | Used By | Scales to Zero |
|---------|---------|---------------|
| CloudWatch Logs (multiple log groups) | Application, usage, model invocation, VPC flow, DNS query logs | **No** (storage) |
| CloudWatch Dashboard | Operational metrics visualization | **No** (~$3/mo) |
| CloudWatch Alarms | Operational failures plus 80%/100% monthly-budget thresholds | **No** (~$0.10/alarm) |
| X-Ray | AgentCore Runtime tracing | Yes |

### Infrastructure / Deployment

| Service | Used By | Scales to Zero |
|---------|---------|---------------|
| CloudFormation | Stack deployment, custom resources | N/A |
| ECR | Container image storage | Minimal |
| IAM | Roles and policies for all components | N/A |

## Reference

## Continuous integration

No workflow of this repository deploys ABCA or uses an AWS account. A deployment is made from a checkout, with your own credentials: run [`bgagent setup`](#choosing-features-with-bgagent-setup), or `mise //cdk:deploy` on an account you have [bootstrapped](#bootstrap-with-least-privilege).

Three workflows check the code of every pull request and merge-queue entry:

| Workflow | What it runs | Required to merge |
|----------|--------------|-------------------|
| `build` | `mise run build`; [Pull request](/sample-autonomous-cloud-coding-agents/developer-guide/contributing#5-pull-request) in CONTRIBUTING.md lists what it covers. Its CDK synthesis runs without credentials, and the output is not deployed | Yes |
| `security-pr` | The secret, static-analysis (Semgrep), dependency and workflow scans, and a build of the agent image when a file that defines it changed | Yes |
| `emulator` | The integration tests: ABCA's real handler, CLI and agent code against the AWS Emulator in a container, with no AWS account. [scripts/aws-emulator/README.md](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/scripts/aws-emulator/README.md) says where a green run can be trusted | No |

These checks do not show that a deployment works: only a deployment exercises IAM permissions, CloudFormation and the AgentCore runtime.

## Known deployment issues

### Scheduled maintenance stack

Concurrency repair, admission-queue pickup, stranded-task repair, pending-upload
cleanup and the hourly read of pull-request outcomes run in the
`ConcurrencyMaintenance` nested stack. An upgrade recreates the stateless
functions, roles and schedules of the first four; their task tables and storage stay in
the parent stack. This applies to every compute backend, including AgentCore,
and replaces roughly twenty resources, depending on enabled features.
CloudFormation creates the new schedules before deleting the old ones, so both
can fire during the update. Task mutations use conditional writes to tolerate
that overlap.

Review the replacements in the change set. Existing Lambda log groups remain
under their old generated names; use the new function's log group for post-upgrade
invocations and retain the old groups when investigating earlier runs.
Both flat and nested MicroVM layouts support the optional
tool gateway and Linear Identity vault without exceeding the template budget.

New MicroVM installations must explicitly select `microvm_nested_stack=true`
(bootstrap bundle 1.12.0 or later; `mise //cdk:preflight` checks it).
Before upgrading an existing flat MicroVM deployment, save
`"microvm_nested_stack": false` in its CDK context or pass
`--context microvm_nested_stack=false` on every deploy. Keep this escape hatch
until completing the [resource migration](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/blob/main/docs/verification/645-p3-nested-stack.md).
Omitting the setting fails synthesis. Selecting `true` does not migrate existing flat resources.


### Log-delivery rename on upgrade (pin-table removal, #703)

**Affects:** any stack — **whatever its name** — whose live `AWS::Logs::Delivery*` logical ids contain `CDKSource` or `CdkLogGroup`. In practice that is any stack last deployed before the CDK library switch in #339 (2026-06-13), plus any stack deployed while the pin table held those ids. The legacy names come from the *previous library version*, not from the pin table, so a custom stack name confers no immunity. A currently-working deployment is **not** evidence of being unaffected: the failure only appears on the first deploy after upgrading past the pin removal.

Check any stack in one command — it deletes nothing:

```bash
STACK_NAME=<stack> mise //cdk:preflight:log-delivery -- --check-only
```

**Symptom:** The update fails on a new `AWS::Logs::DeliverySource` with `AlreadyExists` ("This ResourceId has already been used in another Delivery Source in this account") and the whole stack rolls back. The stack keeps running on its previous template.

**Resolution:** None needed if you deploy with `mise //cdk:deploy`. The preflight is the first command of that task, so it detects the legacy resources on the live stack and applies the one-time migration — deleting exactly those resources, scoped to that stack, in the same account and region as the deploy, because the task forwards its own arguments to it.

A bare `cdk deploy` (no mise) does **not** run the preflight. On that path, or after the rollback above, run the check command shown under *Affects* and then follow the manual steps in [Observability — AgentCore log delivery](/sample-autonomous-cloud-coding-agents/architecture/observability#agentcore-log-delivery).

### Task list keeps its old order while a new index is built (#51)

**Affects:** an existing stack on its first deploy of a version that adds `UserCreatedAtIndex` to the task table. A fresh stack is not affected.

**Symptom:** For a while after the deploy, `GET /v1/tasks` (`bgagent list`, the console's task list) still returns tasks grouped by status instead of newest first, and the `ListTasksFn` log has a `UserCreatedAtIndex is not ACTIVE` warning for each request that starts a list.

**Root cause:** CloudFormation starts creating the index and continues with the update without waiting for it, and DynamoDB does not allow a query on an index until it is `ACTIVE`. The list handler therefore asks DynamoDB for the status of the index, and reads `UserStatusIndex`, as it did before, until the answer is `ACTIVE`. This has been tested against an emulated DynamoDB and not observed on a deployed stack; how long the build takes on a given table has not been measured.

**Resolution:** None needed. The list is newest first once the index is `ACTIVE`:

```bash
aws dynamodb describe-table --table-name <TaskTableName stack output> \
  --query "Table.GlobalSecondaryIndexes[?IndexName=='UserCreatedAtIndex'].IndexStatus"
```

Two CloudFormation limits apply to the same update. It creates one index per update, so each index a stack has not yet created (`JiraIssueIndex`, `LinearIssueIndex`, this one) needs a deploy of its own, in the order the versions added them, each once the index of the deploy before it is `ACTIVE`. And AWS recommends that an update which adds an index changes nothing else, which this version cannot follow: if the update rolls back while the index is being created, CloudFormation leaves the index in place. Delete it, wait until the status command above prints `[]`, then deploy again. DynamoDB refuses the delete in the first phase of the build; if it does, try again after a minute:

```bash
aws dynamodb update-table --table-name <TaskTableName stack output> \
  --global-secondary-index-updates '[{"Delete": {"IndexName": "UserCreatedAtIndex"}}]'
```

### `Custom::AWS` resources are updated in place on upgrade (#89)

The first deploy of a version that sets `InstallLatestAwsSdk` to `false` changes that property on every `Custom::AWS` resource of an existing deployment. CloudFormation updates each one in place, also where `cdk diff` says `may be replaced`, because the resource keeps its physical resource id. The update runs the resource's `onUpdate` call again. This follows from the synthesized template, from the code of the resources' provider and from CloudFormation's rule that a custom resource is replaced only when the provider returns another physical resource id. It has not been observed on a deployed stack.

In that call, `ModelInvocationLogging` writes the stack's log group and role to the Bedrock model-invocation logging configuration of the account and Region, which replaces a configuration that another deployment or a manual change put there. `DnsFirewall/FirewallConfig` sets the DNS Firewall of the VPC to fail open. A Blueprint's `RepoConfigCR` writes its repository record, as on every deploy.

### Metric lines move to one log group on upgrade (#1085)

**Affects:** an existing stack on its first deploy of a version that adds the `MetricsLogGroup` log group. A fresh stack is not affected.

**What changes:** the Lambda functions whose handlers write CloudWatch embedded-metric-format lines now log to one log group, `/abca/<stack-name>/metrics` (the `MetricsLogGroupName` stack output), instead of `/aws/lambda/<function>`. The functions are `CreateTaskFn`, `WebhookCreateTaskFn`, the Slack command processor, the Linear and Jira webhook processors, the orchestration reconciler, the stranded-orchestration reconciler, the pull-request outcome sweep and the approval-metrics publisher. All their log lines move, not only the metric lines. The old `/aws/lambda/<function>` groups are not deleted: they keep what was written before the upgrade until their retention expires. The one exception is the approval-metrics publisher's `ApprovalMetricsPublisherLogs` group, which the stack created with a `DESTROY` removal policy and now removes: its earlier log lines are deleted on deploy. The ABCA metrics, dashboard and alarms are not affected, because CloudWatch reads the metric lines wherever they are logged.

**What to do:** nothing for the deploy itself. Move any Logs Insights query, metric filter, subscription filter or saved search that you built on the `/aws/lambda/` group of one of these functions to `/abca/<stack-name>/metrics`. To keep the approval-metrics publisher's earlier lines, export the `ApprovalMetricsPublisherLogs` group (for example to S3) before you deploy. See [Observability: The Deployment dimension](/sample-autonomous-cloud-coding-agents/architecture/observability#the-deployment-dimension).

**Rollback:** deploying the previous version sends the functions back to their own log groups. It also deletes `/abca/<stack-name>/metrics`, whose removal policy is `DESTROY`, with every line written to it since the upgrade. Export the group first if you need those lines. The metrics that CloudWatch extracted from them stay.

### Metrics name their deployment on upgrade (#1085)

**Affects:** every existing stack, on its first deploy of a version that adds the `Deployment` dimension. It matters most where two deployments share an AWS account and Region, because before this change their `ABCA/*` metrics merged into one series.

**What changes:** each metric line declares every metric twice: once with its old dimensions, and once more with a `Deployment` dimension whose value is the stack name. The old series keep receiving data, so charts and alarms that you built on them keep working. The stack's own dashboard and its alarms (`BudgetAlerts` and `WebhookScreeningFailedAlarm`) now read only the `Deployment` series of their deployment. The new series start empty at the upgrade, so for the first days the dashboard's 30-day numbers cover only the time since then.

**What to do:** move your own charts, alarms and metric math to the `Deployment` series of the deployment they are about, by adding `Deployment=<stack-name>` to their dimensions. Do this before the old format is removed. The maintainers announce that cutoff at least 60 days after a release writes both formats, and the old format is not removed earlier. Until you move them, a chart or alarm on the old series adds up every deployment in the account and Region. See [Observability: The Deployment dimension](/sample-autonomous-cloud-coding-agents/architecture/observability#the-deployment-dimension).

**Rollback:** deploying the previous version writes the old format only. Its dashboard and alarms read the old series, which never stopped receiving data. Charts and alarms that you moved to the `Deployment` series stop receiving data until you deploy this version again.

### The task dashboard is renamed on upgrade (#1085)

**Affects:** every existing stack, on its first deploy of a version that names the dashboard after its Region.

**What changes:** the dashboard `BackgroundAgent-Tasks-<stack-name>` is replaced by `BackgroundAgent-Tasks-<stack-name>-<region>`. Dashboard names are global to an AWS account, so two stacks with the same name in two Regions wrote to one dashboard before. The deploy deletes the old dashboard and creates the new one. The dashboard gains a row, **Every deployment in this account and Region**, with one series for each deployment that reported in the last 14 days.

**What to do:** update bookmarks and links to the dashboard. If two stacks with the same name run in two Regions, deploy both: each deploy of the old version wrote the shared dashboard, and each deploy of this version creates its own.

**Rollback:** deploying the previous version deletes the new dashboard and creates `BackgroundAgent-Tasks-<stack-name>` again.

### Other changes of the deployment operations release (#1085)

- **Operator commands use the configured stack.** Without `--stack-name`, `bgagent` operator commands now act on the stack that `bgagent setup` or `bgagent configure --stack-name` saved in `~/.bgagent/config.json`, and only otherwise on `backgroundagent-dev`. They print a note on stderr when that stack has another name. A script that must act on `backgroundagent-dev` whatever the configuration should pass `--stack-name backgroundagent-dev`. To roll back, install the previous CLI. The operator commands section of `cli/README.md` describes the order.
- **MicroVM roles are named per Region.** The build and connector roles of the Lambda MicroVMs backend are replaced on the next deploy. See [Deployment roles](/sample-autonomous-cloud-coding-agents/architecture/deployment-roles).
- **Integrations have one owner.** A new Slack install and `bgagent jira|linear setup` claim the workspace or site and refuse one that another deployment owns. New connections are stored under `bgagent/<deployment>/<provider>/<id>`. Existing connections keep working under their old names, because every deployment keeps the account-wide grants until you deploy it with `-c legacyIntegrationSecretGrants=false`. To roll back, install the previous version: it reads only the old names, so a connection made by this version must be reconnected. See [Integration ownership](#integration-ownership).
- **Account-level logging has one owner.** `accountLoggingOwner` defaults to `true`, so an upgrade changes nothing until you set it. To roll back a deployment that you set to `false`, set it to `true` and deploy: the stack creates its log group and role again and takes the account settings back. Lines that Bedrock wrote to another owner's log group stay there. See [Account-level logging](#account-level-logging).

### Deploys stop once the input guardrail reaches its version quota (#1079)

**Affects:** a stack deployed from a version between [#904](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/pull/904) and the fix of [#1079](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/issues/1079). Nearly every deploy of such a version published a new version of the input guardrail and kept the one before it, also when the guardrail had not changed. Before the first deploy with the fix, count the guardrail's versions with the first two commands under **Resolution**: that deploy publishes one more version, and on a guardrail that is already at its quota it fails and the stack rolls back.

**Symptom:** the deploy fails on the guardrail version and the stack rolls back to `UPDATE_ROLLBACK_COMPLETE`. Nearly every later deploy fails in the same way until old versions are deleted.

```
CREATE_FAILED  AWS::Bedrock::GuardrailVersion  InputGuardrail/GuardrailVersion-...
Resource handler returned message: "You have exceeded the service quota limit for ..."
```

**Root cause:** the logical ID of the version came from a value that differs from one synthesis to the next, so CloudFormation replaced the version on nearly every deploy. Since #904 it keeps the replaced version, because a retained version of the orchestrator function can still name it. Bedrock allows 20 versions per guardrail, and the quota cannot be raised (*Versions per guardrail* in the [Amazon Bedrock service quotas](https://docs.aws.amazon.com/general/latest/gr/bedrock.html#limits_bedrock)). The stack this was seen on had 19 numbered versions and its `DRAFT`.

**Resolution:** with the fix, the logical ID contains a hash of the guardrail's configuration. A deploy publishes a version only when that configuration changed, and still keeps the one before it. Two things remain to do by hand:

- The first deploy with the fix publishes one more version, because the logical ID changes one last time. A guardrail at its quota needs the cleanup below before that deploy.
- The versions that earlier deploys left behind stay, and count against the quota, until they are deleted. So does each version that a later change of the guardrail replaces, and the version of a deploy that publishes one and then rolls back: an execution started during that deploy can still name it.

Find the guardrail, whose name is `task-input-guardrail-<stack-name>` cut off after 50 characters, and list its versions:

```bash
aws bedrock list-guardrails \
  --query "guardrails[?name=='task-input-guardrail-<stack-name>'].id" --output text
aws bedrock list-guardrails --guardrail-identifier <guardrail-id> \
  --query 'guardrails[].[version,createdAt]' --output text
```

List the versions that are in use. Each row is a function configuration that names this guardrail in `GUARDRAIL_ID`, with the guardrail version it names in `GUARDRAIL_VERSION`:

```bash
aws lambda list-functions --function-version ALL \
  --query "Functions[?Environment.Variables.GUARDRAIL_ID=='<guardrail-id>'].[FunctionName,Version,Environment.Variables.GUARDRAIL_VERSION]" \
  --output table
```

Keep the guardrail version of the rows whose function version is `$LATEST`: the stack runs on it. The rows with a numbered function version are the published versions of the orchestrator function, which the stack retains as well. A durable execution ends on the function version it started on, so also keep the guardrail version of each published version that still has an unfinished execution. The ARN of an execution names its function version. The loop passes one status per call, as the Lambda API reference requires:

```bash
for state in RUNNING PAUSING PAUSED; do
  aws lambda list-durable-executions-by-function --function-name <orchestrator-function-name> \
    --statuses "$state" --query 'DurableExecutions[].DurableExecutionArn'
done
```

Delete every other numbered version. Always pass `--guardrail-version`: without it, the command deletes the guardrail and all of its versions.

```bash
aws bedrock delete-guardrail --guardrail-identifier <guardrail-id> --guardrail-version <n>
```

### AgentCore unsupported Availability Zones

**Affects:** Fresh deploys in accounts whose default Availability Zones don't line up with the zones AgentCore supports for the region.

**Symptom:** The `AWS::BedrockAgentCore::Runtime` resource fails to stabilize (`NotStabilized` — "subnets are in unsupported availability zones") and the stack rolls back.

**Root cause:** AgentCore Runtime only places its network interfaces in a subset of each region's Availability Zones, published as physical **zone IDs** (e.g. `use1-az1`, `use1-az2`, `use1-az4` for `us-east-1`). Zone IDs are stable across accounts, but zone *names* (`us-east-1a`) are aliased per-account — so `us-east-1a` can map to a different physical zone in your account than in another. Left to its default, CDK picks zones by name and can land the Runtime subnets in an unsupported zone. See the AWS [Supported Availability Zones](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-vpc.html#agentcore-supported-azs) table for the per-region set; the same table is snapshotted as `AGENTCORE_SUPPORTED_AZ_IDS` in `cdk/src/constructs/agentcore-azs.ts`.

#### Which deploy paths are protected

| Path | Auto-pinned? | What you must do |
|------|--------------|------------------|
| Local `cdk deploy` / `mise //cdk:deploy` (credentials resolve at synth) | Yes — for regions in the built-in map | Nothing, unless synth reports an `[AgentCore AZs]` error |
| A pre-built assembly (`cdk deploy --app cdk.out`) that was synthesized without credentials | **No** — synth has no account to read the zone mapping from | Set the context override (below) where the assembly is synthesized |
| Any region absent from the built-in map | No | Set the context override (below) |

**Auto-pin (local deploys).** With a concrete account and region, synth confirms the credentials belong to that account (`sts:GetCallerIdentity`), reads the account's zone name-to-ID mapping (`ec2:DescribeAvailabilityZones`), and pins the VPC to the first two AZ *names* — sorted, so the pin is stable across synths — whose zone IDs are AgentCore-supported. Two zones matches `AgentVpc`'s default `maxAzs`, so enabling this does not widen an already-working topology.

If auto-pin is attempted and cannot finish — lookup denied or throttled, credentials pointing at a different account, or fewer than two supported zones — synth **fails** with an `[AgentCore AZs]` error rather than quietly falling back. That is deliberate: a silent fallback produces a template that looks pinned but is not, which is the failure this section exists to prevent. Fix the cause or set the override.

**An assembly synthesized without credentials is not auto-pinned.** Auto-pin needs a bound account at synth time. A synth without credentials (env-agnostic) has none: it leaves the stack unpinned and logs an `[AgentCore AZs]` warning. That is the case when one step synthesizes `cdk.out` without credentials and a later one deploys it with `cdk deploy --app cdk.out`. Set the override where the assembly is synthesized: passing `-c 'agentcore:availabilityZones=...'` to that `cdk deploy` **has no effect**, because the template is already synthesized by then.

**Choosing the values.**

1. Discover your account's zone name-to-ID mapping:
   ```bash
   aws ec2 describe-availability-zones --region <region> \
     --query 'AvailabilityZones[].[ZoneName,ZoneId]' --output text
   ```
2. Pick at least two zone **names** (column 1) whose **zone IDs** (column 2) appear in the AgentCore-supported set for that region.
3. Set the value — either in `cdk/cdk.json` `context`:
   ```json
   { "context": { "agentcore:availabilityZones": ["us-east-1b", "us-east-1c"] } }
   ```
   or the CLI at synth time:
   ```bash
   cdk deploy -c 'agentcore:availabilityZones=["us-east-1b","us-east-1c"]'
   ```

The override is validated at synth time, and both the JSON-array and `-c` string forms behave identically. Synth fails with a message naming the key when the value is not an array, has an empty/non-string entry, lists fewer than two **distinct** zones, contains zone *IDs* instead of names (`use1-az2` — a common column mix-up), or names zones outside the target region. When the account's mapping is knowable, the override is additionally cross-checked against the supported set, and unsupported or nonexistent zones fail synth.

Auto-pin selects two supported zones; an explicit override uses all the zones supplied. Pins above two zones remain subject to the 490-resource production ceiling. Configurations that exceed it need split networking; see [Network stack topology](#network-stack-topology) for the measured boundaries and migration requirements.

**Upgrading an existing stack.** Auto-pin is on by default, so a local `cdk deploy` against a stack created before this change may select different zones than the deployed subnets use. `Subnet.AvailabilityZone` is create-only, so that is a **replacement** of the subnets and the resources bound to them (route tables, NAT gateway/EIP, VPC endpoints). Run `mise //cdk:diff` first. If the diff shows subnet replacement and you would rather keep the current topology, pin the override to the zones already deployed:

```bash
aws ec2 describe-subnets --filters "Name=vpc-id,Values=<vpc-id>" \
  --query 'Subnets[].[SubnetId,AvailabilityZone,AvailabilityZoneId]' --output text
```

### Teardown blocked by AgentCore network interfaces

Deleting an AgentCore Runtime does not immediately release its service-managed network interfaces. The live review of [#912](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/pull/912) observed `agentic_ai` interfaces attached by `amazon-aws` still in use after five hours. They can block RuntimeSG, subnet and VPC deletion and leave a stack in `DELETE_FAILED`. This also affects ordinary destroys from `main`; it is not a fixed 20–40 minute delay.

Inspect the failed stack and its VPC before retrying:

```bash
aws cloudformation list-stack-resources --stack-name <failed-stack> \
  --query 'StackResourceSummaries[?ResourceStatus==`DELETE_FAILED`].[LogicalResourceId,PhysicalResourceId,ResourceType]' \
  --output table
aws ec2 describe-network-interfaces --filters Name=vpc-id,Values=<vpc-id>
```

Let AgentCore release its interfaces; do not try to force-detach interfaces owned by `amazon-aws`. To finish deleting a stack already in `DELETE_FAILED`, inventory the blocked network resources and their dependencies, then retain those exact **logical IDs** in a deletion retry:

```bash
aws cloudformation delete-stack --stack-name <failed-stack> \
  --retain-resources <blocked-logical-id> <dependent-logical-id>
```

For split deployments, identify whether the failed resources belong to the application or the `-network` stack and target that stack. Keep physical IDs for every retained resource and track their cost. After the service releases the ENIs, clean up retained security groups, subnets and other VPC dependencies before deleting the VPC. `--retain-resources` does not perform that later cleanup or make the resources reusable by a same-name reinstall. Reconcile any retained resources from earlier experimental builds separately.


### DNS Query Log Config replacement cascade (upgrading from pre-v0.5)

**Affects:** Stacks deployed *before* the tag-exclusion fix ([#222](https://github.com/aws-samples/sample-autonomous-cloud-coding-agents/pull/222)). Stacks created after this fix are not affected.

**Symptom:** `UPDATE_FAILED` on `AWS::Route53Resolver::ResolverQueryLoggingConfigAssociation` with error `InvalidRequest: Cannot create association — one already exists for this VPC`.

**Root cause:** The `ResolverQueryLoggingConfig` resource is *create-only* in CloudFormation — any property change (including Tags) triggers a full replacement. Pre-fix stacks have `github:sha` and other tags on this resource. Although the new code excludes it from future tag applications, CloudFormation still attempts to *remove* the now-excluded tags from the existing resource during the update, triggering the replacement cascade:

1. Config is replaced → new physical resource ID
2. Association detects `ResolverQueryLogConfigId` changed → triggers its own replacement
3. CloudFormation attempts Create-before-Delete on the association → Route53 Resolver rejects (one association per VPC) → `InvalidRequest`

**Resolution — choose one:**

#### Option A: AWS CLI disassociation (recommended)

Fastest, scriptable, no console access required. Replace `<vpc-id>` with the agent VPC ID and `<region>` with your stack's region.

1. List the association for your VPC to get the `ResolverQueryLogConfigId`:
   ```bash
   aws route53resolver list-resolver-query-log-config-associations \
     --region <region> \
     --query "ResolverQueryLogConfigAssociations[?ResourceId=='<vpc-id>']"
   ```
2. Disassociate using the `Id` from step 1:
   ```bash
   aws route53resolver disassociate-resolver-query-log-config \
     --resolver-query-log-config-id <rqlc-id> \
     --resource-id <vpc-id> \
     --region <region>
   ```
3. Run `mise //cdk:deploy` — CloudFormation recreates both the config and association without the orphan tags. The pre-existing `ResolverQueryLoggingConfig` is replaced as part of the same update, so an explicit `delete-resolver-query-log-config` is not required.

#### Option B: Two-phase deploy (comment-out / re-add)

1. In `cdk/src/stacks/agent.ts`, comment out the `DnsFirewall` construct instantiation (~line 197):
   ```typescript
   // new DnsFirewall(this, 'DnsFirewall', {
   //   vpc: agentVpc.vpc,
   //   additionalAllowedDomains: additionalDomains,
   //   observationMode: true,
   // });
   ```
2. Deploy: `mise //cdk:deploy` — this deletes the query log config, association, firewall rules, and related resources
3. Uncomment the `DnsFirewall` block
4. Deploy again: `mise //cdk:deploy` — resources are recreated cleanly without tags

Option B is more disruptive (two deploys, brief DNS logging gap) but requires no AWS API access beyond `cdk deploy`.

#### Option C: Manual disassociation via AWS Console

For users without AWS CLI access.

1. Open the [Route 53 Resolver console](https://console.aws.amazon.com/route53resolver/home#/query-logging)
2. Select the query logging configuration named `agent-dns-query-log`
3. Under **Associated VPCs**, disassociate the VPC
4. Delete the query logging configuration
5. Run `mise //cdk:deploy` (or `cdk deploy`) — CloudFormation will recreate both resources without tags

## Related docs

- [Quick start](/sample-autonomous-cloud-coding-agents/getting-started/quick-start) -- Zero-to-first-PR in 6 steps.
- [Developer guide](/sample-autonomous-cloud-coding-agents/developer-guide/introduction) -- Local development, testing, repository onboarding.
- [User guide](/sample-autonomous-cloud-coding-agents/using/overview) -- API reference, CLI usage, task management.
- [DEPLOYMENT_ROLES.md](/sample-autonomous-cloud-coding-agents/architecture/deployment-roles) -- Least-privilege IAM policies for CloudFormation execution.
- [COST_MODEL.md](/sample-autonomous-cloud-coding-agents/architecture/cost-model) -- Per-task costs, cost guardrails, cost at scale.
- [COST_ATTRIBUTION.md](/sample-autonomous-cloud-coding-agents/getting-started/cost-attribution) -- Operator FinOps setup for per-user/per-repo Bedrock chargeback (Cost Explorer / CUR 2.0, invocation-log forensics).
- [COMPUTE.md](/sample-autonomous-cloud-coding-agents/architecture/compute) -- Compute backend architecture and trade-offs.
- [ADR-021](/sample-autonomous-cloud-coding-agents/decisions/adr-021-lambda-microvms-compute-backend) -- Lambda MicroVMs backend decision, phased rollout, and live-verification evidence.
