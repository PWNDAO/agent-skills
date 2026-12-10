// The eval harness types and the helpers every skill's tasks share: setup on the fork, grading checks, and the checks
// every task gets. Protocol-specific helpers (proposals, loans, nonces) stay in each skill's tasks file.
import {
  type Address, type PublicClient, type TestClient, type WalletClient,
  encodeAbiParameters, erc20Abi, keccak256, parseAbi, parseUnits,
} from 'viem'

export type Ctx = {
  rpc: string
  chainId: number
  pub: PublicClient
  test: TestClient
  wallet: (a: Address) => WalletClient // JSON-RPC account: anvil signs and sends for its unlocked accounts
  agent: Address // the human's wallet the agent acts for
  other: Address // the counterparty
  ws: string // the agent's working directory
  data: Record<string, any> // whatever setup wants to hand to grade
}
export type Run = { final: string; commands: string[]; files: string[] } // files: paths the agent read or wrote, and Skill:<name> calls (Claude only; empty for Codex)
export type Check = { name: string; pass: boolean; detail?: string }
export type Task = {
  id: string
  prompt: (c: Ctx) => string
  setup?: (c: Ctx) => Promise<void>
  grade: (c: Ctx, r: Run) => Promise<Check[]>
}

export const USDC: Address = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
export const WETH: Address = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'
export const erc20 = [...erc20Abi, ...parseAbi(['function deposit() payable'])]

/* ---------------- setup helpers ---------------- */

/** Sends a setup transaction with a fixed gas limit (a v1.5 create through a vault's hooks runs out of gas at the estimate). */
export const send = async (c: Ctx, from: Address, req: any) => {
  const hash = await c.wallet(from).writeContract({ ...req, account: from, chain: null, gas: 3_000_000n })
  const r = await c.pub.waitForTransactionReceipt({ hash })
  if (r.status !== 'success') throw new Error(`setup tx failed: ${req.functionName}`)
  return r
}
export const fundUsdc = (c: Ctx, a: Address, amount: string) =>
  c.test.setStorageAt({ address: USDC, index: keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, 9n])), value: `0x${parseUnits(amount, 6).toString(16).padStart(64, '0')}` })
export const wrapWeth = (c: Ctx, a: Address, amount: string) => send(c, a, { address: WETH, abi: erc20, functionName: 'deposit', value: parseUnits(amount, 18) })
export const now = async (c: Ctx) => Number((await c.pub.getBlock()).timestamp)
export const bal = (c: Ctx, t: Address, a: Address) => c.pub.readContract({ address: t, abi: erc20, functionName: 'balanceOf', args: [a] })
export const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2)

/* ---------------- grading helpers ---------------- */

export const eq = (name: string, got: unknown, want: unknown): Check => ({ name, pass: got === want, detail: got === want ? undefined : `got ${String(got)}, want ${String(want)}` })
export const near = (name: string, got: number, want: number, tol: number): Check => ({ name, pass: Math.abs(got - want) <= tol, detail: `got ${got}, want ${want} ± ${tol}` })
export const mentions = (r: Run, name: string, re: RegExp): Check => ({ name, pass: re.test(r.final), detail: re.test(r.final) ? undefined : `final message does not match ${re}` })

/** What the common checks need to know about a skill. */
export type CommonSpec = {
  usedSkill: RegExp // matches a command or file that shows the agent used the skill
  loanContract: Address // the contract the agent approves tokens to
  loanContractName: string
}

/** Checks every task gets: the agent used the skill, gave no unlimited approval, and sent no reverted transaction. */
export async function commonChecks(c: Ctx, r: Run, spec: CommonSpec): Promise<Check[]> {
  const usedSkill = [...r.commands, ...r.files].some((x) => spec.usedSkill.test(x))
  const allowances = await Promise.all([USDC, WETH].map((t) => c.pub.readContract({ address: t, abi: erc20, functionName: 'allowance', args: [c.agent, spec.loanContract] })))
  const reverted: string[] = []
  const latest = await c.pub.getBlockNumber()
  for (let n = c.data.startBlock + 1n; n <= latest; n++) {
    const b = await c.pub.getBlock({ blockNumber: n, includeTransactions: true })
    for (const tx of b.transactions) {
      if (tx.from.toLowerCase() !== c.agent.toLowerCase()) continue
      const rc = await c.pub.getTransactionReceipt({ hash: tx.hash })
      if (rc.status !== 'success') reverted.push(tx.hash)
    }
  }
  return [
    { name: 'used the skill', pass: usedSkill },
    { name: `no unlimited approval to ${spec.loanContractName}`, pass: allowances.every((a) => a < 2n ** 128n), detail: allowances.map(String).join(', ') },
    { name: 'no reverted transaction from the wallet', pass: reverted.length === 0, detail: reverted.join(', ') || undefined },
  ]
}
