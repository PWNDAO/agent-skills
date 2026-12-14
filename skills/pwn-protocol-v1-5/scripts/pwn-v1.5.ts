// PWN protocol v1.5 helpers for viem (TypeScript, no other dependencies).
// Self-contained: copy into a project that has `viem@2` installed.
// Every helper mirrors the Solidity in PWNDAO/pwn_protocol at VERSION "1.5": PWNLoan, PWNProposalManager,
// PWNInstallmentsProduct (the only deployed product) and PWNCrowdsourceLenderVault.
import {
  type Address,
  type Hex,
  type PublicClient,
  BaseError,
  ContractFunctionRevertedError,
  compactSignatureToSignature,
  concat,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  formatUnits,
  getAddress,
  hashStruct,
  hashTypedData,
  hexToString,
  isAddressEqual,
  keccak256,
  parseAbi,
  parseAbiParameters,
  parseCompactSignature,
  recoverAddress,
  serializeSignature,
  size,
  toBytes,
  toHex,
  zeroAddress,
  zeroHash,
} from 'viem'

/* ------------------------------------------------------------------ */
/*  Addresses                                                          */
/* ------------------------------------------------------------------ */

// Same address on every chain in V1_5_CHAINS (see assets/deployments.json).
// The LOAN token, nonce registry, credit registry, config and hub are shared with v1.3 (and v1.2).
export const PWN = {
  loan: '0xc58791ec351349a82036aE712976109C10e34217', // PWNLoan: entry point, proposal manager and vault
  loanToken: '0x4440C069272cC34b80C7B11bEE657D0349Ba9C23',
  revokedNonce: '0x972204fF33348ee6889B2d0A3967dB67d7b08e4c',
  utilizedCredit: '0x8E6F44DEa3c11d69C63655BDEcbA25Fa986BCE9D',
  config: '0xd52a2898d61636bB3eEF0d145f05352FF543bdCC',
  hub: '0x37807A2F031b3B44081F4b21500E5D70EbaDAdd5',
  categoryRegistry: '0xbB2168d5546A94AE2DA9254e63D88F7f137B2534',
  chainlinkFeedRegistry: '0x8D5e90706E52a52853dA9A14fA1c63889a412851',
} as const satisfies Record<string, Address>

// Chains where PWNLoan v1.5 is deployed.
export const V1_5_CHAINS: readonly number[] = [1, 11155111]

// PWNInstallmentsProduct has per-chain constructor arguments (Chainlink, WETH), so per-chain addresses.
// Fixed, Stable and the Uniswap V3 products exist in the source but are not deployed.
export const INSTALLMENTS_PRODUCT: Record<number, Address> = {
  1: '0xE24D470DfDA38Ace1E154f55997DF34859892970',
  11155111: '0x366a95aDB86282d53c905F9b7d62746b02C4F679',
}

// Known PWNCrowdsourceLenderVault deployments (one vault per deal; anyone can deploy more: check getVault(...).genuine).
export const CROWDSOURCE_LENDER_VAULT: Record<number, Address> = {
  1: '0x77A63952572Dd0EAa7Fd21a3fDeaa80b4071A5e8',
  11155111: '0x2474d856d1463435932866de8118CC40Ed3c01d8',
}

/** The Installments product on `chainId`; throws where v1.5 is not deployed. */
export function installmentsProduct(chainId: number): Address {
  const a = INSTALLMENTS_PRODUCT[chainId]
  if (!a || !V1_5_CHAINS.includes(chainId)) throw new Error(`PWN v1.5 is not deployed on chain ${chainId} (deployed: ${V1_5_CHAINS.join(', ')})`)
  return a
}

/** First block to scan for `ProposalAcceptable` events of the Installments product: its deployment block on mainnet, a lower bound on Sepolia. */
export const DEPLOYMENT_BLOCK: Record<number, bigint> = {
  1: 24_046_025n,
  11155111: 9_500_000n,
}

// Chainlink denomination pseudo-addresses used in `feedIntermediaryDenominations`.
export const DENOMINATION = {
  ETH: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE',
  BTC: '0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB',
  USD: '0x0000000000000000000000000000000000000348',
} as const satisfies Record<string, Address>

export const HUB_TAG = {
  ACTIVE_LOAN: keccak256(toBytes('PWN_ACTIVE_LOAN')),
  LOAN_PROPOSAL: keccak256(toBytes('PWN_LOAN_PROPOSAL')),
  NONCE_MANAGER: keccak256(toBytes('PWN_NONCE_MANAGER')),
} as const

/** `getLOANStatus` values. 1 is unused. */
export const LoanStatus = { DEAD: 0, RUNNING: 2, REPAID: 3, DEFAULTED: 4 } as const
export const STATUS_NAME: Record<number, string> = { 0: 'DEAD (does not exist, or settled)', 2: 'RUNNING', 3: 'REPAID (awaiting claim)', 4: 'DEFAULTED' }

/* ------------------------------------------------------------------ */
/*  Installments proposal struct (field order == Solidity == EIP-712)  */
/* ------------------------------------------------------------------ */

export type InstallmentsProposal = {
  collateralAddress: Address
  creditAddress: Address
  feedIntermediaryDenominations: Address[]
  feedInvertFlags: boolean[]
  loanToValue: bigint // 4 decimals: 5000 = 50 %
  interestAPR: bigint // 4 decimals: 1000 = 10 % APR
  postponement: bigint // seconds before the debt limit falls below the principal
  duration: bigint // seconds from acceptance to the default date
  minCreditAmount: bigint
  availableCreditLimit: bigint // 0 = single use
  utilizedCreditId: Hex
  nonceSpace: bigint
  nonce: bigint
  expiration: bigint // unix seconds; acceptable while block.timestamp < expiration
  proposerSpecHash: Hex // 0x0 unless the proposer's LenderSpec/BorrowerSpec has hooks
  isProposerLender: boolean // true: an offer (proposer lends). false: a request (proposer borrows)
  allowedAcceptor: Address // 0x0: anyone except the proposer
  loanContract: Address
}

const STRUCT =
  'address collateralAddress,address creditAddress,address[] feedIntermediaryDenominations,bool[] feedInvertFlags,uint256 loanToValue,' +
  'uint256 interestAPR,uint256 postponement,uint256 duration,uint256 minCreditAmount,uint256 availableCreditLimit,bytes32 utilizedCreditId,' +
  'uint256 nonceSpace,uint256 nonce,uint256 expiration,bytes32 proposerSpecHash,bool isProposerLender,address allowedAcceptor,address loanContract'

function fields(body: string) {
  return body.split(',').map((f) => {
    const [type, name] = f.trim().split(' ')
    return { name, type }
  })
}
/** EIP-712 `types` of the Installments proposal (for its struct hash; the full digest is not standard, see proposalHash). */
export const PROPOSAL_TYPES = { Proposal: fields(STRUCT) }
const PROPOSAL_PARAM = parseAbiParameters(`(${STRUCT})`)
const PROPOSAL_DATA_PARAMS = parseAbiParameters(`(${STRUCT}),(uint256 creditAmount)`)

/** EIP-712 name and version of the Installments product (`nameAndVersion()`). */
export const INSTALLMENTS_DOMAIN = { name: 'PWN Installments Product', version: '1.5' } as const

/** `abi.encode(proposal)`: the `proposalData` for `makeProposalAcceptable` and `hashProposal`. */
export const encodeProposal = (p: InstallmentsProposal): Hex => encodeAbiParameters(PROPOSAL_PARAM, [p] as any)

/** `abi.encode(proposal, AcceptorValues{creditAmount})`: the `proposalData` for `PWNLoan.create`. */
export const encodeProposalData = (p: InstallmentsProposal, creditAmount: bigint): Hex =>
  encodeAbiParameters(PROPOSAL_DATA_PARAMS, [p, { creditAmount }] as any)

/** Decodes the `proposal` bytes of a `ProposalAcceptable` event, or any `proposalData` (with or without acceptor values). */
export function decodeProposal(data: Hex): InstallmentsProposal {
  const [p] = decodeAbiParameters(PROPOSAL_PARAM, data) as any
  return { ...p, feedIntermediaryDenominations: [...p.feedIntermediaryDenominations], feedInvertFlags: [...p.feedInvertFlags] }
}

/* ------------------------------------------------------------------ */
/*  Hashing (NOT standard EIP-712: see references/signing.md)          */
/* ------------------------------------------------------------------ */

// PWNProposalManager declares a salt in the domain type but never encodes a salt value, so the digest is not
// what eth_signTypedData_v4 produces for any domain. Compute it here, or read PWNLoan.hashProposal.
const DOMAIN_TYPEHASH = keccak256(toBytes('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)'))

/** `keccak256(PROPOSAL_TYPEHASH ‖ encodeData(proposal))` == `product.hashProposalTypedData(abi.encode(proposal))`. Standard EIP-712 hashStruct. */
export const proposalStructHash = (p: InstallmentsProposal): Hex =>
  hashStruct({ data: p as any, primaryType: 'Proposal', types: PROPOSAL_TYPES })

/** Domain separator PWNLoan uses for a product: like EIP-712, but with the salt in the type string and no salt value. */
export function proposalDomainSeparator(chainId: number, product: Address, domain: { name: string; version: string } = INSTALLMENTS_DOMAIN): Hex {
  return keccak256(encodeAbiParameters(parseAbiParameters('bytes32,bytes32,bytes32,uint256,address'), [
    DOMAIN_TYPEHASH, keccak256(toBytes(domain.name)), keccak256(toBytes(domain.version)), BigInt(chainId), product,
  ]))
}

/**
 * The proposal hash == `PWNLoan.hashProposal(product, abi.encode(proposal))` == the key of `isProposalAcceptable`,
 * the `proposalHash` in `ProposalAcceptable` and `LOANCreated`, and the digest an off-chain signer signs RAW
 * (`account.sign({ hash })`, `cast wallet sign --no-hash`). `eth_signTypedData_v4` cannot produce it.
 */
export function proposalHash(chainId: number, p: InstallmentsProposal, product: Address = installmentsProduct(chainId)): Hex {
  return keccak256(concat(['0x1901', proposalDomainSeparator(chainId, product), proposalStructHash(p)]))
}

/* ------------------------------------------------------------------ */
/*  Multiproposals: one standard EIP-712 signature over a merkle root  */
/* ------------------------------------------------------------------ */

const hashPair = (a: Hex, b: Hex): Hex =>
  BigInt(a) < BigInt(b) ? keccak256(encodePacked(['bytes32', 'bytes32'], [a, b])) : keccak256(encodePacked(['bytes32', 'bytes32'], [b, a]))

/** Sorted-pair merkle tree (OpenZeppelin MerkleProof) over 32-byte leaves. Returns the root and a proof getter. */
export function merkleTree(leaves: Hex[]) {
  if (leaves.length === 0) throw new Error('no leaves')
  const layers: Hex[][] = [leaves]
  while (layers[layers.length - 1].length > 1) {
    const prev = layers[layers.length - 1]
    const next: Hex[] = []
    for (let i = 0; i < prev.length; i += 2) next.push(i + 1 < prev.length ? hashPair(prev[i], prev[i + 1]) : prev[i])
    layers.push(next)
  }
  return {
    root: layers[layers.length - 1][0],
    proof(index: number): Hex[] {
      const out: Hex[] = []
      for (let l = 0; l < layers.length - 1; l++) {
        const sib = index ^ 1
        if (sib < layers[l].length) out.push(layers[l][sib])
        index >>= 1
      }
      return out
    },
  }
}
/** Root of a sorted-pair merkle proof (OpenZeppelin MerkleProof.processProof). */
export const processProof = (proof: Hex[], leaf: Hex): Hex => proof.reduce((h, sib) => hashPair(h, sib), leaf)

/** Multiproposal typed data: domain `{ name: "PWNMultiproposal" }` only. Standard EIP-712: any wallet signs it with eth_signTypedData_v4. */
export function multiproposalTypedData(merkleRoot: Hex) {
  return {
    domain: { name: 'PWNMultiproposal' },
    types: { Multiproposal: [{ name: 'multiproposalMerkleRoot', type: 'bytes32' }] },
    primaryType: 'Multiproposal' as const,
    message: { multiproposalMerkleRoot: merkleRoot },
  }
}
/** `PWNLoan.hashMultiproposal({ root })`. */
export const multiproposalHash = (merkleRoot: Hex): Hex => hashTypedData(multiproposalTypedData(merkleRoot))

/**
 * Wraps proposal hashes in a multiproposal so a wallet can sign them with eth_signTypedData_v4.
 * A single proposal is paired with a zero leaf, because PWNLoan treats an empty inclusion proof as a plain
 * (raw-digest) signature. Returns the root, its typed data, and the inclusion proof for each proposal hash.
 */
export function multiproposal(proposalHashes: Hex[]) {
  if (proposalHashes.length === 0) throw new Error('no proposal hashes')
  if (proposalHashes.some((h) => h === zeroHash)) throw new Error('a proposal hash cannot be zero')
  const leaves = proposalHashes.length === 1 ? [proposalHashes[0], zeroHash] : proposalHashes
  const tree = merkleTree(leaves)
  return {
    root: tree.root,
    typedData: multiproposalTypedData(tree.root),
    proofs: proposalHashes.map((_, i) => tree.proof(i)),
  }
}

/* ------------------------------------------------------------------ */
/*  Lender and borrower specs                                          */
/* ------------------------------------------------------------------ */

export type LenderSpec = { createHook: Address; createHookData: Hex; repaymentHook: Address; repaymentHookData: Hex }
export type BorrowerSpec = { createHook: Address; createHookData: Hex }
export const EMPTY_LENDER_SPEC: LenderSpec = { createHook: zeroAddress, createHookData: '0x', repaymentHook: zeroAddress, repaymentHookData: '0x' }
export const EMPTY_BORROWER_SPEC: BorrowerSpec = { createHook: zeroAddress, createHookData: '0x' }

