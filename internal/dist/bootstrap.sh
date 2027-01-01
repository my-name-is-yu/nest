#!/bin/sh
set -eu
umask 077
fail() { echo "$1" >&2; exit 1; }
[ -n "${1:-}" ] || fail "Usage: sh -s -- CLAIM_CODE"
base='@BASE@'
tmp=${NEST_BOOTSTRAP_DIR:-/tmp}
case "$tmp" in /*) ;; *) fail "Invalid bootstrap path" ;; esac
case "$tmp" in *[!a-zA-Z0-9_./-]*) fail "Invalid bootstrap path" ;; esac
case "$(uname -s)" in Linux) os=linux ;; Darwin) os=darwin ;; *) fail "Unsupported OS" ;; esac
case "$(uname -m)" in x86_64|amd64) arch=amd64 ;; arm64|aarch64) arch=arm64 ;; *) fail "Unsupported CPU" ;; esac
target="$os/$arch"
case "$target" in
@CHECKSUMS@
  *) fail "No embedded client for $target" ;;
esac
if command -v sha256sum >/dev/null 2>&1; then
  checksum() { sha256sum; }
elif command -v shasum >/dev/null 2>&1; then
  checksum() { shasum -a 256; }
else
  fail "Install sha256sum or shasum before claiming a session"
fi

# Check all prerequisites before consuming the single-use claim. Keep credentials
# out of curl's argv and the executable wrapper.
case "$1" in ""|*[!a-zA-Z0-9_-]*) fail "Invalid claim" ;; esac
stage=$(mktemp -d "$tmp/.nest-install.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
printf 'X-Nest-Env-Secret: %s\n' "${NEST_ENV_SECRET:-}" > "$stage/secret"
printf '{"code":"%s"}' "$1" | curl -fsS -H "@$stage/secret" -H 'Content-Type: application/json' -H 'Accept: text/plain' --data-binary @- "$base/api/auth/claim" > "$stage/claim"
read -r id token < "$stage/claim"
case "$id" in ""|*[!a-z0-9._-]*) fail "Invalid session ID" ;; esac
case "$token" in ""|*[!a-f0-9]*) fail "Invalid session token" ;; esac
printf 'Authorization: Bearer %s\n' "$token" | curl -fsS -H @- "$base/cli/nest/$target" > "$stage/client"
digest=$(checksum < "$stage/client")
[ "${digest%% *}" = "$expected" ] || fail "Wrong Nest client checksum"
chmod 700 "$stage/client"
root="$tmp/nest-ws-$id"
tokenfile="$tmp/.nest-session-$id.token"
printf '%s\n' "$token" > "$stage/token"
cat > "$stage/nest" <<WRAPPER
#!/bin/sh
export NEST_URL='$base'
export NEST_SESSION_ID='$id'
export NEST_TOKEN_FILE='$tokenfile'
export NEST_WORK_DIR='$root/work'
export NEST_INPUT_DIR='$root/input'
unset NEST_TOKEN NEST_SESSION_TOKEN NEST_ENV_SECRET
exec '$root/client' "\$@"
WRAPPER
chmod 700 "$stage/nest"
mkdir -m 700 "$root"
mv "$stage/client" "$root/client"
mv "$stage/token" "$tokenfile"
mv "$stage/nest" "$tmp/nest"
"$tmp/nest" init
echo "export NEST_WORK_DIR='$root/work' NEST_INPUT_DIR='$root/input'"
for name in input work; do
  if [ ! -e "$name" ] && [ ! -L "$name" ]; then
    ln -s "$root/$name" "$name"
  elif [ ! -L "$name" ] || ! [ "$name" -ef "$root/$name" ]; then
    var=NEST_WORK_DIR
    [ "$name" = work ] || var=NEST_INPUT_DIR
    echo "Warning: ./$name already exists. Use \$$var=$root/$name" >&2
  fi
done
if [ -z "${NEST_BOOTSTRAP_DIR:-}" ]; then
  ln -s /tmp/nest /usr/local/bin/nest 2>/dev/null || true
fi
