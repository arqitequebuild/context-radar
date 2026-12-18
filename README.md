# ContextRadar

**Deterministic release-readiness gating and automated risk auditing for Jira and Confluence, built on Atlassian Forge and Rovo.**

## Problem & Solution

Software releases rarely fail because of a single catastrophic bug—they fail because critical context slips through the cracks before deployment: an unowned database migration, an unresolved upstream blocker, or a payment handler missing acceptance specifications.

**ContextRadar** acts as an automated, deterministic release gate inside Jira:
- Evaluates every active ticket in a project to compute an objective **0–100 Release Readiness Score** and an overall project gate verdict (**`GO`** vs. **`HOLD`**).
- Surfaces actionable, human-readable remediation steps for every **`NO-GO`** ticket.
- Syncs standardized gate labels (`contextradar-go`, `contextradar-nogo`) to Jira issues idempotently—preventing timeline spam and redundant writes.
- Exposes a Rovo Agent (**`ContextRadar Release Auditor`**) backed by Forge actions (`scan`, `audit`, `remediate`) so teams can audit and fix release blockers conversationally.

## Deterministic Scoring & Gating Rules

ContextRadar evaluates live Jira issue metadata, link graphs, and linked Confluence context using repeatable rules:

| Signal / Condition | Impact | Gate Behavior |
| :--- | :--- | :--- |
| **Active Upstream Blocker (`is blocked by`)** | `-25` penalty | Forces **`NO-GO`** and elevates project gate to **`HOLD`** |
| **Missing Description / Acceptance Specs** | `-20` penalty | Flags missing specification risk and recommends adding specs |
| **Unassigned Owner** | Score deduction | Flags missing release accountability |
| **Linked Jira Dependencies & Confluence Docs** | Context enrichment | Verifies cross-issue dependencies and documentation coverage |
| **Idempotent Gate Label Sync** | Zero-churn writes | Compares current issue labels against computed verdicts before calling Jira write APIs (`0 updated` when unchanged) |

## Forge & Rovo Architecture

- **Runtime:** Atlassian Forge (`v2.0.0`, deployed to `production`)
- **Modules (`manifest.yml`):**
  - Jira Project Page & Issue Panel UI for real-time project scanning, filtering (`All`, `NO-GO`, `CAUTION`, `GO`, `Blockers`), and one-click idempotent label syncing.
  - `rovo:agent` (**ContextRadar Release Auditor**) configured with three Forge `action` handlers (`scan`, `audit`, `remediate`) sharing the same deterministic scoring engine.
- **Security & Permissions:** Strictly scoped to least-privilege Jira permissions (`read:jira-work`, `write:jira-work`).

## Deployment & Evaluation Note

1. **Production Status:** `v2.0.0` is deployed and verified in `production` on `contextradar.atlassian.net` with a single clean installation.
2. **Rovo UI Provisioning Note:** On newly created consumer-domain test organizations, Atlassian's Rovo Chat / Studio site selector may remain unprovisioned in the UI during trial activation. All deterministic scoring, blocker detection, remediation logic, and idempotent Jira label writes are live in Jira's production UI, and the complete `rovo:agent` and `action` declarations are ready in `manifest.yml` and `src/` for immediate execution on any Rovo-enabled evaluation workspace.
3. **Forge CLI Commands:**
   - `forge deploy` to push backend or UI updates to your target environment.
   - `forge install` to install onto an Atlassian site.
   - `forge tunnel` for local invocation proxying during development.