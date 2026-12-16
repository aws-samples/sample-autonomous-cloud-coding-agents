// Test fixtures for ts-silent-success-masking in JavaScript (run: semgrep test .semgrep/).
/* eslint-disable */

function maskedEmptyArray(fetchItems) {
  try {
    return fetchItems();
  } catch (err) {
    // ruleid: ts-silent-success-masking
    return [];
  }
}

function maskedSingleQuotedString(parse, s) {
  try {
    return JSON.stringify(parse(s));
  } catch {
    // ruleid: ts-silent-success-masking
    return '';
  }
}

function maskedEmptyTemplate(parse, s) {
  try {
    return JSON.stringify(parse(s));
  } catch {
    // ruleid: ts-silent-success-masking
    return ``;
  }
}

function maskedBoundWithFinally(parse, s, log) {
  try {
    return parse(s);
  } catch (err) {
    log(String(err));
    // ruleid: ts-silent-success-masking
    return null;
  } finally {
    log('done');
  }
}

function okRethrow(parse, s) {
  try {
    return parse(s);
  } catch (err) {
    // ok: ts-silent-success-masking
    throw err;
  }
}
