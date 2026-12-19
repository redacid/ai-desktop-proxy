/**
 * Local speech-to-text for POST /v1/audio/transcriptions: faster-whisper run by uv with a pinned release, one
 * process per request. The model is chosen on the API tab (a request's own "model" is only logged), and it is
 * downloaded once, after a confirmation, into the Hugging Face cache (~/.cache/huggingface).
 */
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import type { WhisperDevice, WhisperModel } from '@shared/ipc'

export const WHISPER_PACKAGE = 'faster-whisper==1.2.1'
/**
 * faster-whisper 1.2.1 opens audio with av's metadata_errors argument, which PyAV 19 removed (fixed in its main
 * branch, not yet released); the newest PyAV before that.
 */
export const WHISPER_AV = 'av==18.1.1'
export const WHISPER_PYTHON = '3.12'
/** cuBLAS and cuDNN for CUDA 12, which CTranslate2 needs on an NVIDIA GPU; installed only for the GPU. */
export const WHISPER_CUDA = ['nvidia-cublas-cu12==12.9.3.13', 'nvidia-cudnn-cu12==9.29.0.40']
export const WHISPER_DEVICES: readonly WhisperDevice[] = ['cpu', 'cuda']
/** CTranslate2's own default when cpu_threads is 0. */
export const DEFAULT_THREADS = 4
export const WHISPER_MODELS: readonly WhisperModel[] = ['tiny', 'base', 'small', 'medium', 'large-v3', 'large-v3-turbo']
export const RESPONSE_FORMATS = ['json', 'text', 'srt', 'verbose_json', 'vtt'] as const
export type ResponseFormat = typeof RESPONSE_FORMATS[number]
/** A transcription of a long recording on a slow CPU can take a while. */
const TIMEOUT_MS = 30 * 60_000

// argv: fetch <model> <device> | transcribe <model> <device> <threads> <file> <language> <prompt> <temperature> <words 0|1>
export const WHISPER_SCRIPT = `
import json, os, sys
mode, model, device = sys.argv[1:4]
if device == "cuda":
    # The pip-installed CUDA libraries are found only through LD_LIBRARY_PATH, read when the process starts.
    import nvidia.cublas, nvidia.cudnn
    libs = [os.path.join(p.__path__[0], "lib") for p in (nvidia.cublas, nvidia.cudnn)]
    if not set(libs) <= set(os.environ.get("LD_LIBRARY_PATH", "").split(":")):
        os.environ["LD_LIBRARY_PATH"] = ":".join(libs + [os.environ.get("LD_LIBRARY_PATH", "")])
        os.execv(sys.executable, [sys.executable] + sys.orig_argv[1:])
from faster_whisper import WhisperModel, download_model
if mode == "fetch":
    path = download_model(model)
    if device == "cuda":
        import ctranslate2
        if not ctranslate2.get_cuda_device_count():
            sys.exit("CTranslate2 finds no CUDA device: check the NVIDIA driver")
    print(path)
    sys.exit()
threads, path, language, prompt, temperature, words = sys.argv[4:10]
options = dict(language=language or None, initial_prompt=prompt or None, word_timestamps=words == "1")
if temperature:
    options["temperature"] = float(temperature)
whisper = WhisperModel(model, device=device, compute_type="float16" if device == "cuda" else "int8", cpu_threads=int(threads))
segments, info = whisper.transcribe(path, **options)
out = [dict(id=s.id, start=s.start, end=s.end, text=s.text, tokens=s.tokens, temperature=s.temperature,
            avg_logprob=s.avg_logprob, compression_ratio=s.compression_ratio, no_speech_prob=s.no_speech_prob,
            words=[dict(word=w.word, start=w.start, end=w.end) for w in (s.words or [])]) for s in segments]
print(json.dumps(dict(language=info.language, duration=info.duration, segments=out)))
`

/** How Whisper runs, as set on the API tab. */
export interface WhisperConfig {
  model: WhisperModel; device: WhisperDevice; threads: number
  /** Used for every request when set; the request's own language otherwise. */
  language: string
}

