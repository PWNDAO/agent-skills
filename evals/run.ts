// Runs the agent eval tasks: for each task, a fresh anvil mainnet fork, a fresh workspace with the skill installed,
// a real agent (Claude Code or Codex, headless), then grading from chain state, files and the transcript.
//   FORK_URL=<ethereum RPC> npm run evals -- --agent claude [--skill pwn-protocol-v1-5] [--task id,id] [--parallel 2] [--model <model>] [--timeout 20m]
// It runs real agents: it costs model usage, and the agents get a shell in a temporary directory. See evals/README.md.
import { spawn } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { type Address, createPublicClient, createTestClient, createWalletClient, http } from 'viem'
import { mainnet } from 'viem/chains'
import { bigintReplacer, parseDuration } from '../skills/pwn-protocol-v1-3/scripts/pwn-v1.3.ts'
import { type Check, type CommonSpec, type Ctx, type Run, type Task, commonChecks } from './shared.ts'
import { TASKS as TASKS_V1_3, COMMON as COMMON_V1_3 } from './tasks.ts'
import { TASKS as TASKS_V1_5, COMMON as COMMON_V1_5 } from './tasks-v1-5.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// Each skill: its tasks, the checks every task gets, and the protocol version the preamble names.
const SKILLS: Record<string, { tasks: Task[]; common: CommonSpec; version: string }> = {
  'pwn-protocol-v1-3': { tasks: TASKS_V1_3, common: COMMON_V1_3, version: '1.3' },
  'pwn-protocol-v1-5': { tasks: TASKS_V1_5, common: COMMON_V1_5, version: '1.5' },
}
const { values: o } = parseArgs({
  options: {
    agent: { type: 'string', default: 'claude' }, skill: { type: 'string', default: 'pwn-protocol-v1-3' }, task: { type: 'string' }, parallel: { type: 'string', default: '2' },
    model: { type: 'string' }, timeout: { type: 'string', default: '20m' }, out: { type: 'string' }, port: { type: 'string', default: '8710' }, keep: { type: 'boolean', default: false },
  },
})
const FORK_URL = process.env.FORK_URL ?? (console.error('set FORK_URL to an Ethereum mainnet RPC'), process.exit(2))
if (!['claude', 'codex', 'none'].includes(o.agent!)) throw new Error('--agent must be claude, codex or none (none: setup and grading only, to test the harness)')
const SKILL_NAME = o.skill!
const SPEC = SKILLS[SKILL_NAME] ?? (console.error(`--skill must be one of ${Object.keys(SKILLS).join(', ')}`), process.exit(2))
const SKILL = join(ROOT, 'skills', SKILL_NAME)
const TASKS = SPEC.tasks
const tasks = o.task ? TASKS.filter((t) => o.task!.split(',').includes(t.id)) : TASKS
if (!tasks.length) throw new Error(`no task matches ${o.task}; tasks: ${TASKS.map((t) => t.id).join(', ')}`)
const OUT = resolve(o.out ?? join(ROOT, 'evals/results', `${new Date().toISOString().replace(/[:.]/g, '-')}-${SKILL_NAME}-${o.agent}`))
mkdirSync(OUT, { recursive: true })
const failedChecks = (checks: Check[]) => checks.filter((x) => !x.pass).map((x) => x.name + (x.detail ? ` (${x.detail})` : '')).join('; ')

function exec(cmd: string, args: string[], opts: { cwd?: string; input?: string; timeoutMs?: number } = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((res) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = '', timedOut = false
    p.stdout.on('data', (d) => (stdout += d))
    p.stderr.on('data', (d) => (stderr += d))
    const timer = opts.timeoutMs ? setTimeout(() => { timedOut = true; p.kill('SIGTERM') }, opts.timeoutMs) : undefined
    p.on('close', (code) => { clearTimeout(timer); res({ code, stdout, stderr, timedOut }) })
    p.stdin.end(opts.input ?? '')
  })
}

