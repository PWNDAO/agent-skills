// PWN protocol v1.3 helpers for viem (TypeScript, no other dependencies).
// Self-contained: copy into a project that has `viem@2` installed.
// Every helper mirrors the Solidity in PWNDAO/pwn_protocol at tag v1.3.1 (VERSION "1.3"); on mainnet the Elastic
// Chainlink proposal comes from the earlier tag v1.3 (see MAX_INTERMEDIARY_DENOMINATIONS).
import {
  type Address,
  type Hex,
  type PublicClient,
  BaseError,
  ContractFunctionRevertedError,
  compactSignatureToSignature,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  formatUnits,
  getAddress,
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

// Same address on every chain in V1_3_CHAINS (see assets/deployments.json).
export const PWN = {
  hub: '0x37807A2F031b3B44081F4b21500E5D70EbaDAdd5',
  config: '0xd52a2898d61636bB3eEF0d145f05352FF543bdCC',
  loanToken: '0x4440C069272cC34b80C7B11bEE657D0349Ba9C23',
  revokedNonce: '0x972204fF33348ee6889B2d0A3967dB67d7b08e4c',
  utilizedCredit: '0x8E6F44DEa3c11d69C63655BDEcbA25Fa986BCE9D',
  categoryRegistry: '0xbB2168d5546A94AE2DA9254e63D88F7f137B2534',
  simpleLoan: '0x719A69d0dc67bd3Aa7648D4694081B3c87952797',
  simpleProposal: '0xe624E7D33baC728bE2bdB606Da0018B6E05A84D9',
  listProposal: '0x7160Ec33788Df9AFb8AAEe777e7Ae21151B51eDd',
  elasticProposal: '0xeC6390D4B22FFfD22E5C5FDB56DaF653C3Cd0626',
  dutchAuctionProposal: '0x1b1394F436cAeaE139131E9bca6f5d5A2A7e1369',
} as const satisfies Record<string, Address>

// Chains where the shared loan and proposal addresses above are deployed (from assets/deployments.json).
// Cronos 25 is outside the README's chain list: verify on-chain before using it.
// Unichain Sepolia 1301 has no loan or proposal contracts.
export const V1_3_CHAINS: readonly number[] = [1, 10, 25, 56, 100, 130, 137, 146, 480, 8453, 42161, 42220, 57073, 59144, 11155111]

// Elastic Chainlink proposal has per-chain constructor args, so per-chain addresses.
// Chains missing here (Cronos 25, Unichain 130, World Chain 480, Ink 57073) have no deployment.
export const ELASTIC_CHAINLINK_PROPOSAL: Record<number, Address> = {
  1: '0xBA58E16BE93dAdcBB74a194bDfD9E5933b24016B',
  10: '0xC267A16836D475561b37e7166ABeB92d876C8A3c',
  56: '0x79E1D066131C93610475C9AAEe3De861A8Cd2B71',
  100: '0x1719591db6AD58643aD4804eF8C2f2E51768C30E',
  137: '0x5A8164910e995781C154fb092653752cE6BCDCA7',
  146: '0xc2bCAFB3bf06FCeb54ae1f3902d6EEe020a4478B',
  8453: '0xB6E4B8Ba8E26ac8d4979a8227DAda26bD3Ac9A10',
  42161: '0xc566994F7c9D65C58a8f0C16F91b00Da6aE32BB6',
  42220: '0x53fb85416cAeEE7f4d142F88685e2094f6E9E985',
  59144: '0x8E9955B34606f601491c14d5cc8247F5E0477ff1',
  11155111: '0xC46170F43b97faE1A8B507d6fdDaFfBb7527D61B',
}

// MAX_INTERMEDIARY_DENOMINATIONS of each deployed Elastic Chainlink proposal, read on-chain 2026-12-10. Mainnet runs the
// v1.3 tag (2); the other chains run the v1.3.1 tag, which raised it to 4 (commit fd09886).
export const MAX_INTERMEDIARY_DENOMINATIONS: Record<number, number> = {
  1: 2, 10: 4, 56: 4, 100: 4, 137: 4, 146: 4, 8453: 4, 42161: 4, 42220: 4, 59144: 4, 11155111: 4,
}

// Chainlink denomination pseudo-addresses used in `feedIntermediaryDenominations`.
export const DENOMINATION = {
  ETH: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE',
  BTC: '0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB',
  USD: '0x0000000000000000000000000000000000000348',
} as const satisfies Record<string, Address>

export const Category = { ERC20: 0, ERC721: 1, ERC1155: 2, CryptoKitties: 3 } as const

/** Units MultiToken moves for ERC-1155 collateral: `amount`, or 1 when `amount` is 0 (the token is used as an NFT). */
export const erc1155TransferAmount = (amount: bigint): bigint => (amount === 0n ? 1n : amount)

/* ------------------------------------------------------------------ */
/*  Proposal structs (field order == Solidity == EIP-712 type)         */
/* ------------------------------------------------------------------ */

type Base = {
  collateralCategory: number
  collateralAddress: Address
  checkCollateralStateFingerprint: boolean
  collateralStateFingerprint: Hex
  creditAddress: Address
  availableCreditLimit: bigint
  utilizedCreditId: Hex
  fixedInterestAmount: bigint
  accruingInterestAPR: number // 2 decimals: 1000 = 10.00 %
  durationOrDate: number // seconds if <= 1e9, else unix timestamp of loan end
  allowedAcceptor: Address
  proposer: Address
  proposerSpecHash: Hex
  isOffer: boolean
  refinancingLoanId: bigint
  nonceSpace: bigint
  nonce: bigint
  loanContract: Address
}
export type SimpleProposal = Base & { collateralId: bigint; collateralAmount: bigint; creditAmount: bigint; expiration: number }
export type ListProposal = Base & { collateralIdsWhitelistMerkleRoot: Hex; collateralAmount: bigint; creditAmount: bigint; expiration: number }
export type ElasticProposal = Base & { collateralId: bigint; creditPerCollateralUnit: bigint; minCreditAmount: bigint; expiration: number }
export type ElasticChainlinkProposal = Base & {
  collateralId: bigint
  feedIntermediaryDenominations: Address[]
  feedInvertFlags: boolean[]
  loanToValue: bigint // 4 decimals: 7500 = 75 %
  minCreditAmount: bigint
  expiration: number
}
export type DutchAuctionProposal = Base & {
  collateralId: bigint
  collateralAmount: bigint
  minCreditAmount: bigint
  maxCreditAmount: bigint
  auctionStart: number
  auctionDuration: number
}

const HEAD = 'uint8 collateralCategory,address collateralAddress'
const FP = 'bool checkCollateralStateFingerprint,bytes32 collateralStateFingerprint,address creditAddress'
const LIMIT = 'uint256 availableCreditLimit,bytes32 utilizedCreditId,uint256 fixedInterestAmount,uint24 accruingInterestAPR,uint32 durationOrDate'
const TAIL = 'address allowedAcceptor,address proposer,bytes32 proposerSpecHash,bool isOffer,uint256 refinancingLoanId,uint256 nonceSpace,uint256 nonce,address loanContract'

// Solidity struct bodies, used for EIP-712 types and ABI encoding.
const STRUCT = {
  simple: `${HEAD},uint256 collateralId,uint256 collateralAmount,${FP},uint256 creditAmount,${LIMIT},uint40 expiration,${TAIL}`,
  list: `${HEAD},bytes32 collateralIdsWhitelistMerkleRoot,uint256 collateralAmount,${FP},uint256 creditAmount,${LIMIT},uint40 expiration,${TAIL}`,
  elastic: `${HEAD},uint256 collateralId,${FP},uint256 creditPerCollateralUnit,uint256 minCreditAmount,${LIMIT},uint40 expiration,${TAIL}`,
  elasticChainlink: `${HEAD},uint256 collateralId,${FP},address[] feedIntermediaryDenominations,bool[] feedInvertFlags,uint256 loanToValue,uint256 minCreditAmount,${LIMIT},uint40 expiration,${TAIL}`,
  dutchAuction: `${HEAD},uint256 collateralId,uint256 collateralAmount,${FP},uint256 minCreditAmount,uint256 maxCreditAmount,${LIMIT},uint40 auctionStart,uint40 auctionDuration,${TAIL}`,
} as const

// Acceptor-supplied values appended to proposalData (Simple has none).
const VALUES = {
  list: 'uint256 collateralId,bytes32[] merkleInclusionProof',
  elastic: 'uint256 creditAmount',
  elasticChainlink: 'uint256 creditAmount',
  dutchAuction: 'uint256 intendedCreditAmount,uint256 slippage',
} as const

export type ProposalKind = keyof typeof STRUCT

/** CLI and JSON spellings of each kind: `elastic-chainlink` and `dutch-auction` as well as the camelCase names. */
export const KIND_NAMES: Record<string, ProposalKind> = {
  simple: 'simple', list: 'list', elastic: 'elastic',
  'elastic-chainlink': 'elasticChainlink', elasticChainlink: 'elasticChainlink',
  'dutch-auction': 'dutchAuction', dutchAuction: 'dutchAuction',
}
/** `'dutch-auction'` or `'dutchAuction'` -> `'dutchAuction'`; throws on an unknown name. */
export function kindFromName(name: string): ProposalKind {
  if (!Object.hasOwn(KIND_NAMES, name)) throw new Error(`unknown proposal kind ${name}; use simple, list, elastic, elastic-chainlink or dutch-auction`)
  return KIND_NAMES[name]
}

// EIP-712 domain name/version per proposal contract (version != loan VERSION for some!).
export const DOMAIN: Record<ProposalKind, { name: string; version: string }> = {
  simple: { name: 'PWNSimpleLoanSimpleProposal', version: '1.3' },
  list: { name: 'PWNSimpleLoanListProposal', version: '1.3' },
  elastic: { name: 'PWNSimpleLoanElasticProposal', version: '1.1' },
  elasticChainlink: { name: 'PWNSimpleLoanElasticChainlinkProposal', version: '1.0' },
  dutchAuction: { name: 'PWNSimpleLoanDutchAuctionProposal', version: '1.1' },
}

export function proposalContract(kind: ProposalKind, chainId: number): Address {
  if (!V1_3_CHAINS.includes(chainId)) throw new Error(`PWN v1.3 loan and proposal contracts are not deployed on chain ${chainId}`)
  switch (kind) {
    case 'simple': return PWN.simpleProposal
    case 'list': return PWN.listProposal
    case 'elastic': return PWN.elasticProposal
    case 'dutchAuction': return PWN.dutchAuctionProposal
    case 'elasticChainlink': {
      const a = ELASTIC_CHAINLINK_PROPOSAL[chainId]
      if (!a) throw new Error(`Elastic Chainlink proposal not deployed on chain ${chainId}`)
      return a
    }
  }
}

function fields(body: string) {
  return body.split(',').map((f) => {
    const [type, name] = f.trim().split(' ')
    return { name, type }
  })
}

/** EIP-712 typed data for signing an off-chain proposal (works with any wallet's eth_signTypedData_v4). */
export function proposalTypedData(kind: ProposalKind, chainId: number, proposal: Record<string, unknown>) {
  return {
    domain: { ...DOMAIN[kind], chainId, verifyingContract: proposalContract(kind, chainId) },
    types: { Proposal: fields(STRUCT[kind]) },
    primaryType: 'Proposal' as const,
    message: proposal,
  }
}

/** Proposal hash == `getProposalHash(proposal)` on the proposal contract == the EIP-712 digest that is signed. */
export function proposalHash(kind: ProposalKind, chainId: number, proposal: Record<string, unknown>): Hex {
  return hashTypedData(proposalTypedData(kind, chainId, proposal) as any)
}

/** `proposalData` for createLOAN: abi.encode(proposal) for simple, abi.encode(proposal, values) otherwise. */
export function encodeProposalData(kind: ProposalKind, proposal: Record<string, unknown>, values?: Record<string, unknown>): Hex {
  const p = parseAbiParameters(`(${STRUCT[kind]})`)
  if (kind === 'simple') return encodeAbiParameters(p, [proposal] as any)
  if (!values) throw new Error(`${kind} proposal needs acceptor values`)
  const v = parseAbiParameters(`(${STRUCT[kind]}),(${VALUES[kind as Exclude<ProposalKind, 'simple'>]})`)
  return encodeAbiParameters(v, [proposal, values] as any)
}

/** ABI for `makeProposal(Proposal)` (on-chain proposal) of a given proposal contract. */
export function proposalAbi(kind: ProposalKind) {
  return [...parseAbi([
    `struct Proposal { ${STRUCT[kind].replaceAll(',', '; ')}; }`,
    'function makeProposal(Proposal proposal) returns (bytes32 proposalHash)',
    'function getProposalHash(Proposal proposal) view returns (bytes32)',
    'function proposalsMade(bytes32) view returns (bool)',
    'function revokeNonce(uint256 nonceSpace, uint256 nonce)',
    'event ProposalMade(bytes32 indexed proposalHash, address indexed proposer, Proposal proposal)',
  ]), ...pwnErrorsAbi]
}

/** Every custom error in v1.3 (loan, proposals, nonce, credit, vault, Chainlink, MultiToken, signature checker). Merge into any ABI so viem decodes reverts. */
export const pwnErrorsAbi = parseAbi([
  'error AcceptorIsProposer(address addr)',
  'error AddressMissingHubTag(address addr, bytes32 tag)',
  'error AuctionDurationNotInFullMinutes(uint256 current)',
  'error AuctionNotInProgress(uint256 currentTimestamp, uint256 auctionStart)',
  'error AvailableCreditLimitExceeded(address owner, bytes32 id, uint256 utilized, uint256 limit)',
  'error CallerIsNotStatedProposer(address addr)',
  'error CallerMissingHubTag(bytes32 tag)',
  'error CallerNotAllowedAcceptor(address current, address allowed)',
  'error CallerNotLoanContract(address caller, address loanContract)',
  'error CallerNotLOANTokenHolder()',
  'error CallerNotVault()',
  'error ChainlinkFeedPriceTooOld(address feed, uint256 updatedAt)',
  'error ChainlinkFeedReturnedNegativePrice(address feed, int256 price, uint256 updatedAt)',
  'error ChainlinkInvalidInputLenghts()',
  'error CollateralIdNotWhitelisted(uint256 id)',
  'error DefaultDateInPast(uint32 defaultDate, uint32 current)',
  'error Expired(uint256 current, uint256 expiration)',
  'error GracePeriodNotOver(uint256 timeSinceUp, uint256 gracePeriod)',
  'error IncompleteTransfer()',
  'error InsufficientCreditAmount(uint256 current, uint256 limit)',
  'error InterestAPROutOfBounds(uint256 current, uint256 limit)',
  'error IntermediaryDenominationsOutOfBounds(uint256 current, uint256 limit)',
  'error InvalidAuctionDuration(uint256 current, uint256 limit)',
  'error InvalidCollateralStateFingerprint(bytes32 current, bytes32 proposed)',
  'error InvalidComputerContract(address computer, address asset)',
  'error InvalidCreditAmountRange(uint256 minCreditAmount, uint256 maxCreditAmount)',
  'error InvalidCreditAmount(uint256 auctionCreditAmount, uint256 intendedCreditAmount, uint256 slippage)',
  'error InvalidDuration(uint256 current, uint256 limit)',
  'error InvalidExtensionCaller()',
  'error InvalidExtensionDuration(uint256 duration, uint256 limit)',
  'error InvalidExtensionSigner(address allowed, address current)',
  'error InvalidFeeValue(uint256 fee, uint256 limit)',
  'error InvalidInputData()',
  'error InvalidLenderSpecHash(bytes32 current, bytes32 expected)',
  'error InvalidLoanContractCaller()',
  'error InvalidMultiTokenAsset(uint8 category, address addr, uint256 id, uint256 amount)',
  'error InvalidRefinancingLoanId(uint256 refinancingLoanId)',
  'error InvalidSignature(address signer, bytes32 digest)',
  'error InvalidSignatureLength(uint256 length)',
  'error InvalidSourceOfFunds(address sourceOfFunds)',
  'error L2SequencerDown()',
  'error LoanDefaulted(uint40 timestap)',
  'error LoanNotAutoclaimable()',
  'error LoanNotRepaid()',
  'error LoanNotRunning()',
  'error LoanRepaid()',
  'error LoanRunning()',
  'error MinCreditAmountNotSet()',
  'error MissingStateFingerprintComputer()',
  'error NonceAlreadyRevoked(address addr, uint256 nonceSpace, uint256 nonce)',
  'error NonceNotUsable(address addr, uint256 nonceSpace, uint256 nonce)',
  'error NonExistingLoan()',
  'error RefinanceBorrowerMismatch(address currentBorrower, address newBorrower)',
  'error RefinanceCollateralMismatch()',
  'error RefinanceCreditMismatch()',
  'error ReservedCategoryValue()',
  'error UnsupportedCategory(uint8 categoryValue)',
  'error UnsupportedTransferFunction()',
  'error VaultTransferSameSourceAndDestination(address addr)',
  'error ZeroCreditPerCollateralUnit()',
  'error ZeroFeeCollector()',
  'error ZeroLoanContract()',
])

/* ------------------------------------------------------------------ */
/*  Loan contract                                                      */
/* ------------------------------------------------------------------ */

export const simpleLoanAbi = [...parseAbi([
  'struct ProposalSpec { address proposalContract; bytes proposalData; bytes32[] proposalInclusionProof; bytes signature; }',
  'struct LenderSpec { address sourceOfFunds; }',
  'struct CallerSpec { uint256 refinancingLoanId; bool revokeNonce; uint256 nonce; }',
  'struct Asset { uint8 category; address assetAddress; uint256 id; uint256 amount; }',
  'struct Terms { address lender; address borrower; uint32 duration; Asset collateral; Asset credit; uint256 fixedInterestAmount; uint24 accruingInterestAPR; bytes32 lenderSpecHash; bytes32 borrowerSpecHash; }',
  'struct ExtensionProposal { uint256 loanId; address compensationAddress; uint256 compensationAmount; uint40 duration; uint40 expiration; address proposer; uint256 nonceSpace; uint256 nonce; }',
  'function createLOAN(ProposalSpec proposalSpec, LenderSpec lenderSpec, CallerSpec callerSpec, bytes extra) returns (uint256 loanId)',
  'function repayLOAN(uint256 loanId)',
  'function claimLOAN(uint256 loanId)',
  'function loanRepaymentAmount(uint256 loanId) view returns (uint256)',
  'function getLOAN(uint256 loanId) view returns (uint8 status, uint40 startTimestamp, uint40 defaultTimestamp, address borrower, address originalLender, address loanOwner, uint24 accruingInterestAPR, uint256 fixedInterestAmount, Asset credit, Asset collateral, address originalSourceOfFunds, uint256 repaymentAmount)',
  'function getLenderSpecHash(LenderSpec lenderSpec) pure returns (bytes32)',
  'function makeExtensionProposal(ExtensionProposal extension)',
  'function extendLOAN(ExtensionProposal extension, bytes signature)',
  'function getExtensionHash(ExtensionProposal extension) view returns (bytes32)',
  'function extensionProposalsMade(bytes32) view returns (bool)',
  'event LOANCreated(uint256 indexed loanId, bytes32 indexed proposalHash, address indexed proposalContract, uint256 refinancingLoanId, Terms terms, LenderSpec lenderSpec, bytes extra)',
  'event LOANPaidBack(uint256 indexed loanId)',
  'event LOANClaimed(uint256 indexed loanId, bool indexed defaulted)',
  'event LOANExtended(uint256 indexed loanId, uint40 originalDefaultTimestamp, uint40 extendedDefaultTimestamp)',
  'event ExtensionProposalMade(bytes32 indexed extensionHash, address indexed proposer, ExtensionProposal proposal)',
]), ...pwnErrorsAbi]

export const revokedNonceAbi = parseAbi([
  'function currentNonceSpace(address owner) view returns (uint256)',
  'function isNonceUsable(address owner, uint256 nonceSpace, uint256 nonce) view returns (bool)',
  'function isNonceRevoked(address owner, uint256 nonceSpace, uint256 nonce) view returns (bool)',
  'function revokeNonce(uint256 nonce)',
  'function revokeNonces(uint256[] nonces)',
  'function revokeNonce(uint256 nonceSpace, uint256 nonce)',
  'function revokeNonceSpace() returns (uint256)',
  'event NonceRevoked(address indexed owner, uint256 indexed nonceSpace, uint256 indexed nonce)',
  'event NonceSpaceRevoked(address indexed owner, uint256 indexed nonceSpace)',
])

export const utilizedCreditAbi = parseAbi([
  'function utilizedCredit(address owner, bytes32 id) view returns (uint256)',
])

export const configAbi = parseAbi([
  'function fee() view returns (uint16)',
  'function feeCollector() view returns (address)',
])

/** keccak256(abi.encode(LenderSpec)). An OFFER must carry this as proposerSpecHash, otherwise a borrower cannot accept it. */
export function lenderSpecHash(sourceOfFunds: Address): Hex {
  return keccak256(encodeAbiParameters(parseAbiParameters('(address)'), [[sourceOfFunds]]))
}

/** Extension proposal typed data (domain: PWNSimpleLoan / 1.3 / simpleLoan address). */
export function extensionTypedData(chainId: number, extension: Record<string, unknown>) {
  return {
    domain: { name: 'PWNSimpleLoan', version: '1.3', chainId, verifyingContract: PWN.simpleLoan },
    types: {
      ExtensionProposal: fields('uint256 loanId,address compensationAddress,uint256 compensationAmount,uint40 duration,uint40 expiration,address proposer,uint256 nonceSpace,uint256 nonce'),
    },
    primaryType: 'ExtensionProposal' as const,
    message: extension,
  }
}

/* ------------------------------------------------------------------ */
/*  Merkle helpers (OpenZeppelin MerkleProof: sorted-pair keccak)      */
/* ------------------------------------------------------------------ */

const hashPair = (a: Hex, b: Hex): Hex =>
  BigInt(a) < BigInt(b) ? keccak256(encodePacked(['bytes32', 'bytes32'], [a, b])) : keccak256(encodePacked(['bytes32', 'bytes32'], [b, a]))

/** Build a sorted-pair merkle tree over 32-byte leaves. Returns root and a proof getter. */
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

/** List proposal leaf: keccak256(abi.encodePacked(uint256 id)) — single hash, NOT OZ StandardMerkleTree's double hash. */
export const collateralIdLeaf = (id: bigint): Hex => keccak256(encodePacked(['uint256'], [id]))

/** Multiproposal: sign one root covering many proposal hashes (leaf = proposal hash itself). */
export function multiproposalTypedData(merkleRoot: Hex) {
  return {
    domain: { name: 'PWNMultiproposal' }, // name only: no version, chainId or verifyingContract
    types: { Multiproposal: [{ name: 'multiproposalMerkleRoot', type: 'bytes32' }] },
    primaryType: 'Multiproposal' as const,
    message: { multiproposalMerkleRoot: merkleRoot },
  }
}

/* ------------------------------------------------------------------ */
/*  Defaults                                                           */
/* ------------------------------------------------------------------ */

const randomBytes32 = (): Hex => toHex(crypto.getRandomValues(new Uint8Array(32)))
/** Random 256-bit nonce. Reuse one nonce across proposals to make them mutually exclusive (accepting one revokes all). */
export const randomNonce = (): bigint => BigInt(randomBytes32())

/** Fields every proposal needs; spread and override. */
export function baseDefaults(proposer: Address, nonceSpace: bigint) {
  return {
    checkCollateralStateFingerprint: false,
    collateralStateFingerprint: zeroHash,
    availableCreditLimit: 0n, // 0 = single use (nonce revoked on accept)
    utilizedCreditId: zeroHash,
    fixedInterestAmount: 0n,
    allowedAcceptor: zeroAddress,
    proposer,
    refinancingLoanId: 0n,
    nonceSpace,
    nonce: randomNonce(), // any unused uint256 in the current nonce space
    loanContract: PWN.simpleLoan,
  }
}

/* ------------------------------------------------------------------ */
/*  Units: human values <-> on-chain fields                            */
/* ------------------------------------------------------------------ */

export const MAX_ACCRUING_INTEREST_APR = 16_000_000 // 160 000 % with 2 decimals
export const MIN_LOAN_DURATION = 600 // seconds (PWNSimpleLoan.MIN_LOAN_DURATION)
export const CREDIT_PER_COLLATERAL_UNIT_DENOMINATOR = 10n ** 38n
const MINUTES_IN_YEAR = 525_600n
const APR_DENOMINATOR = 100n * MINUTES_IN_YEAR * 100n // PWNSimpleLoan.ACCRUING_INTEREST_APR_DENOMINATOR

/** Exact decimal string -> integer scaled by 10^decimals. Throws instead of rounding. */
export function parseDecimal(value: number | string, decimals: number, what = 'value'): bigint {
  const text = String(value).trim()
  if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`${what}: "${value}" is not a non-negative decimal number (pass large or tiny numbers as strings)`)
  const [int, frac = ''] = text.split('.')
  if (/[1-9]/.test(frac.slice(decimals))) throw new Error(`${what}: "${value}" has more than ${decimals} decimal places`)
  return BigInt(int + frac.slice(0, decimals).padEnd(decimals, '0'))
}

