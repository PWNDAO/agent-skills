#!/usr/bin/env bash
# The PWN v1.5 CLI with Foundry only, on an anvil MAINNET fork (needs node 22.18+ with viem 2, cast and jq):
# the lender builds an Installments offer with `pwn-cli.ts build` and sends the printed publish and approve transactions;
# the borrower runs `find` and `check`, approves, sends the printed create; `loan` prints the repayment that keeps the loan
# safe; the lender claims. Then a request signed by a wallet through the multiproposal typed data (`cast wallet sign --data`).
#   anvil --fork-url <ethereum RPC> &   RPC=http://127.0.0.1:8545 scripts/cli-flow.sh
# Fresh keys and anvil_set* cheats are fork-only. On a real chain use --account/--ledger, never raw keys.
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
export RPC=${RPC:-http://127.0.0.1:8545}
CLI="node $DIR/pwn-cli.ts"
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
WETH=0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2
USDC=0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48
ok() { echo "  ✓ $1"; }
die() { echo "FAIL: $1" >&2; exit 1; }
# Sends the {to, data[, gas]} transaction at jq path $2 of file $3 from key $1 (fork only).
sendtx() {
  local gas; gas=$(jq -r "$2.gas // empty" "$3")
  cast send "$(jq -r "$2.to" "$3")" "$(jq -r "$2.data" "$3")" ${gas:+--gas-limit "$gas"} --private-key "$1" --rpc-url "$RPC" --json | jq -e '.status == "0x1"' >/dev/null || die "tx $2 failed"
}

LK=$(cast wallet new --json | jq -r '.[0].private_key'); LENDER=$(cast wallet address "$LK")
BK=$(cast wallet new --json | jq -r '.[0].private_key'); BORROWER=$(cast wallet address "$BK")
for a in "$LENDER" "$BORROWER"; do cast rpc anvil_setBalance "$a" 0x56BC75E2D63100000 --rpc-url "$RPC" >/dev/null; done
for a in "$LENDER" "$BORROWER"; do cast rpc anvil_setStorageAt "$USDC" "$(cast index address "$a" 9)" "$(cast to-uint256 10000000000)" --rpc-url "$RPC" >/dev/null; done
START=$(cast block-number --rpc-url "$RPC")

# --- lender: build, publish on-chain, approve -------------------------------------------------------------------------
$CLI build --proposer "$LENDER" --offer --collateral "$WETH" --credit "$USDC" --ltv 50 --apr 10 --duration 30d --postponement 7d \
  --min-credit 100 --limit 5000 --feed-path USD --invert false,true --quote 1000 --expires 1d --out "$WORK/offer.json"
jq -r .description "$WORK/offer.json" | grep -q 'DEFAULTS the moment' || die "description does not explain the installments default"
sendtx "$LK" .publish "$WORK/offer.json"
sendtx "$LK" .approve "$WORK/offer.json"
ok "built, published and approved offer $(jq -r .proposalHash "$WORK/offer.json")"

# --- borrower: find, check (approve first), approve, check, create -----------------------------------------------------
$CLI find --proposer "$LENDER" --from-block "$START" --out "$WORK/found.json"
jq -e 'length == 1 and .[0].live' "$WORK/found.json" >/dev/null || die "find did not return the live offer"
jq '.[0]' "$WORK/found.json" > "$WORK/p.json"
ok "find returned the live offer"
cast send "$WETH" "deposit()" --value 2ether --private-key "$BK" --rpc-url "$RPC" >/dev/null
set +e; $CLI check "$WORK/p.json" --acceptor "$BORROWER" --credit-amount 1000 --out "$WORK/c1.json"; CODE=$?; set -e
[ "$CODE" = 3 ] || die "expected exit 3 (approve first), got $CODE: $(jq -c .problems "$WORK/c1.json")"
sendtx "$BK" '.approvalsNeeded[0].tx' "$WORK/c1.json"
ok "check exits 3 with the borrower's WETH approval as the next step; approved $(jq -r '.approvalsNeeded[0].amount' "$WORK/c1.json") wei"
$CLI check "$WORK/p.json" --acceptor "$BORROWER" --credit-amount 1000 --out "$WORK/c2.json" || die "check failed: $(jq -c .problems "$WORK/c2.json")"
jq -r .description "$WORK/c2.json" | head -1 | grep -q '^Ready to accept' || die "description does not start with 'Ready to accept'"
sendtx "$BK" .create "$WORK/c2.json"
ID=$(cast call 0x4440C069272cC34b80C7B11bEE657D0349Ba9C23 "lastLoanId()(uint256)" --rpc-url "$RPC" | cut -d" " -f1)   # the LOAN token's latest id
ok "check passed; create sent: loan $ID"

# --- a request signed by a wallet: multiproposal typed data (eth_signTypedData_v4), accepted by the lender ----------------
# (before any time passes: Chainlink feeds older than 1 day make acceptances revert)
$CLI build --proposer "$BORROWER" --request --collateral "$WETH" --credit "$USDC" --ltv 40 --apr 12 --duration 14d --postponement 2d \
  --min-credit 200 --max-collateral 0.5 --feed-path USD --invert false,true --out "$WORK/req.json"
cast send "$WETH" "deposit()" --value 0.5ether --private-key "$BK" --rpc-url "$RPC" >/dev/null
sendtx "$BK" .approve "$WORK/req.json"
jq .sign.multiproposal.typedData "$WORK/req.json" > "$WORK/typed.json"
SIG=$(cast wallet sign --private-key "$BK" --data --from-file "$WORK/typed.json")
jq --arg s "$SIG" '{chainId, product, proposer, proposal, signature: $s, inclusionProof: .sign.multiproposal.inclusionProof}' "$WORK/req.json" > "$WORK/signed.json"
if $CLI check "$WORK/signed.json" --acceptor "$LENDER" --credit-amount 300 --out "$WORK/c3.json"; then die "300 USDC passed although it needs more than the 0.5 WETH cap"; fi
jq -e '[.problems[] | select(contains("approved 0.5 WETH"))] | length == 1' "$WORK/c3.json" >/dev/null || die "missing the collateral-cap problem: $(jq -c .problems "$WORK/c3.json")"
ok "300 USDC is refused: at 40% LTV it needs more WETH than the borrower's 0.5 WETH approval allows"
set +e; $CLI check "$WORK/signed.json" --acceptor "$LENDER" --credit-amount 250 --out "$WORK/c3.json"; CODE=$?; set -e
# The lender's open offer above left 4,000 USDC of allowance, and this acceptance draws on the same allowance: exit 0.
# A lender without allowance would get exit 3 and an approval to send first.
[ "$CODE" = 0 ] || die "expected exit 0, got $CODE: $(jq -c .problems "$WORK/c3.json")"
$CLI check "$WORK/signed.json" --acceptor "$LENDER" --credit-amount 250 --out "$WORK/c4.json" || die "check failed: $(jq -c .problems "$WORK/c4.json")"
sendtx "$LK" .create "$WORK/c4.json"
ok "a wallet-signed (eth_signTypedData_v4) multiproposal request was checked and accepted for 250 USDC"

# --- loan: inspect, repay the minimum for 10 days, claim ---------------------------------------------------------------
cast rpc evm_increaseTime 259200 --rpc-url "$RPC" >/dev/null; cast rpc evm_mine --rpc-url "$RPC" >/dev/null   # 3 days later
$CLI loan "$ID" --safe-for 10d --out "$WORK/l1.json"
jq -e '.statusName == "RUNNING" and (.transactions.repayMinimum.amount | tonumber) > 0' "$WORK/l1.json" >/dev/null || die "no minimum repayment: $(jq -c .transactions "$WORK/l1.json")"
sendtx "$BK" '.transactions.repayMinimum.approve' "$WORK/l1.json"
sendtx "$BK" '.transactions.repayMinimum' "$WORK/l1.json"
ok "repaid the minimum that keeps loan $ID safe for 10 days: $(jq -r .transactions.repayMinimum.amount "$WORK/l1.json") USDC base units"
cast rpc evm_increaseTime 856800 --rpc-url "$RPC" >/dev/null; cast rpc evm_mine --rpc-url "$RPC" >/dev/null   # 9 days 22 hours later: inside the 10 days
$CLI loan "$ID" --out "$WORK/l2.json"
jq -e '.statusName == "RUNNING"' "$WORK/l2.json" >/dev/null || die "loan defaulted: $(jq -r .description "$WORK/l2.json")"
sendtx "$LK" '.transactions.claim' "$WORK/l2.json"
ok "still RUNNING near the end of the 10 days; the lender claimed the repayment"
[ "$($CLI decode-error "$(cast calldata 'PostponementBiggerThanDuration()')" | jq -r .errorName)" = "PostponementBiggerThanDuration" ] || die "decode-error"
ok "decode-error names a PWN revert"
echo "CLI FLOW OK"
