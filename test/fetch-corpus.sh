#!/bin/sh
# Fetch the external test corpora. They are deliberately NOT committed — together they are ~1.7GB,
# and every one is re-downloadable. Point the harnesses at $DEST afterwards:
#
#   bun test/wild.ts $DEST/wild $DEST/vera $DEST/gh $DEST/cc
#   FUZZ_CORPUS="$DEST/wild:$DEST/vera:$DEST/gh:$DEST/cc" bun test/fuzz.ts
#
# Sources, and why each is worth its bytes:
#   pdf.js test/pdfs        ~677  every file attached to a bug report
#   pdfium testing/resources ~255 written specifically to stress a parser
#   veraPDF corpus          ~2904 PDF/A conformance, deliberately edge-case
#   qpdf + pdfbox + pdfminer ~980 parser test suites
#   SafeDocs / Common Crawl ~1000 real-world web PDFs (1.2GB shard; the slow one)
set -e
DEST="${1:?usage: fetch-corpus.sh <dest-dir> [--with-cc]}"
mkdir -p "$DEST"

keep_pdfs() { # dir prefix -> flatten, drop non-PDFs
  d="$1"; p="$2"; i=0
  mkdir -p "$d-flat"
  find "$d" -type f | while read -r f; do
    head -c 5 "$f" 2>/dev/null | grep -q "%PDF" && mv "$f" "$d-flat/$p$(printf '%05d' $i).pdf"
    i=$((i+1))
  done
  rm -rf "$d"; mv "$d-flat" "$d"
}

echo "veraPDF corpus..."
mkdir -p "$DEST/vera-raw"
curl -sSL -o "$DEST/v.tgz" "https://codeload.github.com/veraPDF/veraPDF-corpus/tar.gz/refs/heads/staging"
tar -xzf "$DEST/v.tgz" -C "$DEST/vera-raw" --strip-components=1
rm -f "$DEST/v.tgz"; mv "$DEST/vera-raw" "$DEST/vera"; keep_pdfs "$DEST/vera" v

echo "GitHub parser test suites..."
mkdir -p "$DEST/gh"
: > "$DEST/urls.txt"
for repo in "mozilla/pdf.js:master:test/pdfs" "chromium/pdfium:main:testing/resources" \
            "qpdf/qpdf:main:" "apache/pdfbox:trunk:" "pdfminer/pdfminer.six:master:" \
            "py-pdf/sample-files:main:"; do
  r=$(echo "$repo" | cut -d: -f1); b=$(echo "$repo" | cut -d: -f2)
  curl -sS "https://api.github.com/repos/$r/git/trees/$b?recursive=1" \
   | python3 -c "
import json,sys,urllib.parse
r='$r'; b='$b'
try: d=json.load(sys.stdin)
except: sys.exit()
for x in d.get('tree',[]):
    if x['path'].lower().endswith('.pdf') and x.get('size',0)<3000000:
        print(f\"https://raw.githubusercontent.com/{r}/{b}/{urllib.parse.quote(x['path'])}\")
" >> "$DEST/urls.txt" || true
done
(cd "$DEST/gh" && awk '{print NR" "$0}' ../urls.txt | xargs -P 16 -n 2 sh -c 'curl -sS -m 30 -o "g$(printf %05d $0).pdf" "$1"' 2>/dev/null || true)
rm -f "$DEST/urls.txt"
find "$DEST/gh" -type f | while read -r f; do head -c 5 "$f" | grep -q "%PDF" || rm -f "$f"; done

if [ "$2" = "--with-cc" ]; then
  echo "SafeDocs / Common Crawl shard (1.2GB, several minutes)..."
  mkdir -p "$DEST/cc-raw"
  curl -sSL -o "$DEST/cc.zip" \
    "https://digitalcorpora.s3.amazonaws.com/corpora/files/CC-MAIN-2021-31-PDF-UNTRUNCATED/zipfiles/0000-0999/0000.zip"
  unzip -qq -o "$DEST/cc.zip" -d "$DEST/cc-raw"; rm -f "$DEST/cc.zip"
  mv "$DEST/cc-raw" "$DEST/cc"; keep_pdfs "$DEST/cc" c
fi

echo "done: $(find "$DEST" -name '*.pdf' | wc -l) pdfs in $DEST"