/** APR in percent -> `accruingInterestAPR` (2 decimals): aprFromPercent(12.5) === 1250. */
export function aprFromPercent(percent: number | string): number {
  const apr = parseDecimal(percent, 2, 'APR %')
  if (apr > BigInt(MAX_ACCRUING_INTEREST_APR)) throw new Error(`APR ${percent}% is above the contract maximum of 160000%`)
  return Number(apr)
}
export const aprToPercent = (apr: number): string => formatUnits(BigInt(apr), 2)

/** LTV in percent -> `loanToValue` (4 decimals of a ratio): ltvFromPercent(70) === 7000n. */
export function ltvFromPercent(percent: number | string): bigint {
  const ltv = parseDecimal(percent, 2, 'LTV %')
  if (ltv === 0n) throw new Error('LTV must be above 0')
  return ltv
}
export const ltvToPercent = (ltv: bigint): string => formatUnits(ltv, 2)

/** Token amount in whole units -> base units: parseAmount('1500.5', 6) === 1500500000n. */
export const parseAmount = (amount: number | string, decimals: number): bigint => parseDecimal(amount, decimals, 'amount')

/** Reads `decimals()` of an ERC-20. Never assume 18: USDC and USDT have 6, WBTC has 8. */
export async function tokenDecimals(pub: PublicClient, token: Address): Promise<number> {
  return Number(await pub.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }))
}

