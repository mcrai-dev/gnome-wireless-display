#!/bin/sh
# Runs wfd-source.py against tests/fake_sink.py on localhost.
cd "$(dirname "$0")/.." || exit 1
DISPLAY=${DISPLAY:-:0} python3 wfd-source.py "$@" > /tmp/wfd-src.out 2> /tmp/wfd-src.err &
SRC=$!
sleep 2
timeout 30 python3 tests/fake_sink.py
sleep 1
kill $SRC 2>/dev/null
echo '--- source status'
cat /tmp/wfd-src.out
grep -iE 'error|Traceback' /tmp/wfd-src.err
