#!/usr/bin/env node
// PWN v1.3 command line for agents that do not write TypeScript. Needs Node.js 22.18+ and viem 2.
// It never holds keys: `build` prints typed data to sign with any wallet or `cast wallet sign --data`,
// and `check` prints createLOAN calldata to send with any tool. Run `node <skill dir>/scripts/pwn-cli.ts help`.
import { parseArgs } from 'node:util'
import { readFileSync, writeFileSync } from 'node:fs'
import { createPublicClient, decodeErrorResult, getAddress, http, isAddress, isHex, type Address, type Hex } from 'viem'
import {
  PWN, Category, DENOMINATION, kindFromName, aprFromPercent, bigintReplacer, describeProposal, buildDutchAuctionProposal, buildElasticChainlinkProposal,
  buildElasticProposal, buildListProposal, buildSimpleProposal, checkProposal, collateralIdLeaf, createLoanCalldata, creditPerCollateralUnit,
  dutchAuctionValues, loanDuration, loanEndsAt, ltvFromPercent, merkleTree, parseAmount, parseDuration, proposalContract, proposalFromJson,
  proposalHash, proposalTypedDataJson, pwnErrorsAbi, requiredApproval, revokedNonceAbi, tokenDecimals,
} from './pwn-v1.3.ts'

