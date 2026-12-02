import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {DeskError} from '../src/contracts.js';
import type {Actor, StaffRole} from '../src/contracts.js';
import {custodyDesk} from '../src/custody.js';
import {noticeDesk, supervisorNoticeTasks} from '../src/notices.js';
import {execute} from '../src/station.js';
import {JournalStore} from '../src/state.js';

const early = '2026-10-05T08:00:00.000Z';
const slotStart = '2026-10-05T09:00:00.000Z';
const slotEnd = '2026-10-05T09:30:00.000Z';
const target = '2026-10-05T12:00:00.000Z';
const dueAt = '2026-10-15T12:00:00.000Z';
const profile = {
  kind: 'walker',
  minWidthMm: 450,
  maxWidthMm: 520,
  requiredFeatures: ['brake'],
  loadKg: 100,
};

function actor(role: StaffRole, station = 'east', id = role as string): Actor {
  return {role, id, station};
}

function rejects(command: () => unknown, code: string, status?: number): void {
  assert.throws(command, value => value instanceof DeskError &&
    value.code === code && (status === undefined || value.status === status));
}

function fixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'desk-notice-'));
  const path = join(folder, 'journal.json');
  const store = new JournalStore(path);
  let counter = 0;
  let at = early;
  t.after(() => {
    store.close();
    rmSync(folder, {recursive: true, force: true});
  });
  function command(
    role: StaffRole | Actor,
    action: string,
    input: Record<string, unknown>,
  ) {
    const caller = typeof role === 'string' ? actor(role) : role;
    return execute(store, caller, at, action, {requestId: 'q' + ++counter, ...input});
  }
  function assessed(id = 'case-1', station = 'east') {
    command(actor('intake', station), 'openCase', {
      id,
      applicant: {reference: 'person-' + id, contactChannel: 'front desk', district: 'river'},
      requestedKind: 'walker', priority: 'urgent', targetAt: target,
    });
    return command(actor('assessor', station), 'assess', {
      caseId: id, caseVersion: 1, profile, evidence: 'Measurements entered by the team',
    });
  }
  function asset(id = 'asset-1', station = 'east', passed = true) {
    const stock = actor('stock', station);
    command(stock, 'registerAsset', {
      id, serial: 'serial-' + id, kind: 'walker', widthMm: 500,
      loadKg: 190, features: ['brake'],
    });
    return command(stock, 'inspect', {assetId: id, assetVersion: 1, passed, note: 'Frame and brakes checked'});
  }
  function slot(id = 'slot-1', station = 'east', specialist = 'assessor-' + station) {
    return command(actor('supervisor', station), 'addSlot', {
      id, specialist, kinds: ['walker'], startsAt: slotStart, endsAt: slotEnd,
    });
  }
  function reserve(caseId = 'case-1', assetId = 'asset-1', slotId = 'slot-1', station = 'east') {
    const view = store.read();
    return command(actor('intake', station), 'reserve', {
      caseId, caseVersion: view.cases.get(caseId)!.version,
      assetId, assetVersion: view.assets.get(assetId)!.version,
      slotId, slotVersion: view.slots.get(slotId)!.version,
    });
  }
  function fit(caseId = 'case-1', station = 'east') {
    at = slotStart;
    const view = store.read();
    return command(actor('assessor', station, 'assessor-' + station), 'fit', {
      caseId, caseVersion: view.cases.get(caseId)!.version,
      satisfactory: true, evidence: 'Adjusted and accepted',
    });
  }
  function lend(caseId = 'case-1', assetId = 'asset-1', station = 'east', receipt = 'delivery-1') {
    const view = store.read();
    return command(actor('dispatch', station), 'handover', {
      caseId, caseVersion: view.cases.get(caseId)!.version,
      receipt, serial: 'serial-' + assetId, dueAt,
    });
  }
  function openNotice(id: string, serials: string[], code = 'MFG-' + id) {
    return command(actor('regional', 'region-desk', 'regional'), 'openNotice', {
      id, notice: code, reason: 'Manufacturer safety notice', serials,
    });
  }
  return {
    store, command, assessed, asset, slot, reserve, fit, lend, openNotice,
    at: (value: string) => { at = value; },
    view: () => store.read(),
    reopen: () => {
      store.close();
      return new JournalStore(path);
    },
    next: () => ({
      reserve: (caseId: string, assetId: string, slotId: string, station = 'east') =>
        reserve(caseId, assetId, slotId, station),
    }),
  };
}

