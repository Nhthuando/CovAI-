import React from "react";
import { Skeleton } from "../../common/Skeleton.jsx";

/**
 * Shared loading shape for the Unit, Integration, and System test telemetry
 * strips. Keeping the same geometry prevents the workspace header from
 * jumping while background discovery is still preparing the matrix.
 */
export default function TestWorkspaceKpiSkeleton() {
  return (
    <div
      className="rounded-lg bg-[var(--color-surface)] border border-[var(--color-border)] grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-[var(--color-border)] overflow-hidden"
      aria-busy="true"
      aria-label="Loading test coverage metrics"
    >
      {["lg:col-span-5", "lg:col-span-3", "lg:col-span-2", "lg:col-span-2"].map(
        (colSpan, index) => (
          <div key={index} className={`${colSpan} px-4 py-3 space-y-2`}>
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-6 w-16" />
          </div>
        ),
      )}
    </div>
  );
}