const HELP = `PWN v1.3 CLI (no keys; prints JSON)

  node <skill dir>/scripts/pwn-cli.ts build <simple|list|elastic|elastic-chainlink|dutch-auction> [options]
      Builds and validates a proposal; prints {kind, chainId, proposalContract, proposalHash, description, requiredApproval, proposal, typedData}.
      Show "description" to the human and get their OK before signing.
      Then send "requiredApproval" (to PWNSimpleLoan) as part of publishing: until it is sent, nobody can accept the proposal.
      Sign "typedData" with eth_signTypedData_v4 or: jq .typedData p.json > td.json && cast wallet sign --data --from-file td.json
      Publish on-chain instead with makeProposal(proposal) on proposalContract.
  node <skill dir>/scripts/pwn-cli.ts check <proposal.json> --acceptor <address> [options]
      Runs every pre-accept check and simulates createLOAN. Prints {ok, approvalsNeeded, description, problems, warnings, summary, createLoan: {to, data}}.
      Show "description" to the human and get their OK before sending.
      Exit 0: ready, send createLoan.data to createLoan.to from the acceptor (e.g. cast send <to> <data>).
      Exit 3: only your own approvals are missing: send each approvalsNeeded[].call to its token, then check again.
      Exit 1: problems; do not accept.
      Exit 2 (any command): invalid input or an RPC error; the reason is on stderr and nothing was checked.
  node <skill dir>/scripts/pwn-cli.ts decode-error <revert data hex>
      Decodes a PWN custom error.

Common options
  --rpc <url>              JSON-RPC endpoint (or env RPC). Required by build and check.
  --out <file>             Write the JSON to a file instead of stdout.

build options (amounts are whole tokens; decimals are read on-chain)
  --proposer <address>     Signer of the proposal.            --offer | --request   Proposer lends (offer) or borrows (request).
  --collateral <spec>      erc20:<addr> | erc721:<addr>[:<id>] | erc1155:<addr>:<id>
  --credit <address>       Credit ERC-20.
  --apr <percent>          Accruing APR, e.g. 12.5 (default 0).   --fixed-interest <amount>   Fixed interest (default 0).
  --duration <30d|12h|90m> Loan length from acceptance, or  --ends-at <unix|ISO date>  fixed loan end.
  --expires <7d>           Proposal lifetime from the latest block, or  --expires-at <unix|ISO date>.
  --limit <amount>         Multi-use: total credit this proposal may lend (default: single use).
  --utilized-credit-id <bytes32>  Share one --limit across several proposals.
  --source-of-funds <address>     Offers: lender's pool (default: the proposer).
  --allowed-acceptor <address>    Only this address may accept.     --refinancing-loan-id <id>   Only refinance this loan.
  --nonce <uint256>        Default random. Same nonce on several proposals = accepting one revokes the others.
  simple:            --collateral-amount <amount> --credit-amount <amount>
  list:              --collateral-amount <amount> --credit-amount <amount> [--whitelist <id,id,...>]  (no whitelist = any id)
  elastic:           --price <credit per 1 collateral> --min-credit <amount>
  elastic-chainlink: --ltv <percent> --min-credit <amount> [--feed-path USD,ETH|<address>,...] [--invert false,true,...]
  dutch-auction:     --collateral-amount <amount> --min-credit <amount> --max-credit <amount> --auction-duration <10m> [--auction-start <0|5m|unix>]

check options
  --signature <hex>        Off-chain signature (or "signature" in the JSON). Omit for on-chain proposals.
  --proof <h1,h2,...>      Multiproposal inclusion proof (or "inclusionProof" in the JSON).
  --credit-amount <amount> elastic / elastic-chainlink: credit to take.
  --collateral-id <id>     list: collateral id; the proof is built from "whitelist" in the JSON.
  --tolerance <2m>         dutch-auction: price movement to tolerate (default 2m).
  --source-of-funds <address>  --refinancing-loan-id <id>  --revoke-nonce <uint256>  --no-simulate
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
    ...['rpc', 'out', 'proposer', 'collateral', 'credit', 'apr', 'fixed-interest', 'duration', 'ends-at', 'expires', 'expires-at', 'limit',
      'utilized-credit-id', 'source-of-funds', 'allowed-acceptor', 'refinancing-loan-id', 'nonce', 'collateral-amount', 'credit-amount',
      'whitelist', 'price', 'min-credit', 'max-credit', 'ltv', 'feed-path', 'invert', 'auction-start', 'auction-duration', 'acceptor',
      'signature', 'proof', 'collateral-id', 'tolerance', 'revoke-nonce',
    ].map((k) => [k, { type: 'string' }]),
    ...['offer', 'request', 'no-simulate', 'help'].map((k) => [k, { type: 'boolean' }]),
  ]),
}) as { values: Record<string, any>; positionals: string[] }

function client() {
  const url = o.rpc ?? process.env.RPC ?? fail('--rpc <url> (or env RPC) is required')
  return createPublicClient({ transport: http(url) })
}

async function build(kindArg: string) {
  const kind = kindFromName(kindArg)
  if (o.offer === o.request) fail('pass exactly one of --offer or --request')
  const pub = client()
  const chainId = await pub.getChainId()
  const now = Number((await pub.getBlock()).timestamp)
  const proposer = addr(o.proposer, '--proposer')
  const [catName, collAddr, collId] = String(o.collateral ?? fail('--collateral is required')).split(':')
  const category = ({ erc20: Category.ERC20, erc721: Category.ERC721, erc1155: Category.ERC1155 } as Record<string, number>)[catName.toLowerCase()]
  if (category === undefined) fail('--collateral must start with erc20:, erc721: or erc1155:')
  const collateralAddress = addr(collAddr, '--collateral')
  const creditAddress = addr(o.credit, '--credit')
  const creditDecimals = await tokenDecimals(pub, creditAddress)
  const credit = (v: string | undefined, what: string) => parseAmount(v ?? fail(`${what} is required`), creditDecimals)
  const collDecimals = category === Category.ERC20 ? await tokenDecimals(pub, collateralAddress) : 0
  const collateral = (v: string | undefined) => (category === Category.ERC721 ? 0n : parseAmount(v ?? fail('--collateral-amount is required'), collDecimals))

  const durationOrDate = o['ends-at'] ? loanEndsAt(unixTime(o['ends-at'])) : loanDuration(parseDuration(o.duration ?? fail('--duration or --ends-at is required')))
  const expiration = o['expires-at'] ? unixTime(o['expires-at']) : now + parseDuration(o.expires ?? '7d')
  const common = {
    proposer, isOffer: !!o.offer, collateralCategory: category, collateralAddress, creditAddress, durationOrDate,
    nonceSpace: await pub.readContract({ address: PWN.revokedNonce, abi: revokedNonceAbi, functionName: 'currentNonceSpace', args: [proposer] }),
    accruingInterestAPR: aprFromPercent(o.apr ?? '0'),
    fixedInterestAmount: o['fixed-interest'] ? credit(o['fixed-interest'], '--fixed-interest') : 0n,
    sourceOfFunds: o['source-of-funds'] ? addr(o['source-of-funds'], '--source-of-funds') : undefined,
    availableCreditLimit: o.limit ? credit(o.limit, '--limit') : 0n,
    utilizedCreditId: o['utilized-credit-id'] as Hex | undefined,
    allowedAcceptor: o['allowed-acceptor'] ? addr(o['allowed-acceptor'], '--allowed-acceptor') : undefined,
    refinancingLoanId: o['refinancing-loan-id'] ? BigInt(o['refinancing-loan-id']) : undefined,
    nonce: o.nonce ? BigInt(o.nonce) : undefined,
  }
  const collateralId = collId !== undefined ? BigInt(collId) : 0n
  let proposal: Record<string, unknown>
  let extra: Record<string, unknown> = {}
  switch (kind) {
    case 'simple':
      proposal = buildSimpleProposal({ ...common, collateralId, collateralAmount: collateral(o['collateral-amount']), creditAmount: credit(o['credit-amount'], '--credit-amount'), expiration }, { now })
      break
    case 'list': {
      const whitelist = o.whitelist ? String(o.whitelist).split(',').map((x) => BigInt(x.trim())) : undefined
      proposal = buildListProposal({ ...common, whitelist, collateralAmount: collateral(o['collateral-amount']), creditAmount: credit(o['credit-amount'], '--credit-amount'), expiration }, { now })
      if (whitelist) extra = { whitelist: whitelist.map(String) }
      break
    }
    case 'elastic':
      proposal = buildElasticProposal({
        ...common, collateralId, minCreditAmount: credit(o['min-credit'], '--min-credit'), expiration,
        creditPerCollateralUnit: creditPerCollateralUnit(o.price ?? fail('--price is required'), creditDecimals, collDecimals),
      }, { now })
      break
    case 'elasticChainlink': {
      const path = o['feed-path'] ? String(o['feed-path']).split(',').map((x) => (DENOMINATION as Record<string, Address>)[x.trim().toUpperCase()] ?? addr(x.trim(), '--feed-path')) : []
      const invert = o.invert ? String(o.invert).split(',').map((x) => x.trim() === 'true') : path.map(() => false).concat(false)
      proposal = buildElasticChainlinkProposal({
        ...common, collateralId, feedIntermediaryDenominations: path, feedInvertFlags: invert,
        loanToValue: ltvFromPercent(o.ltv ?? fail('--ltv is required')), minCreditAmount: credit(o['min-credit'], '--min-credit'), expiration,
      }, { now, chainId })
      break
    }
    case 'dutchAuction': {
      const start = o['auction-start'] ?? '0'
      const auctionStart = /^\d+$/.test(start) && Number(start) > 1e9 ? Number(start) : now + parseDuration(start)
      proposal = buildDutchAuctionProposal({
        ...common, collateralId, collateralAmount: collateral(o['collateral-amount']),
        minCreditAmount: credit(o['min-credit'], '--min-credit'), maxCreditAmount: credit(o['max-credit'], '--max-credit'),
        auctionStart, auctionDuration: parseDuration(o['auction-duration'] ?? fail('--auction-duration is required')),
      }, { now })
      break
    }
  }
  out({
    kind, chainId, proposalContract: proposalContract(kind, chainId), proposalHash: proposalHash(kind, chainId, proposal),
    description: await describeProposal(pub, kind, proposal), // show this to the human before signing
    requiredApproval: await requiredApproval(pub, kind, proposal), // the proposer sends this approval as part of publishing
    proposal, ...extra, typedData: proposalTypedDataJson(kind, chainId, proposal),
  }, o.out)
}

async function check(file: string) {
  const json = JSON.parse(readFileSync(file ?? fail('check needs a proposal JSON file'), 'utf8'))
  const kind = kindFromName(json.kind)
  const pub = client()
  const chainId = await pub.getChainId()
  if (json.chainId !== undefined && Number(json.chainId) !== chainId) fail(`the proposal is for chain ${json.chainId}, the RPC is chain ${chainId}`)
  const proposal = proposalFromJson(kind, json.proposal) as Record<string, any>
  const acceptor = addr(o.acceptor, '--acceptor')
  let values: Record<string, unknown> | undefined
  if (kind === 'elastic' || kind === 'elasticChainlink') {
    const dec = await tokenDecimals(pub, proposal.creditAddress)
    values = { creditAmount: parseAmount(o['credit-amount'] ?? fail('--credit-amount is required for this kind'), dec) }
  } else if (kind === 'list') {
    const id = BigInt(o['collateral-id'] ?? fail('--collateral-id is required for list proposals'))
    const wl: bigint[] = (json.whitelist ?? []).map((x: string) => BigInt(x))
    if (wl.length && !wl.includes(id)) fail(`collateral id ${id} is not in the whitelist`)
    values = { collateralId: id, merkleInclusionProof: wl.length ? merkleTree(wl.map(collateralIdLeaf)).proof(wl.indexOf(id)) : [] }
  } else if (kind === 'dutchAuction') {
    const t = Number((await pub.getBlock()).timestamp)
    try {
      values = dutchAuctionValues(proposal as any, t, parseDuration(o.tolerance ?? '2m'))
    } catch {
      values = { intendedCreditAmount: 0n, slippage: 0n } // auction not running: checkProposal reports why
    }
  }
  const signature = (o.signature ?? json.signature) as Hex | undefined
  if (signature !== undefined && !isHex(signature)) fail('--signature must be hex')
  const accept = {
    kind, chainId, proposal, acceptor, values, signature,
    inclusionProof: (o.proof ? String(o.proof).split(',') : json.inclusionProof) as Hex[] | undefined,
    sourceOfFunds: o['source-of-funds'] ? addr(o['source-of-funds'], '--source-of-funds') : undefined,
    refinancingLoanId: o['refinancing-loan-id'] ? BigInt(o['refinancing-loan-id']) : undefined,
    revokeNonce: o['revoke-nonce'] ? BigInt(o['revoke-nonce']) : undefined,
  }
  const result = await checkProposal(pub, { ...accept, simulate: !o['no-simulate'] })
  out({ ...result, values, createLoan: { to: PWN.simpleLoan, data: createLoanCalldata(accept) } }, o.out)
  if (result.problems.length) process.exit(1)
  if (result.approvalsNeeded.length) process.exit(3)
}

function decodeError(data: string) {
  if (!data || !isHex(data)) fail('decode-error needs revert data as hex')
  try {
    const r = decodeErrorResult({ abi: pwnErrorsAbi, data: data as Hex })
    out({ errorName: r.errorName, args: r.args ?? [] })
  } catch {
    fail(`not a PWN v1.3 error: ${data.slice(0, 10)} (see references/errors.md)`)
  }
}

try {
  if (!command || command === 'help' || o.help) console.log(HELP)
  else if (command === 'build') await build(positionals[0])
  else if (command === 'check') await check(positionals[0])
  else if (command === 'decode-error') decodeError(positionals[0])
  else fail(`unknown command ${command}\n\n${HELP}`)
} catch (e) {
  fail(e instanceof Error ? e.message : String(e)) // invalid input: a readable message and exit code 2, no stack trace
}
