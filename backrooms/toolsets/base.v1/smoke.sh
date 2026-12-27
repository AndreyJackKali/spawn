#!/bin/sh
# Shows that the tools in this image work. It runs as the user "room", with no
# network, and leaves nothing behind.
set -eu
# One thing on a line: a failure in front of && would not end this script.
here=$(mktemp -d)
trap 'rm -rf "$here"' EXIT
cd "$here"
say() { printf 'ok: %s\n' "$1"; }

[ "$(id -un)" = room ]
[ "$(id -u)" != 0 ]; say "it runs as room"
[ "$(sudo -n id -un)" = root ]; say "room may use sudo"
[ "$(https_proxy=http://10.0.0.1 sudo -n sh -c 'echo "$https_proxy"')" = http://10.0.0.1 ]; say "sudo keeps the way out"
[ -w /workspace ]; say "/workspace can be written"
[ ! -s /etc/machine-id ] || [ "${SPAWN_IN_MACHINE:-}" = 1 ]; say "the image has no machine id"
if ls /etc/ssh/ssh_host_* >/dev/null 2>&1; then echo "the image has host keys" >&2; exit 1; fi; say "the image has no host keys"

git init -q project
cd project
git -c user.name=room -c user.email=room@example.invalid commit -q --allow-empty -m start
[ "$(git log --format=%s)" = start ]; say "Git"
printf '#include <stdio.h>\nint main(void) { puts("built"); return 0; }\n' > hello.c
cc -Wall -Werror -o hello hello.c
[ "$(./hello)" = built ]; say "a C compiler"
python3 -m venv --without-pip venv
[ "$(venv/bin/python -c 'import json, ssl, sqlite3; print(6 * 7)')" = 42 ]; say "Python"
python3 -m pip --version >/dev/null; say "pip"
[ "$(node -e 'require("node:sqlite"); console.log(6 * 7)' 2>/dev/null)" = 42 ]; say "Node.js"
npm --version >/dev/null; say "npm"
printf '{"a":[1,2]}' | jq -e '.a[1] == 2' >/dev/null; say "jq"
printf 'one\ntwo\n' > text
[ "$(rg -c two text)" = 1 ]; say "ripgrep"
zip -q a.zip text
rm text
unzip -q a.zip
[ "$(sed -n 1p text)" = one ]; say "zip"

# Every package has to bring its license.
missing=0
for package in $(dpkg-query -W -f '${Package}\n'); do
  [ -e "/usr/share/doc/$package/copyright" ] || { echo "no license text: $package" >&2; missing=1; }
done
[ "$missing" = 0 ]; say "each Debian package has its license"
