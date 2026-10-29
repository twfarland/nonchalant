// Runs the repo's Quint with the arguments given. For `verify`, it first starts
// an Apalache server unless one is already listening, because Quint launches
// Apalache's .bat without a shell, which Node refuses on Windows (spawn EINVAL);
// Quint connects to a running server before trying to launch one. Elsewhere
// Quint's own launch works, and with no unpacked Apalache to start this is a
// plain pass-through.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 8822
const args = process.argv.slice(2)

const listening = (): Promise<boolean> =>
  new Promise((done) => {
    const sock = connect(PORT, '127.0.0.1')
    sock.once('connect', () => (sock.destroy(), done(true)))
    sock.once('error', () => done(false))
  })

// the newest Apalache Quint has unpacked
const apalacheJar = (): string | undefined => {
  const dir = join(homedir(), '.quint')
  if (!existsSync(dir)) return undefined
  const dists = readdirSync(dir).filter((d) => d.startsWith('apalache-dist-')).sort()
  const jar = dists.length === 0 ? undefined : join(dir, dists[dists.length - 1]!, 'apalache', 'lib', 'apalache.jar')
  return jar !== undefined && existsSync(jar) ? jar : undefined
}

// resolves once the server has exited, so a following run cannot reach a dying one
const startServer = async (): Promise<(() => Promise<void>) | undefined> => {
  if (args[0] !== 'verify' || process.platform !== 'win32' || (await listening())) return undefined
  const jar = apalacheJar()
  if (jar === undefined) return undefined
  const server = spawn('java', ['-Xss8m', '-jar', jar, 'server', `--port=${PORT}`], { stdio: 'ignore' })
  for (let i = 0; i < 120 && !(await listening()); i++) await new Promise((r) => setTimeout(r, 500))
  return () =>
    new Promise((done) => {
      server.once('exit', () => done())
      server.kill()
    })
}

const stop = await startServer()
const bin = join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'quint.CMD' : 'quint')
const { status } = spawnSync(bin, args, { stdio: 'inherit', shell: process.platform === 'win32' })
await stop?.()
process.exit(status ?? 1)
