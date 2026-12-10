# PWNCrowdsourceLenderVault

`src/periphery/crowdsource/PWNCrowdsourceLenderVault.sol`. An ERC-4626 vault in which many depositors pool one credit token to fund **one** Installments loan to one borrower on terms fixed at deployment. One vault per deal.

| Chain | Vault | Notes |
|---|---|---|
| Ethereum | `0x77A63952572Dd0EAa7Fd21a3fDeaa80b4071A5e8` | "BordelMortgageVaultShare" (BORDEL), USDC, weETH collateral, 2.5% APR, LTV 75% (terms fixed at deployment). Read its stage and loan with `getVault` / `pwn-cli.ts vault`. |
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
| **RUNNING** | the offer was accepted | no ("deposit disabled") | up to the idle balance | up to the idle balance | idle + the loan's debt (while RUNNING) |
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
```

CLI: `pwn-cli.ts vault <vault> --holder 0x… [--deposit 1000 | --withdraw 500 | --redeem all] [--offer]` prints the state and the transactions.

Before depositing, show the human the vault's offer (`--offer`, or `findVaultOffer`): the borrower (`allowedAcceptor`), the collateral and LTV, APR, `postponement`, `duration`, and that **depositors are the lender of one loan**: their return is that loan's interest, and on default they receive the collateral instead of credit.

- Shares price: `totalAssets / totalSupply`. While RUNNING the debt (with accrued interest) counts as assets; a defaulted loan stops counting.
- While RUNNING, the idle balance is first come, first served.
- In ENDING, use `redeem` (`maxRedeem`), not `withdraw`.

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

`getVault(pub, vault, { holder? })` → `{ name, symbol, asset, genuine, loanContract, product, loanId, stage, loanStatus, totalAssets, totalSupply, totalCollateralAssets, holder?: { shares, assets, maxWithdraw, maxRedeem, collateralOnRedeem } }`. Raw: `loanId()`, `asset()`, `totalAssets()`, `maxWithdraw(owner)`, `maxRedeem(owner)`, `previewRedeem(shares)`, `previewCollateralRedeem(shares)` (reverts unless the loan ended or defaulted).