test('an effective notice blocks reservations immediately across stations without waiting for a count', t => {
  const f = fixture(t);
  f.assessed('case-1', 'east');
  f.asset('asset-1', 'east');
  f.asset('asset-2', 'west');
  f.slot('slot-1', 'east');
  f.slot('slot-2', 'west');
  f.openNotice('N1', ['serial-asset-1', 'serial-asset-2']);
  const view = f.view();
  assert.equal(view.assets.get('asset-1')?.status, 'maintenance');
  assert.equal(view.assets.get('asset-1')?.restrictions?.[0]?.noticeId, 'N1');
  assert.equal(view.assets.get('asset-2')?.restrictions?.[0]?.noticeCode, 'MFG-N1');
  rejects(() => f.reserve('case-1', 'asset-1', 'slot-1'), 'asset_under_notice');
  // A station supervisor cannot open notices; only the regional duty desk can.
  rejects(() => f.command(actor('supervisor', 'east'), 'openNotice', {
    id: 'N2', notice: 'MFG-N2', reason: 'x', serials: ['serial-asset-2'],
  }), 'forbidden', 403);
  rejects(() => f.command(actor('regional'), 'reserve', {
    caseId: 'case-1', caseVersion: 2, assetId: 'asset-1', assetVersion: 3,
    slotId: 'slot-1', slotVersion: 1,
  }), 'forbidden', 403);
});

test('a notice on a reserved fitting returns the case to schedulable state and keeps the fitting evidence', t => {
  const f = fixture(t);
  f.assessed('case-1');
  f.asset('asset-1');
  f.slot();
  f.reserve();
  f.fit();
  const before = f.view().cases.get('case-1');
  assert.equal(before?.status, 'fitting');
  f.at(slotEnd);
  f.openNotice('N1', ['serial-asset-1']);
  const view = f.view();
  const item = view.cases.get('case-1')!;
  assert.equal(item.status, 'assessed');
  assert.equal(item.hold, undefined);
  assert.equal(item.fitting, undefined);
  assert.equal(item.priorFittings?.length, 1);
  assert.equal(item.priorFittings?.[0]?.satisfactory, true);
  assert.equal(view.assets.get('asset-1')?.status, 'maintenance');
  assert.equal(view.assets.get('asset-1')?.caseId, undefined);
  // A replacement device still needs its own fresh fitting; the old evidence alone is insufficient.
  rejects(() => f.command('dispatch', 'handover', {
    caseId: 'case-1', caseVersion: item.version, serial: 'serial-asset-1',
    dueAt, receipt: 'delivery-9',
  }), 'case_state');
});

test('a notice on a reserved case without any fitting releases the appointment and reservation together', t => {
  const f = fixture(t);
  f.assessed('case-1');
  f.asset('asset-1');
  f.slot();
  f.reserve();
  f.openNotice('N1', ['serial-asset-1']);
  const view = f.view();
  assert.equal(view.cases.get('case-1')?.status, 'assessed');
  assert.equal(view.cases.get('case-1')?.priorFittings, undefined);
  assert.equal(view.slots.get('slot-1')?.status, 'available');
  assert.equal(view.slots.get('slot-1')?.caseId, undefined);
  assert.equal(view.assets.get('asset-1')?.restrictions?.length, 1);
});

