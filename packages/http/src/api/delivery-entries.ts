import {
  type AppContext,
  clampCount,
  getPublishedEntry,
  listPublishedEntries,
  maskDeliveredFields,
  parseEntryQuery,
  parseFieldSelection,
} from '@contentworker/application';
import {
  assertQueryRespectsFieldRules,
  authorizeContent,
  canAccessContentType,
  type Principal,
  projectFields,
  type Scope,
} from '@contentworker/domain';

export const MAX_INCLUDE_DEPTH = 10;

/** Both surfaces apply the same Delivery filters, field masks and selection order. */
export async function deliveredEntries(
  ctx: AppContext,
  scope: Scope,
  principal: Principal,
  params: URLSearchParams,
) {
  const query = parseEntryQuery(params);
  // Filters, ordering and search over a field the caller can't read would reveal it.
  assertQueryRespectsFieldRules(principal, query);
  const items = await listPublishedEntries(ctx, scope, query, {
    principal,
    locale: params.get('locale') ?? undefined,
    include: clampCount(params.get('include') ?? undefined, MAX_INCLUDE_DEPTH, { min: 0 }),
  });
  // Granular RBAC: drop entries of ungranted types, mask denied fields.
  const visible = items
    .filter((e) => canAccessContentType(principal, 'read', e.contentType))
    .map((e) => ({ ...e, fields: maskDeliveredFields(principal, e.contentType, e.fields) }));
  return { items: visible, total: visible.length };
}

export async function deliveredEntry(
  ctx: AppContext,
  scope: Scope,
  principal: Principal,
  id: string,
  params: URLSearchParams,
) {
  const entry = await getPublishedEntry(ctx, scope, id, {
    locale: params.get('locale') ?? undefined,
    include: clampCount(params.get('include') ?? undefined, MAX_INCLUDE_DEPTH, { min: 0 }),
  });
  authorizeContent(principal, 'read', entry.contentType);
  const fields = maskDeliveredFields(principal, entry.contentType, entry.fields);
  const select = parseFieldSelection(params.get('select') ?? undefined);
  return {
    ...entry,
    fields: select ? projectFields(fields, select) : fields,
  };
}
