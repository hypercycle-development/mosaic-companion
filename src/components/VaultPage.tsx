import React, { useEffect, useState, useCallback, useMemo } from "react";
import {
  Plus,
  Trash2,
  Edit3,
  Check,
  X,
  Lock,
  Package,
  Bot,
  Loader2,
  ChevronDown,
  ChevronRight,
  Shield,
  FileText,
  AlignLeft,
  AlertTriangle,
  Download,
  Inbox,
} from "lucide-react";
import { AIAgentConfig, PROVIDER_INFO } from "../types/ai";

// =============================================================================
// Types (mirrors electron/integrations/vault/types.ts)
// =============================================================================

type BoxSourceType = "manual" | "import" | "connector";

interface VaultBox {
  id: string;
  name: string;
  description?: string;
  sourceType: BoxSourceType;
  createdAt: number;
  updatedAt: number;
}

interface VaultEntry {
  id: string;
  label?: string;
  content: string;
  createdAt: number;
  updatedAt: number;
}

// ── Bucket Bridge shapes (mirrors electron/integrations/vault/bucket-bridge.ts) ──
interface ImportableBucket {
  owner: string;
  ownerName: string;
  bucket: string;
  kind: string;
  label: string;
  itemCount: number;
  bytes: number;
  updatedAt: string;
}

interface ImportResult {
  success: boolean;
  boxId?: string;
  added?: number;
  skipped?: number;
  error?: string;
}

const SOURCE_LABELS: Record<BoxSourceType, { label: string; color: string }> = {
  manual: { label: "Manual", color: "text-gray-400" },
  import: { label: "Import", color: "text-blue-400" },
  connector: { label: "Connector", color: "text-emerald-400" },
};

// =============================================================================
// Add / Edit Box Form
// =============================================================================

const BoxForm: React.FC<{
  initial?: { name: string; description: string; sourceType: BoxSourceType };
  onSubmit: (data: {
    name: string;
    description: string;
    sourceType: BoxSourceType;
  }) => void;
  onCancel: () => void;
  submitLabel: string;
}> = ({ initial, onSubmit, onCancel, submitLabel }) => {
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [sourceType, setSourceType] = useState<BoxSourceType>(
    initial?.sourceType ?? "manual",
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    onSubmit({ name: name.trim(), description: description.trim(), sourceType });
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="p-4 bg-gray-900/50 border border-gray-700 rounded-xl space-y-4"
    >
      <div>
        <label className="block text-sm text-gray-400 mb-1">Box Name *</label>
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="w-full px-3 py-2 bg-gray-950 border border-gray-700 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none transition-all text-gray-100 text-sm"
          placeholder="e.g. Alice's Emails"
          autoFocus
        />
      </div>

      <div>
        <label className="block text-sm text-gray-400 mb-1">
          Description (optional)
        </label>
        <input
          type="text"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          className="w-full px-3 py-2 bg-gray-950 border border-gray-700 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none transition-all text-gray-100 text-sm"
          placeholder="What does this box contain?"
        />
      </div>

      <div>
        <label className="block text-sm text-gray-400 mb-1">Source Type</label>
        <select
          value={sourceType}
          onChange={(e) => setSourceType(e.target.value as BoxSourceType)}
          className="w-full px-3 py-2 bg-gray-950 border border-gray-700 rounded-lg text-gray-100 text-sm outline-none focus:ring-2 focus:ring-indigo-500"
        >
          <option value="manual">Manual — User-added content</option>
          <option value="import">Import — One-time bulk import</option>
          <option value="connector">Connector — Ongoing input</option>
        </select>
      </div>

      <div className="flex items-center gap-2 justify-end">
        <button
          type="button"
          onClick={onCancel}
          className="px-3 py-1.5 text-gray-400 hover:text-gray-200 rounded-lg transition-colors text-sm"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={!name.trim()}
          className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:bg-gray-700 disabled:cursor-not-allowed text-white rounded-lg font-medium transition-colors text-sm flex items-center gap-1.5"
        >
          <Check size={14} />
          {submitLabel}
        </button>
      </div>
    </form>
  );
};

// =============================================================================
// Agent Access Panel (per-box)
// =============================================================================

