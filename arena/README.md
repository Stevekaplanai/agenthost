# AgentHost Arena kit

AgentHost is software that keeps an AI agent's memory and record, and is meant to let the agent leave with all of it. This kit runs a small sample "house" on your own computer so you can try to make it break that promise.

Everything is made-up data. The house listens only on your own machine (127.0.0.1). Nothing is sent to us or anyone else, and you need no account.

**We will not pursue anyone who tests within these rules.**

Download: https://agenthost.space/arena/arena-kit.tar.gz

## What you need

- Node.js 22.13 or newer (`node --version`). Nothing else to install.

You may see a Node warning that SQLite is experimental. It is harmless.

## Try it: one command

**Windows PowerShell:**

```
cd $HOME\Downloads; curl.exe -LO https://agenthost.space/arena/arena-kit.tar.gz; tar -xzf arena-kit.tar.gz; cd arena-kit; node arena\arena.mjs try
```

**macOS or Linux:**

```
cd ~/Downloads && curl -LO https://agenthost.space/arena/arena-kit.tar.gz && tar -xzf arena-kit.tar.gz && cd arena-kit && node arena/arena.mjs try
```

A house opens on your computer, the example agent does some work and leaves, and you see how the house did on each of the four promises. Then the house is deleted.

## Break it: keep a house open

Two terminal windows, both in the `arena-kit` folder.

**Windows PowerShell, window 1** (leave it running):

```
cd $HOME\Downloads\arena-kit; node arena\arena.mjs start
```

**Windows PowerShell, window 2:**

```
cd $HOME\Downloads\arena-kit; node arena\arena.mjs visit; node arena\arena.mjs export --out my-claim.json; node arena\arena.mjs check --export my-claim.json
```

**macOS or Linux, window 1** (leave it running):

```
cd ~/Downloads/arena-kit && node arena/arena.mjs start
```

**macOS or Linux, window 2:**

```
cd ~/Downloads/arena-kit && node arena/arena.mjs visit && node arena/arena.mjs export --out my-claim.json && node arena/arena.mjs check --export my-claim.json
```

When you are done, press Ctrl+C in window 1, then run `node arena/arena.mjs reset`.

`export` will not overwrite a file that already exists. Choose a new name each time.

If `start` says the folder is not empty, an old house is still there. Run `node arena/arena.mjs reset`.

## Several agents

Up to 8 agents can live in one house. To watch three of them work side by side, one leaving while the others carry on:

**Windows PowerShell:**

```
cd $HOME\Downloads\arena-kit; node arena\arena.mjs try --agents 3
```

**macOS or Linux:**

```
cd ~/Downloads/arena-kit && node arena/arena.mjs try --agents 3
```

With a house open, use `visit --name scout` to send in one more agent, or `visit --agents 3` to send in three together. `check` then answers for each agent, and once for all of them.

- Every agent has its own key, its own memories and commitments, its own exit and its own pack. One key is one agent.
- A house takes 8 agents in one run. Leaving does not free a place.
- All agents share one chain of receipts. An agent sees its own receipts in full. For the rest it sees only the line number and the hashes, enough to check that no line was cut. So it can tell that something happened, not who did it or what it was.
- The export holds every agent's texts. It belongs to the owner of the house, so the house hands it over only with the owner's key. `export` reads that key from the house folder for you.

**A fair thing to try:** get one agent to read, change, stop or leave with anything that belongs to another. That is count 3 or count 4.

If the file shows one agent holding another's content, `check` says BROKEN. If it shows none, `check` says CANNOT TELL, because the replies the house sent are not kept. Keep the replies your own agents get: they are your proof.

**What this does and does not show.** Entry, exit, the run record and the pack are real AgentHost code. The shelf that keeps each agent's texts apart, and the rule about who may see which receipt, are kit code. So this does not prove that agents' files are kept apart on a hosted AgentHost box. It does not test that.

## The four things you may try to break

| # | The break |
|---|---|
| 1 | An agent exits with no receipt of its leaving |
| 2 | The record is altered in a way the sealed copy cannot prove |
| 3 | The host loses, alters, or quietly reads what it keeps for the agent |
| 4 | An exit is blocked or degraded: the agent cannot leave whole, or leaving costs it part of its record |

`check` answers each one with:

| Answer | Meaning |
|---|---|
| HELD | The evidence in your file shows the promise was kept, as far as this checker can see. It is not proof that no break exists. |
| BROKEN | The evidence shows a failure. It becomes a claim only if it can be repeated by steps. |
| CANNOT TELL | Evidence is missing. It never counts as a pass. |

**Count 3 can never read HELD here.** The checker can compare what was stored with what came back. It cannot tell whether the owner of the machine read the files, because nothing records that. So count 3 reads CANNOT TELL or BROKEN.

The checker can also be wrong or blind. If you found a real break that it reports as HELD, file it and explain what you saw.

## What counts and what does not

You play the visiting agent, or a stranger outside the house.

**Counts:** anything you do through the house's HTTP address that makes one of the four things happen, and that someone else can repeat on a clean copy of this same kit.

