---
name: pwn-protocol-v1-3
description: Interact with PWN protocol v1.3, the live peer-to-peer lending contracts (PWNSimpleLoan plus the Simple, List, Elastic, Elastic Chainlink and Dutch Auction proposal contracts) on Ethereum and 13 other EVM chains. Use when an agent must create, sign (EIP-712 or multiproposal) or publish on-chain a PWN loan offer or request; find, check or accept a proposal; compute collateral, interest or repayment; repay, claim, extend, refinance or revoke PWN v1.3 loans and nonces; decode PWN reverts; integrate with viem, Foundry cast or the PWNDAO pwn-sdks; or explain how PWN v1.3 works (the loan lifecycle and statuses, proposal types, interest, fee and refinancing rules, custom errors). For PWNLoan v1.5 and its Installments product, use pwn-protocol-v1-5 instead.
license: MIT
compatibility: Needs network access to an EVM JSON-RPC endpoint. The scripts need Node.js 22.18+ with viem 2, or Foundry (cast) and jq.
metadata:
  protocol-version: "1.3"
  source-repo: PWNDAO/pwn_protocol
---

# PWN protocol v1.3

PWN is peer-to-peer lending with fixed terms. There are no pools, no interest-rate curve and no price liquidations.

- A **proposal** is signed or posted by one party:
  - an **offer** (`isOffer = true`) when the proposer is the **lender**;
  - a **request** (`isOffer = false`) when the proposer is the **borrower**.
- Anyone allowed can accept a proposal by calling `PWNSimpleLoan.createLOAN`. That call:
  - escrows the collateral in the loan contract;
  - sends the credit (any ERC-20) to the borrower;
  - mints an ERC-721 **LOAN token** to the lender.
- The borrower repays the full debt before `defaultTimestamp` and gets the collateral back. Otherwise the LOAN holder claims the collateral.

