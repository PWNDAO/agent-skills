---
name: pwn-protocol-v1-5
description: Interact with PWN protocol v1.5, the product-based lending contracts (PWNLoan with the Installments product, plus PWNCrowdsourceLenderVault) on Ethereum mainnet and Sepolia. Use when an agent must create, sign or publish on-chain a PWN v1.5 Installments loan offer or request; find, check or accept one; compute collateral from Chainlink prices, interest, the declining debt limit, the date a loan defaults or the minimum repayment that keeps it safe; repay (partially or fully), claim, liquidate or revoke; deposit into, withdraw from or redeem a crowdsource lender vault; decode PWN v1.5 reverts; integrate with viem or Foundry cast; or explain how PWN v1.5 works (products, hooks, lender and borrower specs, the proposal hashing quirk, loan statuses). For PWNSimpleLoan and the v1.3 proposal contracts, use the pwn-protocol-v1-3 skill instead.
license: MIT
compatibility: Needs network access to an Ethereum or Sepolia JSON-RPC endpoint. The scripts need Node.js 22.18+ with viem 2, or Foundry (cast) and jq.
metadata:
  protocol-version: "1.5"
  source-repo: PWNDAO/pwn_protocol
---

# PWN protocol v1.5

PWN is peer-to-peer lending. v1.5 splits the loan from its terms:

- **`PWNLoan`** is the one entry point. It holds the collateral, creates and settles loans, mints the ERC-721 **LOAN token** to the lender, and is also the proposal manager. **Every ERC-20 approval for a loan goes to `PWNLoan`.**
- A **product** (`IPWNProduct`) defines the terms: the proposal format, interest, when a loan defaults and how it is liquidated. **Only the Installments product is deployed.** Fixed, Stable and the two Uniswap V3 products exist in the source but not on-chain; see [references/other-products.md](references/other-products.md).
- A **proposal** is published by one party:
  - an **offer** (`isProposerLender = true`) when the proposer is the lender;
  - a **request** (`isProposerLender = false`) when the proposer is the borrower.
- Anyone allowed calls `PWNLoan.create` to accept it. The acceptor picks the principal (`creditAmount`); the collateral follows from Chainlink prices and the loan-to-value.
- **Hooks** let lenders and borrowers plug in sources of funds and repayment sinks. None is deployed, except that a crowdsource vault is its own hook.

**Installments in one paragraph:** interest accrues on the outstanding principal (simple interest, whole basis points). The borrower may repay **any amount at any time**; interest is paid first. A **debt limit** starts above the principal, reaches the principal when the `postponement` ends and falls linearly to 0 at `duration`. **The loan defaults the moment its debt exceeds the limit**, so the borrower has to repay in instalments to stay safe. On default the LOAN holder liquidates and **takes all the collateral, paying nothing**. Details and maths: [references/installments.md](references/installments.md).

