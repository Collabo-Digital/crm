import { useState } from "react";
import { Link } from "react-router";
import { CircleAlert, FileSpreadsheet, MessagesSquare, Plus, Search, Workflow } from "lucide-react";

import { CartDiscountCard } from "~/components/app/automations/cart-discount-card";
import { CreateAutomationDialog } from "~/components/app/automations/create-automation-dialog";
import { PackTurnOnBanner } from "~/components/app/automations/pack-turn-on-banner";
import { ChannelBadge } from "~/components/app/channel-badge";
import { EmptyState } from "~/components/app/empty-state";
import { QueryErrorState } from "~/components/app/query-error-state";
import { SectionCard } from "~/components/app/section-card";
import { TableSkeleton } from "~/components/app/table-skeleton";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { PageHeader, PageHeaderActions, PageHeaderContent, PageHeaderDescription, PageHeaderTitle } from "~/components/ui/page-header";
import { useAutomations } from "~/hooks/use-automation-queries";
import { useTemplatePack } from "~/hooks/use-campaign-queries";
import { useCurrentRole } from "~/hooks/use-current-role";
import { useEntitlements } from "~/hooks/use-billing";
import { useAuthStore } from "~/stores/auth.store";
import { canEditAutomations } from "~/lib/permissions";
import { useDebounced } from "~/hooks/use-debounced";
import { AUTOMATION_STATUS_CLASS, AUTOMATION_STATUS_LABEL, CHANNEL_LABEL, PLAYBOOKS, type Playbook } from "~/lib/automation-blocks";
import { formatRelativeTime } from "~/lib/format-date";
import { PACK_STATE_CLASS, PACK_STATE_LABEL } from "~/lib/template-pack";
import { cn } from "~/lib/utils";
import type { AutomationStatus } from "~/types/api";
import { SOCIAL_CHANNELS_OFFERED, platformOffered } from "~/lib/channel-providers";


const PLATFORM_OF = { whatsapp: "WHATSAPP", instagram: "INSTAGRAM", facebook: "FACEBOOK" } as const;
export function meta() {
  return [{ title: "Automations | Collabo CRM" }];
}

const FILTERS: Array<{ value: AutomationStatus | ""; label: string }> = [
  { value: "", label: "All" },
  { value: "ACTIVE", label: "Live" },
  { value: "DRAFT", label: "Drafts" },
  { value: "PAUSED", label: "Paused" },
  { value: "ARCHIVED", label: "Archived" },
];

