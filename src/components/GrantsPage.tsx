/**
 * The grants screen: what agents and addons may reach, and taking it back.
 *
 * Rows arrive built from the main process — `inert` needs the filesystem and
 * `nesting` needs the other grants, so neither can be worked out here. This
 * file groups them, names the holders, and runs the two-step grant.
 */

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  Clock,
  FolderOpen,
  Loader2,
  Package,
  RefreshCw,
  Shield,
  Trash2,
  X,
} from "lucide-react";
import { KeystorePanel } from "./KeystorePanel";
import type { GrantRow, PickResult, ResourceKind } from "../../electron/grants/surface";
import type { Holder, Scope } from "../../electron/grants/types";

// =============================================================================
// Grouping
// =============================================================================

/**
 * One section per resource kind. Folders are the only kind today; boxes,
 * buckets and secrets join it, and the section headings are where the tab strip
 * goes when they do — which is why the list is grouped this way from the start.
 */
const KIND_LABELS: Record<ResourceKind, { title: string; blurb: string }> = {
  folder: {
    title: "Folders",
    blurb: "Read access to a folder on this computer, and everything inside it.",
  },
};

type View = "holder" | "resource";

interface Group {
  key: string;
  label: string;
  holder?: Holder;
  rows: GrantRow[];
}

const holderKey = (holder: Holder) => `${holder.type}:${holder.id}`;

function groupRows(rows: GrantRow[], view: View, nameOf: (holder: Holder) => string): Group[] {
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const key = view === "holder" ? holderKey(row.holder) : row.path;
    const existing = groups.get(key);
    if (existing) {
      existing.rows.push(row);
      continue;
    }
    groups.set(key, {
      key,
      label: view === "holder" ? nameOf(row.holder) : row.shortPath,
      ...(view === "holder" ? { holder: row.holder } : {}),
      rows: [row],
    });
  }
  // Newest grant first within a group, and the fullest group first.
  for (const group of groups.values()) {
    group.rows.sort((a, b) => Date.parse(b.grantedAt) - Date.parse(a.grantedAt));
  }
  return [...groups.values()].sort((a, b) => b.rows.length - a.rows.length || a.label.localeCompare(b.label));
}

/** The limits actually recorded on the grant. Empty is the normal case today. */
function limitWords(limits: Scope): string[] {
  const words: string[] = [];
  if (limits.maxFileBytes !== undefined) words.push(`files up to ${formatBytes(limits.maxFileBytes)}`);
  if (limits.maxBytes !== undefined) words.push(`${formatBytes(limits.maxBytes)} in total`);
  if (limits.extensions) {
    words.push(
      limits.extensions.length === 0
        ? "no file type allowed"
        : `only ${limits.extensions.map((e) => `.${e}`).join(", ")}`,
    );
  }
  if (limits.includeHidden === true) words.push("hidden files included");
  if (limits.from) words.push(`from ${formatDate(limits.from)}`);
  if (limits.until) words.push(`until ${formatDate(limits.until)}`);
  return words;
}

