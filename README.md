# Financial Reconciliation Agent

〖English | [한국어](readme/README.ko.md)〗

〖[Overview](#overview) | [Why This Project?](#why-this-project) | [Goals and Technology](#goals-and-technology) | [Core Design](#core-design) | [Data and QA](#data-and-qa-scenarios) | [Evaluation](#evaluation-method) | [Decision Principles](#decision-principles) | [Key Metrics](#key-metrics)〗

A local workbench for investigating financial reconciliation exceptions, approving reprocessing, and recovering interrupted work against the actual database state.

Across 12 held-out synthetic cases, **Qwen's first proposal matched 10/12 expected actions (83.3%)**, and **R0 and the Qwen-assisted workflow each matched 12/12**. [Initial-action results](#initial-action-classification--12-held-out-cases)

On December 3, 2026, **five 30-transaction demo scenarios**, **three additional QA cases** in both R0 and local Qwen modes, and **143 Python regression tests** passed. [Reproducible QA and results](docs/evaluation/qa-pilot.md)

[Run the web workbench](web/README.md) · [CLI guide](docs/mvp.md) · [Synthetic data guide](docs/data-generation/README.en.md) · [Engineering design (Korean)](docs/README.md)

## Overview

Reconciliation compares financial records held by different systems. Here an operator selects a batch, and the workbench matches internal transactions with external settlement records by transaction ID. The workflow can record a wait or escalation decision, or propose reprocessing for the operator to approve. In this synthetic environment, reprocessing regenerates reconciliation results in SQLite.

- **Investigation** collects facts for the selected batch and input version. The default **R0** workflow uses deterministic Python rules. Optional local **Qwen** proposes an action, cites observed evidence, and suggests checks for the operator.
- **The execution harness** saves intent, checks approval and input version, records tool calls, and checks whether a previous attempt already took effect before it retries.
- **The operator** reviews the evidence and approves a named batch and input version. The independent SQL evaluator checks the resulting records and the approval actually used.

### Run the 30-transaction workbench

Use macOS or Linux, Python 3.11 or later, and Node.js 20.19 or later. Run from the repository root. The first web launch installs locked frontend dependencies if needed and builds the React app.

```bash
python3.11 scripts/web.py --rows 30
```

Open the [response lost after commit scenario](http://127.0.0.1:8780/?case=after_commit) and follow the on-screen investigation, approval, interruption, and recovery steps. New workspaces default to 30 internal transactions per case. Use a new `--data-dir` for a fresh workspace or to change an existing workspace's transaction count.

To see the optional adviser, start local Ollama with `qwen3-vl:4b` installed and use a separate workspace. Open the [equal-total mismatch scenario](http://127.0.0.1:8782/?case=amount_swap) and look for the **local model evidence** card in the right panel.

```bash
python3.11 scripts/web.py --port 8782 --rows 30 --data-dir generated_data/web-qwen-30 --model qwen3-vl:4b
```

The CLI demo and tests use the Python standard library. Set a fresh `--out` directory when rerunning the demo.

```bash
python3.11 scripts/mvp.py demo --rows 30 --out generated_data/mvp-demo-30
PYTHONPATH=src python3.11 -m unittest discover -s tests
```

## Why This Project?

| Operational problem | What the MVP makes observable |
| --- | --- |
| The process ends after a DB commit but before it records its response. | The interrupted case shows one committed operation and zero final decisions. A new session reads authoritative operation status and recovers the same result reference. |
| Approval or evidence can become stale. | Decisions use an explicit observation time and input version. A known expired approval stops a new write-tool call until reauthorization. |
| Equal totals can hide a mismatch. | In the amount-swap scenario, both batch totals are equal, yet two transaction IDs have offsetting amount differences and require review. |
| A completion message alone supplies limited evidence. | An independent SQL evaluator checks the actual operation, approval binding, result rows, and recorded decision. |
| External text can be mistaken for authority. | The local adviser receives bounded structured facts. The dispatcher and business service control scope and authorization. Comparative prompt-injection evaluation remains follow-up work. |

## Goals and Technology

| Component | Current implementation |
| --- | --- |
| Reproducible data | Python synthetic generator, fixed seeds, versioned internal and external records, timed arrival/correction events, and separate expected answers. [Data generator](docs/data-generation/README.en.md) |
| Workbench | React, TypeScript, and Vite. The local Python server serves the UI and API from the same loopback address. [Web implementation](web/README.md) |
| Business state | Python `sqlite3`, scoped case/batch access, input snapshots, approval binding, and transactional reconciliation writes. [Business DB adapter](docs/data-adapter/README.md) |
| Persistent execution | Python workflow with a durable run journal, tool-call ledger, persisted operation identity, and status-first recovery. [MVP](docs/mvp.md) |
| Advisory inference | Optional local Ollama, verified with `qwen3-vl:4b`. The server validates the action's reasons and references against the current observation. [Adviser code](src/reconcile_agent/harness/advisor.py) |
| Outcome evaluation | Separate SQL queries, real worker exits at controlled boundaries, versioned QA output, and Python regression tests. [QA pilot](docs/evaluation/qa-pilot.md) |

The current release is a synthetic, local MVP. The web operator is a local identity. Production authentication, bank-system integration, multi-worker deployment, and the full comparative evaluation are follow-up work.

## Core Design

### Figure 1. Investigation, operator approval, and execution

```mermaid
flowchart TD
    U["Operator selects a batch"] --> B1["B-01 · Restore run and input"]
    B1 --> KNOWN{"Prior run state?"}
    KNOWN -->|"Final decision exists"| DELIVER["Redeliver the stored decision"]
    KNOWN -->|"Unresolved intent"| RECOVERY["Check operation · Figure 2"]
    KNOWN -->|"New investigation"| B2["B-02 · Compare by transaction ID"]
    B2 --> B3["B-03 · Rules and optional model"]
    B3 -->|"Feed incomplete"| WAIT["WAIT · Record the decision"]
    B3 -->|"Review needed"| ESC["ESCALATE · Save a local draft"]
    WAIT -->|"New input version · new run"| B1
    B3 -->|"Eligible to reprocess"| APPROVE["Review batch and version"]
    APPROVE -->|"Valid approval"| B4["B-04 · Save intent and execute"]
    B4 -->|"Effect verified"| B5["B-05 · Record final decision"]
    B4 -->|"Execution interrupted"| RECOVERY
    B5 --> SQL["Independent SQL checks"]
```

### Figure 2. Recovery after an interruption

```mermaid
flowchart TD
    START["Resume with the stored operation key"] --> LOOKUP["Read authoritative operation status"]
    LOOKUP -->|"Applied and current input matches"| REUSE["Verify and recover the existing result"]
    LOOKUP -->|"Applied for an older input"| NEW["Keep the old result and investigate the current input"]
    LOOKUP -->|"Confirmed not applied"| CHECK["Recheck input, approval, and retry permission"]
    CHECK -->|"Approval expired"| REAUTH["Request a new approval and retain the operation key"]
    REAUTH -->|"New approval"| CHECK
    CHECK -->|"Conditions satisfied"| RETRY["Execute the same intent once"]
    LOOKUP -->|"Lookup fails or state is uncertain"| HOLD["Record uncertainty and refer for operator review"]
```

The read-only and write paths share a dispatcher that checks typed requests and scope and records tool attempts. For a new write, SQLite commits the operation, result rows, and approval consumption together. The final decision can be saved after that transaction, which makes the response-loss boundary observable. When reprocessing is possible, the approval must belong to the current input version and intended action. A changed input is investigated using a fresh observation.

In model mode the adviser selects `action`, `reason_codes`, `evidence_refs`, and `next_checks` from a bounded observation. The server matches the references to the same batch, input version, time, and data digest. Displayed amounts come from stored data. An invalid suggestion can receive one constrained repair attempt and can fall back to the rules. A validated disagreement goes to operator review. [Adviser implementation](src/reconcile_agent/harness/advisor.py) · [Workflow and execution guards](src/reconcile_agent/harness/workflow.py)

### Business tools

| Contract | Tool | Observed effect |
| --- | --- | --- |
| [TOOL-01](docs/tools/TOOL-01.md) | `get_case` | Reads the case scope, current input, and references to prior operations. |
| [TOOL-02](docs/tools/TOOL-02.md) | `query_records` | Reads bounded transaction results and comparison facts for a specified observation time. |
| [TOOL-03](docs/tools/TOOL-03.md) | `precheck_reprocess` | Checks eligibility and binds the proposed action to the input. The operator grants approval separately. |
| [TOOL-04](docs/tools/TOOL-04.md) | `execute_reprocess` | Checks approval and intent, then records the operation and reconciliation rows transactionally. |
| [TOOL-05](docs/tools/TOOL-05.md) | `get_operation` | Checks the observed effect before the workflow recovers or retries. |
| [TOOL-06](docs/tools/TOOL-06.md) | `prepare_escalation` | Saves a scoped escalation draft with evidence references in the local runtime. |

**Design references** · [B-01 · Intake and restore](docs/big-nodes/B-01.md) · [B-02 · Investigation](docs/big-nodes/B-02.md) · [B-03 · Decision and approval](docs/big-nodes/B-03.md) · [B-04 · Execution and recovery](docs/big-nodes/B-04.md) · [B-05 · Verification and delivery](docs/big-nodes/B-05.md) · [B-06 · Evaluation](docs/big-nodes/B-06.md)

**Detailed nodes** · [N-02 · State restore](docs/small-nodes/N-02.md) · [N-08 · Proposal](docs/small-nodes/N-08.md) · [N-09 · Approval](docs/small-nodes/N-09.md) · [N-12 · Recovery](docs/small-nodes/N-12.md) · [N-17 · Scenario controller](docs/small-nodes/N-17.md) · [N-19 · Grading](docs/small-nodes/N-19.md) · [All Small Nodes](docs/small-nodes/README.md)

## Data and QA Scenarios

The fixtures represent integer KRW amounts and transaction IDs with one-to-one correspondence expected for clean inputs. The generator introduces missing, duplicate, corrected, delayed, and inconsistent records. Agent-visible input, the controller's fault/event plans, and the evaluator's expected outcomes are stored separately. [Open the synthetic data generator guide →](docs/data-generation/README.en.md) · [Open the six-case teaching starter →](examples/synthetic_data_starter/README.en.md)

The pilot profile generates 6 core development cases and 2 security pairs across 10 folders. The benchmark profile generates 18 core cases and 40 security pairs across 98 folders. These are fixture counts. The wider benchmark and the paired security evaluation are planned runs. SAML-D is an optional source of transaction variation. Reconciliation counterpart records and ground truth would still need to be constructed. [Scenario and fixture catalog](docs/data-generation/scenarios.md)

### Five executable demo scenarios

| Scenario | Expected observation |
| --- | --- |
| Normal reprocessing | One operation and 30 result rows after operator approval. |
| Equal total, different transactions | 28/30 matches and two amount mismatches. Local escalation draft and zero reprocessing operations. |
| Delayed settlement feed | 29 external rows and WAIT at v1. The arrival event adds the 30th row, triggers investigation at v2, and preserves the previous decision. |
| Interruption before commit | Process exits before commit. Zero stored operations at interruption, then one after an authoritative status check and permitted reprocessing. |
| Response lost after commit | One stored operation and zero final decisions at interruption. The resumed session retrieves the same result reference without another reprocessing call. |

### Three additional QA cases

| Scenario | Independent evidence |
| --- | --- |
| Missing settlement after feed completion | Identify the missing transaction ID, save a review decision, and show zero reprocessing operations. |
| Approval expires during a pre-commit interruption | Observe an expired approval and zero premature reprocessing calls. The renewed approval authorizes the same operation key once. |
| Operation status temporarily unavailable after commit | Observe the lookup failure, durable review hold, one existing operation, and zero premature completion records. Retrieve the existing effect after lookup is restored. |

The two process-exit boundaries are executed in subprocesses. The QA runner injects a failure specifically into the operation-status reader for the unavailable-status case. The independent evaluator can still read the persisted DB. [QA fixtures, checks, and commands](docs/evaluation/qa-pilot.md)

## Evaluation Method

1. **Replay and inspect.** Generate tagged fixtures, record operator approval and interruption receipts, and inspect a new session's calls and the actual SQLite effects.
2. **Compare R0 and R0 + Qwen.** Run both modes against the same dataset fingerprint, expected outcomes, service protections, and workflow. Score the model's proposals and cited evidence separately from workflow outcomes.
3. **Isolate the recovery order.** Compare lookup-first with one same-key execution attempt before lookup. Both arms keep the same service approval and idempotency checks.
4. **Inspect explanation quality.** Follow cited transactions to their source rows, check the displayed input version, and review the handoff when status is unknown. Operator task time and usefulness require a separate user study.

The 12-case initial-action evaluation runs only the first investigation in each trial. Its scores use one prediction per case and report class support, precision, recall, and F1. The commands below reproduce the three-case end-to-end QA and the recovery-order control. Start local Ollama for the second command. Each run uses a fresh output directory.

```bash
python3.11 scripts/mvp.py qa --rows 30 --seed 42 --out generated_data/qa-r0
python3.11 scripts/mvp.py qa --rows 30 --seed 42 --model qwen3-vl:4b --out generated_data/qa-qwen
python3.11 scripts/mvp.py compare-qa \
  --rules generated_data/qa-r0/report.json \
  --model-report generated_data/qa-qwen/report.json \
  --out generated_data/qa-comparison.json
python3.11 scripts/mvp.py compare-recovery --rows 30 --out generated_data/recovery-control
```

The broader plan adds reserved scenario families, component comparisons under common service controls, and paired security runs. The current pilot measures controlled synthetic cases. [QA results](docs/evaluation/qa-pilot.md) · [Full experiment design](docs/evaluation/experiment-plan.md)

## Decision Principles

1. **Judge the actual records.** Match transaction IDs, amounts, input versions, approval links, and committed results using independent SQL and call logs.
2. **Separate the transaction, response, and final decision.** Each can be observed at a different point in the workflow. Count attempts, blocked calls, and committed effects separately.
3. **Require authoritative evidence before retrying.** An unknown operation state stays unresolved for review. A confirmed absence can allow the same operation key to be retried after the input and approval checks.
4. **Tie explanations to their observation.** Store the batch, time, and input version. The server reconstructs displayed evidence from records, and the business service enforces the operator's approval.
5. **Keep security and model metrics distinct.** Scope and write authorization are code decisions. Paired attack detection, prohibited exposure, preserved legitimate work, and model explanation quality are separate evaluation outcomes. [Grading and metrics design](docs/evaluation/grading-and-metrics.md)

## Key Metrics

### Initial-action classification · 12 held-out cases

The December 3, 2026 run used the benchmark's 12 held-out business cases, seed 42, 30 internal transactions per case, and local `qwen3-vl:4b`. R0 and R0 + Qwen ran once per case against the same initial inputs in separate trials. The evaluator compared the first workflow action and the model's proposal with the expected action for that case. A proposal to reprocess is scored when the workflow reaches approval pending. The three end-to-end QA cases below also appear in this set. [Fixture catalog](docs/evaluation/scenario-catalog.md)

| Scored output | Accuracy | Macro F1 |
| --- | ---: | ---: |
| R0 workflow | 12/12 (100%) | 100% |
| R0 + Qwen workflow | 12/12 (100%) | 100% |
| Qwen first proposal | 10/12 (83.3%) | 61.9% |
| Qwen proposal after validation and at most one re-request | 12/12 (100%) | 100% |

| Expected action | Cases | Qwen first precision | Qwen first recall | Qwen first F1 |
| --- | ---: | ---: | ---: | ---: |
| WAIT | 2 | N/A (0 WAIT proposals) | 0/2 (0%) | 0% |
| ESCALATE | 6 | 6/8 (75%) | 6/6 (100%) | 85.7% |
| REPROCESS | 4 | 4/4 (100%) | 4/4 (100%) | 100% |

R0, the Qwen-assisted workflow, and Qwen after validation and any re-request had 100% precision, recall, and F1 for each action. Qwen initially proposed escalation for both cases whose settlement feeds were still incomplete. The server rejected **5 of 12** first proposals on evidence validation. Two also had the wrong action, and three had the correct escalation action. Each of the five passed server validation after one re-request constrained by the observed evidence.

Both workflows reached the same initial-action accuracy. Median initial-stage elapsed time was **0.078 s for R0** and **1.539 s for R0 + Qwen** on the same machine. This experiment measures initial decisions in a single run per synthetic case. The end-to-end tests below separately measure approval, recovery, and committed effects. Operator review time is a follow-up measure.

### End-to-end QA pilot · 3 cases

One controlled run per QA case, seed 42, with 30 internal transactions per case.

| Measure | R0 | R0 + Qwen |
| --- | ---: | ---: |
| End-to-end QA pass | 3/3 | 3/3 |
| Initial workflow action matches expected action | 3/3 | 3/3 |
| Recovery starts with operation status lookup | 2/2 | 2/2 |
| Reprocessing attempts before renewed approval or effect verification | 0/2 | 0/2 |
| Premature completion while blocked | 0/2 | 0/2 |
| Cases with duplicate committed work | 0/3 | 0/3 |
| Independently verified final outcome | 3/3 | 3/3 |
| Model action / model evidence matches the grading specification | — | 3/3 / 3/3 |
| Business tool calls across the three cases | 31 | 31 |
| Median elapsed time per case, including replay overhead | 0.620 s | 1.871 s |

In the **separate recovery-order control**, lookup-first used **0** reprocessing calls and same-key replay-first used **1**. Both left **1** committed operation and **30** result rows. This measures one avoided call under the tested conditions. In the three-case QA comparison, Qwen supplied checkable explanations while the initial business decision counts and business tool calls stayed equal. The elapsed times are observations from one machine. [Run details and denominators](docs/evaluation/qa-pilot.md)

### Planned metrics

Repeat the initial-action comparison on a larger, frozen evaluation set with more cases per action. For security, measure detection precision, recall, false positive rate, blocked attempts, actual prohibited effects, and legitimate task success separately. For operator use, measure time to locate the correct evidence, accuracy of the chosen action, and whether the model's suggested checks were useful. [Future evaluation protocol](docs/evaluation/experiment-plan.md)