/** Every automation, how often it ran, and playbooks to start a new one from. */
export default function AutomationsPage() {
  const [status, setStatus] = useState<AutomationStatus | "">("");
  const [search, setSearch] = useState("");
  const debounced = useDebounced(search, 300);
  const { data, isLoading, isError, refetch } = useAutomations({ ...(status ? { status } : {}), ...(debounced.trim() ? { search: debounced.trim() } : {}) });
  const { role, permissions, isInfluencer } = useCurrentRole();
  const canManage = canEditAutomations(role, permissions);
  const [creating, setCreating] = useState<Playbook | null | "blank">(null);
  const rows = data?.data ?? [];
  // Collabo's recommended messages: whether they go live by themselves, and the cart discount.
  const { data: packView } = useTemplatePack();
  // The plan's limit on live automations the customer built; null: unlimited.
  const currentOrgId = useAuthStore((state) => state.currentOrgId);
  const { data: entitlements } = useEntitlements(currentOrgId);
  const maxActiveAutomations = entitlements?.limits.activeAutomations ?? null;
  const pack = packView?.pack ?? null;

  return (
    <div className="space-y-6">
      <PageHeader>
        <PageHeaderContent>
          <PageHeaderTitle>Automations</PageHeaderTitle>
          <PageHeaderDescription>{SOCIAL_CHANNELS_OFFERED ? "Answer comments, DMs and WhatsApp messages by themselves, follow up, tag and route — on every channel from one builder." : "Answer WhatsApp messages by themselves, follow up on orders and carts, tag and route — all from one builder."}</PageHeaderDescription>
        </PageHeaderContent>
        <PageHeaderActions>
          {!isInfluencer && SOCIAL_CHANNELS_OFFERED && (
            <Button asChild variant="outline" size="sm">
              <Link to="/campaigns/automations/starters">
                <MessagesSquare />
                Conversation starters
              </Link>
            </Button>
          )}
          {!isInfluencer && (
            <Button asChild variant="outline" size="sm">
              <Link to="/campaigns/automations/sheets">
                <FileSpreadsheet />
                Google Sheets
              </Link>
            </Button>
          )}
          {canManage && (
            <Button variant="accent" size="sm" onClick={() => setCreating("blank")}>
              <Plus />
              New automation
            </Button>
          )}
        </PageHeaderActions>
      </PageHeader>

      {entitlements && maxActiveAutomations !== null && (
        <p className="text-caption text-muted-foreground">
          {entitlements.used.activeAutomations} of {maxActiveAutomations} active automations on your plan. The messages Collabo sets up
          for you don't count.
        </p>
      )}

      {canManage && pack && <PackTurnOnBanner rows={rows} autoActivate={pack.autoActivate} />}

      <SectionCard
        title="Your automations"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex rounded-lg bg-muted p-0.5" role="tablist" aria-label="Filter by status">
              {FILTERS.map((f) => (
                <button
                  key={f.value}
                  type="button"
                  role="tab"
                  aria-selected={status === f.value}
                  onClick={() => setStatus(f.value)}
                  className={cn("rounded-md px-2.5 py-1 text-caption font-medium", status === f.value ? "bg-background shadow-sm" : "text-muted-foreground hover:text-foreground")}
                >
                  {f.label}
                </button>
              ))}
            </div>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search" className="h-8 w-40 pl-7" aria-label="Search automations" />
            </div>
          </div>
        }
      >
        {isError ? (
          <div className="p-5">
            <QueryErrorState resource="automations" onRetry={() => void refetch()} />
          </div>
        ) : isLoading ? (
          <TableSkeleton rows={3} columns={4} />
        ) : rows.length === 0 ? (
          <div className="p-8">
            <EmptyState
              icon={Workflow}
              title={status || debounced ? "Nothing matches" : "No automations yet"}
              description={status || debounced ? "Try another filter." : "Start from a playbook below, or build one from scratch."}
            />
          </div>
        ) : (
          <div className="divide-y">
            {rows.map((a) => (
              <Link key={a.id} to={`/campaigns/automations/${a.id}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3 hover:bg-muted/50">
                {/* On a phone the name and its notes take the first line, the counts and status the second. */}
                <div className="min-w-0 basis-full sm:basis-0 sm:flex-1">
                  <p className="flex items-center gap-2 truncate text-body font-medium">
                    {a.name}
                    {a.lastError && a.status === "ACTIVE" && <CircleAlert className="size-3.5 shrink-0 text-danger" aria-label="Last run stopped" />}
                  </p>
                  <p className="mt-0.5 flex items-center gap-2 truncate text-caption text-muted-foreground">
                    {a.packKey && <span className="shrink-0">Recommended by Collabo</span>}
                    <ChannelBadge platform={a.channel?.platform ?? a.platform} name={a.channel?.name} size={11} />
                    {/* Only once it has been changed and republished; "v1" means nothing to a store owner. */}
                    {a.version > 1 && <span>Version {a.version}</span>}
                  </p>
                  {a.packNote && <p className="mt-0.5 text-caption text-muted-foreground">{a.packNote}</p>}
                </div>
                <span className="text-caption tabular-nums text-muted-foreground sm:w-24 sm:text-right">
                  {a.triggeredCount.toLocaleString("en-IN")} run{a.triggeredCount === 1 ? "" : "s"}
                </span>
                <span className="hidden w-28 text-caption text-muted-foreground sm:inline">{a.lastTriggeredAt ? `Last ${formatRelativeTime(a.lastTriggeredAt)}` : "Not run yet"}</span>
                {/* A pack automation shows where it stands with Meta; paused, failed and archived say so as before. */}
                {a.packState && (a.status === "DRAFT" || a.status === "ACTIVE") ? (
                  <span className={cn("ml-auto rounded-full px-2 py-0.5 text-micro font-medium sm:ml-0", PACK_STATE_CLASS[a.packState])}>{PACK_STATE_LABEL[a.packState]}</span>
                ) : (
                  <span className={cn("ml-auto rounded-full px-2 py-0.5 text-micro font-medium sm:ml-0", AUTOMATION_STATUS_CLASS[a.status])}>{AUTOMATION_STATUS_LABEL[a.status]}</span>
                )}
              </Link>
            ))}
          </div>
        )}
      </SectionCard>

      {pack && packView?.sets.includes("online_store") && (canManage || pack.cartDiscount) && <CartDiscountCard discount={pack.cartDiscount} readOnly={!canManage} />}

      {canManage && (
        <SectionCard title="Start from a playbook" description="Each opens as a draft with our suggested wording, to adjust before you publish.">
          <div className="grid gap-3 p-5 sm:grid-cols-2 lg:grid-cols-3">
            {PLAYBOOKS.filter((p) => (!isInfluencer || p.channels.includes("instagram")) && p.channels.some((c) => platformOffered(PLATFORM_OF[c]))).map((p) => (
              <button
                key={p.key}
                type="button"
                onClick={() => setCreating(p)}
                className="flex flex-col items-start gap-1.5 rounded-xl border bg-card p-4 text-left outline-none transition-colors hover:border-brand hover:bg-brand/5 focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <span className="text-body font-semibold">{p.name}</span>
                <span className="text-caption text-muted-foreground">{p.description}</span>
                <span className="mt-auto pt-1 text-micro text-muted-foreground">{p.channels.map((c) => CHANNEL_LABEL[c]).join(" · ")}</span>
              </button>
            ))}
          </div>
        </SectionCard>
      )}

      {creating && <CreateAutomationDialog playbook={creating === "blank" ? null : creating} onClose={() => setCreating(null)} />}
    </div>
  );
}
