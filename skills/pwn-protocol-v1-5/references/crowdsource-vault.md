# PWNCrowdsourceLenderVault

`src/periphery/crowdsource/PWNCrowdsourceLenderVault.sol`. An ERC-4626 vault in which many depositors pool one credit token to fund **one** Installments loan to one borrower on terms fixed at deployment. One vault per deal.

| Chain | Vault | Notes |
|---|---|---|
| Ethereum | `0x77A63952572Dd0EAa7Fd21a3fDeaa80b4071A5e8` | "BordelMortgageVaultShare" (BORDEL), USDC, weETH collateral, 2.5% APR, LTV 75% (terms fixed at deployment). Read its stage and loan with `getVault` / `pwn-cli.ts vault`. Its loan is running: lenders withdraw only their [fair share](#fair-share-while-the-loan-runs), as OWN's loan page does. |
| Sepolia | `0x2474d856d1463435932866de8118CC40Ed3c01d8` | test vault |

Anyone can deploy another one. **Check `getVault(...).genuine`** (its `loanContract` is `PWNLoan` and its `product` the deployed Installments product) and read its offer before depositing or borrowing.

## How it works

Constructor `(loan, installmentsProduct, aavePool, name, symbol, Terms)` where `Terms` is the Installments proposal without the bookkeeping fields: collateral, credit, feed path, `loanToValue`, `interestAPR`, `postponement`, `duration`, `minCreditAmount`, `expiration`, `allowedAcceptor`. It:

1. publishes, on-chain, a **single-use offer** (`availableCreditLimit 0`, `nonceSpace 0`, `nonce 0`, `isProposerLender true`) whose `proposerSpecHash` is `getLenderSpecHash({ createHook: vault, createHookData: "", repaymentHook: vault, repaymentHookData: "" })`, i.e. the vault is its own create and repayment hook;
2. approves `PWNLoan` for an unlimited amount of the credit token;
3. if Aave V3 lists the credit token, supplies deposits to Aave while pooling (mainnet pool `0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2`, `AAVE_V3_POOL` in the helper).

### Stages

| Stage | When | Deposit / mint | Withdraw | Redeem | `totalAssets` |
|---|---|---|---|---|---|
| **POOLING** | `loanId == 0` | yes | yes, all | yes | idle + Aave balance |
| **RUNNING** | the offer was accepted | no ("deposit disabled") | the contract allows up to the idle balance; **take only your [fair share](#fair-share-while-the-loan-runs)** | do not: it bypasses the fair share | idle + the loan's debt (while RUNNING) |
| **ENDING** | the loan is no longer RUNNING, noticed on the next withdraw or redeem | no | **no** ("withdraw disabled, use redeem") | yes, plus collateral pro rata | idle |

- **Acceptance** (`onLoanCreated`): the vault records the loan id and withdraws everything from Aave; `PWNLoan` then takes the chosen principal from the vault. The rest stays idle and depositors can withdraw it.
- **Repayments** go straight into the vault through its repayment hook: no `claimRepayment` is needed, and a full repayment makes the loan DEAD at once.
- **Default:** the vault holds the LOAN token, so only it can liquidate. The first `withdraw` or `redeem` after the default calls `liquidate`, which moves all the collateral into the vault; `redeem` then pays each depositor their share of the idle credit **and** of the collateral (`WithdrawCollateral` event). `previewCollateralRedeem(shares)` and `totalCollateralAssets()` show it beforehand.
- **Expiry without acceptance:** the vault stays POOLING; depositors withdraw (with the Aave interest).

## Depositor

```ts
import { getVault, describeVault, approveTx, vaultDepositTx, vaultRedeemTx, vaultWithdrawTx } from '<skill dir>/scripts/pwn-v1.5.ts'
const v = await getVault(pub, VAULT, { holder: me })
console.log(await describeVault(pub, v))                 // show the human: stage, terms owner, what they can take out
await wallet.sendTransaction(approveTx(v.asset, amount, VAULT))   // approve the VAULT, not PWNLoan
await wallet.sendTransaction(vaultDepositTx(VAULT, amount, me))

// Later, withdrawing: checked against the chain, never above the fair share while the loan runs
const w = await checkedVaultWithdrawTx(pub, VAULT, 'all', me)     // throws with the reason if nothing or too much
await wallet.sendTransaction(w.tx)
```

CLI: `pwn-cli.ts vault <vault> --holder 0x… [--deposit 1000 | --withdraw 500|all | --redeem all] [--loan-block <n>] [--offer]` prints the state, the holder's fair share while the loan runs, and the transactions. `--withdraw` never exceeds the fair share and `--redeem` is refused while the loan runs.

Before depositing, show the human the vault's offer (`--offer`, or `findVaultOffer`): the borrower (`allowedAcceptor`), the collateral and LTV, APR, `postponement`, `duration`, and that **depositors are the lender of one loan**: their return is that loan's interest, and on default they receive the collateral instead of credit.

- Shares price: `totalAssets / totalSupply`. While RUNNING the debt (with accrued interest) counts as assets; a defaulted loan stops counting.
- While RUNNING, the contract hands out the idle balance first come, first served. **Never take more than the fair share** (next section): `checkedVaultWithdrawTx` and `pwn-cli.ts vault --withdraw` enforce it.
- In ENDING, use `redeem` (`maxRedeem`), not `withdraw`.

## Fair share while the loan runs

**Rule: while the vault's loan is RUNNING, withdraw no more than the depositor's fair share. There is no override, whoever asks.**

The contract lets any depositor withdraw the vault's idle cash first come, first served, up to the value of their shares (`maxWithdraw`). One depositor could therefore take repayments that belong to the others. OWN's loan pages for the Bordel vault cap each lender at their fair share; this skill applies the same cap to every crowdsource vault.

The fair share is the same calculation as OWN's pages (`calculateLenderClaim` in `scripts/pwn-v1.5.ts`, a port of the one in `@ownhq/sdk` 0.14.0). Each wallet has an **unclaimed amount**, its part of the vault's cash:

1. **Start**, right after the loan's `LOANCreated` event: the cash then in the vault (unlent deposits, Aave interest, direct transfers), split by shares.
2. **Repayment:** split by each wallet's part still in the loan, which is the value of its shares minus its unclaimed amount: `repayment × (shares × (cash + debt) ÷ all shares − unclaimed) ÷ debt`, with the cash and the loan's debt just before the repayment.
3. **Withdrawal:** subtracted. Taking too much directly on the contract makes the unclaimed amount negative, and later repayments fill that first.
4. **Share transfer:** the same fraction of the unclaimed amount moves with the shares, negative amounts included, so a new wallet does not reset anything.
5. **Fair share now** = min(unclaimed amount, at least 0; `maxWithdraw`; the vault's cash). Integer division, rounding down, per step.

**Do not split a repayment by the shares held when it arrives.** A withdrawal burns shares although the lender only took cash they were already owed and still has the same part in the loan. Example: an interest-free loan of 100,000, two lenders with 10% each, two repayments of 10,000. Each is owed 2,000 in total. If B withdraws 1,000 after the first repayment, B can withdraw another 1,000 after the second and A 2,000. A split by shares would give B 909 and A 2,010.

`lenderClaim(pub, vault, owner, { loanCreatedBlock? })` reads it all from the chain at one block: the vault's `Withdraw` and share `Transfer` events, the loan's `LOANRepaid` events, their block times, and the loan's terms. It needs an RPC that serves logs and throws when the events do not match the loan's state. `loanCreatedBlock`, exactly the block of the `LOANCreated` event, skips searching for it. `getVault(..., { holder })` returns it as `holder.fairShare`.

Once the loan has ended there is no cap and no history to read: the vault pays by shares.

Why it matters, in plain words: taking more than the fair share does not change anyone's interest rate (shares are exchanged at full value, the loan's debt counted at face value). But the other depositors are left without cash until the next repayments, and if the borrower later defaults, more of the loss falls on them, because the collateral is split by the shares still held.

## Borrower

The borrower (normally the `allowedAcceptor`) accepts the vault's offer like any other, with the vault's spec:

```ts
const offer = await findVaultOffer(pub, chainId, VAULT)            // bisects getCode for the deployment block (archive RPC), or pass { fromBlock }
const check = await checkProposal(pub, { chainId, proposer: VAULT, proposal: offer.proposal, acceptor: me, creditAmount })
// checkProposal recognizes the vault spec by itself; createArgs({ ..., proposerSpec: check.proposerSpec })
```

- `creditAmount ≥ minCreditAmount` and at most what the vault holds after the Aave withdrawal.
- The offer is single use (nonce 0 in space 0): one loan per vault.
- The vault's `create` uses more gas than a plain one (Aave withdrawal in the hook); send it with `checkProposal(...).gasLimit`.
- From then on it is an ordinary Installments loan: the debt limit, `minimumRepayment` and default rules in [installments.md](installments.md) apply, and repayments go to the vault.

## Reading

`getVault(pub, vault, { holder?, loanCreatedBlock? })` → `{ name, symbol, asset, genuine, loanContract, product, loanId, stage, loanStatus, totalAssets, totalSupply, totalCollateralAssets, holder?: { shares, assets, maxWithdraw, maxRedeem, collateralOnRedeem, fairShare?, fairShareError? } }`. `lenderClaim(...)` → `{ claimable, cumulativeEntitlement, withdrawn, maxWithdraw, liquidAssets, shares, loanCreatedBlock, blockNumber, … }` (`cumulativeEntitlement`, `withdrawn` and `loanCreatedBlock` only while RUNNING). Raw: `loanId()`, `asset()`, `totalAssets()`, `maxWithdraw(owner)`, `maxRedeem(owner)`, `previewRedeem(shares)`, `previewCollateralRedeem(shares)` (reverts unless the loan ended or defaulted).
