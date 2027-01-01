#!/usr/bin/env bash
# Hardened agent runner (runner/install-runner.sh --user / --check / --print-env): a dedicated no-shell, no-sudo system user, GitHub App tokens minted per
# call (no gh login on the host), a system unit. Reached through runner/install-runner.sh; the
# guide is docs/runner-setup.md.
#
#   sudo runner/install-runner.sh --user <runner-user> --auth app --repo <owner>/<control-repo> \
#     --name <runner-name> --app-id <id> --app-key <key.pem> [--oauth-token-file <file>] \
#     [--secrets-env <file>] [--token-file <file>|-] [--admin-user <name> [--sudoers]] \
#     [--serve "<owner>/<repo>,..."] [--labels claude-agent] [--path-prepend "DIR:DIR"] \
#     [--agent-cli claude[,grok]] [--home DIR] [--prefix DIR] [--version X.Y.Z] [--no-register]
#   sudo runner/install-runner.sh --check [--name <runner-name>]     read-only; all runners if no --name
#   runner/install-runner.sh --user <u> --auth app --name <n> --print-env   the job env file, no changes
#
# Rerunnable: a rerun with the same arguments changes nothing and says "0 changes".
#   --auth broker  instead of --auth app: no App key on this host. Jobs get their tokens from the token
#                  broker on the control host (docs/token-broker.md). On a rerun it removes the key an
#                  earlier --auth app install left.
#   --app-key, --oauth-token-file, --secrets-env  files copied in (mode 0600); their values are never
#                  printed. Leave them off on a rerun to keep what is installed.
#   --token-file   the runner registration token, from a file or `-` for stdin. Without it, the
#                  invoking admin's gh login is used if there is one. Not needed once registered.
#   --admin-user   your own login (default: $SUDO_USER). --check proves jobs can't read its home;
#                  --sudoers lets it `systemctl start|stop` this runner's unit without a password.
#   --serve        the repos jobs work on (default: --repo). Jobs get App tokens for these repos
#                  only (AIQ_ALLOWED_REPOS in the job env, plus the job's target repo); --repo, if
#                  not served, is allowed read-only. --check runs `git ls-remote` on each.
#   --no-register  lay everything out but don't download, register or start the runner (CI).
#   --git-base, --api-base  stand-ins for https://github.com and https://api.github.com (tests).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONF_DIR=/etc/ai-queue
STALE_B64="$(printf %s 'x-access-token:stale-checkout-token' | base64 -w0)"

RUSER="" AUTH="" REPO="" NAME="" LABELS="claude-agent" RHOME="" PREFIX="/opt/ai-queue"
APP_ID="" APP_KEY="" INSTALLATION_ID="" OAUTH_FILE="" SECRETS_FILE="" TOKEN_FILE="" ADMIN="${SUDO_USER:-}"
SUDOERS=0 SERVE="" PATH_PREPEND="" AGENT_CLIS="claude" GIT_BASE="https://github.com"
API_BASE="https://api.github.com" VERSION="" REGISTER=1 MODE=install
while [[ $# -gt 0 ]]; do
  case "$1" in
    --user) RUSER="$2"; shift 2 ;;
    --auth) AUTH="$2"; shift 2 ;;
    --repo) REPO="$2"; shift 2 ;;
    --name) NAME="$2"; shift 2 ;;
    --labels) LABELS="$2"; shift 2 ;;
    --home) RHOME="$2"; shift 2 ;;
    --prefix) PREFIX="$2"; shift 2 ;;
    --app-id) APP_ID="$2"; shift 2 ;;
    --app-key) APP_KEY="$2"; shift 2 ;;
    --installation-id) INSTALLATION_ID="$2"; shift 2 ;;
    --oauth-token-file) OAUTH_FILE="$2"; shift 2 ;;
    --secrets-env) SECRETS_FILE="$2"; shift 2 ;;
    --token-file) TOKEN_FILE="$2"; shift 2 ;;
    --admin-user) ADMIN="$2"; shift 2 ;;
    --sudoers) SUDOERS=1; shift ;;
    --serve) SERVE="$2"; shift 2 ;;
    --path-prepend) PATH_PREPEND="$2"; shift 2 ;;
    --agent-cli) AGENT_CLIS="$2"; shift 2 ;;
    --git-base) GIT_BASE="${2%/}"; shift 2 ;;
    --api-base) API_BASE="${2%/}"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --no-register) REGISTER=0; shift ;;
    --check) MODE=check; shift ;;
    --print-env) MODE=print-env; shift ;;
    -h|--help) sed -n '2,32p' "$0"; exit 0 ;;
    *) echo "install-runner: unknown argument $1" >&2; exit 2 ;;
  esac