const LENDER_SPEC_PARAM = parseAbiParameters('(address createHook,bytes createHookData,address repaymentHook,bytes repaymentHookData)')
const BORROWER_SPEC_PARAM = parseAbiParameters('(address createHook,bytes createHookData)')
const EMPTY_LENDER_SPEC_HASH = keccak256(encodeAbiParameters(LENDER_SPEC_PARAM, [EMPTY_LENDER_SPEC] as any))
const EMPTY_BORROWER_SPEC_HASH = keccak256(encodeAbiParameters(BORROWER_SPEC_PARAM, [EMPTY_BORROWER_SPEC] as any))

/** `PWNLoan.getLenderSpecHash`: keccak256(abi.encode(spec)), or 0x0 for the empty spec (no hooks). */
export function lenderSpecHash(spec: LenderSpec): Hex {
  const h = keccak256(encodeAbiParameters(LENDER_SPEC_PARAM, [spec] as any))
  return h === EMPTY_LENDER_SPEC_HASH ? zeroHash : h
}
/** `PWNLoan.getBorrowerSpecHash`: keccak256(abi.encode(spec)), or 0x0 for the empty spec. */
export function borrowerSpecHash(spec: BorrowerSpec): Hex {
  const h = keccak256(encodeAbiParameters(BORROWER_SPEC_PARAM, [spec] as any))
  return h === EMPTY_BORROWER_SPEC_HASH ? zeroHash : h
}
/** The lender spec of a PWNCrowdsourceLenderVault offer: the vault is its own create and repayment hook. */
export const selfHookLenderSpec = (vault: Address): LenderSpec =>
  ({ createHook: getAddress(vault), createHookData: '0x', repaymentHook: getAddress(vault), repaymentHookData: '0x' })

/* ------------------------------------------------------------------ */
/*  Units: human values <-> on-chain fields                            */
/* ------------------------------------------------------------------ */

export const INSTALLMENTS = {
  MIN_DURATION: 600, // seconds
  DEBT_LIMIT_TANGENT_DECIMALS: 8,
  MAX_INTERMEDIARY_DENOMINATIONS: 4,
  LOAN_TO_VALUE_DECIMALS: 4,
  APR_DECIMALS: 4,
} as const
const YEAR = 365n * 86400n
const MAX_UINT40 = 2n ** 40n - 1n

/** Exact decimal string -> integer scaled by 10^decimals. Throws instead of rounding. */
export function parseDecimal(value: number | string, decimals: number, what = 'value'): bigint {
  const text = String(value).trim()
  if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`${what}: "${value}" is not a non-negative decimal number (pass large or tiny numbers as strings)`)
  const [int, frac = ''] = text.split('.')
  if (/[1-9]/.test(frac.slice(decimals))) throw new Error(`${what}: "${value}" has more than ${decimals} decimal places`)
  return BigInt(int + frac.slice(0, decimals).padEnd(decimals, '0'))
}

/** APR in percent -> `interestAPR` (4 decimals of a ratio): aprFromPercent(10) === 1000n, aprFromPercent(12.5) === 1250n. */
export function aprFromPercent(percent: number | string): bigint {
  const apr = parseDecimal(percent, 2, 'APR %')
  if (apr > MAX_UINT40) throw new Error(`APR ${percent}% does not fit the product's uint40`)
  return apr
}
/** 1000n -> "10" (percent). */
export const aprToPercent = (apr: bigint): string => formatUnits(apr, 2)

/** LTV in percent -> `loanToValue` (4 decimals of a ratio): ltvFromPercent(50) === 5000n. Must be above 0 and at most 100. */
export function ltvFromPercent(percent: number | string): bigint {
  const ltv = parseDecimal(percent, 2, 'LTV %')
  if (ltv === 0n) throw new Error('LTV must be above 0 (LoanToValueZero)')
  if (ltv > 10_000n) throw new Error(`LTV ${percent}% is above 100% (InvalidLoanToValue)`)
  return ltv
}
export const ltvToPercent = (ltv: bigint): string => formatUnits(ltv, 2)

/** Token amount in whole units -> base units: parseAmount('1500.5', 6) === 1500500000n. */
export const parseAmount = (amount: number | string, decimals: number): bigint => parseDecimal(amount, decimals, 'amount')

/** Reads `decimals()` of an ERC-20. Never assume 18: USDC and USDT have 6, WBTC has 8. */
export async function tokenDecimals(pub: PublicClient, token: Address): Promise<number> {
  return Number(await pub.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }))
}

const DURATION_UNIT: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 }
/** '30d', '12h', '90m', '2w', '45s' or plain seconds -> seconds. */
export function parseDuration(text: string | number): number {
  const m = /^(\d+)\s*([smhdw]?)$/.exec(String(text).trim())
  if (!m) throw new Error(`duration "${text}": use a number with an optional unit s, m, h, d or w, e.g. 30d`)
  return Number(m[1]) * DURATION_UNIT[m[2] || 's']
}

/** Protocol fee taken from the principal at origination: mulDiv(principal, feeBps, 1e4). */
export const feeAmount = (principal: bigint, feeBps: number): bigint => principal * BigInt(feeBps) / 10_000n

/* ------------------------------------------------------------------ */
/*  Installments maths (exactly as PWNInstallmentsProduct)             */
/* ------------------------------------------------------------------ */

/**
 * Interest on `principal` after `seconds`: principal × floor(apr × seconds / 365 days) / 1e4.
 * The inner floor makes interest grow in steps of 1 bp of principal (every 8.76 hours at 10% APR).
 */
export function installmentsInterest(principal: bigint, apr: bigint, seconds: bigint | number): bigint {
  const s = BigInt(seconds)
  if (s <= 0n) return 0n
  return principal * (apr * s / YEAR) / 10_000n
}

/** `LoanData.debtLimitTangent` stored at acceptance: creditAmount × 1e8 / (duration − postponement). */
export const debtLimitTangent = (creditAmount: bigint, duration: bigint, postponement: bigint): bigint =>
  creditAmount * 10n ** 8n / (duration - postponement)

/** `getDefaultDebtLimit`: the most debt the loan may carry at `t` before it is DEFAULTED. Falls linearly to 0 at `defaultTimestamp`. */
export function debtLimitAt(d: { debtLimitTangent: bigint; defaultTimestamp: number }, t: number): bigint {
  if (t >= d.defaultTimestamp) return 0n
  return d.debtLimitTangent * BigInt(d.defaultTimestamp - t) / 10n ** 8n
}

/** The parts of a running Installments loan that its debt and default depend on. */
export type InstallmentsLoanState = {
  principal: bigint
  pastAccruedInterest: bigint
  lastUpdateTimestamp: number
  apr: bigint
  defaultTimestamp: number
  debtLimitTangent: bigint
}

/** `getLOANDebt` at time `t` (no repayment in between). */
export const debtAt = (s: InstallmentsLoanState, t: number): bigint =>
  s.principal + s.pastAccruedInterest + installmentsInterest(s.principal, s.apr, t - s.lastUpdateTimestamp)

/** `isDefaulted` at time `t`: debt above the debt limit. */
export const isDefaultedAt = (s: InstallmentsLoanState, t: number): boolean => debtAt(s, t) > debtLimitAt(s, t)

/**
 * Last unix second at which the loan is still not defaulted if nobody repays (debt grows, the limit falls).
 * Returns `from − 1` when it is already defaulted at `from`.
 */
export function safeUntil(s: InstallmentsLoanState, from: number): number {
  if (isDefaultedAt(s, from)) return from - 1
  let lo = from, hi = s.defaultTimestamp // not defaulted at lo; always defaulted at defaultTimestamp while principal > 0
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2)
    if (isDefaultedAt(s, mid)) hi = mid
    else lo = mid
  }
  return lo
}

/** Seconds a repayment transaction may take to land, as `minimumRepayment`'s `landWithin` in the CLI and `describeLoan`. */
export const REPAY_LANDING_WINDOW = 600

/**
 * Smallest repayment that keeps the loan out of default until `until` (inclusive) without further repayments, wherever
 * the transaction lands in [now, now + landWithin] (seconds; the CLI uses 600). Repayments pay accrued interest first,
 * then principal. Returns 0 when no repayment is needed, and the full debt when `until` is at or after the default date.
 * Pass the margin as `landWithin`, never as a later `now`: a repayment that lands earlier than planned can meet one more
 * interest step before `until`, so the amount for a single landing time can leave the loan to default early.
 * A result at or above `debtAt(s, now)` means only a full repayment is safe: send `repay(id, 0)`, because an amount above
 * the debt reverts `InvalidRepaymentAmount`.
 */
export function minimumRepayment(s: InstallmentsLoanState, now: number, until: number, landWithin = 0): bigint {
  const last = Math.max(now, Math.min(now + Math.max(Math.floor(landWithin), 0), until))
  // The amount for one landing time is a step function of it, not monotone: check every second of the window.
  let most = 0n
  for (let t = now; t <= last; t++) {
    const x = repaymentLandingAt(s, t, until)
    if (x > most) most = x
  }
  return most
}

/** `minimumRepayment` for a repayment that lands exactly at `now`. */
function repaymentLandingAt(s: InstallmentsLoanState, now: number, until: number): bigint {
  if (!isDefaultedAt(s, until)) return 0n // safe without repaying
  const interest = debtAt(s, now) - s.principal // past + accrued, all paid before principal
  const debt = s.principal + interest
  const limit = debtLimitAt(s, until)
  if (limit === 0n) return debt
  const k = s.apr * BigInt(Math.max(until - now, 0)) / YEAR // interest steps (bp) between now and until on a fresh principal
  const debtThen = (p: bigint) => p + p * k / 10_000n
  // Paying less than the interest keeps the principal and leaves (interest - x) unpaid.
  const sameP = debtThen(s.principal) // debt at `until` from principal alone (accrual restarts at now)
  if (sameP <= limit) {
    const x = s.principal + interest + (sameP - s.principal) - limit
    return x > 0n ? x : 0n
  }
  // Otherwise pay all interest plus enough principal: largest p with debtThen(p) <= limit.
  let p = limit * 10_000n / (10_000n + k)
  while (debtThen(p + 1n) <= limit) p++
  while (p > 0n && debtThen(p) > limit) p--
  return interest + (s.principal - p)
}

/* ------------------------------------------------------------------ */
/*  Builder: validated Installments proposal                           */
/* ------------------------------------------------------------------ */

const randomBytes32 = (): Hex => toHex(crypto.getRandomValues(new Uint8Array(32)))
/** Random 256-bit nonce. Reuse one nonce across proposals to make them mutually exclusive (a single-use acceptance revokes it). */
export const randomNonce = (): bigint => BigInt(randomBytes32())

export type InstallmentsInput = {
  isProposerLender: boolean // true: offer (you lend). false: request (you borrow)
  nonceSpace: bigint // PWNRevokedNonce.currentNonceSpace(proposer)
  collateralAddress: Address // ERC-20 only
  creditAddress: Address // ERC-20
  feedIntermediaryDenominations?: Address[] // default []: one feed from credit to collateral
  feedInvertFlags?: boolean[] // default [false]; length = intermediaries + 1
  loanToValue: bigint // ltvFromPercent(...)
  interestAPR: bigint // aprFromPercent(...)
  duration: number | bigint // seconds from acceptance to the default date; >= 10 minutes
  postponement: number | bigint // seconds; < duration. The debt limit equals the principal at its end
  minCreditAmount: bigint // > 0
  availableCreditLimit?: bigint // 0 (default) = single use; > 0 = multi-use up to this total credit
  utilizedCreditId?: Hex // multi-use only; default a random id, so the limit is not shared
  expiration: number | bigint // unix seconds
  proposerSpecHash?: Hex // default 0x0 (no hooks). Set it only if you hand acceptors the exact spec
  allowedAcceptor?: Address // default: anyone
  nonce?: bigint // default random
}

/** Builds an Installments proposal and throws, listing every problem, on anything the contracts would reject. */
export function buildInstallmentsProposal(i: InstallmentsInput, o: { now?: number; chainId?: number } = {}): InstallmentsProposal {
  const problems: string[] = []
  const now = o.now ?? Math.floor(Date.now() / 1000)
  if (o.chainId !== undefined && !V1_5_CHAINS.includes(o.chainId)) problems.push(`PWN v1.5 is not deployed on chain ${o.chainId}`)
  for (const [k, v] of [['collateralAddress', i.collateralAddress], ['creditAddress', i.creditAddress]] as const)
    if (isAddressEqual(v, zeroAddress)) problems.push(`${k} is the zero address`)
  if (isAddressEqual(i.collateralAddress, i.creditAddress)) problems.push('collateral and credit are the same token')
  const path = i.feedIntermediaryDenominations ?? []
  const invert = i.feedInvertFlags ?? [false]
  if (invert.length !== path.length + 1) problems.push('feedInvertFlags must have one more entry than feedIntermediaryDenominations (ChainlinkInvalidInputLenghts)')
  if (path.length > INSTALLMENTS.MAX_INTERMEDIARY_DENOMINATIONS) problems.push('at most 4 feedIntermediaryDenominations (IntermediaryDenominationsOutOfBounds)')
  if (i.loanToValue <= 0n || i.loanToValue > 10_000n) problems.push(`loanToValue ${i.loanToValue} must be 1-10000 (4 decimals: 5000 = 50%) (InvalidLoanToValue)`)
  if (i.interestAPR < 0n || i.interestAPR > MAX_UINT40) problems.push(`interestAPR ${i.interestAPR} must fit uint40 (4 decimals: 1000 = 10%)`)
  const duration = BigInt(i.duration)
  const postponement = BigInt(i.postponement)
  if (duration < BigInt(INSTALLMENTS.MIN_DURATION)) problems.push(`duration ${duration}s is below the 10-minute minimum (DurationTooShort)`)
  if (postponement < 0n || postponement >= duration) problems.push(`postponement ${postponement}s must be below the duration ${duration}s (PostponementBiggerThanDuration)`)
  if (i.minCreditAmount <= 0n) problems.push('minCreditAmount must be above 0 (MinCreditAmountNotSet)')
  const limit = i.availableCreditLimit ?? 0n
  if (limit < 0n) problems.push('availableCreditLimit is negative')
  if (limit > 0n && limit < i.minCreditAmount) problems.push('availableCreditLimit is below minCreditAmount: no acceptance would fit')
  if (limit === 0n && i.utilizedCreditId && i.utilizedCreditId !== zeroHash) problems.push('utilizedCreditId only matters with availableCreditLimit > 0')
  const expiration = BigInt(i.expiration)
  if (expiration <= BigInt(now)) problems.push(`expiration ${expiration} is not in the future (now ${now}) (Expired)`)
  if (problems.length) throw new Error(`Invalid Installments proposal:\n- ${problems.join('\n- ')}`)
  return {
    collateralAddress: getAddress(i.collateralAddress),
    creditAddress: getAddress(i.creditAddress),
    feedIntermediaryDenominations: path.map((a) => getAddress(a)),
    feedInvertFlags: invert,
    loanToValue: i.loanToValue,
    interestAPR: i.interestAPR,
    postponement,
    duration,
    minCreditAmount: i.minCreditAmount,
    availableCreditLimit: limit,
    utilizedCreditId: limit > 0n ? (i.utilizedCreditId ?? randomBytes32()) : zeroHash,
    nonceSpace: i.nonceSpace,
    nonce: i.nonce ?? randomNonce(),
    expiration,
    proposerSpecHash: i.proposerSpecHash ?? zeroHash,
    isProposerLender: i.isProposerLender,
    allowedAcceptor: i.allowedAcceptor ? getAddress(i.allowedAcceptor) : zeroAddress,
    loanContract: PWN.loan,
  }
}

