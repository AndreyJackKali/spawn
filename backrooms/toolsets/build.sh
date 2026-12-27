#!/usr/bin/env bash
# Builds a tool set's image twice from nothing, compares the two byte for byte,
# and runs its smoke test. It publishes nothing.
#
#   backrooms/toolsets/build.sh base.v1 [folder for the results]
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
set_name=$1 out=${2:-$(mktemp -d)}
folder="$here/$set_name"
[ -f "$folder/toolset.json" ] || { echo "there is no tool set $set_name" >&2; exit 1; }
mkdir -p "$out"

# The moment that every file in the image gets. The date in the Dockerfile's archive addresses.
moment=$(sed -n 's#.*snapshot\.debian\.org/archive/debian/\([0-9]\{8\}\)T.*#\1#p' "$folder/Dockerfile" | head -1)
epoch=$(date -u -d "${moment:?the Dockerfile names no moment}" +%s)
builder=spawn-toolsets-$$
docker buildx create --name "$builder" --driver docker-container \
  --driver-opt image=docker.io/moby/buildkit:v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c >/dev/null
trap 'docker buildx rm -f "$builder" >/dev/null' EXIT

build() {
  docker buildx build --builder "$builder" --platform linux/amd64 --provenance=false --sbom=false \
    --build-arg "SOURCE_DATE_EPOCH=$epoch" "$@" "$folder"
}
for turn in 1 2; do
  build --no-cache --metadata-file "$out/$turn.json" --output "type=oci,dest=$out/$turn.tar,rewrite-timestamp=true"
done
first=$(sha256sum < "$out/1.tar") second=$(sha256sum < "$out/2.tar")
digest() { node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))["containerimage.digest"]' "$1"; }
echo "first:  $(digest "$out/1.json")"
echo "second: $(digest "$out/2.json")"
if [ "$first" != "$second" ]; then
  echo "The two images differ:" >&2
  for turn in 1 2; do mkdir -p "$out/$turn"; tar -xf "$out/$turn.tar" -C "$out/$turn"; done
  diff <(cd "$out/1/blobs/sha256" && ls) <(cd "$out/2/blobs/sha256" && ls) >&2 || true
  # Names the files in the layers that aren't the same.
  for blob in $(diff <(cd "$out/1/blobs/sha256" && ls) <(cd "$out/2/blobs/sha256" && ls) | sed -n 's/^[<>] //p'); do
    for turn in 1 2; do
      file="$out/$turn/blobs/sha256/$blob"
      if [ -f "$file" ] && gzip -t "$file" 2>/dev/null; then
        tar -xzf "$file" --to-command='printf "%s %s\n" "$(sha256sum | cut -c1-16)" "$TAR_FILENAME"' 2>/dev/null | sort -k2 >> "$out/files.$turn"
      fi
    done
  done
  diff "$out/files.1" "$out/files.2" | head -40 >&2 || true
  exit 1
fi
echo "Both builds are the same, byte for byte."

tag=spawn-toolset-check:$$
build --load --tag "$tag" --quiet >/dev/null
docker run --rm --network none --user room "$tag" /usr/local/lib/spawn/smoke.sh
# What the owner is told is in it.
node -e 'for (const { check } of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).provides) console.log(JSON.stringify(check))' "$folder/toolset.json" |
  while read -r words; do
    node -e 'const { execFileSync } = require("child_process"); const words = JSON.parse(process.argv[2]);
      const said = execFileSync("docker", ["run", "--rm", "--network", "none", "--user", "room", process.argv[1], ...words], { encoding: "utf8" });
      console.log(words.join(" ") + ": " + said.split("\n")[0]);' "$tag" "$words" </dev/null
  done
docker run --rm --network none "$tag" dpkg-query -W -f '${Package} ${Version}\n' | LC_ALL=C sort > "$out/packages.txt"
docker image rm "$tag" >/dev/null
if ! diff "$folder/packages.txt" "$out/packages.txt"; then
  echo "packages.txt isn't what the image holds. Its real list:" >&2
  cat "$out/packages.txt" >&2
  exit 1
fi
echo "It holds the $(wc -l < "$out/packages.txt") Debian packages that packages.txt names."
