import "server-only";

import { createHash } from "node:crypto";

/** Build a command to install Dokku and authorize the same key used for SSH. */
export function dokkuSetupCommand(publicKey: string): string | null {
  if (!/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/.test(publicKey)) return null;
  const fingerprint = `SHA256:${createHash("sha256").update(Buffer.from(publicKey.split(" ")[1], "base64")).digest("base64").replace(/=+$/, "")}`;

  return `(
  set -eu
  if ! command -v dokku >/dev/null 2>&1; then
    tmp_dir=$(mktemp -d)
    trap 'rm -rf "$tmp_dir"' EXIT
    cd "$tmp_dir"
    wget -NP . https://dokku.com/bootstrap.sh
    sudo DOKKU_TAG=v0.38.34 bash bootstrap.sh </dev/null
  else
    printf '%s\\n' 'Dokku is already installed; skipping installation.'
  fi
  if ! dokku version </dev/null; then
    printf '%s\\n' 'Dokku installation could not be verified.' >&2
    exit 1
  fi
  if ! printf '%s\\n' '${publicKey}' | sudo dokku ssh-keys:add admin >/dev/null 2>&1; then
    existing_keys=$(sudo dokku ssh-keys:list admin </dev/null) || {
      printf '%s\\n' 'Could not verify the deployment key.' >&2
      exit 1
    }
    if ! printf '%s\\n' "$existing_keys" | awk -v expected='${fingerprint}' '$1 == expected { found = 1 } END { exit !found }'; then
      printf '%s\\n' 'Could not authorize the deployment key. Check existing keys and permissions before retrying.' >&2
      exit 1
    fi
  fi
  if ! run_as_target docker info </dev/null >/dev/null; then
    printf '%s\\n' 'Docker is unavailable to this SSH user. Check Docker access, then check server status again.' >&2
    exit 1
  fi
  printf '%s\\n' 'Dokku and Docker responded, and the admin key was added. Check server status again in Server settings.'
)`;
}
