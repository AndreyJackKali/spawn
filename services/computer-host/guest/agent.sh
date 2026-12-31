# The room agent. The host sends it into a computer each time that it needs it,
# as root, and reads its one answer. Nothing of it stays: a template can't hold
# an old one, no program waits inside that could carry something from one copy to
# the next, and what the room does to its files can't change it.
#
#   renew <number> <seed> <program>...   Gives this machine an identity of its own
#   start <number> <program>...          Starts the tool set's programs after a boot
#   activity <number>                    How full it is and what runs
#
# It needs a POSIX shell, the core utilities, grep and setsid.
set -eu
umask 022
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
root=''
action=$1 number=$2
shift 2

# The processes of a program. Linux keeps the first 15 characters of its name.
of() {
  short=$(printf '%.15s' "$1")
  for one in /proc/[0-9]*; do
    { read -r comm < "$one/comm"; } 2>/dev/null && [ "$comm" = "$short" ] || continue
    # One that ended and that nobody asked after keeps its name. It runs no more.
    if ! grep -q '^State:[[:space:]]*Z' "$one/status" 2>/dev/null; then printf '%s\n' "${one#/proc/}"; fi
  done
}

# Ends what a copy brought along, and starts it anew with nothing to remember.
again() {
  for name in "$@"; do
    tries=0
    while pids=$(of "$name") && [ -n "$pids" ]; do
      [ "$tries" -lt 50 ] || { echo "$name doesn't end" >&2; exit 3; }
      if [ "$tries" = 0 ]; then signal=TERM; elif [ "$tries" -lt 20 ]; then signal=0; else signal=KILL; fi
      for pid in $pids; do kill "-$signal" "$pid" 2>/dev/null || true; done
      tries=$((tries + 1))
      sleep 0.1
    done
  done
  for name in "$@"; do
    setsid "$root/usr/local/lib/spawn/start/$name" < /dev/null > /dev/null 2>&1 &
  done
  # What ends right after its start isn't running.
  if [ $# -gt 0 ]; then sleep 1; fi
  for name in "$@"; do
    [ -n "$(of "$name")" ] || { echo "$name doesn't run" >&2; exit 4; }
  done
}

case $action in
  renew)
    seed=$1
    shift
    # The machine that this was copied from has the same random numbers ahead of it.
    printf '%s' "$seed" > "$root/dev/urandom"
    id=$(printf 'machine-id %s' "$seed" | sha256sum)
    printf '%.32s\n' "$id" > "$root/etc/machine-id"
    rm -f "$root/run/machine-id" "$root/var/lib/systemd/random-seed" "$root/var/lib/urandom/random-seed"
    if [ -d "$root/var/lib/dbus" ]; then ln -sf /etc/machine-id "$root/var/lib/dbus/machine-id"; fi
    rm -rf "$root"/var/lib/dhcp/* "$root"/run/sudo/ts "$root"/var/lib/sudo/ts
    for key in "$root"/etc/ssh/ssh_host_*_key; do
      [ -e "$key" ] || break
      rm -f "$root"/etc/ssh/ssh_host_*
      ssh-keygen -q -A ${root:+-f "$root"} > /dev/null
      break
    done
    again "$@"
    printf 'spawn-agent 1 renewed %s %s\n' "$number" "$(cat "$root/etc/machine-id")"
    ;;
  start)
    again "$@"
    printf 'spawn-agent 1 started %s\n' "$number"
    ;;
  activity)
    printf 'spawn-agent 1 activity %s %s\n' "$number" "$$"
    printf 'load '; cat /proc/loadavg
    grep -E '^(MemTotal|MemAvailable):' /proc/meminfo
    df -k -P / | sed -n '2s/^/disk /p'
    df -k -P "$root/workspace" | sed -n '2s/^/workspace /p'
    # A program can end while this reads it.
    grep -s -E '^(Name|PPid|VmRSS):' /proc/[0-9]*/status | head -c 400000 || true
    ;;
  *) exit 2 ;;
esac