function formatBytes(count: number): string {
  if (count < 1024) return `${count} B`;
  if (count < 1024 * 1024) return `${Math.round(count / 1024)} KB`;
  return `${(count / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * A named month, not a numeric one. `toLocaleDateString()` rendered the grant
 * made on 2 December as "12/2/2026", which reads as 12 February to most of the
 * world and as 2 December to some of it — on a record whose whole job is to
 * tell the user what they agreed to and when.
 */
function formatDate(iso: string): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return iso;
  return new Date(at).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

// =============================================================================
// A row
// =============================================================================

const GrantRowView: React.FC<{
  row: GrantRow;
  holderName: string;
  showHolder: boolean;
  busy: boolean;
  onRevoke: () => void;
}> = ({ row, holderName, showHolder, busy, onRevoke }) => {
  const limits = limitWords(row.limits);

  return (
    <div className="flex items-start gap-3 px-3 py-1.5 rounded-lg border border-gray-800 bg-gray-900/40">
      <div className="flex-1 min-w-0 space-y-1">
        {/* One line in the ordinary case. A grant with nothing unusual about it
            is a row to scan past, not to read, so the second line is spent only
            on what is NOT the default: limits that exist, nesting, inertness.
            "No added limits" said nothing and cost a line on every row. */}
        <div className="flex items-baseline gap-2 min-w-0">
          <span className="shrink-0 px-1.5 py-0.5 text-[10px] uppercase tracking-wide rounded bg-gray-800 text-gray-300">
            {row.verb}
          </span>
          {showHolder && <span className="shrink-0 text-sm text-gray-200">{holderName}</span>}
          {/* The full path is the hover: long paths neither wrap nor lose which
              folder they name. Drawn rather than left to the `title`
              attribute, which did not appear reliably here — and when it did,
              it arrived late and on top of the drawn one, two tooltips saying
              the same thing. `aria-label` carries the path for anyone reading
              through assistive technology without asking for a second
              tooltip. */}
          <span className="group/path relative flex-1 min-w-0" aria-label={row.path}>
            <span className="block text-sm font-mono text-gray-300 truncate">{row.shortPath}</span>
            <span className="pointer-events-none absolute left-0 top-full z-20 mt-1 hidden whitespace-pre rounded border border-gray-700 bg-gray-950 px-2 py-1 text-xs font-mono text-gray-200 shadow-lg group-hover/path:block">
              {row.path}
            </span>
          </span>
          {row.targetKind === "file" && (
            <span className="shrink-0 text-[10px] text-gray-500 uppercase tracking-wide">
              one file
            </span>
          )}
          <span className="shrink-0 flex items-baseline gap-2 text-xs text-gray-500">
            {limits.length > 0 && <span className="text-gray-400">{limits.join(" · ")}</span>}
            {row.nesting.contains > 0 && (
              // "narrower" was wrong: the count is of grants inside this one
              // whatever their scope, and a contained grant may well be wider.
              <span>
                Contains {row.nesting.contains} other grant{row.nesting.contains === 1 ? "" : "s"}
              </span>
            )}
            {row.nesting.inside && !row.nesting.narrowsParent && <span>Inside a wider grant</span>}
            <span title={row.grantedAt}>{formatDate(row.grantedAt)}</span>
          </span>
        </div>

        {row.inert && (
          <p className="flex items-start gap-1.5 text-xs text-sky-300/80">
            <Clock size={12} className="mt-0.5 shrink-0" />
            Waiting — the folder it names is not the folder that is there now, but it could be
            again. Nothing is broken and nobody revoked it.
          </p>
        )}

        {/* Loud in one direction only: an inner grant that is WIDER reads
            naturally, so only the tighter one needs saying. */}
        {row.nesting.narrowsParent && (
          <p className="flex items-start gap-1.5 text-xs text-amber-300/90">
            <AlertTriangle size={12} className="mt-0.5 shrink-0" />
            Tighter than the grant around it. Revoking this one widens what is allowed here
            rather than closing it.
          </p>
        )}
      </div>

      <button
        onClick={onRevoke}
        disabled={busy}
        className="shrink-0 px-2 py-1 text-xs rounded border border-gray-700 text-gray-400 hover:text-red-300 hover:border-red-500/40 disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center gap-1.5"
        title="Take this access away"
      >
        {busy ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
        Revoke
      </button>
    </div>
  );
};

// =============================================================================
// Granting: the folder first, then who gets it
// =============================================================================

/**
 * The manifest permission an add-on must have been granted before a folder
 * grant to it would reach anything. The same string as
 * `PERMISSION_VOCABULARY`'s entry in `electron/addons/manifest.ts`; the
 * renderer sees permissions as plain strings, so there is nothing to import.
 */
const FOLDER_PERMISSION = "folders:read";

interface Candidate {
  holder: Holder;
  name: string;
  /**
   * Whether a folder granted to this holder would actually be served. Every
   * agent reaches granted folders through its tools; an add-on reaches them
   * only if it declared `folders:read` and the user allowed it at install.
   * Offering one that did not would record a promise the app does not keep.
   */
  grantable: boolean;
}

const HolderPicker: React.FC<{
  folder: { path: string; shortPath: string };
  candidates: Candidate[];
  busy: boolean;
  onCancel: () => void;
  onGrant: (holders: Holder[]) => void;
}> = ({ folder, candidates, busy, onCancel, onGrant }) => {
  const [chosen, setChosen] = useState<string[]>([]);

  const toggle = (key: string) =>
    setChosen((current) =>
      current.includes(key) ? current.filter((k) => k !== key) : [...current, key],
    );

  const holders = candidates.filter((c) => chosen.includes(holderKey(c.holder))).map((c) => c.holder);

  return (
    <div className="p-4 rounded-xl border border-indigo-500/30 bg-indigo-950/20 space-y-3">
      <div>
        <p className="text-sm text-gray-200">
          Who may read <span className="font-mono" title={folder.path}>{folder.shortPath}</span>?
        </p>
        <p className="text-xs text-gray-500 mt-0.5">
          Choose as many as you like — one folder, one trip through the picker.
        </p>
      </div>

      {candidates.length === 0 ? (
        <p className="text-sm text-gray-500 italic">
          Nothing to grant this to yet. Add an agent in AI Chat first, or install an add-on that
          asks for folder access.
        </p>
      ) : (
        <div className="space-y-1 max-h-64 overflow-y-auto">
          {candidates.map((candidate) => {
            const key = holderKey(candidate.holder);
            const picked = chosen.includes(key);
            return (
              <button
                key={key}
                onClick={() => toggle(key)}
                className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left transition-all border ${
                  picked
                    ? "bg-indigo-900/20 border-indigo-500/30"
                    : "border-transparent hover:bg-gray-800/50"
                }`}
              >
                {candidate.holder.type === "agent" ? (
                  <Bot size={14} className="text-gray-400 shrink-0" />
                ) : (
                  <Package size={14} className="text-gray-400 shrink-0" />
                )}
                <span className="flex-1 text-sm text-gray-200 truncate">{candidate.name}</span>
                <span className="text-[10px] uppercase tracking-wide text-gray-600">
                  {candidate.holder.type}
                </span>
                {picked && <Check size={14} className="text-indigo-400 shrink-0" />}
              </button>
            );
          })}
        </div>
      )}

      <div className="flex items-center justify-end gap-2">
        <button
          onClick={onCancel}
          className="px-3 py-1.5 text-sm text-gray-400 hover:text-gray-200 rounded-lg transition-colors"
        >
          Cancel
        </button>
        <button
          onClick={() => onGrant(holders)}
          disabled={busy || holders.length === 0}
          className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:bg-gray-700 disabled:cursor-not-allowed text-white rounded-lg text-sm font-medium transition-colors flex items-center gap-1.5"
        >
          {busy ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
          Grant read access
        </button>
      </div>
    </div>
  );
};

