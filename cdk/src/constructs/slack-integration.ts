/**
 *  MIT No Attribution
 *
 *  Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *
 *  Permission is hereby granted, free of charge, to any person obtaining a copy of
 *  the Software without restriction, including without limitation the rights to
 *  use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
 *  the Software, and to permit persons to whom the Software is furnished to do so.
 *
 *  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *  IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *  FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *  AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *  LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *  OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 *  SOFTWARE.
 */

import * as path from 'path';
import { Aspects, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Runtime, Architecture } from 'aws-cdk-lib/aws-lambda';
import * as lambda from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { NagSuppressions } from 'cdk-nag';
import { Construct } from 'constructs';
import { claimRequestTagConditions, claimResourceTagConditions, claimSecretNamePattern, integrationSecretArns, integrationSecretNamePatterns, secretArnForName } from '../deployment/integration-secrets';
import { deploymentNameOf } from './deployment-name';
import { SlackChannelMappingTable } from './slack-channel-mapping-table';
import { SlackInstallationTable } from './slack-installation-table';
import { SlackUserMappingTable } from './slack-user-mapping-table';
import { ComponentUaAspect } from './solution-ua-aspect';

/** Default task-record retention used for TTL computation (days). */
const DEFAULT_TASK_RETENTION_DAYS = 90;

/** OAuth-callback Lambda timeout (seconds). */
const OAUTH_CALLBACK_TIMEOUT_SECONDS = 15;

/** Slash-command processor (async worker) Lambda timeout (seconds). */
const COMMAND_PROCESSOR_TIMEOUT_SECONDS = 30;

/** Slash-command acknowledger Lambda timeout (seconds). */
const COMMAND_ACK_TIMEOUT_SECONDS = 3;

/** Slash-command processor Lambda memory (MB). */
const COMMAND_PROCESSOR_MEMORY_MB = 512;

/**
 * Properties for SlackIntegration construct.
 */
export interface SlackIntegrationProps {
  /** The existing REST API to add Slack routes to. */
  readonly api: apigw.RestApi;

  /** Cognito user pool for the /slack/link endpoint (Cognito-authenticated). */
  readonly userPool: cognito.IUserPool;

  /** The DynamoDB task table. */
  readonly taskTable: dynamodb.ITable;

  /** The DynamoDB task events table (must have DynamoDB Streams enabled). */
  readonly taskEventsTable: dynamodb.ITable;

  /** Monthly user/team budget configuration and spend table. */
  readonly budgetTable?: dynamodb.ITable;

  /** The DynamoDB repo config table (optional — for repo onboarding checks). */
  readonly repoTable?: dynamodb.ITable;

  /** Orchestrator Lambda function ARN for async task invocation. */
  readonly orchestratorFunctionArn?: string;

  /** Bedrock Guardrail ID for input screening. */
  readonly guardrailId?: string;

  /** Bedrock Guardrail version for input screening. */
  readonly guardrailVersion?: string;

  /** Task retention in days for TTL computation. */
  readonly taskRetentionDays?: number;

  /** Removal policy for Slack DynamoDB tables. */
  readonly removalPolicy?: RemovalPolicy;

  /**
   * The log group the Lambda functions of this construct that write
   * CloudWatch embedded-metric-format lines send their logs to. One group
   * per deployment lets a single Logs Insights query cover every metric line.
   * When unset, Lambda creates `/aws/lambda/<function>` as before.
   */
  readonly metricsLogGroup?: logs.ILogGroup;

  /**
   * Keep the account-wide `bgagent/slack/*` grant next to the deployment-scoped
   * one (#1085). Connections made before #1085 sit under that name; turn it off
   * once they are migrated.
   * @default true
   */
  readonly legacySecretGrants?: boolean;
}

/**
 * CDK construct that adds Slack integration to the ABCA platform.
 *
 * Creates:
 * - SlackInstallationTable (per-workspace installation records)
 * - SlackUserMappingTable (Slack user → platform user mappings)
 * - Lambda handlers for OAuth, slash commands, events, and account linking
 * - API Gateway routes under /slack/*
 *
 * Outbound Slack delivery (task lifecycle notifications) runs through
 * ``FanOutConsumer`` as a per-channel dispatcher. This
 * construct used to also own a ``SlackNotifyFn`` DynamoDB Streams consumer on
 * ``TaskEventsTable``; that consumer was removed to keep the stream at
 * the DynamoDB-documented one-reader-per-shard limit.
 */
export class SlackIntegration extends Construct {
  /** The Slack installation table. */
  public readonly installationTable: dynamodb.Table;

