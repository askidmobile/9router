#!/usr/bin/env bash
# Убрать тестовую копию, созданную copy-up.sh, и её том; подтвердить, что ничего не осталось.
# Файлов на хосте не оставляет: скрипт целиком подаётся на stdin.
#
#   ssh <хост> bash -s -- <имя-копии> < scripts/qa/copy-down.sh
set -euo pipefail

NAME=${1:?имя копии}
VOL="${NAME}-data"

if docker inspect "$NAME" >/dev/null 2>&1; then
  docker stop -t 10 "$NAME" >/dev/null
  docker rm "$NAME" >/dev/null
fi
if docker volume inspect "$VOL" >/dev/null 2>&1; then
  docker volume rm "$VOL" >/dev/null
fi

left=$(docker ps -a --format '{{.Names}}' | grep -c "^${NAME}\$" || true)
leftVol=$(docker volume ls --format '{{.Name}}' | grep -c "^${VOL}\$" || true)
echo "контейнер $NAME: $([[ $left == 0 ]] && echo удалён || echo ОСТАЛСЯ)"
echo "том $VOL: $([[ $leftVol == 0 ]] && echo удалён || echo ОСТАЛСЯ)"
if docker inspect 9router >/dev/null 2>&1; then
  echo "прод: $(docker inspect 9router --format '{{.State.Status}}, образ {{.Image}}, перезапусков {{.RestartCount}}')"
fi
