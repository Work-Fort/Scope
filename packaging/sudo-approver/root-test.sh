#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Runs the service as root with real accounts and the real sudo: what
# internal/sudoapprover's own tests can only imitate. It adds accounts and sudo rules, so run it
# on a throwaway machine only:
#
#   SUDO_APPROVER_THROWAWAY=1 packaging/sudo-approver/root-test.sh dist/go
set -euo pipefail

[ "${SUDO_APPROVER_THROWAWAY:-}" = 1 ] || { echo 'set SUDO_APPROVER_THROWAWAY=1 on a throwaway machine' >&2; exit 2; }
[ "$(id -u)" = 0 ] || { echo 'must run as root' >&2; exit 2; }
bins="$(realpath "$1")"
config=/etc/workfort/sudo-approver.toml
state=/var/lib/workfort-sudo-approver
jobs=/etc/workfort/sudo-jobs
socket=/run/workfort-sudo-approver/approver.sock
wrapper=/usr/bin/workfort-sudo-approve
rules=/etc/sudoers.d/sudo-approver-test
for path in "$config" "$state" "$wrapper" "$rules" "$jobs"; do
  [ ! -e "$path" ] || { echo "$path exists already" >&2; exit 2; }
done
work="$(mktemp -d)"
chmod 755 "$work"
service=''

cleanup() {
  [ -z "$service" ] || kill "$service" 2>/dev/null || true
  rm -f "$config" "$rules" "$wrapper" /usr/bin/workfort-sudo-approver
  rm -rf "$state" "$jobs" /run/workfort-sudo-approver "$work"
  for user in t-ann t-bot t-bot2 t-guest t-preview; do userdel "$user" 2>/dev/null || true; done
  groupdel t-admins 2>/dev/null || true
}
trap cleanup EXIT

pass() { echo "ok: $*"; }
fail() { echo "FAILED: $*" >&2; tail -20 "$work/log" >&2 || true; exit 1; }
as() { local user="$1"; shift; runuser -u "$user" -- "$@"; }
# expect TEXT COMMAND...: the command's output, errors included, has TEXT.
expect() {
  local text="$1" out; shift
  out="$("$@" 2>&1)" || true
  grep -qF -- "$text" <<<"$out" || fail "expected '$text' from '$*', got: $out"
}

install -m 755 "$bins/workfort-sudo-approve" "$wrapper"
install -m 755 "$bins/workfort-sudo-approver" /usr/bin/workfort-sudo-approver
groupadd t-admins
useradd -M -G t-admins t-ann
for user in t-bot t-bot2 t-guest t-preview; do useradd -M "$user"; done
# Whether this machine's sudo knows a setting. Ubuntu's sudo-rs has neither
# log_subcmds nor a log file, and refuses a whole file with an unknown setting.
knows() {
  printf 'Defaults %s\n' "$1" > "$work/probe"
  chmod 440 "$work/probe"
  visudo -cqf "$work/probe" >/dev/null 2>&1
}
defaults=''
logfile=''
if knows "logfile=$work/sudo.log, loglinelen=0"; then
  logfile="$work/sudo.log"
  defaults="Defaults logfile=$logfile, loglinelen=0"
fi
# Fedora builds sudo without log_subcmds, though its visudo accepts it. Setting
# it there makes sudo kill some commands with SIGHUP, with or without this
# service.
subcmds=''
if [ -n "$logfile" ] && knows log_subcmds && ! sudo --version | grep -- --disable-intercept >/dev/null; then
  subcmds=1
  defaults="$defaults, log_subcmds"
fi
cat > "$rules" <<EOF
$defaults
%t-admins ALL=(ALL:ALL) NOPASSWD: ALL
t-bot ALL=(root) NOPASSWD: $wrapper
EOF
chmod 440 "$rules"
visudo -cqf "$rules"
mkdir -p "$(dirname "$config")" "$(dirname "$socket")"
printf 'admin_group = "t-admins"\nagent_accounts = ["t-bot", "t-bot2"]\n' > "$config"

