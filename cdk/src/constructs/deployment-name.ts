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

import { Stack } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { DEPLOYMENT_DIMENSION } from '../handlers/shared/deployment-id';

/**
 * The name of the deployment a construct belongs to: the name of the top-level
 * stack, which is the value `DeploymentIdAspect` gives every Lambda as
 * `ABCA_DEPLOYMENT_ID`. A nested stack has a generated name of its own, so the
 * walk goes up to its parent.
 */
export function deploymentNameOf(scope: Construct): string {
  let stack = Stack.of(scope);
  while (stack.nestedStackParent) stack = stack.nestedStackParent;
  return stack.stackName;
}

/** `dimensionsMap` entry that scopes a CloudWatch metric to the deployment of `scope` (#1085). */
export function deploymentDimension(scope: Construct): Record<string, string> {
  return { [DEPLOYMENT_DIMENSION]: deploymentNameOf(scope) };
}
