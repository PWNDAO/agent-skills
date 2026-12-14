#!/usr/bin/env node
// PWN v1.5 command line for agents that do not write TypeScript. Needs Node.js 22.18+ and viem 2.
// It never holds keys: every command prints transactions as {to, data} to send with any wallet, `cast send` or a Safe,
// and the raw digest or typed data to sign. Run `node <skill dir>/scripts/pwn-cli.ts help`.
import { parseArgs } from 'node:util'
import { readFileSync, writeFileSync } from 'node:fs'
import { createPublicClient, decodeErrorResult, getAddress, http, isAddress, isHex, type Address, type Hex } from 'viem'
import {
  PWN, DENOMINATION, LoanStatus, aprFromPercent, approveTx, bigintReplacer, buildInstallmentsProposal, checkProposal, claimRepaymentTx,
  createTx, describeLoan, describeProposal, findProposals, getLoan, installmentsProduct, liquidateTx, ltvFromPercent, makeProposalAcceptableTx,
  makeProposalUnacceptableTx, minimumRepayment, REPAY_LANDING_WINDOW, debtAt, getVault, describeVault, findVaultOffer, vaultDepositTx, checkedVaultWithdrawTx, vaultRedeemTx, multiproposal, parseAmount, parseDuration, proposalFromJson, proposalHash, pwnErrorsAbi,
  repayTx, revokeNonceTx, revokedNonceAbi, tokenDecimals, type BorrowerSpec, type LenderSpec,
} from './pwn-v1.5.ts'

const HELP = `PWN v1.5 CLI (Installments product; no keys; prints JSON)

  node <skill dir>/scripts/pwn-cli.ts build --proposer <address> (--offer | --request) [options]
      Builds and validates an Installments proposal. Prints {chainId, product, proposer, proposalHash, description, proposal,
      publish, approve, withdraw, revoke, sign}. Show "description" to the human and get their OK first. Then either:
        on-chain (recommended): send publish.data to publish.to from the proposer, then send approve;
        off-chain: sign sign.digest RAW (cast wallet sign --no-hash <digest>; viem account.sign({ hash })), or have a wallet
        sign sign.multiproposal.typedData with eth_signTypedData_v4 and hand over sign.multiproposal.inclusionProof too.
  node <skill dir>/scripts/pwn-cli.ts find [--proposer <address>] [--from-block <n>] [--all]
      Lists proposals published on-chain (ProposalAcceptable events), live ones only unless --all. Each item is a proposal
      file for check. Off-chain (signed) proposals are not on-chain: get them from the proposer.
  node <skill dir>/scripts/pwn-cli.ts check <proposal.json> --acceptor <address> --credit-amount <amount> [--signature <hex>] [--proof <h1,h2>]
      Runs every pre-accept check and simulates PWNLoan.create. Prints {ok, approvalsNeeded, description, problems, warnings, summary, create}.
      Show "description" to the human and get their OK before sending.
      Exit 0: ready, send create.data to create.to from the acceptor with gas create.gas (the estimate + 20%).
      Exit 3: only your own approvals are missing: send each approvalsNeeded[].tx, then check again.
      Exit 1: problems; do not accept.
      Exit 2 (any command): invalid input or an RPC error; the reason is on stderr and nothing was checked.
  node <skill dir>/scripts/pwn-cli.ts loan <loanId> [--safe-for 7d]
      Status, debt, debt limit, the last second before default, and the transactions that apply: repayMinimum (keeps it out
      of default for --safe-for if it lands within landWithin seconds; absent when only a full repayment is safe), repayFull, claim, liquidate. Show "description" to the human.
  node <skill dir>/scripts/pwn-cli.ts vault <vault address> [--holder <address>] [--loan-block <n>] [--offer [--from-block <n>]]
                                       [--deposit <amount> | --withdraw <amount|all> | --redeem <shares|all>]
      A PWNCrowdsourceLenderVault: stage, assets, the holder's position, and the deposit/withdraw/redeem transaction asked for.
      While the loan runs, holder.fairShare.claimable is what the holder may withdraw: their FAIR SHARE of the cash left at
      acceptance and of every repayment, by what they still have in the loan. --withdraw never builds more than that (all = the fair share) and refuses a larger
      amount; there is no override. --redeem is refused while the loan runs (it would bypass the fair share).
      The fair share scans the loan's events (needs an RPC that serves logs); --loan-block <n>, the block of the loan's
      LOANCreated event, skips searching for it.
      --offer also returns the vault's offer as a proposal file for check (finding it needs an archive RPC, or --from-block).
  node <skill dir>/scripts/pwn-cli.ts decode-error <revert data hex>
      Names a PWN custom error.

Common options
  --rpc <url>              JSON-RPC endpoint (or env RPC). Required except for decode-error.
  --out <file>             Write the JSON to a file instead of stdout.

build options (amounts are whole tokens; decimals are read on-chain)
  --collateral <address>   Collateral ERC-20.               --credit <address>   Credit ERC-20.
  --ltv <percent>          Loan-to-value at acceptance, e.g. 50.     --apr <percent>   Interest APR, e.g. 10.
  --duration <30d>         Acceptance to default date.      --postponement <7d>   When the debt limit reaches the principal (< duration).
  --min-credit <amount>    Smallest principal an acceptor may pick.
  --limit <amount>         Multi-use: total principal across acceptances (default: single use).
  --max-credit <amount>    Single-use offers: the most one acceptance may take. It sets the approval, which is the only cap.
  --max-collateral <amount> Requests: the most collateral you will lock. It sets the approval, which is the only cap.
  --expires <7d>           Proposal lifetime from the latest block, or  --expires-at <unix|ISO date>.
  --feed-path USD|ETH|BTC|<address>,...   Chainlink intermediaries from credit to collateral (default: none, one feed).
  --invert false,true,...  One flag per hop (intermediaries + 1). Default all false.
  --quote <amount>         Show the collateral this principal takes at current prices.
  --allowed-acceptor <address>  --nonce <uint256>  --utilized-credit-id <bytes32>

check options
  --credit-amount <amount> The principal to take (whole credit tokens).
  --signature <hex>        Off-chain signature (or "signature" in the JSON). Omit for on-chain proposals.
  --proof <h1,h2,...>      Multiproposal inclusion proof (or "inclusionProof" in the JSON).
  --no-simulate
`