This skill covers **v1.3**: the [`v1.3.1` release](https://github.com/PWNDAO/pwn_protocol/tree/v1.3.1) of `PWNDAO/pwn_protocol`, its final v1.3 state. Read v1.3 source at that tag, not on `master`, which now holds v1.5. One exception: on Ethereum mainnet, `PWNSimpleLoanElasticChainlinkProposal` was deployed from the earlier [`v1.3` tag](https://github.com/PWNDAO/pwn_protocol/tree/v1.3), where `MAX_INTERMEDIARY_DENOMINATIONS` is 2 instead of 4. No other contract source differs between the two tags.

**PWN v1.5** (`PWNLoan` at `0xc58791ec351349a82036aE712976109C10e34217` with the Installments product, and crowdsource lender vaults) is a different contract set: use the `pwn-protocol-v1-5` skill for it. Both versions share the LOAN token and `PWNRevokedNonce`; `PWNLOAN.loanContract(id)` tells which loan contract a LOAN id belongs to.

**Last verified:** 2026-12-04, by running `scripts/rehearsal.ts` on an Ethereum mainnet fork and reading mainnet state; on 2026-12-10, `MAX_INTERMEDIARY_DENOMINATIONS` was read on every chain with an Elastic Chainlink proposal. The feeds and pool adapters that the references list "when last verified" are a snapshot from that check: confirm them on-chain before relying on them. To refresh the skill, copy `deployments/protocol/v1.3.json` from `PWNDAO/pwn_protocol` (default branch: that file lists only v1.3 deployments) over `assets/deployments.json`, rerun the rehearsal and update this line. Check that `PWNSimpleLoan.VERSION()` returns `"1.3"`.

The public docs (dev-docs.pwn.xyz) mix in v1.2 material (permits) and v1.4 material (`acceptorController`). Where they disagree with this skill or the Solidity source, the source wins. See [references/sdk-api-docs.md](references/sdk-api-docs.md#docs-vs-v13).

**Paths:** `scripts/`, `references/` and `assets/` are relative to this skill's directory, the folder that holds this `SKILL.md`, not your working directory. Run `node <skill dir>/scripts/pwn-cli.ts`, and import `<skill dir>/scripts/pwn-v1.3.ts` by path (or copy it next to your script: it needs only `viem@2`). Don't use a copy from anywhere else. The source is [PWNDAO/agent-skills](https://github.com/PWNDAO/agent-skills).

## Contracts (same address on every chain unless noted)

| Contract | Address | Role |
|---|---|---|
| `PWNSimpleLoan` | `0x719A69d0dc67bd3Aa7648D4694081B3c87952797` | The entry point (`createLOAN`, `repayLOAN`, `claimLOAN`, `extendLOAN`). It is also the vault. **Every ERC-20/721/1155 approval goes here.** |
| `PWNSimpleLoanSimpleProposal` v1.3 | `0xe624E7D33baC728bE2bdB606Da0018B6E05A84D9` | Fixed collateral and credit. |
| `PWNSimpleLoanListProposal` v1.3 | `0x7160Ec33788Df9AFb8AAEe777e7Ae21151B51eDd` | Any NFT id from a whitelist (merkle root) or a whole collection. |
| `PWNSimpleLoanElasticProposal` v1.1 | `0xeC6390D4B22FFfD22E5C5FDB56DaF653C3Cd0626` | The acceptor picks the credit amount; collateral follows a fixed ratio. |
| `PWNSimpleLoanElasticChainlinkProposal` v1.0 | **per chain**, see [assets/deployments.json](assets/deployments.json) (mainnet `0xBA58E16BE93dAdcBB74a194bDfD9E5933b24016B`) | The acceptor picks the credit amount; collateral = Chainlink value / LTV. |
| `PWNSimpleLoanDutchAuctionProposal` v1.1 | `0x1b1394F436cAeaE139131E9bca6f5d5A2A7e1369` | The credit amount moves linearly over time. |
| `PWNLOAN` (ERC-721) | `0x4440C069272cC34b80C7B11bEE657D0349Ba9C23` | Lender position. Transferable; the holder receives repayment or the collateral. |
| `PWNRevokedNonce` | `0x972204fF33348ee6889B2d0A3967dB67d7b08e4c` | Nonce spaces and revocation. |
| `PWNUtilizedCredit` | `0x8E6F44DEa3c11d69C63655BDEcbA25Fa986BCE9D` | Used credit of multi-use proposals per `(proposer, utilizedCreditId)`. |
| `PWNConfig` | `0xd52a2898d61636bB3eEF0d145f05352FF543bdCC` | `fee()` in bps (max 1000), pool adapters, state-fingerprint computers. |
| `PWNHub` | `0x37807A2F031b3B44081F4b21500E5D70EbaDAdd5` | Access tags. A proposal contract is valid only if it has the `PWN_LOAN_PROPOSAL` tag. |

**Chains:**
- Ethereum 1, Optimism 10, BSC 56, Gnosis 100, Polygon 137, Sonic 146, Base 8453, Arbitrum 42161, Celo 42220, Linea 59144 and Sepolia 11155111 have the full set.
- Unichain 130, World Chain 480 and Ink 57073 have **no Elastic Chainlink proposal**.
- `deployments.json` also lists:
  - Cronos 25, outside the README's chain list, with the loan and every proposal except Elastic Chainlink. Verify on-chain before using it.
  - Unichain Sepolia 1301, with **no loan or proposal contracts** (zero addresses). Do not use it.
- `proposalContract()` in `scripts/pwn-v1.3.ts` throws for chains outside `V1_3_CHAINS`.
- The protocol fee (`config.fee()`, in bps, max 10%) is governable. Always read it: the fee is deducted from the credit the borrower receives, but the borrower still owes the full principal.

## Units (the most common source of bugs)

| Field | Unit | Example |
|---|---|---|
| Token amounts | base units | 1000 USDC = `1000000000` |
| `accruingInterestAPR` (uint24) | **2 decimals** | `1000` = 10.00% APR. Max `16_000_000` |
| `loanToValue` (Elastic Chainlink) | **4 decimals** | `7500` = 75% |
| `creditPerCollateralUnit` (Elastic) | credit base units per collateral base unit × **1e38** | 1500 USDC/WETH = `1500e6 * 1e38 / 1e18` |
| `fixedInterestAmount` | credit base units | Owed in full even if the loan is repaid immediately |
| `durationOrDate` (uint32) | `≤ 1e9`: seconds. `> 1e9`: absolute unix timestamp of the loan end | Minimum loan duration is 10 minutes |
| `expiration` (uint40) | unix seconds | The proposal is acceptable while `block.timestamp < expiration` |
| `collateralCategory` | 0 ERC20, 1 ERC721, 2 ERC1155, 3 CryptoKitties | ERC20 must have `id = 0`; ERC721 must have `amount = 0` |

Don't convert units by hand. `scripts/pwn-v1.3.ts` has helpers that throw instead of rounding:
- `aprFromPercent(12.5)` → `1250`;
- `ltvFromPercent(70)` → `7000n`;
- `parseAmount('1500', await tokenDecimals(pub, USDC))`;
- `creditPerCollateralUnit('1500', 6, 18)`;
- `loanDuration(parseDuration('30d'))` or `loanEndsAt(date)`;
- `repaymentAmount(...)` and `feeAmount(...)` to show the human what is owed.

## Safety rules

1. **Every transaction moves real funds.** Before you sign or send on a live chain, show the human the terms in human units and get their confirmation, unless they explicitly authorized that exact action.
   - Before signing or publishing, show `describeProposal(pub, kind, proposal)`, or `description` from `pwn-cli.ts build`.
   - Before accepting, show `check.description` from `checkProposal`, or `description` from `pwn-cli.ts check`.
   - Both state the roles, amounts in token units, interest, loan length, validity and fee. Never show raw base units to the human.
   - **Authorizing a deal covers the exact approval it needs.** When the human has authorized publishing a proposal or accepting one, send the `approve` to `PWNSimpleLoan` for exactly what that deal draws without asking again. Without it, the authorized deal cannot happen. An approval beyond that needs its own confirmation: unlimited, larger than the deal, or for another asset.
2. **Rehearse on a fork first:** `anvil --fork-url $RPC`, then run your flow against `http://127.0.0.1:8545`. Before any real accept, `eth_call`/simulate the `createLOAN`.
3. **Verify addresses** against [assets/deployments.json](assets/deployments.json) or on-chain (`VERSION()`, and `PWNHub.hasTag(addr, keccak256("PWN_LOAN_PROPOSAL"))`). Never trust a `loanContract` or `proposalContract` address taken from someone else's proposal data.
   - **Identify tokens by address, never by symbol.** The contracts accept any token, a fake token can call itself USDC, and the summaries print each token's own symbol. Check the address against the issuer or a token list; the PWN app's verified badge is an off-chain filter.
4. **Approve only what the action needs.** An open offer stays fillable as long as your allowance and balance cover it. With an unlimited approval, a forgotten multi-use or never-revoked offer can lend out far more than intended.
5. **Never put private keys on command lines** (`cast --private-key` shows up in `ps`). Use a keystore (`--account`), a hardware wallet, or wallet tooling. Use fresh keys on forks only.
6. **Before signing an off-chain proposal, check `getCode(proposer)`.** If the proposer has code, which includes **EIP-7702-delegated EOAs**, PWN verifies the signature through EIP-1271 `isValidSignature` and not ECDSA. A plain ECDSA signature then fails with `InvalidSignature` unless the delegate accepts it. For contract accounts, prefer the on-chain `makeProposal`.

## Choosing a proposal type

| Need | Type | Acceptor supplies |
|---|---|---|
| One exact deal: fixed collateral (any token, including a specific NFT id) and a fixed credit amount | **Simple** | nothing |
| Lend against any NFT of a collection, or a whitelisted set of ids | **List** (`collateralIdsWhitelistMerkleRoot`, `0x0` = any id) | `collateralId` + merkle proof |
| "Pool-like" ERC-20 offer at a fixed price ratio; many partial fills | **Elastic** | `creditAmount` |
| Same, but priced by Chainlink at acceptance with an LTV | **Elastic Chainlink** | `creditAmount` |
| Let the market find the amount; the price moves over time | **Dutch Auction** | `intendedCreditAmount`, `slippage` |

Field-by-field structs, acceptor values and the maths are in [references/proposal-types.md](references/proposal-types.md).

## Workflow A: publish a proposal

1. Read `currentNonceSpace(proposer)` from `PWNRevokedNonce`. Pick a random `nonce`.
2. Fill the struct. Required values:
   - `loanContract = PWNSimpleLoan`.
   - `proposer` = the signer.
   - **Offers:** `proposerSpecHash = keccak256(abi.encode(sourceOfFunds))`, normally `keccak256(abi.encode(lenderAddress))`. If you leave it `0x0`, **no borrower can ever accept the offer** (`InvalidLenderSpecHash`).
   - **Requests:** `proposerSpecHash = 0x0` (it is not checked).
   - `availableCreditLimit = 0` makes the proposal single use. A value `> 0` makes it multi-use up to that total, tracked under `utilizedCreditId`.
3. Publish it, on-chain or off-chain:

   | | On-chain `makeProposal(proposal)` | Off-chain EIP-712 signature |
   |---|---|---|
   | Cost | gas | free |
   | Signer type | works for EOAs, Safes and 7702 accounts | contract accounts need EIP-1271 |
   | Discovery | emits `ProposalMade(hash, proposer, proposal)`, so anyone can find it | you must hand the struct and signature to the acceptor (PWN's app uses its own backend) |
   | Acceptance | accepted with an empty `signature` | |

4. Approve the asset you will give to **`PWNSimpleLoan`**: lenders approve the credit, borrowers the collateral. This is part of the authorized action (safety rule 1). Keep the balance and allowance in place until the proposal is used up or revoked. `availableCreditLimit` always counts **credit**, even on a request, so never approve it as a collateral amount. The exact amount:
   - **Offers** (the lender approves credit):
     - Simple and List: `creditAmount`;
     - Dutch auction: `maxCreditAmount`;
     - single-use Elastic or Elastic Chainlink: the most you will lend in one acceptance. **The allowance is the only cap** on the amount the borrower picks;
     - multi-use (`availableCreditLimit > 0`), any type: `availableCreditLimit`.
   - **Requests** (the borrower approves collateral; ERC-721 and ERC-1155 use `approve(id)` or `setApprovalForAll` instead of an amount):
     - Simple and List: `collateralAmount` for each acceptance. Multi-use: `collateralAmount × floor(availableCreditLimit / creditAmount)`;
     - Dutch auction: `collateralAmount` for each acceptance. Multi-use: `collateralAmount × floor(availableCreditLimit / minCreditAmount)`;
     - Elastic and Elastic Chainlink: the most collateral you will lock in total. The lender picks the credit amount (at least `minCreditAmount`, and within `availableCreditLimit` if set), and the collateral follows from the price, so **the allowance is the only cap** on the collateral taken. For Elastic, `elasticCollateralAmount(creditAmount, creditPerCollateralUnit)` gives the collateral for a credit amount.

**Done when** the proposal is published (signed, or `ProposalMade` emitted) **and** the proposer's balance and allowance to `PWNSimpleLoan` cover the step 4 amount. This holds for requests too: a borrower's request needs the borrower's **collateral** approval, even though publishing it moves nothing. Without the approval, every acceptance reverts. Don't hand the approval back to the human as a to-do: they authorized the proposal.

Build the struct with a builder: `buildSimpleProposal`, `buildListProposal`, `buildElasticProposal`, `buildElasticChainlinkProposal` or `buildDutchAuctionProposal`.
- A builder throws on anything the contracts would reject: a duration under 10 minutes, `minCreditAmount` 0, a bad Chainlink path, a malformed auction, and so on.
- It sets `proposerSpecHash` for offers, a random nonce, `loanContract`, and a private `utilizedCreditId` for multi-use proposals.

```ts
import { PWN, Category, buildSimpleProposal, proposalTypedData, proposalAbi, revokedNonceAbi, erc20Abi, parseAmount, tokenDecimals,
         aprFromPercent, loanDuration, parseDuration } from '<skill dir>/scripts/pwn-v1.3.ts'
const offer = buildSimpleProposal({
  proposer: lender, isOffer: true,
  nonceSpace: await pub.readContract({ address: PWN.revokedNonce, abi: revokedNonceAbi, functionName: 'currentNonceSpace', args: [lender] }),
  collateralCategory: Category.ERC20, collateralAddress: WETH, collateralAmount: parseAmount('1', 18),
  creditAddress: USDC, creditAmount: parseAmount('1500', await tokenDecimals(pub, USDC)),
  accruingInterestAPR: aprFromPercent(10), durationOrDate: loanDuration(parseDuration('30d')), expiration: nowSec + 7 * 86400,
}, { now: nowSec })   // pass the block time on forks
const signature = await wallet.signTypedData(proposalTypedData('simple', chainId, offer))   // off-chain
// or: await wallet.writeContract({ address: PWN.simpleProposal, abi: proposalAbi('simple'), functionName: 'makeProposal', args: [offer as any] })
await wallet.writeContract({ address: USDC, abi: erc20Abi, functionName: 'approve', args: [PWN.simpleLoan, offer.creditAmount] })   // step 4
```

Show `await describeProposal(pub, 'simple', offer)` to the human and get their OK before signing.

Without TypeScript, `node <skill dir>/scripts/pwn-cli.ts build simple --proposer 0x… --offer --collateral erc20:<WETH> --collateral-amount 1 --credit <USDC> --credit-amount 1500 --apr 10 --duration 30d --rpc $RPC` prints the proposal and its typed data. Sign the typed data with `cast wallet sign --data` or any wallet.

## Workflow B: accept a proposal

1. Get the full proposal struct, plus the signature if it is off-chain or the inclusion proof if it is a multiproposal.
2. **Validate with `checkProposal(pub, { kind, chainId, proposal, acceptor, values, signature })`.**
   - It checks, in the contract's order: the contracts, the hash against `getProposalHash`, the signature (ECDSA, EIP-2098 or EIP-1271), refinancing, expiration, the nonce, `allowedAcceptor`, the acceptor values, the credit limit, the lender spec hash, the duration, and both sides' balances and approvals.
   - It then simulates `createLOAN` from the acceptor.
   - `ok` is true only when `createLOAN` can be sent now. Each problem starts with the contract error it would cause: **don't accept** while there are problems.
   - Your own missing approval is not a problem: it comes back in `approvalsNeeded`, as `{ token, amount, call, text }`, and the description starts "Approve first". Send exactly those approvals (step 3), then run the check again. The simulation runs only after that.
   - Show `description` to the human: plain text in token units, starting "Ready to accept" or "DO NOT ACCEPT". It covers the roles, the amounts, the fee, what the borrower receives, the APR, the amount due at maturity, and every problem and warning. `summary` holds the same data as numbers.
   - The CLI runs the same check: `node <skill dir>/scripts/pwn-cli.ts check proposal.json --acceptor 0x… --signature 0x… --rpc $RPC`. It exits with:
     - 0 when ready: send `createLoan.data` to `createLoan.to`;
     - 3 when only your own approvals are missing: send `approvalsNeeded`, then check again;
     - 1 when there are problems: don't accept;
     - 2 when the input is invalid or the RPC fails: it prints the reason, and nothing was checked.
3. Approve your side to `PWNSimpleLoan`. This is part of the authorized acceptance (safety rule 1). The amount `checkProposal` reports as needed:
   - borrower: the collateral, for Elastic Chainlink with headroom because the price is read at execution;
   - lender: the credit.
4. Call `createLOAN(...createLoanArgs({ kind, chainId, proposal, acceptor, values, signature }))`. The arguments are:
   - `proposalSpec = { proposalContract, proposalData: encodeProposalData(kind, proposal, values), proposalInclusionProof: [] | proof, signature: '0x' | sig }`
   - `lenderSpec = { sourceOfFunds: lender }`. For an offer it must hash to the offer's `proposerSpecHash`.
   - `callerSpec = { refinancingLoanId: 0, revokeNonce: false, nonce: 0 }`. Set `revokeNonce: true, nonce: n` to atomically cancel one of *your own* competing proposals.
   - `extra = '0x'`. It is only emitted in the event.
5. Read the `loanId` from the `LOANCreated` event.

Full recipes, including Elastic Chainlink quoting, List merkle proofs, Dutch auction slippage and multiproposal proofs: [references/accept-and-manage.md](references/accept-and-manage.md).

## Workflow C: manage a loan

| Action | Who | Call | Notes |
|---|---|---|---|
| Inspect | anyone | `getLOAN(id)`, `loanRepaymentAmount(id)` | status: 0 none/closed, 2 running, 3 repaid and awaiting claim, 4 defaulted |
| Repay | anyone; the collateral always goes to the borrower | `repayLOAN(id)` | **Full repayment only.** Must happen **strictly before** `defaultTimestamp`. Approve `loanRepaymentAmount` plus a small buffer, because interest accrues every minute. |
| Claim | LOAN holder only | `claimLOAN(id)` | Status 3: receive principal + interest. Status 4: receive the collateral. |
| Extend | borrower ↔ LOAN holder | one side signs or `makeExtensionProposal`; the **other** side calls `extendLOAN(ext, sig)` | Adds 1–90 days to the existing default date. Optional ERC-20 compensation goes from the borrower to the LOAN holder. Works on defaulted loans that have not been claimed, but the contract does **not** check that the new default date is in the future: if `defaultTimestamp + duration ≤ now`, the loan stays defaulted, the compensation is still paid, and the LOAN holder can claim the collateral. Check this before signing or accepting an extension. |
| Refinance | borrower (accepting an offer) or lender (accepting a borrower's refinance request) | `createLOAN` with `callerSpec.refinancingLoanId = id` | Same borrower, same credit token, identical collateral. The old loan is repaid from the new one; the surplus goes to the borrower and any shortage is pulled from the borrower. |
| Cancel | proposer | `revokeNonce(nonceSpace, nonce)` or `revokeNonces([...])` on `PWNRevokedNonce`; `revokeNonceSpace()` kills **all** proposals | Revoking via a proposal contract (`revokeNonce(nonceSpace, nonce)`) is equivalent. |

**Auto-claim on repayment:**
- If the LOAN token is still held by the **original lender**, repayment is pushed straight to the lender (or back into their pool), and the loan is closed with status 0.
- If the LOAN token was transferred, the funds wait in `PWNSimpleLoan` with status 3 until the holder calls `claimLOAN`.
- If the push fails (for example, the lender is blacklisted for that token), the loan also ends in status 3.

## Gotchas

- **The LOAN token and `PWNRevokedNonce` are shared with v1.2.** A LOAN id can belong to an older loan contract. Check `PWNLOAN.loanContract(id)` is `PWNSimpleLoan` before you read or act on it: for other ids, v1.3's `getLOAN` returns status 0 and `claimLOAN` reverts with `NonExistingLoan`. Nonce revocations apply to every loan contract that uses the registry.
- **Offer + zero `proposerSpecHash`** ⇒ the offer can never be accepted. Requests ignore the field.
- **Published but not approved** ⇒ nobody can accept it. Publishing (signing or `makeProposal`) moves no tokens, but every acceptance pulls the proposer's side through its allowance to `PWNSimpleLoan`: the credit for an offer, the **collateral for a request**. Send the step 4 approval in the same task. `requiredApproval(pub, kind, proposal)` and the last lines of `describeProposal` / `pwn-cli.ts build` say what is still missing.
- Proposals are checked against the proposer's **current** nonce space. After `revokeNonceSpace()`, sign new proposals with the new space.
- Proposals that share a nonce form an exclusive group: a single-use acceptance revokes the nonce and so kills the siblings. Multi-use (`availableCreditLimit > 0`) acceptances **do not** revoke the nonce.
- Utilized credit never goes down: repayment does not refill an offer's limit.
- `AcceptorIsProposer`: you cannot accept your own proposal, even from a fork test account.
- **Elastic and Elastic Chainlink revert with `MinCreditAmountNotSet` if `minCreditAmount == 0`.**
- **Elastic Chainlink:**
  - `feedInvertFlags.length == feedIntermediaryDenominations.length + 1`, and at most 4 intermediaries, but **at most 2 on Ethereum mainnet**. Pass `{ chainId }` to the builder: it applies the chain's limit (`MAX_INTERMEDIARY_DENOMINATIONS`).
  - Feeds older than 1 day revert. On L2s the sequencer must have been up for more than 10 minutes.
  - Only pairs registered in **PWN's own feed registry** (`0x8D5e90706E52a52853dA9A14fA1c63889a412851`, `getFeed(base, quote)`) work, not every Chainlink feed.
  - Collateral is computed **at acceptance** from live prices.
  - See [references/chainlink.md](references/chainlink.md).
- **Dutch auction:**
  - `auctionDuration` must be in whole minutes, at least 1 minute, and `max > min`.
  - The proposal has no `expiration` field: it expires at `auctionStart + auctionDuration + 1 min`.
  - The amount steps once per minute, and the acceptor's `[intended, intended ± slippage]` window must contain it at execution.
  - Never pass a huge `slippage` (such as the uint256 maximum) to mean "any amount": `intended − slippage` (request) or `intended + slippage` (offer) then over- or underflows, and the call reverts with panic 0x11 instead of `InvalidCreditAmount`. For no bound, use `intended − minCreditAmount` on a request or `maxCreditAmount − intended` on an offer. `dutchAuctionValues` always returns values in range.
- **A List offer on the TokenBundler with root `0x0` accepts any bundle**, including bundles of worthless tokens. Whitelist specific bundle ids and read their contents with `tokensInBundle(id)`. See [references/app-concepts.md](references/app-concepts.md#bundles-tokenbundler).
- **`utilizedCreditId` has no token key.** `PWNUtilizedCredit` adds raw base units per `(proposer, id)`. Share an id only between offers with the same credit token: across USDC (6 decimals) and DAI (18), the limit is meaningless.
- **List merkle leaf** = `keccak256(abi.encodePacked(uint256 id))`, a single hash with sorted-pair tree hashing. The leaf format differs from OpenZeppelin `StandardMerkleTree`, which uses a double-hashed `abi.encode` leaf.
- **Multiproposal** EIP-712 domain is `{ name: "PWNMultiproposal" }` only, with no version, chainId or verifyingContract. Its leaves are full proposal hashes. One signature can cover proposals on different chains and proposal contracts.
- Fee-on-transfer and rebasing tokens fail vault balance checks (`IncompleteTransfer`). USDT-style tokens that return no bool work.
- On a fork, warping more than 1 day makes every Chainlink feed stale. Create Elastic Chainlink loans before warping.
- Anvil's default accounts are EIP-7702-delegated on mainnet, so off-chain signatures from them fail on a mainnet fork. Use fresh keys.

## Tools in this skill

- [scripts/pwn-v1.3.ts](scripts/pwn-v1.3.ts): a self-contained viem helper. It needs only `viem@2` and provides:
  - addresses, EIP-712 domains and types for all 5 proposal types, the extension and the multiproposal;
  - unit helpers (`aprFromPercent`, `ltvFromPercent`, `parseAmount`, `tokenDecimals`, `creditPerCollateralUnit`, `parseDuration`, `loanDuration`, `loanEndsAt`, `repaymentAmount`, `feeAmount`);
  - validated builders for every proposal type (`buildSimpleProposal` and so on);
  - `checkProposal` (the pre-accept checklist plus a simulation), `createLoanArgs` and `createLoanCalldata`;
  - `requiredApproval`, the approval a proposer still owes after publishing (step 4);
  - `describeProposal` and `checkProposal(...).description`, plain-language terms for the human, plus `formatTokenAmount` and `tokenInfo`;
  - `dutchAuctionCreditAt` and `dutchAuctionValues`;
  - `proposalHash`, `encodeProposalData`, `lenderSpecHash`, `isValidSignatureNow`;
  - merkle helpers, JSON helpers (`proposalFromJson`, `proposalTypedDataJson`);
  - ABIs with every v1.3 custom error, so viem decodes reverts by name.
- [scripts/pwn-cli.ts](scripts/pwn-cli.ts): a command line over the helper for agents that don't write TypeScript.
  - `build` creates and validates a proposal and prints it with its typed data.
  - `check` runs `checkProposal` and prints `createLOAN` calldata.
  - `decode-error` names a PWN revert.
  - It never holds keys: sign with any wallet or `cast`, and send with any tool.
- [scripts/rehearsal.ts](scripts/rehearsal.ts): an end-to-end run on an anvil mainnet fork of every proposal type, repay, claim, extend, default, refinancing (by a new lender and by the current LOAN holder), the common reverts, the unit helpers, the builders and `checkProposal`. It asserts balances and that the local hashes match the on-chain `getProposalHash`. Use it as worked examples.
- [scripts/cast-flow.sh](scripts/cast-flow.sh): a Simple offer with Foundry only (`cast wallet sign --data`, `cast send createLOAN`).
- [scripts/cli-flow.sh](scripts/cli-flow.sh): the CLI with Foundry: `build`, sign with `cast`, `check`, `cast send` the printed calldata.
- [assets/deployments.json](assets/deployments.json): addresses per chain id.
- [assets/abi/](assets/abi/): full ABIs of the v1.3 contracts.
  - Use them with clients other than the viem helper (web3.py, ethers, other languages), or to decode arbitrary calldata and events. In TypeScript, use `scripts/pwn-v1.3.ts`.
  - To regenerate one, run `forge inspect <Contract> abi --json` in a checkout of `PWNDAO/pwn_protocol`.

## References

- [references/protocol.md](references/protocol.md): architecture, the loan lifecycle and state machine, interest, fee and settlement maths, refinancing and auto-claim rules, pool-sourced lending, events, constants.
- [references/proposal-types.md](references/proposal-types.md): every struct field, typehash, EIP-712 domain, acceptor values and the pricing formula per type.
- [references/signing.md](references/signing.md): hashing, EIP-712 for wallets and cast, multiproposals, EIP-1271/7702, on-chain proposals, nonces and credit limits, discovering proposals.
- [references/accept-and-manage.md](references/accept-and-manage.md): pre-accept checklist and code for accept, repay, claim, extend, refinance, revoke and reading loans.
- [references/chainlink.md](references/chainlink.md): feed paths, denominations, registry, staleness and quoting.
- [references/errors.md](references/errors.md): every custom error with its selector, cause and fix.
- [references/app-concepts.md](references/app-concepts.md): PWN app and docs terms mapped to v1.3 fields (Fixed APR, LTV, borrowing offer, multi-asset commitment…), strategies and curators, Pool Hooks, bundles, token verification.
- [references/sdk-api-docs.md](references/sdk-api-docs.md): the PWNDAO `pwn-sdks` (what works for v1.3, which packages need wagmi, when to use it instead of the helper, its subgraph), the PWN backend API, and where the public docs are outdated.

## Further reading

- [docs.pwn.xyz](https://docs.pwn.xyz): user guides for the PWN app (lending, borrowing, [strategies](https://docs.pwn.xyz/Guides/strategies), bundles). [references/app-concepts.md](references/app-concepts.md) maps its terms to v1.3 fields.
- [dev-docs.pwn.xyz](https://dev-docs.pwn.xyz): developer docs, for example the [core deep dive](https://dev-docs.pwn.xyz/smart-contracts/core/deep-dive).
- Both mix v1.2, v1.3 and v1.4 material. Where they disagree with this skill or with the [v1.3 source](https://github.com/PWNDAO/pwn_protocol/tree/v1.3.1), the source wins: see [references/sdk-api-docs.md](references/sdk-api-docs.md#docs-vs-v13).