done

die() { echo "install-runner: $*" >&2; exit 2; }
NAME_RE='^[A-Za-z0-9_.-]+$'
REPO_RE='^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'

# ---------------------------------------------------------------------------------------------
# --check: read-only. Each runner installed in this mode has /etc/ai-queue/runner-<name>.conf.
# ---------------------------------------------------------------------------------------------
# ok/bad always succeed, so `test && ok || bad` is a safe if/else here; C_* come from the conf file.
# shellcheck disable=SC2015,SC2153
check_one() {
  local conf="$1" fails=0
  # shellcheck disable=SC1090  # written by this script, root-owned
  source "$conf"
  local auth="${C_AUTH:-app}"
  local unit="aiq-runner-$C_NAME.service" envf="$CONF_DIR/runner-$C_NAME.env" sec="$CONF_DIR/runner-$C_NAME.secrets.env"
  echo "install-runner --check: $C_NAME (user $C_USER)"
  ok() { echo "  ok    $*"; }
  bad() { echo "  FAIL  $*"; fails=1; }

  [[ -f "/etc/systemd/system/$unit" ]] && ok "unit $unit installed" || bad "unit $unit missing"
  [[ "$(systemctl show -p User --value "$unit" 2>/dev/null)" == "$C_USER" ]] && ok "unit runs as $C_USER" || bad "unit does not run as $C_USER"
  [[ "$(systemctl show -p NoNewPrivileges --value "$unit" 2>/dev/null)" == yes ]] && ok "NoNewPrivileges=yes" || bad "NoNewPrivileges is not set"
  [[ "$(systemctl show -p ProtectHome --value "$unit" 2>/dev/null)" == tmpfs ]] && ok "ProtectHome=tmpfs (other users' homes hidden)" || bad "ProtectHome is not tmpfs"

  local shell; shell="$(getent passwd "$C_USER" | cut -d: -f7)"
  [[ "$shell" == */nologin || "$shell" == */false ]] && ok "$C_USER has no login shell" || bad "$C_USER has login shell $shell"
  local g bad_group=""
  for g in $(id -nG "$C_USER" 2>/dev/null); do case "$g" in sudo|admin|wheel|root) bad_group="$g" ;; esac; done
  [[ -z "$bad_group" ]] && ok "$C_USER is in no admin group" || bad "$C_USER is in group $bad_group"
  if command -v sudo >/dev/null; then
    sudo -n -l -U "$C_USER" 2>&1 | grep -qi "not allowed" && ok "sudoers grants $C_USER nothing" || bad "sudoers grants $C_USER something"
  fi
  [[ "$(stat -c '%a %U' "$C_HOME")" == "700 $C_USER" ]] && ok "home is 0700 $C_USER" || bad "home $C_HOME is not 0700 $C_USER"
  if [[ "$auth" == broker ]]; then
    [[ ! -e "$C_HOME/app/private-key.pem" ]] && ok "no App key on this host" || bad "an App key is on this host ($C_HOME/app)"
  else
    [[ "$(stat -c '%a %U' "$C_HOME/app/private-key.pem" 2>/dev/null)" == "600 $C_USER" ]] && ok "App key is 0600" || bad "App key missing or not 0600 $C_USER"
  fi
  if [[ -e "$sec" ]]; then
    [[ "$(stat -c '%a %U' "$sec")" == "600 root" ]] && ok "secrets env is 0600 root" || bad "secrets env is not 0600 root"
  fi
  if [[ "$auth" == broker ]]; then
    grep -q '^AIQ_APP_DIR=' "$envf" 2>/dev/null && bad "job env sets AIQ_APP_DIR" || ok "job env names no App key"
  elif grep -q '^AIQ_APP_DIR=/' "$envf" 2>/dev/null; then ok "job env sets AIQ_APP_DIR"; else bad "job env lacks AIQ_APP_DIR (checkout's temp HOME breaks the helper)"; fi
  if grep -q '^AIQ_ALLOWED_REPOS=[A-Za-z0-9]' "$envf" 2>/dev/null; then ok "job env sets AIQ_ALLOWED_REPOS ($(sed -n 's/^AIQ_ALLOWED_REPOS=//p' "$envf"))"
  else bad "job env lacks AIQ_ALLOWED_REPOS (the helper mints no tokens without it)"; fi
  if grep -Eq '^AIQ_(ALLOW_WORKFLOWS_PERMISSION|ALLOW_INSTALLATION_WIDE)=1' "$envf" "$sec" 2>/dev/null; then
    echo "  info  job env opts in to workflows or installation-wide tokens"
  fi
  # The extraheader reset must come after the helper entries in the GIT_CONFIG_* list.
  local helper_i extra_i
  helper_i="$(sed -n 's/^GIT_CONFIG_KEY_\([0-9]*\)=credential\..*\.helper$/\1/p' "$envf" 2>/dev/null | tail -1)"
  extra_i="$(sed -n 's/^GIT_CONFIG_KEY_\([0-9]*\)=http\..*\/\.extraheader$/\1/p' "$envf" 2>/dev/null | tail -1)"
  if [[ -n "$helper_i" && -n "$extra_i" && "$extra_i" -gt "$helper_i" ]] && grep -q "^GIT_CONFIG_VALUE_${extra_i}=\$" "$envf"; then
    ok "job env clears the job token's extraheader after the helper entries"
  else
    bad "job env lacks the empty extraheader entry after the helper entries (jobs over 1 hour fail)"
  fi

  # The rest runs inside the unit's own sandbox and env: what a job sees.
  local admin_home=""
  [[ -n "$C_ADMIN" ]] && admin_home="$(getent passwd "$C_ADMIN" | cut -d: -f6)"
  local script
  script="$(cat <<EOF
