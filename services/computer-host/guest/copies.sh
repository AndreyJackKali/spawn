# Saved copies. The host sends this into a computer each time that it needs it,
# as it does with the room agent. What it reads and writes is the workspace alone.
#
#   save <folder>      Writes the folder as a tar archive to its output
#   restore <folder> [<user>]
#                      Empties the folder and unpacks the archive from its input.
#                      With a user, all of it belongs to that one afterwards
#   hold               Holds every program of the calling user still
#   release            Lets them go on
#
# It needs a POSIX shell, the core utilities, find and GNU tar.
set -u
umask 022
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
action=$1

# The mark of the disk's own file system is no part of the files.
case $action in
  save)
    cd "$2" || exit 2
    exec 2> /dev/null
    # Whoever reads this can't slow it down, so after every 4 MiB it waits for a line that says to go on.
    tar --create --file=- --blocking-factor=512 --checkpoint=16 --checkpoint-action=exec='read -r go' \
      --sparse --one-file-system --numeric-owner --anchored --exclude=./.spawn/cache --exclude=./lost+found .
    code=$?
    # 1 means that a file changed while it was read. A computer that is in use has such files.
    if [ "$code" = 1 ]; then code=0; fi
    exit "$code"
    ;;
  restore)
    cd "$2" || exit 2
    exec 2> /dev/null
    # What an earlier try left.
    find . -xdev -mindepth 1 -maxdepth 1 ! -name lost+found -exec rm -rf -- {} + || exit 3
    tar --extract --file=- --blocking-factor=512 --numeric-owner --same-owner --preserve-permissions --delay-directory-restore || exit 4
    # Published files belong to whoever starts with them.
    if [ -n "${3:-}" ]; then find . -xdev ! -name lost+found -exec chown -h "$3:$3" -- {} + || exit 6; fi
    sync -f . || exit 5
    ;;
  hold)
    # As root it would hold the machine itself.
    [ "$(id -u)" != 0 ] || exit 65
    # Everybody but the caller, in one step, so that no program can slip through by starting another.
    kill -s STOP -- -1 2> /dev/null
    exit 0
    ;;
  release)
    [ "$(id -u)" != 0 ] || exit 65
    kill -s CONT -- -1 2> /dev/null
    exit 0
    ;;
  *) exit 64 ;;
esac
