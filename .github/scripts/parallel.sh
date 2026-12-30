#!/usr/bin/env bash
# Runs independent commands at the same time: parallel.sh name="command" ...
# Prints how long each took, plus the full output of any that failed.
set -u
logs=$(mktemp -d)
names=()
pids=()
for entry in "$@"; do
  name=${entry%%=*}
  (
    start=$SECONDS
    bash -eo pipefail -c "${entry#*=}" > "$logs/$name.log" 2>&1
    code=$?
    echo $((SECONDS - start)) > "$logs/$name.seconds"
    exit $code
  ) &
  names+=("$name")
  pids+=($!)
done
status=0
for i in "${!pids[@]}"; do
  name=${names[$i]}
  if wait "${pids[$i]}"; then
    echo "$name passed in $(cat "$logs/$name.seconds")s"
  else
    status=1
    echo "::error::$name failed"
    echo "=== $name output ==="
    cat "$logs/$name.log"
  fi
done
exit $status