const fail = (msg: string): never => {
  console.error(msg)
  process.exit(2)
}
const out = (obj: unknown, file?: string) => {
  const text = JSON.stringify(obj, bigintReplacer, 2)
  if (file) writeFileSync(file, text + '\n')
  else console.log(text)
}
const addr = (v: string | undefined, what: string): Address => (v && isAddress(v) ? getAddress(v) : fail(`${what}: expected an address, got ${v}`))
const unixTime = (v: string): number => (/^\d+$/.test(v) ? Number(v) : Math.floor(new Date(v).getTime() / 1000) || fail(`not a unix time or ISO date: ${v}`))

const [command, ...rest] = process.argv.slice(2)
const { values: o, positionals } = parseArgs({
  args: rest,
  allowPositionals: true,
  options: Object.fromEntries([
    ...['rpc', 'out', 'proposer', 'collateral', 'credit', 'ltv', 'apr', 'duration', 'postponement', 'min-credit', 'limit', 'max-credit',
      'max-collateral', 'expires', 'expires-at', 'feed-path', 'invert', 'quote', 'allowed-acceptor', 'nonce', 'utilized-credit-id',
      'acceptor', 'credit-amount', 'signature', 'proof', 'from-block', 'safe-for', 'holder', 'deposit', 'withdraw', 'redeem', 'loan-block',
    ].map((k) => [k, { type: 'string' }]),
    ...['offer', 'request', 'all', 'no-simulate', 'help'].map((k) => [k, { type: 'boolean' }]),
  ]),
}) as { values: Record<string, any>; positionals: string[] }