  /** The Slack user mapping table. */
  public readonly userMappingTable: dynamodb.Table;

  /** The Slack channel → default-repo mapping table. */
  public readonly channelMappingTable: dynamodb.Table;

  /** The Slack signing secret (placeholder — user populates after creating the Slack App). */
  public readonly signingSecret: secretsmanager.Secret;

  /** The Slack client secret (placeholder — user populates after creating the Slack App). */
  public readonly clientSecret: secretsmanager.Secret;

  /** The Slack client ID secret (placeholder — user populates after creating the Slack App). */
  public readonly clientIdSecret: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props: SlackIntegrationProps) {
    super(scope, id);

    // Solution-attribution component label (#319): every Lambda in this Slack
    // integration is part of the webhook ingest surface. One aspect labels
    // them all (and any future function added here) without per-function env
    // edits; the universal `app/` segment is set by the stack-level aspect.
    Aspects.of(this).add(new ComponentUaAspect('webhook'));

    const removalPolicy = props.removalPolicy ?? RemovalPolicy.DESTROY;

    // --- DynamoDB Tables ---
    const installationTable = new SlackInstallationTable(this, 'InstallationTable', { removalPolicy });
    const userMappingTable = new SlackUserMappingTable(this, 'UserMappingTable', { removalPolicy });
    const channelMappingTable = new SlackChannelMappingTable(this, 'ChannelMappingTable', { removalPolicy });
    this.installationTable = installationTable.table;
    this.userMappingTable = userMappingTable.table;
    this.channelMappingTable = channelMappingTable.table;

    // --- Slack App Secrets (CDK-created placeholders) ---
    // Users populate these after creating the Slack App via the SlackAppCreateUrl output.
    this.signingSecret = new secretsmanager.Secret(this, 'SigningSecret', {
      description: 'Slack App signing secret — populate after creating the Slack App',
      removalPolicy,
    });
    this.clientSecret = new secretsmanager.Secret(this, 'ClientSecret', {
      description: 'Slack App client secret (OAuth) — populate after creating the Slack App',
      removalPolicy,
    });
    this.clientIdSecret = new secretsmanager.Secret(this, 'ClientIdSecret', {
      description: 'Slack App client ID — populate after creating the Slack App',
      removalPolicy,
    });

    // --- Shared Lambda configuration ---
    const handlersDir = path.join(__dirname, '..', 'handlers');
    const commonBundling: lambda.BundlingOptions = {
      externalModules: ['@aws-sdk/*'],
    };
    // pdf-parse (v2, pdfjs-based) can't be esbuild-bundled — ship it unbundled so
    // it resolves natively at runtime. The Slack command processor hands inline
    // file attachments to createTaskCore, which screens them (screenTextFile →
    // extractPdfText for a PDF). Any handler that reaches attachment-screening's
    // PDF path needs this carve-out — see the //:check:pdf-parse-bundling guard.
    const attachmentScreeningBundling: lambda.BundlingOptions = {
      ...commonBundling,
      nodeModules: ['pdf-parse'],
    };

    // Bot tokens of this deployment: `bgagent/<deployment>/slack/*`, plus the
    // account-wide `bgagent/slack/*` of connections made before #1085 while
    // legacy grants stay (see deployment/integration-secrets.ts).
    const legacySecretGrants = props.legacySecretGrants ?? true;
    const slackSecretArns = integrationSecretArns(this, 'slack', legacySecretGrants);
    const slackSecretNames = integrationSecretNamePatterns(deploymentNameOf(this), 'slack', legacySecretGrants);

    // IAM policy for reading Slack secrets from Secrets Manager
    const readSlackSecretsPolicy = new iam.PolicyStatement({
      actions: ['secretsmanager:GetSecretValue'],
      resources: slackSecretArns,
    });

    // --- Cognito Authorizer (for /slack/link endpoint) ---
    const cognitoAuthorizer = new apigw.CognitoUserPoolsAuthorizer(this, 'SlackCognitoAuthorizer', {
      cognitoUserPools: [props.userPool],
    });

    const cognitoAuthOptions: apigw.MethodOptions = {
      authorizer: cognitoAuthorizer,
      authorizationType: apigw.AuthorizationType.COGNITO,
    };

    const noneAuthOptions: apigw.MethodOptions = {
      authorizationType: apigw.AuthorizationType.NONE,
    };

    // --- Task creation environment (matches TaskApi createTaskEnv pattern) ---
    const createTaskEnv: Record<string, string> = {
      TASK_TABLE_NAME: props.taskTable.tableName,
      TASK_EVENTS_TABLE_NAME: props.taskEventsTable.tableName,
      TASK_RETENTION_DAYS: String(props.taskRetentionDays ?? DEFAULT_TASK_RETENTION_DAYS),
    };
    if (props.repoTable) {
      createTaskEnv.REPO_TABLE_NAME = props.repoTable.tableName;
    }
    if (props.orchestratorFunctionArn) {
      createTaskEnv.ORCHESTRATOR_FUNCTION_ARN = props.orchestratorFunctionArn;
    }
    if (props.guardrailId && props.guardrailVersion) {
      createTaskEnv.GUARDRAIL_ID = props.guardrailId;
      createTaskEnv.GUARDRAIL_VERSION = props.guardrailVersion;
    }
    if (props.budgetTable) {
      createTaskEnv.BUDGET_TABLE_NAME = props.budgetTable.tableName;
      createTaskEnv.USER_POOL_ID = props.userPool.userPoolId;
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // Lambda Handlers
    // ═══════════════════════════════════════════════════════════════════════════

    // --- OAuth Callback ---
    const oauthCallbackFn = new lambda.NodejsFunction(this, 'OAuthCallbackFn', {
      entry: path.join(handlersDir, 'slack-oauth-callback.ts'),
      handler: 'handler',
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      timeout: Duration.seconds(OAUTH_CALLBACK_TIMEOUT_SECONDS),
      environment: {
        SLACK_INSTALLATION_TABLE_NAME: this.installationTable.tableName,
        SLACK_CLIENT_ID_SECRET_ARN: this.clientIdSecret.secretArn,
        SLACK_CLIENT_SECRET_ARN: this.clientSecret.secretArn,
      },
      bundling: commonBundling,
    });
    this.installationTable.grantWriteData(oauthCallbackFn);
    this.clientIdSecret.grantRead(oauthCallbackFn);
    this.clientSecret.grantRead(oauthCallbackFn);
    oauthCallbackFn.addToRolePolicy(readSlackSecretsPolicy);
    // CreateSecret + UpdateSecret for bot tokens, and the ownership claim of a
    // workspace (#1085): the callback creates the claim and reads it back when
    // another deployment already holds it.
    oauthCallbackFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:CreateSecret'],
      resources: ['*'],
      conditions: {
        StringLike: { 'secretsmanager:Name': slackSecretNames },
      },
    }));
    // The claim is created, and tagged on creation, only for this deployment.
    oauthCallbackFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:CreateSecret'],
      resources: ['*'],
      conditions: {
        StringLike: { 'secretsmanager:Name': [claimSecretNamePattern('slack')] },
        ...claimRequestTagConditions(this),
      },
    }));
    oauthCallbackFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:TagResource'],
      resources: [secretArnForName(this, claimSecretNamePattern('slack'))],
      conditions: claimRequestTagConditions(this),
    }));
    oauthCallbackFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:UpdateSecret', 'secretsmanager:TagResource', 'secretsmanager:RestoreSecret'],
      resources: slackSecretArns,
    }));
    oauthCallbackFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:GetSecretValue'],
      resources: [secretArnForName(this, claimSecretNamePattern('slack'))],
    }));

    // --- Slack Events ---
    // Note: SLACK_COMMAND_PROCESSOR_FUNCTION_NAME is set below after commandProcessorFn is created.
    const slackEventsFn = new lambda.NodejsFunction(this, 'SlackEventsFn', {
      entry: path.join(handlersDir, 'slack-events.ts'),
      handler: 'handler',
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      timeout: Duration.seconds(10),
      environment: {
        SLACK_INSTALLATION_TABLE_NAME: this.installationTable.tableName,
        SLACK_SIGNING_SECRET_ARN: this.signingSecret.secretArn,
      },
      bundling: commonBundling,
    });

    // Keep one instance warm — Slack's URL verification during app creation
    // times out on cold starts, and the retry UX is poor.
    const slackEventsAlias = slackEventsFn.addAlias('live', {
      provisionedConcurrentExecutions: 1,
    });
    this.installationTable.grantReadWriteData(slackEventsFn);
    this.signingSecret.grantRead(slackEventsFn);
    slackEventsFn.addToRolePolicy(readSlackSecretsPolicy);
    slackEventsFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:DeleteSecret'],
      resources: slackSecretArns,
    }));
    // Releasing the workspace claim when the app is uninstalled (#1085).
    // Reading any claim names its owner; deleting is limited to claims this deployment owns.
    slackEventsFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:GetSecretValue'],
      resources: [secretArnForName(this, claimSecretNamePattern('slack'))],
    }));
    slackEventsFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:DeleteSecret'],
      resources: [secretArnForName(this, claimSecretNamePattern('slack'))],
      conditions: claimResourceTagConditions(this),
    }));

    // --- Slash Command Processor (async worker) ---
    // Memory bumped from default 128 MB → 512 MB after module-init OOM
    // surfaced in dev. Bundle grew past the 128 MB cap once createTaskCore's
    // transitive dependency graph (Cedar, attachment-screening) imported
    // here through the shared task-creation path.
    const commandProcessorFn = new lambda.NodejsFunction(this, 'CommandProcessorFn', {
      entry: path.join(handlersDir, 'slack-command-processor.ts'),
      logGroup: props.metricsLogGroup,
      handler: 'handler',
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      timeout: Duration.seconds(COMMAND_PROCESSOR_TIMEOUT_SECONDS),
      memorySize: COMMAND_PROCESSOR_MEMORY_MB,
      environment: {
        ...createTaskEnv,
        SLACK_USER_MAPPING_TABLE_NAME: this.userMappingTable.tableName,
        SLACK_INSTALLATION_TABLE_NAME: this.installationTable.tableName,
        SLACK_CHANNEL_MAPPING_TABLE_NAME: this.channelMappingTable.tableName,
      },
      // Screens inline file attachments via createTaskCore — pdf-parse must stay unbundled.
      bundling: attachmentScreeningBundling,
    });
    this.userMappingTable.grantReadWriteData(commandProcessorFn);
    this.installationTable.grantReadData(commandProcessorFn);
    this.channelMappingTable.grantReadData(commandProcessorFn);
    commandProcessorFn.addToRolePolicy(readSlackSecretsPolicy);
    props.taskTable.grantReadWriteData(commandProcessorFn);
    props.taskEventsTable.grantReadWriteData(commandProcessorFn);
    if (props.repoTable) {
      props.repoTable.grantReadData(commandProcessorFn);
    }
    if (props.budgetTable) {
      props.budgetTable.grantReadData(commandProcessorFn);
      commandProcessorFn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['cognito-idp:AdminListGroupsForUser'],
        resources: [props.userPool.userPoolArn],
      }));
    }
    if (props.orchestratorFunctionArn) {
      commandProcessorFn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['lambda:InvokeFunction'],
        resources: [props.orchestratorFunctionArn],
      }));
    }
    if (props.guardrailId) {
      commandProcessorFn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['bedrock:ApplyGuardrail'],
        resources: [
          Stack.of(this).formatArn({
            service: 'bedrock',
            resource: 'guardrail',
            resourceName: props.guardrailId,
          }),
        ],
      }));
    }

    // Wire events handler to command processor for @mention forwarding.
    slackEventsFn.addEnvironment('SLACK_COMMAND_PROCESSOR_FUNCTION_NAME', commandProcessorFn.functionName);
    commandProcessorFn.grantInvoke(slackEventsFn);

    // --- Slack Interactions (Block Kit button actions) ---
    const slackInteractionsFn = new lambda.NodejsFunction(this, 'SlackInteractionsFn', {
      entry: path.join(handlersDir, 'slack-interactions.ts'),
      handler: 'handler',
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      timeout: Duration.seconds(10),
      environment: {
        SLACK_SIGNING_SECRET_ARN: this.signingSecret.secretArn,
        TASK_TABLE_NAME: props.taskTable.tableName,
        SLACK_USER_MAPPING_TABLE_NAME: this.userMappingTable.tableName,
      },
      bundling: commonBundling,
    });
    this.signingSecret.grantRead(slackInteractionsFn);
    slackInteractionsFn.addToRolePolicy(readSlackSecretsPolicy);
    props.taskTable.grantReadWriteData(slackInteractionsFn);
    this.userMappingTable.grantReadData(slackInteractionsFn);

    // --- Slash Command Acknowledger ---
    const slackCommandsFn = new lambda.NodejsFunction(this, 'SlackCommandsFn', {
      entry: path.join(handlersDir, 'slack-commands.ts'),
      handler: 'handler',
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      timeout: Duration.seconds(COMMAND_ACK_TIMEOUT_SECONDS),
      environment: {
        SLACK_SIGNING_SECRET_ARN: this.signingSecret.secretArn,
        SLACK_COMMAND_PROCESSOR_FUNCTION_NAME: commandProcessorFn.functionName,
      },
      bundling: commonBundling,
    });
    // slackCommandsFn verifies the Slack signing secret (granted above) and
    // async-invokes the processor Lambda — it never reads bot tokens, so the
    // bgagent/slack/* wildcard grant is intentionally omitted here.
    this.signingSecret.grantRead(slackCommandsFn);
    commandProcessorFn.grantInvoke(slackCommandsFn);

    // --- Account Linking (Cognito-authenticated) ---
    const slackLinkFn = new lambda.NodejsFunction(this, 'SlackLinkFn', {
      entry: path.join(handlersDir, 'slack-link.ts'),
      handler: 'handler',
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      timeout: Duration.seconds(10),
      environment: {
        SLACK_USER_MAPPING_TABLE_NAME: this.userMappingTable.tableName,
      },
      bundling: commonBundling,
    });
    this.userMappingTable.grantReadWriteData(slackLinkFn);

    // Outbound Slack delivery runs through FanOutConsumer — see the
    // construct doc above for the reader-count rationale.

    // ═══════════════════════════════════════════════════════════════════════════
    // API Gateway Routes
    // ═══════════════════════════════════════════════════════════════════════════

    const slack = props.api.root.addResource('slack');

    // OAuth callback: GET /v1/slack/oauth/callback
    const oauthResource = slack.addResource('oauth');
    const oauthCallbackResource = oauthResource.addResource('callback');
    const oauthCallbackMethod = oauthCallbackResource.addMethod(
      'GET',
      new apigw.LambdaIntegration(oauthCallbackFn, { allowTestInvoke: false }),
      noneAuthOptions,
    );

    // Slack events: POST /v1/slack/events
    const eventsResource = slack.addResource('events');
    const eventsMethod = eventsResource.addMethod(
      'POST',
      new apigw.LambdaIntegration(slackEventsAlias, { allowTestInvoke: false }),
      noneAuthOptions,
    );

    // Slash commands: POST /v1/slack/commands
    const commandsResource = slack.addResource('commands');
    const commandsMethod = commandsResource.addMethod(
      'POST',
      new apigw.LambdaIntegration(slackCommandsFn, { allowTestInvoke: false }),
      noneAuthOptions,
    );

    // Block Kit interactions: POST /v1/slack/interactions
    const interactionsResource = slack.addResource('interactions');
    const interactionsMethod = interactionsResource.addMethod(
      'POST',
      new apigw.LambdaIntegration(slackInteractionsFn, { allowTestInvoke: false }),
      noneAuthOptions,
    );

    // Account linking: POST /v1/slack/link (Cognito-authenticated)
    const linkResource = slack.addResource('link');
    linkResource.addMethod(
      'POST',
      new apigw.LambdaIntegration(slackLinkFn, { allowTestInvoke: false }),
      cognitoAuthOptions,
    );

    // ═══════════════════════════════════════════════════════════════════════════
    // cdk-nag suppressions
    // ═══════════════════════════════════════════════════════════════════════════

    // Suppress APIG4 and COG4 on routes that use Slack signing secret instead of Cognito
    const slackVerifiedMethods = [oauthCallbackMethod, eventsMethod, commandsMethod, interactionsMethod];
    for (const method of slackVerifiedMethods) {
      NagSuppressions.addResourceSuppressions(method, [
        {
          id: 'AwsSolutions-APIG4',
          reason: 'Slack endpoint uses Slack signing secret verification instead of Cognito — by design for Slack API integration',
        },
        {
          id: 'AwsSolutions-COG4',
          reason: 'Slack endpoint uses Slack signing secret verification instead of Cognito — by design for Slack API integration',
        },
      ]);
    }

    // Slack secrets are managed externally (populated by the user after creating the Slack App)
    for (const secret of [this.signingSecret, this.clientSecret, this.clientIdSecret]) {
      NagSuppressions.addResourceSuppressions(secret, [
        {
          id: 'AwsSolutions-SMG4',
          reason: 'Slack App credentials are managed externally — automatic rotation is not applicable',
        },
      ]);
    }

    // Standard Lambda suppressions
    const allFunctions = [oauthCallbackFn, slackEventsFn, slackCommandsFn, commandProcessorFn, slackLinkFn, slackInteractionsFn];
    for (const fn of allFunctions) {
      NagSuppressions.addResourceSuppressions(fn, [
        {
          id: 'AwsSolutions-IAM4',
          reason: 'AWSLambdaBasicExecutionRole is the AWS-recommended managed policy for Lambda functions',
        },
        {
          id: 'AwsSolutions-IAM5',
          reason: 'Wildcard permissions are scoped by condition (secretsmanager:Name prefix) or by DynamoDB index ARN patterns',
        },
      ], true);
    }
  }
}
