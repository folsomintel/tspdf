#!/bin/zsh
# Median time-to-first-result over N fresh processes.
F="${1:-../data/gold/native/irs/f990.pdf}"
N="${2:-7}"
for eng in proto pdfium mupdf; do
  vals=()
  for i in $(seq 1 $N); do
    out=$(bun bench/cold/$eng.ts "$F" 2>/dev/null)
    ms=$(echo "$out" | sed -E 's/.*"ms":([0-9.]+).*/\1/')
    w=$(echo "$out" | sed -E 's/.*"widgets":([0-9]+).*/\1/')
    vals+=($ms)
  done
  sorted=($(printf '%s\n' $vals | sort -n))
  mid=$sorted[$(( (N+1)/2 ))]
  printf "  %-8s %8.1f ms   (%s widgets)\n" "$eng" "$mid" "$w"
done
