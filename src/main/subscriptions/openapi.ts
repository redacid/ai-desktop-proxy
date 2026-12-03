/**
 * OpenAPI 3.1 description of the local API, and a Swagger UI page for it. Both are served without the key
 * (they hold no secrets); "Try it out" in Swagger UI asks for the key through its Authorize button.
 */

/** Swagger UI from jsDelivr, pinned and checked with Subresource Integrity, so the app ships no copy of it. */
const SWAGGER_UI = 'https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14'
const SWAGGER_CSS_SRI = 'sha384-wxLW6kwyHktdDGr6Pv1zgm/VGJh99lfUbzSn6HNHBENZlCN7W602k9VkGdxuFvPn'
const SWAGGER_JS_SRI = 'sha384-wmyclcVGX/WhUkdkATwhaK1X1JtiNrr2EoYJ+diV3vj4v6OC5yCeSu+yW13SYJep'

const error = { $ref: '#/components/responses/Error' }

/** The spec, with the models the API accepts right now as the `model` field's examples. */
export function openApiSpec(baseUrl: string, version: string, models: string[]): object {
  const example = models.find((m) => m.startsWith('claude/')) ?? models[0] ?? 'claude/sonnet'
  return {
    openapi: '3.1.0',
    info: {
      title: 'AI Desktop Proxy local API',
      version,
      description: 'OpenAI-compatible API on this computer. Each request is answered by a subscription\'s own command-line tool '
        + '(Claude Code, Codex CLI, Gemini CLI) with the account it is logged in with. '
        + 'Function calling (`tools`) and images (`image_url` parts with base64 `data:` URLs) work with `claude` and `codex` models; '
        + 'audio and files are refused. '
        + 'Sampling options such as `temperature` and `max_tokens` are accepted and ignored.',
      license: { name: 'MIT', url: 'https://github.com/redacid/ai-desktop-proxy/blob/main/LICENSE' }
    },
    externalDocs: { description: 'User guide', url: 'https://redacid.github.io/ai-desktop-proxy/api/' },
    servers: [{ url: baseUrl }],
    security: [{ bearer: [] }],
    paths: {
      '/models': {
        get: {
          operationId: 'listModels',
          summary: 'Models of the installed, logged-in subscriptions',
          responses: {
            200: { description: 'Models', content: { 'application/json': { schema: { $ref: '#/components/schemas/ModelList' } } } },
            401: error
          }
        }
      },
      '/chat/completions': {
        post: {
          operationId: 'createChatCompletion',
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
      }
    },
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', description: 'The key from the API tab of AI Desktop Proxy' } },
      responses: {
        Error: { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } }
      },
      schemas: {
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
