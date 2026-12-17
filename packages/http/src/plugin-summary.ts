import { effectivePluginGrant, type InstalledPlugin } from '@contentworker/domain';

export const pluginSummary = (p: InstalledPlugin) => ({
  id: p.id,
  name: p.manifest.name,
  version: p.manifest.version,
  description: p.manifest.description,
  requestedCapabilities: p.manifest.capabilities,
  approvedCapabilities: p.approvedCapabilities,
  // What it actually runs with: declared ∩ approved.
  grantedCapabilities: effectivePluginGrant(p.manifest.capabilities, p.approvedCapabilities),
  needsReapproval: p.needsReapproval === true,
  allowedHosts: p.manifest.allowedHosts,
  hooks: p.manifest.hooks,
  // What it offers callers (manifest v2): who may call each is part of what was approved.
  operations: (p.manifest.operations ?? []).map((op) => ({
    name: op.name,
    title: op.title,
    description: op.description,
    requires: op.requires,
    mode: op.mode ?? 'sync',
  })),
  checksum: p.checksum,
  enabled: p.enabled,
  installedAt: p.installedAt,
  installedBy: p.installedBy,
});
