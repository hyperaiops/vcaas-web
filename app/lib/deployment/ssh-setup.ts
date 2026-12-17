import "server-only";

import { dokkuSetupCommand } from "./dokku-setup";

type HostEnrollment = { callbackUrl: string; token: string };

/** Build the server setup script for the selected SSH user and public key. */
export function sshSetupScript(sshUser: string, publicKey: string, enrollment?: HostEnrollment): string | null {
  const dokkuSetup = dokkuSetupCommand(publicKey);
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(sshUser) || !dokkuSetup) return null;
  let enrollmentStep = "";
  if (enrollment) {
    let callback: URL;
    try { callback = new URL(enrollment.callbackUrl); } catch { return null; }
    if (callback.protocol !== "https:" || callback.username || callback.password || callback.search || callback.hash ||
        !/^[A-Za-z0-9_.-]{1,512}$/.test(enrollment.token)) return null;
    const safeUrl = callback.href.replace(/'/g, "'\\''");
    enrollmentStep = `(
    set -eu
    host_keys=$(sudo /usr/sbin/sshd -T </dev/null | awk '$1 == "hostkey" { print $2 }')
    [ -n "$host_keys" ] || { printf '%s\\n' 'Cannot verify server identity.' >&2; exit 1; }
    fingerprints=''
    seen='|'
    count=0
    set -f
    for host_key in $host_keys; do
      if ! sudo test -r "$host_key"; then continue; fi
      fingerprint=$(sudo ssh-keygen -lf "$host_key" -E sha256 </dev/null | awk 'NR == 1 { print $2 }')
      case "$fingerprint" in SHA256:*) digest=\${fingerprint#SHA256:} ;; *) exit 1 ;; esac
      case "$digest" in *[!A-Za-z0-9+/]*|'') exit 1 ;; esac
      [ "\${#digest}" -eq 43 ] || exit 1
      case "$seen" in *"|$fingerprint|"*) continue ;; esac
      seen="$seen$fingerprint|"
      count=$((count + 1))
      [ "$count" -le 8 ] || exit 1
      if [ -n "$fingerprints" ]; then fingerprints="$fingerprints,"; fi
      fingerprints="$fingerprints\\"$fingerprint\\""
    done
    [ "$count" -gt 0 ] || exit 1
    header_file=$(mktemp)
    trap 'rm -f -- "$header_file"' EXIT
    printf '%s\\n' 'Authorization: Bearer ${enrollment.token}' > "$header_file"
    status=$(curl -fsS --proto '=https' -H "@$header_file" -H 'Content-Type: application/json' \\
      --data "{\\"fingerprints\\":[$fingerprints]}" -o /dev/null -w '%{http_code}' '${safeUrl}' </dev/null) || {
      printf '%s\\n' 'Cannot verify server identity. Generate a new setup command and retry.' >&2
      exit 1
    }
    [ "$status" = 204 ] || { printf '%s\\n' 'Cannot verify server identity. Generate a new setup command and retry.' >&2; exit 1; }
  )`;
  }

  return `(
  set -eu
  trap 'status=$?; if [ "$status" -ne 0 ]; then printf "%s\\n" "Setup failed; some steps may already be complete. Check the error before retrying." >&2; fi' EXIT
  if [ ! -r /etc/os-release ] || ! grep -qx 'ID=ubuntu' /etc/os-release ||
     ! grep -Eq '^VERSION_ID="?(22\\.04|24\\.04|26\\.04)"?$' /etc/os-release; then
    printf '%s\\n' 'Supported systems: Ubuntu 22.04, 24.04 or 26.04.' >&2
    exit 1
  fi
  case "$(uname -m)" in
    x86_64|aarch64) ;;
    *) printf '%s\\n' 'Supported architectures: x86_64 or aarch64.' >&2; exit 1 ;;
  esac
  current_user=$(id -un)
  if [ "$current_user" != '${sshUser}' ] && [ "$current_user" != root ]; then
    printf '%s\\n' 'Run this script as ${sshUser} or with sudo.' >&2
    exit 1
  fi
  if ! command -v sudo >/dev/null 2>&1 || ! sudo -v </dev/null; then
    printf '%s\\n' 'Setup needs sudo access in an interactive terminal.' >&2
    exit 1
  fi
  if ! command -v dokku >/dev/null 2>&1 &&
     { ! command -v wget >/dev/null 2>&1 || ! command -v bash >/dev/null 2>&1; }; then
    printf '%s\\n' 'Setup needs wget and bash to install Dokku.' >&2
    exit 1
  fi
  target_home=$(getent passwd '${sshUser}' | cut -d: -f6)
  case "$target_home" in
    /*) ;;
    *) printf '%s\\n' 'Cannot find the selected account home directory.' >&2; exit 1 ;;
  esac
  run_as_target() {
    if [ "$current_user" = '${sshUser}' ]; then "$@"; else sudo -u '${sshUser}' -- "$@"; fi
  }
  umask 077
  key='${publicKey}'
  ssh_dir="$target_home/.ssh"
  authorized_keys="$ssh_dir/authorized_keys"
  if [ -L "$ssh_dir" ] || [ -L "$authorized_keys" ]; then
    printf '%s\\n' 'Refusing to modify a symbolic link.' >&2
    exit 1
  fi
  run_as_target mkdir -p "$ssh_dir"
  run_as_target chmod 700 "$ssh_dir"
  run_as_target touch "$authorized_keys"
  run_as_target chmod 600 "$authorized_keys"
  if ! run_as_target grep -Fxq "$key" "$authorized_keys"; then
    if run_as_target grep -Fq '${publicKey.split(" ")[1]}' "$authorized_keys"; then
      printf '%s\\n' 'This SSH key already exists with different settings. Inspect it before continuing.' >&2
      exit 1
    fi
    printf '\\n%s\\n' "$key" | run_as_target tee -a "$authorized_keys" >/dev/null
  fi
  printf '%s\\n' 'SSH public key installed.'
  if ! sudo test -x /usr/sbin/sshd; then
    sudo env DEBIAN_FRONTEND=noninteractive apt-get update </dev/null
    sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y openssh-server </dev/null
  fi
  if ! sudo /usr/sbin/sshd -t </dev/null; then
    printf '%s\\n' 'SSH configuration is invalid. Setup stopped without changing it.' >&2
    exit 1
  fi
  if sudo systemctl is-active --quiet ssh.socket </dev/null ||
     { ! sudo systemctl is-active --quiet ssh.service </dev/null && sudo systemctl is-enabled --quiet ssh.socket </dev/null; }; then
    sudo systemctl enable --now ssh.socket </dev/null
  else
    sudo systemctl enable --now ssh.service </dev/null
  fi
  if ! sudo ss -H -ltnp 'sport = :22' </dev/null | grep -Eq 'sshd|systemd'; then
    printf '%s\\n' 'SSH is not listening on port 22. Check the existing server configuration.' >&2
    exit 1
  fi
  if command -v ufw >/dev/null 2>&1; then
    ufw_status=$(sudo env LC_ALL=C ufw status </dev/null) || {
      printf '%s\\n' 'Unable to inspect the firewall.' >&2
      exit 1
    }
    case "$ufw_status" in
      *'Status: active'*) sudo ufw allow 22/tcp </dev/null ;;
      *'Status: inactive'*) ;;
      *) printf '%s\\n' 'Unable to determine firewall status.' >&2; exit 1 ;;
    esac
  fi
  printf '%s\\n' 'SSH is listening on port 22.'
  ${enrollmentStep}
  ${dokkuSetup}
)`;
}