test('delivered devices enter recovery while the loan and receipts stay valid', t => {
  const f = fixture(t);
  f.assessed('case-1');
  f.asset('asset-1');
  f.slot();
  f.reserve();
  f.fit();
  f.lend();
  f.at(early);
  f.openNotice('N1', ['serial-asset-1']);
  const view = f.view();
  assert.equal(view.assets.get('asset-1')?.status, 'on-loan');
  assert.equal(view.cases.get('case-1')?.status, 'on-loan');
  assert.equal(view.cases.get('case-1')?.handover?.receipt, 'delivery-1');
  assert.equal(view.assets.get('asset-1')?.restrictions?.length, 1);
  const desk = custodyDesk(f.view(), actor('dispatch'), dueAt);
  assert.equal(desk.items[0]?.inRecovery, true);
  assert.deepEqual(desk.items[0]?.noticeRestrictions, ['MFG-N1']);
  assert.equal(desk.recoveryOutstanding, 1);
  // Return and return receipt are still accepted against the live loan.
  f.at(dueAt);
  f.command('dispatch', 'acceptReturn', {
    caseId: 'case-1', caseVersion: view.cases.get('case-1')!.version,
    serial: 'serial-asset-1', receipt: 'return-1', condition: 'clear',
  });
  const returning = f.view().cases.get('case-1')!;
  assert.equal(returning.status, 'returning');
  f.command('stock', 'clearReturn', {
    caseId: 'case-1', caseVersion: returning.version, passed: true, note: 'Intact',
  });
  const isolated = f.view().assets.get('asset-1')!;
  assert.equal(isolated.status, 'maintenance');
  assert.equal(isolated.restrictions?.length, 1);
});

test('releasing one notice entry only lifts that restriction; overlapping notices stack', t => {
  const f = fixture(t);
  f.asset('asset-1');
  f.openNotice('N1', ['serial-asset-1'], 'MFG-N1');
  f.openNotice('N2', ['serial-asset-1'], 'MFG-N2');
  const stacked = f.view().assets.get('asset-1')!;
  assert.equal(stacked.restrictions?.length, 2);
  const noticeOne = f.view().notices.get('N1')!;
  f.command(actor('regional', 'region-desk', 'regional'), 'releaseNoticeEntries', {
    noticeId: 'N1', noticeVersion: noticeOne.version,
    serials: ['serial-asset-1'], reason: 'Manufacturer cleared this batch',
  });
  const partial = f.view().assets.get('asset-1')!;
  assert.equal(partial.restrictions?.length, 1);
  assert.equal(partial.restrictions?.[0]?.noticeId, 'N2');
  // The single lift never re-circulates the device while another notice remains active.
  assert.equal(partial.status, 'maintenance');
  rejects(() => f.command('stock', 'inspect', {
    assetId: 'asset-1', assetVersion: partial.version, passed: true, note: 'try',
  }), 'asset_under_notice');
  const noticeTwo = f.view().notices.get('N2')!;
  f.command(actor('regional', 'region-desk', 'regional'), 'releaseNoticeEntries', {
    noticeId: 'N2', noticeVersion: noticeTwo.version,
    serials: ['serial-asset-1'], reason: 'All clear',
  });
  const cleared = f.view().assets.get('asset-1')!;
  assert.equal(cleared.restrictions, undefined);
  assert.equal(cleared.status, 'inspection');
  assert.equal(f.view().notices.get('N2')?.status, 'closed');
  // Only now can the stock team re-inspect and return the device to circulation.
  f.command('stock', 'inspect', {
    assetId: 'asset-1', assetVersion: cleared.version, passed: true, note: 'Rechecked',
  });
  assert.equal(f.view().assets.get('asset-1')?.status, 'available');
});

test('a device still with a family cannot be re-reserved after a partial release', t => {
  const f = fixture(t);
  f.assessed('case-1');
  f.asset('asset-1');
  f.slot();
  f.reserve();
  f.fit();
  f.lend();
  f.at(early);
  f.openNotice('N1', ['serial-asset-1'], 'MFG-N1');
  f.openNotice('N2', ['serial-asset-1'], 'MFG-N2');
  const noticeOne = f.view().notices.get('N1')!;
  f.command(actor('regional', 'region-desk', 'regional'), 'releaseNoticeEntries', {
    noticeId: 'N1', noticeVersion: noticeOne.version,
    serials: ['serial-asset-1'], reason: 'Partial manufacturer clearance',
  });
  const asset = f.view().assets.get('asset-1')!;
  assert.equal(asset.status, 'on-loan');
  assert.equal(asset.restrictions?.[0]?.noticeId, 'N2');
  assert.equal(f.view().cases.get('case-1')?.status, 'on-loan');
});

