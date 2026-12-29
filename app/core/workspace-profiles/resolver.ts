import { STANDARD_OR3_PROFILE, STANDARD_OR3_PROFILE_ID } from "./builtins";
import { WorkspaceProfileV1Schema, type WorkspaceProfileV1 } from "./schema";
import type {
  ResolvedWorkspaceProfile,
  ResolvedWorkspaceProfileGroup,
  WorkspaceProfileDeploymentLimits,
  WorkspaceProfileDiagnostic,
  WorkspaceProfileDiagnosticCode,
  WorkspaceProfileInventory,
} from "./types";

export function resolveWorkspaceProfile(
  input: unknown,
  inventory: WorkspaceProfileInventory,
  limits: WorkspaceProfileDeploymentLimits,
  options: { missingProfileId?: string } = {},
): ResolvedWorkspaceProfile {
  const parsed = WorkspaceProfileV1Schema.safeParse(input);
  const diagnostics: WorkspaceProfileDiagnostic[] = [];
  let profile: WorkspaceProfileV1;
  let usedFallback = false;
  const sourceProfileId =
    options.missingProfileId ??
    (isRecord(input) && typeof input.id === "string"
      ? input.id
      : STANDARD_OR3_PROFILE_ID);

  if (!parsed.success) {
    profile = STANDARD_OR3_PROFILE;
    usedFallback = true;
    diagnostics.push({
      code: options.missingProfileId ? "missing-profile" : "invalid-profile",
      message: options.missingProfileId
        ? `Workspace profile "${options.missingProfileId}" is unavailable`
        : "Workspace profile is invalid",
      id: options.missingProfileId,
    });
    diagnostics.push({
      code: "fallback-standard",
      message: "Resolved Standard OR3 instead",
      id: STANDARD_OR3_PROFILE_ID,
    });
  } else {
    profile = parsed.data;
  }

  function resolveItems(
    surface: "navigation" | "dashboard" | "commands",
    unknownCode: WorkspaceProfileDiagnosticCode,
  ): string[] {
    const available = new Set(inventory[surface].map((item) => item.id));
    const settings = profile[surface];
    const items = resolveSubset(
      settings?.order,
      [],
      available,
      diagnostics,
      unknownCode,
      `${surface}.order`,
    );
    // Append unspecified contributions in inventory order. Hiding an
    // uninstalled contribution is a no-op and needs no diagnostic.
    for (const id of available) items.add(id);
    for (const id of settings?.hidden ?? []) items.delete(id);
    return [...items];
  }

  const navigation = resolveItems("navigation", "unknown-navigation");
  const dashboard = resolveItems("dashboard", "unknown-dashboard");
  const commands = resolveItems("commands", "unknown-command");

  const availableNavigation = new Set(navigation);
  const defaultPageId = resolveDefaultPage(
    profile.navigation?.defaultPageId,
    navigation,
    diagnostics,
    "navigation.defaultPageId",
  );
  const mobileItems = resolveSubset(
    profile.mobile?.bottomNavigation,
    navigation,
    availableNavigation,
    diagnostics,
    "unknown-navigation",
    "mobile.bottomNavigation",
  );
  const bottomNavigation = [...mobileItems];
  const mobileDefaultPageId = resolveDefaultPage(
    profile.mobile?.defaultPageId ?? defaultPageId ?? undefined,
    bottomNavigation.length ? bottomNavigation : navigation,
    diagnostics,
    "mobile.defaultPageId",
  );

  const groups = resolveGroups(
    profile,
    navigation,
    availableNavigation,
    diagnostics,
  );
  const paneIds = new Set(inventory.panes.map((item) => item.id));
  const initialPanes = [];
  for (const [index, pane] of (
    profile.workspace?.initialPanes ?? []
  ).entries()) {
    if (!paneIds.has(pane.id)) {
      diagnostics.push({
        code: "unknown-pane",
        message: `Ignoring unavailable pane "${pane.id}"`,
        path: `workspace.initialPanes.${index}`,
        id: pane.id,
      });
      continue;
    }
    initialPanes.push({ ...pane });
  }
  if (!initialPanes.length && paneIds.has("chat")) {
    initialPanes.push({ id: "chat" });
  }

  const requestedPaneLimit =
    profile.workspace?.desktopPaneLimit ?? limits.maxDesktopPanes;
  const desktopPaneLimit = Math.max(
    1,
    Math.min(requestedPaneLimit, limits.maxDesktopPanes),
  );
  if (requestedPaneLimit > limits.maxDesktopPanes) {
    diagnostics.push({
      code: "pane-limit-clamped",
      message: `Pane limit ${requestedPaneLimit} was clamped to deployment limit ${limits.maxDesktopPanes}`,
      path: "workspace.desktopPaneLimit",
    });
  }

  const pinned = resolveSubset(
    profile.commands?.pinned,
    commands,
    new Set(commands),
    diagnostics,
    "unknown-command",
    "commands.pinned",
  );

  return deepFreeze({
    schemaVersion: 1,
    id: profile.id,
    label: profile.label,
    ...(profile.description ? { description: profile.description } : {}),
    sourceProfileId,
    usedFallback,
    navigation: {
      items: navigation,
      hidden: [...(profile.navigation?.hidden ?? [])],
      groups,
      defaultPageId,
    },
    dashboard: {
      items: dashboard,
      hidden: [...(profile.dashboard?.hidden ?? [])],
    },
    workspace: {
      initialPanes: initialPanes.slice(0, desktopPaneLimit),
      desktopPaneLimit,
      mobilePolicy: limits.mobilePolicy,
    },
    commands: {
      items: commands,
      pinned: [...pinned],
      hidden: [...(profile.commands?.hidden ?? [])],
    },
    mobile: {
      bottomNavigation: bottomNavigation.length ? bottomNavigation : navigation,
      defaultPageId: mobileDefaultPageId,
    },
    diagnostics,
  });
}

