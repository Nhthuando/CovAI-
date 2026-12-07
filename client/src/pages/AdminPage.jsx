import { Link, useSearchParams } from "react-router-dom";
import { ArrowLeft, Activity, Users, Gauge, Shield } from "lucide-react";
import { useAuth } from "../hooks/useAuth";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../components/ui/tabs";
import AdminOverviewTab from "../components/admin/AdminOverviewTab";
import AdminUsersTab from "../components/admin/AdminUsersTab";
import AdminAiQuotaTab from "../components/admin/AdminAiQuotaTab";

const VALID_TABS = new Set(["overview", "users", "ai-quota"]);

function resolveTab(rawTab) {
  return VALID_TABS.has(rawTab) ? rawTab : "overview";
}

export default function AdminPage() {
  const { systemRole, user } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = resolveTab(searchParams.get("tab"));

  const handleTabChange = (nextTab) => {
    const resolved = resolveTab(nextTab);
    setSearchParams({ tab: resolved }, { replace: true });
  };

  return (
    <div
      data-testid="admin-page"
      className="min-h-screen bg-[var(--color-bg)] text-[var(--color-text)] font-sans flex flex-col"
    >
      <header className="h-14 border-b border-[var(--color-border)] bg-[var(--color-surface)] px-4 sm:px-6 flex items-center justify-between gap-4 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-8 h-8 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] flex items-center justify-center text-[var(--color-primary)] shrink-0">
            <Shield className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-base font-semibold tracking-tight text-[var(--color-text)] truncate">
                CovAI Admin
              </h1>
              <Badge variant="default" className="font-mono tabular-nums">
                {systemRole || "ADMIN"}
              </Badge>
            </div>
            {user?.email && (
              <p className="text-xs text-[var(--color-text-muted)] font-mono truncate">
                {user.email}
              </p>
            )}
          </div>
        </div>

        <Button variant="secondary" size="sm" asChild>
          <Link to="/projects" data-testid="admin-back-to-projects">
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to Projects</span>
          </Link>
        </Button>
      </header>

      <main className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 py-6">
        <Tabs value={activeTab} onValueChange={handleTabChange} className="space-y-6">
          <TabsList aria-label="Admin workspace sections">
            <TabsTrigger value="overview" data-testid="admin-tab-overview">
              <Activity className="w-4 h-4" />
              <span>Overview &amp; Analytics</span>
            </TabsTrigger>
            <TabsTrigger value="users" data-testid="admin-tab-users">
              <Users className="w-4 h-4" />
              <span>User Management</span>
            </TabsTrigger>
            <TabsTrigger value="ai-quota" data-testid="admin-tab-ai-quota">
              <Gauge className="w-4 h-4" />
              <span>AI Quota</span>
            </TabsTrigger>
          </TabsList>

          <TabsContent value="overview">
            <AdminOverviewTab />
          </TabsContent>

          <TabsContent value="users">
            <AdminUsersTab />
          </TabsContent>

          <TabsContent value="ai-quota">
            <AdminAiQuotaTab />
          </TabsContent>
        </Tabs>
      </main>
    </div>
  );
}
