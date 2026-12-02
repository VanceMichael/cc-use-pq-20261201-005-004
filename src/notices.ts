import type {
  Asset, Audit, BatchNotice, CaseRecord, Change, CommandContext, EventMeta,
  JsonObject, NoticeEntry, NoticeRestriction, Slot, StationNoticeStatus, StocktakeDisposition,
} from './contracts.js';
import {
  assertRole, assertVersion, choice, fail, integer, key, object, present, text,
} from './contracts.js';
import type {Result} from './contracts.js';
import {caseAt, slotAt} from './state.js';
import type {Pending, View} from './state.js';

const maxSerials = 200;
export const stocktakeDispositions = [
  'isolated-in-station',
  'awaiting-delivery',
  'with-family',
  'returned-awaiting-check',
] as const;

function stationActor(station: string): CommandContext['actor'] {
  return {id: 'notice-reconciliation', role: 'supervisor', station};
}

export function activeRestrictions(asset: Asset): readonly NoticeRestriction[] {
  return asset.restrictions ?? [];
}

export function hasNoticeRestriction(asset: Asset): boolean {
  return activeRestrictions(asset).length > 0 || Boolean(asset.withdrawal);
}

export function restrictionCodes(asset: Asset): string[] {
  const codes = activeRestrictions(asset).map(item => item.noticeCode);
  if (asset.withdrawal) {
    codes.push(asset.withdrawal.code);
  }
  return codes;
}

export function findAssetBySerial(view: View, serial: string): Asset | undefined {
  for (const asset of view.assets.values()) {
    if (asset.serial === serial) {
      return asset;
    }
  }
  return undefined;
}

function serialList(row: JsonObject, field = 'serials'): string[] {
  const value = row[field];
  if (!Array.isArray(value) || value.length < 1 || value.length > maxSerials) {
    return fail('invalid_field', 'Provide between 1 and ' + maxSerials + ' serials in ' + field, 400);
  }
  const serials = value.map(item => text({item}, 'item'));
  if (new Set(serials).size !== serials.length) {
    return fail('invalid_field', 'Repeated serial in ' + field, 400);
  }
  return serials;
}

function noticeAt(view: View, id: string): BatchNotice {
  return present(view.notices.get(id), 'Batch notice');
}

function noticeVersion(view: View, row: JsonObject): BatchNotice {
  const item = noticeAt(view, key(row, 'noticeId'));
  assertVersion(item, integer(row, 'noticeVersion', 1, Number.MAX_SAFE_INTEGER));
  return item;
}

function stationKey(noticeId: string, station: string): string {
  return noticeId + '|' + station;
}

function appointmentAfterRelease(slot: Slot, at: string): Slot {
  return {
    ...slot, version: slot.version + 1, status: at >= slot.startsAt ? 'cancelled' : 'available',
    caseId: undefined,
  };
}

function audit(cx: CommandContext, action: string, station: string, metadata: EventMeta): Audit {
  return {action, actor: cx.actor.id, station, at: cx.now, metadata};
}

function pending(result: Result, changes: Change[], audits: Audit[]): Pending {
  if (!audits.length) {
    throw new Error('A batch notice command must record at least one audit');
  }
  return {result, changes, audits};
}

/**
 * Apply every still-open entry of a notice to the physical records. Matching
 * equipment is restricted immediately: reservations and fittings awaiting
 * delivery are released, loans move to recovery and idle stock is isolated.
 * Re-running the reconciliation is idempotent, so supplements and retries
 * never duplicate restrictions. Revisions made earlier in the same command
 * are tracked so one asset can absorb several entries in a single commit.
 */
