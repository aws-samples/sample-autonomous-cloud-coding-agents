# ABCA CDK app (`cdk/`)

The `@abca/cdk` package is the infrastructure and the REST API of ABCA: the CDK stacks and constructs, the Lambda handlers, and the API types that the CLI and the operator console mirror.

| Start here | For |
|------------|-----|
| [Quick start](../docs/guides/QUICK_START.mdx) | Deploying the platform to your AWS account |
| [Developer guide, "Project structure"](../docs/guides/DEVELOPER_GUIDE.md#project-structure) | Where to change what |
| [AGENTS.md](./AGENTS.md) | Commands, test conventions, common mistakes |
| [Architecture](../docs/design/ARCHITECTURE.md) | The design of the platform |

## Layout

- `src/main.ts`: the app that `cdk.json` runs. It creates the stacks defined in `src/stacks/`.
- `src/constructs/`: reusable constructs.
- `src/handlers/`: Lambda handlers. `shared/types.ts` holds the API types, mirrored in `cli/src/types.ts` and, for what the console uses, in `web/src/core/api/types.ts`; `mise run check:types-sync` fails when a mirror drifts.
- `src/bootstrap/`: the least-privilege bootstrap (the policies of the CloudFormation execution role, their version, the preflight check). `bootstrap/` is generated from it by `mise //cdk:bootstrap:generate`: never edit it by hand.
- `scripts/`: helper scripts, such as the bootstrap generators and the deploy preflights; see [scripts/README.md](./scripts/README.md).
- `test/`: Jest tests, in the layout of `src/`: `test/handlers/shared/validation.test.ts` tests `src/handlers/shared/validation.ts`.

## Commands

```bash
mise //cdk:build                 # compile, lint, type-check, test, synth
mise //cdk:testf -- <test path>  # one test file, or the files a path pattern matches; no coverage
```
