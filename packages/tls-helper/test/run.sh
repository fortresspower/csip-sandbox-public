#!/bin/sh
set -eu
# Run from the repository root after building the release.
dir=packages/tls-helper/test
ids=$(mktemp -d)
tar xf release/*.tgz -C "$ids" package/native
docker build -t csip-helper:test "$ids/package/native"
docker build -t csip-helper-fixtures:test "$dir"
echo "Container IDs in $ids"
# The groups are independent. Each has its own container and one test worker.
# wire runs as an ordinary user. The others inspect the helper's files and memory,
# which it hides from its own user, so they need the trace capability.
for group in wire exchange sharing reuse; do
  files=/test/$group.mjs; [ $group != exchange ] || files="$files /test/errors.mjs"
  [ $group != sharing ] || files="$files /test/places.mjs /test/leftover.mjs"
  flags=; [ $group = wire ] || flags='--user root --cap-add SYS_PTRACE'
  docker run $flags --rm --cidfile "$ids/$group" --network none --read-only --ulimit core=0 \
    --tmpfs /tmp:rw,noexec,nosuid,mode=1777 -v "$PWD/release:/release:ro" -v "$PWD/$dir:/test:ro" \
    csip-helper-fixtures:test sh -ec "tar xf /release/*.tgz && node --test --test-concurrency=1 $files" \
    > "$ids/$group.log" 2>&1 &
  eval "$group=\$!"
done
code=0
wait "$wire" || code=1
wait "$exchange" || code=1
wait "$sharing" || code=1
wait "$reuse" || code=1
cat "$ids/wire.log" "$ids/exchange.log" "$ids/sharing.log" "$ids/reuse.log"
exit $code