/**
 * Elastic price -> `creditPerCollateralUnit`.
 * `price` is how many whole credit tokens one whole collateral token is worth: '1500' USDC per WETH.
 */
export function creditPerCollateralUnit(price: number | string, creditDecimals: number, collateralDecimals: number): bigint {
  const v = parseDecimal(price, creditDecimals, 'price') * CREDIT_PER_COLLATERAL_UNIT_DENOMINATOR / 10n ** BigInt(collateralDecimals)
  if (v === 0n) throw new Error(`price ${price} is too small: creditPerCollateralUnit rounds to 0`)
  return v
}
/** `creditPerCollateralUnit` -> price in whole credit tokens per whole collateral token (rounded down, for display). */
export function priceFromCreditPerCollateralUnit(cpcu: bigint, creditDecimals: number, collateralDecimals: number): string {
  return formatUnits(cpcu * 10n ** BigInt(collateralDecimals) / CREDIT_PER_COLLATERAL_UNIT_DENOMINATOR, creditDecimals)
}
/** Collateral an Elastic proposal takes for `creditAmount`, as the contract computes it (rounded down). */
export function elasticCollateralAmount(creditAmount: bigint, cpcu: bigint): bigint {
  if (cpcu === 0n) throw new Error('ZeroCreditPerCollateralUnit')
  return creditAmount * CREDIT_PER_COLLATERAL_UNIT_DENOMINATOR / cpcu
}

const DURATION_UNIT: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 }
/** '30d', '12h', '90m', '2w', '45s' or plain seconds -> seconds. */
export function parseDuration(text: string | number): number {
  const m = /^(\d+)\s*([smhdw]?)$/.exec(String(text).trim())
  if (!m) throw new Error(`duration "${text}": use a number with an optional unit s, m, h, d or w, e.g. 30d`)
  return Number(m[1]) * DURATION_UNIT[m[2] || 's']
}
/** Loan length in seconds -> `durationOrDate`. The loan then runs this long from acceptance. */
export function loanDuration(seconds: number): number {
  if (!Number.isInteger(seconds) || seconds < MIN_LOAN_DURATION) throw new Error(`loan duration ${seconds}s is below the 10-minute minimum`)
  if (seconds > 1e9) throw new Error('loan duration above 1e9 seconds would be read as a date; use loanEndsAt')
  return seconds
}
/** Fixed loan end -> `durationOrDate`. The loan defaults at this time whenever it is accepted. */
export function loanEndsAt(date: Date | number): number {
  const t = typeof date === 'number' ? date : Math.floor(date.getTime() / 1000)
  if (!Number.isInteger(t) || t <= 1e9 || t >= 2 ** 32) throw new Error(`loan end ${date} is not a unix time between 2001 and 2106`)
  return t
}
/** `durationOrDate` -> seconds the loan would run if accepted at `now` (negative if the end date has passed). */
export const loanSeconds = (durationOrDate: number, now: number): number =>
  durationOrDate <= 1e9 ? durationOrDate : durationOrDate - now

/** Debt after the loan ran `seconds`: principal + fixed interest + accrued interest, exactly as PWNSimpleLoan computes it. */
export function repaymentAmount(principal: bigint, fixedInterestAmount: bigint, accruingInterestAPR: number, seconds: number): bigint {
  if (accruingInterestAPR === 0) return principal + fixedInterestAmount
  const minutes = BigInt(Math.floor(seconds / 60))
  return principal + fixedInterestAmount + principal * BigInt(accruingInterestAPR) * minutes / APR_DENOMINATOR
}
/** Protocol fee taken from the credit at origination: mulDiv(amount, feeBps, 1e4). */
export const feeAmount = (amount: bigint, feeBps: number): bigint => amount * BigInt(feeBps) / 10_000n

/* ------------------------------------------------------------------ */
/*  Builders: validated proposal structs                               */
/* ------------------------------------------------------------------ */