function applyNoticeRestrictions(view: View, cx: CommandContext, notice: BatchNotice): Pending {
  const changes: Change[] = [];
  const audits: Audit[] = [];
  const assetChanges = new Map<string, Asset>();
  const caseChanges = new Map<string, CaseRecord>();
  const slotChanges = new Map<string, Slot>();

  const currentAsset = (asset: Asset): Asset => assetChanges.get(asset.id) ?? asset;
  const currentCase = (item: CaseRecord): CaseRecord => caseChanges.get(item.id) ?? item;
  const currentSlot = (slot: Slot): Slot => slotChanges.get(slot.id) ?? slot;

  for (const entry of notice.entries) {
    if (entry.releasedAt) {
      continue;
    }
    const asset = findAssetBySerial(view, entry.serial);
    if (!asset) {
      continue;
    }
    const current = currentAsset(asset);
    if (current.restrictions?.some(item => item.noticeId === notice.id && item.serial === entry.serial)) {
      continue;
    }
    const restriction: NoticeRestriction = {
      noticeId: notice.id, noticeCode: notice.manufacturerCode,
      serial: entry.serial, appliedAt: cx.now,
    };
    const restrictions = [...activeRestrictions(current), restriction];
    let next: Asset;
    const attachedBase = current.caseId ? view.cases.get(current.caseId) : undefined;
    const attached = attachedBase ? currentCase(attachedBase) : undefined;
    if (attached && (attached.status === 'on-loan' || attached.status === 'returning')) {
      // The loan and its receipts stay valid; the device is now in recovery.
      next = {...current, version: current.version + 1, restrictions, availableSince: undefined};
    } else if (attached) {
      const hold = present(attached.hold, 'Allocation');
      const slot = currentSlot(slotAt(view, hold.slotId, stationActor(attached.station)));
      const priorFittings = attached.fitting ? [...(attached.priorFittings ?? []), attached.fitting] : attached.priorFittings;
      const revisedCase: CaseRecord = {
        ...attached, version: attached.version + 1, status: 'assessed',
        hold: undefined, fitting: undefined, priorFittings,
      };
      caseChanges.set(attached.id, revisedCase);
      // A held slot goes back on the calendar; a slot already consumed by a fitting stays used.
      if (slot.status === 'held') {
        slotChanges.set(slot.id, appointmentAfterRelease(slot, cx.now));
      }
      next = {
        ...current, version: current.version + 1, status: 'maintenance',
        caseId: undefined, restrictions, availableSince: undefined,
      };
      audits.push(audit(cx, 'notice-allocation-released', attached.station, {
        noticeId: notice.id, caseId: attached.id, assetId: current.id,
        slotId: hold.slotId, serial: entry.serial,
      }));
    } else {
      next = {
        ...current, version: current.version + 1,
        status: current.status === 'retired' ? 'retired' : 'maintenance',
        restrictions, availableSince: undefined,
      };
    }
    assetChanges.set(current.id, next);
    audits.push(audit(cx, 'notice-restriction-applied', asset.station, {
      noticeId: notice.id, assetId: asset.id, serial: entry.serial, reason: notice.manufacturerCode,
    }));
  }

  changes.push(...[...caseChanges.values()].map(value => ({kind: 'case' as const, value})));
  changes.push(...[...slotChanges.values()].map(value => ({kind: 'slot' as const, value})));
  changes.push(...[...assetChanges.values()].map(value => ({kind: 'asset' as const, value})));
  return pending(
    {id: notice.id, version: notice.version, status: notice.status},
    changes,
    [audit(cx, 'batch-notice-reconciled', cx.actor.station, {noticeId: notice.id, reason: notice.manufacturerCode}), ...audits],
  );
}

function withNoticeChange(notice: BatchNotice, reconciliation: Pending, cx: CommandContext, action: string): Pending {
  return {
    result: {id: notice.id, version: notice.version, status: notice.status},
    changes: [{kind: 'notice', value: notice}, ...reconciliation.changes],
    audits: [
      audit(cx, action, cx.actor.station, {noticeId: notice.id, reason: notice.manufacturerCode}),
      ...reconciliation.audits,
    ],
  };
}