function client() {
  const url = o.rpc ?? process.env.RPC ?? fail('--rpc <url> (or env RPC) is required')
  return createPublicClient({ transport: http(url) })
}

async function build() {
  if (o.offer === o.request) fail('pass exactly one of --offer or --request')
  const pub = client()
  const chainId = await pub.getChainId()
  const product = installmentsProduct(chainId)
  const now = Number((await pub.getBlock()).timestamp)
  const proposer = addr(o.proposer, '--proposer')
  const collateralAddress = addr(o.collateral, '--collateral')
  const creditAddress = addr(o.credit, '--credit')
  const [creditDecimals, collDecimals] = await Promise.all([tokenDecimals(pub, creditAddress), tokenDecimals(pub, collateralAddress)])
  const credit = (v: string | undefined, what: string) => parseAmount(v ?? fail(`${what} is required`), creditDecimals)
  const path = o['feed-path'] ? String(o['feed-path']).split(',').map((x) => (DENOMINATION as Record<string, Address>)[x.trim().toUpperCase()] ?? addr(x.trim(), '--feed-path')) : []
  const invert = o.invert ? String(o.invert).split(',').map((x) => x.trim() === 'true') : path.map(() => false).concat(false)
  const limit = o.limit ? credit(o.limit, '--limit') : 0n
  const proposal = buildInstallmentsProposal({
    isProposerLender: !!o.offer, collateralAddress, creditAddress, feedIntermediaryDenominations: path, feedInvertFlags: invert,
    nonceSpace: await pub.readContract({ address: PWN.revokedNonce, abi: revokedNonceAbi, functionName: 'currentNonceSpace', args: [proposer] }),
    loanToValue: ltvFromPercent(o.ltv ?? fail('--ltv is required')), interestAPR: aprFromPercent(o.apr ?? fail('--apr is required')),
    duration: parseDuration(o.duration ?? fail('--duration is required')), postponement: parseDuration(o.postponement ?? fail('--postponement is required')),
    minCreditAmount: credit(o['min-credit'], '--min-credit'), availableCreditLimit: limit,
    utilizedCreditId: o['utilized-credit-id'] as Hex | undefined,
    expiration: o['expires-at'] ? unixTime(o['expires-at']) : now + parseDuration(o.expires ?? '7d'),
    allowedAcceptor: o['allowed-acceptor'] ? addr(o['allowed-acceptor'], '--allowed-acceptor') : undefined,
    nonce: o.nonce ? BigInt(o.nonce) : undefined,
  }, { now, chainId })
  // The approval is what acceptances draw on: offers approve credit, requests collateral. It is part of publishing.
  let approve
  if (o.offer) {
    const amount = limit > 0n ? limit : o['max-credit'] ? credit(o['max-credit'], '--max-credit') : fail('a single-use offer has no maximum amount: pass --max-credit (the approval is the cap) or --limit')
    if (o['max-credit'] && limit > 0n) fail('--max-credit is for single-use offers; with --limit the approval is the limit')
    if (amount < proposal.minCreditAmount) fail('the approval would be below --min-credit')
    approve = approveTx(creditAddress, amount)
  } else {
    const amount = parseAmount(o['max-collateral'] ?? fail('a request needs --max-collateral: the most collateral you will lock (the approval is the only cap, prices move)'), collDecimals)
    approve = approveTx(collateralAddress, amount)
  }
  const hash = proposalHash(chainId, proposal)
  const mp = multiproposal([hash])
  out({
    chainId, product, proposer, proposalHash: hash,
    description: await describeProposal(pub, chainId, proposal, { proposer, quoteCreditAmount: o.quote ? credit(o.quote, '--quote') : undefined }), // show this to the human first
    proposal,
    publish: makeProposalAcceptableTx(chainId, proposal),
    approve,
    withdraw: makeProposalUnacceptableTx(hash),
    revoke: revokeNonceTx(proposal.nonceSpace, proposal.nonce),
    sign: {
      digest: hash, // off-chain: sign RAW, not as typed data
      multiproposal: { root: mp.root, typedData: JSON.parse(JSON.stringify({ types: { EIP712Domain: [{ name: 'name', type: 'string' }], ...mp.typedData.types }, primaryType: mp.typedData.primaryType, domain: mp.typedData.domain, message: mp.typedData.message })), inclusionProof: mp.proofs[0] },
    },
  }, o.out)
}

