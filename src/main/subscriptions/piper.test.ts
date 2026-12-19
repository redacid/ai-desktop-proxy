import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Piper, PIPER_PACKAGE, piperDownloadArgs } from './piper'
import type { Exec } from './whisper'

async function fixture(): Promise<{ folder: string; calls: string[][]; piper: (ffmpeg: string | null) => Piper }> {
  const folder = await mkdtemp(join(tmpdir(), 'adp-piper-test-'))
  await writeFile(join(folder, 'uk_UA-lada-medium.onnx'), 'model')
  const calls: string[][] = []
  const run: Exec = async (cmd, args) => {
    calls.push([cmd, ...args])
    // Piper writes the WAV named after the script's arguments; ffmpeg writes its last argument.
    if (cmd === '/fake/uv') await writeFile(args.at(-2)!, `wav:${await readFile(args.at(-3)!, 'utf8')}`)
    else await writeFile(args.at(-1)!, 'mp3')
    return { code: 0, stdout: '', stderr: '' }
  }
  return { folder, calls, piper: (ffmpeg) => new Piper(folder, async () => '/fake/uv', async () => ffmpeg, run) }
}

describe('Piper', () => {
  it('speaks with the downloaded voice, at the asked speed, and encodes with ffmpeg', async () => {
    const f = await fixture()
    const piper = f.piper('/fake/ffmpeg')
    expect((await piper.speak('uk_UA-lada-medium', 'Привіт', { speed: 2, format: 'wav' })).toString()).toBe('wav:Привіт')
    expect(f.calls[0].slice(0, 8)).toEqual(['/fake/uv', 'run', '--no-project', '--quiet', '--python', '3.12', '--with', PIPER_PACKAGE])
    expect(f.calls[0].slice(-5, -3)).toEqual([f.folder, 'uk_UA-lada-medium'])
    expect(f.calls[0].at(-1)).toBe('0.5')
    expect((await piper.speak('uk_UA-lada-medium', 'x', { speed: 1, format: 'mp3' })).toString()).toBe('mp3')
    expect(f.calls[2]).toEqual(expect.arrayContaining(['/fake/ffmpeg', '-f', 'mp3']))
  })

  it('refuses a voice that is not downloaded and formats that need a missing ffmpeg', async () => {
    const f = await fixture()
    await expect(f.piper(null).speak('uk_UA-oleksa-high', 'x', { speed: 1, format: 'wav' })).rejects.toThrow(/not downloaded/)
    await expect(f.piper(null).speak('uk_UA-lada-medium', 'x', { speed: 1, format: 'mp3' })).rejects.toThrow(/ffmpeg is not installed/)
    expect(await f.piper(null).has('../uk_UA-lada-medium')).toBe(false)
    expect(piperDownloadArgs('/v', 'uk_UA-lada-medium').slice(-4)).toEqual(['piper_tts.download_voices', 'uk_UA-lada-medium', '--data-dir', '/v'])
  })
})
