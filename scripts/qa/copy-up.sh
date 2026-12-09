#!/usr/bin/env bash
# Тестовая копия 9router на снимке данных прода — проверить собранный образ до замены прода.
# Файлов на хосте не оставляет: скрипт целиком подаётся на stdin.
#
#   ssh <хост> bash -s -- <имя-копии> <порт> <образ> [env-файл] [том-прода] < scripts/qa/copy-up.sh
#   ssh <хост> "DRY_RUN=1 bash -s -- <имя-копии> <порт> <образ>" < scripts/qa/copy-up.sh   # только показать команды
#
# Копия — контейнер <имя-копии> и именованный том <имя-копии>-data, доступ только с 127.0.0.1:<порт>.
# Убирается скриптом copy-down.sh. Прод не затрагивается: его том монтируется только чтение
# и только контейнеру-помощнику, который копирует данные и исчезает.
set -euo pipefail

NAME=${1:?имя копии}
PORT=${2:?порт на 127.0.0.1}
IMAGE=${3:?образ, например 9router-local:<тег>}
ENV_FILE=${4:-/root/9router-env.txt}
PROD_VOLUME=${5:-9router-data}
APP_PORT=${APP_PORT:-20128}
VOL="${NAME}-data"

run() {
  if [[ "${DRY_RUN:-0}" == 1 ]]; then printf '   +'; printf ' %q' "$@"; printf '\n'
  else "$@"; fi
}
# Команды, чей stdout в реальном запуске не нужен, — через эту обёртку: иначе сухой прогон
# отправит в /dev/null и напечатанную строку.
run_quiet() {
  if [[ "${DRY_RUN:-0}" == 1 ]]; then run "$@"; else "$@" >/dev/null; fi
}

docker inspect "$NAME" >/dev/null 2>&1 && { echo "контейнер $NAME уже существует — остановка"; exit 2; }
docker volume inspect "$VOL" >/dev/null 2>&1 && { echo "том $VOL уже существует — остановка"; exit 2; }
docker image inspect "$IMAGE" >/dev/null 2>&1 || { echo "образа $IMAGE на хосте нет — сначала сборка"; exit 2; }
[[ -r $ENV_FILE ]] || { echo "нет env-файла $ENV_FILE"; exit 2; }
docker volume inspect "$PROD_VOLUME" >/dev/null 2>&1 || { echo "нет тома $PROD_VOLUME"; exit 2; }
if ss -ltn 2>/dev/null | grep -q ":${PORT} "; then echo "порт ${PORT} занят"; exit 2; fi

echo "== стадирование данных в том $VOL"
run_quiet docker volume create "$VOL"
# Том копии монтируется в /app/data: путь есть в образе, поэтому Docker переносит на него
# права владельца; свежий том в постороннем пути был бы root:root.
run docker run --rm -i --network none --entrypoint node \
  --mount "type=volume,src=${PROD_VOLUME},dst=/prod,readonly" \
  --mount "type=volume,src=${VOL},dst=/app/data" \
  -w /app "$IMAGE" --input-type=module - <<'JS'
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

const PROD = "/prod";
const STAGE = "/app/data";

fs.mkdirSync(path.join(STAGE, "db"), { recursive: true });
fs.mkdirSync(path.join(STAGE, "auth"), { recursive: true, mode: 0o700 });

const source = new Database(path.join(PROD, "db", "data.sqlite"), { readonly: true, fileMustExist: true });
await source.backup(path.join(STAGE, "db", "data.sqlite"));
source.close();

for (const rel of ["machine-id", "auth/cli-secret", "model-catalog.json", "model-catalog-raw.json"]) {
  const from = path.join(PROD, rel);
  if (fs.existsSync(from)) fs.copyFileSync(from, path.join(STAGE, rel));
}
fs.chmodSync(path.join(STAGE, "machine-id"), 0o600);
fs.chmodSync(path.join(STAGE, "auth/cli-secret"), 0o600);
if (fs.existsSync(path.join(PROD, "mitm"))) fs.cpSync(path.join(PROD, "mitm"), path.join(STAGE, "mitm"), { recursive: true });

