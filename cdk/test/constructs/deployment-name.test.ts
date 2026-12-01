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

import { App, NestedStack, Stack } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { deploymentDimension, deploymentNameOf } from '../../src/constructs/deployment-name';

describe('deploymentNameOf', () => {
  test('is the stack name', () => {
    const stack = new Stack(new App(), 'backgroundagent-dev-a');
    expect(deploymentNameOf(new Construct(stack, 'C'))).toBe('backgroundagent-dev-a');
  });

  test('is the name of the top-level stack from inside nested stacks', () => {
    const stack = new Stack(new App(), 'backgroundagent-dev-a');
    const inner = new NestedStack(new NestedStack(stack, 'Outer'), 'Inner');
    expect(deploymentNameOf(new Construct(inner, 'C'))).toBe('backgroundagent-dev-a');
    expect(deploymentDimension(inner)).toEqual({ Deployment: 'backgroundagent-dev-a' });
  });
});
