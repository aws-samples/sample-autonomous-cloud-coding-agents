"""Property test for ``shell.redact_secrets``, on generated credentials and log text.

Whatever stands around it, and however often it occurs, a generated value that the
environment holds under a name of ``shell._SECRET_ENV_VARS`` is not in the text
that comes back.
"""

import string

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

import shell

# 12 characters is the shortest value that is redacted. The number is written
# here and not read from ``shell``: a longer minimum there has to fail this test.
_SECRET_LENGTHS = (12, 13, 20, 40, 64)
# Letters, digits and the punctuation of base64, base64url and URLs. No "*": the
# replacement is "***".
_SECRET_CHARS = string.ascii_letters + string.digits + "-_./+="
# What stands around a credential in a log line. Several of them begin or end
# what a rule of ``redact_secrets`` rewrites after the value itself was replaced.
_FRAGMENTS = (
    "word",
    "token=",
    "GITHUB_TOKEN=",
    "\n",
    '"',
    "https://x-access-token:",
    "@github.com/o/r",
    "Authorization: Bearer ",
    "&password=",
    "ghp_",
    ".",
    "-",
)


@given(
    name=st.sampled_from(shell._SECRET_ENV_VARS),
    secret=st.sampled_from(_SECRET_LENGTHS)
    .flatmap(lambda n: st.lists(st.sampled_from(_SECRET_CHARS), min_size=n, max_size=n))
    .map("".join),
    fragments=st.lists(st.sampled_from(_FRAGMENTS), max_size=6),
    positions=st.lists(st.integers(min_value=0, max_value=6), min_size=1, max_size=3),
)
@settings(derandomize=True, database=None, deadline=None, max_examples=200)
def test_value_of_a_credential_in_the_environment_is_never_left_in_the_text(
    name, secret, fragments, positions
):
    parts = list(fragments)
    for position in positions:
        parts.insert(position, secret)  # a position past the end appends
    # Not the monkeypatch fixture: it is set up once for all examples, which Hypothesis refuses.
    with pytest.MonkeyPatch.context() as env:
        # Only the drawn credential: a token of the developer's shell must not take part.
        for variable in shell._SECRET_ENV_VARS:
            env.delenv(variable, raising=False)
        env.setenv(name, secret)

        assert secret not in shell.redact_secrets("".join(parts))
