#!/bin/sh
# Prints how many files a lint, type or dead-code task examined, and fails when there are
# none: a tool that is given no file reports nothing and exits 0.
#
# Usage: <command that prints one path per line> | sh scripts/gate-scope.sh '<label>'
#
# Not counted: empty lines, and lines that contain `/node_modules/` (`tsc --listFilesOnly`
# also lists the library files it loads, by absolute path). Both lines it can print start
# with `gate scope:`, so one grep of a build log lists what each task examined.
set -eu
label="${1:?usage: <command that prints one path per line> | gate-scope.sh <label>}"
# `|| true`: grep exits 1 when it counts nothing, and the branch below reports that.
# ponytail: the filter reads the whole line. In a checkout below a directory named
# node_modules it drops every absolute path, so the count of a `tsc --listFilesOnly`
# list is 0, which fails. To support that, match the checkout's own node_modules only.
count="$(grep -c -v -e '^$' -e '/node_modules/' || true)"
# Anything but a count above zero fails, so a count that is no number does too.
if [ "$count" -gt 0 ]; then
  echo "gate scope: $label: $count"
else
  echo "gate scope: $label: 0, so nothing was checked" >&2
  exit 1
fi