const AgentAccessPanel: React.FC<{
  box: VaultBox;
  agents: AIAgentConfig[];
  onToggleAccess: (agentId: string, hasAccess: boolean) => void;
}> = ({ box, agents, onToggleAccess }) => {
  if (agents.length === 0) {
    return (
      <div className="px-4 py-3 text-sm text-gray-500 italic">
        No agents configured. Add agents in AI Chat settings first.
      </div>
    );
  }

  return (
    <div className="space-y-1 px-2 pb-3">
      {agents.map((agent) => {
        const hasAccess = agent.boxAccess?.includes(box.id) ?? false;
        const providerColor = PROVIDER_INFO[agent.provider]?.color ?? "#6B7280";

        return (
          <button
            key={agent.id}
            onClick={() => onToggleAccess(agent.id, hasAccess)}
            className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg transition-all text-left ${
              hasAccess
                ? "bg-indigo-900/15 border border-indigo-500/20"
                : "hover:bg-gray-800/50 border border-transparent"
            }`}
          >
            {/* Agent color dot */}
            <div
              className="w-2 h-2 rounded-full shrink-0"
              style={{
                backgroundColor: providerColor,
                boxShadow: hasAccess ? `0 0 6px ${providerColor}` : "none",
              }}
            />

            {/* Agent name & model */}
            <div className="flex-1 min-w-0">
              <span className="text-sm text-gray-200 block truncate">
                {agent.name}
              </span>
              <span className="text-[10px] text-gray-500 font-mono truncate block">
                {agent.model}
              </span>
            </div>

            {/* Access toggle */}
            <div
              className={`w-8 h-1.5 rounded-full transition-colors duration-200 relative shrink-0 ${
                hasAccess ? "bg-indigo-900" : "bg-gray-800"
              }`}
            >
              <div
                className={`absolute -top-1 w-3.5 h-3.5 rounded-full shadow-sm transition-all duration-200 ${
                  hasAccess
                    ? "left-[18px] bg-indigo-500"
                    : "left-0 bg-gray-600"
                }`}
                style={
                  hasAccess
                    ? {
                        boxShadow:
                          "0 0 8px color-mix(in srgb, var(--primary, #6366f1) 60%, transparent)",
                      }
                    : {}
                }
              />
            </div>
          </button>
        );
      })}
    </div>
  );
};

// =============================================================================
// Box Content Panel
// =============================================================================

const BoxContentPanel: React.FC<{ box: VaultBox; onEntryCountChange: (count: number) => void }> = ({
  box,
  onEntryCountChange,
}) => {
  const [entries, setEntries] = useState<VaultEntry[]>([]);
  /** Set when the box's file exists but could not be read. Writes are refused
   * in this state by the main process; the UI must not offer them either, and
   * must not present the box as empty. */
  const [unreadable, setUnreadable] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [label, setLabel] = useState("");
  const [content, setContent] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadEntries = useCallback(async () => {
    setIsLoading(true);
    const loaded = await window.electronAPI?.vault?.getBoxContent(box.id);
    if (!loaded) {
      setUnreadable("the vault could not be reached");
      setEntries([]);
      onEntryCountChange(0);
      setShowForm(false);
      setIsLoading(false);
      return;
    }
    if (loaded.state === "unreadable") {
      // No `?? []` here, deliberately. Falling back to an empty array is what
      // made an unreadable box look like an empty one you could type into.
      setUnreadable(loaded.reason);
      setEntries([]);
      onEntryCountChange(0);
      setShowForm(false);
    } else {
      setUnreadable(null);
      setEntries(loaded.entries);
      onEntryCountChange(loaded.entries.length);
    }
    setIsLoading(false);
  }, [box.id, onEntryCountChange]);

  useEffect(() => {
    loadEntries();
  }, [loadEntries]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!content.trim()) return;
    setIsSaving(true);
    setError(null);
    const result = await window.electronAPI?.vault?.addEntry(box.id, {
      content: content.trim(),
      label: label.trim() || undefined,
    });
    if (result?.success) {
      setContent("");
      setLabel("");
      setShowForm(false);
      loadEntries();
    } else {
      setError(result?.error ?? "Failed to add entry");
    }
    setIsSaving(false);
  };

  const handleDelete = async (entryId: string) => {
    const result = await window.electronAPI?.vault?.deleteEntry(box.id, entryId);
    if (result?.success) loadEntries();
  };

  if (isLoading) {
    return (
      <div className="py-4 flex justify-center">
        <Loader2 size={18} className="animate-spin text-gray-500" />
      </div>
    );
  }

  if (unreadable) {
    return (
      <div className="px-3 pb-3">
        <div className="px-3 py-3 bg-amber-900/20 border border-amber-900/40 rounded-lg space-y-1">
          <p className="text-xs text-amber-300 font-medium">This box could not be read</p>
          <p className="text-[11px] text-amber-200/70">
            Its file is still on disk exactly as it was — nothing has been changed or deleted.
            MosAIc will not write to this box until it can read it. If you delete the box, the
            file is kept rather than destroyed, so nothing here can be lost by accident.
          </p>
          <p className="text-[11px] text-amber-200/50 font-mono break-all">{unreadable}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="px-3 pb-3 space-y-2">
      {/* Error */}
      {error && (
        <div className="px-3 py-2 bg-red-900/20 border border-red-900/40 rounded-lg flex items-center gap-2">
          <X size={12} className="text-red-400 cursor-pointer" onClick={() => setError(null)} />
          <span className="text-xs text-red-300">{error}</span>
        </div>
      )}

      {/* Entry list */}
      {entries.length === 0 && !showForm ? (
        <div className="text-center py-6 text-gray-600">
          <AlignLeft size={24} className="mx-auto mb-2 opacity-30" />
          <p className="text-xs">No entries yet</p>
        </div>
      ) : (
        <div className="space-y-2">
          {entries.map((entry) => (
            <div
              key={entry.id}
              className="group p-3 bg-gray-950/60 border border-gray-800 rounded-lg relative"
            >
              {entry.label && (
                <p className="text-[10px] font-semibold text-gray-400 uppercase tracking-wider mb-1">
                  {entry.label}
                </p>
              )}
              <p className="text-xs text-gray-300 whitespace-pre-wrap break-words leading-relaxed">
                {entry.content}
              </p>
              <p className="text-[9px] text-gray-600 mt-1.5">
                {new Date(entry.createdAt).toLocaleString()}
              </p>
              <button
                onClick={() => handleDelete(entry.id)}
                className="absolute top-2 right-2 p-1 text-gray-700 hover:text-red-400 hover:bg-red-500/10 rounded opacity-0 group-hover:opacity-100 transition-all"
                title="Delete entry"
              >
                <Trash2 size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Add entry form */}
      {showForm ? (
        <form onSubmit={handleAdd} className="space-y-2 p-3 bg-gray-900/50 border border-gray-700 rounded-lg">
          <input
            type="text"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            className="w-full px-2.5 py-1.5 bg-gray-950 border border-gray-700 rounded-md text-gray-100 text-xs outline-none focus:ring-1 focus:ring-indigo-500"
            placeholder="Label (optional)"
          />
          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            className="w-full px-2.5 py-1.5 bg-gray-950 border border-gray-700 rounded-md text-gray-100 text-xs outline-none focus:ring-1 focus:ring-indigo-500 resize-none"
            placeholder="Enter content..."
            rows={4}
            autoFocus
          />
          <div className="flex items-center gap-2 justify-end">
            <button
              type="button"
              onClick={() => { setShowForm(false); setLabel(""); setContent(""); setError(null); }}
              className="px-2.5 py-1 text-gray-400 hover:text-gray-200 rounded text-xs transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!content.trim() || isSaving}
              className="px-3 py-1 bg-indigo-600 hover:bg-indigo-500 disabled:bg-gray-700 disabled:cursor-not-allowed text-white rounded text-xs font-medium flex items-center gap-1"
            >
              {isSaving ? <Loader2 size={10} className="animate-spin" /> : <Check size={10} />}
              Add
            </button>
          </div>
        </form>
      ) : (
        <button
          onClick={() => setShowForm(true)}
          className="w-full flex items-center justify-center gap-1.5 px-3 py-2 text-gray-500 hover:text-gray-200 hover:bg-gray-800/50 border border-dashed border-gray-800 rounded-lg text-xs transition-all"
        >
          <Plus size={12} />
          Add Entry
        </button>
      )}
    </div>
  );
};

// =============================================================================
// Single Box Card
// =============================================================================

const BoxCard: React.FC<{
  box: VaultBox;
  agents: AIAgentConfig[];
  onDelete: (id: string) => void;
  onUpdate: (
    id: string,
    updates: { name?: string; description?: string; sourceType?: BoxSourceType },
  ) => void;
  onToggleAgentAccess: (agentId: string, boxId: string, hasAccess: boolean) => void;
}> = ({ box, agents, onDelete, onUpdate, onToggleAgentAccess }) => {
  const [isEditing, setIsEditing] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState<"content" | "access">("content");
  const [entryCount, setEntryCount] = useState(0);

  const sourceInfo = SOURCE_LABELS[box.sourceType];
  const accessCount = agents.filter(
    (a) => a.boxAccess?.includes(box.id),
  ).length;

  if (isEditing) {
    return (
      <BoxForm
        initial={{
          name: box.name,
          description: box.description ?? "",
          sourceType: box.sourceType,
        }}
        submitLabel="Save"
        onCancel={() => setIsEditing(false)}
        onSubmit={(data) => {
          onUpdate(box.id, data);
          setIsEditing(false);
        }}
      />
    );
  }

  return (
    <div className="bg-gray-900/50 border border-gray-800 rounded-xl overflow-hidden transition-all">
      {/* Header row */}
      <div className="flex items-center gap-3 p-4">
        {/* Icon */}
        <div className="w-10 h-10 rounded-lg bg-indigo-500/10 flex items-center justify-center shrink-0">
          <Package size={20} className="text-indigo-400" />
        </div>

        {/* Name + meta */}
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium text-gray-200 truncate">
            {box.name}
          </p>
          <div className="flex items-center gap-2 mt-0.5">
            <span className={`text-[10px] font-mono ${sourceInfo.color}`}>
              {sourceInfo.label}
            </span>
            <span className="text-[10px] text-gray-600">·</span>
            <span className="text-[10px] text-gray-500">
              {new Date(box.createdAt).toLocaleDateString()}
            </span>
            {accessCount > 0 && (
              <>
                <span className="text-[10px] text-gray-600">·</span>
                <span className="text-[10px] text-gray-400 flex items-center gap-0.5">
                  <Bot size={10} />
                  {accessCount} agent{accessCount !== 1 ? "s" : ""}
                </span>
              </>
            )}
            {entryCount > 0 && (
              <>
                <span className="text-[10px] text-gray-600">·</span>
                <span className="text-[10px] text-gray-400 flex items-center gap-0.5">
                  <FileText size={10} />
                  {entryCount} entr{entryCount !== 1 ? "ies" : "y"}
                </span>
              </>
            )}
          </div>
          {box.description && (
            <p className="text-xs text-gray-500 mt-1 truncate">
              {box.description}
            </p>
          )}
        </div>

        {/* Actions */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            onClick={() => setIsExpanded(!isExpanded)}
            className="p-1.5 text-gray-500 hover:text-gray-200 hover:bg-gray-800 rounded-lg transition-colors"
            title="Agent access"
          >
            {isExpanded ? (
              <ChevronDown size={16} />
            ) : (
              <ChevronRight size={16} />
            )}
          </button>
          <button
            onClick={() => setIsEditing(true)}
            className="p-1.5 text-gray-500 hover:text-gray-200 hover:bg-gray-800 rounded-lg transition-colors"
            title="Edit box"
          >
            <Edit3 size={14} />
          </button>
          <button
            onClick={() => onDelete(box.id)}
            className="p-1.5 text-gray-500 hover:text-red-400 hover:bg-red-500/10 rounded-lg transition-colors"
            title="Delete box"
          >
            <Trash2 size={14} />
          </button>
        </div>
      </div>

      {/* Expandable panel */}
      {isExpanded && (
        <div className="border-t border-gray-800">
          {/* Tab bar */}
          <div className="flex border-b border-gray-800">
            <button
              onClick={() => setActiveTab("content")}
              className={`flex items-center gap-1.5 px-4 py-2 text-[10px] font-bold uppercase tracking-widest transition-colors ${
                activeTab === "content"
                  ? "text-indigo-400 border-b-2 border-indigo-500"
                  : "text-gray-600 hover:text-gray-400"
              }`}
            >
              <FileText size={10} />
              Content
            </button>
            <button
              onClick={() => setActiveTab("access")}
              className={`flex items-center gap-1.5 px-4 py-2 text-[10px] font-bold uppercase tracking-widest transition-colors ${
                activeTab === "access"
                  ? "text-indigo-400 border-b-2 border-indigo-500"
                  : "text-gray-600 hover:text-gray-400"
              }`}
            >
              <Shield size={10} />
              Agent Access
            </button>
          </div>

          {/* Tab content */}
          {activeTab === "content" ? (
            <BoxContentPanel box={box} onEntryCountChange={setEntryCount} />
          ) : (
            <AgentAccessPanel
              box={box}
              agents={agents}
              onToggleAccess={(agentId, hasAccess) =>
                onToggleAgentAccess(agentId, box.id, hasAccess)
              }
            />
          )}
        </div>
      )}
    </div>
  );
};

// =============================================================================
// Bucket Bridge Panel (WP3) — addon bucket → Vault import, user-initiated
// =============================================================================

const formatBytes = (n: number): string => {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
};

const BucketBridgePanel: React.FC<{
  boxes: VaultBox[];
  onImported: () => void;
}> = ({ boxes, onImported }) => {
  const [buckets, setBuckets] = useState<ImportableBucket[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  // Selection state: which bucket, and which destination.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [destMode, setDestMode] = useState<"new" | "existing">("new");
  const [newBoxName, setNewBoxName] = useState("");
  const [existingBoxId, setExistingBoxId] = useState<string>("");

  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);

  const loadBuckets = useCallback(async () => {
    setLoading(true);
    setListError(null);
    try {
      const list = await window.electronAPI?.vault?.listImportableBuckets();
      setBuckets(list ?? []);
    } catch (err) {
      setListError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadBuckets();
  }, [loadBuckets]);

  const selected = buckets.find(
    (b) => `${b.owner}|${b.bucket}|${b.kind}` === selectedKey,
  );

  const canImport =
    !!selected &&
    !importing &&
    (destMode === "new"
      ? newBoxName.trim().length > 0
      : existingBoxId.length > 0);

  const handleImport = async () => {
    if (!selected || !canImport) return;
    setImporting(true);
    setImportError(null);
    setResult(null);
    try {
      const res = await window.electronAPI?.vault?.importBucket({
        owner: selected.owner,
        bucket: selected.bucket,
        kind: selected.kind,
        target:
          destMode === "new"
            ? { newBoxName: newBoxName.trim() }
            : { boxId: existingBoxId },
      });
      if (res?.success) {
        setResult(res);
        setNewBoxName("");
        setExistingBoxId("");
        setSelectedKey(null);
        onImported();
      } else {
        setImportError(res?.error ?? "Import failed");
      }
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  // ── Loading ──
  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 p-6 text-gray-500 text-sm">
        <Loader2 size={16} className="animate-spin" />
        Scanning addon buckets…
      </div>
    );
  }

  // ── Error ──
  if (listError) {
    return (
      <div className="p-4 bg-red-900/20 border border-red-900/40 rounded-lg space-y-2">
        <p className="text-sm text-red-300 font-medium flex items-center gap-2">
          <AlertTriangle size={14} />
          Could not scan addon buckets
        </p>
        <p className="text-xs text-red-200/70 font-mono break-all">{listError}</p>
        <button
          onClick={loadBuckets}
          className="text-xs text-red-300 hover:text-red-200 underline"
        >
          Retry
        </button>
      </div>
    );
  }

  // ── Empty ──
  if (buckets.length === 0) {
    return (
      <div className="p-4 bg-gray-900/50 border border-gray-700 rounded-lg text-sm text-gray-500">
        No addon buckets are available to import. Buckets appear here when an
        installed addon writes data to its own bucket.
      </div>
    );
  }

  return (
    <div className="p-4 bg-gray-900/50 border border-gray-700 rounded-xl space-y-4">
      {/* Bucket picker */}
      <div>
        <label className="block text-sm text-gray-400 mb-2">
          Choose a bucket to import
        </label>
        <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
          {buckets.map((b) => {
            const key = `${b.owner}|${b.bucket}|${b.kind}`;
            const isSel = key === selectedKey;
            return (
              <button
                key={key}
                onClick={() => {
                  setSelectedKey(key);
                  setResult(null);
                  setImportError(null);
                }}
                className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-left transition-all ${
                  isSel
                    ? "bg-indigo-900/20 border border-indigo-500/30"
                    : "bg-gray-950/50 border border-gray-800 hover:border-gray-600"
                }`}
              >
                <Package
                  size={14}
                  className={isSel ? "text-indigo-400" : "text-gray-600"}
                />
                <div className="flex-1 min-w-0">
                  <div className="text-sm text-gray-200 truncate">
                    {b.label || b.bucket}
                  </div>
                  <div className="text-[10px] text-gray-500 truncate">
                    {b.ownerName} · {b.itemCount} items · {formatBytes(b.bytes)}
                  </div>
                </div>
                {isSel && <Check size={14} className="text-indigo-400" />}
              </button>
            );
          })}
        </div>
      </div>

      {/* Destination selection */}
      {selected && (
        <div className="space-y-2">
          <label className="block text-sm text-gray-400">
            Import into
          </label>
          <div className="flex gap-2">
            <button
              onClick={() => setDestMode("new")}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                destMode === "new"
                  ? "bg-indigo-600 text-white"
                  : "bg-gray-800 text-gray-400 hover:text-gray-200"
              }`}
            >
              New box
            </button>
            <button
              onClick={() => setDestMode("existing")}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                destMode === "existing"
                  ? "bg-indigo-600 text-white"
                  : "bg-gray-800 text-gray-400 hover:text-gray-200"
              }`}
            >
              Existing box
            </button>
          </div>

          {destMode === "new" ? (
            <input
              type="text"
              value={newBoxName}
              onChange={(e) => setNewBoxName(e.target.value)}
              className="w-full px-3 py-2 bg-gray-950 border border-gray-700 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 outline-none transition-all text-gray-100 text-sm"
              placeholder="New box name, e.g. Gmail Export"
            />
          ) : (
            <select
              value={existingBoxId}
              onChange={(e) => setExistingBoxId(e.target.value)}
              className="w-full px-3 py-2 bg-gray-950 border border-gray-700 rounded-lg text-gray-100 text-sm outline-none focus:ring-2 focus:ring-indigo-500"
            >
              <option value="">Select a box…</option>
              {boxes.map((box) => (
                <option key={box.id} value={box.id}>
                  {box.name}
                </option>
              ))}
            </select>
          )}
          <p className="text-[11px] text-gray-500">
            Import is additive: existing entries are never modified or
            duplicated.
          </p>
        </div>
      )}

      {/* Import action */}
      {selected && (
        <button
          onClick={handleImport}
          disabled={!canImport}
          className="flex items-center gap-2 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:bg-gray-700 disabled:cursor-not-allowed text-white rounded-lg font-medium transition-colors text-sm"
        >
          {importing ? (
            <Loader2 size={14} className="animate-spin" />
          ) : (
            <Download size={14} />
          )}
          {importing ? "Importing…" : "Import"}
        </button>
      )}

      {/* Error */}
      {importError && (
        <div className="p-3 bg-red-900/20 border border-red-900/40 rounded-lg">
          <p className="text-sm text-red-300">{importError}</p>
        </div>
      )}

      {/* Result — the real counts the bridge reports */}
      {result?.success && (
        <div className="p-3 bg-emerald-900/20 border border-emerald-900/40 rounded-lg">
          <p className="text-sm text-emerald-300 font-medium">
            Import complete: {result.added ?? 0} added
            {(result.skipped ?? 0) > 0 && `, ${result.skipped} skipped (already imported)`}
          </p>
        </div>
      )}
    </div>
  );
};