export function openNotice(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'regional');
  const id = key(row, 'id');
  if (view.notices.has(id)) {
    return fail('duplicate_id', 'Batch notice identifier already exists');
  }
  const manufacturerCode = key(row, 'notice');
  if ([...view.notices.values()].some(notice => notice.manufacturerCode === manufacturerCode)) {
    return fail('notice_exists', 'That manufacturer notice number is already on file');
  }
  const reason = text(row, 'reason', 500);
  const serials = serialList(row);
  const notice: BatchNotice = {
    id, manufacturerCode, reason, version: 1, status: 'active',
    openedAt: cx.now, openedBy: cx.actor.id, supplements: [],
    entries: serials.map(serial => ({serial, addedIn: 0, addedAt: cx.now})),
  };
  const reconciliation = applyNoticeRestrictions(view, cx, notice);
  return withNoticeChange(notice, reconciliation, cx, 'batch-notice-opened');
}

export function supplementNotice(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'regional');
  const notice = noticeVersion(view, row);
  if (notice.status === 'closed') {
    return fail('notice_closed', 'A fully released notice cannot receive supplements');
  }
  const supplementId = key(row, 'supplementId');
  if (notice.supplements.some(item => item.id === supplementId)) {
    return fail('duplicate_id', 'Supplement identifier already exists on this notice');
  }
  const serials = serialList(row);
  const known = new Set(notice.entries.map(entry => entry.serial));
  if (serials.some(serial => known.has(serial))) {
    return fail('notice_entry_exists', 'One of the serials already belongs to this notice');
  }
  const seq = notice.supplements.length + 1;
  const note = text(row, 'reason', 500);
  const entries: NoticeEntry[] = [
    ...notice.entries,
    ...serials.map(serial => ({serial, addedIn: seq, addedAt: cx.now})),
  ];
  const revised: BatchNotice = {
    ...notice, version: notice.version + 1,
    supplements: [...notice.supplements, {id: supplementId, seq, at: cx.now, by: cx.actor.id, serials, note}],
    entries,
  };
  const reconciliation = applyNoticeRestrictions(view, cx, revised);
  return withNoticeChange(revised, reconciliation, cx, 'batch-notice-supplemented');
}

export function releaseNoticeEntries(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'regional');
  const notice = noticeVersion(view, row);
  const serials = serialList(row);
  const reason = text(row, 'reason', 500);
  const entries: NoticeEntry[] = [];
  const releasing = new Set(serials);
  for (const entry of notice.entries) {
    if (!releasing.has(entry.serial)) {
      entries.push(entry);
      continue;
    }
    if (entry.releasedAt) {
      return fail('notice_entry_released', 'Entry for ' + entry.serial + ' was already released');
    }
    entries.push({...entry, releasedAt: cx.now, releasedBy: cx.actor.id});
  }
  const listed = new Set(notice.entries.map(entry => entry.serial));
  for (const serial of serials) {
    if (!listed.has(serial)) {
      return fail('notice_entry_not_found', 'No notice entry matches ' + serial, 404);
    }
  }
  const closed = entries.every(entry => entry.releasedAt);
  const revised: BatchNotice = {
    ...notice, version: notice.version + 1, entries,
    status: closed ? 'closed' : notice.status,
  };
  const changes: Change[] = [{kind: 'notice', value: revised}];
  const audits: Audit[] = [
    audit(cx, 'batch-notice-entries-released', cx.actor.station, {noticeId: notice.id, reason}),
  ];
  for (const serial of serials) {
    const asset = findAssetBySerial(view, serial);
    if (!asset) {
      continue;
    }
    const remaining = activeRestrictions(asset).filter(item => item.noticeId !== notice.id);
    const loaned = asset.caseId
      ? caseAt(view, asset.caseId, stationActor(asset.station))
      : undefined;
    const stillOut = Boolean(loaned && (loaned.status === 'on-loan' || loaned.status === 'returning'));
    const blocked = remaining.length > 0 || Boolean(asset.withdrawal);
    const next: Asset = {
      ...asset,
      version: asset.version + 1,
      restrictions: remaining.length ? remaining : undefined,
      // Lifting one notice never re-circulates the device: other restrictions,
      // active recovery and the mandatory re-inspection all keep it blocked.
      status: blocked || stillOut || asset.status === 'retired'
        ? asset.status
        : 'inspection',
      availableSince: undefined,
    };
    changes.push({kind: 'asset', value: next});
    audits.push(audit(cx, 'notice-restriction-lifted', asset.station, {
      noticeId: notice.id, assetId: asset.id, serial,
    }));
  }
  return pending({id: revised.id, version: revised.version, status: revised.status}, changes, audits);
}

