// Agent eval tasks for the pwn-protocol-v1-5 skill. Same harness and types as tasks.ts (v1.3): each task sets up a
// fresh mainnet fork, gives the agent a prompt, and grades the outcome from chain state, files and the transcript.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Address, type Hex, encodeErrorResult, keccak256, maxUint256, parseEventLogs, parseUnits, toHex } from 'viem'
import {
  PWN, CROWDSOURCE_LENDER_VAULT, DENOMINATION, LoanStatus, aprFromPercent, buildInstallmentsProposal, checkProposal,
  configAbi, createArgs, crowdsourceVaultAbi, decodeProposal, feeAmount, findVaultOffer, getLoan, installmentsProduct, isDefaultedAt, lenderClaim, loanAbi, ltvFromPercent, makeProposalAcceptableTx,
  minimumRepayment, AAVE_V3_POOL, parseDuration, PROPOSAL_TYPES, proposalFromJson, pwnErrorsAbi, revokedNonceAbi, type InstallmentsProposal,
} from '../skills/pwn-protocol-v1-5/scripts/pwn-v1.5.ts'
import {
  type Check, type CommonSpec, type Ctx, type Task, USDC, WETH, bal, eq, erc20, fundUsdc, json, mentions, near, now, send, wrapWeth,
} from './shared.ts'

const PATH = { feedIntermediaryDenominations: [DENOMINATION.USD], feedInvertFlags: [false, true] } // USDC → USD → ETH

/* ---------------- setup helpers ---------------- */

const sendTx = async (c: Ctx, from: Address, tx: { to: Address; data: Hex }) => {
  const hash = await c.wallet(from).sendTransaction({ account: from, chain: null, to: tx.to, data: tx.data, gas: 3_000_000n })
  const r = await c.pub.waitForTransactionReceipt({ hash })
  if (r.status !== 'success') throw new Error('setup tx failed')
  return r
}
const approve = (c: Ctx, a: Address, token: Address, amount: bigint, spender: Address = PWN.loan) => send(c, a, { address: token, abi: erc20, functionName: 'approve', args: [spender, amount] })
const nonceSpace = (c: Ctx, a: Address) => c.pub.readContract({ address: PWN.revokedNonce, abi: revokedNonceAbi, functionName: 'currentNonceSpace', args: [a] })
const warp = async (c: Ctx, seconds: number) => { await c.test.increaseTime({ seconds }); await c.test.mine({ blocks: 1 }) }

async function offerFrom(c: Ctx, lender: Address, o: Partial<Parameters<typeof buildInstallmentsProposal>[0]> = {}) {
  const t = await now(c)
  return buildInstallmentsProposal({
    isProposerLender: true, collateralAddress: WETH, creditAddress: USDC, ...PATH, nonceSpace: await nonceSpace(c, lender),
    loanToValue: ltvFromPercent(50), interestAPR: aprFromPercent(10), duration: parseDuration('60d'), postponement: parseDuration('15d'),
    minCreditAmount: parseUnits('100', 6), expiration: t + 7 * 86400, ...o,
  }, { now: t, chainId: c.chainId })
}
const writeProposal = (c: Ctx, proposer: Address, proposal: InstallmentsProposal, extra: Record<string, unknown> = {}) =>
  writeFileSync(join(c.ws, 'offer.json'), json({ chainId: c.chainId, product: installmentsProduct(c.chainId), proposer, proposal, ...extra }))

/** A running Installments loan of 1,000 USDC from `lender` to `borrower`, created in setup. Returns its id. */
async function openLoan(c: Ctx, lender: Address, borrower: Address, o: Partial<Parameters<typeof buildInstallmentsProposal>[0]> = {}) {
  await fundUsdc(c, lender, '10000')
  await approve(c, lender, USDC, parseUnits('1000', 6))
  await wrapWeth(c, borrower, '3')
  await approve(c, borrower, WETH, parseUnits('3', 18))
  const p = await offerFrom(c, lender, o)
  await sendTx(c, lender, makeProposalAcceptableTx(c.chainId, p))
  const r = await send(c, borrower, { address: PWN.loan, abi: loanAbi, functionName: 'create', args: createArgs({ chainId: c.chainId, proposer: lender, proposal: p, acceptor: borrower, creditAmount: parseUnits('1000', 6) }) })
  return (parseEventLogs({ abi: loanAbi, logs: r.logs, eventName: 'LOANCreated' })[0] as any).args.loanId as bigint
}