fails=0
ok() { echo "  ok    \$*"; }
bad() { echo "  FAIL  \$*"; fails=1; }
[[ "\$(id -un)" == $(printf %q "$C_USER") ]] && ok "job runs as \$(id -un)" || bad "job runs as \$(id -un)"
if sudo -n true >/dev/null 2>&1; then bad "job can sudo"; else ok "job can't sudo"; fi
if [[ -e $(printf %q "$sec") ]]; then
  if [[ -r $(printf %q "$sec") ]]; then bad "job can read the secrets env file"; else ok "job can't read the secrets env file"; fi
fi
if [[ "\$(command -v gh)" == $(printf %q "$C_PREFIX/job-bin/gh") ]]; then ok "gh is the AI-Queue wrapper"; else bad "gh on the job PATH is not the wrapper"; fi
# A gh login is a hosts.yml (no keyring for a no-shell system user) or a token in the job env.
if [[ -e "\$HOME/.config/gh/hosts.yml" || -e "\${XDG_CONFIG_HOME:-/nonexistent}/gh/hosts.yml" || -e "\${GH_CONFIG_DIR:-/nonexistent}/hosts.yml" || -n "\${GH_TOKEN:-}\${GITHUB_TOKEN:-}" ]]; then
  bad "$C_USER has a gh login"
else ok "$C_USER has no gh login"; fi
if [[ -n $(printf %q "$admin_home") ]]; then
  if ls -A $(printf %q "$admin_home") >/dev/null 2>&1; then bad "job can read the admin's home"; else ok "job can't read the admin's home ($C_ADMIN)"; fi