export function acknowledgeNotice(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'supervisor');
  const notice = noticeAt(view, key(row, 'noticeId'));
  const seq = integer(row, 'supplementSeq', 0, Number.MAX_SAFE_INTEGER);
  if (seq > notice.supplements.length) {
    return fail('stocktake_supplement_mismatch', 'Acknowledge only supplement content already received', 422);
  }
  const id = stationKey(notice.id, cx.actor.station);
  const current = view.stationNotices.get(id);
  if (current?.acks.some(item => item.supplementSeq === seq)) {
    return fail('notice_already_acknowledged', 'This supplement revision was already acknowledged');
  }
  const coveredSerials = notice.entries.filter(entry => entry.addedIn <= seq).map(entry => entry.serial);
  const note = row.note === undefined ? '' : text(row, 'note', 500);
  const status: StationNoticeStatus = {
    id, noticeId: notice.id, station: cx.actor.station,
    acks: [...(current?.acks ?? []), {
      at: cx.now, by: cx.actor.id, supplementSeq: seq, coveredSerials, note,
    }],
    findings: current?.findings ?? [],
  };
  return pending(
    {id: notice.id, version: notice.version, status: notice.status},
    [{kind: 'stationNotice', value: status}],
    [audit(cx, 'batch-notice-acknowledged', cx.actor.station, {
      noticeId: notice.id, reason: 'supplement-' + seq,
    })],
  );
}

function expectedDisposition(view: View, asset: Asset): StocktakeDisposition {
  if (!asset.caseId) {
    return 'isolated-in-station';
  }
  const item = caseAt(view, asset.caseId, stationActor(asset.station));
  switch (item.status) {
    case 'on-loan':
      return 'with-family';
    case 'returning':
      return 'returned-awaiting-check';
    case 'fitting':
    case 'reserved':
      return 'awaiting-delivery';
    default:
      return 'isolated-in-station';
  }
}

export function recordStocktake(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'supervisor');
  const notice = noticeAt(view, key(row, 'noticeId'));
  const seq = integer(row, 'supplementSeq', 0, Number.MAX_SAFE_INTEGER);
  if (seq > notice.supplements.length) {
    return fail('stocktake_supplement_mismatch', 'Count only supplement content already received', 422);
  }
  const input = row.findings;
  if (!Array.isArray(input) || input.length < 1 || input.length > maxSerials) {
    return fail('invalid_field', 'Provide between 1 and ' + maxSerials + ' findings', 400);
  }
  const id = stationKey(notice.id, cx.actor.station);
  const current = view.stationNotices.get(id);
  const entries = new Map(notice.entries.map(entry => [entry.serial, entry]));
  const findings = [...(current?.findings ?? [])];
  const audits: Audit[] = [];
  let added = 0;
  for (const raw of input) {
    const findingRow = object(raw);
    const serial = text(findingRow, 'serial');
    const disposition = choice(findingRow, 'disposition', stocktakeDispositions);
    const note = findingRow.note === undefined ? '' : text(findingRow, 'note', 500);
    const entry = entries.get(serial);
    if (!entry || entry.addedIn > seq) {
      return fail('stocktake_supplement_mismatch', serial + ' was not part of the acknowledged content', 422);
    }
    const asset = findAssetBySerial(view, serial);
    if (!asset || asset.station !== cx.actor.station) {
      return fail('not_found', 'No physical record at this station matches ' + serial, 404);
    }
    const previous = [...findings].reverse().find(item => item.serial === serial);
    if (previous) {
      if (previous.disposition === disposition) {
        continue;
      }
      if (seq < previous.supplementSeq || disposition !== expectedDisposition(view, asset)) {
        return fail('stocktake_superseded', 'A newer count or physical decision already covers ' + serial);
      }
    } else if (disposition !== expectedDisposition(view, asset)) {
      return fail('stocktake_mismatch', 'The count for ' + serial + ' contradicts the physical record');
    }
    findings.push({serial, disposition, at: cx.now, by: cx.actor.id, supplementSeq: seq, note});
    added += 1;
    audits.push(audit(cx, 'batch-stocktake-recorded', cx.actor.station, {
      noticeId: notice.id, assetId: asset.id, serial, reason: disposition,
    }));
  }
  if (!added) {
    return fail('stocktake_unchanged', 'Every submitted count was already recorded');
  }
  const status: StationNoticeStatus = {
    id, noticeId: notice.id, station: cx.actor.station,
    acks: current?.acks ?? [], findings,
  };
  return pending(
    {id: notice.id, version: notice.version, status: notice.status},
    [{kind: 'stationNotice', value: status}],
    audits,
  );
}