// Refresh-токены вырезаются: копия не должна обновлять токен, на котором работает прод, —
// провайдер ротирует его, и прод остался бы со старым.
const REFRESH_KEY = /^(refreshToken|refresh_token|refreshTokens)$/i;
const cutRefresh = (obj) => {
  if (!obj || typeof obj !== "object") return 0;
  let cut = 0;
  for (const key of Object.keys(obj)) {
    if (REFRESH_KEY.test(key)) { delete obj[key]; cut += 1; }
    else if (obj[key] && typeof obj[key] === "object") cut += cutRefresh(obj[key]);
  }
  return cut;
};
const db = new Database(path.join(STAGE, "db", "data.sqlite"));
const rows = db.prepare("select id, provider, data from providerConnections").all();
let cut = 0;
const withAccess = new Set();
db.transaction(() => {
  for (const row of rows) {
    let data;
    try { data = JSON.parse(row.data || "{}"); } catch { continue; }
    const removed = cutRefresh(data);
    if (removed > 0) {
      db.prepare("update providerConnections set data = ? where id = ?").run(JSON.stringify(data), row.id);
      cut += removed;
    }
    if (data.accessToken) withAccess.add(row.provider);
  }
})();
const leftover = db.prepare("select count(*) as n from providerConnections where data like '%efreshToken%'").get().n;
db.close();

console.log(`стадирование: соединений ${rows.length}, вырезано refresh-токенов ${cut}, остаток в базе ${leftover}`);
console.log(`с accessToken (обновляться не сможет): ${withAccess.size} провайдеров`);
console.log(`файлы: ${fs.readdirSync(STAGE).sort().join(", ")}; база ${(fs.statSync(path.join(STAGE, "db", "data.sqlite")).size / 1048576).toFixed(1)} МиБ`);
JS

echo "== запуск $NAME: 127.0.0.1:${PORT} -> ${APP_PORT}"
run_quiet docker run -d --name "$NAME" --restart no \
  -p "127.0.0.1:${PORT}:${APP_PORT}" \
  --mount "type=volume,src=${VOL},dst=/app/data" \
  --env-file "$ENV_FILE" \
  -e DISABLE_BACKGROUND_TOKEN_REFRESH=1 \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=2 \
  "$IMAGE" >/dev/null
if [[ "${DRY_RUN:-0}" == 1 ]]; then echo "== dry run: ничего не создано"; exit 0; fi

ok=0
state=""
for _ in $(seq 1 60); do
  state=$(docker inspect -f '{{.State.Status}} {{.RestartCount}}' "$NAME")
  if [[ "$state" == "running 0" ]] \
    && curl -fsS --noproxy '*' --connect-timeout 2 --max-time 4 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1 \
    && [[ $(docker logs "$NAME" 2>&1 | grep -c '\[DB\] Driver:') -gt 0 ]]; then
    ok=$((ok + 1))
    (( ok >= 2 )) && break
  else
    ok=0
  fi
  sleep 2
done
if (( ok < 2 )); then
  echo "КОПИЯ НЕ ГОТОВА: состояние '$state'"
  docker logs --tail 40 "$NAME" 2>&1 | cut -c1-200
  exit 1
fi
echo "== копия готова"
docker inspect "$NAME" --format 'контейнер {{.Id}}  образ {{.Image}}  статус {{.State.Status}}  перезапусков {{.RestartCount}}'
logs=$(docker logs "$NAME" 2>&1)
echo "лог: Driver=$(grep -c '\[DB\] Driver:' <<< "$logs") Ready=$(grep -c 'Ready in' <<< "$logs") ERROR=$(grep -c 'ERROR' <<< "$logs")"
