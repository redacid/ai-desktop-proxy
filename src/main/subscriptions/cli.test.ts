import { chmod, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildProxyEnv } from '../proxy-env'
import { answerOf, ask, CliError, command, failure, jsonEvents, proxyEnvironment, toolEnvironment, transcript } from './cli'

/** A stand-in program: a Node script that prints `stdout` (after echoing what it read, when asked). */
async function fakeTool(script: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'adp-cli-'))
  const path = join(dir, 'tool')
  await writeFile(path, `#!${process.execPath}\n${script}\n`)
  await chmod(path, 0o755)
  return path
}

describe('transcript', () => {
  it('passes a single user message as it is, with system and developer messages as the system prompt', () => {
    expect(transcript([{ role: 'system', content: 'Be brief.' }, { role: 'developer', content: 'Use English.' }, { role: 'user', content: 'Hi' }]))
      .toEqual({ system: 'Be brief.\n\nUse English.', prompt: 'Hi', images: [] })
  })
  it('writes a conversation out as turns', () => {
    const { prompt } = transcript([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }])
    expect(prompt).toBe("User: a\n\nAssistant: b\n\nUser: c\n\nWrite the assistant's next answer only.")
  })
})

describe('command', () => {
  it('runs Claude Code without tools, MCP servers, sessions or the user settings', () => {
    const { args, stdin } = command('claude', 'sonnet', 'sys', 'hello')
    expect(args).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--tools', '',
      '--strict-mcp-config', '--no-session-persistence', '--setting-sources', 'project', '--model=sonnet', '--system-prompt', 'sys'])
    expect(stdin).toBe('hello')
    const long = command('claude', '', 'sys', 'hello', null, null, [], undefined, '/tmp/x/system-prompt.txt').args
    expect(long.slice(-2)).toEqual(['--system-prompt-file', '/tmp/x/system-prompt.txt'])
    expect(long).not.toContain('--system-prompt')
  })
  it('runs Codex read-only and ephemeral, without user config, tools or MCP servers, the system prompt before the request', () => {
    const { args, stdin } = command('codex', '', 'sys', 'hello')
    expect(args.slice(0, 7)).toEqual(['exec', '--json', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--sandbox'])
    for (const feature of ['shell_tool', 'unified_exec', 'view_image']) expect(args.join(' ')).toContain(`--disable ${feature}`)
    expect(args).toContain('mcp_servers={}')
    expect(args[args.length - 1]).toBe('-')
    expect(stdin).toBe('sys\n\nhello')
  })
  it('runs Gemini CLI in plan mode without extensions', () => {
    expect(command('gemini', 'pro', '', 'hello').args).toEqual(['--output-format', 'json', '--approval-mode', 'plan', '--extensions', 'none', '--model=pro', '--prompt', ''])
  })
  it('refuses a model name that could be read as an option', () => {
    expect(() => command('claude', '--dangerously-skip-permissions', '', 'x')).toThrow('invalid model name')
    expect(() => command('codex', 'gpt x', '', 'x')).toThrow('invalid model name')
  })
  it('gives Gemini CLI system settings that turn every tool off', async () => {
    const program = await fakeTool(`const fs = require('fs'); const s = JSON.parse(fs.readFileSync(process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, 'utf8'))
      console.log(JSON.stringify({ response: s.tools.exclude.includes('run_shell_command') && s.tools.exclude.includes('read_file') ? 'locked' : 'open' }))`)
    expect((await ask('gemini', { program, env: process.env, model: '', messages: [{ role: 'user', content: 'hi' }] })).text).toBe('locked')
  })
})

describe('answers', () => {
  it('reads Claude Code results and usage', () => {
    const events = jsonEvents('{"type":"system"}\n{"type":"result","result":"pong","usage":{"input_tokens":3,"output_tokens":1}}\n')
    expect(answerOf('claude', events)).toEqual({ text: 'pong', usage: { inputTokens: 3, outputTokens: 1 }, finish: 'stop' })
  })
  it('reports a Claude Code login problem as a login error', () => {
    const events = [{ type: 'result', is_error: true, result: 'Failed to authenticate: OAuth session expired' }]
    expect(() => answerOf('claude', events)).toThrow(expect.objectContaining({ kind: 'login' }) as Error)
  })
  it('takes the last Codex agent message and ignores reconnect errors', () => {
    const events = jsonEvents([
      '{"type":"error","message":"reconnecting"}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"pong"}}',
      '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}'
    ].join('\n'))
    expect(answerOf('codex', events)).toEqual({ text: 'pong', usage: { inputTokens: 10, outputTokens: 2 }, finish: 'stop' })
  })
  it('reports a failed Codex turn', () => {
    expect(() => answerOf('codex', [{ type: 'turn.failed', error: { message: 'model not supported' } }])).toThrow('Codex CLI: model not supported')
  })
  it('reads a Gemini CLI answer, also after leading text', () => {
    expect(answerOf('gemini', jsonEvents('Loaded credentials.\n{\n  "response": "pong"\n}')).text).toBe('pong')
  })
  it('tells usage limits apart', () => {
    expect(failure('Codex CLI', "You've hit your usage limit").kind).toBe('limit')
    expect(failure('Codex CLI', 'something else').kind).toBe('other')
  })
})

