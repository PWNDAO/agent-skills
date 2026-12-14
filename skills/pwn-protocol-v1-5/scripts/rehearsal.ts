// End-to-end rehearsal of PWN v1.5 (PWNLoan + Installments product) on an anvil MAINNET fork. Doubles as worked examples.
//   anvil --fork-url <ethereum RPC>               # in another terminal
//   npm i viem@2 && node scripts/rehearsal.ts     # Node >= 22.18 runs .ts directly; needs "type": "module"
// Section 9 reads history: set ARCHIVE_RPC to an endpoint with archive state and logs if the fork's upstream has neither.
// Section 5b deploys a fresh crowdsource vault: set VAULT_ARTIFACT to its forge artifact,
//   <pwn_protocol>/out/PWNCrowdsourceLenderVault.sol/PWNCrowdsourceLenderVault.json (forge build). Without it 5b is skipped.
// Covers: hashing (local == PWNLoan.hashProposal, and why eth_signTypedData cannot sign it); an on-chain multi-use offer
// found by findProposals, checked and accepted; an off-chain request signed over the raw digest; a multiproposal signed
// with standard EIP-712 (two offers, and one offer wrapped with a zero leaf); interest, debt limit and safeUntil against
// the contract; a partial repayment sized by minimumRepayment, then claimRepayment; a full repayment and claim; a default,
// a refused liquidation by the borrower and a liquidation by the LOAN holder; the checks checkProposal reports
// (credit limit, AcceptorIsProposer, wrong spec, Expired, withdrawn, revoked); the deployed crowdsource vault's offer;
// unit helpers and builder validation.
import {
  createPublicClient, createTestClient, createWalletClient, http, parseAbi, parseUnits, parseEventLogs, hashTypedData,
  encodeAbiParameters, parseAbiParameters, keccak256, toHex, getAddress, zeroAddress, zeroHash, type Address, type Hex,
} from 'viem'
import { mainnet } from 'viem/chains'
import { readFileSync } from 'node:fs'
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts'
import {
  PWN, CROWDSOURCE_LENDER_VAULT, DENOMINATION, INSTALLMENTS_DOMAIN, LoanStatus, installmentsProduct, buildInstallmentsProposal, proposalHash, proposalStructHash,
  PROPOSAL_TYPES, encodeProposal, encodeProposalData, multiproposal, multiproposalHash, lenderSpecHash, selfHookLenderSpec, checkProposal, createArgs,
  findProposals, getLoan, describeLoan, describeProposal, quoteCollateral, installmentsInterest, debtLimitAt, debtAt, safeUntil,
  minimumRepayment, isDefaultedAt, aprFromPercent, ltvFromPercent, parseAmount, parseDuration, formatTokenAmount, formatSeconds,
  loanAbi, installmentsAbi, revokedNonceAbi, utilizedCreditAbi, loanTokenAbi, erc20Abi, crowdsourceVaultAbi,
  makeProposalAcceptableTx, repayTx, getVault, describeVault, findVaultOffer, vaultDepositTx, vaultRedeemTx, approveTx, AAVE_V3_POOL,
  lenderClaim, checkedVaultWithdrawTx, calculateLenderClaim,
  type InstallmentsLoanState, type InstallmentsProposal,
} from './pwn-v1.5.ts'

const RPC = process.env.RPC ?? 'http://127.0.0.1:8545'
const chain = { ...mainnet, rpcUrls: { default: { http: [RPC] } } }
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 60_000 }) })
const test = createTestClient({ chain, mode: 'anvil', transport: http(RPC, { timeout: 60_000 }) })
const lender = privateKeyToAccount(generatePrivateKey()) // fresh keys: anvil default accounts are EIP-7702-delegated on mainnet
const borrower = privateKeyToAccount(generatePrivateKey())
const third = privateKeyToAccount(generatePrivateKey())
const wallet = (a: typeof lender) => createWalletClient({ account: a, chain, transport: http(RPC, { timeout: 60_000 }) })
const L = wallet(lender), B = wallet(borrower), T = wallet(third)

const USDC: Address = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const WETH: Address = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'
const VAULT = CROWDSOURCE_LENDER_VAULT[1] // the deployed mainnet PWNCrowdsourceLenderVault (assets/deployments.json)
const erc20 = [...erc20Abi, ...parseAbi(['function deposit() payable'])]
const chainId = 1
const product = installmentsProduct(chainId)

const ok = (c: boolean, m: string) => { if (!c) throw new Error('ASSERT: ' + m); console.log('  ✓', m) }
async function send(w: ReturnType<typeof wallet>, req: any) {
  const { request } = await pub.simulateContract({ ...req, account: w.account })
  const gas = (await pub.estimateContractGas({ ...req, account: w.account })) * 12n / 10n // estimates run a block early: Chainlink and Aave reads can cost more
  const hash = await w.writeContract({ ...request, gas })
  const r = await pub.waitForTransactionReceipt({ hash })
  if (r.status !== 'success') throw new Error('tx failed')
  return r
}
async function reverts(w: ReturnType<typeof wallet>, req: any): Promise<string> {
  try {
    await pub.simulateContract({ ...req, account: w.account })
    return ''
  } catch (e: any) {
    return e?.walk?.((x: any) => x?.data?.errorName)?.data?.errorName ?? e?.shortMessage ?? String(e)
  }
}
const bal = (t: Address, a: Address) => pub.readContract({ address: t, abi: erc20, functionName: 'balanceOf', args: [a] })
const now = async () => Number((await pub.getBlock()).timestamp)
const nonceSpace = (a: Address) => pub.readContract({ address: PWN.revokedNonce, abi: revokedNonceAbi, functionName: 'currentNonceSpace', args: [a] })
const loanIdFrom = (r: any) => (parseEventLogs({ abi: loanAbi, logs: r.logs, eventName: 'LOANCreated' })[0] as any).args.loanId as bigint
const status = (id: bigint) => pub.readContract({ address: PWN.loan, abi: loanAbi, functionName: 'getLOANStatus', args: [id] })
const debtOf = (id: bigint) => pub.readContract({ address: PWN.loan, abi: loanAbi, functionName: 'getLOANDebt', args: [id] })
async function warpTo(t: number) { await test.setNextBlockTimestamp({ timestamp: BigInt(t) }); await test.mine({ blocks: 1 }) }
async function stateOf(id: bigint): Promise<InstallmentsLoanState> {
  const info = await getLoan(pub as any, id)
  if (!info.installments) throw new Error(`loan ${id} has no installments state`)
  return info.installments
}