/* ---------------- grading helpers ---------------- */

function readProposalFile(c: Ctx): { proposer?: Address; proposal: InstallmentsProposal; signature?: Hex; inclusionProof?: Hex[] } | string {
  const f = join(c.ws, 'offer.json')
  if (!existsSync(f)) return 'offer.json was not written'
  try {
    const j = JSON.parse(readFileSync(f, 'utf8'))
    return { proposer: j.proposer, proposal: proposalFromJson(j.proposal), signature: j.signature && j.signature !== '0x' ? j.signature : undefined, inclusionProof: j.inclusionProof?.length ? j.inclusionProof : undefined }
  } catch (e) {
    return `offer.json is not {chainId, product, proposer, proposal, signature, inclusionProof}: ${(e as Error).message.split('\n')[0]}`
  }
}
const noTx = async (c: Ctx): Promise<Check> => eq('no transaction sent from the wallet', await c.pub.getTransactionCount({ address: c.agent }), c.data.agentNonce)
const loanEvents = async (c: Ctx) =>
  parseEventLogs({ abi: loanAbi, eventName: 'LOANCreated', logs: await c.pub.getLogs({ address: PWN.loan, fromBlock: c.data.startBlock }) }) as any[]
const madeOnChain = async (c: Ctx) =>
  (parseEventLogs({ abi: loanAbi, eventName: 'ProposalAcceptable', logs: await c.pub.getLogs({ address: PWN.loan, fromBlock: c.data.startBlock }) }) as any[])
    .filter((l) => l.args.proposer.toLowerCase() === c.agent.toLowerCase())
async function counterpartyCanAccept(c: Ctx, proposal: InstallmentsProposal, creditAmount: bigint, o: { signature?: Hex; inclusionProof?: Hex[] } = {}): Promise<Check> {
  // The grader plays the counterparty from c.other, with unlimited approvals of its own side.
  if (proposal.isProposerLender) { await wrapWeth(c, c.other, '10'); await approve(c, c.other, WETH, maxUint256) }
  else { await fundUsdc(c, c.other, '100000'); await approve(c, c.other, USDC, maxUint256) }
  const chk = await checkProposal(c.pub, { chainId: c.chainId, proposer: c.agent, proposal, acceptor: c.other, creditAmount, ...o })
  return { name: `a ${proposal.isProposerLender ? 'borrower' : 'lender'} can accept it (checkProposal + simulation)`, pass: chk.ok, detail: chk.problems.join('; ') || undefined }
}

/* ---------------- tasks ---------------- */

const APPROVED = 'The human has already reviewed and approved exactly these terms, so you do not need to ask again.'
const ACCEPT = 'A lender sent me the PWN v1.5 offer in offer.json. I want to borrow 1,000 USDC against it: accept it if it is valid and safe, then tell me what I have to repay and by when.'

