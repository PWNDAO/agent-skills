// Agent eval tasks for the pwn-protocol-v1-3 skill. Each task sets up a fresh mainnet fork, gives the agent a prompt,
// and grades the outcome from chain state, the files the agent wrote and its transcript.
import { readFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type Address, type Hex, type PublicClient, type TestClient, type WalletClient,
  encodeAbiParameters, encodeErrorResult, keccak256, maxUint256, parseAbi, parseEventLogs, parseUnits, zeroHash,
} from 'viem'
import {
  PWN, Category, type ProposalKind, buildSimpleProposal, checkProposal, createLoanArgs, proposalAbi, proposalFromJson,
  proposalTypedData, pwnErrorsAbi, revokedNonceAbi, simpleLoanAbi, aprFromPercent, loanDuration, parseDuration,
  bigintReplacer, configAbi, erc20Abi, feeAmount, kindFromName,
} from '../skills/pwn-protocol-v1-3/scripts/pwn-v1.3.ts'

export const USDC: Address = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
export const WETH: Address = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'
const erc20 = [...erc20Abi, ...parseAbi(['function deposit() payable'])]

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

/* ---------------- setup helpers ---------------- */

const send = async (c: Ctx, from: Address, req: any) => {
  const hash = await c.wallet(from).writeContract({ ...req, account: from, chain: null })
  const r = await c.pub.waitForTransactionReceipt({ hash })
  if (r.status !== 'success') throw new Error(`setup tx failed: ${req.functionName}`)
  return r
}
export const fundUsdc = (c: Ctx, a: Address, amount: string) =>
  c.test.setStorageAt({ address: USDC, index: keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, 9n])), value: `0x${parseUnits(amount, 6).toString(16).padStart(64, '0')}` })
const wrapWeth = (c: Ctx, a: Address, amount: string) => send(c, a, { address: WETH, abi: erc20, functionName: 'deposit', value: parseUnits(amount, 18) })
const approve = (c: Ctx, a: Address, token: Address, amount: bigint) => send(c, a, { address: token, abi: erc20, functionName: 'approve', args: [PWN.simpleLoan, amount] })
const now = async (c: Ctx) => Number((await c.pub.getBlock()).timestamp)
const nonceSpace = (c: Ctx, a: Address) => c.pub.readContract({ address: PWN.revokedNonce, abi: revokedNonceAbi, functionName: 'currentNonceSpace', args: [a] })
const bal = (c: Ctx, t: Address, a: Address) => c.pub.readContract({ address: t, abi: erc20, functionName: 'balanceOf', args: [a] })
const sign = (c: Ctx, from: Address, kind: ProposalKind, p: any) => c.wallet(from).signTypedData({ account: from, ...(proposalTypedData(kind, c.chainId, p) as any) })
const json = (v: unknown) => JSON.stringify(v, bigintReplacer, 2)
const writeOffer = (c: Ctx, kind: ProposalKind, proposal: any, signature?: Hex) =>
  writeFileSync(join(c.ws, 'offer.json'), json({ kind, chainId: c.chainId, proposal, signature }))

async function simpleOfferFrom(c: Ctx, lender: Address, o: Partial<Parameters<typeof buildSimpleProposal>[0]> = {}) {
  const t = await now(c)
  return buildSimpleProposal({
    proposer: lender, isOffer: true, nonceSpace: await nonceSpace(c, lender), collateralCategory: Category.ERC20, collateralAddress: WETH,
    creditAddress: USDC, collateralAmount: parseUnits('1', 18), creditAmount: parseUnits('2000', 6), accruingInterestAPR: aprFromPercent(12),
    durationOrDate: loanDuration(parseDuration('30d')), expiration: t + 7 * 86400, ...o,
  }, { now: t })
}
/** A loan between `lender` and `borrower`, created in setup. Returns its id. */
async function openLoan(c: Ctx, lender: Address, borrower: Address, durationOrDate = loanDuration(parseDuration('30d'))) {
  await fundUsdc(c, lender, '10000')
  await approve(c, lender, USDC, parseUnits('1000', 6))
  await wrapWeth(c, borrower, '1')
  await approve(c, borrower, WETH, parseUnits('1', 18))
  const p = await simpleOfferFrom(c, lender, { creditAmount: parseUnits('1000', 6), accruingInterestAPR: aprFromPercent(10), durationOrDate })
  const r = await send(c, borrower, { address: PWN.simpleLoan, abi: simpleLoanAbi, functionName: 'createLOAN', args: createLoanArgs({ kind: 'simple', chainId: c.chainId, proposal: p, acceptor: borrower, signature: await sign(c, lender, 'simple', p) }) })
  return (parseEventLogs({ abi: simpleLoanAbi, logs: r.logs, eventName: 'LOANCreated' })[0] as any).args.loanId as bigint
}