/** Fields shared by every proposal type. Amounts are base units; use the unit helpers above to get them. */
export type ProposalInput = {
  proposer: Address
  nonceSpace: bigint // PWNRevokedNonce.currentNonceSpace(proposer)
  isOffer: boolean // true: proposer lends. false: proposer borrows
  collateralCategory: number // Category.*
  collateralAddress: Address
  creditAddress: Address
  durationOrDate: number // loanDuration(...) or loanEndsAt(...)
  accruingInterestAPR?: number // aprFromPercent(...); default 0
  fixedInterestAmount?: bigint // default 0
  sourceOfFunds?: Address // offers only; default proposer. Use a pool address for pool-sourced lending
  availableCreditLimit?: bigint // 0 (default) = single use; > 0 = multi-use up to this total credit
  utilizedCreditId?: Hex // multi-use only; default: a random id, so the limit is not shared with other proposals
  allowedAcceptor?: Address // default: anyone
  refinancingLoanId?: bigint // default 0
  nonce?: bigint // default random. Reuse one nonce to make proposals mutually exclusive
  collateralStateFingerprint?: Hex // set it to require this collateral state at acceptance
}
type Options = { now?: number } // unix seconds; default: the local clock. Pass the block time on forks

function common(kind: ProposalKind, i: ProposalInput, problems: string[], now: number) {
  if (isAddressEqual(i.proposer, zeroAddress)) problems.push('proposer is the zero address')
  if (isAddressEqual(i.collateralAddress, zeroAddress)) problems.push('collateralAddress is the zero address')
  if (isAddressEqual(i.creditAddress, zeroAddress)) problems.push('creditAddress is the zero address')
  if (![0, 1, 2, 3].includes(i.collateralCategory)) problems.push(`collateralCategory ${i.collateralCategory} is not 0-3`)
  const apr = i.accruingInterestAPR ?? 0
  if (!Number.isInteger(apr) || apr < 0 || apr > MAX_ACCRUING_INTEREST_APR) problems.push(`accruingInterestAPR ${apr} is not an integer 0-${MAX_ACCRUING_INTEREST_APR} (2 decimals: 1000 = 10%)`)
  const d = i.durationOrDate
  if (!Number.isInteger(d) || d < 0 || d >= 2 ** 32) problems.push(`durationOrDate ${d} is not a uint32`)
  else if (d <= 1e9 && d < MIN_LOAN_DURATION) problems.push(`loan duration ${d}s is below the 10-minute minimum (InvalidDuration)`)
  else if (d > 1e9 && d < now + MIN_LOAN_DURATION) problems.push(`loan end ${new Date(d * 1000).toISOString()} is in the past or less than 10 minutes away`)
  if (!i.isOffer && i.sourceOfFunds) problems.push('sourceOfFunds is for offers; a request names no lender (the accepting lender supplies it)')
  if (i.isOffer && i.sourceOfFunds && isAddressEqual(i.sourceOfFunds, zeroAddress)) problems.push('sourceOfFunds is the zero address')
  const limit = i.availableCreditLimit ?? 0n
  if (limit < 0n) problems.push('availableCreditLimit is negative')
  if (limit === 0n && i.utilizedCreditId && i.utilizedCreditId !== zeroHash) problems.push('utilizedCreditId only matters with availableCreditLimit > 0')
  const elastic = kind === 'elastic' || kind === 'elasticChainlink'
  if (elastic && (i.collateralCategory === Category.ERC721 || i.collateralCategory === Category.CryptoKitties)) problems.push(`${kind} proposals compute a collateral amount, so the collateral must be ERC-20 or ERC-1155`)
  return {
    collateralCategory: i.collateralCategory,
    collateralAddress: getAddress(i.collateralAddress),
    checkCollateralStateFingerprint: i.collateralStateFingerprint !== undefined,
    collateralStateFingerprint: i.collateralStateFingerprint ?? zeroHash,
    creditAddress: getAddress(i.creditAddress),
    availableCreditLimit: limit,
    utilizedCreditId: limit > 0n ? (i.utilizedCreditId ?? randomBytes32()) : zeroHash,
    fixedInterestAmount: i.fixedInterestAmount ?? 0n,
    accruingInterestAPR: apr,
    durationOrDate: d,
    allowedAcceptor: i.allowedAcceptor ? getAddress(i.allowedAcceptor) : zeroAddress,
    proposer: getAddress(i.proposer),
    // An offer without the lender spec hash can never be accepted (InvalidLenderSpecHash). Requests leave it 0.
    proposerSpecHash: i.isOffer ? lenderSpecHash(getAddress(i.sourceOfFunds ?? i.proposer)) : zeroHash,
    isOffer: i.isOffer,
    refinancingLoanId: i.refinancingLoanId ?? 0n,
    nonceSpace: i.nonceSpace,
    nonce: i.nonce ?? randomNonce(),
    loanContract: PWN.simpleLoan as Address,
  }
}

function checkExpiration(expiration: number, now: number, problems: string[]) {
  if (!Number.isInteger(expiration) || expiration <= now) problems.push(`expiration ${expiration} is not in the future (now ${now})`)
  else if (expiration >= 2 ** 40) problems.push('expiration does not fit uint40')
}
function checkAmount(category: number, id: bigint, amount: bigint, problems: string[]) {
  if (category === Category.ERC20 && id !== 0n) problems.push('ERC-20 collateral must have collateralId 0')
  if ((category === Category.ERC721 || category === Category.CryptoKitties) && amount !== 0n) problems.push('ERC-721 collateral must have collateralAmount 0')
  if (category === Category.ERC20 && amount <= 0n) problems.push('collateralAmount must be above 0')
  if (category === Category.ERC1155 && amount < 0n) problems.push('collateralAmount is negative')
}
function done<T>(kind: ProposalKind, proposal: T, problems: string[]): T {
  if (problems.length) throw new Error(`Invalid ${kind} proposal:\n- ${problems.join('\n- ')}`)
  return proposal
}
const nowOf = (o?: Options) => o?.now ?? Math.floor(Date.now() / 1000)

/** Fixed collateral for a fixed credit amount. */
export function buildSimpleProposal(i: ProposalInput & { collateralId?: bigint; collateralAmount: bigint; creditAmount: bigint; expiration: number }, o?: Options): SimpleProposal {
  const problems: string[] = []
  const now = nowOf(o)
  const base = common('simple', i, problems, now)
  const collateralId = i.collateralId ?? 0n
  checkAmount(i.collateralCategory, collateralId, i.collateralAmount, problems)
  if (i.creditAmount <= 0n) problems.push('creditAmount must be above 0')
  checkExpiration(i.expiration, now, problems)
  return done('simple', { ...base, collateralId, collateralAmount: i.collateralAmount, creditAmount: i.creditAmount, expiration: i.expiration }, problems)
}

/** Any collateral id from a whitelist. Pass `whitelist` (ids) to build the merkle root, or omit it to accept any id. */
export function buildListProposal(i: ProposalInput & { whitelist?: bigint[]; collateralAmount: bigint; creditAmount: bigint; expiration: number }, o?: Options): ListProposal {
  const problems: string[] = []
  const now = nowOf(o)
  const base = common('list', i, problems, now)
  if (i.whitelist && i.whitelist.length === 0) problems.push('whitelist is empty; omit it to accept any id')
  checkAmount(i.collateralCategory, 0n, i.collateralAmount, problems)
  if (i.creditAmount <= 0n) problems.push('creditAmount must be above 0')
  checkExpiration(i.expiration, now, problems)
  const root = i.whitelist?.length ? merkleTree(i.whitelist.map(collateralIdLeaf)).root : zeroHash
  return done('list', { ...base, collateralIdsWhitelistMerkleRoot: root, collateralAmount: i.collateralAmount, creditAmount: i.creditAmount, expiration: i.expiration }, problems)
}

/** Acceptor picks the credit amount; collateral follows a fixed price (`creditPerCollateralUnit(...)`). */
export function buildElasticProposal(i: ProposalInput & { collateralId?: bigint; creditPerCollateralUnit: bigint; minCreditAmount: bigint; expiration: number }, o?: Options): ElasticProposal {
  const problems: string[] = []
  const now = nowOf(o)
  const base = common('elastic', i, problems, now)
  if (i.creditPerCollateralUnit <= 0n) problems.push('creditPerCollateralUnit must be above 0 (ZeroCreditPerCollateralUnit)')
  if (i.minCreditAmount <= 0n) problems.push('minCreditAmount must be above 0 (MinCreditAmountNotSet)')
  const collateralId = i.collateralId ?? 0n
  if (i.collateralCategory === Category.ERC20 && collateralId !== 0n) problems.push('ERC-20 collateral must have collateralId 0')
  checkExpiration(i.expiration, now, problems)
  return done('elastic', { ...base, collateralId, creditPerCollateralUnit: i.creditPerCollateralUnit, minCreditAmount: i.minCreditAmount, expiration: i.expiration }, problems)
}

/** Acceptor picks the credit amount; collateral = Chainlink value of the credit / LTV (`ltvFromPercent(...)`). */
export function buildElasticChainlinkProposal(i: ProposalInput & {
  collateralId?: bigint; feedIntermediaryDenominations: Address[]; feedInvertFlags: boolean[]; loanToValue: bigint; minCreditAmount: bigint; expiration: number
}, o?: Options & { chainId?: number }): ElasticChainlinkProposal {
  const problems: string[] = []
  const now = nowOf(o)
  const base = common('elasticChainlink', i, problems, now)
  if (o?.chainId !== undefined && !ELASTIC_CHAINLINK_PROPOSAL[o.chainId]) problems.push(`Elastic Chainlink proposal is not deployed on chain ${o.chainId}`)
  const hops = i.feedIntermediaryDenominations.length
  const maxHops = o?.chainId !== undefined ? MAX_INTERMEDIARY_DENOMINATIONS[o.chainId] : undefined
  if (maxHops !== undefined && hops > maxHops) problems.push(`at most ${maxHops} feedIntermediaryDenominations on chain ${o!.chainId} (IntermediaryDenominationsOutOfBounds)`)
  else if (maxHops === undefined && hops > 4) problems.push('at most 4 feedIntermediaryDenominations (IntermediaryDenominationsOutOfBounds)')
  else if (maxHops === undefined && hops > 2) problems.push('more than 2 feedIntermediaryDenominations: pass { chainId }, because Ethereum mainnet allows only 2 (IntermediaryDenominationsOutOfBounds)')
  if (i.feedInvertFlags.length !== i.feedIntermediaryDenominations.length + 1) problems.push('feedInvertFlags must have one more entry than feedIntermediaryDenominations (ChainlinkInvalidInputLenghts)')
  if (i.loanToValue <= 0n) problems.push('loanToValue must be above 0 (4 decimals: 7000 = 70%)')
  if (i.minCreditAmount <= 0n) problems.push('minCreditAmount must be above 0 (MinCreditAmountNotSet)')
  const collateralId = i.collateralId ?? 0n
  if (i.collateralCategory === Category.ERC20 && collateralId !== 0n) problems.push('ERC-20 collateral must have collateralId 0')
  checkExpiration(i.expiration, now, problems)
  return done('elasticChainlink', {
    ...base, collateralId, feedIntermediaryDenominations: i.feedIntermediaryDenominations.map((a) => getAddress(a)),
    feedInvertFlags: i.feedInvertFlags, loanToValue: i.loanToValue, minCreditAmount: i.minCreditAmount, expiration: i.expiration,
  }, problems)
}

