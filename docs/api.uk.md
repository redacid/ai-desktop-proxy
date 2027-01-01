# Локальний API

Підключіть редактор, агент або скрипт до підписок Claude, ChatGPT і Gemini через **API**. Локальний ключ дає доступ до шлюзу. Для роботи з підпискою Claude окремий ключ Anthropic Console не потрібен.

[![Локальний API та профілі підписок](images/api.png)](images/api.png)

## Запуск і вхід

1. Увімкніть **API → Local API**. На комп’ютері сервер слухає `127.0.0.1:8879`. Він працює і в лотку, а після **Quit** зупиняється.
2. Виберіть **Your own login** для облікового запису CLI або **The app's login** для окремого профілю в `~/.config/ai-desktop-proxy/subscriptions/`. За потреби **Install** встановить CLI через npm у `~/.local` після підтвердження команди.
3. Для окремого профілю натисніть **Log in**. У Claude та Gemini відкрийте сторінку входу й вставте отриманий код у застосунок. Для Codex введіть код із застосунку на сторінці входу. **Log out** видаляє лише окремий вхід. Власний профіль змінюйте через CLI.
4. Переконайтеся, що бачите **logged in**. Вхід Claude через ключ API або `apiKeyHelper` не є входом за підпискою. Скопіюйте **Base URL** і **API key** у клієнт.

!!! warning "Ліміти підписки"
    Запити витрачають ліміти вашого облікового запису. Враховуйте умови провайдера щодо автоматизації й використовуйте шлюз для власної роботи.

## JetBrains AI Assistant і AIR

Для чату додайте в налаштуваннях моделей AI Assistant провайдера, сумісного з OpenAI. Вкажіть `http://127.0.0.1:8879/v1` і локальний ключ.

Для агента з підпискою Claude:

1. У **API** виберіть профіль Claude Code із входом **Claude Subscription**.
2. Увімкніть **JetBrains agents**. У меню агентів AI Assistant або AIR виберіть **Claude Agent (AI Desktop Proxy)**. Перший запуск потребує `npx`.
3. Почніть новий сеанс, оберіть **Auto** й перевірте `/status`. Агент передає локальний ключ окремо від даних підписки. Налаштування, навички й сеанси залежать від профілю.
4. Для ChatGPT виберіть **Codex (AI Desktop Proxy)**. Він запускає `npx --yes @agentclientprotocol/codex-acp` з конфігурацією в `~/.config/ai-desktop-proxy/jetbrains/codex`. Якщо модель IDE недоступна, використовується стандартна модель профілю.

Ці ACP-агенти додаються в `~/.jetbrains/acp.json` для IDE та вбудованого AIR від 2026.3. Для встановленого окремо AIR також використовується `~/.config/JetBrains/Air/acp.json`. Якщо встановили AIR пізніше, вимкніть і знову ввімкніть перемикач. Файли містять локальний ключ і доступні лише власнику. Зміна порту чи ключа оновлює записи. Вимкнення прибирає створені застосунком записи. Чужі записи й пошкоджені файли зберігаються.

**Вбудовані агенти.** В AIR відкрийте **Settings → AI → Air → Accounts**, додайте **Anthropic API Key** з локальним ключем і вкажіть **Advanced Options → Base URL** `http://127.0.0.1:8879/v1`. **Test Connection** перевіряє список моделей. Якщо агент AI Assistant залишається у **Preparing**, а журнал порожній, виберіть ACP-агента вище.

Для окремої оплати через Anthropic Console можна задати `ADP_ANTHROPIC_API_KEY` у середовищі застосунку й перезапустити його. Тоді кожен власник локального ключа зможе витрачати кошти цього API-акаунта. Залиште в IDE локальний ключ, виберіть модель `claude-…` і створіть сеанс. Агент має надсилати Anthropic Messages з полями перевірки дій на вказану адресу.

## Claude Code й Auto mode

