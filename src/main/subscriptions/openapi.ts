/**
 * OpenAPI 3.1 description of the local API, and a Swagger UI page for it. Both are served without the key
 * (they hold no secrets); "Try it out" in Swagger UI asks for the key through its Authorize button.
 */

import { NATIVE_GATEWAY_KEY_HEADER } from './anthropic-upstream'

/** Swagger UI from jsDelivr, pinned and checked with Subresource Integrity, so the app ships no copy of it. */
const SWAGGER_UI = 'https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14'
const SWAGGER_CSS_SRI = 'sha384-wxLW6kwyHktdDGr6Pv1zgm/VGJh99lfUbzSn6HNHBENZlCN7W602k9VkGdxuFvPn'
const SWAGGER_JS_SRI = 'sha384-wmyclcVGX/WhUkdkATwhaK1X1JtiNrr2EoYJ+diV3vj4v6OC5yCeSu+yW13SYJep'

const error = { $ref: '#/components/responses/Error' }
/** The errors of the agent formats, as they come before anything is streamed. */
const agentErrors = {
  400: error,
  401: { ...error, description: 'Wrong key, or the subscription is not logged in' },
  404: { ...error, description: 'Unknown model' },
  429: { ...error, description: "The subscription's usage limit is reached" },
  502: { ...error, description: 'The tool failed' }
}

const anthropicHeaders = [
  { name: 'anthropic-beta', in: 'header', schema: { type: 'string' }, description: 'Forwarded unchanged in native mode, including the Auto mode capability.' },
  { name: 'anthropic-version', in: 'header', schema: { type: 'string' }, description: 'Forwarded in native mode. Defaults to 2023-06-01.' }
]

const nativeAnthropic = 'A gateway configured with ADP_ANTHROPIC_API_KEY also forwards native Claude model requests with ordinary local authentication. With the local key in `x-adp-api-key` and a native `claude-…` model ID, the full JSON request goes directly to Anthropic. '
  + 'Claude Code supplies its own Claude login bearer token or Anthropic API key. '
  + 'Anthropic response bodies, statuses and streaming events are relayed, including `safeguard_results` and tool-use IDs.'

const upstreamError = { description: 'Native mode can return other Anthropic statuses with their original error bodies.' }

