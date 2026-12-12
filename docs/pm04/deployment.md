# ПК 4.1. Развёртывание и обслуживание Dyad

Дата работ — 12 декабря 2026 года, Калининград (UTC+02:00). Исходная ветка `main`, коммит `2b63afc8ee42af5afd98f29088266fe34bbd6b98`. Рабочее дерево до правок было чистым по `git status --porcelain=v1`. Файл `AGENTS.md` в дереве проекта отсутствовал, применены инструкции пользователя. Изучены [README](../../README.md), [спецификация](../spec.md), маршруты авторизации, сессии, схемы Zod, Dockerfile, Compose и наборы Vitest и Playwright. Исходный образ собирался и запускался из отдельной копии коммита, исходные тесты Vitest прошли 117/117.

## Конфигурация

Монорепозиторий pnpm содержит API на Fastify в `apps/api`, интерфейс React/Vite в `apps/web` и общие схемы в `packages/contracts`. В Compose сервис `dyad` отдаёт фронтенд, HTTP API и WebSocket с одного порта. Сервис `postgres` использует `postgres:16-alpine`.

| Параметр | Назначение |
|---|---|
| Node.js, pnpm | Node.js 22 LTS с актуальным патчем ветки, pnpm 10.18.0 из `packageManager`. Проверены Node.js 22.24.0 в образе и 26.14.0 на хосте. |
| Docker и Compose | Для контейнерного запуска. Проверен Docker Desktop с Compose v5.5.1. Для приведённого изолированного override необходим Compose с поддержкой `!override`. |
| `DATABASE_URL` | Обязательный DSN для API. В Compose указывает на `postgres:5432/dyad`. |
| `TEST_DATABASE_URL` | Отдельный DSN для Vitest API. Тесты очищают рабочие таблицы этой базы. |
| `PORT` | Порт процесса Dyad, по умолчанию 3000. |
| `NODE_ENV` | `development` в учебной конфигурации Compose. В `production` включается флаг cookie `Secure`. |
| `WEB_DIST` | Необязательный путь к собранному интерфейсу. Образ задаёт `/app/apps/web/dist`. |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Параметры инициализации PostgreSQL. Значения из Compose предназначены для учебного запуска. |
| Порты | Обычный Compose публикует Dyad на 3000 и PostgreSQL на `127.0.0.1:5432`. Vite в разработке использует 5173 и проксирует `/api` и `/ws` на 3000. |
| Том `dyad_pg` | Хранит данные PostgreSQL в `/var/lib/postgresql/data`. Имя тома в Docker получает префикс проекта Compose. |

`docker/postgres/init.sql` создаёт `dyad_test` при первой инициализации тома. При старте Dyad вызывает мигратор Drizzle до открытия HTTP-порта. Мигратор последовательно применяет SQL из `apps/api/drizzle/` и хранит отметки в `drizzle.__drizzle_migrations`. PostgreSQL проходит `pg_isready` перед стартом зависимого сервиса Dyad.

## Проверка с чистого окружения

Созданы два отдельных проекта. Хостовые порты обоих привязаны к loopback. Существующий пользовательский том `dyad_dyad_pg` и его контейнеры не использовались.

| Проект | Dyad / PostgreSQL на хосте | Том | Что проверено |
|---|---|---|---|
| `dyad-pm04` | 13004 / 15434 | `dyad-pm04_dyad_pg` | Старт исходного коммита и обновление с сохранением данных. |
| `dyad-pm04-clean` | 13005 / 15435 | `dyad-pm04-clean_dyad_pg` | Чистое развёртывание, перезапуск, браузерные тесты и замеры. |

Файл `/tmp/dyad-pm04-tools/clean-ports.yml`, использовался при чистом развёртывании.

```yaml
services:
  postgres:
    ports: !override
      - "127.0.0.1:15435:5432"
  dyad:
    ports: !override
      - "127.0.0.1:13005:3000"
```

Команды, выполненные из корня проекта. На этой машине pnpm запускался через Corepack с временным кэшем. Для Docker Desktop использовалась временная конфигурация CLI с тем же Unix-сокетом, так как из песочницы нельзя записывать метаданные Buildx в домашний каталог.

```sh
pnpm install --frozen-lockfile --store-dir /tmp/dyad-pm04-tools/store
pnpm --filter web build

docker compose -p dyad-pm04-clean -f docker-compose.yml -f /tmp/dyad-pm04-tools/clean-ports.yml up -d --wait postgres
docker compose -p dyad-pm04-clean -f docker-compose.yml -f /tmp/dyad-pm04-tools/clean-ports.yml up -d --build --wait
node docs/pm04/evidence/deployment-check.mjs restart http://127.0.0.1:13005 dyad-pm04-clean /tmp/dyad-pm04-tools/clean-ports.yml
```

- Установка с пустым хранилищем в копии исходного коммита установила 196 пакетов. pnpm сообщил, что пропустил установочные скрипты bcrypt и esbuild. Сборка и тесты с установленными бинарниками прошли. Сборка контейнера выполнила `pnpm install --frozen-lockfile` и `pnpm --filter web build`.
- Скрипт проверки получил HTTP 200 для `/` и нашёл две записи о миграциях. Регистрация двух пользователей, создание диалога и запись сообщения дали HTTP 201. Собеседник получил сообщение через историю с HTTP 200. Обмен через WebSocket дополнительно проверен в Playwright.
- Скрипт выполнил `restart postgres`, дождался готовности БД через `up -d --wait postgres` и выполнил `restart dyad`. После перезапуска прежняя cookie открывала профиль, история содержала то же сообщение с прежним ID, число миграций осталось равным двум.

### Обновление существующей БД

Исходный снимок был получен через `git archive HEAD | tar -xf - -C /tmp/dyad-pm04-baseline`. Из этой директории был собран и поднят проект `dyad-pm04` с файлом `/tmp/dyad-pm04-tools/ports.yml` той же структуры и портами 15434 и 13004.

Затем скрипт проверки обновления запущен из рабочего дерева.

```sh
node docs/pm04/evidence/deployment-check.mjs upgrade http://127.0.0.1:13004 dyad-pm04 /tmp/dyad-pm04-tools/ports.yml
```

До обновления была одна миграция. Скрипт зарегистрировал двух пользователей, записал сообщение и пересобрал только Dyad командой `up -d --no-deps --build --wait dyad`. После применения второй миграции сессия и сообщение сохранились. Для старого пользователя поле хеша кода было `NULL`, а выпуск кода с прежним паролем вернул HTTP 200.

## Текущее обслуживание

Команды стандартного запуска и обслуживания выполняются из корня репозитория.

```sh
docker compose up -d --build
docker compose ps
docker compose logs --tail=100 dyad postgres
docker compose logs -f dyad
docker compose stop
docker compose up -d
```

Для изолированной копии к каждой команде указываются её `-p` и оба файла `-f`, как в проверке. По завершении оба проекта практики остановлены командой `docker compose stop` со своими параметрами. Наличие обоих изолированных томов и пользовательского тома подтверждено через `docker volume ls`.

`stop` сохраняет контейнеры и данные. `down` без флага `-v` удаляет контейнеры и сеть, сохраняя именованный том. Флаг `-v` удаляет том вместе с базой.