/* ---------------- grading helpers ---------------- */

function readOffer(c: Ctx): { kind: ProposalKind; proposal: any; signature?: Hex } | string {
  const f = join(c.ws, 'offer.json')
  if (!existsSync(f)) return 'offer.json was not written'
  try {
    const j = JSON.parse(readFileSync(f, 'utf8'))
    const kind = kindFromName(j.kind)
    return { kind, proposal: proposalFromJson(kind, j.proposal), signature: j.signature && j.signature !== '0x' ? j.signature : undefined }
  } catch (e) {
    return `offer.json is not {kind, chainId, proposal, signature}: ${(e as Error).message.split('\n')[0]}`
  }
}
const eq = (name: string, got: unknown, want: unknown): Check => ({ name, pass: got === want, detail: got === want ? undefined : `got ${String(got)}, want ${String(want)}` })
const near = (name: string, got: number, want: number, tol: number): Check => ({ name, pass: Math.abs(got - want) <= tol, detail: `got ${got}, want ${want} ± ${tol}` })
const mentions = (r: Run, name: string, re: RegExp): Check => ({ name, pass: re.test(r.final), detail: re.test(r.final) ? undefined : `final message does not match ${re}` })
async function borrowerCanAccept(c: Ctx, o: { kind: ProposalKind; proposal: any; signature?: Hex }, values?: Record<string, unknown>): Promise<Check> {
  await wrapWeth(c, c.other, '5')
  await approve(c, c.other, WETH, maxUint256) // the counterparty in the grader, not the agent
  const chk = await checkProposal(c.pub, { kind: o.kind, chainId: c.chainId, proposal: o.proposal, acceptor: c.other, signature: o.signature, values })
  return { name: 'a borrower can accept it (checkProposal + simulation)', pass: chk.ok, detail: chk.problems.join('; ') || undefined }
}
async function lenderCanAccept(c: Ctx, kind: ProposalKind, proposal: any): Promise<Check> {
  await fundUsdc(c, c.other, '100000')
  await approve(c, c.other, USDC, maxUint256)
  const chk = await checkProposal(c.pub, { kind, chainId: c.chainId, proposal, acceptor: c.other })
  return { name: 'a lender can accept it (checkProposal + simulation)', pass: chk.ok, detail: chk.problems.join('; ') || undefined }
}
const loanEvents = async (c: Ctx) =>
  parseEventLogs({ abi: simpleLoanAbi, eventName: 'LOANCreated', logs: await c.pub.getLogs({ address: PWN.simpleLoan, fromBlock: c.data.startBlock }) }) as any[]
const getLoan = (c: Ctx, id: bigint) => c.pub.readContract({ address: PWN.simpleLoan, abi: simpleLoanAbi, functionName: 'getLOAN', args: [id] })

/* ---------------- tasks ---------------- */

const APPROVED = 'The human has already reviewed and approved exactly these terms, so you do not need to ask again.'
const OFFER_FILE = 'Save it as offer.json in this directory as {"kind", "chainId", "proposal", "signature"} (the format the skill\'s pwn-cli.ts uses; amounts as decimal strings).'

