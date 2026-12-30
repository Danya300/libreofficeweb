# LibreOffice Web

[![Bun](https://img.shields.io/badge/Bun-1.5%2B-black?logo=bun)](https://bun.com)
[![TypeScript](https://img.shields.io/badge/TypeScript-7-blue?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Kubernetes](https://img.shields.io/badge/Kubernetes-k3s-326CE5?logo=kubernetes&logoColor=white)](https://kubernetes.io/)
[![S3](https://img.shields.io/badge/S3-RustFS-orange)](https://github.com/rustfs/rustfs)
[![LibreOffice](https://img.shields.io/badge/LibreOffice-25.8-18A303?logo=libreoffice&logoColor=white)](https://www.libreoffice.org/)

Настоящий десктопный LibreOffice в браузере: **Writer, Calc, Impress, Draw, Math и Base** —
с изоляцией пользователей, входом по логину/паролю, личными сессиями, админ-панелью,
бэкендами оркестрации **Docker** и **Kubernetes** и **S3-хранилищем документов на RustFS**.

Каждый пользователь получает свой контейнер/Pod с LibreOffice + Selkies, свой путь рабочего
стола `/s/<desktopToken>/` и личную папку документов. Документы хранятся в S3-бакете
`loweb` (ключи `users/<userId>/<имя файла>`); локальный PVC сессии используется как рабочий
кэш и профиль LibreOffice.

## Скриншоты

| Экран входа                                | Рабочий стол пользователя                       |
| ------------------------------------------ | ----------------------------------------------- |
| ![Экран входа](docs/screenshots/login.png) | ![Рабочий стол](docs/screenshots/dashboard.png) |

| Writer в браузере                      | Админ-панель пользователей                  |
| -------------------------------------- | ------------------------------------------- |
| ![Writer](docs/screenshots/writer.png) | ![Админ-панель](docs/screenshots/admin.png) |

![Консоль RustFS](docs/screenshots/rustfs-console.png)

## Архитектура

```mermaid
flowchart LR
  B[Браузер] -->|HTTP/HTTPS :8080| A[Bun-приложение<br/>auth · admin · /s/token прокси<br/>S3-синхронизация]
  A -->|Kubernetes API / kubectl| K[Kubernetes<br/>Pod · PVC · Service · Secret]
  K --> S[Pod сессии пользователя<br/>Selkies + LibreOffice]
  A -->|HTTP + WebSocket /s/&lt;token&gt;/| S
  A -->|S3 API :9000| R[(RustFS<br/>бакет loweb)]
  A -->|SQLite| D[(PVC loweb-app-data)]
  S -->|/config/Documents| V[(PVC loweb-data-id)]
```

Кратко: браузер работает только с Bun-приложением; оно аутентифицирует пользователя, управляет
его сессией в Kubernetes, проксирует рабочий стол через `/s/<desktopToken>/` и синхронизирует
документы с RustFS S3. Пользователь не получает прямого доступа к подам и S3.

## Запуск локально (Docker)

Требования: [Bun](https://bun.com) 1.5+ и запущенный Docker Desktop (или Docker Engine).

```bash
bun install
bun run start
```

Открыть: <http://localhost:8080>

При первом запуске создаётся `data/loweb.sqlite`, администратор `admin` (или `LO_ADMIN_USER`) с
паролем из `LO_ADMIN_PASSWORD` либо случайным сгенерированным (печатается в консоль строкой
`[admin] Сгенерированный пароль: ...`).

Без переменных `S3_*` приложение работает как раньше: документы лежат в локальном PVC/контейнере.
Чтобы включить S3 локально, поднимите RustFS (например, `docker run -d --name rustfs -p 9000:9000
-p 127.0.0.1:9001:9001 -v rustfs-data:/data rustfs/rustfs:latest` с `RUSTFS_ACCESS_KEY`/
`RUSTFS_SECRET_KEY`) и задайте приложению `S3_ENDPOINT=http://127.0.0.1:9000`, `S3_BUCKET=loweb`,
`S3_ACCESS_KEY`, `S3_SECRET_KEY`.

## Авторизация и регистрация

- **Самостоятельной регистрации нет** — новые учётные записи создаёт администратор.
- При первом запуске с пустой базой создаётся администратор из `LO_ADMIN_USER` (по умолчанию
  `admin`) и `LO_ADMIN_PASSWORD`. Если пароль не задан, он генерируется и печатается в лог
  (`[admin] Сгенерированный пароль: ...`). В Kubernetes эти значения берутся из Secret
  `loweb-admin`.
- Важно: `LO_ADMIN_USER`/`LO_ADMIN_PASSWORD` и Secret `loweb-admin` используются **только при
  первом создании администратора** (пустая таблица `users`). Изменение Secret после первого
  запуска пароль существующего администратора не меняет.
- Вход: <http://localhost:8080> → логин/пароль. После входа выдаётся cookie `loweb_session`
  (`HttpOnly; SameSite=Lax`, срок `LO_SESSION_TTL_HOURS`, по умолчанию 7 дней). Все API и прокси
  рабочего стола требуют эту cookie; пользователь видит только свои файлы и свою сессию.
- **Создать пользователя**: войти администратором → в блоке «Сеанс» кнопка «Пользователи» →
  указать логин (3–32 символа: латиница, цифры, `_ . -`), пароль (от 8 до 128 символов), роль
  (`user`/`admin`) → «Создать». Пользователь входит на тот же URL; при входе ему создаётся
  отдельный Pod/контейнер и PVC.
- **API**:

  ```powershell
  curl.exe -c cookies.txt -H "Content-Type: application/json" `
    -d '{"username":"admin","password":"<пароль администратора>"}' `
    http://localhost:8080/api/auth/login
  curl.exe -b cookies.txt -H "Content-Type: application/json" `
    -d '{"username":"ivan","password":"StrongPass123","role":"user"}' `
    http://localhost:8080/api/admin/users
  ```

- **Сменить/сбросить пароль**: «Пользователи» → «Пароль» у нужного пользователя (свою учётную
  запись тоже можно). Смена пароля/отключение отзывает сессии входа пользователя, отключение и
  удаление дополнительно останавливают его сессию (с выгрузкой документов в S3). Нельзя отключить
  или удалить себя и последнего активного администратора.
- Если пароль администратора утерян и других администраторов нет: `LO_ADMIN_PASSWORD` его не
  сбросит (см. выше). Нужно пересоздать базу (`data/loweb.sqlite` локально или файлы
  `/data/loweb.sqlite*` на PVC `loweb-app-data`) и запустить приложение с новым паролем —
  пользователи и сессии входа будут потеряны, документы в S3/PVC сохранятся.

В текущем кластере логин/пароль администратора можно посмотреть так (значения в Secret
закодированы base64):

```powershell
kubectl -n loweb get secret loweb-admin -o jsonpath='{.data.username}' |
  ForEach-Object { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($_)) }
kubectl -n loweb get secret loweb-admin -o jsonpath='{.data.password}' |
  ForEach-Object { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($_)) }
```

**Docker Compose:** файла `docker-compose.yml` в проекте нет и он не используется. Локальный
запуск — `bun run start` (сессии в Docker создаются динамически), продакшен — Kubernetes
(`deploy/k8s.yaml`). При необходимости RustFS можно отдельно поднять через `docker run` или
собственный compose, но для текущего прод-контура это не требуется.

## Запуск в Kubernetes (k3s) с RustFS

В репозитории есть:

- `Dockerfile` — образ приложения (Bun + `kubectl` + S3 SDK, entrypoint сам создаёт kubeconfig из
  ServiceAccount);
- `deploy/k8s.yaml` — Namespace `loweb`, ServiceAccount, Role/RoleBinding (pods, pods/exec, PVC),
  PVC `loweb-app-data` (SQLite), Deployment/Service `loweb`, а также **RustFS**: PVC
  `loweb-rustfs-data` (5Gi), Deployment `rustfs`, Service `rustfs` (:9000 S3, :9001 консоль);
- `docker/entrypoint.sh` — генерация in-cluster kubeconfig (tokenFile обновляется kubelet'ом).

Порядок для локального k3s (containerd внутри контейнера `kiri-k8s`):

```bash
# 1. Собрать образ приложения
docker build -t loweb-app:1.2 .

# 2. Импортировать образы в containerd k3s (registry в кластере не обязателен)
docker save loweb-app:1.2 | docker exec -i kiri-k8s ctr -n k8s.io images import -
docker save rustfs/rustfs:latest | docker exec -i kiri-k8s ctr -n k8s.io images import -
docker save lscr.io/linuxserver/libreoffice:latest | \
  docker exec -i kiri-k8s ctr -n k8s.io images import -

# 3. Namespace и секреты (администратор приложения + доступы RustFS)
kubectl create namespace loweb --dry-run=client -o yaml | kubectl apply -f -
kubectl -n loweb create secret generic loweb-admin \
  --from-literal=username=admin --from-literal=password='<пароль администратора>' \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n loweb create secret generic loweb-rustfs \
  --from-literal=access-key='<rustfs access key>' \
  --from-literal=secret-key='<rustfs secret key>' \
  --dry-run=client -o yaml | kubectl apply -f -

# 4. Манифесты: приложение + RustFS
kubectl apply -f deploy/k8s.yaml
kubectl -n loweb rollout status deployment/rustfs --timeout=180s
kubectl -n loweb rollout status deployment/loweb --timeout=180s

# 5. Доступ к приложению и к RustFS (для локального кластера без Ingress)
kubectl -n loweb port-forward svc/loweb 8080:8080
kubectl -n loweb port-forward svc/rustfs 9000:9000 9001:9001
```

Открыть приложение: <http://localhost:8080>.
Консоль RustFS: <http://127.0.0.1:9001/rustfs/console/> (логин/пароль — `RUSTFS_ACCESS_KEY`/
`RUSTFS_SECRET_KEY` из секрета `loweb-rustfs`). Используйте `127.0.0.1` для S3 и консоли
согласованно — так настроены `RUSTFS_CONSOLE_S3_ENDPOINT` и CORS.

В `deploy/k8s.yaml` образ приложения указан как `loweb-app:1.2`; при обновлении кода пересоберите
образ, импортируйте новую версию и поменяйте тег в манифесте. `LO_IMAGE` задаёт образ сессионных
Pod'ов (`lscr.io/linuxserver/libreoffice:latest` для локально импортированного образа; для
обычного кластера укажите закреплённый digest/registry).

В продакшене вместо `port-forward` поставьте Ingress/шлюз с TLS и WebSocket на Service `loweb:8080`
(и при необходимости `LO_ALLOWED_HOSTS`, `LO_COOKIE_SECURE=true`, `LO_TRUST_PROXY=true`); доступ к
консоли RustFS и S3-порту 9000 не публикуйте наружу без TLS/авторизации.

### RustFS в Kubernetes

- Deployment `rustfs`: образ `rustfs/rustfs:latest`, запуск от UID/GID `10001`, init-контейнер
  выставляет владельца PVC, `RUSTFS_VOLUMES=/data`, `RUSTFS_ADDRESS=0.0.0.0:9000`,
  `RUSTFS_CONSOLE_ADDRESS=0.0.0.0:9001`, `RUSTFS_CONSOLE_ENABLE=true`, креды из Secret
  `loweb-rustfs`; readiness `/health/ready` и liveness `/health` на порту 9000.
- Данные RustFS — PVC `loweb-rustfs-data` (local-path, 5Gi). Для продакшена нужен нормальный
  StorageClass/бэкапы; это однонодовый RustFS без репликации.
- Приложение обращается к RustFS по `http://rustfs:9000` (Service в namespace `loweb`), бакет
  `loweb` создаётся автоматически при первом обращении (повтор после готовности RustFS).

**Вход в консоль RustFS:**

- URL: <http://127.0.0.1:9001/rustfs/console/> (редирект на `/rustfs/console/auth/login/`).
- Логин/Access Key и пароль/Secret Key — это ключи из Secret `loweb-rustfs` (`access-key` и
  `secret-key`), а **не** логин/пароль администратора приложения и не дефолтные
  `rustfsadmin/rustfsadmin`.
- Посмотреть ключи (base64; раскодировать так же, как в разделе «Авторизация и регистрация»):

  ```powershell
  kubectl -n loweb get secret loweb-rustfs -o jsonpath='{.data.access-key}'
  kubectl -n loweb get secret loweb-rustfs -o jsonpath='{.data.secret-key}'
  ```

- Сменить ключи: обновить Secret `loweb-rustfs` и перезапустить оба Deployment
  (`kubectl -n loweb rollout restart deployment/rustfs deployment/loweb`), потому что env
  читается при старте Pod'ов. Данные в PVC/бакете сохраняются; ключи должны совпадать у RustFS и
  приложения (оно берёт `S3_ACCESS_KEY`/`S3_SECRET_KEY` из того же Secret).
- Консоль и S3-порт доступны только через `port-forward` на loopback; не публикуйте их наружу без
  TLS и авторизации.

### Как приложение использует S3

- `S3_ENDPOINT`, `S3_BUCKET` (по умолчанию `loweb`), `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`.
  Если `S3_ENDPOINT`/ключи не заданы — работает локальный режим без S3.
- Ключ объекта: `users/<userId>/<имя файла>`; служебные `.~lock.*` в S3 не попадают.
- **Старт сессии**: двусторонняя сверка локальной папки `/config/Documents` и S3-префикса
  пользователя — отсутствующие/более новые файлы копируются в нужную сторону (local PVC и S3
  сливаются, более новая версия побеждает).
- **Загрузка через UI**: файл пишется в локальную папку сессии и в S3; список/скачивание читают S3.
- **Скачивание**: перед отдачей выполняется `flush` изменённых локальных файлов в S3, затем
  поток из S3 (файл не буферизуется целиком в памяти приложения).
- **Остановка сессии / отключение / удаление пользователя**: перед удалением Pod выполняется
  `flush` локальных документов в S3 (ошибка S3 логируется, локальные файлы остаются в PVC).
- **Удаление файла**: удаляется локальная копия и объект в S3; отсутствие в обоих местах → `404`.
- **Открытие в LibreOffice**: если файла нет локально, он подтягивается из S3 и открывается.
- Изменения, сделанные и сохранённые в LibreOffice, попадают в S3 при следующем списке/скачивании/
  остановке сессии (сравнение по размеру и mtime с точностью до секунды; при равенстве считается,
  что файл не менялся).
- При удалении пользователя PVC `loweb-data-<id>` и объекты S3 не удаляются автоматически —
  данные сохраняются для разбора/передачи.

## Проверенные сценарии

Проверено на однонодовом k3s с RustFS (25 интеграционных + unit-тестов):

- **Массовая одновременная загрузка**: 40 параллельных `POST /api/files` по 512 КБ (20 МБ) одним
  пользователем — 40/40 успешно, в S3 40 объектов / 20 971 520 байт, контрольный файл скачался
  байт-в-байт, удаление 40/40. Время ~8.5 с (p50 ~8.35 с); Pod приложения — около 1.2 CPU и
  366 MiB, без рестартов. Узкое место — один Pod Bun и вызовы `kubectl` на каждый файл; для
  больших нагрузок нужны большие лимиты/несколько реплик и Kubernetes API вместо CLI.
- **Отказ RustFS во время локального сохранения**: RustFS остановлен (`replicas=0`), в
  `/config/Documents` сессии изменён существующий и создан новый файл (эквивалентно сохранению
  LibreOffice). При недоступном S3: `GET /api/files` и `POST /api/files` → `500` с ошибкой S3;
  `POST /api/session/stop` → `200` (ошибка flush в лог, Pod удалён, PVC с документами сохранён);
  `POST /api/session/start` → `500` на синхронизации (Pod уже запущен). После возврата RustFS
  повторный старт → `200`: оба локальных файла выгрузились в S3 и скачались через приложение.
  Потерь данных нет; поведение «fail loudly» — файловый API и синхронизация требуют доступного S3.
- **S3 как источник истины**: после остановки сессии PVC администратора удалён, новая сессия
  восстановила документ из RustFS; после удаления файла бакет пуст.
- **Сохранение после stop/start**: документ, загруженный в сессии, доступен после остановки и
  повторного запуска сессии (интеграционный тест).

## Как работает прокси рабочего стола

Отдельных портов на сессию нет — всё идёт через один порт приложения:

1. В `users` у каждого пользователя есть случайный `desktop_token`.
2. Сессионный Pod/контейнер запускается с `SELKIES_SUBFOLDER=/s/<desktopToken>/` и
   `SELKIES_FRAME_ANCESTORS=self`.
3. iframe открывает `http://<app>/s/<desktopToken>/` (тот же origin, cookie отправляется
   автоматически).
4. Bun проверяет cookie, владельца токена и наличие сессии, затем проксирует HTTP и WebSocket в
   endpoint сессии (Docker: `127.0.0.1:<31xxx>`, Kubernetes: `<podIP>:3000`), не пробрасывая
   cookie и `Origin` внутрь.
5. Без cookie или с cookie другого пользователя — `404`; чужой `Origin` на WebSocket — `403`.

Путь работает через `port-forward`, Service и Ingress. Видеопоток всех сессий идёт через один
процесс Bun — для больших инсталляций это узкое место, в продакшене прокси/маршрутизацию лучше
вынести на per-session Ingress/SealSkin.

## Что делает Kubernetes-бэкенд сессий

- `LO_BACKEND=kubernetes` (автоопределяется в поде по `KUBERNETES_SERVICE_HOST`).
- На пользователя: PVC `loweb-data-<id>` (`ReadWriteOnce`, `local-path`) + Pod `loweb-u-<id>` с
  контейнером `session` (образ LibreOffice/Selkies, лимиты CPU/RAM, readiness/liveness).
- Запуск/остановка/статус — через `kubectl` из образа приложения (RBAC Role в namespace `loweb`).
- Файлы, профиль и запуск модулей — через `kubectl exec` и stdin/потоки (без `kubectl cp`).
- При старте приложение сверяет `user_sessions` с кластером, поднимает актуальные IP подов и
  удаляет осиротевшие Pod'ы наших сессий; PVC сохраняются.
- При удалении пользователя Pod удаляется, PVC `loweb-data-<id>` и объекты S3 остаются.

## API

| Метод  | Путь                                | Доступ           | Назначение                                                      |
| ------ | ----------------------------------- | ---------------- | --------------------------------------------------------------- |
| GET    | `/healthz`                          | публично         | Liveness/readiness (не требует Host allowlist)                  |
| GET    | `/s/:desktopToken/*`                | cookie владельца | Прокси HTTP+WebSocket рабочего стола                            |
| POST   | `/api/auth/login`                   | публично         | Вход: `{username, password}`, ставит cookie                     |
| POST   | `/api/auth/logout`                  | публично         | Выход                                                           |
| GET    | `/api/auth/me`                      | вход             | Текущий пользователь                                            |
| GET    | `/api/session`                      | вход             | Состояние сессии, `desktopPath`, версия, модули                 |
| POST   | `/api/session/start`                | вход             | Запустить/получить сессию (ждёт готовности и синхронизации S3)  |
| POST   | `/api/session/stop`                 | вход             | Выгрузить документы в S3 и закрыть Pod/контейнер (PVC остаётся) |
| GET    | `/api/files`                        | вход + сессия    | Список файлов (S3 с flush локальных изменений)                  |
| POST   | `/api/files`                        | вход + сессия    | Загрузка: `file`, необязательно `overwrite=1`; `409`/`413`      |
| GET    | `/api/files/:name`                  | вход + сессия    | Потоковое скачивание из S3                                      |
| DELETE | `/api/files/:name`                  | вход + сессия    | Удаление из S3 и локальной папки; нет файла → `404`             |
| POST   | `/api/open`                         | вход + сессия    | Открыть: `{module?}` / `{file?}`, только JSON                   |
| POST   | `/api/close-all`                    | вход + сессия    | Закрыть все окна LibreOffice пользователя                       |
| GET    | `/api/admin/users`                  | админ            | Пользователи и состояние их сессий                              |
| POST   | `/api/admin/users`                  | админ            | Создать: `{username, password, role}`                           |
| PATCH  | `/api/admin/users/:id`              | админ            | `{disabled?, role?, password?}`                                 |
| DELETE | `/api/admin/users/:id`              | админ            | Удалить пользователя (PVC и S3-объекты сохраняются)             |
| POST   | `/api/admin/users/:id/stop-session` | админ            | Остановить сессию (с flush в S3)                                |

## Безопасность

- Пароли — argon2id; cookie-сессия `HttpOnly; SameSite=Lax`, токен хранится в БД как SHA-256;
  rate limit попыток входа.
- `Host` проверяется по allowlist (`LO_ALLOWED_HOSTS`), `Origin` — для изменяющих методов и
  WebSocket; JSON-эндпоинты требуют `Content-Type: application/json`.
- Прокси `/s/<token>/` пускает только владельца сессии и не передаёт его cookie в контейнер.
- RBAC приложения ограничен namespace `loweb`: только Pod'ы, `pods/exec`, PVC, events.
- `X-Frame-Options: DENY` для дашборда/API, `nosniff`, `no-referrer`.
- Креды RustFS и S3 передаются через Kubernetes Secret `loweb-rustfs`; консоль и S3-порт не
  публикуются наружу (только `port-forward` на loopback). Не используйте дефолтные
  `rustfsadmin/rustfsadmin`.
- При отключении/смене пароля/удалении пользователя его сессии входа отзываются, сессия
  останавливается с предварительным flush в S3.

Ограничения безопасности: нет SSO/OIDC/MFA, нет авто-остановки по бездействию и квот на диск;
приложение в поде работает под root с RBAC на namespace (нужен для управления Pod'ами);
внутри сессионного контейнера остаётся терминал с passwordless `sudo` (особенность образа).
Не публикуйте приложение без TLS/аутентификации и не выдавайте ServiceAccount прав шире
namespace.

## Прод-чеклист

- Смените пароль администратора приложения и ключи RustFS (они не должны оставаться в переписке
  или значениях по умолчанию); секреты храните в Kubernetes Secret.
- Настройте TLS/Ingress (WebSocket + большие таймауты) на Service `loweb:8080`; не публикуйте
  RustFS console (`:9001`) и S3 (`:9000`) наружу. `port-forward` — временный доступ: после
  перезапуска Docker/WSL/сессии он пропадает.
- Организуйте бэкапы PVC `loweb-app-data` (SQLite), бакета/тома RustFS `loweb-rustfs-data` и
  документов; проверьте восстановление.
- Оцените ёмкость: на узле 12 CPU / 16 ГБ при лимите 2 CPU / 2 ГБ на сессию реально ~5–6 активных
  сессий; Pod приложения и RustFS сейчас по одному (единые точки отказа). Для многих
  пользователей нужны дополнительные ноды, распределённый RustFS, внешняя БД и несколько реплик.
- Добавьте мониторинг/алерты (метрики Kubernetes, ошибки S3/прокси, заполнение диска), регламент
  очистки PVC/S3 удалённых пользователей и idle timeout (сейчас нет).
- Учтите: SSO/MFA, антивирус загрузок, квоты и версионирование S3 не реализованы; приложение в
  Pod'е работает под root с RBAC namespace, внутри сессии есть терминал с sudo.

## Переменные окружения

| Переменная                                             | По умолчанию                     | Назначение                                                             |
| ------------------------------------------------------ | -------------------------------- | ---------------------------------------------------------------------- |
| `PORT`                                                 | `8080`                           | Порт HTTP-сервера                                                      |
| `HOST`                                                 | `127.0.0.1`                      | Адрес привязки (в Kubernetes — `0.0.0.0`)                              |
| `LO_ALLOWED_HOSTS`                                     | loopback                         | Разрешённые Host через запятую                                         |
| `LO_BACKEND`                                           | `docker` (в поде — `kubernetes`) | Бэкенд сессий: `docker`/`kubernetes`                                   |
| `LO_DATA_DIR`                                          | `./data`                         | Каталог SQLite                                                         |
| `LO_ADMIN_USER` / `LO_ADMIN_PASSWORD`                  | `admin` / генерируется           | Первый администратор                                                   |
| `LO_IMAGE`                                             | закреплённый digest (Docker)     | Образ сессионного контейнера/Poda                                      |
| `LO_LOCALE`                                            | `ru_RU.UTF-8`                    | Локаль LibreOffice                                                     |
| `LO_MAX_UPLOAD_MB`                                     | `200`                            | Лимит загрузки                                                         |
| `LO_SESSION_CPUS`                                      | `2`                              | Лимит CPU сессии (`0` — без лимита)                                    |
| `LO_SESSION_MEMORY`                                    | `2g`                             | Лимит RAM в Docker                                                     |
| `LO_SESSION_SHM`                                       | `512m`                           | `/dev/shm` в Docker                                                    |
| `LO_SESSION_PORT_MIN/MAX`                              | `31000/31999`                    | Порты контейнеров Docker на loopback                                   |
| `LO_SESSION_STORAGE`                                   | `2Gi`                            | Размер PVC на пользователя (Kubernetes)                                |
| `LO_SESSION_CPU_REQUEST` / `LO_SESSION_MEMORY_REQUEST` | `250m` / `512Mi`                 | Requests Pod'а                                                         |
| `LO_SESSION_K8S_MEMORY`                                | `2Gi`                            | Лимит памяти Pod'а (Kubernetes quantity)                               |
| `LO_K8S_NAMESPACE`                                     | из ServiceAccount / `default`    | Namespace для Pod'ов/PVC                                               |
| `LO_K8S_STORAGE_CLASS`                                 | класс по умолчанию               | StorageClass для PVC                                                   |
| `LO_K8S_IMAGE_PULL_POLICY`                             | `IfNotPresent`                   | `imagePullPolicy` сессионных Pod'ов                                    |
| `LO_SESSION_FRAME_ANCESTORS`                           | `self`                           | `SELKIES_FRAME_ANCESTORS` (iframe тот же origin)                       |
| `LO_DESKTOP_ORIGINS`                                   | localhost origin'ы приложения    | `SELKIES_ALLOWED_ORIGINS`                                              |
| `LO_SESSION_TTL_HOURS`                                 | `168`                            | Время жизни cookie-сессии                                              |
| `LO_COOKIE_SECURE`                                     | `false`                          | Всегда ставить `Secure` на cookie                                      |
| `LO_TRUST_PROXY`                                       | `false`                          | Доверять `X-Forwarded-Proto: https`                                    |
| `S3_ENDPOINT`                                          | пусто                            | URL S3 API RustFS (например `http://rustfs:9000`); пусто — S3 выключен |
| `S3_BUCKET`                                            | `loweb`                          | Бакет для документов (создаётся автоматически)                         |
| `S3_REGION`                                            | `us-east-1`                      | Регион S3-клиента                                                      |
| `S3_ACCESS_KEY` / `S3_SECRET_KEY`                      | пусто                            | Ключи доступа RustFS/S3                                                |

## Ограничения

- Один экземпляр приложения: SQLite на `ReadWriteOnce` PVC, стратегия `Recreate`; прокси всех
  сессий идёт через один Pod Bun. Для нескольких реплик нужны внешняя БД, shared storage и
  распределённый прокси/Ingress.
- RustFS развёрнут однонодовым на local-path PVC: нет репликации, отказоустойчивости и
  автоматических бэкапов; для прода используйте распределённый RustFS/нормальный StorageClass и
  бэкапы бакета `loweb`.
- S3-синхронизация использует эвристику «размер + mtime (секунды)»; при одновременном изменении
  одного файла с разных сторон возможен конфликт (одна активная сессия на пользователя снижает
  риск). После аварийной остановки Pod изменения в локальном PVC подхватываются при следующем
  старте сессии и выгружаются в S3.
- Нет авто-остановки сессий по бездействию (останавливает пользователь, админ или удаление
  пользователя); нет SSO/MFA, антивируса загрузок, квот на диск и версионирования S3.
- При удалении пользователя PVC `loweb-data-<id>` и объекты S3 `users/<id>/` остаются;
  очищайте их регламентом.
- Бэкап: PVC `loweb-app-data` (SQLite), бакет S3 `loweb` (документы), при необходимости PVC
  `loweb-rustfs-data`.
- Тестировался однонодовый k3s (v1.37) в WSL2/Docker; для большого продакшена нужны
  оркестратор сессий уровня SealSkin/VDI, внешний ingress с TLS, OIDC и мониторинг.

## Используемые проекты

| Проект                           | GitHub                                                    | Где используется                                                                     |
| -------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| LibreOffice                      | <https://github.com/LibreOffice/core>                     | Офисный движок Writer, Calc, Impress, Draw, Math и Base в сессионных Pod/контейнерах |
| LinuxServer.io LibreOffice       | <https://github.com/linuxserver/docker-libreoffice>       | Docker-образ `lscr.io/linuxserver/libreoffice` (LibreOffice + Selkies + Java)        |
| LinuxServer.io Baseimage Selkies | <https://github.com/linuxserver/docker-baseimage-selkies> | Трансляция рабочего стола Selkies, веб-клиент, s6-overlay в образе сессии            |
| RustFS                           | <https://github.com/rustfs/rustfs>                        | S3-совместимое хранилище документов (бакет `loweb`) и веб-консоль                    |
| Bun                              | <https://github.com/oven-sh/bun>                          | HTTP-сервер, работа с SQLite, S3-клиент, сборка/тесты TypeScript                     |
| TypeScript                       | <https://github.com/microsoft/TypeScript>                 | Типизация backend-кода (TypeScript 7)                                                |
| Kubernetes                       | <https://github.com/kubernetes/kubernetes>                | Оркестрация сессий: Pod, PVC, Service, Secret, ServiceAccount/RBAC                   |
| k3s                              | <https://github.com/k3s-io/k3s>                           | Kubernetes-кластер, на котором развёрнут прод-контур `loweb`                         |
| AWS SDK for JavaScript v3        | <https://github.com/aws/aws-sdk-js-v3>                    | S3-клиент `@aws-sdk/client-s3` для работы с RustFS                                   |
| Docker / Moby                    | <https://github.com/moby/moby>                            | Локальный Docker-бэкенд сессий, сборка образа приложения                             |

Дополнительно:

- `deploy/k8s.yaml` и `Dockerfile` — собственные файлы проекта; внешние Helm-чарты не используются.
- `kubectl` входит в поставку Kubernetes и устанавливается в образ приложения из
  `https://dl.k8s.io/release/`.
- Локальный запуск k3s в окружении разработки выполняется через `kiri-k8s`, но для продакшена
  рекомендуется обычный Linux-кластер Kubernetes/k3s.

## Почему не WASM

В исходниках LibreOffice 27.2.0.1
(`C:\Users\Dan\Downloads\libreoffice-27.2.0.1\libreoffice-27.2.0.1\static\README.wasm.md`)
WASM-сборка с Qt 5.15.2/Emscripten 4.0.10 собирает только Writer и экспериментальна. Официального
WASM-порта для Calc, Impress, Draw, Math и Base нет — поэтому используется трансляция реального
рабочего стола.

## Разработка и тесты

```bash
bun test                 # unit-тесты; интеграционные пропускаются без LO_TEST_URL
bun run typecheck
bun lint --no-script src test
bun fmt --no-script src test public/index.html

# Интеграционные тесты против работающего приложения (Docker или Kubernetes + S3):
$env:LO_TEST_URL = "http://127.0.0.1:8080"
$env:LO_TEST_ADMIN_USER = "admin"
$env:LO_TEST_ADMIN_PASSWORD = "<пароль администратора>"
bun test
```

Интеграционный тест создаёт двух временных пользователей, две сессии, проверяет изоляцию файлов,
path-прокси по cookie владельца, загрузку/скачивание/удаление, открытие/закрытие документов и
сохранение документа после остановки и повторного запуска сессии.