/** The uv command line that runs the script; `fetch` downloads the packages and the model ahead of use. */
export function whisperArgs(device: WhisperDevice, args: string[]): string[] {
  const packages = [WHISPER_PACKAGE, WHISPER_AV, ...(device === 'cuda' ? WHISPER_CUDA : [])]
  return ['run', '--no-project', '--quiet', '--python', WHISPER_PYTHON, ...packages.flatMap((p) => ['--with', p]), 'python', '-c', WHISPER_SCRIPT, ...args]
}

export interface Segment {
  id: number; start: number; end: number; text: string; tokens: number[]; temperature: number
  avg_logprob: number; compression_ratio: number; no_speech_prob: number
  words: { word: string; start: number; end: number }[]
}
export interface Transcript { language: string; duration: number; segments: Segment[] }

export interface TranscribeOptions {
  language: string
  prompt: string
  temperature: number | null
  words: boolean
  signal?: AbortSignal
}

export type Exec = (cmd: string, args: string[], signal?: AbortSignal) => Promise<{ code: number; stdout: string; stderr: string }>

const exec: Exec = (cmd, args, signal) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, signal }, (err, stdout, stderr) => {
    resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr })
  })
})

/** Runs one transcription at a time: each takes the CPU threads or the GPU set for it. */
export class Whisper {
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly uv: () => Promise<string | null>, private readonly run: Exec = exec) {}

  transcribe(config: WhisperConfig, audio: Buffer, filename: string, opts: TranscribeOptions): Promise<Transcript> {
    const job = this.queue.then(() => this.once(config, audio, filename, opts))
    this.queue = job.catch(() => {})
    return job
  }

  private async once({ model, device, threads }: WhisperConfig, audio: Buffer, filename: string, opts: TranscribeOptions): Promise<Transcript> {
    opts.signal?.throwIfAborted()
    const uv = await this.uv()
    if (!uv) throw new Error('uv is not installed; it runs the local Whisper')
    const dir = await fs.mkdtemp(join(tmpdir(), 'adp-whisper-'))
    try {
      const ext = extname(filename).toLowerCase()
      const file = join(dir, `audio${/^\.[a-z0-9]{1,5}$/.test(ext) ? ext : ''}`)
      await fs.writeFile(file, audio, { mode: 0o600 })
      const args = ['transcribe', model, device, String(threads), file, opts.language, opts.prompt,
        opts.temperature === null ? '' : String(opts.temperature), opts.words ? '1' : '0']
      const r = await this.run(uv, whisperArgs(device, args), opts.signal)
      opts.signal?.throwIfAborted()
      const last = r.stdout.trim().split('\n').at(-1) ?? ''
      if (r.code !== 0 || !last.startsWith('{')) {
        throw new Error(`Whisper failed: ${r.stderr.trim().split('\n').at(-1)?.trim() || `exit code ${r.code}`}`)
      }
      return JSON.parse(last) as Transcript
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
}

const text = (t: Transcript): string => t.segments.map((s) => s.text).join('').trim()

function stamp(seconds: number, sep: ',' | '.'): string {
  const ms = Math.round(seconds * 1000)
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0')
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}${sep}${pad(ms % 1000, 3)}`
}

/** The answer body in OpenAI's shapes; json and verbose_json are objects, the rest plain text. */
export function formatTranscript(t: Transcript, format: ResponseFormat, words: boolean, segments: boolean): string | object {
  if (format === 'json') return { text: text(t) }
  if (format === 'text') return `${text(t)}\n`
  if (format === 'srt') return t.segments.map((s, i) => `${i + 1}\n${stamp(s.start, ',')} --> ${stamp(s.end, ',')}\n${s.text.trim()}\n`).join('\n')
  if (format === 'vtt') return `WEBVTT\n\n${t.segments.map((s) => `${stamp(s.start, '.')} --> ${stamp(s.end, '.')}\n${s.text.trim()}\n`).join('\n')}`
  return {
    task: 'transcribe', language: t.language, duration: t.duration, text: text(t),
    ...(segments ? { segments: t.segments.map(({ words: _, ...s }) => ({ ...s, seek: 0 })) } : {}),
    ...(words ? { words: t.segments.flatMap((s) => s.words) } : {})
  }
}