// =============================================================================
// Agent proposals (WP2) — the user side of the proposal flow
// =============================================================================

/** Mirrors `VaultProposal` in electron/integrations/vault/proposals.ts. Only the
 *  fields this panel renders; the IPC layer returns the full record. */
interface PendingProposal {
  id: string;
  agentId: string;
  agentName?: string;
  boxId: string;
  label?: string;
  content: string;
  rationale?: string;
  createdAt: string;
  expiresAt: string;
}

type ProposalDecision = "approve" | "reject";

/** Long proposals are read in two steps: an agent can legally propose 256 KB,
 *  which is far more than a review card can show at once. */
const PROPOSAL_PREVIEW_CHARS = 320;

const formatWhen = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "unknown time";
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
};

const daysUntil = (iso: string): number | null => {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  return Math.ceil((t - Date.now()) / 86_400_000);
};

/**
 * Fetch the pending queue. Called from loadData, but must never be the reason
 * the page fails to load: a broken proposal file degrades to "no proposals",
 * which is a missing statement, not a false one — the boxes below still show.
 */
const loadPendingProposals = async (): Promise<PendingProposal[]> => {
  const api = window.electronAPI?.vault;
  if (!api?.listProposals) return [];
  try {
    const list = await api.listProposals("pending");
    return ((list ?? []) as Array<PendingProposal & { status?: string }>).filter((proposal) => proposal.status === "pending");
  } catch (err) {
    console.error("[VaultPage] Failed to load proposals:", err);
    return [];
  }
};