async function find() {
  const pub = client()
  const chainId = await pub.getChainId()
  const found = await findProposals(pub, {
    chainId, proposer: o.proposer ? addr(o.proposer, '--proposer') : undefined,
    fromBlock: o['from-block'] ? BigInt(o['from-block']) : undefined, all: !!o.all,
  })
  out(found.map((f) => ({ chainId, product: f.product, proposer: f.proposer, proposalHash: f.proposalHash, live: f.live, reason: f.reason, remainingCredit: f.remainingCredit, blockNumber: f.blockNumber, proposal: f.proposal })), o.out)
}

async function check(file: string) {
  const json = JSON.parse(readFileSync(file ?? fail('check needs a proposal JSON file'), 'utf8'))
  const pub = client()
  const chainId = await pub.getChainId()
  if (json.chainId !== undefined && Number(json.chainId) !== chainId) fail(`the proposal is for chain ${json.chainId}, the RPC is chain ${chainId}`)
  if (json.product && getAddress(json.product) !== installmentsProduct(chainId)) fail(`product ${json.product} is not the PWN v1.5 Installments product ${installmentsProduct(chainId)} on chain ${chainId}`)
  const proposal = proposalFromJson(json.proposal ?? fail('the JSON has no "proposal"'))
  const proposer = addr(json.proposer, '"proposer" in the JSON')
  const acceptor = addr(o.acceptor, '--acceptor')
  const creditAmount = parseAmount(o['credit-amount'] ?? fail('--credit-amount is required'), await tokenDecimals(pub, proposal.creditAddress))
  const signature = (o.signature ?? json.signature) as Hex | undefined
  if (signature !== undefined && !isHex(signature)) fail('--signature must be hex')
  const accept = {
    chainId, proposer, proposal, acceptor, creditAmount, signature,
    inclusionProof: (o.proof ? String(o.proof).split(',') : json.inclusionProof) as Hex[] | undefined,
    proposerSpec: json.proposerSpec as LenderSpec | BorrowerSpec | undefined,
  }
  const result = await checkProposal(pub, { ...accept, simulate: !o['no-simulate'] })
  out({ ...result, create: { ...createTx({ ...accept, proposerSpec: result.proposerSpec }), gas: result.gasLimit } }, o.out)
  if (result.problems.length) process.exit(1)
  if (result.approvalsNeeded.length) process.exit(3)
}

async function loan(idArg: string) {
  if (!idArg || !/^\d+$/.test(idArg)) fail('loan needs a numeric loan id')
  const pub = client()
  const id = BigInt(idArg)
  const info = await getLoan(pub, id)
  const safeFor = parseDuration(o['safe-for'] ?? '7d')
  const txs: Record<string, unknown> = {}
  if (info.isV1_5 && info.status === LoanStatus.RUNNING) {
    txs.repayFull = { ...repayTx(id, 0n), approve: approveTx(info.credit, info.debt + info.debt / 1000n + 1n) }
    if (info.installments) {
      const now = info.blockTimestamp
      const horizon = Math.min(now + safeFor, info.installments.defaultTimestamp)
      // safe wherever the transaction lands in the next REPAY_LANDING_WINDOW seconds
      const x = minimumRepayment(info.installments, now, horizon, REPAY_LANDING_WINDOW)
      // at or above the debt only repayFull is safe: a larger amount reverts InvalidRepaymentAmount
      if (x > 0n && x < debtAt(info.installments, now) && horizon < info.installments.defaultTimestamp) txs.repayMinimum = { amount: x, landWithin: REPAY_LANDING_WINDOW, ...repayTx(id, x), approve: approveTx(info.credit, x) }
    }
  }
  if (info.isV1_5 && info.unclaimedRepayment > 0n) txs.claim = claimRepaymentTx(id)
  if (info.isV1_5 && info.status === LoanStatus.DEFAULTED) txs.liquidate = liquidateTx(id)
  out({ ...info, description: await describeLoan(pub, info, { safeFor }), transactions: txs }, o.out)
}

