# AGENTS.md — правила форка 9router

Это форк: `upstream` — `decolua/9router`, `origin` — `askidmobile/9router` (наш, прод собирается отсюда). Общие конвенции и архитектура — в `CLAUDE.md` и `open-sse/AGENTS.md`. Это файлы апстрима: не переписывать их, при мерджах остаётся их версия. Здесь — только отличия форка и порядок работы с ним.

@CLAUDE.md
@open-sse/AGENTS.md

## Язык и коммиты

- Общение, документация и комментарии — на русском; имена переменных, функций, файлов и веток — на английском.
- Коммиты — Conventional Commits с описанием на русском.

## Git

- Работы через PR нет: коммит → push в `origin/master` → деплой. Задача без пуша не закрыта.
- Правки кода — в worktree `.zcode/worktrees/<задача>/` (каталог в `.gitignore`) со своей веткой от `master`. Общее дерево всегда на `master` и чистое: в нём только документация и `git merge --ff-only`.
- В worktree нет зависимостей — сделать симлинки `node_modules` и `tests/node_modules` из основного каталога. `tests/node_modules` не игнорируется и висит как untracked: не стадить. `git add` — только явным списком.
- Конец работы: убедиться, что ветка влита, снять симлинки, `git worktree remove` (без `--force`), `git branch -d`.
- Мердж апстрима: `git fetch upstream --no-tags`; объём конфликтов оценивать через `git merge-tree --write-tree`, не трогая рабочего дерева; сам мердж — в worktree.

## Что мердж апстрима не должен стирать

- Цена моделей: «сохранённая → статические таблицы → models.dev» (`createPriceResolver` в `src/lib/db/repos/pricingRepo.js`); стоимость и usage в формате OpenRouter в `/v1/models` и ответах шлюза; настоящий usage в финальном `message_delta` стрима `/v1/messages`.
- Метаданные ответа: `provider`, `model` и стоимость в JSON ответов и в событии `done` стрима, заголовки `X-9Router-*` (`open-sse/utils/responseMetadata.js`); метка ноды в заголовке — префикс ноды, не UUID. Новые тесты апстрима для речи, картинок и поиска приводить к этому контракту.
- Сохранённые пользователем имена моделей в селекторе — `withSavedCatalogNames` в `buildStandardProviderModels` (`src/shared/utils/selectableModels.js`): апстрим вынес построение списка туда без подстановки имён.
- Возможности моделей Command Code — из каталога, с потолком вывода `COMMANDCODE_OUTPUT_CAP` (`open-sse/providers/capabilities.js`), без общего fallback «1M/200k».
- Система таймаутов и классификации сбоев: `open-sse/executors/base.js`, `src/sse/handlers/chat.js`.
- Таблица квот `ProviderLimits`: доступность считается через `isQuotaEntryDepleted` (`utils.js`), а не через долю использованного.
- Собственные провайдеры и правки реестра: после мерджа запускать `tests/__baseline__/verify-*.mjs` (`snapshot-providers.mjs` не проверяет, а перезаписывает снимок). Красный `verify-providers.mjs` после мерджа, где апстрим менял реестр, — сверить с `master` до мерджа и, если расхождение только от апстрима, переснять снимок отдельным коммитом.

## Тесты

- vitest живёт только в `tests/` со своим `package.json`; в корне его нет. Запуск из `tests/`: `./node_modules/.bin/vitest run` — весь набор, `… run unit/<файл>` — один файл, `-t "<кейс>"` — один тест. Под нагрузкой добавлять `--testTimeout=60000`; полный набор идёт меньше 10 минут.
- Разделу Tests в `CLAUDE.md` не верить: в форке набор почти зелёный, а `tests/__baseline__/verify-no-regression.mjs` локально не работает (пути `/app/`).
- 7 известных падений: `combo-credit-fallback`, `headroom-responses-format`, `models-custom-bulk` ×4, `security-audit`. Регресс — всё, что сверх списка; список `FAIL` сравнивать с базой, снятой на коммите ДО правок.
- Новый тест обязан падать без своей правки.
- После ручного разрешения конфликтов мерджа — полный прогон и скан склеенных строк (две инструкции в одной строке, ссылка на переменную под чужим именем, дубль ключа объекта): `node --check` и ESLint такие дефекты пропускают.
- 39 файлов мокают `@/lib/usageDb.js` явным списком экспортов: вызов нового экспорта из прод-кода оборачивать в локальный `try/catch`.
- Тесты, читающие файлы репозитория, строят путь от `import.meta.url`: vitest запускается из `tests/`.

## Прод и деплой

- Прод — контейнер `9router` на сервере `omni-fr` (ssh-хост); исходники туда синхронизирует скрипт, git-клона на сервере нет.
- Менять что-либо на сервере, включая замену прода, — только после отдельного разрешения пользователя. Аудит и диагностика — только чтение.
- Деплоить из чистого detached-worktree: `git worktree add --detach /tmp/9r-deploy-<sha> <sha>`, запускать оттуда.
- `BUILD_ONLY=1 ./scripts/deploy-omni.sh <тег>` — только сборка (`BUILD_OK`, прод не тронут). `PROMOTE_IMAGE=9router-local:<тег> ./scripts/deploy-omni.sh <тег>` — smoke того же образа и замена прода с автооткатом (`DEPLOY_OK`). Тег образа — `<фича>-<дата>-<sha>`. Замена прода обрывает идущие стримы.
- Тестовая копия на снимке данных прода: скрипты подавать на stdin (`ssh … bash -s`, `docker exec -i … node -`) и не оставлять файлов на хосте; прод-том монтировать только чтение и только контейнеру-помощнику; из копии вырезать `refreshToken` (иначе она ротирует токен прода) и ставить `DISABLE_BACKGROUND_TOKEN_REFRESH=1`; для браузера в копии `PATCH /api/settings {"requireLogin":false}`. Вторая копия на действующем образе прода отличает регресс от состояния аккаунта.
- Приёмка после свапа: образ в контейнере, `restarts=0`, md5 файлов `open-sse/` против коммита, `/api/health`, живые пробы.

## Диагностика прода

- На хосте нет `node`, в контейнере нет `sqlite3`: читать базу скриптом по stdin — `docker exec -i 9router node -` с `better-sqlite3` в режиме `readonly`.
- `usageHistory.timestamp` — ISO-строка: фильтровать строкой, числовой фильтр не отсекает ничего. Ошибки запросов в `usageHistory` не пишутся — смотреть `docker logs`.
- Dashboard API: заголовок `x-9r-cli-token` — первые 16 hex-символов sha256(`/app/data/machine-id` + `9r-cli-auth` + `/app/data/auth/cli-secret`); живая проба модели — `POST /api/models/test`.
- Ключи и токены не печатать; ответ `/api/providers` содержит секреты подключений.

## Грабли

- Имена material-иконок не должны совпадать с ключами словарей i18n: DOM-транслятор ломает лигатуру (сторожит `tests/unit/quota-provider-overview.test.js`).
- Не добавлять в реестр алиас, совпадающий с префиксом ноды провайдера: нода становится недостижимой (`tests/unit/provider-node-prefix-reserved.test.js`).