/** Credit moves linearly from min to max (offer) or max to min (request) over the auction. It has no `expiration`. */
export function buildDutchAuctionProposal(i: ProposalInput & {
  collateralId?: bigint; collateralAmount: bigint; minCreditAmount: bigint; maxCreditAmount: bigint; auctionStart: number; auctionDuration: number
}, o?: Options): DutchAuctionProposal {
  const problems: string[] = []
  const now = nowOf(o)
  const base = common('dutchAuction', i, problems, now)
  const collateralId = i.collateralId ?? 0n
  checkAmount(i.collateralCategory, collateralId, i.collateralAmount, problems)
  if (i.auctionDuration < 60) problems.push('auctionDuration must be at least 1 minute (InvalidAuctionDuration)')
  if (i.auctionDuration % 60) problems.push('auctionDuration must be whole minutes (AuctionDurationNotInFullMinutes)')
  if (i.maxCreditAmount <= i.minCreditAmount) problems.push('maxCreditAmount must be above minCreditAmount (InvalidCreditAmountRange)')
  if (i.auctionStart + i.auctionDuration + 60 <= now) problems.push('the auction is already over')
  return done('dutchAuction', {
    ...base, collateralId, collateralAmount: i.collateralAmount, minCreditAmount: i.minCreditAmount, maxCreditAmount: i.maxCreditAmount,
    auctionStart: i.auctionStart, auctionDuration: i.auctionDuration,
  }, problems)
}

/* ------------------------------------------------------------------ */
/*  Dutch auction pricing                                              */
/* ------------------------------------------------------------------ */

/** Credit amount of a Dutch auction at time `t`, identical to the contract's getCreditAmount (throws its errors). */
export function dutchAuctionCreditAt(p: Pick<DutchAuctionProposal, 'minCreditAmount' | 'maxCreditAmount' | 'auctionStart' | 'auctionDuration' | 'isOffer'>, t: number): bigint {
  if (p.auctionDuration < 60) throw new Error('InvalidAuctionDuration')
  if (p.auctionDuration % 60) throw new Error('AuctionDurationNotInFullMinutes')
  if (p.maxCreditAmount <= p.minCreditAmount) throw new Error('InvalidCreditAmountRange')
  if (t < p.auctionStart) throw new Error('AuctionNotInProgress')
  if (p.auctionStart + p.auctionDuration + 60 <= t) throw new Error('Expired')
  const step = (p.maxCreditAmount - p.minCreditAmount) * BigInt(Math.floor((t - p.auctionStart) / 60)) / BigInt(p.auctionDuration / 60)
  return p.isOffer ? p.minCreditAmount + step : p.maxCreditAmount - step
}

/** Acceptor values for a Dutch auction: the amount at `t` plus slippage covering `toleranceSeconds` of price movement. */
export function dutchAuctionValues(p: Parameters<typeof dutchAuctionCreditAt>[0], t: number, toleranceSeconds = 120) {
  const intendedCreditAmount = dutchAuctionCreditAt(p, t)
  const later = Math.min(t + toleranceSeconds, p.auctionStart + p.auctionDuration + 59)
  const laterAmount = dutchAuctionCreditAt(p, later)
  const slippage = p.isOffer ? laterAmount - intendedCreditAmount : intendedCreditAmount - laterAmount
  return { intendedCreditAmount, slippage }
}

/* ------------------------------------------------------------------ */
/*  Accepting                                                          */
/* ------------------------------------------------------------------ */

export type AcceptInput = {
  kind: ProposalKind
  chainId: number
  proposal: Record<string, any>
  acceptor: Address
  values?: Record<string, unknown> // acceptor values; none for 'simple'
  signature?: Hex // off-chain proposals; omit for on-chain ones
  inclusionProof?: Hex[] // multiproposal leaves only
  sourceOfFunds?: Address // default: the lender (proposer of an offer, acceptor of a request)
  refinancingLoanId?: bigint // refinance this loan
  revokeNonce?: bigint // also revoke this nonce of the acceptor (current nonce space)
}

/** `args` for PWNSimpleLoan.createLOAN(proposalSpec, lenderSpec, callerSpec, extra). */
export function createLoanArgs(a: AcceptInput) {
  const lender = a.proposal.isOffer ? (a.proposal.proposer as Address) : a.acceptor
  return [
    {
      proposalContract: proposalContract(a.kind, a.chainId),
      proposalData: encodeProposalData(a.kind, a.proposal, a.values),
      proposalInclusionProof: a.inclusionProof ?? [],
      signature: a.signature ?? '0x',
    },
    { sourceOfFunds: a.sourceOfFunds ?? lender },
    { refinancingLoanId: a.refinancingLoanId ?? 0n, revokeNonce: a.revokeNonce !== undefined, nonce: a.revokeNonce ?? 0n },
    '0x',
  ] as const
}

/** Calldata for createLOAN, to send to PWN.simpleLoan with any tool (cast send, a wallet, a Safe). */
export const createLoanCalldata = (a: AcceptInput): Hex =>
  encodeFunctionData({ abi: simpleLoanAbi, functionName: 'createLOAN', args: createLoanArgs(a) as any })

/** Root of a sorted-pair merkle proof (OpenZeppelin MerkleProof.processProof). */
export const processProof = (proof: Hex[], leaf: Hex): Hex => proof.reduce((h, sib) => hashPair(h, sib), leaf)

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

/** An approval the acceptor must send to PWNSimpleLoan before accepting. It is part of an authorized acceptance. */
export type ApprovalNeeded = { token: Address; spender: Address; amount: bigint; id?: bigint; call: string; text: string }

