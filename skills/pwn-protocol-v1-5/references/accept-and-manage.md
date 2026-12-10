# Accepting and managing v1.5 Installments loans

Imports below come from `<skill dir>/scripts/pwn-v1.5.ts`. `pub` is a viem public client and `wallet` a wallet client; every transaction helper returns `{ to, data, description }`, so `wallet.sendTransaction(tx)` sends it, and any other tool can send the same `to`/`data`.

## Accept

### 1. Get the proposal

| Source | How |
|---|---|
| On-chain | `findProposals(pub, { chainId, proposer?, fromBlock?, all? })` → `[{ proposer, proposal, proposalHash, live, reason, remainingCredit, blockNumber }]`; CLI `pwn-cli.ts find --proposer 0x…` |
| Signed | from the proposer: `{ chainId, product, proposer, proposal, signature, inclusionProof? }` (`proposalFromJson` turns JSON numbers back into bigints) |
| Crowdsource vault | `findVaultOffer(pub, chainId, vault)` (adds `proposerSpec`); CLI `pwn-cli.ts vault <vault> --offer` |

The proposal itself does not name its proposer; it comes with it (event, file, signer).

### 2. Check

```ts
const input = { chainId, proposer, proposal, acceptor: me, creditAmount: parseAmount('1000', 6), signature, inclusionProof }
const c = await checkProposal(pub, input)
console.log(c.description)                         // show the human
for (const a of c.approvalsNeeded) await send(a.tx) // your own side only, exactly the amount needed
// after approvals, run checkProposal again: it simulates create only when nothing is missing
```

What it checks, in the order `create` would fail:
1. product is the deployed Installments product, `loanContract` is `PWNLoan`, both tagged in the hub;
2. the proposer's spec: `0x0` ⇔ empty spec; a crowdsource vault's own spec is recognized; otherwise pass `proposerSpec` (`InvalidProposerSpecHash`);
3. acceptable: on-chain flag, or a valid signature (ECDSA / EIP-1271, single or multiproposal) (`InvalidSignature`);
4. `allowedAcceptor`, acceptor ≠ proposer, expiration, terms (`InvalidLoanToValue`, `DurationTooShort`, `PostponementBiggerThanDuration`, `MinCreditAmountNotSet`, `InsufficientCreditAmount`), nonce usable, credit limit left;
5. the Chainlink quote for `creditAmount`;
6. lender: credit balance and allowance to `PWNLoan`; borrower: collateral balance and allowance (with 1% headroom when it is your own approval);
7. not defaulted at the start (`DefaultedOnCreation`);
8. a simulation of `create` from the acceptor, and a gas estimate (`gasLimit` = estimate + 20%).

It returns `ok`, `problems` (do not accept while any remain), `warnings`, `approvalsNeeded`, `proposerSpec`, `gasLimit`, `description` and `summary` (amounts, fee, what the borrower receives, APR, LTV, `postponementEnd`, `defaultTimestamp`, `debtLimitAtStart`, `safeUntilWithoutRepayment`).

### 3. Send

```ts
const hash = await wallet.writeContract({ address: PWN.loan, abi: loanAbi, functionName: 'create',
  args: createArgs({ ...input, proposerSpec: c.proposerSpec }), gas: c.gasLimit })
```

CLI: `pwn-cli.ts check proposal.json --acceptor 0x… --credit-amount 1000` prints `create` (`{to, data, gas}`).

`createArgs` builds `[proposalSpec, lenderSpec, borrowerSpec, extra]`: the proposer's spec goes on its side (lender for offers, borrower for requests), your own `acceptorSpec` (default empty) on the other.

The loan id: the `LOANCreated` event (topic 1), or `PWNLOAN.lastLoanId()` right after on a fork.

## Read a loan