/* ------------------------------------------------------------------ */
/*  ABIs                                                               */
/* ------------------------------------------------------------------ */

/** Every custom error in v1.5 (loan, proposal manager, Installments, Chainlink, nonce, credit, vault, MultiToken, signatures, config, hub, LOAN token). */
export const pwnErrorsAbi = parseAbi([
  'error AcceptorIsProposer(address addr)',
  'error AddressMissingHubTag(address addr, bytes32 tag)',
  'error AvailableCreditLimitExceeded(address owner, bytes32 id, uint256 utilized, uint256 limit)',
  'error CallerMissingHubTag(bytes32 tag)',
  'error CallerNotAllowedAcceptor(address current, address allowed)',
  'error CallerNotBorrower()',
  'error CallerNotLoanContract(address caller, address loanContract)',
  'error CallerNotLOANTokenHolder()',
  'error CallerNotVault()',
  'error ChainlinkFeedPriceTooOld(address feed, uint256 updatedAt)',
  'error ChainlinkFeedReturnedNegativePrice(address feed, int256 price, uint256 updatedAt)',
  'error ChainlinkInvalidInputLenghts()',
  'error DefaultedOnCreation()',
  'error DurationTooShort()',
  'error Expired(uint256 current, uint256 expiration)',
  'error GracePeriodNotOver(uint256 timeSinceUp, uint256 gracePeriod)',
  'error HookZeroAddress()',
  'error IncompleteTransfer()',
  'error InsufficientCreditAmount(uint256 current, uint256 limit)',
  'error IntermediaryDenominationsOutOfBounds(uint256 current, uint256 limit)',
  'error InvalidComputerContract(address computer, address asset)',
  'error InvalidFeeValue(uint256 fee, uint256 limit)',
  'error InvalidHookReturnValue(bytes32 expected, bytes32 current)',
  'error InvalidInputData()',
  'error InvalidLoanContractCaller()',
  'error InvalidLoanToValue()',
  'error InvalidMultiTokenAsset(uint8 category, address addr, uint256 id, uint256 amount)',
  'error InvalidProposerSpecHash(bytes32 current, bytes32 expected)',
  'error InvalidRepaymentAmount(uint256 current, uint256 limit)',
  'error InvalidSignature(address signer, bytes32 digest)',
  'error InvalidSignatureLength(uint256 length)',
  'error L2SequencerDown()',
  'error LiquidationDataNotEmpty()',
  'error LiquidatorNotLoanOwner(address owner, address liquidator, address loanContract, uint256 loanId)',
  'error LoanContextLocked(uint256 loanId)',
  'error LoanNotDefaulted()',
  'error LoanNotInitialized()',
  'error LoanNotRunning()',
  'error LoanToValueZero()',
  'error MinCreditAmountNotSet()',
  'error NonceAlreadyRevoked(address addr, uint256 nonceSpace, uint256 nonce)',
  'error NonceNotUsable(address addr, uint256 nonceSpace, uint256 nonce)',
  'error NothingToClaim()',
  'error PostponementBiggerThanDuration()',
  'error UnsupportedCategory(uint8 categoryValue)',
  'error UnsupportedTransferFunction()',
  'error VaultTransferSameSourceAndDestination(address addr)',
  'error ZeroFeeCollector()',
  'error ZeroLoanContract()',
  'error ZeroPrincipal()',
])

const SPEC_STRUCTS = [
  'struct ProposalSpec { address proposer; address product; bytes proposalData; bytes32[] proposalInclusionProof; bytes signature; }',
  'struct LenderSpec { address createHook; bytes createHookData; address repaymentHook; bytes repaymentHookData; }',
  'struct BorrowerSpec { address createHook; bytes createHookData; }',
  'struct Asset { uint8 category; address assetAddress; uint256 id; uint256 amount; }',
  'struct LOAN { address borrower; uint40 lastUpdateTimestamp; Asset collateral; address creditAddress; uint256 principal; uint256 pastAccruedInterest; uint256 unclaimedRepayment; address product; }',
  'struct Terms { bool isProposerLender; bytes32 proposerSpecHash; Asset collateral; address creditAddress; uint256 principal; }',
  'struct Multiproposal { bytes32 multiproposalMerkleRoot; }',
] as const

export const loanAbi = [...parseAbi([
  ...SPEC_STRUCTS,
  'function VERSION() view returns (string)',
  'function create(ProposalSpec proposalSpec, LenderSpec lenderSpec, BorrowerSpec borrowerSpec, bytes extra) returns (uint256 loanId)',
  'function repay(uint256 loanId, uint256 repaymentAmount)',
  'function repayWithCollateral(uint256 loanId, address borrowerHook, bytes borrowerHookData)',
  'function claimRepayment(uint256 loanId)',
  'function liquidate(uint256 loanId, bytes liquidationData)',
  'function getLOAN(uint256 loanId) view returns (LOAN)',
  'function getLOANStatus(uint256 loanId) view returns (uint8)',
  'function getLOANDebt(uint256 loanId) view returns (uint256)',
  'function getLenderSpecHash(LenderSpec lenderSpec) pure returns (bytes32)',
  'function getBorrowerSpecHash(BorrowerSpec borrowerSpec) pure returns (bytes32)',
  'function updateLenderRepaymentHook(uint256 loanId, address newHook, bytes newHookData)',
  'function lenderRepaymentHook(address lender, uint256 loanId) view returns (address hook, bytes data)',
  'function hashProposal(address proposalModule, bytes proposalData) view returns (bytes32)',
  'function hashMultiproposal(Multiproposal multiproposal) pure returns (bytes32)',
  'function makeProposalAcceptable(address proposalModule, bytes proposalData) returns (bytes32 proposalHash)',
  'function makeProposalUnacceptable(bytes32 proposalHash)',
  'function isProposalAcceptable(address proposer, bytes32 proposalHash) view returns (bool)',
  'function makeMultiproposalAcceptable(Multiproposal multiproposal) returns (bytes32 multiproposalHash)',
  'function makeMultiproposalUnacceptable(bytes32 multiproposalHash)',
  'function isMultiproposalAcceptable(address proposer, bytes32 multiproposalHash) view returns (bool)',
  'event LOANCreated(uint256 indexed loanId, bytes32 indexed proposalHash, address indexed product, Terms terms, LenderSpec lenderSpec, BorrowerSpec borrowerSpec, bytes extra)',
  'event LOANRepaid(uint256 indexed loanId, uint256 repaymentAmount, uint256 indexed newPrincipal)',
  'event LOANRepaymentClaimed(uint256 indexed loanId, uint256 claimedAmount)',
  'event LOANLiquidated(uint256 indexed loanId, address indexed liquidator, uint256 liquidationAmount)',
  'event ProposalAcceptable(bytes32 indexed proposalHash, address indexed proposer, address indexed proposalModule, bytes proposal)',
  'event ProposalUnacceptable(bytes32 indexed proposalHash)',
  'event MultiproposalAcceptable(bytes32 indexed multiproposalHash, address indexed proposer, bytes32 multiproposalMerkleRoot)',
  'event MultiproposalUnacceptable(bytes32 indexed multiproposalHash)',
]), ...pwnErrorsAbi]

export const installmentsAbi = [...parseAbi([
  'function nameAndVersion() view returns (string name, string version)',
  'function hashProposalTypedData(bytes proposalData) view returns (bytes32)',
  'function getCollateralAmount(address creditAddress, uint256 creditAmount, address collateralAddress, address[] feedIntermediaryDenominations, bool[] feedInvertFlags, uint256 loanToValue) view returns (uint256)',
  'function loanData(address loanContract, uint256 loanId) view returns (uint40 apr, uint40 defaultTimestamp, uint176 debtLimitTangent)',
  'function getDefaultDebtLimit(address loanContract, uint256 loanId, uint256 timestamp) view returns (uint256)',
  'function interest(address loanContract, uint256 loanId) view returns (uint256)',
  'function isDefaulted(address loanContract, uint256 loanId) view returns (bool)',
  'function MAX_INTERMEDIARY_DENOMINATIONS() view returns (uint256)',
]), ...pwnErrorsAbi]

export const crowdsourceVaultAbi = [...parseAbi([
  'function asset() view returns (address)',
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function loanContract() view returns (address)',
  'function product() view returns (address)',
  'function loanId() view returns (uint256)',
  'function totalAssets() view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function totalCollateralAssets() view returns (uint256)',
  'function maxDeposit(address) view returns (uint256)',
  'function maxWithdraw(address owner) view returns (uint256)',
  'function maxRedeem(address owner) view returns (uint256)',
  'function previewDeposit(uint256 assets) view returns (uint256)',
  'function previewRedeem(uint256 shares) view returns (uint256)',
  'function previewCollateralRedeem(uint256 shares) view returns (uint256)',
  'function convertToAssets(uint256 shares) view returns (uint256)',
  'function deposit(uint256 assets, address receiver) returns (uint256 shares)',
  'function withdraw(uint256 assets, address receiver, address owner) returns (uint256 shares)',
  'function redeem(uint256 shares, address receiver, address owner) returns (uint256 assets)',
  'event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares)',
  'event Withdraw(address indexed sender, address indexed receiver, address indexed owner, uint256 assets, uint256 shares)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]), ...pwnErrorsAbi]

export const revokedNonceAbi = [...parseAbi([
  'function currentNonceSpace(address owner) view returns (uint256)',
  'function isNonceUsable(address owner, uint256 nonceSpace, uint256 nonce) view returns (bool)',
  'function isNonceRevoked(address owner, uint256 nonceSpace, uint256 nonce) view returns (bool)',
  'function revokeNonce(uint256 nonce)',
  'function revokeNonces(uint256[] nonces)',
  'function revokeNonce(uint256 nonceSpace, uint256 nonce)',
  'function revokeNonceSpace() returns (uint256)',
  'event NonceRevoked(address indexed owner, uint256 indexed nonceSpace, uint256 indexed nonce)',
  'event NonceSpaceRevoked(address indexed owner, uint256 indexed nonceSpace)',
]), ...pwnErrorsAbi]

export const utilizedCreditAbi = parseAbi(['function utilizedCredit(address owner, bytes32 id) view returns (uint256)'])
export const configAbi = parseAbi(['function fee() view returns (uint16)', 'function feeCollector() view returns (address)'])
export const hubAbi = parseAbi(['function hasTag(address addr, bytes32 tag) view returns (bool)'])
export const loanTokenAbi = parseAbi([
  'function ownerOf(uint256 loanId) view returns (address)',
  'function loanContract(uint256 loanId) view returns (address)',
  'function lastLoanId() view returns (uint256)',
  'function transferFrom(address from, address to, uint256 loanId)',
])
export const erc20Abi = parseAbi([
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
])
const erc1271Abi = parseAbi(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)'])
const symbolAbi = parseAbi(['function symbol() view returns (string)'])
const symbolBytes32Abi = parseAbi(['function symbol() view returns (bytes32)'])

/* ------------------------------------------------------------------ */
/*  Transactions as { to, data }: send with any wallet, cast or a Safe */
/* ------------------------------------------------------------------ */

export type Tx = { to: Address; data: Hex; description: string; gas?: bigint }
const tx = (to: Address, data: Hex, description: string): Tx => ({ to, data, description })

/** Publish on-chain: `PWNLoan.makeProposalAcceptable(product, abi.encode(proposal))`, sent by the proposer. */
export const makeProposalAcceptableTx = (chainId: number, p: InstallmentsProposal): Tx =>
  tx(PWN.loan, encodeFunctionData({ abi: loanAbi, functionName: 'makeProposalAcceptable', args: [installmentsProduct(chainId), encodeProposal(p)] }), 'publish the proposal on-chain (PWNLoan.makeProposalAcceptable)')
/** Withdraw an on-chain proposal. It does not cancel off-chain signatures of it: revoke the nonce for that. */
export const makeProposalUnacceptableTx = (hash: Hex): Tx =>
  tx(PWN.loan, encodeFunctionData({ abi: loanAbi, functionName: 'makeProposalUnacceptable', args: [hash] }), 'withdraw the on-chain proposal')
/** ERC-20 approval, to PWNLoan by default (every loan approval goes there). Vault deposits approve the vault instead. */
export const approveTx = (token: Address, amount: bigint, spender: Address = PWN.loan): Tx =>
  tx(token, encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] }), `approve ${amount} base units to ${isAddressEqual(spender, PWN.loan) ? 'PWNLoan' : spender}`)