describe('toolEnvironment', () => {
  it('drops API keys and points the tool at the app login folder', () => {
    const env = toolEnvironment({ PATH: '/bin', ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k', CLAUDECODE: '1' }, 'claude', '/data/claude')
    expect(env).toEqual({ PATH: '/bin', CLAUDE_CONFIG_DIR: '/data/claude' })
    expect(toolEnvironment({ HOME: '/h' }, 'codex', null)).toEqual({ HOME: '/h' })
  })
})

describe('model settings', () => {
  const tuning = { model: '', effort: 'high', verbosity: 'low', fast: true }
  it('gives Claude Code its effort level', () => {
    expect(command('claude', 'opus', '', 'x', null, null, [], tuning).args).toEqual(expect.arrayContaining(['--model=opus', '--effort=high']))
  })
  it('gives Codex reasoning effort, verbosity and the Fast tier as config', () => {
    const { args } = command('codex', '', '', 'x', null, null, [], tuning)
    for (const c of ['model_reasoning_effort="high"', 'model_verbosity="low"', 'service_tier="priority"']) expect(args[args.indexOf(c) - 1]).toBe('-c')
    expect(args.at(-1)).toBe('-')
  })
  it('passes nothing for tool defaults or values a tool does not take', () => {
    expect(command('claude', '', '', 'x', null, null, [], { ...tuning, effort: 'ultra' }).args.join(' ')).not.toContain('--effort')
    expect(command('codex', '', '', 'x', null, null, [], { model: '', effort: '', verbosity: '', fast: false }).args.join(' '))
      .not.toMatch(/reasoning|verbosity|service_tier/)
    expect(command('gemini', '', '', 'x', null, null, [], tuning).args.join(' ')).not.toMatch(/effort|service_tier/)
  })
})

describe('images', () => {
  const image = { mediaType: 'image/png', data: 'iVBORw0KGgo=', file: '/tmp/x/image-1.png' }
  it('sends Claude Code the images as content blocks of a stream-json message', () => {
    const { args, stdin } = command('claude', '', '', 'What is in [image 1]?', null, null, [image])
    expect(args.slice(-2)).toEqual(['--input-format', 'stream-json'])
    expect(JSON.parse(stdin)).toEqual({ type: 'user', message: { role: 'user', content: [
      { type: 'text', text: 'What is in [image 1]?' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }
    ] } })
  })
  it('attaches the image files to Codex\'s prompt', () => {
    const { args } = command('codex', '', '', 'x', null, null, [image])
    expect(args.slice(-3)).toEqual(['--image', '/tmp/x/image-1.png', '-'])
    expect(args.join(' ')).toContain('--disable view_image')
  })
  it('writes the images for Codex into its folder', async () => {
    const program = await fakeTool(`const fs = require('fs'); const i = process.argv.indexOf('--image')
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: fs.readFileSync(process.argv[i + 1]).toString('hex') } }))`)
    const answer = await ask('codex', { program, env: process.env, model: '', messages: [{ role: 'user', content: '[image 1]', images: [{ mediaType: 'image/png', data: Buffer.from('png!').toString('base64') }] }] })
    expect(answer.text).toBe(Buffer.from('png!').toString('hex'))
  })
})

describe('caller functions', () => {
  it('gives Claude Code only the bridge\'s MCP server and allows its tools', () => {
    const { args } = command('claude', '', '', 'x', null, 'http://127.0.0.1:8879/mcp/t')
    expect(args).toContain('--strict-mcp-config')
    expect(JSON.parse(args[args.indexOf('--mcp-config') + 1])).toEqual({ mcpServers: { client: { type: 'http', url: 'http://127.0.0.1:8879/mcp/t' } } })
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('mcp__client')
    expect(args[args.indexOf('--tools') + 1]).toBe('')
  })
  it('gives Codex the bridge as its only MCP server, its calls approved', () => {
    expect(command('codex', '', '', 'x', null, 'http://127.0.0.1:8879/mcp/t').args)
      .toContain('mcp_servers={client={url="http://127.0.0.1:8879/mcp/t",tool_timeout_sec=3600,default_tools_approval_mode="approve"}}')
  })
  it('gives the vault beside the caller\'s functions, its key never on the command line', async () => {
    const vault = { url: 'http://127.0.0.1:8879/mcp/vault', file: '/tmp/x/vault-mcp.json' }
    const claude = command('claude', '', '', 'x', null, 'http://127.0.0.1:8879/mcp/t', [], undefined, null, vault).args
    expect(claude[claude.indexOf('--mcp-config') + 2]).toBe(vault.file)
    expect(claude[claude.indexOf('--allowedTools') + 1]).toBe('mcp__client,mcp__vault')
    expect(command('codex', '', '', 'x', null, null, [], undefined, null, vault).args)
      .toContain('mcp_servers={vault={url="http://127.0.0.1:8879/mcp/vault",tool_timeout_sec=3600,default_tools_approval_mode="approve",bearer_token_env_var="ADP_RUN_VAULT_KEY"}}')

    const seen = `const a = process.argv.slice(2), i = a.indexOf('--mcp-config')
      const text = JSON.stringify({ args: a.join(' ').includes('secret-key'), env: process.env.ADP_RUN_VAULT_KEY ?? '', file: i < 0 ? '' : require('fs').readFileSync(a[i + 1], 'utf8') })`
    const access = { url: vault.url, key: 'secret-key' }
    const messages = [{ role: 'user' as const, content: 'hi' }]
    const asClaude = await ask('claude', { program: await fakeTool(`${seen}; console.log(JSON.stringify({ type: 'result', result: text }))`), env: {PATH: process.env.PATH}, model: '', messages, vault: access })
    expect(JSON.parse(asClaude.text)).toMatchObject({ args: false, env: '', file: expect.stringContaining('Bearer secret-key') })
    const codex = await fakeTool(`${seen}; console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }))`)
    expect(JSON.parse((await ask('codex', { program: codex, env: {PATH: process.env.PATH}, model: '', messages, vault: access })).text)).toEqual({ args: false, env: 'secret-key', file: '' })
    expect(JSON.parse((await ask('codex', { program: codex, env: {PATH: process.env.PATH}, model: '', messages })).text).env).toBe('')
  })
  it('starts the Tools tab\'s servers beside the caller\'s functions, past our proxy', async () => {
    const servers = [{ name: 'context7', command: '/bin/npx', args: ['-y', 'x@1.0.0'] }]
    const claude = command('claude', '', '', 'x', null, 'http://127.0.0.1:8879/mcp/t', [], undefined, null, null, servers).args
    expect(JSON.parse(claude[claude.indexOf('--mcp-config') + 1]).mcpServers).toEqual({
      client: { type: 'http', url: 'http://127.0.0.1:8879/mcp/t' }, context7: { type: 'stdio', command: '/bin/npx', args: ['-y', 'x@1.0.0'] } })
    expect(claude[claude.indexOf('--allowedTools') + 1]).toBe('mcp__client,mcp__context7')
    expect(command('codex', '', '', 'x', null, null, [], undefined, null, null, servers).args)
      .toContain('mcp_servers={context7={command="/bin/npx",args=["-y","x@1.0.0"],startup_timeout_sec=120,default_tools_approval_mode="approve"}}')

    const some = [{ ...servers[0], tools: ['read'] }]
    const limited = command('claude', '', '', 'x', null, null, [], undefined, null, null, some).args
    expect(limited[limited.indexOf('--allowedTools') + 1]).toBe('mcp__context7__read')
    expect(limited[limited.indexOf('--mcp-config') + 1]).not.toContain('tools')
    expect(command('codex', '', '', 'x', null, null, [], undefined, null, null, some).args.join(' '))
      .toMatch(/enabled_tools=\["read"\].* -c mcp_optional_startup_grace_ms=120000/)

    const program = await fakeTool(`const a = process.argv; console.log(JSON.stringify({ type: 'result', result: a[a.indexOf('--mcp-config') + 1] }))`)
    const proxy = { proxyUrl: 'http://127.0.0.1:8877', caFile: '/ca.pem', noProxyHosts: [], openaiBaseUrl: 'http://127.0.0.1:8878/v1', codexPort: 8878 }
    const { text } = await ask('claude', { program, env: { PATH: process.env.PATH }, proxy, model: '', messages: [{ role: 'user', content: 'hi' }], servers })
    expect(JSON.parse(text).mcpServers.context7.env).toEqual({ HTTPS_PROXY: '', https_proxy: '' })
  })
  it('puts the user\'s rules before the caller\'s instructions', async () => {
    const program = await fakeTool(`const a = process.argv; console.log(JSON.stringify({ type: 'result', result: a[a.indexOf('--system-prompt') + 1] }))`)
    const { text } = await ask('claude', { program, env: { PATH: process.env.PATH }, model: '', rules: '- One', messages: [{ role: 'system', content: 'caller' }, { role: 'user', content: 'hi' }] })
    expect(text).toMatch(/- One\n\ncaller$/)
  })
  it('writes earlier calls and results into the transcript', () => {
    const { prompt } = transcript([
      { role: 'user', content: 'Weather?' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'get_weather', arguments: '{"city":"Kyiv"}' }] },
      { role: 'tool', content: 'sunny', toolCallId: 'c1' }
    ])
    expect(prompt).toContain('Assistant: [called function get_weather with {"city":"Kyiv"}]')
    expect(prompt).toContain('Function result: sunny')
  })
})