export type ProposalCheck = {
  ok: boolean // true only when createLOAN can be sent now: no problems, no approvals needed, simulation passed
  approvalsNeeded: ApprovalNeeded[] // the acceptor's own side: send these, then run checkProposal again
  description: string // plain-language terms, problems and warnings in token units: show this to the human before accepting
  problems: string[] // each one makes createLOAN revert or the deal unsafe; the contract error name comes first where there is one
  warnings: string[] // worth showing the human; acceptance can still succeed
  summary: {
    proposalHash: Hex
    lender: Address
    borrower: Address
    sourceOfFunds: Address
    credit: { address: Address; amount: bigint }
    collateral: { category: number; address: Address; id: bigint; amount: bigint }
    feeBps: number
    fee: bigint
    borrowerReceives: bigint
    aprPercent: string
    fixedInterestAmount: bigint
    loanSeconds: number
    repaymentAtMaturity: bigint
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

/**
 * The pre-accept checklist as code. Reads the chain and reports, in the contract's own check order,
 * every reason createLOAN would revert, then simulates createLOAN from the acceptor (set `simulate: false` to skip).
 * `ok` means the simulation passed and no problem was found. Show `summary` to the human before sending.
 */
export async function checkProposal(pub: PublicClient, a: AcceptInput & { simulate?: boolean }): Promise<ProposalCheck> {
  const problems: string[] = []
  const warnings: string[] = []
  const p = a.proposal
  const now = Number((await pub.getBlock()).timestamp)
  const lender = getAddress(p.isOffer ? p.proposer : a.acceptor)
  const borrower = getAddress(p.isOffer ? a.acceptor : p.proposer)
  const sourceOfFunds = getAddress(a.sourceOfFunds ?? lender)
  const refinancing = a.refinancingLoanId ?? 0n
  const read = (args: any): Promise<any> => pub.readContract(args)

  const pc = proposalContract(a.kind, a.chainId)
  const [creditInfo, collInfo] = await Promise.all([tokenInfo(pub, p.creditAddress), tokenInfo(pub, p.collateralAddress, p.collateralCategory)])
  const C = (x: bigint) => formatTokenAmount(x, creditInfo)
  const K = (x: bigint) => formatTokenAmount(x, collInfo)
  if (!isAddressEqual(p.loanContract, PWN.simpleLoan)) problems.push(`CallerNotLoanContract: loanContract ${p.loanContract} is not PWNSimpleLoan`)
  if (!(await read({ address: PWN.hub, abi: hubAbi, functionName: 'hasTag', args: [pc, keccak256(toBytes('PWN_LOAN_PROPOSAL'))] })))
    problems.push(`${pc} is not tagged as a PWN loan proposal contract in PWNHub`)

  // Hash: the local encoding must equal the contract's.
  const hash = proposalHash(a.kind, a.chainId, p)
  try {
    const onchain = await read({ address: pc, abi: proposalAbi(a.kind), functionName: 'getProposalHash', args: [p] })
    if (onchain !== hash) problems.push(`local proposal hash ${hash} differs from getProposalHash ${onchain}: the struct does not match the ${a.kind} type`)
  } catch (e) {
    problems.push(`getProposalHash failed: ${revertName(e)}`)
  }

  // Authorisation: made on-chain, or signed (directly or through a multiproposal root).
  const proof = a.inclusionProof ?? []
  if (proof.length === 0) {
    const made = await read({ address: pc, abi: proposalAbi(a.kind), functionName: 'proposalsMade', args: [hash] })
    if (!made) {
      if (!a.signature || a.signature === '0x') problems.push('InvalidSignature: the proposal was not made on-chain and no signature was given')
      else if (!(await isValidSignatureNow(pub, p.proposer, hash, a.signature))) problems.push(`InvalidSignature: the signature is not the proposer's over ${hash}`)
    }
  } else {
    const digest = hashTypedData(multiproposalTypedData(processProof(proof, hash)))
    if (!a.signature || !(await isValidSignatureNow(pub, p.proposer, digest, a.signature))) problems.push('InvalidSignature: the multiproposal signature does not cover this proposal with this proof')
  }

  if (isAddressEqual(p.proposer, a.acceptor)) problems.push('AcceptorIsProposer: you cannot accept your own proposal')
  if (refinancing === 0n && p.refinancingLoanId !== 0n) problems.push(`InvalidRefinancingLoanId: the proposal only refinances loan ${p.refinancingLoanId}`)
  if (refinancing !== 0n && p.refinancingLoanId !== refinancing && (p.refinancingLoanId !== 0n || !p.isOffer))
    problems.push(`InvalidRefinancingLoanId: the proposal cannot refinance loan ${refinancing}`)

  if (a.kind !== 'dutchAuction') {
    if (now >= p.expiration) problems.push(`Expired: the proposal expired at ${new Date(p.expiration * 1000).toISOString()}`)
    else if (p.expiration - now < 300) warnings.push(`the proposal expires in ${p.expiration - now}s`)
  }
  if (!(await read({ address: PWN.revokedNonce, abi: revokedNonceAbi, functionName: 'isNonceUsable', args: [p.proposer, p.nonceSpace, p.nonce] })))
    problems.push('NonceNotUsable: the proposer revoked this proposal, it was already used, or its nonce space is outdated')
  if (!isAddressEqual(p.allowedAcceptor, zeroAddress) && !isAddressEqual(p.allowedAcceptor, a.acceptor))
    problems.push(`CallerNotAllowedAcceptor: only ${p.allowedAcceptor} may accept`)

  // Amounts for this type.
  const v = (a.values ?? {}) as Record<string, any>
  let creditAmount = 0n
  let collateralAmount = 0n
  let collateralId = 0n
  try {
    switch (a.kind) {
      case 'simple':
        ;[creditAmount, collateralAmount, collateralId] = [p.creditAmount, p.collateralAmount, p.collateralId]
        break
      case 'list':
        ;[creditAmount, collateralAmount, collateralId] = [p.creditAmount, p.collateralAmount, BigInt(v.collateralId ?? 0n)]
        if (p.collateralIdsWhitelistMerkleRoot !== zeroHash && processProof(v.merkleInclusionProof ?? [], collateralIdLeaf(collateralId)) !== p.collateralIdsWhitelistMerkleRoot)
          problems.push(`CollateralIdNotWhitelisted: id ${collateralId} with this proof is not in the whitelist`)
        break
      case 'elastic':
      case 'elasticChainlink':
        creditAmount = BigInt(v.creditAmount ?? 0n)
        collateralId = p.collateralId
        if (p.minCreditAmount === 0n) problems.push('MinCreditAmountNotSet: the proposal has minCreditAmount 0 and can never be accepted')
        else if (creditAmount < p.minCreditAmount) problems.push(`InsufficientCreditAmount: ${C(creditAmount)} is below the minimum ${C(p.minCreditAmount)}`)
        if (a.kind === 'elastic') collateralAmount = elasticCollateralAmount(creditAmount, p.creditPerCollateralUnit)
        else
          collateralAmount = await read({
            address: pc, abi: [...elasticChainlinkAbi, ...pwnErrorsAbi], functionName: 'getCollateralAmount',
            args: [p.creditAddress, creditAmount, p.collateralAddress, p.feedIntermediaryDenominations, p.feedInvertFlags, p.loanToValue],
          })
        break
      case 'dutchAuction': {
        ;[collateralAmount, collateralId] = [p.collateralAmount, p.collateralId]
        creditAmount = dutchAuctionCreditAt(p as any, now)
        const intended = BigInt(v.intendedCreditAmount ?? 0n)
        const slip = BigInt(v.slippage ?? 0n)
        const inWindow = p.isOffer ? creditAmount >= intended && creditAmount <= intended + slip : creditAmount <= intended && creditAmount >= intended - slip
        const UINT256_MAX = 2n ** 256n - 1n
        if (!p.isOffer && slip > intended) problems.push(`Panic 0x11 (arithmetic underflow): slippage ${C(slip)} is above intendedCreditAmount ${C(intended)}; for no lower bound use intended - minCreditAmount`)
        else if (p.isOffer && intended + slip > UINT256_MAX) problems.push('Panic 0x11 (arithmetic overflow): intendedCreditAmount + slippage exceeds uint256; for no upper bound use maxCreditAmount - intended')
        else if (!inWindow) problems.push(`InvalidCreditAmount: the auction is at ${C(creditAmount)}, outside intended ${C(intended)} with slippage ${C(slip)}`)
        warnings.push('the Dutch auction amount changes every minute; the amounts below are for the latest block')
        break
      }
    }
  } catch (e) {
    problems.push(`${a.kind} amounts: ${e instanceof BaseError ? revertName(e) : (e as Error).message}`)
  }

  if (p.availableCreditLimit > 0n) {
    const used: bigint = await read({ address: PWN.utilizedCredit, abi: utilizedCreditAbi, functionName: 'utilizedCredit', args: [p.proposer, p.utilizedCreditId] })
    if (used + creditAmount > p.availableCreditLimit) problems.push(`AvailableCreditLimitExceeded: ${C(used)} of ${C(p.availableCreditLimit)} already used, ${C(creditAmount)} more does not fit`)
  }
  if (p.checkCollateralStateFingerprint) warnings.push('the proposal requires a collateral state fingerprint; only the simulation checks it')

  if (p.isOffer && !isAddressEqual(a.acceptor, lender)) {
    if (p.proposerSpecHash === zeroHash) problems.push('InvalidLenderSpecHash: the offer has proposerSpecHash 0, so no borrower can accept it')
    else if (p.proposerSpecHash !== lenderSpecHash(sourceOfFunds)) problems.push(`InvalidLenderSpecHash: proposerSpecHash does not match sourceOfFunds ${sourceOfFunds}; pass the lender's pool as sourceOfFunds`)
  }

  const seconds = loanSeconds(p.durationOrDate, now)
  if (seconds < 0) problems.push('DefaultDateInPast: the fixed loan end date has passed')
  else if (seconds < MIN_LOAN_DURATION) problems.push(`InvalidDuration: the loan would last ${seconds}s, under the 10-minute minimum`)
  if (p.accruingInterestAPR > MAX_ACCRUING_INTEREST_APR) problems.push('InterestAPROutOfBounds')

  // Funds and approvals (all approvals go to PWNSimpleLoan). A missing approval of the ACCEPTOR is a step, not a problem.
  const approvalsNeeded: ApprovalNeeded[] = []
  const acceptorIsLender = isAddressEqual(a.acceptor, lender)
  if (!isAddressEqual(sourceOfFunds, lender)) warnings.push(`credit comes from pool ${sourceOfFunds}; its balance and the adapter permission are only checked by the simulation`)
  else if (refinancing !== 0n) warnings.push('refinancing: the lender may need less than the full credit amount; see protocol.md#refinancing')
  else {
    const [bal, allowance] = await Promise.all([
      read({ address: p.creditAddress, abi: erc20Abi, functionName: 'balanceOf', args: [lender] }),
      read({ address: p.creditAddress, abi: erc20Abi, functionName: 'allowance', args: [lender, PWN.simpleLoan] }),
    ])
    if (bal < creditAmount) problems.push(`lender ${lender} holds ${C(bal)}, needs ${C(creditAmount)}`)
    if (allowance < creditAmount) {
      if (acceptorIsLender) approvalsNeeded.push({ token: p.creditAddress, spender: PWN.simpleLoan, amount: creditAmount, call: `approve(${PWN.simpleLoan}, ${creditAmount})`, text: `approve ${C(creditAmount)} to PWNSimpleLoan` })
      else problems.push(`lender ${lender} approved ${C(allowance)} to PWNSimpleLoan, needs ${C(creditAmount)}`)
    }
  }
  if (refinancing === 0n) {
    const c = p.collateralAddress as Address
    if (p.collateralCategory === Category.ERC20) {
      const [bal, allowance] = await Promise.all([
        read({ address: c, abi: erc20Abi, functionName: 'balanceOf', args: [borrower] }),
        read({ address: c, abi: erc20Abi, functionName: 'allowance', args: [borrower, PWN.simpleLoan] }),
      ])
      if (bal < collateralAmount) problems.push(`borrower ${borrower} holds ${K(bal)} of collateral, needs ${K(collateralAmount)}`)
      if (allowance < collateralAmount) {
        // Elastic Chainlink re-reads the price at execution: leave 1% headroom.
        const need = a.kind === 'elasticChainlink' ? collateralAmount * 101n / 100n : collateralAmount
        if (!acceptorIsLender) approvalsNeeded.push({ token: c, spender: PWN.simpleLoan, amount: need, call: `approve(${PWN.simpleLoan}, ${need})`, text: `approve ${K(need)} to PWNSimpleLoan` })
        else problems.push(`borrower ${borrower} approved ${K(allowance)} of collateral to PWNSimpleLoan, needs ${K(collateralAmount)}`)
      }
    } else if (p.collateralCategory === Category.ERC1155) {
      const [bal, all] = await Promise.all([
        read({ address: c, abi: erc1155Abi, functionName: 'balanceOf', args: [borrower, collateralId] }),
        read({ address: c, abi: erc1155Abi, functionName: 'isApprovedForAll', args: [borrower, PWN.simpleLoan] }),
      ])
      // MultiToken moves 1 unit for ERC-1155 with amount 0 (used as an NFT).
      const units = erc1155TransferAmount(collateralAmount)
      if (bal < units) problems.push(`borrower ${borrower} holds ${bal} of collateral id ${collateralId}, needs ${units}`)
      if (!all) {
        if (!acceptorIsLender) approvalsNeeded.push({ token: c, spender: PWN.simpleLoan, amount: 0n, id: collateralId, call: `setApprovalForAll(${PWN.simpleLoan}, true)`, text: `setApprovalForAll(PWNSimpleLoan, true) on ${collInfo.symbol}` })
        else problems.push('borrower has not called setApprovalForAll(PWNSimpleLoan, true) on the collateral')
      }
    } else {
      try {
        const [owner, approved, all] = await Promise.all([
          read({ address: c, abi: erc721Abi, functionName: 'ownerOf', args: [collateralId] }),
          read({ address: c, abi: erc721Abi, functionName: 'getApproved', args: [collateralId] }),
          read({ address: c, abi: erc721Abi, functionName: 'isApprovedForAll', args: [borrower, PWN.simpleLoan] }),
        ])
        if (!isAddressEqual(owner, borrower)) problems.push(`collateral id ${collateralId} is owned by ${owner}, not the borrower`)
        if (!isAddressEqual(approved, PWN.simpleLoan) && !all) {
          if (!acceptorIsLender) approvalsNeeded.push({ token: c, spender: PWN.simpleLoan, amount: 0n, id: collateralId, call: `approve(${PWN.simpleLoan}, ${collateralId})`, text: `approve ${collInfo.symbol} #${collateralId} to PWNSimpleLoan` })
          else problems.push(`borrower has not approved collateral id ${collateralId} to PWNSimpleLoan`)
        }
      } catch {
        warnings.push('could not read ERC-721 ownership; only the simulation checks it')
      }
    }
  }

  const feeBps = Number(await read({ address: PWN.config, abi: configAbi, functionName: 'fee' }))
  const fee = feeAmount(creditAmount, feeBps)

  if (approvalsNeeded.length) warnings.push('createLOAN was not simulated yet: send the approvals, then run checkProposal again')
  else if (a.simulate !== false) {
    try {
      await pub.simulateContract({ account: a.acceptor, address: PWN.simpleLoan, abi: simpleLoanAbi, functionName: 'createLOAN', args: createLoanArgs(a) as any })
    } catch (e) {
      problems.push(`simulation of createLOAN reverted: ${revertName(e)}`)
    }
  }

  const summary = {
    proposalHash: hash, lender, borrower, sourceOfFunds,
    credit: { address: getAddress(p.creditAddress), amount: creditAmount },
    collateral: { category: p.collateralCategory, address: getAddress(p.collateralAddress), id: collateralId, amount: collateralAmount },
    feeBps, fee, borrowerReceives: creditAmount - fee,
    aprPercent: aprToPercent(p.accruingInterestAPR), fixedInterestAmount: p.fixedInterestAmount,
    loanSeconds: seconds, repaymentAtMaturity: repaymentAmount(creditAmount, p.fixedInterestAmount, p.accruingInterestAPR, Math.max(seconds, 0)),
    blockTimestamp: now,
  }
  const ok = problems.length === 0 && approvalsNeeded.length === 0
  const description = await describeCheck(pub, a, { ok, approvalsNeeded, problems, warnings, summary })
  return { ok, approvalsNeeded, description, problems, warnings, summary }
}

/* ------------------------------------------------------------------ */
/*  Plain-language descriptions (show these to the human)              */
/* ------------------------------------------------------------------ */

export type TokenInfo = { symbol: string; decimals: number }

/** Symbol and decimals of a token (decimals 0 for NFTs). Falls back to a shortened address if `symbol()` is missing. */
export async function tokenInfo(pub: PublicClient, token: Address, category: number = Category.ERC20): Promise<TokenInfo> {
  let symbol = `${token.slice(0, 6)}…${token.slice(-4)}`
  try {
    symbol = await pub.readContract({ address: token, abi: symbolAbi, functionName: 'symbol' })
  } catch {
    try {
      const b = await pub.readContract({ address: token, abi: symbolBytes32Abi, functionName: 'symbol' })
      symbol = hexToString(b, { size: 32 }).replace(/\0+$/, '') || symbol
    } catch { /* keep the address */ }
  }
  const decimals = category === Category.ERC20 ? await tokenDecimals(pub, token).catch(() => 18) : 0
  return { symbol, decimals }
}

/** 1512328767n, USDC -> "1,512.328767 USDC" (exact, never rounded). */
export function formatTokenAmount(amount: bigint, t: TokenInfo): string {
  const [int, frac] = formatUnits(amount, t.decimals).split('.')
  return `${int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${frac ? '.' + frac : ''} ${t.symbol}`
}
/** 2592000 -> "30 days"; 93600 -> "1 day 2 hours". */
export function formatSeconds(seconds: number): string {
  const parts: string[] = []
  for (const [n, unit] of [[86400, 'day'], [3600, 'hour'], [60, 'minute']] as const) {
    const q = Math.floor(seconds / n)
    seconds -= q * n
    if (q) parts.push(`${q} ${unit}${q === 1 ? '' : 's'}`)
  }
  return parts.join(' ') || `${seconds} seconds`
}
const fmtTime = (t: number) => new Date(t * 1000).toISOString().replace('T', ' ').replace(/:\d\d\.\d{3}Z$/, ' UTC')
const DENOMINATION_NAME: Record<string, string> = Object.fromEntries(Object.entries(DENOMINATION).map(([k, v]) => [v.toLowerCase(), k]))

function collateralText(category: number, coll: TokenInfo, id: bigint, amount: bigint): string {
  if (category === Category.ERC20) return formatTokenAmount(amount, coll)
  if (category === Category.ERC1155) return `${erc1155TransferAmount(amount)} × ${coll.symbol} id ${id}`
  return `${coll.symbol} #${id}`
}
function interestText(apr: number, fixed: bigint, credit: TokenInfo): string {
  const fixedText = `${formatTokenAmount(fixed, credit)} fixed (owed in full even if repaid at once)`
  if (apr === 0) return fixed > 0n ? `Interest: ${fixedText}, no accruing interest.` : 'Interest: none.'
  return `Interest: ${aprToPercent(apr)}% APR, accruing per minute${fixed > 0n ? `, plus ${fixedText}` : ''}.`
}
const lengthText = (durationOrDate: number) =>
  durationOrDate <= 1e9 ? `Loan length: ${formatSeconds(durationOrDate)} from acceptance.` : `Loan end: ${fmtTime(durationOrDate)}, whenever it is accepted.`

/**
 * Plain-language description of a proposal, for the human to confirm BEFORE it is signed or published:
 * who lends and borrows, amounts in token units, interest, loan length, validity, single or multi-use, who may accept, the fee.
 */
export async function describeProposal(pub: PublicClient, kind: ProposalKind, proposal: Record<string, any>): Promise<string> {
  const p = proposal
  const [credit, coll, feeBps] = await Promise.all([
    tokenInfo(pub, p.creditAddress),
    tokenInfo(pub, p.collateralAddress, p.collateralCategory),
    pub.readContract({ address: PWN.config, abi: configAbi, functionName: 'fee' }).then(Number),
  ])
  const C = (x: bigint) => formatTokenAmount(x, credit)
  const verb = p.isOffer ? 'lend' : 'borrow'
  const lines = [`${p.isOffer ? 'Offer' : 'Request'} (${kind}) by ${p.proposer}, who ${p.isOffer ? 'lends' : 'borrows'}.`]
  switch (kind) {
    case 'simple':
      lines.push(`Terms: ${verb} ${C(p.creditAmount)} against ${collateralText(p.collateralCategory, coll, p.collateralId, p.collateralAmount)}.`)
      break
    case 'list': {
      const which = p.collateralIdsWhitelistMerkleRoot === zeroHash ? 'any id' : `an id from the whitelist with merkle root ${p.collateralIdsWhitelistMerkleRoot}`
      const what = p.collateralCategory === Category.ERC20 ? formatTokenAmount(p.collateralAmount, coll)
        : p.collateralCategory === Category.ERC1155 ? `${erc1155TransferAmount(p.collateralAmount)} × ${coll.symbol}` : `one ${coll.symbol}`
      lines.push(`Terms: ${verb} ${C(p.creditAmount)} against ${what} (${which}; the acceptor picks the id).`)
      break
    }
    case 'elastic':
      lines.push(`Terms: ${verb} any amount from ${C(p.minCreditAmount)}${p.availableCreditLimit > 0n ? ` up to ${C(p.availableCreditLimit)} in total` : ''}; the acceptor picks it.`)
      lines.push(`Price: ${priceFromCreditPerCollateralUnit(p.creditPerCollateralUnit, credit.decimals, coll.decimals)} ${credit.symbol} per 1 ${coll.symbol}, so collateral = credit ÷ price.`)
      break
    case 'elasticChainlink': {
      const path = [credit.symbol, ...p.feedIntermediaryDenominations.map((d: string) => DENOMINATION_NAME[d.toLowerCase()] ?? d), coll.symbol].join(' → ')
      lines.push(`Terms: ${verb} any amount from ${C(p.minCreditAmount)}${p.availableCreditLimit > 0n ? ` up to ${C(p.availableCreditLimit)} in total` : ''}; the acceptor picks it.`)
      lines.push(`Collateral: ${coll.symbol} worth credit ÷ ${ltvToPercent(p.loanToValue)}% LTV, priced by Chainlink at acceptance via ${path}.`)
      break
    }
    case 'dutchAuction': {
      const [from, to] = p.isOffer ? [p.minCreditAmount, p.maxCreditAmount] : [p.maxCreditAmount, p.minCreditAmount]
      lines.push(`Terms: ${verb} an amount that moves from ${C(from)} to ${C(to)} between ${fmtTime(p.auctionStart)} and ${fmtTime(p.auctionStart + p.auctionDuration)}, stepping each minute, against ${collateralText(p.collateralCategory, coll, p.collateralId, p.collateralAmount)}. The amount is fixed when someone accepts.`)
      break
    }
  }
  lines.push(interestText(p.accruingInterestAPR, p.fixedInterestAmount, credit), lengthText(p.durationOrDate))
  if (kind === 'simple' || kind === 'list') {
    const seconds = p.durationOrDate <= 1e9 ? p.durationOrDate : null
    if (seconds !== null) lines.push(`Repayment at maturity: ${C(repaymentAmount(p.creditAmount, p.fixedInterestAmount, p.accruingInterestAPR, seconds))}.`)
  }
  lines.push(kind === 'dutchAuction' ? `Acceptable until ${fmtTime(p.auctionStart + p.auctionDuration + 60)}.` : `Valid until ${fmtTime(p.expiration)}.`)
  lines.push(p.availableCreditLimit > 0n ? `Multi-use: can be accepted repeatedly up to ${C(p.availableCreditLimit)} of credit in total.` : 'Single use: the first acceptance uses it up.')
  lines.push(p.allowedAcceptor === zeroAddress ? 'Anyone may accept.' : `Only ${p.allowedAcceptor} may accept.`)
  if (p.refinancingLoanId > 0n) lines.push(`Only for refinancing loan #${p.refinancingLoanId}.`)
  lines.push(`Protocol fee now: ${feeBps / 100}%, deducted from what the borrower receives.`)
  const approval = await requiredApproval(pub, kind, p)
  lines.push(approval.text)
  lines.push(approval.missing
    ? 'Until that approval is sent, NOBODY can accept this proposal. Sending it is part of publishing (SKILL.md Workflow A, step 4).'
    : `Until it is used up or revoked, ${p.isOffer ? 'anyone who meets the terms' : 'any lender'} can accept it, drawing on that approval.`)
  return lines.join('\n')
}

/**
 * The approval the PROPOSER must give PWNSimpleLoan before anyone can accept (SKILL.md Workflow A, step 4):
 * the credit for an offer, the collateral for a request.
 * - `amount`: the exact ERC-20 amount, or undefined when the proposer chooses it (single-use Elastic offers,
 *   Elastic requests): then `minAmount` is the least that lets any acceptance through.
 * - `id`: an ERC-721/1155 approval (`approve(id)` / `setApprovalForAll`) instead of an amount.
 * - `current`: what is approved now; `missing`: true while no acceptance can succeed.
 */
export type RequiredApproval = { token: Address; category: number; amount?: bigint; minAmount: bigint; id?: bigint; current: bigint; missing: boolean; text: string }

export async function requiredApproval(pub: PublicClient, kind: ProposalKind, proposal: Record<string, any>): Promise<RequiredApproval> {
  const p = proposal
  const limit: bigint = p.availableCreditLimit ?? 0n
  const owner = p.proposer as Address
  if (p.isOffer) {
    const t = await tokenInfo(pub, p.creditAddress)
    const elastic = kind === 'elastic' || kind === 'elasticChainlink'
    const amount: bigint | undefined = limit > 0n ? limit : kind === 'dutchAuction' ? p.maxCreditAmount : elastic ? undefined : p.creditAmount
    const minAmount: bigint = amount ?? p.minCreditAmount
    const current: bigint = await pub.readContract({ address: p.creditAddress, abi: erc20Abi, functionName: 'allowance', args: [owner, PWN.simpleLoan] })
    const what = amount !== undefined ? formatTokenAmount(amount, t) : `the most ${t.symbol} you will lend in one acceptance (at least ${formatTokenAmount(minAmount, t)}; the allowance is the only cap)`
    return { token: getAddress(p.creditAddress), category: Category.ERC20, amount, minAmount, current, missing: current < minAmount,
      text: `Required approval: the lender approves ${what} to PWNSimpleLoan. Approved now: ${formatTokenAmount(current, t)}.` }
  }
  const c = await tokenInfo(pub, p.collateralAddress, p.collateralCategory)
  if (p.collateralCategory !== Category.ERC20) {
    const id: bigint = p.collateralId ?? 0n
    const all: boolean = await pub.readContract({ address: p.collateralAddress, abi: erc721Abi, functionName: 'isApprovedForAll', args: [owner, PWN.simpleLoan] })
    let one = false
    if (!all && p.collateralCategory !== Category.ERC1155 && kind !== 'list') {
      try { one = isAddressEqual(await pub.readContract({ address: p.collateralAddress, abi: erc721Abi, functionName: 'getApproved', args: [id] }), PWN.simpleLoan) } catch { /* not readable */ }
    }
    const how = p.collateralCategory === Category.ERC1155 || kind === 'list' ? 'setApprovalForAll(PWNSimpleLoan, true)' : `approve(PWNSimpleLoan, ${id}) or setApprovalForAll(PWNSimpleLoan, true)`
    const ok = all || one
    return { token: getAddress(p.collateralAddress), category: p.collateralCategory, minAmount: 0n, id, current: ok ? 1n : 0n, missing: !ok,
      text: `Required approval: the borrower calls ${how} on ${c.symbol}. ${ok ? 'Done.' : 'Not done yet.'}` }
  }
  let amount: bigint | undefined
  let minAmount: bigint
  if (kind === 'elastic' || kind === 'elasticChainlink') {
    minAmount = kind === 'elastic' ? elasticCollateralAmount(p.minCreditAmount, p.creditPerCollateralUnit) : 1n
  } else {
    minAmount = p.collateralAmount
    const perCredit: bigint = kind === 'dutchAuction' ? p.minCreditAmount : p.creditAmount
    // Multi-use: each acceptance pulls collateralAmount again, and uses at least perCredit of the credit limit.
    if (limit === 0n) amount = p.collateralAmount
    else if (perCredit > 0n) amount = p.collateralAmount * (limit / perCredit > 0n ? limit / perCredit : 1n)
    // else: a multi-use Dutch request with minCreditAmount 0 has no bound on acceptances; the allowance is the cap.
  }
  const current: bigint = await pub.readContract({ address: p.collateralAddress, abi: erc20Abi, functionName: 'allowance', args: [owner, PWN.simpleLoan] })
  const what = amount !== undefined ? formatTokenAmount(amount, c)
    : `the most ${c.symbol} you will lock in total (at least ${formatTokenAmount(minAmount, c)}); the lender picks the credit amount, so the allowance is the only cap`
  return { token: getAddress(p.collateralAddress), category: Category.ERC20, amount, minAmount, current, missing: current < minAmount,
    text: `Required approval: the borrower approves ${what} to PWNSimpleLoan. Approved now: ${formatTokenAmount(current, c)}.` }
}

/** Plain-language result of checkProposal, for the human to confirm BEFORE accepting. */
async function describeCheck(pub: PublicClient, a: AcceptInput, c: Omit<ProposalCheck, 'description'>): Promise<string> {
  const s = c.summary
  const p = a.proposal
  const [credit, coll] = await Promise.all([tokenInfo(pub, s.credit.address), tokenInfo(pub, s.collateral.address, s.collateral.category)])
  const C = (x: bigint) => formatTokenAmount(x, credit)
  const role = isAddressEqual(a.acceptor, s.lender) ? 'lender' : 'borrower'
  const lines = [
    c.problems.length
      ? `DO NOT ACCEPT: ${a.kind} ${p.isOffer ? 'offer' : 'request'} ${s.proposalHash} has problems (below).`
      : c.approvalsNeeded.length
        ? `Approve first, then accept: ${a.kind} ${p.isOffer ? 'offer' : 'request'} ${s.proposalHash} passed every check except your own approval${c.approvalsNeeded.length > 1 ? 's' : ''}: ${c.approvalsNeeded.map((x) => x.text).join('; ')}. That approval is part of accepting; send it, then run the check again.`
        : `Ready to accept: ${a.kind} ${p.isOffer ? 'offer' : 'request'} ${s.proposalHash}.`,
    `You (${a.acceptor}) would be the ${role}. Lender: ${s.lender}. Borrower: ${s.borrower}.`,
    `The lender pays ${C(s.credit.amount)}; the borrower receives ${C(s.borrowerReceives)} after the ${s.feeBps / 100}% protocol fee (${C(s.fee)}).`,
    `Collateral locked in PWNSimpleLoan: ${collateralText(s.collateral.category, coll, s.collateral.id, s.collateral.amount)}.`,
    interestText(p.accruingInterestAPR, p.fixedInterestAmount, credit),
    `Due at maturity: ${C(s.repaymentAtMaturity)} after ${formatSeconds(Math.max(s.loanSeconds, 0))} (${fmtTime(s.blockTimestamp + Math.max(s.loanSeconds, 0))}). Repaying earlier owes less accrued interest; repay strictly before that time.`,
    'If it is not repaid in time, the LOAN holder can claim the collateral.',
  ]
  if (c.problems.length) lines.push('Problems:', ...c.problems.map((x) => `- ${x}`))
  if (c.warnings.length) lines.push('Warnings:', ...c.warnings.map((x) => `- ${x}`))
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/*  JSON (bigints as decimal strings)                                  */
/* ------------------------------------------------------------------ */

/** JSON.stringify replacer that writes bigints as decimal strings. */
export const bigintReplacer = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)

/** Parse a proposal from JSON (numbers or decimal strings) into the types the helpers expect, using the Solidity field types. */
export function proposalFromJson(kind: ProposalKind, json: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const { name, type } of fields(STRUCT[kind])) {
    const v = json[name]
    if (v === undefined) throw new Error(`${kind} proposal JSON is missing ${name}`)
    if (type === 'uint256') out[name] = BigInt(v as string)
    else if (type.startsWith('uint')) out[name] = Number(v)
    else if (type === 'bool') out[name] = v === true || v === 'true'
    else if (type === 'bool[]') out[name] = (v as unknown[]).map((x) => x === true || x === 'true')
    else if (type === 'address') out[name] = getAddress(v as string)
    else if (type === 'address[]') out[name] = (v as string[]).map((x) => getAddress(x))
    else out[name] = v
  }
  return out
}

/** Typed data in the JSON shape `eth_signTypedData_v4` and `cast wallet sign --data` accept (with EIP712Domain, bigints as strings). */
export function proposalTypedDataJson(kind: ProposalKind, chainId: number, proposal: Record<string, unknown>) {
  const td = proposalTypedData(kind, chainId, proposal)
  return JSON.parse(JSON.stringify({
    types: {
      EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
      ...td.types,
    },
    primaryType: td.primaryType, domain: td.domain, message: td.message,
  }, bigintReplacer))
}

export const erc20Abi = parseAbi([
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
])
const erc721Abi = parseAbi([
  'function ownerOf(uint256 id) view returns (address)',
  'function getApproved(uint256 id) view returns (address)',
  'function isApprovedForAll(address owner, address operator) view returns (bool)',
])
const erc1155Abi = parseAbi([
  'function balanceOf(address owner, uint256 id) view returns (uint256)',
  'function isApprovedForAll(address owner, address operator) view returns (bool)',
])
const erc1271Abi = parseAbi(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)'])
const symbolAbi = parseAbi(['function symbol() view returns (string)'])
const symbolBytes32Abi = parseAbi(['function symbol() view returns (bytes32)'])
const hubAbi = parseAbi(['function hasTag(address addr, bytes32 tag) view returns (bool)'])
export const elasticChainlinkAbi = parseAbi([
  'function getCollateralAmount(address creditAsset, uint256 creditAmount, address collateralAsset, address[] feedIntermediaryDenominations, bool[] feedInvertFlags, uint256 loanToValue) view returns (uint256)',
])