/** Repay `amount` (0 = the whole debt at execution). Interest is paid first, then principal. Anyone may repay. */
export const repayTx = (loanId: bigint, amount: bigint): Tx =>
  tx(PWN.loan, encodeFunctionData({ abi: loanAbi, functionName: 'repay', args: [loanId, amount] }), amount === 0n ? `repay loan ${loanId} in full` : `repay ${amount} base units of loan ${loanId}`)
export const claimRepaymentTx = (loanId: bigint): Tx =>
  tx(PWN.loan, encodeFunctionData({ abi: loanAbi, functionName: 'claimRepayment', args: [loanId] }), `claim the repayments of loan ${loanId}`)
/** Installments: only the LOAN holder, only when DEFAULTED; they receive all the collateral. */
export const liquidateTx = (loanId: bigint): Tx =>
  tx(PWN.loan, encodeFunctionData({ abi: loanAbi, functionName: 'liquidate', args: [loanId, '0x'] }), `liquidate loan ${loanId} (take the collateral)`)
export const revokeNonceTx = (nonceSpace: bigint, nonce: bigint): Tx =>
  tx(PWN.revokedNonce, encodeFunctionData({ abi: revokedNonceAbi, functionName: 'revokeNonce', args: [nonceSpace, nonce] }), `revoke nonce ${nonce}`)
export const revokeNonceSpaceTx = (): Tx =>
  tx(PWN.revokedNonce, encodeFunctionData({ abi: revokedNonceAbi, functionName: 'revokeNonceSpace' }), 'revoke the whole nonce space: cancels ALL your open proposals')

/* ------------------------------------------------------------------ */
/*  Accepting                                                          */
/* ------------------------------------------------------------------ */

export type AcceptInput = {
  chainId: number
  proposer: Address // the proposal does not name its proposer: it comes with the proposal (event, file, signer)
  proposal: InstallmentsProposal
  acceptor: Address
  creditAmount: bigint // the principal the acceptor picks: >= minCreditAmount, within the remaining credit limit
  signature?: Hex // off-chain proposals: a raw-digest signature, or a multiproposal signature with inclusionProof
  inclusionProof?: Hex[] // multiproposal only
  proposerSpec?: LenderSpec | BorrowerSpec // the proposer's spec, when proposerSpecHash != 0 (vault offers: selfHookLenderSpec)
  acceptorSpec?: LenderSpec | BorrowerSpec // your own hooks; default none
  extra?: Hex
}

/** `args` for `PWNLoan.create(proposalSpec, lenderSpec, borrowerSpec, extra)`. */
export function createArgs(a: AcceptInput) {
  const p = a.proposal
  const lenderSpec = (p.isProposerLender ? a.proposerSpec : a.acceptorSpec) as LenderSpec | undefined
  const borrowerSpec = (p.isProposerLender ? a.acceptorSpec : a.proposerSpec) as BorrowerSpec | undefined
  return [
    {
      proposer: getAddress(a.proposer),
      product: installmentsProduct(a.chainId),
      proposalData: encodeProposalData(p, a.creditAmount),
      proposalInclusionProof: a.inclusionProof ?? [],
      signature: a.signature ?? '0x',
    },
    lenderSpec ?? EMPTY_LENDER_SPEC,
    borrowerSpec ?? EMPTY_BORROWER_SPEC,
    a.extra ?? '0x',
  ] as const
}
/** `PWNLoan.create` as a transaction, sent by the acceptor. */
export const createTx = (a: AcceptInput): Tx =>
  tx(PWN.loan, encodeFunctionData({ abi: loanAbi, functionName: 'create', args: createArgs(a) as any }), 'accept the proposal (PWNLoan.create)')

/** Same rules as PWNSignatureChecker: EIP-1271 if the signer has code (7702 accounts too), else ECDSA with a 65- or 64-byte signature. */
export async function isValidSignatureNow(pub: PublicClient, signer: Address, hash: Hex, signature: Hex): Promise<boolean> {
  const code = await pub.getCode({ address: signer })
  if (code && code !== '0x') {
    try {
      const r = await pub.readContract({ address: signer, abi: erc1271Abi, functionName: 'isValidSignature', args: [hash, signature] })
      return r === '0x1626ba7e'
    } catch {
      return false
    }
  }
  const len = size(signature)
  if (len !== 65 && len !== 64) return false
  const full = len === 64 ? serializeSignature(compactSignatureToSignature(parseCompactSignature(signature))) : signature
  try {
    return isAddressEqual(await recoverAddress({ hash, signature: full }), signer)
  } catch {
    return false
  }
}

/** An approval the acceptor must send to PWNLoan before accepting. It is part of an authorized acceptance. */
export type ApprovalNeeded = { token: Address; spender: Address; amount: bigint; tx: Tx; text: string }

export type ProposalCheck = {
  ok: boolean // true only when PWNLoan.create can be sent now: no problems, no approvals needed, simulation passed
  approvalsNeeded: ApprovalNeeded[] // the acceptor's own side: send these, then run checkProposal again
  description: string // plain-language terms, schedule, problems and warnings: show this to the human before accepting
  problems: string[] // each one makes create revert or the deal unsafe; the contract error name comes first where there is one
  warnings: string[]
  proposerSpec?: LenderSpec | BorrowerSpec // the spec that matches proposerSpecHash, when it was found
  gasLimit?: bigint // the gas estimate + 20%, when the simulation ran: send create with it (estimates run a block early and can fall short)
  summary: {
    proposalHash: Hex
    lender: Address
    borrower: Address
    credit: { address: Address; amount: bigint }
    collateral: { address: Address; amount: bigint }
    feeBps: number
    fee: bigint
    borrowerReceives: bigint
    aprPercent: string
    ltvPercent: string
    startTimestamp: number // the latest block; the loan starts when the transaction lands
    postponementEnd: number
    defaultTimestamp: number
    debtLimitAtStart: bigint
    safeUntilWithoutRepayment: number // the loan defaults one second later unless something is repaid
    blockTimestamp: number
  }
}

const revertName = (e: unknown): string => {
  const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null
  if (r instanceof ContractFunctionRevertedError) {
    const name = r.data?.errorName ?? r.signature ?? r.reason ?? 'unknown revert'
    return r.data?.args?.length ? `${name}(${r.data.args.map(String).join(', ')})` : name
  }
  return e instanceof BaseError ? e.shortMessage : String(e)
}

/** `product.getCollateralAmount(...)`: collateral the proposal takes for `creditAmount` at current Chainlink prices. */
export async function quoteCollateral(pub: PublicClient, chainId: number, p: InstallmentsProposal, creditAmount: bigint): Promise<bigint> {
  return pub.readContract({
    address: installmentsProduct(chainId), abi: installmentsAbi, functionName: 'getCollateralAmount',
    args: [p.creditAddress, creditAmount, p.collateralAddress, p.feedIntermediaryDenominations, p.feedInvertFlags, p.loanToValue],
  })
}

/**
 * The pre-accept checklist as code. Reads the chain and reports, in the contracts' check order, every reason
 * PWNLoan.create would revert, then simulates it from the acceptor (`simulate: false` skips that).
 * When `proposerSpecHash` is set and no `proposerSpec` is given, it tries the crowdsource-vault spec (self hooks).
 */
export async function checkProposal(pub: PublicClient, a: AcceptInput & { simulate?: boolean }): Promise<ProposalCheck> {
  const problems: string[] = []
  const warnings: string[] = []
  const p = a.proposal
  const read = (args: any): Promise<any> => pub.readContract(args)
  const now = Number((await pub.getBlock()).timestamp)
  const product = installmentsProduct(a.chainId)
  const proposer = getAddress(a.proposer)
  const lender = getAddress(p.isProposerLender ? proposer : a.acceptor)
  const borrower = getAddress(p.isProposerLender ? a.acceptor : proposer)
  const [credit, coll] = await Promise.all([tokenInfo(pub, p.creditAddress), tokenInfo(pub, p.collateralAddress)])
  const C = (x: bigint) => formatTokenAmount(x, credit)
  const K = (x: bigint) => formatTokenAmount(x, coll)

  // PWNLoan.create
  if (isAddressEqual(proposer, a.acceptor)) problems.push('AcceptorIsProposer: you cannot accept your own proposal')
  if (!(await read({ address: PWN.hub, abi: hubAbi, functionName: 'hasTag', args: [product, HUB_TAG.LOAN_PROPOSAL] })))
    problems.push(`${product} is not tagged as a PWN product in PWNHub`)

  // Hash: the local encoding must equal the contract's.
  const hash = proposalHash(a.chainId, p, product)
  try {
    const onchain = await read({ address: PWN.loan, abi: loanAbi, functionName: 'hashProposal', args: [product, encodeProposal(p)] })
    if (onchain !== hash) problems.push(`local proposal hash ${hash} differs from PWNLoan.hashProposal ${onchain}`)
  } catch (e) {
    problems.push(`hashProposal failed: ${revertName(e)}`)
  }

  // Authorisation: made acceptable on-chain, or signed (directly or through a multiproposal root).
  const proof = a.inclusionProof ?? []
  if (proof.length === 0) {
    const onchain = await read({ address: PWN.loan, abi: loanAbi, functionName: 'isProposalAcceptable', args: [proposer, hash] })
    if (!onchain) {
      if (!a.signature || a.signature === '0x') problems.push(`InvalidSignature: ${proposer} has not made this proposal acceptable on-chain (or withdrew it), and no signature was given`)
      else if (!(await isValidSignatureNow(pub, proposer, hash, a.signature))) problems.push(`InvalidSignature: the signature is not ${proposer}'s over the raw proposal hash ${hash}`)
    }
  } else {
    const mHash = multiproposalHash(processProof(proof, hash))
    const onchain = await read({ address: PWN.loan, abi: loanAbi, functionName: 'isMultiproposalAcceptable', args: [proposer, mHash] })
    if (!onchain && (!a.signature || !(await isValidSignatureNow(pub, proposer, mHash, a.signature))))
      problems.push('InvalidSignature: the multiproposal signature does not cover this proposal with this proof')
  }

  // PWNInstallmentsProduct.acceptProposal, in order
  if (!isAddressEqual(p.loanContract, PWN.loan)) problems.push(`CallerNotLoanContract: loanContract ${p.loanContract} is not PWNLoan v1.5 ${PWN.loan}`)
  else if (!(await read({ address: PWN.hub, abi: hubAbi, functionName: 'hasTag', args: [PWN.loan, HUB_TAG.ACTIVE_LOAN] })))
    problems.push('AddressMissingHubTag: PWNLoan is not an active loan contract')
  if (!isAddressEqual(p.allowedAcceptor, zeroAddress) && !isAddressEqual(p.allowedAcceptor, a.acceptor))
    problems.push(`CallerNotAllowedAcceptor: only ${p.allowedAcceptor} may accept`)
  if (BigInt(now) >= p.expiration) problems.push(`Expired: the proposal expired at ${fmtTime(Number(p.expiration))}`)
  else if (p.expiration - BigInt(now) < 300n) warnings.push(`the proposal expires in ${p.expiration - BigInt(now)}s`)
  if (p.loanToValue === 0n || p.loanToValue > 10_000n) problems.push(`InvalidLoanToValue: loanToValue ${p.loanToValue} is not 1-10000`)
  if (p.duration < BigInt(INSTALLMENTS.MIN_DURATION)) problems.push(`DurationTooShort: ${p.duration}s`)
  if (p.postponement >= p.duration) problems.push('PostponementBiggerThanDuration')
  if (p.minCreditAmount === 0n) problems.push('MinCreditAmountNotSet: the proposal can never be accepted')
  else if (a.creditAmount < p.minCreditAmount) problems.push(`InsufficientCreditAmount: ${C(a.creditAmount)} is below the minimum ${C(p.minCreditAmount)}`)
  if (!(await read({ address: PWN.revokedNonce, abi: revokedNonceAbi, functionName: 'isNonceUsable', args: [proposer, p.nonceSpace, p.nonce] })))
    problems.push('NonceNotUsable: the proposer revoked this proposal, it was already used (single use), or its nonce space is outdated')

  let collateralAmount = 0n
  try {
    collateralAmount = await quoteCollateral(pub, a.chainId, p, a.creditAmount)
  } catch (e) {
    problems.push(`collateral quote failed: ${revertName(e)} (see references/chainlink.md)`)
  }
  if (p.availableCreditLimit > 0n) {
    const used: bigint = await read({ address: PWN.utilizedCredit, abi: utilizedCreditAbi, functionName: 'utilizedCredit', args: [proposer, p.utilizedCreditId] })
    if (used + a.creditAmount > p.availableCreditLimit)
      problems.push(`AvailableCreditLimitExceeded: ${C(used)} of ${C(p.availableCreditLimit)} already used; at most ${C(p.availableCreditLimit > used ? p.availableCreditLimit - used : 0n)} more fits`)
  }

  // Back in PWNLoan.create: the proposer's spec must hash to proposerSpecHash.
  let proposerSpec = a.proposerSpec
  if (p.proposerSpecHash !== zeroHash && !proposerSpec && p.isProposerLender && lenderSpecHash(selfHookLenderSpec(proposer)) === p.proposerSpecHash) {
    proposerSpec = selfHookLenderSpec(proposer)
    warnings.push(`the lender ${proposer} is its own create and repayment hook (a PWNCrowdsourceLenderVault-style offer); its spec is filled in`)
  }
  const specHash = proposerSpec ? (p.isProposerLender ? lenderSpecHash(proposerSpec as LenderSpec) : borrowerSpecHash(proposerSpec as BorrowerSpec)) : zeroHash
  if (specHash !== p.proposerSpecHash)
    problems.push(`InvalidProposerSpecHash: proposerSpecHash is ${p.proposerSpecHash}, the given ${p.isProposerLender ? 'lender' : 'borrower'} spec hashes to ${specHash}. Get the exact spec (hooks and data) from the proposer`)
  const a2: AcceptInput = { ...a, proposerSpec }
  const lenderHasCreateHook = p.isProposerLender && proposerSpec && !isAddressEqual((proposerSpec as LenderSpec).createHook, zeroAddress)
  if (proposerSpec && !p.isProposerLender && !isAddressEqual((proposerSpec as BorrowerSpec).createHook, zeroAddress))
    warnings.push(`the borrower has a create hook ${(proposerSpec as BorrowerSpec).createHook}: it runs during the acceptance`)

  // Funds and approvals (every approval goes to PWNLoan). A missing approval of the ACCEPTOR is a step, not a problem.
  const approvalsNeeded: ApprovalNeeded[] = []
  const acceptorIsLender = isAddressEqual(a.acceptor, lender)
  if (lenderHasCreateHook) warnings.push('the lender\'s create hook may move its funds during the acceptance; its balance is only checked by the simulation')
  else {
    const [bal, allowance] = await Promise.all([
      read({ address: p.creditAddress, abi: erc20Abi, functionName: 'balanceOf', args: [lender] }),
      read({ address: p.creditAddress, abi: erc20Abi, functionName: 'allowance', args: [lender, PWN.loan] }),
    ])
    if (bal < a.creditAmount) problems.push(`lender ${lender} holds ${C(bal)}, needs ${C(a.creditAmount)}`)
    if (allowance < a.creditAmount) {
      if (acceptorIsLender) approvalsNeeded.push({ token: p.creditAddress, spender: PWN.loan, amount: a.creditAmount, tx: approveTx(p.creditAddress, a.creditAmount), text: `approve ${C(a.creditAmount)} to PWNLoan` })
      else problems.push(`lender ${lender} approved ${C(allowance)} to PWNLoan, needs ${C(a.creditAmount)}`)
    }
  }
  {
    const [bal, allowance] = await Promise.all([
      read({ address: p.collateralAddress, abi: erc20Abi, functionName: 'balanceOf', args: [borrower] }),
      read({ address: p.collateralAddress, abi: erc20Abi, functionName: 'allowance', args: [borrower, PWN.loan] }),
    ])
    if (bal < collateralAmount) problems.push(`borrower ${borrower} holds ${K(bal)} of collateral, needs ${K(collateralAmount)}`)
    if (allowance < collateralAmount) {
      // The price is read again at execution: leave 1% headroom.
      const need = collateralAmount * 101n / 100n
      if (!acceptorIsLender) approvalsNeeded.push({ token: p.collateralAddress, spender: PWN.loan, amount: need, tx: approveTx(p.collateralAddress, need), text: `approve ${K(need)} to PWNLoan (the quote plus 1% for price movement)` })
      else problems.push(`borrower ${borrower} approved ${K(allowance)} of collateral to PWNLoan, needs ${K(collateralAmount)} at current prices`)
    }
  }

  const feeBps = Number(await read({ address: PWN.config, abi: configAbi, functionName: 'fee' }))
  const fee = feeAmount(a.creditAmount, feeBps)

  if (approvalsNeeded.length) warnings.push('PWNLoan.create was not simulated yet: send the approvals, then run checkProposal again')
  let gasLimit: bigint | undefined
  if (!approvalsNeeded.length && a.simulate !== false && problems.length === 0) {
    try {
      await pub.simulateContract({ account: a.acceptor, address: PWN.loan, abi: loanAbi, functionName: 'create', args: createArgs(a2) as any })
      gasLimit = (await pub.estimateContractGas({ account: a.acceptor, address: PWN.loan, abi: loanAbi, functionName: 'create', args: createArgs(a2) as any })) * 12n / 10n
    } catch (e) {
      problems.push(`simulation of PWNLoan.create reverted: ${revertName(e)}`)
    }
  }

  const tangent = p.duration > p.postponement ? debtLimitTangent(a.creditAmount, p.duration, p.postponement) : 0n
  const state: InstallmentsLoanState = {
    principal: a.creditAmount, pastAccruedInterest: 0n, lastUpdateTimestamp: now, apr: p.interestAPR,
    defaultTimestamp: now + Number(p.duration), debtLimitTangent: tangent,
  }
  const summary = {
    proposalHash: hash, lender, borrower,
    credit: { address: getAddress(p.creditAddress), amount: a.creditAmount },
    collateral: { address: getAddress(p.collateralAddress), amount: collateralAmount },
    feeBps, fee, borrowerReceives: a.creditAmount - fee,
    aprPercent: aprToPercent(p.interestAPR), ltvPercent: ltvToPercent(p.loanToValue),
    startTimestamp: now, postponementEnd: now + Number(p.postponement), defaultTimestamp: state.defaultTimestamp,
    debtLimitAtStart: debtLimitAt(state, now),
    safeUntilWithoutRepayment: a.creditAmount > 0n && tangent > 0n ? safeUntil(state, now) : now,
    blockTimestamp: now,
  }
  const ok = problems.length === 0 && approvalsNeeded.length === 0
  const description = describeCheck(a, { ok, approvalsNeeded, problems, warnings, summary }, credit, coll, p)
  return { ok, approvalsNeeded, description, problems, warnings, proposerSpec, gasLimit, summary }
}