test('supplements extend the scope and a late pre-supplement count cannot overwrite newer decisions', t => {
  const f = fixture(t);
  f.asset('asset-1', 'east');
  f.asset('asset-2', 'east');
  f.openNotice('N1', ['serial-asset-1']);
  const supervisor = actor('supervisor', 'east');
  f.command(supervisor, 'acknowledgeNotice', {noticeId: 'N1', supplementSeq: 0, note: 'First page seen'});
  f.command(supervisor, 'recordStocktake', {
    noticeId: 'N1', supplementSeq: 0,
    findings: [{serial: 'serial-asset-1', disposition: 'isolated-in-station', note: 'Quarantine shelf'}],
  });
  const n1v2 = f.view().notices.get('N1')!;
  assert.equal(n1v2.version, 1);
  f.command(actor('regional', 'region-desk', 'regional'), 'supplementNotice', {
    noticeId: 'N1', noticeVersion: n1v2.version, supplementId: 'S1',
    reason: 'More serials from the manufacturer', serials: ['serial-asset-2'],
  });
  const supplemented = f.view().notices.get('N1')!;
  assert.equal(supplemented.supplements.length, 1);
  assert.equal(supplemented.entries.length, 2);
  assert.equal(f.view().assets.get('asset-2')?.restrictions?.length, 1);
  // Retrying the same supplement identifier is rejected instead of duplicating scope.
  rejects(() => f.command(actor('regional', 'region-desk', 'regional'), 'supplementNotice', {
    noticeId: 'N1', noticeVersion: supplemented.version, supplementId: 'S1',
    reason: 'retry', serials: ['serial-asset-2'],
  }), 'duplicate_id');
  // A stale supplement sequence cannot claim content that did not exist when the sheet was opened.
  rejects(() => f.command(supervisor, 'recordStocktake', {
    noticeId: 'N1', supplementSeq: 0,
    findings: [{serial: 'serial-asset-2', disposition: 'isolated-in-station'}],
  }), 'stocktake_supplement_mismatch', 422);
  f.command(supervisor, 'acknowledgeNotice', {noticeId: 'N1', supplementSeq: 1, note: 'Addendum seen'});
  f.command(supervisor, 'recordStocktake', {
    noticeId: 'N1', supplementSeq: 1,
    findings: [{serial: 'serial-asset-2', disposition: 'isolated-in-station'}],
  });
  const status = [...f.view().stationNotices.values()].find(row => row.noticeId === 'N1')!;
  assert.deepEqual(status.acks.map(ack => ack.supplementSeq), [0, 1]);
  assert.equal(status.acks[0]?.coveredSerials.length, 1);
  assert.equal(status.acks[1]?.coveredSerials.length, 2);
  assert.equal(status.findings.length, 2);
});

test('a late count contradicting the physical record is rejected while matching retries stay idempotent', t => {
  const f = fixture(t);
  f.assessed('case-1');
  f.asset('asset-1');
  f.slot();
  f.reserve();
  f.openNotice('N1', ['serial-asset-1']);
  const supervisor = actor('supervisor', 'east');
  f.command(supervisor, 'acknowledgeNotice', {noticeId: 'N1', supplementSeq: 0});
  // The notice already released the reservation, so claiming the device awaits delivery is stale.
  rejects(() => f.command(supervisor, 'recordStocktake', {
    noticeId: 'N1', supplementSeq: 0,
    findings: [{serial: 'serial-asset-1', disposition: 'awaiting-delivery'}],
  }), 'stocktake_mismatch');
  f.command(supervisor, 'recordStocktake', {
    noticeId: 'N1', supplementSeq: 0,
    findings: [{serial: 'serial-asset-1', disposition: 'isolated-in-station'}],
  });
  // Repeating the same count adds nothing and fails loudly rather than overwriting history.
  rejects(() => f.command(supervisor, 'recordStocktake', {
    noticeId: 'N1', supplementSeq: 0,
    findings: [{serial: 'serial-asset-1', disposition: 'isolated-in-station'}],
  }), 'stocktake_unchanged');
  // Counting a serial held by another station is refused on the physical record.
  f.asset('asset-3', 'west');
  const regional = actor('regional', 'region-desk', 'regional');
  const notice = f.view().notices.get('N1')!;
  f.command(regional, 'supplementNotice', {
    noticeId: 'N1', noticeVersion: notice.version, supplementId: 'S1',
    reason: 'cross station serial', serials: ['serial-asset-3'],
  });
  rejects(() => f.command(supervisor, 'recordStocktake', {
    noticeId: 'N1', supplementSeq: 1,
    findings: [{serial: 'serial-asset-3', disposition: 'isolated-in-station'}],
  }), 'not_found', 404);
});

