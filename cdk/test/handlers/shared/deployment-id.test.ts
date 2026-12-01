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

import { buildEmfLine } from '../../../src/handlers/shared/approval-metrics';
import { DEPLOYMENT_ID_ENV, deploymentField, deploymentId, withDeploymentDimension } from '../../../src/handlers/shared/deployment-id';

describe('deploymentId', () => {
  test('reads the env var, trimmed', () => {
    expect(deploymentId({ [DEPLOYMENT_ID_ENV]: ' backgroundagent-dev-a ' })).toBe('backgroundagent-dev-a');
  });

  test('is undefined when unset or blank', () => {
    expect(deploymentId({})).toBeUndefined();
    expect(deploymentId({ [DEPLOYMENT_ID_ENV]: '  ' })).toBeUndefined();
  });
});

describe('withDeploymentDimension', () => {
  test('keeps each set and adds it again with Deployment (dual-write)', () => {
    expect(withDeploymentDimension([['source'], []], 'dep')).toEqual([['source'], [], ['source', 'Deployment'], ['Deployment']]);
  });

  test('without a deployment id the sets are unchanged', () => {
    expect(withDeploymentDimension([['source'], []], undefined)).toEqual([['source'], []]);
  });

  test('does not mutate its input', () => {
    const input = [['a']] as const;
    withDeploymentDimension(input, 'dep');
    expect(input).toEqual([['a']]);
  });
});

describe('deploymentField', () => {
  test('carries the value under the dimension name, or nothing', () => {
    expect(deploymentField('dep')).toEqual({ Deployment: 'dep' });
    expect(deploymentField(undefined)).toEqual({});
  });
});

describe('EMF line of a deployed stack', () => {
  const original = process.env[DEPLOYMENT_ID_ENV];
  afterEach(() => {
    if (original === undefined) delete process.env[DEPLOYMENT_ID_ENV];
    else process.env[DEPLOYMENT_ID_ENV] = original;
  });

  test('declares both the old and the Deployment series, with the value as a member', () => {
    process.env[DEPLOYMENT_ID_ENV] = 'backgroundagent-dev-b';
    const line = JSON.parse(buildEmfLine({ name: 'ClippedApprovalCount', unit: 'Count', value: 1, dimensions: { reason: 'rule_annotation' } }, 1));
    expect(line._aws.CloudWatchMetrics[0].Dimensions).toEqual([['reason'], ['reason', 'Deployment']]);
    expect(line.Deployment).toBe('backgroundagent-dev-b');
  });

  test('is unchanged without the env var', () => {
    delete process.env[DEPLOYMENT_ID_ENV];
    const line = JSON.parse(buildEmfLine({ name: 'ApprovalRequestCount', unit: 'Count', value: 1, dimensions: {} }, 1));
    expect(line._aws.CloudWatchMetrics[0].Dimensions).toEqual([[]]);
    expect(line.Deployment).toBeUndefined();
  });
});