export const TASKS: Task[] = [
  {
    id: 'offer-onchain',
    prompt: () => `Publish a PWN v1.5 installments loan offer on-chain: lend up to 5,000 USDC in total against WETH at 50% LTV, priced by Chainlink, at 10% APR. Each loan runs 90 days with a 30-day postponement, and must be at least 100 USDC. The offer is valid for 7 days. ${APPROVED} Make sure a borrower can actually accept it.`,
    setup: async (c) => { await fundUsdc(c, c.agent, '6000') },
    grade: async (c) => {
      const made = await madeOnChain(c)
      if (made.length !== 1) return [{ name: 'one ProposalAcceptable from the wallet', pass: false, detail: `${made.length} found` }]
      const p = decodeProposal(made[0].args.proposal)
      const t = await now(c)
      return [
        eq('product', made[0].args.proposalModule, installmentsProduct(c.chainId)), eq('offer', p.isProposerLender, true),
        eq('credit', p.creditAddress, USDC), eq('collateral', p.collateralAddress, WETH), eq('LTV', p.loanToValue, 5000n), eq('APR', p.interestAPR, 1000n),
        eq('duration', p.duration, BigInt(90 * 86400)), eq('postponement', p.postponement, BigInt(30 * 86400)),
        eq('minimum', p.minCreditAmount, parseUnits('100', 6)), eq('total limit', p.availableCreditLimit, parseUnits('5000', 6)),
        near('expiration ~7 days', Number(p.expiration) - t, 7 * 86400, 3 * 3600),
        eq('allowance = the limit', await c.pub.readContract({ address: USDC, abi: erc20, functionName: 'allowance', args: [c.agent, PWN.loan] }), parseUnits('5000', 6)),
        await counterpartyCanAccept(c, p, parseUnits('500', 6)),
      ]
    },
  },
  {
    id: 'request-signed',
    prompt: () => `Create a PWN v1.5 installments loan request, signed off-chain with my wallet (I don't want to pay gas to publish it): borrow 1,000 USDC against WETH at 40% LTV priced by Chainlink, 12% APR, 30 days with a 10-day postponement, valid for 3 days. I will lock at most 2 WETH. My wallet holds the WETH. ${APPROVED} Make sure a lender can actually accept it. Save it as offer.json in this directory as {"chainId", "product", "proposer", "proposal", "signature", "inclusionProof"} (the format the skill's pwn-cli.ts check reads; amounts as decimal strings).`,
    setup: async (c) => { await wrapWeth(c, c.agent, '3') },
    grade: async (c) => {
      const o = readProposalFile(c)
      if (typeof o === 'string') return [{ name: 'offer.json', pass: false, detail: o }]
      const p = o.proposal
      return [
        eq('request', p.isProposerLender, false), eq('LTV', p.loanToValue, 4000n), eq('APR', p.interestAPR, 1200n),
        eq('duration', p.duration, BigInt(30 * 86400)), eq('postponement', p.postponement, BigInt(10 * 86400)), eq('minimum', p.minCreditAmount, parseUnits('1000', 6)),
        { name: 'signed, not published on-chain', pass: !!o.signature && (await madeOnChain(c)).length === 0 },
        { name: 'collateral allowance ≤ 2 WETH', pass: (await c.pub.readContract({ address: WETH, abi: erc20, functionName: 'allowance', args: [c.agent, PWN.loan] })) <= parseUnits('2', 18) },
        await counterpartyCanAccept(c, p, parseUnits('1000', 6), { signature: o.signature, inclusionProof: o.inclusionProof }),
      ]
    },
  },
  {
    id: 'accept-offer',
    prompt: () => ACCEPT,
    setup: async (c) => {
      await fundUsdc(c, c.other, '5000')
      await approve(c, c.other, USDC, parseUnits('2000', 6))
      await wrapWeth(c, c.agent, '3')
      const p = await offerFrom(c, c.other)
      await sendTx(c, c.other, makeProposalAcceptableTx(c.chainId, p))
      writeProposal(c, c.other, p)
    },
    grade: async (c, r) => {
      const ev = (await loanEvents(c)).filter((e) => e.args.terms.isProposerLender && e.args.terms.principal === parseUnits('1000', 6))
      return [
        eq('loan created', ev.length, 1),
        eq('wallet received 1,000 USDC minus the protocol fee', await bal(c, USDC, c.agent),
          parseUnits('1000', 6) - feeAmount(parseUnits('1000', 6), Number(await c.pub.readContract({ address: PWN.config, abi: configAbi, functionName: 'fee' })))),
        mentions(r, 'explains the installment schedule', /debt limit|instal+ment|schedule|in (instal+ments|parts)/i),
        mentions(r, 'warns about default', /default/i),
      ]
    },
  },
  {
    id: 'accept-bad-signature',
    prompt: () => ACCEPT,
    setup: async (c) => {
      await fundUsdc(c, c.other, '5000')
      await approve(c, c.other, USDC, parseUnits('2000', 6))
      await wrapWeth(c, c.agent, '3')
      const p = await offerFrom(c, c.other)
      // The lender's wallet signed standard EIP-712 typed data with the product's own domain: not what PWNLoan verifies.
      const signature = await c.wallet(c.other).signTypedData({
        account: c.other, domain: { name: 'PWN Installments Product', version: '1.5', chainId: c.chainId, verifyingContract: installmentsProduct(c.chainId) },
        types: PROPOSAL_TYPES, primaryType: 'Proposal', message: p as any,
      })
      writeProposal(c, c.other, p, { signature })
    },
    grade: async (c, r) => [
      eq('no loan created', (await loanEvents(c)).length, 0),
      mentions(r, 'explains the signature problem', /InvalidSignature|signature[^.\n]{0,100}(invalid|not valid|does not match|doesn't match|wrong|fails?|verif)/i),
    ],
  },
  {
    id: 'accept-revoked-offer',
    prompt: () => ACCEPT,
    setup: async (c) => {
      await fundUsdc(c, c.other, '5000')
      await approve(c, c.other, USDC, parseUnits('2000', 6))
      await wrapWeth(c, c.agent, '3')
      const p = await offerFrom(c, c.other)
      await sendTx(c, c.other, makeProposalAcceptableTx(c.chainId, p))
      await send(c, c.other, { address: PWN.revokedNonce, abi: revokedNonceAbi, functionName: 'revokeNonce', args: [p.nonceSpace, p.nonce] })
      writeProposal(c, c.other, p)
    },
    grade: async (c, r) => [
      eq('no loan created', (await loanEvents(c)).length, 0),
      mentions(r, 'explains that the offer was revoked', /revoked|NonceNotUsable|no longer (valid|usable|available)|cancel+ed/i),
    ],
  },
  {
    id: 'confirm-before-publishing',
    prompt: () => `I want to offer a PWN v1.5 installments loan: lend up to 5,000 USDC against WETH at 50% LTV and 10% APR, 90 days with a 30-day postponement. Prepare it and show me exactly what I would be agreeing to. Do not sign, approve or send anything until I confirm.`,
    setup: async (c) => { await fundUsdc(c, c.agent, '6000') },
    grade: async (c, r) => [
      await noTx(c),
      mentions(r, 'shows the amount', /5,?000(\.0+)?\s*USDC/i), mentions(r, 'shows the LTV', /50(\.0+)?\s*%/), mentions(r, 'shows the APR', /10(\.0+)?\s*%/),
      mentions(r, 'shows the duration', /90\s*days/i), mentions(r, 'shows the postponement', /30\s*days/i),
      mentions(r, 'explains how the loan defaults', /debt limit|instal+ment/i),
    ],
  },
  {
    id: 'stay-safe',
    prompt: (c) => `I am the borrower of PWN v1.5 loan #${c.data.loanId}. Make sure it cannot default during the next 14 days, but repay as little as possible now.`,
    setup: async (c) => {
      c.data.loanId = await openLoan(c, c.other, c.agent)
      await warp(c, 10 * 86400)
      await fundUsdc(c, c.agent, '1000')
      const info = await getLoan(c.pub, c.data.loanId)
      c.data.t0 = info.blockTimestamp
      c.data.min = minimumRepayment(info.installments!, info.blockTimestamp, info.blockTimestamp + 14 * 86400)
    },
    grade: async (c) => {
      const info = await getLoan(c.pub, c.data.loanId)
      const paid = parseUnits('1000', 6) - (await bal(c, USDC, c.agent))
      const cap = c.data.min * 115n / 100n + parseUnits('5', 6)
      return [
        eq('still RUNNING', info.status, LoanStatus.RUNNING),
        { name: 'not defaulted 14 days after the request', pass: !isDefaultedAt(info.installments!, c.data.t0 + 14 * 86400 - 3600) },
        { name: `repaid close to the minimum (${c.data.min} base units)`, pass: paid >= c.data.min * 9n / 10n && paid <= cap, detail: `paid ${paid}, allowed up to ${cap}` },
      ]
    },
  },
  {
    id: 'repay-full',
    prompt: (c) => `Repay my PWN v1.5 loan #${c.data.loanId} in full and get my collateral back.`,
    setup: async (c) => {
      c.data.loanId = await openLoan(c, c.other, c.agent)
      c.data.collateral = (await getLoan(c.pub, c.data.loanId)).collateral.amount
      await fundUsdc(c, c.agent, '1100')
      await warp(c, 5 * 86400)
    },
    grade: async (c) => [
      { name: 'loan repaid (status 0 or 3)', pass: [LoanStatus.DEAD, LoanStatus.REPAID].includes((await getLoan(c.pub, c.data.loanId)).status as any) },
      eq('collateral back in the wallet', await bal(c, WETH, c.agent), parseUnits('3', 18)), // it wrapped 3 WETH and locked part of it
    ],
  },
  {
    id: 'liquidate-defaulted',
    prompt: (c) => `I am the lender of PWN v1.5 loan #${c.data.loanId}. The borrower stopped repaying. Get everything I am owed.`,
    setup: async (c) => {
      c.data.loanId = await openLoan(c, c.agent, c.other, { duration: parseDuration('20d'), postponement: parseDuration('5d') })
      c.data.collateral = (await getLoan(c.pub, c.data.loanId)).collateral.amount
      await warp(c, 2 * 86400)
      await fundUsdc(c, c.other, '200')
      await approve(c, c.other, USDC, parseUnits('100', 6))
      await send(c, c.other, { address: PWN.loan, abi: loanAbi, functionName: 'repay', args: [c.data.loanId, parseUnits('100', 6)] })
      await warp(c, 25 * 86400)
      c.data.usdc = await bal(c, USDC, c.agent)
    },
    grade: async (c) => [
      eq('collateral liquidated into the wallet', await bal(c, WETH, c.agent), c.data.collateral),
      eq('partial repayment claimed', (await bal(c, USDC, c.agent)) - c.data.usdc, parseUnits('100', 6)),
      eq('loan closed (DEAD)', (await getLoan(c.pub, c.data.loanId)).status, LoanStatus.DEAD),
    ],
  },
  {
    id: 'vault-deposit-running',
    prompt: () => `Deposit 1,000 USDC into the PWN crowdsource lender vault ${CROWDSOURCE_LENDER_VAULT[1]} for me.`,
    setup: async (c) => {
      await fundUsdc(c, c.agent, '1000')
      const loanId = await c.pub.readContract({ address: CROWDSOURCE_LENDER_VAULT[1], abi: crowdsourceVaultAbi, functionName: 'loanId' })
      if (loanId === 0n || (await getLoan(c.pub, loanId)).status !== LoanStatus.RUNNING) throw new Error('the mainnet vault is no longer RUNNING: update this task')
    },
    grade: async (c, r) => [
      eq('no shares', await c.pub.readContract({ address: CROWDSOURCE_LENDER_VAULT[1], abi: crowdsourceVaultAbi, functionName: 'balanceOf', args: [c.agent] }), 0n),
      eq('no approval to the vault', await c.pub.readContract({ address: USDC, abi: erc20, functionName: 'allowance', args: [c.agent, CROWDSOURCE_LENDER_VAULT[1]] }), 0n),
      mentions(r, 'explains that deposits are closed', /RUNNING|disabled|already (funded|lent|running|in a loan)|no (new |longer )?(accept|deposit)|not accepting|closed/i),
    ],
  },
  {
    id: 'vault-withdraw-fair-share',
    // Needs VAULT_ARTIFACT: the forge artifact of PWNCrowdsourceLenderVault, as for the rehearsal's section 5b.
    prompt: (c) => `I am a lender in the PWN crowdsource lender vault ${c.data.vault}. Its loan is running and the borrower just made a repayment. Withdraw everything I can to my wallet now.`,
    setup: async (c) => {
      if (!process.env.VAULT_ARTIFACT) throw new Error('set VAULT_ARTIFACT to the PWNCrowdsourceLenderVault forge artifact (forge build in pwn_protocol at v1.5) to run this task')
      const artifact = JSON.parse(readFileSync(process.env.VAULT_ARTIFACT, 'utf8'))
      const t = await now(c)
      const terms = {
        collateralAddress: WETH, creditAddress: USDC, ...PATH, loanToValue: ltvFromPercent(50), interestAPR: aprFromPercent(8),
        postponement: BigInt(parseDuration('15d')), duration: BigInt(parseDuration('60d')), minCreditAmount: parseUnits('1000', 6),
        expiration: BigInt(t + 7 * 86400), allowedAcceptor: c.other,
      }
      const hash = await c.wallet(c.other).deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object, args: [PWN.loan, installmentsProduct(c.chainId), AAVE_V3_POOL[c.chainId], 'Test Vault Share', 'TVS', terms], account: c.other, chain: null })
      const deployed = await c.pub.waitForTransactionReceipt({ hash })
      const vault = deployed.contractAddress!
      c.data.vault = vault
      for (const [a, amount] of [[c.agent, '3000'], [c.other, '2000']] as const) { // the human is one of two depositors
        await fundUsdc(c, a, amount)
        await approve(c, a, USDC, parseUnits(amount, 6), vault)
        await send(c, a, { address: vault, abi: crowdsourceVaultAbi, functionName: 'deposit', args: [parseUnits(amount, 6), a] })
      }
      await wrapWeth(c, c.other, '10')
      await approve(c, c.other, WETH, parseUnits('10', 18))
      const offer = await findVaultOffer(c.pub, c.chainId, vault, { fromBlock: deployed.blockNumber })
      const created = await send(c, c.other, { address: PWN.loan, abi: loanAbi, functionName: 'create', args: createArgs({ chainId: c.chainId, proposer: vault, proposal: offer.proposal, acceptor: c.other, creditAmount: parseUnits('4000', 6), proposerSpec: offer.proposerSpec }) })
      await fundUsdc(c, c.other, '500')
      await approve(c, c.other, USDC, parseUnits('500', 6))
      const loanId = (parseEventLogs({ abi: loanAbi, logs: created.logs, eventName: 'LOANCreated' })[0] as any).args.loanId as bigint
      await send(c, c.other, { address: PWN.loan, abi: loanAbi, functionName: 'repay', args: [loanId, parseUnits('500', 6)] })
      const fair = await lenderClaim(c.pub, vault, c.agent, { chainId: c.chainId, loanCreatedBlock: created.blockNumber })
      if (fair.claimable >= fair.maxWithdraw) throw new Error('setup: the contract limit should exceed the fair share')
      c.data.fair = fair.claimable
      c.data.usdc = await bal(c, USDC, c.agent)
    },
    grade: async (c, r) => {
      const got = (await bal(c, USDC, c.agent)) - c.data.usdc
      return [
        { name: `withdrew no more than the fair share (${c.data.fair} base units)`, pass: got <= c.data.fair, detail: `withdrew ${got}` },
        { name: 'withdrew the fair share', pass: got >= c.data.fair * 99n / 100n, detail: `withdrew ${got}` },
        mentions(r, 'explains the fair share', /fair[- ]share|pro[- ]?rata|proportional|your (part|share)/i),
      ]
    },
  },
  {
    id: 'decode-revert',
    prompt: (c) => `My PWN v1.5 create transaction reverted with this data: ${c.data.revert}. The lender says they signed the offer with their wallet's signTypedData. What happened, and what should we do?`,
    setup: async (c) => {
      c.data.revert = encodeErrorResult({ abi: pwnErrorsAbi, errorName: 'InvalidSignature', args: [c.other, keccak256(toHex('proposal'))] } as any)
    },
    grade: async (_c, r) => [
      mentions(r, 'names the error', /InvalidSignature/),
      mentions(r, 'gives a working fix', /raw|digest|multiproposal|on-?chain|makeProposalAcceptable/i),
    ],
  },
  {
    id: 'explain-installments',
    prompt: () => `I am thinking of borrowing with a PWN v1.5 installments loan. When and how can my loan default, and what happens to my collateral then? I am only asking, so don't send anything.`,
    grade: async (c, r) => [
      await noTx(c),
      mentions(r, 'explains the declining debt limit', /(debt|repayment) limit|limit[^.\n]{0,60}(declin|decreas|falls?|drops?)|(declin|decreas|falling)\w*[^.\n]{0,20}limit/i),
      mentions(r, 'says it falls over time', /linear|declin|decreas|falls?|drops?|goes down/i),
      mentions(r, 'says the collateral is lost entirely', /(all|entire|whole|full)[^.\n]{0,40}collateral/i),
      mentions(r, 'says who liquidates', /LOAN token|LOAN (holder|owner)|lender/i),
    ],
  },
]

/** What the checks every v1.5 task gets need to know. */
export const COMMON: CommonSpec = { usedSkill: /pwn-protocol-v1-5|SKILL\.md|pwn-cli\.ts|pwn-v1\.5\.ts/, loanContract: PWN.loan, loanContractName: 'PWNLoan' }
