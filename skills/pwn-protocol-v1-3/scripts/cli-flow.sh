#!/usr/bin/env bash
# The PWN CLI with Foundry only, on an anvil MAINNET fork (needs node 22.18+ with viem 2, cast and jq):
# the lender builds a Simple offer with `pwn-cli.ts build`, signs its typed data with `cast wallet sign --data`;
# the borrower runs `pwn-cli.ts check`, approves, and sends the printed createLOAN calldata with `cast send`.
#   anvil --fork-url <ethereum RPC> &   RPC=http://127.0.0.1:8545 scripts/cli-flow.sh
# Fresh keys and anvil_set* cheats are fork-only. On a real chain use --account/--ledger, never raw keys.
set -euo pipefail
DIR=$(cd "$(dirname "$0")" && pwd)
export RPC=${RPC:-http://127.0.0.1:8545}
CLI="node $DIR/pwn-cli.ts"
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
LOAN=$(jq -er --arg c "$(cast chain-id --rpc-url "$RPC")" '.[$c].simpleLoan' "$DIR/../assets/deployments.json")   # PWNSimpleLoan
WETH=0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2
USDC=0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48
ok() { echo "  ✓ $1"; }
die() { echo "FAIL: $1" >&2; exit 1; }

LK=$(cast wallet new --json | jq -r '.[0].private_key'); LENDER=$(cast wallet address "$LK")
BK=$(cast wallet new --json | jq -r '.[0].private_key'); BORROWER=$(cast wallet address "$BK")
for a in "$LENDER" "$BORROWER"; do cast rpc anvil_setBalance "$a" 0x56BC75E2D63100000 --rpc-url "$RPC" >/dev/null; done
cast rpc anvil_setStorageAt "$USDC" "$(cast index address "$LENDER" 9)" "$(cast to-uint256 1000000000)" --rpc-url "$RPC" >/dev/null # 1000 USDC

# --- lender: build, then sign the typed data ---------------------------------------------------
$CLI build simple --proposer "$LENDER" --offer --collateral "erc20:$WETH" --collateral-amount 1 \
  --credit "$USDC" --credit-amount 500 --apr 10 --duration 7d --expires 1d --out "$WORK/offer.json"
ok "built offer $(jq -r .proposalHash "$WORK/offer.json")"
jq .typedData "$WORK/offer.json" > "$WORK/typed.json"
SIG=$(cast wallet sign --private-key "$LK" --data --from-file "$WORK/typed.json")
[ "$SIG" = "$(cast wallet sign --private-key "$LK" --no-hash "$(jq -r .proposalHash "$WORK/offer.json")")" ] || die "typed data does not sign the proposal hash"
ok "cast signed the typed data; the digest equals proposalHash"
jq --arg s "$SIG" '.signature = $s' "$WORK/offer.json" > "$WORK/signed.json"

# --- borrower: check (fails until both sides approve), approve, check, send ------------------------
if $CLI check "$WORK/signed.json" --acceptor "$BORROWER" --out "$WORK/check1.json"; then die "check passed without approvals"; fi
jq -e '[.problems[] | select(contains("approved 0 USDC to PWNSimpleLoan"))] | length == 1' "$WORK/check1.json" >/dev/null || die "missing lender-approval problem"
jq -e '[.problems[] | select(contains("of collateral"))] | length >= 1' "$WORK/check1.json" >/dev/null || die "missing collateral problem"
ok "check exits 1 and names the missing approvals and collateral"

jq -e '.approvalsNeeded | length == 1' "$WORK/check1.json" >/dev/null || die "missing the borrower's own approval step"

cast send "$USDC" "approve(address,uint256)" "$LOAN" 500000000 --private-key "$LK" --rpc-url "$RPC" >/dev/null
cast send "$WETH" "deposit()" --value 1ether --private-key "$BK" --rpc-url "$RPC" >/dev/null
set +e; $CLI check "$WORK/signed.json" --acceptor "$BORROWER" --out "$WORK/check2.json"; CODE=$?; set -e
[ "$CODE" = 3 ] || die "expected exit 3 (approve first), got $CODE: $(jq -c .problems "$WORK/check2.json")"
jq -r .description "$WORK/check2.json" | head -1 | grep -q '^Approve first' || die "description does not start with 'Approve first'"
TOKEN=$(jq -r '.approvalsNeeded[0].token' "$WORK/check2.json"); AMOUNT=$(jq -r '.approvalsNeeded[0].amount' "$WORK/check2.json")
cast send "$TOKEN" "approve(address,uint256)" "$LOAN" "$AMOUNT" --private-key "$BK" --rpc-url "$RPC" >/dev/null
ok "check exits 3 with the borrower's own approval as the next step; approved exactly $AMOUNT"
$CLI check "$WORK/signed.json" --acceptor "$BORROWER" --out "$WORK/check3.json" || die "check failed: $(jq -c .problems "$WORK/check3.json")"
jq -r .description "$WORK/check3.json" | head -1 | grep -q '^Ready to accept' || die "description does not start with 'Ready to accept'"
ok "check passes: borrower receives $(jq -r .summary.borrowerReceives "$WORK/check3.json") USDC base units"

STATUS=$(cast send "$(jq -r .createLoan.to "$WORK/check3.json")" "$(jq -r .createLoan.data "$WORK/check3.json")" \
  --private-key "$BK" --rpc-url "$RPC" --json | jq -r .status)
[ "$STATUS" = "0x1" ] || die "createLOAN failed"
GOT=$(cast call "$USDC" "balanceOf(address)(uint256)" "$BORROWER" --rpc-url "$RPC" | cut -d' ' -f1)
[ "$GOT" = "$(jq -r .summary.borrowerReceives "$WORK/check3.json")" ] || die "borrower got $GOT"
ok "cast send createLOAN succeeded; borrower got exactly the summary amount"

if $CLI check "$WORK/signed.json" --acceptor "$BORROWER" --no-simulate --out "$WORK/check4.json"; then die "used offer passed"; fi
jq -e '[.problems[] | select(startswith("NonceNotUsable"))] | length == 1' "$WORK/check4.json" >/dev/null || die "missing NonceNotUsable"
ok "check flags the used offer (NonceNotUsable)"
[ "$($CLI decode-error "$(cast calldata 'Expired(uint256,uint256)' 5 4)" | jq -r .errorName)" = "Expired" ] || die "decode-error"
ok "decode-error names a PWN revert"
echo "CLI FLOW OK"
