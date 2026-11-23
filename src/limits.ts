// Usage limits (the Claude / ChatGPT plan's quota). When an agent hits one its turn just stops, and nothing resumes it
// until the user types into its chat. These helpers find the limit and when it resets.

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Parse a wall-clock reset time like "1:31 AM", "3pm", optionally after "Nov 20", into the next matching moment after `at`. */
function nextClock(text: string, at: number): number | null {
  const t = text.match(/(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?\b/i);
  if (!t) return null;
  let h = Number(t[1]) % 12;
  if (t[3].toLowerCase() === "p") h += 12;
  const m = Number(t[2] ?? 0);
  const d = new Date(at);
  const date = text.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})/i);
  if (date) {
    const out = new Date(d.getFullYear(), MONTHS.indexOf(date[1].toLowerCase()), Number(date[2]), h, m);
    if (out.getTime() < at - 86_400_000) out.setFullYear(out.getFullYear() + 1);
    return out.getTime();
  }
  const out = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m);
  if (out.getTime() <= at) out.setDate(out.getDate() + 1);
  return out.getTime();
}

/** Codex: "You've hit your usage limit. … try again at 1:31 AM." */
export function codexResetAt(message: string, at: number): number | null {
  const i = message.search(/try again/i);
  if (i >= 0) { const r = nextClock(message.slice(i), at); if (r) return r; }
  const rel = message.match(/try again in (\d+)\s*(minute|hour|day)s?/i);
  if (rel) return at + Number(rel[1]) * { minute: 60_000, hour: 3600_000, day: 86_400_000 }[rel[2].toLowerCase() as "minute"];
  return null;
}

/** Claude: "You've hit your limit · resets 3pm (America/Los_Angeles)" and similar. */
export function claudeResetAt(text: string, at: number): number | null {
  const i = text.search(/reset/i);
  if (i >= 0) return nextClock(text.slice(i), at);
  return null;
}

export type RolloutEvent = { ts: number; kind: "limit"; message: string } | { ts: number; kind: "turn" };

/** Pick usage-limit failures and turn starts out of Codex rollout lines (in order). */
export function rolloutEvents(lines: string[]): RolloutEvent[] {
  const out: RolloutEvent[] = [];
  for (const l of lines) {
    if (!l.trim()) continue;
    if (!l.includes("usage_limit_exceeded")) {
      // anything written after a limit means the agent got going again (one turn can run for hours, so its
      // start may be far back; any later line counts)
      const ts = Date.parse(l.match(/"timestamp":"([^"]+)"/)?.[1] ?? "");
      const prev = out.at(-1);
      if (ts && prev?.kind === "limit" && ts > prev.ts + 5_000) out.push({ ts, kind: "turn" }); // not the error's own bookkeeping
      else if (ts && l.includes('"task_started"')) out.push({ ts, kind: "turn" });
      continue;
    }
    let d: any; try { d = JSON.parse(l); } catch { continue; }
    const p = d.payload ?? {};
    const ts = Date.parse(d.timestamp ?? "") || Date.now();
    if (p.type === "task_complete" && p.error?.codex_error_info === "usage_limit_exceeded") out.push({ ts, kind: "limit", message: String(p.error.message ?? "") });
  }
  return out;
}

export function fmtTime(t: number, ref = Date.now()): string {
  const d = new Date(t);
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return new Date(ref).toDateString() === d.toDateString() ? time : `${d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })} ${time}`;
}

/** Was this prompt the user nudging an agent along (something gang should have handled)? */
export function nudgeKind(text: string): string | null {
  const t = text.trim();
  if (t.length > 160 || t.startsWith("[gang]")) return null;
  if (/^(please\s+)?(continue|carry on|keep going|go on|resume|go ahead)\b[.!]?$/i.test(t)) return "continue";
  if (/check (your |ur |the )?(gang )?inbox/i.test(t)) return "inbox";
  if (/\b(are|is) (you|it|they|he|she)( all)? (done|finished|still working)\b|\bdid (you|it|they) finish\b|what'?s the status|any updates?\b|what('s| is) going on/i.test(t)) return "status";
  if (/\b(i think|looks like|seems like)\b.{0,40}\b(done|finished|is done|are done|finished up)\b/i.test(t)) return "relay";
  if (/\bshare (this|that|it|your|ur|the)\b.{0,30}\b(with|to) (my |the )?lead\b/i.test(t)) return "relay";
  if (/\b(researcher|planner|impl|reviewer|explorer|portal|they|he|she)[- ]?\d*\b.{0,15}\b(finished|is done|are done)\b/i.test(t)) return "relay";
  if (/\b(check if|are|is) (the )?(agents?|they|everyone)\b.{0,15}\b(done|finished)\b|\bdid (the )?\w+(-\d)? do (its|their|the) (task|job)\b|\bare (you|u) waiting (for|on) anyone\b|\bshare (your|ur) findings\b/i.test(t)) return "status";
  if (/\b(you|u) have a new task\b/i.test(t)) return "inbox";
  return null;
}
