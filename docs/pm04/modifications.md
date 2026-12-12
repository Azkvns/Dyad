# ПК 4.3. Восстановление доступа по коду

Работы выполнены 12 декабря 2026 года. В исходной версии Dyad пользователь регистрировался и входил по логину и паролю. При потере пароля приложение не предоставляло способ восстановить доступ. По постановке учебной задачи добавлен код восстановления, который пользователь заранее сохраняет.

## Интерфейс и сценарии

1. **Регистрация.** После создания аккаунта пользователь видит 22-символьный код восстановления и напоминание сохранить его до перехода к диалогам.
2. **Выпуск кода.** Пункт «Код восстановления» в меню диалогов открывает форму подтверждения текущим паролем. Действующая сессия и пароль требуются и для аккаунтов, созданных до обновления. Новый код заменяет прежний.
3. **Восстановление.** Ссылка «Забыли пароль?» ведёт на `/recover`. Форма содержит логин, код, новый пароль и его подтверждение. После успеха пользователь сохраняет новый код и входит с новым паролем. Код показывается на экране выдачи и хранится в состоянии страницы только до ухода с неё.

## Данные и атомарность

Миграция `0001_recovery_code.sql` добавляет nullable-колонку `users.recovery_code_hash text`. Случайные 16 байт из `randomBytes` дают 128 бит энтропии. Сервер представляет код в base64url и пишет только SHA-256 в таблицу пользователей. У старых записей колонка получает `NULL`.

После совпадения логина и хеша сервис вычисляет bcrypt нового пароля. В транзакции условный `UPDATE` повторно проверяет прежний хеш, заменяет пароль и код. В той же транзакции выполняется `DELETE` всех сессий пользователя. Параллельная попытка с тем же кодом после ожидания блокировки увидит изменённую строку и получит 401. Вход повторно сверяет проверенный хеш пароля под блокировкой строки пользователя перед созданием сессии.

После коммита сервер удаляет соответствующие сокеты из рассылки и закрывает их кодом `4401`. Рукопожатие регистрирует сокет под блокировкой строки сессии, которая упорядочивает его с удалением сессии. Каждый входящий кадр также проверяет сессию перед выполнением.

## HTTP API

| Метод и путь | Вход | Успех |
|---|---|---|
| `POST /api/auth/register` | `{ username, password }` | 201, `{ id, username, recoveryCode }`, cookie |
| `POST /api/auth/recovery-code` | Cookie и `{ password }` | 200, `{ recoveryCode }` |
| `POST /api/auth/recover` | `{ username, recoveryCode, password, passwordConfirmation }` | 200, новый `{ recoveryCode }` |

Ответы выдачи кода имеют `Cache-Control: no-store`. Восстановление не выдаёт сессию. Некорректные поля получают 400 `validation_error`. Неизвестный логин, отсутствующий у аккаунта код, неверный или использованный код получают одинаковый 401 `invalid_recovery`. Превышение лимита возвращает 429 `recovery_rate_limited` с `Retry-After`. Выпуск кода возвращает 401 `unauthorized` при недействительной сессии и 401 `invalid_credentials` при неверном пароле.

## Изменение кода

В исходном маршруте регистрации ответ содержал два поля.

```ts
return reply.status(201).send({ id: user.id, username: user.username });
```

Изменённый маршрут добавляет код и заголовок запрета кэширования.

```ts
return reply.header("Cache-Control", "no-store").status(201).send({ ...user, recoveryCode });
```

Восстановление использует прежний хеш как условие обновления. Эту проверку выполняет `AuthService.recover`.

```ts
const [updated] = await tx.update(users).set({ passwordHash, recoveryCodeHash })
  .where(matchingCode).returning({ id: users.id });
if (!updated) throw invalidRecovery();
const revoked = await tx.delete(sessions).where(eq(sessions.userId, updated.id))
  .returning({ id: sessions.id });
```

[Исходник алгоритма Mermaid](evidence/recovery-flow.mmd) · [Экспорт SVG](evidence/recovery-flow.svg)

## Файлы

| Область | Файлы |
|---|---|
| API | `apps/api/src/routes/auth.ts`, `services/auth-service.ts`, `services/hub.ts`, `gateway.ts`, `current-user.ts`, `app.ts` |
| БД | `apps/api/src/db/schema.ts`, `apps/api/drizzle/0001_recovery_code.sql`, `drizzle/meta/0001_snapshot.json`, `drizzle/meta/_journal.json` |
| Контракты | `packages/contracts/src/auth.ts`, `packages/contracts/src/index.ts` |
| Веб | `apps/web/src/api.ts`, `app.tsx`, `format.ts`, `components/ui.tsx`, `pages/dialog-list.tsx`, `pages/login-page.tsx`, `pages/register-page.tsx`, `pages/recovery-page.tsx` |
| Тесты | `apps/api/test/recovery.test.ts`, `auth.test.ts`, `dialogs.test.ts`, `helpers.ts`, `reports.test.ts`, `apps/web/e2e/recovery.spec.ts`, `conversation.spec.ts`, `apps/web/playwright.config.ts` |
| Конфигурация | `docker-compose.yml`, `apps/api/package.json`, `pnpm-lock.yaml` |
| Документация | `README.md`, `docs/spec.md`, пять документов в `docs/pm04/` и материалы в `docs/pm04/evidence/` |

Подробные результаты приведены в [проверках](testing.md). Миграция проверена как с пустой базой, так и с аккаунтом и перепиской из исходного коммита. [Команды развёртывания](deployment.md)