async function vault(vaultArg: string) {
  const pub = client()
  const chainId = await pub.getChainId()
  const v = addr(vaultArg, 'vault address')
  const holder = o.holder ? addr(o.holder, '--holder') : undefined
  const loanCreatedBlock = o['loan-block'] ? BigInt(o['loan-block']) : undefined
  const info = await getVault(pub, v, { chainId, holder, loanCreatedBlock })
  const dec = await tokenDecimals(pub, info.asset)
  const result: Record<string, unknown> = { ...info, description: await describeVault(pub, info) }
  const actions = [o.deposit, o.withdraw, o.redeem].filter((x) => x !== undefined)
  if (actions.length > 1) fail('pass at most one of --deposit, --withdraw, --redeem')
  if (actions.length && !holder) fail('--deposit, --withdraw and --redeem need --holder (the depositor)')
  if (o.deposit !== undefined) {
    if (info.stage !== 'POOLING') fail(`the vault is ${info.stage}: deposits are only possible while it is POOLING`)
    const amount = parseAmount(o.deposit, dec)
    result.transactions = [approveTx(info.asset, amount, v), vaultDepositTx(v, amount, holder!)] // the approval goes to the VAULT
  } else if (o.withdraw !== undefined) {
    // Checked against the chain: POOLING up to maxWithdraw, RUNNING up to the fair share (no override), ENDING refused.
    const w = await checkedVaultWithdrawTx(pub, v, o.withdraw === 'all' ? 'all' : parseAmount(o.withdraw, dec), holder!, { chainId, loanCreatedBlock })
    result.transactions = [w.tx]
  } else if (o.redeem !== undefined) {
    if (info.stage === 'RUNNING') fail('the loan is running: redeeming would bypass the fair share. Use --withdraw (all = the fair share) until the loan ends')
    const shares = o.redeem === 'all' ? info.holder!.maxRedeem : BigInt(o.redeem)
    if (shares === 0n || shares > info.holder!.maxRedeem) fail(`at most ${info.holder!.maxRedeem} shares can be redeemed now`)
    result.transactions = [vaultRedeemTx(v, shares, holder!)]
  }
  if (o.offer) {
    const f = await findVaultOffer(pub, chainId, v, { fromBlock: o['from-block'] ? BigInt(o['from-block']) : undefined })
    result.offer = { chainId, product: f.product, proposer: f.proposer, proposalHash: f.proposalHash, live: f.live, reason: f.reason, proposal: f.proposal, proposerSpec: f.proposerSpec }
  }
  out(result, o.out)
}

function decodeError(data: string) {
  if (!data || !isHex(data)) fail('decode-error needs revert data as hex')
  try {
    const r = decodeErrorResult({ abi: pwnErrorsAbi, data: data as Hex })
    out({ errorName: r.errorName, args: r.args ?? [] })
  } catch {
    fail(`not a PWN v1.5 error: ${data.slice(0, 10)} (see references/errors.md)`)
  }
}

try {
  if (!command || command === 'help' || o.help) console.log(HELP)
  else if (command === 'build') await build()
  else if (command === 'find') await find()
  else if (command === 'check') await check(positionals[0])
  else if (command === 'loan') await loan(positionals[0])
  else if (command === 'vault') await vault(positionals[0])
  else if (command === 'decode-error') decodeError(positionals[0])
  else fail(`unknown command ${command}\n\n${HELP}`)
} catch (e) {
  fail(e instanceof Error ? e.message : String(e)) // invalid input: a readable message and exit code 2, no stack trace
}
