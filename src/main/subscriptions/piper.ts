/**
 * Local text-to-speech for POST /v1/audio/speech: Piper run by uv with a pinned release, one process per request.
 * The voice is chosen on the API tab (a request's own "voice" and "model" are only logged) and downloaded once,
 * after a confirmation, into the app's own folder. Formats other than WAV are made with ffmpeg.
 */
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Exec } from './whisper'

export const PIPER_PACKAGE = 'piper-tts==1.9.2'
export const PIPER_PYTHON = '3.12'
/** Piper voice names: <language>_<REGION>-<name>-<quality>, e.g. uk_UA-lada-medium. */
export const PIPER_VOICE = /^[a-z]{2,3}_[A-Z]{2}-[a-z0-9_]+-(x_low|low|medium|high)$/
export const SPEECH_FORMATS = ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'] as const
export type SpeechFormat = typeof SPEECH_FORMATS[number]
/** Long texts on a slow CPU. */
const TIMEOUT_MS = 10 * 60_000

export const SPEECH_TYPES: Record<SpeechFormat, string> = {
  mp3: 'audio/mpeg', opus: 'audio/ogg', aac: 'audio/aac', flac: 'audio/flac', wav: 'audio/wav', pcm: 'audio/pcm'
}

// ffmpeg's output options per format; pcm is OpenAI's raw 24 kHz 16-bit mono.
const ENCODE: Record<Exclude<SpeechFormat, 'wav'>, string[]> = {
  mp3: ['-f', 'mp3'], opus: ['-c:a', 'libopus', '-f', 'ogg'], aac: ['-c:a', 'aac', '-f', 'adts'], flac: ['-f', 'flac'],
  pcm: ['-f', 's16le', '-ar', '24000', '-ac', '1']
}

// argv: <voices dir> <voice> <text file> <wav out> <length_scale>
export const PIPER_SCRIPT = `
import sys, wave
from pathlib import Path
from piper_tts import PiperVoice, SynthesisConfig
folder, name, text_file, out, length_scale = sys.argv[1:6]
voice = PiperVoice.load(str(Path(folder) / f"{name}.onnx"))
with wave.open(out, "wb") as wav:
    voice.synthesize_wav(Path(text_file).read_text(encoding="utf-8"), wav, syn_config=SynthesisConfig(length_scale=float(length_scale)))
`

/** The uv command that downloads a voice into `folder`. */
export function piperDownloadArgs(folder: string, voice: string): string[] {
  return ['run', '--no-project', '--quiet', '--python', PIPER_PYTHON, '--with', PIPER_PACKAGE, 'python', '-m', 'piper_tts.download_voices', voice, '--data-dir', folder]
}

const exec: Exec = (cmd, args, signal) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, signal }, (err, stdout, stderr) => {
    resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr })
  })
})

export interface SpeakOptions { speed: number; format: SpeechFormat; signal?: AbortSignal }

/** Speaks one text at a time. */
export class Piper {
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    readonly folder: string,
    private readonly uv: () => Promise<string | null>,
    private readonly ffmpeg: () => Promise<string | null>,
    private readonly run: Exec = exec
  ) {}

  /** Whether the voice's model is downloaded. */
  async has(voice: string): Promise<boolean> {
    return PIPER_VOICE.test(voice) && fs.access(join(this.folder, `${voice}.onnx`)).then(() => true, () => false)
  }

  speak(voice: string, text: string, opts: SpeakOptions): Promise<Buffer> {
    const job = this.queue.then(() => this.once(voice, text, opts))
    this.queue = job.catch(() => {})
    return job
  }

  private async once(voice: string, text: string, { speed, format, signal }: SpeakOptions): Promise<Buffer> {
    signal?.throwIfAborted()
    if (!(await this.has(voice))) throw new Error(`The Piper voice ${voice} is not downloaded: pick it again on the API tab`)
    const uv = await this.uv()
    if (!uv) throw new Error('uv is not installed; it runs Piper')
    const ffmpeg = format === 'wav' ? null : await this.ffmpeg()
    if (format !== 'wav' && !ffmpeg) throw new Error(`ffmpeg is not installed; without it Piper answers only response_format "wav"`)
    const dir = await fs.mkdtemp(join(tmpdir(), 'adp-piper-'))
    try {
      const input = join(dir, 'input.txt')
      const wav = join(dir, 'speech.wav')
      await fs.writeFile(input, text, { mode: 0o600 })
      const args = ['run', '--no-project', '--quiet', '--python', PIPER_PYTHON, '--with', PIPER_PACKAGE, 'python', '-c', PIPER_SCRIPT,
        this.folder, voice, input, wav, String(1 / speed)]
      const r = await this.run(uv, args, signal)
      signal?.throwIfAborted()
      if (r.code !== 0) throw new Error(`Piper failed: ${r.stderr.trim().split('\n').at(-1)?.trim() || `exit code ${r.code}`}`)
      if (format === 'wav') return await fs.readFile(wav)
      const out = join(dir, `speech.${format}`)
      const e = await this.run(ffmpeg!, ['-hide_banner', '-loglevel', 'error', '-y', '-i', wav, ...ENCODE[format], out], signal)
      if (e.code !== 0) throw new Error(`ffmpeg failed: ${e.stderr.trim().split('\n').at(-1)?.trim() || `exit code ${e.code}`}`)
      return await fs.readFile(out)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
}
