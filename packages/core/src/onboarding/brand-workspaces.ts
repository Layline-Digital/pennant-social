/**
 * Pennant Hoist - Brand Workspaces (Account Sets)
 *
 * Groups connected accounts by brand, pre-selects active brand accounts in the
 * composer, persists last active workspace, and warns before mixing brands.
 *
 * Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>
 * Licensed under the MIT License.
 */

export interface BrandWorkspace {
  id: string;
  name: string;
  accountIds: string[];
  color?: string;
  isDefault?: boolean;
}

export interface BrandWorkspaceState {
  workspaces: BrandWorkspace[];
  activeWorkspaceId: string;
}

export interface MixedBrandCheck {
  mixed: boolean;
  brands: Array<{ id: string; name: string }>;
  warning: string | null;
}

export function createDefaultWorkspaceState(
  initialAccounts: string[] = [],
): BrandWorkspaceState {
  return {
    workspaces: [
      {
        id: 'default',
        name: 'Primary Brand',
        accountIds: initialAccounts.map((id) => String(id).trim().toLowerCase()).filter(Boolean),
        color: '#2cee88',
        isDefault: true,
      },
    ],
    activeWorkspaceId: 'default',
  };
}

export function resolveActiveWorkspace(
  state: BrandWorkspaceState,
  lastWorkspaceId?: string | null,
): BrandWorkspace | null {
  if (!state.workspaces.length) return null;
  const preferred = String(lastWorkspaceId || state.activeWorkspaceId || '').trim();
  const found = state.workspaces.find((w) => w.id === preferred);
  if (found) return found;
  return state.workspaces.find((w) => w.isDefault) || state.workspaces[0];
}

/**
 * Checks whether the selected target account ids belong to more than one Brand Workspace.
 */
export function checkMixedBrands(
  targetAccountIds: string[],
  workspaces: BrandWorkspace[],
): MixedBrandCheck {
  const uniqueTargets = [...new Set(targetAccountIds.map((id) => String(id).trim().toLowerCase()).filter(Boolean))];
  if (uniqueTargets.length < 2 || workspaces.length < 2) {
    return { mixed: false, brands: [], warning: null };
  }

  const matchedBrands = new Map<string, string>();
  for (const ws of workspaces) {
    const members = new Set(ws.accountIds.map((id) => String(id).trim().toLowerCase()));
    if (uniqueTargets.some((id) => members.has(id))) {
      matchedBrands.set(ws.id, ws.name);
    }
  }

  if (matchedBrands.size <= 1) {
    return { mixed: false, brands: [], warning: null };
  }

  const brands = [...matchedBrands.entries()].map(([id, name]) => ({ id, name }));
  const names = brands.map((b) => b.name).join(' and ');
  return {
    mixed: true,
    brands,
    warning: `Mixing brands in one send: ${names}. Review targets before posting.`,
  };
}
