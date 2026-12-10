# PWN agent skills

[![skills.sh](https://skills.sh/b/PWNDAO/agent-skills)](https://skills.sh/PWNDAO/agent-skills)

[Agent Skills](https://agentskills.io) for working with the [PWN](https://pwn.xyz) peer-to-peer lending protocol. A skill is a folder with a `SKILL.md` and supporting files. Compatible agents (Claude Code, Codex, Cursor, GitHub Copilot, Gemini CLI, OpenCode and others) load it when a task needs it.

| Skill | Use it to |
|---|---|
| [`pwn-protocol-v1-3`](skills/pwn-protocol-v1-3/SKILL.md) | Work with the live PWN v1.3 contracts on Ethereum and 13 other EVM chains: create, sign (EIP-712 or multiproposal) or publish loan offers and requests; find, check and accept proposals; compute collateral, interest and repayment; repay, claim, extend, refinance or revoke loans; decode reverts. Explain how v1.3 works: the loan lifecycle, proposal types, interest, fee and refinancing rules, and custom errors. |

## Install

### Any agent, with the `skills` CLI

```sh
npx skills add PWNDAO/agent-skills
```

It detects your agents and asks where to install. Useful flags:
- `--skill pwn-protocol-v1-3` installs one skill;
- `-g` installs for your user instead of the current project;
- `-a claude-code -a codex` picks the agents.

### Claude Code plugin

```
/plugin marketplace add PWNDAO/agent-skills
/plugin install pwn-protocol-v1-3@pwn-agent-skills
```

### Manually

Copy `skills/pwn-protocol-v1-3/` into your agent's skills folder, for example `~/.claude/skills/` (Claude Code, all projects), `.claude/skills/` (Claude Code, one project) or `.agents/skills/` (Codex, Cursor, Copilot and other agents that read it). The folder is self-contained.

## What the skill contains

| Path | What it holds |
|---|---|
| `SKILL.md` | Contracts and addresses, units, safety rules, how to choose a proposal type, the publish, accept and manage workflows |
| `references/` | Protocol rules and maths, every proposal type, signing, accept and manage recipes, Chainlink pricing, all 62 custom errors, PWN app terms and concepts, SDK and API notes, where the public docs are outdated |
| `scripts/pwn-v1.3.ts` | A viem helper with no other dependencies: unit conversion, validated proposal builders, `checkProposal` (pre-accept checks plus a simulation), typed data, hashing, `proposalData` and `createLOAN` encoding, merkle helpers, ABIs with every custom error |
| `scripts/pwn-cli.ts` | A command line over the helper for agents that don't write TypeScript: `build`, `check`, `decode-error`. It holds no keys. |
| `scripts/rehearsal.ts`, `scripts/cast-flow.sh`, `scripts/cli-flow.sh` | End-to-end runs on an anvil mainnet fork: in viem, with Foundry only, and with the CLI plus Foundry. They are also worked examples. |
| `assets/` | `deployments.json` and the compiled v1.3 ABIs |

## Keeping it correct

The protocol source of truth is [`PWNDAO/pwn_protocol`](https://github.com/PWNDAO/pwn_protocol). The `Last verified` line in `SKILL.md` records when the skill was last checked and how to refresh it.

To verify a change, run the rehearsals against a mainnet fork:

```sh
npm install                    # Node.js 22.18+; installs viem and TypeScript for these checks only
npm run typecheck
npm run check-addresses        # the helper and SKILL.md agree with assets/deployments.json
anvil --fork-url <ethereum RPC>   # in another terminal; needs Foundry
RPC=http://127.0.0.1:8545 npm run rehearsal
RPC=http://127.0.0.1:8545 npm run cast-flow   # also needs jq and openssl
RPC=http://127.0.0.1:8545 npm run cli-flow    # also needs jq
```

Restart anvil between runs: the rehearsal moves the fork's clock, so Chainlink prices go stale.

[`evals/`](evals/README.md) tests the skill with real agents (Claude Code and Codex). The agents are given realistic tasks on a fork, such as signing an offer, accepting or refusing a proposal, or repaying. Each run is graded from chain state, the files the agent wrote and its transcript. Run it after changing `SKILL.md`:

```sh
FORK_URL=<ethereum RPC> npm run evals -- --agent claude
```

New skills go in `skills/<name>/SKILL.md`. The folder name must equal the `name` field in the frontmatter (lowercase letters, digits and single hyphens). Add each new skill to the table above and to `.claude-plugin/marketplace.json`.

## License

[MIT](LICENSE)
