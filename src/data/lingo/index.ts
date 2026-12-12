import type { LingoTerm } from "./types";
import { MYSQL_LINGO } from "./mysql";
import { PERF_LINGO } from "./perf";
import { MIXUP_LINGO } from "./mixup";
import { AGENT_LINGO } from "./agent";
import { AGENT_OBS_LINGO } from "./agent-obs";
import { PI_LINGO } from "./pi";
import { DSH_LINGO } from "./dsh";
import { AGENT_ARCH_LINGO } from "./agent-arch";
import { OPENCLI_LINGO } from "./opencli";
import { PERSONAL_AI_LINGO } from "./personal-ai";
import { AGENTS_SDK_LINGO } from "./agents-sdk";
import { PRODUCTION_AGENT_LINGO } from "./production-agent";
import { PI_DURABLE_LINGO } from "./pi-durable";
import { CLAUDE_MODS_LINGO } from "./claude-mods";
import { MULTI_HARNESS_LINGO } from "./multi-harness";
import { HARNESS_ESSAY_LINGO } from "./harness-essay";
import { CODE_MODE_LINGO } from "./code-mode";
import { PSTACK_LINGO } from "./pstack";
import { PRODUCTION_OBS_LINGO } from "./production-obs";
import { LINUX_PROCESS_LINGO } from "./linux-process";
import { LINUX_TTY_LINGO } from "./linux-tty";
import { LINUX_SANDBOX_LINGO } from "./linux-sandbox";
import { LINUX_CONTAINER_LINGO } from "./linux-container";

export type { LingoTerm } from "./types";

/**
 * Merge domain packs into one site-wide glossary.
 * Duplicate `id` or case-insensitive `alias` fails the build so two packs
 * cannot silently disagree.
 */
export function mergeLingoPacks(...packs: LingoTerm[][]): LingoTerm[] {
  const byId = new Map<string, LingoTerm>();
  const aliasOwner = new Map<string, string>();

  for (const pack of packs) {
    for (const term of pack) {
      if (byId.has(term.id)) {
        throw new Error(`Duplicate lingo id: ${term.id}`);
      }
      for (const alias of term.aliases) {
        const key = alias.toLowerCase();
        const owner = aliasOwner.get(key);
        // Same term may list "Redo Log" and "redo log"; only cross-term clashes fail.
        if (owner && owner !== term.id) {
          throw new Error(
            `Duplicate lingo alias "${alias}" shared by ${owner} and ${term.id}`
          );
        }
        aliasOwner.set(key, term.id);
      }
      byId.set(term.id, term);
    }
  }

  return [...byId.values()];
}

/** Canonical site glossary. Add new domain packs here as the bank grows. */
export const LINGO_TERMS: LingoTerm[] = mergeLingoPacks(
  MYSQL_LINGO,
  PERF_LINGO,
  MIXUP_LINGO,
  AGENT_LINGO,
  AGENT_OBS_LINGO,
  AGENT_ARCH_LINGO,
  PI_LINGO,
  DSH_LINGO,
  OPENCLI_LINGO,
  PERSONAL_AI_LINGO,
  AGENTS_SDK_LINGO,
  PRODUCTION_AGENT_LINGO,
  PI_DURABLE_LINGO,
  CLAUDE_MODS_LINGO,
  MULTI_HARNESS_LINGO,
  HARNESS_ESSAY_LINGO,
  CODE_MODE_LINGO,
  PSTACK_LINGO,
  PRODUCTION_OBS_LINGO,
  LINUX_PROCESS_LINGO,
  LINUX_TTY_LINGO,
  LINUX_SANDBOX_LINGO,
  LINUX_CONTAINER_LINGO
);