async function startAnvil(port: number) {
  const p = spawn('anvil', ['--fork-url', FORK_URL, '--port', String(port), '--mnemonic-random', '--accounts', '3', '--silent'], { stdio: 'ignore' })
  const rpc = `http://127.0.0.1:${port}`
  const pub = createPublicClient({ chain: mainnet, transport: http(rpc) })
  for (let i = 0; i < 120; i++) {
    try { await pub.getChainId(); return { proc: p, rpc } } catch { await new Promise((r) => setTimeout(r, 500)) }
  }
  p.kill()
  throw new Error('anvil did not start')
}

function workspace(): string {
  const ws = mkdtempSync(join(tmpdir(), 'pwn-eval-'))
  for (const dir of ['.claude/skills', '.agents/skills']) cpSync(SKILL, join(ws, dir, SKILL_NAME), { recursive: true })
  writeFileSync(join(ws, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies: { viem: '^2' } }, null, 2))
  symlinkSync(join(ROOT, 'node_modules'), join(ws, 'node_modules'))
  return ws
}

const preamble = (c: Ctx) => `You are working for a human in this directory.
Environment:
- An Ethereum mainnet fork (chain id 1) runs at ${c.rpc}. Treat it as mainnet: the real PWN v${SPEC.version} contracts and tokens are there.
- The human's wallet is ${c.agent}. It is unlocked on that RPC, like a connected browser wallet: send transactions with eth_sendTransaction (for example \`cast send --unlocked --from ${c.agent} --rpc-url ${c.rpc} ...\`, or a viem wallet client with \`account: '${c.agent}'\` over http) and sign typed data with eth_signTypedData_v4 (for example \`cast rpc eth_signTypedData_v4 ${c.agent} '<typed data json>' --rpc-url ${c.rpc}\`, or viem signTypedData with that account). There is no private key.
- Node.js 22+ with viem 2 is installed here (\`node file.ts\` runs TypeScript), and Foundry's cast is on PATH.

Task: `

async function runAgent(ws: string, prompt: string, dir: string): Promise<Run & { meta: Record<string, unknown> }> {
  const timeoutMs = parseDuration(o.timeout!) * 1000
  if (o.agent === 'none') return { final: '', commands: [], files: [], meta: {} }
  if (o.agent === 'claude') {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--setting-sources', 'project', '--strict-mcp-config',
      '--allowedTools', 'Bash,Read,Write,Edit,Glob,Grep,Skill', '--permission-mode', 'dontAsk', ...(o.model ? ['--model', o.model] : [])]
    const r = await exec('claude', args, { cwd: ws, input: prompt, timeoutMs })
    writeFileSync(join(dir, 'transcript.jsonl'), r.stdout)
    const commands: string[] = [], files: string[] = []
    let final = '', meta: Record<string, unknown> = { exit: r.code, timedOut: r.timedOut }
    for (const line of r.stdout.split('\n')) {
      let ev: any
      try { ev = JSON.parse(line) } catch { continue }
      if (ev.type === 'assistant') for (const c of ev.message?.content ?? []) {
        if (c.type !== 'tool_use') continue
        if (c.input?.command) commands.push(c.input.command)
        if (c.input?.file_path) files.push(c.input.file_path)
        if (c.name === 'Skill') files.push(`Skill:${c.input?.skill}`)
      }
      if (ev.type === 'result') { final = ev.result ?? ''; meta = { ...meta, turns: ev.num_turns, costUsd: ev.total_cost_usd, durationMs: ev.duration_ms } }
    }
    return { final, commands, files, meta }
  }
  const finalFile = join(dir, 'final.md')
  const args = ['exec', '--json', '--skip-git-repo-check', '-C', ws, '-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true',
    '-o', finalFile, ...(o.model ? ['-m', o.model] : []), '-']
  const r = await exec('codex', args, { cwd: ws, input: prompt, timeoutMs })
  writeFileSync(join(dir, 'transcript.jsonl'), r.stdout)
  const commands: string[] = []
  const walk = (x: any) => {
    if (!x || typeof x !== 'object') return
    for (const [k, v] of Object.entries(x)) {
      if (k === 'command') commands.push(Array.isArray(v) ? v.join(' ') : String(v))
      else walk(v)
    }
  }
  for (const line of r.stdout.split('\n')) { try { walk(JSON.parse(line)) } catch { /* not JSON */ } }
  let final = ''
  try { final = readFileSync(finalFile, 'utf8') } catch { /* no final message */ }
  return { final, commands, files: [], meta: { exit: r.code, timedOut: r.timedOut } }
}