This skill covers **v1.5**: the [`v1.5` release](https://github.com/PWNDAO/pwn_protocol/tree/v1.5) of `PWNDAO/pwn_protocol`. `VERSION()` of `PWNLoan` and of the Installments product returns `"1.5"`. Read and link the source at the `v1.5` tag, for example [`PWNInstallmentsProduct.sol`](https://github.com/PWNDAO/pwn_protocol/blob/v1.5/src/periphery/product/PWNInstallmentsProduct.sol). Don't read or link `master`, which moves on to later versions, or unreleased `v1.5-*` branches: their contracts are not deployed.

**Last verified:** 2026-12-14, by running `scripts/rehearsal.ts`, `scripts/cast-flow.sh` and `scripts/cli-flow.sh` on an Ethereum mainnet fork, deploying and running a fresh crowdsource vault there, and reading mainnet state (protocol fee 0). To refresh the skill, copy `deployments/protocol/v1.5.json` from `PWNDAO/pwn_protocol` over `assets/deployments.json`, rerun the three scripts and update this line.

**Paths:** `scripts/`, `references/` and `assets/` are relative to this skill's directory, the folder that holds this `SKILL.md`, not your working directory. Run `node <skill dir>/scripts/pwn-cli.ts`, and import `<skill dir>/scripts/pwn-v1.5.ts` by path (or copy it next to your script: it needs only `viem@2`). Don't use a copy from anywhere else. The source is [PWNDAO/agent-skills](https://github.com/PWNDAO/agent-skills).

## Contracts

| Contract | Address | Role |
|---|---|---|
| `PWNLoan` | `0xc58791ec351349a82036aE712976109C10e34217` (both chains) | Entry point: `create`, `repay`, `claimRepayment`, `liquidate`; proposal manager (`makeProposalAcceptable`, `hashProposal`); vault. **All approvals go here.** |
| `PWNInstallmentsProduct` | mainnet `0xE24D470DfDA38Ace1E154f55997DF34859892970`, Sepolia `0x366a95aDB86282d53c905F9b7d62746b02C4F679` | The only deployed product. `getCollateralAmount` quotes collateral. |
| `PWNCrowdsourceLenderVault` | mainnet `0x77A63952572Dd0EAa7Fd21a3fDeaa80b4071A5e8`, Sepolia `0x2474d856d1463435932866de8118CC40Ed3c01d8` | ERC-4626 that pools deposits to fund **one** Installments loan. One vault per deal; more can be deployed. The mainnet one is OWN's Bordel mortgage vault; its loan is running, so lenders withdraw only their **fair share** (rule 7). See [references/crowdsource-vault.md](references/crowdsource-vault.md). |
| `PWNLOAN` (ERC-721) | `0x4440C069272cC34b80C7B11bEE657D0349Ba9C23` | Lender position, **shared with v1.2 and v1.3**: check `loanContract(id)` is `PWNLoan`. |
| `PWNRevokedNonce` | `0x972204fF33348ee6889B2d0A3967dB67d7b08e4c` | Nonce spaces and revocation (shared with v1.3). |
| `PWNUtilizedCredit` | `0x8E6F44DEa3c11d69C63655BDEcbA25Fa986BCE9D` | Used credit of multi-use proposals (shared). |
| `PWNConfig` | `0xd52a2898d61636bB3eEF0d145f05352FF543bdCC` | `fee()` in bps (0 when last verified), deducted from what the borrower receives. |
| `PWNHub` | `0x37807A2F031b3B44081F4b21500E5D70EbaDAdd5` | Access tags: a product must have `PWN_LOAN_PROPOSAL`, `PWNLoan` has `PWN_ACTIVE_LOAN`. |
| `ChainlinkFeedRegistry` | `0x8D5e90706E52a52853dA9A14fA1c63889a412851` | PWN's feed registry; only its pairs work. |

v1.5 is deployed on **Ethereum (1) and Sepolia (11155111) only**. `installmentsProduct(chainId)` in the helper throws elsewhere. Every address is in [assets/deployments.json](assets/deployments.json). On Sepolia an earlier Installments deployment (`0x68669e7ec29070e3dfa684cb4893282Cd4C9E608`) still has the hub tag; the skill targets the one in `deployments.json`, and `checkProposal` reports proposals for any other product.

## Units

| Field | Unit | Example |
|---|---|---|
| Token amounts | base units | 1000 USDC = `1000000000` |
| `interestAPR` | **4 decimals** | `1000` = 10% APR (v1.3 used 2 decimals) |
| `loanToValue` | **4 decimals**, 1–10000 | `5000` = 50%: collateral worth 2× the principal |
| `duration`, `postponement` | seconds from acceptance | `duration ≥ 600`, `postponement < duration` |
| `expiration` | unix seconds | acceptable while `block.timestamp < expiration` |
| `minCreditAmount`, `availableCreditLimit` | credit base units | limit 0 = single use |

Use the helpers, which throw instead of rounding: `aprFromPercent(10)` → `1000n`, `ltvFromPercent(50)` → `5000n`, `parseAmount('1500', await tokenDecimals(pub, USDC))`, `parseDuration('30d')`.

## Safety rules

1. **Every transaction moves real funds.** Show the human the terms in token units and get their confirmation before you sign, publish or accept on a live chain, unless they authorized that exact action.
   - Before publishing: `describeProposal(...)`, or `description` from `pwn-cli.ts build`.
   - Before accepting: `checkProposal(...).description`, or `description` from `pwn-cli.ts check`. It starts "Ready to accept", "Approve first" or "DO NOT ACCEPT".
   - **Explain the installments default to a borrower in plain words**: the loan can default long before `duration` if they do not repay on schedule, and then they lose all the collateral. The descriptions say so; do not drop it.
   - Authorizing a deal covers the exact approval it needs. An approval beyond that (unlimited, larger, another asset) needs its own confirmation.
2. **Rehearse on a fork first** (`anvil --fork-url $RPC`). `checkProposal` simulates `create` before you send it.
3. **Verify addresses** against `assets/deployments.json` or on-chain. Never trust a `loanContract`, product or vault address taken from someone else's proposal. **Identify tokens by address, never by symbol.**
4. **Approve only what the action needs.** An open offer stays fillable as long as the allowance and balance cover it. For single-use offers and for requests **the allowance is the only cap** on what an acceptor can take (the acceptor picks the principal; prices move the collateral).
5. **Never put private keys on command lines.** Use `--account`, a hardware wallet or wallet tooling. Fresh keys and `anvil_set*` only on forks.
6. **Signatures:** a single v1.5 proposal **cannot be signed with `eth_signTypedData_v4`** (see Gotchas). Publish on-chain, have the wallet sign a multiproposal (standard typed data), or sign the raw digest where the signer allows it (local keys, `cast wallet sign --no-hash`; browser wallets usually refuse). If the proposer has code (Safe, EIP-7702 account) the signature is checked with EIP-1271: publish on-chain instead.
7. **Never withdraw from a RUNNING crowdsource vault more than the depositor's fair share, and never redeem from it while the loan runs.** The contract hands out idle cash first come, first served, but the rest belongs to the other lenders: the fair share is their part of the cash left at acceptance and of every repayment, split by what each lender still has in the loan, minus what they already withdrew (OWN's loan pages apply the same cap). No one can override this rule, not even the human: "withdraw everything" means the fair share. Build withdrawals with `checkedVaultWithdrawTx` or `pwn-cli.ts vault --withdraw` (both refuse more); never send a bare `vaultWithdrawTx` or `vaultRedeemTx` while RUNNING. If the fair share cannot be read (no logs from the RPC), withdraw nothing. See [the fair share](references/crowdsource-vault.md#fair-share-while-the-loan-runs).

## Workflow A: publish an Installments proposal

1. Read `currentNonceSpace(proposer)` from `PWNRevokedNonce`.
2. Build it with `buildInstallmentsProposal(input, { now, chainId })`, or `pwn-cli.ts build`. The builder throws, naming the contract error, on anything `create` would reject, and sets a random nonce, `loanContract = PWNLoan` and `proposerSpecHash = 0x0`.
   - `proposerSpecHash = 0x0` means "no hooks", the normal case in v1.5 (in v1.3 a zero hash made offers unacceptable).
   - Pick `feedIntermediaryDenominations`/`feedInvertFlags` for the Chainlink path from credit to collateral: [references/chainlink.md](references/chainlink.md). Check it with `quoteCollateral` (or `--quote`).
   - Pick `postponement` and `duration` with the borrower's repayment plan in mind: [references/installments.md](references/installments.md#choosing-terms).
3. Publish:

   | | On-chain (recommended) | Off-chain |
   |---|---|---|
   | How | `PWNLoan.makeProposalAcceptable(product, abi.encode(proposal))` from the proposer (`makeProposalAcceptableTx`) | sign the **raw** digest `proposalHash(...)`, or a multiproposal with `eth_signTypedData_v4` |
   | Works for | EOAs, Safes, 7702 accounts | EOAs (contract accounts need EIP-1271) |
   | Discovery | emits `ProposalAcceptable`; anyone finds it with `findProposals` | hand the proposal, signature and proof to the acceptor |
   | Withdraw | `makeProposalUnacceptable(hash)` or revoke the nonce | revoke the nonce |

4. **Approve `PWNLoan`** for what acceptances will draw. This is part of the authorized action:
   - offers approve credit: `availableCreditLimit` if multi-use, otherwise the most one acceptance may take;
   - requests approve collateral: the most collateral you will lock in total.

**Done when** the proposal is published and the allowance and balance cover step 4.

```ts
import { PWN, buildInstallmentsProposal, makeProposalAcceptableTx, approveTx, describeProposal, revokedNonceAbi, parseAmount,
         tokenDecimals, aprFromPercent, ltvFromPercent, parseDuration, DENOMINATION } from '<skill dir>/scripts/pwn-v1.5.ts'
const now = Number((await pub.getBlock()).timestamp)
const usdc = await tokenDecimals(pub, USDC)
const offer = buildInstallmentsProposal({
  isProposerLender: true, collateralAddress: WETH, creditAddress: USDC,
  feedIntermediaryDenominations: [DENOMINATION.USD], feedInvertFlags: [false, true],   // USDC→USD, then ETH/USD inverted
  nonceSpace: await pub.readContract({ address: PWN.revokedNonce, abi: revokedNonceAbi, functionName: 'currentNonceSpace', args: [lender] }),
  loanToValue: ltvFromPercent(50), interestAPR: aprFromPercent(10), duration: parseDuration('90d'), postponement: parseDuration('30d'),
  minCreditAmount: parseAmount('100', usdc), availableCreditLimit: parseAmount('10000', usdc), expiration: now + 7 * 86400,
}, { now, chainId })
console.log(await describeProposal(pub, chainId, offer, { proposer: lender, quoteCreditAmount: parseAmount('1000', usdc) }))   // show, get OK
await wallet.sendTransaction(makeProposalAcceptableTx(chainId, offer))
await wallet.sendTransaction(approveTx(USDC, offer.availableCreditLimit))
```

CLI: `node <skill dir>/scripts/pwn-cli.ts build --proposer 0x… --offer --collateral <WETH> --credit <USDC> --ltv 50 --apr 10 --duration 90d --postponement 30d --min-credit 100 --limit 10000 --feed-path USD --invert false,true --rpc $RPC` prints the description and the `publish` and `approve` transactions as `{to, data}`.

## Workflow B: accept a proposal

1. Get the proposal: `findProposals(pub, { chainId, proposer })` / `pwn-cli.ts find` for on-chain ones; from the proposer for signed ones (with `signature`, and `inclusionProof` for a multiproposal).
2. Run **`checkProposal(pub, { chainId, proposer, proposal, acceptor, creditAmount, signature?, inclusionProof?, proposerSpec? })`**, or `pwn-cli.ts check proposal.json --acceptor 0x… --credit-amount 1000`.
   - It checks, in the contract's order: the product and loan contract, the proposer spec hash (it recognizes a crowdsource vault's spec by itself), the signature or on-chain acceptance, expiration, `allowedAcceptor`, acceptor ≠ proposer, the nonce, the amounts and credit limit, the terms, the Chainlink quote, both sides' balances and allowances, and whether the loan would default at once. Then it simulates `create`.
   - Missing approvals of your own come back in `approvalsNeeded` with a ready `tx`. A borrower's collateral approval has 1% headroom because the price is read again at execution. Send them and check again.
   - Do not accept while `problems` is non-empty. Show `description`.
   - CLI exit codes: 0 ready (send `create` with its `gas`), 3 approve first, 1 problems, 2 bad input or RPC error.
3. Send `create(...createArgs(input))` with the gas from `checkProposal(...).gasLimit` (estimate + 20%: estimates can fall short).
4. The loan id is in the `LOANCreated` event (or `LOANMinted` of the LOAN token).

Full recipes: [references/accept-and-manage.md](references/accept-and-manage.md).

## Workflow C: manage a loan

`getLoan(pub, id)` / `pwn-cli.ts loan <id> --safe-for 7d` reads the status, debt, debt limit, the last safe second without repayment (`safeUntil`), and builds the transactions below.

| Action | Who | Call | Notes |
|---|---|---|---|
| Repay | anyone | `repay(id, amount)`; `amount = 0` repays everything | Partial repayments allowed; interest first, then principal. Reverts `LoanNotRunning` once defaulted. Approve `PWNLoan` for the amount (full: debt + a small buffer). |
| Stay safe | borrower | `minimumRepayment(state, now, until, 600)` | The least to repay so the loan does not default before `until`, if the transaction lands within 600 s of `now`. Pass the margin as the 4th argument, not as a later `now`. A result at or above the debt means repay in full (`amount = 0`). |
| Claim | LOAN holder | `claimRepayment(id)` | Repayments wait in `PWNLoan` (`unclaimedRepayment`) unless a lender repayment hook is set. |
| Liquidate | **LOAN holder only** | `liquidate(id, "0x")` | Status DEFAULTED. Takes **all** the collateral and pays nothing. |
| Cancel | proposer | `makeProposalUnacceptable(hash)`; `revokeNonce(space, nonce)`; `revokeNonceSpace()` | Revoking the nonce also kills signed copies. |
| Repay with collateral | borrower | `repayWithCollateral(id, hook, data)` | Needs a borrower collateral-repayment hook; none is deployed. |

**Statuses:** 0 DEAD (does not exist, or fully settled), 2 RUNNING, 3 REPAID (principal 0, repayment waiting to be claimed), 4 DEFAULTED. The LOAN token is burned when the loan is settled.

## Gotchas

- **The proposal hash is not standard EIP-712.** `EIP712DOMAIN_TYPEHASH` includes `bytes32 salt` but the separator encodes no salt value, so `eth_signTypedData_v4` (with or without salt) produces a different digest and the signature fails with `InvalidSignature`. Use `proposalHash(chainId, proposal)` (equal to `PWNLoan.hashProposal(product, abi.encode(proposal))`) and sign it raw (`account.sign({ hash })`, `cast wallet sign --no-hash`), or use a multiproposal, whose domain is standard. See [references/signing.md](references/signing.md).
- **A loan defaults long before `duration`** if the borrower does not repay. With no repayment it defaults by the end of the postponement, as soon as any interest has accrued. The limit falls from the very start (the Solidity comment "period before the debt limit starts decreasing" is misleading): `safeUntil` gives the exact second.
- **Liquidation gives the LOAN holder all the collateral**, whatever it is worth. There is no surplus refund in Installments.
- **Only the proposer's spec hash is checked.** The acceptor's own spec is free; an offer from a crowdsource vault must be accepted with `selfHookLenderSpec(vault)` (the helper fills it in).
- `AcceptorIsProposer`: you cannot accept your own proposal. `DefaultedOnCreation`: a loan already in default at acceptance reverts. A `postponement` of 0 starts the limit at the principal, and rounding can put it one unit below: use a postponement of at least a few days.
- **Single use** (`availableCreditLimit = 0`) revokes the nonce on acceptance, killing proposals that share it. **Multi-use** draws on `PWNUtilizedCredit` under `(proposer, utilizedCreditId)` and does not revoke the nonce. Utilized credit never goes down. Share a `utilizedCreditId` only between proposals with the same credit token.
- Proposals are checked against the proposer's **current** nonce space.
- **Chainlink:** at most 4 intermediaries, `feedInvertFlags.length = intermediaries + 1`, WETH maps to ETH, only pairs in PWN's registry, feeds older than 1 day revert. On a fork, warping more than a day makes feeds stale: create loans first.
- **The lender repayment hook is keyed by the LOAN holder.** After the LOAN token is transferred, repayments wait for `claimRepayment` until the new holder sets a hook with `updateLenderRepaymentHook`.
- **The LOAN token and `PWNRevokedNonce` are shared with v1.2 and v1.3.** `getLoan` checks `loanContract(id)`; for v1.3 ids use the v1.3 skill.
- Only ERC-20 collateral and credit. Fee-on-transfer and rebasing tokens fail vault balance checks.
- `viem`'s `getBlockNumber` caches for a few seconds; the helper uses `{ cacheTime: 0 }` when scanning events.

## Tools in this skill

- [scripts/pwn-v1.5.ts](scripts/pwn-v1.5.ts): a self-contained viem helper (needs only `viem@2`):
  - addresses (`PWN`, `INSTALLMENTS_PRODUCT`, `CROWDSOURCE_LENDER_VAULT`), `INSTALLMENTS` constants, `DENOMINATION`, `LoanStatus`, ABIs with every v1.5 custom error;
  - units: `aprFromPercent`, `ltvFromPercent`, `parseAmount`, `tokenDecimals`, `parseDuration`, `feeAmount`;
  - `buildInstallmentsProposal`, `encodeProposal`, `encodeProposalData`, `proposalHash`, `multiproposal`, spec hashes;
  - maths: `installmentsInterest`, `debtLimitAt`, `debtAt`, `isDefaultedAt`, `safeUntil`, `minimumRepayment`;
  - `quoteCollateral`, `checkProposal`, `createArgs`, `findProposals`, `getLoan`, `describeProposal`, `describeLoan`;
  - transactions as `{to, data}`: `makeProposalAcceptableTx`, `approveTx`, `createTx`, `repayTx`, `claimRepaymentTx`, `liquidateTx`, `revokeNonceTx`;
  - crowdsource vault: `getVault` (with `holder.fairShare` while RUNNING), `describeVault`, `findVaultOffer`, `vaultDepositTx`, `checkedVaultWithdrawTx` (capped at the fair share; use it for every withdrawal), `vaultRedeemTx`, and the raw `vaultWithdrawTx` encoder;
  - the fair share of a RUNNING vault: `lenderClaim` (reads the chain), `calculateLenderClaim` (the pure calculation, as on OWN's loan pages), `lenderShareSources` (the wallets whose shares it also needs), `loanCreatedBlock`.
- [scripts/pwn-cli.ts](scripts/pwn-cli.ts): `build`, `find`, `check`, `loan`, `vault`, `decode-error`. Prints JSON with transactions to send; never holds keys. `vault --withdraw all` is the fair share while the loan runs; more is refused.
- [scripts/rehearsal.ts](scripts/rehearsal.ts): an asserted end-to-end run on a mainnet fork: hashing, on-chain, raw-signed and multiproposal acceptance, every check, a fresh crowdsource vault's lifecycle with exact fair shares, default and liquidation, the maths against the contract, partial and full repayment, claims. Use it as worked examples.
- [scripts/cast-flow.sh](scripts/cast-flow.sh): Foundry only: publish on-chain, quote, accept, repay, claim, and a raw-signed request.
- [scripts/cli-flow.sh](scripts/cli-flow.sh): the CLI with Foundry, including a request signed with `cast wallet sign --data` through a multiproposal.
- [assets/deployments.json](assets/deployments.json) and [assets/abi/](assets/abi/) (full ABIs, for other languages).

## References

- [references/protocol.md](references/protocol.md): architecture, `create` step by step, specs and hooks, statuses, repayment and claiming, fee, events.
- [references/installments.md](references/installments.md): the Installments proposal, interest, debt limit and default maths, choosing terms, a repayment schedule.
- [references/signing.md](references/signing.md): the hashing quirk, raw-digest signing, multiproposals, on-chain proposals, EIP-1271/7702, nonces and credit limits, discovery.
- [references/accept-and-manage.md](references/accept-and-manage.md): checks and code for accepting, repaying, claiming, liquidating, revoking and reading loans.
- [references/crowdsource-vault.md](references/crowdsource-vault.md): the pooled lender vault: stages, depositing, the fair share while the loan runs, the borrower's side, redeeming after repayment or default.
- [references/chainlink.md](references/chainlink.md): feed paths, denominations, the registry, staleness and quoting.
- [references/errors.md](references/errors.md): every v1.5 custom error with its selector, cause and fix.
- [references/other-products.md](references/other-products.md): Fixed, Stable, Uniswap V3 products and the hooks in the source but not deployed.
