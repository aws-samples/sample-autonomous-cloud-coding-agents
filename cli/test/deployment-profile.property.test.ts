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
import fc from 'fast-check';
import { COMPUTE_BACKENDS, DEPLOYMENT_FEATURES, parseDeploymentProfile } from '../src/deployment-profile';

// The CLI carries its own copy of the profile parser. The cases of contracts/deployment-profile-vectors
// hold both copies to the profiles they list; this holds the two copies to each other on generated ones.

const SOURCE = 'abca.deployment.json';

/**
 * One departure from a valid profile: the keys to set on the profile, or on its features.
 * A key set to `undefined` is left out, since JSON has no such value.
 */
interface Departure {
  readonly profile?: Record<string, unknown>;
  readonly features?: Record<string, unknown>;
}

const onProfile = (key: string, ...values: unknown[]): fc.Arbitrary<Departure> =>
  fc.constantFrom(...values).map((value) => ({ profile: { [key]: value } }));
const onFeatures = (keys: readonly string[], ...values: unknown[]): fc.Arbitrary<Departure> =>
  fc.tuple(fc.constantFrom(...keys), fc.constantFrom(...values)).map(([key, value]) => ({ features: { [key]: value } }));

/** The departure on `compute`, the last key that the parsers read, comes three times as often as each other one. */
const departure = fc.oneof(
  {
    weight: 3,
    arbitrary: onProfile(
      'compute',
      ['agentcore'], ['ecs', 'agentcore'], [...COMPUTE_BACKENDS], [], 'ecs', ['ecs', 'ecs'], ['fargate'], ['ECS'], [' ecs'], [1], [null], [['ecs']], null, {},
    ),
  },
  onProfile('schemaVersion', 2, 0, -1, 1.5, '1', null, true, undefined),
  onProfile('network', true),
  onProfile('features', null, [], 'all', 3, {}),
  onFeatures(DEPLOYMENT_FEATURES, 'true', 1, 0, null, [], {}),
  onFeatures(DEPLOYMENT_FEATURES, undefined),
  onFeatures(['slak'], true),
);

/** A profile that names every feature, with up to 3 departures; one time in ten no profile at all. Each as JSON gives it back. */
const profile = fc.oneof(
  {
    weight: 9,
    arbitrary: fc.tuple(
      fc.record(Object.fromEntries(DEPLOYMENT_FEATURES.map((feature) => [feature, fc.boolean()]))),
      fc.array(departure, { maxLength: 3 }),
    ).map(([features, departures]): unknown => ({
      schemaVersion: 1,
      features: Object.assign({}, features, ...departures.map((change) => change.features)),
      ...Object.assign({}, ...departures.map((change) => change.profile)),
    })),
  },
  { weight: 1, arbitrary: fc.constantFrom<unknown>(null, [], 'profile', 7) },
).map((value): unknown => JSON.parse(JSON.stringify(value)));

/** The same 1,000 profiles in every run and on every machine. */
const RUN = { seed: 20261210, numRuns: 1000 };

/** What a parser says of a profile: the profile it returns, or the message of its error. */
function verdict(parse: typeof parseDeploymentProfile, value: unknown): unknown {
  try {
    return parse(value, SOURCE);
  } catch (err) {
    return (err as Error).message;
  }
}

describe('parseDeploymentProfile on generated profiles', () => {
  test('gives the verdict of the CDK parser: the same profile, or the same message', () => {
    // By a computed path: no import for the compiler of this package, or its dead-code check, to follow into the CDK app.
    const cdk: { parseDeploymentProfile: typeof parseDeploymentProfile } = jest.requireActual(
      path.join(__dirname, '..', '..', 'cdk', 'src', 'deployment', 'features'),
    );

    // A failure prints the profile on which the two parsers differ, shrunk. Once they agree on
    // it again, it becomes a case of contracts/deployment-profile-vectors/parse.json.
    fc.assert(fc.property(profile, (value) => {
      expect(verdict(parseDeploymentProfile, value)).toEqual(verdict(cdk.parseDeploymentProfile, value));
    }), RUN);

    // The same profiles again: their agreement says little unless some are accepted and the others are refused for many reasons.
    const verdicts = fc.sample(profile, RUN).map((value) => verdict(parseDeploymentProfile, value));
    expect(verdicts.some((said) => typeof said === 'object')).toBe(true);
    expect(new Set(verdicts.filter((said) => typeof said === 'string')).size).toBeGreaterThanOrEqual(10);
  });
});