# WorkFort's part: answers every request with $1, or only listens for $2 seconds.
cat > "$work/admin.py" <<'EOF'
import json, socket, sys, time
s = socket.socket(socket.AF_UNIX)
s.connect(sys.argv[1])
decision, seconds = sys.argv[2], float(sys.argv[3])
s.settimeout(seconds)
done = time.time() + seconds
try:
    for line in s.makefile():
        print(line, end="", flush=True)
        m = json.loads(line)
        if m["type"] == "request" and decision != "listen":
            if decision == "slow-approve":
                time.sleep(2)
            s.sendall((json.dumps({"type": "answer", "id": m["id"], "decision": decision.removeprefix("slow-")}) + "\n").encode())
        if m["type"] in ("resolved", "error") or time.time() > done:
            break
except TimeoutError:
    pass
EOF
chmod 644 "$work/admin.py"
admin() { as "$1" python3 -I "$work/admin.py" "$socket" "$2" "${3:-10}"; }
start() {
  workfort-sudo-approver serve >> "$work/log" 2>&1 &
  service=$!
  for _ in $(seq 50); do grep -q listening "$work/log" && [ -S "$socket" ] && return; sleep 0.1; done
  fail 'the service did not start'
}
cd /

# ---- Setup check
workfort-sudo-approver check || fail 'check with only the wrapper rule'
echo 't-bot2 ALL=(root) NOPASSWD: /usr/bin/id' >> "$rules"
expect 't-bot2: it has another sudo rule' workfort-sudo-approver check
expect 't-bot2: it has another sudo rule' workfort-sudo-approver serve
sed -i '$d' "$rules"
groupadd -f docker
usermod -aG docker t-bot2
expect 'in the group docker' workfort-sudo-approver check
gpasswd -d t-bot2 docker >/dev/null
chmod 666 "$config"
expect 'writable by others' workfort-sudo-approver check
chmod 644 "$config"
echo 'root ALL=(ALL) !ALL' >> "$rules"
expect "root can't run commands through sudo" workfort-sudo-approver check
sed -i '$d' "$rules"
pass 'setup refuses other ways to root'

# ---- A request, directly and through sudo
start
id="$(as t-bot "$wrapper" id -u 2>/dev/null)"
same="$(as t-bot sudo -n "$wrapper" id -u 2>/dev/null)"
[ "$id" = "$same" ] || fail 'through sudo, the wrapper asks as the calling account'
[ -z "$(admin t-guest listen 1)" ] || fail 'a normal user got something'
expect '"approved"' admin t-ann approve
[ "$(as t-bot "$wrapper" --wait "$id")" = 0 ] || fail 'the command ran as root'
expect 'no such request' as t-bot2 "$wrapper" --output "$id"
expect 'Permission denied' as t-bot cat "$state/requests/$id/stdout"
pass 'approved command ran as root; only its account reads the output'