test('a device missed during earlier stock work enters every still-open scope when it is registered', t => {
  const f = fixture(t);
  f.openNotice('N1', ['serial-late-device']);
  const desk = noticeDesk(f.view(), actor('regional', 'region-desk', 'regional'), early);
  assert.deepEqual(desk.unmatchedSerials, ['serial-late-device']);
  f.command(actor('stock', 'east'), 'registerAsset', {
    id: 'late', serial: 'serial-late-device', kind: 'walker', widthMm: 500,
    loadKg: 190, features: ['brake'],
  });
  const late = f.view().assets.get('late')!;
  assert.equal(late.status, 'maintenance');
  assert.equal(late.restrictions?.[0]?.noticeId, 'N1');
  // A notice already closed must not retroactively restrict newly registered equipment.
  const notice = f.view().notices.get('N1')!;
  f.command(actor('regional', 'region-desk', 'regional'), 'releaseNoticeEntries', {
    noticeId: 'N1', noticeVersion: notice.version,
    serials: ['serial-late-device'], reason: 'cleared',
  });
  f.command(actor('stock', 'west'), 'registerAsset', {
    id: 'after-close', serial: 'serial-after-close', kind: 'walker', widthMm: 500,
    loadKg: 190, features: ['brake'],
  });
  assert.equal(f.view().assets.get('after-close')?.restrictions, undefined);
});

test('regional and station desks separately show signatures, missing equipment and re-inspection work', t => {
  const f = fixture(t);
  f.assessed('case-1', 'east');
  f.asset('asset-1', 'east');
  f.slot('slot-1', 'east');
  f.reserve('case-1', 'asset-1', 'slot-1', 'east');
  f.fit('case-1', 'east');
  f.lend('case-1', 'asset-1', 'east');
  f.at(early);
  f.asset('asset-2', 'west');
  f.openNotice('N1', ['serial-asset-1', 'serial-asset-2', 'serial-ghost']);
  const eastSupervisor = actor('supervisor', 'east');
  const westSupervisor = actor('supervisor', 'west');
  f.command(eastSupervisor, 'acknowledgeNotice', {noticeId: 'N1', supplementSeq: 0});
  f.command(eastSupervisor, 'recordStocktake', {
    noticeId: 'N1', supplementSeq: 0,
    findings: [{serial: 'serial-asset-1', disposition: 'with-family'}],
  });
  const regionalDesk = noticeDesk(f.view(), actor('regional', 'region-desk', 'regional'), early);
  assert.equal(regionalDesk.scope, 'regional');
  const east = regionalDesk.stations.find(row => row.station === 'east')!;
  assert.equal(east.entriesAtStation, 1);
  assert.equal(east.signedEntries, 1);
  assert.equal(east.outstandingRecoveries, 1);
  assert.equal(east.inspectionReady, 0);
  assert.deepEqual(regionalDesk.unmatchedSerials, ['serial-ghost']);
  // The regional desk carries every entry, including serials with no physical record yet.
  assert.deepEqual(regionalDesk.entries.map(row => row.serial).sort(),
    ['serial-asset-1', 'serial-asset-2', 'serial-ghost']);
  const eastDesk = noticeDesk(f.view(), eastSupervisor, early);
  assert.equal(eastDesk.scope, 'east');
  assert.equal(eastDesk.entries.length, 1);
  assert.equal(eastDesk.entries[0]?.serial, 'serial-asset-1');
  assert.equal(eastDesk.entries[0]?.latestFinding, 'with-family');
  assert.equal(eastDesk.entries[0]?.acknowledgedAt, early);
  // West station only sees its own physical record, not the east loan or the unmatched ghost serial.
  const westDesk = noticeDesk(f.view(), westSupervisor, early);
  assert.deepEqual(westDesk.entries.map(row => row.serial), ['serial-asset-2']);
  assert.deepEqual(westDesk.unmatchedSerials, []);
  const tasks = supervisorNoticeTasks(f.view(), eastSupervisor, early);
  assert.equal(tasks.find(task => task.noticeId === 'N1')?.outstandingRecoveries, 1);
  // After the east device returns, is cleared and the notice entry is lifted, it becomes inspection ready.
  f.at(dueAt);
  const loanCase = f.view().cases.get('case-1')!;
  f.command(actor('dispatch', 'east'), 'acceptReturn', {
    caseId: 'case-1', caseVersion: loanCase.version,
    serial: 'serial-asset-1', receipt: 'return-1', condition: 'clear',
  });
  const returning = f.view().cases.get('case-1')!;
  f.command(actor('stock', 'east'), 'clearReturn', {
    caseId: 'case-1', caseVersion: returning.version, passed: true, note: 'Back',
  });
  const notice = f.view().notices.get('N1')!;
  f.command(actor('regional', 'region-desk', 'regional'), 'releaseNoticeEntries', {
    noticeId: 'N1', noticeVersion: notice.version,
    serials: ['serial-asset-1'], reason: 'Lifted',
  });
  const updated = noticeDesk(f.view(), eastSupervisor, dueAt);
  assert.equal(updated.stations[0]?.inspectionReady, 1);
  assert.equal(updated.stations[0]?.outstandingRecoveries, 0);
});