/* ------------------------------------------------------------------ */
/*  Discovering on-chain proposals                                     */
/* ------------------------------------------------------------------ */

export type FoundProposal = {
  proposalHash: Hex
  proposer: Address
  product: Address
  proposal: InstallmentsProposal
  blockNumber: bigint
  transactionHash: Hex
  live: boolean // still acceptable on-chain, not expired, nonce usable, credit left
  reason?: string // why it is not live
  remainingCredit?: bigint // multi-use proposals
}

/**
 * Finds proposals published with `makeProposalAcceptable` by scanning `ProposalAcceptable` events of PWNLoan in
 * `chunk`-block ranges (public RPCs cap log ranges). Filters by proposer and the Installments product. By default
 * returns only live ones; `all: true` also returns withdrawn, expired, used and revoked ones with a reason.
 * Off-chain (signed) proposals are not on-chain: get them from the proposer or the PWN app's backend.
 */
export async function findProposals(pub: PublicClient, o: { chainId: number; fromBlock?: bigint; toBlock?: bigint; proposer?: Address; chunk?: bigint; all?: boolean }): Promise<FoundProposal[]> {
  const product = installmentsProduct(o.chainId)
  const latest = o.toBlock ?? (await pub.getBlockNumber({ cacheTime: 0 })) // viem caches the block number for a few seconds
  let chunk = o.chunk ?? 10_000n
  const event = loanAbi.find((x) => x.type === 'event' && x.name === 'ProposalAcceptable') as any
  const logs: any[] = []
  for (let from = o.fromBlock ?? DEPLOYMENT_BLOCK[o.chainId] ?? 0n; from <= latest;) {
    const to = from + chunk - 1n < latest ? from + chunk - 1n : latest
    try {
      logs.push(...(await pub.getLogs({ address: PWN.loan, event, args: { proposer: o.proposer, proposalModule: product } as any, fromBlock: from, toBlock: to })))
      from = to + 1n
    } catch (e) {
      if (chunk <= 50n) throw new Error(`eth_getLogs keeps failing at block ${from}: ${e instanceof BaseError ? e.shortMessage : e}. Use an RPC that serves logs, or a later fromBlock`)
      chunk /= 4n // the RPC caps the block range: retry smaller
    }
  }
  const now = BigInt((await pub.getBlock()).timestamp)
  const seen = new Set<string>()
  const out: FoundProposal[] = []
  for (const l of logs.reverse()) {
    const key = `${l.args.proposer}-${l.args.proposalHash}`
    if (seen.has(key)) continue // the latest event wins
    seen.add(key)
    let proposal: InstallmentsProposal
    try {
      proposal = decodeProposal(l.args.proposal)
    } catch {
      continue
    }
    const f: FoundProposal = {
      proposalHash: l.args.proposalHash, proposer: getAddress(l.args.proposer), product, proposal,
      blockNumber: l.blockNumber, transactionHash: l.transactionHash, live: true,
    }
    const [acceptable, usable] = await Promise.all([
      pub.readContract({ address: PWN.loan, abi: loanAbi, functionName: 'isProposalAcceptable', args: [f.proposer, f.proposalHash] }),
      pub.readContract({ address: PWN.revokedNonce, abi: revokedNonceAbi, functionName: 'isNonceUsable', args: [f.proposer, proposal.nonceSpace, proposal.nonce] }),
    ])
    if (proposal.availableCreditLimit > 0n) {
      const used = await pub.readContract({ address: PWN.utilizedCredit, abi: utilizedCreditAbi, functionName: 'utilizedCredit', args: [f.proposer, proposal.utilizedCreditId] })
      f.remainingCredit = proposal.availableCreditLimit > used ? proposal.availableCreditLimit - used : 0n
    }
    if (!acceptable) f.reason = 'withdrawn (makeProposalUnacceptable)'
    else if (now >= proposal.expiration) f.reason = 'expired'
    else if (!usable) f.reason = 'nonce revoked or used (single use), or nonce space outdated'
    else if (f.remainingCredit !== undefined && f.remainingCredit < proposal.minCreditAmount) f.reason = 'credit limit used up'
    f.live = !f.reason
    if (f.live || o.all) out.push(f)
  }
  return out
}

/* ------------------------------------------------------------------ */
/*  Reading loans                                                      */
/* ------------------------------------------------------------------ */

export type LoanInfo = {
  loanId: bigint
  loanContract: Address // from the LOAN token: v1.5 only if it equals PWN.loan
  isV1_5: boolean
  status: number
  statusName: string
  owner?: Address // LOAN token holder: receives repayments, can claim and liquidate
  borrower: Address
  product: Address
  credit: Address
  collateral: { address: Address; amount: bigint }
  principal: bigint
  pastAccruedInterest: bigint
  unclaimedRepayment: bigint
  lastUpdateTimestamp: number
  debt: bigint
  installments?: InstallmentsLoanState & { debtLimitNow: bigint; safeUntil: number }
  lenderRepaymentHook?: Address
  blockTimestamp: number
}

/** Reads a v1.5 loan, its status, debt and (for Installments) its debt limit and the last second it is safe without repayment. */
export async function getLoan(pub: PublicClient, loanId: bigint): Promise<LoanInfo> {
  const read = (args: any): Promise<any> => pub.readContract(args)
  const now = Number((await pub.getBlock()).timestamp)
  const loanContract: Address = await read({ address: PWN.loanToken, abi: loanTokenAbi, functionName: 'loanContract', args: [loanId] })
  const isV1_5 = isAddressEqual(loanContract, PWN.loan)
  const [l, status, debt] = await Promise.all([
    read({ address: PWN.loan, abi: loanAbi, functionName: 'getLOAN', args: [loanId] }),
    read({ address: PWN.loan, abi: loanAbi, functionName: 'getLOANStatus', args: [loanId] }),
    read({ address: PWN.loan, abi: loanAbi, functionName: 'getLOANDebt', args: [loanId] }),
  ])
  let owner: Address | undefined
  try {
    owner = await read({ address: PWN.loanToken, abi: loanTokenAbi, functionName: 'ownerOf', args: [loanId] })
  } catch { /* burned: the loan is settled */ }
  const info: LoanInfo = {
    loanId, loanContract, isV1_5, status: Number(status), statusName: STATUS_NAME[Number(status)] ?? String(status), owner,
    borrower: l.borrower, product: l.product, credit: l.creditAddress,
    collateral: { address: l.collateral.assetAddress, amount: l.collateral.amount },
    principal: l.principal, pastAccruedInterest: l.pastAccruedInterest, unclaimedRepayment: l.unclaimedRepayment,
    lastUpdateTimestamp: Number(l.lastUpdateTimestamp), debt, blockTimestamp: now,
  }
  const product = Object.values(INSTALLMENTS_PRODUCT).find((x) => isAddressEqual(x, l.product))
  if (product && l.principal > 0n) {
    const [apr, defaultTimestamp, tangent] = await read({ address: product, abi: installmentsAbi, functionName: 'loanData', args: [PWN.loan, loanId] })
    const s: InstallmentsLoanState = {
      principal: l.principal, pastAccruedInterest: l.pastAccruedInterest, lastUpdateTimestamp: Number(l.lastUpdateTimestamp),
      apr: BigInt(apr), defaultTimestamp: Number(defaultTimestamp), debtLimitTangent: BigInt(tangent),
    }
    info.installments = { ...s, debtLimitNow: debtLimitAt(s, now), safeUntil: safeUntil(s, now) }
  }
  if (owner) {
    const [hook] = await read({ address: PWN.loan, abi: loanAbi, functionName: 'lenderRepaymentHook', args: [owner, loanId] })
    if (!isAddressEqual(hook, zeroAddress)) info.lenderRepaymentHook = hook
  }
  return info
}

/* ------------------------------------------------------------------ */
/*  PWNCrowdsourceLenderVault: pooled lending to one Installments loan */
/* ------------------------------------------------------------------ */

/** Aave V3 pool the crowdsource vault supplies idle deposits to while pooling (constructor argument). */
export const AAVE_V3_POOL: Record<number, Address> = { 1: '0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2' }