const ProposalCard: React.FC<{
  proposal: PendingProposal;
  boxName: string | null;
  isDeciding: boolean;
  onDecide: (decision: ProposalDecision) => void;
}> = ({ proposal, boxName, isDeciding, onDecide }) => {
  const [expanded, setExpanded] = useState(false);
  const isLong = proposal.content.length > PROPOSAL_PREVIEW_CHARS;
  const shown =
    expanded || !isLong
      ? proposal.content
      : `${proposal.content.slice(0, PROPOSAL_PREVIEW_CHARS).trimEnd()}…`;
  const expiresIn = daysUntil(proposal.expiresAt);

  return (
    <div className="p-4 bg-gray-900/60 border border-gray-800 rounded-lg space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm text-gray-200 font-medium truncate">
            {proposal.label?.trim() || "Untitled note"}
          </p>
          <p className="text-xs text-gray-500 mt-0.5">
            from {proposal.agentName?.trim() || "an agent that no longer exists"}
            {" · for "}
            {boxName ? `\u201c${boxName}\u201d` : "a box that no longer exists"}
            {" · "}
            {formatWhen(proposal.createdAt)}
          </p>
        </div>
        {expiresIn !== null && (
          <span className="shrink-0 text-[11px] text-gray-500">
            {expiresIn <= 0
              ? "expires today"
              : `${expiresIn} day${expiresIn === 1 ? "" : "s"} left`}
          </span>
        )}
      </div>

      <pre className="text-xs text-gray-300 whitespace-pre-wrap break-words font-sans bg-gray-950/60 border border-gray-800 rounded p-3">
        {shown}
      </pre>

      {isLong && (
        <button
          onClick={() => setExpanded((v) => !v)}
          className="text-[11px] text-indigo-400 hover:text-indigo-300"
        >
          {expanded ? "Show less" : `Show all ${proposal.content.length.toLocaleString()} characters`}
        </button>
      )}

      {proposal.rationale?.trim() && (
        <p className="text-xs text-gray-400 italic">
          &ldquo;{proposal.rationale.trim()}&rdquo;
        </p>
      )}

      <div className="flex items-center gap-2">
        <button
          disabled={isDeciding || !boxName}
          onClick={() => onDecide("approve")}
          title={
            boxName
              ? "Save this note into the box"
              : "The box this was written for no longer exists, so there is nowhere to save it"
          }
          className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-indigo-600 text-white rounded-lg text-xs font-medium transition-colors"
        >
          {isDeciding ? (
            <Loader2 size={13} className="animate-spin" />
          ) : (
            <Check size={13} />
          )}
          Approve &amp; save
        </button>
        <button
          disabled={isDeciding}
          onClick={() => onDecide("reject")}
          className="flex items-center gap-1.5 px-3 py-1.5 bg-gray-800 hover:bg-gray-700 disabled:opacity-40 disabled:cursor-not-allowed text-gray-300 rounded-lg text-xs font-medium transition-colors"
        >
          <X size={13} />
          Reject
        </button>
      </div>
    </div>
  );
};

