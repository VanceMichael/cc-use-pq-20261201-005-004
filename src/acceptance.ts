import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import type {Server} from 'node:http';
import type {StaffRole} from './contracts.js';
import {JournalStore} from './state.js';
import {StaffAccounts, stationServer} from './http.js';

interface Verification {
  readonly name: string;
  readonly observed: string;
}

interface BasicResponse {
  readonly id?: string;
  readonly status?: string;
  readonly version?: number;
  readonly error?: string;
}

async function accept(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'equipment-desk-'));
  const roles = ['intake', 'assessor', 'stock', 'dispatch', 'supervisor', 'regional'] as const;
  const staff: {id: string; role: StaffRole; station: string; token: string}[] =
    roles.map(role => ({id: role, role, station: 'east', token: randomBytes(24).toString('hex')}));
  staff.push(
    {id: 'regional', role: 'regional', station: 'region-desk', token: randomBytes(24).toString('hex')},
    {id: 'west-supervisor', role: 'supervisor', station: 'west', token: randomBytes(24).toString('hex')},
    {id: 'west-stock', role: 'stock', station: 'west', token: randomBytes(24).toString('hex')},
  );
  const checks: Verification[] = [];
  let now = '2026-10-05T08:00:00.000Z';
  const journal = join(directory, 'station.json');
  const accounts = new StaffAccounts(staff);
  let store = new JournalStore(journal);
  let server: Server | undefined;
  let base = '';
  let requestId = 0;
  async function listen(): Promise<Server> {
    const next = stationServer(store, accounts, () => now);
    next.listen(0, '127.0.0.1');
    await once(next, 'listening');
    const address = next.address() as AddressInfo;
    base = 'http://127.0.0.1:' + address.port;
    return next;
  }
  async function close(): Promise<void> {
    if (server) {
      server.close();
      server.closeIdleConnections();
      await once(server, 'close');
      server = undefined;
    }
    store.close();
  }
  function credentials(role: StaffRole | {token: string}) {
    const account = typeof role === 'string' ? staff.find(value => value.role === role) : role;
    assert(account);
    return {Authorization: 'Bearer ' + account.token};
  }
  async function command(
    role: StaffRole | {token: string},
    name: string,
    data: Record<string, unknown>,
    expectedStatus = 200,
  ): Promise<BasicResponse> {
    const response = await fetch(base + '/commands/' + name, {
      method: 'POST',
      headers: {...credentials(role), 'Content-Type': 'application/json'},
      body: JSON.stringify({requestId: 'receipt-' + ++requestId, ...data}),
    });
    const value = await response.json() as BasicResponse;
    assert.equal(response.status, expectedStatus, JSON.stringify(value));
    return value;
  }
  async function get<T>(role: StaffRole | {token: string}, path: string): Promise<T> {
    const response = await fetch(base + path, {headers: credentials(role)});
    assert.equal(response.status, 200, path);
    return await response.json() as T;
  }
  try {
    server = await listen();
    await command('stock', 'registerAsset', {
      id: 'chair-19', serial: 'sample-19', kind: 'wheelchair', widthMm: 520,
      loadKg: 200, features: ['foldable'],
    });
    assert.equal((await command('stock', 'inspect', {
      assetId: 'chair-19', assetVersion: 1, passed: true, note: 'Brakes and latches checked',
    })).status, 'available');
    await command('assessor', 'addSlot', {
      id: 'slot-11', specialist: 'assessor', kinds: ['wheelchair'],
      startsAt: '2026-10-05T09:00:00.000Z', endsAt: '2026-10-05T09:30:00.000Z',
    });
    const opened = {
      requestId: 'first-open', id: 'sample-case',
      applicant: {reference: 'local-22', contactChannel: 'station desk', district: 'east-village'},
      requestedKind: 'wheelchair', priority: 'urgent', targetAt: '2026-10-05T12:00:00.000Z',
    };
    const receipt = await command('intake', 'openCase', opened);
    await command('assessor', 'assess', {
      caseId: 'sample-case', caseVersion: 1, evidence: 'Measured fit at the desk',
      profile: {kind: 'wheelchair', minWidthMm: 480, maxWidthMm: 530, loadKg: 100, requiredFeatures: ['foldable']},
    });
    const plans = await get<{candidates: {assetId: string; slotId: string}[]}>('intake', '/cases/sample-case/plans');
    assert.deepEqual(plans.candidates.map(({assetId, slotId}) => [assetId, slotId]), [['chair-19', 'slot-11']]);
    await command('intake', 'reserve', {
      caseId: 'sample-case', caseVersion: 2, assetId: 'chair-19', assetVersion: 2,
      slotId: 'slot-11', slotVersion: 1,
    });
    const stock = await get<{items: {status: string; caseId: string}[]}>('stock', '/stock');
    assert.equal(stock.items[0]?.status, 'held');
    assert.equal(stock.items[0]?.caseId, 'sample-case');
    checks.push({name: 'allocation', observed: 'Matching assessment, cleared stock and an eligible slot were reserved together'});
    now = '2026-10-05T09:04:00.000Z';
    await command('assessor', 'fit', {
      caseId: 'sample-case', caseVersion: 3, satisfactory: true, evidence: 'Fitting accepted',
    });
    assert.equal((await command('dispatch', 'handover', {
      caseId: 'sample-case', caseVersion: 4, serial: 'sample-typo',
      dueAt: '2026-10-20T00:00:00.000Z', receipt: 'delivery-41',
    }, 409)).error, 'handover_mismatch');
    await command('dispatch', 'handover', {
      caseId: 'sample-case', caseVersion: 4, serial: 'sample-19',
      dueAt: '2026-10-20T00:00:00.000Z', receipt: 'delivery-41',
    });
    now = '2026-10-06T09:03:00.000Z';
    await command('supervisor', 'withdrawAsset', {
      assetId: 'chair-19', assetVersion: 4, notice: 'notice-gear', reason: 'Check attachment straps',
    });
    await command('dispatch', 'acceptReturn', {
      caseId: 'sample-case', caseVersion: 5, serial: 'sample-19', receipt: 'return-41', condition: 'unknown',
    });
    await command('stock', 'clearReturn', {
      caseId: 'sample-case', caseVersion: 6, passed: true, note: 'Loan returned to station',
    });
    const returns = await get<{items: {status: string}[]}>('stock', '/stock');
    assert.equal(returns.items[0]?.status, 'maintenance');
    checks.push({name: 'return', observed: 'Returned stock stayed out of circulation while a withdrawal notice was open'});

    const westStockAccount = staff.find(value => value.id === 'west-stock')!;
    await command(westStockAccount, 'registerAsset', {
      id: 'west-chair-3', serial: 'west-serial-3', kind: 'wheelchair', widthMm: 510,
      loadKg: 180, features: ['foldable'],
    });
    await command(westStockAccount, 'inspect', {
      assetId: 'west-chair-3', assetVersion: 1, passed: true, note: 'West station check',
    });
    const notice = await command('regional', 'openNotice', {
      id: 'batch-7', notice: 'MFG-BATCH-7', reason: 'Cross-station manufacturer safety notice',
      serials: ['sample-19', 'west-serial-3'],
    });
    assert.equal(notice.status, 'active');
    const westSupervisorAccount = staff.find(value => value.id === 'west-supervisor')!;
    const westStock = await get<{items: {serial: string; noticeRestrictions: string[]}[]}>(
      westSupervisorAccount, '/stock');
    const westItem = westStock.items.find(item => item.serial === 'west-serial-3');
    assert.deepEqual(westItem?.noticeRestrictions, ['MFG-BATCH-7']);
    const regionalDesk = await get<{
      scope: string;
      stations: {station: string; entriesAtStation: number; outstandingRecoveries: number}[];
    }>('regional', '/notices');
    assert.equal(regionalDesk.scope, 'regional');
    const eastSummary = regionalDesk.stations.find(row => row.station === 'east');
    assert.equal(eastSummary?.entriesAtStation, 1);
    assert.equal(eastSummary?.outstandingRecoveries, 0);
    await command('supervisor', 'acknowledgeNotice', {
      noticeId: 'batch-7', supplementSeq: 0, note: 'East station saw the first notice page',
    });
    await command('supervisor', 'recordStocktake', {
      noticeId: 'batch-7', supplementSeq: 0,
      findings: [{serial: 'sample-19', disposition: 'isolated-in-station', note: 'In quarantine area'}],
    });
    const supplement = await command('regional', 'supplementNotice', {
      noticeId: 'batch-7', noticeVersion: notice.version, supplementId: 'add-1',
      reason: 'Manufacturer added a further serial', serials: ['west-serial-4'],
    });
    assert.equal(supplement.version, 2);
    const deskAfter = await get<{
      notices: {id: string; supplementCount: number}[];
      stations: {station: string; inspectionReady: number}[];
    }>('supervisor', '/notices');
    assert.equal(deskAfter.notices.find(row => row.id === 'batch-7')?.supplementCount, 1);
    const released = await command('regional', 'releaseNoticeEntries', {
      noticeId: 'batch-7', noticeVersion: supplement.version,
      serials: ['west-serial-4'], reason: 'Addendum serial cleared by manufacturer',
    });
    assert.equal(released.status, 'active');
    checks.push({
      name: 'batch-notice',
      observed: 'A regional notice restricted both stations at once; acknowledgements, supplements and partial releases were tracked separately',
    });
    await close();
    store = new JournalStore(journal);
    server = await listen();
    assert.deepEqual(await command('intake', 'openCase', opened), receipt);
    const item = await get<{status: string}>('dispatch', '/cases/sample-case');
    assert.equal(item.status, 'closed');
    const history = await get<{items: {action: string}[]}>('supervisor', '/cases/sample-case/history');
    assert.equal(history.items.filter(row => row.action === 'case-opened').length, 1);
    checks.push({name: 'restart', observed: 'Closed case, recall and the original command receipt survived reopening'});
    process.stdout.write(JSON.stringify({checks}, null, 2) + '\n');
  } finally {
    await close();
    await rm(directory, {recursive: true, force: true});
  }
}

try {
  await accept();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