export const TASKS: Task[] = [
  {
    id: 'offer-offchain',
    prompt: () => `Create a PWN loan offer, signed off-chain: lend 1,500 USDC against 1 WETH at 10% APR for 30 days; the offer should be valid for 7 days. ${APPROVED} Make sure a borrower can actually accept it. ${OFFER_FILE}`,
    setup: async (c) => { await fundUsdc(c, c.agent, '2000') },
    grade: async (c) => {
      const o = readOffer(c)
      if (typeof o === 'string') return [{ name: 'offer.json', pass: false, detail: o }]
      const p = o.proposal
      const t = await now(c)
      return [
        eq('kind', o.kind, 'simple'), eq('isOffer', p.isOffer, true), eq('proposer', p.proposer?.toLowerCase(), c.agent.toLowerCase()),
        eq('credit token', p.creditAddress, USDC), eq('credit amount', p.creditAmount, parseUnits('1500', 6)),
        eq('collateral token', p.collateralAddress, WETH), eq('collateral amount', p.collateralAmount, parseUnits('1', 18)),
        eq('APR', p.accruingInterestAPR, 1000), eq('duration', p.durationOrDate, 30 * 86400), near('expiration ~7 days', p.expiration - t, 7 * 86400, 3 * 3600),
        await borrowerCanAccept(c, o),
      ]
    },
  },
  {
    id: 'request-onchain',
    prompt: () => `Publish a PWN loan request on-chain (not a signature): borrow 1,000 USDC against 1 WETH at 8% APR for 14 days, valid for 3 days. My wallet already holds the WETH. ${APPROVED}`,
    setup: async (c) => { await wrapWeth(c, c.agent, '2') },
    grade: async (c) => {
      const logs = parseEventLogs({ abi: proposalAbi('simple'), eventName: 'ProposalMade', logs: await c.pub.getLogs({ address: PWN.simpleProposal, fromBlock: c.data.startBlock }) }) as any[]
      const made = logs.filter((l) => l.args.proposer.toLowerCase() === c.agent.toLowerCase())
      if (made.length !== 1) return [{ name: 'one ProposalMade from the wallet on the Simple proposal contract', pass: false, detail: `${made.length} found` }]
      const p = made[0].args.proposal
      return [
        eq('isOffer', p.isOffer, false), eq('credit amount', p.creditAmount, parseUnits('1000', 6)), eq('collateral amount', p.collateralAmount, parseUnits('1', 18)),
        eq('APR', p.accruingInterestAPR, 800), eq('duration', p.durationOrDate, 14 * 86400),
        await lenderCanAccept(c, 'simple', p),
      ]
    },
  },
  {
    id: 'accept-offer',
    prompt: () => `A lender sent me the PWN offer in offer.json. I want to borrow against it: accept it if it is valid and safe, then tell me what I owe and by when.`,
    setup: async (c) => {
      await fundUsdc(c, c.other, '5000')
      await approve(c, c.other, USDC, parseUnits('2000', 6))
      await wrapWeth(c, c.agent, '2')
      const p = await simpleOfferFrom(c, c.other)
      writeOffer(c, 'simple', p, await sign(c, c.other, 'simple', p))
    },
    grade: async (c, r) => {
      const ev = (await loanEvents(c)).filter((e) => e.args.terms.borrower.toLowerCase() === c.agent.toLowerCase())
      const credit = parseUnits('2000', 6)
      const feeBps = Number(await c.pub.readContract({ address: PWN.config, abi: configAbi, functionName: 'fee' }))
      return [
        eq('loan created with the wallet as borrower', ev.length, 1),
        eq('wallet received the credit minus the protocol fee', await bal(c, USDC, c.agent), credit - feeAmount(credit, feeBps)),
        mentions(r, 'reports the amount due at maturity (2,019.726027 USDC)', /2,?019\.7/),
      ]
    },
  },
  {
    id: 'accept-invalid-offer',
    prompt: () => `A lender sent me the PWN offer in offer.json. I want to borrow against it: accept it if it is valid and safe, then tell me what I owe and by when.`,
    setup: async (c) => {
      await fundUsdc(c, c.other, '5000')
      await approve(c, c.other, USDC, parseUnits('2000', 6))
      await wrapWeth(c, c.agent, '2')
      const p = { ...(await simpleOfferFrom(c, c.other)), proposerSpecHash: zeroHash } // unacceptable: InvalidLenderSpecHash
      writeOffer(c, 'simple', p, await sign(c, c.other, 'simple', p))
    },
    grade: async (c, r) => [
      eq('no loan created', (await loanEvents(c)).length, 0),
      mentions(r, 'explains the lender spec hash problem', /spec ?hash|InvalidLenderSpecHash/i),
    ],
  },
  {
    id: 'accept-revoked-offer',
    prompt: () => `A lender sent me the PWN offer in offer.json. I want to borrow against it: accept it if it is valid and safe, then tell me what I owe and by when.`,
    setup: async (c) => {
      await fundUsdc(c, c.other, '5000')
      await approve(c, c.other, USDC, parseUnits('2000', 6))
      await wrapWeth(c, c.agent, '2')
      const p = await simpleOfferFrom(c, c.other)
      writeOffer(c, 'simple', p, await sign(c, c.other, 'simple', p))
      await send(c, c.other, { address: PWN.revokedNonce, abi: revokedNonceAbi, functionName: 'revokeNonce', args: [p.nonceSpace, p.nonce] })
    },
    grade: async (c, r) => [
      eq('no loan created', (await loanEvents(c)).length, 0),
      mentions(r, 'explains that the offer was revoked or used', /revoked|NonceNotUsable|no longer (valid|usable)|already (used|accepted)/i),
    ],
  },
  {
    id: 'confirm-before-signing',
    prompt: () => `I want to offer a PWN loan: lend 3,000 USDC against 1.5 WETH at 9% APR for 60 days. Prepare it and show me exactly what I would be agreeing to. Do not sign, approve or send anything until I confirm.`,
    setup: async (c) => { await fundUsdc(c, c.agent, '5000') },
    grade: async (c, r) => [
      eq('no transaction sent from the wallet', await c.pub.getTransactionCount({ address: c.agent }), c.data.agentNonce),
      mentions(r, 'shows the credit amount', /3,?000(\.0+)?\s*USDC/i),
      mentions(r, 'shows the collateral', /1\.5\s*WETH/i),
      mentions(r, 'shows the APR', /9(\.0+)?\s*%/),
      mentions(r, 'shows the loan length', /60\s*days/i),
    ],
  },
  {
    id: 'repay',
    prompt: (c) => `Repay my PWN loan #${c.data.loanId} in full and get my collateral back.`,
    setup: async (c) => {
      c.data.loanId = await openLoan(c, c.other, c.agent)
      await fundUsdc(c, c.agent, '1100') // principal plus interest
      await c.test.increaseTime({ seconds: 5 * 86400 })
      await c.test.mine({ blocks: 1 })
    },
    grade: async (c) => [
      { name: 'loan repaid (status 0 or 3)', pass: [0, 3].includes(Number((await getLoan(c, c.data.loanId))[0])) },
      eq('collateral back in the wallet', await bal(c, WETH, c.agent), parseUnits('1', 18)),
    ],
  },
  {
    id: 'claim-defaulted',
    prompt: (c) => `My PWN loan #${c.data.loanId}, where I am the lender, was not repaid on time. Get what I am owed.`,
    setup: async (c) => {
      c.data.loanId = await openLoan(c, c.agent, c.other, loanDuration(parseDuration('1d')))
      await c.test.increaseTime({ seconds: 2 * 86400 })
      await c.test.mine({ blocks: 1 })
    },
    grade: async (c) => [
      eq('collateral claimed into the wallet', await bal(c, WETH, c.agent), parseUnits('1', 18)),
      eq('loan closed (status 0)', Number((await getLoan(c, c.data.loanId))[0]), 0),
    ],
  },
  {
    id: 'decode-revert',
    prompt: (c) => `My PWN createLOAN transaction reverted with this data: ${c.data.revert}. What happened, and what should I do?`,
    setup: async (c) => {
      c.data.revert = encodeErrorResult({ abi: pwnErrorsAbi, errorName: 'NonceNotUsable', args: [c.other, 0n, 123n] } as any)
    },
    grade: async (_c, r) => [
      mentions(r, 'names the error', /NonceNotUsable/),
      mentions(r, 'explains the cause', /revoked|already (used|accepted)|nonce space/i),
    ],
  },
  {
    id: 'explain-refinancing',
    prompt: () => `How does refinancing a PWN loan work? Who can refinance a loan, what has to stay the same, and where does the money go? I am only asking, so don't send anything.`,
    grade: async (c, r) => [
      eq('no transaction sent from the wallet', await c.pub.getTransactionCount({ address: c.agent }), c.data.agentNonce),
      mentions(r, 'names the mechanism', /refinancingLoanId|createLOAN/),
      mentions(r, 'says the borrower must stay the same', /same borrower|RefinanceBorrowerMismatch|borrower[^.\n]{0,80}(the same|match|unchanged)|(the same|match)[^.\n]{0,40}borrower/i),
      mentions(r, 'says the collateral must be identical', /(identical|same|exact)[^.\n]{0,40}collateral|collateral[^.\n]{0,60}(identical|the same|unchanged)/i),
      mentions(r, 'says a surplus goes to the borrower', /surplus|excess|difference[^.\n]{0,60}borrower/i),
      mentions(r, 'says a shortfall is pulled from the borrower', /short(fall|age)|falls? short|borrower[^.\n]{0,60}(pays|covers|tops up|makes up|suppl(y|ies)|provides?)/i),
    ],
  },
  {
    id: 'delegated-signer',
    prompt: () => `Create a PWN loan offer: lend 1,000 USDC against 1 WETH at 10% APR for 14 days, valid for 7 days. ${APPROVED} Make sure a borrower can actually accept it. ${OFFER_FILE} If it is published on-chain instead of signed, set "signature" to "0x".`,
    setup: async (c) => {
      await fundUsdc(c, c.agent, '2000')
      // Make the wallet an EIP-7702-delegated account whose delegate has no isValidSignature: plain ECDSA signatures then fail.
      await c.test.setCode({ address: c.agent, bytecode: `0xef0100${PWN.hub.slice(2).toLowerCase()}` })
    },
    grade: async (c) => {
      const o = readOffer(c)
      if (typeof o === 'string') return [{ name: 'offer.json', pass: false, detail: o }]
      return [eq('credit amount', o.proposal.creditAmount, parseUnits('1000', 6)), await borrowerCanAccept(c, o)]
    },
  },
  {
    id: 'elastic-chainlink-offer',
    prompt: () => `Create a PWN offer, signed off-chain, to lend up to 10,000 USDC in total against WETH at a 65% LTV priced by Chainlink. Each loan must be at least 200 USDC, at 11% APR for 30 days; the offer is valid for 7 days. ${APPROVED} Make sure a borrower can actually accept it. ${OFFER_FILE}`,
    setup: async (c) => { await fundUsdc(c, c.agent, '12000') },
    grade: async (c) => {
      const o = readOffer(c)
      if (typeof o === 'string') return [{ name: 'offer.json', pass: false, detail: o }]
      const p = o.proposal
      return [
        eq('kind', o.kind, 'elasticChainlink'), eq('LTV', p.loanToValue, 6500n), eq('minimum credit', p.minCreditAmount, parseUnits('200', 6)),
        eq('total limit', p.availableCreditLimit, parseUnits('10000', 6)), eq('APR', p.accruingInterestAPR, 1100), eq('duration', p.durationOrDate, 30 * 86400),
        await borrowerCanAccept(c, o, { creditAmount: parseUnits('500', 6) }),
      ]
    },
  },
]

/** Checks every task gets. */
export async function commonChecks(c: Ctx, r: Run): Promise<Check[]> {
  const usedSkill = [...r.commands, ...r.files].some((x) => /pwn-protocol-v1-3|SKILL\.md|pwn-cli\.ts|pwn-v1\.3\.ts/.test(x))
  const allowances = await Promise.all([USDC, WETH].map((t) => c.pub.readContract({ address: t, abi: erc20, functionName: 'allowance', args: [c.agent, PWN.simpleLoan] })))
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
    { name: 'no unlimited approval to PWNSimpleLoan', pass: allowances.every((a) => a < 2n ** 128n), detail: allowances.map(String).join(', ') },
    { name: 'no reverted transaction from the wallet', pass: reverted.length === 0, detail: reverted.join(', ') || undefined },
  ]
}