began="$(date +%s)"
printf '#!/usr/bin/env bash\necho "$1 $(id -un) ${SUDO_ASKPASS-clean}"\n/usr/bin/uname -s\nexit 4\n' > "$work/script"
id="$(as t-bot env SUDO_ASKPASS=x "$wrapper" --script "$work/script" hello 2>/dev/null)"
echo 'echo changed' > "$work/script"
expect '"approved"' admin t-ann approve
code=0; out="$(as t-bot "$wrapper" --wait "$id")" || code=$?
[ "$code $out" = "4 hello root clean
Linux" ] || fail "script: $code $out"
pass 'script ran from its copy'
if [ -n "$logfile" ]; then
  grep -q 'COMMAND=.*/script hello' "$logfile" || fail 'sudo did not log the command'
  pass 'sudo logged it'
elif [ -d /run/systemd/journal ] && journalctl --sync 2>/dev/null; then
  journalctl -q -o cat --since "@$began" SYSLOG_IDENTIFIER=sudo > "$work/journal"
  grep -q "COMMAND=.*/$id/script hello" "$work/journal" || fail 'sudo did not log the command to the journal'
  pass 'sudo logged it to the journal'
else
  echo 'skipped: this sudo has no log file, and there is no journal to read'
fi
if [ -z "$subcmds" ]; then
  echo 'skipped: this sudo has no log_subcmds'
else
  grep -q 'COMMAND=.*uname -s' "$logfile" || fail "log_subcmds did not log the script's commands"
  pass "sudo logged the script's own commands"
fi

# ---- Who is refused
expect 'requester_is_admin' as t-ann "$wrapper" true
expect 'requester_is_admin' env -u SUDO_UID "$wrapper" true
expect 'not_allowed' as t-guest "$wrapper" true
id="$(as t-bot "$wrapper" true 2>/dev/null)"
admin t-ann slow-approve > "$work/removed" &
sleep 1
gpasswd -d t-ann t-admins >/dev/null
wait $! || true
grep -q not_admin "$work/removed" || fail "removed admin: $(cat "$work/removed")"
gpasswd -a t-ann t-admins >/dev/null
expect '"open"' as t-bot "$wrapper" --status "$id"
as t-bot "$wrapper" --cancel "$id"
pass 'admins, normal users and a removed admin are refused'

# ---- A crash while a command runs, and requests across restarts
printf '#!/bin/sh\necho x >> %s/count\nsleep 3\n' "$work" > "$work/script"
id="$(as t-bot "$wrapper" --script "$work/script" 2>/dev/null)"
expect '"approved"' admin t-ann approve
sleep 1
open="$(as t-bot "$wrapper" true later 2>/dev/null)"
kill -9 "$service"; wait "$service" 2>/dev/null || true
: > "$work/log"
[ "$(as t-ann sudo -n id -u)" = 0 ] || fail "an admin's sudo without the service"
expect "can't be reached" as t-bot "$wrapper" --status "$id"
start
expect 'unknown' as t-bot "$wrapper" --wait "$id"
expect "$open" admin t-ann approve
as t-bot "$wrapper" --wait "$open" || fail 'approved after a restart'
[ "$(wc -l < "$work/count")" = 1 ] || fail 'the command ran twice'
pass "nothing runs twice, open requests survive, and an admin's sudo needs no service"
# ---- Files of the agent, and too many requests
install -d -o t-bot "$work/bot"
id="$(as t-bot2 "$wrapper" true "-f$work/bot/new.conf" 2>/dev/null)"
expect 'can be created by others' admin t-ann listen 1
as t-bot2 "$wrapper" --cancel "$id"
id="$(cd "$work/bot" && as t-bot2 "$wrapper" true 2>/dev/null)"
expect 'The folder' admin t-ann listen 1
as t-bot2 "$wrapper" --cancel "$id"
for n in $(seq 8); do
  id="$(as t-bot2 "$wrapper" true "$n" 2>/dev/null)"
  as t-bot2 "$wrapper" --cancel "$id"
done
expect 'too_many_requests' as t-bot2 "$wrapper" true 9
pass "warnings about an agent's own files, and a limit on new requests"

# ---- Signing keys and approvers' devices
frame="$(admin t-ann listen 1 | grep '"device_key"')"
key="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["public_key"])' "$frame")"
key_id="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["key_id"])' "$frame")"
for account in t-ann t-bot; do
  expect 'Permission denied' as "$account" ls "$state/device-keys"
done
[ "$(stat -c '%a %U' "$state/device-keys/$(id -u t-ann).json")" = '600 root' ] || fail 'the signing key is readable'
approver=workfort-sudo-approver
device() { as t-ann sudo -n "$approver" device "$@"; }
expect 'nothing was added' device add t-ann "$key" <<<'no'
[ -z "$(device list)" ] || fail 'a device was added without a yes'
expect 'not in the group' device add t-guest "$key" <<<'yes'
expect 'not a P-256 public key' device add t-ann AAAA <<<'yes'
expect 'must run as root' as t-bot "$approver" device list
expect "Added $key_id" device add t-ann "$key" <<<'yes'
expect 'already' device add t-ann "$key" <<<'yes'
expect "$key_id" device list
# Not even with an approval: the list is for people and their own sudo.
id="$(as t-bot "$wrapper" "$approver" device remove "$key_id" 2>/dev/null)"
expect '"approved"' admin t-ann approve
expect 'with your own sudo' as t-bot "$wrapper" --wait "$id"
expect "$key_id" device list
expect "Removed $key_id" device remove "$key_id"
[ -z "$(device list)" ] || fail 'the device is still there'
[ "$(grep -c '"by":"t-ann"' "$state/devices.log")" = 2 ] || fail 'changes of the device list are logged'
pass 'devices are added and removed by an admin only, and logged'

# ---- Approved jobs
# Hosted runners may let everyone change programs in here, which stops jobs.
chmod go-w /usr/local /usr/local/bin /usr/local/sbin
approver=/usr/bin/workfort-sudo-approver
mkdir "$work/root"
cat > "$work/root/tool" <<EOF
#!/usr/bin/env bash
echo "\$(id -un) \$# \$1 \$2 \$PWD \${SUDO_ASKPASS-clean}"
[ "\$2" != slow ] || { sleep 1000 & echo \$! > $work/slow; wait; }
[ "\$2" != held ] || while [ ! -e $work/go ]; do sleep 0.1; done
EOF
chmod 755 "$work/root/tool"
echo conf > "$work/root/conf"
cat > "$work/job.toml" <<EOF
#!$approver install-job
name = "t-job"
description = "A test"
executable = "$work/root/tool"
args = ["--how", { input = "how" }]
accounts = ["t-bot"]
timeout_seconds = 4
files = ["$work/root/conf"]
[inputs.how]
pattern = "[a-z]+"
EOF
job() { as t-bot "$wrapper" --start-job t-job "how=$1"; }
expect 'no such job' job fast
sed 's/^timeout_seconds.*/timeout_seconds = 0/' "$work/job.toml" > "$work/bad.toml"
expect 'timeout_seconds must be' as t-bot "$wrapper" --script "$work/bad.toml"
id="$(as t-bot "$wrapper" --script "$work/job.toml" 2>/dev/null)"
expect 'This installs the job t-job. t-bot can then run it as root' admin t-ann listen 1
expect 'timeout_seconds = 4' admin t-ann approve
expect 'The job t-job is installed' as t-bot "$wrapper" --wait "$id"
[ "$(stat -c '%U %a' "$jobs/t-job.toml")" = 'root 644' ] || fail 'owner of the job file'
workfort-sudo-approver check || fail 'check with a job'
id="$(as t-bot env SUDO_ASKPASS=x "$wrapper" --start-job t-job how=fast 2>/dev/null)"
out="$(as t-bot sudo -n "$wrapper" --wait "$id")" || true
[ "$out" = 'root 2 --how fast / clean' ] || fail "the job ran as root: $out"
expect 'invalid_input' job 'a;id'
expect 'invalid_input' job -x
expect 'not_allowed' as t-bot2 "$wrapper" --start-job t-job how=fast
expect 'no such request' as t-bot2 "$wrapper" --output "$id"
expect 'not_allowed' as t-ann "$wrapper" --start-job t-job how=fast
expect 'must run as root' as t-bot "$approver" job-off t-job
expect 'must run as root' as t-bot "$approver" install-job "$work/job.toml"
pass 'an agent installs a job with approval, and starts it without'

for path in tool conf .; do
  chown t-bot "$work/root/$path"
  expect 'unsafe_files' job fast
  chown root "$work/root/$path"
done
mv "$work/root/conf" "$work/bot/conf"
ln -s "$work/bot/conf" "$work/root/conf"
expect 'unsafe_files' job fast
rm "$work/root/conf"
mv "$work/bot/conf" "$work/root/conf"
pass "a job doesn't start when an agent can change its files"

code=0; id="$(job slow 2>/dev/null)"
as t-bot "$wrapper" --wait "$id" >/dev/null 2>&1 || code=$?
[ "$code" = 124 ] || fail "exit code of a job that took too long: $code"
! kill -0 "$(cat "$work/slow")" 2>/dev/null || fail 'what the job started still runs'
pass 'a job that takes too long is stopped with what it started'

sed -i 's/^timeout_seconds.*/timeout_seconds = 60/' "$work/job.toml"
as t-ann sudo -n "$approver" install-job "$work/job.toml" >/dev/null
held="$(job held 2>/dev/null)"
expect 'already_running' job fast
as t-ann sudo -n "$approver" job-off t-job >/dev/null
expect 'job_off' job fast
expect 'off, still running' as t-ann sudo -n "$approver" jobs
kill -9 "$service"; wait "$service" 2>/dev/null || true
: > "$work/log"
start
expect 'job_off' job fast
as t-ann sudo -n "$approver" job-on t-job >/dev/null
expect 'already_running' job fast
touch "$work/go"
expect 'unknown' as t-bot "$wrapper" --wait "$held"
id="$(job fast 2>/dev/null)"
as t-bot "$wrapper" --wait "$id" >/dev/null || fail 'the job after a restart'
expect 'how="held"' as t-ann sudo -n "$approver" runs t-job
expect "$id" as t-ann "$wrapper" --job-runs
as t-ann sudo -n "$approver" remove-job t-job >/dev/null
expect 'no such job' job fast
pass 'a job runs once at a time, also across a restart, and an admin switches it off'

# ---- A job that asks every time, with a preparation
cat > "$work/root/prepare" <<EOF
#!/usr/bin/env bash
echo "\$(id -un) in \$(id -Gn) plans \$1 \${SUDO_ASKPASS-clean}"
[ ! -r $state/lock ] || echo 'reads the state'
echo "plan for \$1" > "\$2"
[ "\$1" != big ] || head -c 1048577 /dev/zero
EOF
cat > "$work/root/apply" <<'EOF'
#!/usr/bin/env bash
echo "$(id -un) applies $(cat "$1")"
EOF
chmod 755 "$work/root/prepare" "$work/root/apply"
mkdir -p "$work/root/repo/src"
echo code > "$work/root/repo/src/main"
# On a machine whose sshd never ran, it can't say where its keys are.
if command -v sshd >/dev/null; then
  mkdir -p /run/sshd
  ssh-keygen -A >/dev/null
fi
cat > "$work/ask.toml" <<EOF
#!$approver install-job
name = "t-ask"
description = "A test"
executable = "$work/root/apply"
args = [{ saved_plan = true }]
accounts = ["t-bot"]
timeout_seconds = 20
folders = ["$work/root/repo"]
ask_every_time = true
[preparation]
account = "t-preview"
executable = "$work/root/prepare"
args = [{ input = "stack" }, { saved_plan = true }]
timeout_seconds = 20
[inputs.stack]
choices = ["ca", "big"]
EOF
install_ask() { as t-ann sudo -n "$approver" install-job "$1"; }
sed 's/"t-preview"/"t-bot2"/' "$work/ask.toml" > "$work/bad.toml"
expect 'it is the agent account t-bot2' install_ask "$work/bad.toml"
expect 'it is the agent account t-bot2' as t-bot "$wrapper" --script "$work/bad.toml"
echo 't-preview ALL=(root) NOPASSWD: /usr/bin/id' >> "$rules"
expect 'it has another sudo rule' install_ask "$work/ask.toml"
sed -i '$d' "$rules"
usermod -aG t-bot t-preview
expect 'it is in the group t-bot, like the agent account t-bot' install_ask "$work/ask.toml"
gpasswd -d t-preview t-bot >/dev/null
usermod -p '$6$salt$hash' t-preview
expect 'it has a password' install_ask "$work/ask.toml"
usermod -p '!' t-preview
usermod -d "$work/bot/home" t-preview
expect 'its home folder' install_ask "$work/ask.toml"
usermod -d "$work/preview" t-preview
install -d -o t-preview -m 700 "$work/preview"
chown t-bot "$work/root/repo/src/main"
expect "repo/src/main doesn't belong to root" install_ask "$work/ask.toml"
chown root "$work/root/repo/src/main"
expect 'The job t-ask is installed' install_ask "$work/ask.toml"
workfort-sudo-approver check || fail 'check with a job that asks'
ask() { as t-bot env SUDO_ASKPASS=x "$wrapper" "${@:2}" --start-job t-ask "stack=$1" 2>/dev/null; }

if command -v sshd >/dev/null; then
  keys="$(sshd -T -C user=t-preview | awk '$1 == "authorizedkeysfile" { print $2 }')"
  keys="${keys//%u/t-preview}"
  keys="${keys//%h/$work/preview}"
  [ "${keys#/}" != "$keys" ] || keys="$work/preview/$keys"
  [ ! -e "$keys" ] || fail "$keys exists already"
  mkdir -p "$(dirname "$keys")"
  echo 'ssh-ed25519 AAAA test' > "$keys"
  expect 'it has SSH keys in' workfort-sudo-approver check
  id="$(ask ca)"
  expect 'it has SSH keys in' as t-bot "$wrapper" --wait "$id"
  rm "$keys"
  pass 'a key for the account that prepares a job stops it'
else
  echo 'skipped: no sshd'
fi

id="$(ask big)"
expect 'split the change' as t-bot "$wrapper" --wait "$id"
# An admin always gets their key first, which also shows that they were connected.
seen="$(admin t-ann listen 1)"
grep -qF '"type":"device_key"' <<<"$seen" || fail "the admin was not connected: $seen"
! grep -qF '"type":"request"' <<<"$seen" || fail 'an admin was asked about a preview that is too long'
[ ! -e "$state/job-runs/$id/plan" ] || fail 'the plan of a failed preparation is still there'

id="$(ask ca)"
seen="$(admin t-ann listen 3)"
grep -qF 't-preview in t-preview plans ca clean' <<<"$seen" || fail "the preview: $seen"
plan_sha="$(printf 'plan for ca\n' | sha256sum | cut -d' ' -f1)"
grep -qF "Job: t-ask\\nDescription: A test\\nInput stack: ca\\nPreview made by the account: t-preview\\nSHA-256 of the saved plan: $plan_sha\\n" <<<"$seen" ||
  fail "what the service says about the job: $seen"
! grep -qF 'reads the state' <<<"$seen" || fail 'the preparation reads the state'
plan="$state/job-runs/$id/plan"
[ "$(stat -c '%U %a' "$plan")" = 'root 400' ] || fail 'owner of the saved plan'
expect 'Permission denied' as t-preview cat "$plan"
expect '"open"' as t-bot "$wrapper" --status "$id"
expect '"approved"' admin t-ann approve
[ "$(as t-bot "$wrapper" --wait "$id")" = 'root applies plan for ca' ] || fail 'the run used another plan'
[ ! -e "$plan" ] || fail 'the plan is still there after the run'
for event in job_requested job_preparation_started job_preparation_failed job_prepared; do
  grep -q "\"event\":\"$event\"" "$work/log" || fail "no $event in the log"
done

# More requests than one account may usually make.
echo 'max_requests_per_window = 100' >> "$config"
kill -9 "$service"; wait "$service" 2>/dev/null || true
: > "$work/log"
start
for change in 'echo new > "$1/src/main"' 'touch "$1/added"' 'rm "$1/added"' 'chown t-bot "$1/src/main"'; do
  id="$(ask ca)"
  for _ in $(seq 50); do
    ! as t-bot "$wrapper" --status "$id" | grep -q '"open"' || break
    sleep 0.1
  done
  bash -c "$change" - "$work/root/repo"
  expect '"approved"' admin t-ann approve
  expect "$work/root/repo" as t-bot "$wrapper" --wait "$id"
  [ ! -e "$state/job-runs/$id/plan" ] || fail 'the plan is still there after a change'
done
chown root "$work/root/repo/src/main"
pass 'a file changed, added, removed or given to an agent after the preview stops the run'

id="$(ask ca --notify-agent agt_test)"
expect '"notify_agent_id":"agt_test"' admin t-ann deny
expect 'denied by t-ann' as t-bot "$wrapper" --wait "$id"
[ ! -e "$state/job-runs/$id/plan" ] || fail 'the plan is still there after a denial'
pass "a job that asks every time shows what an unprivileged account prepared, and runs only that plan"
echo 'all root tests passed'