describe('proxy route', () => {
  const proxy = buildProxyEnv(8877, '/ca.pem', 8878)
  it('points Codex at the proxy\'s Codex listener on its command line', () => {
    const { args } = command('codex', 'm', '', 'x', proxy)
    expect(args.slice(-3)).toEqual(['openai_base_url="http://127.0.0.1:8878/v1"', '--model=m', '-'])
    expect(command('codex', '', '', 'x').args.join(' ')).not.toContain('openai_base_url')
    expect(proxyEnvironment({ PATH: '/bin' }, 'codex', proxy)).toEqual({ PATH: '/bin' })
  })
  it('gives Claude Code and Gemini CLI the HTTPS proxy and its CA, keeping local hosts direct', () => {
    const env = proxyEnvironment({ NO_PROXY: 'corp.lan,localhost' }, 'claude', proxy)
    expect(env).toMatchObject({ HTTPS_PROXY: 'http://127.0.0.1:8877', NODE_EXTRA_CA_CERTS: '/ca.pem', NO_PROXY: 'corp.lan,localhost,127.0.0.1' })
    expect(proxyEnvironment({ A: '1' }, 'gemini', null)).toEqual({ A: '1' })
  })
  it('runs the tool with the route', async () => {
    const program = await fakeTool(`console.log(JSON.stringify({ response: process.env.HTTPS_PROXY + ' ' + process.env.NODE_EXTRA_CA_CERTS }))`)
    expect((await ask('gemini', { program, env: process.env, proxy, model: '', messages: [{ role: 'user', content: 'hi' }] })).text)
      .toBe('http://127.0.0.1:8877 /ca.pem')
  })
})

