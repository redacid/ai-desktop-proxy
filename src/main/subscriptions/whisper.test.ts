import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { formatTranscript, Whisper, WHISPER_AV, WHISPER_CUDA, WHISPER_PACKAGE, type Exec, type Transcript } from './whisper'

const transcript: Transcript = {
  language: 'uk', duration: 3.5,
  segments: [
    { id: 1, start: 0, end: 1.25, text: ' Привіт.', tokens: [1], temperature: 0, avg_logprob: -0.1, compression_ratio: 1, no_speech_prob: 0, words: [{ word: ' Привіт.', start: 0, end: 1.2 }] },
    { id: 2, start: 1.25, end: 3661.5, text: ' Як справи?', tokens: [2], temperature: 0, avg_logprob: -0.2, compression_ratio: 1, no_speech_prob: 0, words: [] }
  ]
}

describe('Whisper', () => {
  it('runs the pinned faster-whisper on a temporary copy of the audio and reads the last line', async () => {
    let seen: string[] = []
    let audio = ''
    const exec: Exec = async (_cmd, args) => {
      seen = args
      audio = readFileSync(args.at(-5)!, 'utf8')
      return { code: 0, stdout: `progress\n${JSON.stringify(transcript)}\n`, stderr: '' }
    }
    const whisper = new Whisper(async () => '/fake/uv', exec)
    const result = await whisper.transcribe({ model: 'small', device: 'cpu', threads: 8, language: '' }, Buffer.from('RIFF'), 'note.WAV', { language: 'uk', prompt: '-p', temperature: 0.2, words: true })
    expect(result).toEqual(transcript)
    expect(seen.slice(0, 9)).toEqual(['run', '--no-project', '--quiet', '--python', '3.12', '--with', WHISPER_PACKAGE, '--with', WHISPER_AV])
    expect(seen.slice(-9, -5)).toEqual(['transcribe', 'small', 'cpu', '8'])
    expect(seen.slice(0, seen.indexOf('-c')).join(' ')).not.toContain('nvidia')
    expect(seen.at(-5)).toMatch(/audio\.wav$/)
    expect(seen.slice(-4)).toEqual(['uk', '-p', '0.2', '1'])
    expect(audio).toBe('RIFF')
    expect(existsSync(seen.at(-5)!)).toBe(false)
  })

  it('adds the CUDA libraries for the GPU', async () => {
    let seen: string[] = []
    const whisper = new Whisper(async () => '/fake/uv', async (_c, args) => { seen = args; return { code: 0, stdout: JSON.stringify(transcript), stderr: '' } })
    await whisper.transcribe({ model: 'large-v3-turbo', device: 'cuda', threads: 0, language: '' }, Buffer.from('x'), 'a.ogg', { language: '', prompt: '', temperature: null, words: false })
    for (const lib of WHISPER_CUDA) expect(seen).toContain(lib)
    expect(seen.slice(-9, -5)).toEqual(['transcribe', 'large-v3-turbo', 'cuda', '0'])
  })

  it('reports a failed run and a missing uv', async () => {
    const failing = new Whisper(async () => '/fake/uv', async () => ({ code: 1, stdout: '', stderr: 'Traceback\nav.error.InvalidDataError: bad audio' }))
    await expect(failing.transcribe({ model: 'tiny', device: 'cpu', threads: 0, language: '' }, Buffer.from('x'), '', { language: '', prompt: '', temperature: null, words: false })).rejects.toThrow('Whisper failed: av.error.InvalidDataError: bad audio')
    const noUv = new Whisper(async () => null, async () => { throw new Error('not run') })
    await expect(noUv.transcribe({ model: 'tiny', device: 'cpu', threads: 0, language: '' }, Buffer.from('x'), '', { language: '', prompt: '', temperature: null, words: false })).rejects.toThrow(/uv is not installed/)
  })
})

describe('formatTranscript', () => {
  it('gives OpenAI\'s shapes', () => {
    expect(formatTranscript(transcript, 'json', false, true)).toEqual({ text: 'Привіт. Як справи?' })
    expect(formatTranscript(transcript, 'text', false, true)).toBe('Привіт. Як справи?\n')
    expect(formatTranscript(transcript, 'srt', false, true)).toBe('1\n00:00:00,000 --> 00:00:01,250\nПривіт.\n\n2\n00:00:01,250 --> 01:01:01,500\nЯк справи?\n')
    expect(formatTranscript(transcript, 'vtt', false, true)).toBe('WEBVTT\n\n00:00:00.000 --> 00:00:01.250\nПривіт.\n\n00:00:01.250 --> 01:01:01.500\nЯк справи?\n')
    const verbose = formatTranscript(transcript, 'verbose_json', true, false) as Record<string, unknown>
    expect(verbose).toEqual({ task: 'transcribe', language: 'uk', duration: 3.5, text: 'Привіт. Як справи?', words: [{ word: ' Привіт.', start: 0, end: 1.2 }] })
    const segments = (formatTranscript(transcript, 'verbose_json', false, true) as { segments: object[] }).segments
    expect(segments[0]).toEqual({ id: 1, seek: 0, start: 0, end: 1.25, text: ' Привіт.', tokens: [1], temperature: 0, avg_logprob: -0.1, compression_ratio: 1, no_speech_prob: 0 })
  })
})
