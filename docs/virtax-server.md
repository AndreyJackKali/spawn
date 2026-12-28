# Set up a server for Backroom computers

From an empty Linux server to one that can run Backroom computers: virtax, the gateway and the host, checked and measured before the first room. Then how to back it up, upgrade it, and take it away. [Backroom computers](backroom-computers.md) says what it is for.

**Nobody has followed this on a real server yet.** What ran, ran on virtax's own test control plane. Steps marked *first time* have not been tried anywhere. Write every surprise back into this file.

SPAWN's own servers, their addresses and their keys are not in this repository, and neither is anything that connects a server to the hosted SPAWN.

## What you need

- **One server that does nothing else.** x86-64 with KVM, on Debian 13 or Ubuntu 24.04. It may be a virtual machine, if that offers nested virtualization.
- **Memory:** 2 GiB for each small computer that is awake, and 10% on top, at least 2 GiB. 32 GiB holds 14.
- **Disk:** NVMe, and 100 GB or more. An awake computer needs room for its memory there as well, because that is where it sleeps.
- **A second computer with Docker,** to build two images. Docker changes a server's firewall rules, so it stays off the server itself.
- **SSH** with a user who may use `sudo` without a password.
- **Two free ports for SPAWN alone:** 8443 for the host's signed requests, and SSH. Nothing else has to be open.

Commands use these names. Set them in each shell that you use:

```sh
ADDRESS=…      # what `ip -4 addr` shows on the card
SERVER_ID=…    # SPAWN's name for it, such as srv_one
REGISTRY=…     # where step 3 puts the images, such as ghcr.io/you
```

## 1. Look at the server

```sh
uname -m; uname -r; ls -l /dev/kvm; sudo -n true && echo sudo-ok
nproc; free -g | sed -n 2p; df -h /; ip route get 1.1.1.1; timedatectl show -p NTPSynchronized
for one in dummy vhost_net nvme_tcp tun; do /sbin/modinfo -n $one >/dev/null 2>&1 && echo "$one ok" || grep -qw "$one" /lib/modules/$(uname -r)/modules.builtin && echo "$one built in" || echo "$one MISSING"; done
```

| It has to say | Otherwise |
| --- | --- |
| `x86_64` | Another server. virtax attaches no disk to a running machine on arm64, and every computer needs that |
| Kernel 6.17 or newer | Ubuntu 24.04: `linux-generic-hwe-24.04`. Debian 13: a kernel from backports, after taking the cloud kernel away. Restart |
| `/dev/kvm` is there | There is no virtualization. Stop here |
| `NTPSynchronized=yes` | Set the clock up. SPAWN's requests count for minutes only |

**Close it to the outside** in your provider's firewall: let in SSH and 8443, and 8443 only from where SPAWN calls, if that can be said. virtax also listens on 7400, 80, 443 and 30000 to 32767. SPAWN uses none of them from outside, and whoever has virtax's key could do anything through 7400.