/** The spec, with the models the API accepts right now as the `model` field's examples. */
export function openApiSpec(baseUrl: string, version: string, models: string[]): object {
  const example = models.find((m) => m.startsWith('claude/')) ?? models[0] ?? 'claude/sonnet'
  return {
    openapi: '3.1.0',
    info: {
      title: 'AI Desktop Proxy local API',
      version,
      description: 'OpenAI-compatible API on this computer. By default, requests are answered by a subscription\'s own command-line tool '
        + '(Claude Code, Codex CLI, Gemini CLI) with the account it is logged in with. '
        + 'Function calling (`tools`) and images (`image_url` parts with base64 `data:` URLs) work with `claude` and `codex` models; '
        + 'audio and files are refused. '
        + 'Sampling options such as `temperature` and `max_tokens` are accepted and ignored.\n\n'
        + 'Coding agents get the formats they speak: `/messages` (Anthropic Messages, for Claude Code) and `/responses` '
        + '(OpenAI Responses, for Codex). There the key may also go in `x-api-key`, and providers\' model names '
        + '(`claude-…`, `gpt-…`) are accepted besides `claude/…` and `codex/…`.',
      license: { name: 'MIT', url: 'https://github.com/redacid/ai-desktop-proxy/blob/main/LICENSE' }
    },
    externalDocs: { description: 'User guide', url: 'https://redacid.github.io/ai-desktop-proxy/api/' },
    servers: [{ url: baseUrl }],
    security: [{ bearer: [] }],
    paths: {
      '/models': {
        get: {
          security: [{ bearer: [] }, { apiKey: [] }, { nativeGatewayKey: [] }],
          operationId: 'listModels',
          parameters: [{ name: 'anthropic-version', in: 'header', schema: { type: 'string' }, description: 'With a configured gateway Anthropic key and ordinary local authentication, returns the upstream model list.' }],
          tags: ['OpenAI-compatible'],
          summary: 'Models of the installed, logged-in subscriptions',
          description: 'With an `anthropic-version` header the list has the Anthropic Models API shape (`AnthropicModelList`); '
            + 'every id there works as the `model` of POST /messages.',
          responses: {
            200: {
              description: 'Models',
              content: { 'application/json': { schema: { oneOf: [{ $ref: '#/components/schemas/ModelList' }, { $ref: '#/components/schemas/AnthropicModelList' }] } } }
            },
            401: error
          }
        }
      },
      '/chat/completions': {
        post: {
          operationId: 'createChatCompletion',
          tags: ['OpenAI-compatible'],
          summary: 'Answer a conversation',
          description: 'With `stream: true` the answer comes as server-sent events (`chat.completion.chunk` objects, then `data: [DONE]`). '
            + 'Claude Code streams as it writes; Codex CLI and Gemini CLI send the whole answer at the end.\n\n'
            + 'With `tools` (claude and codex models), a model that calls a function ends its answer with `finish_reason: "tool_calls"`. '
            + 'Run the functions and send the conversation again with the assistant message and one `role: "tool"` message per call '
            + '(its `tool_call_id`); the same tool process carries on. Results not sent within 10 minutes end the session, and the '
            + 'next request starts a new one from the whole conversation.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ChatCompletionRequest' },
                example: { model: example, messages: [{ role: 'system', content: 'Answer briefly.' }, { role: 'user', content: 'Hello' }] }
              }
            }
          },
          responses: {
            200: {
              description: 'The answer',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/ChatCompletion' } },
                'text/event-stream': { schema: { type: 'string', description: 'Lines `data: <ChatCompletionChunk JSON>`, ending with `data: [DONE]`' } }
              }
            },
            400: error,
            401: { ...error, description: 'Wrong key, or the subscription is not logged in (`code: not_logged_in`)' },
            404: { ...error, description: 'Unknown model' },
            429: { ...error, description: "The subscription's usage limit is reached" },
            502: { ...error, description: 'The tool failed' },
            503: { ...error, description: 'The tool is not installed' },
            504: { ...error, description: 'No answer within 10 minutes' }
          }
        }
      },
      '/messages': {
        post: {
          operationId: 'createMessage',
          tags: ['Coding agents'],
          summary: 'Answer a conversation in the Anthropic Messages format',
          description: 'For Claude Code and agents built on it (JetBrains\' Claude Agent). The model is `claude/…` or a Claude model name '
            + '(`claude-sonnet-4-6`). `tools` are the client\'s tools: a call comes back as a `tool_use` block with `stop_reason: "tool_use"`, '
            + 'and the next request\'s `tool_result` blocks continue the same tool process. With `stream: true` the answer is Anthropic\'s '
            + 'event stream (`message_start`, `content_block_*`, `message_delta`, `message_stop`). The provider\'s server tools '
            + '(web search and the like), thinking and cache settings are ignored on the subscription route. ' + nativeAnthropic,
          parameters: anthropicHeaders,
          security: [{ bearer: [] }, { apiKey: [] }, { nativeGatewayKey: [], bearer: [] }, { nativeGatewayKey: [], apiKey: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/MessagesRequest' },
                example: { model: 'claude-sonnet-4-6', max_tokens: 1024, system: 'Answer briefly.', messages: [{ role: 'user', content: 'Hello' }] }
              }
            }
          },
          responses: {
            200: {
              description: 'The answer',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/MessagesResponse' } },
                'text/event-stream': { schema: { type: 'string', description: 'Anthropic events: `event: <type>` and `data: <JSON>`' } }
              }
            },
            ...agentErrors,
            default: upstreamError
          }
        }
      },
      '/messages/count_tokens': {
        post: {
          operationId: 'countMessageTokens',
          tags: ['Coding agents'],
          summary: 'Count the input tokens of a Messages request',
          description: 'The subscription route estimates about four characters a token. ' + nativeAnthropic,
          parameters: anthropicHeaders,
          security: [{ bearer: [] }, { apiKey: [] }, { nativeGatewayKey: [], bearer: [] }, { nativeGatewayKey: [], apiKey: [] }],
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/MessagesRequest' } } } },
          responses: {
            200: { description: 'The estimate', content: { 'application/json': { schema: { type: 'object', required: ['input_tokens'], properties: { input_tokens: { type: 'integer' } } } } } },
            400: error,
            401: error,
            502: { description: 'Could not reach the Anthropic API' },
            default: upstreamError
          }
        }
      },
      '/responses': {
        post: {
          operationId: 'createResponse',
          tags: ['Coding agents'],
          summary: 'Answer a conversation in the OpenAI Responses format',
          description: 'For Codex (also as the agent of JetBrains IDEs). The model is `codex/…`, `claude/…` or an OpenAI model name '
            + '(`gpt-…`). The whole conversation goes in `input` each time (`store` is not supported). `function` and free-form `custom` tools, '
            + 'also inside namespaces of an `additional_tools` input item, are the client\'s: a call comes back as a `function_call` or '
            + '`custom_tool_call` output item, and the next request\'s `function_call_output` / `custom_tool_call_output` items continue '
            + 'the same tool process. With `stream: true` the answer is the Responses event stream (`response.created` … `response.completed`). '
            + 'Provider tools such as `web_search` are left out.',
          security: [{ bearer: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ResponsesRequest' },
                example: { model: 'codex', instructions: 'Answer briefly.', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] }] }
              }
            }
          },
          responses: {
            200: {
              description: 'The answer',
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/Response' } },
                'text/event-stream': { schema: { type: 'string', description: 'Responses events: `event: <type>` and `data: <JSON>`' } }
              }
            },
            ...agentErrors
          }
        }
      },
      '/audio/transcriptions': {
        post: {
          operationId: 'createTranscription',
          tags: ['OpenAI-compatible'],
          summary: 'Transcribe audio with the local Whisper or VoiceStudioRed',
          description: 'OpenAI\'s speech-to-text, answered by the engine chosen under **Audio** on the API tab: faster-whisper on this '
            + 'computer with the model chosen there, or VoiceStudioRed\'s own API with the engine active in it (the request\'s `model` '
            + 'is ignored either way). Off until **Audio** is turned on there; then 404. A language set there replaces the request\'s. '
            + 'Whisper transcribes one recording at a time; others wait. `verbose_json` gives segments, and words with '
            + '`timestamp_granularities[]=word`.',
          security: [{ bearer: [] }],
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: {
                  type: 'object',
                  required: ['file'],
                  properties: {
                    file: { type: 'string', format: 'binary', description: 'The audio: any format ffmpeg reads (mp3, wav, m4a, webm, ogg, flac…), up to 32 MiB' },
                    model: { type: 'string', description: 'Ignored (logged only); e.g. whisper-1', examples: ['whisper-1'] },
                    language: { type: 'string', description: 'ISO-639-1 code; detected when left out', examples: ['uk'] },
                    prompt: { type: 'string', description: 'Text that guides spelling and style' },
                    response_format: { type: 'string', enum: ['json', 'text', 'srt', 'verbose_json', 'vtt'], default: 'json' },
                    temperature: { type: 'number', minimum: 0, maximum: 1 },
                    'timestamp_granularities[]': { type: 'array', items: { type: 'string', enum: ['segment', 'word'] } }
                  }
                }
              }
            }
          },
          responses: {
            200: {
              description: 'The transcript',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['text'],
                    properties: {
                      text: { type: 'string' },
                      task: { type: 'string', description: 'verbose_json only' },
                      language: { type: 'string', description: 'verbose_json only: the detected or given language code' },
                      duration: { type: 'number', description: 'verbose_json only: seconds' },
                      segments: { type: 'array', items: { type: 'object' }, description: 'verbose_json only' },
                      words: { type: 'array', items: { type: 'object' }, description: 'verbose_json with word timestamps only' }
                    }
                  }
                },
                'text/plain': { schema: { type: 'string', description: 'text, srt or vtt' } }
              }
            },
            400: error,
            401: error,
            404: error,
            500: error,
            502: error
          }
        }
      },
      '/audio/speech': {
        post: {
          operationId: 'createSpeech',
          tags: ['OpenAI-compatible'],
          summary: 'Speak text with Piper or VoiceStudioRed',
          description: 'OpenAI\'s text-to-speech, by the engine under **Audio** on the API tab. Local: Piper speaks with the voice '
            + 'chosen there (the request\'s `voice` and `model` are ignored; 404 while no voice is chosen); whole files only, and '
            + 'formats other than `wav` need ffmpeg. VoiceStudioRed: the request goes on as sent, with `model` replaced by `tts-1`, '
            + 'its alias for the active engine; `voice` is a VoiceStudioRed voice profile, `default`, or an OpenAI voice name it maps, '
            + 'and `stream_format: "sse"` gives its event stream.',
          security: [{ bearer: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['input'],
                  properties: {
                    input: { type: 'string', description: 'The text to speak' },
                    model: { type: 'string', description: 'Ignored: the engine set on the API tab speaks', examples: ['tts-1'] },
                    voice: { type: 'string', description: 'VoiceStudioRed: voice profile id or name, default, or an OpenAI voice name. Piper: ignored', examples: ['default'] },
                    response_format: { type: 'string', enum: ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'], default: 'mp3' },
                    speed: { type: 'number', minimum: 0.25, maximum: 4 },
                    instructions: { type: 'string' },
                    stream_format: { type: 'string', enum: ['audio', 'sse'] }
                  }
                },
                example: { input: 'Привіт!', voice: 'default', response_format: 'mp3' }
              }
            }
          },
          responses: {
            200: { description: 'The audio', content: { 'audio/mpeg': { schema: { type: 'string', format: 'binary' } }, 'text/event-stream': { schema: { type: 'string' } } } },
            400: error,
            401: error,
            404: error,
            500: error,
            502: error
          }
        }
      },
      '/mcp/vault': {
        servers: [{ url: baseUrl.replace(/\/v1$/, '') }],
        post: {
          operationId: 'agentsVault',
          tags: ['Agents'],
          summary: "MCP server of the agents' vault",
          description: 'For MCP clients (streamable HTTP, JSON responses), with the key from the Agents\' vault card, not the API key. Its tools: '
            + '`list_accounts` lists the accounts without secrets; `http_request` sends a request to an address saved in an account, with '
            + 'placeholders such as `{{password}}` filled in and hidden in the answer. `add_account`, `add_account_template`, `update_account` and `add_ssh_key` are there when the user lets agents change the vault. The agents that answer `/v1` requests get the vault only when the user turns that on. 404 while the vault is off.',
          requestBody: {
            required: true,
            content: { 'application/json': {
              schema: {
                type: 'object',
                required: ['jsonrpc', 'method'],
                properties: {
                  jsonrpc: { const: '2.0' }, id: { type: ['string', 'integer'] },
                  method: { type: 'string', enum: ['initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/call'] }, params: { type: 'object' }
                }
              },
              example: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_accounts', arguments: {} } }
            } }
          },
          responses: {
            200: { description: 'The JSON-RPC answer; a failed tool call has `result.isError`', content: { 'application/json': { schema: { type: 'object' } } } },
            202: { description: 'A notification was accepted' },
            400: { description: 'Not a JSON-RPC message, or larger than 1 MB' },
            401: { ...error, description: 'Wrong vault key' },
            404: { ...error, description: 'The vault is off' }
          }
        }
      }
    },
    components: {
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', description: 'Local API key, or the Claude login token when used with x-adp-api-key' },
        apiKey: { type: 'apiKey', in: 'header', name: 'x-api-key', description: 'Local API key, or the Anthropic API key when used with x-adp-api-key' },
        nativeGatewayKey: { type: 'apiKey', in: 'header', name: NATIVE_GATEWAY_KEY_HEADER, description: 'Local API key for native Anthropic forwarding' }
      },
      responses: {
        Error: { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } }
      },
      schemas: {
        MessagesRequest: {
          type: 'object',
          required: ['model', 'messages'],
          properties: {
            model: { type: 'string', examples: ['claude-sonnet-4-6', 'claude/opus'] },
            system: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'object', properties: { type: { const: 'text' }, text: { type: 'string' } } } }] },
            messages: {
              type: 'array',
              items: {
                type: 'object',
                required: ['role', 'content'],
                properties: {
                  role: { type: 'string', enum: ['user', 'assistant', 'system'], description: '`system` messages (newer Claude Code sends them) join the system prompt' },
                  content: {
                    oneOf: [{ type: 'string' }, {
                      type: 'array',
                      description: 'Blocks: `text`, `image` (base64 source), `tool_use`, `tool_result`; others are skipped',
                      items: { type: 'object', required: ['type'], properties: { type: { type: 'string', enum: ['text', 'image', 'tool_use', 'tool_result'] } } }
                    }]
                  }
                }
              }
            },
            tools: {
              type: 'array',
              items: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, description: { type: 'string' }, input_schema: { type: 'object' } } }
            },
            tool_choice: { type: 'object', description: '`{"type": "none"}` offers no tools; other choices are left to the model' },
            stream: { type: 'boolean', default: false },
            max_tokens: { type: 'integer', description: 'Used by Anthropic in native mode and ignored by the subscription route' },
            safeguards: { description: 'Claude Code classifier request data, forwarded unchanged in native mode' }
          }
        },
        MessagesResponse: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            type: { const: 'message' },
            role: { const: 'assistant' },
            model: { type: 'string' },
            content: {
              type: 'array',
              items: { type: 'object', properties: { type: { type: 'string', enum: ['text', 'tool_use'] }, text: { type: 'string' }, id: { type: 'string' }, name: { type: 'string' }, input: { type: 'object' } } }
            },
            stop_reason: { type: 'string', enum: ['end_turn', 'max_tokens', 'tool_use'] },
            safeguard_results: { description: 'Classifier verdicts from Anthropic in native mode' },
            usage: { type: 'object', properties: { input_tokens: { type: 'integer' }, output_tokens: { type: 'integer' } } }
          }
        },
        ResponsesRequest: {
          type: 'object',
          required: ['model', 'input'],
          properties: {
            model: { type: 'string', examples: ['codex', 'gpt-5.5', 'claude/sonnet'] },
            instructions: { type: 'string' },
            input: {
              oneOf: [{ type: 'string' }, {
                type: 'array',
                description: 'Items: `message`, `function_call`, `function_call_output`, `custom_tool_call`, `custom_tool_call_output`, '
                  + '`additional_tools`; reasoning and other provider items are skipped',
                items: { type: 'object', properties: { type: { type: 'string' }, role: { type: 'string' } } }
              }]
            },
            tools: {
              type: 'array',
              description: '`function`, `custom` (free-form, e.g. apply_patch) and `namespace` tools; provider tools are left out',
              items: { type: 'object', required: ['type'], properties: { type: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' }, parameters: { type: 'object' } } }
            },
            tool_choice: { description: '`"none"` offers no tools; other choices are left to the model' },
            stream: { type: 'boolean', default: false }
          }
        },
        Response: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            object: { const: 'response' },
            status: { type: 'string', enum: ['completed', 'incomplete', 'failed'] },
            model: { type: 'string' },
            output: {
              type: 'array',
              items: { type: 'object', properties: { type: { type: 'string', enum: ['message', 'function_call', 'custom_tool_call'] }, call_id: { type: 'string' }, name: { type: 'string' }, namespace: { type: 'string' } } }
            },
            usage: { type: 'object', properties: { input_tokens: { type: 'integer' }, output_tokens: { type: 'integer' }, total_tokens: { type: 'integer' } } }
          }
        },
        Model: {
          type: 'object',
          required: ['id', 'object', 'created', 'owned_by'],
          properties: {
            id: { type: 'string', examples: models.length ? models : ['claude/sonnet'] },
            object: { const: 'model' },
            created: { type: 'integer' },
            owned_by: { type: 'string', enum: ['claude', 'codex', 'gemini'] }
          }
        },
        ModelList: {
          type: 'object',
          required: ['object', 'data'],
          properties: { object: { const: 'list' }, data: { type: 'array', items: { $ref: '#/components/schemas/Model' } } }
        },
        AnthropicModelList: {
          type: 'object',
          required: ['data', 'has_more', 'first_id', 'last_id'],
          properties: {
            data: {
              type: 'array',
              items: {
                type: 'object',
                required: ['type', 'id', 'display_name', 'created_at'],
                properties: {
                  type: { const: 'model' },
                  id: { type: 'string', examples: models.length ? models : ['claude/sonnet'] },
                  display_name: { type: 'string' },
                  created_at: { type: 'string', format: 'date-time' }
                }
              }
            },
            has_more: { const: false },
            first_id: { type: ['string', 'null'] },
            last_id: { type: ['string', 'null'] }
          }
        },
        Message: {
          type: 'object',
          required: ['role'],
          properties: {
            role: { type: 'string', enum: ['system', 'developer', 'user', 'assistant', 'tool'] },
            tool_calls: { type: 'array', description: 'Assistant messages: the calls it made', items: { $ref: '#/components/schemas/ToolCall' } },
            tool_call_id: { type: 'string', description: 'Tool messages: the call this is the result of' },
            content: {
              oneOf: [
                { type: 'string' },
                {
                  type: 'array',
                  items: {
                    oneOf: [
                      { type: 'object', required: ['type', 'text'], properties: { type: { const: 'text' }, text: { type: 'string' } } },
                      {
                        type: 'object',
                        required: ['type', 'image_url'],
                        description: 'claude and codex models only. PNG, JPEG, GIF or WebP as a base64 data: URL; web URLs are refused.',
                        properties: {
                          type: { const: 'image_url' },
                          image_url: { type: 'object', required: ['url'], properties: { url: { type: 'string', pattern: '^data:image/(png|jpeg|gif|webp);base64,' } } }
                        }
                      }
                    ]
                  }
                },
                { type: 'null' }
              ]
            }
          }
        },
        ChatCompletionRequest: {
          type: 'object',
          required: ['model', 'messages'],
          properties: {
            model: {
              type: 'string',
              description: '`<subscription>/<model>` from GET /models, or just `claude`, `codex` or `gemini` for the tool\'s default',
              examples: models.length ? models : ['claude/sonnet', 'codex', 'gemini/pro']
            },
            messages: { type: 'array', minItems: 1, items: { $ref: '#/components/schemas/Message' } },
            stream: { type: 'boolean', default: false },
            stream_options: { type: 'object', properties: { include_usage: { type: 'boolean' } } },
            tools: {
              type: 'array',
              description: 'Functions the model may call (claude and codex models only)',
              items: {
                type: 'object',
                required: ['type', 'function'],
                properties: {
                  type: { const: 'function' },
                  function: {
                    type: 'object',
                    required: ['name'],
                    properties: {
                      name: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' },
                      description: { type: 'string' },
                      parameters: { type: 'object', description: 'JSON Schema of the arguments' }
                    }
                  }
                }
              }
            },
            tool_choice: { description: '`"none"` offers no functions; other values are accepted and ignored' }
          },
          additionalProperties: true
        },
        ToolCall: {
          type: 'object',
          required: ['id', 'type', 'function'],
          properties: {
            id: { type: 'string' },
            type: { const: 'function' },
            function: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'string', description: 'JSON' } } }
          }
        },
        Usage: {
          type: 'object',
          properties: { prompt_tokens: { type: 'integer' }, completion_tokens: { type: 'integer' }, total_tokens: { type: 'integer' } }
        },
        ChatCompletion: {
          type: 'object',
          required: ['id', 'object', 'created', 'model', 'choices'],
          properties: {
            id: { type: 'string' },
            object: { const: 'chat.completion' },
            created: { type: 'integer' },
            model: { type: 'string' },
            choices: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  index: { type: 'integer' },
                  message: {
                    type: 'object',
                    properties: {
                      role: { const: 'assistant' },
                      content: { type: ['string', 'null'] },
                      tool_calls: { type: 'array', items: { $ref: '#/components/schemas/ToolCall' } }
                    }
                  },
                  finish_reason: { type: 'string', enum: ['stop', 'length', 'tool_calls'] }
                }
              }
            },
            usage: { $ref: '#/components/schemas/Usage' }
          }
        },
        Error: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              properties: { message: { type: 'string' }, type: { type: 'string' }, code: { type: ['string', 'null'] } }
            }
          }
        }
      }
    }
  }
}

/** The Swagger UI page; it reads the spec from the same server. */
export function swaggerPage(specUrl: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI Desktop Proxy API</title>
<link rel="stylesheet" href="${SWAGGER_UI}/swagger-ui.css" integrity="${SWAGGER_CSS_SRI}" crossorigin="anonymous">
<style>body { margin: 0; background: #fafafa; }</style>
</head>
<body>
<div id="swagger-ui"></div>
<script src="${SWAGGER_UI}/swagger-ui-bundle.js" integrity="${SWAGGER_JS_SRI}" crossorigin="anonymous"></script>
<script>
window.ui = SwaggerUIBundle({ url: ${JSON.stringify(specUrl)}, dom_id: '#swagger-ui', deepLinking: true, persistAuthorization: false, tryItOutEnabled: true })
</script>
</body>
</html>
`
}