// =============================================================================
// The page
// =============================================================================

/** A refusal that never opened a dialog would spin, so reopening is bounded. */
const MAX_PICKER_REOPENS = 4;

/**
 * A channel nothing has registered REJECTS rather than answering, so every call
 * out of this page is caught. Without it the page sits on "Reading the grant
 * records…" for ever and says nothing about why — which is what it did the
 * first time it was run against a build whose handlers were not wired up yet.
 */
async function callMain<T>(work: Promise<T> | undefined): Promise<T | { error: string }> {
  try {
    const result = await work;
    if (result === undefined) return { error: "This build has no grants bridge." };
    return result;
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** The error a caught call carries, or null when it answered. */
function failure(result: unknown): string | null {
  if (result && typeof result === "object" && "success" in result) {
    return (result as { success: boolean }).success === true
      ? null
      : (result as { error?: string }).error ?? "The grant records refused that.";
  }
  if (result && typeof result === "object" && "error" in result) {
    return (result as { error: string }).error;
  }
  return "The grant records could not be reached.";
}

export const GrantsPage: React.FC = () => {
  const [rows, setRows] = useState<GrantRow[]>([]);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [view, setView] = useState<View>("holder");
  const [loading, setLoading] = useState(true);
  /** False when the last load did not answer. The empty state is not shown
   * then: "nothing is shared" about records we could not read is a false
   * statement, and the banner above it is the true one. */
  const [reachable, setReachable] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [picked, setPicked] = useState<{ path: string; shortPath: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [granting, setGranting] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    const result = await callMain(window.electronAPI?.grants?.list());
    const error = failure(result);
    // A refusal is never read as an empty list: that would tell the user they
    // had granted nothing, which is a false statement rather than a missing one.
    if (error) {
      setNotice(error);
      setReachable(false);
    } else {
      setRows((result as { rows?: GrantRow[] }).rows ?? []);
      setNotice(null);
      setReachable(true);
    }
    setLoading(false);
  }, []);

  const loadCandidates = useCallback(async (): Promise<void> => {
    // One side at a time, not Promise.all: all-or-nothing meant that if the
    // add-on list rejected, a profile with three agents was told "no agents or
    // addons to grant this to yet. Add an agent in AI Chat first" and could not
    // grant at all. Either list failing should cost only its own names.
    const settle = async <T,>(call: () => Promise<T[]> | undefined): Promise<T[]> => {
      try {
        return (await call()) ?? [];
      } catch {
        return [];
      }
    };

    const [agents, addons] = await Promise.all([
      settle(() => window.electronAPI?.aiAgents?.get()),
      settle(() => window.electronAPI?.addons?.list()),
    ]);

    setCandidates([
      ...agents.map((agent: { id: unknown; name: string }) => ({
        holder: { type: "agent" as const, id: String(agent.id) },
        name: agent.name,
        grantable: true,
      })),
      ...addons.map((addon: { id: string; name: string; permissions?: unknown }) => ({
        holder: { type: "addon" as const, id: addon.id },
        name: addon.name,
        grantable:
          Array.isArray(addon.permissions) && addon.permissions.includes(FOLDER_PERMISSION),
      })),
    ]);
  }, []);

  /**
   * Who a folder may be granted to, as opposed to whose name a row can show.
   * Everything stays in `candidates` so an existing grant reads as a name
   * rather than an id; only what would really be served is offered.
   */
  const grantable = useMemo(
    () => candidates.filter((candidate) => candidate.grantable),
    [candidates],
  );

  /** The user backed out of naming holders: main forgets the pick. */
  const abandonPick = useCallback(async (): Promise<void> => {
    setPicked(null);
    setRefusal(null);
    await callMain(window.electronAPI?.grants?.forgetPick?.());
  }, []);

  useEffect(() => {
    void load();
    void loadCandidates();
    // NO UNMOUNT CLEANUP HERE, deliberately, and this is the second attempt.
    // Dropping the pick when this screen unmounts looks right and is not: every
    // tab's content stays mounted and inactive ones are hidden with CSS, so it
    // never fires on switching tabs — the case it was written for — and it DOES
    // fire on closing an Access tab, where the pick is keyed by sender and so
    // shared with any other Access tab, cancelling a grant in progress there.
    // Found by review 2026-12-03, after the first attempt shipped the comment
    // rather than the behaviour. The main process already forgets a pick on
    // navigation and on destroy; the rest waits for a signal that means what
    // this one appeared to.
  }, [load, loadCandidates]);

  const nameOf = useCallback(
    (holder: Holder): string => {
      const match = candidates.find((c) => holderKey(c.holder) === holderKey(holder));
      // The raw id when nothing claims it: a grant held by something that is
      // gone is still a grant, and hiding it would hide what to revoke.
      return match ? match.name : holder.id;
    },
    [candidates],
  );

  const sections = useMemo(() => {
    const kinds = [...new Set(rows.map((row) => row.resourceKind))];
    return kinds.map((kind) => ({
      kind,
      groups: groupRows(rows.filter((row) => row.resourceKind === kind), view, nameOf),
    }));
  }, [rows, view, nameOf]);

  const pickFolder = async (): Promise<void> => {
    setRefusal(null);
    for (let attempt = 0; attempt < MAX_PICKER_REOPENS; attempt += 1) {
      const answer = await callMain(window.electronAPI?.grants?.pickFolder());
      if (answer && typeof answer === "object" && "error" in answer) {
        setNotice((answer as { error: string }).error);
        return;
      }
      const result = answer as PickResult;
      if (!result || result.cancelled) return;
      if (result.refused) {
        // Named, and the picker opens again. There is nothing to click through:
        // a refused folder is never offered as a narrower one instead.
        setRefusal(result.refused);
        continue;
      }
      if (result.path && result.shortPath) {
        setRefusal(null);
        setPicked({ path: result.path, shortPath: result.shortPath });
        return;
      }
      return;
    }
  };

  const grant = async (holders: Holder[]): Promise<void> => {
    if (!picked) return;
    setGranting(true);
    const answer = await callMain(window.electronAPI?.grants?.create(picked.path, holders));
    setGranting(false);
    const result = answer as { success?: boolean; results?: { holder: Holder | null; success: boolean; error?: string }[] };
    const failures = (result?.results ?? []).filter((r) => r.success !== true);
    const error = failure(answer);
    if (error) {
      setNotice(failures[0]?.error ?? error);
    } else if (failures.length > 0) {
      setNotice(
        `Granted to ${holders.length - failures.length} of ${holders.length}: ${failures
          .map((f) => `${f.holder ? nameOf(f.holder) : "one holder"} — ${f.error}`)
          .join("; ")}`,
      );
    } else {
      setNotice(null);
    }
    setPicked(null);
    await load();
  };

  const revoke = async (row: GrantRow): Promise<void> => {
    setBusyId(row.id);
    const answer = await callMain(window.electronAPI?.grants?.revoke(row.id));
    setBusyId(null);
    const result = answer as { persisted?: boolean };
    const error = failure(answer);
    if (error) {
      setNotice(error);
    } else if (result.persisted === false) {
      // Revoked now, back after a restart. A boolean would lose that.
      setNotice(
        "Revoked for this session only — the change could not be saved, so it returns when " +
          "MosAIc restarts.",
      );
    } else {
      setNotice(null);
    }
    await load();
  };

  return (
    <div className="max-w-4xl mx-auto p-6 space-y-5">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold text-gray-100 flex items-center gap-2">
          <Shield size={20} className="text-indigo-400" />
          Access
        </h1>
        <p className="text-sm text-gray-500">
          What your agents and addons may reach outside MosAIc. Every grant here is read-only,
          applies to a whole folder, and is checked again on every single read.
        </p>
      </header>

      {notice && (
        <div className="flex items-start gap-2 p-3 rounded-lg border border-amber-500/30 bg-amber-950/20 text-sm text-amber-200">
          <AlertTriangle size={14} className="mt-0.5 shrink-0" />
          <span className="flex-1">{notice}</span>
          <button onClick={() => setNotice(null)} className="text-amber-400/70 hover:text-amber-200">
            <X size={14} />
          </button>
        </div>
      )}

      {refusal && (
        <div className="flex items-start gap-2 p-3 rounded-lg border border-red-500/30 bg-red-950/20 text-sm text-red-200">
          <X size={14} className="mt-0.5 shrink-0" />
          <span className="flex-1">{refusal}</span>
        </div>
      )}

      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-1 p-0.5 rounded-lg bg-gray-900 border border-gray-800">
          {(["holder", "resource"] as View[]).map((option) => (
            <button
              key={option}
              onClick={() => setView(option)}
              className={`px-3 py-1 text-xs rounded-md transition-colors ${
                view === option ? "bg-gray-800 text-gray-100" : "text-gray-500 hover:text-gray-300"
              }`}
            >
              {option === "holder" ? "By agent or addon" : "By folder"}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => void load()}
            className="p-1.5 text-gray-500 hover:text-gray-300 rounded-lg transition-colors"
            title="Refresh"
          >
            <RefreshCw size={14} />
          </button>
          <button
            onClick={() => void pickFolder()}
            disabled={picked !== null}
            className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:bg-gray-700 disabled:cursor-not-allowed text-white rounded-lg text-sm font-medium transition-colors flex items-center gap-1.5"
          >
            <FolderOpen size={14} />
            Share a folder
          </button>
        </div>
      </div>

      {picked && (
        <HolderPicker
          folder={picked}
          candidates={grantable}
          busy={granting}
          onCancel={() => void abandonPick()}
          onGrant={(holders) => void grant(holders)}
        />
      )}

      {loading ? (
        <div className="flex items-center gap-2 text-sm text-gray-500">
          <Loader2 size={14} className="animate-spin" />
          Reading the grant records…
        </div>
      ) : !reachable ? null : rows.length === 0 ? (
        <div className="p-6 rounded-xl border border-gray-800 bg-gray-900/40 text-center space-y-1">
          <p className="text-sm text-gray-300">Nothing outside MosAIc is shared yet.</p>
          <p className="text-xs text-gray-500">
            Share a folder and your agents can read what is in it — and only what is in it.
          </p>
        </div>
      ) : (
        sections.map((section) => (
          <section key={section.kind} className="space-y-3">
            <div className="flex items-baseline gap-2 pb-1 border-b border-gray-800">
              <h2 className="text-sm font-semibold text-gray-200">{KIND_LABELS[section.kind].title}</h2>
              <span className="text-xs text-gray-600">{KIND_LABELS[section.kind].blurb}</span>
            </div>

            {section.groups.map((group) => (
              <div key={group.key} className="space-y-1.5">
                <div className="flex items-center gap-2 px-1">
                  {view === "holder" && group.holder ? (
                    group.holder.type === "agent" ? (
                      <Bot size={14} className="text-gray-500" />
                    ) : (
                      <Package size={14} className="text-gray-500" />
                    )
                  ) : (
                    <FolderOpen size={14} className="text-gray-500" />
                  )}
                  <span className="text-sm text-gray-300">{group.label}</span>
                  <span className="text-xs text-gray-600">
                    {group.rows.length} grant{group.rows.length === 1 ? "" : "s"}
                  </span>
                </div>
                {group.rows.map((row) => (
                  <GrantRowView
                    key={row.id}
                    row={row}
                    holderName={nameOf(row.holder)}
                    showHolder={view === "resource"}
                    busy={busyId === row.id}
                    onRevoke={() => void revoke(row)}
                  />
                ))}
              </div>
            ))}
          </section>
        ))
      )}

      {/* The stored keys, below the grants and on the same screen: the same
          question asked of a different kind of thing, and where the bottom
          bar's lock mark sends the user. It renders nothing when there is no
          store. */}
      <KeystorePanel />
    </div>
  );
};