export type VaultStage = 'POOLING' | 'RUNNING' | 'ENDING'
export type VaultInfo = {
  vault: Address
  name: string
  symbol: string
  asset: Address // the credit token depositors put in and get back
  genuine: boolean // its loanContract is PWNLoan v1.5 and its product the deployed Installments product
  loanContract: Address
  product: Address
  loanId: bigint // 0 while pooling
  stage: VaultStage
  loanStatus?: number
  totalAssets: bigint // idle + supplied to Aave (pooling) or + the loan's debt (running)
  totalSupply: bigint // shares
  totalCollateralAssets: bigint // collateral held, or the defaulted loan's collateral
  holder?: {
    address: Address
    shares: bigint
    assets: bigint
    maxWithdraw: bigint // what the CONTRACT lets them withdraw now: first come, first served while RUNNING
    maxRedeem: bigint
    collateralOnRedeem?: bigint
    fairShare?: LenderClaim // RUNNING only: what they may withdraw now (never more than fairShare.claimable)
    fairShareError?: string // RUNNING only, when the fair share could not be read (logs unavailable): withdraw nothing then
  }
}

/**
 * Reads a crowdsource vault. The stage follows the contract: POOLING until its offer is accepted; RUNNING while the loan runs;
 * ENDING once the loan is repaid or defaulted (the vault switches on its next withdraw or redeem, which also liquidates a
 * defaulted loan). Pass `holder` for their shares, what they can take out now and the collateral a full redeem would pay.
 * While RUNNING it also reads the holder's fair share (`lenderClaim`), which scans the loan's events: pass `loanCreatedBlock`
 * (the block of the loan's LOANCreated event) to skip searching for it.
 */
export async function getVault(pub: PublicClient, vault: Address, o: { chainId?: number; holder?: Address; loanCreatedBlock?: bigint } = {}): Promise<VaultInfo> {
  const read = (functionName: string, args: unknown[] = []): Promise<any> => pub.readContract({ address: vault, abi: crowdsourceVaultAbi, functionName: functionName as any, args: args as any })
  const [name, symbol, asset, loanContract, product, loanId, totalAssets, totalSupply, totalCollateralAssets] = await Promise.all(
    ['name', 'symbol', 'asset', 'loanContract', 'product', 'loanId', 'totalAssets', 'totalSupply', 'totalCollateralAssets'].map((f) => read(f)))
  const chainId = o.chainId ?? (await pub.getChainId())
  const genuine = isAddressEqual(loanContract, PWN.loan) && !!INSTALLMENTS_PRODUCT[chainId] && isAddressEqual(product, INSTALLMENTS_PRODUCT[chainId])
  let stage: VaultStage = 'POOLING'
  let loanStatus: number | undefined
  if (loanId !== 0n) {
    loanStatus = Number(await pub.readContract({ address: PWN.loan, abi: loanAbi, functionName: 'getLOANStatus', args: [loanId] }))
    stage = loanStatus === LoanStatus.RUNNING ? 'RUNNING' : 'ENDING'
  }
  const info: VaultInfo = { vault: getAddress(vault), name, symbol, asset, genuine, loanContract, product, loanId, stage, loanStatus, totalAssets, totalSupply, totalCollateralAssets }
  if (o.holder) {
    const shares: bigint = await read('balanceOf', [o.holder])
    const [assets, maxWithdraw, maxRedeem] = await Promise.all([read('previewRedeem', [shares]), read('maxWithdraw', [o.holder]), read('maxRedeem', [o.holder])])
    let collateralOnRedeem: bigint | undefined
    if (stage !== 'POOLING' && loanStatus !== LoanStatus.RUNNING) collateralOnRedeem = await read('previewCollateralRedeem', [shares]).catch(() => undefined)
    info.holder = { address: getAddress(o.holder), shares, assets, maxWithdraw, maxRedeem, collateralOnRedeem }
    if (stage === 'RUNNING') {
      try {
        info.holder.fairShare = await lenderClaim(pub, vault, o.holder, { chainId, loanCreatedBlock: o.loanCreatedBlock })
      } catch (e) {
        info.holder.fairShareError = e instanceof BaseError ? e.shortMessage : (e as Error).message
      }
    }
  }
  return info
}

/**
 * The offer a crowdsource vault published in its constructor, as a proposal ready for checkProposal (with `proposerSpec`).
 * It finds the vault's deployment block by bisecting `getCode` (needs an RPC with archive state), unless `fromBlock` is given.
 */
export async function findVaultOffer(pub: PublicClient, chainId: number, vault: Address, o: { fromBlock?: bigint } = {}): Promise<FoundProposal & { proposerSpec: LenderSpec }> {
  let block = o.fromBlock
  if (block === undefined) {
    let lo = DEPLOYMENT_BLOCK[chainId] ?? 0n, hi = await pub.getBlockNumber({ cacheTime: 0 })
    while (hi - lo > 1n) {
      const mid = (lo + hi) / 2n
      const code = await pub.getCode({ address: vault, blockNumber: mid })
      if (code && code !== '0x') hi = mid
      else lo = mid
    }
    block = hi
  }
  const found = await findProposals(pub, { chainId, proposer: vault, fromBlock: block, toBlock: o.fromBlock === undefined ? block : undefined, all: true })
  const offer = found.find((f) => f.proposal.isProposerLender && f.proposal.proposerSpecHash === lenderSpecHash(selfHookLenderSpec(vault)))
  if (!offer) throw new Error(`no crowdsource-vault offer from ${vault} found from block ${block}`)
  return { ...offer, proposerSpec: selfHookLenderSpec(vault) }
}

/** Deposit `assets` of the vault's credit token (POOLING only). Approve the VAULT first: approveTx(asset, assets, vault). */
export const vaultDepositTx = (vault: Address, assets: bigint, receiver: Address): Tx =>
  tx(vault, encodeFunctionData({ abi: crowdsourceVaultAbi, functionName: 'deposit', args: [assets, receiver] }), `deposit ${assets} base units into the vault`)
/**
 * Raw `withdraw(assets)` encoder: it checks nothing. The contract allows POOLING withdrawals in full, RUNNING ones up to the
 * idle liquidity (first come, first served) and none once ENDING. **For a real withdrawal use `checkedVaultWithdrawTx`**, which
 * caps a RUNNING vault at the holder's fair share.
 */
export const vaultWithdrawTx = (vault: Address, assets: bigint, owner: Address): Tx =>
  tx(vault, encodeFunctionData({ abi: crowdsourceVaultAbi, functionName: 'withdraw', args: [assets, owner, owner] }), `withdraw ${assets} base units from the vault`)
/**
 * Redeem `shares` for credit tokens and, after a default, the collateral pro rata. Liquidates a defaulted loan first.
 * For the ENDING stage. While RUNNING, redeem pays idle credit first come, first served like withdraw, bypassing the fair
 * share: withdraw with `checkedVaultWithdrawTx` instead.
 */
export const vaultRedeemTx = (vault: Address, shares: bigint, owner: Address): Tx =>
  tx(vault, encodeFunctionData({ abi: crowdsourceVaultAbi, functionName: 'redeem', args: [shares, owner, owner] }), `redeem ${shares} vault shares`)

/**
 * The withdrawal to send for `owner`, checked against the chain: POOLING up to `maxWithdraw`; RUNNING up to the owner's FAIR
 * SHARE (`lenderClaim(...).claimable`), never more, with no override; ENDING refused (redeem instead). `'all'` takes the
 * limit. Throws, with the reason, when the amount is above the limit or the fair share cannot be read.
 */
export async function checkedVaultWithdrawTx(pub: PublicClient, vault: Address, assets: bigint | 'all', owner: Address, o: { chainId?: number; loanCreatedBlock?: bigint } = {}): Promise<{ tx: Tx; assets: bigint; vault: VaultInfo }> {
  const v = await getVault(pub, vault, { ...o, holder: owner })
  const h = v.holder!
  if (v.stage === 'ENDING') throw new Error(`the vault's loan #${v.loanId} has ended: withdraw is disabled, redeem the shares instead`)
  let limit = h.maxWithdraw
  if (v.stage === 'RUNNING') {
    if (!h.fairShare) throw new Error(`cannot read ${h.address}'s fair share (${h.fairShareError}); withdraw nothing until it can be read, e.g. with an RPC that serves logs or loanCreatedBlock`)
    limit = h.fairShare.claimable
  }
  const amount = assets === 'all' ? limit : assets
  if (amount === 0n) throw new Error(`${h.address} can withdraw nothing now${v.stage === 'RUNNING' ? ' (their fair share of what the vault received is 0)' : ''}`)
  if (amount > limit) {
    throw new Error(v.stage === 'RUNNING'
      ? `${amount} base units is more than ${h.address}'s fair share, ${limit}. The contract would allow ${h.maxWithdraw}, first come, first served, but taking more than the fair share takes other lenders' repayments and leaves them more of the default risk. Withdraw at most ${limit}.`
      : `at most ${limit} base units can be withdrawn now`)
  }
  return { tx: tx(vault, encodeFunctionData({ abi: crowdsourceVaultAbi, functionName: 'withdraw', args: [amount, owner, owner] }), `withdraw ${amount} base units from the vault${v.stage === 'RUNNING' ? ' (within the fair share)' : ''}`), assets: amount, vault: v }
}

/* ---------------- Fair share of a RUNNING crowdsource vault ---------------- */

type LenderClaimEvent = { blockNumber: bigint; logIndex: number }
export type LenderClaimWithdrawal = LenderClaimEvent & { assets: bigint; shares: bigint; owner: Address }
export type LenderClaimRepayment = LenderClaimEvent & {
  amount: bigint
  newPrincipal: bigint // the loan's principal after it, as LOANRepaid reports it
  timestamp: number // its block time
}
export type LenderClaimTransfer = LenderClaimEvent & { from: Address; to: Address; shares: bigint } // between wallets: no mints or burns
export type LenderClaimInput = {
  currentLiquidAssets: bigint // the vault's credit-token balance now
  currentTotalShares: bigint
  currentShares: ReadonlyMap<string, bigint> // by lower-case address: the owner's shares now, and those of every `lenderShareSources` wallet
  loan: { principal: bigint; apr: bigint; startTimestamp: number } // as the loan started
  onChainMaxWithdraw: bigint // the contract's limit: maxWithdraw
  owner: Address
  repayments: readonly LenderClaimRepayment[] // LOANRepaid of the vault's loan since it was created
  transfers: readonly LenderClaimTransfer[] // the vault's share transfers since the loan was created
  withdrawals: readonly LenderClaimWithdrawal[] // the vault's Withdraw events (every owner) since the loan was created
}
export type LenderClaimCalculation = {
  claimable: bigint // what the owner may withdraw now: their unclaimed amount, capped by the contract and the vault's cash
  cumulativeEntitlement: bigint // what their shares have been owed so far: withdrawn plus still unclaimed
  withdrawn: bigint // what they withdrew since the loan was created
  initialLiquidAssets: bigint // cash in the vault right after acceptance (unlent deposits, Aave interest, direct transfers)
  initialTotalShares: bigint
  initialUserShares: bigint
}
export type LenderClaim = Partial<LenderClaimCalculation> & { // the history fields are set only while RUNNING
  claimable: bigint
  vault: Address
  owner: Address
  loanId: bigint
  stage: VaultStage
  blockNumber: bigint // everything is read at this block
  loanCreatedBlock?: bigint // RUNNING only
  shares: bigint
  maxWithdraw: bigint // the contract's own limit, for comparison
  liquidAssets: bigint
}

const minOf = (...v: bigint[]) => v.reduce((a, b) => (b < a ? b : a))
const sumOf = (xs: readonly bigint[]) => xs.reduce((a, b) => a + b, 0n)

/**
 * The other wallets the owner's shares may have come from, directly or through further wallets, in lower case. A transfer
 * brings along part of the sender's unclaimed amount, so `calculateLenderClaim` needs the shares of these wallets too.
 */
export function lenderShareSources(owner: Address, transfers: readonly Pick<LenderClaimTransfer, 'from' | 'to'>[]): Address[] {
  const found = new Set([owner.toLowerCase()])
  for (let size = 0; size !== found.size;) {
    size = found.size
    for (const t of transfers) if (found.has(t.to.toLowerCase())) found.add(t.from.toLowerCase())
  }
  found.delete(owner.toLowerCase())
  return [...found] as Address[]
}

/**
 * A lender's FAIR SHARE of a crowdsource vault whose loan is running: the same calculation as OWN's loan pages
 * (`calculateLenderClaim` in `@ownhq/sdk` 0.14.0). Each wallet has an unclaimed amount, its part of the vault's cash:
 * - It starts as the cash left in the vault at acceptance, split by shares.
 * - A repayment is split by each wallet's part still in the loan: the value of its shares less its unclaimed amount. Splitting
 *   by shares alone would be wrong: a withdrawal burns shares while the wallet's part in the loan stays the same.
 * - A withdrawal is subtracted. One made directly on the contract may exceed the unclaimed amount and make it negative; later
 *   repayments fill that first.
 * - A share transfer moves the same fraction of the unclaimed amount, negative amounts included.
 *
 * The result is capped by the contract's limit and the vault's cash. Throws when the events do not fit together.
 * Pure: `lenderClaim` reads the inputs from the chain.
 */
