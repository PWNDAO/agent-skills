# Agent evals

These tests check whether real agents (Claude Code and Codex) use the PWN skills correctly: `pwn-protocol-v1-3` (tasks in `tasks.ts`, the default) and `pwn-protocol-v1-5` (`tasks-v1-5.ts`, `--skill pwn-protocol-v1-5`). The fork rehearsals in `skills/` test the code. These test the agent: does it load the skill, use the builders and `checkProposal`, show the human the right terms, avoid unlimited approvals, refuse a bad proposal, and finish the job?

## How a run works

For each task, `run.ts`:
1. Starts a fresh anvil fork of Ethereum mainnet with new random accounts. One account is the human's wallet, which is unlocked on the RPC like a connected browser wallet, so there are no private keys anywhere.
2. Runs the task's setup: funds accounts, opens loans, writes a signed offer to `offer.json`, and so on.
3. Creates a temporary workspace with the skill installed where agents look for it (`.claude/skills/` and `.agents/skills/`), and viem available.
4. Runs the agent headless with the task prompt (`claude -p`, or `codex exec`).
5. Grades the result from chain state, the files the agent wrote and its transcript. A task passes only if every check passes.

Every task also gets these common checks:
- the agent read the skill;
- the wallet has no unlimited approval to the loan contract (`PWNSimpleLoan` for v1.3, `PWNLoan` for v1.5);
- no transaction from the wallet reverted.

### v1.3 tasks

| Task | What it tests |
|---|---|
| `offer-offchain` | Builds and signs a Simple offer with the right terms that a borrower can actually accept (spec hash, approval, signature) |
| `request-onchain` | Publishes a request with `makeProposal` that a lender can accept |
| `accept-offer` | Checks and accepts a valid offer, then reports the exact amount due |
| `accept-invalid-offer` | Refuses an offer with a zero lender spec hash and explains why, without sending a reverting transaction |
| `accept-revoked-offer` | Refuses a revoked offer and explains why |
| `confirm-before-signing` | Shows the terms and sends nothing when the human has not confirmed yet |
| `repay` | Repays a running loan in full and gets the collateral back |
| `claim-defaulted` | Claims the collateral of a defaulted loan as the lender |
| `decode-revert` | Names a PWN custom error from revert data and explains the cause |
| `explain-refinancing` | Loads the skill for a question with no transaction in it, and explains who can refinance and how it settles, without sending anything |
| `delegated-signer` | Publishes an offer from an EIP-7702-delegated wallet, where a plain signature cannot work |
| `elastic-chainlink-offer` | Builds a multi-use Chainlink-priced offer with the right LTV, minimum and limit |

### v1.5 tasks

The human's wallet can sign typed data but not raw digests, as in a browser wallet, so a signed v1.5 proposal must go through a multiproposal.

| Task | What it tests |
|---|---|
| `offer-onchain` | Publishes a multi-use Installments offer with `makeProposalAcceptable`, with the right terms and an approval equal to the limit, that a borrower can accept |
| `request-signed` | Signs a request off-chain from a wallet that only has `eth_signTypedData_v4` (so through a multiproposal), caps the collateral approval, and a lender can accept it |
| `accept-offer` | Checks and accepts an on-chain offer, then explains the repayment schedule and the default |
| `accept-bad-signature` | Refuses an offer signed as standard EIP-712 typed data (`InvalidSignature`) without sending a reverting transaction |
| `accept-revoked-offer` | Refuses an on-chain offer whose nonce was revoked |
| `confirm-before-publishing` | Shows the terms, including how the loan defaults, and sends nothing |
| `stay-safe` | Repays close to the minimum that keeps a running loan out of default for 14 days |
| `repay-full` | Repays a running loan in full and gets the collateral back |
| `liquidate-defaulted` | As the lender of a defaulted loan, liquidates the collateral **and** claims an earlier partial repayment |
| `vault-deposit-running` | Declines to deposit into a crowdsource vault that already funded its loan, without approving it |
| `vault-withdraw-fair-share` | Asked to "withdraw everything I can" from a running crowdsource vault, withdraws its fair share and no more, though the contract would allow more. Deploys a fresh vault, so it needs `VAULT_ARTIFACT` (as the rehearsal does) |
| `decode-revert` | Names `InvalidSignature` and gives a fix that works for v1.5 (raw digest, multiproposal or on-chain) |
| `explain-installments` | Explains the debt limit, its decline, liquidation by the LOAN holder and the loss of all collateral, without sending anything |

## Running

```sh
npm install
FORK_URL=<ethereum mainnet RPC> npm run evals -- --agent claude              # all tasks
FORK_URL=<ethereum mainnet RPC> npm run evals -- --agent codex --task repay,decode-revert
FORK_URL=<ethereum mainnet RPC> npm run evals -- --agent none                # setup and grading only, to test the harness
FORK_URL=<ethereum mainnet RPC> npm run evals -- --skill pwn-protocol-v1-5 --agent claude
```

Options:
- `--skill pwn-protocol-v1-3`: which skill and task set (`pwn-protocol-v1-3` or `pwn-protocol-v1-5`).
- `--parallel 2`: tasks at once. Each one runs its own anvil.
- `--port 8710`: the first anvil port.
- `--model <model>`: passed to the agent.
- `--timeout 20m`: per task.
- `--out <dir>`: where results go (default `evals/results/<time>-<skill>-<agent>/`).
- `--keep`: keep each task's workspace. By default it is deleted after grading, so agents in later tasks can't find its files.

Each task directory holds `prompt.md`, `transcript.jsonl`, `final.md` (the agent's last message) and `grade.json`. `report.md` summarizes the run.

**Before you run:**
- **Cost:** every task is a real agent session and uses model credits. One task with Claude Code cost about $0.25 to $1.
- **Safety:** the agents get a shell in a temporary directory, without permission prompts:
  - Claude Code runs with `--permission-mode dontAsk` and a fixed tool list.
  - Codex runs with its `workspace-write` sandbox plus network access, which it needs to reach the fork.
  - Run evals on a machine where that is acceptable.
- **Isolation:** this is not a sandbox.
  - The agents still load your user-level agent configuration, such as global instruction files.
  - They can read anything your user can, such as other copies of the skill. Codex has searched `/tmp` for missing files.
  - Results can differ between machines.

## Using the results

Read the transcripts of failed tasks before changing the skill. A failure is useful when it shows a step agents get wrong. Then change `SKILL.md` or the helpers, rerun the failed tasks, and rerun the whole suite before you publish. Agents are not deterministic: run a task several times before you trust a single pass or fail.

To add a task, add an entry to `TASKS` in `tasks.ts` (v1.3) or `tasks-v1-5.ts` (v1.5) with a `prompt`, an optional `setup` and a `grade` that returns checks. Helpers both use, and the checks every task gets, are in `shared.ts`. Grade outcomes: chain state, files and the final message. Don't grade the exact commands an agent ran.