If the server has a firewall of its own, [virtax's page](https://docs.virtax.dev/setup/install/one-server) says what it has to let through inside.

## 2. virtax

On the server, as the user with `sudo`:

```sh
sudo apt-get update && sudo apt-get install -y git jq curl openssl libstdc++6 skopeo
mkdir -p ~/virtax && chmod 700 ~/virtax && cd ~/virtax
[ -f ~/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519
cat ~/.ssh/id_ed25519.pub >> ~/.ssh/authorized_keys
curl -fsSL https://storage.googleapis.com/virtax-releases/install-virtax-install.sh | sh
```

Copy [`deploy/cluster.toml`](../services/computer-host/deploy/cluster.toml) here and fill it in. The gateway's part stays commented out for now.

```sh
./virtax-install up cluster.toml --dry-run
./virtax-install up cluster.toml
curl -fsSL https://storage.googleapis.com/virtax-releases/install-vx.sh | sh
export PATH="$HOME/.local/bin:$PATH" VIRTAX_API=$ADDRESS VIRTAX_API_KEY="$(cat .virtax-state/api-key)"
vx node list; vx cluster version
```

**Good:** `ctl-0`, `worker-0` and `ingress-0` are `alive`, and the version is the one in `cluster.toml`.

**`.virtax-state/` holds the keys to everything on this server.** Copy it and `cluster.toml` to your secret store now. They never go into Git, a message or a picture.

A first sign of life, with a small public image:

```sh
NET=$(vx network create --name first --json | jq -r .id)
BOOT=$(vx disk from-image docker.io/library/busybox:1.37 --name first-boot --json | jq -r .id); vx disk wait "$BOOT"
M=$(vx machine create "$BOOT" --name first --net "eth0=$NET" --wait --json -- sleep 1000000 | jq -r .id)
vx machine hibernate "$M" --wait && vx machine wake "$M" && vx machine exec "$M" -- uptime
vx machine stop "$M" --wait; vx machine remove "$M" --disks boot; vx network remove "$NET"
```

If it doesn't sleep and wake here, the server is the cause and not SPAWN's code. `journalctl -u virtax-worker -n 100` says more.

## 3. The two images *(first time)*

A server needs a tool set's image and the gateway's. On the computer with Docker, from this repository:

```sh
backrooms/toolsets/build.sh base.v1 ~/out
docker buildx create --use --name spawn --driver docker-container
docker buildx build -f services/computer-gateway/Dockerfile --provenance=false --output type=oci,dest=$HOME/out/gateway.tar .
```

The first line builds twice, compares both byte for byte, tests the tools and prints a digest.

Put them where virtax can read them. It takes an image from a public registry as it is, and from a private one with a sign-in that you give it:

```sh
skopeo copy --preserve-digests oci-archive:$HOME/out/1.tar docker://$REGISTRY/spawn-base:v1
skopeo copy --preserve-digests oci-archive:$HOME/out/gateway.tar docker://$REGISTRY/spawn-gateway:v1
vx registry-credential create "${REGISTRY%%/*}" --username … --password-stdin < token      # only for a private one
BASE=$(skopeo inspect --format '{{.Digest}}' docker://$REGISTRY/spawn-base:v1)
GATEWAY=$(skopeo inspect --format '{{.Digest}}' docker://$REGISTRY/spawn-gateway:v1); echo "$BASE $GATEWAY"
```

**Good:** `$BASE` is the digest that the build printed. From here on images are named by digest only, so nobody can put another one under the same name.

**A tool set counts only after its review.** In this repository `base` is a proposal without an image, and the host makes no computer from one. Until it is published, a server gets a copy that names the image you built:

```sh
sudo mkdir -p /etc/spawn/toolsets/base.v1
jq --arg i "$REGISTRY/spawn-base@$BASE" '.image=$i | .review={state:"reviewed",reviewed_by:"…"}' \
  /opt/spawn/repo/backrooms/toolsets/base.v1/toolset.json | sudo tee /etc/spawn/toolsets/base.v1/toolset.json >/dev/null
```

That needs the repository on the server, which is the next step.

## 4. The code

```sh
sudo mkdir -p /opt/spawn && sudo chown "$USER" /opt/spawn && cd /opt/spawn
V=v24.24.0; curl -fsSLO https://nodejs.org/dist/$V/node-$V-linux-x64.tar.xz
curl -fsSL https://nodejs.org/dist/$V/SHASUMS256.txt | grep "node-$V-linux-x64.tar.xz" | sha256sum -c
mkdir node && tar -xJf node-$V-linux-x64.tar.xz -C node --strip-components 1
git clone https://github.com/Spawn-Backrooms/spawn.git repo && cd repo && git checkout …      # the commit that was reviewed
export PATH=/opt/spawn/node/bin:$PATH
(cd services/computer-host && npm ci --ignore-scripts && npm run check)
```

**Good:** no failure, and nothing skipped.

## 5. The gateway *(first time)*

It is the only way out of a computer. virtax runs it and would make its user at the first start. Making the user before lets the folder for its socket exist in time.

```sh
for name in virtax-gateway spawn-host; do sudo useradd --system --no-create-home --user-group --shell /usr/sbin/nologin $name; done
echo 'd /run/spawn-gateway 2750 virtax-gateway spawn-host -' | sudo tee /etc/tmpfiles.d/spawn-gateway.conf
sudo systemd-tmpfiles --create /etc/tmpfiles.d/spawn-gateway.conf
```

Take the `#` off the gateway's part in `cluster.toml` and fill in its image with `$GATEWAY`. In `refuse`, name this server's public address and those of SPAWN's other servers. Then:

```sh
cd ~/virtax && ./virtax-install up cluster.toml && sleep 5
curl -s http://10.64.0.10/; sudo ls -l /run/spawn-gateway
```

**Good:** `NOT_OPEN: This computer has no way out right now.` and a socket that belongs to `virtax-gateway` and `spawn-host`. Otherwise read `/var/lib/virtax/services/host/gateway/log`.

## 6. Does it keep its word?

Before the host runs, on a server without computers:

```sh
cd /opt/spawn/repo/services/computer-host
A="--endpoint $ADDRESS --api-key-file $HOME/virtax/.virtax-state/api-key --toolsets /etc/spawn/toolsets"
node src/qualify.ts $A | tee qualified.jsonl
```

This is the same suite that every provider passes in this repository, here with real machines. It loses answers on purpose, says that the server is full when it isn't, and looks each time whether exactly one computer is left with its files. It takes everything away that it made. `--only <words>` runs a part of it.

**Good:** the last line says that all of them passed, and the exit code is 0. **One that failed keeps rooms off this server** until it is understood. It is either a fault in the adapter or something that virtax does otherwise than its test control plane.

## 7. Measure it

```sh
M="node src/measure.ts $A --gateway 10.64.0.10"
$M --rounds 2                                    # does it work at all?
$M --rounds 20 | tee measured.jsonl
$M --rounds 1 --fill 14 | tee fill.jsonl         # how many are awake at once, then all put to sleep
```

| Look for | It means |
| --- | --- |
| `"from":"the other computer","to":"itself","usable":true`, before and after | The test of isolation works. Without it, the next line proves nothing |
| `another computer`, `the internet`, `a cloud's metadata`: `"closed":true` | A computer is alone, over TCP and UDP, IPv4 and IPv6. **One `REACHED` stops everything** |
| `the server's own ports`: `"closed":true,"usable":true` | From a computer, nothing on this server answers: not SSH, virtax's 7400, the host's 8443 or anything else that listens. **Every line in `reached` stops everything** until it is closed. `"usable":false` means that the server couldn't reach its own listeners, so the test proves nothing |
| `the gateway`: `"usable":true` | The one way out can be reached |
| `template built` | Two copies of the template differ in everything that identifies a machine |
| `"same_program":true` | A program went on after the sleep with its memory unchanged |
| `all asleep`: as many as were awake | The pool has room for all of them to sleep. Fewer is the number that may be awake |
| `"left":0` | It cleaned up |

Run it on the server itself, since it reads there what listens. For these seconds it opens listeners of its own that only say hello, on a free port and on those of SSH, the web, virtax and the host where nobody has them, so that silence can't come from nobody being there. It tries them over every address of the server, over the computer's own way out, and over the gateway's address, where only port 80 may answer.

The times and sizes replace this repository's guesses: `SCHEDULE` in `room-computer-scheduler.ts`, and the figures in [Limits and capacity](backroom-computers.md#limits-and-capacity). Keep the files as the evidence.

### Does it hold?

Four of the [ten checks](backroom-computers.md#tests) that a server has to pass before a stranger uses it. Each takes its computers away afterwards, and its last line says `"passed":true`, or what it found.

```sh
C="node src/checks.ts"
$C sleeps $A --many 20                           # does it work at all?
$C copies $A | tee copies.jsonl                  # 100 computers from one template
$C full $A   | tee full.jsonl
$C crowd $A  | tee crowd.jsonl
$C sleeps $A | tee sleeps.jsonl                  # 1,000 times. The line after 50 says how long all of it will take
```

| Check | What it does | What it can find |
| --- | --- | --- |
| `copies` | Makes 100 computers from one template, one after another, and reads who each is | Two with the same machine id, SSH key or random numbers, or one that was open before it had its own |
| `full` | Makes computers that count, until none fits | One that is half made, a count that stopped, or no room though one went. **It ends sooner when the disk is 65% full**, and says how many were awake then. That is this server's limit, and it needs more disk or a smaller number |
| `crowd` | Lets one computer use up its memory, disk, processors and output, one after another, while its neighbour works | A neighbour whose work is wrong, or takes more than twice as long, also once the other one is gone. `--slower` sets another limit, a number over 1. It fails too when the greedy one took too little or stopped early, because then it shows nothing |
| `sleeps` | Sleeps and wakes, and tells a program something new each time | A file or a byte of memory that isn't as it was, or a program that started anew |

**One that fails keeps strangers off this server.** The third, the fifth and the part of the first that goes through the gateway come with [the host](#8-the-host). The others need more than a program: 4, 6 and 10.

## 8. The host

It needs a certificate for the name under which SPAWN calls it, and SPAWN's public signing key. For a trial from a terminal, both can be your own:

```sh
sudo openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 30 -subj /CN=localhost \
  -addext subjectAltName=DNS:localhost -keyout /etc/spawn/key.pem -out /etc/spawn/cert.pem
mkdir -p ~/drive && node src/drive.ts ~/drive keys       # prints the public key
```

Copy [`deploy/host.json`](../services/computer-host/deploy/host.json) to `/etc/spawn/host.json` and fill it in. It listens on the server itself until `listen.address` says otherwise.

```sh
sudo install -m 0400 -o spawn-host -g spawn-host ~/virtax/.virtax-state/api-key /etc/spawn/virtax-key
sudo chown spawn-host /etc/spawn/key.pem && sudo chmod 0400 /etc/spawn/key.pem && sudo chmod 0644 /etc/spawn/cert.pem
sudo cp deploy/spawn-host.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now spawn-host
journalctl -u spawn-host -f                              # wait for template_built, then Ctrl-C
```

It doesn't start without a reviewed tool set, or on a version of virtax that it wasn't tested with.

**Use it as SPAWN would.** `drive.ts` sends the same signed requests:

```sh
jq -n --arg s "$SERVER_ID" --arg d "$BASE" '{server:$s,address:"https://localhost:8443",ca_file:"/etc/spawn/cert.pem",toolset:{id:"base",version:1,digest:$d}}' > ~/drive/host.json
D="node src/drive.ts $HOME/drive"
$D health
$D new lobby registry.npmjs.org
$D run lobby curl -sS -o /dev/null -w '%{http_code}\n' https://registry.npmjs.org/left-pad      # 200: on its list
$D run lobby curl -sS https://example.com                                                       # refused: not on it
$D sleep lobby && $D wake lobby
```

It gives a lease of four minutes at `new` and `wake`. `$D leases` in a second terminal keeps renewing it.

**Break it on purpose,** and look that nothing is lost and nothing runs twice:

1. `$D start lobby sh -c 'for i in $(seq 100); do echo $i; sleep 1; done'`, then `sudo systemctl kill -s KILL spawn-host`. When it is back, `$D read lobby` goes on with the next number.
2. The same, then `sudo pkill -u virtax-gateway`. `curl` in the computer is refused until the next lease, and works after it.
3. `$D sleep lobby`, then `sudo reboot`. Afterwards `$D wake lobby`, and the count goes on.

Remove what you made: `$D remove lobby`.

**Go through the gateway,** the part of the first of the [ten checks](backroom-computers.md#tests) that needs the host. Run it on the server itself, since it reads there which addresses the server has.

```sh
node src/through.ts $HOME/drive        # and --also <address> for each other server of SPAWN
```

A room gets a list with names that lead inside: to this server, to another computer, to private networks and to what clouds answer their servers on. A program in it asks the gateway for each of them, as a tunnel, as a plain request and with a key, and for addresses that aren't on any list. The names come from [sslip.io](https://sslip.io), a public service that reads an address from the name itself. `--names` takes another one of that kind. It learns the addresses that are asked for.

- **A server behind address translation** doesn't see its own public address. Name that one with `--also` too.
- **When the gateway has name servers of its own** in `dns`, name each here with `--dns`. Every name is looked up first and has to lead to the address in it, since some name servers answer with another one.

| It says | It means |
| --- | --- |
| `"passed":true` | Everything inside was refused because of where it leads, and the one public site answered before and after |
| `a computer got through the gateway` | **This stops everything.** When the name leads to this server or another one, its address is missing in `refuse` in [`cluster.toml`](#5-the-gateway-first-time) |
| `… names don't lead to the address in them` | The name servers hide such addresses. Give the gateway others in `dns` |
| `… so they show nothing: … SITE_UNREACHABLE` | The gateway found no address for a name, or tried to connect to it. |

**Look for a key,** the third of the [ten checks](backroom-computers.md#tests). A room gets a made-up key, and a program in it uses the key through the gateway. Then the computer sleeps, so that its memory lies on the disk too, and everything there is searched for the key, also in Base64 and hex. Logs that are packed are unpacked first, and the journal is read with `journalctl`, because it packs what is longer than 512 bytes.

```sh
sudo apt-get install -y zstd xz-utils bzip2 lz4   # what logs can be packed with
# This program knows the key too, so its own memory may not go to the server's swap.
sudo systemd-run --pipe --wait --quiet -p MemorySwapMax=0 -p WorkingDirectory=$PWD \
  /opt/spawn/node/bin/node src/planted.ts $HOME/drive --look /var/lib/virtax --look /var/lib/spawn-host --look /var/log
```

Add `--look` for virtax's pool when it isn't under `/var/lib/virtax`. The server's swap is searched by itself, and so are the memories of programs that crashed, in `/var/lib/systemd/coredump` and `/var/crash`. A pool of 400 GiB takes a while, and it says every 20 GiB how far it is.

| It says | It means |
| --- | --- |
| `"passed":true` | The key is nowhere. There were three marks, one only on the computer's disk, one only in its memory and one in a long line of the server's log, and each was found where it belongs |
| `the key is in …` | **This stops everything.** The file and the place in it say who wrote it down |
| `… wasn't found`, or `both marks are only in …` | The search can't see what is on a computer's disk or in its memory, because virtax packs or encrypts it, or because it lies elsewhere. It shows nothing about the key |
| `"links_not_followed":[…]` | Links that lead out of what was searched. Add `--look` for each that leads to logs or disks |

The site gets the made-up key in a header, `x-made-up-key`, twice.

**Pull the plug,** the fifth check. `cuts.ts` asks the host as SPAWN does. Four rooms are made, used, saved, put to sleep, stored, restored and removed, again and again, and each request is on the disk in `~/drive/cuts.jsonl` before it goes out. Then the power goes. Run the same line again when the server is back: it sends what had no answer once more, looks at every room, and works on.

```sh
sudo openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 30 -subj /CN=localhost \
  -addext subjectAltName=DNS:localhost -keyout /root/copies-key.pem -out /etc/spawn/copies-cert.pem
# The host has to trust the place where this check keeps its copies. Take this out again afterwards.
sudo mkdir -p /etc/systemd/system/spawn-host.service.d
printf '[Service]\nEnvironment=NODE_EXTRA_CA_CERTS=/etc/spawn/copies-cert.pem\n' | sudo tee /etc/systemd/system/spawn-host.service.d/copies.conf
sudo systemctl daemon-reload && sudo systemctl restart spawn-host
P="sudo /opt/spawn/node/bin/node src/cuts.ts $HOME/drive --endpoint $ADDRESS --api-key-file $HOME/virtax/.virtax-state/api-key --copies-key /root/copies-key.pem --copies-cert /etc/spawn/copies-cert.pem"
$P --minutes 5              # does it work at all?
```

The next line is on its own on purpose. **The server restarts at once,** in the middle of putting a room to sleep, and nothing is written out first:

```sh
$P --cut sleep
```

When it is back, the same line looks at everything, works on, and cuts again. Do the same with the other steps. At the end:

```sh
$P --minutes 1              # looks after the last cut
$P --minutes 0 --end        # takes all of it away, also after a failure
```

| It says | It means |
| --- | --- |
| `"right_after_a_cut_in":["sleep","note",…]` | What each room was in the middle of. Every note that the disk was said to have is there once, each room has exactly one machine and one workspace, and who slept went on where it was |
| `"so_far":{"sleep":3,…}` | How many cuts each step has behind it. **Three in each of `make`, `save`, `sleep`, `store` and `restore` are the least** |
| `"passed":false` | What is lost or doubled, and in which room. Its computers stay, so that you can look at them. **It stays failed:** the check goes no further with these rooms, whatever a second look would find |
| `"restarted":"in the ordinary way…"` | Somebody restarted the server. Then everything was written out, so it doesn't count |

It looks right before each cut whether the server is alone with this check. It cuts nothing where the host or virtax knows any other computer, where the host's journal isn't on this very server, or where virtax doesn't know the check's rooms.

A disk can also lie about what it has written, and only a real plug shows that. Where you can switch the server off from outside, do so for some of the cuts, and add `--plug-was-pulled` to the first line after it. Cuts in the middle of publishing come with [C25](backroom-computers.md#tickets).

Before a room comes, delete `~/drive`, `copies.conf` and the two files of the copies' certificate, and restart the host.

## 9. Before the first room

- [ ] All of steps 6, 7 and 8 passed, the four checks at the end of 7, the key and the power cuts of 8 too, and the files are kept
- [ ] The host has SPAWN's signing key, and yours is out of `host.json`
- [ ] Its certificate is one that SPAWN trusts, and something renews it. The host reads it when it starts
- [ ] Only SSH and 8443 answer from outside. Look from another computer
- [ ] A copy of a workspace went to the object store, and came back **on another server**
- [ ] Every [alert](backroom-computers.md#watching-it-and-what-it-costs) reaches a person. Stop the host, and wait for the one that says so
- [ ] `.virtax-state/` and `cluster.toml` are in the secret store
- [ ] SPAWN's license from virtax covers it ([D7](backroom-computers.md#decisions-still-open))

## Backups

**The rooms' files are not backed up here.** They are in their saved copies, in SPAWN's object store, and a lost server costs about an hour of work at most. What is worth keeping of a server only makes it quicker to set up again:

| What | When | Why |
| --- | --- | --- |
| `~/virtax/.virtax-state/` and `cluster.toml` | After each change | virtax's identity and keys. Without them the server can't be repaired in place |
| `/etc/spawn`, without `virtax-key` and `key.pem` | After each change | Settings and tool sets. The two keys can be made anew |
| `/var/lib/virtax/control` | Not needed | An older copy put back beside newer disks can do harm. [virtax says how](https://docs.virtax.dev/setup/backups), for those who want to |
| `/var/lib/spawn-host` | Never | An older journal put back would believe what is no longer so. Without one, the host takes in what is there, shut, and SPAWN opens it again |

**When a server is lost,** set up another one. After five minutes without an answer its leases are over, and each computer comes back on another server from its last copy, when somebody uses it.

## Empty a server

An upgrade of virtax and a farewell both begin with this. SPAWN's scheduler does it when the server is marked `emptying`:

- Nothing new goes there.
- Commands that run may finish, which can take up to two hours. No new ones start.
- Each computer sleeps, with a saved copy taken first, and is then stored, five at a time.
- Whoever uses one again gets it on another server. With no other server, it waits.

`$D health`, or SPAWN's overview, says how many are left. **One can stay behind:** a room that was turned off before its last changes were copied. Its files are only on this server's disk. An upgrade doesn't touch them. Before a server is taken away, its owner turns the room on once.

## Upgrades

**The host or the gateway.** Rooms can stay.

```sh
cd /opt/spawn/repo && git fetch && git checkout … && (cd services/computer-host && npm ci --ignore-scripts)
sudo systemctl restart spawn-host
```

Machines run on, and commands with them. What was under way is picked up from the journal. For the gateway, build and copy its image as in step 3, change the digest in `cluster.toml`, and run `./virtax-install up cluster.toml`. *First time:* virtax's documentation doesn't say whether `up` does this with machines running on a single server. Until somebody has seen it, empty the server first. Every connection to the internet is cut for a moment, and each computer's way out opens again with its next lease.

**A tool set.** Add its folder to `/etc/spawn/toolsets` and restart the host. It builds the new template beside the old one. Computers keep the set that they have until their owner changes it.

**SPAWN's signing key.** Add the new one to `signing_keys` and restart. When SPAWN signs with it, take the old one out and restart again.

**virtax.** A single server can't be upgraded while machines run on it, and a sleeping one may not wake under the new version.

1. In this repository, raise `virtax` in both services' `package.json` and lockfiles, and add the version to `TESTED_VIRTAX`. All checks have to pass. Read virtax's release notes for every version between.
2. Try it on a server without rooms: steps 2, 6 and 7. The host refuses a version that isn't on its list, and `qualify.ts` runs on any.
3. Empty the server, and stop the host.
4. Change `version` in `cluster.toml`, get the `virtax-install` of that release, and run `up`.
5. Steps 6 and 7 again, if the server is quite empty. If something stayed behind, both refuse to run. Then use `drive.ts` as in step 8.
6. Check out the new code, start the host, wait for `template_built`, and take the mark off.

**There is a way back only for a while.** An hour after all of it runs the new version, virtax raises its own rules, and older ones are refused from then on. virtax's setting `raise_after` makes it longer.

**The server's own system.** Empty it before a restart that you plan. A sudden one is no disaster: whoever slept isn't affected, the others start from their disks, and their commands read `interrupted`.

## Take a server away

1. Empty it, and look that nothing is left, also none that were turned off.
2. Take it off SPAWN's list, and its signing key from its settings.
3. Delete the disks, not only the server. Computers' files and their memory are on them. If they can't be wiped, that is what the provider's own deletion is for.
4. Revoke the registry's token and the certificate, and delete `.virtax-state/` from the secret store.

## Where to look

| What | Where |
| --- | --- |
| The host | `journalctl -u spawn-host`. One JSON object on each line, without files, keys or what a command wrote |
| The gateway | `/var/lib/virtax/services/host/gateway/log` |
| virtax | `journalctl -u virtax-worker -u virtax-storage -u virtax-control`, `vx cluster events` |
| One computer | `vx machine list \| grep cmp_…`. Its machine, disks and network carry its id as their name |

| It looks like this | It is |
| --- | --- |
| Everything reads `unknown` | SPAWN can't reach the host. Certificate, port, clock, in this order |
| `was not tested with this host` in the log | virtax was upgraded without the code |
| `template_failed` | The tool set. Computers still start from its image, only slower |
| Writes hang in every computer | The pool is down to virtax's reserve. Store some, or give it more disk |

Don't remove machines, disks or networks by hand while the host runs. It looks for them by label, and would report a loss.