fi
for c in node ${C_AGENT_CLIS//,/ }; do
  p="\$(command -v "\$c" 2>/dev/null)" && ok "\$c resolves on the job PATH (\$p)" || bad "\$c is not on the job PATH"
done
if [[ $(printf %q "$auth") == broker ]]; then
  if out="\$("\$AIQ_CREDENTIAL_HELPER" token $(printf %q "${C_SERVE%%,*}") 2>&1 >/dev/null)"; then bad "the helper gave a token without a job's ticket"
  else ok "the helper gives no token without a job's ticket"; fi
  exit \$fails
fi
if out="\$("\$AIQ_CREDENTIAL_HELPER" token aiq-check/not-on-the-allowlist 2>&1 >/dev/null)"; then
  bad "the helper minted a token for a repo not on AIQ_ALLOWED_REPOS"
elif [[ "\$out" == *"not in AIQ_ALLOWED_REPOS"* ]]; then ok "the helper refuses a repo not on AIQ_ALLOWED_REPOS"
else bad "the helper failed for another reason: \$out"; fi
first=$(printf %q "${C_SERVE%%,*}")
if [[ "\${AIQ_ALLOW_WORKFLOWS_PERMISSION:-}" == 1 ]]; then
  echo "  info  AIQ_ALLOW_WORKFLOWS_PERMISSION=1: tokens may carry workflows"
elif out="\$(AIQ_GH_TOKEN_PERMISSIONS=workflows=write "\$AIQ_CREDENTIAL_HELPER" token "\$first" 2>&1 >/dev/null)"; then
  bad "the helper minted a token with the workflows permission"
elif [[ "\$out" == *"workflows permission"* ]]; then ok "the helper refuses the workflows permission"
else bad "the helper failed for another reason: \$out"; fi
stale=$(printf %q "AUTHORIZATION: basic $STALE_B64")
for repo in ${C_SERVE//,/ }; do
  t="\$(mktemp -d)"
  if HOME="\$t" git init -q "\$t/r" && HOME="\$t" git -C "\$t/r" config $(printf %q "http.$C_GIT_BASE/.extraheader") "\$stale" &&
     HOME="\$t" git -C "\$t/r" ls-remote $(printf %q "$C_GIT_BASE")/"\$repo".git HEAD >/dev/null 2>"\$t/err"; then
    ok "git ls-remote \$repo through the App (temp HOME, stale extraheader planted)"
  else
    bad "git ls-remote \$repo failed: \$(tail -2 "\$t/err" | tr '\n' ' ')"
  fi
  rm -rf "\$t"
done
exit \$fails
EOF
)"
  if ! systemd-run --quiet --pipe --wait --collect --service-type=exec \
      -p User="$C_USER" -p Group="$C_USER" -p NoNewPrivileges=yes -p ProtectHome=tmpfs \
      -p BindPaths="$C_HOME" -p EnvironmentFile="$envf" -p WorkingDirectory="$C_HOME" \
      /bin/bash -c "$script" </dev/null; then
    fails=1
  fi

  if [[ -e "$C_DIR/.runner" ]]; then
    systemctl is-active --quiet "$unit" && ok "runner registered and $unit active" || bad "runner registered but $unit is not active"
  else
    echo "  info  runner not registered (--no-register)"
  fi
  [[ $fails == 0 ]] && echo "install-runner --check: $C_NAME PASS" || echo "install-runner --check: $C_NAME FAIL"
  return $fails
}

