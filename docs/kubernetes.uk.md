# Kubernetes і контейнери

Серверна збірка відкриває **Overview**, **Savings**, **API**, **Requests** і **Settings** у браузері. Вебінтерфейс на порту 8080 потребує входу. [API](api.uk.md) на порту 8879 використовує окремий ключ.

В образі `ghcr.io/redacid/ai-desktop-proxy:<version>` є Claude Code, Codex CLI й Gemini CLI. Кожен випуск також має тег `latest`. Щоб оновити застосунок, змініть версію образу. Том `/data` містить налаштування, ключ API, входи в підписки, сертифікат mitmproxy й додатково встановлені служби. Після втрати тому доведеться ввійти знову й замінити ключ у клієнтах.

## Встановлення через Helm

```bash
helm install adp oci://ghcr.io/redacid/charts/ai-desktop-proxy --namespace ai --create-namespace
```

За замовчуванням створюються Deployment з одним подом, том на 10 ГіБ, два Service й Secret із випадковим паролем. Для доступу без Ingress відкрийте тунель:

```bash
kubectl -n ai port-forward svc/adp-ai-desktop-proxy-web 8080:8080
```

В іншому терміналі отримайте пароль і відкрийте `http://127.0.0.1:8080`:

```bash
kubectl -n ai get secret adp-ai-desktop-proxy-web -o jsonpath='{.data.password}' | base64 -d; echo
```

### Окремі Ingress

Для вебінтерфейсу та API можна окремо задати домени, TLS і правила доступу. Приклад `values.yaml` для ingress-nginx і cert-manager:

```yaml
web:
  ingress:
    enabled: true
    className: nginx
    annotations:
      cert-manager.io/cluster-issuer: letsencrypt
      nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
    hosts:
      - host: proxy.example.com
        paths: [{ path: /, pathType: Prefix }]
    tls:
      - secretName: proxy-example-com-tls
        hosts: [proxy.example.com]
api:
  ingress:
    enabled: true
    className: nginx
    annotations:
      cert-manager.io/cluster-issuer: letsencrypt
      nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
      nginx.ingress.kubernetes.io/proxy-body-size: 32m
    hosts:
      - host: api.example.com
        paths: [{ path: /, pathType: Prefix }]
    tls:
      - secretName: api-example-com-tls
        hosts: [api.example.com]
```

```bash
helm upgrade --install adp oci://ghcr.io/redacid/charts/ai-desktop-proxy -n ai -f values.yaml
```

Збільшений час очікування потрібен для довгих відповідей і потокових оновлень, а розмір тіла — для зображень.

### Параметри чарта

| Параметр | Призначення |
|---|---|
| `image.tag` | Версія образу, початково версія чарта |
| `web.auth.enabled` | Вхід за паролем, початково увімкнено |
| `web.auth.existingSecret`, `web.auth.secretKey` | Власний Secret і назва ключа, типово `password` |
| `web.auth.password` | Пароль для Secret. Порожнє значення генерує випадковий пароль, який зберігається після оновлень |
| `web.ingress.*`, `api.ingress.*` | `className`, `annotations`, `hosts` і `tls`. Початково вимкнено |
| `web.service.*`, `api.service.*` | Тип, порт і анотації. Типово ClusterIP на 8080 та 8879 |
| `api.port` | 8879, має збігатися з портом у вкладці API |
| `api.allowedHosts`, `web.allowedHosts` | Додаткові дозволені імена хостів |
| `api.publicUrl` | Адреса на вкладці API, типово перший хост Ingress для API |
| `persistence.size`, `persistence.storageClass`, `persistence.existingClaim` | Розмір, клас сховища або наявний PVC |
| `resources` | Запит 256 МіБ, ліміт 4 ГіБ. Врахуйте до чотирьох процесів CLI й додаткову пам’ять для headroom |
| `vault.enabled`, `vault.url`, `vault.existingSecret`, `vault.write`, `vault.autoApprove`, `vault.apiRequests` | [Сховище для агентів](agent-vault.uk.md#у-kubernetes): записи, якими агенти користуються, не бачачи паролів |
| `extraEnv` | Додаткові змінні середовища, наприклад `HTTPS_PROXY` |

Через `helm.sh/resource-policy: keep` команда `helm uninstall` залишає PVC разом із даними входу. Видаліть його окремо, коли дані більше не потрібні.

## Перший вхід

1. Увійдіть із паролем із Secret. Сеанс діє сім днів або до **Sign out**.
2. На вкладці **API** увійдіть у потрібні підписки. У контейнері використовується окремий профіль застосунку.
3. Скопіюйте **Base URL** і **API key** у клієнт. В інших подах доступна адреса `http://adp-ai-desktop-proxy-api.ai.svc:8879/v1`.
4. За потреби встановіть mitmproxy та headroom з **Overview**. Замість mitmproxy можна вибрати **Built in (new)** у **Settings → Proxy**, його не треба встановлювати. Підтвердьте дію в браузері. Без відкритої вкладки дія, яка потребує підтвердження, скасовується.

**routed** означає, що CLI використовує запущений проксі, **direct** — пряме підключення. Перемикачів маршрутизації настільних клієнтів тут немає.

## Доступ і дозволені хости

Для єдиного входу через oauth2-proxy додайте анотації у `web.ingress.annotations`. Залиште пароль другим етапом. Вимикайте його через `web.auth.enabled=false` лише якщо система входу захищає всі шляхи до Service, включно з доступом із кластера.

API й вебінтерфейс окремо перевіряють імена хостів. Дозволено `127.0.0.1`, `localhost`, власні імена Ingress і Service, включно з іменами простору та кластера, а також відповідний список `allowedHosts`. Для невідомого хоста сервер повертає `421`.

## Docker без Kubernetes

```bash
docker run -d --name ai-desktop-proxy -p 127.0.0.1:8080:8080 -p 127.0.0.1:8879:8879 \
  -v ai-desktop-proxy:/data -e ADP_WEB_PASSWORD='a-long-random-password' \
  ghcr.io/redacid/ai-desktop-proxy:latest
```

| Змінна | Призначення |
|---|---|
| `ADP_WEB_PASSWORD` або `ADP_WEB_PASSWORD_FILE` | Пароль або шлях до файлу з ним |
| `ADP_WEB_AUTH` | `none` вимикає вхід. Застосовуйте лише за наявності зовнішнього захисту |
| `ADP_WEB_HOST`, `ADP_WEB_PORT` | Адреса й порт вебінтерфейсу, типово `0.0.0.0:8080` |
| `ADP_API_HOST` | Адреса API, в образі `0.0.0.0` |
| `ADP_WEB_ALLOWED_HOSTS`, `ADP_API_ALLOWED_HOSTS` | Додаткові імена хостів через кому |
| `ADP_API_PUBLIC_URL` | Адреса, яку показує вкладка API |

## Обмеження

Використовуйте лише один под для запису в том. На вкладці Tools доступні [Shared rules](tools.uk.md#shared-rules-спільні-правила), MarkItDown, Context7 і Basic Memory (нотатки в `/data/basic-memory`): для Claude Code та Codex у контейнері, а з перемикачем **MCP servers for API requests** на вкладці API — і [для запитів API](tools.uk.md#mcp-сервери-для-запитів-api). MarkItDown і Basic Memory завантажують у том приблизно по 0,6 ГБ. Керування конфігураціями настільних клієнтів, автозапуск і вбудоване оновлення доступні в настільній версії. Вхід Gemini CLI інтерактивний і залежить від версії. Для серверних перевірок [Auto mode](api.uk.md#claude-code-й-auto-mode) потрібен прямий маршрут Claude.