const ProposalsPanel: React.FC<{
  proposals: PendingProposal[];
  boxNames: Map<string, string>;
  decidingId: string | null;
  onDecide: (proposalId: string, decision: ProposalDecision) => void;
}> = ({ proposals, boxNames, decidingId, onDecide }) => {
  if (proposals.length === 0) return null;

  return (
    <div className="p-4 bg-gray-900/40 border border-indigo-500/20 rounded-xl space-y-3">
      <div className="flex items-center gap-2">
        <Inbox size={16} className="text-indigo-400" />
        <h2 className="text-sm font-semibold text-gray-200">
          {proposals.length} note{proposals.length === 1 ? "" : "s"} waiting for your review
        </h2>
      </div>
      <p className="text-xs text-gray-500">
        Agents can suggest a written note for a box, but they cannot put one there
        themselves. Nothing below is in your vault yet: it is saved only if you
        approve it, and rejecting discards it.
      </p>
      <div className="space-y-3">
        {proposals.map((p) => (
          <ProposalCard
            key={p.id}
            proposal={p}
            boxName={boxNames.get(p.boxId) ?? null}
            isDeciding={decidingId === p.id}
            onDecide={(decision) => onDecide(p.id, decision)}
          />
        ))}
      </div>
    </div>
  );
};