interface NoticeEntryView {
  readonly noticeId: string;
  readonly manufacturerCode: string;
  readonly noticeStatus: BatchNotice['status'];
  readonly serial: string;
  readonly addedIn: number;
  readonly addedAt: string;
  readonly released: boolean;
  readonly releasedAt?: string;
  readonly assetId?: string;
  readonly assetStation?: string;
  readonly assetStatus?: string;
  readonly caseId?: string;
  readonly caseStatus?: string;
  readonly latestFinding?: StocktakeDisposition;
  readonly acknowledgedAt?: string;
}

interface StationSummary {
  readonly station: string;
  readonly entriesAtStation: number;
  readonly signedEntries: number;
  readonly outstandingRecoveries: number;
  readonly inspectionReady: number;
  readonly lastAckedSeq?: number;
}

function entryView(
  notice: BatchNotice,
  entry: NoticeEntry,
  view: View,
  stationStatus: StationNoticeStatus | undefined,
): NoticeEntryView {
  const asset = findAssetBySerial(view, entry.serial);
  const item = asset?.caseId ? view.cases.get(asset.caseId) : undefined;
  const ack = stationStatus
    ? [...stationStatus.acks].reverse().find(ackItem => ackItem.coveredSerials.includes(entry.serial))
    : undefined;
  const finding = stationStatus
    ? [...stationStatus.findings].reverse().find(findingItem => findingItem.serial === entry.serial)
    : undefined;
  return {
    noticeId: notice.id,
    manufacturerCode: notice.manufacturerCode,
    noticeStatus: notice.status,
    serial: entry.serial,
    addedIn: entry.addedIn,
    addedAt: entry.addedAt,
    released: Boolean(entry.releasedAt),
    releasedAt: entry.releasedAt,
    assetId: asset?.id,
    assetStation: asset?.station,
    assetStatus: asset?.status,
    caseId: item?.id,
    caseStatus: item?.status,
    latestFinding: finding?.disposition,
    acknowledgedAt: ack?.at,
  };
}