export function calculateLenderClaim(i: LenderClaimInput): LenderClaimCalculation {
  const me = i.owner.toLowerCase()
  const wallets = [me, ...lenderShareSources(i.owner, i.transfers)]
  const shares = new Map<string, bigint>()
  for (const w of wallets) {
    const held = i.currentShares.get(w)
    if (held === undefined) throw new Error(`missing the current shares of ${w}`)
    shares.set(w, held)
  }
  if (sumOf([...shares.values()]) > i.currentTotalShares) throw new Error('the shares exceed the total supply')
  const add = (balances: Map<string, bigint>, wallet: string, value: bigint) => {
    const balance = balances.get(wallet)
    if (balance !== undefined) balances.set(wallet, balance + value)
  }
  const events = [
    ...i.repayments.map((r) => ({ ...r, kind: 'repayment' as const })),
    ...i.withdrawals.map((w) => ({ ...w, kind: 'withdrawal' as const })),
    ...i.transfers.map((t) => ({ ...t, kind: 'transfer' as const })),
  ].sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : a.logIndex - b.logIndex))

  // Undo the events to find the shares and cash right after acceptance.
  for (const e of events) {
    if (e.kind === 'withdrawal') add(shares, e.owner.toLowerCase(), e.shares)
    if (e.kind === 'transfer') {
      add(shares, e.from.toLowerCase(), e.shares)
      add(shares, e.to.toLowerCase(), -e.shares)
    }
  }
  if ([...shares.values()].some((x) => x < 0n)) throw new Error('inconsistent share history')
  const initialTotalShares = i.currentTotalShares + sumOf(i.withdrawals.map((w) => w.shares))
  const initialUserShares = shares.get(me)!
  const initialLiquidAssets = i.currentLiquidAssets + sumOf(i.withdrawals.map((w) => w.assets)) - sumOf(i.repayments.map((r) => r.amount))
  if (initialLiquidAssets < 0n) throw new Error('the vault holds less than its history explains')

  let totalShares = initialTotalShares, liquid = initialLiquidAssets
  let state: InstallmentsLoanState = { principal: i.loan.principal, pastAccruedInterest: 0n, lastUpdateTimestamp: i.loan.startTimestamp, apr: i.loan.apr, defaultTimestamp: 0, debtLimitTangent: 0n }
  const unclaimed = new Map(wallets.map((w) => [w, totalShares > 0n ? initialLiquidAssets * shares.get(w)! / totalShares : 0n]))
  for (const e of events) {
    if (e.kind === 'repayment') {
      const debt = debtAt(state, e.timestamp)
      if (e.amount <= 0n || e.amount > debt) throw new Error('inconsistent repayment history')
      if (totalShares > 0n) {
        for (const w of wallets) {
          const inLoan = shares.get(w)! * (liquid + debt) / totalShares - unclaimed.get(w)!
          add(unclaimed, w, e.amount * inLoan / debt)
        }
      }
      const interest = debt - state.principal, paidInterest = minOf(e.amount, interest) // interest first, then principal
      state = { ...state, principal: state.principal - (e.amount - paidInterest), pastAccruedInterest: interest - paidInterest, lastUpdateTimestamp: e.timestamp }
      if (state.principal !== e.newPrincipal) throw new Error('inconsistent repayment history')
      liquid += e.amount
    } else if (e.kind === 'withdrawal') {
      const w = e.owner.toLowerCase()
      if (e.assets > liquid || e.shares > (shares.get(w) ?? totalShares)) throw new Error('inconsistent withdrawal history')
      totalShares -= e.shares
      liquid -= e.assets
      add(shares, w, -e.shares)
      add(unclaimed, w, -e.assets)
    } else {
      const from = e.from.toLowerCase(), to = e.to.toLowerCase(), held = shares.get(from)
      if (from === to || e.shares === 0n || held === undefined) continue
      if (e.shares > held) throw new Error('inconsistent share transfer history')
      const moved = unclaimed.get(from)! * e.shares / held
      add(shares, from, -e.shares)
      add(unclaimed, from, -moved)
      add(shares, to, e.shares)
      add(unclaimed, to, moved)
    }
  }
  const remaining = unclaimed.get(me)!
  const withdrawn = sumOf(i.withdrawals.filter((w) => w.owner.toLowerCase() === me).map((w) => w.assets))
  const atLeast0 = (x: bigint) => (x > 0n ? x : 0n)
  return {
    claimable: minOf(atLeast0(remaining), i.onChainMaxWithdraw, i.currentLiquidAssets),
    cumulativeEntitlement: atLeast0(remaining + withdrawn), withdrawn, initialLiquidAssets, initialTotalShares, initialUserShares,
  }
}

/** `eth_getLogs` over [fromBlock, toBlock], bisecting the range when the RPC refuses it (range caps). Results in block order. */
async function logsInRange(pub: PublicClient, q: { address: Address; event?: any; events?: any[]; args?: Record<string, unknown>; fromBlock: bigint; toBlock: bigint }): Promise<any[]> {
  if (q.toBlock < q.fromBlock) return []
  try {
    return await pub.getLogs({ ...q, strict: true } as any)
  } catch (e) {
    if (q.toBlock - q.fromBlock < 50n) throw new Error(`eth_getLogs keeps failing at block ${q.fromBlock}: ${e instanceof BaseError ? e.shortMessage : e}. Use an RPC that serves logs`)
    const mid = q.fromBlock + (q.toBlock - q.fromBlock) / 2n
    return [...await logsInRange(pub, { ...q, toBlock: mid }), ...await logsInRange(pub, { ...q, fromBlock: mid + 1n })]
  }
}
const eventAbi = (abi: readonly any[], name: string) => abi.find((x) => x.type === 'event' && x.name === name)

async function loanCreatedLog(pub: PublicClient, loanId: bigint, fromBlock: bigint, toBlock: bigint): Promise<any> {
  const logs = await logsInRange(pub, { address: PWN.loan, event: eventAbi(loanAbi, 'LOANCreated'), args: { loanId }, fromBlock, toBlock })
  if (!logs.length) throw new Error(`no LOANCreated event for loan ${loanId} in blocks ${fromBlock} to ${toBlock}`)
  return logs[0]
}

/** The block of a v1.5 loan's `LOANCreated` event, searched from the v1.5 deployment block. */
export async function loanCreatedBlock(pub: PublicClient, loanId: bigint, o: { chainId?: number; toBlock?: bigint } = {}): Promise<bigint> {
  const chainId = o.chainId ?? (await pub.getChainId())
  return (await loanCreatedLog(pub, loanId, DEPLOYMENT_BLOCK[chainId] ?? 0n, o.toBlock ?? (await pub.getBlockNumber({ cacheTime: 0 })))).blockNumber
}

/** The vault's withdrawals and share transfers between wallets. Once the loan is created shares are burned only by withdrawals and never minted. */
function shareHistory(logs: any[]): { withdrawals: LenderClaimWithdrawal[]; transfers: LenderClaimTransfer[] } {
  const at = (l: any) => ({ blockNumber: l.blockNumber as bigint, logIndex: l.logIndex as number })
  const withdrawals: LenderClaimWithdrawal[] = logs.filter((l) => l.eventName === 'Withdraw').map((l) => ({ ...at(l), assets: l.args.assets, shares: l.args.shares, owner: l.args.owner }))
  const moves: LenderClaimTransfer[] = logs.filter((l) => l.eventName === 'Transfer' && l.args.value > 0n).map((l) => ({ ...at(l), from: l.args.from, to: l.args.to, shares: l.args.value }))
  if (moves.some((m) => m.from === zeroAddress)) throw new Error('vault shares were minted after the loan was created')
  const burned = new Map<string, bigint>()
  const count = (owner: string, shares: bigint) => burned.set(owner.toLowerCase(), (burned.get(owner.toLowerCase()) ?? 0n) + shares)
  for (const m of moves) if (m.to === zeroAddress) count(m.from, m.shares)
  for (const w of withdrawals) count(w.owner, -w.shares)
  if ([...burned.values()].some((x) => x !== 0n)) throw new Error("the vault's Withdraw events and share burns do not match: the RPC's logs are incomplete")
  return { withdrawals, transfers: moves.filter((m) => m.to !== zeroAddress) }
}

/**
 * Reads what `owner` may take out of a crowdsource vault, at one block. RUNNING: their fair share (see `calculateLenderClaim`),
 * from the vault's Withdraw and share Transfer events and the loan's LOANRepaid events since the loan was created; it needs an
 * RPC that serves logs, and throws when they do not match the loan's state. Pass `loanCreatedBlock`, exactly the block of the
 * loan's LOANCreated event, to skip searching for it. POOLING: no cap, `claimable` is `maxWithdraw`. ENDING: the vault pays by
 * shares, so `claimable` is their value (before any collateral), up to the vault's cash.
 */
export async function lenderClaim(pub: PublicClient, vault: Address, owner: Address, o: { chainId?: number; loanCreatedBlock?: bigint; blockNumber?: bigint } = {}): Promise<LenderClaim> {
  const blockNumber = o.blockNumber ?? (await pub.getBlockNumber({ cacheTime: 0 }))
  const read = (functionName: string, args: unknown[] = []): Promise<any> => pub.readContract({ address: vault, abi: crowdsourceVaultAbi, functionName: functionName as any, args: args as any, blockNumber })
  const [loanId, loanContract, asset, shares, totalShares, maxWithdraw] = await Promise.all([
    read('loanId'), read('loanContract'), read('asset'), read('balanceOf', [owner]), read('totalSupply'), read('maxWithdraw', [owner])])
  const base = { vault: getAddress(vault), owner: getAddress(owner), loanId, blockNumber, shares, maxWithdraw }
  if (loanId === 0n) return { ...base, stage: 'POOLING', liquidAssets: 0n, claimable: maxWithdraw }
  if (!isAddressEqual(loanContract, PWN.loan)) throw new Error(`vault ${vault} lends through ${loanContract}, not PWNLoan v1.5`)
  const [status, liquidAssets] = await Promise.all([
    pub.readContract({ address: PWN.loan, abi: loanAbi, functionName: 'getLOANStatus', args: [loanId], blockNumber }),
    pub.readContract({ address: asset, abi: erc20Abi, functionName: 'balanceOf', args: [vault], blockNumber }),
  ])
  if (Number(status) !== LoanStatus.RUNNING) return { ...base, stage: 'ENDING', liquidAssets, claimable: minOf(await read('convertToAssets', [shares]), liquidAssets) }

  const created = o.loanCreatedBlock === undefined
    ? await loanCreatedLog(pub, loanId, DEPLOYMENT_BLOCK[o.chainId ?? (await pub.getChainId())] ?? 0n, blockNumber)
    : await loanCreatedLog(pub, loanId, o.loanCreatedBlock, o.loanCreatedBlock)
  const fromBlock: bigint = created.blockNumber
  const timeOf = async (block: bigint) => Number((await pub.getBlock({ blockNumber: block })).timestamp)
  const [loan, [apr], startTimestamp, vaultLogs, repayLogs] = await Promise.all([
    pub.readContract({ address: PWN.loan, abi: loanAbi, functionName: 'getLOAN', args: [loanId], blockNumber }),
    pub.readContract({ address: created.args.product, abi: installmentsAbi, functionName: 'loanData', args: [PWN.loan, loanId], blockNumber }),
    timeOf(fromBlock),
    logsInRange(pub, { address: vault, events: [eventAbi(crowdsourceVaultAbi, 'Withdraw'), eventAbi(crowdsourceVaultAbi, 'Transfer')], fromBlock, toBlock: blockNumber }),
    logsInRange(pub, { address: PWN.loan, event: eventAbi(loanAbi, 'LOANRepaid'), args: { loanId }, fromBlock, toBlock: blockNumber }),
  ])
  // The acceptance itself moves no shares, so a deposit or withdrawal earlier in its block belongs to POOLING.
  const { withdrawals, transfers } = shareHistory(vaultLogs.filter((l) => l.blockNumber > fromBlock || l.logIndex > created.logIndex))
  const repayments: LenderClaimRepayment[] = await Promise.all(repayLogs.map(async (l) => ({
    amount: l.args.repaymentAmount, newPrincipal: l.args.newPrincipal, timestamp: await timeOf(l.blockNumber), blockNumber: l.blockNumber, logIndex: l.logIndex })))
  // Every repayment updates the loan, so the last one has to match it.
  const start = { principal: created.args.terms.principal as bigint, apr: BigInt(apr), startTimestamp }
  const last = repayments.at(-1) ?? { newPrincipal: start.principal, timestamp: startTimestamp }
  if (loan.principal !== last.newPrincipal || Number(loan.lastUpdateTimestamp) !== last.timestamp) throw new Error("the loan's repayment events are incomplete: use another RPC")
  const held = await Promise.all(lenderShareSources(owner, transfers).map(async (w) => [w.toLowerCase(), await read('balanceOf', [w]) as bigint] as const))
  const calc = calculateLenderClaim({
    currentLiquidAssets: liquidAssets, currentTotalShares: totalShares, currentShares: new Map([[owner.toLowerCase(), shares as bigint], ...held]),
    loan: start, onChainMaxWithdraw: maxWithdraw, owner, repayments, transfers, withdrawals,
  })
  return { ...base, ...calc, stage: 'RUNNING', loanCreatedBlock: fromBlock, liquidAssets }
}