// =============================================================================
// Vault Page
// =============================================================================

export const VaultPage: React.FC = () => {
  const [boxes, setBoxes] = useState<VaultBox[]>([]);
  const [agents, setAgents] = useState<AIAgentConfig[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [showAddForm, setShowAddForm] = useState(false);
  const [showBridge, setShowBridge] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Set when vault.json itself is unreadable. Every box read degrades to an
   * empty list in that state, so without this the page would say "no boxes"
   * about a vault that may be full — a false statement, not just a missing one. */
  const [configError, setConfigError] = useState<string | null>(null);
  /** Agent-authored notes awaiting a decision. Nothing in this list is in the
   * vault: it is a queue of suggestions, and only an approve writes. */
  const [proposals, setProposals] = useState<PendingProposal[]>([]);
  /** The proposal currently being decided — bounds the buttons and shows the
   * spinner, so a double click cannot send two decisions. */
  const [decidingId, setDecidingId] = useState<string | null>(null);

  // ── Load data ──────────────────────────────────────────────────────────────
  const loadData = useCallback(async () => {
    try {
      const [loadedBoxes, loadedAgents, cfgError, loadedProposals] =
        await Promise.all([
          window.electronAPI?.vault?.getBoxes() ?? [],
          window.electronAPI?.aiAgents?.get() ?? [],
          window.electronAPI?.vault?.configError() ?? null,
          loadPendingProposals(),
        ]);
      setBoxes(loadedBoxes);
      setAgents(loadedAgents);
      setConfigError(cfgError);
      setProposals(loadedProposals);
    } catch (err) {
      console.error("[VaultPage] Failed to load:", err);
    }
    setIsLoading(false);
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  /** Proposal → box name. A proposal's boxId may point at a box that has since
   * been deleted; the map lookup returning nothing is how the card learns that. */
  const boxNames = useMemo(
    () => new Map(boxes.map((b) => [b.id, b.name])),
    [boxes],
  );

  // ── CRUD handlers ──────────────────────────────────────────────────────────
  const handleAddBox = async (data: {
    name: string;
    description: string;
    sourceType: BoxSourceType;
  }) => {
    setError(null);
    const result = await window.electronAPI?.vault?.addBox(data);
    if (result?.success) {
      setShowAddForm(false);
      loadData();
    } else {
      setError(result?.error ?? "Failed to create box");
    }
  };

  const handleUpdateBox = async (
    id: string,
    updates: { name?: string; description?: string; sourceType?: BoxSourceType },
  ) => {
    setError(null);
    const result = await window.electronAPI?.vault?.updateBox(id, updates);
    if (result?.success) {
      loadData();
    } else {
      setError(result?.error ?? "Failed to update box");
    }
  };

  const handleDeleteBox = async (id: string) => {
    const box = boxes.find((b) => b.id === id);
    if (
      !window.confirm(
        `Delete box "${box?.name}"? This cannot be undone.`,
      )
    )
      return;

    setError(null);
    const result = await window.electronAPI?.vault?.deleteBox(id);
    if (result?.success) {
      if (result.setAside) {
        // The box's content could not be read, so it was not destroyed. Saying
        // so matters: the user asked for a delete and did not entirely get one.
        setError(
          `"${box?.name}" was removed, but its contents could not be read and so were ` +
          `not deleted. The file has been kept at ${result.setAside}`,
        );
      }
      loadData();
    } else {
      setError(result?.error ?? "Failed to delete box");
    }
  };

  // ── Agent access toggle ────────────────────────────────────────────────────
  const handleToggleAgentAccess = async (
    agentId: string,
    boxId: string,
    currentlyHasAccess: boolean,
  ) => {
    const agent = agents.find((a) => a.id === agentId);
    if (!agent) return;

    const currentAccess = agent.boxAccess ?? [];
    const newAccess = currentlyHasAccess
      ? currentAccess.filter((id) => id !== boxId)
      : [...currentAccess, boxId];

    const result = await window.electronAPI?.aiAgents?.update(agentId, {
      boxAccess: newAccess,
    });
    if (result?.success) {
      loadData();
    }
  };

  /**
   * Record the user's decision. The write itself happens in the main process
   * (proposals.ts → addEntry), so this only reports what came back: an error
   * here means nothing was written, and the proposal stays in the queue.
   */
  const handleDecideProposal = async (
    proposalId: string,
    decision: ProposalDecision,
  ) => {
    setError(null);
    setDecidingId(proposalId);
    try {
      const result = await window.electronAPI?.vault?.decideProposal(
        proposalId,
        decision,
      );
      if (!result) {
        setError(
          "Your decision did not reach MosAIc. The note is still waiting — please try again.",
        );
        return;
      }
      if (result.success === false) {
        setError(result.error || "MosAIc could not record your decision");
        return;
      }
      await loadData();
    } catch (err) {
      console.error("[VaultPage] Failed to decide proposal:", err);
      setError("MosAIc could not record your decision");
    } finally {
      setDecidingId(null);
    }
  };

  // ── Render ────────────────────────────────────────────────────────────────
  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="animate-spin text-gray-500" size={32} />
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto px-6 py-8 space-y-8">
      {/* The vault index itself could not be read. Every box list below is
          empty as a consequence, so this has to be said before the page shows
          what looks like an empty vault. */}
      {configError && (
        <div className="px-4 py-3 bg-amber-900/20 border border-amber-900/40 rounded-lg space-y-1">
          <p className="text-sm text-amber-300 font-medium">
            Your vault index could not be read
          </p>
          <p className="text-xs text-amber-200/70">
            Any boxes you have are still on disk and have not been changed, but MosAIc cannot
            list them right now. It will not create or modify boxes until it can read the
            index again, so nothing can be written over.
          </p>
          <p className="text-[11px] text-amber-200/50 font-mono break-all">{configError}</p>
        </div>
      )}

      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-500/10 flex items-center justify-center">
            <Lock size={22} className="text-indigo-400" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-white tracking-wide">
              Vault
            </h1>
            <p className="text-sm text-gray-500">
              Organize your data into named boxes and control agent access
            </p>
          </div>
        </div>

        {!showAddForm && (
          <div className="flex items-center gap-2">
            <button
              onClick={() => {
                setShowBridge((v) => !v);
                setError(null);
              }}
              className={`flex items-center gap-2 px-4 py-2 rounded-lg font-medium transition-colors text-sm ${
                showBridge
                  ? "bg-gray-800 text-indigo-300 border border-indigo-500/30"
                  : "bg-gray-800 hover:bg-gray-700 text-gray-300"
              }`}
            >
              <Download size={16} />
              Import from Addon
            </button>
            <button
              onClick={() => {
                setShowAddForm(true);
                setError(null);
              }}
              className="flex items-center gap-2 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg font-medium transition-colors text-sm"
            >
              <Plus size={16} />
              New Box
            </button>
          </div>
        )}
      </div>

      {/* Proposals (WP2): agent-submitted entries awaiting review. Placed
          directly under the header because an unread proposal is the only
          thing on this page with a deadline — it expires, and until it is
          decided the agent's write has not happened. */}
      <ProposalsPanel
        proposals={proposals}
        boxNames={boxNames}
        onDecide={handleDecideProposal}
        decidingId={decidingId}
      />

      {/* Bucket Bridge (WP3): one-way addon bucket → Vault import */}
      {showBridge && (
        <BucketBridgePanel
          boxes={boxes}
          onImported={loadData}
        />
      )}

      {/* Storage notice. Since #110, box contents are sealed with the OS
          keychain (safeStorage) on write. The caveat stays because the seal
          can fail: when the platform cannot encrypt, the write falls back to
          plaintext, so the honest statement is conditional, not absent. */}
      <div className="p-3 bg-amber-900/20 border border-amber-900/40 rounded-lg flex items-start gap-2">
        <AlertTriangle size={14} className="text-amber-400 shrink-0 mt-0.5" />
        <span className="text-sm text-amber-200/90">
          Box contents are encrypted with your operating system's keychain. If
          the keychain is unavailable, contents fall back to unencrypted
          storage on this device.
        </span>
      </div>

      {/* Error banner */}
      {error && (
        <div className="p-3 bg-red-900/20 border border-red-900/40 rounded-lg flex items-center gap-2">
          <X
            size={14}
            className="text-red-400 cursor-pointer shrink-0"
            onClick={() => setError(null)}
          />
          <span className="text-sm text-red-300">{error}</span>
        </div>
      )}

      {/* Add Box Form */}
      {showAddForm && (
        <BoxForm
          submitLabel="Create Box"
          onCancel={() => {
            setShowAddForm(false);
            setError(null);
          }}
          onSubmit={handleAddBox}
        />
      )}

      {/* Boxes List */}
      {boxes.length === 0 && !showAddForm ? (
        <div className="text-center py-16 border border-dashed border-gray-700 rounded-xl">
          <Package className="mx-auto size-14 text-gray-700 mb-4" />
          <h3 className="text-lg font-medium text-gray-400 mb-2">
            No boxes yet
          </h3>
          <p className="text-sm text-gray-600 mb-6 max-w-sm mx-auto">
            Boxes are named containers for your data. Create one and then assign
            agent access to control what each AI agent can see.
          </p>
          <button
            onClick={() => setShowAddForm(true)}
            className="inline-flex items-center gap-2 px-4 py-2 bg-gray-800 hover:bg-gray-700 text-gray-200 border border-gray-700 rounded-lg transition-colors text-sm"
          >
            <Plus size={16} />
            Create your first box
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          {boxes.map((box) => (
            <BoxCard
              key={box.id}
              box={box}
              agents={agents}
              onDelete={handleDeleteBox}
              onUpdate={handleUpdateBox}
              onToggleAgentAccess={handleToggleAgentAccess}
            />
          ))}
        </div>
      )}

      {/* Info footer */}
      {boxes.length > 0 && (
        <div className="text-center">
          <p className="text-xs text-gray-600">
            {boxes.length} box{boxes.length !== 1 ? "es" : ""} · Click the arrow on any box to manage agent access
          </p>
        </div>
      )}
    </div>
  );
};