describe('ask', () => {
  it('streams Claude Code text as it is written', async () => {
    const program = await fakeTool(`
      let input = ''
      process.stdin.on('data', (d) => input += d)
      process.stdin.on('end', () => {
        const delta = (text) => console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } }))
        delta('po'); delta('ng:' + input)
        console.log(JSON.stringify({ type: 'result', result: 'pong:' + input, usage: { input_tokens: 1, output_tokens: 2 } }))
      })`)
    const pieces: string[] = []
    const answer = await ask('claude', { program, env: process.env, model: '', messages: [{ role: 'user', content: 'hi' }], onDelta: (t) => pieces.push(t) })
    expect(pieces).toEqual(['po', 'ng:hi'])
    expect(answer.text).toBe('pong:hi')
  })
  it('gives the whole answer once for Codex', async () => {
    const program = await fakeTool(`console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'pong' } }))`)
    const pieces: string[] = []
    await ask('codex', { program, env: process.env, model: '', messages: [{ role: 'user', content: 'hi' }], onDelta: (t) => pieces.push(t) })
    expect(pieces).toEqual(['pong'])
  })
  it('reports a missing program and a failing one', async () => {
    await expect(ask('gemini', { program: '/nonexistent/gemini', env: process.env, model: '', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toMatchObject({ kind: 'missing' })
    const program = await fakeTool(`console.error('Please log in first'); process.exit(1)`)
    await expect(ask('gemini', { program, env: process.env, model: '', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toBeInstanceOf(CliError)
  })
  it('stops the tool when the request is cancelled or takes too long', async () => {
    const program = await fakeTool(`setTimeout(() => {}, 60_000)`)
    const controller = new AbortController()
    const asked = ask('codex', { program, env: process.env, model: '', messages: [{ role: 'user', content: 'hi' }], signal: controller.signal })
    setTimeout(() => controller.abort(), 100)
    await expect(asked).rejects.toThrow('cancelled')
    await expect(ask('codex', { program, env: process.env, model: '', messages: [{ role: 'user', content: 'hi' }], timeoutMs: 200 }))
      .rejects.toMatchObject({ kind: 'timeout' })
  })
})