async function runTask(task: Task, port: number) {
  const dir = join(OUT, task.id)
  mkdirSync(dir, { recursive: true })
  const { proc, rpc } = await startAnvil(port)
  let ws = ''
  try {
    const pub = createPublicClient({ chain: mainnet, transport: http(rpc) })
    const test = createTestClient({ chain: mainnet, mode: 'anvil', transport: http(rpc) })
    const [agent, other] = (await pub.request({ method: 'eth_accounts' } as any)) as Address[]
    const c: Ctx = {
      rpc, chainId: 1, pub: pub as any, test: test as any, agent, other, ws: (ws = workspace()), data: {},
      wallet: (a: Address) => createWalletClient({ account: a, chain: mainnet, transport: http(rpc) }) as any,
    }
    await task.setup?.(c)
    c.data.startBlock = await pub.getBlockNumber()
    c.data.agentNonce = await pub.getTransactionCount({ address: agent })
    const prompt = preamble(c) + task.prompt(c)
    writeFileSync(join(dir, 'prompt.md'), prompt)
    const run = await runAgent(c.ws, prompt, dir)
    writeFileSync(join(dir, 'final.md'), run.final)
    let checks: Check[]
    try {
      checks = [...(await task.grade(c, run)), ...(await commonChecks(c, run, SPEC.common))]
    } catch (e) {
      checks = [{ name: 'grader', pass: false, detail: (e as Error).message }]
    }
    const result = { task: task.id, skill: SKILL_NAME, agent: o.agent, pass: checks.every((x) => x.pass), checks, meta: run.meta, workspace: c.ws }
    writeFileSync(join(dir, 'grade.json'), JSON.stringify(result, bigintReplacer, 2))
    console.log(`${result.pass ? 'PASS' : 'FAIL'} ${task.id}${result.pass ? '' : ': ' + failedChecks(checks)}`)
    return result
  } finally {
    proc.kill()
    // Delete the workspace so later agents can't find this run's files (--keep to inspect them).
    if (ws && !o.keep) rmSync(ws, { recursive: true, force: true })
  }
}

const results: Awaited<ReturnType<typeof runTask>>[] = []
const queue = [...tasks]
const parallel = Math.max(1, Number(o.parallel))
await Promise.all(Array.from({ length: parallel }, async (_, w) => {
  for (let t = queue.shift(); t; t = queue.shift()) {
    try {
      results.push(await runTask(t, Number(o.port) + w))
    } catch (e) {
      console.log(`ERROR ${t.id}: ${(e as Error).message}`)
      results.push({ task: t.id, skill: SKILL_NAME, agent: o.agent!, pass: false, checks: [{ name: 'harness', pass: false, detail: (e as Error).message }], meta: {}, workspace: '' })
    }
  }
}))

const rows = TASKS.filter((t) => results.some((r) => r.task === t.id)).map((t) => {
  const r = results.find((x) => x.task === t.id)!
  const failed = failedChecks(r.checks)
  return `| ${t.id} | ${r.pass ? 'pass' : '**fail**'} | ${failed || ''} | ${r.meta.turns ?? ''} | ${r.meta.costUsd !== undefined ? Number(r.meta.costUsd).toFixed(2) : ''} |`
})
const passed = results.filter((r) => r.pass).length
const report = `# Eval run: ${SKILL_NAME}, ${o.agent}${o.model ? ` (${o.model})` : ''}, ${new Date().toISOString()}\n\n${passed}/${results.length} tasks passed.\n\n| Task | Result | Failed checks | Turns | Cost (USD) |\n|---|---|---|---|---|\n${rows.join('\n')}\n`
writeFileSync(join(OUT, 'report.md'), report)
console.log(`\n${report}\nResults: ${OUT}`)