Для [серверної перевірки дій](https://code.claude.com/docs/en/auto-mode-classifier-billing) увійдіть у Claude Code 2.1.278 або новіший за підпискою. Запишіть ключ із **API** у змінну середовища `ADP_KEY` і запустіть новий сеанс:

```bash
env -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_API_KEY \
  ANTHROPIC_BASE_URL=http://127.0.0.1:8879 \
  ANTHROPIC_CUSTOM_HEADERS="x-adp-api-key: $ADP_KEY" \
  claude --model claude-sonnet-4-6 --permission-mode auto
```

Приберіть перевизначення облікових даних шлюзу, `CLAUDE_CODE_AUTO_MODE_SERVER=0` та `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1`. У `/status` шукайте **Auto mode server: Enabled**. Доступність визначає Anthropic.

Прямий маршрут для `claude-…` приймає локальний ключ у `x-adp-api-key`, а токен підписки в `Authorization`. Для окремої оплати через API клієнт може надіслати ключ Anthropic у `x-api-key`. Запити Messages і підрахунку токенів ідуть на `api.anthropic.com` без headroom і налаштувань моделі шлюзу. Зберігаються `anthropic-beta`, `safeguards`, статус, події потоку, ідентифікатори викликів і `safeguard_results`. Список моделей також приймає `x-adp-api-key`.

Якщо ключ Anthropic на шлюзі не задано, локальний ключ у `Authorization: Bearer` або `x-api-key` використовує CLI. У цьому режимі кількість токенів для `count_tokens` оцінюється, а серверні рішення класифікатора не передаються.

## Методи та приклади

| Метод | Призначення |
|---|---|
| `GET /v1/models` | Доступні моделі. Заголовок `anthropic-version` вмикає формат Anthropic. |
| `POST /v1/chat/completions` | Відповідь у форматі OpenAI, зокрема потік із `"stream": true`. |
| `POST /v1/messages` | Anthropic Messages для Claude Code та Claude Agent. |
| `POST /v1/messages/count_tokens` | Підрахунок вхідних токенів. |
| `POST /v1/responses` | OpenAI Responses для Codex. |
| `GET /docs` | Swagger UI. Натисніть **Authorize**, введіть ключ і виберіть **Try it out** для реального запиту. |
| `GET /openapi.json` | Схема OpenAPI 3.1 для імпорту. Без ключа наведено приклади моделей, з ключем — доступні моделі. |

**Docs** відкриває `http://127.0.0.1:8879/docs`. Swagger UI потребує доступу до jsDelivr. Схема JSON працює локально.

### curl і Python

Для curl задайте `AI_DESKTOP_PROXY_KEY` у середовищі. У прикладі Python замініть `<key from the API tab>` локальним ключем.

```bash
curl http://127.0.0.1:8879/v1/chat/completions \
  -H "Authorization: Bearer $AI_DESKTOP_PROXY_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "claude/sonnet", "messages": [{"role": "user", "content": "Hello"}]}'
```

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8879/v1", api_key="<key from the API tab>")
reply = client.chat.completions.create(model="codex", messages=[{"role": "user", "content": "Hello"}])
print(reply.choices[0].message.content)
```

### Claude Code через CLI

Задайте локальний ключ у змінній `ADP_KEY`.

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:8879 ANTHROPIC_AUTH_TOKEN="$ADP_KEY" claude --model claude-sonnet-4-6
```

### Codex

Задайте `ADP_KEY` у середовищі й додайте до `~/.codex/config.toml`:

```toml
model_provider = "adp"

[model_providers.adp]
name = "AI Desktop Proxy"
base_url = "http://127.0.0.1:8879/v1"
wire_api = "responses"
env_key = "ADP_KEY"
```

## Моделі й обмеження CLI

| Підписка | Назви моделей |
|---|---|
| Claude Pro або Max | `claude/sonnet`, `claude/opus`, `claude/haiku` |
| ChatGPT | `codex/<model>` зі списку вашого облікового запису |
| Google | `gemini/auto`, `gemini/pro`, `gemini/flash`, `gemini/flash-lite` |

Для `claude`, `codex` або `gemini` діє **Default model** із **Model settings** або вибір CLI. Підтримуються імена агентів `claude-…`, `gpt-…`, `o…`, `codex-…` і `gemini-…`. Суфікс `[1m]` відкидається.

**Reasoning** задає рівень міркування Claude й Codex. Для Codex також є **Verbosity** та **Fast**, що швидше витрачає ліміти. **Tool default** залишає вибір CLI. Перевірте сумісність рівня міркування з моделлю. Параметри запиту `temperature`, `max_tokens` і `reasoning_effort` у режимі CLI ігноруються.

Застосунок запускає CLI в окремій порожній теці без власних інструментів, розширень і ключів API із середовища. Запуск додає кілька секунд. Одночасно виконуються до чотирьох запитів, решта очікують. Коли проксі активний, CLI використовують його. Claude передає текст поступово, Codex і Gemini повертають відповідь цілком. Gemini не повідомляє кількість токенів.

### Функції й зображення

Claude і Codex приймають `tools`. Після `finish_reason: "tool_calls"` клієнт виконує функції зі своїми дозволами й повертає історію з повідомленням `role: "tool"` для кожного виклику. Шлюз надає CLI лише функції клієнта через MCP. Після десяти хвилин очікування процес зупиняється. Наступний запит відновлює контекст із надісланої історії.

Для зображень використовуйте `image_url` з даними PNG, JPEG, GIF або WebP у base64:

```json
{"role": "user", "content": [
  {"type": "text", "text": "What is on this screenshot?"},
  {"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0KG…"}}
]}
```

Максимальний розмір запиту — 32 МБ. Посилання HTTPS, аудіо й файлові частини не підтримуються. Codex отримує тимчасові вкладення, які видаляються після запиту. Gemini не підтримує зображення й функції через цей шлюз.

**Помилки CLI** — `401` для неправильного ключа або відсутнього входу, `404` для невідомої моделі, `429` для вичерпаного ліміту, `503` для відсутнього CLI, `504` після десяти хвилин очікування й `502` для інших помилок. Останню помилку видно на вкладці API.

## Мовлення: розпізнавання й синтез

Картка **Audio** на вкладці API відповідає на запити OpenAI до мовлення одним із двох рушіїв, вибраних у **Answered by**: **Local: Whisper and Piper** (розпізнавання Whisper і, якщо вибрано голос, синтез Piper) або **VoiceStudioRed** (розпізнавання й синтез через власний API VoiceStudioRed).

### Local Whisper

`POST /v1/audio/transcriptions` працює як speech-to-text OpenAI, але відповідає локальна модель Whisper (faster-whisper через uv). Аудіо не залишає комп’ютер, підписки не використовуються. Увімкніть **Audio** на вкладці API з цим рушієм і оберіть модель; до того ендпойнт повертає `404`. Під час увімкнення або зміни моделі застосунок показує команду й після підтвердження один раз завантажує faster-whisper і модель у `~/.cache/huggingface`. Потрібен [uv](https://docs.astral.sh/uv/getting-started/installation/); якщо його немає, застосунок запропонує інструкцію зі встановлення.

```bash
curl http://127.0.0.1:8879/v1/audio/transcriptions -H "Authorization: Bearer $KEY" \
  -F file=@note.m4a -F model=whisper-1 -F language=uk
```

Поле `model` ігнорується: відповідає модель, обрана на вкладці API. **Language** на картці задає мову для всіх запитів; з **Auto** береться мова із запиту або Whisper визначає її сам і може сплутати українську з російською, тому краще вказати мову явно. **Runs on** обирає CPU (з кількістю потоків **CPU threads**, типово 4) або відеокарту NVIDIA через CUDA (потрібен драйвер NVIDIA; вибір один раз завантажує бібліотеки CUDA, близько 1 ГБ). Відеокарти Intel і AMD faster-whisper не підтримує. Підтримуються `language`, `prompt`, `temperature` і `response_format`: `json`, `text`, `srt`, `vtt`, `verbose_json` (слова — з `timestamp_granularities[]=word`). Запити обробляються по одному. Для української краще `large-v3-turbo` або `medium`. 

### Local Piper

Якщо вибрано локальний рушій і **Voice (Piper)**, `POST /v1/audio/speech` озвучує [Piper](https://github.com/OHF-Voice/piper1-gpl) на цьому комп’ютері. Після вибору голосу застосунок показує команду й після підтвердження один раз завантажує Piper і голос (20–120 МБ). Українські голоси: Lada, Tetiana, Mykyta, Oleksa та триголосий `ukrainian_tts`. Говорить голос із картки, поля `voice` і `model` запиту ігноруються. Формати: `mp3` (типово), `opus`, `aac`, `flac`, `wav`, `pcm`; усі, крім `wav`, потребують ffmpeg. `speed` — від 0,25 до 4. Без вибраного голосу ендпойнт повертає `404`.

### VoiceStudioRed

З рушієм **VoiceStudioRed** застосунок пересилає `POST /v1/audio/transcriptions` і `POST /v1/audio/speech` на **Address** з картки (`http://127.0.0.1:3900` для настільного застосунку або HTTPS-адреса пода RunPod), разом з **API key**, якщо VoiceStudioRed його вимагає. Нічого не встановлюється; VoiceStudioRed має працювати. Поле `model` замінюється на `whisper-1` або `tts-1` — псевдоніми активних у VoiceStudioRed рушіїв (рушії, моделі й голоси обирайте в самому VoiceStudioRed), а **Language** з картки замінює мову із запиту.

```bash
curl http://127.0.0.1:8879/v1/audio/speech -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"input": "Привіт!", "voice": "default", "response_format": "mp3"}' -o hello.mp3
```

Якщо VoiceStudioRed не відповідає, API повертає `502`. Журнал запитів показує аудіо як тип і розмір.

## Журнал API

[![Потоковий запит Claude та список моделей](images/requests.png)](images/requests.png)

Увімкніть **Requests → Requests to the local API** перед запитом. Журнал тримає в пам’яті до 100 записів за останні 10 хвилин. Натисніть рядок, щоб переглянути запит і відповідь або події потоку. Тіла обрізаються після 256 КіБ. **Format and colour JSON** форматує JSON, **Text with line breaks** розгортає переноси рядків.

**Answered by** показує підписку, фактичну модель і маршрут. Для прямих відповідей Claude показуються дані Anthropic, зокрема з потоку. Прочерк означає відсутність даних. `GET /v1/models` не генерує відповідь моделі, а `count_tokens` рахує лише вхід.

Журнал початково вимкнений. Він не зберігає заголовків, але тіла можуть містити код і приватні повідомлення. Вимкнення очищає журнал.

## Захист доступу

Зберігайте локальний ключ із `~/.config/ai-desktop-proxy/state.json` у таємниці. **New key** одразу скасовує старий ключ. Документація й схема доступні без авторизації. Для решти методів потрібен ключ. Сервер перевіряє адресу хоста й повертає `421` для сторонніх імен. Для [контейнера](kubernetes.uk.md) додатково дозволені відповідні імена Service та Ingress. Для віддаленого доступу використовуйте HTTPS.

[Сховище для агентів](agent-vault.uk.md) за адресою `/mcp/vault` має власний ключ: ключ API його не відкриває. **Give the vault to API requests** на його картці це змінює: Claude Code або Codex, що відповідає на запит, зможе користуватися сховищем.