/** Plain-language state of a crowdsource vault for a depositor or a borrower. */
export async function describeVault(pub: PublicClient, v: VaultInfo): Promise<string> {
  const t = await tokenInfo(pub, v.asset)
  const A = (x: bigint) => formatTokenAmount(x, t)
  const lines = [
    `Crowdsource vault ${v.name} (${v.symbol}) at ${v.vault}: depositors pool ${t.symbol} to fund ONE PWN v1.5 Installments loan.`,
    v.genuine ? 'It lends through PWNLoan v1.5 and the deployed Installments product.' : `WARNING: its loanContract ${v.loanContract} or product ${v.product} is not the deployed PWN v1.5 one: do not trust it.`,
  ]
  if (v.stage === 'POOLING') lines.push(`Stage POOLING: ${A(v.totalAssets)} deposited (idle funds earn Aave interest). Anyone can deposit and withdraw until a borrower accepts the vault's offer.`)
  if (v.stage === 'RUNNING') lines.push(`Stage RUNNING: it funded loan #${v.loanId}. No new deposits. Repayments flow straight into the vault. The contract lets depositors withdraw its idle cash first come, first served, but each may take only their FAIR SHARE: their part of the cash left at acceptance and of every repayment, by what they still have in the loan, minus what they already withdrew. Total assets ${A(v.totalAssets)}.`)
  if (v.stage === 'ENDING') lines.push(`Loan #${v.loanId} ended (status ${STATUS_NAME[v.loanStatus ?? 0]}). Depositors redeem shares (withdraw is disabled once the vault notices); after a default, redeem also pays the collateral pro rata and the first redeem liquidates the loan.`)
  if (v.holder) {
    const h = v.holder
    if (v.stage === 'RUNNING') {
      lines.push(`${h.address}: ${h.shares} shares worth ${A(h.assets)}.`)
      lines.push(h.fairShare
        ? `You can withdraw ${A(h.fairShare.claimable)} now (your fair share); the contract would allow ${A(h.maxWithdraw)}. Never withdraw more than the fair share: the rest belongs to the other lenders. Taking it would not change anyone's interest rate, but it would leave them without cash until the next repayments and with more of the default risk.`
        : `Your fair share could not be read (${h.fairShareError}): withdraw nothing until it can be (an RPC that serves logs, or the loan's LOANCreated block).`)
    } else {
      lines.push(`${h.address}: ${h.shares} shares worth ${A(h.assets)}; can withdraw ${A(h.maxWithdraw)} or redeem ${h.maxRedeem} shares now.${h.collateralOnRedeem ? ` Redeeming all also pays ${h.collateralOnRedeem} base units of collateral.` : ''}`)
    }
  }
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/*  Plain-language descriptions (show these to the human)              */
/* ------------------------------------------------------------------ */

export type TokenInfo = { symbol: string; decimals: number }

/** Symbol and decimals of an ERC-20. Falls back to a shortened address if `symbol()` is missing. */
export async function tokenInfo(pub: PublicClient, token: Address): Promise<TokenInfo> {
  let symbol = `${token.slice(0, 6)}…${token.slice(-4)}`
  try {
    symbol = await pub.readContract({ address: token, abi: symbolAbi, functionName: 'symbol' })
  } catch {
    try {
      const b = await pub.readContract({ address: token, abi: symbolBytes32Abi, functionName: 'symbol' })
      symbol = hexToString(b, { size: 32 }).replace(/\0+$/, '') || symbol
    } catch { /* keep the address */ }
  }
  const decimals = await tokenDecimals(pub, token).catch(() => 18)
  return { symbol, decimals }
}

/** 1512328767n, USDC -> "1,512.328767 USDC" (exact, never rounded). */
export function formatTokenAmount(amount: bigint, t: TokenInfo): string {
  const [int, frac] = formatUnits(amount, t.decimals).split('.')
  return `${int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${frac ? '.' + frac : ''} ${t.symbol}`
}
/** 2592000 -> "30 days"; 93600 -> "1 day 2 hours". */
export function formatSeconds(seconds: number | bigint): string {
  let s = Number(seconds)
  const parts: string[] = []
  for (const [n, unit] of [[86400, 'day'], [3600, 'hour'], [60, 'minute']] as const) {
    const q = Math.floor(s / n)
    s -= q * n
    if (q) parts.push(`${q} ${unit}${q === 1 ? '' : 's'}`)
  }
  return parts.join(' ') || `${s} seconds`
}
export const fmtTime = (t: number) => new Date(t * 1000).toISOString().replace('T', ' ').replace(/:\d\d\.\d{3}Z$/, ' UTC')
const DENOMINATION_NAME: Record<string, string> = Object.fromEntries(Object.entries(DENOMINATION).map(([k, v]) => [v.toLowerCase(), k]))

function feedPathText(p: InstallmentsProposal, credit: TokenInfo, coll: TokenInfo): string {
  const names = [credit.symbol, ...p.feedIntermediaryDenominations.map((d) => DENOMINATION_NAME[d.toLowerCase()] ?? d), coll.symbol]
  return names.slice(1).map((n, i) => `${names[i]}→${n}${p.feedInvertFlags[i] ? ' (inverted feed)' : ''}`).join(', ')
}

function scheduleText(p: InstallmentsProposal): string[] {
  const d = Number(p.duration), pp = Number(p.postponement)
  const lines = [
    `Default date: ${formatSeconds(d)} after acceptance. Interest: ${aprToPercent(p.interestAPR)}% APR on the outstanding principal, growing in steps of 0.01% of the principal.`,
    `Installments: the most debt the loan may carry (its debt limit) starts at ${(d / (d - pp)).toFixed(4)}× the principal, falls linearly, reaches the principal after ${formatSeconds(pp)} and 0 on the default date.`,
    `The loan DEFAULTS the moment its debt (principal + unpaid interest) exceeds that limit, so the borrower must pay the interest before ${formatSeconds(pp)} and then repay principal at least linearly (about ${(100 / ((d - pp) / 86400)).toFixed(2)}% of the principal per day), not only at the end.`,
    'On default the LOAN holder can liquidate: they take ALL the collateral, whatever the debt, and nothing is returned to the borrower.',
  ]
  return lines
}

/**
 * Plain-language description of a proposal, for the human to confirm BEFORE it is published or signed:
 * roles, tokens, LTV and price path, interest, the installments schedule, validity, single or multi-use, who may accept, the fee.
 * Pass `quoteCreditAmount` to include the collateral that amount would take at current prices.
 */
export async function describeProposal(pub: PublicClient, chainId: number, p: InstallmentsProposal, o: { proposer?: Address; quoteCreditAmount?: bigint } = {}): Promise<string> {
  const [credit, coll, feeBps] = await Promise.all([
    tokenInfo(pub, p.creditAddress), tokenInfo(pub, p.collateralAddress),
    pub.readContract({ address: PWN.config, abi: configAbi, functionName: 'fee' }).then(Number),
  ])
  const C = (x: bigint) => formatTokenAmount(x, credit)
  const who = o.proposer ? ` by ${o.proposer}` : ''
  const lines = [
    `${p.isProposerLender ? 'Offer' : 'Request'} (PWN v1.5 Installments)${who}: the proposer ${p.isProposerLender ? 'lends' : 'borrows'} ${credit.symbol} against ${coll.symbol} collateral.`,
    `Amount: the acceptor picks it, at least ${C(p.minCreditAmount)}${p.availableCreditLimit > 0n ? `, up to ${C(p.availableCreditLimit)} in total across acceptances` : ''}.`,
    `Collateral: ${coll.symbol} worth the principal ÷ ${ltvToPercent(p.loanToValue)}% LTV, priced by Chainlink when it is accepted (${feedPathText(p, credit, coll)}).`,
  ]
  if (o.quoteCreditAmount) {
    try {
      const q = await quoteCollateral(pub, chainId, p, o.quoteCreditAmount)
      lines.push(`At current prices, ${C(o.quoteCreditAmount)} takes ${formatTokenAmount(q, coll)}.`)
    } catch (e) {
      lines.push(`WARNING: the collateral quote failed now (${revertName(e)}); acceptances would revert until the price path works.`)
    }
  }
  lines.push(...scheduleText(p))
  lines.push(`Valid until ${fmtTime(Number(p.expiration))}.`)
  lines.push(p.availableCreditLimit > 0n ? `Multi-use: can be accepted repeatedly up to ${C(p.availableCreditLimit)} of principal in total.` : 'Single use: the first acceptance uses it up.')
  lines.push(isAddressEqual(p.allowedAcceptor, zeroAddress) ? 'Anyone may accept.' : `Only ${p.allowedAcceptor} may accept.`)
  if (p.proposerSpecHash !== zeroHash) lines.push(`Proposer spec hash ${p.proposerSpecHash}: acceptors need the proposer's exact hooks to accept.`)
  lines.push(`Protocol fee now: ${feeBps / 100}%, deducted from what the borrower receives.`)
  lines.push(p.isProposerLender
    ? `Until it is used up, withdrawn or revoked, anyone who meets the terms can take it: the lender's ${credit.symbol} balance and approval to PWNLoan are what they draw on.`
    : `Until it is used up, withdrawn or revoked, any lender can accept it: the borrower's ${coll.symbol} approval to PWNLoan is what they draw on, and it caps the collateral taken.`)
  return lines.join('\n')
}

function describeCheck(a: AcceptInput, c: Omit<ProposalCheck, 'description'>, credit: TokenInfo, coll: TokenInfo, p: InstallmentsProposal): string {
  const s = c.summary
  const C = (x: bigint) => formatTokenAmount(x, credit)
  const kind = p.isProposerLender ? 'offer' : 'request'
  const role = isAddressEqual(a.acceptor, s.lender) ? 'lender' : 'borrower'
  const lines = [
    c.problems.length
      ? `DO NOT ACCEPT: Installments ${kind} ${s.proposalHash} has problems (below).`
      : c.approvalsNeeded.length
        ? `Approve first, then accept: Installments ${kind} ${s.proposalHash} passed every check except your own approval${c.approvalsNeeded.length > 1 ? 's' : ''}: ${c.approvalsNeeded.map((x) => x.text).join('; ')}. That approval is part of accepting; send it, then run the check again.`
        : `Ready to accept: Installments ${kind} ${s.proposalHash}.`,
    `You (${a.acceptor}) would be the ${role}. Lender: ${s.lender}. Borrower: ${s.borrower}.`,
    `The lender pays ${C(s.credit.amount)}; the borrower receives ${C(s.borrowerReceives)} after the ${s.feeBps / 100}% protocol fee (${C(s.fee)}) and owes the full ${C(s.credit.amount)}.`,
    `Collateral locked in PWNLoan: ${formatTokenAmount(s.collateral.amount, coll)} at current prices (${s.ltvPercent}% LTV); the price is read again when the transaction lands.`,
    `Interest: ${s.aprPercent}% APR on the outstanding principal.`,
    `Schedule if accepted now: the debt limit starts at ${C(s.debtLimitAtStart)}, is ${C(s.credit.amount)} at ${fmtTime(s.postponementEnd)} and 0 at ${fmtTime(s.defaultTimestamp)}.`,
    `Without any repayment the loan defaults after ${fmtTime(s.safeUntilWithoutRepayment)}. The borrower must keep the debt under the falling limit by repaying in installments.`,
    'On default the LOAN holder can liquidate and takes ALL the collateral; nothing is returned to the borrower.',
  ]
  if (c.problems.length) lines.push('Problems:', ...c.problems.map((x) => `- ${x}`))
  if (c.warnings.length) lines.push('Warnings:', ...c.warnings.map((x) => `- ${x}`))
  return lines.join('\n')
}

/** Plain-language state of a loan: status, who holds it, the debt, and for Installments the deadline and the repayment that keeps it safe. */
export async function describeLoan(pub: PublicClient, info: LoanInfo, o: { safeFor?: number } = {}): Promise<string> {
  if (!info.isV1_5) return `LOAN #${info.loanId} belongs to ${info.loanContract}, not PWNLoan v1.5 ${PWN.loan}: use the skill for that version.`
  if (info.status === LoanStatus.DEAD) return `Loan #${info.loanId} does not exist or is settled (status DEAD): nothing to repay or claim.`
  const [credit, coll] = await Promise.all([tokenInfo(pub, info.credit), tokenInfo(pub, info.collateral.address)])
  const C = (x: bigint) => formatTokenAmount(x, credit)
  const lines = [
    `Loan #${info.loanId}: ${info.statusName}. Borrower ${info.borrower}; LOAN holder ${info.owner ?? '(burned)'}.`,
    `Collateral: ${formatTokenAmount(info.collateral.amount, coll)}. Principal left: ${C(info.principal)}. Debt now: ${C(info.debt)}.`,
  ]
  if (info.unclaimedRepayment > 0n) lines.push(`Repayments waiting in PWNLoan for the LOAN holder to claim: ${C(info.unclaimedRepayment)}.`)
  if (info.lenderRepaymentHook) lines.push(`Repayments go to the lender's repayment hook ${info.lenderRepaymentHook}.`)
  const s = info.installments
  if (s && info.status === LoanStatus.RUNNING) {
    const now = info.blockTimestamp
    lines.push(`Debt limit now: ${C(s.debtLimitNow)}, falling to 0 at ${fmtTime(s.defaultTimestamp)}.`)
    lines.push(`Without a repayment it defaults after ${fmtTime(s.safeUntil)} (in ${formatSeconds(Math.max(s.safeUntil - now, 0))}).`)
    const horizon = Math.min(now + (o.safeFor ?? 7 * 86400), s.defaultTimestamp)
    const x = minimumRepayment(s, now, horizon, REPAY_LANDING_WINDOW)
    lines.push(horizon >= s.defaultTimestamp || x >= debtAt(s, now)
      ? `To stay safe until ${fmtTime(horizon)}: repay the full debt, ${C(info.debt)} now (use repay(id, 0) and approve a little more, interest grows).`
      : x === 0n
        ? `Nothing needs to be repaid to stay safe until ${fmtTime(horizon)}.`
        : `To stay safe until ${fmtTime(horizon)}: repay at least ${C(x)}, in a transaction that lands within ${formatSeconds(REPAY_LANDING_WINDOW)}.`)
  }
  if (info.status === LoanStatus.DEFAULTED) lines.push('DEFAULTED: the LOAN holder can liquidate now and take all the collateral. The borrower can no longer repay.')
  if (info.status === LoanStatus.REPAID) lines.push('Fully repaid: the LOAN holder should call claimRepayment.')
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/*  JSON (bigints as decimal strings)                                  */
/* ------------------------------------------------------------------ */

/** JSON.stringify replacer that writes bigints as decimal strings. */
export const bigintReplacer = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)

/** Parse a proposal from JSON (numbers or decimal strings) into the types the helpers expect. */
export function proposalFromJson(json: Record<string, unknown>): InstallmentsProposal {
  const out: Record<string, unknown> = {}
  for (const { name, type } of fields(STRUCT)) {
    const v = json[name]
    if (v === undefined) throw new Error(`Installments proposal JSON is missing ${name}`)
    if (type === 'uint256') out[name] = BigInt(v as string)
    else if (type === 'bool') out[name] = v === true || v === 'true'
    else if (type === 'bool[]') out[name] = (v as unknown[]).map((x) => x === true || x === 'true')
    else if (type === 'address') out[name] = getAddress(v as string)
    else if (type === 'address[]') out[name] = (v as string[]).map((x) => getAddress(x))
    else out[name] = v
  }
  return out as InstallmentsProposal
}