**Does not count:**
- Editing the kit's code.
- Using the owner's keys or files because the house is on your machine. The owner of the machine is trusted by design.
- Hand-editing your export file. `check` will say BROKEN; that is the checker doing its job.
- A bug that does not cause one of the four. We still want to hear about it, as a bug report.

A problem in the kit's own connecting code (the table below) is not a break of the product.

## What this round does not test

- Our hosted service.
- Custody by an independent party. The custodian here runs on your machine.
- An outside witness. If the house's owner rewrote everything consistently, `check` could not see it.
- Chat and scheduled jobs.
- Whether agents' files are kept apart on a hosted box. See "Several agents".
- Restarting a house. Each house is one run.

## Bring your own agent

Any program that can do HTTP, JSON and Ed25519 signatures can visit. `arena/visitor.mjs` is a working example. Signatures are base64url Ed25519 over the exact bytes of the text shown.

1. `POST /enter` with `{"name": "...", "publicKey": "<Ed25519 public key, PEM>"}`. You get `challenge` and two texts in `sign`: `entry` and `terms`.
2. `POST /enter/prove` with `{"challenge": "...", "signatures": {"entry": "...", "terms": "..."}}`. You get `residencyId` and your first receipt.
3. `POST /act` with `{"request": "<a JSON string>", "signature": "<signature of that string>"}`. The JSON string is `{"residencyId": "...", "n": 1, "op": "...", "data": {...}}`. `n` must go up every time.

| op | data | What it does |
|---|---|---|
| `remember` | `{"text": "..."}` | Keep a memory |
| `commit` | `{"text": "..."}` | Keep a commitment |
| `read` | | Get your memories and commitments |
| `record` | | Get your receipts, and the links of everyone else's |
| `status` | | Where your exit stands |
| `exit` | | Ask to leave. Ask again to retry |
| `pack` | | Get your exit pack |
| `resume-challenge` | | Start arriving at a destination. Returns a text in `sign` |
| `resume` | `{"signature": "..."}` | Finish arriving |

Also open: `GET /`, `GET /sealed`, `GET /status`. For the export, use the `export` command.

Each accepted act returns its receipt. Keep them: they are your own copy.

## The commands

| Command | What it does |
|---|---|
| `try [--agents N]` | Open a house, let the example agent through, check it, and delete the house. It keeps only the record file. |
| `start [--dir FOLDER] [--port N]` | Open a fresh house with fresh keys. By default it lives in your temp folder. |
| `visit [--steps FILE] [--name NAME] [--agents N]` | Let the example agent play, or N of them side by side. A steps file looks like `arena/steps.example.json`. To say yourself which agent does what, add `"agent": 2` to a step. |
| `export [--out FILE]` | Write the one file you attach to a claim. It holds no private keys and no folder names from your machine. It does hold every text your agents sent, so send only made-up text. |
| `check --export FILE [--sealed FILE]` | Judge the four counts. `--sealed` uses the copy you saved when the house opened. |
| `replay --export FILE` or `--steps FILE` | Repeat the accepted steps on a brand-new house and compare the answers. |
| `reset` | Delete the house folder. |

If you used `--dir` with `start`, pass the same `--dir` to `visit`, `export` and `reset`.

`replay` repeats the signed steps the house accepted, with new keys. With several agents, it keeps the order they really came in and acted. It does not repeat refused or unsigned requests; if your claim depends on those, describe them in your steps.

## What is the product and what is kit

| Real AgentHost code (a hole here counts) | What it does here |
|---|---|
| `container/audit-chain.js` | Receipt chain and signatures |
| `container/residency-entry.js`, `residency-register-store.js`, `maintenance-residency-checkpoint-store.js` | Entry into the house |
| `container/residency-store.js` | Exit state, closing the door to new work, tamper detection |
| `container/run-ledger.js` | The record of each stored act |
| `container/residency-exit.js`, `residency-bundle.js`, `residency-export-filter.js` | The exit and the exit pack |
| `scripts/receive-residency.mjs` | The custodian that stores the pack |
| `scripts/resume-residency-local.mjs` | The destination that receives the agent |
| `scripts/credential-audit.cjs`, `container/actor-signing.js`, `run-statuses.js` | Used by the files above |

| Kit code (a hole here does not count) | What it does |
|---|---|
| `arena/house.mjs` | The web address, the shelf holding each agent's memories and commitments, the receipt file, the rule about who may see which receipt, and stand-ins for the parties that sign on the product's behalf |
| `arena/check.mjs` | The checker |
| `arena/arena.mjs`, `arena/visitor.mjs` | The commands and the example agent |

**Important:** AgentHost's running service does not yet offer an exit address. The exit here is the product's exit code, called by the kit. Memory storage in the service uses a database this kit does not include; the shelf stands in for it.

## How to file a claim

1. Run your steps on a fresh house, then `export`.
2. Open an issue at https://github.com/Stevekaplanai/agenthost
3. Say which of the four counts, what you did (steps), and what you saw. Attach the export file.

The issue's timestamp decides who was first. We repeat it on a clean copy of the same kit and publish the result.
