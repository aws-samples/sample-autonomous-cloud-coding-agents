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

/**
 * Deployment identity for metrics (RFC #1085, Phase 1).
 *
 * Two deployments in one AWS account and Region write to the same CloudWatch
 * namespaces, so their series merge: a chart or alarm on the old series adds
 * the deployments up. Each embedded-metric line therefore also declares the
 * same metric with a `Deployment` dimension, whose value is the stack name.
 *
 * The old dimension sets stay in every line (dual-write) so charts and alarms
 * built on them keep working through the migration; the RFC asks for both
 * formats for at least 60 days before the old one is retired.
 */

/** Environment variable the stack sets on every Lambda function: the stack name. */
export const DEPLOYMENT_ID_ENV = 'ABCA_DEPLOYMENT_ID';

/** Name of the dimension, and of the plain member that carries its value. */
export const DEPLOYMENT_DIMENSION = 'Deployment';

/** The deployment this process belongs to, or `undefined` outside a deployed stack (unit tests, local runs). */
export function deploymentId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[DEPLOYMENT_ID_ENV]?.trim();
  return value ? value : undefined;
}

/**
 * The dimension sets to declare for a metric: each given set as it was, then
 * each again with the `Deployment` dimension. Without a deployment id only
 * the given sets remain, so the line is what it was before.
 */
export function withDeploymentDimension(
  sets: readonly (readonly string[])[],
  id: string | undefined = deploymentId(),
): string[][] {
  const original = sets.map((set) => [...set]);
  if (id === undefined) return original;
  return [...original, ...sets.map((set) => [...set, DEPLOYMENT_DIMENSION])];
}

/** The member that holds the dimension's value, to spread into the line; empty without a deployment id. */
export function deploymentField(id: string | undefined = deploymentId()): Record<string, string> {
  return id === undefined ? {} : { [DEPLOYMENT_DIMENSION]: id };
}