test('several notices and entries hitting one loaned device in a single command keep valid versions', t => {
  const f = fixture(t);
  f.assessed('case-1');
  f.asset('asset-1');
  f.slot();
  f.reserve();
  f.fit();
  f.lend();
  f.at(early);
  f.asset('asset-2');
  // Two notices in parallel: the first command revises the loaned device, the second must build on that revision.
  f.openNotice('N1', ['serial-asset-1', 'serial-asset-2'], 'MFG-N1');
  f.openNotice('N2', ['serial-asset-1'], 'MFG-N2');
  const asset = f.view().assets.get('asset-1')!;
  assert.equal(asset.restrictions?.length, 2);
  assert.equal(f.view().cases.get('case-1')?.status, 'on-loan');
  // A later supplement matches the same device and must not create a version gap against the current record.
  const noticeOne = f.view().notices.get('N1')!;
  f.command(actor('regional', 'region-desk', 'regional'), 'supplementNotice', {
    noticeId: 'N1', noticeVersion: noticeOne.version, supplementId: 'S1',
    reason: 'manufacturer follow-up for the loaned device', serials: ['serial-asset-1-again'],
  });
  f.command(actor('stock', 'east'), 'registerAsset', {
    id: 'asset-3', serial: 'serial-asset-1-again', kind: 'walker', widthMm: 500,
    loadKg: 190, features: ['brake'],
  });
  assert.equal(f.view().assets.get('asset-3')?.restrictions?.[0]?.noticeId, 'N1');
  assert.equal(f.view().assets.get('asset-1')?.restrictions?.length, 2);
});

test('command receipts and notice restrictions survive a service restart', t => {
  const f = fixture(t);
  f.asset('asset-1');
  const payload = {
    id: 'N1', notice: 'MFG-N1', reason: 'Manufacturer safety notice', serials: ['serial-asset-1'],
  };
  const receipt = execute(f.store, actor('regional', 'region-desk', 'regional'), early, 'openNotice', {
    requestId: 'stable-receipt-1', ...payload,
  });
  const reopenedStore = f.reopen();
  const retry = execute(reopenedStore, actor('regional', 'region-desk', 'regional'), early, 'openNotice', {
    requestId: 'stable-receipt-1', ...payload,
  });
  assert.deepEqual(retry, receipt);
  assert.equal(reopenedStore.read().assets.get('asset-1')?.restrictions?.length, 1);
  assert.equal(reopenedStore.read().notices.get('N1')?.entries.length, 1);
});
