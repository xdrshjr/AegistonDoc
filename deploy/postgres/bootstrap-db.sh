#!/usr/bin/env bash
set -euo pipefail

if [[ ${1:-} == --help ]]; then
    echo "Usage: $0 (as postgres, or root with local postgres peer authentication)"
    echo "Supply APP_USER_PASSWORD_FILE and PHOENIX_DB_PASSWORD_FILE, or APP_USER_PASSWORD and PHOENIX_DB_PASSWORD."
    exit 0
fi
[[ $# == 0 ]] || exit 2
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

read_password() {
    local value=$1 file=$2 label=$3
    if [[ -n $file ]]; then
        [[ -z $value && -f $file && ! -L $file ]] || {
            echo "Supply exactly one source for $label." >&2; return 1;
        }
        local mode
        mode=$(stat -c '%a' -- "$file")
        (( (8#$mode & 077) == 0 )) || { echo "Restrict permissions on $file." >&2; return 1; }
        value=$(<"$file")
    fi
    if [[ ${#value} -lt 16 || $value =~ [[:cntrl:]] || $value == [Pp][Oo][Ss][Tt][Gg][Rr][Ee][Ss]* ]]; then
        echo "$label requires a strong single-line password of at least 16 characters." >&2
        return 1
    fi
    printf '%s' "$value"
}

app_password=${APP_USER_PASSWORD:-}
phoenix_password=${PHOENIX_DB_PASSWORD:-}
unset APP_USER_PASSWORD PHOENIX_DB_PASSWORD
app_password=$(read_password "$app_password" "${APP_USER_PASSWORD_FILE:-}" APP_USER_PASSWORD)
phoenix_password=$(read_password "$phoenix_password" "${PHOENIX_DB_PASSWORD_FILE:-}" PHOENIX_DB_PASSWORD)

psql=(/usr/lib/postgresql/16/bin/psql -X --no-password --set=ON_ERROR_STOP=1
      --host=/var/run/postgresql --port=5432 --username=postgres --dbname=postgres)
if [[ $EUID == 0 ]]; then
    psql=(runuser -u postgres -- "${psql[@]}")
fi
"${psql[@]}" < "$script_dir/init-prod-db.sql"
# With no controlling TTY, psql reads both prompts on stdin and sends a SCRAM verifier.
printf '%s\n%s\n' "$app_password" "$app_password" |
    setsid --wait "${psql[@]}" -c "SET password_encryption = 'scram-sha-256'" -c '\password app_user'
printf '%s\n%s\n' "$phoenix_password" "$phoenix_password" |
    setsid --wait "${psql[@]}" -c "SET password_encryption = 'scram-sha-256'" -c '\password phoenix_user'
"${psql[@]}" -c 'ALTER ROLE app_user LOGIN; ALTER ROLE phoenix_user LOGIN;'