function resolveSubset(
  requested: readonly string[] | undefined,
  fallback: readonly string[],
  available: ReadonlySet<string>,
  diagnostics: WorkspaceProfileDiagnostic[],
  code: WorkspaceProfileDiagnosticCode,
  path: string,
): Set<string> {
  if (!requested) return new Set(fallback);
  const output = new Set<string>();
  for (const [index, id] of requested.entries()) {
    if (!available.has(id)) {
      diagnostics.push({
        code,
        message: `Ignoring unavailable contribution "${id}"`,
        path: `${path}.${index}`,
        id,
      });
      continue;
    }
    output.add(id);
  }
  return output;
}

function resolveDefaultPage(
  requested: string | undefined,
  available: readonly string[],
  diagnostics: WorkspaceProfileDiagnostic[],
  path: string,
): string | null {
  if (!available.length) return null;
  if (!requested) return available[0] ?? null;
  if (available.includes(requested)) return requested;
  diagnostics.push({
    code: "invalid-default-page",
    message: `Default page "${requested}" is unavailable`,
    path,
    id: requested,
  });
  return available[0] ?? null;
}

function resolveGroups(
  profile: WorkspaceProfileV1,
  navigation: readonly string[],
  available: ReadonlySet<string>,
  diagnostics: WorkspaceProfileDiagnostic[],
): ResolvedWorkspaceProfileGroup[] {
  if (!profile.navigation?.groups?.length) {
    return [{ id: "default", label: "Navigation", items: [...navigation] }];
  }
  const claimed = new Set<string>();
  const groups = profile.navigation.groups.map((group, groupIndex) => {
    const items = resolveSubset(
      group.items,
      [],
      available,
      diagnostics,
      "unknown-navigation",
      `navigation.groups.${groupIndex}.items`,
    );
    items.forEach((id) => claimed.add(id));
    return { id: group.id, label: group.label, items: [...items] };
  });
  const remaining = navigation.filter((id) => !claimed.has(id));
  if (remaining.length) {
    groups.push({
      id: "other",
      label: "Other",
      items: remaining,
    });
  }
  return groups;
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}