export function noticeDesk(view: View, actor: CommandContext['actor'], at: string) {
  assertRole(actor, 'supervisor', 'regional');
  const notices = [...view.notices.values()].sort((a, b) =>
    a.openedAt.localeCompare(b.openedAt) || a.id.localeCompare(b.id));
  const entries: NoticeEntryView[] = [];
  const stationBuckets = new Map<string, {
    station: string;
    entriesAtStation: number;
    signed: Set<string>;
    recoveries: number;
    inspectionReady: number;
    lastAckedSeq?: number;
  }>();
  const unmatched: string[] = [];
  const visibleNotices: BatchNotice[] = [];
  const regional = actor.role === 'regional';

  for (const notice of notices) {
    let touchesSupervisorStation = false;
    for (const entry of notice.entries) {
      const asset = findAssetBySerial(view, entry.serial);
      // Station supervisors only see physical records held at their own station.
      if (!regional && asset?.station !== actor.station) {
        continue;
      }
      touchesSupervisorStation = true;
      const owningStation = asset?.station;
      const status = owningStation
        ? view.stationNotices.get(stationKey(notice.id, owningStation))
        : undefined;
      const row = entryView(notice, entry, view, status);
      entries.push(row);
      if (!asset) {
        unmatched.push(entry.serial);
        continue;
      }
      let bucket = stationBuckets.get(asset.station);
      if (!bucket) {
        bucket = {station: asset.station, entriesAtStation: 0, signed: new Set(), recoveries: 0, inspectionReady: 0};
        stationBuckets.set(asset.station, bucket);
      }
      bucket.entriesAtStation += 1;
      const stationAck = view.stationNotices.get(stationKey(notice.id, asset.station));
      if (stationAck?.acks.some(ack => ack.coveredSerials.includes(entry.serial))) {
        bucket.signed.add(entry.serial);
      }
      const latestAck = stationAck?.acks.at(-1);
      if (latestAck && (bucket.lastAckedSeq === undefined || latestAck.supplementSeq > bucket.lastAckedSeq)) {
        bucket.lastAckedSeq = latestAck.supplementSeq;
      }
      if (!entry.releasedAt && row.caseStatus === 'on-loan') {
        bucket.recoveries += 1;
      }
      if (entry.releasedAt && asset.status === 'inspection' && !activeRestrictions(asset).length) {
        bucket.inspectionReady += 1;
      }
    }
    if (regional || touchesSupervisorStation) {
      visibleNotices.push(notice);
    }
  }

  const summaries: StationSummary[] = [...stationBuckets.values()]
    .filter(bucket => regional || bucket.station === actor.station)
    .map(bucket => ({
      station: bucket.station,
      entriesAtStation: bucket.entriesAtStation,
      signedEntries: bucket.signed.size,
      outstandingRecoveries: bucket.recoveries,
      inspectionReady: bucket.inspectionReady,
      lastAckedSeq: bucket.lastAckedSeq,
    }))
    .sort((a, b) => a.station.localeCompare(b.station));

  return {
    asOf: at,
    sequence: view.sequence,
    scope: regional ? 'regional' : actor.station,
    notices: visibleNotices.map(notice => ({
      id: notice.id,
      manufacturerCode: notice.manufacturerCode,
      status: notice.status,
      version: notice.version,
      supplementCount: notice.supplements.length,
      entryCount: notice.entries.length,
      releasedCount: notice.entries.filter(entry => entry.releasedAt).length,
    })),
    entries,
    stations: summaries,
    unmatchedSerials: regional ? unmatched : [],
  };
}

export interface NoticeTask {
  readonly noticeId: string;
  readonly manufacturerCode: string;
  readonly status: BatchNotice['status'];
  readonly currentSeq: number;
  readonly lastAckedSeq?: number;
  readonly awaitingAck: number;
  readonly awaitingCount: number;
  readonly outstandingRecoveries: number;
  readonly inspectionReady: number;
}

export function supervisorNoticeTasks(view: View, actor: CommandContext['actor'], at: string): NoticeTask[] {
  assertRole(actor, 'supervisor');
  const desk = noticeDesk(view, actor, at);
  const tasks: NoticeTask[] = [];
  for (const notice of desk.notices) {
    const rows = desk.entries.filter(entry => entry.noticeId === notice.id);
    const ownStatus = view.stationNotices.get(stationKey(notice.id, actor.station));
    const counted = new Set(ownStatus?.findings.map(finding => finding.serial) ?? []);
    const lastAckedSeq = ownStatus?.acks.at(-1)?.supplementSeq;
    const atStation = rows.filter(entry => entry.assetStation === actor.station);
    const awaitingAck = lastAckedSeq === undefined || lastAckedSeq < notice.supplementCount
      ? atStation.length
      : 0;
    const awaitingCount = atStation.filter(entry => !counted.has(entry.serial)).length;
    const outstandingRecoveries = atStation.filter(entry =>
      !entry.released && entry.caseStatus === 'on-loan').length;
    const inspectionReady = atStation.filter(entry =>
      entry.released && entry.assetStatus === 'inspection').length;
    if (awaitingAck || awaitingCount || outstandingRecoveries || inspectionReady) {
      tasks.push({
        noticeId: notice.id,
        manufacturerCode: notice.manufacturerCode,
        status: notice.status,
        currentSeq: notice.supplementCount,
        lastAckedSeq,
        awaitingAck,
        awaitingCount,
        outstandingRecoveries,
        inspectionReady,
      });
    }
  }
  return tasks;
}
