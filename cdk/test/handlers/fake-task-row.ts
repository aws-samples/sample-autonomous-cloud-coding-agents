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
 * A TaskTable that holds one row, behind a mocked document client's `send`. It
 * evaluates the condition and applies the update of each write the way DynamoDB
 * does, for the part of the expression syntax the task-row writes use: `=`, `IN`,
 * `attribute_not_exists`, `AND`, `OR` and parentheses in conditions, and
 * `SET a = :v` and `SET a = if_not_exists(a, :v)` in updates. Anything else throws,
 * so a test cannot pass on a write the fake does not understand.
 */

type Row = Record<string, unknown>;

interface Command {
  readonly _type: string;
  readonly input: {
    readonly UpdateExpression?: string;
    readonly ConditionExpression?: string;
    readonly ExpressionAttributeNames?: Record<string, string>;
    readonly ExpressionAttributeValues?: Record<string, unknown>;
  };
}

function conditionalCheckFailed(): Error {
  return Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
}

/** Evaluate `expr` against `row`. A small recursive-descent parser over the supported tokens. */
function conditionHolds(expr: string, row: Row, names: Record<string, string>, values: Record<string, unknown>): boolean {
  const tokens = expr.match(/attribute_not_exists|AND|OR|IN|[#:]\w+|[(),=]/g) ?? [];
  if (tokens.join('') !== expr.replace(/\s+/g, '')) throw new Error(`fake task row: unsupported condition ${expr}`);
  let at = 0;
  const take = (expected?: string): string => {
    const token = tokens[at++];
    if (token === undefined || (expected !== undefined && token !== expected)) {
      throw new Error(`fake task row: unsupported condition ${expr}`);
    }
    return token;
  };
  const operand = (): unknown => {
    const token = take();
    if (token.startsWith('#')) return row[names[token]];
    if (token.startsWith(':')) return values[token];
    throw new Error(`fake task row: unsupported operand ${token}`);
  };
  const primary = (): boolean => {
    if (tokens[at] === '(') {
      take('(');
      const result = or();
      take(')');
      return result;
    }
    if (tokens[at] === 'attribute_not_exists') {
      take();
      take('(');
      const name = take();
      take(')');
      return row[names[name]] === undefined;
    }
    const left = operand();
    if (take() === '=') return left === operand();
    take('(');
    const list = [operand()];
    while (tokens[at] === ',') { take(); list.push(operand()); }
    take(')');
    return list.includes(left);
  };
  const and = (): boolean => {
    let result = primary();
    while (tokens[at] === 'AND') { take(); result = primary() && result; }
    return result;
  };
  const or = (): boolean => {
    let result = and();
    while (tokens[at] === 'OR') { take(); result = and() || result; }
    return result;
  };
  const result = or();
  if (at !== tokens.length) throw new Error(`fake task row: unsupported condition ${expr}`);
  return result;
}

function applySet(expr: string, row: Row, names: Record<string, string>, values: Record<string, unknown>): void {
  const body = /^SET (.+)$/.exec(expr);
  if (!body) throw new Error(`fake task row: unsupported update ${expr}`);
  const assignments = body[1].match(/#\w+ = (?:if_not_exists\(#\w+, :\w+\)|:\w+)/g) ?? [];
  if (assignments.join(', ') !== body[1]) throw new Error(`fake task row: unsupported update ${expr}`);
  for (const assignment of assignments) {
    const [, target, ifNotExistsPath, ifNotExistsValue, value] =
      /^(#\w+) = (?:if_not_exists\((#\w+), (:\w+)\)|(:\w+))$/.exec(assignment)!;
    if (ifNotExistsPath === undefined) row[names[target]] = values[value];
    else if (row[names[ifNotExistsPath]] === undefined) row[names[target]] = values[ifNotExistsValue];
  }
}

/**
 * The fake: `row` is the stored item (mutated in place), `send` stands in for the
 * document client's `send`, and `writes` counts the updates that committed.
 */
export function fakeTaskRow(initial: Row): { row: Row; send: (cmd: Command) => Promise<unknown>; writes: () => number } {
  const row: Row = { ...initial };
  let writes = 0;
  const send = async (cmd: Command): Promise<unknown> => {
    const names = cmd.input.ExpressionAttributeNames ?? {};
    const values = cmd.input.ExpressionAttributeValues ?? {};
    switch (cmd._type) {
      case 'Get':
        return { Item: structuredClone(row) };
      case 'Update':
        if (cmd.input.ConditionExpression && !conditionHolds(cmd.input.ConditionExpression, row, names, values)) {
          throw conditionalCheckFailed();
        }
        applySet(cmd.input.UpdateExpression ?? '', row, names, values);
        writes++;
        return {};
      default:
        throw new Error(`fake task row: unsupported command ${cmd._type}`);
    }
  };
  return { row, send, writes: () => writes };
}