// Fork-only: write USDC balance directly (FiatToken balances mapping lives in slot 9).
async function setUsdc(a: Address, amount: bigint) {
  const slot = keccak256(encodeAbiParameters(parseAbiParameters('address,uint256'), [a, 9n]))
  await test.setStorageAt({ address: USDC, index: slot, value: toHex(amount, { size: 32 }) })
}

const OFFER_TERMS = {
  collateralAddress: WETH, creditAddress: USDC,
  feedIntermediaryDenominations: [DENOMINATION.USD], feedInvertFlags: [false, true], // USDC→USD, then USD→ETH via the inverted ETH/USD feed
  loanToValue: ltvFromPercent(50), interestAPR: aprFromPercent(10),
  duration: parseDuration('30d'), postponement: parseDuration('7d'), minCreditAmount: parseUnits('100', 6),
}

async function main() {
  for (const a of [lender, borrower, third]) await test.setBalance({ address: a.address, value: parseUnits('100', 18) })
  await setUsdc(lender.address, parseUnits('100000', 6))
  await setUsdc(third.address, parseUnits('100000', 6))
  await setUsdc(borrower.address, parseUnits('10000', 6))
  await send(B, { address: WETH, abi: erc20, functionName: 'deposit', value: parseUnits('30', 18) })

  /* 1. Constants and hashing */
  console.log('1. constants and hashing')
  const [name, version] = await pub.readContract({ address: product, abi: installmentsAbi, functionName: 'nameAndVersion' })
  ok(name === INSTALLMENTS_DOMAIN.name && version === INSTALLMENTS_DOMAIN.version, `product is "${name}" ${version}`)
  ok(await pub.readContract({ address: PWN.loan, abi: loanAbi, functionName: 'VERSION' }) === '1.5', 'PWNLoan.VERSION() == "1.5"')
  ok(await pub.readContract({ address: product, abi: installmentsAbi, functionName: 'MAX_INTERMEDIARY_DENOMINATIONS' }) === 4n, 'MAX_INTERMEDIARY_DENOMINATIONS == 4')
  const t0 = await now()
  const offer = buildInstallmentsProposal({
    ...OFFER_TERMS, isProposerLender: true, nonceSpace: await nonceSpace(lender.address),
    availableCreditLimit: parseUnits('5000', 6), expiration: t0 + 7 * 86400,
  }, { now: t0, chainId })
  const structOnchain = await pub.readContract({ address: product, abi: installmentsAbi, functionName: 'hashProposalTypedData', args: [encodeProposal(offer)] })
  ok(structOnchain === proposalStructHash(offer), 'proposalStructHash == product.hashProposalTypedData (standard EIP-712 struct hash)')
  const offerHash = proposalHash(chainId, offer)
  const onchainHash = await pub.readContract({ address: PWN.loan, abi: loanAbi, functionName: 'hashProposal', args: [product, encodeProposal(offer)] })
  ok(offerHash === onchainHash, `proposalHash == PWNLoan.hashProposal (${offerHash.slice(0, 10)}…)`)
  ok(onchainHash === await pub.readContract({ address: PWN.loan, abi: loanAbi, functionName: 'hashProposal', args: [product, encodeProposalData(offer, 123n)] }),
    'hashProposal ignores the appended acceptor values')
  const domain = { ...INSTALLMENTS_DOMAIN, chainId, verifyingContract: product }
  const standard = hashTypedData({ domain, types: PROPOSAL_TYPES, primaryType: 'Proposal', message: offer as any })
  const withSalt = hashTypedData({ domain: { ...domain, salt: zeroHash }, types: PROPOSAL_TYPES, primaryType: 'Proposal', message: offer as any })
  ok(standard !== offerHash && withSalt !== offerHash, 'standard EIP-712 digests (with or without a salt) differ: the domain type declares a salt that is never encoded, so eth_signTypedData_v4 cannot sign a v1.5 proposal')

  /* 2. On-chain multi-use OFFER: publish, find, check, accept */
  console.log('2. on-chain offer: makeProposalAcceptable -> findProposals -> checkProposal -> create')
  console.log((await describeProposal(pub as any, chainId, offer, { proposer: lender.address, quoteCreditAmount: parseUnits('1000', 6) })).replace(/^/gm, '    '))
  const publish = makeProposalAcceptableTx(chainId, offer)
  const hashTx = await L.sendTransaction({ to: publish.to, data: publish.data })
  const pubReceipt = await pub.waitForTransactionReceipt({ hash: hashTx })
  ok(pubReceipt.status === 'success', 'lender published the offer with makeProposalAcceptable')
  await send(L, { address: USDC, abi: erc20, functionName: 'approve', args: [PWN.loan, offer.availableCreditLimit] }) // exactly the limit
  const found = await findProposals(pub as any, { chainId, proposer: lender.address, fromBlock: pubReceipt.blockNumber })
  ok(found.length === 1 && found[0].proposalHash === offerHash && found[0].live, 'findProposals finds it live from the ProposalAcceptable event')
  ok(JSON.stringify(found[0].proposal, (_k, v) => typeof v === 'bigint' ? v.toString() : v) === JSON.stringify(offer, (_k, v) => typeof v === 'bigint' ? v.toString() : v), 'the decoded event proposal equals the published struct')
  ok(found[0].remainingCredit === offer.availableCreditLimit, 'remainingCredit is the whole limit')

  const credit1 = parseUnits('1000', 6)
  const accept1 = { chainId, proposer: lender.address, proposal: offer, acceptor: borrower.address, creditAmount: credit1 }
  const c1 = await checkProposal(pub as any, accept1)
  ok(!c1.ok && c1.problems.length === 0 && c1.approvalsNeeded.length === 1 && c1.approvalsNeeded[0].token === WETH, 'checkProposal: only the borrower\'s own WETH approval is missing')
  ok(c1.description.startsWith('Approve first'), 'description starts "Approve first"')
  await B.sendTransaction({ to: c1.approvalsNeeded[0].tx.to, data: c1.approvalsNeeded[0].tx.data }).then((h) => pub.waitForTransactionReceipt({ hash: h }))
  const c1b = await checkProposal(pub as any, accept1)
  ok(c1b.ok && c1b.description.startsWith('Ready to accept'), `checkProposal ok after the approval (${c1b.problems.join('; ') || 'no problems'})`)
  console.log(c1b.description.replace(/^/gm, '    '))
  const quote1 = await quoteCollateral(pub as any, chainId, offer, credit1)
  ok(quote1 === c1b.summary.collateral.amount, `quote ${formatTokenAmount(quote1, { symbol: 'WETH', decimals: 18 })} == checkProposal collateral`)
  const wethBefore = await bal(WETH, borrower.address)
  const usdcBefore = await bal(USDC, borrower.address)
  const r1 = await send(B, { address: PWN.loan, abi: loanAbi, functionName: 'create', args: createArgs(accept1) })
  const id1 = loanIdFrom(r1)
  ok(wethBefore - (await bal(WETH, borrower.address)) === quote1, `collateral pulled == quote; loanId ${id1}`)
  ok((await bal(USDC, borrower.address)) - usdcBefore === c1b.summary.borrowerReceives, 'borrower received principal minus fee')
  ok(await pub.readContract({ address: PWN.loanToken, abi: loanTokenAbi, functionName: 'ownerOf', args: [id1] }) === lender.address, 'LOAN token minted to the lender')
  ok(await pub.readContract({ address: PWN.loanToken, abi: loanTokenAbi, functionName: 'loanContract', args: [id1] }) === PWN.loan, 'LOAN token points at PWNLoan v1.5')
  ok(await pub.readContract({ address: PWN.utilizedCredit, abi: utilizedCreditAbi, functionName: 'utilizedCredit', args: [lender.address, offer.utilizedCreditId] }) === credit1, 'utilized credit == 1000 USDC')
  ok(await pub.readContract({ address: PWN.revokedNonce, abi: revokedNonceAbi, functionName: 'isNonceUsable', args: [lender.address, offer.nonceSpace, offer.nonce] }), 'multi-use offer keeps its nonce')
  const c4500 = await checkProposal(pub as any, { ...accept1, creditAmount: parseUnits('4500', 6) })
  ok(c4500.problems.some((x) => x.startsWith('AvailableCreditLimitExceeded')), 'checkProposal flags a fill above the remaining credit limit')
  const cSelf = await checkProposal(pub as any, { ...accept1, acceptor: lender.address })
  ok(cSelf.problems.some((x) => x.startsWith('AcceptorIsProposer')), 'checkProposal flags AcceptorIsProposer')
  ok((await reverts(L, { address: PWN.loan, abi: loanAbi, functionName: 'create', args: createArgs({ ...accept1, acceptor: lender.address }) })) === 'AcceptorIsProposer', 'create reverts AcceptorIsProposer')

  /* 3. Off-chain REQUEST signed over the raw digest */
  console.log('3. off-chain request (raw-digest signature) accepted by a lender')
  const t3 = await now()
  const request = buildInstallmentsProposal({
    ...OFFER_TERMS, isProposerLender: false, nonceSpace: await nonceSpace(borrower.address),
    loanToValue: ltvFromPercent(40), duration: parseDuration('1d'), postponement: parseDuration('1h'), minCreditAmount: parseUnits('500', 6),
    expiration: t3 + 86400,
  }, { now: t3, chainId })
  const reqHash = proposalHash(chainId, request)
  const reqSig = await borrower.sign({ hash: reqHash }) // raw digest: cast wallet sign --no-hash <hash>
  await send(B, { address: WETH, abi: erc20, functionName: 'approve', args: [PWN.loan, parseUnits('2', 18)] }) // the borrower's cap on collateral
  const accept3 = { chainId, proposer: borrower.address, proposal: request, acceptor: third.address, creditAmount: parseUnits('800', 6), signature: reqSig }
  const c3 = await checkProposal(pub as any, accept3)
  ok(c3.approvalsNeeded.length === 1 && c3.approvalsNeeded[0].token === USDC && c3.approvalsNeeded[0].amount === parseUnits('800', 6), 'lender must approve exactly the 800 USDC principal')
  await send(T, { address: USDC, abi: erc20, functionName: 'approve', args: [PWN.loan, parseUnits('800', 6)] })
  const c3b = await checkProposal(pub as any, accept3)
  ok(c3b.ok, `checkProposal ok with the signature (${c3b.problems.join('; ') || 'no problems'})`)
  const id3 = loanIdFrom(await send(T, { address: PWN.loan, abi: loanAbi, functionName: 'create', args: createArgs(accept3) }))
  ok(!(await pub.readContract({ address: PWN.revokedNonce, abi: revokedNonceAbi, functionName: 'isNonceUsable', args: [borrower.address, request.nonceSpace, request.nonce] })), `loan ${id3}: single-use request revoked its nonce`)
  const c3c = await checkProposal(pub as any, { ...accept3, simulate: false })
  ok(c3c.problems.some((x) => x.startsWith('NonceNotUsable')), 'checkProposal flags the used request (NonceNotUsable)')

  /* 4. Multiproposal: one standard EIP-712 signature (any wallet) */
  console.log('4. multiproposal signed with eth_signTypedData_v4')
  const t4 = await now()
  const mk = (ltv: number) => buildInstallmentsProposal({
    ...OFFER_TERMS, isProposerLender: true, loanToValue: ltvFromPercent(ltv), nonceSpace: 0n, expiration: t4 + 86400,
  }, { now: t4, chainId })
  const [mA, mB] = [mk(40), mk(30)]
  mA.nonceSpace = mB.nonceSpace = await nonceSpace(third.address)
  mB.nonce = mA.nonce // same nonce: accepting one (single use) cancels the other
  const tree = multiproposal([proposalHash(chainId, mA), proposalHash(chainId, mB)])
  const mSig = await third.signTypedData(tree.typedData)
  ok(await pub.readContract({ address: PWN.loan, abi: loanAbi, functionName: 'hashMultiproposal', args: [{ multiproposalMerkleRoot: tree.root }] }) === multiproposalHash(tree.root), 'multiproposalHash == PWNLoan.hashMultiproposal')
  await send(T, { address: USDC, abi: erc20, functionName: 'approve', args: [PWN.loan, parseUnits('2000', 6)] })
  const accept4 = { chainId, proposer: third.address, proposal: mB, acceptor: borrower.address, creditAmount: parseUnits('300', 6), signature: mSig, inclusionProof: tree.proofs[1] }
  await send(B, { address: WETH, abi: erc20, functionName: 'approve', args: [PWN.loan, parseUnits('10', 18)] })
  const c4 = await checkProposal(pub as any, accept4)
  ok(c4.ok, `checkProposal ok for leaf 1 of the multiproposal (${c4.problems.join('; ') || 'no problems'})`)
  const id4 = loanIdFrom(await send(B, { address: PWN.loan, abi: loanAbi, functionName: 'create', args: createArgs(accept4) }))
  const c4b = await checkProposal(pub as any, { ...accept4, proposal: mA, inclusionProof: tree.proofs[0], simulate: false })
  ok(c4b.problems.some((x) => x.startsWith('NonceNotUsable')), `loan ${id4}; the sibling with the same nonce is now dead (NonceNotUsable)`)
  const single = mk(45)
  single.nonceSpace = await nonceSpace(third.address)
  const one = multiproposal([proposalHash(chainId, single)])
  ok(one.proofs[0].length === 1 && one.proofs[0][0] === zeroHash, 'one proposal is wrapped with a zero leaf, so its proof is not empty')
  const accept4b = { chainId, proposer: third.address, proposal: single, acceptor: borrower.address, creditAmount: parseUnits('200', 6), signature: await third.signTypedData(one.typedData), inclusionProof: one.proofs[0] }
  ok((await checkProposal(pub as any, accept4b)).ok, 'a single proposal signed as a 1-proposal multiproposal checks ok')
  const id4b = loanIdFrom(await send(B, { address: PWN.loan, abi: loanAbi, functionName: 'create', args: createArgs(accept4b) }))
  ok((await status(id4b)) === LoanStatus.RUNNING, `loan ${id4b} created from a wrapped single proposal`)

  /* 5. Proposals that must not be accepted (create everything before the clock moves: feeds go stale after 1 day) */
  console.log('5. checks: wrong spec, withdrawn, revoked, expired')
  const t5 = await now()
  const specOffer = buildInstallmentsProposal({ ...OFFER_TERMS, isProposerLender: true, nonceSpace: await nonceSpace(lender.address), expiration: t5 + 86400, proposerSpecHash: keccak256('0x01') }, { now: t5, chainId })
  await send(L, { address: PWN.loan, abi: loanAbi, functionName: 'makeProposalAcceptable', args: [product, encodeProposal(specOffer)] })
  const cSpec = await checkProposal(pub as any, { chainId, proposer: lender.address, proposal: specOffer, acceptor: borrower.address, creditAmount: parseUnits('100', 6) })
  ok(cSpec.problems.some((x) => x.startsWith('InvalidProposerSpecHash')), 'checkProposal flags an offer whose proposerSpecHash has no matching spec')
  ok((await reverts(B, { address: PWN.loan, abi: loanAbi, functionName: 'create', args: createArgs({ chainId, proposer: lender.address, proposal: specOffer, acceptor: borrower.address, creditAmount: parseUnits('100', 6) }) })) === 'InvalidProposerSpecHash', 'create reverts InvalidProposerSpecHash')
  await send(L, { address: PWN.loan, abi: loanAbi, functionName: 'makeProposalUnacceptable', args: [proposalHash(chainId, specOffer)] })
  const all = await findProposals(pub as any, { chainId, proposer: lender.address, fromBlock: pubReceipt.blockNumber, all: true })
  ok(all.some((f) => f.proposalHash === proposalHash(chainId, specOffer) && f.reason?.startsWith('withdrawn')), 'findProposals({ all }) reports the withdrawn offer')
  const cWithdrawn = await checkProposal(pub as any, { chainId, proposer: lender.address, proposal: specOffer, acceptor: borrower.address, creditAmount: parseUnits('100', 6), simulate: false })
  ok(cWithdrawn.problems.some((x) => x.startsWith('InvalidSignature')), 'a withdrawn on-chain proposal fails with InvalidSignature')
  // Revoking the nonce kills the multi-use offer from section 2 and any signed copy of it.
  const snap = await test.snapshot()
  await send(L, { address: PWN.revokedNonce, abi: revokedNonceAbi, functionName: 'revokeNonce', args: [offer.nonceSpace, offer.nonce] })
  ok((await checkProposal(pub as any, { ...accept1, simulate: false })).problems.some((x) => x.startsWith('NonceNotUsable')), 'revokeNonce kills the offer (NonceNotUsable)')
  await warpTo(Number(offer.expiration))
  ok((await checkProposal(pub as any, { ...accept1, simulate: false })).problems.some((x) => x.startsWith('Expired')), 'checkProposal flags Expired at expiration')
  await test.revert({ id: snap })
  ok((await checkProposal(pub as any, { ...accept1, creditAmount: parseUnits('100', 6) })).ok, 'after reverting the snapshot the offer is acceptable again')

  /* 5b. A fresh crowdsource vault: pool deposits, the borrower accepts its offer, repayments flow to the vault, depositors redeem.
         Needs the vault's creation bytecode: VAULT_ARTIFACT=<pwn_protocol>/out/PWNCrowdsourceLenderVault.sol/PWNCrowdsourceLenderVault.json (forge build). */
  console.log('5b. crowdsource lender vault lifecycle')
  if (!process.env.VAULT_ARTIFACT) console.log('  - SKIPPED: set VAULT_ARTIFACT to the forge artifact of PWNCrowdsourceLenderVault to deploy one on the fork')
  else {
    const before = await test.snapshot() // undone at the end: this section moves the clock
    const artifact = JSON.parse(readFileSync(process.env.VAULT_ARTIFACT, 'utf8'))
    const t5b = await now()
    const terms = {
      ...OFFER_TERMS, interestAPR: aprFromPercent(8), postponement: BigInt(OFFER_TERMS.postponement), duration: BigInt(parseDuration('60d')),
      minCreditAmount: parseUnits('1000', 6), expiration: BigInt(t5b + 7 * 86400), allowedAcceptor: borrower.address,
    }
    const deployHash = await L.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode.object, args: [PWN.loan, product, AAVE_V3_POOL[chainId], 'Test Vault Share', 'TVS', terms] })
    const deployReceipt = await pub.waitForTransactionReceipt({ hash: deployHash })
    const vault = getAddress(deployReceipt.contractAddress!)
    let v = await getVault(pub as any, vault, { chainId })
    ok(v.genuine && v.stage === 'POOLING' && v.asset === USDC, `vault ${vault} deployed: POOLING, genuine, asset USDC`)
    for (const [w, amt] of [[L, '3000'], [T, '2000']] as const) {
      await w.sendTransaction(approveTx(USDC, parseUnits(amt, 6), vault)).then((h) => pub.waitForTransactionReceipt({ hash: h }))
      await w.sendTransaction(vaultDepositTx(vault, parseUnits(amt, 6), w.account.address)).then((h) => pub.waitForTransactionReceipt({ hash: h }))
    }
    v = await getVault(pub as any, vault, { chainId, holder: lender.address })
    ok(v.totalAssets >= parseUnits('4999.99', 6) && v.holder!.maxWithdraw >= parseUnits('2999.99', 6), `5,000 USDC deposited (supplied to Aave while pooling); total assets ${v.totalAssets}`)
    const vOffer = await findVaultOffer(pub as any, chainId, vault, { fromBlock: deployReceipt.blockNumber })
    ok(vOffer.live && vOffer.proposal.allowedAcceptor === borrower.address, 'findVaultOffer finds the offer the vault published in its constructor')
    const vAccept = { chainId, proposer: vault, proposal: vOffer.proposal, acceptor: borrower.address, creditAmount: parseUnits('4000', 6) }
    const cOther = await checkProposal(pub as any, { ...vAccept, acceptor: third.address, simulate: false })
    ok(cOther.problems.some((x) => x.startsWith('CallerNotAllowedAcceptor')), 'only the allowed borrower may accept (CallerNotAllowedAcceptor)')
    const cv = await checkProposal(pub as any, vAccept)
    ok(cv.ok, `the borrower's check passes with the self-hook spec filled in (${cv.problems.join('; ') || 'no problems'})`)
    const vCreate = await send(B, { address: PWN.loan, abi: loanAbi, functionName: 'create', args: createArgs({ ...vAccept, proposerSpec: cv.proposerSpec }) })
    const vLoan = loanIdFrom(vCreate)
    const loanCreatedBlock = vCreate.blockNumber as bigint
    v = await getVault(pub as any, vault, { chainId, holder: lender.address, loanCreatedBlock })
    ok(v.stage === 'RUNNING' && v.loanId === vLoan, `vault funded loan ${vLoan}: RUNNING`)
    ok(await pub.readContract({ address: PWN.loanToken, abi: loanTokenAbi, functionName: 'ownerOf', args: [vLoan] }) === vault, 'the vault holds the LOAN token')
    ok(v.holder!.maxWithdraw <= parseUnits('1001', 6), `depositors can withdraw only the idle (plus Aave interest) ${v.holder!.maxWithdraw} USDC while it runs`)
    ok((await reverts(T, { address: vault, abi: crowdsourceVaultAbi, functionName: 'deposit', args: [1n, third.address] })) !== '', 'deposits are disabled while RUNNING')
    console.log((await describeVault(pub as any, v)).replace(/^/gm, '    '))
    const idleBefore = await bal(USDC, vault)
    await send(B, { address: USDC, abi: erc20, functionName: 'approve', args: [PWN.loan, parseUnits('5000', 6)] })
    await send(B, { address: PWN.loan, abi: loanAbi, functionName: 'repay', args: [vLoan, parseUnits('500', 6)] })
    ok((await bal(USDC, vault)) - idleBefore === parseUnits('500', 6) && (await getLoan(pub as any, vLoan)).unclaimedRepayment === 0n, 'a repayment goes straight to the vault (its repayment hook): nothing to claim')
    // Fair share: the cash left at acceptance and the repayment, split by shares; the contract alone would allow more.
    const vShares = (a: Address) => pub.readContract({ address: vault, abi: crowdsourceVaultAbi, functionName: 'balanceOf', args: [a] })
    const supply = await pub.readContract({ address: vault, abi: crowdsourceVaultAbi, functionName: 'totalSupply' })
    const repaid = parseUnits('500', 6)
    const expected = async (a: Address) => idleBefore * (await vShares(a)) / supply + repaid * (await vShares(a)) / supply
    const fsL = await lenderClaim(pub as any, vault, lender.address, { chainId, loanCreatedBlock })
    const fsT = await lenderClaim(pub as any, vault, third.address, { chainId, loanCreatedBlock })
    ok(fsL.claimable === await expected(lender.address) && fsT.claimable === await expected(third.address),
      `fair shares are exactly pro rata: ${fsL.claimable} and ${fsT.claimable} base units of ${idleBefore + repaid} in the vault`)
    ok(fsL.claimable < fsL.maxWithdraw, `the contract alone would let the first depositor take ${fsL.maxWithdraw}, more than their fair share`)
    let refused = ''
    await checkedVaultWithdrawTx(pub as any, vault, fsL.claimable + 1n, lender.address, { chainId, loanCreatedBlock }).catch((e) => { refused = (e as Error).message })
    ok(refused.includes('fair share'), 'checkedVaultWithdrawTx refuses one base unit above the fair share')
    const vw = await checkedVaultWithdrawTx(pub as any, vault, 'all', lender.address, { chainId, loanCreatedBlock })
    ok(vw.assets === fsL.claimable, "checkedVaultWithdrawTx 'all' withdraws exactly the fair share")
    await L.sendTransaction(vw.tx).then((h) => pub.waitForTransactionReceipt({ hash: h }))
    const fsL2 = await lenderClaim(pub as any, vault, lender.address, { chainId, loanCreatedBlock })
    const fsT2 = await lenderClaim(pub as any, vault, third.address, { chainId, loanCreatedBlock })
    ok(fsL2.claimable === 0n && fsL2.withdrawn === fsL.claimable && fsT2.claimable === fsT.claimable, "after withdrawing it, nothing more for that depositor; the other's fair share is untouched")
    const v2 = await getVault(pub as any, vault, { chainId, holder: third.address, loanCreatedBlock })
    ok(v2.holder!.fairShare?.claimable === fsT.claimable && (await describeVault(pub as any, v2)).includes('(your fair share)'), 'getVault and describeVault show the fair share')
    // A second repayment, after only one depositor withdrew and time passed: it is split by what each still has in the loan, not by shares.
    const fair = (a: Address) => lenderClaim(pub as any, vault, a, { chainId, loanCreatedBlock })
    const near = (a: bigint, b: bigint, by = 5n) => (a > b ? a - b : b - a) <= by
    await warpTo((await now()) + 10 * 86400)
    await send(B, { address: PWN.loan, abi: loanAbi, functionName: 'repay', args: [vLoan, repaid] })
    const [fsL3, fsT3, shL, shT] = [await fair(lender.address), await fair(third.address), await vShares(lender.address), await vShares(third.address)]
    ok(near(fsL3.claimable, repaid * 3n / 5n, 500_000n) && fsL3.claimable > repaid * shL / (shL + shT) + parseUnits('5', 6), `the depositor who withdrew early still gets about 60% of the next repayment: ${fsL3.claimable}, where a split by shares would give ${repaid * shL / (shL + shT)}`)
    ok(near(fsL3.claimable + fsT3.claimable, await bal(USDC, vault)), 'the fair shares add up to the cash in the vault')
    // Shares sent to a new wallet take the same fraction of the unclaimed amount along.
    const fourth = privateKeyToAccount(generatePrivateKey()).address
    await send(T, { address: vault, abi: parseAbi(['function transfer(address to, uint256 value) returns (bool)']), functionName: 'transfer', args: [fourth, shT / 4n] })
    const [fsT4, fs4, fsL4] = [await fair(third.address), await fair(fourth), await fair(lender.address)]
    ok(near(fs4.claimable, fsT3.claimable / 4n) && near(fsT4.claimable + fs4.claimable, fsT3.claimable) && fsL4.claimable === fsL3.claimable, `a transfer of a quarter of the shares moves a quarter of the fair share (${fs4.claimable}); nobody else's changes`)
    let mismatch = ''
    await lenderClaim(pub as any, vault, lender.address, { chainId, loanCreatedBlock: loanCreatedBlock + 1n }).catch((e) => { mismatch = (e as Error).message })
    ok(mismatch.includes('LOANCreated'), 'a wrong loanCreatedBlock is refused')
    await send(B, { address: PWN.loan, abi: loanAbi, functionName: 'repay', args: [vLoan, 0n] })
    ok((await status(vLoan)) === LoanStatus.DEAD, 'full repayment: the loan is DEAD at once, no claim needed')
    v = await getVault(pub as any, vault, { chainId, holder: third.address })
    ok(v.stage === 'ENDING', 'vault stage ENDING')
    const ended = await lenderClaim(pub as any, vault, third.address, { chainId })
    const out0 = await bal(USDC, third.address)
    await T.sendTransaction(vaultRedeemTx(vault, v.holder!.maxRedeem, third.address)).then((h) => pub.waitForTransactionReceipt({ hash: h }))
    const paid = (await bal(USDC, third.address)) - out0
    ok(ended.stage === 'ENDING' && near(paid, ended.claimable) && paid >= parseUnits('1499.99', 6), `a depositor redeemed all shares for ${paid} USDC base units, what lenderClaim reported`)
    ok((await reverts(L, { address: vault, abi: crowdsourceVaultAbi, functionName: 'withdraw', args: [1n, lender.address, lender.address] })) !== '', 'withdraw is disabled once ENDING: redeem instead')
    const vl = await getVault(pub as any, vault, { chainId, holder: lender.address })
    await send(L, { address: vault, abi: crowdsourceVaultAbi, functionName: 'redeem', args: [vl.holder!.maxRedeem, lender.address, lender.address] })
    ok((await pub.readContract({ address: vault, abi: crowdsourceVaultAbi, functionName: 'totalSupply' })) === shT / 4n, 'all shares redeemed but those sent to the fourth wallet')
    await test.revert({ id: before })
  }

  /* 6. Default and liquidation (loan 3: 1 day, 1 hour postponement, no repayments) */
  console.log('6. default and liquidation')
  const s3 = await stateOf(id3)
  const su3 = safeUntil(s3, await now())
  ok(su3 > await now(), `loan ${id3} is safe without repayment until ${new Date(su3 * 1000).toISOString()}`)
  await warpTo(su3)
  ok((await status(id3)) === LoanStatus.RUNNING, 'still RUNNING at safeUntil')
  await warpTo(su3 + 1)
  ok((await status(id3)) === LoanStatus.DEFAULTED, 'DEFAULTED one second after safeUntil')
  ok((await reverts(B, { address: PWN.loan, abi: loanAbi, functionName: 'repay', args: [id3, 0n] })) === 'LoanNotRunning', 'the borrower can no longer repay (LoanNotRunning)')
  ok((await reverts(B, { address: PWN.loan, abi: loanAbi, functionName: 'liquidate', args: [id3, '0x'] })) === 'LiquidatorNotLoanOwner', 'only the LOAN holder can liquidate (LiquidatorNotLoanOwner)')
  const coll3 = (await getLoan(pub as any, id3)).collateral.amount
  const tBefore = await bal(WETH, third.address)
  await send(T, { address: PWN.loan, abi: loanAbi, functionName: 'liquidate', args: [id3, '0x'] })
  ok((await bal(WETH, third.address)) - tBefore === coll3, `the LOAN holder took all ${formatTokenAmount(coll3, { symbol: 'WETH', decimals: 18 })} of collateral`)
  ok((await status(id3)) === LoanStatus.DEAD, 'the liquidated loan is DEAD')

  /* 7. Interest, debt limit, safeUntil and a partial repayment sized by minimumRepayment */
  console.log('7. installments maths and a partial repayment')
  const s1 = await stateOf(id1)
  ok(s1.debtLimitTangent === credit1 * 10n ** 8n / BigInt(OFFER_TERMS.duration - OFFER_TERMS.postponement), 'debtLimitTangent == principal × 1e8 / (duration − postponement)')
  for (const dt of [0, 3 * 86400, 7 * 86400, 20 * 86400, 30 * 86400]) {
    const t = s1.lastUpdateTimestamp + dt
    const onchain = await pub.readContract({ address: product, abi: installmentsAbi, functionName: 'getDefaultDebtLimit', args: [PWN.loan, id1, BigInt(t)] })
    ok(onchain === debtLimitAt(s1, t), `debtLimitAt(+${formatSeconds(dt)}) == getDefaultDebtLimit: ${onchain}`)
  }
  const su = safeUntil(s1, await now())
  console.log(`    loan ${id1} is safe without repayment until ${new Date(su * 1000).toISOString()} (${formatSeconds(su - s1.lastUpdateTimestamp)} after start)`)
  await warpTo(s1.lastUpdateTimestamp + 3 * 86400 + 5)
  const d3 = await debtOf(id1)
  ok(d3 === debtAt(s1, await now()), `debt after 3 days == debtAt: ${d3}`)
  ok(d3 - credit1 === installmentsInterest(credit1, s1.apr, (await now()) - s1.lastUpdateTimestamp), `interest == installmentsInterest (${d3 - credit1}, whole basis points of principal)`)
  const tRepay = (await now()) + 12
  const until = tRepay + 7 * 86400
  const need = minimumRepayment(s1, tRepay, until)
  ok(need > 0n && isDefaultedAt(s1, until), `without repaying it would default by +7 days; minimumRepayment = ${need}`)
  await send(B, { address: USDC, abi: erc20, functionName: 'approve', args: [PWN.loan, need] })
  await test.setNextBlockTimestamp({ timestamp: BigInt(tRepay) })
  const rr = await B.sendTransaction(repayTx(id1, need)).then((h) => pub.waitForTransactionReceipt({ hash: h }))
  ok(rr.status === 'success', 'partial repay (interest first, then principal)')
  const afterRepay = await getLoan(pub as any, id1)
  ok(afterRepay.unclaimedRepayment === need && afterRepay.pastAccruedInterest === 0n, 'the repayment waits in PWNLoan as unclaimedRepayment; interest was paid first')
  // The minimum keeps the loan safe up to `until` and no further, so look at the boundary in a snapshot and come back:
  // the claim and the full repayment below must not run one second past it.
  const atBoundary = await test.snapshot()
  await warpTo(until)
  ok((await status(id1)) === LoanStatus.RUNNING, 'still RUNNING exactly at the target time')
  console.log((await describeLoan(pub as any, await getLoan(pub as any, id1))).replace(/^/gm, '    '))
  await test.revert({ id: atBoundary })
  const lBefore = await bal(USDC, lender.address)
  await send(L, { address: PWN.loan, abi: loanAbi, functionName: 'claimRepayment', args: [id1] })
  ok((await bal(USDC, lender.address)) - lBefore === need, 'lender claimed exactly the repayment')
  ok((await reverts(L, { address: PWN.loan, abi: loanAbi, functionName: 'claimRepayment', args: [id1] })) === 'NothingToClaim', 'a second claim reverts NothingToClaim')

  /* 8. Full repayment and claim: REPAID -> DEAD, LOAN burned */
  console.log('8. full repayment and claim')
  const full = await debtOf(id1)
  await send(B, { address: USDC, abi: erc20, functionName: 'approve', args: [PWN.loan, full + full / 1000n] }) // a margin: interest grows until inclusion
  const wBefore = await bal(WETH, borrower.address)
  await send(B, { address: PWN.loan, abi: loanAbi, functionName: 'repay', args: [id1, 0n] }) // 0 = the whole debt at execution
  ok((await status(id1)) === LoanStatus.REPAID, 'status REPAID (3) until the LOAN holder claims')
  ok((await bal(WETH, borrower.address)) - wBefore === quote1, 'the borrower got all the collateral back')
  await send(L, { address: PWN.loan, abi: loanAbi, functionName: 'claimRepayment', args: [id1] })
  ok((await status(id1)) === LoanStatus.DEAD, 'status DEAD after the claim')
  ok((await reverts(L, { address: PWN.loanToken, abi: loanTokenAbi, functionName: 'ownerOf', args: [id1] })) !== '', 'the LOAN token was burned')

  /* 9. The deployed crowdsource vault's offer (read only). Needs archive state and logs: set ARCHIVE_RPC if the fork's upstream lacks them. */
  console.log('9. crowdsource vault offer')
  try {
    const archive = createPublicClient({ chain, transport: http(process.env.ARCHIVE_RPC ?? RPC, { timeout: 60_000 }) })
    const vo = await findVaultOffer(archive as any, chainId, VAULT) // bisects getCode for the deployment block, then reads its event
    ok(vo.blockNumber > 0n, `the vault published its offer in its deployment block ${vo.blockNumber}`)
    ok(vo.proposal.proposerSpecHash === lenderSpecHash(selfHookLenderSpec(VAULT)), 'its proposerSpecHash is the vault as its own create and repayment hook')
    console.log((await describeVault(pub as any, await getVault(pub as any, VAULT, { chainId }))).replace(/^/gm, '    '))
    const vaultLoan = await pub.readContract({ address: VAULT, abi: crowdsourceVaultAbi, functionName: 'loanId' })
    const cv = await checkProposal(pub as any, { chainId, proposer: VAULT, proposal: vo.proposal, acceptor: borrower.address, creditAmount: vo.proposal.minCreditAmount, simulate: false })
    ok(cv.proposerSpec !== undefined && !cv.problems.some((x) => x.startsWith('InvalidProposerSpecHash')), 'checkProposal fills in the vault spec by itself')
    ok(vaultLoan === 0n || cv.problems.some((x) => x.startsWith('NonceNotUsable') || x.startsWith('Expired')), `the vault already funded loan ${vaultLoan}, so its single-use offer is used`)
    if (vaultLoan !== 0n) {
      // A real Bordel lender's fair share: what it derives for the start of the loan is checked against the chain's state then.
      const BORDEL_LENDER = getAddress('0x537e0C85Ca9fD164B2f28cf4992420b53Fe65D02') // the largest depositor at acceptance
      const fs = await lenderClaim(archive as any, VAULT, BORDEL_LENDER, { chainId }) // finds the LOANCreated block itself
      ok(fs.loanCreatedBlock === 24_583_429n, `lenderClaim found loan ${vaultLoan}'s LOANCreated block ${fs.loanCreatedBlock}`)
      const then = { blockNumber: fs.loanCreatedBlock }
      const [supplyThen, sharesThen, cashThen] = await Promise.all([
        archive.readContract({ address: VAULT, abi: crowdsourceVaultAbi, functionName: 'totalSupply', ...then }),
        archive.readContract({ address: VAULT, abi: crowdsourceVaultAbi, functionName: 'balanceOf', args: [BORDEL_LENDER], ...then }),
        archive.readContract({ address: USDC, abi: erc20, functionName: 'balanceOf', args: [VAULT], ...then })])
      ok(fs.initialTotalShares === supplyThen && fs.initialUserShares === sharesThen && fs.initialLiquidAssets === cashThen,
        `the events since acceptance lead back to the shares and cash at block ${fs.loanCreatedBlock} exactly; the Bordel lender's fair share is ${fs.claimable}`)
      ok(fs.claimable <= fs.maxWithdraw && fs.claimable <= fs.liquidAssets, `it is within the contract's limit ${fs.maxWithdraw} and the vault's cash ${fs.liquidAssets}`)
    }
  } catch (x) {
    if ((x as Error).message.startsWith('ASSERT')) throw x
    console.log(`  - SKIPPED: the RPC has no archive state or logs (${(x as Error).message.split('\n')[0].slice(0, 120)}). Set ARCHIVE_RPC to an archive endpoint.`)
  }

  /* 10. Units and builder validation */
  console.log('10. units and builders')
  ok(aprFromPercent(10) === 1000n && aprFromPercent('12.5') === 1250n, 'aprFromPercent: 4 decimals (10% = 1000)')
  ok(ltvFromPercent(50) === 5000n, 'ltvFromPercent(50) == 5000')
  { // calculateLenderClaim: an interest-free loan of 100,000 from A, B (10% each) and C, and two repayments of 10,000
    const [A, B, C, D] = ['a1', 'b2', 'c3', 'd4'].map((x) => `0x${x.padStart(40, '0')}` as Address)
    const at = (n: number) => ({ blockNumber: BigInt(n), logIndex: 0 })
    const repayments = [{ ...at(10), amount: 10_000n, newPrincipal: 90_000n, timestamp: 2 }, { ...at(30), amount: 10_000n, newPrincipal: 80_000n, timestamp: 3 }]
    const took = (owner: Address, assets: bigint, n = 20) => ({ ...at(n), owner, assets, shares: assets })
    const claim = (owner: Address, o: { withdrawals?: ReturnType<typeof took>[]; transfers?: { from: Address; to: Address; shares: bigint; blockNumber: bigint; logIndex: number }[]; max?: bigint } = {}) => {
      const { withdrawals = [], transfers = [], max = 10n ** 9n } = o
      const shares = new Map([[A, 10_000n], [B, 10_000n], [C, 80_000n], [D, 0n]])
      for (const w of withdrawals) shares.set(w.owner, shares.get(w.owner)! - w.shares)
      for (const t of transfers) { shares.set(t.from, shares.get(t.from)! - t.shares); shares.set(t.to, shares.get(t.to)! + t.shares) }
      return calculateLenderClaim({ owner, repayments, withdrawals, transfers, currentShares: shares, onChainMaxWithdraw: max, loan: { principal: 100_000n, apr: 0n, startTimestamp: 1 },
        currentTotalShares: [...shares.values()].reduce((x, y) => x + y, 0n), currentLiquidAssets: 20_000n - withdrawals.reduce((x, w) => x + w.assets, 0n) })
    }
    const pair = (o: Parameters<typeof claim>[1]) => `${claim(A, o).claimable}/${claim(B, o).claimable}`
    ok(pair({}) === '2000/2000' && pair({ withdrawals: [took(B, 1_000n)] }) === '2000/1000', 'fair share: withdrawing between repayments changes neither lender\'s total')
    const over = claim(B, { withdrawals: [took(B, 1_500n)] })
    ok(pair({ withdrawals: [took(B, 1_500n)] }) === '2000/500' && over.withdrawn === 1_500n && over.cumulativeEntitlement === 2_000n, 'fair share: later repayments first make up for taking too much directly')
    const moved = { transfers: [{ ...at(20), from: B, to: D, shares: 5_000n }] }
    ok(claim(D, moved).claimable === 1_000n && pair(moved) === '2000/1000', 'fair share: half of the shares take half of the unclaimed amount along')
    const escape = { withdrawals: [took(B, 1_500n)], transfers: [{ ...at(25), from: B, to: D, shares: 8_500n }] }
    ok(claim(D, escape).claimable === 500n && claim(B, escape).claimable === 0n, 'fair share: moving to a new wallet does not reset an over-withdrawal')
    ok(claim(A, { max: 20n }).claimable === 20n, "fair share: capped by the contract's maxWithdraw")
  }
  let e = ''
  try { ltvFromPercent(101) } catch (x) { e = (x as Error).message }
  ok(e.includes('InvalidLoanToValue'), 'ltvFromPercent rejects LTV above 100%')
  ok(parseAmount('1500.5', 6) === 1500500000n, 'parseAmount exact')
  try { parseAmount('0.0000001', 6); e = '' } catch (x) { e = (x as Error).message }
  ok(e.includes('more than 6 decimal places'), 'parseAmount throws instead of rounding')
  try {
    buildInstallmentsProposal({ ...OFFER_TERMS, isProposerLender: true, nonceSpace: 0n, postponement: OFFER_TERMS.duration, minCreditAmount: 0n, feedInvertFlags: [false], expiration: 1 }, { now: 2, chainId })
    e = ''
  } catch (x) { e = (x as Error).message }
  ok(['PostponementBiggerThanDuration', 'MinCreditAmountNotSet', 'ChainlinkInvalidInputLenghts', 'Expired'].every((n) => e.includes(n)), 'the builder lists every problem')
  // minimumRepayment against a brute-force search on random states, for a repayment landing anywhere in its window
  for (let i = 0; i < 200; i++) {
    const window = i % 2 ? 600 : 0 // high APRs in the windowed half, so interest steps fall inside the window
    const P = BigInt(1 + Math.floor(Math.random() * 1e9)) * 1000n
    const dur = 3600 + Math.floor(Math.random() * 90 * 86400)
    const pp = Math.floor(Math.random() * dur)
    const start = 1_800_000_000
    const s: InstallmentsLoanState = { principal: P, pastAccruedInterest: BigInt(Math.floor(Math.random() * 1e6)), lastUpdateTimestamp: start, apr: BigInt(Math.floor(Math.random() * (window ? 50_000 : 5000))), defaultTimestamp: start + dur, debtLimitTangent: P * 10n ** 8n / BigInt(dur - pp) }
    const nowT = start + Math.floor(Math.random() * dur * 0.5)
    const untilT = nowT + Math.floor(Math.random() * (start + dur - nowT))
    const x = minimumRepayment(s, nowT, untilT, window)
    // the loan after repaying y at landing time t, as PWNLoan._repay leaves it
    const after = (y: bigint, t: number): InstallmentsLoanState => {
      const interest = debtAt(s, t) - s.principal
      return y === 0n ? s : { ...s, lastUpdateTimestamp: t, pastAccruedInterest: y < interest ? interest - y : 0n, principal: s.principal - (y > interest ? y - interest : 0n) }
    }
    const landings = Array.from({ length: Math.min(window, untilT - nowT) + 1 }, (_, k) => nowT + k)
    const safe = (y: bigint) => landings.every((t) => y > debtAt(s, t) ? true : !isDefaultedAt(after(y, t), untilT)) // y above the debt: repay(id, 0) instead
    if (!safe(x) || (x > 0n && safe(x - 1n))) throw new Error(`minimumRepayment wrong for ${JSON.stringify(s, (_k, v) => typeof v === 'bigint' ? v.toString() : v)} now ${nowT} until ${untilT} window ${window}: ${x}`)
  }
  ok(true, 'minimumRepayment is the exact minimum on 200 random loans, landing at now or anywhere in a 600 s window')
  console.log('\nREHEARSAL OK')
}


main().catch((e) => { console.error(e); process.exit(1) })
