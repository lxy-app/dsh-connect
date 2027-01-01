#!/bin/sh
set -eu
set +x

RUN_DIR=/run/dsh-sshd-fixture
mkdir -p "$RUN_DIR"
chmod 0700 "$RUN_DIR"
ssh-keygen -q -t ed25519 -N '' -f "$RUN_DIR/ssh_host_ed25519_key"
chmod 0600 "$RUN_DIR/ssh_host_ed25519_key"

if ! id dsh >/dev/null 2>&1; then
  adduser -D -h /home/dsh -s /bin/sh dsh
fi
if [ -n "${DSH_TEST_PASSWORD:-}" ]; then
  printf 'dsh:%s\n' "$DSH_TEST_PASSWORD" | chpasswd -c sha512 >/dev/null 2>&1
else
  passwd -l dsh >/dev/null 2>&1
fi
unset DSH_TEST_PASSWORD

mkdir -p /home/dsh/.ssh
chmod 0700 /home/dsh/.ssh
if [ -n "${DSH_TEST_AUTHORIZED_KEYS:-}" ]; then
  printf '%s\n' "$DSH_TEST_AUTHORIZED_KEYS" > /home/dsh/.ssh/authorized_keys
  unset DSH_TEST_AUTHORIZED_KEYS
elif [ -s /fixtures/authorized_keys ]; then
  cp /fixtures/authorized_keys /home/dsh/.ssh/authorized_keys
fi
if [ -f /home/dsh/.ssh/authorized_keys ]; then
  chown dsh:$(id -gn dsh) /home/dsh/.ssh/authorized_keys
  chmod 0600 /home/dsh/.ssh/authorized_keys
fi
chown -R dsh:$(id -gn dsh) /home/dsh/.ssh
chmod 0755 /home/dsh

rm -rf /etc/ssh/sshd_config.d/*
cat > /etc/ssh/sshd_config <<'EOF'
Port 22
ListenAddress 0.0.0.0
HostKey /run/dsh-sshd-fixture/ssh_host_ed25519_key
PidFile /run/dsh-sshd-fixture/sshd.pid
UsePAM yes
PermitRootLogin no
AllowUsers dsh
PubkeyAuthentication yes
PasswordAuthentication yes
PermitEmptyPasswords no
KbdInteractiveAuthentication yes
AllowTcpForwarding yes
PermitListen none
AllowAgentForwarding no
X11Forwarding no
AllowStreamLocalForwarding no
GatewayPorts no
PermitTunnel no
DisableForwarding no
StrictModes yes
AuthorizedKeysFile .ssh/authorized_keys
PermitTTY yes
PermitUserEnvironment no
PrintMotd no
MaxSessions 50
MaxStartups 100:30:200
LoginGraceTime 60
Subsystem sftp internal-sftp
EOF
printf 'PermitOpen %s\n' "${DSH_TEST_PERMIT_OPEN:-127.0.0.1:3080}" >> /etc/ssh/sshd_config

/usr/sbin/sshd -t
python3 -B /opt/fixture.py &
fixture_pid=$!
cleanup() {
  kill "$fixture_pid" 2>/dev/null || true
}
trap cleanup TERM INT EXIT

python3 -B -c 'import socket,time
for _ in range(50):
    try:
        with socket.create_connection(("127.0.0.1", 3080), timeout=0.1):
            break
    except OSError:
        time.sleep(0.1)
else:
    raise SystemExit("fixture_start_timeout")'

/usr/sbin/sshd -D -e &
sshd_pid=$!
wait "$sshd_pid"