```ts
const info = await getLoan(pub, loanId)          // status, owner, borrower, collateral, principal, debt, unclaimedRepayment,
                                                  // installments: { debtLimitNow, safeUntil, defaultTimestamp, … }
console.log(await describeLoan(pub, info, { safeFor: parseDuration('7d') }))
```

- `info.isV1_5` is false for LOAN ids minted by v1.2/v1.3 contracts (the token is shared): use the v1.3 skill for those.
- `owner` is the LOAN holder: it receives repayments (or claims them), and only it can liquidate.
- CLI: `pwn-cli.ts loan <id> --safe-for 7d` adds the applicable transactions (`repayMinimum`, `repayFull`, `claim`, `liquidate`).
- Raw: `getLOAN(id)`, `getLOANStatus(id)`, `getLOANDebt(id)`, product `getDefaultDebtLimit(PWNLoan, id, timestamp)` (0 = now).

## Repay (borrower, or anyone on their behalf)

```ts
const s = info.installments!                         // InstallmentsLoanState
const amount = minimumRepayment(s, now, now + 14 * 86400, 600)    // least to stay safe for 14 days if it lands within 600 s
await send(approveTx(info.credit, amount))
await send(repayTx(loanId, amount))                  // repay(loanId, amount)
// full: repayTx(loanId, 0n) after approving the debt + a small buffer (interest steps up every 365d/apr seconds)
```

- Interest is paid first, then principal. A repayment below the accrued interest only reduces the interest.
- `minimumRepayment` returns 0 when the loan is safe until the target without repaying. If the target is at or past `defaultTimestamp`, or the result is at or above the current debt, only a full repayment (`repayTx(loanId, 0n)`) is safe: an amount above the debt reverts `InvalidRepaymentAmount`.
- Give the landing margin as the 4th argument (`landWithin`, seconds), never as a later `now`. A repayment that lands earlier than planned can meet one more interest step before the target, so the amount for `now + 600` alone can leave the loan to default early. If the transaction may land after the window, compute again.
- `repay` after the default reverts `LoanNotRunning`: **check `safeUntil` early** and repay before it.
- The full repayment returns the collateral to the borrower in the same transaction.

## Claim (LOAN holder)

`claimRepaymentTx(loanId)` when `unclaimedRepayment > 0`. Partial repayments can be claimed while the loan runs. After the final claim the LOAN token is burned. Crowdsource vaults never need it (repayments flow into the vault).

To skip claiming, a LOAN holder can register a repayment hook for the loan with `updateLenderRepaymentHook(loanId, hook, data)`; none is deployed except vaults.

## Liquidate (LOAN holder, DEFAULTED only)

`liquidateTx(loanId)` → `liquidate(loanId, 0x)`. The holder receives all the collateral and pays nothing; claim any earlier partial repayments too (`unclaimedRepayment`). Others get `LiquidatorNotLoanOwner`; before the default, `LoanNotDefaulted`.

## Cancel a proposal

| What | Call |
|---|---|
| Remove an on-chain proposal | `makeProposalUnacceptableTx(hash)` |
| Kill one nonce (on-chain and signed copies, and its siblings) | `revokeNonceTx(nonceSpace, nonce)` → `PWNRevokedNonce.revokeNonce(nonceSpace, nonce)` |
| Kill everything | `revokeNonceSpaceTx()` → `revokeNonceSpace()`; new proposals use the next space |
| Stop drawing funds | lower the allowance to `PWNLoan` |

## Fork testing

- `anvil --fork-url <mainnet RPC>`. Use fresh keys (`cast wallet new`), not anvil's defaults (EIP-7702-delegated on mainnet).
- Funding: `anvil_setBalance` for ETH, `WETH.deposit()`, USDC by writing its balance slot 9 (`cast index address <holder> 9`).
- Create loans before warping: Chainlink feeds older than a day revert `create`.
- `scripts/rehearsal.ts` (TypeScript), `scripts/cast-flow.sh` (cast only) and `scripts/cli-flow.sh` (CLI) are complete, asserted examples of every step.
