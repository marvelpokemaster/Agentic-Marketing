"use client";

import React from "react";
import { usePathname } from "next/navigation";
import { SidebarNav } from "./SidebarNav";
import { HUDHeader } from "./HUDHeader";

interface AppShellProps {
  userEmail: string | null;
  children: React.ReactNode;
}

/**
 * Renders the app chrome (sidebar + HUD header) on every route, except the
 * immersive full-screen login page.
 */
export function AppShell({ userEmail, children }: AppShellProps) {
  const pathname = usePathname();

  if (pathname === "/login") {
    return <>{children}</>;
  }

  return (
    <div className="flex min-h-screen">
      <SidebarNav userEmail={userEmail} />

      <div className="flex-1 flex flex-col min-w-0">
        <HUDHeader />
        <main className="flex-1 min-w-0 flex flex-col">{children}</main>
      </div>
    </div>
  );
}