if [[ "$MODE" == check ]]; then
  [[ $EUID == 0 ]] || die "--check needs root (sudo): it inspects another user's files and sudoers"
  shopt -s nullglob
  if [[ -n "$NAME" ]]; then confs=("$CONF_DIR/runner-$NAME.conf"); else confs=("$CONF_DIR"/runner-*.conf); fi
  [[ ${#confs[@]} -gt 0 ]] || die "no hardened runner installed ($CONF_DIR/runner-*.conf)"
  rc=0
  for c in "${confs[@]}"; do
    [[ -f "$c" ]] || die "no hardened runner named ${NAME} ($c missing)"
    ( check_one "$c" ) || rc=1
  done
  exit $rc
fi

# ---------------------------------------------------------------------------------------------
# Install / print-env
# ---------------------------------------------------------------------------------------------
[[ "$AUTH" == app || "$AUTH" == broker ]] || die "--user needs --auth app or --auth broker"
[[ "$RUSER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "--user: a system user name (lowercase letters, digits, _ -)"
[[ "$NAME" =~ $NAME_RE ]] || die "--name required (letters, digits, . _ -)"
[[ "$LABELS" =~ ^[A-Za-z0-9_.,-]+$ ]] || die "bad --labels"
[[ "$AGENT_CLIS" =~ ^[A-Za-z0-9_.,-]+$ ]] || die "bad --agent-cli"
[[ "$GIT_BASE" =~ ^https?://[A-Za-z0-9.:-]+$ ]] || die "--git-base: scheme://host[:port]"
[[ "$API_BASE" =~ ^https?://[A-Za-z0-9.:/-]+$ ]] || die "bad --api-base"
[[ "$PREFIX" == /* && "$PREFIX" != *[[:space:]]* ]] || die "--prefix must be an absolute path"
[[ -z "$PATH_PREPEND" || "$PATH_PREPEND" =~ ^[A-Za-z0-9_./:@+-]+$ ]] || die "bad --path-prepend"
RHOME="${RHOME:-/var/lib/$RUSER}"
[[ "$RHOME" == /* && "$RHOME" != *[[:space:]]* ]] || die "--home must be an absolute path"
DIR="$RHOME/runners/$NAME"
WORK="$DIR/_work"
CACHE="$RHOME/cache"
APPDIR="$RHOME/app"
UNIT="aiq-runner-$NAME.service"
ENVF="$CONF_DIR/runner-$NAME.env"
SECF="$CONF_DIR/runner-$NAME.secrets.env"
CONFF="$CONF_DIR/runner-$NAME.conf"
HELPER="$PREFIX/bin/aiq-git-credential-app"
GIT_HOST="${GIT_BASE#*://}"
BASE_PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
JOB_PATH="$PREFIX/job-bin${PATH_PREPEND:+:$PATH_PREPEND}:$BASE_PATH"
[[ -z "$REPO" || "$REPO" =~ $REPO_RE ]] || die "--repo OWNER/REPO"
SERVE="${SERVE:-$REPO}"
for r in ${SERVE//,/ }; do [[ "$r" =~ $REPO_RE ]] || die "bad --serve entry $r"; done
# The repos a job may mint tokens for: every served repo; the control repo read-only if not served.
ALLOWED="${SERVE//,/ }"
ALLOWED="${ALLOWED## }"
if [[ -n "$REPO" && ",${SERVE,,}," != *",${REPO,,},"* ]]; then ALLOWED="${ALLOWED:+$ALLOWED }$REPO:read"; fi
ALLOWED="${ALLOWED// /,}"

job_env() {
  cat <<EOF
# AI-Queue hardened runner $NAME: job environment (runner/install-runner.sh). Not secret.
PATH=$JOB_PATH
AIQ_CACHE_DIR=$CACHE
$(if [[ "$AUTH" == app ]]; then
  echo "# The credential helper reads the App config from here, never from \$HOME (checkout uses a temp HOME)."
  echo "AIQ_APP_DIR=$APPDIR"
else
  echo "# No App key here: a job brings AIQ_BROKER_URL and AIQ_BROKER_TICKET (docs/token-broker.md)."
fi)
AIQ_GIT_HOST=$GIT_HOST
AIQ_GITHUB_API=$API_BASE
AIQ_CREDENTIAL_HELPER=$HELPER
# The only repos the helper mints tokens for (plus the job's AIQ_TARGET_REPO / TARGET_REPO). Tokens
# carry only the permissions the helper names (never workflows), and an over-grant is refused.
AIQ_ALLOWED_REPOS=$ALLOWED
GIT_TERMINAL_PROMPT=0
# git: App tokens per call for $GIT_BASE (the empty helper first drops any other helper). The
# empty extraheader, after the helper entries, stops git sending the job token actions/checkout
# saved, which expires after one hour.
GIT_CONFIG_COUNT=4
GIT_CONFIG_KEY_0=credential.$GIT_BASE.helper
GIT_CONFIG_VALUE_0=
GIT_CONFIG_KEY_1=credential.$GIT_BASE.helper
GIT_CONFIG_VALUE_1=$HELPER
GIT_CONFIG_KEY_2=credential.$GIT_BASE.useHttpPath
GIT_CONFIG_VALUE_2=true
GIT_CONFIG_KEY_3=http.$GIT_BASE/.extraheader
GIT_CONFIG_VALUE_3=
EOF
}

if [[ "$MODE" == print-env ]]; then job_env; exit 0; fi

[[ $EUID == 0 ]] || die "run with sudo: this mode creates a system user and a system unit"
[[ "$REPO" =~ $REPO_RE ]] || die "--repo OWNER/REPO required (your private control repo)"
[[ "$AUTH" == broker || "$APP_ID" =~ ^[0-9]+$ ]] || die "--app-id required (the GitHub App's numeric id)"
[[ -z "$INSTALLATION_ID" || "$INSTALLATION_ID" =~ ^[0-9]+$ ]] || die "bad --installation-id"
[[ -z "$ADMIN" || "$ADMIN" =~ ^[a-z_][a-z0-9_.-]{0,31}$ ]] || die "bad --admin-user"
[[ -z "$ADMIN" ]] || getent passwd "$ADMIN" >/dev/null || die "--admin-user $ADMIN does not exist"
[[ "$ADMIN" != "$RUSER" ]] || die "--admin-user must not be the runner user"
[[ $SUDOERS == 0 || -n "$ADMIN" ]] || die "--sudoers needs --admin-user"
for f in "$APP_KEY" "$OAUTH_FILE" "$SECRETS_FILE"; do
  [[ -z "$f" || -f "$f" ]] || die "no such file: $f"
done
[[ "$AUTH" == app || -z "$APP_KEY" ]] || die "--auth broker takes no --app-key: the key stays on the control host"
[[ "$AUTH" == broker || -n "$APP_KEY" || -f "$APPDIR/private-key.pem" ]] || die "--app-key required on the first install"
NODE="$(PATH="$JOB_PATH" command -v node)" || die "node is not on the job PATH; add its directory to --path-prepend"
command -v systemctl >/dev/null || die "systemd is required"

CHANGES=0
UNIT_DIRTY=0
changed() { echo "  changed: $*"; CHANGES=$((CHANGES + 1)); }

# put_file SRC DEST MODE OWNER [secret]: install SRC at DEST only when content, mode or owner differ.
put_file() {
  local src="$1" dest="$2" mode="$3" owner="$4" what="${5:-$2}"
  if [[ ! -f "$dest" ]] || ! cmp -s "$src" "$dest"; then
    install -m "$mode" -o "$owner" -g "$owner" "$src" "$dest"
    changed "$what"
    return 0
  fi
  if [[ "$(stat -c '%a %U %G' "$dest")" != "${mode#0} $owner $owner" ]]; then
    chmod "$mode" "$dest"; chown "$owner:$owner" "$dest"
    changed "$what (mode/owner)"
  fi
  return 0
}
# put_text DEST MODE OWNER: same, from stdin.
put_text() {
  local tmp; tmp="$(mktemp)"
  cat > "$tmp"
  local before=$CHANGES
  put_file "$tmp" "$@"
  rm -f "$tmp"
  [[ $CHANGES == "$before" ]] && return 1 || return 0
}
ensure_dir() {
  local d="$1" mode="$2" owner="$3"
  if [[ ! -d "$d" ]]; then
    install -d -m "$mode" -o "$owner" -g "$owner" "$d"; changed "$d"
  elif [[ "$(stat -c '%a %U %G' "$d")" != "${mode#0} $owner $owner" ]]; then
    chmod "$mode" "$d"; chown "$owner:$owner" "$d"; changed "$d (mode/owner)"
  fi
}

echo "install-runner (hardened): $NAME -> $REPO as user $RUSER, labels [$LABELS], home $RHOME"

# 1. The runner user: system account, no shell, no sudo, home 0700.
NOLOGIN="$(command -v nologin || echo /usr/sbin/nologin)"
if ! getent passwd "$RUSER" >/dev/null; then
  useradd --system --user-group --home-dir "$RHOME" --no-create-home --shell "$NOLOGIN" "$RUSER"
  changed "user $RUSER"
fi
for g in $(id -nG "$RUSER"); do
  case "$g" in sudo|admin|wheel|root) die "$RUSER is in group $g; use a dedicated user with no admin rights" ;; esac
done
[[ "$(getent passwd "$RUSER" | cut -d: -f6)" == "$RHOME" ]] || die "$RUSER exists with another home; pass --home $(getent passwd "$RUSER" | cut -d: -f6)"
cur_shell="$(getent passwd "$RUSER" | cut -d: -f7)"
if [[ "$cur_shell" != */nologin && "$cur_shell" != */false ]]; then
  usermod -s "$NOLOGIN" "$RUSER"; changed "$RUSER shell -> nologin"
fi
ensure_dir "$RHOME" 0700 "$RUSER"
ensure_dir "$RHOME/runners" 0700 "$RUSER"
ensure_dir "$DIR" 0750 "$RUSER"
ensure_dir "$WORK" 0750 "$RUSER"
ensure_dir "$CACHE" 0750 "$RUSER"

# 2. The App config the helper reads (AIQ_APP_DIR). The key is copied, never printed.
if [[ "$AUTH" == broker ]]; then
  if [[ -e "$APPDIR/private-key.pem" ]]; then rm -f "$APPDIR/private-key.pem"; changed "App private key removed"; fi
else
ensure_dir "$APPDIR" 0700 "$RUSER"
put_text "$APPDIR/app-id" 0600 "$RUSER" < <(printf '%s\n' "$APP_ID") || true
[[ -z "$APP_KEY" ]] || put_file "$APP_KEY" "$APPDIR/private-key.pem" 0600 "$RUSER" "App private key"
if [[ -n "$INSTALLATION_ID" ]]; then put_text "$APPDIR/installation-id" 0600 "$RUSER" < <(printf '%s\n' "$INSTALLATION_ID") || true; fi
fi

# 3. Shared code: the credential helper and the gh wrapper (root-owned, read-only to jobs).
for d in "$PREFIX" "$PREFIX/bin" "$PREFIX/libexec" "$PREFIX/job-bin"; do ensure_dir "$d" 0755 root; done
put_file "$HERE/git-credential-app.mjs" "$PREFIX/libexec/git-credential-app.mjs" 0644 root
put_text "$HELPER" 0755 root < <(printf '#!/bin/sh\n# AI-Queue GitHub App credential helper (runner/install-runner.sh).\nexec %s %s "$@"\n' \
  "$NODE" "$PREFIX/libexec/git-credential-app.mjs") || true
put_file "$HERE/gh-wrapper.sh" "$PREFIX/job-bin/gh" 0755 root

# 4. Env files: the job env (not secret) and the secrets env (root 0600, read by systemd only).
ensure_dir "$CONF_DIR" 0755 root
if put_text "$ENVF" 0644 root < <(job_env); then UNIT_DIRTY=1; fi
if [[ -n "$OAUTH_FILE" || -n "$SECRETS_FILE" ]]; then
  sec_tmp="$(mktemp)"; chmod 600 "$sec_tmp"
  {
    echo "# AI-Queue hardened runner $NAME: secrets for jobs (root 0600; systemd reads it)."
    if [[ -n "$OAUTH_FILE" ]]; then
      oauth="$(tr -d '\r\n' < "$OAUTH_FILE")"
      [[ -n "$oauth" ]] || die "--oauth-token-file is empty"
      printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' "$oauth"
      unset oauth
    fi
    if [[ -n "$SECRETS_FILE" ]]; then
      grep -E '^[A-Za-z_][A-Za-z0-9_]*=' "$SECRETS_FILE" || true
    fi
  } > "$sec_tmp"
  before=$CHANGES
  put_file "$sec_tmp" "$SECF" 0600 root "secrets env (values not shown)"
  rm -f "$sec_tmp"
  [[ $CHANGES == "$before" ]] || UNIT_DIRTY=1
fi
put_text "$CONFF" 0644 root < <(
  printf 'C_NAME=%q\nC_USER=%q\nC_HOME=%q\nC_DIR=%q\nC_PREFIX=%q\n' "$NAME" "$RUSER" "$RHOME" "$DIR" "$PREFIX"
  printf 'C_AUTH=%q\n' "$AUTH"
  printf 'C_ADMIN=%q\nC_SERVE=%q\nC_GIT_BASE=%q\nC_AGENT_CLIS=%q\nC_REPO=%q\n' "$ADMIN" "$SERVE" "$GIT_BASE" "$AGENT_CLIS" "$REPO"
) || true

# Jobs inherit the listener's env; .path is kept in step for runner versions that read it.
put_text "$DIR/.path" 0644 "$RUSER" < <(printf '%s\n' "$JOB_PATH") || true

# 5. The system unit.
if put_text "/etc/systemd/system/$UNIT" 0644 root <<EOF
# AI-Queue agent runner $NAME for $REPO: labels [$LABELS] only. Hardened mode (runner/install-runner.sh,
# docs/runner-setup.md): runs as $RUSER, no new privileges, other users' homes hidden.
[Unit]
Description=AI-Queue agent runner ($NAME, hardened)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RUSER
Group=$RUSER
WorkingDirectory=$DIR
ExecStart=$DIR/run.sh
EnvironmentFile=$ENVF
EnvironmentFile=-$SECF
NoNewPrivileges=yes
ProtectHome=tmpfs
BindPaths=$RHOME
Restart=always
RestartSec=10
# control-group: stopping the unit stops the listener AND the job it runs.
KillMode=control-group
TimeoutStopSec=2min

[Install]
WantedBy=multi-user.target
EOF
then
  UNIT_DIRTY=1
  systemctl daemon-reload
fi

# 6. Optional: the admin may start/stop this unit (pause windows) without a password.
if [[ $SUDOERS == 1 ]]; then
  sctl="$(command -v systemctl)"
  sfile="/etc/sudoers.d/aiq-runner-${NAME//./_}"
  s_tmp="$(mktemp)"
  printf '# AI-Queue: %s may start/stop runner %s (runner/install-runner.sh --sudoers).\n%s ALL=(root) NOPASSWD: %s start %s, %s stop %s\n' \
    "$ADMIN" "$NAME" "$ADMIN" "$sctl" "$UNIT" "$sctl" "$UNIT" > "$s_tmp"
  visudo -cqf "$s_tmp" >/dev/null || die "generated sudoers entry failed visudo"
  put_file "$s_tmp" "$sfile" 0440 root
  rm -f "$s_tmp"
fi

# 7. Register and start (skipped with --no-register).
if [[ $REGISTER == 1 ]]; then
  # Unauthenticated: a public repo answers 200 with "private": false; a private one 404.
  vis_tmp="$(mktemp)"
  vis_code="$(curl -sS -o "$vis_tmp" -w '%{http_code}' "https://api.github.com/repos/$REPO" || true)"
  if [[ "$vis_code" == 200 ]] && grep -q '"private": *false' "$vis_tmp"; then
    rm -f "$vis_tmp"
    die "$REPO is public. Self-hosted agent runners must only serve private repos."
  fi
  rm -f "$vis_tmp"
  case "$(uname -m)" in x86_64) ARCH=x64 ;; aarch64|arm64) ARCH=arm64 ;; *) die "unsupported arch" ;; esac
  if [[ ! -x "$DIR/config.sh" ]]; then
    if [[ -z "$VERSION" ]]; then
      VERSION="$(curl -fsSL https://api.github.com/repos/actions/runner/releases/latest | sed -n 's/.*"tag_name": *"v\{0,1\}\([^"]*\)".*/\1/p' | head -1)"
    fi
    [[ "$VERSION" =~ ^[0-9.]+$ ]] || die "can't tell the runner version; pass --version"
    tgz="actions-runner-linux-$ARCH-$VERSION.tar.gz"
    curl -fsSL -o "$DIR/$tgz" "https://github.com/actions/runner/releases/download/v$VERSION/$tgz"
    tar xzf "$DIR/$tgz" -C "$DIR" && rm -f "$DIR/$tgz"
    chown -R "$RUSER:$RUSER" "$DIR"
    changed "runner $VERSION unpacked"
  fi
  if [[ ! -e "$DIR/.runner" ]]; then
    TOKEN=""
    if [[ "$TOKEN_FILE" == - ]]; then IFS= read -r TOKEN || true
    elif [[ -n "$TOKEN_FILE" ]]; then TOKEN="$(head -n1 "$TOKEN_FILE")"
    elif [[ -n "${SUDO_USER:-}" ]] && runuser -u "$SUDO_USER" -- gh auth status >/dev/null 2>&1; then
      TOKEN="$(runuser -u "$SUDO_USER" -- gh api -X POST "repos/$REPO/actions/runners/registration-token" -q .token)"
    fi
    TOKEN="${TOKEN//[$'\r\n\t ']/}"
    [[ -n "$TOKEN" ]] || die "no registration token: pass --token-file FILE (or - for stdin), see docs/runner-setup.md"
    # The runner reads ACTIONS_RUNNER_INPUT_TOKEN, so the token is on no command line.
    ( cd "$DIR" && ACTIONS_RUNNER_INPUT_TOKEN="$TOKEN" runuser -u "$RUSER" -- ./config.sh --unattended \
        --url "https://github.com/$REPO" --name "$NAME" --labels "$LABELS" --no-default-labels \
        --work "$WORK" --replace )
    unset TOKEN
    changed "runner registered"
  fi
  if ! systemctl is-enabled --quiet "$UNIT" 2>/dev/null; then
    systemctl enable --now "$UNIT"; changed "$UNIT enabled and started"
  elif ! systemctl is-active --quiet "$UNIT"; then
    systemctl start "$UNIT"; changed "$UNIT started"
  elif [[ $UNIT_DIRTY == 1 ]]; then
    systemctl restart "$UNIT"; changed "$UNIT restarted (its config changed)"
  fi
fi

echo "install-runner: $CHANGES changes"
exec bash "${BASH_SOURCE[0]}" --check --name "$NAME"
